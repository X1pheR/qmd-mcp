import { readFileSync, writeFileSync } from "node:fs";

const target = "/opt/qmd/node_modules/@tobilu/qmd/dist/mcp/server.js";
let source = readFileSync(target, "utf8");

function replaceExactlyOnce(input, before, after, label) {
  const matches = input.split(before).length - 1;
  if (matches !== 1) {
    throw new Error(`Expected exactly one ${label} match, found ${matches}`);
  }
  return input.replace(before, after);
}

const staticPatches = [
  [
    'import { join, dirname } from "node:path";',
    'import { join, dirname, isAbsolute, relative, resolve, sep } from "node:path";',
    "path helpers",
  ],
  [
    'import { z } from "zod";',
    'import { z } from "zod";\nimport fastGlob from "fast-glob";',
    "source path glob",
  ],
  [
    'import { enableProductionMode } from "../store.js";',
    'import { enableProductionMode, handelize } from "../store.js";',
    "indexed path normalizer",
  ],
  [
    'const host = options.host ?? process.env.QMD_HOST ?? "localhost";',
    'const host = options.host ?? process.env.QMD_HOST ?? process.env.QMD_HTTP_HOST ?? "localhost";',
    "listen host",
  ],
  [
    'const body = JSON.stringify({ status: "ok", uptime: Math.floor((Date.now() - startTime) / 1000) });',
    'const status = await store.getStatus();\n                const body = JSON.stringify({ status: "ok", uptime: Math.floor((Date.now() - startTime) / 1000), documents: status.totalDocuments, needsEmbedding: status.needsEmbedding });',
    "health status",
  ],
  [
    'async function createMcpServer(store, inflight) {',
    'export async function createMcpServer(store, inflight, { includeMetadata = true, sourceConfig } = {}) {',
    "MCP server export",
  ],
];

for (const [before, after, label] of staticPatches) {
  source = replaceExactlyOnce(source, before, after, label);
}

const sourcePathHelperAnchor = `function encodeQmdPath(path) {
    // Encode each path segment separately to preserve slashes
    return path.split('/').map(segment => encodeURIComponent(segment)).join('/');
}`;
source = replaceExactlyOnce(
  source,
  sourcePathHelperAnchor,
  sourcePathHelperAnchor + `
const SOURCE_PATH_CACHE_TTL_MS = 60_000;
const SOURCE_PATH_EXCLUDE_DIRS = ["node_modules", ".git", ".cache", "vendor", "dist", "build"];
const sourcePathCache = new Map();
const sourceRelativeRoot = (process.env.QMD_SOURCE_RELATIVE_ROOT || "").trim() || null;

export function invalidateSourcePathCache(collectionNames) {
    for (const collectionName of collectionNames) sourcePathCache.delete(collectionName);
}

function relativeToConfiguredSourceRoot(absolutePath) {
    if (!sourceRelativeRoot) return null;
    const candidate = relative(resolve(sourceRelativeRoot), resolve(absolutePath));
    if (candidate === "") return "";
    if (candidate === ".." || candidate.startsWith(".." + sep) || isAbsolute(candidate)) return null;
    return candidate.split(sep).join("/");
}

async function sourcePathMapForCollection(collectionName, sourceConfig) {
    const cached = sourcePathCache.get(collectionName);
    if (cached && Date.now() - cached.loadedAt < SOURCE_PATH_CACHE_TTL_MS) return cached;

    const config = sourceConfig ?? loadConfig();
    const collection = config?.collections?.[collectionName];
    if (!collection?.path) {
        const missing = { loadedAt: Date.now(), collectionPath: null, paths: new Map(), literalPaths: new Set() };
        sourcePathCache.set(collectionName, missing);
        return missing;
    }

    const configuredIgnore = Array.isArray(collection.ignore) ? collection.ignore : [];
    const ignore = [
        ...SOURCE_PATH_EXCLUDE_DIRS.map((name) => "**/" + name + "/**"),
        ...configuredIgnore,
    ];
    const files = await fastGlob(collection.pattern || "**/*.md", {
        cwd: collection.path,
        onlyFiles: true,
        followSymbolicLinks: false,
        dot: false,
        ignore,
    });
    const paths = new Map();
    const literalPaths = new Set();
    for (const originalPath of files) {
        if (originalPath.split("/").some((part) => part.startsWith("."))) continue;
        literalPaths.add(originalPath);
        let indexedPath;
        try {
            indexedPath = handelize(originalPath);
        } catch {
            continue;
        }
        if (!paths.has(indexedPath)) {
            paths.set(indexedPath, originalPath);
        } else if (paths.get(indexedPath) !== originalPath) {
            paths.set(indexedPath, null);
        }
    }

    const resolved = { loadedAt: Date.now(), collectionPath: collection.path, paths, literalPaths };
    sourcePathCache.set(collectionName, resolved);
    return resolved;
}

function collectionNameForResult(result) {
    if (result?.collectionName) return result.collectionName;
    if (!result?.displayPath || !result.displayPath.includes("/")) return null;
    return result.displayPath.split("/", 1)[0] || null;
}

async function sourceRelativePathFor(result, sourceConfig) {
    if (!sourceRelativeRoot || !result?.displayPath) return null;
    const collectionName = collectionNameForResult(result);
    if (!collectionName) return null;
    const prefix = collectionName + "/";
    const indexedPath = result.displayPath.startsWith(prefix)
        ? result.displayPath.slice(prefix.length)
        : result.displayPath;
    const collection = await sourcePathMapForCollection(collectionName, sourceConfig);
    const originalPath = collection.literalPaths.has(indexedPath) ? indexedPath : collection.paths.get(indexedPath);
    if (!originalPath || !collection.collectionPath) return null;
    return relativeToConfiguredSourceRoot(resolve(collection.collectionPath, originalPath));
}`,
  "exact source path resolver",
);

