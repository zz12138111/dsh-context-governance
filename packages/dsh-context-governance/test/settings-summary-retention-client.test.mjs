/**
 * REQ-20261225-01 FR-29/FR-30/FR-32（设置页面）：摘要保留面板的会话绑定与异步保护。
 * 手写 client 以假 window 捕获导出；用一个最小 hooks 运行时真实挂载面板。
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

let seq = 0;
/** 每个用例一份 client 工厂：react 对象先带 createElement（factory 求值期就要用 h），之后再装 hooks。 */
async function loadClient() {
  const captured = [];
  const prev = globalThis.window;
  globalThis.window = { __ModuleLoader__: { load: (spec) => captured.push(spec) } };
  try { await import(pathToFileURL(path.join(process.cwd(), 'lib/client.js')).href + `?v=client-${seq += 1}`); }
  finally { globalThis.window = prev; }
  const react = { createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children: children.length <= 1 ? children[0] : children } }) };
  const client = captured[0].factory(() => react);
  return { client, react };
}
function flatten(node, out = []) {
  if (Array.isArray(node)) { for (const item of node) flatten(item, out); return out; }
  if (node === null || node === undefined || typeof node !== 'object') return out;
  out.push(node);
  if (node.props && node.props.children !== undefined) flatten(node.props.children, out);
  return out;
}
const findInput = (tree, aria) => flatten(tree).find((node) => node.type === 'input' && node.props?.['aria-label'] === aria);
const findButton = (tree, text) => flatten(tree).find((node) => node.type === 'button' && JSON.stringify(node.props?.children ?? '').includes(text));
const textsOf = (tree) => flatten(tree).filter((node) => typeof node.props?.children === 'string').map((node) => node.props.children).join('|');
const response = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
function deferred() { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; }
function fakeFetch({ getSession = () => response(200, { ok: true, T: '30', N: '100', explicitT: false, explicitN: false }), post = () => response(200, { ok: true, T: '31', N: '101', explicitT: true, explicitN: true, retentionCommitted: true, cleanupCommitted: true }) } = {}) {
  const requests = [];
  const fetchImpl = async (url, options = {}) => {
    const method = options.method ?? 'GET';
    const parsed = new URL(String(url), 'http://127.0.0.1');
    const request = { url: String(url), path: parsed.pathname, method, headers: options.headers ?? {}, query: Object.fromEntries(parsed.searchParams), body: typeof options.body === 'string' ? JSON.parse(options.body) : undefined };
    requests.push(request);
    if (parsed.pathname === '/context-governance/policy-snapshot') return response(200, { csrfToken: 'client-test-token', at: 0.55 });
    if (parsed.pathname === '/context-governance/summary-retention' && method === 'GET') return getSession(parsed.searchParams.get('session'), request);
    if (parsed.pathname === '/context-governance/summary-retention' && method === 'POST') return post(request);
    throw new Error(`unexpected fetch ${method} ${request.path}`);
  };
  return { fetchImpl, requests };
}
/** 最小 hooks 运行时：仅实现 client 用到的 useState/useEffect/useRef。 */
function mountBody(client, react, { session, fetchImpl, locale = 'zh' }) {
  const slots = [];
  let cursor = 0;
  let dirty = false;
  const effects = [];
  let tree = null;
  let snapshotState = { byId: session === null ? {} : { [session]: { id: session, retainedBy: { mainView: 1 } } } };
  react.useState = (initial) => {
    const i = cursor += 1;
    if (slots[i] === undefined) slots[i] = { value: typeof initial === 'function' ? initial() : initial };
    const slot = slots[i];
    return [slot.value, (next) => { const value = typeof next === 'function' ? next(slot.value) : next; if (!Object.is(value, slot.value)) { slot.value = value; dirty = true; } }];
  };
  react.useEffect = (fn, deps) => {
    const i = cursor += 1;
    const slot = slots[i] ?? (slots[i] = {});
    if (slot.deps === undefined || deps === undefined || deps.some((d, j) => !Object.is(d, slot.deps[j]))) { slot.deps = deps; effects.push({ slot, fn }); }
  };
  react.useRef = (initial) => { const i = cursor += 1; if (slots[i] === undefined) slots[i] = { current: initial }; return slots[i]; };
  const renderOnce = () => {
    cursor = 0; dirty = false; effects.length = 0;
    tree = client.SummaryRetentionBody({ labels: client.SUMMARY_LABELS[locale], useSessions: (selector) => selector(snapshotState), fetchImpl });
    const pending = effects.splice(0, effects.length);
    for (const { slot, fn } of pending) { if (typeof slot.cleanup === 'function') slot.cleanup(); slot.cleanup = fn(); }
  };
  renderOnce();
  return {
    get tree() { return tree; },
    async tick(rounds = 12) { for (let i = 0; i < rounds; i += 1) { await Promise.resolve(); if (dirty) renderOnce(); } return tree; },
    setSession(id) { snapshotState = { byId: id === null ? {} : { [id]: { id, retainedBy: { mainView: 1 } } } }; dirty = true; renderOnce(); },
    unmount() { for (const slot of slots) if (typeof slot?.cleanup === 'function') slot.cleanup(); },
  };
}

