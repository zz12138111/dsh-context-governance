/**
 * 第三轮独立复核反例回归：
 * P1-A sweepTemps 混合 rm 结果必须整目录复核（no-op rm 不得计 removed）；
 * P1-B 相对 rootDir 构造后在另一个 cwd 操作必须仍指向同一库（构造时固定绝对输入）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import {
  createSummaryStore,
  nodeIo,
  summarySessionDir,
  sweepTemps,
  visibleTextOf,
} from '../src/summary/index.js';
import { STATE_FILE_NAME } from '../src/summary/constants.js';
import { makeTempRoot, textBlocks } from './summary-helpers.mjs';

const T0 = 1_800_000_000_000;
const S1 = 'session-round3-0001';

function wrapIo(overrides) {
  return { ...nodeIo, ...overrides };
}

async function withRoot(fn) {
  const root = await makeTempRoot('cg-summary-r3-');
  try {
    return await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

async function makeTempFiles(dir, names) {
  await fs.mkdir(dir, { recursive: true });
  for (const name of names) {
    await fs.writeFile(path.join(dir, name), `{"secret":"BODY_OF_${name}"}`, 'utf8');
  }
}

const TEMP_A = '.tmp-state.json-99999-1-aaaaaaaa';
const TEMP_B = '.tmp-state.json-99999-2-bbbbbbbb';
const TEMP_C = '.tmp-retention.json-99999-3-cccccccc';

// ---------- P1-A: 混合 rm 结果必须整目录复核 ----------

test('P1-A 混合：A rm no-op（不抛错）、B rm 抛 EACCES → 两者都进 residual、removed 不虚报，ok:false', async () => {
  await withRoot(async (root) => {
    const dir = path.join(root, 'mixed');
    await makeTempFiles(dir, [TEMP_A, TEMP_B]);
    const io = wrapIo({
      async rm(file, options) {
        const name = path.basename(file);
        if (name === TEMP_A) return undefined; // 真实 no-op：不抛错，文件仍在
        if (name === TEMP_B) throw Object.assign(new Error('injected EACCES'), { code: 'EACCES' });
        return nodeIo.rm(file, options);
      },
    });
    const r = await sweepTemps(dir, io);
    assert.equal(r.ok, false);
    assert.equal(r.removed, 0, 'no-op rm 不得被计为已清');
    assert.equal(r.readdirError, null);
    assert.equal(r.residual.length, 2);
    const byName = new Map(r.residual.map((item) => [item.name, item]));
    assert.deepEqual(byName.get(TEMP_A), { name: TEMP_A, code: 'TEMP_REMAINS', phase: 'verify' });
    assert.deepEqual(byName.get(TEMP_B), { name: TEMP_B, code: 'EACCES', phase: 'rm' });
    // 两个文件真实都还在（含正文），结果里不含正文
    assert.equal(await fs.readFile(path.join(dir, TEMP_A), 'utf8').then((s) => s.includes('BODY_OF_')), true);
    assert.equal(await fs.readFile(path.join(dir, TEMP_B), 'utf8').then((s) => s.includes('BODY_OF_')), true);
    assert.equal(JSON.stringify(r).includes('BODY_OF_'), false);
  });
});

test('P1-A 混合：A rm 成功真删、B rm no-op、C rm 抛错 → removed 只数真删的 1，B/C 在 residual', async () => {
  await withRoot(async (root) => {
    const dir = path.join(root, 'mixed2');
    await makeTempFiles(dir, [TEMP_A, TEMP_B, TEMP_C]);
    const io = wrapIo({
      async rm(file, options) {
        const name = path.basename(file);
        if (name === TEMP_A) return nodeIo.rm(file, options); // 真删
        if (name === TEMP_B) return undefined; // no-op
        if (name === TEMP_C) throw Object.assign(new Error('injected EBUSY'), { code: 'EBUSY' });
        return nodeIo.rm(file, options);
      },
    });
    const r = await sweepTemps(dir, io);
    assert.equal(r.ok, false);
    assert.equal(r.removed, 1);
    assert.equal(r.residual.length, 2);
    const names = r.residual.map((item) => item.name).sort();
    assert.deepEqual(names, [TEMP_B, TEMP_C].sort());
    const byName = new Map(r.residual.map((item) => [item.name, item]));
    assert.equal(byName.get(TEMP_B).phase, 'verify');
    assert.equal(byName.get(TEMP_B).code, 'TEMP_REMAINS');
    assert.equal(byName.get(TEMP_C).phase, 'rm');
    assert.equal(byName.get(TEMP_C).code, 'EBUSY');
    // 只有 A 真的不在了
    await assert.rejects(fs.stat(path.join(dir, TEMP_A)), { code: 'ENOENT' });
    await fs.stat(path.join(dir, TEMP_B));
    await fs.stat(path.join(dir, TEMP_C));
  });
});

test('P1-A 全成：removed 计数准确、residual 空、ok:true；全败：removed:0 且全列；无 temp：removed:0 ok:true', async () => {
  await withRoot(async (root) => {
    const dir = path.join(root, 'all');
    await makeTempFiles(dir, [TEMP_A, TEMP_B]);
    const good = await sweepTemps(dir, nodeIo);
    assert.deepEqual(good, { ok: true, removed: 2, residual: [], readdirError: null });
    await assert.rejects(fs.stat(path.join(dir, TEMP_A)), { code: 'ENOENT' });

    await makeTempFiles(dir, [TEMP_A, TEMP_B]);
    const allFail = wrapIo({
      async rm() { throw Object.assign(new Error('injected EACCES'), { code: 'EACCES' }); },
    });
    const r1 = await sweepTemps(dir, allFail);
    assert.equal(r1.ok, false);
    assert.equal(r1.removed, 0);
    assert.equal(r1.residual.length, 2);
    assert.equal(r1.residual.every((x) => x.phase === 'rm' && x.code === 'EACCES'), true);

    const empty = await sweepTemps(path.join(root, 'does-not-exist'), nodeIo);
    assert.deepEqual(empty, { ok: true, removed: 0, residual: [], readdirError: null });
    await fs.rm(dir, { recursive: true, force: true });
    await fs.mkdir(dir, { recursive: true });
    const none = await sweepTemps(dir, nodeIo);
    assert.deepEqual(none, { ok: true, removed: 0, residual: [], readdirError: null });
  });
});

test('P1-A readdir 失败：removed:0、未确认名字进 residual（带 rm 错误码或 readdir 码）、ok:false', async () => {
  await withRoot(async (root) => {
    const dir = path.join(root, 'readdir-fail');
    await makeTempFiles(dir, [TEMP_A, TEMP_B]);
    let reads = 0;
    const io = wrapIo({
      async readdir(d) {
        reads += 1;
        if (reads >= 2) throw Object.assign(new Error('injected EIO'), { code: 'EIO' });
        return nodeIo.readdir(d);
      },
      async rm(file, options) {
        if (path.basename(file) === TEMP_B) throw Object.assign(new Error('injected EACCES'), { code: 'EACCES' });
        return nodeIo.rm(file, options);
      },
    });
    const r = await sweepTemps(dir, io);
    assert.equal(reads, 2, '必须做第二次 readdir 复核');
    assert.equal(r.ok, false);
    assert.equal(r.removed, 0);
    assert.equal(r.readdirError, 'EIO');
    assert.equal(r.residual.length, 2);
    const byName = new Map(r.residual.map((item) => [item.name, item]));
    assert.deepEqual(byName.get(TEMP_B), { name: TEMP_B, code: 'EACCES', phase: 'rm' });
    assert.deepEqual(byName.get(TEMP_A), { name: TEMP_A, code: 'EIO', phase: 'verify' });
    // 复核读不出：A 的 rm 虽返回成功，也不得计入 removed（无法确认）——保守列为未确认；
    // 实际文件可能已被 rm 删掉，但 B 一定还在。
    await fs.stat(path.join(dir, TEMP_B));
  });
});

test('P1-A store 级：canonical 已删但两个 temp 一个 no-op 一个 EACCES → query 仍 fail-closed，不宣称成功、不返回正文', async () => {
  await withRoot(async (root) => {
    const store0 = createSummaryStore({ rootDir: root, clock: () => T0 });
    const ok = await store0.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('canonical body') });
    assert.equal(ok.status, 'success');
    const dir = summarySessionDir(root, S1);
    await fs.writeFile(path.join(dir, TEMP_A), '{"ghost":"TEMP_A_SECRET"}', 'utf8');
    await fs.writeFile(path.join(dir, TEMP_B), '{"ghost":"TEMP_B_SECRET"}', 'utf8');
    const io = wrapIo({
      async rm(file, options) {
        const name = path.basename(file);
        if (name === TEMP_A) return undefined; // no-op
        if (name === TEMP_B) throw Object.assign(new Error('injected EACCES'), { code: 'EACCES' });
        return nodeIo.rm(file, options);
      },
    });
    const store = createSummaryStore({ rootDir: root, io, clock: () => T0 });
    const q = await store.query(S1, {});
    assert.equal(q.ok, false);
    assert.equal(q.reason, 'temp-cleanup-failed');
    assert.equal(q.committed, false);
    assert.equal('entries' in q, false);
    assert.equal(q.tempCleanup.ok, false);
    assert.equal(q.tempCleanup.removed, 0);
    assert.equal(q.tempCleanup.residual.length, 2);
    assert.equal(JSON.stringify(q).includes('TEMP_A_SECRET'), false);
    assert.equal(JSON.stringify(q).includes('TEMP_B_SECRET'), false);
    // 仍可读（未清掉），且 canonical 未变
    assert.equal((await fs.readFile(path.join(dir, TEMP_A), 'utf8')).includes('TEMP_A_SECRET'), true);
    assert.equal((await fs.readFile(path.join(dir, STATE_FILE_NAME), 'utf8')).includes('canonical body'), true);
  });
});

// ---------- P1-B: 相对 rootDir 的 cwd 切换 ----------

test('P1-B 相对 rootDir 在 cwd A 构造，切到 cwd B 同实例 query/append 仍指向 A 的同一库', async () => {
  const origCwd = process.cwd();
  await withRoot(async (root) => {
    const dirA = path.join(root, 'A');
    const dirB = path.join(root, 'B');
    await fs.mkdir(dirA, { recursive: true });
    await fs.mkdir(dirB, { recursive: true });
    try {
      process.chdir(dirA);
      const store = createSummaryStore({ rootDir: 'lib', clock: () => T0 });
      const expectedRoot = path.join(dirA, 'lib');
      assert.equal(store.rootDir, expectedRoot);
      assert.equal(path.isAbsolute(store.rootDir), true);
      const a1 = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('from cwd A') });
      assert.equal(a1.status, 'success');

      process.chdir(dirB);
      // 同实例：仍读 A 库，不在 B 新建库
      const q = await store.query(S1, {});
      assert.equal(q.ok, true);
      assert.equal(q.count, 1);
      assert.equal(q.entries[0].id, a1.entry.id);
      const detail = await store.query(S1, { ids: [a1.entry.id] });
      assert.equal(detail.entries[0].text, 'from cwd A');
      const a2 = await store.append(S1, { cycle: 'c2', hostTime: T0 + 1, blocks: textBlocks('after chdir') });
      assert.equal(a2.status, 'success');
      const q2 = await store.query(S1, {});
      assert.equal(q2.count, 2);
      // A 库在 A 下，B 下没有 lib
      const rawA = JSON.parse(await fs.readFile(path.join(summarySessionDir(expectedRoot, S1), STATE_FILE_NAME), 'utf8'));
      assert.equal(rawA.live.length, 2);
      assert.equal(rawA.generation, 2);
      await assert.rejects(fs.stat(path.join(dirB, 'lib')), { code: 'ENOENT' });
      // 另一个用相对 rootDir 在 B 构造的实例指向 B 自己的库（分叉目录不再发生）
      const storeB = createSummaryStore({ rootDir: 'lib', clock: () => T0 });
      assert.equal(storeB.rootDir, path.join(dirB, 'lib'));
      assert.equal((await storeB.query(S1, {})).count, 0);
      const b1 = await storeB.append(S1, { cycle: 'b1', hostTime: T0, blocks: textBlocks('B lib') });
      assert.equal(b1.status, 'success');
      assert.equal((await store.query(S1, {})).count, 2);
      assert.equal((await storeB.query(S1, {})).count, 1);
      // 切回 A：同一实例仍 A
      process.chdir(dirA);
      assert.equal((await store.query(S1, {})).count, 2);
      assert.equal((await store.getRetention(S1)).ok, true);
    } finally {
      process.chdir(origCwd);
    }
  });
});

test('P1-B 相对 rootDir + 每次 realpath 仍跟踪别名（构造固定绝对输入，但不缓存 canonical）', async () => {
  const origCwd = process.cwd();
  await withRoot(async (root) => {
    const dirA = path.join(root, 'A');
    const dirB = path.join(root, 'B');
    const real = path.join(root, 'real');
    const alias = path.join(root, 'alias');
    await fs.mkdir(dirA, { recursive: true });
    await fs.mkdir(dirB, { recursive: true });
    await fs.mkdir(real, { recursive: true });
    let junctionOk = true;
    try {
      await fs.symlink(real, alias, 'junction');
    } catch {
      junctionOk = false;
    }
    if (!junctionOk) return;
    try {
      process.chdir(dirA);
      // 相对路径构造 -> 固定为 A 下的绝对 alias；每次操作 realpath 到 real
      const store = createSummaryStore({ rootDir: path.relative(dirA, alias), clock: () => T0 });
      assert.equal(store.rootDir, path.resolve(dirA, path.relative(dirA, alias)));
      const r = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('via alias') });
      assert.equal(r.status, 'success');
      process.chdir(dirB);
      assert.equal((await store.query(S1, {})).count, 1);
      // 写入落在 real 下（归一后路径），不在 A 或 B 下另建
      const raw = JSON.parse(await fs.readFile(path.join(summarySessionDir(real, S1), STATE_FILE_NAME), 'utf8'));
      assert.equal(raw.live[0].text, 'via alias');
      assert.equal((await store.query(S1, { ids: [r.entry.id] })).entries[0].text, 'via alias');
    } finally {
      process.chdir(origCwd);
    }
  });
});

// ---------- 补：retention 已提交 + 清理提交结果不明（semantic） ----------

test('retention 已落盘但 state 清理提交结果不明 → status ambiguous、committed unknown、retentionCommitted true、cleanupCommitted unknown；恢复后按新值清', async () => {
  await withRoot(async (root) => {
    let now = T0 - 50 * 86400000;
    let failAfterRename = false;
    let breakStateRead = false;
    const io = wrapIo({
      async rename(from, to) {
        const out = await nodeIo.rename(from, to);
        if (failAfterRename && to.includes('state.json')) {
          breakStateRead = true;
          throw Object.assign(new Error('injected EIO'), { code: 'EIO' });
        }
        return out;
      },
      async readFile(file, encoding) {
        if (breakStateRead && file.includes('state.json')) {
          throw Object.assign(new Error('injected EIO'), { code: 'EIO' });
        }
        return nodeIo.readFile(file, encoding);
      },
    });
    const store = createSummaryStore({ rootDir: root, io, clock: () => now });
    await store.setRetention(S1, { T: '1000' });
    const a = await store.append(S1, { cycle: 'old', hostTime: T0 - 40 * 86400000, blocks: textBlocks('old body') });
    assert.equal(a.status, 'success');
    now = T0;
    failAfterRename = true;
    const r = await store.setRetention(S1, { T: '1' });
    assert.equal(r.ok, false);
    assert.equal(r.status, 'ambiguous');
    assert.equal(r.committed, 'unknown');
    assert.equal(r.changed, true);
    assert.equal(r.retentionCommitted, true);
    assert.equal(r.cleanupCommitted, 'unknown');
    assert.equal(r.T, '1');
    assert.equal(r.retentionCommitted, true);
    // 保留值确已落盘（读 retention 不受影响）
    assert.equal((await store.getRetention(S1)).T, '1');
    failAfterRename = false;
    breakStateRead = false;
    // 恢复可读后：state 已是清理后的新代（rename 成功才抛的错）→ 直接读到已清理
    const q = await store.query(S1, {});
    assert.equal(q.ok, true);
    assert.equal(q.count, 0);
    assert.equal((await store.getRetention(S1)).T, '1');
    const raw = JSON.parse(await fs.readFile(path.join(summarySessionDir(root, S1), STATE_FILE_NAME), 'utf8'));
    assert.equal(raw.live.length, 0);
  });
});

test('text 投影仍为官方默认空 join（回归，不改口径）', () => {
  assert.equal(visibleTextOf([{ type: 'text', text: 'AB' }, { type: 'text', text: 'CD' }]), 'ABCD');
  assert.equal(visibleTextOf([{ type: 'text', text: 'A\n' }, { type: 'text', text: 'B' }]), 'A\nB');
});
