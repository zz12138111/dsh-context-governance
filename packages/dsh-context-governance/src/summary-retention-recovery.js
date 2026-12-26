/**
 * REQ-20261226-01: reset explicit per-session summary T/N overrides.
 *
 * Discovery is read-only: sessionQuery lists live + persisted sessions, a
 * read-only observation plus the host subagent projection classifies official
 * subagents, and RootRegistry.inspectManagedSession checks existing governance
 * without pinning or registering anything. Core resetRetention remains the
 * only writer/evaluator; a result is called restored only when core confirms
 * both the default values and cleanup.
 */

const ID_OK = (value) => typeof value === 'string' && value.length > 0 && value.length <= 512;
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isSeq = (value) => Number.isSafeInteger(value) && value >= 0;

/** Read-only official subagent classification over a sessionQuery observation. */
async function classifyObserved(query, ctx, sessionId) {
  const observation = await query.observeSession(sessionId, { projectionMode: 'none' });
  try {
    const header = observation?.header;
    if (!isRecord(header) || !ID_OK(header.id)) return { kind: 'unknown' };
    if (header.origin === 'subagent') return { kind: 'subagent', header };
    const inherited = observation.inheritedEventCount;
    if (!isSeq(inherited)) return { kind: 'unknown', header };
    const ownDescriptor = (events) => {
      if (!Array.isArray(events)) return 'unknown';
      for (const event of events) {
        if (event?.type !== 'subagent/descriptor') continue;
        if (!isSeq(event.seq)) return 'unknown';
        if (event.seq >= inherited) return 'subagent';
      }
      return 'clear';
    };
    let projections = null;
    try { projections = ctx?.get?.('sessionProjections') ?? null; } catch { projections = null; }
    if (projections !== null && projections !== undefined && typeof projections.getProjections === 'function') {
      let snapshot;
      try { snapshot = projections.getProjections(observation.data, ['subagent']); } catch { return { kind: 'unknown', header }; }
      if (isRecord(snapshot) && snapshot.error === undefined
        && !(isRecord(snapshot.meta?.subagent) && snapshot.meta.subagent.error === true)
        && isRecord(snapshot.values) && Object.hasOwn(snapshot.values, 'subagent')) {
        const value = snapshot.values.subagent;
        if (value === null) return { kind: 'clear', header };
        if (isRecord(value) && isSeq(value.seq)) {
          return { kind: value.seq >= inherited ? 'subagent' : 'clear', header };
        }
        // A non-null projection without a trustworthy own seq falls through to
        // the authoritative own descriptor scan below.
      } else if (isRecord(snapshot) && (snapshot.error !== undefined
        || (isRecord(snapshot.meta?.subagent) && snapshot.meta.subagent.error === true))) {
        return { kind: 'unknown', header };
      }
    }
    let events;
    try {
      // Prefer the non-deprecated data reader for an observed cut. The
      // observation's `events` accessor may materialize a live snapshot.
      events = typeof observation.data?.readEvents === 'function'
        ? await observation.data.readEvents(inherited)
        : observation.events;
    } catch { return { kind: 'unknown', header }; }
    return { kind: ownDescriptor(events), header };
  } finally {
    try { observation?.[Symbol.dispose]?.(); } catch { /* best effort lease release */ }
  }
}

