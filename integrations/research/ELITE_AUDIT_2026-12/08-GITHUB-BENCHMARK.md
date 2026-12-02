# Elite Audit 08 — GitHub Benchmark: What Top Open-Source Agent Repos Do

**Snapshot date:** December 2026. Star counts are approximate, from GitHub repo pages as returned during research (late 2026). Treat ±5% as normal drift.

---

## 1. All-Hands-AI/OpenHands (formerly OpenDevin)

- **Repo:** https://github.com/All-Hands-AI/OpenHands
- **Stars:** ~94,500 (was ~64k in Sep 2026 per nrb.bg; still the fastest-growing agent repo)
- **License:** MIT

**Architecture (one paragraph).** OpenHands is a full agent platform, not a CLI wrapper: an event-sourced conversation core (all actions/observations are immutable events in an append-only log; `ConversationState` is the single source of truth), a pluggable agent abstraction (community-contributed agents), an action-observation runtime where `run()` actions execute inside a sandboxed Docker container and return observations, plus a REST/WebSocket app-server layer that can front many UIs (web UI, CLI, VNC/VS Code, API). The 2025 "V1" redesign produced the OpenHands Software Agent SDK — a composable foundation for production agents with lifecycle control, model-agnostic multi-LLM routing, and built-in security analysis (arxiv.org/abs/2511.03690).

**Distinctive engineering patterns:**
1. **Real sandboxed execution as a first-class component** — every agent action runs in a Docker sandbox (`openhands/runtime/`, client-server architecture); security analyzers assign risk levels (low/medium/high/unknown) and gate actions behind user approval (`openhands/app_server/sandbox/`, DeepWiki security framework docs).
2. **Event sourcing / time-travel state** — every event is immutable and serializable; `CondensationRequest`/`CondensationSummaryEvent` provide context compaction; history can be forked and replayed (arxiv 2511.03690, Table 1).
3. **Evals built into the platform** — SWE-bench harness support; reported ~71.8% SWE-bench Verified for its CodeAct harness (nrb.bg, Dec 2026); published paper arxiv.org/abs/2407.16741.

---

## 2. Aider (Aider-AI/aider)

- **Repo:** https://github.com/Aider-AI/aider
- **Stars:** ~50,000
- **License:** Apache-2.0

**Architecture.** A terminal AI pair-programmer that maps your repo, feeds the model a ranked "repo map" plus conversation history, asks the LLM for edits in a model-specific format, applies them to the working tree, runs lint/test/git checks, and commits. No sandbox — it edits your real repo directly and leans on git for safety (`/undo`, `/diff`, automatic commits).

**Distinctive patterns:**
1. **Repo map via graph ranking (PageRank)** — builds a map of every file's key symbols/signatures, then selects the subset that fits the token budget by running a graph-ranking algorithm over a dependency graph of files (`aider/repomap.py`, `aider/website/docs/repomap.md`). This is the single most-copied idea in the industry.
2. **Per-model edit formats** — `whole`, `diff` (SEARCH/REPLACE fenced blocks), `diff-fenced`, `udiff`, `editblock`; the scaffold auto-selects the optimal format per model and can auto-repair malformed patches (`aider/website/docs/more/edit-formats.md`).
3. **Git as the state/recovery layer** — every edit is committed automatically; `/undo` restores files and chat history; the agent is instructed to make clean, minimal commits. Lint/test loops verify edits before commit.

**Evals:** no formal benchmark harness; quality is validated through its own SWE-bench runs and polyglot benchmarks reported in docs/releases.

---

## 3. SWE-agent (princeton-nlp/SWE-agent)

- **Repo:** https://github.com/princeton-nlp/SWE-agent (new org: https://github.com/swe-agent)
- **Stars:** ~18,000 (repo is in maintenance mode — maintainers now push **mini-SWE-agent**, which matches SWE-agent performance at ~100 lines of core code)
- **License:** MIT

**Architecture.** SWE-agent is the canonical "Agent-Computer Interface" (ACI) research project: an LM interacts with a containerized repo through a deliberately designed tool set and output format, one action per turn. The ACI paper (arXiv:2405.15793) showed interface design alone swings SWE-bench scores by large margins — a bare LM with `bash` does far worse than SWE-agent's tuned commands.

**Distinctive patterns:**
1. **ACI design as a science** — special-built file viewer (100-line windows, scroll/search commands), concise file-search tool that lists only matching files (not match context — "too confusing"), linter that rejects syntactically-invalid edits before they land, empty-output normalization message (`docs/background/aci.md`).
2. **Trajectory-level evaluation** — logs complete action/observation trajectories; the paper analyzes *why* agents fail (context loss, interface friction), not just resolve rates.
3. **mini-SWE-agent** — the team's own distillation: ~100-line bash-agent that matches the full system, proving most of the value is the ACI loop, not framework complexity.

**Evals:** SWE-bench (original), SWE-bench Verified; trajectory analysis is a first-class research artifact.

---

