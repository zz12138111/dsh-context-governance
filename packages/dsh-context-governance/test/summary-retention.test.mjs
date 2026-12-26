import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DAY_MS,
  DEFAULT_RETENTION_N,
  DEFAULT_RETENTION_T,
  effectiveRetention,
  isRetentionDecimal,
  planPrune,
  retentionThresholdMs,
} from '../src/summary/index.js';

const NOW = 1_800_000_000_000;

function liveOf(...specs) {
  return specs.map(([id, hostTime]) => ({ id, hostTime }));
}

test('T/N 仅接受规范十进制正整数字符串（无符号/空白/前导零/小数/指数/空）', () => {
  for (const good of ['1', '30', '100', '9007199254740993', '100000000000000000000', '9'.repeat(200)]) {
    assert.equal(isRetentionDecimal(good), true, good);
  }
  for (const bad of ['', '0', '-1', '+1', ' 1', '1 ', '01', '1.0', '1e3', '1E3', '0x10', '1n', 'abc', '١٢', '1\n']) {
    assert.equal(isRetentionDecimal(bad), false, JSON.stringify(bad));
  }
  for (const bad of [30, 100n, null, undefined, {}, [], true, Number.MAX_SAFE_INTEGER]) {
    assert.equal(isRetentionDecimal(bad), false, String(bad));
  }
});

test('默认有效值 30/100 且不伪造显式设置', () => {
  assert.equal(DEFAULT_RETENTION_T, '30');
  assert.equal(DEFAULT_RETENTION_N, '100');
  const none = effectiveRetention(null);
  assert.deepEqual(none, { T: '30', N: '100', explicitT: false, explicitN: false });
  const tOnly = effectiveRetention({ T: '7' });
  assert.deepEqual(tOnly, { T: '7', N: '100', explicitT: true, explicitN: false });
  const nOnly = effectiveRetention({ N: '5' });
  assert.deepEqual(nOnly, { T: '30', N: '5', explicitT: false, explicitN: true });
});

test('T→毫秒 BigInt 精确换算，任意大数不溢出、不改原值', () => {
  assert.equal(retentionThresholdMs('1'), 86400000n);
  assert.equal(retentionThresholdMs('30'), 30n * DAY_MS);
  assert.equal(retentionThresholdMs('9007199254740993'), 9007199254740993n * DAY_MS);
  assert.equal(retentionThresholdMs('100000000000000000000'), 100000000000000000000n * DAY_MS);
  assert.equal(retentionThresholdMs('0'), null);
  assert.equal(retentionThresholdMs('1.5'), null);
  assert.equal(retentionThresholdMs(30), null);
});

test('T 边界：恰好 T 天到期删除，差 1ms 保留（BigInt 比较，不经 Date）', () => {
  const T = '30';
  const threshold = 30n * DAY_MS;
  const boundary = Number(BigInt(NOW) - threshold);
  const fresh = planPrune(liveOf(['old', boundary + 1]), { T, N: '100', nowMs: NOW });
  assert.equal(fresh.remove.length, 0);
  assert.equal(fresh.keep.length, 1);
  const expired = planPrune(liveOf(['old', boundary]), { T, N: '100', nowMs: NOW });
  assert.equal(expired.remove.length, 1);
  assert.equal(expired.remove[0].reason, 'ttl');
  assert.equal(expired.keep.length, 0);
});

test('N 边界：等于 N 保留，N+1 从最旧整条删除', () => {
  const live = liveOf(['a', NOW - 5000], ['b', NOW - 4000], ['c', NOW - 3000]);
  const atN = planPrune(live, { T: '30', N: '3', nowMs: NOW });
  assert.equal(atN.remove.length, 0);
  const over = planPrune(live, { T: '30', N: '2', nowMs: NOW });
  assert.deepEqual(over.remove.map(({ entry }) => entry.id), ['a']);
  assert.deepEqual(over.keep.map((entry) => entry.id), ['b', 'c']);
  assert.equal(over.remove[0].reason, 'count');
});

test('T、N 任一越界都从最旧清到两条件同时满足', () => {
  const live = liveOf(
    ['a', NOW - 40 * 86400000],
    ['b', NOW - 1000],
    ['c', NOW - 900],
    ['d', NOW - 800],
  );
  // N=2 已超量；同时 a 已过期。
  const plan = planPrune(live, { T: '30', N: '2', nowMs: NOW });
  assert.deepEqual(plan.remove.map(({ entry }) => entry.id), ['a', 'b']);
  assert.deepEqual(plan.keep.map((entry) => entry.id), ['c', 'd']);
  // 仅 T 越界但 N 不越界：只清过期。
  const onlyT = planPrune(live, { T: '30', N: '10', nowMs: NOW });
  assert.deepEqual(onlyT.remove.map(({ entry }) => entry.id), ['a']);
  assert.equal(onlyT.keep.length, 3);
});

test('同刻视为同样新旧：不要求稳定业务序，但 T/N 约束仍满足', () => {
  const live = liveOf(['a', NOW - 100], ['b', NOW - 100], ['c', NOW - 100], ['d', NOW - 100]);
  const plan = planPrune(live, { T: '30', N: '2', nowMs: NOW });
  assert.equal(plan.keep.length, 2);
  assert.equal(plan.remove.length, 2);
  assert.equal(new Set([...plan.keep, ...plan.remove.map(({ entry }) => entry)]).size, 4);
});

test('超大 T/N：保存原值可比较，不提前误删', () => {
  const T = '9007199254740993';
  const N = '9007199254740993';
  const live = liveOf(['a', 0], ['b', NOW]);
  // 极旧条目在超大 T 下也不到期；N 巨大不超量。
  const plan = planPrune(live, { T, N, nowMs: NOW });
  assert.equal(plan.remove.length, 0);
  const plan2 = planPrune(live, { T: '100000000000000000000', N: '100000000000000000000', nowMs: NOW });
  assert.equal(plan2.remove.length, 0);
  // 有限夹具下精确比较仍生效。
  const finite = planPrune(live, { T, N: '1', nowMs: NOW });
  assert.deepEqual(finite.remove.map(({ entry }) => entry.id), ['a']);
});

test('极小 T/N 不因近似/溢出误删；仅真正越界才删', () => {
  const justInside = planPrune(liveOf(['a', NOW - 86400000 + 1]), { T: '1', N: '100', nowMs: NOW });
  assert.equal(justInside.remove.length, 0);
  const exact = planPrune(liveOf(['a', NOW - 86400000]), { T: '1', N: '100', nowMs: NOW });
  assert.equal(exact.remove.length, 1);
  const nOne = planPrune(liveOf(['a', NOW - 2], ['b', NOW - 1]), { T: '30', N: '1', nowMs: NOW });
  assert.deepEqual(nOne.keep.map((entry) => entry.id), ['b']);
});
