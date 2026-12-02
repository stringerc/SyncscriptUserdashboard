# ELITE AUDIT — Slice 05: User-Facing App Surfaces

Repo: `/Users/Apple/syncscript` (~521k LOC TS/React monorepo, Vite + React + Electron + Capacitor)
Scope: `src/components/` (minus `cortex/`), routes, entry, hooks/utils/design-system, landing/storefront/onboarding, mobile.
Method: directory mapping → `src/App.tsx` router → strategic reads of top surfaces. Not exhaustive; line citations given throughout.

---

## 1. ARCHITECTURE

**Score: 1.5 / 4** — real engineering exists, but the provider tree is a Rube Goldberg machine and god-components dominate.

**Strengths**
- Explicit two-branch router architecture documented in-code: marketing routes get 2 providers, dashboard routes get ~15 nested providers (`src/App.tsx:142-174` `DashboardProviders`, `:206-213` comment block). Lazy `React.lazy` imports for every page (`src/App.tsx:57-136`).
- Route map is centralized and readable (`src/App.tsx:271-458`), with a thoughtful catch-all fix documented (`DashboardCatchAll`, `:197-203`) explaining a real React Router 7 bug they hit.
- `@tanstack/react-query` v5 + `zustand` v5 are dependencies (`package.json:57,142`).

**Weaknesses**
- **Provider hell:** `DashboardProviders` nests 13 contexts (`Subscription → Energy → Tasks → Team → AI → OpenClaw → GamificationPreferences → Gamification → UserPreferences → CalendarNavigation → Permission → Continuity → EmailQueueProcessor`). 56 `createContext`/`useContext` usages across `src/contexts/` + `src/utils/user-*`. Every dashboard render re-renders the entire subtree on any context change.
- **Zustand is effectively unused** — a single `src/stores/authStore.ts` (~30 lines shown) that is not wired into `AuthContext` (which is a 1,127-line hand-rolled context using `supabase.auth` + manual fetch, `src/contexts/AuthContext.tsx:227-331`). Two competing auth state systems coexist.
- **Massive god-components:** `ProjectsOperatingSystem.tsx` 5,349 lines; `TasksGoalsPage.tsx` 4,107 lines; `CalendarEventsPage.tsx` 3,902 lines; `SettingsPage.tsx` 2,001 lines; `QuickActionsDialogs.tsx` 2,298 lines. Top-15 files alone ≈ 57k lines.
- **653 component files** in `src/components/` — flat dumping ground with no domain folder discipline beyond a few subdirs (`pages/`, `app/`, `nexus/`, `projects/`, `team/`, `goals/`, `calendar/`).
- **Duplicate parallel surfaces:** `src/components/pages/AIAssistantPage.tsx` (1,487 lines) AND `src/components/app/pages/AppAIPage.tsx` (1,421 lines); `pages/TasksGoalsPage.tsx` vs `app/pages/AppTasksPage.tsx`; two landing pages (`LandingPage`, `LandingPageElite`); two gamification hubs (`GamificationHubPage`, `V2`); 15+ `dashboard/*` redirect aliases (`App.tsx:437-452`).
- Dead parallel app: `src/DashboardApp.tsx` (194 lines) — a second app entry that is not referenced by `src/main.tsx` (UNVERIFIED whether imported anywhere; `main.tsx` imports only `./App.tsx`).

## 2. CORRECTNESS

**Score: 2 / 4** — error boundaries + timeouts exist, but state handling is inconsistent.

**Strengths**
- `ErrorBoundary` class exists with sessionStorage crash persistence (`src/components/ErrorBoundary.tsx:24-44`) and is applied to most heavy routes (`App.tsx:303-353, 378-411`).
- `TasksContext` has a fetch timeout (`withTimeout`, `TasksContext.tsx:154-168`), token-generation guard against stale writes (`accessTokenRef.current === tokenAtStart`, `:179,205,211`), and toast-on-error (`:209`).
- `ProtectedRoute` gates all dashboard routes with loading + redirect (`src/components/ProtectedRoute.tsx:8-28`).
- AI tab drag/drop shipped via `useAppAiAttachments` hook (`src/hooks/useAppAiAttachments.tsx:47-49,161-198`) + `AppAiDropzoneOverlay` — real, hook-encapsulated implementation.

