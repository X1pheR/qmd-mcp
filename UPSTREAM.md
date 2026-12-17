# Upstream QMD

QMD MCP is a maintained integration layer around the upstream `@tobilu/qmd` package. It does not vendor or mirror the complete QMD source repository.

## Current upstream baseline

- Package: `@tobilu/qmd`
- Version: `2.9.0`
- Upstream project: `tobi/qmd`
- Upstream release: `v2.9.0`

The exact npm dependency graph is locked in `package-lock.json`.

## Maintained patch set

`patch-qmd-bind.mjs` applies exact-match patches during image build. Each patch must match exactly once or the build fails.

The current patch set provides:

1. configurable HTTP bind host for the upstream MCP HTTP listener;
2. bind-host-aware startup logging;
3. richer health output with QMD document and embedding state;
4. export of the upstream MCP server factory so the wrapper can extend one unified tool surface;
5. a routine `query` tool with reranking disabled;
6. a separate bounded `query_reranked` tool;
7. internal-text defaults for `get` and `multi_get`, with a two-part explicit user-approval gate for resource exposure (`exposeToUser` plus `confirmUserApprovedExposure`);
8. configurable embedding maximum duration with an aligned 60-minute default;
9. filtering of model-cache `.etag` sidecars from doctor diagnostics;
10. optional embedding AbortSignal forwarding and cooperative guards around setup, preparation, retries and sequential/parallel native calls.

`admin-server.mjs` wires the HTTP/session layer, shared `maintenance-jobs.mjs` lifecycle, update-only refresh and opt-in `embedding-scheduler.mjs`. The scheduler enforces one shared cooperative deadline through the pinned SDK and native loops; already-started evaluations are awaited and incomplete vectors remain eligible. For QMD 2.9, `patch-qmd-bind.mjs` owns the retained exact-match checkpoint and cancellation deltas on top of the native embedding implementation. Behavioral tests execute the patched upstream functions with fake native contexts; they do not measure real model latency or memory.

## Update process

Dependabot proposes npm dependency updates. For a QMD update:

1. review the upstream changelog and relevant MCP/store changes;
2. update `@tobilu/qmd` and the lock file;
3. build the image;
4. inspect any exact-patch failure instead of weakening the patch guard;
5. remove patches that upstream has made obsolete rather than carrying them indefinitely;
6. run functional MCP, index-update and embedding acceptance before release.

A passing dependency-resolution step alone is not sufficient for a QMD upgrade.

## Upstreaming

Generic fixes that belong in QMD itself should be proposed upstream when practical. QMD MCP should retain only behavior that is intentionally part of this product boundary or compatibility patches needed until an accepted upstream release contains the fix.

## Machine-readable maintained patch register

This register describes the current downstream source locked to @tobilu/qmd 2.9.0. The previously accepted 2.5.3 release remains historical. The mapped local commits are in current main; official upstream issue/PR states were checked on 2026-12-12. The separate product-owned verification and exact official artifact adoption gates still apply.

