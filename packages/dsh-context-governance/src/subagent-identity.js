/**
 * Official subagent identity. Mirrors the frozen summary capture's classification:
 * only the SessionHeader origin and the host-owned subagent projection/descriptor
 * can exclude a session. parentSession, names, presets and delegationDepth are
 * branch lineage metadata, not subagent identity.
 */

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSeq(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

/** Synchronous official evidence (header + current host projection). */
export function readSubagentProjection(session, ctx) {
  let service = null;
  try {
    service = typeof ctx?.get === 'function' ? ctx.get('sessionProjections') : null;
  } catch {
    return 'unavailable';
  }
  if (service === null || service === undefined || typeof service.getProjections !== 'function') return 'unavailable';
  let snapshot;
  try {
    snapshot = service.getProjections(session, ['subagent']);
  } catch {
    return 'unknown';
  }
  if (!isRecord(snapshot)) return 'unknown';
  if (snapshot.error !== undefined) return 'unknown';
  if (isRecord(snapshot.meta) && isRecord(snapshot.meta.subagent) && snapshot.meta.subagent.error === true) return 'unknown';
  const values = snapshot.values;
  if (!isRecord(values) || !hasOwn(values, 'subagent')) return 'unavailable';
  const value = values.subagent;
  if (value === null) return 'clear';
  if (!isRecord(value) || !isSeq(value.seq)) return 'unknown';
  let ownSeq;
  try {
    ownSeq = typeof session?.isOwnSeq === 'function' ? session.isOwnSeq(value.seq) : null;
  } catch {
    return 'unknown';
  }
  if (ownSeq === true) return 'subagent';
  if (ownSeq === false) return 'clear';
  return 'unknown';
}

/** Synchronous classification for routing. Unknown is never an affirmative clear. */
export function classifySubagentSync(session, ctx) {
  if (session?.header?.origin === 'subagent') return 'subagent';
  const projection = readSubagentProjection(session, ctx);
  if (projection === 'subagent' || projection === 'clear' || projection === 'unknown') return projection;
  return 'unknown';
}

export async function scanOwnDescriptor(session) {
  if (typeof session?.readEvents !== 'function' || typeof session?.isOwnSeq !== 'function') return 'unknown';
  const from = session.inheritedEventCount;
  const to = session.seq;
  if (!isSeq(from) || !isSeq(to) || from > to) return 'unknown';
  let events;
  try {
    events = await session.readEvents(from, to);
  } catch {
    return 'unknown';
  }
  if (!Array.isArray(events)) return 'unknown';
  for (const event of events) {
    if (event?.type !== 'subagent/descriptor') continue;
    let ownSeq;
    try {
      ownSeq = session.isOwnSeq(event.seq);
    } catch {
      return 'unknown';
    }
    if (ownSeq === true) return 'subagent';
    if (ownSeq !== false) return 'unknown';
  }
  return 'clear';
}

/** Complete official classification, matching summary-capture's isEligible gate. */
export async function classifyOfficialSubagent(session, ctx) {
  const header = session?.header?.origin === 'subagent' ? 'subagent' : 'clear';
  if (header === 'subagent') return header;
  const projection = readSubagentProjection(session, ctx);
  if (projection !== 'unavailable') return projection;
  return scanOwnDescriptor(session);
}

/**
 * Compatibility classifier for directly constructed CompressionGuard fixtures.
 * Production always injects classifyOfficialSubagent above. When an old fixture
 * provides neither the projection service nor the read-event API, only the
 * explicit official header origin remains observable. Never consult
 * parentSession, names or presets.
 */
export async function classifyLegacyRuntimeSubagent(session, ctx) {
  if (session?.header?.origin === 'subagent') return 'subagent';
  if (typeof ctx?.get === 'function') {
    const service = ctx.get('sessionProjections');
    if (service !== null && service !== undefined) return classifyOfficialSubagent(session, ctx);
  }
  if (typeof session?.readEvents === 'function' && typeof session?.isOwnSeq === 'function') {
    return classifyOfficialSubagent(session, ctx);
  }
  return 'clear';
}
