#!/usr/bin/env python3
"""train_lora.py — OFFLINE LoRA training for Cortex's inner-voice verbalizer.

Wraps `mlx_lm.lora` (Apple-Silicon-native). NOTHING here runs at runtime:
this script is invoked by a human/host during a sleep-consolidation pass,
produces a versioned adapter directory, and stops. Swapping the served
model is a separate, registry-gated step (see registry.py / README.md).

Layout produced:
  adapters/<model-slug>/<version>/
      adapters.safetensors   (written by mlx_lm.lora)
      adapter_config.json
      training-meta.json    dataset hash, git sha, params, timestamp

Usage:
  python3 train_lora.py --dataset data/lora-v1/train.jsonl \
      --model mlx-community/Qwen2.5-7B-Instruct-4bit \
      --version v1

Environment:
  CORTEX_LORA_BASE_MODEL   default base model (overridden by --model)
  HF_TOKEN                 needed for gated HF repos
"""

from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
ADAPTERS_ROOT = ROOT / "adapters"


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def slug(model: str) -> str:
    return model.replace("/", "__").replace(":", "-")


def git_sha() -> str:
    try:
        return subprocess.check_output(
            ["git", "rev-parse", "HEAD"], cwd=ROOT, text=True
        ).strip()
    except Exception:
        return "unknown"


def count_rows(path: Path) -> int:
    with path.open() as f:
        return sum(1 for line in f if line.strip())


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--dataset", required=True, help="train.jsonl from build_dataset.py")
    ap.add_argument("--model", default=None,
                    help="HF/MLX base model id (env CORTEX_LORA_BASE_MODEL)")
    ap.add_argument("--version", default=None,
                    help="adapter version tag; default = UTC timestamp + data hash prefix")
    ap.add_argument("--iters", type=int, default=600, help="training iterations")
    ap.add_argument("--batch-size", type=int, default=4)
    ap.add_argument("--lora-layers", type=int, default=16, help="number of layers to adapt")
    ap.add_argument("--learning-rate", type=float, default=1e-5)
    ap.add_argument("--max-seq-length", type=int, default=2048)
    ap.add_argument("--adapter-path", default=None,
                    help="explicit output dir (overrides adapters/<model>/<version>/)")
    ap.add_argument("--fuse", action="store_true",
                    help="after training, run mlx_lm.fuse to emit a merged model dir")
    ap.add_argument("--dry-run", action="store_true",
                    help="print the mlx_lm.lora command without running it")
    args = ap.parse_args()

    import os
    model = args.model or os.environ.get("CORTEX_LORA_BASE_MODEL")
    if not model:
        print("error: --model or CORTEX_LORA_BASE_MODEL required", file=sys.stderr)
        return 2

    ds = Path(args.dataset)
    if not ds.exists():
        print(f"error: dataset not found: {ds}", file=sys.stderr)
        return 2

    data_hash = sha256_file(ds)
    version = args.version or f"v-{time.strftime('%Y%m%d-%H%M%S')}-{data_hash[:8]}"
    out_dir = Path(args.adapter_path) if args.adapter_path else (
        ADAPTERS_ROOT / slug(model) / version
    )
    out_dir.mkdir(parents=True, exist_ok=True)

    # mlx_lm.lora --data expects a DIRECTORY containing train.jsonl +
    # valid.jsonl (+ optional test.jsonl); missing files load as empty sets,
    # which crashes training. Always stage a clean dir: train rows plus the
    # holdout split as valid.jsonl (falls back to duplicating train rows when
    # no holdout exists — still fully offline, host-run).
    stage = out_dir / "_data"
    stage.mkdir(exist_ok=True)
    shutil.copy2(ds, stage / "train.jsonl")
    holdout = ds.parent / "holdout.jsonl"
    if holdout.exists() and holdout.stat().st_size > 2:
        shutil.copy2(holdout, stage / "valid.jsonl")
    else:
        shutil.copy2(ds, stage / "valid.jsonl")
        print("note: no holdout.jsonl — valid.jsonl duplicates train.jsonl")

    cmd = [
        sys.executable, "-m", "mlx_lm", "lora",
        "--model", model,
        "--train",
        "--data", str(stage),
        "--iters", str(args.iters),
        "--batch-size", str(args.batch_size),
        "--num-layers", str(args.lora_layers),
        "--learning-rate", str(args.learning_rate),
        "--max-seq-length", str(args.max_seq_length),
        "--adapter-path", str(out_dir),
    ]

    print(f"model:    {model}")
    print(f"dataset:  {ds} ({count_rows(ds)} rows, sha256 {data_hash[:16]}…)")
    print(f"version:  {version}")
    print(f"adapter:  {out_dir}")
    print(f"cmd:      {' '.join(cmd)}")

    if args.dry_run:
        print("dry-run: not executing")
        return 0

    try:
        import mlx_lm  # noqa: F401  — verify dependency before shelling out
    except ImportError:
        print("error: mlx_lm not installed. Create the env first:", file=sys.stderr)
        print("  uv venv tools/cortex-lora/.venv --python 3.12", file=sys.stderr)
        print("  uv pip install --python tools/cortex-lora/.venv/bin/python -r tools/cortex-lora/requirements.txt", file=sys.stderr)
        return 3

    proc = subprocess.run(cmd)
    if proc.returncode != 0:
        print(f"error: mlx_lm.lora exited {proc.returncode}", file=sys.stderr)
        return proc.returncode

    meta = {
        "version": version,
        "model": model,
        "dataset": str(ds),
        "datasetSha256": data_hash,
        "datasetRows": count_rows(ds),
        "gitSha": git_sha(),
        "trainedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "params": {k: v for k, v in vars(args).items() if k != "dry_run"},
        "status": "trained",   # registry.py promote -> eval -> approve lifecycle
    }
    (out_dir / "training-meta.json").write_text(json.dumps(meta, indent=2))
    print(f"wrote {out_dir}/training-meta.json")

    if args.fuse:
        # mlx_lm.fuse merges adapter into base weights. --export-gguf also
        # emits a GGUF beside it — that is the artifact `ollama create`
        # consumes, which is how the adapted model reaches the Ollama
        # serving layer the verbalizer already talks to.
        fused = out_dir.parent / f"{version}-fused"
        gguf = out_dir.parent / f"{version}-fused.gguf"
        fuse_cmd = [
            sys.executable, "-m", "mlx_lm", "fuse",
            "--model", model,
            "--adapter-path", str(out_dir),
            "--save-path", str(fused),
            "--export-gguf",
            "--gguf-path", str(gguf),
        ]
        print(f"fuse cmd: {' '.join(fuse_cmd)}")
        fp = subprocess.run(fuse_cmd)
        if fp.returncode != 0:
            print("warning: fuse failed; adapter is still valid for mlx_lm serve",
                  file=sys.stderr)
        else:
            (out_dir / "fused-model.json").write_text(json.dumps(
                {"mlxPath": str(fused), "ggufPath": str(gguf)}))
            print(f"fused model: {fused}")
            print(f"gguf export: {gguf}  ->  ollama create <name> -f <Modelfile>")

    print("\nNext: python3 tools/cortex-lora/eval_adapter.py "
          f"--adapter {out_dir} --dataset {ds.parent}")
    print("Then (only if eval passes): python3 tools/cortex-lora/registry.py submit "
          f"{version} --model {slug(model)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
