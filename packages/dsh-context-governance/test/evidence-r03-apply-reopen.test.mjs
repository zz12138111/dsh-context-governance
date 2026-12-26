/**
 * R-03 / 复核 r1：真实 apply 的同 profile + 同 root 两实例重开。
 * 实例 A 经实际 CompressionGuard / RootGuardPool 主路径落盘，再由实例 B 重开同一安全根，
 * 以相同 memory.proposedTtlDays 从盘上读取同一 committed 清单并再次授权；不新建 ID/不改文件，
 * 不读普通记忆、旧保护条、摘要或实例 A 的内存。TTL 边界由实际签发的 committedAt/expiresAt
 * 及独立 store 时钟检查；TTL 的到期边界、非法配置和失败分支另有单元门。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { apply } from '../src/index.js';
import { ProtectionEvidenceStore } from '../src/compress/protection-evidence.js';
import { MemoryStore } from '../src/memory/store.js';
import { AuditLog } from '../src/audit.js';
import { RootRegistry } from '../src/roots/registry.js';
import { RootStorePool } from '../src/roots/store-pool.js';
import {
  agentInstructions, buildCompaction, healthyMessages, skillCatalog,
} from './compress-helpers.mjs';
import { inspectEvidenceManifest } from './protection-evidence-helpers.mjs';

const DAY = 24 * 60 * 60 * 1000;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const eventOf = (built, type) => built.events.find((item) => item.type === type);
const checkpointOf = (built) => built.events.find((item) => item.type === 'user/message'
  && item.data?.source?.kind === 'compact-checkpoint');
const NAMES = ['latest-user-message', 'batch-list', 'rollback-point'];

async function waitFor(probe, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() >= deadline) assert.fail('等待 apply 主路径审计超时');
    await wait(10);
  }
}

async function readAudit(rootDir) {
  try {
    const raw = await fs.readFile(path.join(rootDir, 'memory', 'governance', 'audit.jsonl'), 'utf8');
    return raw.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
}

function makeCtx(profile, rootDir, engine) {
  const handlers = [];
  const disposers = [];
  const commands = [];
  const ctx = {
    tools: { register: () => {} },
    logger: { info() {}, warn() {}, error() {} },
    effect(callback) { disposers.push(callback()); },
    on(event, handler) {
      const entry = { event, handler };
      handlers.push(entry);
      return () => {
        const index = handlers.indexOf(entry);
        if (index >= 0) handlers.splice(index, 1);
      };
    },
    get(name) {
      if (name === 'profileContext') return { name: profile.name, dir: profile.dir, home: profile.home };
      if (name === 'compaction') return engine;
      if (name === 'commands') return { register: (definition) => { commands.push(definition); return () => {}; } };
      if (name === 'agents') return { list: () => [] };
      return undefined;
    },
  };
  return { ctx, handlers, disposers, commands };
}

async function disposeCtx(record) {
  for (const dispose of [...record.disposers].reverse()) await dispose?.();
}

/** 严格摘要：三项需要本期证据才可从 fail 转 pass；规则仍原委派 skip(host-self-heal)。 */
function strictCycle(compactionId) {
  const messages = healthyMessages();
  return buildCompaction({
    compactionId,
    before: [messages[0], agentInstructions(1), skillCatalog(2), ...messages.slice(3)],
    summary: '阶段完成，摘要不复述三项旧数据。', start: 0, end: 13,
  });
}

