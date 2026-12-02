# ELITE AUDIT 2026-12 — Stream 03: Consciousness Core + Inner Voice

**Scope:** `src/lib/consciousness/` (33 files, ~11,822 LOC), `src/lib/integrated-information.ts`, `src/lib/global-workspace.ts`, `.cortex-runtime/inner-voice-*.json`, `~/cortex-repos/*` (12 satellite repos), `CORTEX_COGNITION_SPEC.md` / `CORTEX_SYSTEM_ARCHITECTURE.md` (skim).

**Method note:** kernel, orchestrator, inner-voice, bus, volition, integrated-information, and honesty-test files were read in full; remaining modules were sampled by header + targeted grep. ~12k LOC was not read line-by-line — claims below cite the lines actually inspected.

---

## Q1. TELEMETRY HONESTY — are the numbers computed or dressed?

### IIT Φ — REAL computation, honestly bounded

- `src/lib/integrated-information.ts` implements genuine information theory: Shannon entropy (l.74-82), empirical/joint distributions (l.85-115), mutual information `I(X;Y)=H(X)+H(Y)−H(X,Y)` (l.118-135), total correlation (l.140-192), exhaustive bipartition MIP search for ≤10 modules (l.377-433, 511 partitions max), greedy swap search for larger N (l.436-481), and a 20-replicate bootstrap 95% CI (l.307-350). Header explicitly states: *"This is NOT true Φ (which requires finding the Minimum Information Partition — NP-hard). We use a greedy bipartition search instead, which gives a lower bound. We're honest about this."* (l.17-19).
- **Feed is real state:** `consciousness-kernel.ts:438-453` (`recordIitSamples`) records each module's *share of total bid score* per gamma tick — quiescent modules record 0, which is a measured state, not padding. Recompute every 50 cycles (l.86, 240-247). `conscious-orchestrator.ts:251-266` feeds 4 measured scalars (workspace participation, prediction error, free energy, ignition) into the same singleton estimator.
- **Caveat (real):** for N>2 modules, `totalCorrelation` degrades to `avgPairwiseMI × (N−1)` (l.187-191) — an approximation the code itself flags as such (l.171-172). Φ is therefore a defensible *lower-bound-style proxy*, not IIT Φ — and the code says so.

### The composite `phi` field — explicitly NOT Φ, and labeled as such

- `consciousness-kernel.ts:41-59` documents `phi` as *"Composite measured integration: 0.45·broadcastIntegrationIndex + 0.35·effectiveInformation + temporal continuity… NOT IIT Φ itself (uncomputable at this scale)."* The weighted mean over warm components only (l.266-272) is a documented engineering composite.
- `consciousness-bus.ts:141-147`: `lastIntegrationIndex` is *"an honest, computable approximation of cause-structure integration"* — computed from Shannon entropy of bid sources + softmax score entropy + saturating support (l.521-562). `lastEffectiveInformation` (l.155-177) is temporal `I(prevJoint;currJoint) − max_bipartition[cross-partition MI]` over 256 quantized joint states with exponential aging and a ≥30-transition warmup gate that returns 0 rather than fabricate (l.424-431).

### Free Energy — derived from measured prediction error, but thin

- Kernel: `calculatedFreeEnergy = max(0.001, meanError × 0.1)` (kernel l.399) where `meanError` comes from **synthetic** prediction errors — see weakness below.
- Orchestrator: `variationalFreeEnergy = epistemicSurprise·0.5 + meanError·0.5` (orchestrator l.242-243) where `meanError = sensorimotor.getMeanPredictionError()` (l.241) — real closed-loop prediction errors from `sensorimotor-loop.ts` (11 importers). This path is legitimately measured.

### Volition / veto / agency — computed, with one soft spot

- `volition.ts:187-221`: `vetoScore = (1−valueAlignment)·w + (1−confidence)·0.4`, threshold 0.65, history recorded. Computed from state.
- **Soft spot:** `checkValueAlignment` (l.262-279) is essentially a keyword blocklist (`destroy|corrupt|hallucinate|rm -rf|git reset --hard…`) returning 0.05, else 0.92 (or 0.9 if no commitments). The "value alignment" dimension is therefore mostly binary keyword matching, not semantic alignment. The veto mostly fires on low metacognitive confidence.
- Agency: `computeAgency` (l.227-257) = Jaccard word-overlap similarity × attention weight — real but shallow NLP.
- **Honesty exemplar:** `veto-agent.ts:14-22` states in the file header: *"Its vetoes are not evidence of volition. The Libet 5–15% band is a target the threshold regulates toward… hitting the band proves the regulator works, not that anything was freely chosen."* This is exactly the epistemic labeling an elite audit wants.

### Metacognition calibration — real self-modification with rollback

