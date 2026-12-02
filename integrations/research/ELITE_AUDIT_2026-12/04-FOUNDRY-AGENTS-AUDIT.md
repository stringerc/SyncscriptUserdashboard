# ELITE AUDIT 2026-12 — Stream 04: Foundry / Agent Orchestration Layer

Repo: `/Users/Apple/syncscript` (~521k LOC TS/React monorepo, "Cortex" agent system).
Scope: `src/lib/cortex-agents/` (~50 files), `src/lib/cortex-agent/loop.ts`, runtime core (`cortex-engine.ts`, `cortex-mission-engine.ts`, `cortex-execution-host.ts`, `cortex-turn-arbiter.ts`, `cortex-live-tools.ts`, `cortex-agents-client.ts`, `cortex-tool-args.ts`), policy files (`action-gate.ts`, `action-observer.ts`, `veto-ledger.ts`, `prompt-guard.ts`, `cortex-attention-firewall.ts`), event sourcing (`cortex-agents/eventlog.ts`), tool executor in `vite.config.ts`, evals (`evals/cortex_eval.py`, `tools/cortex-eval/`, `src/lib/cortex-agents/evals.ts`, `src/lib/__tests__/cortex-agents-*.test.ts`).

Benchmarks used: Claude Code (tool design, permission tiers, trajectory evals), OpenHands (event-sourced resume, condenser), Aider (repo map / edit formats), SWE-agent (trajectory scoring, cost limits).

---

## 1. TOOL DESIGN — Score: 3/4

**Definition surface.** Two tool manifests coexist:

- `vite.config.ts:467` `CORTEX_TOOLS` — OpenAI `function`-format schemas with prose descriptions (e.g. `resonance_status` at :493-500 has a genuinely good "use when" description; `chrome_control` :78-95 uses an `enum` action list with per-action semantics). ~40 tools covering shell, files, Chrome/CDP, memory, calendar, iMessage, sandboxed exec (`run_sandboxed` :213 in the GET list), vision/audio sidecars.
- `vite.config.ts:~7748` `ToolArgSchemas` — a parallel zod registry used for server-side validation of ~30 tools (`run_command`, `read_file`, `write_file`, `chrome_control`, `cortex_agents`, `imessage_send`, `run_sandboxed`, …). Aliases are normalized before parse (`cmd→command`, `file→path`, `pattern→query`, :7954-7966).
- GET `/api/cortex/tools` returns a second, hand-maintained description list (:7984-8015) — descriptions and parameter shapes drift from `CORTEX_TOOLS`; this is a real inconsistency risk (the LLM-facing schema and the human-facing schema are not derived from one source).

