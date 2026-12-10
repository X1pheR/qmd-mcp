// Content-free telemetry: completed work, not mere scheduler activity.
// Retained independently of the bounded job-history list, within one process generation.
export function createFunctionalFreshness({ startedAt = Date.now() } = {}) {
  let lastRefresh = null, refreshState = null, refreshTerminalAt = null;
  let lastEmbedProgress = null, embedState = null, embedTerminalAt = null;
  let pendingSince = null, committedChunks = 0;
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
  return { finished, health };
}
