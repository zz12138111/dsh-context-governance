/**
 * R-03 / 复核 r1：完整 runtime 主路径的写 / 读 I/O 失败门。
 * 与早压预写失败、预置坏文件不同：每例都从 start 开始、摘要前实际尝试写安全域，
 * 读失败例先确认原子提交已成功，再在 end 的 coverage 读验处注入真实 EIO。
 * 不抛宿主、不写普通回落、不把原摘要自身的 pass/fail 改判。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { CompressionGuard } from '../src/compress/runtime.js';
import { ProtectionEvidenceStore } from '../src/compress/protection-evidence.js';
import { MemoryStore } from '../src/memory/store.js';
import {
  FIVE_SECTION_SUMMARY, agentInstructions, buildCompaction, healthyMessages, skillCatalog,
} from './compress-helpers.mjs';
import { tempDir } from './helpers.mjs';

const NAMES = ['latest-user-message', 'batch-list', 'rollback-point'];
const eventOf = (built, type) => built.events.find((item) => item.type === type);
const checkpointOf = (built) => built.events.find((item) => item.type === 'user/message'
  && item.data?.source?.kind === 'compact-checkpoint');
const checkOf = (report, name) => report.checks.find((item) => item.name === name);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 严格摘要不复述三项；自足摘要保留原 FIVE_SECTION_SUMMARY 的原文判据。 */
function cycleFor(mode, sufficient) {
  if (sufficient) {
    return buildCompaction({
      compactionId: `r03-io-${mode}-summary-sufficient`,
      before: healthyMessages(), summary: FIVE_SECTION_SUMMARY, start: 2, end: 11,
    });
  }
  const messages = healthyMessages();
  return buildCompaction({
    compactionId: `r03-io-${mode}-summary-strict`,
    before: [messages[0], agentInstructions(1), skillCatalog(2), ...messages.slice(3)],
    summary: '阶段完成，摘要不复述三项旧数据。', start: 0, end: 13,
  });
}

function makeSession(built, id) {
  const bySeq = new Map(built.events.map((event) => [event.seq, event]));
  return {
    id,
    header: { id, cwd: 'D:/work/evidence-r03-io-failure' },
    surface: { nodes: [...built.session.surface.nodes] },
    eventAt: (seq) => bySeq.get(seq),
    appendCalls: 0,
    append() { this.appendCalls += 1; throw new Error('I/O 失败门不得 append'); },
  };
}