const queryStart = '    server.registerTool("query", {';
const getToolMarker = '    // ---------------------------------------------------------------------------\n    // Tool: qmd_get';
const queryStartIndex = source.indexOf(queryStart);
const queryEndIndex = source.indexOf(getToolMarker, queryStartIndex);
if (queryStartIndex < 0 || queryEndIndex < 0 || queryEndIndex <= queryStartIndex) {
  throw new Error("Unable to locate the QMD query tool block");
}

let upstreamQueryBlock = source.slice(queryStartIndex, queryEndIndex);
upstreamQueryBlock = replaceExactlyOnce(
  upstreamQueryBlock,
  `        const filtered = results.map(r => {
            const { line, snippet } = extractSnippet(r.body, primaryQuery, 300, r.bestChunkPos, r.bestChunk.length, intent);
            return {
                docid: \`#\${r.docid}\`,
                file: r.displayPath,
                title: r.title,
                score: Math.round(r.score * 100) / 100,
                context: r.context,
                ...(Object.keys(r.metadata).length > 0 ? { metadata: r.metadata } : {}),
                line,
                snippet: addLineNumbers(snippet, line),
            };
        });`,
  `        const filtered = await Promise.all(results.map(async (r) => {
            const { line, snippet } = extractSnippet(r.body, primaryQuery, 300, r.bestChunkPos, r.bestChunk.length, intent);
            return {
                docid: \`#\${r.docid}\`,
                file: r.displayPath,
                collection: collectionNameForResult(r),
                source_relative_path: await sourceRelativePathFor(r, sourceConfig),
                title: r.title,
                score: Math.round(r.score * 100) / 100,
                context: r.context,
                ...(Object.keys(r.metadata).length > 0 ? { metadata: r.metadata } : {}),
                line,
                snippet: addLineNumbers(snippet, line),
            };
        }));`,
  "query exact source path metadata",
);
upstreamQueryBlock = replaceExactlyOnce(
  upstreamQueryBlock,
  'Each result includes a \\`line\\` field with the absolute 1-indexed line of the best match in the source markdown. To read more context around a hit, call \\`get(file, fromLine = max(1, line - 20), maxLines = 80, lineNumbers = true)\\`.',
  'Each result includes a \\`line\\` field with the absolute 1-indexed line of the best match. When \\`QMD_SOURCE_RELATIVE_ROOT\\` is configured and the original source path resolves unambiguously, \\`source_relative_path\\` preserves the exact source spelling and is preferred for handoff to an authoritative filesystem. Use \\`get\\` only when QMD document retrieval itself is needed.',
  "query source path guidance",
);

