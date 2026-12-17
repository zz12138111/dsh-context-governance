/**
 * R1 回滚兼容：1.1.2 写出的保护条/物化数据，固定回滚基线 git tag v1.1.1（commit 266723f）以原 topic 格式仍可读、可写。
 * 保护类别只写隐藏 sidecar（protection/.entry-kinds），不得写进 topics/*.md 的未知字段。
 * 本测试只读 git tag v1.1.1 源码到临时目录并在临时记忆根演练，不触碰工作区外/已装插件；固定 tag 不随候选 HEAD 版本变化。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { MemoryStore } from '../src/memory/store.js';
import { tempDir } from './helpers.mjs';

const ROOT = path.resolve(import.meta.dirname, '..', '..', '..');

test('R1 回滚兼容：1.1.2 写保护条+物化后，git tag v1.1.1（commit 266723f）打开同一根可读可写；1.1.1 新增量再被 1.1.2 正确读取', async () => {
  const base = await tempDir('cg-rb-111-');
  const rootDir = path.join(base, 'memory');
  const extract = path.join(base, 'head');
  const tarFile = path.join(base, 'head.tar');
  let current = null;
  let headStore = null;
  try {
    current = await MemoryStore.open({ rootDir, project: 'probe' });
    const item = {
      type: 'fact', title: '最后用户消息：回滚兼容 sidecar 探针', detail: '回滚兼容正文',
      source: 'session:rb-session#7', evidence: 'compaction:rb-cycle', protectionKind: 'latest-user',
    };
    const entries = current.protectSync({
      cycleKey: 'rb-cycle', compactionId: 'rb-compaction', sessionId: 'rb-session', items: [item],
    });
    const id = entries[0].id;
    assert.equal(current.getMaterialized(id), null, '尚未物化前只在 journal');
    const materialized = await current.materializeProtection('rb-cycle');
    assert.equal(materialized.moved, 1);
    assert.equal(current.getMaterialized(id)?.protectionKind, 'latest-user');
    await current.close();
    current = null;

    const factFile = path.join(rootDir, 'topics', 'fact.md');
    const topicText = await fs.readFile(factFile, 'utf8');
    assert.equal(topicText.includes('protectionKind'), false, 'topics 不得出现 1.1.1 未知字段');
    assert.ok(topicText.includes(`<!-- entry:${id} -->`));
    const sidecarPath = path.join(rootDir, 'protection', '.entry-kinds');
    const sidecar = JSON.parse(await fs.readFile(sidecarPath, 'utf8'));
    assert.equal(sidecar.kinds[id], 'latest-user', '类别确实已持久化在 sidecar（不是未写）');

    await fs.mkdir(extract, { recursive: true });
    execFileSync('git', ['-C', ROOT, 'archive', '--format=tar', `--output=${tarFile}`, 'v1.1.1', 'packages/dsh-context-governance'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    execFileSync('tar', ['-xf', tarFile, '-C', extract], { stdio: ['ignore', 'pipe', 'pipe'] });
    const headPackage = path.join(extract, 'packages', 'dsh-context-governance');
    const headManifest = JSON.parse(await fs.readFile(path.join(headPackage, 'package.json'), 'utf8'));
    assert.equal(headManifest.version, '1.1.1');
    const headStorePath = path.join(headPackage, 'src', 'memory', 'store.js');
    assert.equal(existsSync(headStorePath), true);
    const { MemoryStore: HeadMemoryStore } = await import(`${pathToFileURL(headStorePath).href}?rb=${Date.now()}`);

    headStore = await HeadMemoryStore.open({ rootDir, project: 'probe' });
    assert.equal(headStore.status.writable, true, `HEAD 打开失败: ${JSON.stringify(headStore.status)}`);
    assert.equal(headStore.status.readOnlyReason, null);
    assert.equal(headStore.warnings.some((line) => line.includes('corrupt')), false, JSON.stringify(headStore.warnings));
    const loaded = headStore.allEntries();
    const loadedEntry = loaded.find((entry) => entry.id === id);
    assert.equal(loadedEntry?.title, item.title);
    assert.equal(Object.hasOwn(loadedEntry, 'protectionKind'), false, '1.1.1 不需要理解 sidecar，只读原格式');
    const created = await headStore.create({
      type: 'fact', title: '1.1.1 回滚后写入旧格式条目', detail: 'rollback write ok', writer: 'user',
    });
    assert.equal(typeof created.id, 'string');
    // 回滚期真实 1.1.1 仍会经保护链产生“无旁路标签”的真实保护条；它不同于普通 create。
    const rollbackProtection = headStore.protectSync({
      cycleKey: 'rb-head-protection', compactionId: 'rb-head-protection', sessionId: 'rb-session',
      items: [{
        type: 'criterion', title: '规则在场：AGENTS.md（1.1.1 回滚期真实保护条）', detail: 'AGENTS.md',
        source: 'session:rb-session#8', evidence: 'compaction:rb-head-protection',
      }],
    });
    assert.equal(rollbackProtection.length, 1);
    const rollbackProtectionId = rollbackProtection[0].id;
    assert.ok(Number(rollbackProtectionId.split('-').at(-1)) >= 1000);
    const rollbackMaterialized = await headStore.materializeProtection('rb-head-protection');
    assert.equal(rollbackMaterialized.moved, 1);
    await headStore.close();
    headStore = null;

    // 1.1.1 的回写仍是原格式；再升级到 1.1.2 时原保护条类别仍在，旧版新增量正常可读且不冒充保护条。
    current = await MemoryStore.open({ rootDir, project: 'probe' });
    assert.equal(current.status.writable, true);
    assert.equal(current.getMaterialized(id)?.protectionKind, 'latest-user');
    const rollbackGenuine = current.getMaterialized(rollbackProtectionId);
    assert.equal(rollbackGenuine?.writer, 'rule');
    assert.equal(rollbackGenuine?.status, 'proposed');
    assert.equal(rollbackGenuine?.protectionKind, 'rules', '1.1.1 回滚期真实保护条再升级按固定结构联合推断恢复同 kind');
    const kindsSidecar = JSON.parse(await fs.readFile(sidecarPath, 'utf8'));
    assert.equal(kindsSidecar.kinds[rollbackProtectionId], 'rules');
    assert.equal(Object.hasOwn(kindsSidecar.kinds, created.id), false, '1.1.1 回滚期普通条不得只因 ID>=1000 进入正向 sidecar');
    const headCreated = current.getMaterialized(created.id);
    assert.equal(headCreated?.title, '1.1.1 回滚后写入旧格式条目');
    assert.equal(headCreated?.protectionKind, undefined);
    const afterRoundTrip = await fs.readFile(factFile, 'utf8');
    assert.equal(afterRoundTrip.includes('protectionKind'), false);
  } finally {
    if (headStore !== null) await headStore.close().catch(() => {});
    if (current !== null) await current.close().catch(() => {});
    await fs.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
  }
});
