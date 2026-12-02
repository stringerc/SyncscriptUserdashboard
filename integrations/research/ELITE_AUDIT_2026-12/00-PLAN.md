# ELITE AUDIT 2026-12 — Plan & Question Framework

> Mission: the deepest fact-based introspective review of the SyncScript/Cortex
> ecosystem ever produced. Compare inward (all four domains) against Anthropic's
> public engineering and the top agentic-coding repos on GitHub. Output: evidence-
> cited findings, gap matrix, prioritized roadmap, and a continuous re-audit loop.

## 0. Scope mapping (verified 2026-12-01)

The four named "projects" resolve to subsystems of this monorepo + satellite repos:

| Name | What it actually is | Key paths |
|---|---|---|
| **SyncScript** | Main product: dashboard, Nexus App AI, voice, storefront, govtech, deploy | `src/`, `api/`, `server/`, `vite.config.ts` (23.8k lines), `package.json` (316 scripts, 136 deps) |
| **Cortex** | Agent/consciousness/visualizer core | `src/lib/consciousness/` (33 files, ~12k LOC), `src/lib/cortex-*.ts` (~66k LOC), `src/components/cortex/`, `~/cortex-repos/*` (12 satellite repos, ~6 files each) |
| **InnerVoice** | Inner-voice specialist + volition loop | `src/lib/consciousness/inner-voice-specialist.ts`, `persistent-self-model.ts`, `autonomous-consciousness.ts`, `.cortex-runtime/inner-voice-*.json` |
| **Foundry** | Agent foundry / workforce orchestration | `src/lib/cortex-agents/` (~50 files), `src/lib/cortex-agent/`, `src/lib/govtech/proposal-foundry.ts`, `CortexFoundry*` components |

### Fact base already collected (verbatim, reproducible)

- 2,624 tracked files; 1,551 TS/TSX; 16 Python; 307 Markdown
- `src/` total: **~521,639 LOC**
- `vite.config.ts`: **23,794 lines** (single-file server + build config)
- Tests: 245 test/spec files tracked; 204 under `src/`, `tests/`, `evals/`
- Cortex subsystem (consciousness + cortex-* + components): **293 files**
- `src/lib/consciousness/`: 33 files, ~11,973 LOC
- `src/lib/cortex-*.ts`: ~66,186 LOC
- Debt markers: 33 files contain TODO/FIXME/HACK/MOCK/PLACEHOLDER; 23 raw TODO/FIXME/HACK hits in `src/`
- MEMORY.md documents **26 pre-existing `npm test` failures** (stale tests pointing at moved route) as of 2026-11-20
- `~/cortex-repos/*`: 12 repos × ~6 files each = reference/scaffold composition layer (cortex-runtime README: "the reference composition that ties the Cortex component repos into one governed conversational turn")
- Verification gates exist: `verify:cortex` (59 mechanisms, 106 airgap drills), `verify:memory`, epistemic homeostasis plant, event-sourced replay layer

## 1. The Question Framework (Phase 1 deliverable)

Questions are grouped into 10 audit vectors. Each becomes a scored rubric
(0–4: absent / partial / solid / elite) answered with file:line evidence.

### V1 — Architecture & Modularity
1. Can any single file be understood without loading the whole repo? (vite.config.ts = 23.8k lines is the prime suspect)
2. Are there hard boundaries between SyncScript app / Cortex kernel / agents / voice, or is it one tangled graph?
3. Is there a real DI/composition layer, or do modules reach into each other via globals, singletons, `window.__*`?
4. Dead code: how much shipped surface has no callers? (backup files, `*.backup`, `tmp-*` artifacts at repo root — 100+ visible in `ls`)
5. Are the 12 `cortex-repos` satellites real reusable packages or 6-file stubs?

### V2 — Correctness & Verifiability
6. What % of `npm test` actually passes today, and are the 26 known failures triaged or rotting?
7. Do verification gates measure real behavior or self-reported constants? (MEMORY claims fabricated telemetry was purged 2026-11-13 — verify nothing similar remains)
8. Is there property-based / fuzz testing, or only happy-path unit tests?
9. Type safety: strict TS? `any` density? `tsconfig` strictness vs. actual usage?
10. Do tests test behavior or implementation snapshots?

### V3 — Honesty of Telemetry & Metrics (the "consciousness" question)
11. Which reported metrics (Φ, Free Energy, volition, vigilance) are computed from real state vs. constants/dressing?
12. Is there a written epistemic contract separating "engineering metric" from "phenomenal claim"? (Goal C forbids consciousness-as-ship-criterion — is it enforced in code?)
13. Could an external auditor reproduce every number on the HUD from source data?

### V4 — Security
14. Secrets handling: any keys in git history / tracked files? (Govee key was purged once — audit again)
15. Command execution surface: `isDestructive` filter bypasses? tool-execution sandboxing?
16. CORS/origin policy on API routes — consistent enforcement or whack-a-mole per route?
17. iframe sandbox / artifact renderer isolation — the 2026-11-13 fix pattern applied everywhere?
18. AuthN/AuthZ model: is there a real one, or is everything localhost-trusted?

### V5 — Performance
19. Bundle size / route-level code splitting — does the 521k LOC ship to browsers whole?
20. Hot paths: React re-render discipline, allocation churn, 4s/60fps cadences (some were fixed — verify systematically)
21. Local model serving: keep-warm daemon, model quantization, TTFT budgets — measured anywhere?
22. Memory leaks: subscriptions, event listeners, ring buffers — bounded everywhere?

