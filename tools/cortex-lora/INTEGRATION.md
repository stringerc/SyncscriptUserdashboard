# INTEGRATION — where a future sleep-work hook would call build_dataset

**Status: NOT WIRED.** This documents exact integration points only. No existing
file was modified.

## The existing ~20-minute sleep-work listener

- `src/lib/consciousness/autonomous-consciousness.ts:185` —
  `SLEEP_WORK_INTERVAL_MS = 20 * 60 * 1000` gates the expensive sleep pass.
- `src/lib/consciousness/autonomous-consciousness.ts:260-264` — on each gated
  pass it invokes `this.sleepWorkListener?.({ dreamNarratives, episodes,
  sleepCycle })` with real dream narratives + the sleep-cycle's episodes.
- `vite.config.ts:3214` — `const reviseBeliefs = async (ctx) => {...}` is the
  current listener body (belief proposal → `sm.proposeBelief` honesty gate).
- `vite.config.ts:3284-3287` — registration site:

  ```ts
  getConsciousOrchestrator().getAutonomousConsciousness().setSleepWorkListener((ctx) => {
    void reviseBeliefs(ctx);
  });
  ```

## Recommended hook (dataset build ONLY — never train/swap)

Inside the same `setSleepWorkListener` callback at `vite.config.ts:~3285`, add
a second fire-and-forget call, e.g.:

```ts
void reviseBeliefs(ctx);
void maybeRebuildLoraDataset(ctx);   // NEW — spawns build_dataset.py
```

Constraints for that function:

- **Gate on novelty, not every cycle.** Rebuild only when `ctx.sleepCycle`
  exceeds the last-built cycle (persist last-built cycle in a small marker
  file, e.g. `.cortex-runtime/lora-dataset-state.json`), or every Nth cycle.
  `build_dataset.py` itself is cheap (reads JSON, writes JSONL) but spawning
  python from the vite process should be throttled.
- **Spawn, don't import:** `child_process.spawn('python3',
  ['tools/cortex-lora/build_dataset.py', '--runtime',
  '.cortex-runtime', '--out', 'data/lora-dataset'], { detached: true })`.
  Use the tool venv python if present: `tools/cortex-lora/.venv/bin/python`.
- **Offline boundary:** the hook may ONLY run `build_dataset.py` (read runtime
  artifacts → write JSONL). `train_lora.py`, `eval_adapter.py`, and
  `registry.py approve/activate` must remain manual host commands — nothing
  in vite.config.ts may invoke them.
- **Data is already on disk:** the builder reads `.cortex-runtime/self-model.json`
  (episodes, beliefs, dreamState.insights), `dream-insights.jsonl`,
  `task-archive.jsonl` — no in-memory plumbing needed; `ctx` is only needed for
  the cycle-gate counter.

## Environment variables

Already in repo:

- `OLLAMA_URL` — Ollama base URL, default `http://127.0.0.1:11434`
  (`src/lib/consciousness/persistent-self-model.ts:556`,
  `src/lib/cortex-agents/trace-search.ts:23`).
- `CORTEX_EMBED_MODEL` — embedding model for episode semantics, default
  `nomic-embed-text` (`persistent-self-model.ts:557-558`). Currently served by
  the local Ollama (verified: only `nomic-embed-text:latest` is pulled).

New vars this tooling introduces (document, don't wire):

- `CORTANA_EMBED_MODEL` — accepted alias for the embed model in the new scripts
  (builder doesn't embed; eval/training scripts honor it for completeness).
- `CORTEX_LORA_BASE_MODEL` — HF/MLX base model id for `train_lora.py`
  (e.g. `mlx-community/Qwen2.5-7B-Instruct-4bit`). Should match the family of
  whatever chat model the verbalizer uses.
- `OLLAMA_CHAT_MODEL` — name of the base chat model in Ollama for
  `eval_adapter.py --backend ollama`.
- `OLLAMA_ADAPTED_MODEL` — name of the fused/`ollama create`d adapted model
  for the same eval comparison.

Note: the inner-voice verbalizer currently calls the OpenAI-compatible
provider chain (`aiProviders`, `SELF_EXPRESSION_PROVIDER`, vite.config.ts:3219),
not Ollama directly — pointing a served adapter at her production voice path
is a separate host decision documented in `README.md` §4.
