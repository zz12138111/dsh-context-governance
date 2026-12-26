/**
 * REQ-20261225-01 FR-24～FR-32 / SC-22～SC-24（设置面）：
 * 摘要保留的 `/cg set summary.*`、`summaryReset`、共享 service、HTTP 路由与失败分层。
 * 用真实摘要 core + 可注入时钟/IO，不复制核心逻辑。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createSummaryStore, nodeIo, summarySessionDir } from '../src/summary/index.js';
import { createSummaryRetentionService, SUMMARY_RETENTION_TTL_KEY, SUMMARY_RETENTION_MAX_KEY, SUMMARY_RETENTION_RESET_ACTION } from '../src/summary-retention-service.js';
import { createSummaryRetentionHandler, mountSummaryRetentionRoute, SUMMARY_RETENTION_PATH } from '../src/summary-retention-route.js';
import { createStatusCommand } from '../src/commands/cg-status.js';
import { buildPolicyState, resolveConfig } from '../src/index.js';
import { SESSION_ID_PATTERN } from '../src/session-policy-route.js';

const DAY = 86400000;
const T0 = 1_800_000_000_000;
const SID_A = 'session-retention-aaaa-0000-0000-000000000001';
const SID_B = 'session-retention-bbbb-0000-0000-000000000002';
const TOKEN = 'test-summary-token';

async function withRoot(fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cg-summary-settings-'));
  try { return await fn(root); } finally { await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
}
const textBlocks = (...texts) => texts.map((text) => ({ type: 'text', text }));
const appendOne = (store, sessionId, cycle, hostTime, text = `body ${cycle}`) => store.append(sessionId, { cycle, hostTime, blocks: textBlocks(text) });

function makePolicy() {
  const config = resolveConfig({ projectRoot: 'D:/tmp/summary-retention-policy', policy: { windowTokens: 1_000_000, reservedTokens: 256_000, values: { 'compact.at': 0.55 } } });
  return buildPolicyState(config, { readFile: () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; } });
}
function commandWith(service, audit = null) {
  const policy = makePolicy();
  const command = createStatusCommand({ policy, audit, summaryRetention: service });
  return { policy, command, run: (rawInput, sid = SID_A) => command.handler({ rawInput, agent: { session: { id: sid } } }) };
}
function makeRes() {
  const res = { status: 0, headers: null, body: null };
  res.writeHead = (status, headers) => { res.status = status; res.headers = headers ?? null; };
  res.end = (payload) => { res.body = payload === undefined ? '' : String(payload); };
  return res;
}
function makeReq({ method = 'POST', headers = {}, body = undefined, raw = undefined, socket = { remoteAddress: '127.0.0.1' }, url = '/context-governance/summary-retention' } = {}) {
  const req = { method, url, headers: { 'content-type': 'application/json', host: '127.0.0.1:14915', origin: 'http://127.0.0.1:14915', ...headers }, socket };
  if (body !== undefined) req.body = body;
  if (raw !== undefined) req[Symbol.asyncIterator] = async function* iterate() { yield Buffer.from(raw, 'utf8'); };
  return req;
}
const bodyOf = (res) => (res.body === '' ? null : JSON.parse(res.body));

test('t1 默认 T=30 N=100 explicit=false；get 纯读不建 retention 文件；service 不缓存', async () => {
  await withRoot(async (root) => {
    const store = createSummaryStore({ rootDir: root, clock: () => T0 });
    const service = createSummaryRetentionService({ store });
    assert.equal(service.store, store);
    const before = await service.get(SID_A);
    assert.equal(before.ok, true);
    assert.equal(before.T, '30');
    assert.equal(before.N, '100');
    assert.equal(before.explicitT, false);
    assert.equal(before.explicitN, false);
    await assert.rejects(fs.stat(path.join(summarySessionDir(root, SID_A), 'retention.json')));
    const set = await service.set(SID_A, { T: '7' });
    assert.equal(set.ok, true);
    assert.equal(set.T, '7');
    assert.equal(set.N, '100');
    assert.equal(set.explicitT, true);
    assert.equal(set.explicitN, false);
    const other = await createSummaryRetentionService({ store: createSummaryStore({ rootDir: root }) }).get(SID_A);
    assert.equal(other.T, '7');
  });
});

test('t2 超大规范十进制字符串原样保存/读回/跨实例，且只显式 settings 落该会话；N 限制立即清理', async () => {
  await withRoot(async (root) => {
    let now = T0;
    const store = createSummaryStore({ rootDir: root, clock: () => now });
    const service = createSummaryRetentionService({ store });
    const T = '9007199254740993';
    const N = '100000000000000000000';
    const set = await service.set(SID_A, { T, N });
    assert.equal(set.ok, true);
    assert.equal(set.T, T);
    assert.equal(set.N, N);
    const raw = JSON.parse(await fs.readFile(path.join(summarySessionDir(root, SID_A), 'retention.json'), 'utf8'));
    assert.equal(raw.T, T);
    assert.equal(raw.N, N);
    const reopened = createSummaryStore({ rootDir: root, clock: () => now });
    const read = await reopened.getRetention(SID_A);
    assert.equal(read.T, T);
    assert.equal(read.N, N);
    assert.equal(read.explicitT, true);
    assert.equal(read.explicitN, true);
    // 原值写回不丢精度
    const again = await reopened.setRetention(SID_A, { T: read.T, N: read.N });
    assert.equal(again.ok, true);
    assert.equal(again.T, T);
    assert.equal(again.N, N);
    // 另一会话仍默认
    const b = await service.get(SID_B);
    assert.deepEqual([b.T, b.N, b.explicitT, b.explicitN], ['30', '100', false, false]);
    // 有限条数精确 N 清理（即时重估）
    await appendOne(store, SID_A, 'c1', T0 - 2000);
    await appendOne(store, SID_A, 'c2', T0 - 1000);
    await appendOne(store, SID_A, 'c3', T0);
    const shrink = await service.set(SID_A, { N: '2' });
    assert.equal(shrink.ok, true);
    assert.equal(shrink.N, '2');
    assert.deepEqual(shrink.removed.map((item) => item.cycle), ['c1']);
    const q = await store.query(SID_A, {});
    assert.equal(q.count, 2);
    assert.equal(q.entries.some((entry) => entry.cycle === 'c1'), false);
  });
});

test('t3 非法 T/N 全部拒绝且不改旧值、不触发清理；混写其他键一律拒绝', async () => {
  await withRoot(async (root) => {
    const store = createSummaryStore({ rootDir: root, clock: () => T0 });
    const service = createSummaryRetentionService({ store });
    const { run } = commandWith(service);
    await run('set summary.ttlDays=7 summary.maxCount=9');
    const before = await service.get(SID_A);
    const bads = ['0', '-1', '1.5', '1e3', '+1', '01', '1.0', 'abc', '١٢'];
    for (const bad of bads) {
      for (const key of [SUMMARY_RETENTION_TTL_KEY, SUMMARY_RETENTION_MAX_KEY]) {
        const out = await run(`set ${key}=${bad}`);
        assert.equal(out.kind, 'error', `${key}=${bad}`);
        assert.match(out.text, /无效/);
      }
    }
    // 空值/空白值/带空格值：命令分词层面拒绝（仍须为 error 且不改值）
    for (const raw of ['set summary.ttlDays=', 'set summary.ttlDays= 1', 'set summary.maxCount=']) {
      const out = await run(raw);
      assert.equal(out.kind, 'error', raw);
    }
    const mixed = await run('set summary.ttlDays=8 compact.at=0.56');
    assert.equal(mixed.kind, 'error');
    const mixed2 = await run('set summary.ttlDays=8 summary.unknown=1');
    assert.equal(mixed2.kind, 'error');
    const after = await service.get(SID_A);
    assert.deepEqual(after, before);
    const show = await run('set show');
    assert.equal(show.kind, 'success');
    assert.match(show.text, /summary-retention: T=7 \(days\) N=9 \(count\) explicitT=true explicitN=true/);
  });
});

test('t4 会话 A/B 隔离；普通 reset/clear 只清 A1/A2 不清摘要 T/N；show 显示独立摘要行', async () => {
  await withRoot(async (root) => {
    const store = createSummaryStore({ rootDir: root, clock: () => T0 });
    const service = createSummaryRetentionService({ store });
    const a2 = { read: () => ({ at: 0.5, source: 'session:A2' }), write: () => true, clear: () => true };
    const policy = buildPolicyState(resolveConfig({ projectRoot: 'D:/tmp/summary-retention-policy', policy: { windowTokens: 1_000_000, reservedTokens: 256_000 } }), { readFile: () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; }, a2Store: a2 });
    const command = createStatusCommand({ policy, summaryRetention: service });
    const run = (rawInput, sid) => command.handler({ rawInput, agent: { session: { id: sid } } });
    await run('set compact.at=0.55', SID_A);
    await run('set summary.ttlDays=7 summary.maxCount=9', SID_A);
    await run('set summary.ttlDays=8', SID_B);
    assert.deepEqual([(await service.get(SID_A)).T, (await service.get(SID_A)).N], ['7', '9']);
    assert.equal((await service.get(SID_B)).T, '8');
    assert.equal((await service.get(SID_B)).N, '100');
    const reset = await run('set reset', SID_A);
    assert.equal(reset.kind, 'success');
    assert.deepEqual([(await service.get(SID_A)).T, (await service.get(SID_A)).N], ['7', '9']);
    assert.deepEqual(policy.sessionValues(SID_A, { create: false }), {});
    assert.equal((await service.get(SID_B)).T, '8');
    const cleared = await run('set clear', SID_B);
    assert.equal(cleared.kind, 'success');
    assert.equal((await service.get(SID_B)).T, '8');
  });
});

test('t5 summaryReset 只恢复本会话摘要默认并立即重估（旧条目删除、tombstone 留、不复活），不触其他设置/会话', async () => {
  await withRoot(async (root) => {
    let now = T0;
    const store = createSummaryStore({ rootDir: root, clock: () => now });
    const service = createSummaryRetentionService({ store });
    const { policy, run } = commandWith(service);
    await run('set summary.ttlDays=90 summary.maxCount=3');
    await run('set compact.at=0.57');
    await appendOne(store, SID_A, 'old', T0 - 40 * DAY, 'OLD BODY unique');
    await appendOne(store, SID_A, 'new', T0, 'NEW BODY');
    await run('set summary.ttlDays=50', SID_B);
    await appendOne(store, SID_B, 'b-old', T0 - 40 * DAY, 'B BODY');
    assert.equal((await store.query(SID_B, {})).count, 1);
    assert.equal((await store.query(SID_A, {})).count, 2);
    const out = await run('set summaryReset');
    assert.equal(out.kind, 'success');
    assert.match(out.text, /reset summary retention to default \(T=30 days, N=100 entries\): success/);
    const got = await service.get(SID_A);
    assert.deepEqual([got.T, got.N, got.explicitT, got.explicitN], ['30', '100', false, false]);
    const q = await store.query(SID_A, {});
    assert.equal(q.count, 1);
    assert.equal(q.entries[0].cycle, 'new');
    // resetRetention 清理移除报告只留在结果里；query 的 removed 可能已无（之前 set 已移除），核对磁盘/entry 即可
    assert.equal(JSON.stringify(q).includes('OLD BODY'), false);
    const rawState = JSON.parse(await fs.readFile(path.join(summarySessionDir(root, SID_A), 'state.json'), 'utf8'));
    assert.equal(rawState.tombstones.some((item) => item.cycle === 'old'), true);
    assert.equal(JSON.stringify(rawState).includes('OLD BODY'), false);
    // 已删不因调长而复活
    await run('set summary.ttlDays=365');
    const q2 = await store.query(SID_A, {});
    assert.equal(q2.count, 1);
    assert.equal(q2.entries.some((entry) => entry.cycle === 'old'), false);
    // B 会话未触；A 的阈值覆盖保留
    assert.equal((await service.get(SID_B)).T, '50');
    assert.equal((await store.query(SID_B, {})).count, 1, 'B 的 50 天设置保留 40 天前的 B 摘要');
    assert.equal(policy.sessionValues(SID_A, { create: false })['compact.at'], 0.57);
    // 再次 reset：先前 365 仍是显式值 → 恢复默认 changed=true；紧接着已默认时 changed=false，仍成功且不报错
    const migrated = await run('set summaryReset');
    assert.equal(migrated.kind, 'success');
    assert.match(migrated.text, /changed: true/);
    const again = await run('set summaryReset');
    assert.equal(again.kind, 'success');
    assert.match(again.text, /changed: false/);
  });
});

test('t6 service 缺失：summary set/reset 明确错误不改值；show 标 unavailable；普通 set/show 仍可用', async () => {
  await withRoot(async (root) => {
    const { run } = commandWith(null);
    for (const raw of ['set summary.ttlDays=7', 'set summaryReset', 'set summary.maxCount=8']) {
      const out = await run(raw);
      assert.equal(out.kind, 'error');
      assert.match(out.text, /summary retention is unavailable/);
    }
    const show = await run('set show');
    assert.equal(show.kind, 'success');
    assert.match(show.text, /summary-retention: unavailable/);
    const ordinary = await run('set compact.at=0.56');
    assert.equal(ordinary.kind, 'success');
    assert.match(ordinary.text, /compact\.at/);
  });
});

test('t7 cleanup 半提交：retention 已落 true、cleanup false、changed true；命令报 error 并说明 NOT rolled back；修复后重估', async () => {
  await withRoot(async (root) => {
    let now = T0 - 50 * DAY;
    let failStateRename = false;
    const io = { ...nodeIo, async rename(from, to) { if (failStateRename && String(to).includes('state.json')) throw Object.assign(new Error('injected EACCES'), { code: 'EACCES' }); return nodeIo.rename(from, to); } };
    const store = createSummaryStore({ rootDir: root, io, clock: () => now });
    const service = createSummaryRetentionService({ store });
    const { run } = commandWith(service);
    await run('set summary.ttlDays=1000');
    await appendOne(store, SID_A, 'old', T0 - 40 * DAY, 'old body');
    now = T0;
    failStateRename = true;
    const out = await run('set summary.ttlDays=1');
    assert.equal(out.kind, 'error');
    assert.match(out.text, /summary retention set: cleanup-failed/);
    assert.match(out.text, /retentionCommitted: true cleanupCommitted: false/);
    assert.match(out.text, /NOT rolled back/);
    assert.equal(out.text.includes('value was not written'), false);
    assert.equal((await service.get(SID_A)).T, '1');
    failStateRename = false;
    const q = await store.query(SID_A, {});
    assert.equal(q.ok, true);
    assert.equal(q.count, 0);
    assert.equal((await service.get(SID_A)).T, '1');
  });
});

test('t8 retention 提交结果不明：unknown 不误报未写；uncommitted failure 报原值未改', async () => {
  await withRoot(async (root) => {
    let now = T0;
    let ambiguous = false;
    let failAll = false;
    const io = { ...nodeIo, async rename(from, to) { if (failAll) throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); const r = await nodeIo.rename(from, to); if (ambiguous && String(to).includes('retention.json')) throw Object.assign(new Error('lost ack'), { code: 'EIO' }); return r; } };
    const store = createSummaryStore({ rootDir: root, io, clock: () => now });
    const service = createSummaryRetentionService({ store });
    const { run } = commandWith(service);
    await run('set summary.ttlDays=7');
    ambiguous = true;
    const unknown = await run('set summary.ttlDays=8');
    ambiguous = false;
    const got = await service.get(SID_A);
    if (unknown.kind === 'error' && /unknown/.test(unknown.text)) {
      assert.match(unknown.text, /commit outcome is unknown/);
      assert.match(unknown.text, /retentionCommitted: unknown/);
      assert.equal(got.T, '8', '实际已落盘；不能宣称旧值仍在');
    }
    failAll = true;
    const failed = await run('set summary.ttlDays=11');
    failAll = false;
    assert.equal(failed.kind, 'error');
    assert.match(failed.text, /retentionCommitted: false/);
    assert.match(failed.text, /previous value remains/);
    assert.equal((await service.get(SID_A)).T, got.T);
  });
});

test('t9 失败审计如实分层：cleanup-failed 发 summary-retention(cleanupCommitted=false, retentionCommitted=true) + summary-cleanup-failed，且无正文/路径；via 透传', async () => {
  await withRoot(async (root) => {
    let now = T0 - 50 * DAY;
    let failStateRename = false;
    const io = { ...nodeIo, async rename(from, to) { if (failStateRename && String(to).includes('state.json')) throw Object.assign(new Error('injected EACCES'), { code: 'EACCES' }); return nodeIo.rename(from, to); } };
    const store = createSummaryStore({ rootDir: root, io, clock: () => now });
    const rows = [];
    const service = createSummaryRetentionService({ store, auditFor: () => ({ append: (event, details) => rows.push({ event, details }) }) });
    await service.set(SID_A, { T: '1000' }, { via: 'origin' });
    await appendOne(store, SID_A, 'old-audit', T0 - 40 * DAY, 'SECRET BODY never audit');
    now = T0;
    failStateRename = true;
    const result = await service.set(SID_A, { T: '1' }, { via: 'token' });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'cleanup-failed');
    const ret = rows.find((row) => row.event === 'summary-retention' && row.details.status === 'cleanup-failed');
    assert.ok(ret, '有 summary-retention 失败行');
    assert.equal(ret.details.retentionCommitted, 'true');
    assert.equal(ret.details.cleanupCommitted, 'false');
    assert.equal(ret.details.retentionT, '1');
    assert.equal(ret.details.via, 'token');
    assert.ok(rows.some((row) => row.event === 'summary-cleanup-failed'));
    const all = JSON.stringify(rows);
    assert.equal(all.includes('SECRET BODY'), false);
    assert.equal(all.includes(root), false);
    failStateRename = false;
  });
});

test('t10 命令端到端大整数：/cg set summary.ttlDays/maxCount 原串入 core、获取/回显同串；混写其一非法整条拒且原值不动', async () => {
  await withRoot(async (root) => {
    const store = createSummaryStore({ rootDir: root, clock: () => T0 });
    const service = createSummaryRetentionService({ store });
    const { run } = commandWith(service);
    const T = '9007199254740993';
    const N = '100000000000000000000';
    const outT = await run(`set summary.ttlDays=${T}`);
    assert.equal(outT.kind, 'success');
    assert.match(outT.text, new RegExp(`summary-retention: T=${T} \\(days\\) N=100 \\(count\\) explicitT=true explicitN=false`));
    const afterT = await store.getRetention(SID_A);
    assert.equal(afterT.T, T);
    assert.equal(afterT.explicitT, true);
    assert.equal(afterT.explicitN, false);
    const outN = await run(`set summary.maxCount=${N}`);
    assert.equal(outN.kind, 'success');
    assert.match(outN.text, new RegExp(`summary-retention: T=${T} \\(days\\) N=${N} \\(count\\) explicitT=true explicitN=true`));
    const afterN = await store.getRetention(SID_A);
    assert.equal(afterN.T, T);
    assert.equal(afterN.N, N);
    assert.equal(typeof afterN.T, 'string');
    assert.equal(typeof afterN.N, 'string');
    const show = await run('set show');
    assert.match(show.text, new RegExp(`summary-retention: T=${T} \\(days\\) N=${N} \\(count\\) explicitT=true explicitN=true`));
    // 混合批量：T 合法但 N 非法 → 一条命令整体拒绝，T 也不能被改（原值 T/N 都不动）
    for (const bad of ['0', '07', '1.0', '1e3', '+1', 'abc', '-1']) {
      const mixed = await run(`set summary.ttlDays=7 summary.maxCount=${bad}`);
      assert.equal(mixed.kind, 'error', `mixed bad N=${bad}`);
      const afterMixed = await store.getRetention(SID_A);
      assert.equal(afterMixed.T, T, `T must remain after mixed invalid N=${bad}`);
      assert.equal(afterMixed.N, N, `N must remain after mixed invalid N=${bad}`);
      const mixedT = await run(`set summary.ttlDays=${bad} summary.maxCount=9`);
      assert.equal(mixedT.kind, 'error', `mixed bad T=${bad}`);
      const afterMixedT = await store.getRetention(SID_A);
      assert.equal(afterMixedT.T, T, `T must remain after mixed invalid T=${bad}`);
      assert.equal(afterMixedT.N, N);
    }
    // 原值写回仍不丢精度，且 reopened core 读回同串
    const again = await run(`set summary.ttlDays=${T} summary.maxCount=${N}`);
    assert.equal(again.kind, 'success');
    const reopened = createSummaryStore({ rootDir: root, clock: () => T0 });
    const read = await reopened.getRetention(SID_A);
    assert.equal(read.T, T);
    assert.equal(read.N, N);
  });
});

test('t11 F1 lock-timeout（真实 acquireLock 超时）: core/service/命令/HTTP 一致 unknown，不再出现 undefined/not written；审计记 unknown', async () => {
  await withRoot(async (root) => {
    const store = createSummaryStore({ rootDir: root, acquireLock: async () => ({ ok: false, reason: 'lock-timeout' }), clock: () => T0 });
    const rows = [];
    const service = createSummaryRetentionService({ store, auditFor: () => ({ append: (event, details) => rows.push({ event, details }) }) });
    const { run } = commandWith(service);
    const out = await run('set summary.ttlDays=8');
    assert.equal(out.kind, 'error');
    assert.match(out.text, /summary retention set: failure/);
    assert.match(out.text, /retentionCommitted: unknown cleanupCommitted: unknown changed: unknown/);
    assert.match(out.text, /note: retention commit outcome is unknown; do not assume the previous value is still in effect/);
    assert.equal(out.text.includes('undefined'), false);
    assert.equal(out.text.includes('value was not written'), false);
    assert.equal(out.text.includes('previous value remains'), false);
    // 真实 core 原始 result 仍带 committed:'unknown'；service 补齐分层字段为 unknown（不猜未写）
    const raw = await store.setRetention(SID_A, { T: '8' });
    assert.equal(raw.ok, false);
    assert.equal(raw.reason, 'lock-timeout');
    assert.equal(raw.committed, 'unknown');
    const normalized = await service.set(SID_A, { T: '8' });
    assert.deepEqual([normalized.committed, normalized.retentionCommitted, normalized.cleanupCommitted, normalized.changed], ['unknown', 'unknown', 'unknown', 'unknown']);
    // HTTP 同口径 409 + 分层 unknown 字段
    const handler = handlerWith(service);
    const res = makeRes();
    await handler(makeReq({ body: { sessionId: SID_A, T: '8' } }), res);
    assert.equal(res.status, 409);
    const body = bodyOf(res);
    assert.equal(body.ok, false);
    assert.equal(body.error, 'lock-timeout');
    assert.equal(body.committed, 'unknown');
    assert.equal(body.retentionCommitted, 'unknown');
    assert.equal(body.cleanupCommitted, 'unknown');
    assert.equal(body.changed, 'unknown');
    // 审计：summary-retention 失败行仍如实 committed unknown（不得伪称确定未写）
    const audit = rows.filter((row) => row.event === 'summary-retention');
    assert.ok(audit.length >= 2);
    for (const row of audit) {
      assert.equal(row.details.status, 'failure');
      assert.equal(row.details.reason, 'lock-timeout');
      assert.equal(row.details.committed, 'unknown');
    }
  });
});

test('t12 F1 clock() 在 retention 已写后抛错（internal-error）: core 结果 unknown，盘上已变，命令/HTTP 不称“未写”；恢复后读回新值', async () => {
  await withRoot(async (root) => {
    let explode = false;
    const clock = () => { if (explode) throw new Error('clock boom'); return T0; };
    const store = createSummaryStore({ rootDir: root, clock });
    const rows = [];
    const service = createSummaryRetentionService({ store, auditFor: () => ({ append: (event, details) => rows.push({ event, details }) }) });
    const { run } = commandWith(service);
    await run('set summary.ttlDays=7');
    assert.equal((await store.append(SID_A, { cycle: 'c1', hostTime: T0, blocks: textBlocks('body') })).ok, true);
    explode = true;
    const raw = await store.setRetention(SID_A, { T: '8' });
    assert.equal(raw.ok, false);
    assert.equal(raw.reason, 'internal-error');
    assert.equal(raw.committed, 'unknown');
    assert.equal(raw.retentionCommitted, 'unknown');
    assert.equal(raw.cleanupCommitted, 'unknown');
    const out = await run('set summary.ttlDays=9');
    assert.equal(out.kind, 'error');
    assert.match(out.text, /retentionCommitted: unknown cleanupCommitted: unknown changed: unknown/);
    assert.match(out.text, /commit outcome is unknown/);
    assert.equal(out.text.includes('undefined'), false);
    assert.equal(out.text.includes('value was not written'), false);
    assert.equal(out.text.includes('previous value remains'), false);
    // HTTP 409 同口径（不返回“未写”）
    const handler = handlerWith(service);
    const res = makeRes();
    await handler(makeReq({ body: { sessionId: SID_A, T: '10' } }), res);
    assert.equal(res.status, 409);
    const body = bodyOf(res);
    assert.equal(body.ok, false);
    assert.equal(body.error, 'internal-error');
    assert.equal(body.committed, 'unknown');
    assert.equal(body.retentionCommitted, 'unknown');
    assert.equal(body.cleanupCommitted, 'unknown');
    explode = false;
    // 盘上已经变了：绝不能宣称旧值仍在；实际为最后一次尝试写入的 T='10'
    const disk = await store.getRetention(SID_A);
    assert.equal(disk.ok, true);
    assert.equal(disk.T, '10');
    // 恢复后命令 show 回读同一实际值
    const show = await run('set show');
    assert.match(show.text, /summary-retention: T=10 \(days\) N=100 \(count\)/);
    const audit = rows.filter((row) => row.event === 'summary-retention');
    assert.ok(audit.some((row) => row.details.reason === 'internal-error' && row.details.committed === 'unknown'));
  });
});

test('t13 F3 真实流式 HTTP：>5000 位 T/N POST→GET 原串→core 重开→/cg set 原样写回；仅 >1MiB 才 413', async () => {
  const http = await import('node:http');
  await withRoot(async (root) => {
    const T = '9'.repeat(5000);
    const N = '8'.repeat(6000);
    const store = createSummaryStore({ rootDir: root, clock: () => T0 });
    const service = createSummaryRetentionService({ store });
    const handler = createSummaryRetentionHandler({
      csrfToken: TOKEN,
      getRetention: (id) => service.get(id),
      setRetention: (id, v, o) => service.set(id, v, o),
      resetRetention: (id, o) => service.reset(id, o),
    });
    const server = http.createServer((req, res) => { Promise.resolve(handler(req, res)).catch(() => { writeJsonNone(res); }); });
    function writeJsonNone(res) { try { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"ok":false,"error":"internal"}'); } catch { /* ignore */ } }
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;
    try {
      // 真实流式（无预解析 req.body）：POST 5000 位 T + 6000 位 N（JSON 体 >11 KB，远超旧 4 KiB 限）
      const postRes = await fetch(`${base}${SUMMARY_RETENTION_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-context-governance-csrf': TOKEN },
        body: JSON.stringify({ sessionId: SID_A, T, N }),
      });
      assert.equal(postRes.status, 200, await postRes.clone().text());
      const postBody = await postRes.json();
      assert.equal(postBody.ok, true);
      assert.equal(postBody.T, T);
      assert.equal(postBody.N, N);
      assert.equal(postBody.T.length, 5000);
      assert.equal(postBody.N.length, 6000);
      // GET 原串
      const getRes = await fetch(`${base}${SUMMARY_RETENTION_PATH}?session=${encodeURIComponent(SID_A)}`);
      assert.equal(getRes.status, 200);
      const got = await getRes.json();
      assert.equal(got.T, T);
      assert.equal(got.N, N);
      // core 重开读回同串
      const reopened = createSummaryStore({ rootDir: root, clock: () => T0 });
      const read = await reopened.getRetention(SID_A);
      assert.equal(read.T, T);
      assert.equal(read.N, N);
      // /cg set 用同一长串写回仍原样
      const { run } = commandWith(service);
      const back = await run(`set summary.ttlDays=${T} summary.maxCount=${N}`);
      assert.equal(back.kind, 'success');
      assert.equal(back.text.includes(`T=${T} (days)`), true);
      assert.equal(back.text.includes(`N=${N} (count)`), true);
      assert.equal((await reopened.getRetention(SID_A)).T, T);
      // 防 DoS 上限仍有效且有界：超过 1 MiB 的真实流式请求 413，不落值
      const huge = JSON.stringify({ sessionId: SID_A, T: '7', pad: 'x'.repeat(1_100_000) });
      const tooBig = await fetch(`${base}${SUMMARY_RETENTION_PATH}`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-context-governance-csrf': TOKEN }, body: huge,
      });
      assert.equal(tooBig.status, 413);
      assert.equal((await reopened.getRetention(SID_A)).T, T);
      // content-length 超限（构造头大数、不实际读流）仍 413
      const fakeReq = { method: 'POST', headers: { 'content-type': 'application/json', host: '127.0.0.1:1', origin: 'http://127.0.0.1:1', 'content-length': String(20 * 1024 * 1024) }, socket: { remoteAddress: '127.0.0.1' } };
      let consumed = false;
      fakeReq[Symbol.asyncIterator] = async function* gen() { consumed = true; yield Buffer.from('{}'); };
      const fakeRes = makeRes();
      await handler(fakeReq, fakeRes);
      assert.equal(fakeRes.status, 413);
      assert.equal(consumed, false, '声明超限的流不应被读取/缓冲');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

// ---- HTTP 路由 ----
function handlerWith(service, calls = []) {
  return createSummaryRetentionHandler({
    csrfToken: TOKEN,
    getRetention: async (sessionId) => { calls.push({ op: 'get', sessionId }); return service.get(sessionId); },
    setRetention: async (sessionId, values, options) => { calls.push({ op: 'set', sessionId, values, options }); return service.set(sessionId, values, options); },
    resetRetention: async (sessionId, options) => { calls.push({ op: 'reset', sessionId, options }); return service.reset(sessionId, options); },
  });
}

test('r1 GET/POST 共享 service：只绑定传入会话、严格字符串、回显原值；GET 只读', async () => {
  await withRoot(async (root) => {
    const store = createSummaryStore({ rootDir: root, clock: () => T0 });
    const service = createSummaryRetentionService({ store });
    const calls = [];
    const handler = handlerWith(service, calls);
    let res = makeRes();
    await handler(makeReq({ method: 'GET', url: `${SUMMARY_RETENTION_PATH}?session=${SID_A}` }), res);
    assert.equal(res.status, 200);
    assert.deepEqual([bodyOf(res).T, bodyOf(res).N, bodyOf(res).explicitT], ['30', '100', false]);
    assert.equal(calls.at(-1).op, 'get');
    assert.equal(calls.at(-1).sessionId, SID_A);
    const T = '9007199254740993';
    const N = '100000000000000000000';
    res = makeRes();
    await handler(makeReq({ body: { sessionId: SID_A, T, N } }), res);
    assert.equal(res.status, 200);
    assert.equal(bodyOf(res).ok, true);
    assert.equal(bodyOf(res).T, T);
    assert.equal(bodyOf(res).N, N);
    assert.deepEqual(calls.at(-1).values, { T, N });
    assert.equal(calls.at(-1).options.via, 'origin');
    res = makeRes();
    await handler(makeReq({ method: 'GET', url: `${SUMMARY_RETENTION_PATH}?session=${SID_A}` }), res);
    assert.deepEqual([bodyOf(res).T, bodyOf(res).N], [T, N]);
    assert.equal((await service.get(SID_B)).T, '30');
    assert.equal(SUMMARY_RETENTION_PATH, '/context-governance/summary-retention');
    assert.equal(SESSION_ID_PATTERN.test(SID_A), true);
  });
});

test('r2 安全边界：非 loopback、跨源、缺凭据 403；非 JSON 415；非法值/未知字段/坏 JSON 400；主体过大 413；方法 405；无 service 503', async () => {
  await withRoot(async (root) => {
    const service = createSummaryRetentionService({ store: createSummaryStore({ rootDir: root, clock: () => T0 }) });
    const handler = handlerWith(service);
    const cases = [
      [{ socket: { remoteAddress: '10.0.0.5' } }, 403],
      [{ headers: { origin: 'http://evil.example' }, 'sec-fetch-site': 'cross-site' }, 403],
      [{ headers: { origin: '' }, body: { sessionId: SID_A, T: '7' } }, 403],
      [{ headers: { 'content-type': 'text/plain' }, body: { sessionId: SID_A, T: '7' } }, 415],
      [{ body: { sessionId: SID_A, T: '07' } }, 400],
      [{ body: { sessionId: SID_A, N: '1.0' } }, 400],
      [{ body: { sessionId: SID_A, T: 7 } }, 400],
      [{ body: { sessionId: SID_A, T: '7', extra: 1 } }, 400],
      [{ body: { sessionId: 'bad id', T: '7' } }, 400],
      [{ raw: '{bad json' }, 400],
      // 上限是防 DoS 的请求体总大小（1 MiB），不是 T/N 的业务上限；超过它仍 413 且不改值。
      [{ raw: JSON.stringify({ sessionId: SID_A, T: '7', pad: 'x'.repeat(1_048_576) }) }, 413],
    ];
    for (const [opts, status] of cases) {
      const res = makeRes();
      await handler(makeReq(opts), res);
      assert.equal(res.status, status, JSON.stringify(opts).slice(0, 150));
      assert.equal(bodyOf(res)?.ok, false);
    }
    let res = makeRes();
    await handler(makeReq({ method: 'PUT' }), res);
    assert.equal(res.status, 405);
    res = makeRes();
    await handler(makeReq({ method: 'GET', url: `${SUMMARY_RETENTION_PATH}?session=bad%20id` }), res);
    assert.equal(res.status, 400);
    const noService = createSummaryRetentionHandler({});
    res = makeRes();
    await noService(makeReq({ body: { sessionId: SID_A, T: '7' } }), res);
    assert.equal(res.status, 503);
    res = makeRes();
    await noService(makeReq({ method: 'GET', url: `${SUMMARY_RETENTION_PATH}?session=${SID_A}` }), res);
    assert.equal(res.status, 503);
    assert.equal((await service.get(SID_A)).T, '30', '被拒请求不改值');
  });
});

test('r3 合法 token/sec-fetch 可放行；半提交返回 409 + 分层字段（ok:false, retentionCommitted:true）；reset 仅传 reset', async () => {
  await withRoot(async (root) => {
    let now = T0 - 50 * DAY;
    let failStateRename = false;
    const io = { ...nodeIo, async rename(from, to) { if (failStateRename && String(to).includes('state.json')) throw Object.assign(new Error('injected EACCES'), { code: 'EACCES' }); return nodeIo.rename(from, to); } };
    const store = createSummaryStore({ rootDir: root, io, clock: () => now });
    const service = createSummaryRetentionService({ store });
    const calls = [];
    const handler = handlerWith(service, calls);
    let res = makeRes();
    await handler(makeReq({ headers: { origin: '', 'sec-fetch-site': '', 'x-context-governance-csrf': TOKEN }, body: { sessionId: SID_A, T: '1000' } }), res);
    assert.equal(res.status, 200);
    assert.equal(calls.at(-1).options.via, 'token');
    await appendOne(store, SID_A, 'old', T0 - 40 * DAY, 'old body');
    now = T0;
    failStateRename = true;
    res = makeRes();
    await handler(makeReq({ body: { sessionId: SID_A, T: '1' } }), res);
    assert.equal(res.status, 409);
    assert.equal(bodyOf(res).ok, false);
    assert.equal(bodyOf(res).retentionCommitted, true);
    assert.equal(bodyOf(res).cleanupCommitted, false);
    assert.equal(bodyOf(res).T, '1');
    failStateRename = false;
    res = makeRes();
    await handler(makeReq({ body: { sessionId: SID_A, reset: true } }), res);
    assert.equal(res.status, 200);
    assert.equal(bodyOf(res).T, '30');
    assert.equal(bodyOf(res).N, '100');
    assert.equal(bodyOf(res).explicitT, false);
    assert.equal(calls.at(-1).op, 'reset');
    res = makeRes();
    await handler(makeReq({ headers: { origin: '', 'sec-fetch-site': 'same-origin' }, body: { sessionId: SID_A, reset: true } }), res);
    assert.equal(res.status, 200);
    assert.equal(calls.at(-1).options.via, 'sec-fetch');
    // reset 与 T/N 混用拒绝
    res = makeRes();
    await handler(makeReq({ body: { sessionId: SID_A, reset: true, T: '7' } }), res);
    assert.equal(res.status, 400);
  });
});

test('r4 挂载：ctx.inject(webServer) 后延迟注册 exact path 并 dispose；未就绪不抛', () => {
  const injectCalls = [];
  const regs = [];
  let disposed = 0;
  const made = [];
  const ctx = { inject(names, cb) { injectCalls.push(names); made.push(cb); } };
  assert.equal(mountSummaryRetentionRoute(ctx, { getRetention: async () => ({ ok: true, T: '30', N: '100' }), setRetention: async () => ({ ok: true }), resetRetention: async () => ({ ok: true }) }), true);
  let effectDisposer = null;
  made[0]({ webServer: { register(entry) { regs.push(entry); return () => { disposed += 1; }; } }, effect(fn) { effectDisposer = fn(); } });
  const ok = true;
  assert.deepEqual(injectCalls, [['webServer']]);
  assert.equal(regs.length, 1);
  assert.equal(regs[0].kind, 'exact');
  assert.equal(regs[0].path, SUMMARY_RETENTION_PATH);
  assert.equal(typeof regs[0].handler, 'function');
  assert.equal(typeof effectDisposer, 'function');
  effectDisposer();
  assert.equal(disposed, 1);
  assert.equal(mountSummaryForTest({ webServer: { register() { return () => {}; } } }), true);
  assert.equal(mountSummaryForTest({}), false);
});

function mountSummaryForTest(ctx) {
  return mountSummaryRetentionRoute(ctx, { getRetention: async () => ({ ok: true, T: '30', N: '100' }), setRetention: async () => ({ ok: true }), resetRetention: async () => ({ ok: true }) });
}