function makeSession(built, id, cwd) {
  const bySeq = new Map(built.events.map((event) => [event.seq, event]));
  return {
    id,
    cwd,
    header: { id, cwd },
    inheritedEventCount: 0,
    seq: built.events.length === 0 ? 0 : Math.max(...built.events.map((event) => event.seq)) + 1,
    isOwnSeq(seq) { return seq >= this.inheritedEventCount; },
    async readEvents() { return []; },
    surface: { nodes: [...built.session.surface.nodes] },
    eventAt: (seq) => bySeq.get(seq),
    /** 下一轮宿主自愈事件（不是插件 append；直接写宿主事件表/表面供正常对账）。 */
    hostHeal(seq, kind) {
      const event = {
        seq, type: 'user/message', time: Date.now(), surfaceOp: 'append',
        data: { role: 'user', id: `host-heal-${seq}`, content: [{ type: 'text', text: 'current host baseline' }],
          source: { kind, form: kind === 'skill-catalog' ? 'catalog' : 'instructions' } },
      };
      bySeq.set(seq, event);
      this.surface.nodes.push(seq);
      return event;
    },
    appendCalls: 0,
    append() { this.appendCalls += 1; return { seq: 9000 }; },
  };
}

/** 作为另一个已创建实例，真实 apply 并运行完整 start→summary→checkpoint→end。 */
async function runApplyInstance(t, { rootDir, profile, ttlDays, built, sessionId }) {
  const record = makeCtx(profile, rootDir, { compactNow() {}, compactRegion() {} });
  await apply(record.ctx, {
    projectRoot: rootDir,
    project: 'r03-apply-reopen',
    memory: { proposedTtlDays: ttlDays },
    compression: { enabled: true, hostVersion: '0.2.1-rc.3', backendVersion: '' },
    memoryHeader: { enabled: false },
  });
  try {
    const sessionHandlers = record.handlers.filter((item) => item.event === 'session/event');
    assert.equal(sessionHandlers.length, 2,
      '每实例一份 RootGuardPool 路由订阅 + 一份 summary capture 观察订阅；early 不得另订');
    const route = (session, event) => { for (const item of [...sessionHandlers]) item.handler(session, event); };
    const rows = () => readAudit(rootDir);
    const before = await rows();
    const count = (list, event) => list.filter((row) => row.event === event
      && row.compactionId === built.compactionId && row.sessionId === sessionId).length;
    const baseline = {
      policy: count(before, 'policy-resolved'),
      write: count(before, 'protection-write'),
      covered: count(before, 'protection-covered'),
      loss: count(before, 'compaction-loss'),
    };
    const session = makeSession(built, sessionId, rootDir);
    route(session, eventOf(built, 'compaction/start'));
    await waitFor(async () => count(await rows(), 'policy-resolved') > baseline.policy);

    route(session, eventOf(built, 'compaction/summary'));
    // 必须先持久提交再进入 checkpoint/end，失败分支不授权。
    await waitFor(async () => count(await rows(), 'protection-write') > baseline.write
      || (await rows()).some((row) => row.compactionId === built.compactionId
        && (row.event === 'protection-write-failed' || row.event === 'protection-evidence-coverage-unavailable')));

    route(session, checkpointOf(built));
    session.surface.nodes = [...built.postSurface];
    route(session, eventOf(built, 'compaction/end'));
    await waitFor(async () => count(await rows(), 'protection-covered') > baseline.covered);
    assert.equal(session.appendCalls, 0, 'R-03 新路径零 append');
    // 原 C35 规则自愈分支不受新证据影响：宿主下个完整 turn 正常重新注入
    // agent-instructions/skill-catalog，原 pending 对账应 verified，而不是在 stop 留下
    // 与本门无关的 session-ended rule loss（不改写它，只给真实宿主后续事件）。
    const nextTurnSeq = 200;
    route(session, { type: 'turn/start', seq: nextTurnSeq, time: Date.now(), data: { turn: 2 } });
    route(session, session.hostHeal(nextTurnSeq + 1, 'agent-instructions'));
    route(session, session.hostHeal(nextTurnSeq + 2, 'skill-catalog'));
    route(session, { type: 'turn/end', seq: nextTurnSeq + 3, time: Date.now(),
      data: { turn: 2, reason: { kind: 'completed' } } });
    await waitFor(async () => {
      const rowsNow = await rows();
      return rowsNow.filter((row) => row.event === 'self-heal-verified'
        && row.compactionId === built.compactionId && row.sessionId === sessionId).length >= 2;
    });
    const after = await rows();
    assert.equal(after.some((row) => row.event === 'self-heal-missing' && row.compactionId === built.compactionId), false);
    assert.equal(count(after, 'protection-covered') > baseline.covered, true, 'end 收尾应生成保护覆盖审计');
    assert.equal(count(after, 'compaction-loss'), baseline.loss, '有充分本期证据时不得假 loss');
    assert.equal(after.some((row) => row.compactionId === built.compactionId
      && (row.event === 'protection-write-failed' || row.event === 'protection-evidence-coverage-unavailable'
        || row.event === 'protection-materialized' || row.event === 'protection-write-skipped')), false,
    '真实 apply 写入/读取/授权成功，不得写旧保护条或报失败');
    return after;
  } finally {
    await disposeCtx(record);
  }
}