**Weaknesses**
- **297 `console.log` calls remain in `src/components/*.tsx`** — including debug spam in the tasks page (`TasksGoalsPage.tsx:352,372,420,422,3675`). `drop_console` terser option exists (`vite.config.ts:~23740`) but only applies to production minification; dev and any non-minified path leak internals.
- Error boundaries are **route-level, not section-level** — one failed widget kills the whole page; `fallback` prop exists but most call sites don't pass granular fallbacks.
- `TasksContext` error state exists (`error` field, `:95`) but several mutations show `toast.error` only — optimistic updates are hand-rolled per-mutation with no rollback discipline visible.
- `setTimeout` used for onboarding sequencing in `DashboardPage.tsx:~70` — fragile UX timing.
- No evidence of React Query usage for the main task/calendar surfaces — data flows through 13 bespoke contexts + direct `fetch`/repository calls (`TasksContext.tsx:186` fetches `/api/cortex/tasks/snapshot` as a side-effect inside a refresh callback — a write hidden in a read path).

## 3. PERFORMANCE

**Score: 2 / 4** — lazy routes + manualChunks are real; everything else is ad-hoc.

**Strengths**
- Every page is `React.lazy` (`App.tsx:57-136`) — route-level code splitting throughout.
- `manualChunks` vendor policy in `vite.config.ts:23691-23733`: icons/date/supabase/three/gsap/flow separated; feature chunks for workstream canvas, goals, team surfaces.
- `chunkSizeWarningLimit: 650`, terser minify with `drop_console`/`drop_debugger` (`vite.config.ts:23691-23740`).
- Comment at `AppAIPage.tsx:36-41` shows deliberate 848KB voice chunk isolation.
- 755 `useMemo`/`useCallback` call sites; 118 `React.memo` — memoization is attempted.

**Weaknesses**
- **`public/` is 413 MB**: `public/docs/audition` alone is **96 MB**, `public/splats` 129 MB of `.ply` Gaussian-splat files, `public/vad` 89 MB (silero VAD wasm/onnx), `public/mediapipe` 53 MB. These are all served as static assets — splats/models are fetched on demand presumably, but 363 files ship in the deploy artifact regardless.
- **No list virtualization**: grep for `react-virtual`/`virtualizer`/`VirtualList` across `src/` returns **zero hits** despite 4k-line calendar/tasks pages rendering potentially hundreds of items. `InfiniteDayContent`/`InfiniteTimelineCalendar` exist but are "infinite scroll" windows, not virtualized lists.
- Two giant PNG marketing screenshots (`cortex_foundry_verified_top_nav.png` 3.9 MB, `cortex_foundry_clean_navigation.png` 3.1 MB) in `public/`.
- `tsconfig.tsbuildinfo` + `build/` + `dev-dist/` committed at repo root — deploy artifact pollution.
- `@tanstack/react-query` installed but main data surfaces bypass it (see §2).

## 4. ACCESSIBILITY

**Score: 1 / 4** — near-absent on app surfaces.

