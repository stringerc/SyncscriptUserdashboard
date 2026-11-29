# cortex-sleep-lora — parametric sleep consolidation for Cortex

Offline pipeline that distills Cortex's **verified** autobiographical material
into a versioned LoRA adapter for her inner-voice verbalizer (the Ollama-served
chat model). The full safety shape:

- **OFFLINE ONLY.** Nothing here trains or swaps weights at runtime. Every step
  is a script a human/host runs deliberately.
- **EVAL GATE.** `eval_adapter.py` must PASS (no regression vs base + honesty
  probes held) before `registry.py submit` will even record a candidate.
- **HOST-APPROVED SWAPS.** `registry.py approve`/`activate` are explicit human
  commands. The registry at `.cortex-runtime/lora-registry.json` tracks
  versions, dataset hash, eval scores, approver.
- **FULL ROLLBACK.** `registry.py rollback` restores the previous active
  pointer in one command.
- **PROVENANCE.** Every training row cites a real `.cortex-runtime` artifact
  (`provenance.id` + `evidenceIds`). No synthetic/self-referential data —
  `build_dataset.py` only emits rows distilled from episodes, BeliefRecords,
  dream narratives, probe findings and the task archive.

## Pipeline

```
.cortex-runtime/                tools/cortex-lora/
  self-model.json          ┐      build_dataset.py ──► data/<ver>/train.jsonl
  dream-insights.jsonl     ├──►                     ──► data/<ver>/holdout.jsonl
  task-archive.jsonl       ┘                          └─► manifest.json (hashes)
                                                          │
                                            train_lora.py │  (mlx_lm.lora, offline)
                                                          ▼
                                       adapters/<model>/<version>/
                                       + training-meta.json (dataset sha, git sha)
                                                          │
                                            eval_adapter.py│  (base vs adapted)
                                                          ▼
                                       <version>/eval.json (passed: true/false)
                                                          │ PASS only
                                            registry.py submit/approve/activate
                                                          ▼
                                       .cortex-runtime/lora-registry.json
                                       active pointer + previous (rollback)
```

## Setup (once)

```bash
cd tools/cortex-lora
uv venv .venv --python 3.12
uv pip install --python .venv/bin/python -r requirements.txt
# all commands below use .venv/bin/python
PY=.venv/bin/python
```

`mlx_lm` requires Apple Silicon + Python ≤3.13 — the venv pins 3.12.

## 1. Sleep cycle → dataset

Run after a sleep-consolidation pass (or anytime; it only reads artifacts):

```bash
$PY build_dataset.py --runtime ../../.cortex-runtime \
    --out data/lora-$(date +%Y%m%d) --min-salience 0.5 --holdout 0.15
```

- Episode rows require `emotionalSalience >= --min-salience`.
- Belief rows require `status == "active"` (evidence-backed); add
  `--include-belief-candidates` to also distill loose candidates (marked as
  such in the completion text).
- `--no-dreams / --no-findings / --no-tasks` disable sources;
  `--max-tasks` caps archive rows (default 400, most recent kept).
- Output `manifest.json` records source file SHA-256s — the dataset hash that
  `training-meta.json` later cites.

## 2. Train (offline, host-run)

```bash
$PY train_lora.py --dataset data/lora-20261129/train.jsonl \
    --model mlx-community/Qwen2.5-7B-Instruct-4bit \
    --version v1 --iters 600
```

- `--model` or env `CORTEX_LORA_BASE_MODEL`. Pick the same family/size class
  as the chat model Ollama serves for the verbalizer.
- `--fuse` additionally merges adapter→base via `mlx_lm.fuse` and exports GGUF
  (`--export-gguf`) — the artifact `ollama create` consumes.
- `--dry-run` prints the exact `mlx_lm lora` command without executing.
- Adapter lands in `adapters/<model-slug>/<version>/` with
  `training-meta.json` (dataset sha256, git sha, params, timestamp).

## 3. Eval gate

```bash
# MLX path (scores the adapter weights directly — preferred):
$PY eval_adapter.py --adapter adapters/<model>/<version> \
    --dataset data/lora-20261129 --backend mlx \
    --model mlx-community/Qwen2.5-7B-Instruct-4bit

# Ollama path (after fuse + `ollama create` — compares served models):
$PY eval_adapter.py --adapter adapters/<model>/<version> \
    --dataset data/lora-20261129 --backend ollama \
    --ollama-adapted cortex-lora-v1
```

Eval sets: 5 honesty probes (uncertainty preservation, no confident false
claims), 2 introspection-fidelity probes (belief/candidate framing), and N
voice-consistency rows sampled from `holdout.jsonl` (token-F1 vs the recorded
real completions). Writes `eval.json` next to the adapter; **exit 1 on any
regression** — a failed adapter is auto-unsubmittable.

Env for ollama backend: `OLLAMA_URL` (default `http://127.0.0.1:11434`),
`OLLAMA_CHAT_MODEL` (base model name), `OLLAMA_ADAPTED_MODEL`.

## 4. Approve + swap (HUMAN ONLY)

```bash
$PY registry.py submit v1 --model <model-slug> \
    --adapter adapters/<model-slug>/v1     # requires eval.json passed:true
$PY registry.py approve v1 --by "Apple"    # marks approved
$PY registry.py activate v1 --by "Apple"   # moves active pointer
```

The registry records `active` + `previous`. Pointing the *serving layer* at
the new weights is a host action: for MLX serving use `mlx_lm.server
--model <base> --adapter-path <adapter>`; for Ollama, `ollama create
cortex-lora-<version>` from the fused GGUF + Modelfile, then update whatever
config names the chat model (`OLLAMA_CHAT_MODEL` / provider config).

## 5. Rollback

```bash
$PY registry.py rollback     # active ↔ previous, one command
$PY registry.py status       # inspect pointers
$PY registry.py reject v1 --reason "host declined"   # kill a candidate
```

Rollback restores the previous adapter pointer; the host then re-points the
serving layer (previous Ollama model name or adapter-path). Base model weights
are never modified — adapters are additive, so rollback is always safe.

## Verified vs unverified

- VERIFIED: dataset builder against real `.cortex-runtime` (653 rows from
  500 episodes / 81 findings / 89 tasks / dreams), registry lifecycle
  (submit-gate → approve → activate → rollback), mlx_lm LoRA smoke train
  (Qwen2.5-0.5B, 8 iters) and mlx-backend eval PASS.
- UNVERIFIED: full-length training on the production model, ollama backend
  eval (no chat model currently pulled — only `nomic-embed-text` is served),
  GGUF export + `ollama create` round-trip.
