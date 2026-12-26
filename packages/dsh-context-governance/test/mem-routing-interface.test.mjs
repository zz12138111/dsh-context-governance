/**
 * P1 / T14：mem_* 根路由接口（resolver 拒绝 unmanaged/no-root；子会话只读）。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// C38 ⑯：本文件验证 legacy 根路由契约，显式 opt-out（默认已切会话指针库）。
process.env.DSH_CG_SESSION_MEMORY = '0';

import { apply } from '../src/index.js';
import { MEM_QUERY_NAME, MEM_WRITE_NAME, createMemoryTools } from '../src/tools/mem-tools.js';

/** A/B 负向快照：MEMORY.md、topics/*.md、audit.jsonl 的 hash + mtime。 */
async function snapshotGovernance(root) {
  const dir = path.join(root, 'memory', 'governance');
  const files = [path.join(dir, 'MEMORY.md'), path.join(dir, 'audit.jsonl')];
  try {
    for (const name of await fs.readdir(path.join(dir, 'topics'))) {
      if (name.endsWith('.md')) files.push(path.join(dir, 'topics', name));
    }
  } catch {
    /* 无 topics 目录也算快照 */
  }
  const snapshot = {};
  for (const file of [...new Set(files)].sort()) {
    const rel = path.relative(dir, file);
    try {
      const data = await fs.readFile(file);
      const stat = await fs.stat(file);
      snapshot[rel] = {
        hash: createHash('sha256').update(data).digest('hex'),
        mtimeMs: stat.mtimeMs,
      };
    } catch {
      snapshot[rel] = null;
    }
  }
  return snapshot;
}

function makeStore() {
  return {
    calls: [],
    query(filter) {
      this.calls.push(['query', filter]);
      return { count: 0, entries: [] };
    },
    async create(args) {
      this.calls.push(['create', args]);
      return { id: 'MEM-20261026-1001', status: 'proposed', type: 'fact', title: String(args.title ?? '') };
    },
  };
}

function makeAudit() {
  return { entries: [], append(event, details) { this.entries.push({ event, ...details }); } };
}

const execFor = (id, header = {}) => ({ agent: { session: { id, header } } });

test('P1/T14 resolver 收到 exec；NO_ROOT 拒绝 mem_query 并写 memory-tool-rejected', async () => {
  const store = makeStore();
  const audit = makeAudit();
  const seen = [];
  const tools = createMemoryTools(store, {
    resolveStore: (exec) => {
      seen.push(exec);
      return { ok: false, code: 'NO_ROOT', message: 'no project root for this session' };
    },
    audit,
  });
  const exec = execFor('session-no-root');
  await assert.rejects(tools[MEM_QUERY_NAME].definition.execute({}, exec), /\[NO_ROOT\]/);
  assert.equal(seen[0], exec, 'resolver 必须收到原始 exec');
  assert.equal(store.calls.length, 0, '拒绝时不得查询 store');
  const rejected = audit.entries.at(-1);
  assert.equal(rejected.event, 'memory-tool-rejected');
  assert.equal(rejected.tool, MEM_QUERY_NAME);
  assert.equal(rejected.code, 'NO_ROOT');
});

test('P1/T14 unmanaged 根拒绝 mem_write（ROOT_UNMANAGED）', async () => {
  const store = makeStore();
  const audit = makeAudit();
  const tools = createMemoryTools(store, {
    resolveStore: () => ({ ok: false, code: 'ROOT_UNMANAGED', message: 'registered but not managed in P1', reason: 'unmanaged-root' }),
    audit,
  });
  await assert.rejects(
    tools[MEM_WRITE_NAME].definition.execute({ op: 'create', detail: '测试正文（夹具）', type: 'fact', title: 't', writer: 'model', confidence: 0.5 }, execFor('s1')),
    /\[ROOT_UNMANAGED\]/,
  );
  assert.equal(store.calls.length, 0);
  assert.equal(audit.entries.at(-1).code, 'ROOT_UNMANAGED');
});

test('P1/T14 子会话：mem_write 拒绝且不调 resolver；mem_query 允许只读', async () => {
  const store = makeStore();
  const audit = makeAudit();
  let resolveCalls = 0;
  const tools = createMemoryTools(store, {
    resolveStore: () => { resolveCalls += 1; return { ok: true, store, entry: null }; },
    audit,
  });
  const subagent = execFor('session-sub', { origin: 'subagent', parentSession: 'session-parent' });
  await assert.rejects(
    tools[MEM_WRITE_NAME].definition.execute({ op: 'create', detail: '测试正文（夹具）', type: 'fact', title: 't' }, subagent),
    /\[SUBAGENT_NO_MEMORY_WRITE\]/,
  );
  assert.equal(resolveCalls, 0, '子会话写拒绝应早于根路由');
  const rejected = audit.entries.at(-1);
  assert.equal(rejected.event, 'memory-tool-rejected');
  assert.equal(rejected.subagent, true);
  assert.equal(rejected.reason, 'subagent');

  const result = await tools[MEM_QUERY_NAME].definition.execute({}, subagent);
  assert.equal(result.count, 0);
  assert.equal(resolveCalls, 1, '子会话读允许进入 resolver');
});

