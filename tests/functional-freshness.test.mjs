import test from "node:test";
import assert from "node:assert/strict";
import { createFunctionalFreshness } from "../functional-freshness.mjs";

const stamp = ms => new Date(ms).toISOString();
test("only terminal successful full refresh advances lexical freshness", () => {
  const monitor = createFunctionalFreshness({ startedAt: 0 });
  monitor.finished({type:"scheduled_refresh",state:"failed",finishedAt:stamp(1000)});
  assert.equal(monitor.health({now:2000,pending:4}).refresh.lastSuccessAt,null);
  monitor.finished({type:"scheduled_refresh",state:"succeeded",finishedAt:stamp(3000),result:{needsEmbedding:4}});
  monitor.finished({type:"scheduled_refresh",state:"partial",finishedAt:stamp(4000)});
  const h=monitor.health({now:6000,pending:4});
  assert.equal(h.refresh.lastSuccessAt,stamp(3000));
  assert.equal(h.refresh.ageSeconds,3);
  assert.equal(h.refresh.lastTerminalState,"partial");
});
test("partial committed embedding work counts as progress but a failed zero-progress job does not", () => {
  const monitor = createFunctionalFreshness({ startedAt: 0 });
  assert.equal(monitor.health({now:1000,pending:5}).embedding.noProgressSeconds,0);
  monitor.finished({type:"scheduled_embed",state:"partial",finishedAt:stamp(3000),result:{chunksEmbedded:12,needsEmbedding:5}});
  monitor.finished({type:"scheduled_embed",state:"failed",finishedAt:stamp(5000),result:{chunksEmbedded:0,needsEmbedding:5}});
  const h=monitor.health({now:8000,pending:5});
  assert.equal(h.embedding.lastProgressAt,stamp(3000));
  assert.equal(h.embedding.noProgressSeconds,5);
  assert.equal(h.embedding.lastTerminalState,"failed");
  assert.equal(h.embedding.committedChunks,12);
});
test("an empty embedding queue is healthy without recent progress; new debt has a fresh observation window", () => {
  const monitor = createFunctionalFreshness({ startedAt:0 });
  monitor.health({now:1000,pending:3});
  monitor.health({now:2000,pending:0});
  assert.equal(monitor.health({now:3000,pending:0}).embedding.noProgressSeconds,null);
  assert.equal(monitor.health({now:4000,pending:2}).embedding.noProgressSeconds,0);
});
test("unknown pending telemetry and unobserved refresh are explicit, not successful", () => {
  const monitor = createFunctionalFreshness({startedAt:1000});
  const h=monitor.health({now:5000,pending:null});
  assert.equal(h.refresh.ageSeconds,null);
  assert.equal(h.refresh.observationSeconds,4);
  assert.equal(h.embedding.pending,null);
  assert.equal(h.embedding.noProgressSeconds,null);
  assert.equal(h.generationStartedAt,stamp(1000));
});

test("refresh attempts retain bounded deferral causes after a successful refresh, without claiming progress", () => {
  const monitor = createFunctionalFreshness({startedAt:1000});
  monitor.attemptedRefresh({attemptedAt:stamp(2000),state:"deferred_storage",reason:"storage_throttled",error:"private"});
  monitor.attemptedRefresh({attemptedAt:stamp(3000),state:"skipped_busy",jobId:"private"});
  monitor.attemptedRefresh({attemptedAt:stamp(4000),state:"deferred_storage",reason:"unexpected private details"});
  monitor.attemptedRefresh({attemptedAt:stamp(5000),state:"started",jobId:"private"});
  const before = monitor.health({now:6000,pending:4}).refresh;
  assert.equal(before.lastSuccessAt,null);
  monitor.finished({type:"scheduled_refresh",state:"succeeded",finishedAt:stamp(5500)});
  // An older asynchronous completion must not overwrite the latest observation.
  monitor.attemptedRefresh({attemptedAt:stamp(2500),state:"skipped_querying"});
  monitor.attemptedRefresh({attemptedAt:stamp(100),state:"failed_to_start"});
  monitor.attemptedRefresh({attemptedAt:stamp(6000),state:"unknown private state"});
  const r = monitor.health({now:6500,pending:4}).refresh;
  assert.equal(r.lastSuccessAt,stamp(5500));
  assert.deepEqual(r.scheduler.attemptCounts,{started:1,skipped_busy:1,skipped_querying:1,deferred_storage:2,failed_to_start:0});
  assert.equal(r.scheduler.storageDeferralCounts.storage_throttled,1);
  assert.equal(r.scheduler.storageDeferralCounts.other,1);
  assert.deepEqual(r.scheduler.lastAttempt,{attemptedAt:stamp(5000),state:"started",reason:null});
  assert.deepEqual(r.scheduler.lastNotStarted,{attemptedAt:stamp(4000),state:"deferred_storage",reason:"other"});
  assert.ok(!JSON.stringify(r.scheduler).includes("private"));
  r.scheduler.attemptCounts.started = 99;
  assert.equal(monitor.health({now:6500,pending:4}).refresh.scheduler.attemptCounts.started,1);
});
