#!/usr/bin/env node
/**
 * cortex-gmail-watch.mjs — near-real-time Gmail push for Cortex.
 *
 * Polls the live Gmail tab in Google Chrome via JXA every launchd tick
 * (~20s), extracts inbox row identities (data-legacy-thread-id — Gmail's
 * own stable key), diffs against .cortex-runtime/gmail-watch-state.json,
 * and POSTs genuinely-new threads to /api/cortex/events. Matching
 * event-routines dispatch agent tasks within seconds — versus the ≤3h
 * radar sweep this replaces for time-sensitive mail.
 *
 * First run seeds the baseline silently (no event burst for the existing
 * inbox). Honest degrade: no Gmail tab → exit 0 quietly; JXA failure →
 * exit 0 (watcher must never crash-loop).
 *
 * Launchd: com.cortex.gmail-watch.plist, StartInterval 20.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const PORT = process.env.PORT || '5173';
const EVENTS_URL = `http://127.0.0.1:${PORT}/api/cortex/events`;
const TRIAGE_URL = `http://127.0.0.1:${PORT}/api/cortex/daily/triage`;
const TRIAGE_RE = /\b(trant|motion|hearing|subpoena|summary\s+judgment|compel|dismiss|continuance|injunction|tro|deadline|urgent|court|docket|opposing\s+counsel)\b/i;
const STATE_DIR = path.join(process.cwd(), '.cortex-runtime');
const STATE_FILE = path.join(STATE_DIR, 'gmail-watch-state.json');
const MAX_SEEN = 300;
const MAX_POST = 10; // burst cap per tick — rest roll into next diff? no: unseen ids persist until posted

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return null; }
}
function saveState(s) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(s));
  } catch {}
}

const JXA = `
  const chrome = Application("Google Chrome");
  const out = { found: false, threads: [] };
  try {
    const wins = chrome.windows();
    for (let i = 0; i < wins.length; i++) {
      const tabs = wins[i].tabs();
      for (let j = 0; j < tabs.length; j++) {
        const u = tabs[j].url() || "";
        if (!u.includes("mail.google.com")) continue;
        // Only the inbox list view — thread reading panes have no tr.zA rows.
        const domExtraction = \`
          (() => {
            const rows = Array.from(document.querySelectorAll("tr.zA")).slice(0, 25);
            const items = rows.map(r => {
              const idEl = r.querySelector("[data-legacy-thread-id]") || r.querySelector("[data-thread-id]");
              const senderEl = r.querySelector(".yW span, .zF, .yP");
              const subjectEl = r.querySelector(".bqe, .bog span");
              const snippetEl = r.querySelector(".y2");
              const dateEl = r.querySelector(".xW span, .bq9 span");
              let sn = snippetEl ? snippetEl.textContent : "";
              sn = sn.trim();
              while (sn.length && (sn[0] === "-" || sn[0] === "–" || sn[0] === " ")) sn = sn.slice(1);
              const subj = subjectEl ? subjectEl.textContent.trim().replace(/^"|"$/g, "") : "";
              return {
                id: idEl ? (idEl.getAttribute("data-legacy-thread-id") || idEl.getAttribute("data-thread-id") || "") : "",
                from: senderEl ? (senderEl.getAttribute("name") || senderEl.textContent.trim()) : "",
                subject: subj,
                snippet: sn.slice(0, 300),
                date: dateEl ? dateEl.textContent.trim() : "",
                unread: r.classList.contains("zE")
              };
            }).filter(t => t.id);
            return { items };
          })()
        \`;
        const dom = tabs[j].execute({ javascript: domExtraction });
        const items = dom && dom.items ? dom.items : (Array.isArray(dom) ? dom : []);
        if (items.length) { out.found = true; out.threads = items; }
        break;
      }
      if (out.found) break;
    }
  } catch (e) {}
  JSON.stringify(out);
`;

async function scrapeGmail() {
  const { stdout } = await execFileAsync('osascript', ['-l', 'JavaScript', '-e', JXA], { timeout: 8000, maxBuffer: 1024 * 1024 });
  return JSON.parse(stdout.trim() || '{}');
}

// Auto-heal: if no Gmail tab exists, open one in the BACKGROUND (restore
// the previously active tab so focus isn't stolen). This is what makes
// the watcher resilient to the user closing the tab — Chrome only needs
// to be running, not watched. Throttled by state.lastHeal so a broken
// Gmail load can't spawn tabs every 20s.
const HEAL_JXA = `
  const chrome = Application("Google Chrome");
  const out = { healed: false, chromeRunning: true };
  try {
    const wins = chrome.windows();
    if (!wins.length) { out.chromeRunning = false; }
    else {
      const w = wins[0];
      const tabs = w.tabs();
      let has = false;
      for (let i = 0; i < tabs.length; i++) {
        if ((tabs[i].url() || "").includes("mail.google.com")) { has = true; break; }
      }
      if (!has) {
        const prev = w.activeTabIndex();
        w.tabs.push(chrome.Tab({ url: "https://mail.google.com/mail/u/0/#inbox" }));
        try { w.activeTabIndex = prev; } catch (e) {}
        out.healed = true;
      }
    }
  } catch (e) {}
  JSON.stringify(out);
`;

async function maybeHealGmailTab(state) {
  const lastHeal = Number(state?.lastHeal || 0);
  if (Date.now() - lastHeal < 10 * 60 * 1000) return state;
  try {
    const { stdout } = await execFileAsync('osascript', ['-l', 'JavaScript', '-e', HEAL_JXA], { timeout: 8000 });
    const r = JSON.parse(stdout.trim() || '{}');
    if (r?.healed) {
      console.log('[gmail-watch] no Gmail tab — opened background tab');
      saveState({ ...(state || {}), seen: state?.seen || [], lastHeal: Date.now() });
      return { ...(state || {}), lastHeal: Date.now() };
    }
  } catch {}
  return state;
}

async function postEvent(ev) {
  try {
    await fetch(EVENTS_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(ev),
      signal: AbortSignal.timeout(5000),
    });
  } catch { /* cortex-runtime down — ids are already persisted as seen,
               so a failed post is missed this cycle; the ≤3h radar sweep
               still covers it. At-most-once beats duplicate task storms. */ }
}

