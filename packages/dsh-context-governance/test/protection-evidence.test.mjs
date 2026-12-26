import assert from 'node:assert/strict';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import {
  PROTECTION_EVIDENCE_VERSION,
  ProtectionEvidenceStore,
  protectionEvidenceKindsFromSnapshot,
} from '../src/compress/protection-evidence.js';
import { snapshotProtection, verifyProtection } from '../src/compress/protection.js';
import { MemoryStore } from '../src/memory/store.js';
import {
  FIVE_SECTION_SUMMARY,
  buildCompaction,
  healthyMessages,
} from './compress-helpers.mjs';
import {
  evidenceIdentity as ID,
  inspectEvidenceManifest,
  locatorOf,
  makeEvidenceRoot,
  makeEvidenceStore,
  readEvidenceTree,
  rewriteEvidenceEnvelope,
} from './protection-evidence-helpers.mjs';

const ALL_KINDS = ['latest-user', 'batch', 'rollback'];
const SENTINELS = Object.freeze({
  summary: 'SUMMARY_SENTINEL_847203___并非真实压缩输出___',
  user: 'USER_SENTINEL_918331___最新用户原话___',
  rules: 'RULE_SENTINEL_702241___规则路径与原文___',
  batch: 'BATCH_SENTINEL_319417___批次条目___',
  rollback: 'ROLLBACK_SENTINEL_672987___回滚路径___',
  tool: 'TOOL_SENTINEL_145688___call id与结果___',
  title: 'TITLE_SENTINEL_552093',
  detail: 'DETAIL_SENTINEL_221109',
});

function allSentinelText() {
  return Object.values(SENTINELS).join('\n');
}

async function committed(t, kinds = ALL_KINDS, identity = ID) {
  const store = await makeEvidenceStore(t);
  const result = await store.commitChecklist({ ...identity, kinds });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.materialized, true);
  return { store, result };
}

test('未提交、仅临时 tmp 均不授权；commit Promise 等 fsync+rename 后才 materialized', async (t) => {
  const root = await makeEvidenceRoot(t);
  const store = new ProtectionEvidenceStore({ rootDir: root });
  const before = await store.coverageFor(ID);
  assert.equal(before.ok, false);
  assert.equal(before.code, 'NOT_FOUND');
  assert.deepEqual(before.coverage, { entries: [], materializedIds: [] });

  // 把一次写人为卡在 fsync，证明返回值要等真正落定；在释放之前没有授权。
  let releaseFsync;
  const fsyncGate = new Promise((resolve) => { releaseFsync = resolve; });
  let fsyncEntered;
  const enteredFsync = new Promise((resolve) => { fsyncEntered = resolve; });
  const fsWithGate = {
    ...fsPromises,
    async open(file, ...args) {
      const handle = await fsPromises.open(file, ...args);
      return {
        writeFile: (...a) => handle.writeFile(...a),
        close: () => handle.close(),
        async sync() {
          fsyncEntered();
          await fsyncGate;
          await handle.sync();
        },
      };
    },
  };
  const gated = new ProtectionEvidenceStore({ rootDir: root, fs: fsWithGate });
  let returned = false;
  const committing = gated.commitChecklist({ ...ID, kinds: ALL_KINDS }).then((value) => {
    returned = true;
    return value;
  });
  await enteredFsync;
  assert.equal(returned, false, 'fsync 完成之前 commit 不应 resolve');
  assert.equal(gated.pendingCount, 1);
  assert.equal((await store.coverageFor(ID)).ok, false);
  const tmpBefore = await fsPromises.readdir(path.join(root, 'v1', 'tmp'));
  assert.equal(tmpBefore.length, 1);
  const during = await inspectTmp(root, tmpBefore[0]);
  assert.equal(during.includes(SENTINELS.summary), false);
  assert.equal(during.includes(SENTINELS.user), false);
  assert.equal((await store.coverageFor(ID)).ok, false, '尚在 tmp 的暂存字节不是可授权记录');

  releaseFsync();
  const committedResult = await committing;
  assert.equal(returned, true);
  assert.equal(committedResult.ok, true);
  assert.equal(committedResult.materialized, true);
  assert.deepEqual(committedResult.materializedIds, committedResult.entries.map((entry) => entry.id));
  assert.equal((await store.coverageFor(ID)).ok, true);
  assert.deepEqual(await fsPromises.readdir(path.join(root, 'v1', 'tmp')), []);
  assert.equal(await fsPromises.readdir(path.join(root, 'v1', 'locks')).then((items) => items.length), 0);
});

async function inspectTmp(root, name) {
  return fsPromises.readFile(path.join(root, 'v1', 'tmp', name), 'utf8');
}

test('写入失败不授予；目标未生成；失败临时文件不授权且 prune 可见清理', async (t) => {
  const root = await makeEvidenceRoot(t);
  const realNow = Date.now();
  let now = realNow;
  let failRename = true;
  let failWrite = false;
  const fs = {
    ...fsPromises,
    async rename(from, to) {
      if (failRename) {
        const err = new Error('injected rename failure');
        err.code = 'EIO';
        throw err;
      }
      return fsPromises.rename(from, to);
    },
  };
  let writeImpl = fsPromises.open;
  fs.open = async (file, ...args) => {
    if (!failWrite) return writeImpl(file, ...args);
    const err = new Error('injected open failure');
    err.code = 'EACCES';
    throw err;
  };
  const store = new ProtectionEvidenceStore({ rootDir: root, now: () => now, fs });
  const failed = await store.commitChecklist({ ...ID, kinds: ALL_KINDS });
  assert.equal(failed.ok, false);
  assert.equal(failed.materialized, false);
  assert.equal(failed.code, 'WRITE_FAILED');
  assert.equal(failed.errno, 'EIO');
  assert.equal(await fsPromises.stat(store.manifestPath(ID)).catch(() => null), null);
  const coverage = await store.coverageFor(ID);
  assert.equal(coverage.ok, false);
  assert.deepEqual(coverage.coverage, { entries: [], materializedIds: [] });
  assert.deepEqual(await fsPromises.readdir(path.join(root, 'v1', 'tmp')), [], '失败写清理自己的 tmp');

  failRename = false;
  failWrite = true;
  const failedOpen = await store.commitChecklist({ ...ID, kinds: ALL_KINDS });
  assert.equal(failedOpen.ok, false);
  assert.equal(failedOpen.materialized, false);
  assert.equal((await store.coverageFor(ID)).ok, false);
  failWrite = false;

  const ok = await store.commitChecklist({ ...ID, kinds: ALL_KINDS });
  assert.equal(ok.ok, true);
  assert.equal(ok.materialized, true);
  assert.equal((await store.coverageFor(ID)).ok, true);
  // 过期清理只看本域：写失败没留下任何『内存请求已成功』的缓存资格。
  now += 7 * 24 * 60 * 60 * 1000 + 1;
  assert.equal((await store.coverageFor(ID)).ok, false);
  const pruned = await store.prune();
  assert.equal(pruned.ok, true);
  assert.equal(pruned.removed, 1);
  assert.equal(await fsPromises.stat(store.manifestPath(ID)).catch(() => null), null);
});