export function createSummaryRetentionRecovery({ ctx = null, registry = null, retention = null } = {}) {
  const query = () => {
    try { return typeof ctx?.get === 'function' ? ctx.get('sessionQuery') ?? null : null; } catch { return null; }
  };
  const labelsFor = async (ids) => {
    const labels = new Map();
    if (ids.length === 0) return labels;
    try {
      const q = query();
      const results = typeof q?.readTitleSnapshots === 'function' ? await q.readTitleSnapshots(ids) : null;
      if (Array.isArray(results)) {
        for (const result of results) {
          if (result?.status !== 'fulfilled') continue;
          const title = result.value?.title?.title;
          if (result.sessionId === result.value?.session?.id && typeof title === 'string' && title.trim() !== '') {
            labels.set(result.sessionId, title.trim().slice(0, 200));
          }
        }
      }
    } catch { /* display names are optional; fall back to the session id */ }
    return labels;
  };
  const nameOf = (labels, id) => labels.get(id) ?? id;
  const unchangedDefault = (value) => value?.explicitT === false && value?.explicitN === false
    && value?.T === '30' && value?.N === '100';
  const confirmedReset = (result) => result?.ok === true && result?.cleanupCommitted === true
    && result?.retentionCommitted === true && result?.committed === true && unchangedDefault(result);

  /**
   * @param {{retry?: string[]}} options only IDs previously reported on this
   * page are offered for retry; the server still rechecks membership/identity.
   * @returns a bounded result with only failed/unconfirmed names. No counters.
   */
  async function restoreDefaults({ retry = null } = {}) {
    if (retention === null || typeof retention.reset !== 'function' || typeof retention.get !== 'function') {
      return { ok: false, status: 'unknown', error: 'recovery-unavailable' };
    }
    if (registry === null || registry === undefined || typeof registry.inspectManagedSession !== 'function') {
      return { ok: false, status: 'unknown', error: 'registry-unavailable' };
    }
    const retrying = Array.isArray(retry);
    if (retry !== null && retry !== undefined && !retrying) return { ok: false, status: 'invalid', error: 'invalid-retry' };
    let candidates = [];
    const failed = [];
    const unconfirmed = [];
    if (retrying) {
      const seen = new Set();
      for (const id of retry) {
        if (!ID_OK(id)) return { ok: false, status: 'invalid', error: 'invalid-retry' };
        if (!seen.has(id)) { seen.add(id); candidates.push(id); }
      }
    } else {
      const q = query();
      if (typeof q?.listSessions !== 'function') return { ok: false, status: 'unknown', error: 'enumeration-unavailable' };
      let records;
      try { records = await q.listSessions(); } catch { return { ok: false, status: 'unknown', error: 'enumeration-unavailable' }; }
      if (!Array.isArray(records)) return { ok: false, status: 'unknown', error: 'enumeration-unavailable' };
      const seen = new Set();
      for (const record of records) {
        const header = record?.header;
        if (!isRecord(header) || !ID_OK(header.id) || seen.has(header.id)) continue;
        seen.add(header.id);
        if (header.origin === 'subagent') continue;
        let membership;
        try { membership = registry.inspectManagedSession({ id: header.id, header }); } catch { membership = null; }
        if (membership?.managed !== true) {
          if (membership?.status === 'unknown' || membership === null) {
            // Do not exclude a possibly-managed explicit setting just because
            // its membership could not be inspected.
            try {
              const before = await retention.get(header.id);
              if (before?.ok !== true || before.explicitT === true || before.explicitN === true) unconfirmed.push(header.id);
            } catch { unconfirmed.push(header.id); }
          }
          continue;
        }
        candidates.push(header.id);
      }
    }
    let confirmed = false;
    for (const id of candidates) {
      let header = null;
      let wasExplicit = null;
      try {
        const q = query();
        if (typeof q?.observeSession !== 'function') { unconfirmed.push(id); continue; }
        const cls = await classifyObserved(q, ctx, id);
        header = cls.header;
        if (!header) { unconfirmed.push(id); continue; }
        // Recheck authority from the freshly observed record on both first
        // enumeration and retry. Nothing is trusted from the request beyond id.
        if (cls.kind === 'subagent') {
          if (retrying) unconfirmed.push(id);
          continue;
        }
        const membership = registry.inspectManagedSession({ id: header.id, header });
        if (membership?.managed !== true) {
          if (retrying || membership?.status === 'unknown') unconfirmed.push(id);
          continue;
        }
        if (cls.kind !== 'clear') {
          // An unknown identity must not be touched. Only report it when it
          // actually has an explicit setting (a failed read cannot exclude one).
          if (retrying) { unconfirmed.push(id); continue; }
          try {
            const before = await retention.get(id);
            if (before?.ok !== true || before.explicitT === true || before.explicitN === true) unconfirmed.push(id);
          } catch { unconfirmed.push(id); }
          continue;
        }
      } catch { unconfirmed.push(id); continue; }
      try {
        const before = await retention.get(id);
        if (before?.ok !== true) { unconfirmed.push(id); continue; }
        wasExplicit = before.explicitT === true || before.explicitN === true;
        // Strictly reset only sessions that still have an explicit T/N.
        // A retry id whose read already shows defaults is unresolved, not success.
        if (!wasExplicit) {
          if (retrying) unconfirmed.push(id);
          continue;
        }
        const result = await retention.reset(id, { via: 'batch-defaults' });
        if (confirmedReset(result)) confirmed = true;
        else if (result?.ok === false && result?.retentionCommitted === false && result?.changed === false) failed.push(id);
        else unconfirmed.push(id);
      } catch { unconfirmed.push(id); }
    }
    const labels = await labelsFor([...new Set([...failed, ...unconfirmed])]);
    const items = (ids) => ids.map((sessionId) => ({ sessionId, name: nameOf(labels, sessionId) }));
    const failureItems = items(failed);
    const unknownItems = items(unconfirmed);
    if (failureItems.length === 0 && unknownItems.length === 0) {
      return confirmed ? { ok: true, status: 'success', action: 'reset-explicit-defaults' }
        : { ok: true, status: 'none', action: 'reset-explicit-defaults' };
    }
    let status;
    if (confirmed) status = failureItems.length > 0 ? 'partial' : 'partial-unconfirmed';
    else if (unknownItems.length > 0) status = failureItems.length > 0 ? 'failed' : 'unknown';
    else status = 'failed';
    return {
      ok: false, status, action: 'reset-explicit-defaults', confirmed,
      ...(failureItems.length > 0 ? { failed: failureItems } : {}),
      ...(unknownItems.length > 0 ? { unconfirmed: unknownItems } : {}),
    };
  }
  return { restoreDefaults };
}
