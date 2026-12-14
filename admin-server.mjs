import { createStorageAdmission, StorageDeferredError } from "./storage-admission.mjs";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { createEmbeddingScheduler } from "./embedding-scheduler.mjs";
import { readBoundedInteger } from "./runtime-config.mjs";
import { createMaintenanceJobs, publicJob } from "./maintenance-jobs.mjs";
import { createFunctionalFreshness } from "./functional-freshness.mjs";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createMcpServer as createReadMcpServer, invalidateSourcePathCache } from "./node_modules/@tobilu/qmd/dist/mcp/server.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { createStore } from "@tobilu/qmd";
import { RequestBodyTooLargeError, collectBoundedBody } from "./http-policy.mjs";
import { CollectionConfigScope } from "./node_modules/@tobilu/qmd/dist/collections.js";
import { DEFAULT_EMBED_MODEL, getEmbeddingFingerprint } from "./node_modules/@tobilu/qmd/dist/store.js";
import {
  assertSearchEmbeddingPolicy,
  collectionEmbeddingEnabled,
  countPendingEmbeddingHashes,
  effectiveEmbeddingStatus,
  embeddingEnabledCollectionNames,
  validateEmbeddingPolicy,
} from "./embedding-policy.mjs";
import { z } from "zod";

const port = Number(process.env.QMD_HTTP_PORT || "8181");
const host = process.env.QMD_HTTP_HOST || "0.0.0.0";
const dbPath = process.env.INDEX_PATH || "/data/index.sqlite";
const configPath = process.env.QMD_CONFIG_PATH || "/config/index.yml";
const defaultCollection = process.env.QMD_DEFAULT_COLLECTION || null;
const maxRetainedJobs = 20;

const publicJobOutputSchema = z.object({
  id: z.string().uuid(),
  type: z.string(),
  state: z.enum(["queued", "running", "succeeded", "partial", "failed"]),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  parameters: z.record(z.string(), z.unknown()),
  progress: z.unknown().nullable(),
  result: z.unknown().nullable(),
  error: z.string().nullable(),
});

const healthOutputSchema = {
  storageAdmission: z.unknown(),
  functionalFreshness: z.unknown(),
  status: z.unknown(),
  indexHealth: z.unknown(),
  state: z.enum(["maintenance", "querying", "idle"]),
  activeQueries: z.number().int().nonnegative(),
  lastActivityAt: z.string().nullable(),
  activeJob: publicJobOutputSchema.nullable(),
  scheduledEmbedding: z.object({
    enabled: z.boolean(), intervalMinutes: z.number().int().nonnegative(),
    initialDelaySeconds: z.number().int().nonnegative(), last: z.unknown().nullable(),
    next: z.string().nullable(), embedBatch: z.unknown(),
  }),
  scheduledRefresh: z.object({
    enabled: z.boolean(),
    intervalMinutes: z.number().int().nonnegative(),
    initialDelaySeconds: z.number().int().nonnegative(),
    last: z.unknown().nullable(),
    next: z.string().nullable(),
    embeddingAutomatic: z.boolean(),
    embedBatch: z.object({
      maxDocsPerBatch: z.number().int().positive(),
      maxBatchMb: z.number().int().positive(),
      maxDurationMinutes: z.number().positive(),
    }),
  }),
};

const startJobOutputSchema = {
  job: publicJobOutputSchema,
};

const jobStatusOutputSchema = {
  job: publicJobOutputSchema.optional(),
  jobs: z.array(publicJobOutputSchema).optional(),
};

const embedIntervalMinutes = readBoundedInteger("QMD_EMBED_INTERVAL_MINUTES", 0, 0, 1440);
const embedInitialDelaySeconds = readBoundedInteger("QMD_EMBED_INITIAL_DELAY_SECONDS", 120, 0, 3600);

const refreshIntervalMinutes = readBoundedInteger("QMD_REFRESH_INTERVAL_MINUTES", 15, 0, 1440);
const refreshInitialDelaySeconds = readBoundedInteger("QMD_REFRESH_INITIAL_DELAY_SECONDS", 120, 0, 3600);
const defaultEmbedMaxDocsPerBatch = readBoundedInteger("QMD_EMBED_MAX_DOCS_PER_BATCH", 8, 1, 32);
const defaultEmbedMaxBatchMb = readBoundedInteger("QMD_EMBED_MAX_BATCH_MB", 16, 1, 128);
const embedMaxDurationMs = readBoundedInteger("QMD_EMBED_MAX_DURATION_MS", 3_600_000, 60_000, 7_200_000);

