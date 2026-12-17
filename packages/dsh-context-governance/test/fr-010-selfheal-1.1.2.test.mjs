/**
 * FR-010（1.1.2）：self-heal pending 按原始事件 seq/顺序对账。
 * 覆盖 late report：宿主下一完整 turn 的自愈事件已先到、compaction/end 的登记后才到；
 * pending 登记时不能拿「当刻 surface 最大 seq」作边界，必须回查 end 原始 seq 之后的第一个完整 turn。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { CompressionGuard } from '../src/compress/runtime.js';
import { MemoryStore } from '../src/memory/store.js';
import { FIVE_SECTION_SUMMARY, agentInstructions, buildCompaction, healthyMessages, skillCatalog } from './compress-helpers.mjs';
import { tempDir } from './helpers.mjs';

const eventOf = (built, type) => built.events.find((item) => item.type === type);
const checkpointOf = (built) => built.events.find(
  (item) => item.type === 'user/message' && item.data.source?.kind === 'compact-checkpoint',
);

function liveSession(built, id = 'session-fr010') {
  const bySeq = new Map(built.events.map((item) => [item.seq, item]));
  const appended = [];
  let nextSeq = 9000;
  return {
    id,
    appended,
    surface: { nodes: [...built.session.surface.nodes] },
    eventAt(seq) { return bySeq.get(seq); },
    append(type, data, opts) {
      const item = { seq: nextSeq, type, data, time: Date.now(), ...opts };
      nextSeq += 1;
      bySeq.set(item.seq, item);
      if (opts?.surfaceOp === 'append') this.surface.nodes.push(item.seq);
      appended.push(item);
      return item;
    },
  };
}

function hostHeal(session, seq, kind) {
  const source = { kind, form: kind === 'skill-catalog' ? 'catalog' : 'instructions' };
  const event = {
    seq, type: 'user/message', time: Date.now(), surfaceOp: 'append',
    data: { role: 'user', id: `heal-${seq}`, content: [{ type: 'text', text: 'current' }], source },
  };
  session.surface.nodes.push(seq);
  return event;
}

function turnEvents(session, turn, startSeq, { heals = [] } = {}) {
  const events = [{ type: 'turn/start', seq: startSeq, data: { turn } }];
  for (const [offset, kind] of heals.entries()) events.push(hostHeal(session, startSeq + 10 + offset, kind));
  events.push({ type: 'turn/end', seq: startSeq + 50, data: { turn, reason: { kind: 'completed' } } });
  for (const event of events) session.surface.nodes.push(event.seq);
  return events;
}

function makeBuilt(compactionId, offsets) {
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

async function harness(built = makeBuilt('cmp-late', {})) {
  const base = await tempDir('cg-fr010-');
  const store = await MemoryStore.open({ rootDir: path.join(base, 'memory'), project: 'test-project' });
  const audits = [];
  const handlers = [];
  const ctx = {
    get() { return undefined; },
    logger: { info() {}, warn() {}, error() {} },
    on(name, handler) { handlers.push({ event: name, handler }); return () => {}; },
  };
  const guard = new CompressionGuard({
    resolveScope: () => ({ mode: 'single-root', root: 'D:/work/fr010', cwd: '', governed: true, skipReason: null, unattributed: false }),
    ctx, hostVersion: '0.3.0-rc.3', store,
    rootAudit: { append() {} },
    audit: { append(eventName, details) { audits.push({ event: eventName, details }); return true; } },
    rootId: 'root-fr010', projectRoot: 'D:/work/fr010', logger: ctx.logger,
  });
  guard.start();
  const session = liveSession(built);
  const handler = handlers[0].handler;
  const cleanup = async () => {
    await guard.flush().catch(() => {});
    guard.stop();
    await store.close().catch(() => {});
    await fs.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
  };
  return { guard, audits, built, session, handler, cleanup, base };
}

/** 宿主已推进到下一完整 turn（含 heal 或空 turn），compaction 事件随后才被治理处理。 */
function deliverLate(handler, session, built, turn, { heals = [] } = {}) {
  const events = turnEvents(session, turn, 300, { heals });
  // 当前真实 surface 已经被宿主的下一 turn 追加；先让宿主事件被治理看到（此时还没有 pending）。
  for (const event of events) handler(session, event);
  // compaction/end 的原始 seq 更小，但治理直到此刻才处理整组压缩事件（原事件 seq 仍保留）。
  handler(session, eventOf(built, 'compaction/start'));
  handler(session, eventOf(built, 'compaction/summary'));
  handler(session, checkpointOf(built));
  session.surface.nodes = [...built.postSurface, ...events.map((event) => event.seq)];
  handler(session, eventOf(built, 'compaction/end'));
}

