/**
 * 1.1.1 / R5：四项清洁的守卫用例。
 *
 * R5①：UI 写入口（无 pin / 无 cwd）补发 `root-unresolved` 的原因码判定（纯函数）。
 * R5②：删 `portaled` 假字段（恒 true 的诊断字段）。
 * R5③：删 `[data-cg-composer]` 死选择器（宿主无该节点；只删不修）。
 * R5④：删 `openSettings` 死词条。
 *
 * 这些是"删除类"改动，用 grep 守卫防止回退；同时守住不该删的东西（`data-cg-portaled` 真标记仍在）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { applyUiSaveRootAudit, uiSaveRootAuditReason } from '../src/roots/identity.js';

const PKG = path.resolve(import.meta.dirname, '..');
const CLIENT = path.join(PKG, 'lib', 'client.js');
const INDEX_SRC = path.join(PKG, 'src', 'index.js');

function codeOnly(text) {
  // 只看代码行：剔除整行注释（注释里记录"删了什么/为什么"是有价值的，不该让守卫假红）。
  return text.split('\n').filter((line) => !/^\s*\/\//.test(line)).join('\n');
}

test('1.1.1/R5① uiSaveRootAuditReason：受管根不补发；无法归根 → no-pin-or-cwd；未受管 → unmanaged-root', () => {
  assert.equal(uiSaveRootAuditReason({ status: 'managed', entry: { root: 'C:/x' } }), null, '受管根不得补发');
  assert.equal(uiSaveRootAuditReason(null), 'no-pin-or-cwd');
  assert.equal(uiSaveRootAuditReason({ status: 'fail-closed', entry: null }), 'no-pin-or-cwd');
  assert.equal(uiSaveRootAuditReason({ status: 'fail-closed', entry: { root: 'C:/x' } }), 'unmanaged-root');
  assert.equal(uiSaveRootAuditReason({ status: 'unmanaged', entry: { root: 'C:/x' } }), 'unmanaged-root');
});

test('1.1.1/R5① applyUiSaveRootAudit：未受管 → 写出 root-unresolved；受管 → 0 行（两条缺一不可）', () => {
  const rows = [];
  const rootAudit = { append: (event, details) => rows.push({ event, details }) };

  // ① 未受管：必须写一行，字段只含白名单里的 sessionId/cwd/reason
  const written = applyUiSaveRootAudit({ sessionId: 'session-unmanaged', resolved: null, rootAudit });
  assert.equal(written, 'no-pin-or-cwd');
  assert.equal(rows.length, 1, '未受管会话必须补发 1 行 root-unresolved');
  assert.deepEqual(rows[0], {
    event: 'root-unresolved',
    details: { sessionId: 'session-unmanaged', cwd: '', reason: 'no-pin-or-cwd' },
  });

  const written2 = applyUiSaveRootAudit({
    sessionId: 'session-failclosed',
    resolved: { status: 'fail-closed', entry: { root: 'C:/x' } },
    rootAudit,
  });
  assert.equal(written2, 'unmanaged-root');
  assert.equal(rows.length, 2, '有 entry 但未受管也必须补发');

  // ② 受管：必须 0 行（否则就是"每笔都写"，等于噪声）
  const written3 = applyUiSaveRootAudit({
    sessionId: 'session-managed',
    resolved: { status: 'managed', entry: { root: 'C:/x' } },
    rootAudit,
  });
  assert.equal(written3, null);
  assert.equal(rows.length, 2, '受管会话不得新增 root-unresolved');
});

test('1.1.1/R5① 接线守卫：index.js 的 writeSessionAt 必须真的调用 applyUiSaveRootAudit（删掉调用会红）', () => {
  const code = codeOnly(fs.readFileSync(INDEX_SRC, 'utf8'));
  assert.match(code, /applyUiSaveRootAudit\(\{/, 'index.js 必须调用 applyUiSaveRootAudit（只留纯函数等于没接线）');
  assert.match(
    code,
    /applyUiSaveRootAudit\(\{\s*sessionId,\s*resolved,\s*rootAudit/,
    '调用必须传 sessionId/resolved/rootAudit 三个实参（漏一个就等于没判）',
  );
});

test('1.1.1/R5②③④ 死代码/死词条已删：portaled 假字段、[data-cg-composer]、openSettings 均 0 命中', () => {
  const client = fs.readFileSync(CLIENT, 'utf8');
  const code = codeOnly(client);
  assert.doesNotMatch(code, /portaled:\s*true/, 'R5②：`portaled: true` 假字段必须已删');
  assert.doesNotMatch(code, /\[data-cg-composer\]/, 'R5③：`[data-cg-composer]` 死选择器必须已删');
  assert.doesNotMatch(code, /openSettings/, 'R5④：`openSettings` 死词条必须已删');
  // 反向守卫：真正需要保留的东西不能被顺手删掉
  assert.match(client, /'data-cg-portaled'/, '`data-cg-portaled` 真标记必须保留（B5/B6 真机可核）');
  assert.match(client, /'data-cg-chip'/, '`data-cg-chip` 锚点必须保留');
  assert.match(client, /querySelector\?\.\('textarea'\)/, '`textarea` 回退必须保留（删死选择器不等于删回退）');
});
