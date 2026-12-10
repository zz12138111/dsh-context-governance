/**
 * 1.1.1 / R3：provider 口径（原因码两值 + `/cg status` 唯一主判据行 + diagnostics warning 同值）。
 *
 * 判据面约束（不得扩张）：
 * - 只影响 warn 与 `/cg status`；`src/compress/**` 内不得出现 `compactionService`，也不得按 provider 状态分支。
 * - 禁用词 `provider-unavailable` 从本版起 0 命中。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { createStatusCommand } from '../src/commands/cg-status.js';
import { startupLine } from '../src/diagnostics.js';

const SRC = path.resolve(import.meta.dirname, '..', 'src');

function statusWith(providerStatus) {
  const command = createStatusCommand({
    now: () => new Date('2026-12-10T00:00:00.000Z'),
    getProviderStatus: providerStatus === undefined ? null : () => providerStatus,
  });
  return command.handler({ rawInput: 'status' });
}

test('1.1.1/R3 /cg status：present 不带方括号', async () => {
  const result = await statusWith({ state: 'present', cause: null });
  assert.match(
    result.text,
    /^provider: present \(early=agentPresets, guard=event\)$/m,
    'present 行必须严格为 `provider: present (early=agentPresets, guard=event)`',
  );
  assert.doesNotMatch(result.text, /provider: present\[/, 'present 不得出现方括号');
});

test('1.1.1/R3 /cg status：absent 方括号内只容两个原因码（严格等值，无装饰）', async () => {
  const notMounted = await statusWith({ state: 'absent', cause: 'provider-not-mounted' });
  assert.match(notMounted.text, /^provider: absent\[provider-not-mounted\] \(early=agentPresets, guard=event\)$/m);

  const invisible = await statusWith({ state: 'absent', cause: 'provider-scope-invisible' });
  assert.match(invisible.text, /^provider: absent\[provider-scope-invisible\] \(early=agentPresets, guard=event\)$/m);

  // 反例：码不得顶到冒号后当状态；括号内不得带空格
  assert.doesNotMatch(notMounted.text, /provider: provider-not-mounted/);
  assert.doesNotMatch(notMounted.text, /\[ provider-not-mounted \]/);
});

test('1.1.1/R3 /cg status：未接 getProviderStatus 时不新增该行（向后兼容）', async () => {
  const result = await statusWith(undefined);
  assert.doesNotMatch(result.text, /^provider:/m, '没有 provider 数据时不得凭空造行');
});

test('1.1.1/R3 diagnostics apply 行：warning 取原因码，present 时不出现', () => {
  const absent = startupLine({ compactionService: 'absent', warning: 'provider-scope-invisible' });
  assert.match(absent, /compaction-service=absent\(token=compaction\)/);
  assert.match(absent, /warning=provider-scope-invisible$/);

  const present = startupLine({ compactionService: 'present' });
  assert.doesNotMatch(present, /warning=/, 'present 时 warning= 必须缺省');
});

test('1.1.1/R3 禁用词：src/** 内 provider-unavailable 必须 0 命中', () => {
  const hits = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) {
        const text = fs.readFileSync(full, 'utf8');
        if (text.includes('provider-unavailable')) hits.push(full);
      }
    }
  };
  walk(SRC);
  assert.deepEqual(hits, [], '禁用词 provider-unavailable 不得再出现（1.1.1 R3 起 0 命中）');
});