test('同 session/cycle 三类提交后读取 IDs、顺序、deduped:false 与资格一致；幂等提交不换 ID', async (t) => {
  const { store, result } = await committed(t);
  const read = await store.readCommitted(ID);
  assert.equal(read.ok, true);
  assert.equal(read.materialized, true);
  assert.equal(read.state, 'committed');
  assert.deepEqual(read.entries, result.entries);
  assert.deepEqual(read.entries.map((entry) => entry.kind), ALL_KINDS);
  assert.equal(read.entries.every((entry) => entry.deduped === false), true);
  assert.equal(new Set(read.materializedIds).size, 3);
  for (const entry of read.entries) {
    assert.match(entry.id, /^psev_[0-9a-f]{32}$/);
    assert.equal(entry.id.startsWith('MEM-'), false);
  }
  const coverage = await store.coverageFor(ID);
  assert.deepEqual(coverage.coverage, { entries: read.entries, materializedIds: read.materializedIds });
  assert.equal(coverage.materialized, true);
  assert.equal(await fsPromises.stat(store.manifestPath(ID)).then((stats) => stats.isFile()), true);
  assert.equal(await fsPromises.readdir(path.join(store.rootDir, 'v1', 'locks')).then((items) => items.length), 0);

  const again = await store.commitChecklist({ ...ID, kinds: ALL_KINDS });
  assert.equal(again.ok, true);
  assert.equal(again.changed, false);
  assert.deepEqual(again.entries, result.entries);
  const partial = await store.commitChecklist({ ...ID, kinds: ['rollback'] });
  assert.equal(partial.ok, true);
  assert.equal(partial.changed, false);
  assert.deepEqual(partial.entries, result.entries);
  const grows = await store.commitChecklist({ ...ID, kinds: ['rollback', 'latest-user'] });
  assert.equal(grows.changed, false);

  const store2 = new ProtectionEvidenceStore({ rootDir: store.rootDir });
  const restored = await store2.coverageFor(ID);
  assert.equal(restored.ok, true);
  assert.deepEqual(restored.coverage.materializedIds, result.materializedIds);
  const extended = await store.commitChecklist({ ...ID, kinds: [...ALL_KINDS, 'batch'] });
  assert.equal(extended.ok, true);
  assert.deepEqual(extended.entries, result.entries);
});

test('同一周期分两次补齐 kinds：已签发 ID 稳定、只添新 kind、全部同一 backing；错误 kind 拒绝且无写', async (t) => {
  const store = await makeEvidenceStore(t);
  const first = await store.commitChecklist({ ...ID, kinds: ['rollback'] });
  assert.equal(first.ok, true);
  assert.deepEqual(first.entries.map((entry) => entry.kind), ['rollback']);
  const rawFirst = await fsPromises.readFile(store.manifestPath(ID), 'utf8');
  const second = await store.commitChecklist({ ...ID, kinds: ['batch', 'latest-user'] });
  assert.equal(second.ok, true);
  assert.equal(second.changed, true);
  assert.deepEqual(second.entries.map((entry) => entry.kind), ALL_KINDS);
  assert.equal(second.entries.find((entry) => entry.kind === 'rollback').id, first.entries[0].id);
  const rawSecond = await fsPromises.readFile(store.manifestPath(ID), 'utf8');
  assert.notEqual(rawSecond, rawFirst);
  assert.equal((await fsPromises.readdir(path.join(store.rootDir, 'v1', 'cycles'))).length, 1, '同周期仅一份 backing');

  const beforeInvalid = await fsPromises.readFile(store.manifestPath(ID), 'utf8');
  for (const bad of [['rules'], ['unpaired-calls'], ['latest-user', 'rules'], [], 'batch', null]) {
    const refused = await store.commitChecklist({ ...ID, kinds: bad });
    assert.equal(refused.ok, false, JSON.stringify(bad));
    assert.equal(refused.code, 'INVALID_KINDS');
    assert.equal(refused.materialized, false);
    assert.deepEqual(refused.entries, []);
    assert.deepEqual(refused.materializedIds, []);
  }
  assert.equal(await fsPromises.readFile(store.manifestPath(ID), 'utf8'), beforeInvalid);
});

