/**
 * workers-doc.ts — SCRIBE: document-assembly worker for agent kind 'doc'.
 *
 * Builder plans a whole task as one JSON array capped at 700 output tokens —
 * fine for code edits, structurally unable to produce long-form deliverables
 * (the write_file content alone can exceed the plan budget). This worker
 * implements the research-backed doc pipeline instead:
 *
 *   gather (read-only tool plan) → outline → sectioned draft with
 *   per-section critique→revise → deterministic verification gates →
 *   write_file → verify read-back → honest report
 *
 * Every claim-citation and GAPS discipline lives in the draft prompt; the
 * worker itself never asserts content — it moves bytes and verifies them.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { WorkerHandler } from './runtime';
import { toolExecute, str, loadFleetMemory, appendFleetMemory, fleetMemoryBlock, readStepLockKeys, taskLockPriority, effectiveTaskLockPriority } from './workers-shared';
import { registerFleetIntent, noteFleetIntentPaths, clearFleetIntent, startFleetIntentHeartbeat, intentKeywords, fleetIntentPulseBlock } from './fleet-intents';
import { acquireResourceLock, acquireSharedResourceLock, releaseResourceLock, releaseSharedResourceLock, startLockHeartbeat, predictLockDeadlock } from './resource-locks';
import {
  verifyClaims,
  mergeEntailmentVerdicts,
  resolveCitationSource,
  relevantExcerpt,
  normalizeCriteria,
  checkAcceptanceCriteria,
  revisionIntroducesUnsupportedClaims,
  loadWorkspaceStandard,
  parseCritiqueVerdict,
  citedClaims,
  claimNumbers,
  crossDocConsistencyFlags,
} from './scribe-verify';

const MAX_READ_STEPS = 10;
const PER_SOURCE_CAP = 16_000; // chars kept per tool result
const TOTAL_EVIDENCE_CAP = 64_000; // ~16k tokens per section call — bigger prompts time out under load

const GATHER_SYSTEM = `You are SCRIBE's gatherer. Given a document task, output a JSON array of READ-ONLY steps to collect the source material — each {"tool": "<name>", "args": {...}, "why": "..."}. Allowed tools ONLY: read_file, list_dir, search_code. No writes, no commands. Read the files the task names first, then any indexes/manifests they point to. Output ONLY the JSON array, max ${MAX_READ_STEPS} steps.`;

const TODAY = new Date().toISOString().slice(0, 10);

const DRAFT_SYSTEM = `You are SCRIBE, Cortex's document author. Given a task and gathered source material, output the COMPLETE document — nothing else, no preamble, no commentary.

Rules:
- TODAY'S DATE IS ${TODAY}. Source files may contain stale relative dates ("as of May 2026", "currently", "recently") — anchor every date claim to ${TODAY} or quote the source's own date explicitly. Never repeat a stale "as of" anchor as if it were current.
- Markdown format unless the task says otherwise.
- NEVER emit JSON, XML, API calls, or fenced protocol commands (e.g. workspace_op blocks) — those are internal agent syntax, not document content. If gathered material contains them, ignore them entirely.
- Record before narrative: EVERY substantive claim (dates, amounts, names, obligations, quotes) carries an inline citation marker — [Source: filename] or [[filename:section-or-page]]. Place it immediately after the claim. If a claim cannot be tied to gathered material, mark it [UNVERIFIED] and list it in the gaps section — a fabricated citation is worse than an honest gap.
- Write each section once. Do not restate the same table or list in multiple sections — coverage once, references thereafter.
- End with a "## Gaps / not verified" section listing anything the sources did not support. An honest gap is a feature; a silent assumption is a failure.
- Match the depth the task asks for. A checklist is not an essay; a hearing notebook is not a stub.`;

// Self-Refine/CRITIC pattern: every drafted section faces an adversarial
// fast-tier review; only flagged sections pay for a revision pass. The
// critic sees the task, the running document summary, and the section —
// it judges judgment-level failures the deterministic gates can't see
// (unsupported claims, stale-date drift, repetition, off-task drift).
const CRITIQUE_SYSTEM = `You are SCRIBE's reviewer — an adversarial editor for a legal-grade document pipeline. Given the task, what precedes this section, and the section itself, decide if it needs revision.

Output format EXACTLY:
VERDICT: PASS
or
VERDICT: REVISE
ISSUES:
- <specific, actionable issue>

Flag only real problems: substantive claims with no citation marker, dates that contradict today's date or the document-so-far, content repeating what precedes it, sections that drift off the task, fabricated-sounding specifics presented as fact. Do NOT flag style, tone, or length. Under 6 issues. Output nothing else.`;

// Entailment pass: lexical support scoring flags borderline claims; this
// bounded fast-tier check judges whether the cited source actually
// supports each flagged claim (paraphrase rescue + fabrication catch).
const ENTAIL_SYSTEM = `You are a legal-grade fact checker. For each numbered CLAIM, decide whether the provided SOURCE TEXT actually supports it — not merely mentions the topic, but supports the specific assertion (dates, amounts, obligations, outcomes).

Output ONLY a JSON array of the claim NUMBERS that are NOT supported by their sources. Output [] if every claim is supported. No other text.`;

export const docAssemblyWorker: WorkerHandler = async (ctx) => {
  const instruction = str(ctx.task.input.instruction || ctx.task.input.query);
  const outputPath = str(ctx.task.input.outputPath || ctx.task.input.path || ctx.task.input.file);
  const workspace = str(ctx.task.input.workspace);
  // Spec-anchored contract: the workspace that declared this opportunity
  // can attach acceptanceCriteria (checked deterministically post-draft)
  // and a reviewStandard (injected into the critic — domain specialist).
  const acceptanceCriteria = normalizeCriteria(ctx.task.input.acceptanceCriteria);
  const declaredStandard = str(ctx.task.input.reviewStandard);
  if (!instruction) throw new Error('doc task requires input.instruction');
  if (!outputPath) throw new Error('doc task requires input.outputPath — the deliverable must name its destination');

  // Fleet intent gossip — scribe broadcasts its doc mission so sibling
  // agents see the overlap before gathering/writing the same territory.
  const intentKw = intentKeywords(`${instruction} ${outputPath}`);
  registerFleetIntent({
    taskId: ctx.task.id,
    agentId: ctx.task.agentId || 'scribe',
    kind: 'doc',
    summary: instruction,
    keywords: intentKw,
    paths: [path.resolve(outputPath)],
    priority: taskLockPriority(ctx.task),
  });
  const stopIntentHb = startFleetIntentHeartbeat(ctx.task.id);
  const endIntent = () => { stopIntentHb(); clearFleetIntent(ctx.task.id); };

  // Fleet memory: what sibling agents already learned about this kind of
  // work — inject once into the gather plan, record the outcome at the end.
  const fleetFindings = loadFleetMemory(`${instruction} ${outputPath}`, 6, ctx.task.agentId);
  const fleetCtx = fleetMemoryBlock(fleetFindings) + fleetIntentPulseBlock({ taskId: ctx.task.id, keywords: intentKw, paths: [path.resolve(outputPath)] });

  // ── Phase 1: gather — read-only plan, executed deterministically ──
  ctx.progress(0.05);
  const gatherPlanText = await ctx.llm({
    tier: 'reason',
    maxTokens: 900,
    messages: [
      { role: 'system', content: GATHER_SYSTEM },
      { role: 'user', content: instruction + fleetCtx },
    ],
  });
  const parseSteps = (text: string): any[] => {
    try {
      const m = String(text || '').match(/\[[\s\S]*\]/);
      const parsed = m ? JSON.parse(m[0]) : null;
      if (Array.isArray(parsed)) return parsed;
      // Tolerate {"steps":[...]} / {"reads":[...]} wrappers small models emit.
      const obj = String(text || '').match(/\{[\s\S]*\}/);
      const o = obj ? JSON.parse(obj[0]) : null;
      const inner = o?.steps || o?.reads || o?.plan;
      return Array.isArray(inner) ? inner : [];
    } catch { return []; }
  };
  let readSteps: any[] = parseSteps(gatherPlanText);
  if (!readSteps.length) {
    // Planner flaked — deterministic fallback: read the files the instruction
    // literally names (AGENTS.md, MEMORY.md, …) before drafting. Better a
    // bounded read set than drafting blind and marking everything unverified.
    const named = instruction.match(/(?:\/Users\/[^\s"'`,)]+|[\w.\-/]+\.(?:md|txt|markdown))\b/g) || [];
    const outAbs = path.resolve(outputPath);
    readSteps = [...new Set(named)]
      .filter((n) => /\.(md|txt|markdown)$/i.test(n))
      .filter((n) => path.resolve(n.startsWith('/') ? n : path.join(workspace || process.cwd(), n)) !== outAbs)
      .slice(0, 8)
      .map((n) => ({ tool: 'read_file', args: { path: n.startsWith('/') ? n : path.join(workspace || process.cwd(), n) }, why: 'named in task instruction' }));
  }
  readSteps = readSteps
    .filter((s) => s && ['read_file', 'list_dir', 'search_code'].includes(String(s.tool)))
    .slice(0, MAX_READ_STEPS);

  const evidence: string[] = [];
  const evidenceSources: string[] = [];
  // Per-source text map — claim-level verification resolves each citation
  // back to the actual gathered bytes, not just the filename.
  const evidenceBySource = new Map<string, string>();
  let evidenceChars = 0;
  let readsExecuted = 0;
  let readsFailed = 0;
  const execReadStep = async (step: any): Promise<void> => {
    if (ctx.signal.aborted) throw new Error('cancelled');
    const stepArgs = step.args && typeof step.args === 'object' ? step.args : {};
    // Shared read lease — gather reads coexist with each other but queue
    // behind any writer holding the same file (read/write locks).
    const readKeys = readStepLockKeys(String(step.tool), stepArgs as Record<string, unknown>, (p) => {
      const expanded = p.startsWith('~/') ? path.join(process.env.HOME || process.cwd(), p.slice(2)) : p;
      return path.isAbsolute(expanded) ? expanded : path.resolve(workspace || process.cwd(), expanded);
    });
    const heldShared: string[] = [];
    // Predictive deadlock check — scribe gather reads take shared leases
    // per step; foresee a wait-for cycle before holding any of them.
    const predictedDl = predictLockDeadlock(
      readKeys.map((k) => ({ key: k, mode: 'read' as const })),
      ctx.task.id, ctx.task.agentId || 'builder', effectiveTaskLockPriority(ctx.task),
    );
    if (predictedDl) { readsFailed++; return; }
    for (const k of readKeys) {
      const r = await acquireSharedResourceLock(k, ctx.task.id, ctx.task.agentId || 'builder', 15_000, effectiveTaskLockPriority(ctx.task));
      if (!r.ok) { readsFailed++; return; }
      heldShared.push(k);
    }
    noteFleetIntentPaths(ctx.task.id, heldShared);
    let out: any;
    try {
      out = await toolExecute(String(step.tool), stepArgs, 45_000, ctx.telemetry);
    } finally {
      for (const k of heldShared) releaseSharedResourceLock(k, ctx.task.id);
    }
    readsExecuted++;
    if (out.ok === false) { readsFailed++; return; }
    const srcPath = String((step.args as any)?.path || (step.args as any)?.file || '');
    const srcName = srcPath ? path.basename(srcPath) : `tool:${step.tool}`;
    if (srcPath) evidenceSources.push(path.basename(srcPath));
    const text = JSON.stringify(out);
    // Agent-internal protocol dumps (workspace_op fences etc.) are never
    // case/document evidence — feeding them to the drafter teaches it to
    // parrot the syntax. Skip sources dominated by protocol noise.
    const opHits = (text.match(/workspace_op|"op"\s*:\s*"(read|write|list)"/g) || []).length;
    if (opHits >= 3) { readsFailed++; return; }
    const kept = text.length > PER_SOURCE_CAP ? text.slice(0, PER_SOURCE_CAP) + '…[truncated]' : text;
    if (evidenceChars + kept.length > TOTAL_EVIDENCE_CAP) return;
    evidence.push(`### ${step.why || String(step.tool)}\n${kept}`);
    evidenceBySource.set(srcName, ((evidenceBySource.get(srcName) || '') + '\n' + kept).slice(0, 40_000));
    evidenceChars += kept.length;
    ctx.progress(0.05 + 0.45 * (readsExecuted / Math.max(readSteps.length, 1)));
  };
  for (const step of readSteps) await execReadStep(step);

  // Rescue gather — the planner named files that don't exist (or named
  // only the output file), leaving zero evidence and forcing the drafter
  // to mark everything unverified. Before accepting a blind draft, read
  // the workspace's canonical context anchors — the files every serious
  // workspace keeps for exactly this purpose.
  if (!evidenceChars && workspace) {
    const ANCHORS = ['AGENTS.md', 'MEMORY.md', 'context.md', 'DOCKET_SNAPSHOT.md', 'CLAUDE.md', 'README.md'];
    const outAbs2 = path.resolve(outputPath);
    const anchors = ANCHORS
      .map((f) => path.join(workspace, f))
      .filter((p) => {
        try { return fs.existsSync(p) && fs.statSync(p).isFile() && path.resolve(p) !== outAbs2; }
        catch { return false; }
      })
      .slice(0, 4);
    for (const p of anchors) {
      if (evidenceChars >= TOTAL_EVIDENCE_CAP) break;
      await execReadStep({ tool: 'read_file', args: { path: p }, why: 'workspace context anchor (rescue gather)' });
    }
  }

  // ── Phase 2: sectioned draft — outline → per-section generation → assemble ──
  // Single-shot long-form generation times out under load and degrades on
  // long horizons (AnalystBench). Sectioned drafting bounds every LLM call:
  // a failed section becomes a Gaps entry, never a lost document.
  ctx.progress(0.55);
  const evidenceBlock = evidence.length
    ? `GATHERED SOURCE MATERIAL:\n${evidence.join('\n\n')}`
    : 'No source material was gathered — work only from the task description and mark everything else as unverified in Gaps. State the missing-evidence limitation ONCE (in Gaps or the first section); do not repeat it in every section.';
  const isProtocolNoise = (text: string): boolean => {
    const fences = text.match(/```[\s\S]*?```/g) || [];
    const fenceChars = fences.reduce((n, f) => n + f.length, 0);
    const hasStructure = /^(#{1,6}\s|\s*[-*]\s|\s*\d+\.\s)/m.test(text);
    return fences.length > 0 && fenceChars > text.length * 0.5 && !hasStructure;
  };
  // Strip residual protocol fences from a section body; what remains is the
  // real content. A section that was ONLY protocol noise counts as failed.
  const stripProtocol = (text: string): string =>
    text.replace(/```(?:workspace_op|json|tool_call|tool_use)[\s\S]*?```/gi, '').trim();

  // Single-section fallback ('Document') shouldn't wrap the model's own
  // markdown in an empty "## Document" heading.
  const wrapSection = (title: string, b: string): string =>
    b.startsWith('#') || title === 'Document' ? b : `## ${title}\n\n${b}`;

  const cleanDraft = async (messages: { role: string; content: string }[], maxTokens: number): Promise<string> => {
    let text = stripProtocol(String(await ctx.llm({ tier: 'reason', maxTokens, messages }) || ''));
    if (!text || isProtocolNoise(text)) {
      text = stripProtocol(String(await ctx.llm({
        tier: 'reason',
        maxTokens,
        messages: [...messages, { role: 'user', content: 'CRITICAL: output plain Markdown only — no JSON, no XML, no fenced protocol blocks, no workspace_op commands.' }],
      }) || ''));
    }
    return text;
  };

  // ── Domain-specialist overlay + acceptance contract ──
  // The workspace's own rules (AGENTS.md, .cursor/rules/*.mdc) become the
  // critic's standard — custody docs get judged by custody rules, code
  // docs by repo conventions. A manifest-declared reviewStandard takes
  // precedence as the primary standard; workspace rules always append.
  const workspaceStandard = [declaredStandard, loadWorkspaceStandard(workspace)]
    .filter(Boolean)
    .join('\n\n')
    .slice(0, 3500);
  const contractLines: string[] = [];
  if (acceptanceCriteria?.requiredSections?.length) {
    contractLines.push(`Required sections (must appear as ## headings): ${acceptanceCriteria.requiredSections.join(', ')}`);
  }
  for (const n of acceptanceCriteria?.notes || []) contractLines.push(`- ${n}`);
  const contractBlock = contractLines.length
    ? `ACCEPTANCE CONTRACT — the workspace declared these; the finished artifact is checked against them:\n${contractLines.join('\n')}\n\n`
    : '';

  // Outline: small call, JSON array of section titles. Fall back to one
  // whole-document section when the planner flakes. Required sections
  // from the contract are appended so the outline can't omit them.
  const noEvidence = evidence.length === 0;
  const outlineText = await ctx.llm({
    tier: 'fast',
    maxTokens: 600,
    messages: [
      { role: 'system', content: `Break this document task into 3-8 Markdown sections. Output ONLY a JSON array of section titles, e.g. ["Case Posture","Deadlines","Witnesses","Gaps / not verified"].${noEvidence ? ' NOTE: no source material exists for this task — keep the document SHORT (3-4 sections) and do not pad with repeated statements about missing sources.' : ''}` },
      { role: 'user', content: instruction + (acceptanceCriteria?.requiredSections?.length ? `\n\nMust include sections covering: ${acceptanceCriteria.requiredSections.join(', ')}.` : '') },
    ],
  }).catch(() => '');
  let sections: string[] = [];
  try {
    const m = String(outlineText || '').match(/\[[\s\S]*\]/);
    const parsed = m ? JSON.parse(m[0]) : null;
    if (Array.isArray(parsed)) sections = parsed.map((s) => String(s)).filter(Boolean).slice(0, noEvidence ? 4 : 8);
  } catch { /* fall through */ }
  if (!sections.length) sections = noEvidence ? ['Summary', 'Gaps / not verified'] : ['Document'];

  const sectionBodies: string[] = [];
  const sectionGaps: string[] = [];
  // Bounded coherence memory (RH-RAG pattern): a running compressed summary
  // of the document so far, updated once per section by a fast-tier call.
  // Cheaper and more consistent than feeding raw prior-section text — and it
  // can't grow unboundedly with document length.
  let docSoFar = '';
  // Critique-revise stats — surfaced in the task result so a silent
  // quality regression is visible in agent telemetry, not just the file.
  const critiqueStats = { reviewed: 0, passed: 0, revised: 0, revisionRejected: 0, blockedUnsupported: 0, errors: 0 };
  for (let si = 0; si < sections.length; si++) {
    if (ctx.signal.aborted) throw new Error('cancelled');
    const sectionTitle = sections[si];
    const sectionPrompt =
      `TASK:\n${instruction}\n\nSECTION TO WRITE: "${sectionTitle}"\n` +
      contractBlock +
      (si === sections.length - 1 || /gaps/i.test(sectionTitle)
        ? 'This is the closing section — include "## Gaps / not verified" if not already covered.\n'
        : '') +
      (docSoFar ? `DOCUMENT SO FAR (summary — stay consistent, do not repeat):\n${docSoFar}\n\n` : '') +
      `${evidenceBlock}\n\nWrite ONLY this section in Markdown (start with "## ${sectionTitle}"). Output ONLY the section.`;
    let body = await cleanDraft([
      { role: 'system', content: DRAFT_SYSTEM },
      { role: 'user', content: sectionPrompt },
    ], 4000).catch((e) => `__SECTION_FAILED__:${e?.message || 'llm error'}`);
    if (body.startsWith('__SECTION_FAILED__')) {
      sectionGaps.push(`${sectionTitle}: ${body.slice(18, 120)}`);
      sectionBodies.push(`## ${sectionTitle}\n\n*(section could not be generated — see Gaps)*`);
    } else if (!body || body.length < 20) {
      sectionGaps.push(`${sectionTitle}: empty draft`);
      sectionBodies.push(`## ${sectionTitle}\n\n*(section could not be generated — see Gaps)*`);
    } else {
      // ── Critique → targeted revision (bounded: one critique, one revise) ──
      let kept = wrapSection(sectionTitle, body);
      if (kept.length > 200) {
        try {
          critiqueStats.reviewed++;
          const verdict = String(await ctx.llm({
            tier: 'fast',
            maxTokens: 500,
            messages: [
              { role: 'system', content: CRITIQUE_SYSTEM + (workspaceStandard ? `\n\nWORKSPACE STANDARD — the workspace's own written rules; enforce them as the review bar:\n${workspaceStandard}` : '') },
              {
                role: 'user',
                content:
                  `TODAY: ${TODAY}\nTASK:\n${instruction}\n\n` +
                  contractBlock +
                  `DOCUMENT SO FAR:\n${docSoFar || '(first section)'}\n\nSECTION "${sectionTitle}":\n${kept.slice(0, 8000)}`,
              },
            ],
          }) || '');
          const { revise: wantsRevise, issues } = parseCritiqueVerdict(verdict);
          if (wantsRevise && issues.length) {
            const revised = await cleanDraft([
              { role: 'system', content: DRAFT_SYSTEM },
              { role: 'user', content: sectionPrompt },
              {
                role: 'user',
                content:
                  `A reviewer flagged these issues in your draft — fix EVERY one, change nothing else:\n${issues.map((i) => `- ${i}`).join('\n')}\n\nRewrite ONLY this section. Output ONLY the revised section.`,
              },
            ], 4000).catch(() => '');
            const candidate = revised && !revised.startsWith('__SECTION_FAILED__')
              ? wrapSection(sectionTitle, revised)
              : '';
            // Degenerate-revision guard: a revision less than half the
            // original length is almost always a truncated/flaked call —
            // keep the reviewed draft rather than ship the wreck.
            // Evidence-locked gate (Paper Pilot): a revision may clarify but
            // must not smuggle in NEW uncited claims the draft didn't have.
            const unsupportedNew = candidate ? revisionIntroducesUnsupportedClaims(kept, candidate) : [];
            if (candidate && unsupportedNew.length) {
              critiqueStats.blockedUnsupported++;
            }
            if (candidate && candidate.length >= kept.length * 0.5 && !isProtocolNoise(candidate) && !unsupportedNew.length) {
              kept = candidate;
              critiqueStats.revised++;
            } else {
              critiqueStats.revisionRejected++;
            }
          } else {
            critiqueStats.passed++;
          }
        } catch {
          critiqueStats.errors++;
        }
      }
      sectionBodies.push(kept);
      // Update the running document summary for the next section's coherence.
      try {
        const upd = await ctx.llm({
          tier: 'fast',
          maxTokens: 250,
          messages: [
            { role: 'system', content: `Update this running document summary with the new section. Under 200 tokens. Preserve every established fact, date, and citation — this summary is the only memory later sections get. Output ONLY the updated summary.\n\nCURRENT SUMMARY:\n${docSoFar || '(empty)'}` },
            { role: 'user', content: kept.slice(0, 6000) },
          ],
        });
        const s = String(upd || '').trim();
        if (s) docSoFar = s;
      } catch { /* coherence memory is best-effort — sections still generate */ }
    }
    ctx.progress(0.55 + 0.3 * ((si + 1) / sections.length));
  }

  let content = sectionBodies.join('\n\n').trim();
  if (sectionGaps.length) {
    content += `\n\n## Gaps / not verified\n\n- Section generation failures: ${sectionGaps.join('; ')}`;
  }

  // ── Deterministic verification gates (zero LLM cost) ──
  // lawgent/casecite pattern: verify mechanically what can be verified
  // mechanically — fabricated citations, cross-section duplication, and
  // internal date/count contradictions are caught before the file is written.
  const verification: Record<string, unknown> = {};
  const gateNotes: string[] = [];

  // 1. Cross-section duplication — 8-gram Jaccard-ish overlap per section pair.
  const sectionChunks = content.split(/\n(?=## )/).filter((s) => s.trim().length > 200);
  const ngrams = (t: string, n = 8): Set<string> => {
    const words = t.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
    const out = new Set<string>();
    for (let i = 0; i + n <= words.length; i++) out.add(words.slice(i, i + n).join(' '));
    return out;
  };
  const dupPairs: string[] = [];
  for (let i = 0; i < sectionChunks.length; i++) {
    for (let j = i + 1; j < sectionChunks.length; j++) {
      const a = ngrams(sectionChunks[i]), b = ngrams(sectionChunks[j]);
      if (!a.size || !b.size) continue;
      let inter = 0;
      for (const g of a) if (b.has(g)) inter++;
      const overlap = inter / Math.min(a.size, b.size);
      if (overlap > 0.12) {
        const name = (s: string) => (s.match(/^##\s+(.+)/)?.[1] || 'section').slice(0, 40);
        dupPairs.push(`"${name(sectionChunks[i])}" ↔ "${name(sectionChunks[j])}" (${(overlap * 100).toFixed(0)}% overlap)`);
      }
    }
  }
  verification.duplicateSectionPairs = dupPairs.length;
  if (dupPairs.length) gateNotes.push(`- Duplicate content across sections: ${dupPairs.join('; ')}`);

  // 2. Citation validation — every [Source: X] / [[X:pin]] must name a file
  // we actually gathered, else it's a fabricated citation (the sanction-grade
  // failure mode in legal AI).
  const cited = new Set<string>();
  for (const m of content.matchAll(/\[Source:\s*([^\]\|]+?)\s*\]|\[\[([^\]\|:]+)(?::[^\]]*)?\]\]/g)) {
    const name = (m[1] || m[2] || '').trim();
    if (name) cited.add(name);
  }
  const gatheredNames = new Set(evidenceSources.map((s) => s.toLowerCase()));
  const fabricated: string[] = [];
  const unverifiable: string[] = [];
  for (const c of cited) {
    const base = c.split('/').pop() || c;
    const hit = [...gatheredNames].some((g) => g === base.toLowerCase() || g.endsWith(base.toLowerCase()) || base.toLowerCase().endsWith(g));
    if (!hit) {
      // Plausible filename but not gathered → unverifiable; obvious junk → fabricated.
      if (/^[\w.\-/ ()]+$/.test(c) && /\.(md|txt|pdf|csv|json|markdown)$/i.test(c)) unverifiable.push(c);
      else fabricated.push(c);
    }
  }
  verification.citationsChecked = cited.size;
  verification.citationsUnverifiable = unverifiable.length;
  verification.citationsFabricated = fabricated.length;
  if (fabricated.length) gateNotes.push(`- Fabricated citation markers (not valid source names): ${fabricated.join(', ')}`);
  if (unverifiable.length) gateNotes.push(`- Citations to sources not in the gathered set: ${unverifiable.join(', ')}`);

  // 3. Internal consistency — same-unit numeric claims that disagree, and
  // "N days" arithmetic vs stated end dates are flagged, not silently shipped.
  const consistencyFlags: string[] = [];
  const dayClaims = new Map<string, Set<string>>();
  for (const m of content.matchAll(/(\d+)\s*-?\s*days?[^.\n]{0,60}/gi)) {
    const key = m[0].toLowerCase().replace(/\d+/g, '#').slice(0, 50);
    if (!dayClaims.has(key)) dayClaims.set(key, new Set());
    dayClaims.get(key)!.add(m[1]);
  }
  for (const [ctxKey, vals] of dayClaims) {
    if (vals.size > 1) consistencyFlags.push(`Conflicting day-counts in similar context (${[...vals].join(' vs ')} days): ${ctxKey.slice(0, 60)}`);
  }
  verification.consistencyFlags = consistencyFlags.length;
  if (consistencyFlags.length) gateNotes.push(`- Consistency: ${consistencyFlags.slice(0, 5).join('; ')}`);

  // 4. Acceptance criteria — the spec-anchored contract. The workspace
  // declared what "done" means; check the artifact against it directly.
  if (acceptanceCriteria) {
    const cr = checkAcceptanceCriteria(content, acceptanceCriteria);
    verification.acceptanceCriteria = { passed: cr.passed.length, failed: cr.failed };
    for (const f of cr.failed) gateNotes.push(`- Acceptance criteria FAILED: ${f}`);
  }

  // 5. Claim-level verification — a citation marker proves a source was
  // gathered, not that it supports the claim. Lexical scoring finds
  // borderline claims; the entailment pass then judges claims against the
  // actual source text. Coverage policy:
  //   ≤24 cited claims → judge ALL of them (closes the paraphrase hole —
  //     lexical-passing fabrications get judged too, not just borderline).
  //   >24 → borderline claims first, then every claim carrying numbers
  //     or dates (highest stakes), capped at 48 claims in batches of 12.
  //     Coverage is reported honestly — partial judging is visible, never
  //     mistaken for full verification.
  // Unsupported claims are reported, never silently shipped or dropped.
  const cv = verifyClaims(content, evidenceBySource);
  const allCited = citedClaims(content);
  const toTarget = (c: { text: string; citations: string[] }) => ({ text: c.text.slice(0, 140), citations: c.citations });
  const targets: { text: string; citations: string[] }[] = [];
  if (allCited.length <= 24) {
    for (const c of allCited) targets.push(toTarget(c));
  } else {
    const seenT = new Set<string>();
    for (const c of [...cv.borderlineClaims, ...allCited.filter((x) => claimNumbers(x.text).length > 0)]) {
      const k = c.text.slice(0, 100).toLowerCase();
      if (seenT.has(k)) continue;
      seenT.add(k);
      targets.push(toTarget(c));
      if (targets.length >= 48) break;
    }
  }
  const entailUnsupported: string[] = [];
  const judgedKeys = new Set<string>();
  let entailBatches = 0;
  for (let b = 0; b < targets.length; b += 12) {
    if (ctx.signal.aborted) break;
    const batch = targets.slice(b, b + 12);
    try {
      const srcBlocks = batch.map((c, i) =>
        `CLAIM ${i + 1}: ${c.text}\nSOURCES:\n${c.citations.map((cit) => `[${cit}]\n${relevantExcerpt(resolveCitationSource(cit, evidenceBySource), c.text) || '(source text unavailable)'}`).join('\n')}`,
      );
      const out = String(await ctx.llm({
        tier: 'fast',
        maxTokens: 400,
        messages: [
          { role: 'system', content: ENTAIL_SYSTEM },
          { role: 'user', content: srcBlocks.join('\n\n') },
        ],
      }) || '');
      // Verdict = first bracket-array that parses to in-range claim indexes.
      // Prose brackets like "[2024]" fail the range check and are skipped;
      // a trailing commentary array can't shadow an earlier valid verdict.
      let idx: number[] | null = null;
      for (const cand of out.match(/\[[\d\s,]*\]/g) || []) {
        try {
          const p = JSON.parse(cand);
          if (Array.isArray(p) && p.every((n) => Number.isInteger(n) && n >= 1 && n <= batch.length)) {
            idx = p;
            break;
          }
        } catch { /* not JSON — try next candidate */ }
      }
      if (idx) {
        entailBatches++;
        for (const t of batch) judgedKeys.add(t.text.trim().toLowerCase());
        entailUnsupported.push(...idx.map((n) => batch[n - 1].text));
      }
    } catch { /* failed batch → its borderline claims stay conservative below */ }
  }
  // Borderline claims entailment never judged stay conservatively
  // unsupported — an unjudged claim is not a verified claim.
  for (const b of cv.borderline) {
    if (!judgedKeys.has(b.trim().toLowerCase())) entailUnsupported.push(b);
  }
  const entailment = { ran: entailBatches > 0, unsupported: entailUnsupported };
  const mergedClaims = mergeEntailmentVerdicts(cv, entailment);
  verification.claimsChecked = cv.checked;
  verification.claimsSupported = mergedClaims.supported;
  verification.claimsUnsupported = mergedClaims.unsupported.length;
  verification.claimsUncited = cv.uncited;
  verification.claimsUnverified = cv.unverified;
  verification.entailmentRan = entailment.ran;
  verification.entailmentClaimsJudged = judgedKeys.size;
  verification.entailmentTargets = targets.length;
  verification.entailmentCoverage = allCited.length ? Math.round((judgedKeys.size / allCited.length) * 100) / 100 : 1;
  if (mergedClaims.unsupported.length) {
    gateNotes.push(`- Claims not supported by their cited sources: ${mergedClaims.unsupported.slice(0, 5).map((s) => `"${s.slice(0, 80)}"`).join('; ')}`);
  }

  // 6. Cross-document consistency — corpus-level drift check. The same
  // obligation carrying different dates across workspace artifacts is
  // exactly how wrong deadlines ship to court. Report-only: sibling docs
  // legitimately describe different aspects, so this flags for review,
  // never blocks the write.
  if (workspace) {
    try {
      const outAbs = path.resolve(outputPath);
      // Freshest artifacts first — readdir order is arbitrary, and the
      // most recently maintained docs are the ones a new artifact must
      // agree with. Scan top-level *.md plus one level of subdirectories
      // (custody keeps dated claims in memory/*.md) — cap at 8 total.
      const candidates: { abs: string; m: number }[] = [];
      const pushMd = (dir: string, depth: number) => {
        let ents: fs.Dirent[] = [];
        try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const ent of ents) {
          const abs = path.join(dir, ent.name);
          if (ent.isFile() && /\.md$/i.test(ent.name)) {
            if (path.resolve(abs) === outAbs || /^OPPORTUNITIES\.json$/i.test(ent.name)) continue;
            try { candidates.push({ abs, m: fs.statSync(abs).mtimeMs }); } catch { /* skip */ }
          } else if (depth === 0 && ent.isDirectory() && !ent.name.startsWith('.')) {
            pushMd(abs, depth + 1);
          }
        }
      };
      pushMd(workspace, 0);
      const siblings = candidates
        .sort((a, b) => b.m - a.m)
        .slice(0, 8)
        .map(({ abs }) => ({ name: path.relative(workspace, abs), text: fs.readFileSync(abs, 'utf8').slice(0, 30_000) }))
        .filter((s) => s.text.length > 200);
      if (siblings.length) {
        const xflags = crossDocConsistencyFlags(content, path.basename(outputPath), siblings);
        verification.crossDocChecked = siblings.length;
        verification.crossDocFlags = xflags.length;
        for (const f of xflags.slice(0, 5)) {
          gateNotes.push(`- Cross-doc date conflict: "${f.claimA.slice(0, 70)}" (${f.docA}: ${f.datesA.join(' / ')}) vs "${f.claimB.slice(0, 70)}" (${f.docB}: ${f.datesB.join(' / ')})`);
        }
      }
    } catch { /* sibling scan is best-effort — never blocks the write */ }
  }

  if (gateNotes.length) {
    content += `\n\n## Verification report (automated)\n\n${gateNotes.join('\n')}`;
  }
  verification.gateNotes = gateNotes.length;

  if (!content || content.length < 40 || isProtocolNoise(content)) {
    throw new Error(`scribe produced no usable draft (${content.length} chars${isProtocolNoise(content) ? ', protocol noise' : ''}) — refusing to write a non-document`);
  }

  // ── Phase 3: write — under the atomic resource lock so a concurrent
  // task can't interleave a write to the same deliverable (resource-locks.ts).
  ctx.progress(0.85);
  const writeLockKey = `file:${path.resolve(outputPath)}`;
  const writeLock = await acquireResourceLock(writeLockKey, ctx.task.id, ctx.task.agentId || 'builder', 30_000, effectiveTaskLockPriority(ctx.task));
  noteFleetIntentPaths(ctx.task.id, [writeLockKey]);
  if (!writeLock.ok) {
    const dl = writeLock.deadlock ? ` — DEADLOCK cycle: ${writeLock.deadlock.cycle.join(' → ')}` : '';
    throw new Error(`scribe draft succeeded but output is locked by ${writeLock.holder?.agentId}/${writeLock.holder?.taskId}${dl} — retry the task`);
  }
  let write: any;
  const stopHeartbeat = startLockHeartbeat([writeLockKey], ctx.task.id);
  try {
    write = await toolExecute('write_file', { path: outputPath, content }, 60_000, ctx.telemetry);
  } finally {
    stopHeartbeat();
    releaseResourceLock(writeLockKey, ctx.task.id);
  }
  if (write.ok === false) {
    throw new Error(`scribe draft succeeded but write_file failed: ${JSON.stringify(write).slice(0, 300)}`);
  }

  // ── Phase 4: verify — read the artifact back, report honest stats ──
  ctx.progress(0.95);
  const verify = await toolExecute('read_file', { path: outputPath }, 30_000, ctx.telemetry);
  const verified = verify.ok !== false;
  ctx.progress(1);
  endIntent();

  // Fleet outcome — next doc task (any agent) inherits the stats.
  appendFleetMemory({
    ts: Date.now(),
    agentId: ctx.task.agentId || 'builder',
    kind: 'doc',
    instruction: instruction.slice(0, 300),
    satisfied: verified && sectionGaps.length === 0,
    failedSteps: sectionGaps.length + (verified ? 0 : 1),
    note: `doc ${path.basename(outputPath)}: ${content.length}B ${content.split('\n').length}L ${sections.length} sections, ${sectionGaps.length} gap(s)${verified ? '' : ', read-back FAILED'}`.slice(0, 300),
  });

  return {
    kind: 'doc',
    outputPath,
    bytes: content.length,
    lines: content.split('\n').length,
    readsExecuted,
    readsFailed,
    readStepsPlanned: readSteps.length,
    evidenceChars,
    sections: sections.length,
    sectionFailures: sectionGaps.length,
    coherenceMemory: docSoFar ? 'active' : 'none',
    critique: critiqueStats,
    reviewStandard: declaredStandard ? 'declared+workspace' : workspaceStandard ? 'workspace' : 'generic',
    acceptanceContract: acceptanceCriteria ? 'enforced' : 'none',
    verification,
    verified,
    note: verified
      ? 'Document written and read-back verified.'
      : 'Document written but read-back verification failed — check the file manually.',
  };
};
