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
import { toolExecute, str, loadFleetMemory, appendFleetMemory, fleetMemoryBlock, readStepLockKeys, isDeepWorkTask, taskLockPriority, effectiveTaskLockPriority, verifyArtifactOnDisk, verifyArtifactContent, resolveArtifactPath, ArtifactVerificationError } from './workers-shared';
import { registerFleetIntent, noteFleetIntentPaths, clearFleetIntent, startFleetIntentHeartbeat, intentKeywords, fleetIntentPulseBlock } from './fleet-intents';
import { acquireResourceLock, acquireSharedResourceLocks, releaseResourceLock, releaseSharedResourceLock, startLockHeartbeat } from './resource-locks';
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
  claimComparisonKey,
  claimNumbers,
  crossDocConsistencyFlags,
} from './scribe-verify';
import {
  extractRawSourceText,
  canonicalSourceKey,
  SourceRegistry,
  selectRelevantSections,
  findExactProvenanceAnchor,
} from './doc-provenance';
import { runSymbolicAssertions } from './symbolic-assert';
import { verifyEntailmentBatch } from './nli-verifier';

const MAX_READ_STEPS = 10;
const PER_SOURCE_CAP = 16_000; // chars kept per hierarchical source digest
const TOTAL_EVIDENCE_CAP = 64_000; // ~16k tokens per section call — bigger prompts time out under load

const GATHER_SYSTEM = `You are SCRIBE's gatherer. Given a document task, output a JSON array of READ-ONLY steps to collect the source material — each {"tool": "<name>", "args": {...}, "why": "..."}. Allowed tools ONLY: read_file, read_document, list_dir, search_code. Use read_document for .pdf/.docx/.pptx/.rtf files. No writes, no commands. Read the files the task names first, then any indexes/manifests they point to. Output ONLY the JSON array, max ${MAX_READ_STEPS} steps.`;

const TODAY = new Date().toISOString().slice(0, 10);