test('跨会话、跨周期、错 kind、身份微差、不透明普通 ID 均不借证', async (t) => {
  const { store, result } = await committed(t);
  const variants = [
    { ...ID, sessionId: 'session-evidence-full-002' },
    { ...ID, compactionId: 'cmp-evidence-cycle-002' },
    { ...ID, sessionId: ID.sessionId.toUpperCase() },
    { ...ID, sessionId: `${ID.sessionId} ` },
    { ...ID, compactionId: `${ID.compactionId}x` },
  ];
  for (const identity of variants) {
    const read = await store.readCommitted(identity);
    assert.equal(read.ok, false);
    assert.equal(read.code, 'NOT_FOUND');
    assert.deepEqual(read.entries, []);
    assert.deepEqual(read.materializedIds, []);
    const coverage = await store.coverageFor(identity);
    assert.equal(coverage.ok, false);
    assert.deepEqual(coverage.coverage, { entries: [], materializedIds: [] });
  }
  for (const bad of [
    result.materializedIds.filter((id) => id.startsWith('MEM-')),
    result.materializedIds.map((id) => `${id}x`),
    result.materializedIds.map((id) => id.toUpperCase()),
    [...result.materializedIds, 'psev_00000000000000000000000000000000'],
  ]) {
    const wrong = await store.coverageFor({ ...ID, ids: bad });
    assert.equal(wrong.ok, true, '授权读取不接受调用方自定义 ids 覆盖本周期清单');
    assert.deepEqual(wrong.coverage.materializedIds, result.materializedIds);
    assert.equal(wrong.coverage.entries.every((entry) => entry.id.startsWith('psev_')), true);
  }
  for (const malformed of [null, {}, { sessionId: 'x' }, { compactionId: 'y' }, { sessionId: '', compactionId: 'y' }, { sessionId: 1, compactionId: 'y' }]) {
    const bad = await store.coverageFor(malformed);
    assert.equal(bad.ok, false);
    assert.deepEqual(bad.coverage, { entries: [], materializedIds: [] });
  }
  // 不能将伪造普通 ID 塞入已提交清单：即使 CRC 正确，字段/kind 校验必须拒绝。
  const { envelope } = await inspectEvidenceManifest(store, ID);
  envelope.payload.entries[0].id = 'MEM-12345678-1234-1234-1234-123456789012';
  await rewriteEvidenceEnvelope(store, ID, envelope);
  const forged = await store.coverageFor(ID);
  assert.equal(forged.ok, false);
  assert.equal(forged.code, 'INVALID_PAYLOAD');
  assert.deepEqual(forged.coverage, { entries: [], materializedIds: [] });
});

test('落盘最小字段、无正文/摘要/旧保护字段；目录无 bak、只有版本化安全文件', async (t) => {
  const { store, result } = await committed(t);
  const { raw, envelope, payload } = await inspectEvidenceManifest(store, ID);
  const serialized = JSON.stringify(envelope);
  for (const sentinel of Object.values(SENTINELS)) assert.equal(raw.includes(sentinel), false, sentinel);
  assert.deepEqual(Object.keys(payload).sort(), ['committedAt', 'compactionId', 'entries', 'expiresAt', 'retiredAt', 'sessionId', 'state']);
  assert.deepEqual(Object.keys(envelope).sort(), ['byteLength', 'crc32', 'format', 'payload', 'version']);
  assert.equal(envelope.version, PROTECTION_EVIDENCE_VERSION);
  assert.equal(payload.state, 'committed');
  assert.equal(payload.retiredAt, null);
  assert.equal(payload.expiresAt - payload.committedAt, 7 * 24 * 60 * 60 * 1000);
  for (const entry of payload.entries) assert.deepEqual(Object.keys(entry).sort(), ['id', 'kind']);
  assert.deepEqual(payload.entries.map((entry) => entry.kind), ALL_KINDS);
  for (const forbiddenKey of ['summary', 'text', 'content', 'detail', 'title', 'path', 'paths', 'callId', 'source', 'evidence', 'seq', 'shadowedSeqs', 'type', 'writer', 'status', 'risk', 'confidence', 'deduped', 'protectionKind', 'sourceKind', 'hash', 'embedding']) {
    assert.equal(Object.hasOwn(payload, forbiddenKey), false, forbiddenKey);
    for (const entry of payload.entries) assert.equal(Object.hasOwn(entry, forbiddenKey), false, `${forbiddenKey} in entry`);
  }
  for (const value of [SENTINELS.summary, SENTINELS.user, SENTINELS.rules, SENTINELS.batch, SENTINELS.rollback, SENTINELS.tool, SENTINELS.title, SENTINELS.detail]) {
    assert.equal(serialized.includes(value), false);
  }
  assert.equal(serialized.includes('session-t3-fixture'), false, '不写夹具会话正文/旧保护条来源');
  assert.equal(serialized.includes('511/958'), false, '不写批次比例');
  assert.equal(serialized.includes('D:\\\\backup'), false, '不写回滚路径');
  const files = await readEvidenceTree(store.rootDir);
  assert.deepEqual(files.map((item) => item.file), [`v1/cycles/${locatorOf(ID)}.json`]);
  assert.equal(files.some((item) => item.file.includes('.bak') || item.file.endsWith('.tmp')), false);
  assert.equal(result.entries.every((entry) => entry.deduped === false), true);
});

