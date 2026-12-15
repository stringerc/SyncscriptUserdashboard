# Gumroad Catalog Audit — goal-1m-revenue / WISH-029

*Audited 2026-12-15 via Gumroad API (creator: syncmaster1, USD, can_publish:true, email confirmed). 15 published products.*

## Catalog inventory

| # | Product | Price | Cluster |
|---|---------|-------|---------|
| 1 | AI Listing Hook Pack: 50 Opening Lines (real estate) | $12 | RE-marketing |
| 2 | The Sovereign Real Estate OS & Marketing Engine | $47 | RE-marketing (flagship) |
| 3 | AI Listing Descriptions That Convert (100+ prompts) | $24 | RE-marketing |
| 4 | Build a Real Voice AI Agent: STT→LLM→TTS Kit | $49 | Dev/AI |
| 5 | Ship 10x Faster: Agentic Coding Starter System | $39 | Dev/AI |
| 6–14 | *Mastery series* (Redis, Postgres, Observability, Linux, K8s Debug, IaC, Docker, CI/CD, AI/ML Platform) | $27 ×9 | Dev-infra |
| 15 | 100 Production-Ready Terminal Scripts for AI/ML Engineers | $17 | Dev/AI |

## Verdicts (keep / kill / fix)

**KEEP — the defensible core:**
- **Sovereign Real Estate OS ($47)** — highest price, most differentiated, targets a buyer with money (agents/brokers). This is the flagship candidate.
- **Agentic Coding Starter System ($39)** + **Voice AI Agent Kit ($49)** — aligned with the agentic-coding wave; Cortex itself is the proof artifact. Highest credibility-per-dollar.
- **Mastery series ($27 ×9)** — breadth play; commodity dev content, thin margins, but near-zero marginal cost. Keep as long-tail; don't invest launch effort.

**FIX:**
- Real-estate cluster (3 products, $83 combined) is fragmented — same buyer, three SKUs, no ladder logic. Consolidate into one "Real Estate AI Kit" bundle at $67–97 or kill the two weakest and point them at the flagship.
- Mastery series naming (`*`) suggests placeholder/unfinished — verify content completeness before any promotion; a bad first impression in this niche is unrecoverable.
- `discover_eligible: false` on the account — products won't surface in Gumroad Discover until selling requirements are fully met; check payments/settings.

**KILL:** none outright — but stop producing new SKUs until one product shows a conversion signal (see revenue.jsonl).

## Offer ladder (launch order)

| Wave | SKU | Price | Rationale |
|------|-----|-------|-----------|
| 1 | Agentic Coding Starter System | $39 | Cortex is the live demo — ship the proof, not the promise. dev.to / Show HN audience matches. |
| 2 | Voice AI Agent Kit | $49 | Second dev/AI product; reuse wave-1 audience. |
| 3 | Sovereign Real Estate OS | $47→$67 | Different buyer entirely — needs its own channel (RE Facebook groups, BiggerPockets, YouTube). Raise price when bundle lands. |
| 4 | Real Estate bundle (3→1) | $67–97 | Only after flagship converts; bundles lift AOV. |
| 5 | Mastery series drip | $27 | Passive long-tail; bundle into "Infrastructure Mastery Bundle" $97 later. |

**Pricing note:** every SKU is a one-time purchase — no recurring revenue yet. A $19/mo "Cortex Skills" membership tier (Gumroad supports tiers) is the obvious LTV fix once wave-1 products prove demand.

## Metrics to watch

revenue_meter snapshots (`.cortex-runtime/revenue.jsonl`): `totalEarnings`, `last7d`, `salesRows` per product. First milestone = $1k cumulative.