let routineQueryBlock = upstreamQueryBlock;
routineQueryBlock = replaceExactlyOnce(
  routineQueryBlock,
  '        title: "Query",',
  '        title: "Query (no reranking)",',
  "routine query title",
);
routineQueryBlock = replaceExactlyOnce(
  routineQueryBlock,
  '        description: `Search the knowledge base using a query document — one or more typed sub-queries combined for best recall.',
  '        description: `Search the knowledge base using a query document — one or more typed sub-queries combined for best recall. Reranking is disabled for this routine tool to avoid loading the CPU-only reranker.',
  "routine query description",
);
routineQueryBlock = replaceExactlyOnce(
  routineQueryBlock,
  '            candidateLimit: z.number().optional().describe("Maximum candidates to rerank (default: 40, lower = faster but may miss results)"),\n',
  '',
  "routine candidate limit schema",
);
routineQueryBlock = replaceExactlyOnce(
  routineQueryBlock,
  '            rerank: z.boolean().optional().default(true).describe("Rerank results using LLM (default: true). Set to false for faster results on CPU-only machines."),\n',
  '',
  "routine rerank schema",
);
routineQueryBlock = replaceExactlyOnce(
  routineQueryBlock,
  '    }, track(async ({ query, searches, limit, minScore, candidateLimit, collections, filter, intent, rerank }, ctx) => {',
  '    }, track(async ({ query, searches, limit, minScore, collections, filter, intent }, ctx) => {',
  "routine query handler signature",
);
routineQueryBlock = replaceExactlyOnce(
  routineQueryBlock,
  '            candidateLimit,\n            rerank,',
  '            rerank: false,',
  "routine search options",
);

let rerankedQueryBlock = upstreamQueryBlock;
rerankedQueryBlock = replaceExactlyOnce(
  rerankedQueryBlock,
  '    server.registerTool("query", {',
  '    server.registerTool("query_reranked", {',
  "reranked query tool name",
);
rerankedQueryBlock = replaceExactlyOnce(
  rerankedQueryBlock,
  '        title: "Query",',
  '        title: "Reranked Query",',
  "reranked query title",
);
rerankedQueryBlock = replaceExactlyOnce(
  rerankedQueryBlock,
  '        description: `Search the knowledge base using a query document — one or more typed sub-queries combined for best recall.',
  '        description: `Administrative CPU-heavy search with local LLM reranking. Use only when routine hybrid retrieval is insufficient.',
  "reranked query description",
);
rerankedQueryBlock = replaceExactlyOnce(
  rerankedQueryBlock,
  '            candidateLimit: z.number().optional().describe("Maximum candidates to rerank (default: 40, lower = faster but may miss results)"),',
  '            candidateLimit: z.number().int().min(1).max(20).optional().default(10).describe("Maximum candidates to rerank (default: 10, maximum: 20)"),',
  "reranked candidate limit schema",
);
rerankedQueryBlock = replaceExactlyOnce(
  rerankedQueryBlock,
  '            rerank: z.boolean().optional().default(true).describe("Rerank results using LLM (default: true). Set to false for faster results on CPU-only machines."),\n',
  '',
  "reranked rerank schema",
);
rerankedQueryBlock = replaceExactlyOnce(
  rerankedQueryBlock,
  '    }, track(async ({ query, searches, limit, minScore, candidateLimit, collections, filter, intent, rerank }, ctx) => {',
  '    }, track(async ({ query, searches, limit, minScore, candidateLimit, collections, filter, intent }, ctx) => {',
  "reranked query handler signature",
);
rerankedQueryBlock = replaceExactlyOnce(
  rerankedQueryBlock,
  '            rerank,',
  '            rerank: true,',
  "reranked search option",
);