async function settle(guard) {
  // pending 在 end 收尾 microtask 的第一步就已登记；等微任务/物化/报告收尾。
  await new Promise((resolve) => setTimeout(resolve, 25));
  await guard.flush().catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 5));
  await new Promise((resolve) => setImmediate(resolve));
}

test('FR-010 T1：early wait≥60s 超时后，宿主自愈先到、迟到的 compaction/end 才登记 → 原 seq 对账 verified×2，不产假 missing/loss', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const g = await harness();
  try {
    const waiting = g.guard.waitForReport({ sessionId: 'session-fr010', timeoutMs: 60000 });
    t.mock.timers.tick(60000);
    const timed = await waiting;
    assert.equal(timed.ok, false);
    assert.equal(timed.reason, 'timeout', '60s 未收到报告应明确 timeout，而不是假 ready');
    t.mock.timers.reset();

    deliverLate(g.handler, g.session, g.built, 2, { heals: ['agent-instructions', 'skill-catalog'] });
    await settle(g.guard);

    const verified = g.audits.filter((item) => item.event === 'self-heal-verified');
    assert.equal(verified.length, 2, '两类自愈都应按原始 seq verified');
    assert.deepEqual(verified.map((item) => item.details.kind).sort(), ['agent-instructions', 'skill-catalog']);
    assert.deepEqual(verified.map((item) => item.details.seq).sort((a, b) => a - b), [310, 311]);
    assert.equal(g.audits.some((item) => item.event === 'self-heal-missing'), false, '不得假报 missing');
    assert.equal(g.audits.some((item) => item.event === 'compaction-loss' && item.details?.reason === 'host-self-heal-missing'), false, '不得假报 loss');
    assert.equal(g.session.appended.length, 0, '取消全部自动回注：不因修复 pending 恢复任何注入');
    assert.equal(g.guard.status.lastReport?.ok, true);
  } finally {
    await g.cleanup();
  }
});

test('FR-010 T2：同一下一 turn 前连续两次压缩 → 各自 pending 都有 verified 终态，无假自愈 missing/loss', async () => {
  const g = await harness();
  try {
    const second = makeBuilt('cmp-second', { startSeq: 200, summarySeq: 201, checkpointSeq: 202, endSeq: 203 });
    // 第一次周期先正常登记为 pending（还没到下一 turn）。
    g.handler(g.session, eventOf(g.built, 'compaction/start'));
    g.handler(g.session, eventOf(g.built, 'compaction/summary'));
    g.handler(g.session, checkpointOf(g.built));
    g.session.surface.nodes = [...g.built.postSurface];
    g.handler(g.session, eventOf(g.built, 'compaction/end'));
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(g.audits.filter((item) => item.event === 'self-heal-pending').length, 2, '第一周期 pending×2');
    // 第二次压缩紧接着到来（下一完整 turn 之前）。
    g.session.surface.nodes = [...second.session.surface.nodes];
    g.handler(g.session, eventOf(second, 'compaction/start'));
    g.handler(g.session, eventOf(second, 'compaction/summary'));
    g.handler(g.session, checkpointOf(second));
    g.session.surface.nodes = [...second.postSurface];
    g.handler(g.session, eventOf(second, 'compaction/end'));
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(g.audits.filter((item) => item.event === 'self-heal-pending').length, 4, '第二周期 pending×2');
    // 下一完整 turn 正常自愈：两周期、两 kind 各自 verified/accepted；不得 missing。
    for (const event of turnEvents(g.session, 2, 300, { heals: ['agent-instructions', 'skill-catalog'] })) g.handler(g.session, event);
    await settle(g.guard);
    const pending = g.audits.filter((item) => item.event === 'self-heal-pending');
    assert.equal(pending.length, 4);
    const verified = g.audits.filter((item) => item.event === 'self-heal-verified');
    assert.ok(verified.length >= 4, `每周期每 kind 都应有 verified 终态，实际 ${verified.length}`);
    for (const id of ['cmp-late', 'cmp-second']) {
      for (const kind of ['agent-instructions', 'skill-catalog']) {
        assert.ok(verified.some((item) => item.details.compactionId === id && item.details.kind === kind), `${id}/${kind} 缺终态`);
      }
    }
    assert.equal(g.audits.some((item) => item.event === 'self-heal-missing'), false);
    assert.equal(g.audits.some((item) => item.event === 'compaction-loss' && item.details?.reason === 'host-self-heal-missing'), false);
    const selfHealUnacceptable = g.audits.filter((item) => item.details?.disposition === 'unacceptable'
      && item.details?.reason === 'host-self-heal-missing');
    assert.equal(selfHealUnacceptable.length, 0, JSON.stringify(selfHealUnacceptable));
    assert.equal(g.session.appended.length, 0);
  } finally {
    await g.cleanup();
  }
});