test('未知版本、坏JSON、坏CRC、长度错误、缺字段、未知字段、错误 format 全部失败关闭并保留文件', async (t) => {
  const { store } = await committed(t);
  const file = store.manifestPath(ID);
  const originalRaw = await fsPromises.readFile(file, 'utf8');
  const originalEnvelope = JSON.parse(originalRaw);
  const mutations = {
    UNKNOWN_VERSION: (env) => { env.version = PROTECTION_EVIDENCE_VERSION + 1; },
    INVALID_FORMAT: (env) => { env.format = 'some-other-store'; },
    INTEGRITY_FAILED: (env) => { env.payload.entries[0].kind = 'batch'; },
    INVALID_PAYLOAD_MISSING: (env) => { delete env.payload.committedAt; },
    INVALID_PAYLOAD_UNKNOWN: (env) => { env.payload.detail = SENTINELS.detail; },
    INVALID_ENTRY_FIELD: (env) => { env.payload.entries[0].detail = SENTINELS.detail; },
    INVALID_KIND: (env) => { env.payload.entries[0].kind = 'rules'; },
    INVALID_STATE: (env) => { env.payload.state = 'pending'; },
    BAD_TTL: (env) => { env.payload.expiresAt += 1; },
    BAD_DUPLICATE_KIND: (env) => { env.payload.entries[1].kind = env.payload.entries[0].kind; },
  };
  for (const [code, mutate] of Object.entries(mutations)) {
    const env = structuredClone(originalEnvelope);
    mutate(env);
    // 先按原样写，再分别检验 CRC 校验；能重签的字段/语义变更也必须是失败（不会因 CRC 有效而授权）。
    await fsPromises.writeFile(file, `${JSON.stringify(env)}\n`, 'utf8');
    const rawBad = await store.coverageFor(ID);
    assert.equal(rawBad.ok, false, code);
    assert.deepEqual(rawBad.coverage, { entries: [], materializedIds: [] }, code);
    if (code !== 'INTEGRITY_FAILED') {
      await rewriteEvidenceEnvelope(store, ID, env);
      const signedBad = await store.coverageFor(ID);
      assert.equal(signedBad.ok, false, `${code} even with valid CRC`);
      assert.deepEqual(signedBad.coverage, { entries: [], materializedIds: [] }, code);
    }
  }
  for (const [name, raw] of [
    ['invalid-json', '{not json'],
    ['non-object', 'null\n'],
    ['missing-byteLength', JSON.stringify({ ...originalEnvelope, byteLength: undefined })],
    ['wrong-length', JSON.stringify({ ...originalEnvelope, byteLength: originalEnvelope.byteLength + 1 })],
    ['short-crc', JSON.stringify({ ...originalEnvelope, crc32: originalEnvelope.crc32.slice(0, -1) })],
    ['unknown-envelope-key', JSON.stringify({ ...originalEnvelope, detail: SENTINELS.detail })],
  ]) {
    await fsPromises.writeFile(file, raw, 'utf8');
    const bad = await store.coverageFor(ID);
    assert.equal(bad.ok, false, name);
    assert.deepEqual(bad.coverage, { entries: [], materializedIds: [] }, name);
  }
  // 坏证据不因再提交而被『修复』为可授权。
  await fsPromises.writeFile(file, `${JSON.stringify(originalEnvelope)}\n`.replace('"committed"', '"broken"'), 'utf8');
  const brokenCommit = await store.commitChecklist({ ...ID, kinds: ALL_KINDS });
  assert.equal(brokenCommit.ok, false);
  assert.equal(brokenCommit.materialized, false);
  assert.deepEqual(brokenCommit.materializedIds, []);
  const pruned = await store.prune();
  assert.equal(pruned.ok, true);
  assert.equal(pruned.corrupt, 1);
  assert.equal(await fsPromises.stat(file).then(() => true), true, '损坏文件留下可见，不静默删除后另起');
  assert.equal((await store.coverageFor(ID)).ok, false);
});

test('篡改 session/cycle 元数据即使重签也因 locator 身份不符拒绝；原子 rename 检查不认 tmp', async (t) => {
  const { store } = await committed(t);
  const { envelope } = await inspectEvidenceManifest(store, ID);
  envelope.payload.sessionId = 'session-other';
  envelope.payload.compactionId = 'other';
  await rewriteEvidenceEnvelope(store, ID, envelope);
  assert.equal((await store.coverageFor(ID)).code, 'IDENTITY_MISMATCH');
  // 普通保护条 ID 不可能通过签名，亦不会查询或迁移普通记忆。
  const emptyRoot = await makeEvidenceRoot(t);
  const plain = new ProtectionEvidenceStore({ rootDir: emptyRoot });
  assert.equal(plain.manifestPath({ sessionId: 's', compactionId: 'c' }), path.join(emptyRoot, 'v1', 'cycles', `${locatorOf({ sessionId: 's', compactionId: 'c' })}.json`));
  assert.equal(plain.manifestPath({ sessionId: '', compactionId: '' }), null);
  assert.equal(plain.manifestPath(null), null);
});

test('7 天到期边界：到期瞬间可读，过 1ms 不授权；失败可读且不清普通其他域', async (t) => {
  const root = await makeEvidenceRoot(t);
  let now = 1700000000000;
  const store = new ProtectionEvidenceStore({ rootDir: root, now: () => now });
  await store.commitChecklist({ ...ID, kinds: ['latest-user'] });
  const { payload } = await inspectEvidenceManifest(store, ID);
  now = payload.expiresAt;
  assert.equal((await store.coverageFor(ID)).ok, true);
  now += 1;
  const expired = await store.coverageFor(ID);
  assert.equal(expired.ok, false);
  assert.equal(expired.code, 'EXPIRED');
  assert.deepEqual(expired.coverage, { entries: [], materializedIds: [] });
  assert.equal((await store.readCommitted(ID)).code, 'EXPIRED');
  now = payload.expiresAt - 1;
  assert.equal((await store.coverageFor(ID)).ok, true);
});

test('安全 TTL 跟随实际 proposedTtlDays：0=不自动过期、1/7/30 天按配置各守边界；不硬套 7 天', async (t) => {
  const DAY = 24 * 60 * 60 * 1000;
  for (const days of [0, 1, 7, 30, 365]) {
    const root = await makeEvidenceRoot(t);
    let now = 1_800_000_000_000;
    const store = new ProtectionEvidenceStore({ rootDir: root, ttlDays: days, now: () => now });
    assert.equal(store.ttlDays, days);
    const stored = await store.commitChecklist({ ...ID, kinds: ALL_KINDS });
    assert.equal(stored.ok, true, `days=${days}`);
    const { payload } = await inspectEvidenceManifest(store, ID);
    if (days === 0) {
      assert.equal(payload.expiresAt, null, '0=原 MemoryStore 规则：不自动过期');
      now += 1000 * 365 * DAY;
      assert.equal((await store.coverageFor(ID)).ok, true, '0 天配置不得 7 天失效');
      assert.equal((await store.coverageFor(ID)).code, undefined);
    } else {
      assert.equal(payload.expiresAt - payload.committedAt, days * DAY, `days=${days}`);
      now = payload.expiresAt;
      assert.equal((await store.coverageFor(ID)).ok, true, `days=${days} 到期瞬间仍有效`);
      now += 1;
      const expired = await store.coverageFor(ID);
      assert.equal(expired.ok, false);
      assert.equal(expired.code, 'EXPIRED');
      assert.deepEqual(expired.coverage, { entries: [], materializedIds: [] });
    }
    const restarted = new ProtectionEvidenceStore({ rootDir: root, ttlDays: days, now: () => now });
    assert.equal((await restarted.coverageFor(ID)).ok, days === 0, '重开读取使用同一实际 TTL');
    assert.equal((await restarted.commitChecklist({ ...ID, kinds: ALL_KINDS })).ok, days === 0,
      '过期不得靠幂等重送复活；0 天可幂等返回同 IDs');
  }
});