source = source.slice(0, queryStartIndex)
  + routineQueryBlock
  + rerankedQueryBlock
  + source.slice(queryEndIndex);

source = replaceExactlyOnce(
  source,
  '            lineNumbers: z.boolean().optional().default(true).describe("Add line numbers to output (format: \'N: content\'). On by default; set false for raw content."),\n        }),\n    }, track(async ({ file, fromLine, maxLines, lineNumbers }) => {',
  '            lineNumbers: z.boolean().optional().default(true).describe("Add line numbers to output (format: \'N: content\'). On by default; set false for raw content."),\n            exposeToUser: z.boolean().optional().default(false).describe("Return a user-visible MCP resource instead of internal text. Preview/show/open/render/inspect requests do not authorize resource exposure."),\n            confirmUserApprovedExposure: z.literal(true).optional().describe("Hard confirmation gate. Set true only when the user explicitly approved exposing this QMD result as a user-visible MCP resource; ordinary preview/show/open/render/inspect intent is not approval."),\n        }),\n    }, track(async ({ file, fromLine, maxLines, lineNumbers, exposeToUser, confirmUserApprovedExposure }) => {',
  "get exposure schema",
);

source = replaceExactlyOnce(
  source,
  '        return {\n            content: [{\n                    type: "resource",\n                    resource: {\n                        uri: `qmd://${encodeQmdPath(result.displayPath)}`,\n                        name: result.displayPath,\n                        title: result.title,\n                        mimeType: "text/markdown",\n                        text,\n                    },\n                }],\n        };',
  '        if (!exposeToUser) {\n            return { content: [{ type: "text", text: `# ${result.displayPath}\\n\\n${text}` }] };\n        }\n        if (confirmUserApprovedExposure !== true) {\n            throw new Error("User-visible MCP resource exposure blocked: explicit user approval is required. Preview, show, open, render, and inspect requests do not authorize resource exposure.");\n        }\n        return {\n            content: [{\n                    type: "resource",\n                    resource: {\n                        uri: `qmd://${encodeQmdPath(result.displayPath)}`,\n                        name: result.displayPath,\n                        title: result.title,\n                        mimeType: "text/markdown",\n                        text,\n                    },\n                }],\n        };',
  "get internal text default",
);

source = replaceExactlyOnce(
  source,
  '            lineNumbers: z.boolean().optional().default(true).describe("Add line numbers to output (format: \'N: content\'). On by default; set false for raw content."),\n        }),\n    }, track(async ({ pattern, maxLines, maxBytes, lineNumbers }) => {',
  '            lineNumbers: z.boolean().optional().default(true).describe("Add line numbers to output (format: \'N: content\'). On by default; set false for raw content."),\n            exposeToUser: z.boolean().optional().default(false).describe("Return user-visible MCP resources instead of internal text. Preview/show/open/render/inspect requests do not authorize resource exposure."),\n            confirmUserApprovedExposure: z.literal(true).optional().describe("Hard confirmation gate. Set true only when the user explicitly approved exposing these QMD results as user-visible MCP resources; ordinary preview/show/open/render/inspect intent is not approval."),\n        }),\n    }, track(async ({ pattern, maxLines, maxBytes, lineNumbers, exposeToUser, confirmUserApprovedExposure }) => {',
  "multi-get exposure schema",
);

