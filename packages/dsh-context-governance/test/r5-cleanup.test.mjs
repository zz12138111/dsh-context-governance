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

import { uiSaveRootAuditReason } from '../src/roots/identity.js';

const PKG = path.resolve(import.meta.dirname, '..');
const CLIENT = path.join(PKG, 'lib', 'client.js');

test('1.1.1/R5① uiSaveRootAuditReason：受管根不补发；无法归根 → no-pin-or-cwd；未受管 → unmanaged-root', () => {
  assert.equal(uiSaveRootAuditReason({ status: 'managed', entry: { root: 'C:/x' } }), null, '受管根不得补发');
  assert.equal(uiSaveRootAuditReason(null), 'no-pin-or-cwd');
  assert.equal(uiSaveRootAuditReason({ status: 'fail-closed', entry: null }), 'no-pin-or-cwd');
  assert.equal(uiSaveRootAuditReason({ status: 'fail-closed', entry: { root: 'C:/x' } }), 'unmanaged-root');
  assert.equal(uiSaveRootAuditReason({ status: 'unmanaged', entry: { root: 'C:/x' } }), 'unmanaged-root');
});

test('1.1.1/R5②③④ 死代码/死词条已删：portaled 假字段、[data-cg-composer]、openSettings 均 0 命中', () => {
  const client = fs.readFileSync(CLIENT, 'utf8');
  // 只看**代码行**：整行注释会被剔除（否则"记录删了什么"的注释本身会让守卫假红，
  // 而注释里留删除理由是有价值的）。行尾注释不在本守卫范围（三条死码都出现在独立语句/整行注释里）。
  const code = client
    .split('\n')
    .filter((line) => !/^\s*\/\//.test(line))
    .join('\n');
  assert.doesNotMatch(code, /portaled:\s*true/, 'R5②：`portaled: true` 假字段必须已删');
  assert.doesNotMatch(code, /\[data-cg-composer\]/, 'R5③：`[data-cg-composer]` 死选择器必须已删');
  assert.doesNotMatch(code, /openSettings/, 'R5④：`openSettings` 死词条必须已删');
  // 反向守卫：真正需要保留的东西不能被顺手删掉
  assert.match(client, /'data-cg-portaled'/, '`data-cg-portaled` 真标记必须保留（B5/B6 真机可核）');
  assert.match(client, /'data-cg-chip'/, '`data-cg-chip` 锚点必须保留');
  assert.match(client, /querySelector\?\.\('textarea'\)/, '`textarea` 回退必须保留（删死选择器不等于删回退）');
});