test('c1 纯函数：严格规范十进制、当前会话选择器、payload、错误分层文案', async () => {
  const { client } = await loadClient();
  for (const good of ['1', '30', '9007199254740993', '100000000000000000000', '9'.repeat(200)]) assert.equal(client.isCanonicalPositiveDecimal(good), true, good);
  for (const bad of ['', '0', '-1', '+1', '01', '1.0', '1e3', ' 1', '1 ', '١٢', 30, 100n, null, undefined]) assert.equal(client.isCanonicalPositiveDecimal(bad), false, String(bad));
  assert.equal(client.validateSummaryRetention('7', '9').ok, true);
  assert.equal(client.validateSummaryRetention('07', '9').error, 'invalid-T');
  assert.equal(client.summaryRetentionPayload({ sessionId: 's', T: '7', N: '9' }).T, '7');
  assert.deepEqual(client.summaryRetentionPayload({ sessionId: 's', reset: true }), { sessionId: 's', reset: true });
  assert.equal(client.selectCurrentSessionId(null), null);
  assert.equal(client.selectCurrentSessionId({}), null);
  assert.equal(client.selectCurrentSessionId({ byId: { a: { id: 'a', retainedBy: { views: 1 } } } }), null);
  assert.equal(client.selectCurrentSessionId({ byId: { a: { id: 'a', retainedBy: { views: 1, mainView: 2 } }, b: { id: 'b', retainedBy: { mainView: 0 } } } }), 'a');
  assert.equal(client.summaryRetentionUrl('a b'), '/context-governance/summary-retention?session=a%20b');
  assert.match(client.summaryErrorText({ body: { retentionCommitted: true, cleanupCommitted: false, status: 'cleanup-failed' } }, client.SUMMARY_LABELS.zh), /清理未完成/);
  assert.match(client.summaryErrorText({ body: { retentionCommitted: 'unknown', status: 'ambiguous' } }, client.SUMMARY_LABELS.zh), /未知/);
  assert.match(client.summaryErrorText({ body: { retentionCommitted: false } }, client.SUMMARY_LABELS.zh), /原值未改/);
});

test('c2 无 useSessions / 无当前会话：不可用静态文案，不发任何请求（绝不回退全局）', async () => {
  const { client, react } = await loadClient();
  const tree = client.SummaryRetentionPanel({ pluginCtx: { locale: { language: 'zh' } } });
  assert.match(textsOf(tree), /摘要保留/);
  assert.match(textsOf(tree), /无当前会话：摘要保留不可用/);
  const f = fakeFetch();
  const mounted = mountBody(client, react, { session: null, fetchImpl: f.fetchImpl });
  await mounted.tick();
  assert.equal(f.requests.length, 0);
  assert.match(textsOf(mounted.tree), /不可用/);
  assert.equal(findInput(mounted.tree, client.SUMMARY_LABELS.zh.ttl), undefined);
});