source = replaceExactlyOnce(
  source,
  '            content.push({\n                type: "resource",\n                resource: {\n                    uri: `qmd://${encodeQmdPath(result.doc.displayPath)}`,\n                    name: result.doc.displayPath,\n                    title: result.doc.title,\n                    mimeType: "text/markdown",\n                    text,\n                },\n            });',
  '            if (exposeToUser) {\n                if (confirmUserApprovedExposure !== true) {\n                    throw new Error("User-visible MCP resource exposure blocked: explicit user approval is required. Preview, show, open, render, and inspect requests do not authorize resource exposure.");\n                }\n                content.push({\n                    type: "resource",\n                    resource: {\n                        uri: `qmd://${encodeQmdPath(result.doc.displayPath)}`,\n                        name: result.doc.displayPath,\n                        title: result.doc.title,\n                        mimeType: "text/markdown",\n                        text,\n                    },\n                });\n            } else {\n                content.push({ type: "text", text: `# ${result.doc.displayPath}\\n\\n${text}` });\n            }',
  "multi-get internal text default",
);

source = replaceExactlyOnce(
  source,
  '    server.registerTool("metadata", {',
  '    if (includeMetadata) server.registerTool("metadata", {',
  "wrapper metadata tool opt-out",
);
writeFileSync(target, source, "utf8");

const storeTarget = "/opt/qmd/node_modules/@tobilu/qmd/dist/store.js";
let storeSource = readFileSync(storeTarget, "utf8");
storeSource = replaceExactlyOnce(
  storeSource,
  "    }, { maxDuration: options?.maxDurationMs ?? DEFAULT_EMBED_MAX_DURATION_MS, signal: options?.signal, name: 'generateEmbeddings' });",
  `    }, { maxDuration: options?.maxDurationMs ?? (() => {
        const raw = process.env.QMD_EMBED_MAX_DURATION_MS;
        if (raw === undefined || raw === "") return 3_600_000;
        const value = Number(raw);
        if (!Number.isInteger(value) || value < 60_000 || value > 7_200_000) {
            throw new Error("QMD_EMBED_MAX_DURATION_MS must be an integer between 60000 and 7200000 milliseconds");
        }
        return value;
    })(), signal: options?.signal, name: 'generateEmbeddings' });`,
  "embedding max duration",
);
const sdkTarget = "/opt/qmd/node_modules/@tobilu/qmd/dist/index.js";
let sdkSource = readFileSync(sdkTarget, "utf8");
sdkSource = replaceExactlyOnce(
  sdkSource,
  '            chunkStrategy: embedOpts?.chunkStrategy,\n            onProgress: embedOpts?.onProgress,',
  '            chunkStrategy: embedOpts?.chunkStrategy,\n            resumeIncomplete: embedOpts?.resumeIncomplete,\n            maxDurationMs: embedOpts?.maxDurationMs,\n            onProgress: embedOpts?.onProgress,',
  "embedding checkpoint options",
);
storeSource = replaceExactlyOnce(
  storeSource,
  'export async function generateEmbeddings(store, options) {',
  'export async function generateEmbeddings(store, options) {\n    options?.signal?.throwIfAborted();',
  "embedding pre-abort",
);
storeSource = replaceExactlyOnce(
  storeSource,
  '        const recordFailure = (chunk, reason) => {',
  '        const recordFailure = (chunk, reason) => {\n            if (options?.signal?.aborted) return;',
  "do not record explicit cancellation as model failure",
);
storeSource = replaceExactlyOnce(
  storeSource,
  '                for (const state of retryableChunks()) {',
  '                for (const state of retryableChunks()) {\n                    if (!session.isValid) break;',
  "retry cancellation",
);
storeSource = replaceExactlyOnce(
  storeSource,
  '            totalChunks += batchChunks.length;',
  '            if (!session.isValid) break;\n            totalChunks += batchChunks.length;',
  "stop before probing an invalidated batch",
);
storeSource = replaceExactlyOnce(
  storeSource,
  '                const firstResult = await session.embed(firstText, { model });',
  '                const firstResult = await session.embed(firstText, { model });\n                if (!session.isValid) break;',
  "stop after an invalidated dimension probe",
);
storeSource = replaceExactlyOnce(
  storeSource,
  '                for (let seq = 0; seq < chunks.length; seq++) {',
  `                if (!session.isValid) break;
                const completed = options?.resumeIncomplete
                    ? new Set(withLazyContentVectorMigration(db, () => db.prepare(
                        "SELECT seq FROM content_vectors WHERE hash = ? AND model = ? AND embed_fingerprint = ? AND total_chunks = ?"
                    ).all(doc.hash, model, fingerprint, chunks.length)).map(row => row.seq))
                    : null;
                for (let seq = 0; seq < chunks.length; seq++) {
                    if (completed?.has(seq)) continue;`,
  "checkpoint chunk reuse",
);
storeSource = replaceExactlyOnce(
  storeSource,
  '            const removedPartialChunks = removeIncompleteEmbeddings(db, expectedChunksByHash, model);',
  '            const removedPartialChunks = options?.resumeIncomplete && options?.signal?.aborted ? 0 : removeIncompleteEmbeddings(db, expectedChunksByHash, model);',
  "checkpoint retention on cancellation",
);
storeSource = replaceExactlyOnce(
  storeSource,
  '    const eligible = filter ? metadataEligibleRowsSql(filter) : undefined;\n    if (eligible)',
  `    const metadata = filter ? metadataEligibleRowsSql(filter) : undefined;
    const complete = "vr.hash IN (SELECT hash FROM content_vectors GROUP BY hash HAVING COUNT(*) = MAX(total_chunks) AND MIN(total_chunks) = MAX(total_chunks) AND COUNT(DISTINCT model) = 1 AND COUNT(DISTINCT embed_fingerprint) = 1 AND MIN(seq) = 0 AND MAX(seq) = MAX(total_chunks) - 1)";
    const eligible = metadata
        ? { sql: metadata.sql + " AND " + complete, params: metadata.params }
        : { sql: "FROM " + VEC_ROWS_TABLE + " vr WHERE " + complete, params: [] };
    if (eligible)`,
  "exclude incomplete checkpoint rows from native KNN",
);
writeFileSync(sdkTarget, sdkSource, "utf8");

