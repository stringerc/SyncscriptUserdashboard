/**
 * doc-provenance.ts — Structure-aware document ingestion (Docling / PageIndex
 * pattern) and exact character-offset provenance (LangExtract pattern).
 *
 * Replaces blind JSON.stringify(out) wrapping, basename-only buckets, and
 * arbitrary head-only slice(0, 16_000) truncation so SCRIBE and verifiers can
 * navigate full PDFs/motions by section tree and pin claims to exact byte/line
 * ranges. Pure TypeScript, zero network or heavy runtime dependencies.
 */

import path from 'node:path';

export interface DocSectionNode {
  id: string;
  title: string;
  level: number;
  parentId: string | null;
  lineStart: number;
  lineEnd: number;
  charStart: number;
  charEnd: number;
  pageStart: number;
  pageEnd: number;
  charCount: number;
  hasTable: boolean;
  preview: string;
}

export interface StructuredDocument {
  sourceKey: string;
  rawText: string;
  lineOffsets: number[];
  pageBreaks: number[];
  pageCount: number;
  sections: DocSectionNode[];
}

export interface SourceAnchor {
  sourceKey: string;
  lineStart: number;
  lineEnd: number;
  charStart: number;
  charEnd: number;
  pageStart: number;
  pageEnd: number;
  excerpt: string;
  score: number;
}

const MD_HEADING_RE = /^(#{1,6})\s+(.+?)\s*$/;
const LEGAL_HEADING_RE = /^(?:(?:SECTION|ARTICLE|COUNT|EXHIBIT|APPENDIX|PART)\s+[A-Z0-9IVX]+(?:[:.\s-]+.*)?|(?:[IVX]+\.|[A-Z]\.)\s+[A-Z][^\n]{2,80}|[A-Z][A-Z\s,/-]{4,60})$/;
const PAGE_MARKER_RE = /^---\s*page\s+(\d+)\s*---$|^\[page\s+(\d+)\]$/i;

/** Normalize a raw tool output (read_file / read_document / search_code / list_dir)
 *  into clean document text without JSON-escaping newlines or leaking tool metadata. */
export function extractRawSourceText(toolName: string, out: Record<string, unknown>): string {
  if (!out || out.ok === false) return '';
  if (typeof out.content === 'string') return out.content;
  if (typeof out.text === 'string') return out.text;
  if (Array.isArray(out.matches)) {
    return out.matches
      .slice(0, 80)
      .map((m: any) => {
        const f = m?.file || m?.path || '';
        const ln = m?.line ? `:${m.line}` : '';
        const txt = String(m?.text ?? m?.content ?? m?.lineText ?? '').trim();
        return f ? `${f}${ln}: ${txt}` : txt;
      })
      .filter(Boolean)
      .join('\n');
  }
  if (Array.isArray(out.entries)) {
    return out.entries
      .slice(0, 120)
      .map((e: any) => (typeof e === 'string' ? e : `${e?.type === 'dir' ? '[dir] ' : ''}${e?.name || e?.path || JSON.stringify(e)}`))
      .join('\n');
  }
  const clone: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(out)) {
    if (['ok', 'tool', 'durationMs', 'startLine', 'endLine', 'totalLines', 'truncated'].includes(k)) continue;
    clone[k] = v;
  }
  return Object.keys(clone).length ? `${toolName}:\n${JSON.stringify(clone, null, 2)}` : '';
}

/** Normalize a workspace-relative or absolute path into a collision-safe canonical key. */
export function canonicalSourceKey(rawPath: string, workspace?: string): string {
  const clean = String(rawPath || '').trim().replace(/\\/g, '/');
  if (!clean) return 'unknown';
  if (workspace && path.isAbsolute(clean)) {
    const rel = path.relative(path.resolve(workspace), path.resolve(clean)).replace(/\\/g, '/');
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel;
  }
  return clean.replace(/^\.\//, '');
}

/** Build 0-indexed character offsets where each 1-indexed line starts. */
export function buildLineOffsets(text: string): number[] {
  const offsets = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) offsets.push(i + 1);
  }
  return offsets;
}

/** Binary-search a 1-based line number from a character offset. */
export function charOffsetToLine(offsets: number[], charOffset: number): number {
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (offsets[mid] <= charOffset) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(1, hi + 1);
}

function collectPageBreaks(text: string): number[] {
  const breaks = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 12) breaks.push(i + 1);
  }
  return breaks;
}

export function charOffsetToPage(pageBreaks: number[], charOffset: number): number {
  let lo = 0;
  let hi = pageBreaks.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (pageBreaks[mid] <= charOffset) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(1, hi + 1);
}

/** Parse any plain/markdown/extracted-PDF document into a hierarchical section tree
 *  preserving tables, headings, line numbers, page numbers, and char offsets. */