test('c3 挂载真实 hooks：A 会话读取默认→输入→保存只 POST 原始字符串（大数不 Number）；会话切换清空并重读', async () => {
  const { client, react } = await loadClient();
  const reads = { A: { T: '30', N: '100' }, B: { T: '8', N: '9' } };
  const f = fakeFetch({
    getSession: (sid) => response(200, { ok: true, ...reads[sid], explicitT: sid === 'B', explicitN: false }),
    post: (req) => response(200, { ok: true, T: req.body.T, N: req.body.N, explicitT: true, explicitN: true, retentionCommitted: true, cleanupCommitted: true }),
  });
  const mounted = mountBody(client, react, { session: 'A', fetchImpl: f.fetchImpl });
  await mounted.tick();
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].query.session, 'A');
  assert.equal(findInput(mounted.tree, '保留天数').props.value, '30');
  assert.equal(findInput(mounted.tree, '保留条数').props.value, '100');
  const T = '9007199254740993';
  const N = '100000000000000000000';
  findInput(mounted.tree, '保留天数').props.onChange({ target: { value: T } });
  findInput(mounted.tree, '保留条数').props.onChange({ target: { value: N } });
  await mounted.tick();
  await findButton(mounted.tree, '保存摘要保留').props.onClick();
  await mounted.tick();
  const postReq = f.requests.find((r) => r.method === 'POST');
  assert.deepEqual(postReq.body, { sessionId: 'A', T, N });
  assert.equal(typeof postReq.body.T, 'string');
  assert.equal(postReq.body.T, T);
  assert.equal(postReq.headers['x-context-governance-csrf'], 'client-test-token');
  assert.match(textsOf(mounted.tree), /已保存/);
  mounted.setSession('B');
  await mounted.tick();
  assert.equal(f.requests.filter((r) => r.method === 'GET' && r.path === '/context-governance/summary-retention').at(-1).query.session, 'B');
  assert.equal(findInput(mounted.tree, '保留天数').props.value, '8');
  assert.equal(findInput(mounted.tree, '保留条数').props.value, '9');
  assert.equal(textsOf(mounted.tree).includes('已保存'), false);
});

test('c4 切换会话时 A 的迟到 GET/POST 结果不落到 B；B 展示自己的值', async () => {
  const { client, react } = await loadClient();
  const pendingReadA = deferred();
  const pendingPostA = deferred();
  let postSeen;
  const f = fakeFetch({
    getSession: (sid) => (sid === 'A' ? pendingReadA.promise : response(200, { ok: true, T: '8', N: '9', explicitT: false, explicitN: false })),
    post: (req) => { postSeen = req; return pendingPostA.promise; },
  });
  const mounted = mountBody(client, react, { session: 'A', fetchImpl: f.fetchImpl });
  await mounted.tick();
  assert.match(textsOf(mounted.tree), /读取中/);
  mounted.setSession('B');
  await mounted.tick();
  assert.equal(findInput(mounted.tree, '保留天数').props.value, '8');
  pendingReadA.resolve(response(200, { ok: true, T: '777', N: '888', explicitT: true, explicitN: true }));
  await mounted.tick();
  assert.equal(findInput(mounted.tree, '保留天数').props.value, '8', 'A 迟到 GET 不能覆盖 B');
  assert.equal(findInput(mounted.tree, '保留条数').props.value, '9');
  // 在 B 发起保存（deferred），之后切回 A：A 的新读取应是 A 的值
  findInput(mounted.tree, '保留天数').props.onChange({ target: { value: '11' } });
  await mounted.tick();
  const inFlight = findButton(mounted.tree, '保存摘要保留').props.onClick();
  for (let i = 0; i < 5 && postSeen === undefined; i += 1) await Promise.resolve();
  await mounted.tick(3);
  assert.deepEqual(postSeen.body, { sessionId: 'B', T: '11', N: '9' });
  mounted.setSession('A');
  await mounted.tick();
  assert.equal(findInput(mounted.tree, '保留天数').props.value, '777');
  pendingPostA.resolve(response(200, { ok: true, T: '11', N: '9', explicitT: true, explicitN: true }));
  await mounted.tick();
  assert.equal(findInput(mounted.tree, '保留天数').props.value, '777', 'B 的迟到 POST 不能覆盖 A');
  assert.equal(textsOf(mounted.tree).includes('已保存'), false);
  await inFlight;
});

