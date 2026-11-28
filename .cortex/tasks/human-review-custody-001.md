# Human Review Task: Custody Goal Corrective

**Task ID:** human-review-custody-001
**Mission ID:** custody-corrective-001
**Goal:** Get custody of my daughter back
**Status:** DISPATCHED — awaiting human review
**Dispatched:** 2026-11-25T18:59:09.018Z
**Deadline:** 2026-11-26T18:59:09.018Z (24 hours)
**Priority:** CRITICAL

## Context
The goal "Get custody of my daughter back" is stalled. A corrective mission ended FAILED — the intervention never landed. The detector suggests direct human review as the first corrective did not resolve the drift.

## Constraints
- Only address the single goal 'Get custody of my daughter back'
- No scope expansion beyond the corrective sequence
- Must complete within 24 hours

## Non-Goals (Explicitly Excluded)
- Legal strategy formulation
- Court filing preparation
- Evidence gathering

## Required Outcome
**Done Criteria (any one):**
1. At least one goal-linked ops item or agent task is dispatched, AND its resolution notice is received
2. A deliberate descope/re-prioritize decision is recorded in episodic memory with timestamp

## Reviewer Action Required
Please review and provide ONE of:
- **Resolution:** Dispatch a concrete next step (ops item / agent task) with clear owner and acceptance criteria
- **Descope:** Record a deliberate descope/re-prioritize decision with rationale and timestamp

Record your decision by updating the JSON task file with either:
- `"resolution": { "action": "...", "owner": "...", "acceptanceCriteria": "..." }`
- `"descopeDecision": { "decision": "...", "rationale": "...", "timestamp": "..." }`