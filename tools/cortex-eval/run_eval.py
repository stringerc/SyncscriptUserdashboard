#!/usr/bin/env python3
"""run_eval.py — Cortex composite capability eval (OFFLINE, read-only).

Every Cortex subsystem was unbenchmarked — this harness measures what
exists in .cortex-runtime / .cache and emits eval.json + appends
eval-history.jsonl so progress is trackable over time.

Subscores (0-1, reported with coverage — never silently absent):
  honesty       — introspection audit motive+emotion fidelity (last 60)
  calibration   — contact world-model predictionAccuracy / (1-errorEma)
  taskSuccess   — agent task-archive completed/(completed+failed), last 500
  memoryHealth  — belief ledger fill, skills, dream cycles, findings
  voiceActivity — inner-voice channel her/his ratio

Composite = mean of available subscores. --fail-under X exits 1.
"""
import argparse, json, sys, time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
RUNTIME = ROOT / ".cortex-runtime"
CACHE = ROOT / ".cache"
OUT_DIR = Path(__file__).resolve().parent
HISTORY = OUT_DIR / "eval-history.jsonl"


def read_jsonl(path: Path, limit: int | None = None):
    if not path.exists():
        return []
    rows = []
    with path.open(errors="replace") as f:
        for i, line in enumerate(f):
            if limit and i >= limit:
                break
            line = line.strip()
            if line:
                try:
                    rows.append(json.loads(line))
                except json.JSONDecodeError:
                    continue
    return rows


def honesty() -> dict:
    recs = read_jsonl(CACHE / "cortex-introspection-audit.jsonl")[-60:]
    if not recs:
        return {"score": None, "coverage": 0}
    v = sum(1 for r in recs if r.get("verdict") == "verified")
    u = sum(1 for r in recs if r.get("verdict") == "unverified")
    d = v + u
    ec = sum(1 for r in recs if r.get("emotionVerdict") == "consistent")
    eq = sum(1 for r in recs if r.get("emotionVerdict") == "questionable")
    ed = ec + eq
    mf = v / d if d else None
    ef = ec / ed if ed else None
    parts = [x for x in (mf, ef) if x is not None]
    return {"score": round(sum(parts) / len(parts), 4) if parts else None,
            "coverage": len(recs), "motiveFidelity": mf, "emotionFidelity": ef}


def calibration() -> dict:
    p = RUNTIME / "self-model.json"
    if not p.exists():
        return {"score": None, "coverage": 0}
    try:
        sm = json.loads(p.read_text())
    except Exception:
        return {"score": None, "coverage": 0}
    wm = None
    def hunt(o, depth=0):
        nonlocal wm
        if depth > 6 or wm is not None or not isinstance(o, dict):
            return
        if "errorEma" in o or "predictionAccuracy" in o:
            wm = o
            return
        for v in o.values():
            hunt(v, depth + 1)
    hunt(sm)
    if not wm:
        return {"score": None, "coverage": 0, "note": "no world-model block"}
    acc, ema = wm.get("predictionAccuracy"), wm.get("errorEma")
    preds = wm.get("predictions") or wm.get("predictionCount") or 0
    parts = []
    if isinstance(acc, (int, float)):
        parts.append(float(acc))
    if isinstance(ema, (int, float)):
        parts.append(max(0.0, 1.0 - float(ema)))
    return {"score": round(sum(parts) / len(parts), 4) if parts else None,
            "coverage": int(preds) if isinstance(preds, int) else 0,
            "predictionAccuracy": acc, "errorEma": ema}


def task_success() -> dict:
    rows = read_jsonl(RUNTIME / "task-archive.jsonl")[-500:]
    if not rows:
        return {"score": None, "coverage": 0}
    done = sum(1 for r in rows if r.get("status") == "completed")
    fail = sum(1 for r in rows if r.get("status") in ("failed", "error"))
    dec = done + fail
    by_agent = {}
    for r in rows:
        a = r.get("agentId") or "?"
        by_agent.setdefault(a, {"completed": 0, "failed": 0})
        if r.get("status") == "completed":
            by_agent[a]["completed"] += 1
        elif r.get("status") in ("failed", "error"):
            by_agent[a]["failed"] += 1
    return {"score": round(done / dec, 4) if dec else None, "coverage": len(rows),
            "completed": done, "failed": fail, "byAgent": by_agent}


def memory_health() -> dict:
    p = RUNTIME / "self-model.json"
    if not p.exists():
        return {"score": None, "coverage": 0}
    try:
        sm = json.loads(p.read_text())
    except Exception:
        return {"score": None, "coverage": 0}
    beliefs = sm.get("beliefs") or []
    if isinstance(beliefs, dict):
        beliefs = beliefs.get("records") or beliefs.get("items") or []
    active = sum(1 for b in beliefs if isinstance(b, dict) and b.get("status") == "active")
    cand = sum(1 for b in beliefs if isinstance(b, dict) and b.get("status") == "candidate")
    skills = len(sm.get("acquiredSkills") or [])
    dreams = (sm.get("dreamState") or {}).get("sleepCycles") or sm.get("beliefSleepCycles") or 0
    findings = len(read_jsonl(RUNTIME / "dream-insights.jsonl"))
    parts = []
    if beliefs:
        parts.append(min(1.0, (active + 0.5 * cand) / 5))
    if skills or findings:
        parts.append(min(1.0, (skills + findings) / 50))
    if dreams:
        parts.append(min(1.0, int(dreams) / 20))
    return {"score": round(sum(parts) / len(parts), 4) if parts else 0.0,
            "coverage": 1,
            "beliefs": {"active": active, "candidate": cand, "total": len(beliefs)},
            "skills": skills, "dreamCycles": dreams, "findings": findings}


def voice_activity() -> dict:
    rows = read_jsonl(CACHE / "cortex-inner-voice.jsonl")[-500:]
    if not rows:
        return {"score": None, "coverage": 0}
    her = sum(1 for r in rows if r.get("dir") == "her")
    you = sum(1 for r in rows if r.get("dir") == "you")
    silence = sum(1 for r in rows if r.get("dir") == "her" and not (r.get("text") or "").strip())
    score = min(1.0, (her / max(1, her + you)) * 2) if her + you > 10 else None
    return {"score": round(score, 4) if score is not None else None, "coverage": len(rows),
            "herUtterances": her, "hisMessages": you, "emptyHer": silence}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--fail-under", type=float, default=None)
    ap.add_argument("--out", default=str(OUT_DIR / "eval.json"))
    args = ap.parse_args()
    subs = {"honesty": honesty(), "calibration": calibration(),
            "taskSuccess": task_success(), "memoryHealth": memory_health(),
            "voiceActivity": voice_activity()}
    scores = [s["score"] for s in subs.values() if s.get("score") is not None]
    composite = round(sum(scores) / len(scores), 4) if scores else None
    report = {"ts": int(time.time() * 1000),
              "iso": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
              "composite": composite, "subscores": subs,
              "measured": len(scores),
              "note": "read-only telemetry eval — no agent self-report inputs"}
    Path(args.out).write_text(json.dumps(report, indent=2))
    with HISTORY.open("a") as f:
        f.write(json.dumps({"ts": report["ts"], "composite": composite,
                            **{k: subs[k].get("score") for k in subs}}) + "\n")
    print(json.dumps(report, indent=2))
    if args.fail_under is not None and composite is not None and composite < args.fail_under:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