## 4. Cline / Roo Code (cline/cline, RooCodeInc/Roo-Code)

- **Repo:** https://github.com/cline/cline · https://github.com/RooCodeInc/Roo-Code
- **Stars:** Cline ~58k; Roo Code ~45k (Roo was a Cline fork adding "modes"; per secondary sources its docs were archived May 2026 — verify)
- **License:** Apache-2.0 (both)

**Architecture.** VS Code extension agents implementing the full agentic loop in-editor: plan mode → act mode → tool calls (file edit with diff review, terminal exec, browser use, MCP tools) → checkpoints (shadow-git snapshot per turn) → human-in-the-loop approvals. Roo Code added named modes (architect/code/debug/review) with per-mode tool whitelists and system prompts.

**Distinctive patterns:**
1. **Plan/Act mode separation with per-mode tool gating** — read-only planning agent vs. full-access acting agent; modes restrict which tools and which prompts are active.
2. **Checkpoint/rollback UX** — every turn snapshots workspace state so any agent action can be reverted; every file edit shows a human-reviewable diff before application.
3. **MCP-native tool surface** — tools come from MCP servers; the extension is effectively a thin, well-designed agent loop around MCP + VS Code APIs.

---

## 5. Architecturally distinct alternatives

### 5a. anomalyco/opencode (formerly sst/opencode) — terminal agent, client/server
- **Stars:** ~230k (one of the largest agent repos; verify — search snapshot reported 230k, plausible for late 2026)
- **License:** MIT
- Server/client TUI architecture (`opencode serve` + clients), built-in **build** (full access) and **plan** (read-only) agents switchable with Tab, `@general` subagent for complex searches, first-class **ACP** support (`opencode acp` makes it an agent inside Zed/JetBrains). Distinctive: session/permission model, provider-agnostic, huge community plugin ecosystem.

### 5b. aaif-goose/goose (formerly block/goose) — MCP-native, now Linux Foundation
- **Stars:** ~57k · **License:** Apache-2.0
- Now part of the Agentic AI Foundation (Linux Foundation). Distinctive: **MCP is the entire tool model** (70+ extensions); the 2026 refactor extracted **oi-kit** — reusable Rust components (state machine, operations, providers, context management) — with Goose as a reference agent usable over ACP. Distinctive pattern: *agent as composable state machine* with persisted conversation state for resume.

### 5c. Letta (letta-ai/letta → letta-code) — MemGPT lineage
- **Stars:** ~25k (letta) + ~3.7k (letta-code, current dev) · **License:** Apache-2.0
- Covered in §6, but architecturally distinct: a **stateful agent harness** where the agent itself edits its own memory blocks (core memory in-prompt, archival memory on a git-backed filesystem, recall memory via search). Letta V1 server is retired to an archive branch; development moved to `letta-code`.

---

## 6. Memory architectures

### mem0ai/mem0
- **Stars:** ~70k · **License:** Apache-2.0
- **Architecture:** a "memory layer" you call (`add()` after a turn, `search()` before the model call). Extracts facts per user/session/agent; hybrid retrieval (semantic + BM25 + entity linking, multi-signal fusion).
- **April 2026 algorithm:** single-pass ADD-only extraction (one LLM call, no UPDATE/DELETE — memories accumulate), agent-generated facts stored as first-class, entity linking, temporal reasoning. Reported LoCoMo 92.5 / LongMemEval 94.4 — **but the README explicitly states scores are from the managed platform with "proprietary optimizations not available in the open-source SDK"**; OSS users should expect directionally similar, not identical, numbers. Flag: partially unverifiable for OSS.
- Evidence: https://github.com/mem0ai/mem0

### letta-ai/letta (MemGPT)
- **Stars:** ~25k · **License:** Apache-2.0
- **Architecture:** OS-inspired **memory paging** — core memory (always in context, agent-editable blocks), recall memory (full conversation history searchable), archival memory (vector store). The agent uses its own tools (`memory_insert`, `memory_replace`, `archival_memory_search`) to manage its memory — memory management is a learned behavior, not a pipeline. Git-backed memory filesystem in current Letta Code.
- Evidence: https://dawnloop.ai/blog/mem0-vs-zep-vs-letta ; https://aiagentmemory.org/articles/open-source-memory-systems-compared/

---

## 7. What "good evals" look like (SWE-bench, Terminal-Bench, OSWorld)

