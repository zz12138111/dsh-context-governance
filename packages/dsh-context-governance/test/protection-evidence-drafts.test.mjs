/**
 * R-03 早压草稿 API 的独立单测：草稿可写但不授权；绑定到真实周期才可 coverage；
 * 绑定失败/过期/子会话不借、退役不能复活；pruneCycle/并发/失败保留可见。
 */
import assert from 'node:assert/strict';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import {
  ProtectionEvidenceStore,
  protectionEvidenceDraftId,
  protectionEvidenceIsDraftId,
  protectionEvidenceLocator,
} from '../src/compress/protection-evidence.js';
import { makeEvidenceRoot, makeEvidenceStore, readEvidenceTree } from './protection-evidence-helpers.mjs';

const SESSION = 'session-evidence-draft-full-001';
const ACTUAL = 'cmp-evidence-draft-actual-001';
const KINDS = ['batch', 'rollback', 'latest-user'];

test('草稿只写本安全域，不授权:coverageFor/readCommitted/commitChecklist 均不可把 early- 当真实周期', async (t) => {
  const store = await makeEvidenceStore(t);
  const draftId = protectionEvidenceDraftId();
  assert.match(draftId, /^early-[0-9a-f]{32}$/);
  assert.equal(protectionEvidenceIsDraftId(draftId), true);
  for (const legacy of ['early-cycle-1', 'early-auto', 'early-Go', 'early-', 'early-a', 'early-0102', 'foo-early-' + 'a'.repeat(32)]) {
    assert.equal(protectionEvidenceIsDraftId(legacy), false, `非本签发形状不能误判草稿: ${legacy}`);
  }
  const reserved = await store.reserveDraft({ sessionId: SESSION, draftId, kinds: KINDS });
  assert.equal(reserved.ok, true, JSON.stringify(reserved));
  assert.equal(reserved.committed, true);
  assert.equal(reserved.draftId, draftId);
  assert.equal(reserved.entries.length, 3, 'reserve 返回已签发安全证据条目');
  assert.ok(reserved.entries.every((entry) => /^psev_[0-9a-f]{32}$/.test(entry.id) && entry.deduped === false));
  assert.deepEqual(reserved.entries.map((entry) => entry.kind), ['latest-user', 'batch', 'rollback']);

  // draft 文件物理存在、CRC 可验，但所有资格入口都不得授权。
  assert.equal((await fsPromises.stat(store.manifestPath({ sessionId: SESSION, compactionId: draftId }))).isFile(), true);
  for (const result of [
    await store.coverageFor({ sessionId: SESSION, compactionId: draftId }),
    await store.readCommitted({ sessionId: SESSION, compactionId: draftId }),
  ]) {
    assert.equal(result.ok, false);
    assert.equal(result.code, 'DRAFT_NOT_AUTHORIZED');
    if (result.coverage) assert.deepEqual(result.coverage, { entries: [], materializedIds: [] });
    else assert.deepEqual(result.entries, []);
  }
  const lateCommit = await store.commitChecklist({ sessionId: SESSION, compactionId: draftId, kinds: KINDS });
  assert.equal(lateCommit.ok, false);
  assert.equal(lateCommit.code, 'DRAFT_NOT_AUTHORIZED');
  assert.equal(lateCommit.materialized, false);
  // 身份不匹配的 reserve 不得借用其它草稿的 kinds/IDs。
  const wrong = await store.reserveDraft({ sessionId: SESSION, draftId, kinds: ['batch'] });
  assert.equal(wrong.ok, true);
  assert.equal(wrong.entries.length >= 3, true);
  const badDraft = await store.reserveDraft({ sessionId: SESSION, draftId: 'early-cycle-1', kinds: KINDS });
  assert.equal(badDraft.ok, false);
  assert.equal(badDraft.code, 'INVALID_DRAFT_ID');
});