export function parseDocumentStructure(sourceKey: string, rawText: string): StructuredDocument {
  const text = String(rawText || '').replace(/\r\n/g, '\n');
  const lineOffsets = buildLineOffsets(text);
  const pageBreaks = collectPageBreaks(text);
  const lines = text.split('\n');
  const headings: { title: string; level: number; lineIdx: number; charStart: number }[] = [];
  let explicitPage = 1;
  const lineExplicitPages: number[] = [];

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    if (rawLine.includes('\f')) {
      explicitPage += (rawLine.match(/\f/g) || []).length;
    }
    const line = rawLine.replace(/\f/g, '').trim();
    const pm = line.match(PAGE_MARKER_RE);
    if (pm) {
      explicitPage = parseInt(pm[1] || pm[2], 10) || explicitPage;
    }
    lineExplicitPages[i] = explicitPage;

    const md = line.match(MD_HEADING_RE);
    if (md) {
      headings.push({ title: md[2].trim().slice(0, 120), level: md[1].length, lineIdx: i, charStart: lineOffsets[i] ?? 0 });
      continue;
    }
    if (line.length >= 4 && line.length <= 80 && LEGAL_HEADING_RE.test(line) && !/[.;]$/.test(line)) {
      const level = /^(?:ARTICLE|PART|SECTION)/i.test(line) ? 1 : /^(?:[IVX]+\.)/.test(line) ? 2 : 3;
      headings.push({ title: line.slice(0, 120), level, lineIdx: i, charStart: lineOffsets[i] ?? 0 });
    }
  }

  // Synthesize page/chunk sections when an unstructured document exceeds 4000 chars with no headings.
  if (headings.length === 0) {
    if (text.length <= 4000) {
      return {
        sourceKey,
        rawText: text,
        lineOffsets,
        pageBreaks,
        pageCount: Math.max(pageBreaks.length, explicitPage),
        sections: text.trim()
          ? [{
              id: 'sec-1',
              title: path.basename(sourceKey),
              level: 1,
              parentId: null,
              lineStart: 1,
              lineEnd: lines.length,
              charStart: 0,
              charEnd: text.length,
              pageStart: 1,
              pageEnd: Math.max(pageBreaks.length, explicitPage),
              charCount: text.length,
              hasTable: /^\s*\|.*\|/m.test(text),
              preview: text.trim().slice(0, 160).replace(/\s+/g, ' '),
            }]
          : [],
      };
    }
    const CHUNK_LINES = 60;
    const sections: DocSectionNode[] = [];
    for (let start = 0; start < lines.length; start += CHUNK_LINES) {
      const end = Math.min(lines.length - 1, start + CHUNK_LINES - 1);
      const cStart = lineOffsets[start] ?? 0;
      const cEnd = end + 1 < lineOffsets.length ? lineOffsets[end + 1] - 1 : text.length;
      const slice = text.slice(cStart, cEnd);
      sections.push({
        id: `sec-${sections.length + 1}`,
        title: `Segment L${start + 1}-L${end + 1}`,
        level: 1,
        parentId: null,
        lineStart: start + 1,
        lineEnd: end + 1,
        charStart: cStart,
        charEnd: cEnd,
        pageStart: lineExplicitPages[start] || charOffsetToPage(pageBreaks, cStart),
        pageEnd: lineExplicitPages[end] || charOffsetToPage(pageBreaks, cEnd),
        charCount: slice.length,
        hasTable: /^\s*\|.*\|/m.test(slice),
        preview: slice.trim().slice(0, 160).replace(/\s+/g, ' '),
      });
    }
    return { sourceKey, rawText: text, lineOffsets, pageBreaks, pageCount: Math.max(pageBreaks.length, explicitPage), sections };
  }

  const sections: DocSectionNode[] = [];
  const stack: { id: string; level: number }[] = [];

  if (headings[0].charStart > 0 && text.slice(0, headings[0].charStart).trim().length > 20) {
    const preEnd = headings[0].charStart;
    const preLineEnd = Math.max(1, headings[0].lineIdx);
    const slice = text.slice(0, preEnd);
    sections.push({
      id: 'sec-0',
      title: 'Preamble',
      level: 1,
      parentId: null,
      lineStart: 1,
      lineEnd: preLineEnd,
      charStart: 0,
      charEnd: preEnd,
      pageStart: 1,
      pageEnd: lineExplicitPages[preLineEnd - 1] || 1,
      charCount: slice.length,
      hasTable: /^\s*\|.*\|/m.test(slice),
      preview: slice.trim().slice(0, 160).replace(/\s+/g, ' '),
    });
  }

  for (let h = 0; h < headings.length; h++) {
    const cur = headings[h];
    const next = headings[h + 1];
    const charEnd = next ? next.charStart : text.length;
    const lineEnd = next ? next.lineIdx : lines.length;
    while (stack.length && stack[stack.length - 1].level >= cur.level) stack.pop();
    const parentId = stack.length ? stack[stack.length - 1].id : null;
    const id = `sec-${h + 1}`;
    stack.push({ id, level: cur.level });
    const slice = text.slice(cur.charStart, charEnd);
    sections.push({
      id,
      title: cur.title,
      level: cur.level,
      parentId,
      lineStart: cur.lineIdx + 1,
      lineEnd: Math.max(cur.lineIdx + 1, lineEnd),
      charStart: cur.charStart,
      charEnd,
      pageStart: lineExplicitPages[cur.lineIdx] || charOffsetToPage(pageBreaks, cur.charStart),
      pageEnd: lineExplicitPages[Math.max(0, lineEnd - 1)] || charOffsetToPage(pageBreaks, charEnd),
      charCount: slice.length,
      hasTable: /^\s*\|.*\|/m.test(slice),
      preview: slice.replace(/^#{1,6}\s+[^\n]*\n?/, '').trim().slice(0, 160).replace(/\s+/g, ' '),
    });
  }

  return {
    sourceKey,
    rawText: text,
    lineOffsets,
    pageBreaks,
    pageCount: Math.max(pageBreaks.length, explicitPage),
    sections,
  };
}