test('完整 runtime 写/读真实 EIO：严格摘要保护 fail-closed 且 loss 可见；摘要自身原 pass 的仍 pass 但不假称覆盖', async (t) => {
  for (const failure of ['write', 'read']) {
    for (const sufficient of [false, true]) {
      const root = await tempDir('cg-r03-io-failure-');
      const memoryRoot = path.join(root, 'memory', 'governance');
      const evidenceRoot = path.join(root, 'profile', 'context-governance', 'protection-evidence', 'r03-io-profile-rootA');
      const store = await MemoryStore.open({ rootDir: memoryRoot, project: 'r03-io-failure' });
      const guardRef = { current: null };
      t.after(async () => {
        guardRef.current?.stop();
        await guardRef.current?.flush?.().catch(() => {});
        await store.close().catch(() => {});
        await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
      });

      // 仅对独立安全域的 cycles 清单故障。其余 fs 操作走真实系统调用，特别是写路径确实
      // 会先 writeFile→sync→rename；read 模式是在真实提交已落盘后才打开。
      let faultMode = failure === 'write' ? 'write' : 'none';
      const cyclesPrefix = `${path.join(evidenceRoot, 'v1', 'cycles')}${path.sep}`;
      const injected = {
        ...fs,
        async rename(from, to) {
          if (faultMode === 'write' && String(to).startsWith(cyclesPrefix)
            && String(from).includes(`${path.sep}v1${path.sep}tmp${path.sep}`)) {
            const error = new Error('simulated evidence main-path I/O failure');
            error.code = 'EIO';
            throw error;
          }
          return fs.rename(from, to);
        },
        async readFile(file, ...rest) {
          if (faultMode === 'read' && String(file).startsWith(cyclesPrefix) && String(file).endsWith('.json')) {
            const error = new Error('simulated evidence read I/O failure');
            error.code = 'EIO';
            throw error;
          }
          return fs.readFile(file, ...rest);
        },
      };
      const audits = [];
      const ctx = {
        logger: { info() {}, warn() {}, error() {} },
        get() { return null; },
        on() { return () => {}; },
      };
      const guard = new CompressionGuard({
        ctx, store, rootAudit: { append() {} },
        audit: { append(event, details) { audits.push({ event, ...details }); return true; } },
        projectRoot: root, rootId: 'rootA', project: 'r03-io-failure',
        protectionEvidenceRoot: evidenceRoot, protectionEvidenceFs: injected,
        resolveScope: () => ({ mode: 'single-root', root, cwd: root, governed: true, skipReason: null, isSubagent: false }),
      });
      guardRef.current = guard;
      guard.start();
      const built = cycleFor(failure, sufficient);
      const session = makeSession(built, `session-r03-io-${failure}-${sufficient ? 'sufficient' : 'strict'}`);
      const identity = { sessionId: session.id, compactionId: built.compactionId };
      const independent = new ProtectionEvidenceStore({ rootDir: evidenceRoot });
      const cycleRows = () => audits.filter((row) => row.compactionId === built.compactionId);

      // 从真正 start、summary 开始；失败于本周期写/读，而不是提前造坏文件或早压失败。
      assert.doesNotThrow(() => {
        guard.handleEvent(session, eventOf(built, 'compaction/start'));
        guard.handleEvent(session, eventOf(built, 'compaction/summary'));
      });
      await guard.flush();
      if (failure === 'read') {
        // 读失败例：摘要前的真实提交必须已成功，随后才把 end 的读验置于 EIO。
        const committed = await independent.coverageFor(identity);
        assert.equal(committed.ok, true, '读失败例须先有真实落盘提交');
        assert.equal(committed.coverage.entries.length, 3);
        assert.equal(cycleRows().some((row) => row.event === 'protection-write' && row.phase === 'pre-summary'
          && row.source === 'protection-evidence' && row.ids.length === 3), true, '读失败前真实写入成功');
        faultMode = 'read';
      }
      assert.doesNotThrow(() => {
        guard.handleEvent(session, checkpointOf(built));
        session.surface.nodes = [...built.postSurface];
        guard.handleEvent(session, eventOf(built, 'compaction/end'));
      }, `${failure}/${sufficient}: 失败不得抛宿主`);
      let report = null;
      for (let attempt = 0; attempt < 500; attempt += 1) {
        await guard.flush();
        report = guard.status.lastReport;
        if (report?.compactionId === built.compactionId) break;
        await sleep(5);
      }
      assert.equal(report?.compactionId, built.compactionId, '主路径仍完整出报告');
      assert.equal(report.protection, 'unavailable', `${failure}/${sufficient}`);
      if (failure === 'write') {
        assert.equal(report.protectionWrite, 'failed');
        assert.match(report.protectionReason, /^evidence-write-failed:/);
        assert.equal(cycleRows().some((row) => row.event === 'protection-write' && row.phase === 'pre-summary'), false,
          'EIO 写失败不得审计成成功写入');
        assert.equal(cycleRows().some((row) => row.event === 'protection-write-failed' && row.source === 'protection-evidence'
          && row.phase === 'pre-summary' && row.code === 'EIO' && row.reason === 'WRITE_FAILED'), true,
        '写失败按保护域审计可见（EIO 为 errno，WRITE_FAILED 为安全域归因）');
        assert.equal(guard.status.stats.protectionWriteFailures >= 1, true);
        // 真实写失败也未留下可授权的 committed 清单。
        assert.equal((await independent.coverageFor(identity)).ok, false);
      } else {
        assert.equal(report.protectionWrite, 'ok', '读失败不抹掉先前真实写成功的历史状态');
        assert.equal(cycleRows().some((row) => row.event === 'protection-write' && row.phase === 'pre-summary'
          && row.source === 'protection-evidence' && row.ids.length === 3), true);
        assert.equal(cycleRows().some((row) => row.event === 'protection-evidence-coverage-unavailable'
          && row.source === 'protection-evidence' && row.code === 'READ_FAILED'), true, '读取失败必须审计可见');
        assert.match(report.protectionReason, /^evidence-coverage-unavailable:READ_FAILED/);
      }
      // 无论写失败还是读失败：没有任何当前覆盖，protectedEntries 不得残留先前写入 IDs。
      assert.equal(report.checks.some((item) => typeof item.coveredByProtection === 'string'), false, `${failure}/${sufficient}: 不假称覆盖`);
      assert.deepEqual(report.protectedEntries, [], `${failure}/${sufficient}: 当前保护条目回显为空`);
      assert.equal(cycleRows().some((row) => row.event === 'protection-covered'), false);
      assert.equal(guard.status.degradedReasons.includes(failure === 'write'
        ? 'protection-evidence-write-failed' : 'protection-evidence-coverage-unavailable'), true,
      `${failure}: 保护域降级原因可见（不绑采集适配器的 mode 名称）`);
      assert.equal(session.appendCalls, 0, '零自动回注/append');
      assert.equal(store.allEntries().length, 0, '无普通记忆条回落');
      assert.equal(store.protectionPending, 0);
      assert.equal(store.protectionCycles().length, 0, '无旧保护 journal 回落');
      // 原 verifyProtection 三项以及整报按原摘要判据，不因安全域 I/O 失败被重写。
      if (sufficient) {
        assert.equal(report.ok, true, `${failure}/sufficient: 摘要自身原判应仍 pass`);
        assert.deepEqual(report.failures, []);
        for (const name of NAMES) {
          assert.equal(checkOf(report, name).status, 'pass', `${failure}/sufficient: 原摘要判据 ${name}`);
          assert.equal(checkOf(report, name).coveredByProtection, undefined, `${failure}/sufficient: 非证据覆盖`);
        }
        assert.equal(report.checks.some((item) => item.coveredByProtection !== undefined), false);
      } else {
        assert.equal(report.ok, false, `${failure}/strict: 缺证不得 false-pass`);
        assert.equal(report.checks.some((item) => typeof item.coveredByProtection === 'string'), false);
        for (const name of NAMES) {
          assert.equal(checkOf(report, name).status, 'fail', `${failure}/strict: ${name}`);
          assert.equal(checkOf(report, name).coveredByProtection, undefined);
        }
        assert.deepEqual(report.failures.map((item) => item.name).sort(), [...NAMES].sort());
        assert.equal(cycleRows().some((row) => row.event === 'compaction-loss' && row.compactionId === built.compactionId), true,
          `${failure}/strict: loss 留痕可见`);
      }
      guard.stop();
      await guard.flush();
      // 没有 tokenMeter 时成本行在 stop 的未决 after-usage 冲刷里落盘（null + none），
      // 与保护域 I/O 失败无关；它仍应照常到达。
      assert.equal(cycleRows().some((row) => row.event === 'compaction-cost' && row.compactionId === built.compactionId), true,
        '失败不拖累主流程成本审计');
    }
  }
});
