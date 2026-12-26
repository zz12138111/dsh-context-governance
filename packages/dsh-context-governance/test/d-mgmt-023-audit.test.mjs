/**
 * D-MGMT-023 ②：protection-write 的 ids 与落盘逐条对账；缺失显式审计。
 *
 * 判据（审核 N3）：任一 id 不可解析 → fail；`moved` 与落盘差 ≥1 且无审计 → fail。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { CompressionGuard } from '../src/compress/runtime.js';
import { ProtectionEvidenceStore } from '../src/compress/protection-evidence.js';
import { sanitizeAuditDetails } from '../src/audit.js';
import { MemoryStore } from '../src/memory/store.js';
import { FIVE_SECTION_SUMMARY, buildCompaction, healthyMessages, skillCatalog } from './compress-helpers.mjs';
import { tempDir } from './helpers.mjs';

function makeCtx(warnings = []) {
  const handlers = [];
  return {
    handlers,
    get() { return undefined; },
    logger: { info() {}, warn(message) { warnings.push(String(message)); }, error() {} },
    on(name, handler) { handlers.push({ event: name, handler }); return () => {}; },
  };
}

// R-03 版本化迁移：旧“protection-write 的每个 id 可在普通 MemoryStore 解析、moved=requested”
// 断言的是自动写普通保护条/旧物化。现在对账同一不变量——审计列出的每个 ID 与本周期持久提交
// 逐条一致、无缺条/无覆盖不可用——但对象是独立安全域；普通库不新增任何保护条。
test('D-MGMT-023 ②：本周期安全证据清单与 protection-write 逐条对账，deduped=0，无缺条或不可用审计', async () => {
  const base = await tempDir('dmgmt023-audit-');
  const store = await MemoryStore.open({ rootDir: path.join(base, 'memory'), project: 'test-project' });
  const audits = [];
  const warnings = [];
  const ctx = makeCtx(warnings);
  const guard = new CompressionGuard({
    resolveScope: () => ({ mode: 'single-root', root: 'D:/work/d023', cwd: '', governed: true, skipReason: null, unattributed: false }),
    ctx,
    hostVersion: '0.2.2-rc.3',
    store,
    rootAudit: { append() {} },
    audit: { append(event, details) { audits.push({ event, details }); return true; } },
    rootId: 'root-d023',
    projectRoot: 'D:/work/d023',
    logger: ctx.logger,
  });
  guard.start();
  try {
    const messages = healthyMessages();
    const built = buildCompaction({
      before: [messages[0], messages[1], skillCatalog(2, 'skill catalog'), ...messages.slice(3)],
      summary: FIVE_SECTION_SUMMARY, start: 0, end: 13, manual: true,
    });
    const handler = ctx.handlers[0].handler;
    handler(built.session, built.events.find((item) => item.type === 'compaction/start'));
    handler(built.session, built.events.find((item) => item.type === 'compaction/summary'));
    handler(built.session, built.events.find(
      (item) => item.type === 'user/message' && item.data?.source?.kind === 'compact-checkpoint',
    ));
    built.session.surface.nodes = [...built.postSurface];
    handler(built.session, built.events.find((item) => item.type === 'compaction/end'));
    // 等 materialize 的 microtask/队列落完。
    await new Promise((resolve) => setTimeout(resolve, 50));
    await guard.flush().catch(() => {});

    const write = audits.find((item) => item.event === 'protection-write');
    assert.ok(write, '必须有 protection-write');
    const ids = write.details.ids ?? [];
    assert.ok(ids.length > 0, 'ids 不得为空');
    assert.equal(write.details.source, 'protection-evidence', 'ID 属于本周期专用安全证据域');
    assert.equal(write.details.compactionId, built.compactionId);
    assert.deepEqual(write.details.kinds, ['latest-user', 'batch', 'rollback']);
    assert.equal(new Set(ids).size, ids.length, '同一周期三个 kind 各一张不同凭证');
    assert.ok(ids.every((id) => /^psev_[0-9a-f]{32}$/.test(id)), '不得伪装成普通 MEM IDs');
    const evidence = new ProtectionEvidenceStore({ rootDir: path.join(store.rootDir, 'protection-evidence') });
    const committed = await evidence.coverageFor({
      sessionId: built.session.id, compactionId: built.compactionId,
    });
    assert.equal(committed.ok, true, '审计列出的证据必须能按本周期身份从盘上逐条解析');
    assert.equal(committed.materialized, true);
    assert.deepEqual(committed.coverage.materializedIds, ids, '审计 IDs = 持久已提交 IDs，无漏记/多记');
    assert.deepEqual(committed.coverage.entries.map((entry) => entry.id), ids);
    assert.equal(committed.coverage.entries.length, write.details.count);
    assert.equal(committed.coverage.entries.every((entry) => entry.deduped === false), true);
    // 旧审计的 dedupedIds/moved/requested 属于普通条去重/物化账本；新域无这些字段。
    // “本周期究竟有几个被去重、多少被移动”的等价事实改由上面的持久清单直接对账：
    // entries 每项 deduped===false，IDs 与 count 全部等于已提交条目，不借其它周期。
    assert.equal('dedupedIds' in write.details, false, '新安全域不签发旧去重账本字段');
    assert.equal(committed.coverage.entries.some((entry) => entry.kind === 'rules'
      || entry.kind === 'unpaired-calls'), false, '仅原 verifyProtection 会消费的三 kind 可成为覆盖输入');
    assert.equal(store.allEntries().length, 0, '普通库不得新增旧五类保护条');
    assert.equal(store.protectionPending, 0, '不得写旧保护 journal');
    assert.equal(audits.some((item) => item.event === 'protection-write-failed'
      || item.event === 'protection-evidence-coverage-unavailable'
      || item.event === 'protection-materialized' || item.event === 'protection-entry-missing'), false,
    '无新域写/读失败，也不得再走旧物化或缺条路径');
    assert.equal(warnings.some((message) => message.includes('not materialized')), false);
  } finally {
    guard.stop();
    await store.close().catch(() => {});
    await fs.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

test('D-MGMT-023 ②：白名单保留对账字段（反向验证）', () => {
  const kept = sanitizeAuditDetails({
    dedupedIds: ['MEM-20261115-1006'],
    missingIds: ['MEM-20261115-1007'],
    requested: 3,
    missing: 1,
    moved: 2,
  });
  assert.deepEqual(kept.dedupedIds, ['MEM-20261115-1006']);
  assert.deepEqual(kept.missingIds, ['MEM-20261115-1007']);
  assert.equal(kept.requested, 3);
  assert.equal(kept.missing, 1);
  assert.equal(kept.moved, 2);
});

test('D-MGMT-023 ②：旧 journal（无 deduped 标记）物化时按同标题兜底去重，只落 1 条', async () => {
  const rootDir = await tempDir('dmgmt023-legacy-');
  try {
    const store = await MemoryStore.open({ rootDir, project: 'test-project' });
    const entries = store.protectSync({
      cycleKey: 'legacy-cycle',
      items: [
        { type: 'fact', title: '旧格式同标题', detail: '正文 A', source: 'session:legacy#1' },
        { type: 'fact', title: '旧格式同标题', detail: '正文 B', source: 'session:legacy#2' },
      ],
    });
    // 模拟 1.0.3 之前写下的 journal：没有 deduped 标记。
    for (const entry of entries) delete entry.deduped;
    const journalDirs = path.join(rootDir, 'protection');
    const files = (await fs.readdir(journalDirs)).filter((name) => name.endsWith('.json'));
    const journalFile = path.join(journalDirs, files[0]);
    const journal = JSON.parse(await fs.readFile(journalFile, 'utf8'));
    for (const entry of journal.entries) delete entry.deduped;
    await fs.writeFile(journalFile, `${JSON.stringify(journal, null, 2)}\n`, 'utf8');
    await store.close();

    // 打开时会自动物化残留 journal（含旧格式兜底去重）。
    const reopened = await MemoryStore.open({ rootDir, project: 'test-project' });
    try {
      assert.equal(reopened.protectionPending, 0, 'journal 应已物化');
      const committed = reopened.allEntries().filter((entry) => entry.title === '旧格式同标题');
      assert.equal(committed.length, 1, '旧 journal 同标题兜底只落 1 条');
      const remaining = await reopened.materializeProtection('legacy-cycle');
      assert.equal(remaining.moved, 0, '已物化的周期再物化是无操作');
    } finally {
      await reopened.close();
    }
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});
