# Active task — Cortex Gazette morning brief (2026-11-25)
STATUS: DONE — verified, pending user review/merge.

src/lib/cortex-morning-brief.ts — phoneText is now a plain iMessage
dition (no ■/•/✗/markdown noise), watch items deduped by
severity+normalized text, cap-aware trimming at PHONE_CAP=3800.
printHtml is now "The Cortex Gazette" newspaper edition: masthead,
dateline with Edition No., deterministic section headlines, lead-story
fallback chain, desks/right rail/colophon, print-color-adjust:exact,
self-contained serif/sans stacks, esc() escaping throughout.

src/lib/__tests__/cortex-morning-brief.test.ts — focused coverage for
phone cleanliness, dedupe, cap behavior, newspaper markers, escaping.

scripts/cortex-morning-deliver.mjs — local-only (gitignored via
scripts/*) prep appendix now flows after the colophon onto following
pages before </body>.

Verified:
- npx vitest run src/lib/__tests__/cortex-morning-brief.test.ts — 23/23 pass
- npm run guard:cortex-typecheck — PASSED
- node --check scripts/cortex-morning-deliver.mjs — OK
- headless Chrome sample render /tmp/cortex-gazette-sample.pdf — 1 page

Notes:
- spec/plan under docs/superpowers are gitignored (docs/); deliver script is gitignored (scripts/*).
- unrelated commit ff5c5658 sits inside review range e8431fc..54e6fd7 (Discord relay, not this plan).
- deferred minors logged in .superpowers/sdd/2026-11-25-cortex-gazette-morning-brief/progress.md

updated: 2026-11-26T00:15:46Z
cwd: /Users/Apple/syncscript
