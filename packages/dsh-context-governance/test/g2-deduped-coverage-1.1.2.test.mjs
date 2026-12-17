/**
 * 1.1.2 G2 复测收紧：deduped 保护条只能由「已物化 #entries 中、同 kind、writer=rule、active/proposed、非 expired/superseded/deduped」
 * 的有效既有保护条覆盖；pending journal / superseded / expired / 普通 writer:user 同标题条不得获 coverage。
 * 说明：按 G3 口径，这里 pass/loss 只是现行保护判据的读数，不表示上下文无损。
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { CompressionGuard } from '../src/compress/runtime.js';
import { snapshotProtection } from '../src/compress/protection.js';
import { buildProtectionItems } from '../src/compress/protection-memory.js';
import { MemoryStore } from '../src/memory/store.js';
import { FIVE_SECTION_SUMMARY, buildCompaction, healthyMessages, skillCatalog } from './compress-helpers.mjs';
import { tempDir } from './helpers.mjs';

const eventOf = (built, type) => built.events.find((item) => item.type === type);
const checkpointOf = (built) => built.events.find(
  (item) => item.type === 'user/message' && item.data.source?.kind === 'compact-checkpoint',
);

function liveSession(built, id = 'session-g2') {
  const bySeq = new Map(built.events.map((item) => [item.seq, item]));
  return {
    id,
    appended: [],
    surface: { nodes: [...built.session.surface.nodes] },
    eventAt(seq) { return bySeq.get(seq); },
    append(type, data, opts) {
      const item = { seq: 9000 + this.appended.length, type, data, ...opts };
      bySeq.set(item.seq, item);
      this.appended.push(item);
      throw new Error('G2 回归：保护路径不应 append');
    },
  };
}

function makeBuilt(compactionId, offsets = {}) {
  const messages = healthyMessages();
  return buildCompaction({
    compactionId,
    before: [messages[0], messages[1], skillCatalog(2, 'skill catalog'), ...messages.slice(3)],
    summary: FIVE_SECTION_SUMMARY,
    start: 0,
    end: 13,
    manual: true,
    ...offsets,
  });
}

function latestTitleOf(built, sessionId) {
  const snapshot = snapshotProtection(built.session);
  const { items } = buildProtectionItems(snapshot, {
    sessionId, compactionId: built.compactionId ?? 'seed', cycleKey: built.compactionId ?? 'seed', manual: true, captureTitle: true,
  });
  return items.find((item) => item.title.startsWith('最新用户消息') || item.title.startsWith('最后用户消息：'))?.title;
}

async function harness() {
  const rootDir = await tempDir('cg-g2-');
  const store = await MemoryStore.open({ rootDir, project: 'test-project' });
  const audits = [];
  const handlers = [];
  const ctx = {
    get() { return undefined; },
    logger: { info() {}, warn() {}, error() {} },
    on(name, handler) { handlers.push({ event: name, handler }); return () => {}; },
  };
  const guard = new CompressionGuard({
    resolveScope: () => ({ mode: 'single-root', root: 'D:/work/g2', cwd: '', governed: true, skipReason: null, unattributed: false }),
    ctx, store, hostVersion: '0.2.1-rc.2', rootId: 'root-g2', projectRoot: 'D:/work/g2', logger: ctx.logger,
    audit: { append(event, details) { audits.push({ event, details }); return true; } },
    rootAudit: { append() {} },
  });
  guard.start();
  const handler = handlers[0].handler;
  const emitStart = (session, built) => handler(session, eventOf(built, 'compaction/start'));
  const emitRest = (session, built) => {
    handler(session, eventOf(built, 'compaction/summary'));
    handler(session, checkpointOf(built));
    session.surface.nodes = [...built.postSurface];
    handler(session, eventOf(built, 'compaction/end'));
  };
  const emitAll = (session, built) => { emitStart(session, built); emitRest(session, built); };
  const settle = async () => {
    await new Promise((resolve) => setTimeout(resolve, 25));
    await guard.flush().catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 10));
    await new Promise((resolve) => setImmediate(resolve));
  };
  const cleanup = async () => {
    await guard.flush().catch(() => {});
    guard.stop();
    await store.close().catch(() => {});
    await fs.rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
  };
  return { store, guard, audits, handler, emitStart, emitRest, emitAll, settle, cleanup };
}

function latestCheckOf(guard) {
  return guard.status.lastReport?.checks?.find((item) => item.name === 'latest-user-message');
}
const lossesOf = (audits, compactionId) => audits.filter((item) => item.event === 'compaction-loss' && item.details?.compactionId === compactionId);

function runtimeFor(store, audits) {
  const handlers = [];
  const ctx = {
    get() { return undefined; },
    logger: { info() {}, warn() {}, error() {} },
    on(name, handler) { handlers.push({ event: name, handler }); return () => {}; },
  };
  const guard = new CompressionGuard({
    resolveScope: () => ({ mode: 'single-root', root: 'D:/work/g2', cwd: '', governed: true, skipReason: null, unattributed: false }),
    ctx, store, hostVersion: '0.2.1-rc.2', rootId: 'root-g2', projectRoot: 'D:/work/g2', logger: ctx.logger,
    audit: { append(event, details) { audits.push({ event, details }); return true; } },
    rootAudit: { append() {} },
  });
  guard.start();
  return { guard, handler: handlers[0].handler };
}

async function settleRuntime(guard) {
  await new Promise((resolve) => setTimeout(resolve, 25));
  await guard.flush().catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 10));
  await new Promise((resolve) => setImmediate(resolve));
}

function emitWith(handler, session, built) {
  handler(session, eventOf(built, 'compaction/start'));
  handler(session, eventOf(built, 'compaction/summary'));
  handler(session, checkpointOf(built));
  session.surface.nodes = [...built.postSurface];
  handler(session, eventOf(built, 'compaction/end'));
}

test('G2 positive：同会话同标题两周期，deduped 新条由第一周期已 materialized、同 kind 的合法保护条覆盖（仅按现判据 pass）', async () => {
  const h = await harness();
  try {
    const built1 = makeBuilt('g2-pos-1');
    const session1 = liveSession(built1);
    h.emitAll(session1, built1);
    await h.settle();
    const write1 = h.audits.find((item) => item.event === 'protection-write' && item.details.compactionId === 'g2-pos-1');
    assert.ok(write1?.details.ids.length >= 3);
    const target1 = write1.details.ids[0];
    const targetEntry = h.store.getMaterialized(target1);
    assert.equal(targetEntry.writer, 'rule');
    assert.equal(targetEntry.protectionKind, 'latest-user');
    assert.equal(targetEntry.status, 'proposed');

    const built2 = makeBuilt('g2-pos-2', { startSeq: 200, summarySeq: 201, checkpointSeq: 202, endSeq: 203 });
    const session2 = liveSession(built2);
    h.emitAll(session2, built2);
    await h.settle();
    const write2 = h.audits.find((item) => item.event === 'protection-write' && item.details.compactionId === 'g2-pos-2');
    assert.equal(write2.details.ids.length, 0, '第二周期同标题全 deduped、不新落盘');
    assert.ok(write2.details.dedupedIds.includes(write2.details.dedupedIds[0]));
    const latest2 = latestCheckOf(h.guard);
    assert.equal(latest2.status, 'pass');
    assert.equal(latest2.coveredByProtection, target1, '覆盖目标是第一周期已物化合法保护条（同 kind）');
    assert.equal(h.guard.status.lastReport.ok, true);
    assert.deepEqual(lossesOf(h.audits, 'g2-pos-2'), [], '按现 coverage 判据不写 loss；G3：不表上下文无损');
    assert.equal(session2.appended.length, 0);
  } finally {
    await h.cleanup();
  }
});

test('G2 negative 未物化 pending：同标题目标仅在未 materialize 的保护 journal（get 可见）→ 不授覆盖，latest fail + loss', async () => {
  const h = await harness();
  try {
    const built = makeBuilt('g2-pending');
    const title = latestTitleOf(built, 'session-g2');
    assert.ok(title);
    const pending = h.store.protectSync({
      cycleKey: 'g2-pending-seed', compactionId: 'g2-pending-seed', sessionId: 'session-g2',
      items: [{ type: 'fact', title, detail: 'pending seed detail（未物化）', source: 'session:seed#1' }],
    });
    const pendingId = pending[0].id;
    assert.equal(h.store.get(pendingId).status, 'proposed', 'get 能看见 pending');
    assert.equal(h.store.getMaterialized(pendingId), null, 'pending 不在已物化 #entries');

    const session = liveSession(built);
    h.emitAll(session, built);
    await h.settle();
    const latest = latestCheckOf(h.guard);
    assert.equal(latest.status, 'fail', 'pending 目标未物化，不得授 coverage');
    assert.equal(latest.coveredByProtection, undefined);
    assert.equal(h.guard.status.lastReport.ok, false);
    const loss = lossesOf(h.audits, 'g2-pending');
    assert.equal(loss.length, 1);
    assert.equal(loss[0].details.disposition, 'unacceptable');
  } finally {
    await h.cleanup();
  }
});

test('G2 negative superseded：第一周期目标在第二周期前被合法 supersede → 旧条不再等价，第二周期不授覆盖', async () => {
  const h = await harness();
  try {
    const built1 = makeBuilt('g2-sup-1');
    const session1 = liveSession(built1);
    h.emitAll(session1, built1);
    await h.settle();
    const target1 = h.audits.find((item) => item.event === 'protection-write' && item.details.compactionId === 'g2-sup-1').details.ids[0];
    const replaced = await h.store.supersede(target1, {
      type: 'fact', title: 'G2 replacement different title', detail: 'replacement detail', source: 'probe:manual', writer: 'user',
    });
    assert.equal(replaced.superseded.status, 'superseded');
    assert.equal(h.store.getMaterialized(target1).status, 'superseded');

    const built2 = makeBuilt('g2-sup-2', { startSeq: 300, summarySeq: 301, checkpointSeq: 302, endSeq: 303 });
    const session2 = liveSession(built2);
    h.emitAll(session2, built2);
    await h.settle();
    const latest = latestCheckOf(h.guard);
    assert.equal(latest.status, 'fail');
    assert.notEqual(latest.coveredByProtection, target1);
    assert.equal(h.guard.status.lastReport.ok, false);
    const loss = lossesOf(h.audits, 'g2-sup-2');
    assert.equal(loss.length, 1);
    assert.equal(loss[0].details.disposition, 'unacceptable');
  } finally {
    await h.cleanup();
  }
});

test('G2 negative expired：第二周期 start 已把 dedupedInto 指向旧目标，但 verify 前旧目标被合法 expire → 不授覆盖，fail+loss', async () => {
  const h = await harness();
  try {
    const built1 = makeBuilt('g2-exp-1');
    const session1 = liveSession(built1);
    h.emitAll(session1, built1);
    await h.settle();
    const target1 = h.audits.find((item) => item.event === 'protection-write' && item.details.compactionId === 'g2-exp-1').details.ids[0];
    assert.equal(h.store.getMaterialized(target1).status, 'proposed');

    const built2 = makeBuilt('g2-exp-2', { startSeq: 400, summarySeq: 401, checkpointSeq: 402, endSeq: 403 });
    const session2 = liveSession(built2);
    h.emitStart(session2, built2);
    const expired = await h.store.expire(target1);
    assert.equal(expired.status, 'expired');
    assert.equal(h.store.getMaterialized(target1).status, 'expired');
    h.emitRest(session2, built2);
    await h.settle();
    const latest = latestCheckOf(h.guard);
    assert.equal(latest.status, 'fail');
    assert.equal(latest.coveredByProtection, undefined);
    assert.equal(h.guard.status.lastReport.ok, false);
    const loss = lossesOf(h.audits, 'g2-exp-2');
    assert.equal(loss.length, 1);
    assert.equal(loss[0].details.disposition, 'unacceptable');
  } finally {
    await h.cleanup();
  }
});

test('G2 negative ordinary：根库普通 writer:user active 同标题条不是保护记录 → 不授覆盖，latest fail + loss', async () => {
  const h = await harness();
  try {
    const built = makeBuilt('g2-ordinary');
    const title = latestTitleOf(built, 'session-g2');
    const ordinary = await h.store.create({
      type: 'fact', title, detail: 'ordinary user active entry with same title', writer: 'user',
    });
    assert.equal(ordinary.status, 'active');
    assert.equal(ordinary.writer, 'user');
    assert.equal(ordinary.protectionKind, undefined);

    const session = liveSession(built);
    h.emitAll(session, built);
    await h.settle();
    const latest = latestCheckOf(h.guard);
    assert.equal(latest.status, 'fail', '普通条不得当保护覆盖凭据');
    assert.equal(latest.coveredByProtection, undefined);
    assert.equal(h.guard.status.lastReport.ok, false);
    const loss = lossesOf(h.audits, 'g2-ordinary');
    assert.equal(loss.length, 1);
    assert.equal(loss[0].details.disposition, 'unacceptable');
    const latestEntry = h.audits.find((item) => item.event === 'protection-write' && item.details.compactionId === 'g2-ordinary').details.dedupedIds?.[0];
    assert.ok(latestEntry);
    const ordinaryNow = h.store.getMaterialized(ordinary.id);
    assert.equal(ordinaryNow.status, 'active');
  } finally {
    await h.cleanup();
  }
});

test('G2 sidecar 持久化：protectionKind 只进 protection/.entry-kinds，topics 保持 1.1.1 v1 格式；重开仍保留同 kind', async () => {
  const rootDir = await tempDir('cg-g2-kind-');
  try {
    let store = await MemoryStore.open({ rootDir, project: 'test-project' });
    const entries = store.protectSync({
      cycleKey: 'g2-kind-seed', compactionId: 'g2-kind-seed', sessionId: 'session-kind',
      items: [{ type: 'fact', title: '最后用户消息：G2 kind 持久化', detail: 'kind persist detail', source: 'session:session-kind#3', evidence: 'compaction:g2-kind-seed', protectionKind: 'latest-user' }],
    });
    const id = entries[0].id;
    await store.materializeProtection('g2-kind-seed');
    assert.equal(store.getMaterialized(id).protectionKind, 'latest-user');
    const topicText = await fs.readFile(path.join(rootDir, 'topics', 'fact.md'), 'utf8');
    assert.equal(topicText.includes('protectionKind'), false, '1.1.1 topic 解析器不认识的字段不得写进 topics');
    const sidecar = JSON.parse(await fs.readFile(path.join(rootDir, 'protection', '.entry-kinds'), 'utf8'));
    assert.equal(sidecar.version, 1);
    assert.equal(sidecar.kinds[id], 'latest-user');
    await store.close();

    store = await MemoryStore.open({ rootDir, project: 'test-project' });
    try {
      const reopened = store.getMaterialized(id);
      assert.equal(reopened?.protectionKind, 'latest-user', 'protectionKind 经隐藏 sidecar 重开仍可校验同 kind');
      const ordinary = await store.create({ type: 'fact', title: '普通记忆不带 protectionKind', detail: 'ordinary', writer: 'user' });
      assert.equal(ordinary.protectionKind, undefined);
      assert.equal(store.getMaterialized(ordinary.id).protectionKind, undefined);
    } finally {
      await store.close();
    }
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
  }
});

test('G2/H 旧版已物化保护条无 sidecar、无 protectionKind：按固定保护结构推断同 kind，同标题新周期 dedupe 仍覆盖，不误报 loss', async () => {
  const base = await tempDir('cg-g2-legacy-');
  const rootDir = path.join(base, 'memory');
  let store = null;
  let guard = null;
  try {
    store = await MemoryStore.open({ rootDir, project: 'test-project' });
    const seedBuilt = makeBuilt('g2-legacy-seed');
    const snapshot = snapshotProtection(seedBuilt.session);
    const { items, meta } = buildProtectionItems(snapshot, {
      sessionId: 'session-g2', compactionId: 'g2-legacy-seed', cycleKey: 'g2-legacy-seed', manual: true, captureTitle: true,
    });
    const seeds = store.protectSync({
      cycleKey: 'g2-legacy-seed', compactionId: 'g2-legacy-seed', sessionId: 'session-g2',
      items: items.map((item, index) => ({ ...item, protectionKind: meta[index].kind })),
    });
    assert.ok(seeds.length >= 4);
    const seedIds = seeds.map((entry) => entry.id);
    await store.materializeProtection('g2-legacy-seed');
    assert.equal(store.getMaterialized(seedIds[0]).protectionKind, meta[0].kind);
    await store.close();
    store = null;

    // 模拟 1.1.1 留下的根：topics 不含 protectionKind（上面已断言），并删掉 1.1.2 才有的 sidecar。
    await fs.rm(path.join(rootDir, 'protection', '.entry-kinds'), { force: true });
    const topicNames = (await fs.readdir(path.join(rootDir, 'topics'))).filter((name) => name.endsWith('.md'));
    const topicText = (await Promise.all(topicNames.map((name) => fs.readFile(path.join(rootDir, 'topics', name), 'utf8')))).join('\n');
    assert.equal(topicText.includes('protectionKind'), false);

    store = await MemoryStore.open({ rootDir, project: 'test-project' });
    for (let index = 0; index < seeds.length; index += 1) {
      const legacy = store.getMaterialized(seedIds[index]);
      assert.equal(legacy?.writer, 'rule');
      assert.equal(legacy?.status, 'proposed');
      assert.equal(legacy?.protectionKind, meta[index].kind, '旧保护条通过结构推断恢复同 kind');
    }

    const audits = [];
    const handlers = [];
    const ctx = {
      get() { return undefined; },
      logger: { info() {}, warn() {}, error() {} },
      on(name, handler) { handlers.push({ event: name, handler }); return () => {}; },
    };
    guard = new CompressionGuard({
      resolveScope: () => ({ mode: 'single-root', root: 'D:/work/g2', cwd: '', governed: true, skipReason: null, unattributed: false }),
      ctx, store, hostVersion: '0.2.1-rc.2', rootId: 'root-g2', projectRoot: 'D:/work/g2', logger: ctx.logger,
      audit: { append(event, details) { audits.push({ event, details }); return true; } },
      rootAudit: { append() {} },
    });
    guard.start();
    const handler = handlers[0].handler;
    const built2 = makeBuilt('g2-legacy-dedupe', { startSeq: 500, summarySeq: 501, checkpointSeq: 502, endSeq: 503 });
    const session2 = liveSession(built2);
    handler(session2, eventOf(built2, 'compaction/start'));
    handler(session2, eventOf(built2, 'compaction/summary'));
    handler(session2, checkpointOf(built2));
    session2.surface.nodes = [...built2.postSurface];
    handler(session2, eventOf(built2, 'compaction/end'));
    await new Promise((resolve) => setTimeout(resolve, 25));
    await guard.flush().catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 10));
    await new Promise((resolve) => setImmediate(resolve));

    const write = audits.find((item) => item.event === 'protection-write' && item.details.compactionId === 'g2-legacy-dedupe');
    assert.equal(write?.details.ids.length, 0, '旧目标仍在去重窗内，不重复落盘');
    assert.equal(write?.details.dedupedIds.length, seeds.length);
    const latest = guard.status.lastReport?.checks?.find((item) => item.name === 'latest-user-message');
    const latestSeedId = seedIds[meta.findIndex((item) => item.kind === 'latest-user')];
    assert.equal(latest?.status, 'pass');
    assert.equal(latest?.coveredByProtection, latestSeedId, '兼容旧条：同 kind 的旧保护记录可作覆盖凭据');
    assert.equal(guard.status.lastReport?.ok, true);
    assert.deepEqual(lossesOf(audits, 'g2-legacy-dedupe'), [], '按现行 coverage 判据不写 loss；G3：不表上下文无损');
  } finally {
    guard?.stop();
    await guard?.flush().catch(() => {});
    await store?.close().catch(() => {});
    await fs.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
  }
});

test('G2 sidecar 边界校验：非法 kind/ID/形状只告警不损坏可写性；非保护形态的普通 writer:rule 自动化条不获得保护 kind', async () => {
  const rootDir = await tempDir('cg-g2-sidecar-invalid-');
  let store = await MemoryStore.open({ rootDir, project: 'test-project' });
  try {
    const ordinary = await store.create({
      type: 'fact', title: '最后用户消息：普通 rule 自动化输出，不是保护条', detail: 'ordinary automation output',
      writer: 'rule', risk: 'low', evidence: 'automation:not-protection',
    });
    assert.equal(ordinary.writer, 'rule');
    assert.equal(ordinary.protectionKind, undefined);
    const invalidExplicit = store.protectSync({
      cycleKey: 'g2-invalid-explicit-kind',
      items: [{ type: 'fact', title: '最后用户消息：显式非法 kind 不得按标题兜底', detail: 'invalid explicit', source: 'session:g2#1', protectionKind: 'not-a-kind' }],
    });
    assert.equal(invalidExplicit[0].protectionKind, undefined, '显式非法枚举不按标题兜底为 latest-user');
    await store.discardProtection('g2-invalid-explicit-kind');
    await store.close();
    store = null;

    const sidecarPath = path.join(rootDir, 'protection', '.entry-kinds');
    await fs.mkdir(path.dirname(sidecarPath), { recursive: true });
    await fs.writeFile(sidecarPath, `${JSON.stringify({
      version: 1,
      kinds: {
        [ordinary.id]: 'latest-user',
        'MEM-20261217-2000': 'not-a-kind',
        'bad-id': 'rules',
        [`MEM-20261217-${'9'.repeat(100)}`]: 'batch',
      },
    }, null, 2)}\n`, 'utf8');

    store = await MemoryStore.open({ rootDir, project: 'test-project' });
    assert.equal(store.status.writable, true);
    assert.equal(store.status.readOnlyReason, null);
    assert.ok(store.warnings.some((line) => line.includes('protection kinds sidecar: ignored 4 invalid/overflow')));
    assert.equal(store.getMaterialized(ordinary.id)?.protectionKind, undefined, '普通条既不在保护 ID 区间也无旧保护结构，sidecar 也不能授 kind');
    assert.equal(store.get(ordinary.id)?.status, ordinary.status);
  } finally {
    await store?.close().catch(() => {});
    await fs.rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
  }
});

test('G2/O1 公开 create 的普通 writer:rule 自动化条凑齐旧结构且 ID>=1000：负向台账排除，不获 kind、不写 sidecar、不授覆盖，假 pass 消失', async () => {
  const base = await tempDir('cg-g2-o1-');
  const rootDir = path.join(base, 'memory');
  let store = null;
  let guard = null;
  try {
    store = await MemoryStore.open({ rootDir, project: 'test-project' });
    let audits = [];
    let rt = runtimeFor(store, audits);
    guard = rt.guard;
    const built1 = makeBuilt('g2-o1-1', { startSeq: 100, summarySeq: 101, checkpointSeq: 102, endSeq: 103 });
    emitWith(rt.handler, liveSession(built1), built1);
    await settleRuntime(guard);
    const write1 = audits.find((item) => item.event === 'protection-write' && item.details.compactionId === 'g2-o1-1');
    const latestEntry = write1.details.ids.map((id) => store.getMaterialized(id)).find((entry) => entry?.protectionKind === 'latest-user');
    assert.ok(latestEntry, '先有真实保护条 latest-user');
    assert.ok(Number(latestEntry.id.split('-').at(-1)) >= 1000);
    await store.expire(latestEntry.id);

    const ordinary = await store.create({
      type: 'fact', title: latestEntry.title, detail: 'ordinary rule automation output, NOT a protection record',
      source: 'probe:automation', evidence: 'compaction:fake-cycle', writer: 'rule', confidence: 0.5, risk: 'low',
    });
    assert.ok(Number(ordinary.id.split('-').at(-1)) >= 1000, '普通条因已有保护条占号而落入 ID>=1000');
    assert.equal(ordinary.status, 'active');
    assert.equal(ordinary.writer, 'rule');
    assert.equal(ordinary.protectionKind, undefined);
    const kindsBefore = JSON.parse(await fs.readFile(path.join(rootDir, 'protection', '.entry-kinds'), 'utf8'));
    assert.equal(Object.hasOwn(kindsBefore.kinds, ordinary.id), false, '正向 sidecar 不含普通条');
    const ordinaryBefore = JSON.parse(await fs.readFile(path.join(rootDir, 'protection', '.ordinary-ids'), 'utf8'));
    assert.equal(ordinaryBefore.version, 1);
    assert.ok(ordinaryBefore.ids.includes(ordinary.id), '公开 create 写入负向台账');
    guard.stop();
    guard = null;
    await store.close();
    store = null;

    audits = [];
    store = await MemoryStore.open({ rootDir, project: 'test-project' });
    rt = runtimeFor(store, audits);
    guard = rt.guard;
    const again = store.getMaterialized(ordinary.id);
    assert.equal(again?.writer, 'rule');
    assert.equal(again?.status, 'active');
    assert.equal(again?.protectionKind, undefined, '重开不得把负向台账中的普通条推断为保护条');
    const kindsAfter = JSON.parse(await fs.readFile(path.join(rootDir, 'protection', '.entry-kinds'), 'utf8'));
    assert.equal(Object.hasOwn(kindsAfter.kinds, ordinary.id), false, '重开不得把普通条写进正向 sidecar');
    assert.equal(kindsAfter.kinds[latestEntry.id], 'latest-user', '原真实保护条标签保留');
    const ordinaryAfter = JSON.parse(await fs.readFile(path.join(rootDir, 'protection', '.ordinary-ids'), 'utf8'));
    assert.ok(ordinaryAfter.ids.includes(ordinary.id));

    const built2 = makeBuilt('g2-o1-2', { startSeq: 300, summarySeq: 301, checkpointSeq: 302, endSeq: 303 });
    emitWith(rt.handler, liveSession(built2), built2);
    await settleRuntime(guard);
    const write2 = audits.find((item) => item.event === 'protection-write' && item.details.compactionId === 'g2-o1-2');
    assert.deepEqual(write2.details.ids, [], '普通条不落盘、新同标题保护条 deduped');
    assert.equal(write2.details.dedupedIds.length, 4);
    const latest = latestCheckOf(guard);
    assert.equal(latest?.status, 'fail', '普通条不是合法覆盖 target');
    assert.equal(latest?.coveredByProtection, undefined);
    assert.notEqual(latest?.coveredByProtection, ordinary.id);
    assert.equal(guard.status.lastReport?.ok, false, '假 pass 消失');
    const losses = lossesOf(audits, 'g2-o1-2');
    assert.equal(losses.length, 1, '真实未获有效覆盖仍记 loss');
    assert.equal(losses[0].details.disposition, 'unacceptable');
    assert.ok(losses[0].details.failures.includes('latest-user-message'));

    // 负向台账损坏 → fail-closed：本次不把未登记普通条推断成保护条，也不自动重写/冻结损坏的台账。
    guard.stop();
    guard = null;
    await store.close();
    store = null;
    const ordinaryLedgerPath = path.join(rootDir, 'protection', '.ordinary-ids');
    const savedLedger = await fs.readFile(ordinaryLedgerPath, 'utf8');
    const brokenLedger = '{ not-valid-json';
    await fs.writeFile(ordinaryLedgerPath, brokenLedger, 'utf8');
    store = await MemoryStore.open({ rootDir, project: 'test-project' });
    assert.equal(store.status.writable, true);
    assert.ok(store.warnings.some((line) => line.includes('ordinary ids ledger ignored (invalid JSON')));
    assert.equal(store.getMaterialized(ordinary.id)?.protectionKind, undefined, '负向台账不可用时不推断未登记条目');
    assert.equal(await fs.readFile(ordinaryLedgerPath, 'utf8'), brokenLedger, 'fail-closed 不改写/冻结损坏的负向台账');
    await store.close();
    store = null;
    await fs.writeFile(ordinaryLedgerPath, savedLedger, 'utf8');
    store = await MemoryStore.open({ rootDir, project: 'test-project' });
    assert.equal(store.getMaterialized(ordinary.id)?.protectionKind, undefined, '恢复负向台账后普通条仍被负向排除');
    assert.equal(store.status.writable, true);
  } finally {
    guard?.stop();
    await guard?.flush().catch(() => {});
    await store?.close().catch(() => {});
    await fs.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
  }
});

test('G2/O1 可恢复 fail-closed：负向缺失/损坏/含非法项或水位缺失时本次不授 kind、不落永久负向；修复后真实旧保护条恢复，普通条仍不误授', async () => {
  const base = await tempDir('cg-g2-recover-');
  const rootDir = path.join(base, 'memory');
  let store = null;
  try {
    store = await MemoryStore.open({ rootDir, project: 'test-project' });
    const cycle = 'g2-recover-seed';
    const seeds = store.protectSync({
      cycleKey: cycle, compactionId: cycle, sessionId: 'session-recover',
      items: [
        { type: 'criterion', title: '规则在场：AGENTS.md', detail: 'AGENTS.md', source: 'session:recover#1', evidence: `compaction:${cycle}`, protectionKind: 'rules' },
        { type: 'progress', title: '批次进度：1/2', detail: '1/2', source: 'session:recover#2', evidence: `compaction:${cycle}`, protectionKind: 'batch' },
        { type: 'anchor', title: '回滚点：D:\\backup\\recover.zip', detail: 'backup path', source: 'session:recover#3', evidence: `compaction:${cycle}`, protectionKind: 'rollback' },
        { type: 'fact', title: '最后用户消息：可恢复的真实旧保护条', detail: 'latest body', source: 'session:recover#4', evidence: `compaction:${cycle}`, protectionKind: 'latest-user' },
      ],
    });
    const moved = await store.materializeProtection(cycle);
    assert.equal(moved.moved, 4);
    const target = store.getMaterialized(seeds.find((entry) => entry.protectionKind === 'latest-user').id);
    assert.equal(target.status, 'proposed');
    assert.equal(target.writer, 'rule');
    const ordinary = await store.create({
      type: 'fact', title: '最后用户消息：普通同结构 O1 对照（非保护条）', detail: 'ordinary automation output',
      source: 'probe:automation', evidence: 'compaction:fake-cycle', writer: 'rule', confidence: 0.5, risk: 'low',
    });
    assert.ok(Number(ordinary.id.split('-').at(-1)) >= 1000);
    const kindsPath = path.join(rootDir, 'protection', '.entry-kinds');
    const ordinaryPath = path.join(rootDir, 'protection', '.ordinary-ids');
    const watermarkPath = path.join(rootDir, 'protection', '.id-watermark');
    const originalKinds = await fs.readFile(kindsPath, 'utf8');
    const originalOrdinary = await fs.readFile(ordinaryPath, 'utf8');
    const originalWatermark = await fs.readFile(watermarkPath, 'utf8');
    const parsedKinds = JSON.parse(originalKinds);
    delete parsedKinds.kinds[target.id];
    const kindsWithoutTarget = `${JSON.stringify(parsedKinds, null, 2)}\n`;
    assert.ok(JSON.parse(originalOrdinary).ids.includes(ordinary.id));
    await store.close();
    store = null;

    const cases = [
      { name: '负向缺失', damage: async () => { await fs.rm(ordinaryPath, { force: true }); } },
      { name: '负向损坏', damage: async () => { await fs.writeFile(ordinaryPath, '{ not-valid-json', 'utf8'); } },
      {
        name: '负向含非法项',
        damage: async () => {
          await fs.writeFile(ordinaryPath, `${JSON.stringify({ version: 1, ids: [ordinary.id, 'bad-id'] }, null, 2)}\n`, 'utf8');
        },
      },
      { name: '水位缺失', damage: async () => { await fs.rm(watermarkPath, { force: true }); } },
    ];

    for (const item of cases) {
      // 每条从同一基线出发：正向文件缺 target 标签（模拟未被正向标注的真实旧保护条），负向原始有效、水位原始有效。
      await fs.writeFile(kindsPath, kindsWithoutTarget, 'utf8');
      await fs.writeFile(ordinaryPath, originalOrdinary, 'utf8');
      await fs.writeFile(watermarkPath, originalWatermark, 'utf8');
      await item.damage();
      const damagedOrdinary = await fs.readFile(ordinaryPath, 'utf8').catch((error) => (error?.code === 'ENOENT' ? null : Promise.reject(error)));
      const damagedWatermark = await fs.readFile(watermarkPath, 'utf8').catch((error) => (error?.code === 'ENOENT' ? null : Promise.reject(error)));

      store = await MemoryStore.open({ rootDir, project: 'test-project' });
      assert.equal(store.status.writable, true, `${item.name}: 仍可写`);
      assert.equal(store.getMaterialized(target.id)?.protectionKind, undefined, `${item.name}: fail-closed 本次不授旧条 kind`);
      assert.equal(store.getMaterialized(ordinary.id)?.protectionKind, undefined, `${item.name}: O1 普通条也不获 kind`);
      const afterFailClosed = await fs.readFile(ordinaryPath, 'utf8').catch((error) => (error?.code === 'ENOENT' ? null : Promise.reject(error)));
      assert.equal(afterFailClosed, damagedOrdinary, `${item.name}: fail-closed 不改写/不冻结负向台账`);
      if (afterFailClosed !== null) assert.equal(afterFailClosed.includes(target.id), false, `${item.name}: 真实旧保护条不得被写入负向台账`);
      assert.equal(await fs.readFile(watermarkPath, 'utf8').catch((error) => (error?.code === 'ENOENT' ? null : Promise.reject(error))), damagedWatermark, `${item.name}: 不改写水位`);
      await store.close();
      store = null;

      // 恢复原负向台账/水位（不改条目、不改正向标签）→ 重开即可自动恢复真实旧保护条的类别；普通条仍被负向排除。
      await fs.writeFile(ordinaryPath, originalOrdinary, 'utf8');
      await fs.writeFile(watermarkPath, originalWatermark, 'utf8');
      store = await MemoryStore.open({ rootDir, project: 'test-project' });
      assert.equal(store.getMaterialized(target.id)?.protectionKind, 'latest-user', `${item.name}: 修复后台账后真实旧保护条自动恢复同 kind`);
      assert.equal(store.getMaterialized(ordinary.id)?.protectionKind, undefined, `${item.name}: 普通同结构条仍不获 kind`);
      const repairedKinds = JSON.parse(await fs.readFile(kindsPath, 'utf8'));
      assert.equal(repairedKinds.kinds[target.id], 'latest-user', `${item.name}: 恢复后写回正向标签`);
      assert.equal(Object.hasOwn(repairedKinds.kinds, ordinary.id), false, `${item.name}: 正向标签不含普通条`);
      await store.close();
      store = null;
    }
  } finally {
    await store?.close().catch(() => {});
    await fs.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
  }
});

test('G2/R6 fail-closed 窗口内 create/update/supersede 的普通结构条写 pending；恢复旧负向备份+水位推进后合并负向，不误标/不授覆盖，真实旧保护条仍恢复', async () => {
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  for (const mode of ['created-proposed', 'created-active-updated', 'superseded']) {
    const base = await tempDir(`cg-g2-r6-${mode}-`);
    const rootDir = path.join(base, 'memory');
    let store = null;
    let guard = null;
    try {
      store = await MemoryStore.open({ rootDir, project: 'test-project' });
      const seedCycle = `g2-r6-seed-${mode}`;
      const builtSeed = makeBuilt(seedCycle, { startSeq: 100, summarySeq: 101, checkpointSeq: 102, endSeq: 103 });
      const snapshot = snapshotProtection(builtSeed.session);
      const { items, meta } = buildProtectionItems(snapshot, {
        sessionId: 'session-g2', compactionId: seedCycle, cycleKey: seedCycle, manual: true, captureTitle: true,
      });
      const seeds = store.protectSync({
        cycleKey: seedCycle, compactionId: seedCycle, sessionId: 'session-g2',
        items: items.map((item, index) => ({ ...item, protectionKind: meta[index].kind })),
      });
      assert.equal((await store.materializeProtection(seedCycle)).moved, seeds.length);
      const legacyTarget = seeds.map((entry) => store.getMaterialized(entry.id)).find((entry) => entry?.protectionKind === 'latest-user');
      assert.ok(legacyTarget);
      const targetTitle = legacyTarget.title;
      const kindsPath = path.join(rootDir, 'protection', '.entry-kinds');
      const ordinaryPath = path.join(rootDir, 'protection', '.ordinary-ids');
      const pendingPath = path.join(rootDir, 'protection', '.ordinary-ids.pending');
      const watermarkPath = path.join(rootDir, 'protection', '.id-watermark');
      const originalNegative = await fs.readFile(ordinaryPath, 'utf8');
      const originalKinds = JSON.parse(await fs.readFile(kindsPath, 'utf8'));
      delete originalKinds.kinds[legacyTarget.id];
      await fs.writeFile(kindsPath, `${JSON.stringify(originalKinds, null, 2)}\n`, 'utf8');
      await store.close();
      store = null;

      const damagedNegative = mode === 'created-active-updated' ? '{ damaged-negative' : null;
      if (damagedNegative !== null) await fs.writeFile(ordinaryPath, damagedNegative, 'utf8');
      else await fs.rm(ordinaryPath, { force: true });

      // 进入 fail-closed 元数据异常窗口（正向存在但缺 target 标签，负向缺失/损坏）。
      store = await MemoryStore.open({ rootDir, project: 'test-project' });
      assert.equal(store.status.writable, true);
      assert.equal(store.getMaterialized(legacyTarget.id)?.protectionKind, undefined, `${mode}: 旧真目标本次仅内存 fail-closed`);

      let windowEntry;
      if (mode === 'created-proposed') {
        windowEntry = await store.create({
          type: 'fact', title: '最后用户消息：窗口内新建的普通自动化条（待改名）', detail: 'window-proposed ordinary rule automation, NOT protection',
          source: 'session:r6#1', evidence: 'compaction:window-fake', writer: 'rule', confidence: 0.5, risk: 'low', status: 'proposed',
        });
        await delay(5);
        windowEntry = await store.update(windowEntry.id, { title: targetTitle });
        assert.equal(windowEntry.status, 'proposed');
      } else if (mode === 'created-active-updated') {
        windowEntry = await store.create({
          type: 'fact', title: '最后用户消息：窗口内新建的普通自动化条（待改名）', detail: 'window-active ordinary rule automation, NOT protection',
          source: 'session:r6#2', evidence: 'compaction:window-fake', writer: 'rule', confidence: 0.5, risk: 'low',
        });
        assert.equal(windowEntry.status, 'active');
        await delay(5);
        windowEntry = await store.update(windowEntry.id, { title: targetTitle, detail: 'updated inside fail-closed window' });
        assert.ok(Date.parse(windowEntry.updatedAt) > Date.parse(windowEntry.createdAt), `${mode}: old-update active shape`);
      } else {
        const oldOrdinary = await store.create({
          type: 'fact', title: '最后用户消息：窗口内将被 supersede 的普通条', detail: 'old ordinary output',
          source: 'session:r6#0', evidence: 'automation:not-protection', writer: 'rule', risk: 'low',
        });
        await delay(5);
        const replaced = await store.supersede(oldOrdinary.id, {
          type: 'fact', title: targetTitle, detail: 'window superseded ordinary replacement, NOT protection',
          source: 'session:r6#3', evidence: 'compaction:window-fake', writer: 'rule', confidence: 0.5, risk: 'low', status: 'proposed',
        });
        windowEntry = replaced.entry;
      }
      assert.ok(Number(windowEntry.id.split('-').at(-1)) >= 1000, `${mode}: 窗口普通条落入保护 ID 区间`);
      assert.equal(store.getMaterialized(windowEntry.id)?.protectionKind, undefined, `${mode}: 窗口当前进程不误标`);
      const pendingWindow = JSON.parse(await fs.readFile(pendingPath, 'utf8'));
      assert.equal(pendingWindow.version, 1);
      assert.ok(pendingWindow.ids.includes(windowEntry.id), `${mode}: 窗口普通条 ID 持久化到 pending 台账`);
      assert.ok(store.warnings.some((line) => line.includes('.ordinary-ids.pending') && line.includes(windowEntry.id)), `${mode}: 窗口写有 pending 警示`);
      if (damagedNegative !== null) assert.equal(await fs.readFile(ordinaryPath, 'utf8'), damagedNegative, `${mode}: 不重写损坏主负向`);
      else await assert.rejects(fs.access(ordinaryPath), /ENOENT/, `${mode}: 不创建缺失主负向`);

      // 窗口内真实保护链仍会推进 .id-watermark；普通条必须靠 pending 记住，而不只是靠原水位挡住。
      const windowProtectCycle = `g2-r6-window-protect-${mode}`;
      const realWindowProtection = store.protectSync({
        cycleKey: windowProtectCycle, compactionId: windowProtectCycle, sessionId: 'session-g2',
        items: [{
          type: 'criterion', title: '规则在场：窗口内真实保护条', detail: 'AGENTS.md', source: 'session:r6#9',
          evidence: `compaction:${windowProtectCycle}`, protectionKind: 'rules',
        }],
      });
      const realWindowProtectionId = realWindowProtection[0].id;
      assert.equal((await store.materializeProtection(windowProtectCycle)).moved, 1);
      assert.equal(store.getMaterialized(realWindowProtectionId)?.protectionKind, 'rules');
      const advanced = JSON.parse(await fs.readFile(watermarkPath, 'utf8')).dates;
      const date = windowEntry.id.split('-')[1];
      assert.ok(advanced[date] > Number(windowEntry.id.split('-').at(-1)), `${mode}: 窗口保护周期把水位推进到超过窗口普通条 ID`);
      await store.close();
      store = null;

      // 恢复旧合法负向备份（不含窗口新 ID），保留已推进水位与 pending；重开必须先合并 pending，不能误推断窗口条。
      await fs.writeFile(ordinaryPath, originalNegative, 'utf8');
      store = await MemoryStore.open({ rootDir, project: 'test-project' });
      assert.equal(store.status.writable, true);
      const mergedNegative = JSON.parse(await fs.readFile(ordinaryPath, 'utf8'));
      assert.ok(mergedNegative.ids.includes(windowEntry.id), `${mode}: 恢复旧备份时合并 pending 的窗口普通条 ID 到负向`);
      await assert.rejects(fs.access(pendingPath), /ENOENT/, `${mode}: 合并后清理 pending 文件`);
      assert.equal(store.getMaterialized(windowEntry.id)?.protectionKind, undefined, `${mode}: 恢复旧备份+推进水位后窗口普通条仍无 kind`);
      const recoveredTarget = store.getMaterialized(legacyTarget.id);
      assert.equal(recoveredTarget?.protectionKind, 'latest-user', `${mode}: 恢复后台账后真实旧保护条仍自动恢复同 kind`);
      const positiveAfter = JSON.parse(await fs.readFile(kindsPath, 'utf8'));
      assert.equal(positiveAfter.kinds[legacyTarget.id], 'latest-user');
      assert.equal(Object.hasOwn(positiveAfter.kinds, windowEntry.id), false, `${mode}: 窗口普通条不进正向标签`);

      // 用窗口普通条的同标题跑真实周期：目标无 kind，绝不授覆盖；真实未覆盖仍 unacceptable loss。
      await store.expire(legacyTarget.id);
      const probeCycle = `g2-r6-dedupe-probe-${mode}`;
      const probe = store.protectSync({
        cycleKey: probeCycle,
        items: [{ type: 'fact', title: targetTitle, detail: 'probe latest title', source: 'session:r6#10', evidence: `compaction:${probeCycle}`, protectionKind: 'latest-user' }],
      });
      assert.equal(probe[0].deduped, true);
      assert.equal(probe[0].dedupedInto, windowEntry.id, `${mode}: 同标题周期确实 dedupe 到窗口普通条`);
      await store.discardProtection(probeCycle);

      const audits = [];
      const rt = runtimeFor(store, audits);
      guard = rt.guard;
      const built2 = makeBuilt(`g2-r6-cycle-${mode}`, { startSeq: 500, summarySeq: 501, checkpointSeq: 502, endSeq: 503 });
      emitWith(rt.handler, liveSession(built2), built2);
      await settleRuntime(guard);
      const latest = latestCheckOf(guard);
      assert.equal(latest?.status, 'fail', `${mode}: 窗口普通条不得被当合法覆盖 target`);
      assert.equal(latest?.coveredByProtection, undefined);
      assert.equal(guard.status.lastReport?.ok, false);
      const losses = lossesOf(audits, `g2-r6-cycle-${mode}`);
      assert.equal(losses.length, 1);
      assert.equal(losses[0].details.disposition, 'unacceptable');
      assert.ok(losses[0].details.failures.includes('latest-user-message'));
    } finally {
      guard?.stop();
      await guard?.flush().catch(() => {});
      await store?.close().catch(() => {});
      await fs.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
    }
  }
});

test('G2/R6 pending 不可用/写失败双错误码：三写操作拒绝且不改 state；pending 损坏/非法项整体 fail-closed、不重写，修复后真实旧条恢复', async () => {
  const base = await tempDir('cg-g2-r6-pending-errors-');
  const rootDir = path.join(base, 'memory');
  let store = null;
  try {
    store = await MemoryStore.open({ rootDir, project: 'test-project' });
    const seedCycle = 'g2-r6-errors-seed';
    const builtSeed = makeBuilt(seedCycle, { startSeq: 100, summarySeq: 101, checkpointSeq: 102, endSeq: 103 });
    const snapshot = snapshotProtection(builtSeed.session);
    const { items, meta } = buildProtectionItems(snapshot, {
      sessionId: 'session-g2', compactionId: seedCycle, cycleKey: seedCycle, manual: true, captureTitle: true,
    });
    const seeds = store.protectSync({
      cycleKey: seedCycle, compactionId: seedCycle, sessionId: 'session-g2',
      items: items.map((item, index) => ({ ...item, protectionKind: meta[index].kind })),
    });
    await store.materializeProtection(seedCycle);
    const legacyTarget = seeds.map((entry) => store.getMaterialized(entry.id)).find((entry) => entry?.protectionKind === 'latest-user');
    assert.ok(legacyTarget);
    const ordinaryForUpdate = await store.create({
      type: 'fact', title: '最后用户消息：窗口内 update 拒绝候选', detail: 'old update candidate',
      source: 'session:r6#u', evidence: 'compaction:fake-update', writer: 'rule', confidence: 0.5, risk: 'low', status: 'proposed',
    });
    const ordinaryForSupersede = await store.create({
      type: 'fact', title: '窗口内 supersede 拒绝旧普通条', detail: 'old supersede candidate',
      source: 'session:r6#s', evidence: 'automation:not-protection', writer: 'rule', risk: 'low',
    });
    const protectionDir = path.join(rootDir, 'protection');
    const kindsPath = path.join(protectionDir, '.entry-kinds');
    const ordinaryPath = path.join(protectionDir, '.ordinary-ids');
    const pendingPath = path.join(protectionDir, '.ordinary-ids.pending');
    const originalNegative = await fs.readFile(ordinaryPath, 'utf8');
    assert.ok(JSON.parse(originalNegative).ids.includes(ordinaryForUpdate.id));
    await store.close();
    store = null;
    await fs.rm(ordinaryPath, { force: true });
    const candidateInput = (title) => ({
      type: 'fact', title, detail: 'ordinary inferable candidate during fail-closed window',
      source: 'session:r6#candidate', evidence: 'compaction:fake-window', writer: 'rule', confidence: 0.5, risk: 'low', status: 'proposed',
    });
    const snapshotState = async () => {
      const topicsDir = path.join(rootDir, 'topics');
      const topicNames = (await fs.readdir(topicsDir)).filter((name) => name.endsWith('.md')).sort();
      const topics = {};
      for (const name of topicNames) topics[name] = await fs.readFile(path.join(topicsDir, name), 'utf8');
      return { entries: store.entries(), topics };
    };

    // ORDINARY_PROVENANCE_UNAVAILABLE：pending 在 open 时即不可用（路径是目录 → read/解析失败）。
    await fs.mkdir(pendingPath, { recursive: true });
    store = await MemoryStore.open({ rootDir, project: 'test-project' });
    assert.ok(store.warnings.some((line) => line.includes('ordinary pending ids ledger ignored')));
    const beforeUnavailable = await snapshotState();
    await assert.rejects(
      store.create(candidateInput('最后用户消息：不可用窗口拒绝 create')),
      (error) => error?.code === 'ORDINARY_PROVENANCE_UNAVAILABLE',
    );
    await assert.rejects(
      store.update(ordinaryForUpdate.id, { detail: 'must not update while pending unavailable' }),
      (error) => error?.code === 'ORDINARY_PROVENANCE_UNAVAILABLE',
    );
    await assert.rejects(
      store.supersede(ordinaryForSupersede.id, candidateInput('最后用户消息：不可用窗口拒绝 supersede')),
      (error) => error?.code === 'ORDINARY_PROVENANCE_UNAVAILABLE',
    );
    assert.deepEqual(await snapshotState(), beforeUnavailable, '不可用拒绝不得改 entries/topics');
    assert.equal(store.getMaterialized(ordinaryForUpdate.id)?.detail, 'old update candidate');
    assert.equal(store.getMaterialized(ordinaryForSupersede.id)?.status, 'active');
    await assert.rejects(fs.access(ordinaryPath), /ENOENT/);
    await store.close();
    store = null;
    await fs.rm(pendingPath, { recursive: true, force: true });

    // ORDINARY_PROVENANCE_PENDING：open 时 pending 可用，随后写操作尝试落盘失败（被目录占位）。
    store = await MemoryStore.open({ rootDir, project: 'test-project' });
    assert.equal(store.warnings.some((line) => line.includes('ordinary pending ids ledger ignored')), false);
    await fs.mkdir(pendingPath, { recursive: true });
    const beforePendingFailure = await snapshotState();
    await assert.rejects(
      store.create(candidateInput('最后用户消息：写失败窗口拒绝 create')),
      (error) => error?.code === 'ORDINARY_PROVENANCE_PENDING',
    );
    await assert.rejects(
      store.update(ordinaryForUpdate.id, { detail: 'must not update while pending write fails' }),
      (error) => error?.code === 'ORDINARY_PROVENANCE_PENDING',
    );
    await assert.rejects(
      store.supersede(ordinaryForSupersede.id, candidateInput('最后用户消息：写失败窗口拒绝 supersede')),
      (error) => error?.code === 'ORDINARY_PROVENANCE_PENDING',
    );
    assert.deepEqual(await snapshotState(), beforePendingFailure, 'pending 写失败拒绝不得改 entries/topics');
    assert.equal(store.getMaterialized(ordinaryForUpdate.id)?.detail, 'old update candidate');
    assert.equal(store.getMaterialized(ordinaryForSupersede.id)?.status, 'active');
    await assert.rejects(fs.access(ordinaryPath), /ENOENT/);
    await store.close();
    store = null;
    await fs.rm(pendingPath, { recursive: true, force: true });

    // 恢复健康负向，但 pending 损坏/含非法项 → 整体停推断（含未标正向的真实旧条也暂不授）、不合并/不重写 pending、拒绝潜在可推断写；删除坏 pending 后恢复。
    await fs.writeFile(ordinaryPath, originalNegative, 'utf8');
    for (const corruptPending of ['{ not-valid-pending-json', `${JSON.stringify({ version: 1, ids: [123, 'bad-id'] }, null, 2)}\n`]) {
      const positiveDoc = JSON.parse(await fs.readFile(kindsPath, 'utf8'));
      delete positiveDoc.kinds[legacyTarget.id];
      await fs.writeFile(kindsPath, `${JSON.stringify(positiveDoc, null, 2)}\n`, 'utf8');
      await fs.writeFile(pendingPath, corruptPending, 'utf8');
      const healthyBefore = await fs.readFile(ordinaryPath, 'utf8');
      store = await MemoryStore.open({ rootDir, project: 'test-project' });
      assert.equal(store.status.writable, true);
      assert.ok(store.warnings.some((line) => line.includes('ordinary pending ids ledger')));
      assert.equal(store.getMaterialized(legacyTarget.id)?.protectionKind, undefined, 'pending 损坏时整体停推断，真实旧条本次也不授');
      assert.equal(await fs.readFile(pendingPath, 'utf8'), corruptPending, '损坏 pending 保持原样不重写/不清理');
      assert.equal(await fs.readFile(ordinaryPath, 'utf8'), healthyBefore, 'pending 损坏时不合并/不改健康负向');
      const beforeCorruptWrite = await snapshotState();
      await assert.rejects(
        store.create(candidateInput('最后用户消息：pending损坏拒绝 create')),
        (error) => error?.code === 'ORDINARY_PROVENANCE_UNAVAILABLE',
      );
      assert.deepEqual(await snapshotState(), beforeCorruptWrite);
      await store.close();
      store = null;
      await fs.rm(pendingPath, { force: true });
      store = await MemoryStore.open({ rootDir, project: 'test-project' });
      assert.equal(store.getMaterialized(legacyTarget.id)?.protectionKind, 'latest-user', '删除损坏 pending 后真实旧条恢复同 kind');
      await store.close();
      store = null;
    }
  } finally {
    await store?.close().catch(() => {});
    await fs.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
  }
});

test('G2/R6 健康主负向写失败：回退 pending 成功可恢复合并；主与 pending 双失败抛 ORDINARY_PROVENANCE_UNPERSISTED 且拒绝、不改 entries/topics', async () => {
  const base = await tempDir('cg-g2-r6-fallback-');
  const rootDir = path.join(base, 'memory');
  let store = null;
  try {
    store = await MemoryStore.open({ rootDir, project: 'test-project' });
    const seedCycle = 'g2-r6-fallback-seed';
    const builtSeed = makeBuilt(seedCycle, { startSeq: 100, summarySeq: 101, checkpointSeq: 102, endSeq: 103 });
    const snapshot = snapshotProtection(builtSeed.session);
    const { items, meta } = buildProtectionItems(snapshot, {
      sessionId: 'session-g2', compactionId: seedCycle, cycleKey: seedCycle, manual: true, captureTitle: true,
    });
    const seeds = store.protectSync({
      cycleKey: seedCycle, compactionId: seedCycle, sessionId: 'session-g2',
      items: items.map((item, index) => ({ ...item, protectionKind: meta[index].kind })),
    });
    await store.materializeProtection(seedCycle);
    const legacyTarget = seeds.map((entry) => store.getMaterialized(entry.id)).find((entry) => entry?.protectionKind === 'latest-user');
    assert.ok(legacyTarget);
    const protectionDir = path.join(rootDir, 'protection');
    const ordinaryPath = path.join(protectionDir, '.ordinary-ids');
    const pendingPath = path.join(protectionDir, '.ordinary-ids.pending');
    const watermarkPath = path.join(protectionDir, '.id-watermark');
    const originalNegative = await fs.readFile(ordinaryPath, 'utf8');

    // 主负向被目录占位 → 主写失败；pending 健康 → 提交前回退 pending 成功并 warning。
    await fs.rm(ordinaryPath, { force: true });
    await fs.mkdir(ordinaryPath, { recursive: true });
    const fallbackEntry = await store.create({
      type: 'fact', title: '最后用户消息：主写失败回退 pending 的普通条', detail: 'fallback to pending ordinary entry',
      source: 'session:r6#fallback', evidence: 'compaction:fake-fallback', writer: 'rule', confidence: 0.5, risk: 'low', status: 'proposed',
    });
    assert.ok(Number(fallbackEntry.id.split('-').at(-1)) >= 1000);
    assert.ok(store.warnings.some((line) => line.includes('ordinary ids ledger could not be persisted')));
    assert.ok(store.warnings.some((line) => line.includes('recorded') && line.includes(fallbackEntry.id) && line.includes('.ordinary-ids.pending')));
    const pendingDoc = JSON.parse(await fs.readFile(pendingPath, 'utf8'));
    assert.deepEqual(Object.keys(pendingDoc).sort(), ['ids', 'version']);
    assert.ok(pendingDoc.ids.includes(fallbackEntry.id));
    assert.equal(store.getMaterialized(fallbackEntry.id)?.protectionKind, undefined);
    assert.equal((await fs.stat(ordinaryPath)).isDirectory(), true, '主写失败路径仍保留目录占位未被替换');

    // 真实保护推进水位；关闭后修复主负向为旧合法备份，pending 留存 → 重开合并、普通条排除、旧真条恢复。
    const windowCycle = 'g2-r6-fallback-advance';
    const adv = store.protectSync({
      cycleKey: windowCycle,
      items: [{ type: 'criterion', title: '规则在场：回退后水位推进', detail: 'AGENTS.md', source: 'session:r6#adv', evidence: `compaction:${windowCycle}`, protectionKind: 'rules' }],
    });
    await store.materializeProtection(windowCycle);
    assert.ok(JSON.parse(await fs.readFile(watermarkPath, 'utf8')).dates[fallbackEntry.id.split('-')[1]] > Number(fallbackEntry.id.split('-').at(-1)));
    await store.close();
    store = null;
    await fs.rm(ordinaryPath, { recursive: true, force: true });
    await fs.writeFile(ordinaryPath, originalNegative, 'utf8');
    store = await MemoryStore.open({ rootDir, project: 'test-project' });
    const merged = JSON.parse(await fs.readFile(ordinaryPath, 'utf8'));
    assert.ok(merged.ids.includes(fallbackEntry.id), '回退 pending 后恢复旧备份重开合并了 fallback 普通 ID');
    await assert.rejects(fs.access(pendingPath), /ENOENT/);
    assert.equal(store.getMaterialized(fallbackEntry.id)?.protectionKind, undefined);
    assert.equal(store.getMaterialized(legacyTarget.id)?.protectionKind, 'latest-user');

    // 双失败：主负向与 pending 都被目录占位。写前拒绝，抛 ORDINARY_PROVENANCE_UNPERSISTED，不改 entries/topics。
    const topicsDir = path.join(rootDir, 'topics');
    const topicBefore = {};
    for (const name of (await fs.readdir(topicsDir)).filter((item) => item.endsWith('.md')).sort()) {
      topicBefore[name] = await fs.readFile(path.join(topicsDir, name), 'utf8');
    }
    const entriesBefore = store.entries();
    await fs.rm(ordinaryPath, { force: true });
    await fs.mkdir(ordinaryPath, { recursive: true });
    await fs.mkdir(pendingPath, { recursive: true });
    await assert.rejects(
      store.create({
        type: 'fact', title: '最后用户消息：双失败必须拒绝的普通条', detail: 'dual failure ordinary candidate',
        source: 'session:r6#dual', evidence: 'compaction:fake-dual', writer: 'rule', confidence: 0.5, risk: 'low', status: 'proposed',
      }),
      (error) => error?.code === 'ORDINARY_PROVENANCE_UNPERSISTED',
    );
    assert.deepEqual(store.entries(), entriesBefore, '双失败拒绝不得修改内存 entries');
    for (const [name, before] of Object.entries(topicBefore)) {
      assert.equal(await fs.readFile(path.join(topicsDir, name), 'utf8'), before, `双失败拒绝不得改写 topics/${name}`);
    }
    assert.equal((await fs.stat(ordinaryPath)).isDirectory(), true);
    assert.equal((await fs.stat(pendingPath)).isDirectory(), true);
    assert.ok(store.warnings.filter((line) => line.includes('could not be persisted')).length >= 2);
  } finally {
    await store?.close().catch(() => {});
    await fs.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
  }
});

test('G2/B1 在途保护条与公开 create 不撞号：普通条避开未物化保护 ID，materialize 不跳过真保护，重开标签一致，真实周期由真保护覆盖而非普通条', async () => {
  const base = await tempDir('cg-g2-b1-');
  const rootDir = path.join(base, 'memory');
  let store = null;
  let guard = null;
  try {
    store = await MemoryStore.open({ rootDir, project: 'test-project' });
    const seedBuilt = makeBuilt('b1-seed', { startSeq: 100, summarySeq: 101, checkpointSeq: 102, endSeq: 103 });
    const targetTitle = latestTitleOf(seedBuilt, 'session-g2');
    assert.ok(targetTitle);
    const c1 = store.protectSync({
      cycleKey: 'b1-c1', compactionId: 'b1-c1', sessionId: 'session-g2',
      items: [{
        type: 'criterion', title: '规则在场：AGENTS.md', detail: 'AGENTS.md', source: 'session:b1#1',
        evidence: 'compaction:b1-c1', protectionKind: 'rules',
      }],
    });
    assert.equal((await store.materializeProtection('b1-c1')).moved, 1);

    // c2 真实保护 journal 尚未物化，已占保护 ID/正向标签/水位。
    const c2 = store.protectSync({
      cycleKey: 'b1-c2', compactionId: 'b1-c2', sessionId: 'session-g2',
      items: [{
        type: 'fact', title: targetTitle, detail: 'b1 genuine pending latest protection', source: 'session:b1#2',
        evidence: 'compaction:b1-c2', protectionKind: 'latest-user',
      }],
    });
    assert.equal(c2.length, 1);
    assert.equal(c2[0].deduped, undefined);
    assert.equal(store.getMaterialized(c2[0].id), null, 'c2 仅在途 pending，不在 #entries');

    // 公开 create 的普通条必须避开在途 c2，而不是拿同一 ID 并因正向标签被当成 already。
    const ordinary = await store.create({
      type: 'fact', title: '最后用户消息：B1 同结构普通条（不同初始标题）', detail: 'ordinary public rule automation, NOT protection',
      source: 'session:b1#ordinary', evidence: 'ordinary:not-compaction', writer: 'rule', confidence: 0.5, risk: 'low',
    });
    assert.notEqual(ordinary.id, c2[0].id, '普通 create 不得与在途保护条撞 ID');
    const seq = (id) => Number(id.split('-').at(-1));
    assert.ok(seq(ordinary.id) > seq(c2[0].id), `普通取号应避开在途保护：ordinary=${ordinary.id} pending=${c2[0].id}`);
    assert.equal(ordinary.protectionKind, undefined);
    assert.equal(Object.hasOwn(store.getMaterialized(c2[0].id) ?? {}, 'id'), false);
    const negativeBefore = JSON.parse(await fs.readFile(path.join(rootDir, 'protection', '.ordinary-ids'), 'utf8'));
    assert.ok(negativeBefore.ids.includes(ordinary.id), '普通条进入负向台账');
    assert.equal(negativeBefore.ids.includes(c2[0].id), false, '在途保护 ID 不进负向台账');

    // 物化 c2 必须真正移动真保护，不得因普通条占同号而静默跳过；journal 只保留一份、普通条仍在。
    const materialized = await store.materializeProtection('b1-c2');
    assert.equal(materialized.moved, 1);
    assert.deepEqual(materialized.ids, [c2[0].id]);
    assert.deepEqual(materialized.conflicts, []);
    assert.equal(materialized.skipped, 0);
    const genuineAfterMaterialize = store.getMaterialized(c2[0].id);
    assert.equal(genuineAfterMaterialize?.title, targetTitle);
    assert.equal(genuineAfterMaterialize?.protectionKind, 'latest-user');

    // 普通条已经负向，即使随后改成同标题也不能抢走后续真实保护的 dedupe；优先命中真保护 c2。
    await store.update(ordinary.id, { title: targetTitle });
    const c3 = store.protectSync({
      cycleKey: 'b1-c3', compactionId: 'b1-c3', sessionId: 'session-g2',
      items: [{
        type: 'fact', title: targetTitle, detail: 'b1 next cycle latest', source: 'session:b1#3',
        evidence: 'compaction:b1-c3', protectionKind: 'latest-user',
      }],
    });
    assert.equal(c3[0].deduped, true);
    assert.equal(c3[0].dedupedInto, c2[0].id, '同标题保护 dedupe 必须优先真实保护条，而非负向普通条');
    assert.notEqual(c3[0].dedupedInto, ordinary.id);
    const c3mat = await store.materializeProtection('b1-c3');
    assert.deepEqual(c3mat.dedupedIds, [c3[0].id]);
    assert.deepEqual(c3mat.ids, []);
    await store.close();
    store = null;

    // 重开标签一致：真保护保持 latest-user，普通条仍无 kind、只进负向，不进正向 sidecar。
    store = await MemoryStore.open({ rootDir, project: 'test-project' });
    assert.equal(store.getMaterialized(c2[0].id)?.protectionKind, 'latest-user');
    assert.equal(store.getMaterialized(c2[0].id)?.title, targetTitle);
    assert.equal(store.getMaterialized(ordinary.id)?.protectionKind, undefined, '重开普通条不因历史同号拿保护 kind');
    const kinds = JSON.parse(await fs.readFile(path.join(rootDir, 'protection', '.entry-kinds'), 'utf8'));
    assert.equal(kinds.kinds[c2[0].id], 'latest-user');
    assert.equal(Object.hasOwn(kinds.kinds, ordinary.id), false);
    const negative = JSON.parse(await fs.readFile(path.join(rootDir, 'protection', '.ordinary-ids'), 'utf8'));
    assert.ok(negative.ids.includes(ordinary.id));
    assert.equal(negative.ids.includes(c2[0].id), false);

    // 真实 CompressionGuard 周期：latest 由真正的 c2 保护条覆盖（不是普通条）；无假 pass、无漏保护。
    const audits = [];
    const rt = runtimeFor(store, audits);
    guard = rt.guard;
    const built = makeBuilt('b1-cycle', { startSeq: 500, summarySeq: 501, checkpointSeq: 502, endSeq: 503 });
    emitWith(rt.handler, liveSession(built), built);
    await settleRuntime(guard);
    const latest = latestCheckOf(guard);
    assert.equal(latest?.status, 'pass');
    assert.equal(latest?.coveredByProtection, c2[0].id, '覆盖 target 必须是真实保护条 ID');
    assert.notEqual(latest?.coveredByProtection, ordinary.id);
    assert.equal(guard.status.lastReport?.ok, true);
    assert.deepEqual(lossesOf(audits, 'b1-cycle'), []);
    const covered = audits.filter((item) => item.event === 'protection-covered');
    const coveredIds = covered.flatMap((item) => item.details?.ids ?? []);
    assert.ok(coveredIds.includes(c2[0].id));
    assert.equal(coveredIds.includes(ordinary.id), false, '普通条不得出现在 protection-covered 的 target ids');
    assert.equal(store.getMaterialized(ordinary.id)?.protectionKind, undefined);
  } finally {
    guard?.stop();
    await guard?.flush().catch(() => {});
    await store?.close().catch(() => {});
    await fs.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
  }
});

test('G2/S1 旧根首开三本台账缺失+水位合法：同时初始化合法空主负向，二次启动不误入 fail-closed，真实旧条仍恢复', async () => {
  const base = await tempDir('cg-g2-s1-');
  const rootDir = path.join(base, 'memory');
  let store = null;
  try {
    store = await MemoryStore.open({ rootDir, project: 'test-project' });
    const cycle = 'g2-s1-seed';
    const seeds = store.protectSync({
      cycleKey: cycle, compactionId: cycle, sessionId: 'session-s1',
      items: [{
        type: 'fact', title: '最后用户消息：S1 旧根真实保护种子', detail: 'real legacy protection seed',
        source: 'session:s1#1', evidence: `compaction:${cycle}`, protectionKind: 'latest-user',
      }],
    });
    assert.equal((await store.materializeProtection(cycle)).moved, 1);
    const targetId = seeds[0].id;
    const protectionDir = path.join(rootDir, 'protection');
    await store.close();
    store = null;
    // 模拟旧根：三个 provenance 台账均不存在，只有真实 topics + 合法保护水位。
    for (const name of ['.entry-kinds', '.ordinary-ids', '.ordinary-ids.pending']) {
      await fs.rm(path.join(protectionDir, name), { force: true });
    }
    assert.equal((await fs.stat(path.join(protectionDir, '.id-watermark'))).isFile(), true);

    store = await MemoryStore.open({ rootDir, project: 'test-project' });
    assert.equal(store.getMaterialized(targetId)?.protectionKind, 'latest-user', '首开由水位/结构恢复真实旧条');
    const initializedPositive = JSON.parse(await fs.readFile(path.join(protectionDir, '.entry-kinds'), 'utf8'));
    assert.equal(initializedPositive.kinds[targetId], 'latest-user');
    const initializedOrdinary = JSON.parse(await fs.readFile(path.join(protectionDir, '.ordinary-ids'), 'utf8'));
    assert.deepEqual(Object.keys(initializedOrdinary).sort(), ['ids', 'version']);
    assert.equal(initializedOrdinary.version, 1);
    assert.deepEqual(initializedOrdinary.ids, [], '首开同时落合法空主负向，而非留到二次启动缺文件');
    await assert.rejects(fs.access(path.join(protectionDir, '.ordinary-ids.pending')), /ENOENT/);
    await store.close();
    store = null;

    // 二次启动：主负向存在且合法空，不再进入“正向存在负向缺失”的 fail-closed 窗口；旧真条仍恢复。
    store = await MemoryStore.open({ rootDir, project: 'test-project' });
    assert.equal(store.warnings.some((line) => line.includes('ordinary ids ledger ignored')), false);
    assert.equal(store.warnings.some((line) => line.includes('ordinary pending ids ledger ignored')), false);
    assert.equal(store.getMaterialized(targetId)?.protectionKind, 'latest-user', '二次启动不误入 fail-closed，真实旧条保持恢复');
    const inferableOrdinary = await store.create({
      type: 'fact', title: '最后用户消息：S1 二次启动健康直写', detail: 'ordinary after initialized empty main negative',
      source: 'session:s1#2', evidence: 'ordinary:not-compaction', writer: 'rule', confidence: 0.5, risk: 'low',
    });
    const negativeAfterCreate = JSON.parse(await fs.readFile(path.join(protectionDir, '.ordinary-ids'), 'utf8'));
    assert.ok(negativeAfterCreate.ids.includes(inferableOrdinary.id), '二次启动健康主负向可直接登记，不需 pending');
    await assert.rejects(fs.access(path.join(protectionDir, '.ordinary-ids.pending')), /ENOENT/);
  } finally {
    await store?.close().catch(() => {});
    await fs.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
  }
});

test('G2/R10-1 materialize 幂等：同进程 Promise.all 双调用仅一次 moved，残留同 journal 崩溃重放识别同一保护记录不降级、不归档、不写负向', async () => {
  for (const mode of ['concurrent', 'crash-residual-replay']) {
    const base = await tempDir(`cg-g2-r10-${mode}-`);
    const rootDir = path.join(base, 'memory');
    const protectionDir = path.join(rootDir, 'protection');
    let store = null;
    let guard = null;
    try {
      store = await MemoryStore.open({ rootDir, project: 'test-project' });
      const builtSeed = makeBuilt(`r10-${mode}-seed`, { startSeq: 100, summarySeq: 101, checkpointSeq: 102, endSeq: 103 });
      const title = latestTitleOf(builtSeed, 'session-g2');
      const cycle = `r10-${mode}`;
      const made = store.protectSync({
        cycleKey: cycle, compactionId: cycle, sessionId: 'session-g2',
        items: [{
          type: 'fact', title, detail: `R10 genuine protection ${mode}`, source: 'session:r10#1',
          evidence: `compaction:${cycle}`, protectionKind: 'latest-user',
        }],
      });
      const id = made[0].id;
      const journalPath = path.join(protectionDir, (await fs.readdir(protectionDir)).find((name) => name.endsWith('.json')));
      const originalJournal = await fs.readFile(journalPath);

      let r1;
      let r2;
      if (mode === 'concurrent') {
        const p1 = store.materializeProtection(cycle);
        const p2 = store.materializeProtection(cycle);
        [r1, r2] = await Promise.all([p1, p2]);
      } else {
        r1 = await store.materializeProtection(cycle);
        assert.equal(r1.moved, 1);
        assert.equal(store.getMaterialized(id)?.protectionKind, 'latest-user');
        await assert.rejects(fs.access(journalPath), /ENOENT/);
        await store.close();
        store = null;
        // 崩溃窗口：topic/水位/正向已落盘，仅 journal 尚未删除 → 写回同一原始 journal 字节并 reopen 自动重放。
        await fs.writeFile(journalPath, originalJournal);
        store = await MemoryStore.open({ rootDir, project: 'test-project' });
        r2 = await store.materializeProtection(cycle);
      }
      assert.equal(r1.moved, 1, `${mode}: 首次 moved=1`);
      assert.deepEqual(r1.ids, [id]);
      assert.deepEqual(r1.conflicts, []);
      assert.equal(r2.moved, 0, `${mode}: 重入/重放第二笔无重复移动`);
      assert.deepEqual(r2.ids, []);
      assert.deepEqual(r2.conflicts ?? [], []);
      assert.equal(r2.archived, undefined, `${mode}: 不产生归档成功假象`);
      assert.equal(r2.archiveFailed, undefined);
      assert.equal(store.getMaterialized(id)?.protectionKind, 'latest-user', `${mode}: 真保护 kind 保持`);
      assert.equal(store.getMaterialized(id)?.title, title);
      const kinds = JSON.parse(await fs.readFile(path.join(protectionDir, '.entry-kinds'), 'utf8'));
      assert.equal(kinds.kinds[id], 'latest-user', `${mode}: 正向标签保持`);
      const negative = JSON.parse(await fs.readFile(path.join(protectionDir, '.ordinary-ids'), 'utf8'));
      assert.equal(negative.ids.includes(id), false, `${mode}: 真保护不得写进普通负向`);
      const orphanDir = path.join(protectionDir, 'orphaned');
      const orphans = await fs.readdir(orphanDir).catch(() => []);
      assert.deepEqual(orphans.filter((name) => name.endsWith('.json')), [], `${mode}: 无冲突归档`);
      assert.equal(store.warnings.some((line) => line.includes('conflicts with an existing materialized entry') || line.includes('unreadable entries')), false, `${mode}: 无冲突/skipped 警告`);
      await assert.rejects(fs.access(journalPath), /ENOENT/);

      const audits = [];
      const rt = runtimeFor(store, audits);
      guard = rt.guard;
      const built = makeBuilt(`r10-${mode}-cycle`, { startSeq: 500, summarySeq: 501, checkpointSeq: 502, endSeq: 503 });
      emitWith(rt.handler, liveSession(built), built);
      await settleRuntime(guard);
      const latest = latestCheckOf(guard);
      assert.equal(latest?.status, 'pass', `${mode}: 真实周期 latest pass`);
      assert.equal(latest?.coveredByProtection, id, `${mode}: 覆盖 target 仍是已物化真保护`);
      assert.equal(guard.status.lastReport?.ok, true);
      assert.deepEqual(lossesOf(audits, `r10-${mode}-cycle`), []);
    } finally {
      guard?.stop();
      await guard?.flush().catch(() => {});
      await store?.close().catch(() => {});
      await fs.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
    }
  }
});

test('G2/R10-1 真冲突仍降级普通 owner 并整册归档留审；混合 journal 已物化同记录不误归档，归档首次失败可重试且报告真实 archiveFile', async () => {
  const base = await tempDir('cg-g2-r10-conflict-');
  const rootDir = path.join(base, 'memory');
  const protectionDir = path.join(rootDir, 'protection');
  let store = null;
  let guard = null;
  try {
    store = await MemoryStore.open({ rootDir, project: 'test-project' });
    const seedBuilt = makeBuilt('r10-conflict-seed', { startSeq: 100, summarySeq: 101, checkpointSeq: 102, endSeq: 103 });
    const targetTitle = latestTitleOf(seedBuilt, 'session-g2');
    const baseline = store.protectSync({
      cycleKey: 'r10-baseline', items: [{
        type: 'criterion', title: '规则在场：AGENTS.md', detail: 'AGENTS.md', source: 'session:r10#base',
        evidence: 'compaction:r10-baseline', protectionKind: 'rules',
      }],
    });
    await store.materializeProtection('r10-baseline');
    const conflictCycle = 'r10-conflict-mixed';
    const pending = store.protectSync({
      cycleKey: conflictCycle, sessionId: 'session-g2',
      items: [
        { type: 'fact', title: targetTitle, detail: 'incoming genuine protection colliding with ordinary owner', source: 'session:r10#incoming', evidence: `compaction:${conflictCycle}`, protectionKind: 'latest-user' },
        { type: 'criterion', title: '规则在场：R10混合册独立真保护B', detail: 'AGENTS.md second', source: 'session:r10#second', evidence: `compaction:${conflictCycle}`, protectionKind: 'rules' },
      ],
    });
    const incomingId = pending[0].id;
    const secondId = pending[1].id;
    const ownerTitle = '最后用户消息：R10 普通 owner 不撞待物化标题';
    const owner = await store.create({
      type: 'fact', title: ownerTitle, detail: 'ordinary owner that must never be overwritten or labeled',
      source: 'session:r10#owner', evidence: 'ordinary:not-compaction', writer: 'rule', confidence: 0.5, risk: 'low',
    });
    assert.equal(pending[0].deduped, undefined, '普通 owner 通过不同标题创建，首条真保护仍在途未去重');
    assert.equal(pending[1].deduped, undefined, '第二条真保护使用独立标题，在途未去重');
    const journalPath = path.join(protectionDir, (await fs.readdir(protectionDir)).find((name) => name.endsWith('.json')));
    await store.close();
    store = null;

    // 制造审核 D 型旧损坏夹具：journal 第一条冒用普通 owner 的 ID，正向标签误含该 ID；第二条是正常新真保护（混合整册）。
    const journal = JSON.parse(await fs.readFile(journalPath, 'utf8'));
    assert.equal(journal.entries[0].id, incomingId);
    journal.entries[0].id = owner.id;
    journal.dedupedIds = Array.isArray(journal.dedupedIds) ? journal.dedupedIds : [];
    await fs.writeFile(journalPath, `${JSON.stringify(journal, null, 2)}\n`, 'utf8');
    const kindsPath = path.join(protectionDir, '.entry-kinds');
    const kindsDoc = JSON.parse(await fs.readFile(kindsPath, 'utf8'));
    delete kindsDoc.kinds[incomingId];
    kindsDoc.kinds[owner.id] = 'latest-user';
    await fs.writeFile(kindsPath, `${JSON.stringify(kindsDoc, null, 2)}\n`, 'utf8');
    const orphanedPath = path.join(protectionDir, 'orphaned');
    await fs.writeFile(orphanedPath, 'block archive directory creation for first retry attempt', 'utf8');

    // 首次 open 自动物化：第二条正常 moved；第一条真冲突显式警告，但归档目录被文件阻断 → archived 不得假真，journal 留在盘上待重试。
    store = await MemoryStore.open({ rootDir, project: 'test-project' });
    assert.ok(store.warnings.some((line) => line.includes('conflicts with an existing materialized entry') && line.includes(owner.id)));
    assert.ok(store.warnings.some((line) => line.includes('could not be archived')));
    assert.equal(store.getMaterialized(owner.id)?.title, ownerTitle);
    assert.equal(store.getMaterialized(owner.id)?.detail, 'ordinary owner that must never be overwritten or labeled');
    assert.equal(store.getMaterialized(owner.id)?.protectionKind, undefined, '真冲突 owner 不得带保护 kind');
    assert.equal(store.getMaterialized(secondId)?.protectionKind, 'rules', '混合册正常第二条真保护成功 moved');
    const positiveAfterConflict = JSON.parse(await fs.readFile(kindsPath, 'utf8'));
    assert.equal(Object.hasOwn(positiveAfterConflict.kinds, owner.id), false, '清除陈旧误标签');
    assert.equal(positiveAfterConflict.kinds[secondId], 'rules');
    assert.equal(positiveAfterConflict.kinds[baseline[0].id], 'rules');
    const negativeAfterConflict = JSON.parse(await fs.readFile(path.join(protectionDir, '.ordinary-ids'), 'utf8'));
    assert.ok(negativeAfterConflict.ids.includes(owner.id));
    assert.equal(negativeAfterConflict.ids.includes(incomingId), false);
    assert.equal(negativeAfterConflict.ids.includes(secondId), false);
    assert.equal((await fs.stat(orphanedPath)).isFile(), true, '首次归档失败：未产生 orphan 副本');
    assert.equal(existsSync(journalPath), true, '首次归档失败：源 journal 未删除，可重试');

    // 修复归档路径后重试同 journal：真冲突仍报告；混合册第二条已物化同记录识别为 alreadyMaterialized，不归档为冲突；最终真实 archiveFile 存在。
    await fs.rm(orphanedPath, { force: true });
    const retry = await store.materializeProtection(conflictCycle);
    assert.equal(retry.archived, true);
    assert.equal(typeof retry.archiveFile, 'string');
    assert.equal(existsSync(retry.archiveFile), true, 'archived:true 必须伴随真实存在的 archiveFile');
    assert.deepEqual(retry.conflicts, [owner.id]);
    assert.equal(retry.moved, 0);
    assert.deepEqual(retry.alreadyMaterialized, [secondId], '混合册中同一已物化保护记录幂等识别，不误判冲突');
    const archivedDoc = JSON.parse(await fs.readFile(retry.archiveFile, 'utf8'));
    assert.equal(archivedDoc.entries.length, 2, '整册归档保留冲突条与同册正常条供审计');
    assert.equal(archivedDoc.entries[0].id, owner.id);
    assert.equal(archivedDoc.entries[1].id, secondId);
    assert.equal(archivedDoc.archiveReason, 'materialize-id-conflict');
    assert.equal(archivedDoc.status, 'unknown');
    assert.equal(existsSync(journalPath), false, '重试归档成功后源 journal 删除');
    assert.equal((await fs.readdir(orphanedPath)).filter((name) => name.endsWith('.json')).length, 1);

    // 重开不再产生冲突/归档/改写；owner 仍无 kind/负向，真保护第二/基线仍保留；随后真实周期由本周期新真保护覆盖，绝不授 owner。
    await store.close();
    store = await MemoryStore.open({ rootDir, project: 'test-project' });
    assert.equal(store.warnings.some((line) => line.includes('conflicts with an existing materialized entry')), false);
    assert.equal(store.getMaterialized(owner.id)?.protectionKind, undefined);
    assert.equal(store.getMaterialized(owner.id)?.detail, 'ordinary owner that must never be overwritten or labeled');
    assert.equal(store.getMaterialized(secondId)?.protectionKind, 'rules');
    assert.equal(store.getMaterialized(baseline[0].id)?.protectionKind, 'rules');
    const audits = [];
    const rt = runtimeFor(store, audits);
    guard = rt.guard;
    const built = makeBuilt('r10-after-conflict-cycle', { startSeq: 500, summarySeq: 501, checkpointSeq: 502, endSeq: 503 });
    emitWith(rt.handler, liveSession(built), built);
    await settleRuntime(guard);
    const latest = latestCheckOf(guard);
    assert.equal(latest?.status, 'pass');
    assert.ok(latest?.coveredByProtection !== owner.id, '覆盖不得指向冲突普通 owner');
    assert.match(String(latest?.coveredByProtection), /^MEM-/);
    assert.equal(guard.status.lastReport?.ok, true);
    assert.deepEqual(lossesOf(audits, 'r10-after-conflict-cycle'), []);
    const coveredIds = audits.filter((item) => item.event === 'protection-covered').flatMap((item) => item.details?.ids ?? []);
    assert.equal(coveredIds.includes(owner.id), false);
    assert.ok(coveredIds.includes(latest.coveredByProtection));
  } finally {
    guard?.stop();
    await guard?.flush().catch(() => {});
    await store?.close().catch(() => {});
    await fs.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
  }
});

test('G2/R11-FP 合法编辑 evidence/source 后残留旧 journal 重放：不可变身份仍判同一保护记录，kind/正向保持、无负向/归档，真实周期 pass', async () => {
  for (const mode of ['evidence-edited', 'source-edited', 'both-edited']) {
    const base = await tempDir(`cg-g2-r11-${mode}-`);
    const rootDir = path.join(base, 'memory');
    const protectionDir = path.join(rootDir, 'protection');
    let store = null;
    let guard = null;
    try {
      store = await MemoryStore.open({ rootDir, project: 'test-project' });
      const builtSeed = makeBuilt(`r11-${mode}-seed`, { startSeq: 100, summarySeq: 101, checkpointSeq: 102, endSeq: 103 });
      const title = latestTitleOf(builtSeed, 'session-g2');
      const cycle = `r11-${mode}`;
      const made = store.protectSync({
        cycleKey: cycle, compactionId: cycle, sessionId: 'session-g2',
        items: [{
          type: 'fact', title, detail: `R11 legal edit protection ${mode}`, source: 'session:t3#evupdate-original',
          evidence: `compaction:${cycle}-old`, protectionKind: 'latest-user',
        }],
      });
      const id = made[0].id;
      const journalPath = path.join(protectionDir, (await fs.readdir(protectionDir)).find((name) => name.endsWith('.json')));
      const originalJournal = await fs.readFile(journalPath);
      assert.equal((await store.materializeProtection(cycle)).moved, 1);

      const patch = {};
      if (mode === 'evidence-edited' || mode === 'both-edited') patch.evidence = 'compaction:edited';
      if (mode === 'source-edited' || mode === 'both-edited') patch.source = 'session:t3#evupdate-edited-source';
      const edited = await store.update(id, patch);
      assert.equal(edited.protectionKind, 'latest-user', `${mode}: 合法 update 后仍保护条`);
      if (patch.evidence !== undefined) assert.equal(edited.evidence, patch.evidence);
      if (patch.source !== undefined) assert.equal(edited.source, patch.source);
      await store.close();
      store = null;

      // 模拟删 journal 前崩溃：旧 journal 字节回来，但 owner 已被合法编辑了可变 evidence/source。
      await fs.writeFile(journalPath, originalJournal);
      store = await MemoryStore.open({ rootDir, project: 'test-project' });
      assert.equal(store.warnings.some((line) => line.includes('conflicts with an existing materialized entry') || line.includes('unreadable entries')), false, `${mode}: 重放不得误报冲突/skipped`);
      const owner = store.getMaterialized(id);
      assert.equal(owner?.protectionKind, 'latest-user', `${mode}: 合法编辑后重放旧 journal 仍保持 kind`);
      if (patch.evidence !== undefined) assert.equal(owner?.evidence, patch.evidence, `${mode}: 不被旧 journal 回滚 evidence`);
      if (patch.source !== undefined) assert.equal(owner?.source, patch.source, `${mode}: 不被旧 journal 回滚 source`);
      const kinds = JSON.parse(await fs.readFile(path.join(protectionDir, '.entry-kinds'), 'utf8'));
      assert.equal(kinds.kinds[id], 'latest-user', `${mode}: 正向标签保持`);
      const negative = JSON.parse(await fs.readFile(path.join(protectionDir, '.ordinary-ids'), 'utf8'));
      assert.equal(negative.ids.includes(id), false, `${mode}: 真保护不得写负向`);
      const orphans = await fs.readdir(path.join(protectionDir, 'orphaned')).catch(() => []);
      assert.deepEqual(orphans.filter((name) => name.endsWith('.json')), [], `${mode}: 不得产生冲突归档`);
      await assert.rejects(fs.access(journalPath), /ENOENT/);
      const again = await store.materializeProtection(cycle);
      assert.equal(again.moved, 0);
      assert.deepEqual(again.conflicts ?? [], []);

      const audits = [];
      const rt = runtimeFor(store, audits);
      guard = rt.guard;
      const built = makeBuilt(`r11-${mode}-cycle`, { startSeq: 500, summarySeq: 501, checkpointSeq: 502, endSeq: 503 });
      emitWith(rt.handler, liveSession(built), built);
      await settleRuntime(guard);
      const latest = latestCheckOf(guard);
      assert.equal(latest?.status, 'pass', `${mode}: 真实周期 latest pass`);
      assert.equal(latest?.coveredByProtection, id, `${mode}: 覆盖 target 仍该真保护`);
      assert.equal(guard.status.lastReport?.ok, true);
      assert.deepEqual(lossesOf(audits, `r11-${mode}-cycle`), []);
    } finally {
      guard?.stop();
      await guard?.flush().catch(() => {});
      await store?.close().catch(() => {});
      await fs.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
    }
  }
});