test('TTL 篡改校验按实际配置：原样期限可读，伪造 7 天/非 null 过期/多加期限一律 INVALID_PAYLOAD', async (t) => {
  const DAY = 24 * 60 * 60 * 1000;
  const root = await makeEvidenceRoot(t);
  let now = 1_800_000_000_000;
  const oneDay = new ProtectionEvidenceStore({ rootDir: root, ttlDays: 1, now: () => now });
  await oneDay.commitChecklist({ ...ID, kinds: ALL_KINDS });
  await rewriteEvidenceEnvelope(oneDay, ID, await inspectEvidenceManifest(oneDay, ID).then((entry) => entry.envelope));
  assert.equal((await oneDay.coverageFor(ID)).ok, true);
  for (const days of [7, 30]) {
    const raw = await inspectEvidenceManifest(oneDay, ID);
    raw.envelope.payload.expiresAt = raw.envelope.payload.committedAt + days * DAY;
    await rewriteEvidenceEnvelope(oneDay, ID, raw.envelope);
    const wrongTtl = await oneDay.coverageFor(ID);
    assert.equal(wrongTtl.ok, false);
    assert.equal(wrongTtl.code, 'INVALID_PAYLOAD', '不能靠把过期字段改成另一合法时长冒充长期授权');
  }
  const rootZero = await makeEvidenceRoot(t);
  const never = new ProtectionEvidenceStore({ rootDir: rootZero, ttlDays: 0, now: () => now });
  await never.commitChecklist({ ...ID, kinds: ALL_KINDS });
  const rawZero = await inspectEvidenceManifest(never, ID);
  assert.equal(rawZero.payload.expiresAt, null);
  rawZero.envelope.payload.expiresAt = rawZero.envelope.payload.committedAt + 7 * DAY;
  await rewriteEvidenceEnvelope(never, ID, rawZero.envelope);
  assert.equal((await never.coverageFor(ID)).code, 'INVALID_PAYLOAD', '0 天配置不接受数值期限冒充');
});

test('早压草稿的首次提交时刻是 TTL 起点：转正沿用不续期；过期草稿不能 bind 新周期', async (t) => {
  const DAY = 24 * 60 * 60 * 1000;
  const root = await makeEvidenceRoot(t);
  let now = 1_800_000_000_000;
  const store = new ProtectionEvidenceStore({ rootDir: root, ttlDays: 1, now: () => now });
  const draftId = 'early-' + 'a'.repeat(32);
  const reserved = await store.reserveDraft({ sessionId: ID.sessionId, draftId, kinds: ALL_KINDS });
  assert.equal(reserved.ok, true);
  const before = await inspectEvidenceManifest(store, { sessionId: ID.sessionId, compactionId: draftId });
  now += 12 * 60 * 60 * 1000;
  const bound = await store.bindDraft({ sessionId: ID.sessionId, draftId, compactionId: ID.compactionId, kinds: ALL_KINDS });
  assert.equal(bound.ok, true);
  assert.equal(bound.committedAt, before.payload.committedAt, '实际周期沿用草稿提交时间');
  assert.equal(bound.expiresAt, before.payload.expiresAt, '转正不得延长到期时间');
  now = before.payload.expiresAt + 1;
  assert.equal((await store.coverageFor(ID)).code, 'EXPIRED', '草稿起算 1 天即失效，不因 start 续期');
});

test('retire：retired 后与其 tombstone 都不能授权；迟到提交不会复活；重复退役幂等；不碰邻周期或其他根', async (t) => {
  const root = await makeEvidenceRoot(t);
  const store = new ProtectionEvidenceStore({ rootDir: root });
  const neighbor = { sessionId: ID.sessionId, compactionId: 'cmp-other-cycle' };
  const foreign = { sessionId: 'session-foreign', compactionId: ID.compactionId };
  await store.commitChecklist({ ...neighbor, kinds: ALL_KINDS });
  await store.commitChecklist({ ...foreign, kinds: ALL_KINDS });
  const { result } = await committed(t, ALL_KINDS, ID);
  const retired = await store.retire(ID);
  assert.equal(retired.ok, true);
  assert.equal(retired.retired, true);
  assert.equal((await store.coverageFor(ID)).ok, false);
  assert.equal((await store.coverageFor(ID)).code, 'RETIRED');
  assert.equal((await store.readCommitted(ID)).ok, false);
  assert.deepEqual((await store.coverageFor(ID)).coverage, { entries: [], materializedIds: [] });
  const { payload } = await inspectEvidenceManifest(store, ID);
  assert.equal(payload.state, 'retired');
  assert.deepEqual(payload.entries, []);
  assert.equal(typeof payload.retiredAt, 'number');
  const late = await store.commitChecklist({ ...ID, kinds: ALL_KINDS });
  assert.equal(late.ok, false);
  assert.equal(late.materialized, false);
  assert.deepEqual(late.materializedIds, []);
  const again = await store.retire(ID);
  assert.equal(again.ok, true);
  assert.equal(again.alreadyRetired, true);
  assert.equal((await store.coverageFor(neighbor)).ok, true);
  assert.equal((await store.coverageFor(foreign)).ok, true);
  assert.equal(result.entries.length, 3);
});