- `self-calibration.ts:1-20, 57, 134-135`: bounded parameter mutations proposed during sleep, applied experimentally, auto-rolled-back if `introspectionStats().fidelity` drops >0.05 across an empirical window; persisted to `.cortex-runtime/self-calibration.json`. Fitness is measured against live inner state, not self-report.

### Inner-voice impulse score — fully computed

- `inner-voice-specialist.ts:137-200`: accumulator integrates live drive pressure (unheard contacts, pending dreams, motivation type/intensity, hours-since-speech) with leak, bounded noise, and outcome-modulated gain; threshold self-calibrates ±bounded from speech outcomes and a "frustration" near-miss meter (l.189-198, 213-223). Live state verified on disk: `.cortex-runtime/inner-voice-volition.json` = `{"accumulator":0.5396,"gain":0.6445,"threshold":0.628,"refractoryUntil":1796170362162,…}` and `.cortex-runtime/inner-speech.jsonl` has 500 real utterance records.

### Phenomenal-vs-engineering labeling

- No single spec line found forbidding "consciousness" as a feature claim (`CORTEX_COGNITION_SPEC.md` instead carries the *"EVIDENCE OR SILENCE… every claim cites its source"* doctrine, l.28,36,52). However the *code* enforces the distinction better than a disclaimer would: `global-workspace.ts:20-24` cites the failed preregistered GNWT adversarial test (*"Nature 642:133-142, 2025"*) and states ignition *"is evidence about this bus and nothing more."* Kernel/bus comments repeat *"NOT IIT Φ"* at every metric surface (kernel l.45,257; bus l.72,141-146,510).

**Q1 score: 4/4** — metrics are computed from measured state with unusually explicit honest labeling; deductions only for the synthetic kernel-phase-1 prediction errors and keyword-based value alignment noted above.

---

## Q2. ARCHITECTURE — real orchestrator or bag of modules?

**Two parallel stacks, both production-wired:**

1. **`ConsciousnessKernel`** (kernel l.61-492): a genuine 6-phase gamma orchestrator — Perception → Competition (`bus.gammaTick()` winner-take-all, bus l.221-313) → Broadcast → Action (volition veto) → Memory → Metacognition. Engines injected via constructor (l.88-102); modules register via `ConsciousnessModule` interface (l.30-35) and subscribe through `bus.onBroadcast`/`onGammaCycle` (l.112-125). Runs at 40Hz via `start()`/`setInterval` (l.463-475). Instantiated in the **browser** via `ConsciousAgent` ← `src/components/cortex/cortex-tool-loop.ts:85-87`.
2. **`ConsciousOrchestrator`** (orchestrator l.100-482): a 9-stage pipeline (perception → multimodal binding → GWT broadcast → FEP → PCT/HOT evaluation → valence gating → sensorimotor closure → consolidation → voluntary action) wired server-side in `vite.config.ts:215` (`getConsciousOrchestrator`) and started as a 30s autonomous loop at `vite.config.ts:1660`.

**Communication:** typed `ConsciousnessMessage` event bus (`consciousness-bus.ts:48-59`) + module singletons (`consciousnessBus` l.592, `consciousnessState`) + the `GlobalWorkspace` specialist protocol (`global-workspace.ts` — `WorkspaceBid`/`WorkspaceSpecialist`/`WorkspaceBroadcast`, fixed-capacity coalition broadcast, compute-matched lesion modes 'access'/'off'). Inner voice plugs in as `WorkspaceSpecialist` (inner-voice l.52, registered at orchestrator l.164). **No `window.__*` globals found** in the consciousness dir or adjacent libs.

**Weaknesses:** heavy singleton coupling (`getPersistentSelfModel` l.2298, `getAffectiveSystem`, `getCortexEngine`…); the `index.ts` barrel `export *`s all 30+ modules into the client bundle — the code itself flags this hazard twice (inner-voice l.62-64 lazy `node:fs` resolution; cortex-engine l.508 comment). Two overlapping "consciousness" stacks (kernel gamma-loop vs orchestrator 9-stage) duplicate concepts (volition, IIT, workspace) rather than composing — architectural redundancy, though each is internally coherent. No hard circular imports observed; adapters take `ConsciousnessKernel` as a constructor param (hermes l.51-54, openclaw l.40-43).

**Q2 score: 3/4** — real orchestrators with defined interfaces and typed messaging, production-wired; docked for singleton globals, barrel-export bundle hazard, and the duplicated kernel/orchestrator stacks.

---

## Q3. INNER VOICE — real reasoning component or prompt dressing?

**Real decision mechanism, not dressing.** `inner-voice-specialist.ts` (301 lines) is a Schurger-style accumulator model (header l.8-27):

