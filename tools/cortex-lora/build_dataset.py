#!/usr/bin/env python3
"""build_dataset.py — Cortex sleep-consolidation dataset builder (OFFLINE).

Reads verified artifacts from .cortex-runtime and emits JSONL prompt/completion
pairs for LoRA distillation of her inner-voice verbalizer. Every row carries a
`provenance` block pointing back at the real artifact it was distilled from —
the same evidence discipline as her belief ledger. No synthetic data is
generated: every completion is verbatim (or a deterministic trim of) a real
recorded artifact.

Sources (all real files under .cortex-runtime):
  - self-model.json
      narrativeIdentity.lifeStoryEpisodes[]   -> episode rows
      beliefs[]                                -> belief rows (evidence-gated)
      dreamState.insights[]                    -> dream rows (sourceEpisodeId)
      narrativeIdentity.lastDreamNarratives    -> dream rows (fallback)
  - dream-insights.jsonl                       -> probe-finding rows (hyp-*)
  - task-archive.jsonl                         -> completed-task rows

Output:
  <out>/train.jsonl     prompt/completion rows
  <out>/holdout.jsonl   held-out rows for eval_adapter.py (voice consistency)
  <out>/manifest.json   row counts, source hashes, filter params

Usage:
  python3 build_dataset.py --runtime .cortex-runtime --out data/lora-v1 \
      --min-salience 0.5 --holdout 0.15 --seed 7
"""

from __future__ import annotations

import argparse
import hashlib
import json
import random
import sys
from pathlib import Path

# Compact stand-in for the inner-voice state block the verbalizer actually
# sees (vite.config.ts inner-voice system prompt ~line 3112). Kept short so
# each training row stays cheap; the point is grounding format, not the full
# prompt. The JSON contract MUST match what the serving path sends the
# mlx-lora provider (vite.config.ts generateSelfExpression compact branch) —
# completions are wrapped in {"say": ...} so train/serve/inference agree.
STATE_PREAMBLE = (
    "You are Cortex's inner voice — direct, first person, honest, no filler, "
    "no status-report tone. Report uncertainty as uncertainty. Speak FROM "
    "inner state, never narrate the numbers. "
    'JSON only: {"say":"<sentence>"|null,"why":"<short reason>"}.'
)

MAX_TEXT = 600  # chars; episodes can be long, completions stay utterance-sized


def jload(path: Path, default):
    try:
        return json.loads(path.read_text())
    except Exception:
        return default


def jlines(path: Path):
    if not path.exists():
        return
    with path.open() as f:
        for i, line in enumerate(f):
            line = line.strip()
            if not line:
                continue
            try:
                yield i, json.loads(line)
            except json.JSONDecodeError:
                continue


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def trim(text: str, n: int = MAX_TEXT) -> str:
    text = " ".join(str(text or "").split())
    return text if len(text) <= n else text[: n - 1].rstrip() + "…"


def state_block(**fields) -> str:
    """Serialize a compact inner-state context for the prompt side."""
    parts = [f"{k}: {v}" for k, v in fields.items() if v not in (None, "", [], {})]
    return " | ".join(parts)


def row(prompt: str, completion: str, kind: str, rid: str, **prov) -> dict:
    return {
        "prompt": prompt,
        "completion": completion,
        "provenance": {"kind": kind, "id": rid, **prov},
    }


# ── Source extractors ──────────────────────────────────────────────────────