- **SWE-bench / SWE-bench Verified:** real GitHub issues + full repo + Docker env + fail-to-pass/pass-to-pass tests; Verified = 500 human-filtered tasks (OpenAI audit found ≥59.4% of the hardest 27.6% had flawed tests — verifier quality is the ceiling). De facto standard; https://arxiv.org/abs/2310.06770 lineage.
- **Terminal-Bench 2.0:** 89 hand-verified containerized terminal tasks with reference solutions, tests, time limits (arxiv.org/html/2601.11868, tbench.ai). Distinctive: tasks require long chains of interdependent shell actions; v4.1 regraded 11,550 saved trials with fixed verifiers — shows eval infra must version verifiers.
- **OSWorld:** agents operate a real desktop via screenshots + mouse/keyboard across 369 tasks; OSWorld 2.0 adds 108 long workflows (~1hr, hundreds of steps, ~27 checkpoints for partial credit). Tests GUI-grounded, non-coding agents.
- **Meta-lesson (2026 arXiv 2611.13541):** benchmarks are saturating on task count — the frontier need is *harder verifiers* (quantitative objectives like SWE-fficiency), not more tasks.
- **Trajectory metrics** (Ragas tool-call F1/accuracy, order-sensitive vs. order-insensitive) are cheap but easily over-trusted — correct outcome via unanticipated path scores wrong.

---

## Cross-cut synthesis — patterns separating top-tier agent repos

1. **Sandboxed, replayable execution** — OpenHands Docker runtime; SWE-agent containers; Terminal-Bench harnesses. The agent's blast radius is a container, not your machine.
2. **Context engineering as infrastructure** — aider's PageRank repo map; SWE-agent's 100-line file viewer; OpenHands event-sourced condensation. Context selection is *algorithmic*, not "dump the repo".
3. **ACI/loop design is the product** — SWE-agent's paper proves interface design swings scores more than model choice; mini-SWE-agent (~100 lines) matches the full system.
4. **Human-in-the-loop with real UX** — Cline diff-review + checkpoints; OpenHands security analyzers gating risky actions; opencode plan/build agent split.
5. **Protocol interop** — ACP registry (agentclientprotocol.com) now lists 50+ agents (OpenHands, OpenCode, Goose, Gemini CLI, Codex, Claude via adapter); MCP for tools; Goose's oi-kit as composable Rust substrate.
6. **Eval-first credibility** — every top repo publishes SWE-bench/GAIA numbers with reproducible harnesses; trajectory logging is standard.
7. **Memory as a managed subsystem** — mem0's extracted-fact layer vs. Letta's agent-edited memory blocks: two proven, very different designs; neither is "just RAG".

---

## Checklist: What a .01% agent system has that most lack

Each item traceable to a source repo/pattern:

1. **Docker/remote sandbox runtime for all agent actions** — OpenHands runtime; SWE-agent containers.
2. **Event-sourced action/observation log** (immutable, serializable, forkable) — OpenHands V1 SDK.
3. **Context compaction/condensation as a first-class event** — OpenHands `CondensationRequest`.
4. **Repo map with graph-ranked token-budget selection** — aider `repomap.py`.
5. **Per-model edit-format strategy with auto-repair** — aider edit formats.
6. **ACI discipline: bounded file views, concise search output, lint-gated edits** — SWE-agent `aci.md`.
7. **Trajectory logging + failure analysis, not just resolve rate** — SWE-agent paper.
8. **Plan/act agent split (read-only planner, gated executor)** — opencode, Cline, Roo modes.
9. **Per-action risk classification + approval gates** — OpenHands security analyzers; opencode permissions.
10. **Checkpoint/rollback per turn (shadow VCS)** — Cline.
11. **Diff-review UX before applying edits** — Cline/aider `/diff`.
12. **ACP support to run inside Zed/JetBrains** — opencode, goose, OpenHands (registry).
13. **MCP-native tool layer** — goose, Cline, Roo.
14. **Subagent delegation for search/multistep tasks** — opencode `@general`.
15. **Evals on real benchmarks with versioned verifiers** — SWE-bench Verified, Terminal-Bench 2.0.
16. **Partial-credit / long-horizon evals** — OSWorld 2.0 checkpoints; Terminal-Bench time limits.
17. **Agent memory with extraction + entity linking + temporal reasoning** — mem0 Apr 2026 algorithm.
18. **Agent-editable memory blocks (memory paging: core/recall/archival)** — Letta/MemGPT.
19. **Model-agnostic multi-provider routing** — OpenHands SDK, opencode, aider.
20. **Local-model support incl. Ollama/local inference** — opencode, goose, aider.
21. **Session resume from persisted state** — goose oi-kit state machine; OpenHands event stream.
22. **Published, reproducible eval numbers + open harness** — all top repos.
23. **IDE/protocol surfaces beyond one editor** — ACP + REST/WebSocket app-server (OpenHands).
24. **Security analyzer plugin architecture (risk levels, allow/deny policies)** — OpenHands.
25. **A minimal-core fallback agent** (mini-SWE-agent lesson) — keep a ~100-line path that works when the framework doesn't.

---

## Unverifiable / caveats

- **opencode ~230k stars** — from a single search snapshot; verify on repo page before citing publicly.
- **Roo Code archival (May 2026)** — secondary source only (agentdyno REPORT.md); confirm before claiming.
- **mem0 benchmark numbers** — vendor's own README admits managed-platform optimizations not in OSS SDK.
- **letta repo transition** — `letta-ai/letta` is now largely a README pointer to `letta-code`; stars split across two repos.
- Star counts drift weekly; all figures are point-in-time (Dec 2026 snapshot).