test('验证确实使用原 verifyProtection：健康摘要原判仍可 pass；仅安全证据可救三项且不救 rule-injection', async (t) => {
  const store = await makeEvidenceStore(t);
  const before = healthyMessages();
  const built = buildCompaction({
    before,
    summary: '无损关闭语义但未给出具体比例与回滚路径的摘要。',
    start: 0,
    end: 13,
    manual: true,
    shadowedSeqs: before.map((item) => item.seq),
  });
  const snapshot = snapshotProtection(built.session);
  const base = {
    snapshot,
    summaryEvent: built.summaryEvent,
    checkpointSeq: built.checkpointSeq,
    postSurfaceNodes: built.postSurface,
    adapterKind: built.source,
    delegateRuleInjection: true,
  };
  const noEvidence = verifyProtection(base);
  for (const name of ['latest-user-message', 'batch-list', 'rollback-point']) {
    assert.equal(noEvidence.checks.find((check) => check.name === name).status, 'fail', name);
  }
  assert.equal(noEvidence.checks.find((check) => check.name === 'rule-injection').status, 'skip');
  assert.equal(noEvidence.checks.find((check) => check.name === 'rule-injection').reason, 'host-self-heal');

  // 提交是独立步骤（不调用 buildProtectionItems，不把 snapshot 原文写进磁盘）。
  const kinds = protectionEvidenceKindsFromSnapshot(snapshot);
  assert.deepEqual(kinds, ALL_KINDS);
  assert.equal(kinds.includes('rules'), false);
  assert.equal(kinds.includes('unpaired-calls'), false);
  assert.equal((await store.commitChecklist({ ...ID, kinds })).ok, true);

  const evidence = await store.coverageFor(ID);
  assert.equal(evidence.ok, true);
  const covered = verifyProtection({ ...base, protectionCoverage: evidence.coverage });
  for (const name of ['latest-user-message', 'batch-list', 'rollback-point']) {
    const check = covered.checks.find((item) => item.name === name);
    assert.equal(check.status, 'pass', name);
    assert.ok(evidence.coverage.materializedIds.includes(check.coveredByProtection));
    assert.equal(evidence.coverage.entries.find((entry) => entry.id === check.coveredByProtection).deduped, false);
  }
  const rules = covered.checks.find((item) => item.name === 'rule-injection');
  assert.equal(rules.status, 'skip');
  assert.equal(rules.reason, 'host-self-heal');

  // 只有本实例以外的新实例取回；重启后仍用同一份 ID 授权。
  const restarted = new ProtectionEvidenceStore({ rootDir: store.rootDir });
  const reloaded = await restarted.coverageFor(ID);
  assert.equal(reloaded.ok, true);
  const afterRestart = verifyProtection({ ...base, protectionCoverage: reloaded.coverage });
  for (const name of ['latest-user-message', 'batch-list', 'rollback-point']) {
    assert.equal(afterRestart.checks.find((item) => item.name === name).status, 'pass', name);
  }
  assert.equal((await restarted.retire(ID)).retired, true);
  const afterRetire = await store.coverageFor(ID);
  assert.equal(afterRetire.ok, false);
  const afterRetireReport = verifyProtection({ ...base, protectionCoverage: afterRetire.coverage });
  for (const name of ['latest-user-message', 'batch-list', 'rollback-point']) {
    assert.equal(afterRetireReport.checks.find((item) => item.name === name).status, 'fail', name);
  }

  // 另一周期证据绝不能救当前周期。
  await store.commitChecklist({ ...ID, compactionId: 'other-cycle', kinds: ALL_KINDS });
  const wrongCycle = await store.coverageFor(ID);
  assert.equal(wrongCycle.ok, false);
  assert.deepEqual(wrongCycle.coverage.entries, []);
  const wrongCycleReport = verifyProtection({ ...base, protectionCoverage: wrongCycle.coverage });
  assert.equal(wrongCycleReport.ok, false);
  assert.equal(wrongCycleReport.checks.find((item) => item.name === 'latest-user-message').status, 'fail');
});

test('原件已按原谓词能通过时，无/损坏安全证据不取消独立覆盖判据', async (t) => {
  const before = healthyMessages();
  const built = buildCompaction({
    before,
    summary: FIVE_SECTION_SUMMARY,
    start: 2,
    end: 11,
    manual: true,
  });
  const base = {
    snapshot: snapshotProtection(built.session),
    summaryEvent: built.summaryEvent,
    checkpointSeq: built.checkpointSeq,
    postSurfaceNodes: built.postSurface,
    adapterKind: built.source,
    delegateRuleInjection: true,
  };
  const without = verifyProtection(base);
  assert.equal(without.ok, true);
  for (const name of ['latest-user-message', 'batch-list', 'rollback-point']) {
    assert.equal(without.checks.find((item) => item.name === name).status, 'pass', name);
  }
  const store = await makeEvidenceStore(t);
  const bad = await store.coverageFor(ID);
  const withEmpty = verifyProtection({ ...base, protectionCoverage: bad.coverage });
  assert.deepEqual(withEmpty.checks, without.checks.map((check) => ({ ...check })));
  assert.equal(withEmpty.ok, true);
});

test('跨实例持久：A commit/ID 后 B 可读，B 不再写，两实例共享文件没有授权内存缓存', async (t) => {
  const root = await makeEvidenceRoot(t);
  const a = new ProtectionEvidenceStore({ rootDir: root });
  const b = new ProtectionEvidenceStore({ rootDir: root });
  const fromA = await a.commitChecklist({ ...ID, kinds: ['batch'] });
  assert.equal(fromA.ok, true);
  const fromB = await b.coverageFor(ID);
  assert.equal(fromB.ok, true);
  assert.deepEqual(fromB.coverage.materializedIds, fromA.materializedIds);
  await fsPromises.rm(a.manifestPath(ID));
  const missing = await b.coverageFor(ID);
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'NOT_FOUND', 'B 必须重新读盘，不可用先前缓存授权');
});

test('并发 commit 同周期只用一个 backing，不丢 kind/不重复 ID；不同周期互不覆盖；清理只清本域', async (t) => {
  const root = await makeEvidenceRoot(t);
  const store = new ProtectionEvidenceStore({ rootDir: root, lockTimeoutMs: 4000, retryMs: 2 });
  const other = { sessionId: ID.sessionId, compactionId: 'cmp-concurrent-002' };
  const results = await Promise.all([
    store.commitChecklist({ ...ID, kinds: ['latest-user'] }),
    store.commitChecklist({ ...ID, kinds: ['batch'] }),
    store.commitChecklist({ ...ID, kinds: ['rollback'] }),
    store.commitChecklist({ ...other, kinds: ['batch'] }),
    store.commitChecklist({ ...ID, kinds: ['latest-user', 'batch'] }),
    store.commitChecklist({ ...ID, kinds: ALL_KINDS }),
  ]);
  for (const value of results) assert.equal(value.ok, true, JSON.stringify(value));
  const final = await store.coverageFor(ID);
  assert.equal(final.ok, true);
  assert.deepEqual(final.coverage.entries.map((entry) => entry.kind), ALL_KINDS);
  assert.equal(new Set(final.coverage.materializedIds).size, 3);
  assert.equal((await fsPromises.readdir(path.join(root, 'v1', 'cycles'))).length, 2);
  assert.equal((await store.coverageFor(other)).coverage.materializedIds.length, 1);
  await store.flush();
  assert.equal(store.pendingCount, 0);
  assert.equal((await fsPromises.readdir(path.join(root, 'v1', 'locks'))).length, 0);

  // 同周期并发 retire 和迟到 commit 不得把墓碑改回已提交。
  const raced = await Promise.all([
    store.retire(ID),
    store.commitChecklist({ ...ID, kinds: ALL_KINDS }),
    store.retire(ID),
  ]);
  assert.equal(raced[0].ok || raced[1].ok || raced[2].ok, true);
  const after = await store.coverageFor(ID);
  assert.equal(after.ok, false);
  assert.equal(after.code, 'RETIRED');
  assert.equal((await store.coverageFor(other)).ok, true, '别周期不受清理/退役影响');
});

