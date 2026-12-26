import { createHash } from 'node:crypto';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  PROTECTION_EVIDENCE_KINDS,
  ProtectionEvidenceStore,
} from '../src/compress/protection-evidence.js';

/** 每个用例一个专用临时根；只放本安全域的测试记录。 */
export async function makeEvidenceRoot(t, prefix = 'cg-psev-') {
  const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    await fsPromises.rm(root, { recursive: true, force: true });
  });
  return root;
}

export async function makeEvidenceStore(t, options = {}) {
  const rootDir = options.rootDir ?? await makeEvidenceRoot(t);
  return new ProtectionEvidenceStore({
    rootDir,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.fs === undefined ? {} : { fs: options.fs }),
    ...(options.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: options.lockTimeoutMs }),
  });
}

export async function readEvidenceTree(rootDir) {
  const all = [];
  async function walk(dir) {
    let entries;
    try {
      entries = await fsPromises.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else all.push({
        file: path.relative(rootDir, full).replaceAll('\\', '/'),
        bytes: await fsPromises.readFile(full),
      });
    }
  }
  await walk(rootDir);
  return all;
}

/** 读取本域 manifest 的外层信封与可校验的 payload；仅测试用，不是授权入口。 */
export async function inspectEvidenceManifest(store, identity) {
  const file = store.manifestPath(identity);
  const raw = await fsPromises.readFile(file, 'utf8');
  const envelope = JSON.parse(raw);
  const bytes = Buffer.from(JSON.stringify(envelope.payload), 'utf8');
  return { file, raw, envelope, bytes, payload: envelope.payload };
}

/** 按与模块相同的格式重签测试中故意篡改的 envelope，验证坏 CRC/缺字段不是靠错签才红。 */
export async function rewriteEvidenceEnvelope(store, identity, envelope) {
  const bytes = Buffer.from(JSON.stringify(envelope.payload), 'utf8');
  envelope.byteLength = bytes.length;
  envelope.crc32 = (await import('node:zlib')).crc32(bytes).toString(16).padStart(8, '0');
  await fsPromises.writeFile(store.manifestPath(identity), `${JSON.stringify(envelope)}\n`, 'utf8');
}

export const evidenceIdentity = Object.freeze({
  sessionId: 'session-evidence-full-001',
  compactionId: 'cmp-evidence-cycle-001',
});
export { PROTECTION_EVIDENCE_KINDS };

export function locatorOf(identity) {
  return createHash('sha256')
    .update(JSON.stringify([identity.sessionId, identity.compactionId]), 'utf8')
    .digest('hex');
}