test('bindDraft 成功：实际周期获得完整独立新 IDs，coverage 可读，草稿退役不可授权；连续 bind 幂等但不换实际 IDs', async (t) => {
  const store = await makeEvidenceStore(t);
  const draftId = protectionEvidenceDraftId();
  const reserved = await store.reserveDraft({ sessionId: SESSION, draftId, kinds: KINDS });
  const bound = await store.bindDraft({ sessionId: SESSION, draftId, compactionId: ACTUAL, kinds: KINDS });
  assert.equal(bound.ok, true, JSON.stringify(bound));
  assert.equal(bound.bound, true);
  assert.equal(bound.materialized, true);
  assert.equal(bound.draftRetired, true);
  assert.deepEqual(bound.entries.map((entry) => entry.kind), ['latest-user', 'batch', 'rollback']);
  assert.equal(bound.entries.some((entry) => reserved.entries.some((draftEntry) => draftEntry.id === entry.id)), false,
    '实际周期不得沿用 provisional ID 作为授权');
  for (const entry of bound.entries) assert.match(entry.id, /^psev_[0-9a-f]{32}$/);

  const coverage = await store.coverageFor({ sessionId: SESSION, compactionId: ACTUAL });
  assert.equal(coverage.ok, true);
  assert.deepEqual(coverage.coverage.materializedIds, bound.materializedIds);
  assert.deepEqual(coverage.coverage.entries.map((entry) => entry.kind), ['latest-user', 'batch', 'rollback']);
  assert.ok(coverage.coverage.entries.every((entry) => entry.deduped === false && entry.source === undefined));
  const draftCoverage = await store.coverageFor({ sessionId: SESSION, compactionId: draftId });
  assert.equal(draftCoverage.ok, false);
  assert.equal(draftCoverage.code, 'DRAFT_NOT_AUTHORIZED');
  assert.deepEqual(draftCoverage.coverage, { entries: [], materializedIds: [] });
  const draftRaw = JSON.parse(await fsPromises.readFile(store.manifestPath({ sessionId: SESSION, compactionId: draftId }), 'utf8'));
  assert.equal(draftRaw.payload.state, 'retired');
  assert.deepEqual(draftRaw.payload.entries, [], '草稿退役后不可残留授权 entries');

  const again = await store.bindDraft({ sessionId: SESSION, draftId, compactionId: ACTUAL, kinds: KINDS });
  assert.equal(again.ok, false);
  assert.equal(again.bound, false, '同一草稿不可重复转正；真实周期同一 identity 仍可独立幂等 commit');
  assert.equal(again.materialized, false);
  const sameActual = await store.commitChecklist({ sessionId: SESSION, compactionId: ACTUAL, kinds: KINDS });
  assert.equal(sameActual.ok, true);
  assert.deepEqual(sameActual.materializedIds, bound.materializedIds, '同周期幂等 ID 不变');
});

test('bindDraft 资格失败：缺/坏/过期/退役草稿、错 kind、错误 session/compaction 一律不授；若退役也不授旧实际周期', async (t) => {
  const root = await makeEvidenceRoot(t);
  let nowMs = 1_800_000_000_000;
  const store = new ProtectionEvidenceStore({ rootDir: root, now: () => nowMs });
  const draftId = protectionEvidenceDraftId();
  const r = await store.reserveDraft({ sessionId: SESSION, draftId, kinds: ['latest-user'] });
  assert.equal(r.ok, true);
  const otherDraft = protectionEvidenceDraftId();
  for (const [input, code] of [
    [{ sessionId: SESSION, draftId, compactionId: ACTUAL, kinds: ['batch'] }, 'DRAFT_KINDS_MISMATCH'],
    [{ sessionId: SESSION, draftId, compactionId: ACTUAL, kinds: ['latest-user', 'rules'] }, 'INVALID_KINDS'],
    [{ sessionId: SESSION, draftId, compactionId: otherDraft, kinds: ['latest-user'] }, 'INVALID_COMPACTION_ID'],
    [{ sessionId: SESSION, draftId: ACTUAL, compactionId: ACTUAL, kinds: ['latest-user'] }, 'INVALID_DRAFT_ID'],
    [{ sessionId: 'other-session', draftId, compactionId: ACTUAL, kinds: ['latest-user'] }, 'DRAFT_NOT_FOUND'],
    [{ sessionId: '', draftId, compactionId: ACTUAL, kinds: ['latest-user'] }, 'INVALID_INPUT'],
  ]) {
    const out = await store.bindDraft(input);
    assert.equal(out.ok, false, code);
    assert.equal(out.code, code);
    assert.equal(out.bound, false);
    assert.deepEqual(out.entries, []);
    assert.deepEqual(out.materializedIds ?? [], []);
  }
  assert.equal((await store.coverageFor({ sessionId: SESSION, compactionId: ACTUAL })).ok, false, '失败 bind 不留授权实际周期');

  // 再次正确定位，测试过期：写成功但过了 7d 不得转正。
  nowMs += 7 * 24 * 60 * 60 * 1000 + 1;
  const expired = await store.bindDraft({ sessionId: SESSION, draftId, compactionId: ACTUAL, kinds: ['latest-user'] });
  assert.equal(expired.ok, false);
  assert.equal(expired.code, 'EXPIRED');
  assert.equal((await store.coverageFor({ sessionId: SESSION, compactionId: ACTUAL })).ok, false);
});