async function triggerAutoTriage(thread) {
  try {
    await fetch(TRIAGE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: 'gmail',
        ref: `gmail:${thread.id}`,
        from: thread.from ? String(thread.from).slice(0, 120) : undefined,
        subject: String(thread.subject || '').slice(0, 200),
        body: String(thread.snippet || '').slice(0, 600),
        openGmailQuery: {
          from: thread.from ? String(thread.from).replace(/<[^>]+>/g, '').trim().split(/\s+/)[0] : undefined,
          subject: thread.subject ? String(thread.subject).slice(0, 80) : undefined,
        },
      }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch { /* best-effort — event-routines also receives the snippet event */ }
}

async function main() {
  const prior = loadState();
  let scraped;
  try { scraped = await scrapeGmail(); } catch { process.exit(0); }
  if (!scraped?.found || !Array.isArray(scraped.threads)) {
    // No Gmail tab — try to heal (background tab, throttled) then exit.
    // Chrome fully closed → heal JXA reports chromeRunning:false honestly.
    await maybeHealGmailTab(prior);
    process.exit(0);
  }
  if (!scraped.threads.length) process.exit(0);

  const state = prior;
  const seen = new Set(state?.seen || []);
  const isFirstRun = !state;
  const fresh = scraped.threads.filter((t) => t.id && !seen.has(t.id));

  // Persist seen ids BEFORE posting — a crash mid-post can't double-fire;
  // failed posts are simply missed this cycle (radar sweep still covers).
  const nextSeen = [...seen, ...scraped.threads.map((t) => t.id)].slice(-MAX_SEEN);
  saveState({ seen: nextSeen, lastRun: Date.now(), tabFound: true });

  if (isFirstRun) process.exit(0); // baseline seed — no burst

  const toPost = fresh.slice(0, MAX_POST);
  let triagedCount = 0;
  for (const t of toPost) {
    await postEvent({
      source: 'gmail-live',
      title: String(t.subject || '(no subject)').slice(0, 200),
      text: `${t.from || 'unknown sender'}${t.date ? ` — ${t.date}` : ''}\n${t.snippet || ''}`,
      from: t.from ? String(t.from).slice(0, 120) : undefined,
      type: 'email',
      ref: `gmail:${t.id}`,
      unread: !!t.unread,
    });
    const hay = `${t.from || ''} ${t.subject || ''} ${t.snippet || ''}`;
    if (TRIAGE_RE.test(hay)) {
      await triggerAutoTriage(t);
      triagedCount++;
    }
  }
  if (toPost.length) console.log(`[gmail-watch] ${toPost.length} new thread(s) → events (${triagedCount} full triage)`);
}

main().catch(() => process.exit(0));