test('c5 非法输入不发 POST；reset 只发 summary 路由 {sessionId, reset:true}；部分提交不算成功并显示实际值', async () => {
  const { client, react } = await loadClient();
  let current = { T: '30', N: '100' };
  const f = fakeFetch({
    getSession: () => response(200, { ok: true, ...current, explicitT: false, explicitN: false }),
    post: (req) => {
      if (req.body.reset === true) { current = { T: '30', N: '100' }; return response(200, { ok: true, ...current, explicitT: false, explicitN: false, retentionCommitted: true, cleanupCommitted: true }); }
      current = { T: req.body.T, N: req.body.N };
      return response(409, { ok: false, status: 'cleanup-failed', T: req.body.T, N: req.body.N, explicitT: true, explicitN: true, retentionCommitted: true, cleanupCommitted: false, committed: 'partial', changed: true, removed: 1 });
    },
  });
  const mounted = mountBody(client, react, { session: 'A', fetchImpl: f.fetchImpl });
  await mounted.tick();
  const beforePosts = f.requests.filter((r) => r.method === 'POST').length;
  for (const input of ['0', '07', '1.0', '1e3', '+1', 'abc']) {
    findInput(mounted.tree, '保留天数').props.onChange({ target: { value: input } });
    await mounted.tick();
    const btn = findButton(mounted.tree, '保存摘要保留');
    assert.equal(btn.props.disabled, true, input);
    await btn.props.onClick();
  }
  assert.equal(f.requests.filter((r) => r.method === 'POST').length, beforePosts, '非法不发 POST');
  findInput(mounted.tree, '保留天数').props.onChange({ target: { value: '1' } });
  await mounted.tick();
  await findButton(mounted.tree, '保存摘要保留').props.onClick();
  await mounted.tick(25);
  const post = f.requests.filter((r) => r.method === 'POST').at(-1);
  assert.deepEqual(post.body, { sessionId: 'A', T: '1', N: '100' });
  let texts = textsOf(mounted.tree);
  assert.equal(texts.split('|').includes('已保存'), false, '部分提交不得标成功（部分文案中的“已保存”是真实分层说明）');
  assert.match(texts, /保留值已保存，但清理未完成/);
  assert.equal(findInput(mounted.tree, '保留天数').props.value, '1', '回读实际已提交的真实值');
  const reset = findButton(mounted.tree, '恢复默认（30 天 / 100 条）');
  assert.ok(reset);
  await reset.props.onClick();
  await mounted.tick(20);
  const resetPost = f.requests.filter((r) => r.method === 'POST').at(-1);
  assert.equal(resetPost.path, '/context-governance/summary-retention');
  assert.deepEqual(resetPost.body, { sessionId: 'A', reset: true });
  assert.equal(resetPost.body.T, undefined);
  texts = textsOf(mounted.tree);
  assert.equal(texts.includes('已保存'), true);
  assert.equal(findInput(mounted.tree, '保留天数').props.value, '30');
});