test('FR-010 T3：下个完整 turn 正常 agent-instructions + skill-catalog 两类注入 → verified×2 accepted', async () => {
  const g = await harness();
  try {
    g.handler(g.session, eventOf(g.built, 'compaction/start'));
    g.handler(g.session, eventOf(g.built, 'compaction/summary'));
    g.handler(g.session, checkpointOf(g.built));
    g.session.surface.nodes = [...g.built.postSurface];
    g.handler(g.session, eventOf(g.built, 'compaction/end'));
    await new Promise((resolve) => setTimeout(resolve, 5));
    for (const event of turnEvents(g.session, 2, 300, { heals: ['agent-instructions', 'skill-catalog'] })) g.handler(g.session, event);
    await settle(g.guard);
    const verified = g.audits.filter((item) => item.event === 'self-heal-verified');
    assert.equal(verified.length, 2);
    assert.ok(verified.every((item) => item.details.disposition === 'accepted'));
    assert.deepEqual(verified.map((item) => item.details.kind).sort(), ['agent-instructions', 'skill-catalog']);
    assert.equal(g.audits.some((item) => item.event === 'self-heal-missing'), false);
    assert.equal(g.session.appended.length, 0);
  } finally {
    await g.cleanup();
  }
});

test('FR-010 T4：真实未注入（迟到登记且下一完整 turn 无自愈）→ 仍 missing×2 + loss×2 unacceptable', async () => {
  const g = await harness();
  try {
    deliverLate(g.handler, g.session, g.built, 2, { heals: [] });
    await settle(g.guard);
    const missing = g.audits.filter((item) => item.event === 'self-heal-missing');
    assert.equal(missing.length, 2, '真实未注入仍按两类 missing');
    assert.ok(missing.every((item) => item.details.reason === 'host-self-heal-missing'));
    const loss = g.audits.filter((item) => item.event === 'compaction-loss' && item.details?.reason === 'host-self-heal-missing');
    assert.equal(loss.length, 2);
    assert.ok(loss.every((item) => item.details.disposition === 'unacceptable'));
    assert.equal(g.audits.some((item) => item.event === 'self-heal-verified'), false);
    assert.equal(g.session.appended.length, 0);
  } finally {
    await g.cleanup();
  }
});

test('FR-010 T5/G5：compaction/end 缺 seq 的边界未知存 null——不绑定最早历史 turn/不立即假 missing；后续 turn 正常对账', async () => {
  const g = await harness();
  try {
    // 先有一个已结束且无 heal 的历史 turn（旧实现 endSeq=-1 会把它当“首个后续 turn”并立即假 missing）。
    const historical = turnEvents(g.session, 1, 100, { heals: [] });
    for (const event of historical) g.handler(g.session, event);
    assert.equal(g.audits.some((item) => item.event === 'self-heal-missing'), false);

    g.handler(g.session, eventOf(g.built, 'compaction/start'));
    g.handler(g.session, eventOf(g.built, 'compaction/summary'));
    g.handler(g.session, checkpointOf(g.built));
    g.session.surface.nodes = [...g.built.postSurface, ...historical.map((event) => event.seq)];
    const endWithoutSeq = { ...eventOf(g.built, 'compaction/end') };
    delete endWithoutSeq.seq;
    g.handler(g.session, endWithoutSeq);
    await settle(g.guard);

    assert.equal(g.audits.filter((item) => item.event === 'self-heal-pending').length, 2, '两类仍登记 pending');
    assert.equal(g.audits.some((item) => item.event === 'self-heal-missing'), false, '边界未知不得立即绑定历史 turn 假 missing');
    assert.equal(g.audits.some((item) => item.event === 'self-heal-verified'), false, '不得用历史 heal 错配 verified');

    for (const event of turnEvents(g.session, 2, 300, { heals: ['agent-instructions', 'skill-catalog'] })) g.handler(g.session, event);
    await settle(g.guard);
    const verified = g.audits.filter((item) => item.event === 'self-heal-verified');
    assert.equal(verified.length, 2, '边界未知时等后续 turn/start 绑定，下一 turn 两 heal 均 verified');
    assert.deepEqual(verified.map((item) => item.details.seq).sort((a, b) => a - b), [310, 311]);
    assert.equal(g.audits.some((item) => item.event === 'self-heal-missing'), false);
    assert.equal(g.session.appended.length, 0);
  } finally {
    await g.cleanup();
  }
});