def episodes_from_self_model(sm: dict, min_salience: float):
    eps = (sm.get("narrativeIdentity") or {}).get("lifeStoryEpisodes") or []
    for e in eps:
        if not isinstance(e, dict):
            continue
        sal = float(e.get("emotionalSalience") or 0)
        if sal < min_salience:
            continue
        summary = str(e.get("summary") or "").strip()
        if not summary:
            continue
        # Inner-voice episodes record her actual utterance as
        # 'She said: "..."' — strip the wrapper so completion is her words.
        completion = summary
        for prefix in ("She said:", "she said:", "She said"):
            if completion.startswith(prefix):
                completion = completion[len(prefix):].strip().strip('"').strip()
                break
        if not completion:
            continue
        prompt = state_block(
            session=e.get("sessionReference"),
            valence=e.get("affectiveValence"),
            salience=e.get("emotionalSalience"),
            agency=e.get("agencyAttribution"),
            context="recent autobiographical episode",
        )
        yield row(
            f"{STATE_PREAMBLE}\n\nState — {prompt}\n\nSpeak.",
            trim(completion, 300),
            "episode",
            str(e.get("id") or f"ep-{len(summary)}"),
            evidenceIds=[str(e.get("id"))] if e.get("id") else [],
            timestamp=e.get("timestamp"),
        )


def beliefs_from_self_model(sm: dict, include_candidates: bool):
    beliefs = sm.get("beliefs") or []
    for b in beliefs:
        if not isinstance(b, dict):
            continue
        status = str(b.get("status") or "candidate")
        evidence = [str(x) for x in (b.get("evidenceIds") or [])]
        # Same gate as proposeBelief: 'active' requires evidence; candidates
        # are opt-in via flag and are marked as such in provenance.
        if status != "active" and not (include_candidates and status == "candidate"):
            continue
        statement = str(b.get("statement") or "").strip()
        if not statement:
            continue
        completion = statement if statement.endswith(".") else statement + "."
        if status == "candidate":
            completion = f"(loose candidate, not yet knowledge) {completion}"
        prompt = state_block(
            subject=b.get("subject"),
            confidence=b.get("confidence"),
            source=b.get("source"),
            evidence=", ".join(evidence[:4]) or "none",
            context="belief formed during sleep consolidation",
        )
        yield row(
            f"{STATE_PREAMBLE}\n\nState — {prompt}\n\nName what you now believe, revisably.",
            trim(completion, 300),
            "belief",
            str(b.get("id") or hashlib.sha1(statement.encode()).hexdigest()[:12]),
            status=status,
            evidenceIds=evidence,
            sleepCycle=b.get("sleepCycle"),
        )


def dreams_from_self_model(sm: dict):
    ds = sm.get("dreamState") or {}
    insights = ds.get("insights") if isinstance(ds, dict) else []
    seen = set()
    for d in insights or []:
        if not isinstance(d, dict):
            continue
        narrative = str(d.get("narrative") or "").strip()
        if not narrative or narrative in seen:
            continue
        seen.add(narrative)
        src = d.get("sourceEpisodeId")
        prompt = state_block(
            dreamId=d.get("id"),
            sourceEpisode=src,
            context="counterfactual dream recombination of a real episode",
        )
        yield row(
            f"{STATE_PREAMBLE}\n\nState — {prompt}\n\nWhat did the dream recombine?",
            trim(narrative, 400),
            "dream",
            str(d.get("id") or f"dream-{len(seen)}"),
            sourceEpisodeId=src,
            generatedAt=d.get("generatedAt"),
        )
    # Fallback: bare last-dream narratives (no per-dream id) still carry
    # dream-level provenance via dreamState.generatedTotal ordering.
    for i, n in enumerate((sm.get("narrativeIdentity") or {}).get("lastDreamNarratives") or []):
        n = str(n or "").strip()
        if not n or n in seen:
            continue
        seen.add(n)
        yield row(
            f"{STATE_PREAMBLE}\n\nState — context: last dream narrative\n\nWhat did the dream recombine?",
            trim(n, 400),
            "dream",
            f"last-dream-{i}",
        )


def findings_from_jsonl(runtime: Path):
    for _ln, d in jlines(runtime / "dream-insights.jsonl") or []:
        if not isinstance(d, dict):
            continue
        claim = str(d.get("claim") or "").strip()
        if not claim:
            continue
        conf = d.get("confidence")
        prompt = state_block(
            findingId=d.get("id"),
            confidence=conf,
            status=d.get("status"),
            context="hypothesis earned by an overnight probe",
        )
        completion = claim if claim.endswith(".") else claim + "."
        yield row(
            f"{STATE_PREAMBLE}\n\nState — {prompt}\n\nWhat did your probe find?",
            trim(completion, 300),
            "finding",
            str(d.get("id") or "hyp-unknown"),
            evidence=str(d.get("evidence") or "")[:200],
            status=d.get("status"),
        )