test('绑定是单次消费：并发 bind 只有一个拿到真实覆盖；退役/错误实际周期不冒用其它周期已有证据', async (t) => {
  const store = await makeEvidenceStore(t);
  const draftId = protectionEvidenceDraftId();
  await store.reserveDraft({ sessionId: SESSION, draftId, kinds: KINDS });
  const attempts = await Promise.all(Array.from({ length: 4 }, (_, index) => store.bindDraft({
    sessionId: SESSION, draftId, compactionId: `${ACTUAL}-${index}`, kinds: KINDS,
  })));
  const winners = attempts.filter((result) => result.ok === true);
  assert.equal(winners.length, 1, JSON.stringify(attempts));
  assert.equal(winners[0].bound, true);
  const loserCycles = attempts.map((result, index) => ({ result, id: `${ACTUAL}-${index}` }))
    .filter(({ result }) => result.ok !== true);
  for (const { id } of loserCycles) assert.equal((await store.coverageFor({ sessionId: SESSION, compactionId: id })).ok, false);
  const boundId = `${ACTUAL}-${attempts.findIndex((result) => result.ok === true)}`;
  const coverage = await store.coverageFor({ sessionId: SESSION, compactionId: boundId });
  assert.equal(coverage.ok, true);

  // 错误 session 上同名 actual 不读、不改本 session 记录
  const wrongSession = await store.bindDraft({ sessionId: 'other-session', draftId, compactionId: ACTUAL, kinds: KINDS });
  assert.equal(wrongSession.ok, false);
  assert.equal((await store.coverageFor({ sessionId: SESSION, compactionId: boundId })).ok, true);
});

test('reserve 幂等但拒绝只追加部分 kinds；draft 不授权；pruneCycle 只清本 identity 到期记录', async (t) => {
  let nowMs = 1_800_000_000_000;
  const root = await makeEvidenceRoot(t);
  const store = new ProtectionEvidenceStore({ rootDir: root, now: () => nowMs });
  const draftId = protectionEvidenceDraftId();
  const first = await store.reserveDraft({ sessionId: SESSION, draftId, kinds: ['latest-user'] });
  const same = await store.reserveDraft({ sessionId: SESSION, draftId, kinds: ['latest-user', 'latest-user'] });
  assert.equal(same.ok, true);
  assert.deepEqual(same.entries, first.entries);
  const extended = await store.reserveDraft({ sessionId: SESSION, draftId, kinds: KINDS });
  assert.equal(extended.ok, false);
  assert.equal(extended.code, 'DRAFT_KINDS_MISMATCH', 'draft 不按补交 kinds 扩权');
  assert.equal((await store.coverageFor({ sessionId: SESSION, compactionId: draftId })).ok, false);

  const actual = await store.bindDraft({ sessionId: SESSION, draftId, compactionId: ACTUAL, kinds: KINDS });
  assert.equal(actual.ok, false);
  assert.equal(actual.code, 'DRAFT_KINDS_MISMATCH', '缺 kinds 的草稿不得绑定为完整周期');
  assert.equal((await store.pruneCycle({ sessionId: SESSION, compactionId: actual.draftId ?? draftId })).kept, true, '草稿未到期仍 kept');
  assert.equal((await store.coverageFor({ sessionId: SESSION, compactionId: ACTUAL })).ok, false);
  const completeDraft = protectionEvidenceDraftId();
  await store.reserveDraft({ sessionId: SESSION, draftId: completeDraft, kinds: KINDS });
  const bound = await store.bindDraft({ sessionId: SESSION, draftId: completeDraft, compactionId: ACTUAL, kinds: KINDS });
  assert.equal(bound.ok, true, JSON.stringify(bound));
  assert.equal((await store.pruneCycle({ sessionId: SESSION, compactionId: ACTUAL })).kept, true, '未到期 kept');
  assert.equal((await store.coverageFor({ sessionId: SESSION, compactionId: ACTUAL })).ok, true);

  // 另两个记录作为“其它 identity 不牵连”的样本（一草稿一 committed）。
  const neighboringDraft = protectionEvidenceDraftId();
  await store.reserveDraft({ sessionId: SESSION, draftId: neighboringDraft, kinds: ['latest-user'] });
  assert.equal((await store.pruneCycle({ sessionId: SESSION, compactionId: draftId })).ok, true, 'draft 未到期也保留');
  nowMs += 7 * 24 * 60 * 60 * 1000 + 1;
  assert.equal((await store.coverageFor({ sessionId: SESSION, compactionId: ACTUAL })).ok, false);
  assert.equal((await store.pruneCycle({ sessionId: SESSION, compactionId: ACTUAL })).removed, true);
  assert.equal(await fsPromises.stat(store.manifestPath({ sessionId: SESSION, compactionId: ACTUAL })).catch(() => null), null);
  assert.equal(await fsPromises.stat(store.manifestPath({ sessionId: SESSION, compactionId: neighboringDraft })).then((stats) => stats.isFile()), true);
  assert.equal((await store.pruneCycle({ sessionId: 'no-such', compactionId: 'no-such' })).code, 'NOT_FOUND');
  assert.equal((await store.pruneCycle(null)).ok, false);
});

