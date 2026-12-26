import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { createSummaryStore } from '../src/summary/index.js';
import { acquireSummaryLock } from '../src/summary/lock.js';
import {
  HELPER_PATH,
  makeTempRoot,
  spawnWorker,
  textBlocks,
  waitForFile,
} from './summary-helpers.mjs';

const T0 = 1_800_000_000_000;
const S1 = 'session-concurrency-0001';

async function withRoot(fn) {
  const root = await makeTempRoot('cg-summary-conc-');
  try {
    return await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

test('同进程并发 append 不同 cycle：不丢更新、无重复', async () => {
  await withRoot(async (root) => {
    const a = createSummaryStore({ rootDir: root, clock: () => T0 });
    const b = createSummaryStore({ rootDir: root, clock: () => T0 });
    const jobs = [];
    for (let i = 0; i < 12; i += 1) {
      jobs.push(a.append(S1, { cycle: `a-${i}`, hostTime: T0 - i, blocks: textBlocks(`A${i}`) }));
      jobs.push(b.append(S1, { cycle: `b-${i}`, hostTime: T0 - i, blocks: textBlocks(`B${i}`) }));
    }
    const results = await Promise.all(jobs);
    assert.equal(results.filter((r) => r.status === 'success').length, 24);
    const list = await a.query(S1, { limit: 100 });
    assert.equal(list.count, 24);
    assert.equal(new Set(list.entries.map((e) => e.cycle)).size, 24);
    assert.equal(new Set(list.entries.map((e) => e.id)).size, 24);
  });
});

test('同进程并发同 cycle：恰一成功，其余 already existing，不重复不覆盖', async () => {
  await withRoot(async (root) => {
    const a = createSummaryStore({ rootDir: root, clock: () => T0 });
    const b = createSummaryStore({ rootDir: root, clock: () => T0 });
    const jobs = Array.from({ length: 16 }, (_, i) => (i % 2 === 0 ? a : b).append(S1, {
      cycle: 'same-cycle',
      hostTime: T0,
      blocks: textBlocks(`attempt-${i}`),
    }));
    const results = await Promise.all(jobs);
    const winners = results.filter((r) => r.status === 'success');
    assert.equal(winners.length, 1);
    assert.equal(results.filter((r) => r.status === 'already' && r.kind === 'existing').length, 15);
    const list = await a.query(S1, {});
    assert.equal(list.count, 1);
    const detail = await a.query(S1, { ids: [list.entries[0].id] });
    const winnerIndex = results.findIndex((r) => r.status === 'success');
    assert.equal(detail.entries[0].text, `attempt-${winnerIndex}`);
  });
});

test('并发 append/query/setRetention/getRetention 混合：不丢更新，清理与最终状态一致', async () => {
  await withRoot(async (root) => {
    const store = createSummaryStore({ rootDir: root, clock: () => T0 });
    const jobs = [];
    for (let i = 0; i < 15; i += 1) {
      jobs.push(store.append(S1, { cycle: `mix-${i}`, hostTime: T0 - i, blocks: textBlocks(`mix-${i}`) }));
      jobs.push(store.query(S1, {}));
      jobs.push(store.getRetention(S1));
    }
    jobs.push(store.setRetention(S1, { N: '10' }));
    jobs.push(store.setRetention(S1, { T: '30' }));
    const results = await Promise.all(jobs);
    assert.equal(results.every((r) => r.ok === true), true);
    const final = await store.query(S1, { limit: 100 });
    assert.equal(final.count, 10);
    const retention = await store.getRetention(S1);
    assert.equal(retention.N, '10');
    assert.equal(retention.T, '30');
    // 最新的 10 条保留，最旧 5 条清掉并留 tombstone
    const cycles = new Set(final.entries.map((e) => e.cycle));
    for (let i = 0; i < 10; i += 1) assert.equal(cycles.has(`mix-${i}`), true);
    for (let i = 10; i < 15; i += 1) assert.equal(cycles.has(`mix-${i}`), false);
    const raw = JSON.parse(await fs.readFile(
      path.join(root, 'sessions', (await import('node:crypto')).createHash('sha256').update(S1).digest('hex'), 'state.json'),
      'utf8',
    ));
    assert.equal(raw.live.length, 10);
    assert.equal(raw.tombstones.length, 5);
    assert.equal(raw.tombstones.every((t) => Object.keys(t).sort().join(',') === 'cycle,status'), true);
  });
});

test('跨进程锁：命名管道互斥，临界区不重叠', async () => {
  await withRoot(async (root) => {
    const logFile = path.join(root, 'lock-interval.log');
    const w1 = spawnWorker(['lock-interval', root, S1, logFile, '8']);
    const w2 = spawnWorker(['lock-interval', root, S1, logFile, '8']);
    const [r1, r2] = await Promise.all([w1.done, w2.done]);
    assert.equal(r1.code, 0, r1.stderr);
    assert.equal(r2.code, 0, r2.stderr);
    const lines = (await fs.readFile(logFile, 'utf8')).trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(lines.length, 32);
    let held = null;
    for (const line of lines) {
      if (line.phase === 'enter') {
        assert.equal(held, null, `overlap: ${JSON.stringify(line)} while ${JSON.stringify(held)}`);
        held = line;
      } else {
        assert.notEqual(held, null);
        assert.equal(held.pid, line.pid);
        held = null;
      }
    }
    assert.equal(held, null);
    assert.equal(new Set(lines.filter((l) => l.phase === 'enter').map((l) => l.pid)).size, 2);
  });
});

test('跨进程并发 append 不同 cycle：都成功、无丢更新', async () => {
  await withRoot(async (root) => {
    const w1 = spawnWorker(['append-worker', root, S1, 'p1', '10', String(T0)]);
    const w2 = spawnWorker(['append-worker', root, S1, 'p2', '10', String(T0)]);
    const [r1, r2] = await Promise.all([w1.done, w2.done]);
    assert.equal(r1.code, 0, r1.stderr);
    assert.equal(r2.code, 0, r2.stderr);
    assert.equal(JSON.parse(r1.stdout).results.every((s) => s === 'success'), true);
    assert.equal(JSON.parse(r2.stdout).results.every((s) => s === 'success'), true);
    const store = createSummaryStore({ rootDir: root, clock: () => T0 + 100 });
    const list = await store.query(S1, { limit: 100 });
    assert.equal(list.count, 20);
    assert.equal(new Set(list.entries.map((e) => e.cycle)).size, 20);
  });
});

test('跨进程并发 append 同 cycle：恰一成功，另一 already existing', async () => {
  await withRoot(async (root) => {
    const w1 = spawnWorker(['append-one', root, S1, 'race-cycle', String(T0)]);
    const w2 = spawnWorker(['append-one', root, S1, 'race-cycle', String(T0)]);
    const [r1, r2] = await Promise.all([w1.done, w2.done]);
    assert.equal(r1.code, 0, r1.stderr);
    assert.equal(r2.code, 0, r2.stderr);
    const results = [JSON.parse(r1.stdout), JSON.parse(r2.stdout)];
    assert.equal(results.filter((r) => r.status === 'success').length, 1);
    assert.equal(results.filter((r) => r.status === 'already' && r.kind === 'existing').length, 1);
    const store = createSummaryStore({ rootDir: root, clock: () => T0 + 100 });
    assert.equal((await store.query(S1, {})).count, 1);
  });
});

test('持锁进程被杀：OS 释放管道，新进程/实例可取得锁并写；不靠 PID 陈旧判定', async () => {
  await withRoot(async (root) => {
    const readyFile = path.join(root, 'lock-hold.ready');
    const holder = spawnWorker(['lock-hold', root, S1, readyFile]);
    try {
      assert.equal(await waitForFile(readyFile), true, 'holder did not become ready');
      const store = createSummaryStore({ rootDir: root, clock: () => T0, lockTimeoutMs: 250 });
      const blocked = await store.query(S1, {});
      assert.equal(blocked.ok, false);
      assert.equal(blocked.reason, 'lock-timeout');
      assert.equal('entries' in blocked, false);
      // 别的会话不受此会话锁影响
      const other = await store.append('session-other-0002', { cycle: 'x', hostTime: T0, blocks: textBlocks('x') });
      assert.equal(other.status, 'success');
      holder.child.kill('SIGKILL');
      await holder.done;
    } finally {
      holder.child.kill('SIGKILL');
    }
    const store2 = createSummaryStore({ rootDir: root, clock: () => T0, lockTimeoutMs: 5000 });
    const r = await store2.append(S1, { cycle: 'after-crash', hostTime: T0, blocks: textBlocks('after crash') });
    assert.equal(r.status, 'success');
    assert.equal((await store2.query(S1, {})).count, 1);
  });
});

test('拿不到锁时查询不返回可能过期/已删正文；锁超时写失败不留记录', async () => {
  await withRoot(async (root) => {
    const store = createSummaryStore({ rootDir: root, clock: () => T0, lockTimeoutMs: 3000 });
    const ok = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('body') });
    assert.equal(ok.status, 'success');
    const held = await acquireSummaryLock({ rootDir: root, sessionId: S1, timeoutMs: 3000 });
    assert.equal(held.ok, true);
    try {
      const limited = createSummaryStore({ rootDir: root, clock: () => T0, lockTimeoutMs: 200 });
      const q = await limited.query(S1, { ids: [ok.entry.id] });
      assert.equal(q.ok, false);
      assert.equal(q.reason, 'lock-timeout');
      assert.equal('entries' in q, false);
      const a = await limited.append(S1, { cycle: 'c2', hostTime: T0, blocks: textBlocks('x') });
      assert.equal(a.ok, false);
      assert.equal(a.reason, 'lock-timeout');
      assert.equal(a.committed, 'unknown');
    } finally {
      await held.release();
    }
    assert.equal((await store.query(S1, {})).count, 1);
    // 锁已释放，同实例后续可用
    const after = await store.append(S1, { cycle: 'c2', hostTime: T0, blocks: textBlocks('x') });
    assert.equal(after.status, 'success');
  });
});

test('跨进程设置保留值后其他进程读回同一份（不依赖进程内缓存）', async () => {
  await withRoot(async (root) => {
    const store = createSummaryStore({ rootDir: root, clock: () => T0 });
    const big = '9007199254740993';
    const set = await store.setRetention(S1, { T: big, N: big });
    assert.equal(set.ok, true);
    const w = spawnWorker(['append-one', root, S1, 'child-cycle', String(T0)]);
    const done = await w.done;
    assert.equal(done.code, 0, done.stderr);
    assert.equal(JSON.parse(done.stdout).status, 'success');
    const got = await store.getRetention(S1);
    assert.equal(got.T, big);
    assert.equal(got.N, big);
    assert.equal((await store.query(S1, {})).count, 1);
  });
});

test('锁模块在非 win32 明确 unsupported（本机 win32 仅验证函数存在）', async () => {
  assert.equal(typeof acquireSummaryLock, 'function');
  assert.equal(path.basename(HELPER_PATH), 'summary-helpers.mjs');
  if (process.platform !== 'win32') {
    const r = await acquireSummaryLock({ rootDir: 'x', sessionId: 's' });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'unsupported-platform');
  }
});