test('c6 F2 A POST1(T=11)挂起→切B→切回A→改999发POST2成功→POST1迟到：UI仍999（与server一致）、旧响应完全丢弃不造成假成功', async () => {
  const { client, react } = await loadClient();
  const pendingPost1 = deferred();
  let server = { T: '30', N: '100' };
  const posts = [];
  const f = fakeFetch({
    getSession: () => response(200, { ok: true, ...server, explicitT: true, explicitN: true }),
    post: (req) => {
      posts.push(req);
      if (posts.length === 1) { server = { T: req.body.T, N: req.body.N }; return pendingPost1.promise; }
      server = { T: req.body.T, N: req.body.N };
      return response(200, { ok: true, T: req.body.T, N: req.body.N, explicitT: true, explicitN: true, retentionCommitted: true, cleanupCommitted: true });
    },
  });
  const mounted = mountBody(client, react, { session: 'A', fetchImpl: f.fetchImpl });
  await mounted.tick();
  findInput(mounted.tree, '保留天数').props.onChange({ target: { value: '11' } });
  await mounted.tick();
  const p1 = findButton(mounted.tree, '保存摘要保留').props.onClick();
  for (let i = 0; i < 6 && posts.length < 1; i += 1) await Promise.resolve();
  await mounted.tick(3);
  assert.equal(posts.length, 1);
  mounted.setSession('B'); await mounted.tick();
  mounted.setSession('A'); await mounted.tick();
  assert.equal(findInput(mounted.tree, '保留天数').props.value, '11', 'A 读回服务端此时已写入的 11');
  findInput(mounted.tree, '保留天数').props.onChange({ target: { value: '999' } });
  await mounted.tick();
  const p2 = findButton(mounted.tree, '保存摘要保留').props.onClick();
  await mounted.tick(20); await p2;
  assert.equal(findInput(mounted.tree, '保留天数').props.value, '999');
  assert.equal(server.T, '999');
  assert.equal(textsOf(mounted.tree).split('|').includes('已保存'), true);
  // 第一笔迟到：成功响应 T=11 绝不能覆盖最新 999，也不能保留/重现假成功
  pendingPost1.resolve(response(200, { ok: true, T: '11', N: '100', explicitT: true, explicitN: true, retentionCommitted: true, cleanupCommitted: true }));
  await mounted.tick(30); await p1;
  assert.equal(findInput(mounted.tree, '保留天数').props.value, '999', '迟到 POST1 不能把 UI 改回 11');
  assert.equal(findInput(mounted.tree, '保留条数').props.value, '100');
  assert.equal(server.T, '999');
  // UI 999 与 server 999 一致：“已保存”此刻是对 999 的真实描述，不算假成功；旧响应 T=11 未改变任何显示。
  assert.equal(textsOf(mounted.tree).split('|').includes('已保存'), true);
  assert.equal(findInput(mounted.tree, '保留天数').props.value, '999', '已保存必与 server 当前值一致');
});

test('c7 F2 切走再回 A 后，旧 POST1 不能覆盖用户未保存的新编辑；不误解锁同 epoch，但新 epoch 可保存', async () => {
  const { client, react } = await loadClient();
  const pendingPost1 = deferred();
  let posts = 0;
  const f = fakeFetch({
    getSession: () => response(200, { ok: true, T: '30', N: '100', explicitT: false, explicitN: false }),
    post: (req) => { posts += 1; return pendingPost1.promise; },
  });
  const mounted = mountBody(client, react, { session: 'A', fetchImpl: f.fetchImpl });
  await mounted.tick();
  findInput(mounted.tree, '保留天数').props.onChange({ target: { value: '11' } });
  await mounted.tick();
  const p1 = findButton(mounted.tree, '保存摘要保留').props.onClick();
  for (let i = 0; i < 6 && posts < 1; i += 1) await Promise.resolve();
  await mounted.tick(3);
  mounted.setSession('B'); await mounted.tick();
  mounted.setSession('A'); await mounted.tick();
  findInput(mounted.tree, '保留天数').props.onChange({ target: { value: '555' } });
  await mounted.tick();
  pendingPost1.resolve(response(200, { ok: true, T: '11', N: '100', explicitT: true, explicitN: true }));
  await mounted.tick(35); await p1;
  assert.equal(findInput(mounted.tree, '保留天数').props.value, '555', '未保存编辑不能被旧响应覆盖');
  assert.equal(textsOf(mounted.tree).split('|').includes('已保存'), false, '不得显示假已保存');
  // 同 epoch 防抖：新 POST 可发（旧 epoch 的 busy 不解锁新 epoch，但新 epoch 自己有新 token）
  await findButton(mounted.tree, '保存摘要保留').props.onClick();
  await mounted.tick(10);
  assert.equal(posts, 2);
  assert.equal(textsOf(mounted.tree).split('|').includes('已保存'), true);
});

