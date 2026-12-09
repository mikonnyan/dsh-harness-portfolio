# @dsh-external/dsh-context-compact

Event-stream surgical context compaction (`context_compact`), v5 topic & time indexing, image-placeholder Zstd recall (`context_recall`), and standalone CLI penetration (`bin/recall-cli.mjs`) for **DeepSeek Harness (DSH)**.

Companion plugin for Antigravity Stage 2 dual-track (`1A~1D`) handoff & hybrid `@search`/`@kw` MCP retrieval: [`@dsh-external/agy-context-compact-plugin`](../agy-context-compact-plugin).

## Overview

Traditional LLM agent context management relies on destructive "rolling summaries" that summarize the entire conversation when the context window fills up—erasing exact file paths, line numbers, symbol names, and error codes that a coding agent needs moments later.

`@dsh-external/dsh-context-compact` exploits DSH's separation between the **immutable append-only event log (`session.events` / `.jsonl.zstd`)** and the **active prompt projection (`session.surface.nodes`)**. It equips the agent with two surgical tools plus a 13-module core library:

1. **`context_compact`**: Dual-granularity surgical replacement on `session.surface.nodes`:
   - **Single tool-result pruning (`results: [{ callId, summary }]`)**: Replaces individual bulky `tool/result` nodes with a concise engineering conclusion and a `[recall: @call:<callId>]` anchor via `compaction/prune` + `tool/result (surfaceOp: replace)`.
   - **Multi-turn contiguous span checkpointing (`spans: [{ from, to, summary }]`)**: Condenses closed historical turns (`turn:N`, `turnsBack:N`, or `<callId>`) into a single checkpoint message with a `[recall: @span:S<min>-<max>]` anchor via atomic 4-event commits (`compaction/start` → `compaction/summary` → `user/message (surfaceOp: replace)` → `compaction/end`).
2. **`context_recall`**: Read-only, concurrency-safe (`isConcurrencySafe: () => true`) lossless retrieval from the underlying event log and multi-frame `.jsonl.zstd` archives:
   - Recursively expands `sourceEventSeqs` provenance DAGs down to original `surfaceOp === 'append'` leaf events—even across multiple nested compactions.
   - Supports `@call:`, `@span:`, `@turn:`, `@topics`, `@topic:<slug>`, `@timeline`, `@archive:`, regex/substring filtering (`query` + `context_lines`), and 120-line paginated slicing (`line_range`).
   - Resolves sharded SHA-256 image attachments into concise summary-bound placeholders (`lib/image-placeholder.js`) without bloating prompts with raw base64 payloads.

---

## Core Modules (`lib/` + `bin/`)

| Module | Responsibility |
| :--- | :--- |
| `lib/index.js` | Surgical compaction planner/committer, staged queue, soft/hard watermarks, native auto-compaction takeover, Tier-1/Tier-2 credential redaction |
| `lib/auto-engine.js` | Automatic compaction scheduler, PMW (prefix-mutation window) coordination & cold-start guards |
| `lib/coalesce.js` | Multi-checkpoint summary coalescing with 100% recall-tag parity and idempotence |
| `lib/salience.js` | User correction/negation extraction, system-noise stripping, and auto-span digesting |
| `lib/topics.js` & `lib/topic-index.js` | Deterministic topic taxonomy, alias expansion, and read-only sidecar backfill lookup |
| `lib/time-index.js` & `lib/archive-scan.js` | Turn timestamp indexing (`@timeline`) and cross-session archive scanning (`@archive`) |
| `lib/parent-recall.js` | Multi-hop read-only parent/ancestor checkpoint penetration for delegated worker sessions |
| `lib/recall-budget.js` | Per-session recall loop guard, token estimation, and breadcrumb digests |
| `lib/image-placeholder.js` | Sharded object-store image placeholder formatter and turn summary binder |
| `lib/sidecar-enrichment.js` | Strictly opt-in asynchronous LLM sidecar enrichment (configured via env/config, default disabled & zero hardcoded endpoints) |
| `lib/token-meter-guard.js` | Pre-step token meter resilience and orphan-message tolerance |
| `bin/recall-cli.mjs` | Read-only CLI entrypoint for delegated workers to query checkpoints and topics |

---

## Key Safety Invariants

- **Staged-by-Default Execution**: Mid-turn compactions are staged per session and flushed on `agent/turn-stopping` (or immediately when occupancy `> 70%` or `conclude_turn: true`).
- **`conclude_turn` Eligibility Guard**: Only concludes a turn when the open step contains non-empty user-visible text and no sibling tool calls.
- **Tool-Pairing Balance & Cold-Start Merge Gate**: Enforces `toolPairingBalancedBefore` / `toolPairingBalancedAfter` on every span cut and requires a cold-start prefix window (`idleMs >= 300000` or open PMW) before rewriting existing summary checkpoints (`mergeSummaries: true`).
- **Domain Exemption & Structural Redaction**: Supports three-state isolated-domain exemption (`active-exempt` / `offline-rp-safe` / `none`) and idempotent Tier-1 credential/PII redaction (`sanitizeSensitiveSummaryText`).
- **Zero-Config Sidecar Enrichment**: `sidecarLlmEnrichment` is disabled by default (`enabled: false`), defaults endpoint configuration to `DSH_SIDECAR_LOCAL_ENDPOINT` / `DSH_SIDECAR_REMOTE_ENDPOINT` (empty when unset), and fails closed if sensitive markers are detected without explicit opt-in.

---

## Verification & Testing

```bash
# Syntax check all 13 library modules + recall CLI
npm --prefix packages/dsh-context-compact run check

# Run offline synthetic unit & integration suite (os.tmpdir() fixtures, zero API keys)
npm --prefix packages/dsh-context-compact test
```

Host integration tests automatically detect a local `@deepseek-ai/dsh` installation via `DSH_ROOT` (or global npm prefix) and skip gracefully in pure offline environments while all synthetic unit suites execute unconditionally.

## License

BSD-3-Clause © mikonnyan
