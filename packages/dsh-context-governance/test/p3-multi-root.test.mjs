/**
 * P3：两真实根经 apply 接线——单订阅、各根 guard、四件套/审计不串。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { apply } from '../src/index.js';
import { ProtectionEvidenceStore } from '../src/compress/protection-evidence.js';
import { FIVE_SECTION_SUMMARY, buildCompaction, healthyMessages } from './compress-helpers.mjs';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 墙钟等待 → 轮询到条件 + 硬超时（默认 2s）。用于异步审计落盘类断言，避免调度抖动偶发红。 */
const waitFor = async (probe, { timeoutMs = 2000, intervalMs = 10 } = {}) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== false && value !== undefined && value !== null) return value;
    if (Date.now() >= deadline) return value;
    await wait(intervalMs);
  }
};

async function makeRoot(base, name) {
  const root = path.join(base, name);
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(path.join(root, '.git'), 'gitdir: nowhere\n');
  return root;
}

async function readAudit(root) {
  try {
    const text = await fs.readFile(path.join(root, 'memory', 'governance', 'audit.jsonl'), 'utf8');
    return text.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

function makeCtx({ home, engine }) {
  const handlers = [];
  const disposers = [];
  const commands = [];
  const ctx = {
    tools: { register: () => {} },
    logger: { info() {}, warn() {}, error() {} },
    effect(callback) { disposers.push(callback()); },
    on(event, handler) {
      handlers.push({ event, handler });
      return () => {
        const index = handlers.findIndex((item) => item.handler === handler);
        if (index >= 0) handlers.splice(index, 1);
      };
    },
    get(name) {
      if (name === 'profileContext') return { name: 'p3-multi', dir: home, home };
      if (name === 'compaction') return engine;
      if (name === 'commands') {
        return {
          register: (definition) => {
            commands.push(definition);
            return () => {};
          },
        };
      }
      if (name === 'agents') return { list: () => [] };
      if (name === 'agentPresets') return null;
      if (name === 'sessionProjections') return { getProjections: () => ({ values: { subagent: null }, meta: {} }) };
      return undefined;
    },
  };
  return { ctx, handlers, disposers, commands };
}

function sessionFor(built, id, cwd) {
  built.session.id = id;
  built.session.header = { id, cwd };
  built.session.append = () => ({ seq: 9000 });
  return built.session;
}

test('P3 两真实根：唯一 session/event 订阅；A/B 各自专用保护证据与 cost 审计，不串根/不写普通保护条', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'cg-p3-multi-'));
  const home = path.join(base, 'home');
  await fs.mkdir(home, { recursive: true });
  const rootA = await makeRoot(base, 'alpha');
  const rootB = await makeRoot(base, 'beta');
  await fs.writeFile(path.join(rootA, '.cg-policy.json'), '{"compact.at":0.55}\n');
  await fs.writeFile(path.join(rootB, '.cg-policy.json'), '{"compact.at":0.64}\n');
  const engine = { compactNow() {}, compactRegion() {} };
  const { ctx, handlers, disposers, commands } = makeCtx({ home, engine });
  try {
    await apply(ctx, {
      projectRoot: rootA,
      project: 'alpha',
      compression: { enabled: true, hostVersion: '0.2.1-rc.3', backendVersion: '' },
      memoryHeader: { enabled: false },
    });
    const sessionHandlers = handlers.filter((item) => item.event === 'session/event');
    assert.equal(sessionHandlers.length, 2,
      'RootGuardPool 一份 guard/early 路由订阅 + summary capture 自有一份；不能更多');
    // 宿主 session/event 是广播：两个订阅者（guard 路由与摘要捕获）都收到同一事件。
    const route = (session, event) => { for (const item of [...sessionHandlers]) item.handler(session, event); };

    const builtA = buildCompaction({ compactionId: 'cmp-a', before: healthyMessages(), summary: FIVE_SECTION_SUMMARY });
    const builtB = buildCompaction({ compactionId: 'cmp-b', before: healthyMessages(), summary: FIVE_SECTION_SUMMARY });
    const sessionA = sessionFor(builtA, 'session-p3-a', path.join(rootA, 'src'));
    const sessionB = sessionFor(builtB, 'session-p3-b', rootB);

    const sendCompaction = async (session, built, root) => {
      for (const type of ['compaction/start', 'compaction/summary', 'user/message', 'compaction/end']) {
        const event = built.events.find((item) => item.type === type
          && (type !== 'user/message' || item.data?.source?.kind === 'compact-checkpoint'));
        if (event === undefined) continue;
        if (type === 'compaction/end') session.surface.nodes = built.postSurface;
        route(session, event);
        if (type === 'compaction/start') {
          // B 的 guard 首次建立经 RootGuardPool 异步队列；必须等它消费 start（快照在此时取）
          // 后才投喂后续事件/替换 surface，否则同步夹具会在 start 尚未运行就改成 postSurface。
          await waitFor(async () => (await readAudit(root)).some(
            (row) => row.event === 'policy-resolved' && row.compactionId === built.compactionId,
          ));
        }
      }
      await waitFor(async () => {
        const rows = await readAudit(root);
        return rows.some((row) => row.event === 'protection-write' && row.source === 'protection-evidence')
          && rows.some((row) => row.event === 'compaction-cost');
      });
      route(session, { type: 'assistant/message', seq: 9000 + (session.id.endsWith('a') ? 1 : 2), data: { usage: { inputTokens: 7 } } });
      await wait(20);
    };

    await sendCompaction(sessionA, builtA, rootA);
    await sendCompaction(sessionB, builtB, rootB);
    // 轮询到两根新合同（安全证据提交 + cost）审计行齐，硬超时 2s。
    await waitFor(async () => {
      const [rowsA, rowsB] = await Promise.all([readAudit(rootA), readAudit(rootB)]);
      const ready = (rows) => ['protection-write', 'compaction-cost']
        .every((event) => rows.some((row) => row.event === event));
      return ready(rowsA) && ready(rowsB);
    });

    const auditA = await readAudit(rootA);
    const auditB = await readAudit(rootB);
    for (const [label, rows] of [['A', auditA], ['B', auditB]]) {
      const write = rows.find((row) => row.event === 'protection-write');
      assert.ok(write?.source === 'protection-evidence' && write.phase === 'pre-summary', `${label} 缺新安全证据 protection-write`);
      // 默认夹具 shadow 2..11：最新用户 seq13 保留（仍列入清单）；被遮蔽的 batch/rollback 也需覆盖依据。
      assert.deepEqual(write.kinds, ['latest-user', 'batch', 'rollback']);
      assert.ok(write.ids.every((id) => /^psev_[0-9a-f]{32}$/.test(id)));
      assert.equal(rows.some((row) => row.event === 'protection-materialized'), false, `${label} 旧普通保护物化不得再发生`);
      assert.equal(rows.some((row) => row.event === 'protection-write-failed'
        || row.event === 'protection-evidence-coverage-unavailable'), false, `${label} 安全域写/读不得失败`);
      assert.ok(rows.some((row) => row.event === 'compaction-cost'), `${label} 缺 compaction-cost`);
      assert.equal(rows.some((row) => row.event === 'reinjection'), false, `${label} 1.1.2 应零自动回注`);
    }
    // 用生产 apply 真正创建的专用安全根逐根读回：profile+rootId 各自一个目录。
    const safeBase = path.join(home, 'context-governance', 'protection-evidence');
    const safeDirs = (await fs.readdir(safeBase)).filter((name) => name.startsWith('p3-multi-'));
    assert.equal(safeDirs.length, 2, '两个真实根必须各有独立安全域目录');
    const evidenceStores = new Map(safeDirs.map((dir) => [dir, new ProtectionEvidenceStore({ rootDir: path.join(safeBase, dir) })]));
    const checkEvidence = async (label, sessionId, built, ownWrite) => {
      let matches = 0;
      for (const [dir, evidence] of evidenceStores) {
        const result = await evidence.coverageFor({ sessionId, compactionId: built.compactionId });
        if (result.ok === true) {
          matches += 1;
          assert.deepEqual(result.coverage.materializedIds, ownWrite.ids, `${label} 对应根的安全证据 ID 与审计一致`);
          assert.deepEqual(result.coverage.entries.map((entry) => entry.kind), ownWrite.kinds);
        } else {
          assert.deepEqual(result.coverage.entries, [], `${label} 不得在另一根获得覆盖`);
        }
      }
      assert.equal(matches, 1, `${label} 的证据只能从本根的专用安全域读回`);
    };
    await checkEvidence('A', 'session-p3-a', builtA, auditA.find((row) => row.event === 'protection-write'));
    await checkEvidence('B', 'session-p3-b', builtB, auditB.find((row) => row.event === 'protection-write'));
    for (const root of [rootA, rootB]) {
      const raw = (await fs.readFile(path.join(root, 'memory', 'governance', 'topics', 'fact.md'), 'utf8').catch(() => ''));
      assert.equal(raw.includes('psev_'), false, '普通 topics 中不得出现安全证据（不写保护条）');
      const pending = await fs.readdir(path.join(root, 'memory', 'governance', 'protection')).catch(() => []);
      assert.deepEqual(pending.filter((name) => name.endsWith('.json')), [], '两根均不得写旧 protection journal');
    }
    assert.equal(auditA.some((row) => row.sessionId === 'session-p3-b' || row.compactionId === 'cmp-b'), false, 'A 审计不得出现 B');
    assert.equal(auditB.some((row) => row.sessionId === 'session-p3-a' || row.compactionId === 'cmp-a'), false, 'B 审计不得出现 A');
    assert.ok(auditA.some((row) => row.rootId !== undefined) === false, 'per-root audit 不写 rootId 归因噪声');

    // 每根项目层 policy 隔离（/cg policy show 按会话根路由）。
    assert.equal(commands.length, 1);
    const policyA = await commands[0].handler({
      rawInput: 'policy show',
      agent: { session: { id: 'session-p3-a' } },
    });
    const policyB = await commands[0].handler({
      rawInput: 'policy show',
      agent: { session: { id: 'session-p3-b' } },
    });
    assert.match(policyA.text, /compact\.at=0\.55 \(source=project\)/);
    assert.match(policyB.text, /compact\.at=0\.64 \(source=project\)/);
    assert.equal(policyA.text.includes('0.64'), false);
    assert.equal(policyB.text.includes('0.55'), false);
  } finally {
    for (const dispose of disposers) {
      try { await dispose(); } catch { /* ignore */ }
    }
    await fs.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});