test('FR-010 T6/R3：迟到 ledger 重放与实时路径都保留 form/plugin/changes[].path/digest 并复算 hashMatch=match；不存正文/私有字段', async () => {
  async function runMode(mode) {
    const g = await harness();
    try {
      const marker = 'PRIVATE_BODY_MARKER_MUST_NOT_REACH_AUDIT';
      const content = `${marker}\nAGENTS content line\nsecond line\n`;
      const digest = createHash('sha1').update(content).digest('hex');
      await fs.writeFile(path.join(g.base, 'AGENTS.md'), content, 'utf8');
      g.session.cwd = g.base;
      const mkHeal = (seq, kind) => ({
        seq, type: 'user/message', time: Date.now(), surfaceOp: 'append',
        data: {
          role: 'user', id: `heal-${seq}`,
          content: [{ type: 'text', text: `${marker} current instructions body` }],
          source: {
            kind,
            form: kind === 'skill-catalog' ? 'catalog' : 'instructions',
            plugin: 'host-probe',
            privateBody: marker,
            ...(kind === 'agent-instructions' ? { changes: [{ path: 'AGENTS.md', digest, privateNote: marker }] } : {}),
          },
        },
      });
      const events = [
        { type: 'turn/start', seq: 300, data: { turn: 2 } },
        mkHeal(310, 'agent-instructions'),
        mkHeal(311, 'skill-catalog'),
        { type: 'turn/end', seq: 350, data: { turn: 2, reason: { kind: 'completed' } } },
      ];
      for (const event of events) g.session.surface.nodes.push(event.seq);
      const auditFrom = g.audits.length;
      const deliverCompaction = () => {
        g.handler(g.session, eventOf(g.built, 'compaction/start'));
        g.handler(g.session, eventOf(g.built, 'compaction/summary'));
        g.handler(g.session, checkpointOf(g.built));
        g.session.surface.nodes = [...g.built.postSurface, ...events.map((event) => event.seq)];
        g.handler(g.session, eventOf(g.built, 'compaction/end'));
      };
      if (mode === 'ledger-replay') {
        for (const event of events) g.handler(g.session, event);
        deliverCompaction();
      } else {
        deliverCompaction();
        await settle(g.guard);
        for (const event of events) g.handler(g.session, event);
      }
      await settle(g.guard);
      const audits = g.audits.slice(auditFrom);
      const verified = audits.filter((item) => item.event === 'self-heal-verified');
      const agent = verified.find((item) => item.details.kind === 'agent-instructions');
      const skill = verified.find((item) => item.details.kind === 'skill-catalog');
      assert.equal(agent?.details.form, 'instructions');
      assert.equal(agent?.details.plugin, 'host-probe');
      assert.equal(agent?.details.hashMatch, 'match');
      assert.equal(agent?.details.expected, digest);
      assert.equal(agent?.details.actual, digest);
      assert.equal(agent?.details.disposition, 'accepted');
      assert.equal(skill?.details.form, 'catalog');
      assert.equal(skill?.details.plugin, 'host-probe');
      assert.equal(skill?.details.disposition, 'accepted');
      assert.equal(audits.some((item) => item.event === 'self-heal-unverified'), false, '不得多写假 unverified warn');
      assert.equal(audits.some((item) => item.event === 'self-heal-missing'), false);
      assert.equal(audits.some((item) => item.event === 'compaction-loss' && item.details?.reason === 'host-self-heal-missing'), false);
      for (const item of verified) {
        for (const key of ['content', 'message', 'privateBody', 'privateNote', 'changes']) {
          assert.equal(Object.hasOwn(item.details, key), false, `审计不得保存 ${key}`);
        }
      }
      assert.equal(JSON.stringify(audits).includes('PRIVATE_BODY_MARKER_'), false, '审计不得包含消息正文/来源私有字段');
      return { verified, agent: agent.details, skill: skill.details };
    } finally {
      await g.cleanup();
    }
  }

  const realtime = await runMode('realtime');
  const replay = await runMode('ledger-replay');
  assert.equal(replay.agent.form, realtime.agent.form);
  assert.equal(replay.agent.plugin, realtime.agent.plugin);
  assert.equal(replay.agent.hashMatch, 'match');
  assert.equal(replay.agent.hashMatch, realtime.agent.hashMatch);
  assert.equal(replay.agent.expected, realtime.agent.expected);
  assert.equal(replay.agent.actual, realtime.agent.actual);
  assert.equal(replay.skill.form, realtime.skill.form);
  assert.equal(replay.skill.plugin, realtime.skill.plugin);
});