test('本域 prune 不删其他目录、正常 committed 未到期保留、孤儿 tmp 不授权且清理', async (t) => {
  const root = await makeEvidenceRoot(t);
  await fsPromises.mkdir(path.join(root, 'memory'), { recursive: true });
  await fsPromises.writeFile(path.join(root, 'memory', 'entries.json'), 'ordinary memory sentinel');
  await fsPromises.mkdir(path.join(root, 'summaries'), { recursive: true });
  await fsPromises.writeFile(path.join(root, 'summaries', 'items.json'), 'summary sentinel');
  const tmp = path.join(root, 'v1', 'tmp');
  await fsPromises.mkdir(tmp, { recursive: true });
  const orphan = path.join(tmp, 'orphan-pending.tmp');
  await fsPromises.writeFile(orphan, '{ "state":"committed" }');
  await fsPromises.mkdir(path.join(root, 'v1', 'cycles'), { recursive: true });
  const backup = path.join(root, 'v1', 'cycles', 'fake.json.bak');
  await fsPromises.writeFile(backup, 'this is not evidence');
  const store = new ProtectionEvidenceStore({ rootDir: root });
  await store.commitChecklist({ ...ID, kinds: ['latest-user', 'batch'] });
  assert.equal((await store.coverageFor(ID)).ok, true);
  assert.equal(await fsPromises.stat(orphan).then((stats) => stats.isFile()), true);
  let now = Date.now() + 61_000;
  const aging = new ProtectionEvidenceStore({ rootDir: root, now: () => now });
  const pruned = await aging.prune();
  assert.equal(pruned.ok, true);
  assert.equal(pruned.removed, 0);
  assert.equal((await aging.coverageFor(ID)).ok, true);
  assert.equal(await fsPromises.stat(orphan).catch(() => null), null);
  assert.equal(await fsPromises.readFile(path.join(root, 'memory', 'entries.json'), 'utf8'), 'ordinary memory sentinel');
  assert.equal(await fsPromises.readFile(path.join(root, 'summaries', 'items.json'), 'utf8'), 'summary sentinel');
  assert.equal(await fsPromises.stat(backup).then(() => true), true, '本域不识别 .bak 为授权，也不主动碰未知文件');
  now += 8 * 24 * 60 * 60 * 1000;
  const cleared = await aging.prune();
  assert.equal(cleared.ok, true);
  assert.equal(cleared.removed, 1);
  assert.equal((await aging.coverageFor(ID)).ok, false);
  assert.equal(await fsPromises.readFile(path.join(root, 'summaries', 'items.json'), 'utf8'), 'summary sentinel');
});

test('死进程持有锁可回收；活同进程旧锁不作废；超时 LOCK_BUSY 不授权不写目标', async (t) => {
  const root = await makeEvidenceRoot(t);
  const store = new ProtectionEvidenceStore({ rootDir: root, lockTimeoutMs: 80, retryMs: 10 });
  const locks = path.join(root, 'v1', 'locks');
  const locator = locatorOf(ID);
  const deadLock = path.join(locks, `${locator}.lock`);
  await fsPromises.mkdir(deadLock, { recursive: true });
  await fsPromises.writeFile(path.join(deadLock, 'owner.json'), JSON.stringify({ pid: 2147483646, token: 'dead', at: Date.now() }));
  const recovered = await store.commitChecklist({ ...ID, kinds: ['latest-user'] });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.materialized, true);
  assert.equal((await store.coverageFor(ID)).ok, true);
  assert.equal((await fsPromises.readdir(locks)).length, 0);

  // 同进程持有者不能按死锁回收；在 owner 写好后的窗内新 commit 只能等并最终 LOCK_BUSY。
  const nonce = { sessionId: 'session-held-cycle', compactionId: 'cmp-held-cycle' };
  const held = path.join(locks, `${locatorOf(nonce)}.lock`);
  await fsPromises.mkdir(held, { recursive: true });
  await fsPromises.writeFile(path.join(held, 'owner.json'), JSON.stringify({ pid: process.pid, token: 'held-by-test', at: Date.now() }));
  const busy = await store.commitChecklist({ ...nonce, kinds: ALL_KINDS });
  assert.equal(busy.ok, false);
  assert.equal(busy.code, 'LOCK_BUSY');
  assert.equal(busy.materialized, false);
  assert.deepEqual(busy.materializedIds, []);
  assert.equal(await fsPromises.stat(store.manifestPath(nonce)).catch(() => null), null);
  assert.equal((await store.coverageFor(nonce)).ok, false);
  // 仅同类清理（测试创建的旧 owner）便于临时目录收尾，不属于产品路径。
  await fsPromises.rm(held, { recursive: true, force: true });
});