/** Query-aware hierarchical selection (PageIndex pattern): preserves TOC outline
 *  and selects complete section nodes matching the task instruction/keywords
 *  rather than cutting blindly after PER_SOURCE_CAP chars. */
export function selectRelevantSections(
  doc: StructuredDocument,
  query: string,
  charBudget: number,
): { rendered: string; selectedSections: DocSectionNode[]; omittedSections: number } {
  if (!doc.rawText.trim()) return { rendered: '', selectedSections: [], omittedSections: 0 };
  if (doc.rawText.length <= charBudget) {
    return {
      rendered: doc.rawText,
      selectedSections: doc.sections,
      omittedSections: 0,
    };
  }

  const qTerms = new Set(
    String(query || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 3),
  );
  const tocLines = doc.sections.map(
    (s) => `${'  '.repeat(Math.max(0, s.level - 1))}- ${s.title} [L${s.lineStart}-L${s.lineEnd}, pp.${s.pageStart}-${s.pageEnd}${s.hasTable ? ', table' : ''}]`,
  );
  const tocHeader = `DOCUMENT TREE (${doc.sourceKey}, ${doc.rawText.length} chars, ${doc.pageCount}p):\n${tocLines.slice(0, 30).join('\n')}${tocLines.length > 30 ? `\n... (+${tocLines.length - 30} sections)` : ''}\n\n`;
  let budget = Math.max(600, charBudget - tocHeader.length);

  const scored = doc.sections.map((s, idx) => {
    const body = doc.rawText.slice(s.charStart, s.charEnd).toLowerCase();
    let hits = 0;
    for (const term of qTerms) if (body.includes(term) || s.title.toLowerCase().includes(term)) hits++;
    // Slight prior for opening section + tables so key figures survive alongside relevance hits.
    const score = hits * 3 + (idx === 0 ? 1.5 : 0) + (s.hasTable ? 0.5 : 0);
    return { sec: s, idx, score };
  });

  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);

  const chosen: typeof scored = [];
  for (const item of scored) {
    if (budget <= 120) break;
    if (item.sec.charCount <= budget || chosen.length === 0) {
      chosen.push(item);
      budget -= Math.min(budget, item.sec.charCount + 64);
    }
  }
  chosen.sort((a, b) => a.idx - b.idx);

  const chunks: string[] = [];
  for (const item of chosen) {
    const s = item.sec;
    const rawSlice = doc.rawText.slice(s.charStart, s.charEnd);
    const maxTake = chosen.length === 1 ? Math.max(600, charBudget - tocHeader.length) : rawSlice.length;
    const body = rawSlice.length > maxTake ? rawSlice.slice(0, maxTake) + '\n…[section truncated]' : rawSlice;
    chunks.push(`[[${doc.sourceKey}#L${s.lineStart}-L${s.lineEnd}]]\n${body.trimEnd()}`);
  }

  return {
    rendered: tocHeader + chunks.join('\n\n'),
    selectedSections: chosen.map((c) => c.sec),
    omittedSections: Math.max(0, doc.sections.length - chosen.length),
  };
}

/** Collision-safe source registry resolving both exact relative keys and unique basenames. */
export class SourceRegistry {
  private docs = new Map<string, StructuredDocument>();
  private byBase = new Map<string, string[]>();

  add(sourceKey: string, rawText: string): StructuredDocument {
    const cleanKey = canonicalSourceKey(sourceKey);
    const prev = this.docs.get(cleanKey);
    const combined = prev ? `${prev.rawText}\n${rawText}` : rawText;
    const doc = parseDocumentStructure(cleanKey, combined);
    this.docs.set(cleanKey, doc);

    const base = path.basename(cleanKey).toLowerCase();
    const list = this.byBase.get(base) || [];
    if (!list.includes(cleanKey)) {
      list.push(cleanKey);
      this.byBase.set(base, list);
    }
    return doc;
  }

