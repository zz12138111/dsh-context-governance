/**
 * summary-round4.test.mjs 的子进程 worker：真实进程边界下执行一次 append，
 * 以真实 Node fs + 故障注入产出 success / ambiguous / uncommitted-failed 后退出；
 * 父进程随后新建 store（等价于插件/DSH 重启后新实例）重送同 cycle。
 *
 * argv: <mode> <rootDir> <sessionId> <cycle> <hostTime>
 *   readback-eio         rename 成功后回读 EIO → ambiguous
 *   readback-mismatch    rename 成功后回读内容不一致 → ambiguous
 *   rename-after-ok      rename 成功后抛错，回读正常 → committed(recovered)
 *   rename-after-eio     rename 成功后抛错，回读 EIO → ambiguous
 *   rename-before        rename 未生效就抛错 → uncommitted-failed
 *   none                 正常写入 → success
 *   crash-before-rename  temp 已写/已 fsync/已 close，rename 前进程硬退出（模拟崩溃）
 *   crash-after-rename   rename 已成功，回读前进程硬退出（模拟崩溃）
 */
import { createSummaryStore, nodeIo } from '../src/summary/index.js';

const [mode, rootDir, sessionId, cycle, hostTimeRaw] = process.argv.slice(2);
const hostTime = Number(hostTimeRaw);

let breakRead = false;
let mismatch = false;
const io = {
  ...nodeIo,
  async readFile(file, encoding) {
    if (breakRead && file.includes('state.json')) {
      throw Object.assign(new Error('injected EIO'), { code: 'EIO' });
    }
    const value = await nodeIo.readFile(file, encoding);
    if (mismatch && file.includes('state.json')) {
      return `${value.slice(0, Math.max(1, value.length - 2))}}}`; // 合法形状被破坏的文本
    }
    return value;
  },
  async rename(from, to) {
    const isState = to.includes('state.json');
    if (isState && mode === 'crash-before-rename') {
      process.exit(0); // 崩溃窗口：temp 已落盘但 canonical 未替换
    }
    if (isState && mode === 'crash-after-rename') {
      await nodeIo.rename(from, to);
      process.exit(0); // 崩溃窗口：canonical 已是新代，进程未回读/未返回
    }
    if (isState && mode === 'rename-before') {
      throw Object.assign(new Error('injected EACCES'), { code: 'EACCES' });
    }
    if (isState && mode === 'rename-after-ok') {
      await nodeIo.rename(from, to);
      throw Object.assign(new Error('injected EIO'), { code: 'EIO' });
    }
    if (isState && mode === 'rename-after-eio') {
      await nodeIo.rename(from, to);
      breakRead = true;
      throw Object.assign(new Error('injected EIO'), { code: 'EIO' });
    }
    const out = await nodeIo.rename(from, to);
    if (isState && mode === 'readback-eio') breakRead = true;
    if (isState && mode === 'readback-mismatch') mismatch = true;
    return out;
  },
};

const store = createSummaryStore({ rootDir, io, clock: () => hostTime });
const result = await store.append(sessionId, {
  cycle,
  hostTime,
  blocks: [{ type: 'text', text: `worker first body ${cycle}` }],
});
process.stdout.write(`${JSON.stringify({
  ok: result.ok,
  status: result.status,
  committed: result.committed,
  reason: result.reason,
  recovered: result.recovered === true,
  kind: result.kind,
})}\n`);