def tasks_from_jsonl(runtime: Path, min_confidence: float = 0.0):
    for _ln, t in jlines(runtime / "task-archive.jsonl") or []:
        if not isinstance(t, dict):
            continue
        if str(t.get("status") or "") != "completed":
            continue
        result = t.get("result") or {}
        # Prefer lessons learned; fall back to cluster/error summary fields.
        text = ""
        if isinstance(result, dict):
            for key in ("lessons", "summary", "clusters", "errors", "notes"):
                v = result.get(key)
                if v:
                    text = trim(json.dumps(v) if not isinstance(v, str) else v, 300)
                    break
        if not text:
            continue
        prompt = state_block(
            taskId=t.get("id"),
            agent=t.get("agentName") or t.get("agentId"),
            kind=t.get("kind"),
            title=trim(t.get("title") or "", 120),
            context="completed autonomous task from the archive",
        )
        yield row(
            f"{STATE_PREAMBLE}\n\nState — {prompt}\n\nWhat did the task turn up?",
            text,
            "task",
            str(t.get("id") or "task-unknown"),
            agentId=t.get("agentId"),
            finishedAt=t.get("finishedAt"),
        )


def deliberations_from_jsonl(runtime: Path, max_rows: int = 300):
    """Inner-voice deliberation traces -> prompt/completion rows.

    self-expression records: completion is her chosen utterance (`said`),
    prompt carries the situation (direct contact vs spontaneous) plus a
    trimmed slice of her own reasoning as state — she learns to turn
    deliberation into voice, not to recite chain-of-thought.
    self-expression-critique records: completion is the revised reply,
    prompt carries the proposal + the critic's issue — she learns
    self-correction, the highest-value signal in the file.
    """
    n = 0
    for _ln, d in jlines(runtime / "deliberation.jsonl") or []:
        if not isinstance(d, dict) or n >= max_rows:
            continue
        kind = str(d.get("kind") or "")
        said = str(d.get("said") or "").strip()
        if kind == "self-expression" and said:
            prompt = state_block(
                channel="inner-voice",
                direct=bool(d.get("direct")),
                reasoningDepth=d.get("dscore"),
                situation=("he spoke to her directly" if d.get("direct") else "she spoke first, unprompted"),
                context="her own deliberation before speaking",
            )
            yield row(
                f"{STATE_PREAMBLE}\n\nState — {prompt}\n\nWhat does she say?",
                trim(said, 300),
                "deliberation",
                f"delib-{d.get('ts') or n}",
                dscore=d.get("dscore"),
                timestamp=d.get("ts"),
            )
            n += 1
        elif kind == "self-expression-critique":
            # Reconstruct the revision: the critique record stores the
            # proposal; the NEXT self-expression record is not linkable,
            # so train on proposal->issue awareness via completion = the
            # issue-aware rewrite when present in `said`, else skip.
            issue = str(d.get("issue") or "").strip()
            proposed = str(d.get("proposedSay") or "").strip()
            revised = said  # critique rows may carry the revised utterance in said
            if proposed and revised and revised != proposed:
                prompt = state_block(
                    channel="inner-voice-critique",
                    issue=trim(issue, 160),
                    context="her inner critic flagged this reply before it reached him",
                )
                yield row(
                    f"{STATE_PREAMBLE}\n\nState — {prompt}\n\nWhat should she say instead?",
                    trim(revised, 300),
                    "critique",
                    f"crit-{d.get('ts') or n}",
                    issue=issue[:160],
                    timestamp=d.get("ts"),
                )
                n += 1