test('c8 F2 同会话同一显示代内重复点击：在途时按钮禁用/不会并发第二 POST；切走回同会话通过重新读取清旧 saving', async () => {
  const { client, react } = await loadClient();
  const pending = deferred();
  let posts = 0;
  const f = fakeFetch({
    getSession: () => response(200, { ok: true, T: '30', N: '100', explicitT: false, explicitN: false }),
    post: (req) => { posts += 1; return pending.promise; },
  });
  const mounted = mountBody(client, react, { session: 'A', fetchImpl: f.fetchImpl });
  await mounted.tick();
  findInput(mounted.tree, '保留天数').props.onChange({ target: { value: '11' } });
  await mounted.tick();
  const p = findButton(mounted.tree, '保存摘要保留').props.onClick();
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await mounted.tick(3);
  assert.equal(posts, 1);
  const again = findButton(mounted.tree, '保存中');
  assert.ok(again, '在途按钮应显示保存中');
  assert.equal(again.props.disabled, true);
  await again.props.onClick();
  assert.equal(posts, 1, '同 epoch 在途时不能再发下一笔');
  mounted.setSession('B'); await mounted.tick();
  mounted.setSession('A'); await mounted.tick();
  // 过期 POST1 即使成功也不能让当前 UI 变已保存
  pending.resolve(response(200, { ok: true, T: '11', N: '100', explicitT: true, explicitN: true }));
  await mounted.tick(25); await p;
  assert.equal(findInput(mounted.tree, '保留天数').props.value, '30');
  assert.equal(textsOf(mounted.tree).split('|').includes('已保存'), false);
});

test('c9 F3 客户端大数往返：GET 5000/6000 位原串→输入框原样显示（无 maxlength 截断）→保存 POST 同长原串→已保存', async () => {
  const { client, react } = await loadClient();
  const T = '9'.repeat(5000);
  const N = '8'.repeat(6000);
  let current = { T, N };
  const f = fakeFetch({
    getSession: () => response(200, { ok: true, ...current, explicitT: true, explicitN: true }),
    post: (req) => { current = { T: req.body.T, N: req.body.N }; return response(200, { ok: true, ...current, explicitT: true, explicitN: true, retentionCommitted: true, cleanupCommitted: true }); },
  });
  const mounted = mountBody(client, react, { session: 'A', fetchImpl: f.fetchImpl });
  await mounted.tick();
  const inputT = findInput(mounted.tree, '保留天数');
  const inputN = findInput(mounted.tree, '保留条数');
  assert.equal(inputT.props.value, T);
  assert.equal(inputT.props.value.length, 5000);
  assert.equal(inputN.props.value, N);
  assert.equal(inputT.props.maxLength, undefined, '无 HTML maxlength 截断');
  assert.equal(inputN.props.maxLength, undefined);
  // 原值写回（不修改）不丢精度
  await findButton(mounted.tree, '保存摘要保留').props.onClick();
  await mounted.tick(15);
  const post = f.requests.filter((r) => r.method === 'POST').at(-1);
  assert.equal(post.body.T, T);
  assert.equal(post.body.N, N);
  assert.equal(typeof post.body.T, 'string');
  assert.equal(textsOf(mounted.tree).split('|').includes('已保存'), true);
  assert.equal(findInput(mounted.tree, '保留天数').props.value, T);
});