const cliTarget = "/opt/qmd/node_modules/@tobilu/qmd/dist/cli/qmd.js";
let cliSource = readFileSync(cliTarget, "utf8");
if (!cliSource.includes('!entry.name.endsWith(".gguf") || !entry.name.includes(filename)')) {
  throw new Error("Missing native GGUF-only model-cache diagnostic filter");
}

console.log("Patched QMD HTTP behavior, query routing, document retrieval, embedding timeout, and doctor cache diagnostics.");

const llmTarget = "/opt/qmd/node_modules/@tobilu/qmd/dist/llm.js";
let llmSource = readFileSync(llmTarget, "utf8");
const nativeCancellationPatches = [
  [
    "    async ensureEmbedModel() {",
    "    async ensureEmbedModel(signal) {\n        signal?.throwIfAborted();"
  ],
  [
    "            const modelPath = await this.resolveModel(this.embedModelUri);\n            const model",
    "            signal?.throwIfAborted();\n            const modelPath = await this.resolveModel(this.embedModelUri);\n            signal?.throwIfAborted();\n            const model"
  ],
  [
    "    async ensureEmbedContexts() {",
    "    async ensureEmbedContexts(signal) {\n        signal?.throwIfAborted();"
  ],
  [
    "            const model = await this.ensureEmbedModel();\n            // Per-context",
    "            const model = await this.ensureEmbedModel(signal);\n            signal?.throwIfAborted();\n            // Per-context"
  ],
  [
    "            const threads = await this.threadsPerContext(n);\n            for (let i = 0; i < n; i++) {\n                try {\n                    this.embedContexts",
    "            const threads = await this.threadsPerContext(n);\n            for (let i = 0; i < n; i++) {\n                signal?.throwIfAborted();\n                try {\n                    this.embedContexts"
  ],
  [
    "            this.touchActivity();\n            return this.embedContexts;\n        })();",
    "            signal?.throwIfAborted();\n            this.touchActivity();\n            return this.embedContexts;\n        })();"
  ],
  [
    "    async ensureEmbedContext() {\n        const contexts = await this.ensureEmbedContexts();",
    "    async ensureEmbedContext(signal) {\n        const contexts = await this.ensureEmbedContexts(signal);"
  ],
  [
    "                const context = await this.ensureEmbedContext();",
    "                const context = await this.ensureEmbedContext(options.signal);\n                options.signal?.throwIfAborted();"
  ],
  [
    "                const embedding = await context.getEmbeddingFor(safeText);\n                return",
    "                options.signal?.throwIfAborted();\n                const embedding = await context.getEmbeddingFor(safeText);\n                return"
  ],
  [
    "                console.error(\"Embedding error:\", error);",
    "                if (!options.signal?.aborted)\n                    console.error(\"Embedding error:\", error);"
  ],
  [
    "            const contexts = await this.ensureEmbedContexts();",
    "            const contexts = await this.ensureEmbedContexts(options.signal);\n            options.signal?.throwIfAborted();"
  ],
  [
    "                    try {\n                        const { text: safeText, truncated, limit } = await this.truncateToContextSize(text);",
    "                    try {\n                        options.signal?.throwIfAborted();\n                        const { text: safeText, truncated, limit } = await this.truncateToContextSize(text);\n                        options.signal?.throwIfAborted();",
    2
  ],
  [
    "                        console.error(\"Embedding error for text:\", err);",
    "                        if (!options.signal?.aborted)\n                            console.error(\"Embedding error for text:\", err);",
    2
  ],
  [
    "            console.error(\"Batch embedding error:\", error);",
    "            if (!options.signal?.aborted)\n                console.error(\"Batch embedding error:\", error);"
  ],
  [
    "                options.signal.addEventListener(\"abort\", () => {\n                    this.abortController.abort(options.signal.reason);\n                }, { once: true });",
    "                const onAbort = () => this.abortController.abort(options.signal.reason);\n                options.signal.addEventListener(\"abort\", onAbort, { once: true });\n                this.detachExternalAbort = () => options.signal.removeEventListener(\"abort\", onAbort);"
  ],
  [
    "        this.released = true;\n        if (this.maxDurationTimer)",
    "        this.released = true;\n        this.detachExternalAbort?.();\n        this.detachExternalAbort = undefined;\n        if (this.maxDurationTimer)"
  ]
];
for (const [before, after, count = 1] of nativeCancellationPatches) {
  const matches = llmSource.split(before).length - 1;
  if (matches !== count) {
    throw new Error(`Expected ${count} native cancellation anchors, found ${matches}: ${before}`);
  }
  llmSource = llmSource.replaceAll(before, after);
}
writeFileSync(llmTarget, llmSource, "utf8");

for (const [before, after] of [
  [
    "        const tokens = await llm.tokenize(text);\n        if (tokens.length",
    "        let tokens;\n        try {\n            tokens = await llm.tokenize(text);\n        }\n        catch (error) {\n            if (signal?.aborted)\n                return;\n            throw error;\n        }\n        if (signal?.aborted)\n            return;\n        if (tokens.length"
  ],
  [
    "        await pushChunkWithinTokenLimit(chunk.text, chunk.pos);\n    }\n    return results;",
    "        await pushChunkWithinTokenLimit(chunk.text, chunk.pos);\n        if (signal?.aborted)\n            return [];\n    }\n    return signal?.aborted ? [] : results;"
  ]
]) {
  storeSource = replaceExactlyOnce(storeSource, before, after, "chunking cancellation");
}
writeFileSync(storeTarget, storeSource, "utf8");
