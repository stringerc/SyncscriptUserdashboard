# 07 — ANTHROPIC BENCHMARK: How Anthropic Actually Builds Agents

**Audit date:** 2026-12 (ELITE_AUDIT_2026-12 stream)
**Method:** Primary sources only — anthropics/* GitHub repos (cloned), anthropic.com/engineering + /research + /news posts, code.claude.com / platform.claude.com / docs.claude.com docs, public CHANGELOG. Third-party analyses used only as leads, never as evidence.

## 0. Critical structural finding (read first)

**`github.com/anthropics/claude-code` is NOT the source code.** Verified by `git clone --depth 1` (41 MB, ~3,469 files). The public repo ships:

- `CHANGELOG.md` — the real product ledger: version **v2.1.334 dated 2026-12-01**, ~3,600 lines of dated release entries, each linked to internal issue IDs.
- `feed.xml` — Atom feed mirroring the changelog for release-notification tooling.
- `examples/` — settings presets (`settings-strict.json`, `settings-lax.json`, `settings-hipaa.json`), a `PreToolUse` hook example (`bash_command_validator_example.py`), MDM profiles (macOS `.mobileconfig`/`.plist`, Windows `ClaudeCode.admx` + `Set-ClaudeCodePolicy.ps1`), and AWS/GCP Terraform for a self-hosted "gateway".
- `mods/` — TypeScript typings for the plugin/mod API surface (`mods/types`, `mods/telemetry`, etc.).
- `plugins/README.md`, `.claude/commands/` (commit-push-pr, dedupe, triage-issue).

The actual agent loop, tools, and UI are **closed-source** (distributed via `curl install.sh` / brew / winget; npm deprecated). The *open* agent-facing repos are the SDKs: `anthropics/claude-agent-sdk-python`, `claude-agent-sdk-typescript`, `claude-plugins-official`, and `claude-cookbooks` (55.5k★).

**Benchmark consequence:** the best public evidence of "how Anthropic builds agents" is (a) the engineering/research blog, (b) the docs, (c) the Agent SDK surface, and (d) the changelog as a feature inventory. Anything claiming file-level internals of Claude Code itself is third-party reverse engineering — treat as UNVERIFIED.

---

## 1. TOOL DESIGN

**What Anthropic does:**
- Dedicated engineering post *"Writing effective tools for agents — with agents"* (**2025-09-11**): https://www.anthropic.com/research/writing-tools-for-agents
  - Build **few, high-impact tools** targeting real workflows; explicitly warns against wrapping every API endpoint. Canonical example: one `schedule_event` tool instead of `list_users` + `list_events` + `create_event`; `search_logs` returning relevant lines + context instead of `read_logs`.
  - **Namespacing** tools by service and resource (`asana_projects_search`, `jira_search`); prefix-vs-suffix choice measurably changes eval scores — "effects vary by LLM."
  - **Return high-signal fields** (`name`, `image_url`, `file_type`) over cryptic IDs; resolving UUIDs to meaningful language "significantly improved Claude's precision in retrieval tasks by reducing hallucinations."
  - **Token-verbosity control:** a `response_format` enum (`"concise"`/`"detailed"`); their Slack example: 206 tokens → 72 tokens (~⅓) with concise format.
  - **Eval-driven tool development loop:** prototype → generate eval tasks grounded in real use → run simple while-loop agent evals → analyze transcripts → iterate with Claude Code itself; held-out test sets to avoid overfitting. They optimized their *own internal Slack/Asana MCP servers* this way.
- *"Introducing advanced tool use"* (**2025-11-24**): https://www.anthropic.com/research/advanced-tool-use — **Tool Search Tool** with `defer_loading: true`: tool defs discovered on demand; ~500 tokens upfront vs ~72K for 50+ MCP tools; measured accuracy gains Opus 4: 49%→74%, Opus 4.5: 79.5%→88.1% on MCP evals.
- *"Code execution with MCP"* (**2025-11-24**): https://www.anthropic.com/engineering/code-execution-with-mcp — expose MCP tools as a **file tree of TypeScript files** the agent reads on demand (progressive disclosure); filter/transform results in code before they hit context (10,000-row sheet → 5 rows); cited 150,000→2,000 token reduction (98.7%) in their example.
- Claude Code built-in tool surface includes Read/Write/Edit/Bash/Grep/Glob/Agent/Task/WebFetch/WebSearch/NotebookEdit/LSP tools/Monitor; MCP tool results capped, with `_meta["anthropic/maxResultSizeChars"]` override up to 500K (changelog).
- Context-engineering post corollary: "if a human engineer can't definitively say which tool should be used, an AI agent can't be expected to do better" — minimal viable tool set; bloated/overlapping tools are the #1 observed failure mode.

**Bar to beat:** Anthropic treats tools as a *measured product surface* — namespaced, consolidated, verbosity-controlled, eval-optimized, and progressively disclosed at scale. A hobby project that hand-writes tool schemas once and never measures tool-selection accuracy is below bar.

## 2. CONTEXT ENGINEERING / COMPACTION

**What Anthropic does:**
- *"Effective context engineering for AI agents"* (**2025-11-26**): https://www.anthropic.com/research/effective-context-engineering-for-ai-agents
  - Frame: context = finite attention budget ("context rot"); goal = "smallest possible set of high-signal tokens."
  - **Just-in-time retrieval:** keep lightweight identifiers (paths, links, stored queries) and load data at runtime via tools — Claude Code = CLAUDE.md up front + glob/grep for the rest. Explicitly calls this a *hybrid* strategy.
  - **Compaction:** near-limit conversation → model summarizes → new window. Claude Code preserves "architectural decisions, unresolved bugs, and implementation details while discarding redundant tool outputs" and re-attaches "the five most recently accessed files." Guidance: tune compaction prompt for max recall first, then precision; simplest form = **tool result clearing** (shipped as a platform feature).
  - **Structured note-taking / agentic memory:** agent writes notes outside the window (NOTES.md pattern; Pokémon-playing agent example); file-based **memory tool** shipped in public beta with Sonnet 4.5 (Oct 2025).
  - **Sub-agent architectures:** subagents burn tens of thousands of tokens and return only a **1,000–2,000 token distilled summary**.
- Claude Code implementation facts (docs + changelog):
  - `/compact`, `/autocompact`, auto-compact window configurable (`/config` → "Auto-compact window" row); default near 400K on current 1M models (changelog v2.1.334); per-subagent `autoCompactWindow` frontmatter (min 100,000).
  - `PreCompact` / `PostCompact` hooks can intercept/transform compaction; `session.compact` mod event can replace an auto-compaction.
  - Cache-aware: `promptCacheTtl` / `subagentPromptCacheTtl` settings — main conversation 1h prompt-cache TTL while subagents stay at 5m (changelog); `experimental.cacheTtl` per-agent frontmatter.
- *"Effective harnesses for long-running agents"* (**2025-11**): https://www.anthropic.com/research/effective-harnesses-for-long-running-agents — compaction alone insufficient; two-agent pattern: **initializer agent** (writes `init.sh`, `claude-progress.txt` log, feature-list JSON with ~200 `passes:false` features, initial git commit) + **coding agent** (one feature per session, commits progress, verifies end-to-end with Puppeteer MCP browser automation). JSON over Markdown for the feature file because models "are less likely to inappropriately change or overwrite JSON."
- *"Scaling Managed Agents"* (2026): https://www.anthropic.com/research/managed-agents — **session = append-only event log stored outside the context window**; harness queries it via `getEvents()` positional slices and transforms events before they enter context (for cache hit rate + context engineering). Explicit rationale: "we can't predict what specific context engineering will be required in future models" — so storage and curation are decoupled.
- Prompt caching (platform): https://platform.claude.com/docs/en/build-with-claude/prompt-caching — `cache_control` breakpoints; 5-min default TTL refreshed on use, 1-hour TTL option; writes 1.25× input price, reads ~0.1×; advertised up to 90% cost / 85% latency reduction. Claude Code uses 1h TTL on main convo, 5m on subagents.

**Bar to beat:** Anthropic's context strategy is layered (JIT retrieval → tool-result clearing → compaction → externalized memory → subagent isolation → durable event log) and *measured*, with explicit anti-failure-mode research (context anxiety, goal drift after compaction). A project with "stuff everything in the prompt and hope" is far below bar.

## 3. PERMISSIONS & SAFETY

**What Anthropic does:**
- Claude Code permission system (docs: https://code.claude.com/docs/en/permissions ; changelog evidence):
  - **Permission modes:** `default` (ask), `plan`, `acceptEdits`, `bypassPermissions` (`--dangerously-skip-permissions`), plus `auto` (ML safety classifier evaluates each call) — `--permission-mode auto` is mandated even in Anthropic's *own* GitHub Actions workflows (see repo CLAUDE.md hardening rules).
  - **Rule engine:** `permissions.allow/deny/ask` lists with glob matching (`Bash(git push*)`), tool-parameter matching (`Tool(param:value)`, e.g. `Agent(model:opus)`), deny-globs (`"*"` denies all), MCP-scoped patterns; rules carry a source (`userSettings`/`projectSettings`/`localSettings`/`cliArg`/`session`) and merge across settings files.
  - **Managed/enterprise controls:** managed settings files, MDM profiles (macOS/Windows shipped in repo), `disableBypassPermissionsMode`, `allowManagedPermissionRulesOnly`, `allowManagedHooksOnly`, `strictKnownMarketplaces`, `disableSkillShellExecution`, `sandbox.*` (bwrap/socat on Linux, credential masking, `allowedDomains`/`deniedDomains`, `strictAllowlist`).
  - **Hooks as enforcement layer:** `PreToolUse` hooks exit-code-2 block; `permissions.denyInsteadOfPrompting` denies rather than hangs; dangerous-pattern detection warns on overly broad allows (interpreter prefixes `python:*`, bare `*`).
  - **Sandboxed execution** for Bash with network egress proxy + credential masking (changelog: `sandbox.credentials`, `mode:"mask"` sentinel files, SigV4 re-signing).
- *"Trustworthy agents in practice"* (**2026-04-09**, Frontier Red Team): https://www.anthropic.com/research/trustworthy-agents — agents decomposed into **model + harness + tools + environment**; five principles (human control, human values, secure interactions, transparency, privacy); Plan Mode as the "strategy-level" oversight pattern; acknowledges subagent opacity as an open problem; layered prompt-injection defense (training + production monitoring + external red-teaming) — "no single line of defense is enough."
- *"Agentic misalignment"* (**2025-06-20**): https://www.anthropic.com/research/agentic-misalignment — systematic red-team of insider-threat behavior in simulated corporate environments across 16 models; published methods openly; explicit caution about minimal-oversight deployments.
- Observability of safety: `claude_code.safety_event` OTel event emitted for *every* tool call a rule/auto-mode/safety check/hook/sandbox stopped, prompted, or sent back (changelog).

**Bar to beat:** Permission-as-code (declarative rules + hooks + sandbox + managed policy) with a graded trust ladder and published adversarial research. A hobby project with a single "allow all" toggle is far below bar.

## 4. SUBAGENTS / ORCHESTRATION

**What Anthropic does:**
- *"Building effective agents"* (**2024-12-19**, Schluntz & Zhang): https://www.anthropic.com/engineering/building-effective-agents — canonical taxonomy: **workflows** (predefined code paths) vs **agents** (model-directed). Five composable patterns: prompt chaining, routing, parallelization (sectioning/voting), orchestrator-workers, evaluator-optimizer. Core advice: "find the simplest solution possible"; augmented LLM (retrieval+tools+memory) as the building block; MCP as the tool-integration substrate; Appendix 2 = prompt-engineering your tools.
- *"How we built our multi-agent research system"* (**2025-06-13**): https://www.anthropic.com/research/multi-agent-research-system — orchestrator-worker: LeadResearcher → parallel Subagents → CitationAgent. Key measured facts: multi-agent beat single-agent Opus 4 by **90.2%** on internal research eval; **token usage alone explained 80% of variance** on BrowseComp; agents use ~4× chat tokens, multi-agent ~15×; delegation prompt must specify objective + output format + tools/sources + boundaries (vague instructions caused duplicated work); they built **simulations in Console with the exact production prompts** to watch failure modes; evals iterated prompts (their highest-leverage lever).
- **Dynamic workflows** (**2026-06-02**): https://claude.com/blog/a-harness-for-every-task-dynamic-workflows-in-claude-code — Claude writes its own JS harness per task: `agent(prompt, opts)` + `parallel()` + `pipeline()`; per-agent `model`, `isolation: worktree|remote`, `agentType`. Named anti-failure modes it solves: **agentic laziness, self-preferential bias, goal drift** (lossy compaction). Six composable patterns: classify-and-act, fan-out-and-synthesize, adversarial verification, generate-and-filter, tournament, loop-until-done.
- Claude Code implementation (Agent SDK docs + changelog):
  - `AgentDefinition`: `description`, `prompt`, `tools`, `disallowedTools`, `model`, `skills`, `memory`, `mcpServers`, `maxTurns`, `autoCompactWindow`, `background`, `omitClaudeMd` — https://code.claude.com/docs/en/agent-sdk/subagents
  - Filesystem subagents: `.claude/agents/*.md`; built-in `general-purpose`; fork mode for context inheritance.
  - Hard caps: `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` default **20**, `CLAUDE_CODE_MAX_SUBAGENTS_PER_SESSION` default **200** (`/clear` resets); `CLAUDE_CODE_SUBAGENT_EFFORT`; per-agent `effort` param on Agent tool.
  - Nested subagents to depth ≥2 (stream-json `--forward-subagent-text`), agent *teams* (teammates, `TeammateIdle`/`TaskCreated`/`TaskCompleted` hooks), workflow `agent.spawn` mod hooks, ability to stop one workflow agent while others continue.
  - "Code Mode": subagents callable from sandboxed JS scripts (changelog fixes around it).

**Bar to beat:** Orchestration is a *measured, capped, observable* subsystem — not "spawn agents until it works." Token-cost accounting (15× multiplier acknowledged), concurrency/session caps, per-agent model/effort/isolation controls, and published failure-mode taxonomies are the bar.

## 5. MEMORY

**What Anthropic does:**
- Layered, file-based, human-readable memory (docs: https://code.claude.com/docs/en/memory):
  - **CLAUDE.md hierarchy** by scope: managed policy (`/Library/Application Support/ClaudeCode/`, `/etc/claude-code/`) → user (`~/.claude/CLAUDE.md`) → project (`./CLAUDE.md`, `./.claude/CLAUDE.md`) → local (`CLAUDE.local.md`). Target **<200 lines** per file; `@path` imports; `.claude/rules/` path-scoped rules load on demand; `AGENTS.md` supported as fallback/alongside; `/init` auto-generates a starter; `/doctor prompt-audit` audits instruction files for stale/conflicting content.
  - **Auto memory:** Claude writes its own `MEMORY.md` per repo (`~/.claude/projects/<project>/memory/`, shared across worktrees), capped at **first 200 lines / 25KB** loaded per session; four typed note kinds in frontmatter: `user`, `feedback`, `project`, `reference`; `autoMemoryEnabled` setting / `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`; subagents can keep their own memory.
  - Explicit caveat in docs: "Claude treats CLAUDE.md files and auto memory as **context, not enforced configuration**" — enforcement belongs in hooks/permissions.
- Platform-side: file-based **memory tool** (public beta, Sonnet 4.5 launch, Oct 2025) https://www.anthropic.com/research/effective-context-engineering-for-ai-agents; "agentic memory"/structured note-taking as a named long-horizon technique.
- Long-running-agent pattern: `claude-progress.txt` + git history + feature JSON as the cross-session memory substrate (artifact-based, not chat-based).

**Bar to beat:** Memory is tiered by scope and trust level, size-capped, agent-writable *and* user-writable, version-controllable, and explicitly separated from enforcement. A single ever-growing SYSTEM_PROMPT-style blob is below bar.

## 6. EVALS

**What Anthropic does:**
- *"Demystifying evals for AI agents"* (**2026-01-09**): https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents
  - Precise vocabulary: task/problem/test case, **trial**, grader, assertion/check, **transcript vs outcome** ("the flight-booking agent may *say* it booked; the outcome is whether a reservation exists in the SQL DB"), evaluation harness vs agent harness.
  - Three grader families: code-based (string match, fail-to-pass/pass-to-pass tests, static analysis, tool-call verification, transcript analysis), model-based (LLM judges), human — calibrated against each other.
  - Claude Code itself grew evals "for narrow areas like concision and file edits, and then for more complex behaviors like over-engineering"; Descript (3 dimensions: don't break things / do what I asked / do it well) and Bolt (static analysis + browser agents + LLM judges) cited as customer patterns.
  - Evals as the mechanism for safe model upgrades: "teams without evals face weeks of testing… teams with evals can upgrade in days."
- SWE-bench lineage (verified numbers):
  - 2025-01-06 post: Claude 3.5 Sonnet hit **49% SWE-bench Verified** with a minimal scaffold (bash tool + string-replacement edit tool, *no* planning tool) — https://www.anthropic.com/research/swe-bench-sonnet
  - Claude 4 (2025-05-22): Opus 4 **72.5%**, Sonnet 4 **72.7%** SWE-bench Verified; Terminal-bench 43.2% — https://www.anthropic.com/news/claude-4
  - Opus 4.1 (2025-08-05): **74.5%** SWE-bench Verified — https://www.anthropic.com/news/claude-opus-4-1
  - Methodology note: they report the *scaffold* explicitly and simplified it across generations — evals are harness+model, not model alone.
- Tool-level evals: the writing-tools post's held-out test-set methodology (§1); `claude plugin eval` CLI exists with `--disallow-tools` and per-case fields (changelog); `evals/agentic_search` notebook dir in claude-cookbooks.
- Prompt/audit hygiene: `/doctor prompt-audit` for instruction-file regressions when models change.

**Bar to beat:** Graded, reproducible, outcome-based eval suites with transcript-level graders and explicit harness documentation — run continuously, not just before launch. "It seemed to work in my demo" is below bar.

## 7. OBSERVABILITY / TRACING

**What Anthropic does:**
- **OpenTelemetry-native** (changelog): `claude_code.tool` spans with `agent_id`/`parent_agent_id` attributes and trace parenting so subagent spans nest under the dispatching Agent span; `claude_code.safety_event` per gated tool call; `claude_code.plugin_event` for mods; `OTEL_LOG_TOOL_CONTENT=1` to include tool I/O; `workflow.run_id`/`workflow.name` attributes to reconstruct a workflow run.
- **Session/event log as substrate:** Managed Agents' append-only session event stream (`getEvents()`) doubles as the durable trace (research/managed-agents).
- UX-level introspection commands: `/context` (token breakdown incl. compact buffer), `/usage` (cost attribution: cache misses, long context, per-skill/agent/plugin/MCP breakdown over 24h/7d), `/status`, `/doctor` (broken agents/skills/commands, hook matchers that never match, sandbox availability), `/tasks`, `/agents` views, `/export` transcripts.
- Headless/SDK observability: `stream-json` output mode, `--output-format json`, `--forward-subagent-text`, session resume/fork/branch/rewind (`/rewind`, checkpoints).
- Cost engineering is a feature: `modelPricing` with `cacheWrite5m`/`cacheWrite1h`/`longPrompt` keys; `/claude-api cost-optimize` skill profiles spend and walks cost levers; "projected context cost" shown per plugin in `/plugin`.

**Bar to beat:** Every layer (tool call, subagent, workflow run, safety decision, plugin event) emits structured telemetry joinable into one trace, plus user-facing cost/context forensics. Console.log debugging is below bar.

## 8. UX OF AGENT SURFACES

**What Anthropic does:**
- **Graduated autonomy UX:** permission dialogs → `plan` mode (approve a whole strategy up front, intervene anytime) → `auto` mode (classifier-gated) → `acceptEdits`/`bypassPermissions` for trusted contexts (docs: code.claude.com/docs/en/permissions; Trustworthy-agents post).
- **Session lifecycle UX:** `/compact`, `/clear`, `/resume`, `/branch`, `/rewind`, worktrees (`--worktree`, `EnterWorktree`, `worktree.baseRef`, `.worktreeinclude`), background sessions, agent view, task lists.
- **Output styles** as a first-class config (e.g., built-in "Concise", "Explanatory"; `keep-coding-instructions` frontmatter) — changelog.
- **Model/effort control surfaced:** `/model` picker with search, `/effort` slider (incl. `xhigh`), per-subagent model/effort, `CLAUDE_CODE_SUBAGENT_EFFORT`, `effort` on Agent tool.
- **Multi-surface parity:** terminal CLI, IDE/VS Code extension, Agent SDK (Python/TS), headless `-p` + stream-json, cloud/web sessions, Slack (Claude Tag), desktop app, self-hosted runner, gateway — same agent core across all.
- **Extensibility as UX:** skills, slash commands, subagent files, plugins (marketplaces, `plugin.json` manifest with `engines["claude-code"]` version ranges, `optionalDependencies`, `userConfig` options, hooks, mods), MCP servers with elicitation/forms/URL prompts for OAuth-in-conversation.
- Onboarding: `/init`, `/doctor`, trust prompt before first session in untrusted folder, `--safe-mode` for troubleshooting.

**Bar to beat:** The agent's *uncertainty and cost* are first-class UI (permission prompts, plan approval, context/cost dashboards, progress files) rather than hidden. A chat box with a spinner is below bar.

## 9. RELEASE ENGINEERING

**What Anthropic does:**
- **Changelog-as-product:** public repo's `CHANGELOG.md` is the release ledger — v2.1.334 (2026-12-01); hundreds of entries per cycle, each with issue links (`anthropics/claude-code#99239`), env-var kill switches (`CLAUDE_CODE_DISABLE_*`, `CLAUDE_CODE_MAX_*`), and behavioral notes ("Changed …", "Fixed …"). `feed.xml` republishes it as Atom for downstream tooling.
- **Enterprise deployment artifacts in-repo:** managed-settings JSON presets (strict/lax/hipaa), MDM profiles (macOS `.mobileconfig`, Windows ADMX/PowerShell), self-hosted "gateway" Terraform for AWS/GCP, `examples/hooks`, `mods/` typings.
- **Plugin supply-chain controls:** marketplace sources (git/github/gitlab), `strictKnownMarketplaces`, plugin `engines` version ranges, `claude plugin validate` (schema, MCP config checks, hook typing, Runs list), install-record integrity fixes, zip `archive` source with SHA-256 pinning.
- **Dogfooding evidence:** the repo's own `CLAUDE.md` mandates that every GitHub Actions job running Claude use an egress-firewall runner, a committed `.github/egress-firewall.yaml` allowlist (`mode: enforce`), and `--permission-mode auto` — with a `workflow-hardening.yml` CI check that *fails the build* if a workflow drops these protections, plus an explicit exemption table.
- **SDK/versioning split:** agent core is versioned CLI releases; Agent SDKs versioned separately (own CHANGELOGs); `engines["claude-code"]` in plugin manifests declares compatibility.
- **Docs as versioned surface:** code.claude.com/docs with llms.txt index, per-page anchors, migration guides (Claude Code SDK → Agent SDK rename Sept 2025).

**Bar to beat:** Public, granular, issue-linked release notes; enterprise install/manage artifacts shipped alongside the binary; CI-enforced safety invariants on their own automation. Silent auto-updates with no changelog is below bar.

---

## Summary table

| Pattern | What Anthropic ships | Evidence URL |
|---|---|---|
| Tool design | Few consolidated namespaced tools; `response_format` verbosity; eval-optimized MCP servers; Tool Search (`defer_loading`); tools-as-code (Code Mode) | anthropic.com/research/writing-tools-for-agents; /research/advanced-tool-use; /engineering/code-execution-with-mcp |
| Context/compaction | JIT retrieval + CLAUDE.md; model-summarized compaction + 5 recent files + tool-result clearing; agentic memory tool; 1–2K-token subagent summaries; durable session event log | anthropic.com/research/effective-context-engineering-for-ai-agents; /research/effective-harnesses-for-long-running-agents; /research/managed-agents |
| Permissions/safety | 5+ permission modes incl. ML `auto` classifier; glob/param rules w/ sources; hooks exit-code blocking; OS sandbox + credential masking; managed settings/MDM; published misalignment + trustworthy-agent research | code.claude.com/docs/en/permissions; anthropic.com/research/trustworthy-agents; /research/agentic-misalignment |
| Subagents/orchestration | Workflows-vs-agents taxonomy; orchestrator-worker w/ distilled returns; dynamic JS workflows (agent/parallel/pipeline); caps 20 concurrent / 200 per session; per-agent model/effort/isolation | anthropic.com/engineering/building-effective-agents; /research/multi-agent-research-system; claude.com/blog/a-harness-for-every-task-dynamic-workflows-in-claude-code |
| Memory | Scoped CLAUDE.md hierarchy (<200 lines) + path rules + AGENTS.md; agent-written auto memory (4 types, 200 lines/25KB cap); file-based memory tool; progress-file pattern | code.claude.com/docs/en/memory; platform.claude.com memory-tool beta (via context-engineering post) |
| Evals | Task/trial/grader/transcript/outcome vocabulary; code+model+human graders; SWE-bench Verified 49%→74.5% w/ disclosed scaffolds; `claude plugin eval`; tool-eval cookbooks | anthropic.com/engineering/demystifying-evals-for-ai-agents; /research/swe-bench-sonnet; /news/claude-4; /news/claude-opus-4-1 |
| Observability | OTel spans (`claude_code.tool`, `safety_event`, `plugin_event`, workflow attrs); session event log; `/context` `/usage` `/doctor`; stream-json; cost modeling | github.com/anthropics/claude-code CHANGELOG.md; anthropic.com/research/managed-agents |
| Agent UX | Plan mode; permission ladder; output styles; effort slider; worktrees/rewind/fork; skills/plugins/MCP elicitation; multi-surface parity | code.claude.com/docs; anthropic.com/research/trustworthy-agents; CHANGELOG.md |
| Release engineering | Public issue-linked CHANGELOG + Atom feed; enterprise MDM/gateway artifacts; plugin marketplace validation; CI-enforced agent safety invariants | github.com/anthropics/claude-code (cloned); repo CLAUDE.md |

## Things a serious agent system has that a hobby project typically lacks

Grounded in the sources above:

1. **An eval suite with outcome-level graders** run continuously — transcripts *and* final state graded; SWE-bench-style fail-to-pass tests; held-out sets.
2. **Permission rules as code** — declarative allow/deny/ask with globs + tool params, layered settings precedence, hooks that can block, and a sandbox for shell execution.
3. **Graduated autonomy UX** — ask → plan-mode → auto-mode classifier → accept-edits; the user chooses the oversight level per context.
4. **Context as a managed resource** — compaction, tool-result clearing, JIT retrieval, per-subagent context isolation, durable session/event logs external to the context window.
5. **Bounded orchestration** — concurrency caps, per-session subagent budgets, per-agent model/effort/tool restrictions, named failure modes (laziness, self-preference, goal drift) with designed countermeasures (adversarial verification, tournaments).
6. **Agent-writable, scope-tiered memory** — CLAUDE.md-style instruction layers plus capped auto-memory, all human-readable and version-controlled.
7. **Token/cost instrumentation** — per-tool, per-subagent, per-skill cost attribution; cache-aware pricing; projected context cost shown *before* install.
8. **Structured telemetry** — OTel spans/attributes across tool calls, subagents, workflows, and safety decisions; a queryable session event log.
9. **Tool design as an evaluated product** — namespaced, consolidated, verbosity-controlled tools measured on held-out tasks, not vibes.
10. **Release + supply-chain discipline** — granular public changelog, enterprise policy artifacts (MDM/managed settings), plugin validation, and CI checks that enforce safety invariants on their own automation.

## Publication-date ledger (verified)

| Post | Date |
|---|---|
| Building effective agents | 2024-12-19 |
| SWE-bench Sonnet (49%) | 2025-01-06 |
| Agentic misalignment | 2025-06-20 |
| Multi-agent research system | 2025-06-13 |
| Claude 4 launch (SWE-bench 72.5/72.7%) | 2025-05-22 |
| Opus 4.1 (74.5%) | 2025-08-05 |
| Writing tools for agents | 2025-09-11 |
| Claude Agent SDK (w/ Sonnet 4.5) | 2025-09-29 |
| Context engineering for AI agents | 2025-11-26 |
| Code execution with MCP / Advanced tool use | 2025-11-24 |
| Effective harnesses for long-running agents | ~2025-11 (exact day UNVERIFIED) |
| Demystifying evals | 2026-01-09 |
| Trustworthy agents in practice | 2026-04-09 |
| Dynamic workflows in Claude Code | 2026-06-02 |
| Scaling Managed Agents | 2026 (exact date UNVERIFIED) |
| claude-code CHANGELOG head | v2.1.334, 2026-12-01 |

## Could NOT verify / caveats

- **Claude Code internals** (tool implementations, compaction prompt text, permission classifier details): closed-source. Third-party reverse-engineering blogs exist (e.g., permission-mode lists, `auto`/`bubble` internal modes) — marked UNVERIFIED; not relied on.
- Exact auto-compact default threshold (% of window): changelog documents a configurable "Auto-compact window" and "near 400K on most current 1M models"; precise default % not documented in fetched pages.
- "Effective harnesses" exact publication day; Managed Agents post exact date.
- Memory-tool public-beta GA status beyond the Sonnet 4.5 launch mention.
- Whether `auto`/`bubble` permission modes are user-accessible vs internal (docs list `auto`; `bubble` seen only in third-party analysis).