### V6 — Agent Orchestration Quality (vs. Anthropic/OpenHands/Aider patterns)
23. Tool design: schema quality, error returns, idempotency, truncation strategy — vs. Claude Code's tool patterns?
24. Context engineering: compaction, memory retrieval, token budgeting — vs. Anthropic's "effective context engineering" guidance?
25. Permission/approval model: is there a real policy engine or ad-hoc guards?
26. Multi-agent coordination: the Foundry agents — real work decomposition or role-play personas?
27. Evals: is there an agent eval harness with trajectories, or only mechanism-count gates?
28. Recovery: crash loops, checkpointing, replay — the eventlog exists; is it consumed for resume or just visualization?

### V7 — Memory & Knowledge Systems
29. MEMORY.md retrieval design vs. modern memory architectures (MemGPT/Letta-style paging, knowledge graphs)?
30. Episodic/semantic split: real or naming?
31. Memory write path: who curates, what's the eviction/decay policy, is there eval of memory quality?
32. Cross-session continuity: does the agent actually get better per user over time, measurably?

### V8 — Product & Scope Discipline
33. How many distinct products live in this repo (dashboard, visualizer, cortana, govtech, storefront, mobile)? Is that focus or diffusion?
34. What ships to production vs. what is demo-surface? Ratio of real integrations to mocks?
35. Onboarding: could a new user/operator understand the system in <1 hour from docs alone?

### V9 — Operations & Engineering Hygiene
36. CI: what runs on push? Are the 316 npm scripts a strength (automation) or a liability (entropy)?
37. Deploy story: Vercel + Electron + local services — single source of truth for what's live?
38. Observability: logs, tracing, error budgets — or printf debugging?
39. Repo hygiene: 100+ `tmp-*` files, screenshots, `.backup` files at root — is there a .gitignore/audit process?
40. Dependency health: 136 deps — audit for abandoned/duplicative/unused?

### V10 — Research Quality
41. Do the ~60 CORTEX_*.md spec/research docs convert into shipped, verified code — or is there a spec-to-code gap?
42. External research ingestion: are Anthropic/OpenAI/DeepMind advances systematically reviewed and adopted?
43. Is there a written "what we believe and why" architecture doctrine that's actually load-bearing?

## 2. External Benchmark Set (Phase 3)

### Anthropic (primary comparison target)
- `anthropics/claude-code` (open-sourced) — tool design, context mgmt, permissions, hooks, subagents
- `anthropics/anthropic-sdk-*`, `anthropic-cookbooks` — API ergonomics, patterns
- Engineering blog: "Building effective agents", "Context engineering", agent evals posts
- Claude Agent SDK docs — architecture of a production agent harness
- `anthropics/claude-agent-sdk-*` samples if present

### Top GitHub agentic-coding repos (the "top repos in the world" bar)
- OpenHands (formerly OpenDevin), Aider, SWE-agent, Cline, Continue, OpenCode, Goose, Cursor-adjacent OSS
- Criteria: stars, architecture docs, eval harnesses (SWE-bench scores), permission systems, memory features

### Comparison dimensions (same rubric as internal audit)
Tool schemas · context compaction · permission engine · memory architecture · eval rigor ·
subagent orchestration · checkpoint/resume · UX of agent surfaces · documentation quality ·
release/CI discipline

## 3. Execution plan (Map-Reduce, per deep-research module)

- **Stream A (internal-quant):** metrics script → `02-METRICS.json` (LOC, churn, test pass rate, dep audit, dead-file detection)
- **Stream B (internal-cortex):** subagent audits V1–V5, V9 against cortex/inner-voice/foundry paths → `03-CORTEX-AUDIT.md`
- **Stream C (internal-app):** subagent audits V1–V5, V8–V9 against app/dashboard/storefront/api → `04-APP-AUDIT.md`
- **Stream D (external-anthropic):** research subagents on claude-code repo + eng blog → `05-ANTHROPIC-BENCHMARK.md`
- **Stream E (external-github):** research subagents on top agentic repos → `06-GITHUB-BENCHMARK.md`
- **Stream F (synthesis):** gap matrix + scored rubric + prioritized roadmap → `07-GAP-ANALYSIS.md`
- **Stream G (loop):** `scripts/elite-audit.mjs` + launchd job → weekly re-metrics + delta ledger → `08-AUDIT-LEDGER.jsonl`

Every finding requires file:line or URL evidence. No claims without receipts.
UNVERIFIED labels where evidence can't be obtained.

## 4. Deliverables

1. `00-PLAN.md` (this file)
2. `02-METRICS.json` — reproducible fact base
3. `03-CORTEX-AUDIT.md`, `04-APP-AUDIT.md` — evidence-cited internal audits
4. `05-ANTHROPIC-BENCHMARK.md`, `06-GITHUB-BENCHMARK.md` — external benchmarks
5. `07-GAP-ANALYSIS.md` — the answer: where we excel, where we're weak, what's missing, prioritized fixes
6. `08-AUDIT-LEDGER.jsonl` + re-audit script/launchd job (if approved)

## 5. Open decisions for the user

- Subagent parallelism: deep-research module mandates Map-Reduce sub-agents for 10+ fetches. Approve?
- Continuous loop: launchd weekly re-audit vs. on-demand script only?
- Depth vs. breadth: full V1–V10 on all four domains, or prioritize agent-orchestration vectors (V6–V7) where the Anthropic comparison is sharpest?