- Only **341 `aria-*`/`role=` attributes across all of `src/components/`** (628 tsx files). Density ≈ 0.5 per file.
- Worst offenders: `SettingsPage.tsx` **0**, `SignupPage.tsx` **0**, `SecondBrainPage.tsx` **0**, `SecurityPage.tsx` **0**, `TeamCollaborationPage.tsx` **0**, `TermsPage.tsx` **0`, `TrustPage.tsx` **0** (from `grep -c` on pages dir).
- Best: `TasksGoalsPage.tsx` 22, `LandingPageElite.tsx` 16 — still thin for a 4,107-line app.
- `KeyboardShortcutsOverlay` exists (`App.tsx:262`) and `useSchedulingKeyboard` hook exists — keyboard support is partial, not systematic.
- No evidence of focus-trap management audit, skip-links, or reduced-motion respect beyond `motion/react` defaults. `aria-label` usage is incidental, not designed.
- Tailwind `prefers-reduced-motion` handling: not checked (UNVERIFIED).

## 5. DESIGN SYSTEM

**Score: 2 / 4** — tokens exist and shadcn/ui is real, but adoption is inconsistent.

- **Real token system:** `src/lib/design-system/tokens.tsx` — a coherent "Sony/Apple-inspired" palette (background/text/accent/gradients, tier accents) plus `card-effects`, `scroll-animations`, `text-animations`, `webgl-effects`, `magnetic-cursor` (`src/lib/design-system/`).
- **Tailwind config** has fluid type scale (`clamp()` fontSize `fluid-xs`…`fluid-6xl`), fluid spacing, `safe-bottom` env inset, custom screens (`tailwind.config.ts:8-50`).
- **51 shadcn/ui primitives** in `src/components/ui/` (accordion→pagination…) — standard Radix-based system.
- **BUT:** only **3 files** import from `@/lib/design-system` — the tokens are mostly decorative/showcase (`DesignSystemShowcase` route at `App.tsx:423` is itself a dev route). Components overwhelmingly use raw Tailwind classes + hardcoded hex (e.g., `ErrorBoundary.tsx:46` `bg-red-500/10`, inline `style` blocks). Two parallel styling vocabularies: token system vs. ad-hoc Tailwind.
- `src/index.css` + `src/app.css` + `src/styles/` + `src/index.html` (stale duplicate of root `index.html` with generic "SyncScript Dashboard" title — **dead file**, vite root is repo root).

## 6. PRODUCT SCOPE

**Score: 3 / 4** — this is not one product; it's a suite, and the route map proves it.

**Route map** (`src/App.tsx:271-458`):

| Surface | Routes | Verdict |
|---|---|---|
| Marketing site | `/`, `/landing-elite`, `/landing-v2`, `/cortexshield`, `/features`, `/pricing`, `/faq`, `/about`, `/blog[/:slug]`, `/careers`, `/press`, `/docs`, `/help`, `/api-reference`, `/community`, `/privacy`, `/terms`, `/trust`, `/changelog`, `/docs/api`, `/security`, `/contact`, `/guide/energy-scheduling` | Real, ~24 pages (`src/components/pages/`, 53 files) |
| Auth | `/login`, `/signup`, `/auth`, `/logout`, `/forgot-password`, `/auth/callback`, `/oauth-callback` | Real |
| **Dashboard app** | `/dashboard`, `/tasks`, `/calendar`, `/financials`, `/email`, `/ai`, `/energy`, `/resonance-engine`, `/brain`, `/team`, `/analytics`, `/gaming`, `/gaming-v2`, `/integrations`, `/enterprise`, `/scripts-templates`, `/team-scripts`, `/settings`, `/onboarding`, `/onboarding-v2`, `/resonance-report`, `/team-energy`, `/share` | Real — 21 surfaces, this is the actual product |
| **App/ mobile shell** | `/app`, `/app/tasks`, `/app/calendar`, `/app/ai-assistant`, `/app/financial`, `/app/settings`, `/app/profile`, `/app/google-calendar` | **Mostly redirects/stubs** — `AppTasksPage.tsx` is literally `<Navigate to="/tasks">` (7 lines) |
| Cortex surfaces | `/cortex`, `/cortex/chat`, `/cortex/visualizer`, `/cortex/teleprompter`, `/cortex/mobile`, `/visualizer`, `/cortana` | Real but excluded from this slice |
| **Demo/dev routes shipped to prod** | `/permission-testing`, `/design-system`, `/showcase/progress`, `/showcase/profile-menu`, `/showcase/event-task-system` | Dev tools inside `DashboardShell` — behind auth but still bundled |
| Redirect aliases | `/dashboard/*` → canonical paths, `/library`, `/agents`, `/all-features` | 15+ aliases |

- **Three separate frontends exist outside this router:** `dashboard/` (a whole separate Vite-ish app dir with its own `index.html`, `api/`, `dist/`, dozens of `.md` docs), `landing/correct-landing/` (nested standalone Vite app + committed `.git` + `build/` output), and `storefront/` (Gumroad syndication toolchain — `gumroad-*.mjs`, `products/`, `promo-hookpack/`). Plus root-level `onboarding.html`, `syncscript-rendered.html`, `test-*.html` ×8.
- Branding is split-brain: appId `app.quicksync.getoutofjailfree`, appName **"Cortex"**, iOS title "Cortex", while marketing says "SyncScript" (`index.html:8,13,29`).

## 7. DEAD CODE

**Score: 0.5 / 4** — repo hygiene is the worst finding in this slice.

- **Repo root is a landfill:** ~150+ `tmp-*.png`, `tmp-*.mjs`, `tmp-terminal-*-strings.txt`, `workstream-*.png/json`, `state-*.png`, `tasks-*.png`, `verify-*.png`, `test-*.html`/`.js`/`.ts` (≈25 test scripts: `test-electron-*.js` ×10, `test-binding*.js` ×5), `spladbg.tmp.mjs`, `patch_image_tool.py`, `scan-global.js`, `simple-*.js` ×5. None referenced by the app (UNVERIFIED individually, but they're QA artifacts).
- **`vite.config.ts.backup` and `vite.config.ts.backup2`** at root — backup files of a protected high-blast-radius file.
- **Duplicate components:** `AIInsightsSection.tsx` (31k), `AIInsightsSection-fixed.tsx` (24k), `AIInsightsSectionOriginal.tsx` (27k) — three variants, only one imported (`TasksGoalsPage.tsx:22` imports `AIInsightsContent` from `../AIInsightsSection`).
- **`src/index.html`, `src/package.json`, `src/app.js`, `src/server.js`, `src/test-dates.html`, `src/BETA_ONBOARDING_DEMO.html`** — stray non-source files inside `src/`; `src/index.html` is a stale Vite template (generic title, `/src/main.tsx` path that doesn't resolve from there).
- **~80 markdown docs dumped in `src/`** root (`src/ADMIN_DASHBOARD_SERVER_STATUS.md`, `src/YOUR_DISCORD_CREDENTIALS.md`, `src/DEPLOY_NOW.md`…) — documentation as code pollution; `YOUR_DISCORD_CREDENTIALS.md` filename alone is a red flag.
- `public/` contains `cortex-mockup.html`, `cortex-mockup-v2.html`, `nim-dashboard/index.html`, `app/1-shell.html`…`8-close-js.html` — static HTML prototypes served publicly.
- `dashboard/` dir is a parallel abandoned(?) product surface.
- Orphaned routes: `/permission-testing`, `/design-system`, `/showcase/*` have no nav links presumably (UNVERIFIED) but are reachable when authenticated.

## 8. TYPE SAFETY

**Score: 1.5 / 4**

- `tsconfig`: `"strict": true` ✓ but `"noUnusedLocals": false`, `"noUnusedParameters": false`, `"allowJs": true` — strictness is partial.
- **981 `any`-typed expressions in `src/components/*.tsx`** across **175 files**; 294 `any` mentions in `pages/` alone. `DashboardPage.tsx:54` `useState<any>(null)` for sample data; `TasksContext.tsx:191` `(allTasks || []).map((t: any) => …)`.
- `window as any` casts for Capacitor detection (`App.tsx:221-228`).
- `src/` also contains `src/test-dates.html`, `src/app.js`, `src/test-resonance.ts` — JS/TS test files inside source.

## 9. MOBILE

**Score: 2 / 4** — real Capacitor project, unclear product intent.

- `capacitor.config.ts`: real config — `appId: 'app.quicksync.getoutofjailfree'`, `appName: 'Cortex'`, `webDir: 'build'`, iOS scheme `Cortex`, `cleartext: true` (⚠️ cleartext traffic enabled).
- `ios/App/App.xcodeproj/project.pbxproj` + `Info.plist` + `CapApp-SPM` exist — a real Xcode project, not vestigial.
- `RootRouteElement` (`App.tsx:215-242`) detects native/standalone and renders `CortexMobileCompanion` instead of the landing page — mobile is a **different product surface** (Cortex companion), not the dashboard.
- `/app/*` routes exist as a mobile-ish shell but are redirect stubs (§6).
- No Android dir visible at root (`android/` absent — UNVERIFIED, only `ios/` + capacitor config found).
- `BfcacheRouterSync` + `CapacitorRouterSync` (`App.tsx:257-258`) show real mobile router handling.

---

## SCORES SUMMARY

| Vector | Score |
|---|---|
| Architecture | 1.5 |
| Correctness | 2 |
| Performance | 2 |
| Accessibility | 1 |
| Design system | 2 |
| Product scope | 3 |
| Dead code | 0.5 |
| Type safety | 1.5 |
| Mobile | 2 |

## TOP FINDINGS FOR PARENT AGENT

1. **Repo hygiene is catastrophic** — ~200 stray tmp/test/screenshot files at root, `vite.config.ts.backup{,2}`, 3 variants of `AIInsightsSection`, stale `src/index.html`/`src/package.json`/`src/server.js`/`src/app.js`, ~80 `.md` files inside `src/`, `public/` = 413 MB (96 MB audition docs, 129 MB splats).
2. **God-components**: `TasksGoalsPage.tsx` 4,107 lines, `CalendarEventsPage.tsx` 3,902, `SettingsPage.tsx` 2,001, `ProjectsOperatingSystem.tsx` 5,349 (out of slice but imported by tasks).
3. **Accessibility is essentially absent** on app surfaces — 341 aria attributes across 628 files; SettingsPage/SignupPage/TeamCollaborationPage have zero.
4. **Zustand + react-query installed but bypassed** — 13 nested bespoke contexts carry all state; auth exists twice (context + unused store).
5. **Demo/dev routes reachable in production bundle**: `/permission-testing`, `/design-system`, `/showcase/*` inside authenticated shell.
6. **Branding split-brain**: SyncScript marketing vs "Cortex" app name/appId.
7. **`console.log` debug spam** (297 sites) in components including task-completion logging.
8. **No list virtualization anywhere** despite multi-thousand-line calendar/tasks UIs.
9. **Two parallel product shells**: `/dashboard/*` (real) vs `/app/*` (redirect stubs), plus a separate `dashboard/` directory app and `landing/correct-landing/` nested app.
10. **UNVERIFIED items**: whether `DashboardApp.tsx`/`src/index.html` are imported anywhere; whether `/permission-testing` etc. are linked in nav; Android mobile presence.