// The wrapper consumes an operator-owned, read-only YAML mount. The SDK
// locks file-backed scopes beside the YAML, so give it a startup snapshot.
const config = new CollectionConfigScope({ configPath }).load();
validateEmbeddingPolicy(config);
const store = await createStore({ dbPath, config });

function embeddingConfig() {
  return config;
}

function embeddingModelName() {
  return store.internal?.llm?.embedModelName || DEFAULT_EMBED_MODEL;
}

function effectiveNeedsEmbedding(selectedCollections) {
  const model = embeddingModelName();
  return countPendingEmbeddingHashes(
    store.internal.db,
    embeddingConfig(),
    model,
    getEmbeddingFingerprint(model),
    selectedCollections,
  );
}

async function effectiveStatus() {
  return effectiveEmbeddingStatus(await store.getStatus(), effectiveNeedsEmbedding());
}

async function effectiveIndexHealth() {
  return effectiveEmbeddingStatus(await store.getIndexHealth(), effectiveNeedsEmbedding());
}

async function updateCollections(collections, onProgress) {
  const result = await store.update({ collections, onProgress });
  invalidateSourcePathCache(collections);
  return effectiveEmbeddingStatus(result, effectiveNeedsEmbedding());
}

const readStore = {
  ...store,
  search: async (options) => {
    assertSearchEmbeddingPolicy(embeddingConfig(), options);
    return store.search(options);
  },
  getStatus: effectiveStatus,
  getIndexHealth: effectiveIndexHealth,
};

embeddingConfig();

const sessions = new Map();
const pressureRoot = process.env.QMD_PRESSURE_ROOT || "/proc/pressure";
if (!pressureRoot.startsWith("/") || pressureRoot.includes("\0")) throw new Error("QMD_PRESSURE_ROOT must be an absolute local directory");
const storageAdmission = createStorageAdmission({
  ioPath: pressureRoot + "/io", memoryPath: pressureRoot + "/memory",
  ioMax: readBoundedInteger("QMD_IO_PSI_FULL_AVG10_MAX", 5, 1, 100),
  memoryMax: readBoundedInteger("QMD_MEMORY_PSI_FULL_AVG10_MAX", 5, 1, 100),
  throttlePath: process.env.QMD_STORAGE_THROTTLE_FILE || null,
  throttleMaxAgeMs: readBoundedInteger("QMD_STORAGE_THROTTLE_MAX_AGE_MS", 600000, 60000, 3600000),
});
const functionalFreshness = createFunctionalFreshness();
const maintenance = createMaintenanceJobs({ maxRetainedJobs, now, markActivity, sanitizeError,
  admit: storageAdmission.admit, finished(job) {
    try { storageAdmission.finished(job); }
    finally { functionalFreshness.finished(job); }
  } });
const { jobs, startJob } = maintenance;
let activeQueries = 0;
let lastActivityAt = null;
let nextScheduledRefreshAt = null;
let refreshTimer = null;
let refreshStartTimer = null;
let lastScheduledRefresh = null;
const startedAt = Date.now();
const embeddingSchedule = createEmbeddingScheduler({
  intervalMinutes: embedIntervalMinutes, initialDelaySeconds: embedInitialDelaySeconds,
  maxDurationMs: embedMaxDurationMs, maxDocsPerBatch: defaultEmbedMaxDocsPerBatch,
  maxBatchMb: defaultEmbedMaxBatchMb, maintenance, storage: storageAdmission,
  getConfig: embeddingConfig, pending: effectiveNeedsEmbedding,
  activeQueries: () => activeQueries, embed: options => store.embed(options), sanitizeError,
  parallelism: process.env.QMD_EMBED_PARALLELISM ? "configured" : "automatic",
});

function now() {
  return new Date().toISOString();
}

function markActivity() {
  lastActivityAt = now();
}

function runtimeState() {
  if (maintenance.activeJobId) return "maintenance";
  if (activeQueries > 0) return "querying";
  return "idle";
}

function trackedQueryCount(payload) {
  const messages = Array.isArray(payload) ? payload : [payload];
  return messages.filter((message) =>
    message?.method === "tools/call"
      && ["query", "query_reranked"].includes(message?.params?.name),
  ).length;
}

function sanitizeError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.replaceAll(dbPath, "<index>").replaceAll(configPath, "<config>").slice(0, 1000);
}

async function collectionNames() {
  return Object.keys(embeddingConfig()?.collections || {});
}