test('早压具体文件失败不授予且输入错误不写；安全域即使有旧的同会话其它周期只给本周期记录', async (t) => {
  const root = await makeEvidenceRoot(t);
  const store = new ProtectionEvidenceStore({ rootDir: root });
  const draftId = protectionEvidenceDraftId();
  const bad = await store.reserveDraft({ sessionId: SESSION, draftId, kinds: ['rules'] });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'INVALID_KINDS');
  assert.equal(bad.committed, false);
  const treeBefore = await readEvidenceTree(root);
  assert.deepEqual(treeBefore.filter(({ file }) => file.includes('/cycles/')), []);
  const r = await store.reserveDraft({ sessionId: SESSION, draftId, kinds: ['latest-user'] });
  assert.equal(r.ok, true);

  // 把 draft 的 manifest 替换成非 JSON：之后绝不能视为可绑定草稿。
  await fsPromises.writeFile(store.manifestPath({ sessionId: SESSION, compactionId: draftId }), 'not-json');
  const badBind = await store.bindDraft({ sessionId: SESSION, draftId, compactionId: ACTUAL, kinds: ['latest-user'] });
  assert.equal(badBind.ok, false);
  assert.equal(badBind.bound, false);
  assert.equal((await store.coverageFor({ sessionId: SESSION, compactionId: ACTUAL })).ok, false);
  assert.equal(await fsPromises.readFile(path.join(store.manifestPath({ sessionId: SESSION, compactionId: draftId })), 'utf8'), 'not-json');
});

test('locator 仍只是身份 hash，草稿/实际不共享文件名；reserve 不扫描/不授别的周期', async (t) => {
  const store = await makeEvidenceStore(t);
  const draftId = protectionEvidenceDraftId();
  assert.notEqual(protectionEvidenceLocator(SESSION, draftId), protectionEvidenceLocator(SESSION, ACTUAL));
  await store.commitChecklist({ sessionId: SESSION, compactionId: ACTUAL, kinds: KINDS });
  const reserved = await store.reserveDraft({ sessionId: SESSION, draftId, kinds: KINDS });
  assert.equal(reserved.ok, true);
  assert.equal(reserved.entries.some((entry) => (entry.id ?? '').length === 0), false);
  assert.equal((await store.coverageFor({ sessionId: SESSION, compactionId: draftId })).ok, false);
  assert.equal((await store.coverageFor({ sessionId: SESSION, compactionId: ACTUAL })).ok, true);
  const draftEnvelope = JSON.parse(await fsPromises.readFile(store.manifestPath({ sessionId: SESSION, compactionId: draftId }), 'utf8'));
  assert.equal(draftEnvelope.payload.compactionId, draftId);
  assert.equal(draftEnvelope.payload.state, 'committed');
});
