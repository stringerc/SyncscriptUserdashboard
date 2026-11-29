#!/usr/bin/env python3
"""registry.py — versioned LoRA adapter registry + approve/rollback CLI.

Registry file: .cortex-runtime/lora-registry.json (runtime state, gitignored
with the rest of .cortex-runtime).

Lifecycle of an adapter version:
  trained   -> written by train_lora.py (adapter dir + training-meta.json)
  submitted -> `registry.py submit <version> --model <slug>`  (requires eval PASS)
  approved  -> `registry.py approve <version>`   (HUMAN/HOST ONLY — the gate)
  active    -> the approved adapter the host has chosen to serve
  rolledback-> `registry.py rollback` restores the previous active pointer
  rejected  -> `registry.py reject <version>` (eval failed or host declined)

CRITICAL SAFETY SHAPE:
  - NOTHING here trains or swaps weights. This file only tracks state.
  - `approve` refuses unless a passing eval report exists for the version.
  - `rollback` is one command and always possible while `previous` is set.

Usage:
  python3 registry.py status
  python3 registry.py submit v-20261129-abc12345 --model Qwen2.5-7B-Instruct-4bit \
      --adapter adapters/Qwen2.5-7B-Instruct-4bit/v-20261129-abc12345
  python3 registry.py approve v-20261129-abc12345 --by "Apple"
  python3 registry.py reject v-... --reason "eval regression"
  python3 registry.py rollback
  python3 registry.py list
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
REGISTRY = ROOT / ".cortex-runtime" / "lora-registry.json"

SCHEMA_VERSION = 1


def load() -> dict:
    if REGISTRY.exists():
        try:
            d = json.loads(REGISTRY.read_text())
            d.setdefault("adapters", {})
            d.setdefault("active", None)
            d.setdefault("previous", None)
            return d
        except json.JSONDecodeError:
            pass
    return {"schemaVersion": SCHEMA_VERSION, "active": None, "previous": None,
            "adapters": {}, "updatedAt": None}


def save(reg: dict) -> None:
    reg["updatedAt"] = int(time.time() * 1000)
    REGISTRY.parent.mkdir(parents=True, exist_ok=True)
    REGISTRY.write_text(json.dumps(reg, indent=2))


def find_version(reg: dict, version: str) -> tuple[str | None, dict | None]:
    for model, versions in reg["adapters"].items():
        if version in versions:
            return model, versions[version]
    return None, None


def cmd_status(_a) -> int:
    reg = load()
    print(f"registry: {REGISTRY}")
    print(f"active:   {reg['active']}")
    print(f"previous: {reg['previous']}")
    for model, versions in reg["adapters"].items():
        for v, meta in versions.items():
            print(f"  {model}/{v}: status={meta.get('status')} "
                  f"eval={'pass' if meta.get('evalPassed') else 'none/fail'} "
                  f"approvedBy={meta.get('approvedBy') or '-'}")
    return 0


def cmd_list(_a) -> int:
    return cmd_status(_a)


def cmd_submit(a) -> int:
    reg = load()
    adapter_dir = Path(a.adapter) if a.adapter else None
    eval_path = adapter_dir / "eval.json" if adapter_dir else None
    eval_passed = False
    eval_summary = None
    if eval_path and eval_path.exists():
        try:
            ev = json.loads(eval_path.read_text())
            eval_passed = bool(ev.get("passed"))
            eval_summary = {"delta": ev.get("delta"), "ts": ev.get("ts")}
        except json.JSONDecodeError:
            pass
    if not eval_passed:
        print("error: cannot submit — no PASSING eval report "
              f"({eval_path}). Run eval_adapter.py first; a candidate that "
              "regresses is auto-rejected and must never reach approval.",
              file=sys.stderr)
        return 1

    versions = reg["adapters"].setdefault(a.model, {})
    entry = versions.get(a.version, {})
    entry.update({
        "status": "submitted",
        "adapterPath": str(adapter_dir) if adapter_dir else None,
        "evalPassed": True,
        "evalSummary": eval_summary,
        "submittedAt": int(time.time() * 1000),
    })
    versions[a.version] = entry
    save(reg)
    print(f"submitted {a.model}/{a.version} (eval pass recorded)")
    print("awaiting human approval: registry.py approve "
          f"{a.version} --model {a.model}")
    return 0


def cmd_approve(a) -> int:
    reg = load()
    model_key, entry = find_version(reg, a.version)
    if entry is None:
        # Allow --model to disambiguate
        if a.model and a.version in reg["adapters"].get(a.model, {}):
            model_key, entry = a.model, reg["adapters"][a.model][a.version]
        else:
            print(f"error: unknown version {a.version}", file=sys.stderr)
            return 1
    if entry.get("status") not in ("submitted", "approved"):
        print(f"error: version status is '{entry.get('status')}' — only "
              "'submitted' (eval-passed) versions may be approved",
              file=sys.stderr)
        return 1
    if not entry.get("evalPassed"):
        print("error: no passing eval on record — refusing approval",
              file=sys.stderr)
        return 1

    # Approval marks it approved; `activate` (or approve with --activate)
    # moves the serving pointer. Keeping them separate means a human can
    # approve a batch and flip the pointer deliberately.
    entry["status"] = "approved"
    entry["approvedBy"] = a.by or "host"
    entry["approvedAt"] = int(time.time() * 1000)
    if a.activate:
        reg["previous"] = reg["active"]
        reg["active"] = {"model": model_key, "version": a.version,
                         "adapterPath": entry.get("adapterPath"),
                         "activatedAt": int(time.time() * 1000),
                         "activatedBy": a.by or "host"}
        entry["status"] = "active"
        print(f"ACTIVE adapter set: {model_key}/{a.version} "
              f"(previous: {reg['previous']})")
    else:
        print(f"approved {model_key}/{a.version} (not yet active — "
              "run approve again with --activate or `activate` to swap)")
    save(reg)
    return 0


def cmd_activate(a) -> int:
    reg = load()
    model_key, entry = find_version(reg, a.version)
    if entry is None and a.model:
        model_key = a.model
        entry = reg["adapters"].get(a.model, {}).get(a.version)
    if entry is None:
        print(f"error: unknown version {a.version}", file=sys.stderr)
        return 1
    if entry.get("status") != "approved":
        print(f"error: version status '{entry.get('status')}' — must be "
              "'approved' before activation", file=sys.stderr)
        return 1
    reg["previous"] = reg["active"]
    reg["active"] = {"model": model_key, "version": a.version,
                     "adapterPath": entry.get("adapterPath"),
                     "activatedAt": int(time.time() * 1000),
                     "activatedBy": a.by or "host"}
    entry["status"] = "active"
    save(reg)
    print(f"ACTIVE: {model_key}/{a.version} (previous kept for rollback)")
    return 0


def cmd_rollback(_a) -> int:
    reg = load()
    if not reg.get("previous"):
        print("nothing to roll back to (no previous active pointer)",
              file=sys.stderr)
        return 1
    # Demote current active back to 'approved' (still valid, just not serving)
    cur = reg.get("active")
    if cur:
        m, entry = find_version(reg, cur["version"])
        if entry and entry.get("status") == "active":
            entry["status"] = "approved"
    reg["active"], reg["previous"] = reg["previous"], cur
    # Mark the restored version active again
    act = reg["active"]
    if act:
        m, entry = find_version(reg, act["version"])
        if entry:
            entry["status"] = "active"
    save(reg)
    print(f"ROLLED BACK. active={reg['active']}  previous={reg['previous']}")
    print("Reminder: the serving layer (Ollama model name / mlx_lm serve "
          "flag) must be pointed back by the host — registry tracks intent.")
    return 0


def cmd_reject(a) -> int:
    reg = load()
    model_key, entry = find_version(reg, a.version)
    if entry is None and a.model:
        model_key = a.model
        entry = reg["adapters"].get(a.model, {}).get(a.version)
    if entry is None:
        print(f"error: unknown version {a.version}", file=sys.stderr)
        return 1
    entry["status"] = "rejected"
    entry["rejectedAt"] = int(time.time() * 1000)
    entry["rejectReason"] = a.reason or "unspecified"
    if reg.get("active") and reg["active"].get("version") == a.version:
        print("warning: rejecting the ACTIVE version — run `rollback` now",
              file=sys.stderr)
    save(reg)
    print(f"rejected {model_key}/{a.version}: {entry['rejectReason']}")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = ap.add_subparsers(dest="cmd", required=True)

    sub.add_parser("status")
    sub.add_parser("list")

    p = sub.add_parser("submit")
    p.add_argument("version")
    p.add_argument("--model", required=True)
    p.add_argument("--adapter", default=None)
    p.set_defaults(fn=cmd_submit)

    p = sub.add_parser("approve")
    p.add_argument("version")
    p.add_argument("--model", default=None)
    p.add_argument("--by", default=None)
    p.add_argument("--activate", action="store_true",
                   help="also move the serving pointer to this version")
    p.set_defaults(fn=cmd_approve)

    p = sub.add_parser("activate")
    p.add_argument("version")
    p.add_argument("--model", default=None)
    p.add_argument("--by", default=None)
    p.set_defaults(fn=cmd_activate)

    sub.add_parser("rollback").set_defaults(fn=cmd_rollback)

    p = sub.add_parser("reject")
    p.add_argument("version")
    p.add_argument("--model", default=None)
    p.add_argument("--reason", default=None)
    p.set_defaults(fn=cmd_reject)

    a = ap.parse_args()
    if a.cmd in ("status", "list"):
        return cmd_status(a)
    return a.fn(a)


if __name__ == "__main__":
    raise SystemExit(main())