async function embeddingCollectionNames() {
  return embeddingEnabledCollectionNames(embeddingConfig());
}

async function validateCollections(requested) {
  const available = await collectionNames();
  const selected = requested?.length ? requested : available;
  const invalid = selected.filter((name) => !available.includes(name));
  if (invalid.length > 0) {
    throw new Error(`Unknown collection(s): ${invalid.join(", ")}. Available: ${available.join(", ")}`);
  }
  return selected;
}

async function startScheduledRefresh() {
  const selected = await collectionNames();
  return startJob("scheduled_refresh", { collections: selected, trigger: "timer", embedding: false }, async (setProgress) => {
    setProgress({ phase: "update", collection: null });
    const update = await updateCollections(
      selected,
      (progress) => setProgress({
        phase: "update",
        collection: progress.collection,
        current: progress.current,
        total: progress.total,
      }),
    );
    const needsEmbedding = effectiveNeedsEmbedding();
    setProgress({ phase: "complete", collection: null, needsEmbedding });
    return {
      update,
      embeddings: [],
      embeddingSkipped: true,
      needsEmbedding,
    };
  });
}

async function scheduledRefreshTick() {
  const attemptedAt = now();
  let attempt;
  try {
    if (maintenance.activeJobId) {
      attempt = { attemptedAt, state: "skipped_busy", jobId: maintenance.activeJobId };
      return;
    }
    if (activeQueries > 0) { attempt = { attemptedAt, state: "skipped_querying" }; return; }
    const job = await startScheduledRefresh();
    attempt = { attemptedAt, state: "started", jobId: job.id };
  } catch (error) {
    attempt = error instanceof StorageDeferredError
      ? { attemptedAt, state: "deferred_storage", ...error.decision }
      : { attemptedAt, state: "failed_to_start", error: sanitizeError(error) };
  } finally {
    if (attempt) {
      functionalFreshness.attemptedRefresh(attempt);
      if (!lastScheduledRefresh || attemptedAt >= lastScheduledRefresh.attemptedAt) lastScheduledRefresh = attempt;
    }
  }
}

function startRefreshSchedule() {
  if (refreshIntervalMinutes <= 0) return;
  const intervalMs = refreshIntervalMinutes * 60 * 1000;
  nextScheduledRefreshAt = new Date(Date.now() + refreshInitialDelaySeconds * 1000).toISOString();
  refreshStartTimer = setTimeout(() => {
    nextScheduledRefreshAt = new Date(Date.now() + intervalMs).toISOString();
    void scheduledRefreshTick();
    refreshTimer = setInterval(() => {
      nextScheduledRefreshAt = new Date(Date.now() + intervalMs).toISOString();
      void scheduledRefreshTick();
    }, intervalMs);
  }, refreshInitialDelaySeconds * 1000);
}

function textResult(text, structuredContent, isError = false) {
  return {
    content: [{ type: "text", text }],
    structuredContent,
    ...(isError ? { isError: true } : {}),
  };
}

