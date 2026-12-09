# @dsh-external/agy-context-compact-plugin

Stage 2 **Dual-Track Context Compaction Engine**, `PreInvocation` Handoff Injector, and **Hybrid BM25 + Technical Anchor Lossless Recall MCP Server** designed as the companion runtime plugin to [`@dsh-external/dsh-context-compact`](../dsh-context-compact).

## Architecture Overview

While `@dsh-external/dsh-context-compact` owns the append-only `.jsonl.zstd` event ledger, surface projection replacement, and image-placeholder recall primitives, `@dsh-external/agy-context-compact-plugin` layers a complete **Stage 2 Dual-Track Memory & Retrieval Architecture** on top:

```mermaid
flowchart TB
    Hook["PreInvocation Hook<br/>(hook-pre-invocation.mjs)<br/>O(delta) line-aligned scanner, 0 JSON.parse on prose"]
    Builder["Dual-Track Handoff Builder<br/>(handoff-builder.mjs + dual-track-renderer.mjs)<br/>1A Companion/Pin · 1B Hot Chapters · 1C Keyword Wall · 1D Stale-Active"]
    Adapter["Auto-Summary Adapter<br/>(auto-summary-adapter.mjs)<br/>Salience purification & 1-to-N virtual block splitting"]
    MCP["Eager MCP Server (context_compact & context_recall)<br/>(mcp-server.mjs + lexicon-index.mjs + vendor-tokenizer.mjs)"]
    Engine["Core Ledger & Zstd Engine<br/>(@dsh-external/dsh-context-compact)"]

    Hook -->|"CHECKPOINT DONE detected"| Builder
    Builder --> Adapter
    Builder -->|"Inject 4-Zone Handoff + Recent Verbatim Window"| Model["LLM Context Window"]
    Model -->|"context_compact(spans, era_spans, resolve_threads)"| MCP
    Model -->|"context_recall(@search | @kw | @turn | @span | @topics | @timeline | @archive)"| MCP
    MCP <--> Engine
    Builder <--> Engine
```

## Key Capabilities

- **Dual-Track Four-Zone Index (`1A` ~ `1D`)**:
  - **Zone `1A` (Companion & VIP Pin Vault)**: Preserves pinned invariants and relational/companion notes (`pinned: true` locked in a dedicated 20 KB vault; supports async `era_spans` with `kind: "companion"`).
  - **Zone `1B` (Hot Engineering Chapters & Single-Thread Superseding)**: Tracks active workstreams (`thread` + `lifecycle: active | done | parked | dropped`); newer chapters on the same `thread` supersede older `1B` entries automatically.
  - **Zone `1C` (Keyword Memory Wall)**: Pure-memory structured keyword & cross-cluster link wall (`keywords` with `✅`/`❌`/`📌` polarity + `links` `↔` cluster edges), queryable in O(1) via `@kw:<term>`.
  - **Zone `1D` (Stale-Active Reminder Strip & `resolve_threads`)**: Surfaces `active` workstreams idle `>= 60` turns and clears them cleanly via `resolve_threads` without rewriting historical summaries.
- **Async `era_spans` Meta-Compaction**: Non-destructively merges older contiguous `origin:main` chapters outside the dual protected window (`<= 600` turns & `<= 100 KB / 75 Kc`) without deleting underlying L0 archives or spans.
- **Hybrid Turn-Level `@search` & Pure-Memory `@kw`**: Combines CJK/ASCII mixed technical tokenization (`vendor-tokenizer.mjs`), BM25 ranking, technical anchor boosts (paths, symbols, ports, error codes), and latest-write co-retrieval (`[★ LATEST_WRITE]`).
- **Live `<thought>` Rescue & `180k` Cut Window**: `context_compact({ spans: [{ turns: "auto", ... }] })` rescues active-turn decisions, falsified branches, and file:line anchors right before window rollover.
- **Zero-Dependency Fail-Closed Isolation**: Ships with a self-contained `scripts/runtime-common.mjs` fallback bridge (no external database required) enforcing fail-closed domain isolation on corrupt or restricted session states.

## Package Layout

| Path | Responsibility |
| :--- | :--- |
| `plugin.json` / `hooks.json` / `mcp_config.json` | Antigravity plugin manifest, `PreInvocation` hook wiring, and Eager MCP server registration |
| `rules/AGENTS.md` | Agent usage rules for `context_recall` routing and `context_compact` dual-track indexing |
| `scripts/hook-pre-invocation.mjs` | Hot-path line-aligned transcript delta scanner with crash-rollback (`pendingVerify`) |
| `scripts/handoff-builder.mjs` | 4-section handoff assembler, Zstd archive loader, and credential redaction |
| `scripts/dual-track-renderer.mjs` | Stage 2 four-zone (`1A~1D`) water-filling renderer & `era_spans` layout |
| `scripts/auto-summary-adapter.mjs` | Salience extraction, noise/banter filtering, and `origin:auto` digestion |
| `scripts/lexicon-index.mjs` | `1C` keyword memory wall, cold lexicon indexing, and `@kw` lookup engine |
| `scripts/vendor-tokenizer.mjs` | Mixed CJK/ASCII technical tokenizer for BM25 + anchor `@search` |
| `scripts/mcp-server.mjs` | JSON-RPC MCP server exposing `context_compact` and `context_recall` |
| `scripts/runtime-common.mjs` | Self-contained domain isolation & JSON-backed L2 snapshot fallback |
| `scripts/sidecar-enrich-worker.mjs` | Detached background enrichment worker (strictly opt-in via config) |

## Verification

```bash
# Syntax check all plugin modules
npm --prefix packages/agy-context-compact-plugin run check

# Run full offline synthetic test suite (uses os.tmpdir(), zero external keys or services)
npm --prefix packages/agy-context-compact-plugin test
```

## License

MIT © mikonnyan
