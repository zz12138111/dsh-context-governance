/**
 * G1 回归（测试报告阻断项）：生产默认注册/接线（apply + 默认会话指针模式 + 非空 session id）。
 * 压缩保护条目只写根 MemoryStore；默认指针库为空也必须能按 ID 查到（指针库优先 + 根库只读按 ID 合并）。
 * 原始裸根库能查不是生产证据；本测试实际走 apply 注册的 mem_query/压缩 handler/真实 openSessionMemory。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { apply } from '../src/index.js';
import { ProtectionEvidenceStore } from '../src/compress/protection-evidence.js';
import { MemoryStore } from '../src/memory/store.js';
import { openSessionMemory } from '../src/memory/session-store.js';
import { MEM_QUERY_NAME, MEM_WRITE_NAME, createMemoryTools } from '../src/tools/mem-tools.js';
import { FIVE_SECTION_SUMMARY, buildCompaction, healthyMessages } from './compress-helpers.mjs';
import { tempDir } from './helpers.mjs';

class BasicCompactionEngine {
  compactNow() {}
  compactRegion() {}
}

const eventOf = (built, type) => built.events.find((item) => item.type === type);
const checkpointOf = (built) => built.events.find(
  (item) => item.type === 'user/message' && item.data.source?.kind === 'compact-checkpoint',
);

function makeCtx() {
  const handlers = [];
  const disposers = [];
  const definitions = new Map();
  const registeredNames = [];
  const warnings = [];
  const ctx = {
    handlers,
    disposers,
    definitions,
    registeredNames,
    warnings,
    logger: { info() {}, warn: (...args) => warnings.push(args.join(' ')), error() {} },
    effect(callback) { disposers.push(callback()); },
    on(name, handler) { handlers.push({ event: name, handler }); return () => {}; },
    get(name) {
      if (name === 'compaction') return new BasicCompactionEngine();
      if (name === 'sessionProjections') return { getProjections: () => ({ values: { subagent: null }, meta: {} }) };
      return undefined;
    },
    tools: {
      register(definition) {
        registeredNames.push(definition.name);
        definitions.set(definition.name, definition);
      },
    },
  };
  return ctx;
}

async function readEvents(file) {
  try {
    const text = await fs.readFile(file, 'utf8');
    return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

test('G1 版本化：apply 生产接线 mem_query 指针优先 + active/proposed 根条按 ID 补缺不变；保护只进独立证据且不伪装成普通 MEM', async () => {
  const rootDir = await tempDir('cg-g1-root-');
  const profileDir = await tempDir('cg-g1-profile-');
  const envBefore = {
    USERPROFILE: process.env.USERPROFILE,
    HOME: process.env.HOME,
    DSH_CG_SESSION_MEMORY: process.env.DSH_CG_SESSION_MEMORY,
  };
  let ctx = null;
  let storeForSeed = null;
  try {
    process.env.USERPROFILE = profileDir;
    process.env.HOME = profileDir;
    delete process.env.DSH_CG_SESSION_MEMORY; // 生产默认：sessionPointersMode = true
    const sessionId = 'session-g1-production-001';
    const exec = { agent: { session: { id: sessionId } } };
    const project = 'g1-production';
    const storeRoot = path.join(rootDir, 'memory', 'governance');

    // 既有根条（active/proposed）先以根 MemoryStore 准备；生产指针模式下 mem_write 会拒绝写根（POINTER_ONLY）。
    storeForSeed = await MemoryStore.open({ rootDir: storeRoot, project });
    const bare = createMemoryTools(storeForSeed);
    const bareWrite = bare[MEM_WRITE_NAME].definition;
    let activeSeed = await bareWrite.execute({
      op: 'create', type: 'fact', title: 'G1 production root active entry', detail: 'active root detail reachable by id', writer: 'user',
    }, exec);
    if (activeSeed.status !== 'active') activeSeed = await bareWrite.execute({ op: 'confirm', id: activeSeed.id }, exec);
    assert.equal(activeSeed.status, 'active');
    const proposedSeed = await bareWrite.execute({
      op: 'create', type: 'fact', title: 'G1 production root proposed entry', detail: 'proposed root detail reachable by id', writer: 'model', confidence: 0.8,
    }, exec);
    assert.equal(proposedSeed.status, 'proposed');
    await storeForSeed.close();
    storeForSeed = null;

    ctx = makeCtx();
    const baseGet = ctx.get;
    ctx.get = (name) => {
      if (name === 'profileContext') return { name: 'g1-profile', dir: profileDir, home: path.join(profileDir, '.dsh') };
      return baseGet(name);
    };
    await apply(ctx, {
      projectRoot: rootDir,
      project,
      compression: { enabled: true, hostVersion: '0.2.1-rc.2', backendVersion: '' },
      // 不设任何环境变量/生产开关变更：无 DSH_CG_SESSION_MEMORY 即默认会话指针模式。
    });
    assert.ok(ctx.registeredNames.includes(MEM_WRITE_NAME));
    assert.ok(ctx.registeredNames.includes(MEM_QUERY_NAME));
    const queryDef = ctx.definitions.get(MEM_QUERY_NAME);
    assert.equal(typeof queryDef?.execute, 'function');

    const built = buildCompaction({ compactionId: 'g1-prod-compaction', before: healthyMessages(), summary: FIVE_SECTION_SUMMARY, start: 2, end: 11, manual: true });
    built.session.id = sessionId;
    built.session.cwd = rootDir;
    // 宿主工具 exec.agent.session 是会话对象（带 id/cwd/header）；生产 resolveStore 用它归域到根库。
    exec.agent.session = built.session;
    const sessionHandlers = ctx.handlers.filter((item) => item.event === 'session/event');
    assert.equal(sessionHandlers.length, 2, '生产装配：RootGuardPool 路由 + 唯一 summary capture');
    const handler = (session, event) => {
      for (const item of [...sessionHandlers]) item.handler(session, event);
    };
    handler(built.session, eventOf(built, 'compaction/start'));
    handler(built.session, eventOf(built, 'compaction/summary'));
    handler(built.session, checkpointOf(built));
    built.session.surface.nodes = [...built.postSurface];
    handler(built.session, eventOf(built, 'compaction/end'));

    const auditFile = path.join(storeRoot, 'audit.jsonl');
    const deadline = Date.now() + 3000;
    let audit = [];
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      audit = await readEvents(auditFile);
      if (audit.some((entry) => entry.event === 'protection-write')
        && audit.some((entry) => entry.event === 'compaction-cost')) break;
    }
    const write = audit.find((entry) => entry.event === 'protection-write');
    assert.ok(write, '真实 apply 压缩周期应有 protection-write');
    assert.equal(write.source, 'protection-evidence', '生产 apply 必须显式接专用安全域');
    assert.equal(write.phase, 'pre-summary');
    assert.equal(write.compactionId, built.compactionId);
    assert.deepEqual(write.kinds, ['latest-user', 'batch', 'rollback']);
    const evidenceIds = write.ids;
    assert.ok(Array.isArray(evidenceIds) && evidenceIds.length === 3);
    assert.ok(evidenceIds.every((id) => /^psev_[0-9a-f]{32}$/.test(id)));
    assert.equal(audit.some((entry) => entry.event === 'protection-materialized'
      || entry.event === 'protection-write-failed' || entry.event === 'protection-evidence-coverage-unavailable'), false,
    '旧普通库物化不得再发生，新安全域写/读也不得失败');
    const stateDir = path.join(profileDir, '.dsh', 'context-governance');
    const safeDirs = (await fs.readdir(path.join(stateDir, 'protection-evidence')))
      .filter((name) => name.startsWith('g1-profile-'));
    assert.equal(safeDirs.length, 1, '生产路径按 profile+rootId 在普通记忆根之外创建安全域');
    const evidence = new ProtectionEvidenceStore({ rootDir: path.join(stateDir, 'protection-evidence', safeDirs[0]) });
    const committed = await evidence.coverageFor({ sessionId, compactionId: built.compactionId });
    assert.equal(committed.ok, true, '真实 apply 周期的安全证据可按完整身份从独立盘校验读回');
    assert.deepEqual(committed.coverage.materializedIds, evidenceIds);
    assert.deepEqual(committed.coverage.entries.map((entry) => entry.kind), write.kinds);
    assert.equal(committed.coverage.entries.every((entry) => entry.deduped === false), true);

    // 证明指针库确实是真实默认库并保持优先：先让指针库为空，再 append 1 条人工指针。
    const pointerStore = openSessionMemory({ home: path.join(profileDir, '.dsh'), sessionId, audit: () => {}, legacyBase: null });
    assert.equal(pointerStore.count(), 0, '新旧保护都不写会话指针库（G1 根因）');
    const bodyFile = path.join(profileDir, 'body.md');
    await fs.writeFile(bodyFile, 'pointer body line\n', 'utf8');
    const pointerResult = pointerStore.append({
      type: 'fact', title: 'G1 pointer-only entry', target: `${bodyFile}:1`, summary: 'pointer summary detail',
    });
    assert.equal(pointerResult.ok, true);

    // 默认生产注册的工具 + 非空 session id。
    const pointerOnlyList = await queryDef.execute({}, exec);
    assert.equal(pointerOnlyList.count, 1, '无 ids 的 listing 仍只返回会话指针库条目（保留 C38 指针优先语义）');
    assert.equal(pointerOnlyList.entries[0].title, 'G1 pointer-only entry');

    const activeResult = await queryDef.execute({ ids: [activeSeed.id] }, exec);
    assert.equal(activeResult.count, 1, '生产默认接线带 session 按 ID 查到根 active 条');
    assert.equal(activeResult.entries[0].status, 'active');
    assert.equal(activeResult.entries[0].detail, 'active root detail reachable by id');
    const proposedResult = await queryDef.execute({ ids: [proposedSeed.id] }, exec);
    assert.equal(proposedResult.count, 1, '生产默认接线带 session 按 ID 查到根 proposed 条');
    assert.equal(proposedResult.entries[0].status, 'proposed');
    assert.equal(proposedResult.entries[0].detail, 'proposed root detail reachable by id');

    // R-03：专用安全证据不是普通记忆条，生产 mem_query 必须按显式不存在处理，
    // 不得把 psev id 映射/包装成普通 MEM；根库仍只含两条既有种子。
    const protectedResult = await queryDef.execute({ ids: evidenceIds }, exec);
    assert.equal(protectedResult.count, 0, '安全证据 ID 不得被 mem_query 当作普通记忆返回');
    assert.deepEqual(protectedResult.entries, []);
    const rootEntries = await MemoryStore.open({ rootDir: storeRoot, project });
    try {
      assert.deepEqual(rootEntries.allEntries().map((entry) => entry.id).sort(), [activeSeed.id, proposedSeed.id].sort(),
        '整个真实周期未在普通根库新增旧五类保护条，预置种子原样');
      assert.equal(rootEntries.protectionPending, 0, '不得保留旧保护 journal');
      assert.equal(rootEntries.protectionCycles().length, 0);
      for (const id of evidenceIds) assert.equal(rootEntries.get(id), null);
    } finally {
      await rootEntries.close();
    }

    // 指针优先 + 根库补缺的合并：同一请求里指针条目与根条目都可达，且指针 miss 不吞根条。
    const mixedIds = [pointerResult.id, activeSeed.id, proposedSeed.id];
    const mixed = await queryDef.execute({ ids: mixedIds }, exec);
    assert.equal(mixed.count, mixedIds.length, '指针 + 根 active/proposed 按 ID 合并可达');
    const mixedById = new Map(mixed.entries.map((entry) => [entry.id, entry]));
    assert.equal(mixedById.get(pointerResult.id).detail, 'pointer summary detail');
    assert.equal(mixedById.get(activeSeed.id).detail, 'active root detail reachable by id');
    assert.equal(mixedById.get(proposedSeed.id).detail, 'proposed root detail reachable by id');
    // G1 残低回归：显式 ids 合并后 limit 必须作用于整体（指针优先），text 必须作用于根补缺结果。
    const mixedLimit = await queryDef.execute({ ids: [pointerResult.id, activeSeed.id, proposedSeed.id], limit: 1 }, exec);
    assert.equal(mixedLimit.count, 1, 'mixed ids + limit=1 只返回 1 条（整体 limit，不是每库各 1）');
    assert.equal(mixedLimit.entries[0].id, pointerResult.id, '指针优先，整体 limit 截断保留指针条目');
    const rootLimit = await queryDef.execute({ ids: [activeSeed.id, proposedSeed.id], limit: 1 }, exec);
    assert.equal(rootLimit.count, 1, '根补缺结果同样受 limit 约束');
    assert.equal(rootLimit.entries[0].id, activeSeed.id);
    const textHit = await queryDef.execute({ ids: [activeSeed.id, proposedSeed.id], text: 'proposed root detail' }, exec);
    assert.equal(textHit.count, 1, 'text 过滤作用于根 ids 结果');
    assert.equal(textHit.entries[0].id, proposedSeed.id);
    const textMixed = await queryDef.execute({ ids: [pointerResult.id, activeSeed.id], text: 'pointer summary' }, exec);
    assert.equal(textMixed.count, 1);
    assert.equal(textMixed.entries[0].id, pointerResult.id, '指针 text 命中保留、根不匹配条不混入');
    const textMiss = await queryDef.execute({ ids: [activeSeed.id, proposedSeed.id], text: 'definitely-no-such-text-xyz' }, exec);
    assert.equal(textMiss.count, 0, 'text 不匹配时根 ids 结果不得返回');
    const missing = await queryDef.execute({ ids: ['MEM-20000101-999'] }, exec);
    assert.equal(missing.count, 0);
  } finally {
    if (storeForSeed !== null) await storeForSeed.close().catch(() => {});
    if (ctx !== null) {
      for (const dispose of ctx.disposers) await dispose?.();
    }
    for (const [key, value] of Object.entries(envBefore)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
    await fs.rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
  }
});