test('真实 apply 同 profile/root 两实例重开：读取同 committed 根、同 ID 授权、按 memory.proposedTtlDays 签实际期限，不串普通', async (t) => {
  for (const ttlDays of [0, 1, 7, 30]) {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'cg-r03-apply-reopen-'));
    t.after(() => fs.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {}));
    const rootDir = path.join(base, 'project');
    const profileDir = path.join(base, 'profile');
    const profileHome = path.join(profileDir, 'home');
    await fs.mkdir(rootDir, { recursive: true });
    await fs.mkdir(profileDir, { recursive: true });
    await fs.writeFile(path.join(rootDir, '.git'), 'gitdir: nowhere\n', 'utf8');
    const profile = { name: 'r03-reopen-profile', dir: profileDir, home: profileHome };
    const built = strictCycle('r03-apply-reopen-cycle');
    const sessionId = 'session-r03-apply-reopen';
    const identity = { sessionId, compactionId: built.compactionId };
    const evidenceParent = path.join(profileHome, 'context-governance', 'protection-evidence');

    const afterA = await runApplyInstance(t, { rootDir, profile, ttlDays, built, sessionId });
    const safeDirsA = (await fs.readdir(evidenceParent)).sort();
    assert.equal(safeDirsA.length, 1, `ttl=${ttlDays}: 每个 profile+root 恰一独立安全域`);
    assert.match(safeDirsA[0], /^r03-reopen-profile-[A-Za-z0-9._-]+$/, '目录包含安全化的 profile 名和 rootId');
    const evidenceRoot = path.join(evidenceParent, safeDirsA[0]);
    const evidence = new ProtectionEvidenceStore({ rootDir: evidenceRoot, ttlDays });
    const rawBefore = await fs.readFile(evidence.manifestPath(identity), 'utf8');
    const manifestA = await inspectEvidenceManifest(evidence, identity);
    assert.equal(manifestA.payload.committedAt !== undefined, true);
    if (ttlDays === 0) assert.equal(manifestA.payload.expiresAt, null, 'ttl=0 不伪造数值到期点');
    else assert.equal(manifestA.payload.expiresAt - manifestA.payload.committedAt, ttlDays * DAY,
      `ttl=${ttlDays}: apply 实际 memory.proposedTtlDays 必须原样进入安全域`);
    const readA = await evidence.coverageFor(identity);
    assert.equal(readA.ok, true, '实例 A 结束后由独立 store 从盘读回有效 committed');
    assert.equal(readA.coverage.entries.length, 3);
    assert.deepEqual(readA.coverage.entries.map((entry) => entry.kind), ['latest-user', 'batch', 'rollback']);
    const writtenA = afterA.filter((row) => row.event === 'protection-write' && row.compactionId === built.compactionId
      && row.sessionId === sessionId);
    assert.equal(writtenA.length, 1);
    assert.equal(writtenA[0].source, 'protection-evidence');
    assert.equal(writtenA[0].phase, 'pre-summary');
    assert.deepEqual(writtenA[0].kinds, ['latest-user', 'batch', 'rollback']);
    assert.deepEqual(writtenA[0].ids, readA.coverage.materializedIds);
    const coversA = afterA.filter((row) => row.event === 'protection-covered' && row.compactionId === built.compactionId);
    assert.equal(coversA.length, 1);
    assert.deepEqual(coversA[0].names, NAMES);
    assert.deepEqual(coversA[0].ids, readA.coverage.materializedIds);
    assert.equal(coversA[0].reason, 'evidence-coverage');

    // 普通 memory store：真实周期没有写入任何普通条/旧保护 journal。先关闭后从盘重开读。
    let normal = await MemoryStore.open({ rootDir: path.join(rootDir, 'memory', 'governance'), project: 'r03-apply-reopen' });
    assert.equal(normal.allEntries().length, 0, '实例 A 未写普通记忆条');
    assert.equal(normal.protectionPending, 0, '未写旧保护 journal');
    assert.equal(normal.protectionCycles().length, 0);
    await normal.close();
    normal = null;

    // 真实新实例 B：重新 apply 同 profile/root，重放同周期身份。B 无 A 的 guard/store 内存。
    const afterB = await runApplyInstance(t, { rootDir, profile, ttlDays, built, sessionId });
    assert.deepEqual((await fs.readdir(evidenceParent)).sort(), safeDirsA, '重启同 profile/root 定位同一安全根，不另建');
    const rawAfter = await fs.readFile(evidence.manifestPath(identity), 'utf8');
    assert.equal(rawAfter, rawBefore, '实例 B 重开读取同 committed 清单，无覆盖/换 ID/延期');
    const manifestB = await inspectEvidenceManifest(evidence, identity);
    assert.deepEqual(manifestB.payload, manifestA.payload);
    const readB = await new ProtectionEvidenceStore({ rootDir: evidenceRoot, ttlDays }).coverageFor(identity);
    assert.equal(readB.ok, true);
    assert.deepEqual(readB.coverage.materializedIds, readA.coverage.materializedIds,
      '跨实例重启后授权仍引用同一持久 ID，不为第二实例新签另一套');
    const writtenB = afterB.filter((row) => row.event === 'protection-write' && row.compactionId === built.compactionId
      && row.sessionId === sessionId);
    assert.equal(writtenB.length, 2, 'B 经实际 runtime 先读盘再幂等提交并记录本次成功');
    assert.deepEqual(writtenB[1].ids, writtenB[0].ids);
    const coversB = afterB.filter((row) => row.event === 'protection-covered' && row.compactionId === built.compactionId);
    assert.equal(coversB.length, 2);
    assert.deepEqual(coversB[1].names, NAMES, 'B 再次完成实际 verify 三项覆盖');
    assert.deepEqual(coversB[1].ids, coversA[0].ids);
    const badB = afterB.filter((row) => row.compactionId === built.compactionId
      && (row.event === 'compaction-loss' || row.event === 'protection-write-failed'
        || row.event === 'protection-evidence-coverage-unavailable'));
    assert.equal(badB.length, 0,
      `B 重开读取有效持久证据，成功覆盖且无假 loss/失败: ${JSON.stringify({ ttlDays,
        bad: badB.map((row) => ({ event: row.event, sessionId: row.sessionId, failures: row.failures,
          keys: Object.keys(row), phase: row.phase, reason: row.reason, detail: row.detail })) })}`);
    assert.equal(afterB.filter((row) => row.event === 'protection-covered').length, 2,
      '两实例各一次、不重复同周期覆盖记录');
    assert.equal((await fs.readdir(path.join(evidenceRoot, 'v1', 'cycles'))).length, 1,
      '同周期跨两实例只有一份逻辑 backing，无重复文件');
    normal = await MemoryStore.open({ rootDir: path.join(rootDir, 'memory', 'governance'), project: 'r03-apply-reopen' });
    assert.equal(normal.allEntries().length, 0, '两实例都不串写普通条/旧保护 journal');
    assert.equal(normal.protectionPending, 0);
    assert.equal(normal.protectionCycles().length, 0);
    for (const id of readA.coverage.materializedIds) {
      assert.equal(normal.get(id), null, '安全证据 ID 不是普通记忆条');
      assert.equal(normal.getMaterialized(id), null);
    }
    await normal.close();

    // 实际 TTL 到期边界：同配置独立 store 在 expiresAt 边界仍有效，+1ms 即 EXPIRED；
    // 0 天永不自动过期。真实 apply 重开时钟已在有效窗口内走通。
    if (ttlDays > 0) {
      assert.equal((await new ProtectionEvidenceStore({ rootDir: evidenceRoot, ttlDays, now: () => manifestA.payload.expiresAt })
        .coverageFor(identity)).ok, true, '到期瞬间仍有效');
      const expired = await new ProtectionEvidenceStore({ rootDir: evidenceRoot, ttlDays, now: () => manifestA.payload.expiresAt + 1 })
        .coverageFor(identity);
      assert.equal(expired.ok, false, 'ttl 有效期后不得再授权');
      assert.equal(expired.code, 'EXPIRED');
      assert.deepEqual(expired.coverage.entries, []);
      assert.deepEqual(expired.coverage.materializedIds, []);
    } else {
      assert.equal((await new ProtectionEvidenceStore({ rootDir: evidenceRoot, ttlDays: 0, now: () => Date.now() + 365 * DAY })
        .coverageFor(identity)).ok, true, 'ttl=0 跨年不自动过期');
    }
    assert.equal(afterB.some((row) => row.event === 'protection-evidence-coverage-unavailable'), false,
      '有效窗口内的真实 apply 两实例均未进入 unavailable');
  }
});

