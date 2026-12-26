/** REQ-20261226-01 developer checks: real retention core, file-backed roster, read-only qualification. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createSummaryStore } from '../src/summary/index.js';
import { createSummaryRetentionService } from '../src/summary-retention-service.js';
import { createSummaryRetentionRecovery } from '../src/summary-retention-recovery.js';
import { createSummaryRetentionHandler } from '../src/summary-retention-route.js';
import { RootRegistry } from '../src/roots/registry.js';
import { SUMMARY_RETENTION_PATH } from '../src/summary-retention-route.js';

const T0 = 1_800_000_000_000;
const DAY = 86_400_000;
const IDS = ['ordinary', 't-only', 'n-only', 'both', 'explicit-default', 'plain'];
const withTemp = async (fn) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cg-recovery-dev-'));
  try { return await fn(dir); } finally { await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
};
const response = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const record = (cwd, id, extra = {}) => ({ header: { id, cwd, ...extra }, live: false, persisted: true });
const plainQuery = (records) => ({
  listSessions: async () => records,
  readTitleSnapshots: async (ids) => ids.map((id) => ({ sessionId: id, status: 'rejected', reason: new Error('synthetic-no-title') })),
  observeSession: async (id) => {
    const row = records.find((item) => item.header.id === id);
    if (!row) throw new Error('not-found');
    const inherited = row.inherited ?? 0;
    const events = (row.ownDescriptor ? [{ type: 'subagent/descriptor', seq: inherited }] : []);
    return { header: row.header, inheritedEventCount: inherited, events, data: null, [Symbol.dispose]: () => {} };
  },
});
const cleanEnvironment = async (t, { now = T0 + 40 * DAY } = {}) => {
  const store = createSummaryStore({ rootDir: path.join(t.root, 'summary'), clock: () => now });
  const retention = createSummaryRetentionService({ store });
  const seen = [];
  for (const id of IDS) {
    await store.append(id, { cycle: 'fresh', hostTime: T0 + 39 * DAY, blocks: [{ type: 'text', text: `private body ${id}` }] });
    await store.append(id, { cycle: 'old', hostTime: T0 - 60 * DAY, blocks: [{ type: 'text', text: `old private body ${id}` }] });
  }
  await retention.set('t-only', { T: '7' });
  await retention.set('n-only', { N: '1' });
  await retention.set('both', { T: '7', N: '1' });
  await retention.set('explicit-default', { T: '30', N: '100' });
  return { store, retention };
};
function makeRootFixture(root) {
  const reg = RootRegistry.load({ stateFile: path.join(root, 'profile', 'roots.json'), profile: 'dev',
    now: () => new Date(T0), rootAudit: { append: (event, details) => regAudit.push({ event, details }) } });
  return reg;
}
let regAudit = [];
test('recovery uses real core and resets only explicit targets, including a cold session', async () => withTemp(async (root) => {
  const env = await cleanEnvironment({ root });
  const cwd = path.join(root, 'project');
  await fs.mkdir(cwd);
  const records = IDS.map((id) => record(cwd, id));
  const ctx = { get: (name) => name === 'sessionQuery' ? plainQuery(records) : undefined };
  const registry = { inspectManagedSession: (session) => ({ managed: IDS.includes(session.id), status: 'managed' }) };
  const beforeRegistry = JSON.stringify(registry);
  const recovery = createSummaryRetentionRecovery({ ctx, registry, retention: env.retention });
  const result = await recovery.restoreDefaults();
  assert.equal(result.ok, true);
  assert.equal(result.status, 'success');
  for (const id of IDS) {
    const after = await env.retention.get(id);
    assert.equal(after.T, '30', id);
    assert.equal(after.N, '100', id);
    assert.equal(after.explicitT, false, id);
    assert.equal(after.explicitN, false, id);
    const q = await env.store.query(id, {});
    assert.deepEqual(q.entries.map((entry) => entry.cycle), ['fresh'], `${id}: only over-limit old entry removed`);
  }
  assert.equal(JSON.stringify(registry), beforeRegistry, 'display/qualification does not alter retention or registry');
  assert.equal(await env.retention.get('plain').then((r) => r.explicitT || r.explicitN), false);
  // A later new normal save is not undone by a retry of an already confirmed earlier batch.
  await env.retention.set('t-only', { T: '8' });
  const again = await recovery.restoreDefaults();
  assert.equal(again.status, 'success');
  assert.equal((await env.retention.get('t-only')).explicitT, false);
}));

test('recovery route uses same path/auth and distinguishes confirmed, failed and unconfirmed without counts', async () => withTemp(async (root) => {
  const env = await cleanEnvironment({ root });
  const registry = { inspectManagedSession: (x) => ({ managed: IDS.includes(x.id), status: 'managed' }) };
  const ctx = { get: (name) => name === 'sessionQuery' ? plainQuery(IDS.map((id) => record(root, id))) : undefined };
  const recovery = createSummaryRetentionRecovery({ ctx, registry, retention: env.retention });
  const handler = createSummaryRetentionHandler({ getRetention: env.retention.get, setRetention: env.retention.set,
    resetRetention: env.retention.reset, restoreDefaults: recovery.restoreDefaults, csrfToken: 'dev-token' });
  const req = { method: 'POST', url: SUMMARY_RETENTION_PATH, socket: { remoteAddress: '127.0.0.1' },
    headers: { 'content-type': 'application/json', host: '127.0.0.1:14915', origin: 'http://127.0.0.1:14915', 'x-context-governance-csrf': 'dev-token' },
    body: { action: 'reset-explicit-defaults' } };
  const res = { writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(body); } };
  await handler(req, res);
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.status, 'success');
  assert.equal(Object.hasOwn(res.body, 'count'), false);
  assert.equal(Object.hasOwn(res.body, 'total'), false);
  assert.equal(res.body.failed, undefined);
  assert.equal(res.body.unconfirmed, undefined);
  const verify = await env.retention.get('t-only');
  assert.equal(verify.explicitT, false);
  const denied = { ...req, socket: { remoteAddress: '192.0.2.1' } };
  const res2 = { writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(body); } };
  await handler(denied, res2);
  assert.equal(res2.status, 403);
}));

test('classifier: official subagent excluded, ordinary/fork/side/rewind clear, unknown does not touch', async () => withTemp(async (root) => {
  const store = createSummaryStore({ rootDir: path.join(root, 'summary') });
  const retention = createSummaryRetentionService({ store });
  const ids = ['ordinary', 'fork', 'side', 'rewind', 'origin-sub', 'proj-sub', 'inherit-descriptor-fork', 'unknown', 'unmanaged'];
  for (const id of ids) await retention.set(id, { T: '7' });
  const records = [
    record(root, 'ordinary'),
    record(root, 'fork', { isSeeded: true, parentSession: 'ordinary' }),
    record(root, 'side', { origin: 'side', parentSession: 'ordinary' }),
    record(root, 'rewind', { origin: 'rewind', parentSession: 'ordinary' }),
    record(root, 'origin-sub', { origin: 'subagent', parentSession: 'ordinary' }),
    record(root, 'proj-sub', { isSeeded: true }),
    record(root, 'inherit-descriptor-fork', { isSeeded: true, inherited: 3, ownDescriptor: false }),
    record(root, 'unknown'),
    record(root, 'unmanaged'),
  ];
  const query = { ...plainQuery(records), observeSession: async (id) => {
    const base = await plainQuery(records).observeSession(id);
    base.data = { id };
    if (id === 'inherit-descriptor-fork') return { ...base, events: [{ type: 'subagent/descriptor', seq: 0 }] };
    return base;
  } };
  const ctx = { get: (name) => name === 'sessionQuery' ? query : name === 'sessionProjections' ? { getProjections: (data, keys) => {
    if (data?.id === 'proj-sub') return { asOfSeq: 0, values: { subagent: { seq: 4 } }, meta: {} };
    if (data?.id === 'unknown') return { asOfSeq: 0, values: {}, error: new Error('synthetic') };
    return { asOfSeq: 0, values: { subagent: null }, meta: {} };
  } } : undefined };
  const registry = { inspectManagedSession: (x) => ({ managed: x.id !== 'unmanaged', status: x.id === 'unmanaged' ? 'unmanaged' : 'managed' }) };
  const recovery = createSummaryRetentionRecovery({ ctx, registry, retention });
  const result = await recovery.restoreDefaults();
  assert.equal(result.status, 'partial-unconfirmed');
  for (const id of ['ordinary', 'fork', 'side', 'rewind', 'inherit-descriptor-fork']) assert.equal((await retention.get(id)).explicitT, false, id);
  for (const id of ['origin-sub', 'proj-sub', 'unknown', 'unmanaged']) assert.equal((await retention.get(id)).explicitT, true, id);
  assert.deepEqual(result.unconfirmed.map((x) => x.sessionId).sort(), ['unknown']);
}));

test('registry inspectManagedSession never pins/registers/persists/audits', async () => withTemp(async (root) => {
  regAudit = [];
  const a = path.join(root, 'a');
  const b = path.join(root, 'b');
  await fs.mkdir(a); await fs.mkdir(b);
  const stateFile = path.join(root, 'profile', 'roots.json');
  const reg = makeRootFixture(root);
  reg.claimPrimary(a, { origin: 'inferred' });
  const fileBefore = await fs.readFile(stateFile, 'utf8');
  const auditBefore = regAudit.length;
  const first = reg.inspectManagedSession({ id: 'cold-1', header: { id: 'cold-1', cwd: a } });
  assert.equal(first.managed, true);
  assert.equal(reg.pinCount, 0);
  assert.equal(await fs.readFile(stateFile, 'utf8'), fileBefore);
  assert.equal(regAudit.length, auditBefore);
  const other = reg.inspectManagedSession({ id: 'cold-2', header: { id: 'cold-2', cwd: b } });
  assert.equal(other.managed, false, 'an unregistered root is not made managed');
  assert.equal(reg.pinCount, 0);
  assert.equal(await fs.readFile(stateFile, 'utf8'), fileBefore);
  assert.equal(regAudit.length, auditBefore);
}));

test('client settings only has global threshold and batch reset; ordinary confirm/cancel and retry stay in memory', async () => {
  const fsSync = await import('node:fs');
  const { pathToFileURL } = await import('node:url');
  let clientSeq = 0;
  async function loadClient() {
    const captured = [];
    globalThis.window = { __ModuleLoader__: { load: (spec) => captured.push(spec) } };
    try { await import(`${pathToFileURL(path.join(process.cwd(), 'lib/client.js')).href}?v=dev-${++clientSeq}`); }
    finally { globalThis.window = undefined; }
    const react = { createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children: children.length <= 1 ? children[0] : children } }) };
    return { client: captured[0].factory(() => react), react };
  }
  const flatten = (node, out = []) => {
    if (Array.isArray(node)) { for (const item of node) flatten(item, out); return out; }
    if (!node || typeof node !== 'object') return out;
    out.push(node);
    if (node.props?.children !== undefined) flatten(node.props.children, out);
    return out;
  };
  const body = (status, value) => ({ ok: status >= 200 && status < 300, status, json: async () => value });
  const requests = [];
  const fetchImpl = async (url, options = {}) => {
    const method = options.method ?? 'GET';
    const parsed = new URL(String(url), 'http://127.0.0.1');
    const req = { path: parsed.pathname, query: Object.fromEntries(parsed.searchParams), method, body: options.body ? JSON.parse(options.body) : null };
    requests.push(req);
    if (req.path === '/context-governance/policy-snapshot') return body(200, { csrfToken: 't', at: 0.6, scope: 'global' });
    if (req.path === '/context-governance/summary-retention') {
      if (method === 'GET') return body(200, { ok: true, T: '30', N: '100', explicitT: false, explicitN: false });
      if (req.body?.action) return body(200, { ok: false, status: 'partial', confirmed: true,
        failed: [{ sessionId: 'b', name: '未恢复的示例会话' }], unconfirmed: [{ sessionId: 'u', name: '未确认的示例会话' }] });
    }
    throw new Error(`unexpected ${method} ${req.path}`);
  };
  globalThis.fetch = fetchImpl;
  const { client, react } = await loadClient();
  const plainReact = { Component: react.Component, createElement: react.createElement, useState: (v) => [v, () => {}], useEffect: () => {}, useRef: (v) => ({ current: v }) };
  react.Component = plainReact.Component;
  react.useState = plainReact.useState; react.useEffect = plainReact.useEffect; react.useRef = plainReact.useRef;
  const card = client.createSettingsCard({ snapshot: { at: 0.6, source: 'plugin' }, open: false }, { set() {}, subscribe() { return () => {}; } }, { locale: { language: 'zh' }, get: () => undefined })({});
  const controls = flatten(card).filter((node) => node.type === 'input' || node.type === 'button');
  assert.equal(flatten(card).some((node) => node.props?.['data-role'] === 'summary-retention'), false);
  assert.equal(controls.some((node) => /保留天数|保留条数|保存摘要保留/.test(JSON.stringify(node.props?.['aria-label'] ?? node.props?.children ?? ''))), false, 'settings card has no T/N controls');
  assert.equal(flatten(card).filter((node) => node.type === client.AllRetentionReset).length, 1, 'one batch reset entry');
  // A tiny hook runtime, driven until effects/promises settle.
  const slots = []; let effectRuns = 0;
  react.useState = (initial) => {
    const i = effectRuns++;
    if (!Object.hasOwn(slots, i)) slots[i] = typeof initial === 'function' ? initial() : initial;
    return [slots[i], (next) => { slots[i] = typeof next === 'function' ? next(slots[i]) : next; }];
  };
  react.useRef = (initial) => { const i = effectRuns++; if (!Object.hasOwn(slots, i)) slots[i] = { current: initial }; return slots[i]; };
  react.useEffect = () => {};
  const tick = async (count = 12) => { for (let i = 0; i < count; i += 1) await new Promise((r) => setTimeout(r, 1)); };
  const renderAll = () => { effectRuns = 0; return client.AllRetentionReset({ pluginCtx: { locale: { language: 'zh' } } }); };
  let tree = renderAll();
  const btn = (text) => flatten(tree).find((n) => n.type === 'button' && JSON.stringify(n.props?.children ?? '').includes(text));
  assert.ok(btn('全部恢复默认'));
  btn('全部恢复默认').props.onClick();
  tree = renderAll();
  const text = JSON.stringify(tree);
  assert.match(text, /所有单独改过摘要保留设置/);
  assert.match(text, /未打开的旧会话/);
  assert.match(text, /30 天／100 条/);
  assert.match(text, /立即清理且不可撤销/);
  assert.equal(requests.filter((r) => r.path.endsWith('/summary-retention')).length, 0, 'clicking never requests before confirmation');
  btn('取消').props.onClick(); tree = renderAll();
  assert.equal(btn('取消'), undefined);
  assert.equal(btn('确认恢复'), undefined);
  assert.equal(requests.filter((r) => r.path.endsWith('/summary-retention')).length, 0, 'cancel sends nothing');
  btn('全部恢复默认').props.onClick(); tree = renderAll();
  await btn('确认恢复').props.onClick(); await tick(); tree = renderAll();
  const post = requests.filter((r) => r.method === 'POST' && r.path.endsWith('/summary-retention'));
  assert.equal(post.length, 1);
  assert.deepEqual(post[0].body, { action: 'reset-explicit-defaults' });
  assert.match(JSON.stringify(tree), /部分已恢复.*可重试/);
  assert.match(JSON.stringify(tree), /未恢复的示例会话/);
  // Retry only sends server-reported unresolved ids; not a confirmed earlier session.
  btn('全部恢复默认').props.onClick(); tree = renderAll();
  await btn('确认恢复').props.onClick(); await tick(); tree = renderAll();
  const retry = requests.filter((r) => r.method === 'POST' && r.path.endsWith('/summary-retention'))[1];
  assert.deepEqual(retry.body, { action: 'reset-explicit-defaults', retry: ['b', 'u'] });
});

test('batch reports confirmed, definitely failed and unconfirmed separately; retry only unresolved ids', async () => {
  await withTemp(async (root) => {
    const store = createSummaryStore({ rootDir: path.join(root, 'summary') });
    const real = createSummaryRetentionService({ store });
    const ids = ['good', 'bad', 'maybe'];
    for (const id of ids) await real.set(id, { T: '7', N: '9' });
    const calls = [];
    let failing = true;
    const retention = {
      get: real.get,
      async reset(id, options) {
        calls.push(id);
        if (id === 'bad' && failing) return { ok: false, status: 'failure', reason: 'synthetic', retentionCommitted: false, changed: false, committed: false, cleanupCommitted: null };
        if (id === 'maybe' && failing) return { ok: false, status: 'ambiguous', retentionCommitted: 'unknown', changed: 'unknown', committed: 'unknown', cleanupCommitted: 'unknown' };
        return real.reset(id, options);
      },
    };
    const records = ids.map((id) => record(root, id));
    let query = plainQuery(records);
    const ctx = { get: (name) => name === 'sessionQuery' ? query : undefined };
    const registry = { inspectManagedSession: () => ({ managed: true, status: 'managed' }) };
    const recovery = createSummaryRetentionRecovery({ ctx, registry, retention });
    const first = await recovery.restoreDefaults();
    assert.equal(first.status, 'partial');
    assert.equal(first.confirmed, true, 'one success is not all-success');
    assert.equal(first.ok, false);
    assert.deepEqual(first.failed.map((x) => x.sessionId), ['bad']);
    assert.deepEqual(first.unconfirmed.map((x) => x.sessionId), ['maybe']);
    assert.equal(first.failed[0].name, 'bad', 'missing title falls back to the id');
    assert.equal(Object.hasOwn(first, 'count'), false);
    assert.equal((await real.get('good')).explicitT, false);
    assert.equal((await real.get('bad')).explicitT, true);
    assert.equal((await real.get('maybe')).explicitT, true);
    failing = false;
    calls.length = 0;
    const retry = await recovery.restoreDefaults({ retry: ['bad', 'maybe'] });
    assert.equal(retry.status, 'success');
    assert.deepEqual(calls, ['bad', 'maybe'], 'previously confirmed id is neither sent nor reset again');
    assert.equal((await real.get('good')).explicitT, false);
    assert.equal((await real.get('bad')).explicitT, false);
    assert.equal((await real.get('maybe')).explicitT, false);

    // Retry rechecks official identity and membership from the observed header.
    await real.set('only-unknown', { T: '7' });
    await real.set('official-sub', { T: '7' });
    await real.set('unmanaged', { T: '7' });
    const extra = [record(root, 'only-unknown'), record(root, 'official-sub', { origin: 'subagent' }), record(root, 'unmanaged')];
    query = plainQuery(extra);
    const scoped = { inspectManagedSession: (x) => ({ managed: x.id !== 'unmanaged', status: x.id === 'unmanaged' ? 'unmanaged' : 'managed' }) };
    const checked = createSummaryRetentionRecovery({ ctx, registry: scoped, retention: real });
    const retried = await checked.restoreDefaults({ retry: ['only-unknown', 'official-sub', 'unmanaged'] });
    assert.equal(retried.status, 'partial-unconfirmed');
    assert.deepEqual(retried.unconfirmed.map((x) => x.sessionId).sort(), ['official-sub', 'unmanaged']);
    assert.equal((await real.get('only-unknown')).explicitT, false, 'a valid owner on retry is reset normally');
    for (const id of ['official-sub', 'unmanaged']) assert.equal((await real.get(id)).explicitT, true, id, 'retry never touches a disqualified session');
    // Enumeration failure is overall unknown, never a list of invented item ids.
    const noCandidates = createSummaryRetentionRecovery({ ctx: { get: () => ({ listSessions: async () => { throw new Error('synthetic'); } }) }, registry: scoped, retention: real });
    const unavailable = await noCandidates.restoreDefaults();
    assert.equal(unavailable.ok, false);
    assert.equal(unavailable.status, 'unknown');
    assert.equal(unavailable.error, 'enumeration-unavailable');
    assert.equal(unavailable.failed, undefined);
    assert.equal(unavailable.unconfirmed, undefined);
  });
});

test('feedback: partial text names failures and unconfirmed; failure/unknown never says partly restored', async () => {
  const { pathToFileURL } = await import('node:url');
  const captured = [];
  globalThis.window = { __ModuleLoader__: { load: (spec) => captured.push(spec) } };
  await import(`${pathToFileURL(path.resolve('lib/client.js')).href}?v=feedback-${Date.now()}`);
  globalThis.window = undefined;
  const react = { createElement: () => null };
  const client = captured[0].factory((name) => name === 'react' ? react : null);
  const labels = client.SUMMARY_LABELS.zh;
  const entries = (ids) => ids.map((id) => ({ sessionId: id, name: `名称-${id}` }));
  const mixed = client.summaryRecoveryFeedback({ ok: false, status: 'partial', confirmed: true, failed: entries(['a']), unconfirmed: entries(['b']) }, labels);
  assert.match(mixed.text, /部分已恢复，仍有会话未恢复，可重试/);
  assert.match(mixed.text, /名称-a/);
  assert.match(mixed.text, /未确认：名称-b/);
  assert.deepEqual(mixed.retry, ['a', 'b']);
  const confirmedWithUnconfirmed = client.summaryRecoveryFeedback({ ok: false, status: 'partial-unconfirmed', confirmed: true, unconfirmed: entries(['b']) }, labels);
  assert.match(confirmedWithUnconfirmed.text, /已确认成功的会话已恢复；仍有会话结果未确认，可重试/);
  assert.match(confirmedWithUnconfirmed.text, /未确认：名称-b/);
  assert.doesNotMatch(confirmedWithUnconfirmed.text, /部分已恢复|部分成功|全部失败|全部成功|未恢复：/);
  assert.deepEqual(confirmedWithUnconfirmed.failed, []);
  assert.deepEqual(confirmedWithUnconfirmed.retry, ['b']);
  const confirmedWithUnconfirmedEn = client.summaryRecoveryFeedback({ ok: false, status: 'partial-unconfirmed', confirmed: true, unconfirmed: entries(['b']) }, client.SUMMARY_LABELS.en);
  assert.doesNotMatch(confirmedWithUnconfirmedEn.text, /Partly restored|partly|failed/i);
  assert.match(confirmedWithUnconfirmedEn.text, /unconfirmed.*retried/i);
  await withTemp(async (root) => {
    const store = createSummaryStore({ rootDir: path.join(root, 'summary') });
    const retention = createSummaryRetentionService({ store });
    for (const id of ['real-good', 'real-unknown']) await retention.set(id, { T: '7' });
    const records = [record(root, 'real-good'), record(root, 'real-unknown')];
    const query = { ...plainQuery(records), observeSession: async (id) => {
      const base = await plainQuery(records).observeSession(id);
      base.data = { id };
      return base;
    } };
    const ctx = { get: (name) => name === 'sessionQuery' ? query : name === 'sessionProjections' ? { getProjections: (data) => {
      if (data?.id === 'real-unknown') return { asOfSeq: 0, values: {}, error: new Error('synthetic-unknown') };
      return { asOfSeq: 0, values: { subagent: null }, meta: {} };
    } } : undefined };
    const actual = await createSummaryRetentionRecovery({ ctx, registry: { inspectManagedSession: () => ({ managed: true, status: 'managed' }) }, retention }).restoreDefaults();
    assert.equal(actual.status, 'partial-unconfirmed');
    assert.equal(actual.confirmed, true);
    assert.equal(actual.failed, undefined);
    assert.deepEqual(actual.unconfirmed.map((item) => item.sessionId), ['real-unknown']);
    assert.equal((await retention.get('real-good')).explicitT, false);
    assert.equal((await retention.get('real-unknown')).explicitT, true);
    const mapped = client.summaryRecoveryFeedback(actual, labels);
    assert.match(mapped.text, /已确认成功的会话已恢复；仍有会话结果未确认，可重试/);
    assert.match(mapped.text, /未确认：real-unknown/);
    assert.doesNotMatch(mapped.text, /部分已恢复|未恢复：|real-good/);
    assert.deepEqual(mapped.failed, []);
    assert.deepEqual(mapped.retry, ['real-unknown']);
    assert.doesNotMatch(client.summaryRecoveryFeedback(actual, client.SUMMARY_LABELS.en).text, /Partly restored|partly|failed/i);
  });
  const failed = client.summaryRecoveryFeedback({ ok: false, status: 'failed', confirmed: false, failed: entries(['a']), unconfirmed: entries(['b']) }, labels);
  assert.match(failed.text, /尚未恢复，可重试/);
  assert.doesNotMatch(failed.text, /部分已恢复/);
  assert.match(failed.text, /未确认：名称-b/);
  for (const [body, text] of [
    [{ ok: false, status: 'unknown', confirmed: false, unconfirmed: entries(['b']) }, /恢复结果未确认，可重试/],
    [{ ok: false, status: 'unknown', error: 'network' }, /恢复结果未确认，可重试/],
    [{ ok: true, status: 'success', confirmed: true }, /已全部恢复为默认/],
  ]) {
    const result = client.summaryRecoveryFeedback(body, labels);
    assert.match(result.text, text);
    if (body.status !== 'success') assert.doesNotMatch(result.text, /部分已恢复|全部恢复为默认/);
  }
  assert.equal(client.summaryRecoveryFeedback({ ok: false, status: 'unknown', error: 'network' }, labels).retry, null, 'unknown whole request has no invented per-id retry');
});

test('pinned gitless cwd root stays managed and is restored without any new pin/persist/audit', async () => withTemp(async (root) => {
  const a = path.join(root, 'alpha');
  const cwd = path.join(a, 'sub'); // no .git here; inferCwdRoot returns this exact cwd
  await fs.mkdir(cwd, { recursive: true });
  regAudit = [];
  const reg = makeRootFixture(root);
  assert.ok(reg.claimPrimary(a, { origin: 'inferred', inferredFromCwd: a }));
  const session = { id: 'gitless-cold', header: { id: 'gitless-cold', cwd } };
  const before = reg.resolveSessionRoot(session);
  assert.equal(before.status, 'managed');
  assert.equal(before.source, 'inferred');
  assert.equal(before.entry.root, await fs.realpath(cwd));
  assert.equal(reg.pinCount, 1, 'original resolution pins the gitless cwd root');
  const stateBefore = await fs.readFile(path.join(root, 'profile', 'roots.json'), 'utf8');
  const auditBefore = regAudit.length;
  const inspected = reg.inspectManagedSession(session);
  assert.equal(inspected.managed, true, 'same managed qualification as resolveSessionRoot');
  assert.equal(inspected.status, 'managed');
  assert.equal(reg.pinCount, 1);
  assert.equal(await fs.readFile(path.join(root, 'profile', 'roots.json'), 'utf8'), stateBefore);
  assert.equal(regAudit.length, auditBefore);
  const store = createSummaryStore({ rootDir: path.join(root, 'summary') });
  const retention = createSummaryRetentionService({ store });
  await retention.set('gitless-cold', { T: '7', N: '9' });
  const ctx = { get: (name) => name === 'sessionQuery' ? plainQuery([record(cwd, 'gitless-cold')]) : undefined };
  const recovery = createSummaryRetentionRecovery({ ctx, registry: reg, retention });
  const result = await recovery.restoreDefaults();
  assert.equal(result.status, 'success');
  assert.equal((await retention.get('gitless-cold')).explicitT, false);
  assert.equal((await retention.get('gitless-cold')).explicitN, false);
  assert.equal(reg.pinCount, 1, 'batch never pins an additional session');
  assert.equal(regAudit.length, auditBefore);
  assert.equal(await fs.readFile(path.join(root, 'profile', 'roots.json'), 'utf8'), stateBefore);
}));

test('async host data.readEvents is awaited and its own subagent descriptor is still excluded', async () => withTemp(async (root) => {
  const store = createSummaryStore({ rootDir: path.join(root, 'summary') });
  const retention = createSummaryRetentionService({ store });
  const ids = ['async-own-sub', 'async-fork-clear'];
  for (const id of ids) await retention.set(id, { T: '7' });
  const records = ids.map((id) => ({ ...record(store.rootDir, id, { isSeeded: true }), inherited: 3 }));
  const query = { ...plainQuery(records), observeSession: async (id) => {
    const base = await plainQuery(records).observeSession(id);
    base.events = undefined; // A host observation has no synchronous event materialization here.
    base.data = { readEvents: async (from) => {
      assert.equal(from, 3, 'reads only the fork own tail');
      assert.ok(base.header.id);
      return id === 'async-own-sub' ? [{ type: 'subagent/descriptor', seq: 4 }] : [{ type: 'subagent/descriptor', seq: 1 }];
    } };
    return base;
  } };
  const ctx = { get: (name) => name === 'sessionQuery' ? query : name === 'sessionProjections' ? { getProjections: () => ({ values: {}, meta: {} }) } : undefined };
  const registry = { inspectManagedSession: () => ({ managed: true, status: 'managed' }) };
  const recovery = createSummaryRetentionRecovery({ ctx, registry, retention });
  const result = await recovery.restoreDefaults();
  // Awaiting the host promise lets the own descriptor classify this one as an
  // official subagent (excluded, not unconfirmed). Without await it was
  // unknown and left unresolved. The ordinary fork tail is confirmed cleared.
  assert.equal(result.status, 'success');
  assert.equal(result.unconfirmed, undefined);
  assert.equal((await retention.get('async-own-sub')).explicitT, true, 'official subagent is never reset');
  assert.equal((await retention.get('async-fork-clear')).explicitT, false);
}));
