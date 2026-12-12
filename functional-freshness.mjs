// Content-free telemetry: completed work, not mere scheduler activity.
// Retained independently of the bounded job-history list, within one process generation.
export function createFunctionalFreshness({ startedAt = Date.now() } = {}) {
  let lastRefresh = null, refreshState = null, refreshTerminalAt = null;
  let lastEmbedProgress = null, embedState = null, embedTerminalAt = null;
  let pendingSince = null, committedChunks = 0;
  const attemptCounts = { started: 0, skipped_busy: 0, skipped_querying: 0, deferred_storage: 0, failed_to_start: 0 };
  const storageDeferralCounts = { pressure_unavailable: 0, throttle_unavailable: 0, storage_throttled: 0,
    io_pressure: 0, memory_pressure: 0, cooldown: 0, other: 0 };
  let lastAttempt = null, lastNotStarted = null;
  function attemptedRefresh(attempt) {
    const at = Date.parse(attempt?.attemptedAt);
    const state = attempt?.state;
    if (!Number.isFinite(at) || at < startedAt || !Object.hasOwn(attemptCounts, state)) return;
    attemptCounts[state]++;
    const reason = state === "deferred_storage"
      ? (Object.hasOwn(storageDeferralCounts, attempt.reason) ? attempt.reason : "other") : null;
    if (reason !== null) storageDeferralCounts[reason]++;
    const safe = { attemptedAt: new Date(at).toISOString(), state, reason };
    if (!lastAttempt || safe.attemptedAt >= lastAttempt.attemptedAt) lastAttempt = safe;
    if (state !== "started" && (!lastNotStarted || safe.attemptedAt >= lastNotStarted.attemptedAt)) lastNotStarted = safe;
  }
  const stamp = value => value === null ? null : new Date(value).toISOString();
  const elapsed = (now, then) => then === null ? null : Math.max(0, Math.floor((now - then) / 1000));
  const validPending = value => Number.isSafeInteger(value) && value >= 0;
  function observePending(pending, now) {
    if (!validPending(pending)) return;
    if (pending === 0) pendingSince = null;
    else if (pendingSince === null) pendingSince = now;
  }
  function finished(job) {
    const at = Date.parse(job.finishedAt);
    if (!Number.isFinite(at) || at < startedAt ||
        !["succeeded", "partial", "failed"].includes(job.state)) return;
    const result = job.result;
    if (job.type === "scheduled_refresh") {
      refreshState = job.state;
      refreshTerminalAt = at;
      if (job.state === "succeeded") lastRefresh = at;
      observePending(result?.needsEmbedding, at);
    } else if (["scheduled_embed", "embed"].includes(job.type)) {
      embedState = job.state;
      embedTerminalAt = at;
      // A partial sweep may have committed chunks before its cooperative deadline.
      if (Number.isSafeInteger(result?.chunksEmbedded) && result.chunksEmbedded > 0) {
        committedChunks += result.chunksEmbedded;
        lastEmbedProgress = at;
      }
      observePending(result?.needsEmbedding, at);
    }
  }
  function health({now = Date.now(), pending} = {}) {
    observePending(pending, now);
    const debt = validPending(pending) ? pending : null;
    return {
      generationStartedAt: stamp(startedAt),
      refresh: {
        lastSuccessAt: stamp(lastRefresh),
        ageSeconds: elapsed(now, lastRefresh),
        observationSeconds: elapsed(now, startedAt),
        lastTerminalState: refreshState,
        lastTerminalAt: stamp(refreshTerminalAt),
        scheduler: {
          attemptCounts: { ...attemptCounts },
          storageDeferralCounts: { ...storageDeferralCounts },
          lastAttempt: lastAttempt ? { ...lastAttempt } : null,
          lastNotStarted: lastNotStarted ? { ...lastNotStarted } : null,
        },
      },
      embedding: {
        pending: debt,
        pendingObservedSince: stamp(pendingSince),
        lastProgressAt: stamp(lastEmbedProgress),
        lastTerminalState: embedState,
        lastTerminalAt: stamp(embedTerminalAt),
        committedChunks,
        noProgressSeconds: debt > 0
          ? elapsed(now, Math.max(pendingSince ?? now, lastEmbedProgress ?? startedAt)) : null,
      },
    };
  }
  return { finished, health, attemptedRefresh };
}