test('RootStorePool 懒打开的其它根也沿同一 memory.proposedTtlDays（1/30/0），不回落硬编码 7 天', async (t) => {
  for (const days of [0, 1, 30]) {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'cg-r03-pool-ttl-'));
    t.after(() => fs.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {}));
    const rootA = path.join(base, 'a');
    const rootB = path.join(base, 'b');
    for (const dir of [rootA, rootB]) {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, '.git'), 'gitdir: nowhere\n', 'utf8');
    }
    const memoryA = path.join(rootA, 'memory', 'governance');
    const reg = RootRegistry.load({ stateFile: path.join(base, 'cg', 'root-state.json'), profile: 'r03-pool' });
    reg.claimPrimary(rootA, { origin: 'inferred' });
    const entryB = reg.resolveSessionRoot({ header: { id: 'pool-session', cwd: rootB } }).entry;
    assert.equal(entryB.state, 'active');
    const storeA = await MemoryStore.open({ rootDir: memoryA, project: 'r03-pool', proposedTtlDays: days });
    const pool = new RootStorePool({
      registry: reg, rootAudit: { append() {} }, logger: null, proposedTtlDays: days,
      ttlMs: 5_000, sweepMs: 60_000,
    });
    try {
      pool.seed(reg.attach, storeA, new AuditLog({ file: path.join(memoryA, 'audit.jsonl'), allowedBase: memoryA }));
      assert.equal(pool.stats().open, 1);
      const opened = await pool.get(entryB);
      assert.equal(pool.stats().open, 2, '其它根懒打开才是实际生产入口');
      assert.equal(opened.store.memoryPolicy.proposedTtlDays, days,
        `懒打开 MemoryStore 的实际 proposedTtlDays 必须=${days}`);
      assert.equal(storeA.memoryPolicy.proposedTtlDays, days, '主根同一个实际配置');
      opened.release();
    } finally {
      await pool.closeAll().catch(() => {});
    }
  }
});