test('FR-010 R2-1：D2型旧agent+旧skill+较新可见skill共存，仅旧两者shadow→pending仅agent；宿主只重发agent→verified且skill无假missing/loss', async () => {
  const before = [...healthyMessages(), skillCatalog(14, 'old catalog'), skillCatalog(15, 'new catalog')];
  const built = buildCompaction({
    compactionId: 'cmp-d2-shape',
    before,
    summary: FIVE_SECTION_SUMMARY,
    start: 1,
    end: 14,
    manual: true,
    shadowedSeqs: [1, 14],
  });
  const g = await harness(built);
  try {
    g.handler(g.session, eventOf(built, 'compaction/start'));
    g.handler(g.session, eventOf(built, 'compaction/summary'));
    g.handler(g.session, checkpointOf(built));
    g.session.surface.nodes = [...built.postSurface];
    assert.equal(built.postSurface.includes(15), true, '较新skill仍在宿主压缩后surface');
    g.handler(g.session, eventOf(built, 'compaction/end'));
    await settle(g.guard);

    const pending = g.audits.filter((item) => item.event === 'self-heal-pending');
    assert.deepEqual(pending.map((item) => item.details.kind), ['agent-instructions'], '旧skill被取代不应pending');

    // 宿主下一完整turn只重发agent（最新agent被shadow）；较新skill仍可见，宿主按digest不重发catalog。
    for (const event of turnEvents(g.session, 2, 300, { heals: ['agent-instructions'] })) g.handler(g.session, event);
    await settle(g.guard);

    const verified = g.audits.filter((item) => item.event === 'self-heal-verified');
    assert.equal(verified.length, 1);
    assert.equal(verified[0].details.kind, 'agent-instructions');
    assert.equal(verified[0].details.disposition, 'accepted');
    assert.equal(g.audits.some((item) => item.event === 'self-heal-missing'), false, '不得假报skill missing');
    assert.equal(g.audits.some((item) => item.event === 'compaction-loss'
      && item.details?.reason === 'host-self-heal-missing'), false, '不得假报skill loss');
    assert.equal(g.session.appended.length, 0, '不因修复pending恢复任何gov自动回注');
    assert.equal(g.guard.status.lastReport?.ok, true);
  } finally {
    await g.cleanup();
  }
});

test('FR-010 R2-2：最新（唯一）skill副本也被shadow且宿主不重发→仍真实pending、missing、unacceptable loss', async () => {
  const before = [...healthyMessages(), skillCatalog(14, 'only catalog')];
  const built = buildCompaction({
    compactionId: 'cmp-skill-lost',
    before,
    summary: FIVE_SECTION_SUMMARY,
    start: 14,
    end: 14,
    manual: true,
    shadowedSeqs: [14],
  });
  const g = await harness(built);
  try {
    g.handler(g.session, eventOf(built, 'compaction/start'));
    g.handler(g.session, eventOf(built, 'compaction/summary'));
    g.handler(g.session, checkpointOf(built));
    g.session.surface.nodes = [...built.postSurface];
    g.handler(g.session, eventOf(built, 'compaction/end'));
    await settle(g.guard);

    const pending = g.audits.filter((item) => item.event === 'self-heal-pending');
    assert.deepEqual(pending.map((item) => item.details.kind), ['skill-catalog']);

    for (const event of turnEvents(g.session, 2, 300, { heals: [] })) g.handler(g.session, event);
    await settle(g.guard);

    const missing = g.audits.filter((item) => item.event === 'self-heal-missing');
    assert.equal(missing.length, 1);
    assert.equal(missing[0].details.kind, 'skill-catalog');
    assert.equal(missing[0].details.reason, 'host-self-heal-missing');
    assert.equal(missing[0].details.disposition, 'unacceptable');
    const loss = g.audits.filter((item) => item.event === 'compaction-loss'
      && item.details?.reason === 'host-self-heal-missing');
    assert.equal(loss.length, 1);
    assert.equal(loss[0].details.disposition, 'unacceptable');
    assert.equal(g.audits.some((item) => item.event === 'self-heal-verified'), false);
    assert.equal(g.session.appended.length, 0);
  } finally {
    await g.cleanup();
  }
});