test('证据签发依赖真实存在性而非可序列化正文；空 snapshot 的 kinds 为空，无按标题去重', async (t) => {
  assert.deepEqual(protectionEvidenceKindsFromSnapshot({
    latestUser: { title: SENTINELS.user, text: SENTINELS.user, seq: 1 },
    batch: { ratios: [], statePath: null, keyword: 'batch', seq: 2 },
    rollback: null,
    rules: [{ text: SENTINELS.rules, paths: ['D:\\rules\\AGENTS.md'], seq: 3 }],
    unpairedCalls: [{ callId: SENTINELS.tool, seq: 4 }],
  }), ['latest-user']);
  assert.deepEqual(protectionEvidenceKindsFromSnapshot({
    latestUser: null,
    batch: { ratios: ['2/7'], statePath: null },
    rollback: { keyword: 'rollback', paths: [] },
    rules: [],
    unpairedCalls: [],
  }), ['batch', 'rollback']);
  assert.deepEqual(protectionEvidenceKindsFromSnapshot(null), []);
  assert.deepEqual(protectionEvidenceKindsFromSnapshot({ latestUser: null, batch: null, rollback: null }), []);

  const store = await makeEvidenceStore(t);
  const first = await store.coverageFor(ID);
  assert.equal(first.ok, false);
  await store.commitChecklist({ ...ID, kinds: ALL_KINDS });
  const next = await store.coverageFor({ ...ID, compactionId: 'same-kinds-next-cycle' });
  assert.equal(next.ok, false, '同 kind 清单不能跨周期借证，更不做标题去重');
});

test('prune 后墓碑过期不会还原成可授权；retire 失败保持原失败可见', async (t) => {
  const root = await makeEvidenceRoot(t);
  let now = 1700000000000;
  const store = new ProtectionEvidenceStore({ rootDir: root, now: () => now });
  const made = await store.commitChecklist({ ...ID, kinds: ALL_KINDS });
  assert.equal(made.ok, true);
  const retired = await store.retire(ID);
  assert.equal(retired.ok, true);
  now += 7 * 24 * 60 * 60 * 1000 + 1;
  const pruned = await store.prune();
  assert.equal(pruned.ok, true);
  assert.equal(pruned.removed, 1);
  assert.equal(await fsPromises.stat(store.manifestPath(ID)).catch(() => null), null);
  assert.equal((await store.coverageFor(ID)).code, 'NOT_FOUND');

  const brokenFs = {
    ...fsPromises,
    async open() {
      const err = new Error('injected no space');
      err.code = 'ENOSPC';
      throw err;
    },
  };
  const broken = new ProtectionEvidenceStore({ rootDir: root, fs: brokenFs });
  const live = await store.commitChecklist({ ...ID, kinds: ['latest-user'] }).catch(() => null);
  // Above runs after prune: same session/cycle starts fresh; write failure is handled below.
  assert.equal(live.ok, true);
  const retireFailed = await broken.retire(ID);
  assert.equal(retireFailed.ok, false);
  assert.equal(retireFailed.retired, false);
  assert.equal(retireFailed.code, 'WRITE_FAILED');
  assert.equal((await store.coverageFor(ID)).ok, true, 'retire 写失败未被宣称成功，原 committed 还在');
});

test('双域隔离：普通 MemoryStore 的 entries/allEntries/query/get/getMaterialized/protectionCycles 看不到安全证据，清安全域不改变既有普通条', async (t) => {
  const root = await makeEvidenceRoot(t);
  const memoryRoot = path.join(root, 'ordinary-memory');
  const evidenceRoot = path.join(root, 'protection-evidence-only');
  const memory = await MemoryStore.open({ rootDir: memoryRoot, project: 'evidence-isolation' });
  t.after(() => memory.close());
  const legacy = {
    id: 'MEM-20261226-000001',
    type: 'fact',
    title: SENTINELS.title,
    detail: SENTINELS.detail,
    source: 'session:legacy-fixture#9',
    evidence: 'compaction:legacy',
    status: 'proposed',
    writer: 'rule',
    createdAt: '2026-12-26T00:00:00.000Z',
    protectionKind: 'latest-user',
  };
  const beforeCreate = memory.entries().length;
  await memory.create(legacy);
  const before = memory.entries().map((entry) => structuredClone(entry));
  assert.equal(before.length, beforeCreate + 1);

  const evidence = new ProtectionEvidenceStore({ rootDir: evidenceRoot });
  const made = await evidence.commitChecklist({ ...ID, kinds: ALL_KINDS });
  assert.equal(made.ok, true);
  assert.deepEqual(memory.entries().map((entry) => entry.id), before.map((entry) => entry.id));
  assert.deepEqual(memory.allEntries().map((entry) => entry.id), before.map((entry) => entry.id));
  assert.equal(memory.status.counts.proposed, before.filter((entry) => entry.status === 'proposed').length);
  assert.equal(memory.get(made.materializedIds[0]), null);
  assert.equal(memory.getMaterialized(made.materializedIds[0]), null);
  assert.equal(memory.query({ ids: made.materializedIds, limit: 100 }).count, 0);
  assert.equal(memory.query({ text: 'psev_', limit: 100 }).count, 0);
  assert.equal(memory.query({ type: 'fact', limit: 100 }).entries.every((entry) => !entry.id.startsWith('psev_')), true);
  assert.equal(memory.protectionCycles().includes(ID.compactionId), false);
  assert.equal(JSON.stringify(memory.entries()).includes('psev_'), false);
  const ordinaryFilesBefore = await readEvidenceTree(memoryRoot);
  const memoryFactsBefore = ordinaryFilesBefore.map((item) => `${item.file}:${item.bytes.length}`).sort();
  for (const name of ['MEMORY.md', 'protection/.entry-kinds', 'topics/fact.md']) {
    assert.equal(ordinaryFilesBefore.some((item) => item.file === name), true, name);
  }
  assert.deepEqual(await fsPromises.readdir(evidenceRoot).then((names) => names), ['v1']);
  assert.equal(await fsPromises.stat(path.join(evidenceRoot, 'topics')).then(() => true).catch(() => false), false);

  await evidence.prune();
  await evidence.retire(ID);
  await evidence.prune();
  assert.deepEqual(
    (await readEvidenceTree(memoryRoot)).map((item) => `${item.file}:${item.bytes.length}`).sort(),
    memoryFactsBefore,
    '提交/清理/退役安全域都不写普通记忆域任何文件',
  );
  assert.deepEqual(memory.entries().map((entry) => structuredClone(entry)), before, '安全域清理不连带普通旧条');
});