async function createMcpServer() {
  const server = await createReadMcpServer(readStore, undefined, { includeMetadata: false, sourceConfig: config });

  server.registerTool(
    "health",
    {
      title: "QMD Admin Health",
      description: "Return QMD collection, index and current job health.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {},
      outputSchema: healthOutputSchema,
    },
    async () => {
      const [status, indexHealth] = await Promise.all([effectiveStatus(), effectiveIndexHealth()]);
      const payload = {
        status,
        storageAdmission: storageAdmission.health(),
        functionalFreshness: functionalFreshness.health({pending: status.needsEmbedding}),
        indexHealth,
        state: runtimeState(),
        activeQueries,
        lastActivityAt,
        activeJob: maintenance.activeJobId ? publicJob(jobs.get(maintenance.activeJobId)) : null,
        scheduledEmbedding: embeddingSchedule.health(),
        scheduledRefresh: {
          enabled: refreshIntervalMinutes > 0,
          intervalMinutes: refreshIntervalMinutes,
          initialDelaySeconds: refreshInitialDelaySeconds,
          last: lastScheduledRefresh,
          next: nextScheduledRefreshAt,
          embeddingAutomatic: false,
          embedBatch: {
            maxDocsPerBatch: defaultEmbedMaxDocsPerBatch,
            maxBatchMb: defaultEmbedMaxBatchMb,
            maxDurationMinutes: embedMaxDurationMs / 60_000,
          },
        },
      };
      return textResult(
        `QMD admin health: ${status.totalDocuments} documents, ${status.needsEmbedding} need embedding, state ${runtimeState()}.`,
        payload,
      );
    },
  );

  server.registerTool(
    "start_update",
    {
      title: "Start QMD Index Update",
      description: "Start one bounded asynchronous filesystem reindex job for configured collections.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        collections: z.array(z.string()).min(1).max(8).optional().describe("Configured collection names. Defaults to all configured collections."),
      },
      outputSchema: startJobOutputSchema,
    },
    async ({ collections }) => {
      try {
        const selected = await validateCollections(collections);
        const job = startJob("update", { collections: selected }, async (setProgress) =>
          updateCollections(
            selected,
            (progress) => setProgress({
              collection: progress.collection,
              file: progress.file,
              current: progress.current,
              total: progress.total,
            }),
          ),
        );
        return textResult(`Started QMD update job ${job.id}.`, { job });
      } catch (error) {
        const message = sanitizeError(error);
        return textResult(message, { error: message }, true);
      }
    },
  );

  server.registerTool(
    "start_embed",
    {
      title: "Start QMD Embedding Update",
      description: "Start one bounded asynchronous embedding job for an embedding-enabled collection. Force rebuild is allowed only on this administrative server.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        collection: z.string().optional().describe("Configured embedding-enabled collection name. Defaults to QMD_DEFAULT_COLLECTION or the first embedding-enabled collection."),
        force: z.boolean().optional().default(false).describe("Rebuild existing embeddings as well as missing embeddings."),
        maxDocsPerBatch: z.number().int().min(1).max(32).optional().default(defaultEmbedMaxDocsPerBatch),
        maxBatchMb: z.number().int().min(1).max(128).optional().default(defaultEmbedMaxBatchMb),
        chunkStrategy: z.enum(["auto", "regex"]).optional().default("auto"),
      },
      outputSchema: startJobOutputSchema,
    },
    async ({ collection, force, maxDocsPerBatch, maxBatchMb, chunkStrategy }) => {
      try {
        const embeddable = await embeddingCollectionNames();
        const requestedCollection = collection || defaultCollection || embeddable[0];
        if (!requestedCollection) throw new Error("No embedding-enabled QMD collection is available");
        const selected = await validateCollections([requestedCollection]);
        if (!collectionEmbeddingEnabled(embeddingConfig(), selected[0])) {
          throw new Error(`Embedding is disabled for collection '${selected[0]}'`);
        }
        const parameters = {
          collection: selected[0],
          force,
          maxDocsPerBatch,
          maxBatchMb,
          chunkStrategy,
        };
        const job = startJob("embed", parameters, async (setProgress) =>
          store.embed({
            collection: selected[0],
            force,
            maxDocsPerBatch,
            maxBatchBytes: maxBatchMb * 1024 * 1024,
            chunkStrategy,
            onProgress: (progress) => setProgress({
              chunksEmbedded: progress.chunksEmbedded,
              totalChunks: progress.totalChunks,
              bytesProcessed: progress.bytesProcessed,
              totalBytes: progress.totalBytes,
              errors: progress.errors,
            }),
          }),
        );
        return textResult(`Started QMD embedding job ${job.id}.`, { job });
      } catch (error) {
        const message = sanitizeError(error);
        return textResult(message, { error: message }, true);
      }
    },
  );

  server.registerTool(
    "job_status",
    {
      title: "QMD Admin Job Status",
      description: "Return one job or the most recent bounded QMD administration jobs.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        jobId: z.string().uuid().optional(),
        limit: z.number().int().min(1).max(20).optional().default(5),
      },
      outputSchema: jobStatusOutputSchema,
    },
    async ({ jobId, limit }) => {
      if (jobId) {
        const job = jobs.get(jobId);
        if (!job) {
          return textResult(`Unknown job: ${jobId}`, { error: "job_not_found" }, true);
        }
        const payload = { job: publicJob(job) };
        return textResult(`Job ${job.id}: ${job.state}.`, payload);
      }
      const recent = [...jobs.values()]
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
        .slice(0, limit)
        .map(publicJob);
      return textResult(`Returned ${recent.length} QMD administration job(s).`, { jobs: recent });
    },
  );

  return server;
}

async function createSession() {
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    enableJsonResponse: true,
    onsessioninitialized: (sessionId) => sessions.set(sessionId, transport),
  });
  const server = await createMcpServer();
  await server.connect(transport);
  transport.onclose = () => {
    if (transport.sessionId) sessions.delete(transport.sessionId);
  };
  return transport;
}

