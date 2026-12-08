/**
 * workers-doc.ts — SCRIBE: document-assembly worker for agent kind 'doc'.
 *
 * Builder plans a whole task as one JSON array capped at 700 output tokens —
 * fine for code edits, structurally unable to produce long-form deliverables
 * (the write_file content alone can exceed the plan budget). This worker
 * implements the research-backed doc pipeline instead:
 *
 *   gather (read-only tool plan) → draft (one big generation) →
 *   write_file → verify read-back → honest report
 *
 * Every claim-citation and GAPS discipline lives in the draft prompt; the
 * worker itself never asserts content — it moves bytes and verifies them.
 */
import type { WorkerHandler } from './runtime';
import { toolExecute, str } from './workers-shared';

const MAX_READ_STEPS = 10;
const PER_SOURCE_CAP = 24_000; // chars kept per tool result
const TOTAL_EVIDENCE_CAP = 120_000;
const DRAFT_MAX_TOKENS = 16_000;

const GATHER_SYSTEM = `You are SCRIBE's gatherer. Given a document task, output a JSON array of READ-ONLY steps to collect the source material — each {"tool": "<name>", "args": {...}, "why": "..."}. Allowed tools ONLY: read_file, list_dir, search_code. No writes, no commands. Read the files the task names first, then any indexes/manifests they point to. Output ONLY the JSON array, max ${MAX_READ_STEPS} steps.`;

const DRAFT_SYSTEM = `You are SCRIBE, Cortex's document author. Given a task and gathered source material, output the COMPLETE document — nothing else, no preamble, no commentary.

Rules:
- Markdown format unless the task says otherwise.
- Record before narrative: every substantive claim cites its source (file path or document name). If a claim cannot be tied to the gathered material, it does not belong — or it goes in the gaps section.
- End with a "## Gaps / not verified" section listing anything the sources did not support. An honest gap is a feature; a silent assumption is a failure.
- Match the depth the task asks for. A checklist is not an essay; a hearing notebook is not a stub.`;

export const docAssemblyWorker: WorkerHandler = async (ctx) => {
  const instruction = str(ctx.task.input.instruction || ctx.task.input.query);
  const outputPath = str(ctx.task.input.outputPath || ctx.task.input.path || ctx.task.input.file);
  if (!instruction) throw new Error('doc task requires input.instruction');
  if (!outputPath) throw new Error('doc task requires input.outputPath — the deliverable must name its destination');

  // ── Phase 1: gather — read-only plan, executed deterministically ──
  ctx.progress(0.05);
  const gatherPlanText = await ctx.llm({
    tier: 'reason',
    maxTokens: 900,
    messages: [
      { role: 'system', content: GATHER_SYSTEM },
      { role: 'user', content: instruction },
    ],
  });
  let readSteps: any[] = [];
  try {
    const m = gatherPlanText.match(/\[[\s\S]*\]/);
    const parsed = m ? JSON.parse(m[0]) : null;
    if (Array.isArray(parsed)) {
      readSteps = parsed
        .filter((s) => s && ['read_file', 'list_dir', 'search_code'].includes(String(s.tool)))
        .slice(0, MAX_READ_STEPS);
    }
  } catch { /* fall through with zero reads — draft still runs on instruction alone */ }

  const evidence: string[] = [];
  let evidenceChars = 0;
  let readsExecuted = 0;
  let readsFailed = 0;
  for (const step of readSteps) {
    if (ctx.signal.aborted) throw new Error('cancelled');
    const out = await toolExecute(String(step.tool), step.args && typeof step.args === 'object' ? step.args : {}, 45_000, ctx.telemetry);
    readsExecuted++;
    if (out.ok === false) { readsFailed++; continue; }
    const text = JSON.stringify(out);
    const kept = text.length > PER_SOURCE_CAP ? text.slice(0, PER_SOURCE_CAP) + '…[truncated]' : text;
    if (evidenceChars + kept.length > TOTAL_EVIDENCE_CAP) break;
    evidence.push(`### ${step.why || String(step.tool)}\n${kept}`);
    evidenceChars += kept.length;
    ctx.progress(0.05 + 0.45 * (readsExecuted / Math.max(readSteps.length, 1)));
  }

  // ── Phase 2: draft — one full-document generation ──
  ctx.progress(0.55);
  const draft = await ctx.llm({
    tier: 'deep',
    maxTokens: DRAFT_MAX_TOKENS,
    messages: [
      { role: 'system', content: DRAFT_SYSTEM },
      {
        role: 'user',
        content:
          `TASK:\n${instruction}\n\n` +
          (evidence.length
            ? `GATHERED SOURCE MATERIAL:\n${evidence.join('\n\n')}`
            : 'No source material was gathered — work only from the task description and mark everything else as unverified in Gaps.') +
          `\n\nWrite the document now. Output ONLY the document.`,
      },
    ],
  });
  const content = String(draft || '').trim();
  if (!content || content.length < 40) {
    throw new Error(`scribe produced no usable draft (${content.length} chars) — refusing to write an empty deliverable`);
  }

  // ── Phase 3: write ──
  ctx.progress(0.85);
  const write = await toolExecute('write_file', { path: outputPath, content }, 60_000, ctx.telemetry);
  if (write.ok === false) {
    throw new Error(`scribe draft succeeded but write_file failed: ${JSON.stringify(write).slice(0, 300)}`);
  }

  // ── Phase 4: verify — read the artifact back, report honest stats ──
  ctx.progress(0.95);
  const verify = await toolExecute('read_file', { path: outputPath }, 30_000, ctx.telemetry);
  const verified = verify.ok !== false;
  ctx.progress(1);

  return {
    kind: 'doc',
    outputPath,
    bytes: content.length,
    lines: content.split('\n').length,
    readsExecuted,
    readsFailed,
    readStepsPlanned: readSteps.length,
    evidenceChars,
    verified,
    note: verified
      ? 'Document written and read-back verified.'
      : 'Document written but read-back verification failed — check the file manually.',
  };
};
