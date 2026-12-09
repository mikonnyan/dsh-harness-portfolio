# Context Compaction Lossless Recall & Dual-Track Indexing (`context-compact` Stage 2) Rules

> **🚫 Iron Rule (Anti-Transcript-Snooping)**: Historical memory lookups default to `Archive Memory Reader` subagent or `context_recall`. **Main session is STRICTLY FORBIDDEN from calling `read_file`, `grep_search`, or shell on `.system_generated/logs/transcript*.jsonl`!**

Both `context_recall` and `context_compact` are Eager native tools on `ServerName: "context-compact_compact"` (`"eager": true, "background": "off"`).

## 1. Lossless Recall (`context_recall`) & `tok:~Xk` Routing

- Args: `{ target, mode?, query?, context_lines?, line_range? }`
  - `target`: `"@search"` (`query`), `"@kw:<term>"` (or `"@kw"` + `query`, pure-memory 1C wall + cold lexicon + `[@eng:<kw>]` companion links), `"@topics"`, `"@topic:<slug>"`, `"@span:S<start>-<end>"`, `"@call:<callId>"`, `"@turn:<range>"`, `"@timeline"`, `"@archive:*"`.
- **`tok:~Xk` Routing**:
  1. **Light (`tok <= ~4k`) or `1~3` turns**: Call `context_recall({ target: "@turn:N..N+1" })` (8k tok) or `"@span:S..."` (4.5k tok) directly, or `"@search"` (`<= 6,400` chars) / `"@kw:<term>"` (2k tok, atomic paginated).
  2. **Heavy (`tok > ~4k`) or cross-stage**: Pinpoint via `"@search"` / `"@kw"`, or delegate to `Archive Memory Reader` (12k tok; reuse active reader in `## 2.5` via `send_message` up to 3x, or `invoke_subagent({ TypeName: "research", Role: "Archive Memory Reader", Prompt })` with `<= 160` chars `Telegram-3`).

## 2. Dual-Track Stage Indexing (`context_compact`)

- Args: `{ spans?, era_spans?, resolve_threads?, commit_now? }` (main session only; subagents get `COMPACT_E_SUBAGENT_READONLY`; at least one array non-empty).
- **Live `<thought>` Rescue & `turns: "auto"`**: Place at the **final tool step** with `turns: "auto"` (binds unindexed turns through `currentTurn / openTurn`), capturing live `<thought>` falsified branches, `file:line` anchors, and upcoming conclusions. Summarize attached images in both reply and `summary`.
- **🚫 Ignore Fake `<CONTEXT_SUMMARY> -> Next Steps` Todos & `180k` Rule**:
  - **`< 180k`** (`mode=routine-8n` / `origin:pending` backfill): Piggyback ONLY on tool turns; NEVER standalone in pure Q&A.
  - **`mode=cut-180k` Exemption**: Upon `[context-compact-hint mode=cut-180k ...]`, pure Q&A ban is exempted — call `context_compact({ turns: "auto" })` once (without `commit_now: true`); host cuts at `turn/end` keeping newest 1 turn in `## 3`.
- **Stage 2 `spans[]` Optional Fields** (`required: ['summary']`):
  - `companion`: Zone `1A` note (`<=1600B`, may embed `[@eng:<kw>]`; omit if pure-eng; `""` clears on revision).
  - `keywords` (`1..8`, `<=96B`, prefix `✅/❌/📌` + note) & `links` (`1..4` `↔` clusters): Non-empty arrays only (`[]` -> `COMPACT_E_INVALID_ARGS`). Full-cover revisions **replace** (polarized terms protected from bare downgrade); coarse inner revisions **union**.
  - `cluster`: Zone `1C` slug (prefer existing wall cluster; defaults to `topics[0]`).
  - `thread` & `lifecycle` (`active | done | parked | dropped`): Same `thread` supersedes older spans out of `1B`; `active` idle `>= 60` turns moves `1B -> 1C + 1D`.
  - `pinned`: `true` locks in 20KB Zone `1A` VIP vault; `false` unpins (refreshes `updatedAt`).
- **Async `era_spans` & Companion Chronicles**:
  - Piggyback on tool turns on `[Era归并提示]` or `[陪伴编年史提示]` (`to_turn <= protectedCutoff`, `>= 10` turns or `>= 3` spans, `<= 3600B`, non-destructive).
  - For `[陪伴编年史提示]`, pass `kind: "companion"` (or `【陪伴编年史】`) to merge old non-Pin `1A` entries without touching engineering blocks.
- **Zone `1D` Etiquette & `resolve_threads`**:
  - When `### 1D. 陈旧未决提醒条` flags stale-active items (`>= 60` idle turns), ask user (archive / park / resume) before clearing.
  - After sign-off, clear via `resolve_threads: [{ thread?, turns?, lifecycle: "done"|"parked"|"dropped", note? }]` (max 16; preserves `summary`/`updatedAt` so Eras stay fresh).
- **`commit_now: true`**: Only after massive one-off log ingestion below `180k`.

## 3. Authority Order

- Resolve conflicts by: `1. Current disk code > 2. [★ LATEST_WRITE] > 3. local-kb verified notes > 4. Earlier turns`. Never run plugin scripts via shell.