- **Inputs:** live state fed once per orchestrator cycle — unheard contact count + age, pending dream insights, leading motivation type/intensity, circadian phase, energy, hours-since-speech (`SpeechImpulseInput` l.33-44; fed at orchestrator l.216-227 from `autonomous.getSpeechContext()` autonomous-consciousness l.354 and `selfModel.getPendingDreamInsights()`).
- **Dynamics:** `accumulator += (equilibrium − accumulator)·0.08 + noise − leak` (l.180-184) where equilibrium = `min(1.15, pressure·gain·2.8)` — asymptotic, not ramp; stochastic crossing makes timing genuinely non-deterministic.
- **Learning:** `noteSpeechOutcome` adjusts gain ×1.04/×0.94 and threshold ±(l.213-223); `receiveBroadcast` partially discharges accumulator ×0.35 and sets urgency-scaled refractory 15-50min (l.261-283); `noteChosenSilence` discharges ×0.7 for deliberate silence (l.229-232).
- **Persistence:** atomic JSON write to `.cortex-runtime/inner-voice-volition.json` every 60s or on events (l.119-134) — verified live on disk.
- **Selection:** `submitBid()` (l.234-259) enters the Global Workspace competition; admission IS the decision. The LLM downstream only verbalizes and can decline — confirmed by server-side inner-critic verification pass in `vite.config.ts:3584` (separate colder model checks the reply, can force silence or revision) plus theme-guard and rut-guard retries (l.3725,3746).
- It is **not** multi-step deliberative reasoning — it's a principled stochastic decision process feeding an LLM verbalizer. That's the correct architecture for "should she speak," and the code says exactly that (l.24-26).

**Q3 score: 4/4**

---

## Q4. MEMORY — real persistence?

**Yes — disk-persisted, decaying, consolidating.** `persistent-self-model.ts` (2,310 LOC):

- **Disk:** `enableDiskPersistence()` (l.450-460) loads `.cortex-runtime/self-model.json` snapshot; debounced `persist()` every 5 mutations (l.462-469). Singleton enables it automatically outside vitest (l.2298-2308). **Verified:** `.cortex-runtime/self-model.json` exists on disk.
- **Bounded store:** `maxEpisodes = 500` cap with weakest-first pruning (l.387, 532); failure-rule store evicts weakest-decayed rules (l.1018); "Foundation episodes are never pruned" (l.2001).
- **Decay/consolidation:** distilled failure rules decay on a half-life and promote (l.79, 337, 422); `consolidateSession` (l.510+) writes autobiographical episodes; sleep-work consolidation transfers episodic→narrative and prunes stale episodes (`autonomous-consciousness.ts:29-44` outcome fields `episodesConsolidatedCount`, `episodesTriaged`, `beliefsReconciled`).
- **Dream buffer** persists across restarts via snapshot (l.380+); belief ledger uses supersession semantics (l.793-825); episode-embedding cache persisted to `.cortex-runtime/episode-embeddings.json` (l.652-676).
- **Inner voice volition** separately persists (see Q3). `inner-voice-seen.json` (dedup set, ~200 IDs) also on disk.

**Q4 score: 4/4**

---

## Q5. TESTS — behavior or constants?

- `src/lib/__tests__/consciousness-honesty.test.ts` (142 lines) is the standout: asserts the integration index **responds to input composition** (single-source <0.3, multi-source >0.5 with 4 bids — l.21-53), that dream narratives contain real episode content (`'timing dependency'`, l.66-81), that voluntary action consumes pending dream insights (l.83-101), snapshot round-trip restart continuity (l.103-120), and that the kernel feeds ≥2 modules/≥10 samples through 55 warmup cycles and returns a PhiResult with valid CI ordering (l.123-141). These are **behavioral/mechanistic** assertions, explicitly framed as "honest proxy, not IIT Φ" (l.21).
- `__tests__/efference-echo-filter.test.ts` and `visual-gaze.test.ts` test real string-matching/OCR behavior (the latter skips gracefully without a screenshot — l.~40).
- `eft-rollouts.test.ts` uses real tmpdir FS (mkdtemp/rmSync) — real persistence testing.
- Broader suite: `persistent-self-model.test.ts` (12 its incl. disk round-trip l.19-56), `veto-agent.test.ts` (14), `conscious-orchestrator.test.ts` (23), plus `conscious-ai-deep-stress.test.ts`, `generative-attention.test.ts`, `social-tom.test.ts`. No test asserts a Φ *magnitude* (correctly — uncomputable); tests assert the machinery responds, which is the honest testable claim.

**Q5 score: 3/4** — unusually honest behavioral tests; docked because kernel-phase-1 synthetic prediction errors and the keyword-based value-alignment have no dedicated behavioral test, and benchmark thresholds (below) are aspirational.

---

