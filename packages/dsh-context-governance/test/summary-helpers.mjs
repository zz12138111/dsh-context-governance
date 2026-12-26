/**
 * 摘要核心域测试助手（仅 summary-*.test.mjs 使用）。
 * 同时是本文件的子进程 worker 入口：
 *   node summary-helpers.mjs append-worker <rootDir> <sessionId> <prefix> <count> <hostTime>
 *   node summary-helpers.mjs lock-interval <rootDir> <sessionId> <logFile> <rounds>
 *   node summary-helpers.mjs lock-hold <rootDir> <sessionId> <readyFile>
 *   node summary-helpers.mjs append-one <rootDir> <sessionId> <cycle> <hostTime>
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createSummaryStore } from '../src/summary/index.js';
import { acquireSummaryLock } from '../src/summary/lock.js';

export const HELPER_PATH = fileURLToPath(import.meta.url);

export async function makeTempRoot(prefix = 'cg-summary-') {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

export function textBlocks(...texts) {
  return texts.map((text) => ({ type: 'text', text }));
}

export function spawnWorker(args) {
  const child = spawn(process.execPath, [HELPER_PATH, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const done = new Promise((resolve) => {
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  return { child, done };
}

export async function waitForFile(file, timeoutMs = 15000) {
  const started = Date.now();
  for (;;) {
    try {
      await fs.stat(file);
      return true;
    } catch {
      if (Date.now() - started > timeoutMs) return false;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}

async function workerMain() {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === 'append-worker') {
    const [rootDir, sessionId, prefix, countRaw, hostTimeRaw] = args;
    const store = createSummaryStore({ rootDir, clock: () => Number(hostTimeRaw) });
    const results = [];
    for (let i = 0; i < Number(countRaw); i += 1) {
      const result = await store.append(sessionId, {
        cycle: `${prefix}-${i}`,
        hostTime: Number(hostTimeRaw) + i,
        blocks: textBlocks(`worker ${prefix} body ${i}`),
      });
      results.push(result.status);
    }
    process.stdout.write(JSON.stringify({ results }));
    return;
  }
  if (mode === 'append-one') {
    const [rootDir, sessionId, cycle, hostTimeRaw] = args;
    const store = createSummaryStore({ rootDir, clock: () => Number(hostTimeRaw) });
    const result = await store.append(sessionId, {
      cycle,
      hostTime: Number(hostTimeRaw),
      blocks: textBlocks(`single ${cycle}`),
    });
    process.stdout.write(JSON.stringify(result));
    return;
  }
  if (mode === 'lock-interval') {
    const [rootDir, sessionId, logFile, roundsRaw] = args;
    for (let i = 0; i < Number(roundsRaw); i += 1) {
      const held = await acquireSummaryLock({ rootDir, sessionId, timeoutMs: 30000 });
      if (!held.ok) throw new Error(`lock failed: ${held.reason}`);
      try {
        await fs.appendFile(logFile, `${JSON.stringify({ pid: process.pid, phase: 'enter', t: Date.now() })}\n`);
        await new Promise((resolve) => setTimeout(resolve, 40));
        await fs.appendFile(logFile, `${JSON.stringify({ pid: process.pid, phase: 'exit', t: Date.now() })}\n`);
      } finally {
        await held.release();
      }
    }
    return;
  }
  if (mode === 'lock-hold') {
    const [rootDir, sessionId, readyFile] = args;
    const held = await acquireSummaryLock({ rootDir, sessionId, timeoutMs: 30000 });
    if (!held.ok) throw new Error(`lock failed: ${held.reason}`);
    await fs.writeFile(readyFile, 'ready');
    setInterval(() => {}, 1000);
    return;
  }
  throw new Error(`unknown worker mode: ${mode}`);
}

const invokedDirectly = process.argv[1] !== undefined
  && path.resolve(process.argv[1]) === path.resolve(HELPER_PATH);

if (invokedDirectly) {
  workerMain().catch((error) => {
    process.stderr.write(String(error?.stack ?? error));
    process.exitCode = 1;
  });
}