**Error contract.** Consistent `{ ok, error, code }` JSON; zod failures return `INVALID_TOOL_ARGUMENTS` with per-field issues (:7990-8002). Streamed tool-call args are repaired deterministically — fence stripping, trailing commas, truncated-stream brace repair — by `src/lib/cortex-tool-args.ts:27-114` (`repairJsonArgs`, `missingRequiredArgs`, `parseToolCallArgs`), with an explicit error marker instead of the old silent `{}` coercion. Three protocols supported (OpenAI native, Anthropic `tool_use`/`tool_result`, fenced ```tool_call fallback) in `src/lib/cortex-agent/loop.ts:14-17, 236-357, 521-548`.

**Output limits.** Tool results appended to agentic history are truncated at 6000 chars with an explicit `…[truncated]` marker (`loop.ts:572`). `run_command` uses `maxBuffer: 8MB` and outputs are tail-sliced (e.g. `runShell` keeps last 3000 chars, `workers.ts:1637`). `read_document` caps at `maxChars` (default 50k, max 200k) with a `truncated` flag (`cortex-live-tools.ts:229-245`). Memory/notes outputs are slice-capped throughout `vite.config.ts` (400–12000 char windows). This is *bounded but ad-hoc* — no unified truncation contract or "result too large, paginate" affordance like Claude Code's file-read offsets; `read_file` does accept `startLine`/`endLine` which mitigates this.

**Verdict:** real, governed, multi-protocol tool layer — solid. Deductions: dual divergent manifests; no schema-derivation single source; truncation is per-site rather than a policy.

## 2. CONTEXT ENGINEERING — Score: 2/4

**Just-in-time retrieval exists and is real:**

- Workers inject scoped, query-relevant context per task rather than stuffing: `relevantRules(instruction)` distilled rules (`workers.ts:32,1889`), `recallCortexMemory(instruction, {budget:'low'})` (`workers.ts:1890`), per-agent JSONL memory journal capped at 100 entries rendered as `memoryBlock` (`workers.ts:77-113`), directives/messages/workspace/ambient blocks injected on first `ctx.llm` call (`runtime.ts:1105-1131`), venture asset contract only when scoped (:1115-1118).
- The `/api/cortex/agents/llm` endpoint hard-caps history at `messages.slice(-12)` (`vite.config.ts:23095`) — crude but effective bound.
- Tool results in the agentic loop are truncated at 6000 chars (`loop.ts:572`); LLM judge inputs capped at 8000 (`evals.ts:228`).
- Injection defense is layered: `prompt-defense.ts` baseline preamble injected server-side for every worker call (`vite.config.ts:23129-23135`), `wrapUntrusted` delimiters on bus messages and fetched pages (`messages.ts:278-280`, `workers.ts:1198-1201`), plus Groq Prompt-Guard-2 screening of inbound text (`prompt-guard.ts:46-100`) and `screenUntrustedContent` head/tail sampling for long content (:133-168).

**What's missing vs. Anthropic discipline:**

- **No compaction/summarization.** Within `runAgenticTurn` the message array grows for up to 8 steps; bounded by `maxSteps`/`MAX_TOOL_CALLS_PER_STEP=2`, so worst case is ~16 tool results × 6k chars ≈ 96k chars — survivable but un-managed. There is no sliding-window summarizer, no token-budget-aware pruning, no "micro-compaction" equivalent. Long-horizon work is pushed to worker tasks (each a fresh LLM call), which is the correct architectural answer — but each worker call is single-shot plan-execute, not an iterated ReAct with memory of its own steps beyond the JSON step list.
- **No token budgeting.** `maxTokens` per call is capped (800 default, 4096 max at `vite.config.ts:23134`) and usage is *recorded* into `task.telemetry.tokensIn/Out` (`runtime.ts:1134-1135`), but nothing *enforces* a token or cost budget — `dailyBudget` counts **tasks**, not tokens or dollars. A pathological task can burn unbounded tokens within its step cap.
- Memory retrieval quality is keyword/heuristic (`relevantRules`, `recallCortexMemory` query match); no embedding-based just-in-time retrieval for worker context (embeddings exist elsewhere — `cortex-embeddings.ts` — but aren't wired into the worker prompt path observed).

## 3. PERMISSION / APPROVAL MODEL — Score: 3/4

This is the strongest area — a real, layered policy system, not scattered guards:

- **Blast-radius lanes (policy-as-data):** `workers.ts:1557-1607` — `lane-policy.json` declares `containedTools`/`reversibleTools`/`destructivePatterns`/`tier2Patterns`; `blastLane(tool, argsJson)` classifies every planned step; `hard` lane never executes, becomes a proposal. Fallback policy fails *closed* if the JSON is missing (:1580-1597). ~8 synchronous call sites — the comment explicitly weighs OPA-wasm and rejects it for auditability reasons (:1563-1570). This is genuinely good engineering judgment.
- **Tier-2 → proposal, never silent execution:** builder worker converts vetoed/tier-2 plans into `{vetoed:true, proposal}` results (`workers.ts:1928-1940`); `devin_task` requires `operatorApproved` or an approved strategy proposal resolved against the ledger (`workers.ts:2609-2629`) — with the honest note "LAUNCHED is not FINISHED" (:2652).
- **Deterministic spawn gate:** `runtime.ts:700-767` `proposeSpawn` re-derives evidence from real task ids (rejects fabricated refs at :734-739), Jaccard capability-overlap vs built-ins and active spawns (:743-753), depth-1 nesting ban, caps (4 spawned, 10 pending, 72h TTL), worktree isolation fail-closed (:816-827, 772-801).
- **Libet conscious veto + ActionGate:** `cortex-engine.ts:402-656` composes metacognitive control (abort/verify-first/request-help at :602-625), guardian-mode block (:580-590), ActionGate criteria+confidence collapse (`action-gate.ts:71-150`) with audit log and confidence-calibration tracking (:170-256). `veto-ledger.ts` is a genuine append-only human-approval ledger for architecture params.
- **Tool-execute endpoint guards:** CORS origin allowlist (:7945-7970), zod validation, destructive-command regex veto inside `run_command` (`vite.config.ts`, `isDestructive` regex ~:8180s), sovereign-key header.
- **Injection screening:** prompt-guard + untrusted-content wrapping (see §2).
- **Attention firewall:** `cortex-attention-firewall.ts` — deterministic keyword+goal-relevance interrupt/suppress with recorded stats (:69-112). Real but simple.

**Explainability:** every gate emits a `reason` string; ActionGate keeps a bounded audit log; blast lanes are counted per task (`lanes` in builder result). An agent action *can* be audited end-to-end: task → telemetry → archive JSONL → eventlog hash chain.

**Deductions / holes:**

- **The "8-layer Cortex engine" partially fabricates its own inputs.** `cortex-execution-host.ts:546` passes `evidence: { [step.acceptanceCriteria[0] || 'ready']: true }` — criteria are *always marked verified before execution*, so ActionGate's criteria check can never fail on evidence grounds. `expectedConfidence` is caller-supplied.
- **Fabricated sensorimotor outcomes:** `executeStep` hardcodes `predictionError = Math.abs(step.expectedConfidence - 0.95)` and `actualConfidence: 0.95` regardless of tool result content (:603-614). The "active inference free energy" signal is decorative.
- **Trust boundary is a static string:** workers authenticate to `/api/cortex/tools/execute` with `x-cortex-key: 'sovereign-local'` (`workers.ts:47`) — fine for a single-operator local deployment, but it means *any* local process can execute mutating tools; there is no per-agent tool scoping at the endpoint (spawn `tools` scope is enforced only in the worker's prompt/plan layer, not at execution).
- `ActionGate.restoreCalibrationOffset` (:232-256) seeds synthetic outcome entries to "preserve calibration across restarts" — honest intent, but it manufactures calibration data.
- Mission engine bypasses the whole policy stack: `executeSubStep` POSTs tools directly to `/execute` with no lane check, no Libet eval (:681-713).

## 4. MULTI-AGENT — Score: 3/4

**Real inter-agent machinery (not persona role-play):**

- **Typed message bus:** `messages.ts` — handoff/signal/request/ack envelopes + mesh channels (`task.delegate`, `verdict.request`, `skill.query`, `patrol.alert`, `mesh.direct`), TTL, daily/pending caps, DLQ, pending→delivered→consumed lifecycle, payload screened+wrapped as untrusted (:278-280). Messages inject into the recipient's next task context (`runtime.ts:1107-1108`) — real async communication.
- **Group chat is real dispatch:** `group-chat.ts:129-166` `postToRoom` resolves @mentions against live roster, submits real `group_speak` tasks through `submitTask` (budgets/concurrency/telemetry apply), bounded chain depth (2) and speaks/hour (60); replies post back and can chain (:170-213). It's chat-with-agents, not agent-to-agent decomposition — but the plumbing is genuine.
- **Peer review / verification:** `PEER_VERDICT_KIND` (`runtime.ts:68-107`) wakes verifier agents for structured JSON votes routed through the bus; `verification.ts` hooks the bus; `counsel-position.ts` implements Delphi-style anonymized round-1/rebuttal council positions with evidence-or-silence enforcement at intake.
- **Work decomposition:** `plan.ts` provides prerequisite-gated plan queues (`tickPlans` in the 15s sweeper, `runtime.ts:1341`); `strategist.ts` `goal_plan` decomposes mission goals into governed task proposals (:334-402) — decomposition is *proposal-only*, consistent with the authority boundary.
- **Workers do real multi-step work:** BUILDER = LLM JSON plan → parse/repair → blast-lane gate → up to 8 sequential `toolExecute` calls with per-step results and partial-failure reporting (`workers.ts:1884-1975`). DEVIN does deep-tier plan→verify→repair loops with handoff baton ingestion from Antigravity (`workers.ts:2597+`, `handoff.ts`). RUNNER distills command output; REVIEWER is read-only by construction.
- **Spawned agents** get isolated git worktrees, TTL, budgets, scoped tool vocabulary, and a 100-entry mission journal injected into prompts.

**Limits:** there is no shared task graph with dependency tracking *across* agents — coordination is message-passing + proposals + plan queues, not a DAG scheduler like OpenHands' delegation or Claude Code's subagents-with-shared-state. Synthesis across agents happens via STRATEGIST over the archive (batch, not online). "Council" is position filing, not debate-with-verdict automation beyond the vote hook.

## 5. EVALS — Score: 2/4

Three eval layers exist:

- **`evals/cortex_eval.py`** — inspect_ai scaffold; live probes of memory time-travel, prompt-guard refusal, imessage STT/LLM round-trips. These are *smoke/integration probes*, not capability evals.
- **`tools/cortex-eval/run_eval.py`** — offline composite over `.cortex-runtime` artifacts: honesty (introspection audit fidelity), calibration, taskSuccess (archive completed/failed), memoryHealth, voiceActivity. Clever, but it measures *records of work*, not trajectories.
- **`src/lib/cortex-agents/evals.ts`** — real eval-definition/run store with grader honesty hierarchy (code > model > human; human never auto-passes, :239-240), regex/JSON/length assertions, model rubric judge, and pass@k/pass^k metrics (:283-291). Auto-registers regression evals from resolved incidents (:329-357). TRAINER worker A/B-replays failure clusters against distilled rules.

**Gap:** every eval is **single-shot prompt → grade output**. There is **no trajectory eval** — nothing that runs an agent through a multi-step tool-use episode and scores *task completion* (SWE-bench style). The builder/devin workers' plan-execute loops are never eval'd end-to-end; "pass@k" is actually mislabeled as mean per-trial pass rate (:289 comment admits it). Unit tests (`__tests__/cortex-agents-*.test.ts`, ~50 files) cover mechanisms (eventlog, messages, evals, incidents) — mechanism gates, not outcome gates.

## 6. RECOVERY / RESUME — Score: 2/4

- **Runtime task resume is real and honest:** `runtime.ts:1427-1511` `loadSnapshot` restores agents/proposals/routines; non-terminal tasks are requeued only for `RESUMABLE_KINDS` (read-only/idempotent set, :376-384) with `MAX_RESUMES=2`; mutating kinds are marked `failed` with `failureClass:'infra'` and an explicit "interrupted mid-flight" error (:1492-1508) — better than silent loss, and the comment shows the double-effect reasoning is deliberate.
- **Eventlog is audit/DVR, not a resume substrate.** `eventlog.ts` is genuinely well-built: monotonic seq under cross-process lockfile, per-writer hash-chained epochs, tamper-evident `verifyEventLog`, day-file rotation at 32MB, tail-read optimization. But `readEvents` is consumed only by `GET /api/cortex/events` (`vite.config.ts:19007-19032`) — a query/replay API for the UI — and tests. Nothing rebuilds agent state *from* the event log; resume uses `agents-state.json` snapshots instead. Compare OpenHands: their event log IS the resume mechanism. Here it's forensics + visualization.
- **Mission engine checkpointing is write-only:** `persistMission` writes `.cortex/missions/{id}.json` on every notify (`cortex-mission-engine.ts:763-779`), but `activeMissions` is an in-memory Map and nothing reloads mission files on boot — a restart orphans all persisted missions. The header comment advertises "checkpoint recovery" (:7) that does not exist.
- Worktree-provisioned spawned agents get `git worktree` isolation but agent *work product* is discarded on retire by design (:789-801) — merges must go through proposals first.

## 7. LOOP CONTROL — Score: 3/4

Present and mostly real:

- **Agentic turn:** `MAX_STEPS_DEFAULT=6` (`loop.ts:139`), callers pass 8 (`vite.config.ts:7147,15786`); `MAX_TOOL_CALLS_PER_STEP=2` (:184); whole-loop wall clock `MAX_LOOP_MS=170s` (:193) returning a graceful partial; per-request 30s timeouts with multi-key failover (:187, 231-357); provider chain failover with `provider_try` telemetry (:663-688).
- **Stall detection:** `isDegenerateRepetition` — ≥5 consecutive identical 25+ char sentences aborts the stream and triggers a corrective re-prompt or provider failover (`loop.ts:26-37, 423-431, 699-705`); `classifyFailure` taxonomy routes dependency outages away from retry (`runtime.ts:345-359, 1267`).
- **Task-level:** daily task budgets per agent + per-venture (`runtime.ts:593-610, 966-973`), global concurrency 4 + per-agent caps (:330, 1081), bounded retries (3, or 6 with exponential backoff for transient classes, :1254-1296), TTL retirement for spawned agents (:1335-1338), routine min-interval 15min (:896), group-chat chain depth 2 + 60 speaks/hr, message bus TTL/daily caps.
- **Missing:** no token/cost budget enforcement (telemetry only, see §2); no per-tool-call retry-with-feedback inside the agentic loop (a failed tool result is just appended; the model must self-correct within remaining steps — acceptable but weaker than Claude Code's tool-error retry hints); mission engine has `maxSteps` but its "steps" are scripted sleeps, not real work.

## 8. HONESTY — Score: 2/4 (bimodal)

**The Foundry layer is unusually honest** — arguably its best trait:

- `runtime.ts:9`: "'completed' only when its handler returns — status is never inferred." Failure classes are deterministic; restart-deaths recorded as `infra`, not blamed on agents (:1498-1507).
- Builder reports `partial`/`failedSteps`/`lanes` honestly; verification is "reported, never assumed" (:1967-1973). Devin: "LAUNCHED is not FINISHED" (:2652). Devin cloud path refuses unapproved `devin_task`.
- Venture asset check diffs the asset dir and *warns* when a result claims files that didn't land (`runtime.ts:1227-1241`). Epistemic gate publicly corrects unverifiable claims in shipped replies (`vite.config.ts`, `epistemicGate`/`correctionBlock`). Evals: human-graded runs can never auto-pass; code grader with no assertions is a flagged "vacuous pass" (`evals.ts:200`).
- STRATEGIST authority boundary is enforced: proposals only, never applies (`strategist.ts:8-19`).

**But two runtime cores fabricate:**

- **`cortex-mission-engine.ts` is a scripted player, not an agent.** `compileMission` selects from ~7 hardcoded mission templates by regex (:196-270). `executeSubStep` hardcodes the tool+args+summary per milestone/substep (:449-679) — e.g. SAM.gov "missions" always POST `chrome_control open_url`, two canned `web_search` queries, a `cortex_memory` lookup, then `write_file` a **hardcoded report containing fabricated solicitation IDs** (`W52P1J-26-R-0042`, `75N98126R00015`, `FA8773-26-Q-0118`, :483-532). Progress is `Math.round((s/subSteps)*100)` — a counter, not a measurement (:363). `resultSummary` unconditionally claims "Successfully executed SAM.gov federal contract opportunity discovery…" (:399-405). Worst: `executeSubStep`'s catch returns `ok:true` on network failure (:704-712) — failures are recorded as successes.
- **`cortex-execution-host.ts` fabricates telemetry inputs:** evidence always-true (:546), `actualConfidence: 0.95` hardcoded (:611), `predictionError` computed against a constant (:603), `goal.freeEnergyEnd = 0.08` hardcoded (:694), dead ternary `failedSteps > 0 ? 'failed' : 'completed'` both branches (:692), and `decomposeGoal` is regex templates — the "general" fallback just runs `echo` + `git status` (:470-485). `runGoal`'s `maxSteps` default 25 never binds because step lists are ≤5.

Net: the *agent fleet* (Foundry proper) is honest; the *older "autonomous mission/execution host" engines* are demo-grade theater with fabricated progress and outcomes. Honesty is architectural in one layer and absent in another.

---

## Scorecard

| Vector | Score | One-line verdict |
|---|---|---|
| Tool design | 3 | Real governed tools, zod+repair+truncation; dual divergent manifests |
| Context engineering | 2 | Just-in-time retrieval yes; no compaction, no token budgets |
| Permission/approval | 3 | Policy-as-data lanes + proposal gates + hash-chained audit; engine layer fabricates evidence |
| Multi-agent | 3 | Real bus/spawn/council machinery; no cross-agent DAG scheduling |
| Evals | 2 | Mechanism + single-shot graders; zero trajectory evals |
| Recovery/resume | 2 | Honest task requeue; eventlog is DVR-only; mission checkpoints write-only |
| Loop control | 3 | Steps/time/retry/budget caps + degenerate-loop breaker; no cost budgets |
| Honesty | 2 | Fleet honest; mission-engine & execution-host fabricate progress/outcomes |

## Most damning evidence

`src/lib/cortex-mission-engine.ts:704-712` — on *any* tool-execution exception the catch returns `{ ok: true }`, and `:399-405` then emits `resultSummary: "Successfully executed SAM.gov federal contract opportunity discovery…"` for a mission whose entire "work" was 8 hardcoded POSTs and a hardcoded report file containing invented solicitation IDs. The system literally cannot fail a mission except via abort.