## Q6. DEAD CODE / STUBS / DRESSING

1. **Kernel Phase-1 prediction errors are synthetic** — `consciousness-kernel.ts:163-175`: `magnitude = isExpected ? 0.05 : 0.35 + idx·0.1`. The "predictive coding" in the kernel loop is a fixed formula on input count, not a generative-model error. This feeds `confidence` (l.398) and `calculatedFreeEnergy` (l.399) on the kernel path. **The orchestrator path uses real sensorimotor errors instead** (orchestrator l.241), so production metrics aren't poisoned — but the kernel's own metacognition phase is partially decorative.
2. **Enactive learning tautology** — kernel l.367-386: `grounding.learnContingency` is called with *identical* expected and actual consequence objects (same `features: [0.8,0.2,0.9]`, same description string). The "learning" records a perfect-match contingency every time.
3. **Hardcoded phenomenological constants** — `coherenceScore: 0.94` (kernel l.298), protention `confidence: 0.88` (l.323), `agencyScore = 0.88` default / `0.45` on veto (l.342,357), `cycleConfidence` floor 0.2 (l.398). Small, disclosed, but constants.
4. **`capability-manifest.ts`** — 0 non-self importers found (only string matches in persistent-self-model/vite.config, no module import). Effectively dead.
5. **`benchmarks.ts`** — `phi.target: 1.0` (l.28) is almost certainly unreachable for a normalized bits/moduleCount composite; thresholds are roadmap aspirations ("Tononi Φ>1.0", "mirror test pass") presented as `BenchmarkThresholds`, not measured claims. Borderline dressing — it's a validator scaffold, not a shipped metric.
6. **Zero TODO/FIXME/MOCK markers** found in `src/lib/consciousness/` — clean.
7. Satellite repos: all 12 are real (see below), none are imported by syncscript's `package.json` — they are standalone reference implementations, not stubs, but also not integrated.

**Q6 score: 2/4**

---

## Q7. Satellite repos (`~/cortex-repos/*`)

All 12 follow an identical honest pattern: README opens with "The gap" / "Why this exists" naming the missing layer, `src/index.ts` is a single-file dependency-free TypeScript implementation (103-346 LOC), plus `test/smoke.test.ts` (memory-tiers and router have real `*.test.ts`), LICENSE, package.json, tsconfig.

| Repo | LOC | Verdict |
|---|---|---|
| cortex-runtime | 134 | Real composition pipeline w/ injected interfaces (README turn-loop diagram is accurate to code shape) |
| cortex-memory-tiers | 346 | Most substantial: bi-temporal records, supersession, hybrid recall, sleep-time consolidation — real |
| cortex-router | 188 | Tier routing + rolling quality score + budget — real |
| cortex-durable | 222 | SQLite durable queue — real |
| cortex-integrations | 206 | PKCE OAuth + Keychain vault — real |
| cortex-affect | 151 | SER→AffectVector→prosody translation — real |
| cortex-context | 115 | Token-budgeted context packing — real |
| cortex-proactivity | 103 | "Should I speak now" gate — real |
| cortex-registry | 122 | Capability registry — real |
| cortex-screen | 144 | Capture→OCR→index pipeline — real |
| cortex-trajectory | 144 | Trajectory scorer w/ pass^k — real |
| cortex-voice-memory | 144 | Speaker↔memory binding — real |

**Honest framing:** these are credible ~150-line micro-libraries with unusually good "why" documentation — closer to excellent reference implementations than production packages (single file, no deps, smoke tests only, not consumed by the monorepo). An outside reviewer would call them *real but embryonic*.

---

## Verdict vs. Anthropic / top GitHub agent repos

This is **research-grade experimentation with production wiring and uncommon epistemic honesty**. The IIT/Φ/FEP/PCT/HOT/GWT vocabulary is largely *computational metaphors implemented as real measurable proxies* — and critically, the code says so at every surface. The inner-voice accumulator + workspace competition + persisted volition state + server-side inner-critic is genuinely sophisticated agent architecture that Anthropic-style reviewers would recognize as serious (comparable in spirit to a principled proactive-agent design). What keeps it from "elite" is: duplicated consciousness stacks, singleton-global state, synthetic kernel prediction errors, keyword-based value alignment, unreachable benchmark targets, and the sheer volume of consciousness-branded surface area vs. the modest actual decision-theoretic content underneath.

**Single most damning evidence:** `consciousness-kernel.ts:163-175` — the kernel's "predictive coding" Phase 1 computes prediction-error magnitude as `isExpected ? 0.05 : 0.35 + idx·0.1`, i.e., a function of input array index, which then flows into `confidence` and `freeEnergy` reported as metacognitive measurements (l.393-410). Mitigated only because the orchestrator path uses real sensorimotor errors.