<!-- SDLC-UPSTREAM-REGISTER:1 -->
```json
{
  "schema_version": 1,
  "upstream": "tobi/qmd",
  "baseline": "v2.9.0 (locked @tobilu/qmd package)",
  "patches": [
    {
      "id": "QM-P02",
      "kind": "upstream",
      "scope": "Routine query without reranking, bounded query_reranked and unified query tool surface",
      "local_commits": [
        "45efce0",
        "0e9f4d7"
      ],
      "checked_on": "2026-12-12",
      "issue": "https://github.com/tobi/qmd/issues/1066",
      "pr": "https://github.com/tobi/qmd/pull/1067",
      "pr_state": "draft",
      "pr_head_sha": "c6244b7d86443c169da9d32416a34333c64d5383"
    },
    {
      "id": "QM-P03",
      "kind": "upstream",
      "scope": "Explicit user-approval requirement for resource exposure",
      "local_commits": [
        "ad5a596"
      ],
      "checked_on": "2026-12-12",
      "issue": "https://github.com/tobi/qmd/issues/959",
      "pr": "https://github.com/tobi/qmd/pull/1055",
      "pr_state": "draft",
      "pr_head_sha": "84c0f038b67665ec2d306fc990bf94bf2d934bbb"
    },
    {
      "id": "QM-P04",
      "kind": "upstream",
      "scope": "Configured source-relative-path handoff metadata with canonical stored spelling and root containment; obsolete reverse-lookup cache removed",
      "local_commits": [
        "45efce0",
        "5770753"
      ],
      "checked_on": "2026-12-12",
      "issue": "https://github.com/tobi/qmd/issues/1068",
      "pr": "https://github.com/tobi/qmd/pull/1069",
      "pr_state": "draft",
      "pr_head_sha": "93d36b1a6d99a271f0c0a3606852cd4f53493c72"
    },
    {
      "id": "QM-P05",
      "kind": "upstream",
      "scope": "Retained incomplete-vector checkpoint/resume behavior, requiring partition-aware upstream completeness and migration compatibility",
      "local_commits": [
        "e44b2f4",
        "d31e67e",
        "d5272ef"
      ],
      "checked_on": "2026-12-12",
      "issue": "https://github.com/tobi/qmd/issues/1064",
      "pr": "https://github.com/tobi/qmd/pull/1065",
      "pr_state": "draft",
      "pr_head_sha": "f1aa98e795dbea82c78e06bbf1dc7ad215fa404c"
    },
    {
      "id": "QM-P06",
      "kind": "upstream",
      "scope": "Serialized optional maintenance and embedding scheduler with bounded recovery",
      "local_commits": [
        "b979fe7",
        "84f7c0c",
        "12e93c5"
      ],
      "checked_on": "2026-12-12",
      "issue": "https://github.com/tobi/qmd/issues/1070",
      "pr": "https://github.com/tobi/qmd/pull/1071",
      "pr_state": "draft",
      "pr_head_sha": "a214cd0cb43c535861a9b9cbfdf14ad907a86344"
    },
    {
      "id": "QM-P08",
      "kind": "distribution",
      "scope": "Temporary ARM64-compatible QMD MCP image version and source packaging/publication of tracked unreleased upstream fixes",
      "local_commits": [
        "23f6d84",
        "b81ed59"
      ],
      "checked_on": "2026-12-12",
      "temporary": true,
      "depends_on": [
        "QM-P02",
        "QM-P03",
        "QM-P04",
        "QM-P05",
        "QM-P06",
        "QM-P09",
        "QM-P10",
        "QM-P12"
      ],
      "exit_when": "All linked upstream patches are present in an immutable suitable official artifact; verified native Node/Bun and MCP behavior plus image, consumer and rollback parity allow retiring the own image/tag/build workflow."
    },
    {
      "id": "QM-P09",
      "kind": "upstream",
      "scope": "Export upstream createMcpServer factory for integrated MCP wrapper extensions",
      "local_commits": [
        "45efce0"
      ],
      "checked_on": "2026-12-12",
      "issue": "https://github.com/tobi/qmd/issues/1056",
      "pr": "https://github.com/tobi/qmd/pull/1057",
      "pr_state": "draft",
      "pr_head_sha": "ee2891cf5e0d29d412a8abecfe2f393384e0c048"
    },
    {
      "id": "QM-P10",
      "kind": "upstream",
      "scope": "HTTP /health includes document and pending-embedding status counters",
      "local_commits": [
        "45efce0"
      ],
      "checked_on": "2026-12-12",
      "issue": "https://github.com/tobi/qmd/issues/1058",
      "pr": "https://github.com/tobi/qmd/pull/1059",
      "pr_state": "draft",
      "pr_head_sha": "896c2bf19b0998f2c4ef1e7a060aab4da9958f56"
    },
    {
      "id": "QM-P12",
      "kind": "upstream",
      "scope": "SDK AbortSignal forwarding, caller-local native evaluation admission, cooperative batch cancellation and listener cleanup",
      "local_commits": [
        "e44b2f4",
        "d31e67e",
        "d5272ef"
      ],
      "checked_on": "2026-12-12",
      "issue": "https://github.com/tobi/qmd/issues/1061",
      "pr": "https://github.com/tobi/qmd/pull/1063",
      "pr_state": "draft",
      "pr_head_sha": "a492f0c3ae360d447c21b858f0bf664652794963"
    }
  ]
}
```

### 2026-12-12 retained-source revalidation

All eight linked upstream issues remain open; their linked PRs are open drafts on upstream main with the exact heads above. All registered local commits are ancestors of the accepted v0.3.2 source; the package remains locked to 2.5.3. This is lifecycle and retained-source revalidation, not acceptance of current upstream PR code or a newer engine release. The separate QMD upgrade and upstream convergence work remains open; do not merge the earlier mixed register/2.8.3 candidate. Wrapper-only 0.3.2 attempt diagnostics do not modify an upstream package patch or dependency graph. Retain the temporary distribution while the current upstream patch dependencies are unresolved.

### 2026-12-17 QMD 2.9 compatibility

The merged #70 source (85bb810f) ports the retained integration to QMD 2.9.0. All eight linked PRs were reobserved open and draft on Dec 17 at unchanged registered heads. Prior issue-state checks remain dated Dec 12; no new maintainer acceptance is claimed. Exact hosted AMD64 acceptance passed 78 tests and MCP/index/query smoke tests. Native ARM64 artifact and production index compatibility remain release/rollout gates. The temporary distribution remains necessary; no upstream patch is claimed merged or retired.