const httpServer = createServer(async (nodeRequest, nodeResponse) => {
  try {
    const pathname = nodeRequest.url || "/";
    if (pathname === "/health" && nodeRequest.method === "GET") {
      const status = await effectiveStatus();
      nodeResponse.writeHead(200, { "Content-Type": "application/json" });
      nodeResponse.end(JSON.stringify({
        status: "ok",
        state: runtimeState(),
        uptime: Math.floor((Date.now() - startedAt) / 1000),
        documents: status.totalDocuments,
        needsEmbedding: status.needsEmbedding,
        embeddings: status.needsEmbedding === 0 ? "Current" : `${status.needsEmbedding} pending`,
        activeQueries,
        activeJob: maintenance.activeJobId,
        lastActivityAt,
        nextScheduledRefreshAt,
        scheduledEmbedding: embeddingSchedule.health(),
        storageAdmission: storageAdmission.health(),
        functionalFreshness: functionalFreshness.health({pending: status.needsEmbedding}),
        scheduledRefreshEnabled: refreshIntervalMinutes > 0,
        refreshIntervalMinutes,
      }));
      return;
    }

    if (pathname !== "/mcp") {
      nodeResponse.writeHead(404);
      nodeResponse.end("Not Found");
      return;
    }

    const headers = {};
    for (const [key, value] of Object.entries(nodeRequest.headers)) {
      if (typeof value === "string") headers[key] = value;
    }
    const sessionId = headers["mcp-session-id"];
    let transport;
    let rawBody;
    let parsedBody;

    if (nodeRequest.method === "POST") {
      rawBody = await collectBoundedBody(nodeRequest);
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        nodeResponse.writeHead(400, { "Content-Type": "application/json" });
        nodeResponse.end(JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32700, message: "Parse error: Invalid JSON" },
          id: null,
        }));
        return;
      }
      if (sessionId) {
        transport = sessions.get(sessionId);
        if (!transport) {
          nodeResponse.writeHead(404, { "Content-Type": "application/json" });
          nodeResponse.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: parsedBody?.id ?? null }));
          return;
        }
      } else if (isInitializeRequest(parsedBody)) {
        transport = await createSession();
      } else {
        nodeResponse.writeHead(400, { "Content-Type": "application/json" });
        nodeResponse.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Missing session ID" }, id: parsedBody?.id ?? null }));
        return;
      }
    } else {
      if (!sessionId || !sessions.has(sessionId)) {
        nodeResponse.writeHead(sessionId ? 404 : 400, { "Content-Type": "application/json" });
        nodeResponse.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: "Missing or invalid session ID" }, id: null }));
        return;
      }
      transport = sessions.get(sessionId);
    }

    const request = new Request(`http://localhost:${port}/mcp`, {
      method: nodeRequest.method || "GET",
      headers,
      ...(rawBody ? { body: rawBody } : {}),
    });
    const trackedQueries = trackedQueryCount(parsedBody);
    if (trackedQueries > 0) {
      activeQueries += trackedQueries;
      markActivity();
    }

    let response;
    try {
      response = await transport.handleRequest(request, parsedBody ? { parsedBody } : undefined);
    } finally {
      if (trackedQueries > 0) {
        activeQueries = Math.max(0, activeQueries - trackedQueries);
        markActivity();
      }
    }
    nodeResponse.writeHead(response.status, Object.fromEntries(response.headers));
    nodeResponse.end(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      nodeResponse.writeHead(413, { "Content-Type": "application/json" });
      nodeResponse.end(JSON.stringify({ error: "request_body_too_large" }));
      return;
    }
    console.error(`QMD admin request failed: ${sanitizeError(error)}`);
    nodeResponse.writeHead(500, { "Content-Type": "application/json" });
    nodeResponse.end(JSON.stringify({ error: "internal_error" }));
  }
});

await new Promise((resolve, reject) => {
  httpServer.once("error", reject);
  httpServer.listen(port, host, resolve);
});
console.error(`QMD unified MCP listening on http://${host}:${port}/mcp`);
startRefreshSchedule();
embeddingSchedule.start();

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  if (refreshStartTimer) clearTimeout(refreshStartTimer);
  if (refreshTimer) clearInterval(refreshTimer);
  embeddingSchedule.stop();
  const drained = maintenance.stop();
  for (const transport of sessions.values()) await transport.close();
  sessions.clear();
  await new Promise((resolve) => httpServer.close(resolve));
  await drained;
  await store.close();
}

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, async () => {
    await stop();
    process.exit(0);
  });
}