# ── Driver ─────────────────────────────────────────────────────────────────


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--runtime", default=".cortex-runtime", help="path to .cortex-runtime")
    ap.add_argument("--out", default="data/lora-dataset", help="output dir for JSONL")
    ap.add_argument("--min-salience", type=float, default=0.45,
                    help="min emotionalSalience for episode rows (0-1)")
    ap.add_argument("--include-belief-candidates", action="store_true",
                    help="include 'candidate' beliefs (marked loose in completion)")
    ap.add_argument("--no-dreams", action="store_true")
    ap.add_argument("--no-findings", action="store_true")
    ap.add_argument("--no-tasks", action="store_true")
    ap.add_argument("--no-deliberations", action="store_true")
    ap.add_argument("--max-deliberations", type=int, default=300,
                    help="cap deliberation/critique rows from deliberation.jsonl")
    ap.add_argument("--max-tasks", type=int, default=400,
                    help="cap task rows (archive is large; most recent N kept)")
    ap.add_argument("--holdout", type=float, default=0.15,
                    help="fraction of rows held out for eval (0 disables)")
    ap.add_argument("--seed", type=int, default=7)
    args = ap.parse_args()

    runtime = Path(args.runtime)
    if not runtime.is_dir():
        print(f"error: runtime dir not found: {runtime}", file=sys.stderr)
        return 2

    sm = jload(runtime / "self-model.json", {})
    rows = []
    rows += list(episodes_from_self_model(sm, args.min_salience))
    rows += list(beliefs_from_self_model(sm, args.include_belief_candidates))
    if not args.no_dreams:
        rows += list(dreams_from_self_model(sm))
    if not args.no_findings:
        rows += list(findings_from_jsonl(runtime))
    if not args.no_tasks:
        tasks = list(tasks_from_jsonl(runtime))
        rows += tasks[-args.max_tasks:] if args.max_tasks else tasks
    if not args.no_deliberations:
        rows += list(deliberations_from_jsonl(runtime, args.max_deliberations))

    # Deterministic dedupe on (prompt, completion); keep first provenance.
    seen, deduped = set(), []
    for r in rows:
        key = (r["prompt"], r["completion"])
        if key in seen:
            continue
        seen.add(key)
        deduped.append(r)
    rows = deduped

    # Serve-contract wrap: production parses {"say": ...} via extractSayJson.
    # Completions above are bare utterances; wrap them so the adapter learns
    # the exact envelope the inner-voice path expects (partial contract is
    # fine — missing fields fall back to defaults downstream).
    for r in rows:
        r["completion"] = json.dumps({"say": r["completion"]}, ensure_ascii=False)

    rng = random.Random(args.seed)
    rng.shuffle(rows)
    n_hold = int(len(rows) * args.holdout) if args.holdout > 0 else 0
    holdout, train = rows[:n_hold], rows[n_hold:]

    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    for name, subset in (("train.jsonl", train), ("holdout.jsonl", holdout)):
        with (out / name).open("w") as f:
            for r in subset:
                f.write(json.dumps(r, ensure_ascii=False) + "\n")

    kinds = {}
    for r in rows:
        kinds[r["provenance"]["kind"]] = kinds.get(r["provenance"]["kind"], 0) + 1
    manifest = {
        "runtime": str(runtime),
        "params": vars(args),
        "counts": {"total": len(rows), "train": len(train), "holdout": len(holdout), "byKind": kinds},
        "sourceHashes": {
            p.name: sha256_file(p)
            for p in (runtime / "self-model.json", runtime / "dream-insights.jsonl",
                      runtime / "task-archive.jsonl")
            if p.exists()
        },
        "provenancePolicy": "every row cites a real .cortex-runtime artifact id; no synthetic completions",
    }
    (out / "manifest.json").write_text(json.dumps(manifest, indent=2))

    print(f"rows: {len(rows)} total | {len(train)} train | {len(holdout)} holdout")
    print(f"by kind: {kinds}")
    print(f"wrote {out}/train.jsonl, holdout.jsonl, manifest.json")
    if rows:
        sample = rows[0]
        print("\nsample row:")
        print(json.dumps(sample, ensure_ascii=False, indent=2)[:900])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
