/**
 * REQ-20261225-01 摘要 mem_query 适配（FR-11/14/15/16/17/23/25，SC-10/13/14/19）。
 * 真实 summary core + 临时 rootDir；普通路径用真实 MemoryStore/指针桩验证不变与不混。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { MemoryStore } from '../src/memory/store.js';
import { MEM_QUERY_NAME, MEM_WRITE_NAME, createMemoryTools } from '../src/tools/mem-tools.js';
import { createSummaryStore } from '../src/summary/index.js';
import { executeSummaryQuery } from '../src/summary-tools-adapter.js';
import { tempDir } from './helpers.mjs';

const S1 = 'session-summary-tools-0001-aaaa';
const S2 = 'session-summary-tools-0002-bbbb';
const exec1 = { agent: { session: { id: S1 } } };
const exec2 = { agent: { session: { id: S2 } } };

function textBlocks(...texts) {
  return texts.map((text) => ({ type: 'text', text }));
}

function makeAudit() {
  const events = [];
  return {
    events,
    append(event, details) { events.push({ event, details }); return true; },
  };
}

async function withCore(fn, { clock = () => Date.now() } = {}) {
  const rootDir = await tempDir('cg-summary-tools-core-');
  const store = createSummaryStore({ rootDir, clock });
  try {
    await fn(store, rootDir);
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
}

test('摘要列表（type摘要/text/无text/长文）只返回定位元数据，无 text/detail/blocks/片段；count/total 仅摘要', async () => {
  const now = 1_800_000_000_000;
  await withCore(async (summaryStore) => {
    const body = 'HEAD 短摘要正文\n中间 CJK 标记 尾部 MARKER_TAIL_混合大小写';
    const long = `LONG_START ${'x'.repeat(9000)} LONG_TAIL_标记_末尾`;
    await summaryStore.append(S1, { cycle: 'c1', hostTime: now - 1000, blocks: textBlocks(body) });
    await summaryStore.append(S1, { cycle: 'c2', hostTime: now - 500, blocks: textBlocks(long) });
    await summaryStore.append(S2, { cycle: 'c1', hostTime: now - 200, blocks: textBlocks('OTHER_SESSION_SECRET') });

    const audit = makeAudit();
    const tools = createMemoryTools(null, { resolveSummaryStore: () => summaryStore, audit });
    const query = tools[MEM_QUERY_NAME].definition;

    for (const args of [{ type: '摘要' }, { type: '摘要', text: '标记' }, { type: '摘要', text: 'long_tail_标记_末尾' }, { type: '摘要', text: '  mark  ' }]) {
      const result = await query.execute(args, exec1);
      assert.equal(result.count, result.entries.length);
      for (const entry of result.entries) {
        assert.equal(entry.type, '摘要');
        assert.equal(entry.title, '摘要');
        assert.equal(entry.id.startsWith('SUM-'), true);
        for (const forbidden of ['text', 'detail', 'blocks']) assert.equal(forbidden in entry, false, `${forbidden} 不应出现在摘要列表`);
        assert.equal(JSON.stringify(entry).includes('MARKER_TAIL'), false);
        assert.equal(JSON.stringify(entry).includes('LONG_TAIL'), false);
        assert.equal(JSON.stringify(entry).includes('OTHER_SESSION_SECRET'), false);
      }
    }
    const hitTail = await query.execute({ type: '摘要', text: '  marker_tail_混合大小写  ' }, exec1);
    assert.equal(hitTail.count, 1, 'trim().toLowerCase() 对完整正文做字面连续匹配');
    assert.equal(hitTail.total, 1);
    const hitLong = await query.execute({ type: '摘要', text: 'long_tail_标记_末尾' }, exec1);
    assert.equal(hitLong.count, 1, '超长正文尾部也可命中，不因 >8000 截断');
    const all = await query.execute({ type: '摘要' }, exec1);
    assert.equal(all.count, 2, '只计本会话摘要，不混另一会话');
    assert.equal(all.total, 2);
    assert.equal(all.entries.some((entry) => entry.id.startsWith('SUM-')), true);
  }, { clock: () => now });
});

test('type摘要 + ids 展开全文；跨会话/未知 ids 取不到；ids 上限 20 仍生效', async () => {
  const now = 1_800_000_000_000;
  await withCore(async (summaryStore) => {
    const text = 'FULL_DETAIL_正文_原样\n第二行 尾部';
    await summaryStore.append(S1, { cycle: 'c1', hostTime: now - 1000, blocks: textBlocks(text) });
    const list = await summaryStore.query(S1, { type: '摘要' });
    const id = list.entries[0].id;
    await summaryStore.append(S2, { cycle: 'c1', hostTime: now - 1000, blocks: textBlocks('OTHER_SECRET') });

    const audit = makeAudit();
    const tools = createMemoryTools(null, { resolveSummaryStore: () => summaryStore, audit });
    const query = tools[MEM_QUERY_NAME].definition;
    const detail = await query.execute({ type: '摘要', ids: [id] }, exec1);
    assert.equal(detail.count, 1);
    assert.equal(detail.entries[0].detail, text);
    assert.equal(detail.entries[0].text, text);
    assert.equal(detail.entries[0].blocks[0].text, text);

    const cross = await query.execute({ type: '摘要', ids: [id] }, exec2);
    assert.equal(cross.count, 0);
    assert.deepEqual(cross.entries, []);
    const unknown = await query.execute({ type: '摘要', ids: ['SUM-not-there'] }, exec1);
    assert.equal(unknown.count, 0);

    await assert.rejects(
      query.execute({ type: '摘要', ids: Array.from({ length: 21 }, (_, i) => `SUM-${i}`) }, exec1),
      /at most 20 ids/,
    );
    const idsTextMiss = await query.execute({ type: '摘要', ids: [id], text: '不存在片段xyz' }, exec1);
    assert.equal(idsTextMiss.count, 0, 'ids 详情仍按普通工具口径应用 text');
    const idsTextHit = await query.execute({ type: '摘要', ids: [id], text: 'full_detail_正文' }, exec1);
    assert.equal(idsTextHit.count, 1);
    const idsLimit = await query.execute({ type: '摘要', ids: [id], limit: 0 }, exec1);
    assert.equal(idsLimit.count, 1, 'limit=0 按原工具 clamp 规则回落 1..100 默认口径');
  }, { clock: () => now });
});

test('无 type 不混摘要、不触摘要 store；普通列表/ids 路径保持原行为（含指针库）', async () => {
  let summaryQueries = 0;
  let summaryResolved = 0;
  const summaryStub = {
    async query() { summaryQueries += 1; throw new Error('不应调用摘要'); },
  };
  const ordinaryStore = {
    query(filter) {
      return { count: 1, entries: [{ id: 'MEM-20260101-001', type: 'fact', title: '普通', status: 'active', detail: '普通正文' }] };
    },
  };
  const tools = createMemoryTools(ordinaryStore, {
    resolveSummaryStore: () => { summaryResolved += 1; return summaryStub; },
  });
  const query = tools[MEM_QUERY_NAME].definition;
  const plain = await query.execute({}, exec1);
  assert.equal(plain.count, 1);
  assert.equal(plain.entries[0].id, 'MEM-20260101-001');
  const typed = await query.execute({ type: 'fact' }, exec1);
  assert.equal(typed.count, 1);
  const withIds = await query.execute({ ids: ['MEM-20260101-001'] }, exec1);
  assert.equal(withIds.count, 1);
  assert.equal(withIds.entries[0].detail, '普通正文');
  assert.equal(summaryQueries, 0);
  assert.equal(summaryResolved, 0, '普通查询不解析/不触摘要 store');
});

test('无 type 的指针库路径仍原样，不因摘要存在而改变列表计数或输出', async () => {
  const now = 1_800_000_000_000;
  await withCore(async (summaryStore) => {
    await summaryStore.append(S1, { cycle: 'c1', hostTime: now - 1000, blocks: textBlocks('摘要正文 SECRET_SUMMARY') });
    const pointerStore = {
      query({ text = '', type = null, ids = null } = {}) {
        return [{ id: 'MEM-aaaa1111-20261115-0001', type: 'fact', title: '指针', summary: '指针摘要', status: 'proposed', miss: false }];
      },
    };
    const tools = createMemoryTools(null, {
      resolveSessionMemory: () => pointerStore,
      resolveStore: () => ({ ok: false, code: 'NO_ROOT', message: 'no root' }),
      resolveSummaryStore: () => summaryStore,
    });
    const query = tools[MEM_QUERY_NAME].definition;
    const plain = await query.execute({}, exec1);
    assert.equal(plain.count, 1);
    assert.equal(plain.entries[0].id, 'MEM-aaaa1111-20261115-0001');
    assert.equal(JSON.stringify(plain).includes('SECRET_SUMMARY'), false);
    const summary = await query.execute({ type: '摘要' }, exec1);
    assert.equal(summary.count, 1);
    assert.equal(summary.entries[0].type, '摘要');
  }, { clock: () => now });
});

test('status 与 limit：只筛摘要自身状态；count=返回数，total=过滤后匹配总数', async () => {
  const now = 1_800_000_000_000;
  await withCore(async (summaryStore) => {
    for (let i = 0; i < 3; i += 1) {
      await summaryStore.append(S1, { cycle: `c${i}`, hostTime: now - 1000 + i, blocks: textBlocks(`摘要正文 ${i}`) });
    }
    const query = createMemoryTools(null, { resolveSummaryStore: () => summaryStore })[MEM_QUERY_NAME].definition;
    const active = await query.execute({ type: '摘要', status: 'active' }, exec1);
    assert.equal(active.count, 3);
    assert.equal(active.total, 3);
    const proposed = await query.execute({ type: '摘要', status: 'proposed' }, exec1);
    assert.equal(proposed.count, 0);
    assert.equal(proposed.total, 0);
    const limited = await query.execute({ type: '摘要', limit: 2 }, exec1);
    assert.equal(limited.count, 2);
    assert.equal(limited.total, 3, 'total 是 limit 前匹配总数');
    assert.equal(limited.entries.length, 2);
  }, { clock: () => now });
});

test('查询触达清理：过期摘要在返回前被清掉，结果不含正文，audit 有 summary-cleanup 无正文', async () => {
  const t0 = 1_800_000_000_000;
  let now = t0;
  await withCore(async (summaryStore) => {
    await summaryStore.append(S1, { cycle: 'old', hostTime: t0, blocks: textBlocks('EXPIRED_SECRET_BODY') });
    await summaryStore.append(S1, { cycle: 'fresh', hostTime: t0 + 5 * 86400000, blocks: textBlocks('FRESH_BODY') });
    now = t0 + 31 * 86400000; // 超过默认 T=30 天，old 到期；fresh（t0+5 天）尚有 26 天
    const audit = makeAudit();
    const tools = createMemoryTools(null, { resolveSummaryStore: () => summaryStore, audit });
    const result = await tools[MEM_QUERY_NAME].definition.execute({ type: '摘要', text: 'expired_secret_body' }, exec1);
    assert.equal(result.count, 0, '到期摘要清理后不可命中');
    assert.equal(JSON.stringify(result).includes('EXPIRED_SECRET_BODY'), false);
    assert.equal(audit.events.some((event) => event.event === 'summary-cleanup'), true);
    const cleanup = audit.events.find((event) => event.event === 'summary-cleanup');
    assert.equal(cleanup.details.count, 1);
    assert.equal(cleanup.details.total, 1);
    assert.equal(cleanup.details.reasons[0], 'ttl');
    assert.equal(JSON.stringify(audit.events).includes('EXPIRED_SECRET_BODY'), false);
    assert.equal(JSON.stringify(audit.events).includes('FRESH_BODY'), false);

    const fresh = await tools[MEM_QUERY_NAME].definition.execute({ type: '摘要' }, exec1);
    assert.equal(fresh.count, 1);
    assert.equal(JSON.stringify(fresh).includes('FRESH_BODY'), false);
  }, { clock: () => now });
});

test('查询清理失败 fail-closed：不返回过期正文，不造成功结果；审计无正文', async () => {
  const now = 1_800_000_000_000;
  const failure = {
    ok: false, status: 'failure', reason: 'state-corrupt', committed: 'unknown',
    entries: [{ id: 'SUM-leak', type: '摘要', title: '摘要', text: 'LEAKED_SECRET_BODY', detail: 'LEAKED_SECRET_BODY' }],
  };
  const audit = makeAudit();
  await assert.rejects(
    executeSummaryQuery({ summaryStore: { query: async () => failure }, sessionId: S1, args: { type: '摘要' }, audit }),
    /SUMMARY_QUERY_FAILED/,
  );
  assert.equal(JSON.stringify(audit.events).includes('LEAKED_SECRET_BODY'), false);
  assert.equal(audit.events.some((event) => event.event === 'summary-query-failed'), true);
  assert.equal(audit.events.some((event) => event.event === 'summary-cleanup-failed'), true);
  assert.equal(audit.events.find((event) => event.event === 'summary-query-failed').details.reason, 'state-corrupt');
});

test('真实 core state 损坏时 query 失败不返回正文；未注入摘要 store 时显式 SUMMARY_UNAVAILABLE 且不触普通 store', async () => {
  const now = 1_800_000_000_000;
  await withCore(async (summaryStore, rootDir) => {
    await summaryStore.append(S1, { cycle: 'c1', hostTime: now - 1000, blocks: textBlocks('CORRUPT_SENTINEL_BODY') });
    const files = await fs.readdir(path.join(rootDir, 'sessions'));
    assert.equal(files.length, 1);
    const stateFile = path.join(rootDir, 'sessions', files[0], 'state.json');
    const raw = JSON.parse(await fs.readFile(stateFile, 'utf8'));
    raw.live[0].text = 'CORRUPT_SENTINEL_BODY';
    raw.live[0].type = 'broken';
    await fs.writeFile(stateFile, JSON.stringify(raw), 'utf8');
    const query = createMemoryTools(null, { resolveSummaryStore: () => summaryStore })[MEM_QUERY_NAME].definition;
    await assert.rejects(query.execute({ type: '摘要' }, exec1), /SUMMARY_QUERY_FAILED/);
  }, { clock: () => now });

  // 不可用不伪装“无摘要”空成功：未注入 resolver / resolver 返回 null / resolver 抛错 → 显式失败 + 脱敏审计。
  let ordinaryCalls = 0;
  const ordinaryStore = { query() { ordinaryCalls += 1; return { count: 1, entries: [] }; } };
  const noResolverAudit = makeAudit();
  const noResolverTools = createMemoryTools(ordinaryStore, { audit: noResolverAudit });
  await assert.rejects(
    noResolverTools[MEM_QUERY_NAME].definition.execute({ type: '摘要' }, exec1),
    (error) => error.code === 'SUMMARY_UNAVAILABLE' && /\[SUMMARY_UNAVAILABLE\]/.test(error.message),
  );
  assert.equal(ordinaryCalls, 0, '摘要不可用不得回落普通 store');
  assert.equal(noResolverAudit.events.some((event) => event.event === 'summary-query-failed'), true);
  assert.equal(noResolverAudit.events.some((event) => event.event === 'summary-cleanup-failed'), false,
    '缺依赖不是清理失败，不应误报 cleanup-failed');
  assert.equal(JSON.stringify(noResolverAudit.events).includes('CORRUPT_SENTINEL_BODY'), false);

  const nullResolverTools = createMemoryTools(ordinaryStore, { resolveSummaryStore: () => null });
  await assert.rejects(
    nullResolverTools[MEM_QUERY_NAME].definition.execute({ type: '摘要' }, exec1),
    /\[SUMMARY_UNAVAILABLE\]/,
  );
  assert.equal(ordinaryCalls, 0);

  const throwAudit = makeAudit();
  const throwingError = new Error('SECRET resolver message with free text');
  throwingError.code = 'EACCES';
  const throwResolverTools = createMemoryTools(ordinaryStore, {
    resolveSummaryStore: () => { throw throwingError; },
    audit: throwAudit,
  });
  await assert.rejects(
    throwResolverTools[MEM_QUERY_NAME].definition.execute({ type: '摘要' }, exec1),
    (error) => error.code === 'SUMMARY_UNAVAILABLE' && /\(EACCES\)/.test(error.message),
  );
  assert.equal(JSON.stringify(throwAudit.events).includes('SECRET resolver message'), false,
    'resolver 自由错误文本不入审计');
  assert.equal(throwAudit.events.some((event) => event.event === 'summary-query-failed'
    && event.details.code === 'EACCES' && event.details.status === 'unavailable'), true);
  assert.equal(ordinaryCalls, 0);

  // 无 sessionId 也是显式不可用，不返回空成功、不泄漏摘要。
  const noSessionAudit = makeAudit();
  const noSessionTools = createMemoryTools(null, { resolveSummaryStore: () => { throw new Error('should not resolve'); }, audit: noSessionAudit });
  await assert.rejects(
    noSessionTools[MEM_QUERY_NAME].definition.execute({ type: '摘要' }, {}),
    (error) => error.code === 'SUMMARY_UNAVAILABLE' && /missing-session/.test(error.message),
  );
  assert.equal(noSessionAudit.events.some((event) => event.event === 'summary-query-failed'
    && event.details.reason === 'summary-unavailable'), true);

  // 普通查询完全不受摘要不可用影响：不解析摘要 resolver、照常返回普通结果。
  let summaryResolved = 0;
  const unaffected = createMemoryTools({
    query: () => ({ count: 1, entries: [{ id: 'MEM-20260101-001', type: 'fact', title: '普通', status: 'active' }] }),
  }, { resolveSummaryStore: () => { summaryResolved += 1; return null; } });
  const plain = await unaffected[MEM_QUERY_NAME].definition.execute({}, exec1);
  assert.equal(plain.count, 1);
  assert.equal(summaryResolved, 0, '普通查询不解析摘要 store');
});

test('schema：查询 type 枚举增加摘要；mem_write type 枚举不含摘要且写入摘要被拒；普通写入不变', async () => {
  const tools = createMemoryTools(null);
  const query = tools[MEM_QUERY_NAME].definition;
  const write = tools[MEM_WRITE_NAME].definition;
  assert.equal(query.parameters.properties.type.enum.includes('摘要'), true);
  assert.equal(write.parameters.properties.type.enum.includes('摘要'), false);
  assert.deepEqual(write.parameters.properties.type.enum, ['decision', 'preference', 'todo', 'progress', 'fact', 'criterion', 'anchor']);
  assert.equal(query.parameters.properties.ids.type, 'array');
  assert.equal(query.parameters.properties.limit.type, 'integer');

  const rootDir = await tempDir('cg-summary-tools-write-');
  const store = await MemoryStore.open({ rootDir, project: 'test-project' });
  try {
    const realTools = createMemoryTools(store);
    const realWrite = realTools[MEM_WRITE_NAME].definition;
    const realQuery = realTools[MEM_QUERY_NAME].definition;
    await assert.rejects(realWrite.execute({ op: 'create', type: '摘要', title: '手动摘要', detail: 'x', writer: 'user' }, exec1), /type|ENUM|invalid/i);
    const ordinary = await realWrite.execute({ op: 'create', type: 'fact', title: '普通条目', detail: '普通详情', writer: 'user' }, exec1);
    assert.equal(ordinary.type, 'fact');
    const list = await realQuery.execute({}, exec1);
    assert.equal(list.count, 1);
    assert.equal('detail' in list.entries[0], false);
    const detail = await realQuery.execute({ ids: [ordinary.id] }, exec1);
    assert.equal(detail.entries[0].detail, '普通详情');
  } finally {
    await store.close();
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('FR-15/16：无 type 的 ids-only 也可取同会话摘要全文；跨会话/未知 SUM 取不到', async () => {
  const now = 1_800_000_000_000;
  await withCore(async (summaryStore) => {
    const body = 'IDS_ONLY_FULL_BODY 中段 CJK 尾部 MARKER';
    await summaryStore.append(S1, { cycle: 'c1', hostTime: now - 1000, blocks: textBlocks(body) });
    const list = await summaryStore.query(S1, {});
    const id = list.entries[0].id;
    assert.equal(id.startsWith('SUM-'), true);

    let summaryQueries = 0;
    const countedStore = {
      query: (...a) => { summaryQueries += 1; return summaryStore.query(...a); },
    };
    const ordinaryCalls = [];
    const ordinaryStore = {
      query(filter) { ordinaryCalls.push(filter); return { count: 0, entries: [] }; },
    };
    const audit = makeAudit();
    const query = createMemoryTools(ordinaryStore, {
      resolveSummaryStore: () => countedStore,
      audit,
    })[MEM_QUERY_NAME].definition;

    const detail = await query.execute({ ids: [id] }, exec1);
    assert.equal(detail.count, 1, '不带 type 的 ids 也必须能取到同会话摘要');
    assert.equal(detail.entries[0].detail, body);
    assert.equal(detail.entries[0].text, body);
    assert.equal(detail.entries[0].blocks[0].text, body);
    assert.equal(detail.entries[0].type, '摘要');
    assert.equal(detail.entries[0].cycle, 'c1');
    assert.equal(detail.entries[0].hostTime, now - 1000);
    assert.equal(ordinaryCalls.length, 0, '纯摘要 ids 不触普通 store');

    const cross = await query.execute({ ids: [id] }, exec2);
    assert.equal(cross.count, 0);
    assert.deepEqual(cross.entries, []);
    const unknown = await query.execute({ ids: ['SUM-not-there'] }, exec1);
    assert.equal(unknown.count, 0);
    assert.deepEqual(unknown.entries, []);

    const miss = await query.execute({ ids: [id], text: 'no-such-xyz' }, exec1);
    assert.equal(miss.count, 0);
    const hit = await query.execute({ ids: [id], text: '  ids_only_full_body  ' }, exec1);
    assert.equal(hit.count, 1);
    const limited = await query.execute({ ids: [id], limit: 1 }, exec1);
    assert.equal(limited.count, 1);
    assert.equal(limited.total, 1);

    // 无 type 的列表/text 搜索仍只走普通路径，摘要不混入、不触摘要 store。
    const before = summaryQueries;
    const listNoType = await query.execute({ text: 'IDS_ONLY_FULL_BODY' }, exec1);
    assert.equal(listNoType.count, 0);
    assert.equal(ordinaryCalls.length, 1);
    assert.equal(summaryQueries, before, '无 type 且无摘要 ids 的列表/text 不解析摘要 store');
  }, { clock: () => now });
});

test('无 type 的混合 ids：摘要只按 id 展开；普通 id 原路径原字段；按原 ID 顺序合并，limit 整体生效', async () => {
  const now = 1_800_000_000_000;
  await withCore(async (summaryStore) => {
    await summaryStore.append(S1, { cycle: 'c1', hostTime: now - 1000, blocks: textBlocks('MIXED_SUM_BODY') });
    const sumId = (await summaryStore.query(S1, {})).entries[0].id;
    const ordinary = new Map([
      ['MEM-20260101-001', { id: 'MEM-20260101-001', status: 'active', type: 'fact', title: '普通一', detail: 'ORD_ONE' }],
      ['MEM-20260101-002', { id: 'MEM-20260101-002', status: 'proposed', type: 'todo', title: '普通二', detail: 'ORD_TWO' }],
    ]);
    const ordinaryCalls = [];
    const ordinaryStore = {
      query(filter) {
        ordinaryCalls.push(filter);
        const rows = (filter.ids ?? []).map((id) => ordinary.get(id)).filter(Boolean);
        const limited = rows.slice(0, Math.min(Math.max(Number(filter.limit ?? 20) || 20, 1), 100));
        return { count: limited.length, entries: limited };
      },
    };
    const query = createMemoryTools(ordinaryStore, { resolveSummaryStore: () => summaryStore })[MEM_QUERY_NAME].definition;

    const mixed = await query.execute({ ids: ['MEM-20260101-002', sumId, 'MEM-20260101-001', 'SUM-not-there'] }, exec1);
    assert.equal(mixed.count, 3);
    assert.deepEqual(mixed.entries.map((entry) => entry.id), ['MEM-20260101-002', sumId, 'MEM-20260101-001']);
    assert.equal(mixed.entries[1].detail, 'MIXED_SUM_BODY');
    assert.equal(mixed.entries[1].text, 'MIXED_SUM_BODY');
    assert.equal('text' in mixed.entries[0], false, '普通条目字段形状不被摘要路径改写');
    assert.equal(mixed.entries[0].detail, 'ORD_TWO');
    assert.deepEqual(ordinaryCalls[0].ids, ['MEM-20260101-002', 'MEM-20260101-001'],
      '普通 store 只收到普通 id，不收到 SUM id');

    const limited = await query.execute({ ids: ['MEM-20260101-002', sumId, 'MEM-20260101-001'], limit: 2 }, exec1);
    assert.equal(limited.count, 2);
    assert.equal(limited.total, 3);
    assert.deepEqual(limited.entries.map((entry) => entry.id), ['MEM-20260101-002', sumId]);

    // 纯普通 ids：不解析摘要 store、不触摘要查询；返回字段/计数与原来一致（无 total）。
    let summaryResolved = 0;
    const plainQuery = createMemoryTools(ordinaryStore, {
      resolveSummaryStore: () => { summaryResolved += 1; return summaryStore; },
    })[MEM_QUERY_NAME].definition;
    const plain = await plainQuery.execute({ ids: ['MEM-20260101-002', 'MEM-20260101-001'] }, exec1);
    assert.equal(summaryResolved, 0, '纯普通 ids 不触摘要 store');
    assert.equal(plain.count, 2);
    assert.equal('total' in plain, false);
    assert.deepEqual(plain.entries.map((entry) => entry.id), ['MEM-20260101-002', 'MEM-20260101-001']);
    assert.equal(plain.entries[0].detail, 'ORD_TWO');
  }, { clock: () => now });
});

test('普通 type 不混摘要：type=fact 的 ids 含 SUM 仍只走普通路径，不解析摘要 store', async () => {
  let summaryResolved = 0;
  const ordinaryCalls = [];
  const ordinaryStore = {
    query(filter) { ordinaryCalls.push(filter); return { count: 0, entries: [] }; },
  };
  const query = createMemoryTools(ordinaryStore, {
    resolveSummaryStore: () => { summaryResolved += 1; return null; },
  })[MEM_QUERY_NAME].definition;
  const result = await query.execute({ type: 'fact', ids: ['SUM-00000000-0000-0000-0000-000000000000'] }, exec1);
  assert.equal(result.count, 0);
  assert.equal(summaryResolved, 0, '普通 type 不得触发摘要 resolver');
  assert.equal(ordinaryCalls.length, 1);
  assert.deepEqual(ordinaryCalls[0].ids, ['SUM-00000000-0000-0000-0000-000000000000']);
});

test('仅摘要 ids 时摘要 store 不可用也显式失败（不伪装空成功、不回落普通 store）', async () => {
  const id = 'SUM-00000000-0000-0000-0000-000000000000';
  let ordinaryCalls = 0;
  const ordinaryStore = { query() { ordinaryCalls += 1; return { count: 0, entries: [] }; } };
  const audit = makeAudit();
  const noResolver = createMemoryTools(ordinaryStore, { audit })[MEM_QUERY_NAME].definition;
  await assert.rejects(
    noResolver.execute({ ids: [id] }, exec1),
    (error) => error.code === 'SUMMARY_UNAVAILABLE' && /summary-store-unavailable/.test(error.message),
  );
  assert.equal(ordinaryCalls, 0, '仅摘要 ids 不回落普通 store');
  assert.equal(audit.events.some((event) => event.event === 'summary-query-failed'), true);
  assert.equal(audit.events.some((event) => event.event === 'summary-cleanup-failed'), false);

  const nullResolver = createMemoryTools(ordinaryStore, { resolveSummaryStore: () => null })[MEM_QUERY_NAME].definition;
  await assert.rejects(nullResolver.execute({ ids: [id] }, exec1), /\[SUMMARY_UNAVAILABLE\]/);
  assert.equal(ordinaryCalls, 0);

  // 混合 ids 时摘要不可用同样显式失败，不返回只有普通条目的“部分成功”。
  await assert.rejects(
    noResolver.execute({ ids: ['MEM-20260101-001', id] }, exec1),
    /\[SUMMARY_UNAVAILABLE\]/,
  );
  assert.equal(ordinaryCalls, 0, '混合 ids 摘要不可用时不静默降级为普通结果');
});