  get(key: string): StructuredDocument | undefined {
    return this.docs.get(canonicalSourceKey(key));
  }

  keys(): string[] {
    return [...this.docs.keys()];
  }

  /** Export a Map<string, string> preserving canonical keys for backwards-compatible consumers. */
  toTextMap(): Map<string, string> {
    const out = new Map<string, string>();
    for (const [k, doc] of this.docs) out.set(k, doc.rawText);
    return out;
  }

  /** Resolve a citation string cleanly, preferring exact path > suffix path > unique basename. */
  resolve(citation: string): { key: string | null; text: string; ambiguous: string[] } {
    const clean = String(citation || '').trim().replace(/\\/g, '/').replace(/^.\//, '');
    if (!clean) return { key: null, text: '', ambiguous: [] };
    const cleanLower = clean.toLowerCase();

    for (const [k, doc] of this.docs) {
      if (k.toLowerCase() === cleanLower) return { key: k, text: doc.rawText, ambiguous: [] };
    }
    const suffixHits = [...this.docs.keys()].filter(
      (k) => k.toLowerCase().endsWith('/' + cleanLower) || k.toLowerCase().endsWith(cleanLower),
    );
    if (suffixHits.length === 1) {
      const k = suffixHits[0];
      return { key: k, text: this.docs.get(k)!.rawText, ambiguous: [] };
    }
    if (suffixHits.length > 1) {
      return { key: suffixHits[0], text: suffixHits.map((k) => this.docs.get(k)!.rawText).join('\n\n'), ambiguous: suffixHits };
    }
    const base = path.basename(cleanLower);
    const baseHits = this.byBase.get(base) || [];
    if (baseHits.length === 1) {
      const k = baseHits[0];
      return { key: k, text: this.docs.get(k)!.rawText, ambiguous: [] };
    }
    if (baseHits.length > 1) {
      return { key: baseHits[0], text: baseHits.map((k) => this.docs.get(k)!.rawText).join('\n\n'), ambiguous: baseHits };
    }
    return { key: null, text: '', ambiguous: [] };
  }
}

/** Find the highest-evidence character offset / line / page span in a source
 *  for a given claim (LangExtract exact provenance anchor). */
export function findExactProvenanceAnchor(doc: StructuredDocument, claimText: string): SourceAnchor | null {
  const src = doc.rawText;
  if (!src) return null;
  const nums = (claimText.match(/\$?\d[\d,]*(?:\.\d+)?%?/g) || []).map((n) => n.replace(/[$,%]/g, '')).filter((n) => n.length >= 2);
  const words = [...new Set(claimText.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length >= 4))];
  if (!nums.length && !words.length) return null;

  const lines = src.split('\n');
  let bestLineIdx = -1;
  let bestScore = 0;

  for (let i = 0; i < lines.length; i++) {
    const low = lines[i].toLowerCase();
    if (!low.trim()) continue;
    let numHits = 0;
    for (const n of nums) if (low.replace(/[,$%]/g, '').includes(n)) numHits++;
    let wordHits = 0;
    for (const w of words) if (low.includes(w)) wordHits++;
    const numFrac = nums.length ? numHits / nums.length : 0;
    const wordFrac = words.length ? wordHits / Math.min(words.length, 6) : 0;
    const score = nums.length ? numFrac * 0.65 + wordFrac * 0.35 : wordFrac;
    if (score > bestScore && (numHits > 0 || wordHits >= 2)) {
      bestScore = score;
      bestLineIdx = i;
    }
  }

  if (bestLineIdx < 0) return null;
  const ctxStart = Math.max(0, bestLineIdx - 1);
  const ctxEnd = Math.min(lines.length - 1, bestLineIdx + 1);
  const charStart = doc.lineOffsets[ctxStart] ?? 0;
  const coreCharStart = doc.lineOffsets[bestLineIdx] ?? charStart;
  const charEnd = ctxEnd + 1 < doc.lineOffsets.length ? doc.lineOffsets[ctxEnd + 1] - 1 : src.length;
  return {
    sourceKey: doc.sourceKey,
    lineStart: ctxStart + 1,
    lineEnd: ctxEnd + 1,
    charStart,
    charEnd,
    pageStart: charOffsetToPage(doc.pageBreaks, coreCharStart),
    pageEnd: charOffsetToPage(doc.pageBreaks, Math.max(coreCharStart, charEnd - 1)),
    excerpt: src.slice(charStart, Math.min(charEnd, charStart + 600)).trim(),
    score: Math.round(bestScore * 1000) / 1000,
  };
}