test('FR-010 R2-3：最新skill被shadow后宿主真实重发form=catalog→verified accepted，不产missing/loss', async () => {
  const before = [...healthyMessages(), skillCatalog(14, 'only catalog')];
  const built = buildCompaction({
    compactionId: 'cmp-skill-healed',
    before,
    summary: FIVE_SECTION_SUMMARY,
    start: 14,
    end: 14,
    manual: true,
    shadowedSeqs: [14],
  });
  const g = await harness(built);
  try {
    g.handler(g.session, eventOf(built, 'compaction/start'));
    g.handler(g.session, eventOf(built, 'compaction/summary'));
    g.handler(g.session, checkpointOf(built));
    g.session.surface.nodes = [...built.postSurface];
    g.handler(g.session, eventOf(built, 'compaction/end'));
    await settle(g.guard);
    assert.deepEqual(g.audits.filter((item) => item.event === 'self-heal-pending').map((item) => item.details.kind), ['skill-catalog']);

    for (const event of turnEvents(g.session, 2, 300, { heals: ['skill-catalog'] })) g.handler(g.session, event);
    await settle(g.guard);

    const verified = g.audits.filter((item) => item.event === 'self-heal-verified');
    assert.equal(verified.length, 1);
    assert.equal(verified[0].details.kind, 'skill-catalog');
    assert.equal(verified[0].details.form, 'catalog');
    assert.equal(verified[0].details.disposition, 'accepted');
    assert.equal(g.audits.some((item) => item.event === 'self-heal-missing'), false);
    assert.equal(g.audits.some((item) => item.event === 'compaction-loss'
      && item.details?.reason === 'host-self-heal-missing'), false);
    assert.equal(g.session.appended.length, 0);
  } finally {
    await g.cleanup();
  }
});

test('FR-010 R2-4：旧agent/旧skill均有较新同kind可见副本→无pending；走完无自愈完整turn也不得误发missing/loss', async () => {
  const before = [
    ...healthyMessages(),
    skillCatalog(14, 'old catalog'),
    skillCatalog(15, 'new catalog'),
    agentInstructions(16, 'newer rules'),
  ];
  const built = buildCompaction({
    compactionId: 'cmp-all-superseded',
    before,
    summary: FIVE_SECTION_SUMMARY,
    start: 1,
    end: 14,
    manual: true,
    shadowedSeqs: [1, 14],
  });
  const g = await harness(built);
  try {
    g.handler(g.session, eventOf(built, 'compaction/start'));
    g.handler(g.session, eventOf(built, 'compaction/summary'));
    g.handler(g.session, checkpointOf(built));
    g.session.surface.nodes = [...built.postSurface];
    assert.equal(built.postSurface.includes(15), true);
    assert.equal(built.postSurface.includes(16), true);
    g.handler(g.session, eventOf(built, 'compaction/end'));
    await settle(g.guard);

    assert.equal(g.audits.some((item) => item.event === 'self-heal-pending'), false, '所有被shadow旧规则均有较新可见同kind副本');
    for (const event of turnEvents(g.session, 2, 300, { heals: [] })) g.handler(g.session, event);
    await settle(g.guard);
    assert.equal(g.audits.some((item) => item.event === 'self-heal-verified'), false);
    assert.equal(g.audits.some((item) => item.event === 'self-heal-missing'), false);
    assert.equal(g.audits.some((item) => item.event === 'compaction-loss'
      && item.details?.reason === 'host-self-heal-missing'), false);
    assert.equal(g.session.appended.length, 0);
    assert.equal(g.guard.status.lastReport?.ok, true);
  } finally {
    await g.cleanup();
  }
});