const DRAFT_SYSTEM = `You are SCRIBE, Cortex's document author. Given a task and gathered source material, output the COMPLETE document — nothing else, no preamble, no commentary.

Rules:
- TODAY'S DATE IS ${TODAY}. Source files may contain stale relative dates ("as of May 2026", "currently", "recently") — anchor every date claim to ${TODAY} or quote the source's own date explicitly. Never repeat a stale "as of" anchor as if it were current, and compute all days-remaining counts strictly from ${TODAY}.
- Markdown format unless the task says otherwise.
- NEVER emit JSON, XML, API calls, or fenced protocol commands (e.g. workspace_op blocks) — those are internal agent syntax, not document content. If gathered material contains them, ignore them entirely.
- Record before narrative: EVERY substantive claim (dates, amounts, names, obligations, quotes) AND EVERY Markdown table row carrying facts MUST include an inline [Source: filename] (or [UNVERIFIED]) marker inside that line/row — backticked filenames alone do NOT satisfy citation checks.
- Cite ONLY files present in GATHERED SOURCE MATERIAL. Never cite a filename, judge, hour count, time, or date that you did not actually read in gathered text — if unverified, mark it [UNVERIFIED].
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

export const docAssemblyWorker: WorkerHandler = async (ctx) => {
  const docStartMs = Date.now();
  const instruction = str(ctx.task.input.instruction || ctx.task.input.query);
  const rawOutputPath = str(ctx.task.input.outputPath || ctx.task.input.path || ctx.task.input.file);
  const workspace = str(ctx.task.input.workspace);
  const outputPath = rawOutputPath ? resolveArtifactPath(rawOutputPath, workspace || undefined) : '';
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
    deepWork: isDeepWorkTask(ctx.task),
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
    // literally names (AGENTS.md, MEMORY.md, …) before drafting.
    const named = instruction.match(/(?:\/Users\/[^\s"'`,)]+|[\w.\-/]+\.(?:md|txt|markdown|pdf|docx))\b/g) || [];
    const outAbs = path.resolve(outputPath);
    readSteps = [...new Set(named)]
      .filter((n) => /\.(md|txt|markdown|pdf|docx)$/i.test(n))
      .filter((n) => path.resolve(n.startsWith('/') ? n : path.join(workspace || process.cwd(), n)) !== outAbs)
      .slice(0, 8)
      .map((n) => ({
        tool: /\.(pdf|docx)$/i.test(n) ? 'read_document' : 'read_file',
        args: { path: n.startsWith('/') ? n : path.join(workspace || process.cwd(), n) },
        why: 'named in task instruction',
      }));
  }
  readSteps = readSteps
    .filter((s) => s && ['read_file', 'read_document', 'list_dir', 'search_code'].includes(String(s.tool)))
    .map((s) => {
      const p = String((s.args as any)?.path || (s.args as any)?.file || '');
      if (s.tool === 'read_file' && /\.(pdf|docx|doc|pptx|ppt|rtf|odt)$/i.test(p)) {
        return { ...s, tool: 'read_document' };
      }
      return s;
    })
    .slice(0, MAX_READ_STEPS);

  const evidence: string[] = [];
  const registry = new SourceRegistry();
  let evidenceChars = 0;
  let readsExecuted = 0;
  let readsFailed = 0;
  const resolveWorkspaceArgs = (tool: string, rawArgs: any): Record<string, unknown> => {
    const args = rawArgs && typeof rawArgs === 'object' ? { ...rawArgs } : {};
    if (!workspace || !['read_file', 'read_document', 'list_dir'].includes(tool)) return args;
    const key = typeof args.path === 'string' ? 'path' : typeof args.file === 'string' ? 'file' : null;
    if (!key) return args;
    const val = String(args[key] || '').trim();
    if (val && !path.isAbsolute(val) && !/^https?:\/\//i.test(val)) {
      const fromWs = path.resolve(workspace, val);
      const fromCwd = path.resolve(process.cwd(), val);
      if (!fs.existsSync(fromCwd) && fs.existsSync(fromWs)) args[key] = fromWs;
    }
    return args;
  };
  const execReadStep = async (step: any): Promise<void> => {
    if (ctx.signal.aborted) throw new Error('cancelled');
    const stepArgs = resolveWorkspaceArgs(String(step.tool), step.args);
    // Shared read lease — gather reads coexist with each other but queue
    // behind any writer holding the same file (read/write locks).
    const readKeys = readStepLockKeys(String(step.tool), stepArgs as Record<string, unknown>, (p) => {
      const expanded = p.startsWith('~/') ? path.join(process.env.HOME || process.cwd(), p.slice(2)) : p;
      return path.isAbsolute(expanded) ? expanded : path.resolve(workspace || process.cwd(), expanded);
    });
    const heldShared: string[] = [];
    // Batch shared acquire — reorder/arbitrate/heal inside the lock
    // layer; a fully healed batch is indistinguishable from a clean one.
    const readAcq = await acquireSharedResourceLocks(
      readKeys, ctx.task.id, ctx.task.agentId || 'builder', 15_000, effectiveTaskLockPriority(ctx.task),
    );
    // Intent-gate deferral is not a read failure — the step is postponed
    // behind a higher-priority intent, not broken; don't poison stats.
    if (!readAcq.ok) { if (!readAcq.intentConflict) readsFailed++; return; }
    for (const k of readAcq.acquired) heldShared.push(k);
    noteFleetIntentPaths(ctx.task.id, heldShared);
    let out: any;
    try {
      out = await toolExecute(String(step.tool), stepArgs, 45_000, ctx.telemetry);
    } finally {
      for (const k of heldShared) releaseSharedResourceLock(k, ctx.task.id);
    }
    readsExecuted++;
    if (out.ok === false) { readsFailed++; return; }
    const srcPath = String((stepArgs as any)?.path || (stepArgs as any)?.file || '');
    const srcKey = srcPath ? canonicalSourceKey(srcPath, workspace) : `tool:${step.tool}#${readsExecuted}`;
    const rawText = extractRawSourceText(String(step.tool), out as Record<string, unknown>);
    if (!rawText.trim()) { readsFailed++; return; }
    // Agent-internal protocol dumps (workspace_op fences etc.) are never evidence.
    const opHits = (rawText.match(/workspace_op|"op"\s*:\s*"(read|write|list)"/g) || []).length;
    if (opHits >= 3) { readsFailed++; return; }

    const doc = registry.add(srcKey, rawText.slice(0, 80_000));
    const selected = selectRelevantSections(doc, instruction, PER_SOURCE_CAP);
    const kept = selected.rendered || rawText.slice(0, PER_SOURCE_CAP);
    if (evidenceChars + kept.length > TOTAL_EVIDENCE_CAP) return;
    evidence.push(`### ${step.why || String(step.tool)} — [${srcKey}]\n${kept}`);
    evidenceChars += kept.length;
    ctx.progress(0.05 + 0.45 * (readsExecuted / Math.max(readSteps.length, 1)));
  };
  for (const step of readSteps) await execReadStep(step);

  // 2-hop gather expansion: when the instruction names subdirectories
  // (e.g. master_custody_text/, memory/) or key concepts (continuance, order,
  // hearing), discover and read matching files inside those dirs and follow
  // specific relative `.md`/`.txt` references cited by gathered index files
  // up to MAX_READ_STEPS.
  if (workspace && readsExecuted < MAX_READ_STEPS && evidenceChars < TOTAL_EVIDENCE_CAP) {
    const outAbsPre = path.resolve(outputPath);
    const alreadyTried = new Set<string>(registry.keys().map((k) => path.resolve(workspace, k)));
    alreadyTried.add(outAbsPre);
    const candidateFiles: { abs: string; score: number }[] = [];
    const qTerms = new Set(
      (instruction.toLowerCase().match(/[a-z][a-z0-9_-]{3,}/g) || [])
        .filter((w) => !['with', 'from', 'that', 'this', 'create', 'write', 'read', 'first', 'every', 'date', 'file', 'path'].includes(w)),
    );
    const scanSubdir = (relDir: string) => {
      const dirAbs = path.resolve(workspace, relDir);
      if (!fs.existsSync(dirAbs)) return;
      try {
        for (const ent of fs.readdirSync(dirAbs, { withFileTypes: true })) {
          if (!ent.isFile() || !/\.(md|txt|markdown|pdf|docx)$/i.test(ent.name)) continue;
          const abs = path.join(dirAbs, ent.name);
          if (alreadyTried.has(abs)) continue;
          const low = `${relDir}/${ent.name}`.toLowerCase();
          let score = 0;
          for (const t of qTerms) if (low.includes(t)) score += 3;
          if (/continuance|order|docket|hearing|2026-11-30|2027/i.test(low)) score += 4;
          if (/\.(md|txt)$/i.test(low)) score += 1;
          candidateFiles.push({ abs, score });
        }
      } catch { /* unreadable dir skipped */ }
    };
    for (const m of instruction.matchAll(/\b([\w.-]+)\//g)) {
      if (m[1]) scanSubdir(m[1]);
    }
    for (const defaultDir of ['memory', 'master_custody_text']) {
      if (instruction.toLowerCase().includes(defaultDir) || /continuance|order|docket|trial/i.test(instruction)) {
        scanSubdir(defaultDir);
      }
    }
    // Also follow concrete relative file refs mentioned inside gathered anchor docs (e.g. memory/2026-11-30.md, HEARING_NOTEBOOK_FEB22_2027.md).
    const gatheredText = [...registry.toTextMap().values()].join('\n');
    for (const m of gatheredText.matchAll(/\b((?:[\w.-]+\/)*[\w.-]+\.(?:md|txt|markdown))\b/g)) {
      const abs = path.resolve(workspace, m[1]);
      if (alreadyTried.has(abs)) continue;
      if (fs.existsSync(abs)) {
        try {
          if (fs.statSync(abs).isFile()) {
            const score = /2026-11-30|hearing_notebook|continuance|docket|checklist/i.test(m[1]) ? 8 : 2;
            candidateFiles.push({ abs, score });
          }
        } catch { /* skip */ }
      }
    }
    const picked = new Map<string, number>();
    for (const c of candidateFiles) {
      picked.set(c.abs, Math.max(picked.get(c.abs) ?? 0, c.score));
    }
    const followUps = [...picked.entries()]
      .filter(([, score]) => score > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, Math.max(0, MAX_READ_STEPS - readsExecuted));
    for (const [abs] of followUps) {
      if (evidenceChars >= TOTAL_EVIDENCE_CAP || readsExecuted >= MAX_READ_STEPS) break;
      await execReadStep({
        tool: /\.(pdf|docx)$/i.test(abs) ? 'read_document' : 'read_file',
        args: { path: abs },
        why: '2-hop workspace follow-up discovery',
      });
    }
  }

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
  const evidenceBySource = registry.toTextMap();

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
  const stripEmbeddedGaps = (text: string): string =>
    text.replace(/(?:^|\n)##+\s+Gaps(?:\s*\/\s*not\s*verified)?[\s\S]*?(?=\n##+\s|$)/gi, '').trim();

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
      { role: 'system', content: `Break this document task into 2-8 distinct Markdown sections (respect any explicit section count/layout in the task, e.g. ONE summary section plus one Gaps section). Output ONLY a JSON array of non-overlapping section titles, e.g. ["Summary","Gaps / not verified"].${noEvidence ? ' NOTE: no source material exists for this task — keep the document SHORT (2-4 sections) and do not pad with repeated statements about missing sources.' : ''}` },
      { role: 'user', content: instruction + (acceptanceCriteria?.requiredSections?.length ? `\n\nMust include sections covering: ${acceptanceCriteria.requiredSections.join(', ')}.` : '') },
    ],
  }).catch(() => '');
  let sections: string[] = [];
  try {
    const m = String(outlineText || '').match(/\[[\s\S]*\]/);
    const parsed = m ? JSON.parse(m[0]) : null;
    if (Array.isArray(parsed)) sections = parsed.map((s) => String(s).trim()).filter(Boolean).slice(0, noEvidence ? 4 : 8);
  } catch { /* fall through */ }
  // Deduplicate repeated Gaps headings so only a single closing Gaps section is generated.
  const nonGapSections = sections.filter((s) => !/gaps\s*\/?\s*not\s*verified|\bgaps\b/i.test(s));
  const gapSection = sections.find((s) => /gaps\s*\/?\s*not\s*verified|\bgaps\b/i.test(s));
  if (nonGapSections.length || gapSection) {
    sections = gapSection ? [...nonGapSections, gapSection] : nonGapSections;
  }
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
  // Guarantee Gaps heading when acceptance contract requires one.
  if ((acceptanceCriteria?.requireGapsSection || acceptanceCriteria?.requiredSections?.some((r) => /gaps/i.test(r)))
    && !sections.some((s) => /gaps/i.test(s))) {
    const unverifiedIdx = sections.findIndex((s) => /unverified|unknown|open/i.test(s));
    if (unverifiedIdx >= 0) {
      if (!/gaps/i.test(sections[unverifiedIdx])) {
        sections[unverifiedIdx] = `Gaps / not verified — ${sections[unverifiedIdx]}`;
      }
    } else {
      sections.push('Gaps / not verified');
    }
  }
  const hasExplicitGapsSection = sections.some((s) => /gaps/i.test(s));
  for (let si = 0; si < sections.length; si++) {
    if (ctx.signal.aborted) throw new Error('cancelled');
    const sectionTitle = sections[si];
    const isGapSection = /gaps/i.test(sectionTitle);
    const shouldAddGapsDirective = isGapSection || (!hasExplicitGapsSection && si === sections.length - 1);
    const sectionPrompt =
      `TASK:\n${instruction}\n\nSECTION TO WRITE: "${sectionTitle}"\n` +
      contractBlock +
      (shouldAddGapsDirective
        ? 'This is the gaps/closing section — include "## Gaps / not verified" without duplicating an earlier gaps block.\n'
        : 'Do NOT include any "Gaps / not verified" heading inside this section (a dedicated Gaps section is generated separately).\n') +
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
      let kept = wrapSection(sectionTitle, isGapSection ? body : stripEmbeddedGaps(body));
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
          const symPre = runSymbolicAssertions(kept);
          const repairItems = [
            ...(wantsRevise ? issues : []),
            ...symPre.hardFailures.map((h) => `SYMBOLIC INVARIANT (${h.kind} on L${h.line}): ${h.message} — ${h.repairHint}`),
          ];
          if (repairItems.length) {
            const revised = await cleanDraft([
              { role: 'system', content: DRAFT_SYSTEM },
              { role: 'user', content: sectionPrompt },
              { role: 'assistant', content: kept.slice(0, 12_000) },
              {
                role: 'user',
                content:
                  `Revise your draft above. A reviewer/assertion gate flagged these specific defects — fix EVERY one while preserving all accurate grounded statements and citations (and put [Source: filename] or [UNVERIFIED] on EVERY sentence, bullet, and table row you modify or add):\n${repairItems.map((i) => `- ${i}`).join('\n')}\n\nRewrite ONLY this section. Output ONLY the revised section.`,
              },
            ], 4000).catch(() => '');
            const candidate = revised && !revised.startsWith('__SECTION_FAILED__')
              ? wrapSection(sectionTitle, isGapSection ? revised : stripEmbeddedGaps(revised))
              : '';
            const unsupportedNew = candidate ? revisionIntroducesUnsupportedClaims(kept, candidate) : [];
            if (candidate && unsupportedNew.length) {
              critiqueStats.blockedUnsupported++;
            }
            const symCand = candidate ? runSymbolicAssertions(candidate) : null;
            const symbolicImproved = !symCand || symCand.hardFailures.length <= symPre.hardFailures.length;
            const minAcceptedLen = Math.min(kept.length * 0.5, 160);
            if (candidate && candidate.length >= minAcceptedLen && !isProtocolNoise(candidate) && !unsupportedNew.length && symbolicImproved) {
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
  } else if ((acceptanceCriteria?.requireGapsSection || acceptanceCriteria?.requiredSections?.some((r) => /gaps/i.test(r)))
    && !/^##\s+.*gaps/im.test(content)) {
    content += `\n\n## Gaps / not verified\n\n- No additional unverified gaps beyond inline [UNVERIFIED] items above [UNVERIFIED].`;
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

  // 2. Citation validation + character-offset provenance resolution (LangExtract).
  const cited = new Set<string>();
  for (const m of content.matchAll(/\[Source:\s*([^\]\|]+?)\s*\]|\[\[([^\]\|:]+)(?::[^\]]*)?\]\]/g)) {
    const rawGroup = (m[1] || m[2] || '').trim();
    for (const part of rawGroup.split(/\s*;\s*/)) {
      const rawCit = part.trim().split(/[#@]/)[0].trim();
      if (rawCit) cited.add(rawCit);
    }
  }
  const fabricated: string[] = [];
  const unverifiable: string[] = [];
  const ambiguousCitations: string[] = [];
  for (const c of cited) {
    const res = registry.resolve(c);
    if (!res.key) {
      if (/^[\w.\-/ ()]+$/.test(c) && /\.(md|txt|pdf|docx|csv|json|markdown)$/i.test(c)) unverifiable.push(c);
      else fabricated.push(c);
    } else if (res.ambiguous.length > 1) {
      ambiguousCitations.push(`${c} (${res.ambiguous.join(' | ')})`);
    }
  }
  verification.citationsChecked = cited.size;
  verification.citationsUnverifiable = unverifiable.length;
  verification.citationsFabricated = fabricated.length;
  verification.citationsAmbiguous = ambiguousCitations.length;
  if (fabricated.length) gateNotes.push(`- Fabricated citation markers (not valid source names): ${fabricated.join(', ')}`);
  if (unverifiable.length) gateNotes.push(`- Citations to sources not in the gathered set: ${unverifiable.join(', ')}`);
  if (ambiguousCitations.length) gateNotes.push(`- Ambiguous basename citations (use relative path): ${ambiguousCitations.join('; ')}`);

  // 3. Internal consistency + DSPy-style neuro-symbolic assertions (dates, sums, contradictions).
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
  const symReport = runSymbolicAssertions(content);
  verification.consistencyFlags = consistencyFlags.length;
  verification.symbolicHardFailures = symReport.hardFailures.length;
  verification.symbolicWarnings = symReport.warnings.length;
  if (consistencyFlags.length) gateNotes.push(`- Consistency: ${consistencyFlags.slice(0, 5).join('; ')}`);
  for (const h of symReport.hardFailures.slice(0, 5)) gateNotes.push(`- Symbolic assertion failed (${h.kind}): ${h.message}`);
  for (const w of symReport.warnings.slice(0, 3)) gateNotes.push(`- Symbolic consistency note: ${w.message}`);

  // 4. Acceptance criteria — the spec-anchored contract. The workspace
  // declared what "done" means; check the artifact against it directly.
  if (acceptanceCriteria) {
    const cr = checkAcceptanceCriteria(content, acceptanceCriteria);
    verification.acceptanceCriteria = { passed: cr.passed.length, failed: cr.failed };
    for (const f of cr.failed) gateNotes.push(`- Acceptance criteria FAILED: ${f}`);
  }

  // 5. Claim-level verification (Triplet binding + Local NLI + Bounded LLM Escalation)
  // and exact character-offset provenance anchoring.
  const cv = verifyClaims(content, evidenceBySource);
  const allCited = citedClaims(content);
  let provenanceAnchorsResolved = 0;
  for (const c of allCited) {
    const firstCit = c.citations[0];
    if (!firstCit) continue;
    const resolved = registry.resolve(firstCit);
    const doc = resolved.key ? registry.get(resolved.key) : undefined;
    if (doc && findExactProvenanceAnchor(doc, c.text)) provenanceAnchorsResolved++;
  }
  verification.provenanceAnchorsResolved = provenanceAnchorsResolved;

  const toTarget = (c: { text: string; citations: string[] }) => ({ text: c.text.slice(0, 500), citations: c.citations });
  const targets: { text: string; citations: string[] }[] = [];
  if (allCited.length <= 24) {
    for (const c of allCited) targets.push(toTarget(c));
  } else {
    const seenT = new Set<string>();
    for (const c of [...cv.borderlineClaims, ...allCited.filter((x) => claimNumbers(x.text).length > 0)]) {
      const k = claimComparisonKey(c.text);
      if (seenT.has(k)) continue;
      seenT.add(k);
      targets.push(toTarget(c));
      if (targets.length >= 48) break;
    }
  }
  const entailUnsupported: string[] = [];
  const judgedKeys = new Set<string>();
  const nliBackendsUsed = new Set<string>();
  let entailBatches = 0;
  for (let b = 0; b < targets.length; b += 12) {
    if (ctx.signal.aborted) break;
    const batch = targets.slice(b, b + 12);
    const items = batch.map((c, i) => ({
      id: i + 1,
      claimText: c.text,
      citations: c.citations,
      sourceExcerpt: c.citations
        .map((cit) => `[${cit}]\n${relevantExcerpt(resolveCitationSource(cit, evidenceBySource), c.text) || '(source text unavailable)'}`)
        .join('\n'),
    }));
    const batchRes = await verifyEntailmentBatch(items, {
      llm: (opts) => ctx.llm(opts),
    });
    if (batchRes.ran) {
      entailBatches++;
      for (const t of batch) judgedKeys.add(claimComparisonKey(t.text));
      for (const d of batchRes.decisions) nliBackendsUsed.add(d.backend);
      entailUnsupported.push(...batchRes.unsupportedTexts);
    }
  }
  // Borderline claims entailment never judged stay conservatively unsupported.
  for (const b of cv.borderline) {
    if (!judgedKeys.has(claimComparisonKey(b))) entailUnsupported.push(b);
  }
  const entailment = { ran: entailBatches > 0, unsupported: entailUnsupported };
  const mergedClaims = mergeEntailmentVerdicts(cv, entailment);
  verification.claimsChecked = cv.checked;
  verification.claimsSupported = mergedClaims.supported;
  verification.claimsUnsupported = mergedClaims.unsupported.length;
  verification.claimsUncited = cv.uncited;
  verification.claimsUnverified = cv.unverified;
  verification.entailmentRan = entailment.ran;
  verification.entailmentBackends = [...nliBackendsUsed];
  verification.entailmentClaimsJudged = judgedKeys.size;
  verification.entailmentTargets = targets.length;
  verification.entailmentCoverage = allCited.length ? Math.round((judgedKeys.size / allCited.length) * 100) / 100 : 1;
  if (cv.uncited > 0) {
    gateNotes.push(`- Uncited factual/bullet claims missing [Source:] or [UNVERIFIED] marker: ${cv.uncited}`);
  }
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

  // ── Phase 4: verify — deterministic disk + content check + read-back ──
  ctx.progress(0.95);
  const verify = await toolExecute('read_file', { path: outputPath }, 30_000, ctx.telemetry);
  const readBackOk = verify.ok !== false;
  const diskCheck = verifyArtifactOnDisk(outputPath, 'step:write_file', docStartMs);
  const contentCheck = diskCheck.verdict === 'verified'
    ? verifyArtifactContent(outputPath, instruction)
    : { verdict: diskCheck.verdict };
  const verified = (diskCheck.verdict === 'verified' && contentCheck.verdict === 'verified')
    || (readBackOk && typeof (verify as any)?.content === 'string' && (verify as any).content.length >= 40 && diskCheck.verdict === 'missing');
  const artifactFailures = verified
    ? []
    : [{
        path: outputPath,
        via: 'docAssemblyWorker.readback',
        verdict: diskCheck.verdict !== 'verified' ? diskCheck.verdict : contentCheck.verdict,
        bytes: diskCheck.bytes,
        note: contentCheck.note || (readBackOk ? undefined : 'tool read_file returned failure'),
      }];
  const artifactVerification = {
    declared: 1,
    verified: verified ? 1 : 0,
    failures: artifactFailures,
    allVerified: verified,
    checkedAt: Date.now(),
  };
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
    note: `doc ${path.basename(outputPath)}: ${content.length}B ${content.split('\n').length}L ${sections.length} sections, ${sectionGaps.length} gap(s)${verified ? '' : ', disk/read-back FAILED'}`.slice(0, 300),
  });

  const payload = {
    kind: 'doc',
    outputPath,
    bytes: diskCheck.bytes || content.length,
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
    artifactVerification,
    verified,
    note: verified
      ? 'Document written and disk + read-back verified.'
      : `Document failed artifact verification (${artifactFailures[0]?.verdict || 'unverified'}) — not marked complete.`,
  };

  if (!verified) {
    throw new ArtifactVerificationError(
      `artifact_verification_failed: ${path.basename(outputPath)}=${artifactFailures[0]?.verdict || 'unverified'}`,
      artifactVerification,
      payload,
    );
  }

  return payload;
};