test('P1/T14 默认单 store 行为不变（无 resolver 时）', async () => {
  const store = makeStore();
  const tools = createMemoryTools(store);
  const result = await tools[MEM_QUERY_NAME].definition.execute({ text: 'x' });
  assert.equal(result.count, 0);
  const created = await tools[MEM_WRITE_NAME].definition.execute({ op: 'create', detail: '测试正文（夹具）', type: 'fact', title: 't' });
  assert.equal(created.id, 'MEM-20261026-1001');
  assert.equal(store.calls.length, 2);
});

test('P2/T14 apply 接线：A/B 根各自读写、跨根 text 拒绝、project 强制、B 根 hash/mtime 不变', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'cg-mem-apply-'));
  const home = path.join(base, 'home');
  const profile = { name: 'prof', dir: path.join(base, 'profile'), home };
  const primary = path.join(base, 'primary');
  const other = path.join(base, 'other');
  await fs.mkdir(path.join(primary, '.git'), { recursive: true });
  await fs.mkdir(path.join(other, '.git'), { recursive: true });
  const registered = [];
  const cleanups = [];
  const ctx = {
    tools: { register: (definition) => registered.push(definition) },
    commands: { register: () => {} },
    get(name) {
      if (name === 'profileContext') return profile;
      if (name === 'commands') return ctx.commands;
      if (name === 'sessionProjections') {
        return { getProjections: () => ({ values: { subagent: null }, meta: {} }) };
      }
      return undefined;
    },
    effect: (factory) => cleanups.push(factory),
    on: () => () => {},
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  };
  try {
    await apply(ctx, { projectRoot: primary, compression: { enabled: false }, project: 'test' });
    const query = registered.find((definition) => definition.name === MEM_QUERY_NAME);
    assert.ok(query, 'mem_query 应注册');
    const write = registered.find((definition) => definition.name === MEM_WRITE_NAME);
    const exec = (header) => ({ agent: { session: { id: header.id ?? 's', header } } });

    const otherQuery = await query.execute({}, exec({ id: 's-other', cwd: other }));
    assert.equal(otherQuery.count, 0, 'P2：非主根会话可以只读自己的根');
    const otherWrite = await write.execute(
      { op: 'create', detail: '测试正文（夹具）', type: 'fact', title: 'other-root', writer: 'rule' },
      exec({ id: 's-other', cwd: other }),
    );
    assert.match(otherWrite.id, /^MEM-/);
    const otherMemory = await fs.readFile(path.join(other, 'memory', 'governance', 'MEMORY.md'), 'utf8');
    assert.match(otherMemory, /other-root/);
    const bBefore = await snapshotGovernance(other);
    const ownWrite = await write.execute(
      { op: 'create', detail: '测试正文（夹具）', type: 'fact', title: 'own-root', writer: 'rule' },
      exec({ id: 's-own', cwd: primary }),
    );
    assert.match(ownWrite.id, /^MEM-/);
    const primaryMemory = await fs.readFile(path.join(primary, 'memory', 'governance', 'MEMORY.md'), 'utf8');
    assert.match(primaryMemory, /own-root/);
    assert.equal(primaryMemory.includes('other-root'), false, 'A 根不得写 B 根内容');
    assert.equal(otherMemory.includes('own-root'), false, 'B 根不得写 A 根内容');
    const cross = await query.execute({ ids: [otherWrite.id] }, exec({ id: 's-own', cwd: primary }));
    // 记忆 ID 是 per-store 的：两套 store 可能生成同号 ID；A 根即使匹配到同号，
    // 也只能返回 A 自己的条目，绝不能返回 B 的正文/标题。
    assert.ok(cross.count <= 1, '跨根 ids 最多命中本根同号条目');
    if (cross.count === 1) {
      assert.notEqual(cross.entries[0].title, 'other-root', '不得读到 B 根内容');
    }
    const crossText = await query.execute({ text: 'other-root' }, exec({ id: 's-own', cwd: primary }));
    assert.equal(crossText.count, 0, '跨根 text 查询不得命中');
    // C36 起：无 .git 的 cwd 也纳管；只有 cwd 缺失/不可用时才是 NO_ROOT。
    await assert.rejects(query.execute({}, exec({ id: 's-noroot' })), /\[NO_ROOT\]/);
    const own = await query.execute({}, exec({ id: 's-own', cwd: primary }));
    assert.equal(own.count, 1);
    assert.equal(own.entries[0].title, 'own-root');
    const bAfter = await snapshotGovernance(other);
    assert.deepEqual(bAfter, bBefore, 'A 根写/查前后，B 根 MEMORY/topics/audit 的 hash 与 mtime 必须不变');
    await assert.rejects(
      write.execute(
        { op: 'create', detail: '测试正文（夹具）', type: 'fact', title: 'bad-project', writer: 'rule', project: 'not-this-root' },
        exec({ id: 's-own', cwd: primary }),
      ),
      /\[BAD_ARGS\]/,
    );
    await assert.rejects(
      write.execute({ op: 'create', detail: '测试正文（夹具）', type: 'fact', title: 't' }, exec({ id: 's-sub', origin: 'subagent', parentSession: 's-own' })),
      /\[SUBAGENT_NO_MEMORY_WRITE\]/,
    );
  } finally {
    for (const factory of cleanups.splice(0).reverse()) {
      try {
        const cleanup = factory();
        if (typeof cleanup === 'function') await cleanup();
      } catch {
        /* ignore */
      }
    }
    await fs.rm(base, { recursive: true, force: true });
  }
});
