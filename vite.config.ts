
// dotenvx must evaluate first: it decrypts .env/.env.local (encrypted at rest)
// into process.env via .env.keys before any other module reads env vars.
import '@dotenvx/dotenvx/config';
import { defineConfig, loadEnv, type Plugin, type PluginOption } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import { z } from 'zod';
// vite-plugin-prerender uses require() internally which crashes in ESM scope.
// Only import it dynamically when actually needed (Vercel/CI builds).
// import vitePrerender from 'vite-plugin-prerender';
import { sentryVitePlugin } from '@sentry/vite-plugin';
import path from 'path';
import { readFileSync, existsSync } from 'fs';
import * as fsSync from 'fs';
import fs from 'fs/promises';
import os from 'os';
import { execSync, execFile, execFileSync, spawn } from 'child_process';
import { timingSafeEqual } from 'crypto';
import { pathToFileURL } from 'url';
import { cortexObsidianMemory } from './src/lib/cortex-obsidian-memory';
import { assertFact, factsAsOf, activeFacts, recallFacts, semanticRecallFacts, factHistory, getMemoryBlock, setMemoryBlock, listMemoryBlocks } from './src/lib/cortex-fact-store';
import { surfaceSpecToMessages } from './src/lib/a2ui-emit';
import { promptGuardCheck, screenUntrustedContent } from './src/lib/prompt-guard';
import { parseToolCallArgs } from './src/lib/cortex-tool-args';
import { sentenceToNexusProsodySegment } from './src/utils/nexus-tts-prosody';
import { getSelfCalibration, type CalibrationParam } from './src/lib/consciousness/self-calibration';
import { getEpisodicFutureThinking } from './src/lib/consciousness/eft-rollouts';
import { runAgenticTurn, turnLikelyNeedsTools, type AgentMessage } from './src/lib/cortex-agent/loop';
import { isAffirmation, takeAffirmed, peekPending, recordOffer, detectOffer, declineIntention } from './src/lib/cortex-agent/intentions';
import { CORTEX_TOOLS } from './src/server/cortex-tools-schema';
import { registerCortexAutonomyRoutes } from './src/server/cortex-autonomy-routes';
import { registerCortexProcessRoutes, registerCortexTraceRoutes } from './src/server/cortex-observability-routes';
import { registerCortexCognitionRoutes } from './src/server/cortex-cognition-routes';
import { registerCortexStrategicRoutes } from './src/server/cortex-strategic-routes';
import { registerCortexOpsRoutes } from './src/server/cortex-ops-routes';
import { registerCortexAmbientContextRoute } from './src/server/cortex-ambient-context-route';
import { registerCortexVitalsRoutes } from './src/server/cortex-vitals-routes';
import { registerCortexChatRoutes } from './src/server/cortex-chat-routes';
import { registerCortexConsciousnessRoutes } from './src/server/cortex-consciousness-routes';
import { registerCortexPeripheryRoutes } from './src/server/cortex-periphery-routes';
import { registerCortexDispatchRoutes } from './src/server/cortex-dispatch-routes';
import { registerCortexVoiceRoutes } from './src/server/cortex-voice-routes';
import { registerCortexToolsRoutes } from './src/server/cortex-tools-routes';
import { registerCortexNexusRoutes } from './src/server/cortex-nexus-routes';
import { registerCortexMediaProxyRoutes } from './src/server/cortex-media-proxy-routes';
import { registerCortexInitiativeRoutes } from './src/server/cortex-initiative-routes';
import { registerCortexDistributionRoutes } from './src/server/cortex-distribution-routes';
import { registerCortexStateRoutes } from './src/server/cortex-state-routes';
import { registerCortexModelsRoutes } from './src/server/cortex-models-routes';
import { registerCortexFleetStateRoutes } from './src/server/cortex-fleet-state-routes';
import { jsonRes, readBody } from './src/server/cortex-http';
import { getAutonomyMode, AUTONOMY_DIRECTIVE } from './src/lib/cortex-agent/autonomy';
import { getContinuityBrief, recordContinuityTurn } from './src/lib/cortex-agent/continuity';
import { precompileReflex } from './src/lib/cortex-agent/reflex';
import { ensureSidecar, warmSidecar, sweepIdleSidecars, sidecarStatus } from './src/lib/cortex-agent/sidecars';
import { scanExternalWork } from './src/lib/cortex-agent/external-activity';
import { saveLearnedSkill, loadLearnedSkill, listLearnedSkills, matchLearnedSkill, learnedSkillDigest, recordSkillOutcome, skillEvidenceQuality } from './src/lib/cortex-agent/learned-skills';
import { startSelfRegulation } from './src/lib/cortex-agent/self-regulation';
import { obsidianRestEnabled, obsidianRestStatus, obsidianRestList, obsidianRestRead, obsidianRestWrite, obsidianRestSearch } from './src/lib/cortex-obsidian-rest';
import { imsgRpcChats, imsgRpcHistory, imsgRpcSend, imsgRpcHealth } from './src/lib/imsg-rpc';

/**
 * loadEnv() reads .env files raw — with dotenvx-encrypted files it would
 * return `encrypted:...` ciphertext. Rehydrate those values from
 * process.env (populated decrypted by @dotenvx/dotenvx/config above).
 * Plaintext values pass through untouched, so unencrypted env files and
 * CI-injected vars behave exactly as before.
 */
function loadCortexEnv(mode: string): Record<string, string> {
  const env = loadEnv(mode, process.cwd(), '');
  for (const key of Object.keys(env)) {
    const v = env[key];
    if (typeof v === 'string' && v.startsWith('encrypted:') && process.env[key]) {
      env[key] = process.env[key] as string;
    }
  }
  return env;
}

/** First value of an env var (comma-list aware, quote-stripped). dotenvx has
 *  already decrypted process.env by the time middlewares run. */
function resolveEnvKey(name: string): string {
  const v = process.env[name];
  if (typeof v !== 'string' || !v) return '';
  return v.split(',')[0].trim().replace(/^["']|["']$/g, '');
}

// ── In-process Remotion renderer ──────────────────────────────────────────
// render_video used to spawn `node render-video.mjs` per call, which re-bundles
// the composition (~30-60s) every render. This keeps @remotion/bundler +
// @remotion/renderer loaded in the Vite process with a cached serveUrl per
// entry point, serialised through a promise queue (renders are CPU/IO heavy —
// parallel renders thrash the machine). Falls back to the subprocess path if
// the in-process import fails.
interface RemotionApi {
  bundle: (opts: any) => Promise<string>;
  ensureBrowser: () => Promise<any>;
  renderMedia: (opts: any) => Promise<any>;
  renderStill: (opts: any) => Promise<any>;
  selectComposition: (opts: any) => Promise<any>;
}
let __remotionApi: RemotionApi | null = null;
const __remotionServeUrls = new Map<string, string>();
let __remotionQueue: Promise<unknown> = Promise.resolve();

async function getRemotionApi(remotionDir: string): Promise<RemotionApi | null> {
  if (__remotionApi) return __remotionApi;
  try {
    const imp = async (pkg: string) => {
      const url = pathToFileURL(path.join(remotionDir, 'node_modules', pkg, 'dist', 'index.js')).href;
      const mod: any = await import(url);
      return mod?.default ?? mod;
    };
    const bundler: any = await imp('@remotion/bundler');
    const renderer: any = await imp('@remotion/renderer');
    const pick = (m: any, names: string[]) => names.map((n) => m?.[n]).find(Boolean);
    __remotionApi = {
      bundle: pick(bundler, ['bundle']),
      ensureBrowser: pick(renderer, ['ensureBrowser']),
      renderMedia: pick(renderer, ['renderMedia']),
      renderStill: pick(renderer, ['renderStill']),
      selectComposition: pick(renderer, ['selectComposition']),
    } as RemotionApi;
    if (!__remotionApi.bundle || !__remotionApi.renderMedia) __remotionApi = null;
    return __remotionApi;
  } catch {
    return null;
  }
}

function enqueueRemotion<T>(job: () => Promise<T>): Promise<T> {
  const run = __remotionQueue.then(job, job);
  __remotionQueue = run.then(() => undefined, () => undefined);
  return run;
}

async function renderVideoInProcess(opts: {
  remotionDir: string;
  composition: string;
  outputPath: string;
  inputProps?: any;
  frames?: string;
  onProgress?: (pct: number) => void;
}): Promise<{ ok: boolean; error?: string }> {
  return enqueueRemotion(async () => {
    const api = await getRemotionApi(opts.remotionDir);
    if (!api) return { ok: false, error: 'in-process renderer unavailable' };
    const entryPoint = path.join(opts.remotionDir, 'src', 'index.ts');
    let serveUrl = __remotionServeUrls.get(entryPoint);
    if (!serveUrl) {
      serveUrl = await api.bundle({ entryPoint, rootDir: opts.remotionDir });
      __remotionServeUrls.set(entryPoint, serveUrl);
    }
    const browserInfo = await api.ensureBrowser();
    const browserExecutable = typeof browserInfo === 'string' ? browserInfo : browserInfo?.path ?? null;
    const composition = await api.selectComposition({
      serveUrl, id: opts.composition, inputProps: opts.inputProps, browserExecutable,
    });
    const [f0, f1] = opts.frames ? opts.frames.split('-').map((s) => parseInt(s, 10)) : [0, composition.durationInFrames - 1];
    await api.renderMedia({
      composition,
      serveUrl,
      codec: 'h264',
      outputLocation: opts.outputPath,
      inputProps: opts.inputProps,
      frameRange: [Number.isFinite(f0) ? f0 : 0, Number.isFinite(f1) ? f1 : composition.durationInFrames - 1],
      chromiumOptions: { gl: process.env.REMOTION_GL ?? 'angle' },
      browserExecutable,
      onProgress: opts.onProgress ? ({ progress }: any) => opts.onProgress!(Math.round(progress * 100)) : undefined,
    });
    return { ok: true };
  });
}

/** AG-UI vocabulary layer — tags each SSE data payload with a `type` field
 *  using AG-UI event names (TEXT_MESSAGE_CONTENT, REASONING_MESSAGE_CONTENT,
 *  TOOL_CALL_END, RUN_FINISHED) so external AG-UI-aware clients can consume
 *  the stream without a protocol migration. Purely additive: existing
 *  fields (token/finishReason/toolCall/reasoning) are untouched. */
// Screen a list of tool results (search hits, fetched snippets) for
// indirect prompt injection. Each item's title+snippet is untrusted
// third-party text. Unsafe items are dropped; the caller surfaces
// `withheld` count + worst verdict so the model knows coverage shrank.
async function screenToolResults<T extends { title?: string; snippet?: string; url?: string }>(
  items: T[],
): Promise<{ results: T[]; withheld: number; worst: string }> {
  const screened = await Promise.all(items.map(async (item) => {
    const text = `${item.title || ''}\n${item.snippet || ''}`.trim();
    if (!text) return { item, verdict: 'safe' as const };
    const s = await screenUntrustedContent(text);
    return { item, verdict: s.verdict };
  }));
  const order: Record<string, number> = { safe: 0, unknown: 1, suspicious: 2, unsafe: 3 };
  let worst = 'safe';
  for (const s of screened) {
    if ((order[s.verdict] ?? 0) > (order[worst] ?? 0)) worst = s.verdict;
  }
  return {
    results: screened.filter((s) => s.verdict !== 'unsafe').map((s) => s.item),
    withheld: screened.filter((s) => s.verdict === 'unsafe').length,
    worst,
  };
}

import { generateSplat } from './src/lib/cortex-splat-gen';
import { validateArtifacts } from './src/lib/cortex-artifacts';
import { recordForecastOutcome, loadCalibration } from './src/lib/cortex-agents/forecaster';
import { getAutonomousVigilance } from './src/lib/cortex-autonomous-vigilance';
import { deriveSomaticState, type SomaticSample } from './src/lib/cortex-somatic';
import { getAgentRuntime } from './src/lib/cortex-agents/runtime';
import { peekGenerativeAttentionLoop, setGalInteroceptionSignal } from './src/lib/consciousness/generative-attention';
import { peekAttentionVetoAgent } from './src/lib/consciousness/veto-agent';
import { clusterEpisodeEmbeddings } from './src/lib/consciousness/episode-themes';
import { describeAttentionMeta } from './src/lib/consciousness/attention-meta';
import { getInteroceptiveState } from './src/lib/cortex-agent/interoceptive';
import { createProvenanceStripper } from './src/lib/cortex-agent/provenance-tags';
import { getConsciousOrchestrator } from './src/lib/consciousness/conscious-orchestrator';
import { CAPABILITY_CATALOG, detectCapabilityGap, capabilityGapKey } from './src/lib/consciousness/capability-manifest';
import { summaryAdmitsIrrelevance } from './src/lib/consciousness/persistent-self-model';
import { inferWeight } from './src/lib/cortex-agents/registry';
import { recordAgentOutcome } from './src/lib/cortex-agents/outcomes';
import { archiveTask, readArchive } from './src/lib/cortex-agents/archive';
import { searchTraces } from './src/lib/cortex-agents/trace-search';
import { listStrategyProposals, decideStrategyProposal, reconcileStrategyProposals, fileBudgetProposal, fileStrategyProposals, autoApproveSafeStrategyProposals, setOnProposalFiledHook } from './src/lib/cortex-agents/strategy-proposals';
import { listGrants, createGrant, revokeGrant } from './src/lib/cortex-agent/standing-grants';
import { recordIncidentFailure, resolveIncidentsOnSuccess, listIncidents, escalateStaleIncidents, sweepIncidentTtl, dismissIncident, dismissAllIncidents, autoVerifyIncident } from './src/lib/cortex-agents/incidents';
import { issueDirective, listDirectives, ackDirective, cancelDirective } from './src/lib/cortex-agents/directives';
import { listMessages, sendMessage, meshStats, deadLetters, MESH_CHANNELS } from './src/lib/cortex-agents/messages';
import { listRooms, getRoom, roomMessages, createRoom, postToRoom, makeGroupSpeakHandler } from './src/lib/cortex-agents/group-chat';
import { listEventRoutines, addEventRoutine, removeEventRoutine, fireEventRoutines } from './src/lib/cortex-agents/event-routines';
import { listPages, getPage, removePage } from './src/lib/cortex-agents/pages';
import { listMcpServers, addMcpServer, removeMcpServer, setMcpServerTrust, listServerTools, cachedTools, callMcpToolByName } from './src/lib/cortex-agents/mcp-client';
import { computerStatus, ensureComputer, computerExec, computerTerminal, computerPort, computerDesktop, computerDeskPort, computerScreenshot, stopComputer, destroyComputer } from './src/lib/cortex-agents/computer';
import { wsRead, wsWrite, wsDelete, wsList, workspaceStats, archiveMission, isValidNamespace } from './src/lib/cortex-agents/agent-workspace';
import { MISSION_CONTROL_HTML } from './src/lib/cortex-agents/mission-control-page';
import { openVerification, listVerifications, getVerification, verificationStats, setVerificationRuntime } from './src/lib/cortex-agents/verification';
import { listPatrolSpecs, patrolState, startPatrolMesh, requestHealVerification } from './src/lib/cortex-agents/patrols';
import { registerSkill, getSkill, listSkills, acquireSkill, releaseSkill, composeSkills, recordSkillOutcome, skillStats, setSkillsRuntime } from './src/lib/cortex-agents/skills';
import { selectPolicy, policyStats, startLearningLayer, POLICY_ARMS } from './src/lib/cortex-agents/learning';
import { fluxMap, fluxRank } from './src/lib/cortex-agents/flux';
import { ambientField, signalMap } from './src/lib/cortex-agents/signals';
import { selfInvestigationTick, getRecentInvestigations, getInvestigationState, healClassSuppressed, claimGapProbe, remediationStats } from './src/lib/cortex-agents/self-investigate';
import { SocialToMLayer, registerActiveSocialToM } from './src/lib/consciousness/social-tom';
import { planCoherence, planContextFor, planGate } from './src/lib/cortex-agent/plan-coherence';
import { meshStats as meshBusStats } from './src/lib/cortex-agents/mesh';
import { workspaceStats as wsStoreStats } from './src/lib/cortex-agents/agent-workspace';
import { loadMission, saveMission, upsertGoal, verifyOps, goalProgress, routineYield, suggestCadence, planBlocks, startExperiment, reportExperiments, ventureYieldBreakdown, type OpsItem, type MissionGoal, type CadenceEntry } from './src/lib/cortex-agents/mission';
import { listVentures, isValidVenture, ventureFromQueueType, updateVenture, dueVentures, markVentureRan, recordVentureCycle, ventureCyclesToday, listPlanItems, upsertPlanItem, deletePlanItem } from './src/lib/cortex-ventures';
import { maybeFileAdoptionFollowup } from './src/lib/cortex-agents/adoption';
import { registerAgentWorkers, makeEphemeralWorker, expandTaskSpec } from './src/lib/cortex-agents/workers';
import { enqueueDistributionItem, DISTRIBUTION_ITEM_TYPES } from './src/lib/cortex-agents/distribution';
import {
  COUNSEL_CONSOLES, conveneCounsel, filePosition, openRebuttal, closeRebuttal,
  recordSynthesis, decideCounsel, cancelCounsel, pollBoard,
  getCounselSession, listCounselSessions, markCounselDiscordNotified,
  autoClearCounselPolls, noteSynthesisAttempt, POSITION_TIMEOUT_MS,
} from './src/lib/cortex-counsel';
import { defenseSystemPrefix } from './src/lib/cortex-agents/prompt-defense';
import { runSandboxed, sandboxStatus } from './src/lib/cortex-sandbox';
import { traceSummary, traceRows, eventSummary } from './src/lib/cortex-analytics';
import { GOVERNANCE_CHARTER } from './src/lib/cortex-agents/governance-charter';
import { instinctsBlock, listInstincts, promotableInstincts } from './src/lib/cortex-agents/instincts';
import { listEvals, getEval, fileEvalDefinition, runEval, readRuns, evalScorecard, evalComparison, type GraderSpec, type EvalArm } from './src/lib/cortex-agents/evals';
import { computeCounselScorecard } from './src/lib/cortex-agents/counsel-scorecard';
import { initEventLog, readEvents, getEventLogStats, verifyEventLog } from './src/lib/cortex-agents/eventlog';
import { tailModelHealthHistory } from './src/lib/cortex-agents/sentinel';
import { assessCoverage, assessGoal, fileCapabilityGaps, recordCapabilityUse } from './src/lib/cortex-agent/capability-map';
import { lookupAnswer, storeAnswer, cacheStats, isCacheableQuestion, stateEpoch } from './src/lib/cortex-agent/answer-cache';
import { correctionBlock } from './src/lib/cortex-agent/claim-check';
import { epistemicGate } from './src/lib/cortex-agent/epistemic';
import { scheduleEpistemicAudit } from './src/lib/cortex-agent/epistemic-audit';
import { selfReliabilityDigest } from './src/lib/cortex-agent/calibration';
import { runCanary, canaryReport } from './src/lib/cortex-agent/canary';
import { liveStateDigest } from './src/lib/cortex-agent/system-vitals';
import { recallCortexMemory, retainCortexMemory, fetchCortexMemoryGraph } from './src/lib/cortex-memory';
import { runScenarioSimulation, getSimulationHistory } from './src/lib/cortex-simulation';
import { probeCompetitorIntelligence, listCompetitorRadar } from './src/lib/cortex-competitor-recon';
import { detectBeliefClashes } from './src/lib/cortex-counsel';
import { generateSprintReelManifest } from './src/lib/cortex-sprint-reel';
import type { RouteTier } from './src/lib/cortex-agents/types';
import { normalizeForSpeech } from './src/lib/tts-speech-normalize';
import {
  verifyDiscordSignature, discordApi, buildCommandSpecs, handleDiscordInteraction,
  formatProposalCard, formatStrategyProposalCard, formatDigest, formatForecastList,
  loadPushState, savePushState, consumePushBudget, alreadyPosted, markPosted,
  digestAlreadySent, markDigestSent,
  loadDiscordThreads, saveDiscordThreads, threadNameFor, formatTaskResult, routeAskAgent,
  parseDevinRequest, devinKindFor, loadDevinLinks, saveDevinLinks,
} from './src/lib/cortex-discord';

const AGENT_LABELS_SAFE: Record<string, string> = {
  sentinel: 'SENTINEL', scout: 'SCOUT', librarian: 'LIBRARIAN', builder: 'BUILDER',
  reviewer: 'REVIEWER', runner: 'RUNNER', distributor: 'DISTRIBUTOR', warden: 'WARDEN',
  forecaster: 'FORECASTER', prep: 'PREP', devin: 'DEVIN',
};
import { getCortexProactiveInitiative } from './src/lib/cortex-proactive-initiative';
import {
  syncProposals as ledgerSyncProposals,
  listProposals as ledgerListProposals,
  pendingDecisions as ledgerPendingDecisions,
  approvedAwaitingPickup as ledgerApprovedPickup,
  approveProposal as ledgerApprove,
  dismissProposal as ledgerDismiss,
  reportExecuted as ledgerReportExecuted,
  drainSafePending as ledgerDrainSafe,
  isSafeAutoProposal,
} from './src/lib/cortex-initiative-ledger';
import { getWorldState, formatWorldStateHeader, startWorldStateSampler, onHostMemoryPressure, onWorldStateSample, getCachedMemFreePct, probeMemorystatusFreePct } from './src/lib/cortex-world-state';
import { startProcessWatch, getTopMemoryProcesses } from './src/lib/cortex-agent/process-watch';
import { ambientReact, startSidecarReconciler } from './src/lib/cortex-agent/ambient-actions';
import { startGoalLinker, stampTaskGoal, goalProgressDelta } from './src/lib/cortex-agent/goal-linker';
import { startGoalDriftWatch } from './src/lib/cortex-agent/goal-drift';
import { setPremortemNotifier } from './src/lib/cortex-agent/goal-premortem';
import { setVerificationNotifier, handleCorrectiveResolution } from './src/lib/cortex-agent/goal-verification';
import { startGoalForecastWatch, setForecastNotifier } from './src/lib/cortex-agent/goal-forecast';
import { startGoalPaceWatch, setPaceWatchNotifier, notifyPaceRelevantEvent } from './src/lib/cortex-agent/goal-pace-watch';
import { getInteroceptiveState, interoceptiveGate } from './src/lib/cortex-agent/interoceptive';
import { armVeto, vetoLibet, amendLibet, holdLibet, releaseLibet, listLibetPending, libetTrace, resumeLibetTimers } from './src/lib/cortex-agent/libet-veto';
import { attend, attentionTrace, metaAttentionCandidate, type AttentionCandidate } from './src/lib/cortex-agent/attention-schema';
import { getProprioception } from './src/lib/cortex-agent/proprioception';
import { observeWorld, queryWorldModel, topLeverage } from './src/lib/cortex-agent/world-model';
import { speakInner, recentMonologue } from './src/lib/cortex-agent/inner-speech';
import { planDispatches, rolloutPlan } from './src/lib/cortex-agent/planner';
import { runConsolidation, getDreamState } from './src/lib/cortex-agent/consolidation';
import { runResilienceHarness, getResilienceReport } from './src/lib/cortex-agent/resilience';
import { authenticateTenant, createTenant, listTenants, updateTenant, contractCheck, contractSummary, recordDispatch, tenantIntentLookup, validateDispatchTarget } from './src/lib/cortex-agent/tenants';
import { recordCommitment, reconcileCommitments, sweepOverdue, listCommitments, trustScores, resolveCommitment } from './src/lib/cortex-agent/commitments';
import { commitmentStateLine, commitmentDigest } from './src/lib/cortex-agent/commitment-intel';
import { riskStateLine } from './src/lib/cortex-agent/commitment-risk';

// Unhandled-rejection guard: Node crashes the ENTIRE process on any
// unhandled rejection. AbortError rejections are routine cancellation
// noise — a fetch killed mid-flight by a timeout, barge-in, or provider
// failover — and one stray abort was observed taking down the whole dev
// server, after which EVERY Cortex turn answered "something glitched."
// Swallow AbortError only; everything else still crashes loudly.
// globalThis-guarded: vite.config re-evaluates on every server restart
// in-process, so a bare process.on would stack duplicate listeners.
const gRejectionGuard = globalThis as any;
if (!gRejectionGuard.__cortexRejectionGuard) {
  gRejectionGuard.__cortexRejectionGuard = true;
  process.on('unhandledRejection', (reason: any) => {
    const name = String(reason?.name || '');
    const msg = String(reason?.message || reason || '');
    if (name === 'AbortError' || /aborted|aborterror/i.test(msg)) {
      return; // cancellation noise — never fatal
    }
    // Registering this handler disables Node's default crash-on-reject —
    // rethrow non-abort rejections so real bugs still take the server down
    // loudly instead of being silently swallowed.
    console.error('[unhandledRejection] non-abort rejection:', reason);
    throw reason;
  });
}

/** Short SHA for deploy verification (Vercel sets VERCEL_GIT_COMMIT_SHA at build time). */
function resolveSyncscriptBuildSha(): string {
  const full =
    process.env.VERCEL_GIT_COMMIT_SHA ||
    process.env.CF_PAGES_COMMIT_SHA ||
    process.env.GITHUB_SHA ||
    '';
  if (full.length >= 7) return full.slice(0, 12);
  try {
    return execSync('git rev-parse --short HEAD', { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

const SYNCSCRIPT_BUILD_SHA = resolveSyncscriptBuildSha();

const localChromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const explicitPuppeteerPath = process.env.PUPPETEER_EXECUTABLE_PATH;
const useLocalChromePath = process.platform === 'darwin' && !process.env.CI;
const resolvedPuppeteerExecutablePath =
  explicitPuppeteerPath || (useLocalChromePath ? localChromePath : undefined);
const shouldEnablePrerender = (() => {
  if (process.env.ENABLE_PRERENDER === 'false') return false;
  if (process.env.ENABLE_PRERENDER === 'true') return true;
  // Prerender only in true Vercel or GitHub Actions builds; opt-out locally.
  return process.env.VERCEL === 'true' || process.env.GITHUB_ACTIONS === 'true';
})();


/**
 * Vite dev-server middleware that proxies Vercel-style API routes
 * to their actual backends so the full voice pipeline works locally.
 *
 *  /api/ai/tts          → Kokoro TTS on EC2 (via Cloudflare Tunnel)
 *  /api/ai/nexus-guest  → direct AI provider (if key available) OR production syncscript.app
 */

const DIRECT_AI_PROVIDERS: { name: string; url: string; model: string; keyEnv: string; backupKeyEnv?: string; protocol?: 'openai' | 'anthropic' }[] = [
  // NVIDIA NIM — direct cloud API with ~470ms TTFT on Nemotron 3.5 Super VL 120B (Key 1 primary, Key 2 backup)
  { name: 'nvidia-nim', url: 'https://integrate.api.nvidia.com/v1/chat/completions', model: 'nvidia/nemotron-3.5-super-vl-120b-a12b', keyEnv: 'NVIDIA_API_KEY', backupKeyEnv: 'NVIDIA_BACKUP_API_KEY', protocol: 'openai' },
  // Local free-claude-code proxy on 8082 — Anthropic protocol fallback for reasoning & tools
  { name: 'free-proxy', url: 'http://127.0.0.1:8082/v1/messages', model: 'claude-fable-5-2', keyEnv: 'ANTHROPIC_AUTH_TOKEN', protocol: 'anthropic' },
  { name: 'nvidia-nim-550b', url: 'https://integrate.api.nvidia.com/v1/chat/completions', model: 'nvidia/nemotron-3-ultra-550b-a55b', keyEnv: 'NVIDIA_API_KEY', backupKeyEnv: 'NVIDIA_BACKUP_API_KEY', protocol: 'openai' },
  // Magpie gateway (launchd com.yetone.magpie.serve, :3425) — pools API keys AND
  // subscription sign-ins (Claude/ChatGPT/Copilot/Gemini plans) behind one
  // OpenAI-compatible endpoint with smart routing + quota failover. The `model`
  // here is only the chat-chain default; matrix lanes send their own
  // group/cortex-* model ids through the same provider entry.
  { name: 'magpie', url: 'http://127.0.0.1:3425/v1/chat/completions', model: 'group/cortex-reason', keyEnv: 'MAGPIE_KEY', protocol: 'openai' },
  // Groq LPU fallbacks
  { name: 'groq-fast', url: 'https://api.groq.com/openai/v1/chat/completions', model: 'openai/gpt-oss-20b', keyEnv: 'GROQ_API_KEY', protocol: 'openai' },
  { name: 'groq-oss', url: 'https://api.groq.com/openai/v1/chat/completions', model: 'openai/gpt-oss-120b', keyEnv: 'GROQ_API_KEY', protocol: 'openai' },
  // OpenRouter — account overdrawn (-$0.21), all paid models 402. The
  // chain model is the strongest :free variant (daily quota resets);
  // paid/uncensored models stay catalog-probation until a top-up.
  // FreeLLMAPI — local aggregator (docker :3001) pooling 87 free providers behind one
  // OpenAI-compatible endpoint; 'auto' lets its router pick the best live model.
  // Sits before openrouter: local + free beats a broke hosted account.
  { name: 'freellmapi', url: 'http://127.0.0.1:3001/v1/chat/completions', model: 'auto', keyEnv: 'FREELLMAPI_KEY', protocol: 'openai' },
  { name: 'openrouter', url: 'https://openrouter.ai/api/v1/chat/completions', model: 'nvidia/nemotron-3-ultra-550b-a55b:free', keyEnv: 'OPENROUTER_API_KEY', protocol: 'openai' },
  // DeepSeek provider removed — account out of credits (402), no free tier.
  // Real OpenAI only via OPENAI_DIRECT_API_KEY — OPENAI_API_KEY in .env is
  // borrowed by the iFixAi judge to reach NVIDIA NIM (OpenAI-compatible),
  // which must not leak into this provider's key pool.
  { name: 'openai', url: 'https://api.openai.com/v1/chat/completions', model: 'gpt-4o-mini', keyEnv: 'OPENAI_DIRECT_API_KEY', protocol: 'openai' },
];

// Provider circuit breaker — a provider that returns 429/5xx or errors gets a
// cooldown so every request doesn't pay a dead roundtrip before failing over.
const providerCooldown = new Map<string, number>();
function providerCooling(name: string): boolean {
  const until = providerCooldown.get(name) || 0;
  if (until > Date.now()) return true;
  if (until) providerCooldown.delete(name);
  return false;
}
function tripProvider(name: string, status?: number) {
  // Token-bucket 429s (esp. daily limits) deserve a rest; auth failures
  // (401/403) won't self-heal either; transient network/5xx errors a short one.
  // 429s cool for 90s — most provider rate limits are per-minute windows, and
  // a shorter rest recovers burst capacity without hammering a daily cap.
  const ms = status === 429 ? 90_000
    : status === 401 || status === 403 ? 10 * 60_000
      : 20_000;
  providerCooldown.set(name, Date.now() + ms);
}

// ── LLM call trace tap (read-only observability) ─────────────────────
// One JSONL record per outbound provider completion call, surfaced by
// GET /api/cortex/traces. Fire-and-forget: everything is wrapped in
// try/catch so tracing can NEVER break a request.
const LLM_TRACES_FILE = () => path.join(
  process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime'),
  'llm-traces.jsonl',
);
function recordLLMTrace(rec: {
  provider?: string; model?: string; tier?: string; agentId?: string;
  sessionId?: string; kind?: string; status?: number | string;
  latencyMs?: number; tokensIn?: number; tokensOut?: number; error?: string;
  keyIndex?: number;
}) {
  try {
    const file = LLM_TRACES_FILE();
    fsSync.mkdirSync(path.dirname(file), { recursive: true });
    // Bound the file: past ~4MB keep only the newest ~4000 records.
    try {
      if (fsSync.statSync(file).size > 4 * 1024 * 1024) {
        const kept = fsSync.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-4000);
        fsSync.writeFileSync(file, kept.join('\n') + '\n', 'utf8');
      }
    } catch { }
    fsSync.appendFileSync(file, JSON.stringify({ ts: Date.now(), ...rec }) + '\n', 'utf8');
  } catch { /* tracing is best-effort — never break the request */ }
  // Daily token accumulator (ELITE_AUDIT_2026-12 Phase 2): every traced call
  // feeds the budget counter so paid-LLM burn is enforceable, not just logged.
  try {
    const today = new Date().toISOString().slice(0, 10);
    if (llmDaily.day !== today) { llmDaily.day = today; llmDaily.tokens = 0; }
    llmDaily.tokens += (rec.tokensIn || 0) + (rec.tokensOut || 0);
  } catch { }
}

const llmDaily = { day: '', tokens: 0 };
function llmTokensToday(): number {
  const today = new Date().toISOString().slice(0, 10);
  return llmDaily.day === today ? llmDaily.tokens : 0;
}
// Env-tunable daily token ceiling across all traced LLM calls. Default 20M —
// generous for local/free lanes, a hard stop before a leaked tunnel burns
// paid keys into five figures. Set CORTEX_DAILY_TOKEN_BUDGET=0 to disable.
function llmTokenBudget(): number {
  const v = Number(process.env.CORTEX_DAILY_TOKEN_BUDGET);
  return Number.isFinite(v) ? v : 20_000_000;
}


/** Same intent regex as api/ai/nexus-guest (deterministic pricing path in dev). */
const recordCortexAccomplishment = async (item: {
  title: string;
  impact?: string;
  category?: 'productivity' | 'engineering' | 'system' | 'strategy';
  source?: 'automated_tool' | 'user_directive' | 'dream_consolidation';
}) => {
  try {
    const accDir = path.join(os.homedir(), '.openclaw', 'memory', 'accomplishments');
    await fs.mkdir(accDir, { recursive: true });
    const now = new Date();
    const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const filePath = path.join(accDir, `accomplishments-${todayStr}.json`);
    let data: any = {
      date: todayStr,
      velocityScore: 98,
      momentumSummary: 'Operational tasks completed cleanly with zero invariant drift.',
      trajectoryFocus: 'Advance core engineering vectors and sustain high-leverage execution.',
      items: []
    };
    try {
      const raw = await fs.readFile(filePath, 'utf-8');
      data = JSON.parse(raw);
    } catch { }

    const existing = (data.items || []).find((it: any) => it.title === item.title);
    if (!existing) {
      if (!Array.isArray(data.items)) data.items = [];
      data.items.push({
        id: `acc-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        timestamp: Date.now(),
        title: item.title,
        impact: item.impact || 'Completed host operation successfully.',
        category: item.category || 'productivity',
        source: item.source || 'automated_tool',
        verified: true,
      });
      data.velocityScore = Math.min(100, 90 + data.items.length * 2);
      await fs.writeFile(filePath, JSON.stringify(data, null, 2), 'utf-8');
    }
  } catch (err: any) {
    console.warn('[cortex-accomplishments] Failed to record:', err?.message);
  }
};

const PRICING_INTENT_RE_DEV =
  /\b(price|pricing|plan|plans|cost|how much|monthly|annual|annually|billing|subscription|starter|professional|enterprise|pro|team)\b|\bfree\b(?!\s+up\b)/i;

type DevPlan = { name: string; price: number; priceAnnual?: number };

function loadDevPublicPlans(): { trialDays: number; plans: DevPlan[] } {
  try {
    const fp = path.join(process.cwd(), 'api/ai/_lib/nexus-brain/knowledge/public-plans.json');
    return JSON.parse(readFileSync(fp, 'utf8')) as { trialDays: number; plans: DevPlan[] };
  } catch {
    return {
      trialDays: 14,
      plans: [
        { name: 'Free', price: 0 },
        { name: 'Starter', price: 19, priceAnnual: 15 },
        { name: 'Professional', price: 49, priceAnnual: 39 },
        { name: 'Enterprise', price: 99, priceAnnual: 79 },
      ],
    };
  }
}

function buildDevPricingReply(userText: string): string {
  const { plans: PLANS, trialDays } = loadDevPublicPlans();
  const n = trialDays === 14 ? 'fourteen' : trialDays === 7 ? 'seven' : String(trialDays);
  const trialSuffix = `All paid plans include a ${n} day free trial with no credit card needed.`;
  const q = userText.toLowerCase();
  if (/\bstarter\b/.test(q)) {
    const starter = PLANS.find((p) => p.name.toLowerCase() === 'starter');
    return `Starter is ${starter?.price ?? 19} dollars per month, or ${starter?.priceAnnual ?? 15} dollars per month billed annually. ${trialSuffix}`;
  }
  if (/\bprofessional\b|\bpro\b/.test(q)) {
    const professional = PLANS.find((p) => p.name.toLowerCase() === 'professional');
    return `Professional is ${professional?.price ?? 49} dollars per month, or ${professional?.priceAnnual ?? 39} dollars per month billed annually. ${trialSuffix}`;
  }
  if (/\benterprise\b/.test(q)) {
    const enterprise = PLANS.find((p) => p.name.toLowerCase() === 'enterprise');
    return `Enterprise is ${enterprise?.price ?? 99} dollars per month, or ${enterprise?.priceAnnual ?? 79} dollars per month billed annually. ${trialSuffix}`;
  }
  if (/\bteam\b/.test(q)) {
    const enterprise = PLANS.find((p) => p.name.toLowerCase() === 'enterprise');
    return `We no longer list a separate Team tier. The current top tier is Enterprise at ${enterprise?.price ?? 99} dollars per month, or ${enterprise?.priceAnnual ?? 79} dollars per month billed annually. ${trialSuffix}`;
  }
  const free = PLANS.find((p) => p.name.toLowerCase() === 'free');
  const starter = PLANS.find((p) => p.name.toLowerCase() === 'starter');
  const professional = PLANS.find((p) => p.name.toLowerCase() === 'professional');
  const enterprise = PLANS.find((p) => p.name.toLowerCase() === 'enterprise');
  return `Current pricing is: Free is ${free?.price ?? 0} dollars. Starter is ${starter?.price ?? 19} dollars per month, or ${starter?.priceAnnual ?? 15} dollars per month billed annually. Professional is ${professional?.price ?? 49} dollars per month, or ${professional?.priceAnnual ?? 39} dollars per month billed annually. Enterprise is ${enterprise?.price ?? 99} dollars per month, or ${enterprise?.priceAnnual ?? 79} dollars per month billed annually. ${trialSuffix}`;
}

function apiProxyPlugin(): Plugin {
  let kokoroTtsUrl = '';
  let pocketTtsUrl = '';
  let pocketTtsVoice = 'alba';
  let voiceStudioUrl = '';
  let cortanaTtsUrl = '';
  let cortanaPocketUrl = '';
  let cortanaEmotionUrl = '';
  let mlxAudioUrl = '';
  let cartesiaApiKey = '';
  let firecrawlApiKey = '';

  // Neural TTS response cache — Cortex repeats short ack/filler phrases
  // constantly; a hit returns audio in ~0ms instead of a fresh synthesis.
  // Keyed by engine+voice+speed+text, RIFF-validated on store, FIFO-bounded.
  const ttsResponseCache = new Map<string, Buffer>();
  const TTS_CACHE_MAX = 200;
  const ttsCacheKey = (engine: string, voice: string, speed: unknown, text: string) =>
    `${engine}|${voice || ''}|${typeof speed === 'number' ? speed.toFixed(2) : '1.00'}|${text}`;
  const ttsCacheGet = (key: string): Buffer | null => ttsResponseCache.get(key) || null;

  // Persisted default voice — the Crew can pin Cortex's voice from the
  // Foundry VOICE panel; survives restarts and applies to every surface
  // that doesn't pass an explicit voice param.
  const VOICE_CONFIG_FILE = path.join(process.cwd(), '.cortex-runtime', 'voice-config.json');
  const loadVoiceConfig = (): { defaultVoice?: string } => {
    try { return JSON.parse(fsSync.readFileSync(VOICE_CONFIG_FILE, 'utf8')); } catch { return {}; }
  };
  const saveVoiceConfig = (cfg: { defaultVoice?: string }) => {
    try {
      fsSync.mkdirSync(path.dirname(VOICE_CONFIG_FILE), { recursive: true });
      fsSync.writeFileSync(VOICE_CONFIG_FILE, JSON.stringify(cfg, null, 1));
    } catch { /* config persistence is best-effort */ }
  };
  const ttsCacheSet = (key: string, buf: Buffer) => {
    if (ttsResponseCache.size >= TTS_CACHE_MAX) {
      const firstKey = ttsResponseCache.keys().next().value;
      if (firstKey) ttsResponseCache.delete(firstKey);
    }
    ttsResponseCache.set(key, buf);
  };

  // ── Airgap Connection Audit Ring Buffer (Wi-Fi-off Drill verification) ──
  interface ConnectionAuditRecord {
    timestamp: number;
    target: string;
    host: string;
    port: string;
    isLocal: boolean;
    route: string;
    method: string;
  }
  const connectionAuditRing: ConnectionAuditRecord[] = [];
  const recordConnectionAudit = (targetUrl: string, route: string, method = 'POST') => {
    try {
      const u = new URL(targetUrl);
      const host = u.hostname.toLowerCase();
      const isLocal =
        host === 'localhost' ||
        host === '127.0.0.1' ||
        host === '::1' ||
        host.endsWith('.local') ||
        host.startsWith('192.168.') ||
        host.startsWith('10.') ||
        host.startsWith('172.16.');
      connectionAuditRing.push({
        timestamp: Date.now(),
        target: targetUrl,
        host,
        port: u.port || (u.protocol === 'https:' ? '443' : '80'),
        isLocal,
        route,
        method,
      });
      if (connectionAuditRing.length > 200) {
        connectionAuditRing.shift();
      }
    } catch { }
  };

  interface AIProviderCandidate {
    name: string;
    url: string;
    model: string;
    key: string;
    keys?: string[];
    backupKey?: string;
    protocol?: 'openai' | 'anthropic';
  }
  const aiProviders: AIProviderCandidate[] = [];

  return {
    name: 'api-proxy',
    config(_, { mode }) {
      const env = loadCortexEnv(mode);
      kokoroTtsUrl = env.KOKORO_TTS_URL || process.env.KOKORO_TTS_URL || '';
      pocketTtsUrl = env.POCKET_TTS_URL || process.env.POCKET_TTS_URL || 'http://127.0.0.1:8890';
      pocketTtsVoice = env.POCKET_TTS_VOICE || process.env.POCKET_TTS_VOICE || 'alba';
      voiceStudioUrl = env.VOICESTUDIO_URL || process.env.VOICESTUDIO_URL || 'http://127.0.0.1:3900';
      cortanaTtsUrl = env.CORTANA_TTS_URL || process.env.CORTANA_TTS_URL || 'http://127.0.0.1:8910';
      cortanaPocketUrl = env.CORTANA_POCKET_URL || process.env.CORTANA_POCKET_URL || 'http://127.0.0.1:8911';
      cortanaEmotionUrl = env.CORTANA_EMOTION_URL || process.env.CORTANA_EMOTION_URL || 'http://127.0.0.1:8912';
      mlxAudioUrl = env.MLX_AUDIO_URL || process.env.MLX_AUDIO_URL || 'http://127.0.0.1:8920';
      cartesiaApiKey = env.CARTESIA_API_KEY || process.env.CARTESIA_API_KEY || '';
      firecrawlApiKey = env.FIRECRAWL_API_KEY || process.env.FIRECRAWL_API_KEY || '';
      if (cartesiaApiKey) {
        console.info('[api-proxy] Cartesia Sonic 3.5 TTS enabled with neural voice synthesis');
      }
      if (kokoroTtsUrl) {
        console.info(`[api-proxy] KOKORO_TTS_URL loaded: ${kokoroTtsUrl}`);
      } else {
        console.info('[api-proxy] KOKORO_TTS_URL unset — Cartesia Sonic will serve as primary neural TTS engine');
      }

      const resolveEnvKeys = (keyName: string): string[] => {
        const found = new Set<string>();
        const aliases = keyName === 'NVIDIA_API_KEY'
          ? ['NVIDIA_API_KEY', 'NVIDIA_API_KEYS', 'NVIDIA_NIM_API_KEY', 'NVIDIA_NIM_API_KEYS', 'NVIDIA_BACKUP_API_KEY', 'NVIDIA_API_KEY_BACKUP', 'NVIDIA_TERTIARY_API_KEY', 'NVIDIA_BACKUP_API_KEY_2']
          : [keyName];

        const addCandidate = (val?: string) => {
          if (!val) return;
          for (const item of val.split(',')) {
            const trimmed = item.trim().replace(/^["']|["']$/g, '');
            if (trimmed) found.add(trimmed);
          }
        };

        for (const k of aliases) {
          addCandidate(env[k]);
          addCandidate(process.env[k]);
        }

        try {
          const home = process.env.HOME || '/Users/Apple';
          const openclawEnvPath = path.join(home, '.openclaw', '.env');
          if (fsSync.existsSync(openclawEnvPath)) {
            const content = fsSync.readFileSync(openclawEnvPath, 'utf8');
            for (const k of aliases) {
              const match = content.match(new RegExp(`^${k}=["']?([^"'\\r\\n]+)["']?`, 'm'));
              if (match && match[1]) addCandidate(match[1]);
            }
          }
        } catch { }

        try {
          const fccEnvPath = '/Users/Apple/src/free-claude-code/.env';
          if (fsSync.existsSync(fccEnvPath)) {
            const content = fsSync.readFileSync(fccEnvPath, 'utf8');
            for (const k of aliases) {
              const match = content.match(new RegExp(`^${k}=["']?([^"'\\r\\n]+)["']?`, 'm'));
              if (match && match[1]) addCandidate(match[1]);
            }
          }
        } catch { }

        return Array.from(found);
      };

      aiProviders.length = 0;
      for (const p of DIRECT_AI_PROVIDERS) {
        const keys = resolveEnvKeys(p.keyEnv);
        if (p.backupKeyEnv) {
          for (const bk of resolveEnvKeys(p.backupKeyEnv)) {
            if (!keys.includes(bk)) keys.push(bk);
          }
        }
        if (keys.length > 0) {
          aiProviders.push({
            name: p.name,
            url: p.url,
            model: p.model,
            key: keys[0],
            keys,
            backupKey: keys[1],
            protocol: p.protocol || 'openai',
          });
        }
      }
      if (aiProviders.length > 0) {
        console.info(`[api-proxy] Direct AI multi-provider chain configured (${aiProviders.length} candidate(s)): ${aiProviders.map(p => `${p.name}:${p.model}${p.keys && p.keys.length > 1 ? ` [${p.keys.length}-keys-pooled]` : ''}`).join(' -> ')}`);
      } else {
        console.info('[api-proxy] No local AI key found (add GROQ_API_KEY or OPENROUTER_API_KEY to .env)');
      }
    },
    configureServer(server) {
      // Register the interoceptive drive signal for the Consciousness
      // Breath. This runs in the Node middleware graph where importing
      // cortex-agent/interoceptive is safe — cortex-engine itself must
      // not import it (browser bundle reaches engine via the
      // consciousness barrel and would pull node:child_process in).
      setGalInteroceptionSignal(() => {
        try {
          const s = getInteroceptiveState();
          return { error: s.error, surprise: s.surprise, capacity: s.capacity };
        } catch { return null; }
      });

      // ── Event-loop stall watchdog ──
      // This dev server has hung twice in production use (TCP LISTEN alive,
      // zero HTTP responses — classic blocked event loop). Detect sustained
      // stalls, dump diagnostics, and optionally self-terminate so a
      // supervisor/launchd can restart a fresh process instead of serving
      // a zombie. CORTEX_WATCHDOG_EXIT=1 enables the exit path.
      const watchdog = setInterval(() => {
        const lag = Date.now() - (watchdog as any)._expected;
        (watchdog as any)._expected = Date.now() + 5000;
        const stall = lag - 5000;
        (watchdog as any)._streak = stall > 10_000 ? ((watchdog as any)._streak || 0) + 1 : 0;
        if ((watchdog as any)._streak === 3) {
          try {
            const handles = (process as any)._getActiveHandles?.() || [];
            const reqs = (process as any)._getActiveRequests?.() || [];
            const diag = {
              ts: new Date().toISOString(),
              stallMs: stall,
              rssMB: Math.round(process.memoryUsage().rss / 1048576),
              heapMB: Math.round(process.memoryUsage().heapUsed / 1048576),
              activeHandles: handles.length,
              activeRequests: reqs.length,
              handleTypes: handles.reduce((m: any, h: any) => {
                const t = h?.constructor?.name || typeof h;
                m[t] = (m[t] || 0) + 1;
                return m;
              }, {}),
            };
            const dir = path.join(process.cwd(), '.cortex-runtime', 'eventlog');
            fsSync.mkdirSync(dir, { recursive: true });
            fsSync.writeFileSync(
              path.join(dir, `server-stall-${Date.now()}.json`),
              JSON.stringify(diag, null, 2),
            );
            console.error('[cortex-watchdog] EVENT LOOP STALLED >10s x3 — diagnostics written to .cortex-runtime/eventlog/server-stall-*.json', diag);
            if (process.env.CORTEX_WATCHDOG_EXIT === '1') {
              console.error('[cortex-watchdog] CORTEX_WATCHDOG_EXIT=1 — exiting for supervisor restart');
              process.exit(1);
            }
          } catch (e) {
            console.error('[cortex-watchdog] diagnostic write failed:', e);
          }
        }
      }, 5000);
      (watchdog as any)._expected = Date.now() + 5000;
      watchdog.unref?.();
      // ── Edge auth gate — active only when CORTEX_EDGE_TOKEN is set ──
      // Protects the always-on Oracle deployment: without it every API route
      // (and the provider keys behind them) would be reachable by anyone.
      const edgeToken = (process.env.CORTEX_EDGE_TOKEN || '').trim();
      if (edgeToken) {
        const safeEq = (a: string, b: string): boolean => {
          const ab = Buffer.from(a);
          const bb = Buffer.from(b);
          return ab.length === bb.length && timingSafeEqual(ab, bb);
        };
        const hasCookie = (req: any): boolean => {
          const cookie = String(req.headers?.cookie || '');
          for (const part of cookie.split(';')) {
            const eq = part.indexOf('=');
            if (eq === -1) continue;
            if (part.slice(0, eq).trim() === 'cortex_edge' && safeEq(decodeURIComponent(part.slice(eq + 1).trim()), edgeToken)) return true;
          }
          return false;
        };
        server.middlewares.use((req: any, res: any, next: any) => {
          try {
            const url = new URL(req.url || '/', 'http://localhost');
            const keyParam = url.searchParams.get('key');
            if (keyParam && safeEq(keyParam, edgeToken)) {
              url.searchParams.delete('key');
              res.writeHead(302, {
                Location: url.pathname + url.search,
                'Set-Cookie': `cortex_edge=${encodeURIComponent(edgeToken)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=31536000`,
              });
              return res.end();
            }
            if (hasCookie(req)) return next();
            // Machine clients (call bridge, kiosk scripts) authenticate with a
            // header instead of the browser cookie flow.
            const apiKey = String(req.headers?.['x-cortex-key'] || '');
            if (apiKey && safeEq(apiKey, edgeToken)) return next();
            noteAuthFail();
            if (url.pathname.startsWith('/api/')) {
              res.statusCode = 401;
              res.setHeader('Content-Type', 'application/json');
              return res.end(JSON.stringify({ error: 'unauthorized' }));
            }
            res.statusCode = 401;
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            return res.end('<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Cortex</title><style>body{background:#07070d;color:#e8e8f0;font-family:system-ui;display:grid;place-items:center;height:100vh;margin:0}form{display:grid;gap:14px;text-align:center}h1{font-weight:600;font-size:22px}input{padding:12px 16px;border-radius:10px;border:1px solid #2a2a3a;background:#10101a;color:#e8e8f0;font-size:16px}button{padding:12px;border:0;border-radius:10px;background:#6d5ef0;color:#fff;font-size:15px;cursor:pointer}</style></head><body><form method="get"><h1>Cortex</h1><input name="key" type="password" placeholder="access key" autofocus autocomplete="off"><button type="submit">Enter</button></form></body></html>');
          } catch {
            res.statusCode = 500;
            return res.end('gate error');
          }
        });
        console.info('[api-proxy] Edge auth gate ENABLED (CORTEX_EDGE_TOKEN set)');
      }

      // ── LLM-burn rate limiter (ELITE_AUDIT_2026-12 P0) ──
      // Fixed-window per-client budget across the paid-LLM proxy routes.
      // In-memory is deliberate: single-process dev/prod server, resets on
      // restart, zero deps. Generous enough for voice + agent loops, tight
      // enough to stop a leaked tunnel from burning key pools.
      const llmBudget = (() => {
        const buckets = new Map<string, { count: number; reset: number }>();
        const WINDOW_MS = 60_000;
        const LIMIT = 120; // requests per window per client IP
        let lastSweep = Date.now();
        const clientIp = (req: any): string =>
          String(req.headers?.['cf-connecting-ip'] || req.headers?.['x-forwarded-for']?.split(',')[0] || req.socket?.remoteAddress || 'unknown').slice(0, 64);
        return (req: any, res: any, bucket: string): boolean => {
          const now = Date.now();
          if (now - lastSweep > 300_000) {
            lastSweep = now;
            for (const [k, v] of buckets) if (v.reset < now) buckets.delete(k);
          }
          const key = `${bucket}:${clientIp(req)}`;
          let b = buckets.get(key);
          if (!b || b.reset < now) { b = { count: 0, reset: now + WINDOW_MS }; buckets.set(key, b); }
          b.count += 1;
          if (b.count > LIMIT) {
            res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': String(Math.ceil((b.reset - now) / 1000)) });
            res.end(JSON.stringify({ ok: false, error: 'rate_limited', retryAfterMs: b.reset - now }));
            return false;
          }
          return true;
        };
      })();

      server.middlewares.use('/api/cortex/healthz', (_req: any, res: any) => {
        const lag = Date.now() - ((watchdog as any)._expected - 5000);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          eventLoopLagMs: Math.max(0, lag),
          uptimeSec: Math.round(process.uptime()),
          rssMB: Math.round(process.memoryUsage().rss / 1048576),
        }));
      });
      // ── Self-regulation: governed vitals loop (memory/lag/bloat → safe
      // prune + narrated chat notice). Cortex's "reach in and fix it"
      // wish, bounded by hard safety rules. See cortex-agent/self-regulation.ts
      try {
        const selfRegPort = process.env.PORT ? parseInt(process.env.PORT, 10) : 5173;
        startSelfRegulation(selfRegPort);
      } catch (e: any) {
        console.warn('[self-regulation] failed to arm:', e?.message || e);
      }
      // ── Consciousness autonomous loop: 30s deliberation cadence.
      // Each cycle runs the full 9-stage pipeline ending in
      // cortex.evaluate → GAL deliberate + recordOutcome, so the
      // Generative Attention Loop breathes continuously, not just on
      // chat turns. Voluntary actions remain motivation-gated and pass
      // affective valence + action-gate + Hermes policy before exec.
      // Sleep phases (03-05 deep, 05-07 dream) consolidate instead.
      try {
        getConsciousOrchestrator().startAutonomousLoop(30_000);
        console.info('[consciousness] autonomous loop armed — 30s cadence, GAL deliberates per cycle');
      } catch (e: any) {
        console.warn('[consciousness] autonomous loop failed to arm:', e?.message || e);
      }
      // ── Ambient world-state sampler: keeps the blackboard perpetually
      // fresh so every turn reads a sub-ms snapshot instead of paying
      // probe latency on first ask. 3s cadence; slow probes TTL-cached.
      try {
        startWorldStateSampler(3000);
      } catch (e: any) {
        console.warn('[world-state] sampler failed to arm:', e?.message || e);
      }
      // ── Process watch: deep process-layer awareness. ps snapshots every
      // 15s diff for births/deaths/memory-growth of significant processes
      // and push them as ambient events — she feels processes die and RAM
      // get eaten without polling. Events batch to ≤1 push per tick.
      try {
        // Narration cooldown: during a process-churn storm (observed: ~80
        // cluster-death events/hour from agent/Docker respawns) every tick
        // used to push an ambient notice → proactive voice read process
        // chatter every poll and drowned real conversation. Cluster-only
        // batches now narrate at most once per 10min; individually
        // significant deaths/spikes still narrate immediately.
        let lastProcNarration = 0;
        const PROC_NARRATION_COOLDOWN = 10 * 60_000;
        const SIGNIFICANT_RSS = 500;
        startProcessWatch(15_000, (events) => {
          try {
            const fmtMB = (mb: number) => mb >= 1024 ? `${(mb / 1024).toFixed(1)}GB` : `${mb}MB`;
            const lines = events.slice(0, 6).map(e => {
              const name = e.comm.split('/').pop() || e.comm;
              if (e.kind === 'death') return `${name} exited (was ${fmtMB(e.rssMB)})`;
              if (e.kind === 'birth') return `${name} launched using ${fmtMB(e.rssMB)}`;
              if (e.kind === 'cluster') return `${e.prevMB} processes exited together — likely a parent app quit or crashed`;
              return `${name} memory spiked ${fmtMB(e.prevMB || 0)}→${fmtMB(e.rssMB)}`;
            });
            const extra = events.length > 6 ? ` (+${events.length - 6} more)` : '';
            const text = `Process watch: ${lines.join('; ')}${extra}.`;
            const significant = events.some(e =>
              (e.kind === 'death' || e.kind === 'growth') && e.rssMB >= SIGNIFICANT_RSS);
            const now = Date.now();
            if (significant || now - lastProcNarration >= PROC_NARRATION_COOLDOWN) {
              lastProcNarration = now;
              ambientPush('ambient', text);
            }
            // Initiative bridge: the event doesn't just get felt — it
            // queues the right investigation through the governed ledger.
            ambientReact('procwatch', { text });
          } catch {}
        });
      } catch (e: any) {
        console.warn('[process-watch] failed to arm:', e?.message || e);
      }
      // ── /api/cortex/processes — process-watch snapshot for debugging ──
      // Extracted to src/server/cortex-observability-routes.ts.
      // agentCors is defined later in this closure — defer via wrapper.
      registerCortexProcessRoutes(server, { agentCors: (req, res) => agentCors(req, res) });
      // ── Host memory-pressure governor: the sampler already watches
      // memUsedPct every 3s — on threshold crossings, reclaim RAM BEFORE
      // the host OOMs (idle sidecars are the biggest safe lever; each is
      // hundreds of MB and wake-on-demand makes reaping free).
      try {
        let lastPressurePushAt = 0;
        onHostMemoryPressure(async (level, pct) => {
          try {
            const { sweepIdleSidecars } = await import('./src/lib/cortex-agent/sidecars');
            const reaped = sweepIdleSidecars();
            if (globalThis.gc) { try { (globalThis as any).gc(); } catch {} }
            // Cooldown: transitions are edge-triggered, but warn↔critical
            // can bounce — don't narrate more than once per 10min.
            if (Date.now() - lastPressurePushAt < 10 * 60_000) return;
            lastPressurePushAt = Date.now();
            // Name the likely culprits — a pressure alert without the top
            // consumers is a symptom; with them it's a diagnosis.
            const topProcs = getTopMemoryProcesses(3)
              .map(p => `${p.comm.split('/').pop()} ${(p.rssMB / 1024).toFixed(1)}GB`)
              .join(', ');
            const culprits = topProcs ? ` Top consumers: ${topProcs}.` : '';
            const freedMB = reaped.length ? ' Reclaimed idle sidecars: ' + reaped.join(', ') + '.' : '';
            // pct is kernel FREE percentage — invert for the human message.
            const usedPct = Math.max(0, Math.min(100, 100 - pct));
            ambientPush(
              level === 'critical' ? 'system' : 'ambient',
              level === 'critical'
                ? `⚠️ Host memory critical — ${usedPct}% used (${pct}% free by kernel accounting).${culprits} I swept idle fleet sidecars to make headroom before anything gets OOM-killed.${freedMB}`
                : `Memory pressure — host at ${usedPct}% used.${culprits} I swept idle sidecars to stay ahead of it.${freedMB}`,
            );
            ambientReact('mempressure', { text: `level=${level} used=${usedPct}%` });
          } catch {}
        });
      } catch (e: any) {
        console.warn('[world-state] pressure governor failed to arm:', e?.message || e);
      }
      // ── World-state event stream: PUSH awareness, not pull telemetry.
      // Cortex's wish: "every file change, memory spike, and process death
      // present in my awareness the instant it happens." The sampler emits
      // a fresh snapshot every 3s; this diff engine converts meaningful
      // transitions into ambient pushes so she feels the host changing
      // instead of having to poll for it. Baseline establishes silently;
      // per-kind cooldowns keep it from becoming noise.
      // globalThis guard: Vite restarts re-run this closure but the shared
      // sample bus would accumulate duplicate listeners otherwise.
      const gWsEvents = globalThis as any;
      if (!gWsEvents.__cortexWsEventEngineArmed) {
        gWsEvents.__cortexWsEventEngineArmed = true;
        try {
          let prevWs: any = null;
          const wsCooldown = new Map<string, number>();
          const WS_MINUTE = 60_000;
          const wsPush = (key: string, cooldownMs: number, sys: boolean, text: string, reactKind?: string) => {
            const now = Date.now();
            if (now - (wsCooldown.get(key) || 0) < cooldownMs) return;
            wsCooldown.set(key, now);
            ambientPush(sys ? 'system' : 'ambient', text);
            // Initiative bridge — the event queues governed action, not
            // just narration. reactKind omitted for good-news transitions.
            if (reactKind) ambientReact(reactKind, { text });
          };
          onWorldStateSample((s: any) => {
            try {
              const p = prevWs;
              prevWs = s;
              if (!p || !s?.host || !p.host) return;
              const now = Date.now();

              // Memory jump — early signal BEFORE the pressure governor's
              // hard thresholds fire.
              const dMem = s.host.memUsedPct - p.host.memUsedPct;
              if (Math.abs(dMem) >= 8) {
                wsPush('memjump', 10 * WS_MINUTE, false,
                  `Memory ${dMem > 0 ? 'jumped' : 'dropped'} ${Math.abs(dMem)}pts in seconds — host now at ${s.host.memUsedPct}% used.`,
                  'memjump');
              }
              // Load spike — sustained heavy work somewhere on the host.
              if (s.host.loadAvg1m >= 24 && s.host.loadAvg1m > p.host.loadAvg1m * 1.5) {
                wsPush('load', 15 * WS_MINUTE, false,
                  `Load spiked to ${s.host.loadAvg1m} (was ${p.host.loadAvg1m}) — something heavy is running.`,
                  'load');
              }
              // Branch switch — repo context just changed under her feet.
              if (p.codebase?.branch && s.codebase?.branch
                && p.codebase.branch !== s.codebase.branch
                && s.codebase.branch !== 'unknown') {
                wsPush('branch', 0, true, `Repo switched branches — now on ${s.codebase.branch}.`, 'branch');
              }
              // Oracle death/rebirth — cloud-side process loss or recovery.
              if (p.fleet?.oracleAlive !== s.fleet?.oracleAlive) {
                wsPush('oracle', 10 * WS_MINUTE, !s.fleet.oracleAlive,
                  s.fleet.oracleAlive
                    ? 'Oracle runtime is back online.'
                    : 'Oracle runtime is unreachable — cloud agents and the Oracle Cortex instance may be stalled.',
                  s.fleet.oracleAlive ? undefined : 'oracle');
              }
              // Agent fleet drop — multiple agents died between ticks.
              const agentDrop = (p.fleet?.activeAgentCount ?? 0) - (s.fleet?.activeAgentCount ?? 0);
              if (agentDrop >= 3) {
                wsPush('agents', 15 * WS_MINUTE, false,
                  `Agent fleet dropped ${p.fleet.activeAgentCount}→${s.fleet.activeAgentCount} active between checks.`,
                  'agents');
              }
              // Repo edit burst — many source files touched in <60s means a
              // big change is landing; she should know before being asked.
              const burstNow = (s.codebase?.recentChanges || []).filter((c: any) => now - c.at < 60_000).length;
              const burstPrev = (p.codebase?.recentChanges || []).filter((c: any) => now - c.at < 60_000).length;
              if (burstNow >= 8 && burstPrev < 8) {
                wsPush('repoBurst', 15 * WS_MINUTE, false,
                  `Heavy edit burst — ${burstNow} source files touched in the last minute.`,
                  'repoBurst');
              }
            } catch {}
          });
        } catch (e: any) {
          console.warn('[world-state] event engine failed to arm:', e?.message || e);
        }
      }
      // ── Sidecar crash reconciler: lazy fleet members are dark BY DESIGN,
      // but one this manager spawned that then died was expected up —
      // relaunch it and narrate the resurrection. 60s cadence, globalThis
      // guard survives Vite restarts.
      try {
        startSidecarReconciler((name) => {
          try {
            ambientPush('ambient', `Sidecar ${name} crashed while in service — I relaunched it.`);
          } catch {}
        });
      } catch (e: any) {
        console.warn('[sidecar-reconciler] failed to arm:', e?.message || e);
      }
      // ── Goal linker: every active mission op + every commit attributed
      // to the primary life goal — "progressing toward the strategic
      // outcome," not just working. 2min cadence, narrates the first
      // auto-link once; steady state stays silent (review reads the
      // attribution file directly).
      try {
        startGoalLinker((n, goalTitle) => {
          try {
            ambientPush('ambient', `Goal linker armed — auto-attributed ${n} mission ops item${n === 1 ? '' : 's'} to "${goalTitle}". Every commit and task now counts toward the quarter target.`);
          } catch {}
        });
      } catch (e: any) {
        console.warn('[goal-linker] failed to arm:', e?.message || e);
      }
      // Goal attribution on every agent dispatch + progress delta on every
      // resolution notice. Decorator stamps input.goalId inside submitTask
      // (covers tools, routines, retries, scheduler); annotator appends the
      // goal's live progress line to "X reports: …" notices.
      try {
        const rt = getAgentRuntime();
        // Goal attribution + live plan snapshot: every task carries
        // input.planContext (pending/done node counts, top pending
        // labels, coherence score) — the plan state it was accepted
        // under, archived for predicted-vs-actual audit.
        rt.setTaskDecorator((input) => {
          const stamped = stampTaskGoal(input);
          const pc = planContextFor(stamped);
          const base = pc ? { ...stamped, planContext: pc } : stamped;
          // Learned-skill retrieval (progressive disclosure): if this task's
          // text matches a self-taught SKILL.md, attach its full procedure so
          // the worker executes her own compiled knowledge, not a fresh guess.
          try {
            const hay = `${base.title || ''} ${base.query || ''} ${typeof base.prompt === 'string' ? base.prompt : ''} ${JSON.stringify(base.input || '')}`.slice(0, 600);
            const hit = matchLearnedSkill(hay);
            if (hit) {
              const skill = loadLearnedSkill(hit.slug);
              if (skill) {
                (base as any).skillPlaybook = {
                  name: skill.meta.name,
                  description: skill.meta.description,
                  instructions: skill.body.slice(0, 4000),
                };
                (base as any).skillSlug = hit.slug;
              }
            }
          } catch { }
          return base;
        });
        rt.setResolutionAnnotator((task) => goalProgressDelta(task));
      } catch (e: any) {
        console.warn('[goal-attribution] failed to wire:', e?.message || e);
      }
      // Goal drift watch — predictive decay + real-time stall/diversion
      // alerts every 5min. Findings append to goal-drift.jsonl (the
      // quarterly-review record), new alerts push ambient + file a
      // governed cortex_memory proposal (log the deviation).
      try {
        startGoalDriftWatch((f) => {
          try {
            const icon = f.severity === 'high' ? '🚨' : '⚠️';
            ambientPush('ambient', `${icon} Goal drift (${f.kind}): "${f.goalTitle.slice(0, 60)}" — ${f.detail} Suggested: ${f.suggestion}`);
          } catch {}
        });
        // Pre-mortem notices get their own voice once synthesis lands
        // (async — the drift alert itself is never delayed by the LLM).
        setPremortemNotifier((msg) => {
          try { ambientPush('ambient', msg); } catch {}
        });
        // Verification loop: "drift resolved" / escalation notices get
        // their own voice once the corrective's outcome is measured.
        setVerificationNotifier((msg) => {
          try { ambientPush('ambient', msg); } catch {}
        });
        // Forecast alerts ("20% chance of hitting Dec 31") get a voice too.
        setForecastNotifier((msg) => {
          try { ambientPush('ambient', msg); } catch {}
        });
        // Pace-watch divergence alerts get a voice as well.
        setPaceWatchNotifier((msg) => {
          try { ambientPush('ambient', msg); } catch {}
        });
        // Pace watch: accepted forecast missions tracked against their
        // simulated trajectory; divergence files Inbox cards.
        try { startGoalPaceWatch(); } catch {}
        // Trajectory watch: 10-min cadence, files pre-emptive proposals
        // when a goal's hit-probability drops below threshold.
        try { startGoalForecastWatch(); } catch {}
      } catch (e: any) {
        console.warn('[goal-drift] failed to arm:', e?.message || e);
      }
      // ── /api/cortex/autonomy + /api/cortex/resonance ──
      // Extracted to src/server/cortex-autonomy-routes.ts (ELITE_AUDIT_2026-12).
      // Registration order preserved: still after the edge-token gate.
      registerCortexAutonomyRoutes(server);
      // ── /vad/* static assets with query-string tolerance ──
      // onnxruntime-web's Emscripten glue arrives as `/vad/wasm/*.mjs?import`
      // (vite appends ?import to dynamic imports). Vite's transform middleware
      // rejects public-dir files with that query ("cannot be imported"), so
      // neural VAD/EOU wasm died with a 500 in dev. Serve the files directly.
      server.middlewares.use((req: any, res: any, next: any) => {
        if (req.method !== 'GET' || !req.url) return next();
        const clean = req.url.split('?')[0];
        if (!clean.startsWith('/vad/')) return next();
        const rel = decodeURIComponent(clean.slice('/vad/'.length));
        if (rel.includes('..')) return next();
        const filePath = path.join(process.cwd(), 'public', 'vad', rel);
        if (!filePath.startsWith(path.join(process.cwd(), 'public', 'vad'))) return next();
        fsSync.stat(filePath, (err: any, st: any) => {
          if (err || !st.isFile()) return next();
          const ext = path.extname(filePath).toLowerCase();
          const types: Record<string, string> = {
            '.wasm': 'application/wasm', '.mjs': 'text/javascript',
            '.js': 'text/javascript', '.onnx': 'application/octet-stream',
          };
          res.writeHead(200, {
            'Content-Type': types[ext] || 'application/octet-stream',
            'Content-Length': st.size,
            'Cache-Control': 'public, max-age=3600',
          });
          fsSync.createReadStream(filePath).pipe(res);
        });
      });
      // ── Shared health/security state (ambient watchdog + edge gate) ──
      const HEALTH_FILE = path.join(process.cwd(), '.cache', 'cortex-health.json');
      const healthState: {
        services: Record<string, { up: boolean; since: number; lastNotice: number }>;
        diskSamples: { ts: number; pct: number }[];
        authFails: number;
        authFailDay: string;
        quotaNoticed: Record<string, number>;
      } = (() => {
        const blank = { services: {}, diskSamples: [], authFails: 0, authFailDay: '', quotaNoticed: {} };
        try {
          const raw = fsSync.readFileSync(HEALTH_FILE, 'utf8');
          const parsed = JSON.parse(raw);
          return { ...blank, ...parsed, services: parsed.services || {}, quotaNoticed: parsed.quotaNoticed || {} };
        } catch { return blank; }
      })();
      let healthSaveTimer: any = null;
      const saveHealth = () => {
        if (healthSaveTimer) return;
        healthSaveTimer = setTimeout(() => {
          healthSaveTimer = null;
          try {
            fsSync.mkdirSync(path.dirname(HEALTH_FILE), { recursive: true });
            healthState.diskSamples = healthState.diskSamples.filter((s) => Date.now() - s.ts < 48 * 3600 * 1000).slice(-200);
            fsSync.writeFileSync(HEALTH_FILE, JSON.stringify(healthState));
          } catch { }
        }, 5000) as any;
        healthSaveTimer.unref?.();
      };
      const noteAuthFail = () => {
        const day = new Date().toISOString().slice(0, 10);
        if (healthState.authFailDay !== day) { healthState.authFailDay = day; healthState.authFails = 0; }
        healthState.authFails += 1;
        saveHealth();
      };

      // ── Cortex Agent Runtime (multi-agent workforce + model sentinel) ──
      // Lives in-process so agents survive visualizer tab close and can reach
      // host tools through the governed /api/cortex/tools path.
      const agentRuntime = getAgentRuntime();
      registerAgentWorkers(agentRuntime);
      agentRuntime.setGroupSpeakHandler(makeGroupSpeakHandler(agentRuntime));
      agentRuntime.setSpawnWorkerFactory(makeEphemeralWorker);
      // Social ToM (depth-1): per-agent outcome predictors trained online
      // on terminal-task telemetry. Bootstrap replays the archive tail so
      // models aren't cold; observe() rides the finished-task hook.
      const socialToM = new SocialToMLayer();
      registerActiveSocialToM(socialToM);
      try {
        const bootRows = readArchive({ limit: 500 })
          .filter((r: any) => ['completed', 'failed', 'vetoed', 'cancelled'].includes(r.status))
          .reverse(); // readArchive returns newest-first; bootstrap wants oldest→newest
        socialToM.bootstrap(bootRows);
      } catch { /* bootstrap best-effort */ }
      // Dispatch consumes the breath: every admitted task is stamped with
      // the ToM layer's forecast for this agent+kind — the loop where the
      // system's model of its agents constrains what it accepts. Advisory
      // only; input.tomForecast rides the task into the archive so
      // predicted-vs-actual calibration is measurable after the fact.
      agentRuntime.setTaskForecaster((agentId: string, kind: string) => {
        try {
          const p = socialToM.predict(agentId, kind);
          if (!p) return null;
          return {
            successProb: Number(p.successProb.toFixed(3)),
            expectedDurationMs: p.expectedDurationMs,
            confidence: Number(p.confidence.toFixed(3)),
            trained: p.trained,
            updates: p.updates,
            strategyClass: p.strategyClass,
            classPrior: p.classPrior,
            risk: p.trained && p.successProb < 0.35 ? 'high' : 'normal',
          };
        } catch { return null; }
      });
      // Durable evidence layer: every terminal task (completed/failed/vetoed/
      // cancelled) appends to task-archive.jsonl so research briefs and
      // failure evidence survive the 200-task in-memory eviction window.
      agentRuntime.setTaskFinishedHook((task, agent) => {
        archiveTask(task, agent?.name);
        // Research return: when a user-facing research/probe task completes,
        // surface a one-line finding so autonomous work comes back to chat
        // instead of only landing in the archive. Rate-limited — findings
        // batch into the ambient stream, never a storm.
        try {
          const RESEARCH_KINDS = new Set(['research', 'novelty_probe', 'agent_ideas', 'reddit_scan', 'github_trend_scan']);
          if (task.status === 'completed' && RESEARCH_KINDS.has(task.kind)) {
            const r: any = task.result;
            const finding = String(
              r?.summary || r?.finding || r?.text || r?.answer
              || (typeof r === 'string' ? r : '')
              || JSON.stringify(r ?? '')
            ).replace(/\s+/g, ' ').trim().slice(0, 180);
            if (finding.length >= 20 && !ambientRecentKind('research', 2 * 60 * 60 * 1000)) {
              ambientPush('ambient', `Research returned (${task.kind}): "${String(task.title).slice(0, 80)}" — ${finding}`);
            }
          }
        } catch { /* notification must never break the hook chain */ }
        try { socialToM.observe(task as any); } catch {}
        // Corrective-mission verification: a task carrying
        // input.correctiveFor just resolved — mark its goal+kind for
        // drift re-check (completed) or escalate immediately (failed).
        try { handleCorrectiveResolution(task as any); } catch {}
        try { recordCapabilityUse(task); } catch {}
        try { notifyPaceRelevantEvent(); } catch {}
        try { reconcileCommitments(task.id, task.status); } catch {}
        try { sweepOverdue(); } catch {}
        // Incident ticket: every failure upserts the agent|class|kind ledger.
        if (task.status === 'failed') {
          recordIncidentFailure({
            taskId: task.id, agentId: task.agentId, agentName: agent?.name,
            kind: task.kind, title: task.title,
            failureClass: String(task.telemetry?.failureClass || 'unknown'),
            error: task.error,
          });
        }
      });
      // Zero-latency autonomous intake: as soon as a proposal is filed,
      // auto-approve and dispatch safe classes immediately (<50ms).
      setOnProposalFiledHook(async (proposal) => {
        try {
          await autoApproveSafeStrategyProposals(agentRuntime, 'auto:instant-intake');
        } catch (e) {
          console.warn('[cortex-agents] instant proposal intake error:', e);
        }
      });
      // Budget starvation is a governance event on EVERY path — routines
      // included. fireRoutine ignores submitTask's result, so without this
      // hook a capped agent's scheduled work vanished silently.
      agentRuntime.setBudgetExhaustedHook((agentId, error) => {
        try {
          const agent = agentRuntime.getAgent(agentId);
          if (agent) {
            fileBudgetProposal({
              agentId, agentName: agent.name,
              currentBudget: agent.dailyBudget,
              suggestedBudget: Math.min(200, agent.dailyBudget + 24),
              error,
            });
          }
        } catch { /* proposal filing must never break submit */ }
      });
      // Closed-loop recovery: when a strategy proposal executes (a fix
      // landed), transient-class casualties (provider/timeout failures in
      // the last 24h) get one fresh dispatch each — capped, budget-gated,
      // deduped by submitTask. Called once per proposal flip to 'executed'.
      const requeueTransientCasualties = (proposalId: string) => {
        try {
          const since = Date.now() - 24 * 3600_000;
          const casualties = readArchive({ status: 'failed', since, limit: 200 })
            .filter((r) => {
              const cls = (r.telemetry as any)?.failureClass;
              return (cls === 'provider' || cls === 'timeout') && r.input && typeof r.input === 'object';
            })
            .slice(0, 5);
          for (const r of casualties) {
            const { attempt: _a, retryOf: _r, priorError: _p, scope: _s, requeuedFrom: _rf, requeuedBy: _rb, ...baseInput } = r.input as Record<string, unknown>;
            agentRuntime.submitTask(r.agentId as any, r.kind, r.title, {
              ...baseInput,
              requeuedFrom: r.id,
              requeuedBy: proposalId,
            });
          }
        } catch { /* recovery must never break proposal reads */ }
      };
      // Every completed agent task lands in the daily accomplishments ledger —
      // that's what the morning brief reads, so agent work shows up in briefings.
      // Learning edge, stage 2: every DISTILL_EVERY outcomes, queue a librarian
      // 'distill' task that compresses recurring patterns into vault rules.
      // submitTask dedupes kind+title while queued/running, so this can't pile up.
      let agentOutcomesSinceDistill = 0;
      const DISTILL_EVERY = 12;
      agentRuntime.setTaskCompletedHook((task, agent) => {
        // Incident auto-resolve: a completed task with the same agent+kind
        // signature is execution-verified proof the failure mode is gone.
        try { resolveIncidentsOnSuccess(task.agentId, task.kind, task.id); } catch { }
        const res = task.result as any;
        const summary = typeof res === 'string' ? res
          : res?.summary || res?.brief || res?.answer || res?.report
          || (res?.results ? `${res.results.length} governed steps executed` : 'task completed');
        void recordCortexAccomplishment({
          title: `Agent ${agent.name}: ${task.title}`.slice(0, 120),
          impact: `Nexus Foundry task [${task.kind}] via ${task.model || 'matrix'} — ${String(summary).slice(0, 140)}`,
          category: 'engineering',
          source: 'automated_tool',
        });
        // Learning edge: accepted results feed back as vault learnings so
        // later runs inherit what worked — including retry lineage, which is
        // the constraint that actually shaped the successful attempt.
        // Telemetry (tokens, tool calls, failure class, duration) rides
        // along so distillation can cluster by failure mode, not just kind.
        try {
          const failedSteps = Number((task.result as any)?.failedSteps ?? 0);
          const tel = task.telemetry as any;
          if (tel && tel.durationMs == null && task.startedAt && task.finishedAt)
            tel.durationMs = task.finishedAt - task.startedAt;
          const outcome = task.status === 'failed' ? `failed — ${String(task.error || 'unknown').slice(0, 120)}`
            : failedSteps > 0 ? `partial — ${failedSteps} step(s) failed/vetoed` : 'green';
          const retryLine = task.input?.retryOf
            ? `Retry lineage: succeeded on attempt ${Number(task.input.attempt ?? 1) + 1} after prior failure: ${String(task.input.priorError || '').slice(0, 160)}`
            : undefined;
          recordAgentOutcome({
            agentId: String(task.agentId),
            agentName: agent.name,
            kind: task.kind,
            title: task.title,
            outcome,
            summary: String(summary).slice(0, 300),
            model: task.model || 'matrix',
            retryLine,
            telemetry: tel ? {
              llmCalls: tel.llmCalls, tokensIn: tel.tokensIn, tokensOut: tel.tokensOut,
              llmMs: tel.llmMs, toolCalls: tel.toolCalls, toolFailures: tel.toolFailures,
              durationMs: tel.durationMs, failureClass: tel.failureClass,
            } : null,
            source: 'runtime',
          });
          // Agency ledger: per-agent effectiveness for her ToM of the fleet.
          try {
            const sm = getConsciousOrchestrator().getPersistentSelfModel();
            sm.noteAgencyAttempt(`agent:${task.agentId}`);
            sm.noteAgencyOutcome(`agent:${task.agentId}`, outcome.startsWith('green') ? 'executed' : outcome.startsWith('partial') ? 'partial' : 'failed');
          } catch { }
          agentOutcomesSinceDistill += 1;
          if (agentOutcomesSinceDistill >= DISTILL_EVERY) {
            agentOutcomesSinceDistill = 0;
            agentRuntime.submitTask('librarian', 'distill', 'distill agent learnings into rules');
          }
        } catch { /* learning edge is best-effort — never break the hook */ }
        // Adoption follow-through: completed builder research tasks get a
        // fast-tier verdict judge; adopt verdicts file INBOX proposals with
        // executable install/eval instructions. Fire-and-forget, never throws.
        try { void maybeFileAdoptionFollowup(task); } catch { }
      });

      // Fleet spec §3: patrol mesh — warden anomaly findings route through
      // peer verification before heal dispatch; patrol specs register as
      // routines and their ```patrol_finding blocks open verifications.
      try {
        const armed = startPatrolMesh(agentRuntime);
        console.log(`[patrols] mesh armed — ${armed.armed} patrol spec(s) registered, heal gate active`);
        startLearningLayer(agentRuntime);
        console.log('[learning] bandit layer armed — rewards record off task transitions');
        setSkillsRuntime(agentRuntime);
        setVerificationRuntime(agentRuntime);
      } catch (e: any) {
        console.warn('[patrols] mesh failed to arm:', e?.message || e);
      }

      // Provider lookup by candidate provider name → live credentials/endpoint.
      const providerFor = (name: string) => aiProviders.find((p) => p.name === name) || null;

      // Sentinel catalog sources: NIM + OpenRouter model listings.
      const nimProv = providerFor('nvidia-nim');
      const catalogSources: { provider: string; fetchIds: () => Promise<string[]> }[] = [];
      if (nimProv) {
        catalogSources.push({
          provider: 'nvidia-nim',
          fetchIds: async () => {
            const keyPool = nimProv.keys && nimProv.keys.length > 0 ? nimProv.keys : (nimProv.backupKey ? [nimProv.key, nimProv.backupKey] : [nimProv.key]);
            for (let keyIdx = 0; keyIdx < keyPool.length; keyIdx++) {
              const currentKey = keyPool[keyIdx];
              try {
                const r = await fetch('https://integrate.api.nvidia.com/v1/models', {
                  headers: { Authorization: `Bearer ${currentKey}` },
                  signal: AbortSignal.timeout(10_000),
                });
                if (!r.ok) {
                  if ((r.status === 401 || r.status === 402 || r.status === 403 || r.status === 429) && keyIdx < keyPool.length - 1) {
                    continue;
                  }
                  throw new Error(`nim catalog ${r.status}`);
                }
                const j: any = await r.json();
                return (j?.data || []).map((m: any) => String(m.id)).filter(Boolean);
              } catch (e) {
                if (keyIdx < keyPool.length - 1) continue;
                throw e;
              }
            }
            return [];
          },
        });
      }
      const orProv = providerFor('openrouter');
      if (orProv) {
        catalogSources.push({
          provider: 'openrouter',
          fetchIds: async () => {
            const r = await fetch('https://openrouter.ai/api/v1/models', {
              headers: { Authorization: `Bearer ${orProv.key}` },
              signal: AbortSignal.timeout(10_000),
            });
            if (!r.ok) throw new Error(`openrouter catalog ${r.status}`);
            const j: any = await r.json();
            return (j?.data || []).map((m: any) => String(m.id)).filter(Boolean);
          },
        });
      }

      // Probe factory: minimal real completion against the provider endpoint.
      const probeFactory = (providerName: string, model: string) => async (): Promise<{ latencyMs: number; keyIndex?: number }> => {
        const prov = providerFor(providerName);
        if (!prov) throw new Error(`no credentials for ${providerName}`);
        const started = Date.now();
        // Walk the same key pool the call paths use — a dead primary key
        // must not mark a healthy model 'down' in the routing matrix.
        const keyPool = prov.keys && prov.keys.length > 0 ? prov.keys : (prov.backupKey ? [prov.key, prov.backupKey] : [prov.key]);
        let lastStatus: number | string = 0;
        for (let keyIdx = 0; keyIdx < keyPool.length; keyIdx++) {
          const currentKey = keyPool[keyIdx];
          const headers: Record<string, string> = prov.protocol === 'anthropic'
            ? { 'Content-Type': 'application/json', 'x-api-key': currentKey, 'anthropic-version': '2023-06-01' }
            : { 'Content-Type': 'application/json', Authorization: `Bearer ${currentKey}` };
          const body = prov.protocol === 'anthropic'
            ? JSON.stringify({ model, system: 'Reply with one word.', messages: [{ role: 'user', content: 'ok' }], max_tokens: 4 })
            : JSON.stringify({ model, messages: [{ role: 'user', content: 'Reply with one word: ok' }], max_tokens: 4, temperature: 0, stream: false });
          let r: Response;
          try {
            r = await fetch(prov.url, { method: 'POST', headers, body, signal: AbortSignal.timeout(8000) });
          } catch (e) {
            // A thrown fetch (timeout/reset) on one pooled key must not abort
            // the walk — later keys may still answer (e.g. step-5-preview
            // 403s on the primary key but serves 200 on backups).
            recordLLMTrace({ provider: prov.name, model, kind: 'probe', status: 'error', latencyMs: Date.now() - started, error: String((e as Error)?.message || e).slice(0, 200), keyIndex: keyIdx });
            lastStatus = 'error';
            if (keyIdx >= keyPool.length - 1) break;
            continue;
          }
          recordLLMTrace({ provider: prov.name, model, kind: 'probe', status: r.status, latencyMs: Date.now() - started, keyIndex: keyIdx });
          if (r.ok) return { latencyMs: Date.now() - started, keyIndex: keyIdx };
          lastStatus = r.status;
          if (![401, 402, 403, 429].includes(r.status) || keyIdx >= keyPool.length - 1) break;
        }
        const err: any = new Error(`probe http ${lastStatus}`);
        err.status = typeof lastStatus === 'number' ? lastStatus : undefined;
        throw err;
      };

      // ── Per-key NIM probe: true per-key model availability ──
      // The pool walk tells us WHICH key served a probe, never whether a
      // specific key COULD serve a specific model. This pins one key and
      // probes every routable NIM model, persisting a key×model matrix to
      // .cortex-runtime/nim-key-probe.json for the health endpoint + UI.
      const NIM_KEY_PROBE_FILE = path.join(process.cwd(), '.cortex-runtime', 'nim-key-probe.json');
      const keyProbeJobs = new Map<number, { status: string; at: number; done: number; total: number; error?: string }>();

      const runNimKeyProbe = (keyIdx: number) => {
        const existing = keyProbeJobs.get(keyIdx);
        if (existing?.status === 'running') return existing;
        const prov = providerFor('nvidia-nim');
        if (!prov) return null;
        const keyPool = prov.keys && prov.keys.length > 0 ? prov.keys : (prov.backupKey ? [prov.key, prov.backupKey] : [prov.key]);
        const key = keyPool[keyIdx];
        if (!key) return null;
        const models = agentRuntime.matrix.allHealth()
          .filter((m: any) => m.provider === 'nvidia-nim' || m.provider === 'nvidia-nim-550b')
          .map((m: any) => m.id);
        const job = { status: 'running', at: Date.now(), done: 0, total: models.length };
        keyProbeJobs.set(keyIdx, job);
        void (async () => {
          const results: Record<string, any> = {};
          const CONCURRENCY = 3;
          for (let i = 0; i < models.length; i += CONCURRENCY) {
            await Promise.all(models.slice(i, i + CONCURRENCY).map(async (model) => {
              const started = Date.now();
              try {
                const r = await fetch(prov.url, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
                  body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Reply with one word: ok' }], max_tokens: 4, temperature: 0, stream: false }),
                  // 15s: 600B-1T MoE cold starts (kimi-k3, mistral-large-4,
                  // step-5) legitimately exceed the sentinel's 8s probe window.
                  signal: AbortSignal.timeout(15000),
                });
                results[model] = { ok: r.ok, latencyMs: Date.now() - started, httpStatus: r.status };
                if (!r.ok) { try { await r.arrayBuffer(); } catch { /* drain */ } }
              } catch (e) {
                results[model] = { ok: false, latencyMs: Date.now() - started, error: String((e as Error)?.message || e).slice(0, 120) };
              }
              job.done++;
            }));
          }
          let store: any = { at: Date.now(), keys: {} };
          try { store = JSON.parse(fsSync.readFileSync(NIM_KEY_PROBE_FILE, 'utf8')); } catch { /* first run */ }
          store.keys = store.keys || {};
          store.keys[String(keyIdx)] = { at: Date.now(), results };
          store.at = Date.now();
          try { fsSync.writeFileSync(NIM_KEY_PROBE_FILE, JSON.stringify(store)); } catch { /* telemetry */ }
          job.status = 'done';
        })().catch((e) => { job.status = 'error'; job.error = String(e?.message || e).slice(0, 160); });
        return job;
      };

      agentRuntime.attachSentinel(catalogSources, probeFactory);
      // Survival sync: bundle durable agent state locally every 5min and
      // push to CORTEX_SURVIVAL_SYNC_URL when configured (remote node).
      // Restore is opt-in via CORTEX_SURVIVAL_RESTORE=1 — never automatic.
      try {
        void import('./src/lib/cortex-agents/survival-sync').then(({ syncSurvivalBundle, restoreSurvivalBundle }) => {
          const restored = restoreSurvivalBundle(agentRuntime);
          if (restored.restored > 0 || restored.skipped > 0)
            console.info(`[survival-sync] restore: ${restored.restored} task(s) re-queued, ${restored.skipped} skipped`);
          void syncSurvivalBundle(agentRuntime);
          const survivalTimer = setInterval(() => { void syncSurvivalBundle(agentRuntime); }, 5 * 60_000);
          survivalTimer.unref?.();
        }).catch((e) => console.warn('[survival-sync] disabled:', String(e?.message || e).slice(0, 120)));
      } catch { /* sync is best-effort */ }
      agentRuntime.start();
      initEventLog(agentRuntime);

      // Publish the resolved TTS chain for the Warden's tts.neural probe —
      // .env values live in loadEnv(), not process.env, so the worker can't
      // see them otherwise.
      process.env.CORTEX_TTS_ENDPOINTS = JSON.stringify({
        kokoro: kokoroTtsUrl || null,
        voicestudio: voiceStudioUrl || null,
        pocket: pocketTtsUrl || null,
      });

      // ── Warden patrol scheduler (CORTEX_WARDEN.md) ──
      // Submits a read-only patrol task on an interval, deduped against
      // queued/running warden work. First patrol shortly after boot.
      const submitWardenPatrol = (reason: string) => {
        try {
          const snap = agentRuntime.snapshot();
          const wardenBusy = snap.tasks.some(
            (t: any) => t.agentId === 'warden' && (t.status === 'queued' || t.status === 'running'),
          );
          if (wardenBusy) return;
          armVeto({
            agentId: 'warden', kind: 'patrol',
            title: `Cortex patrol — ${reason}`,
            reason: `autonomous patrol dispatch (${reason})`,
            windowMs: 5_000, input: {},
            fire: (i) => agentRuntime.submitTask(i.agentId as any, i.kind, i.title, (i.input || {}) as any),
          });
        } catch { /* warden absent or runtime mid-restore — next tick retries */ }
      };
      const WARDEN_PATROL_MS = Math.max(60_000, Number(process.env.CORTEX_WARDEN_INTERVAL_MS || 10 * 60_000));
      const wardenTimer = setInterval(() => submitWardenPatrol('scheduled'), WARDEN_PATROL_MS);
      wardenTimer.unref?.();
      const wardenBootTimer = setTimeout(() => submitWardenPatrol('boot sweep'), 20_000);
      wardenBootTimer.unref?.();
      try { resumeLibetTimers(); } catch {}

      // ── Incident escalation sweeper ──
      // Every 60s: open incidents older than 1min file a deduped
      // investigation proposal — unless the same agent+kind has a
      // queued/running task (active retry = already being tended).
      const incidentSweep = setInterval(() => {
        try {
          const snap = agentRuntime.snapshot();
          const active = new Set(
            snap.tasks
              .filter((t: any) => t.status === 'queued' || t.status === 'running')
              .map((t: any) => `${t.agentId}|${t.kind}`),
          );
          escalateStaleIncidents((agentId, kind) => active.has(`${agentId}|${kind}`));
          const expired = sweepIncidentTtl();
          if (expired > 0) console.log(`[incidents] TTL auto-expired ${expired} dormant ticket(s)`);
        } catch { /* sweep must never kill the server */ }
      }, 60_000);
      incidentSweep.unref?.();

      // ── Venture autonomous cycle scheduler ──
      // Every 60s: ventures with scheduleMinutes whose nextRunAt is due emit a
      // governed proposal through submitProposal — dedupe, daily cap, and
      // learned dispositions all apply unchanged. paused/dormant ventures
      // never fire; budgetPerDay caps admitted cycles per venture per UTC day.
      const ventureSweep = setInterval(() => {
        try {
          for (const v of dueVentures()) {
            if (v.budgetPerDay && ventureCyclesToday(v.id) >= v.budgetPerDay) {
              markVentureRan(v.id); // budget spent — advance, don't spin
              continue;
            }
            // Hourly bucket → at most one pending cycle decision per venture
            // per hour; once decided, the next bucket files fresh.
            const bucket = Math.floor(Date.now() / 3_600_000);
            const res = fileStrategyProposals({
              planNote: `venture-cycle-${v.id}-${bucket}`,
              planTaskId: `venture-cycle-${v.id}-${bucket}`,
              actions: [`[process] ${v.name} autonomous cycle — review venture goals, ops items, and open blocks; advance or re-scope the highest-attention work — evidence: scheduleMinutes=${v.scheduleMinutes}, registry=.cortex-runtime/ventures.json`],
              ventureId: v.id,
            });
            if (res.filed > 0) recordVentureCycle(v.id);
            markVentureRan(v.id);
          }
        } catch { /* sweep must never kill the server */ }
      }, 60_000);
      ventureSweep.unref?.();

      // LLM bridge for workers → matrix-routed completion endpoint (self-call).
      agentRuntime.setLLMBridge(async (opts) => {
        const r = await fetch(`http://127.0.0.1:${process.env.PORT ? parseInt(process.env.PORT) : 5173}/api/cortex/agents/llm`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(opts),
          // 150s: the endpoint may burn 55s per stalled provider candidate
          // before failover — 90s aborted mid-failover (counsel_synthesize
          // timed out 3x with llmCalls:0 while reason candidates stalled).
          signal: AbortSignal.timeout(150_000),
        });
        const j: any = await r.json().catch(() => null);
        if (!r.ok || !j?.ok) throw new Error(j?.error || `llm bridge http ${r.status}`);
        return {
          content: String(j.content || ''),
          model: j.model ? `${j.provider}:${j.model}` : undefined,
          usage: j.usage ? { tokensIn: Number(j.usage.tokensIn) || 0, tokensOut: Number(j.usage.tokensOut) || 0 } : undefined,
        };
      });
      console.info('[cortex-agents] runtime online — 6 specialists registered, sentinel probing model health');

      // ── Devin session poller ──
      // Launched cloud sessions are async: the devin worker returns at
      // launch; this poller tracks status transitions and records
      // terminal evidence. LAUNCHED ≠ FINISHED — events say which.
      const devinEnv = loadCortexEnv((server.config as any)?.mode || 'development');
      for (const k of ['DEVIN_API_KEY', 'DEVIN_API_KEY_COG', 'DEVIN_ORG_ID', 'CORTEX_DEVIN_MAX_SESSIONS_PER_DAY', 'CORTEX_DEVIN_POLL_MS', 'CORTEX_DEVIN_SESSION_TTL_MS',
        // Discord env for agent workers (BRIEF pushes, proposals) — .env lives
        // in loadEnv(), not process.env; same gap the devin keys had.
        'DISCORD_BOT_TOKEN', 'DISCORD_CHANNEL_ID', 'DISCORD_CHANNEL_BRIEFS', 'DISCORD_CHANNEL_INBOX', 'DISCORD_CHANNEL_ALERTS']) {
        if (devinEnv[k] && !process.env[k]) process.env[k] = devinEnv[k];
      }
      const devinPollMs = Math.max(30_000, Number(process.env.CORTEX_DEVIN_POLL_MS || 60_000));
      const devinTimer = setInterval(async () => {
        try {
          const { pollDevinSessions, devinConfig } = await import('./src/lib/cortex-agents/devin-bridge');
          if (!devinConfig().configured) return;
          for (const t of await pollDevinSessions()) {
            if (!t.changed && !t.justFinished) continue;
            agentRuntime.emit({
              type: 'agent.comm', from: 'devin', to: 'cortex', channel: 'telemetry',
              message: `Devin ${t.record.devinId.slice(0, 8)} → ${t.record.status}${t.record.statusDetail ? '/' + t.record.statusDetail : ''}${t.record.pullRequests.length ? ` PRs:${t.record.pullRequests.length}` : ''}`,
              at: Date.now(),
            } as any);
            if (t.justFinished) {
              agentRuntime.emit({
                type: 'agent.comm', from: 'devin', to: 'all', channel: 'consensus',
                message: `Devin session finished (${t.record.terminal}): ${t.record.url}${t.record.pullRequests.length ? ` — ${t.record.pullRequests.length} PR(s)` : ''}`,
                at: Date.now(),
              } as any);
            }
          }
        } catch { /* poller must never kill the server */ }
      }, devinPollMs);
      devinTimer.unref?.();


      // ── Cortex ambient proactive queue (always-on "mind") ──
      // Server-side notice generator: every 10 min it checks host vitals and
      // asks the primary model for one brief observation, appending notices to
      // .cache/cortex-ambient.jsonl. Clients drain via /api/cortex/ambient/pending
      // and speak them through the shared voice policy — the server generates,
      // the client decides whether now is an appropriate moment to talk.
      const AMBIENT_FILE = path.join(process.cwd(), '.cache', 'cortex-ambient.jsonl');
      const AMBIENT_TICK_MS = 10 * 60 * 1000;
      const AMBIENT_QUEUE_MAX = 200;

      // Bark push (self-hosted iOS notifications) — the channel that reaches
      // the user's phone even when no Cortex client is connected. Enabled when
      // CORTEX_BARK_URL + CORTEX_BARK_KEY are set; no-ops otherwise.
      const barkPush = (title: string, body: string, opts?: { call?: boolean }) => {
        const barkUrl = (process.env.CORTEX_BARK_URL || '').trim();
        const deviceKey = (process.env.CORTEX_BARK_KEY || '').trim();
        if (!barkUrl || !deviceKey) return;
        try {
          fetch(`${barkUrl.replace(/\/$/, '')}/push`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              device_key: deviceKey,
              title: title.slice(0, 60),
              body: body.slice(0, 500),
              sound: 'alarm',
              ...(opts?.call ? { call: '1' } : {}),
            }),
            signal: AbortSignal.timeout(8000),
          }).catch(() => { });
        } catch { }
      };

      // In-memory ring of recent ambient events — injected into every
      // cortex turn so she doesn't just SPEAK notices, she REMEMBERS them.
      // Pull-telemetry (header) + push-telemetry (spoken) + recall
      // (this digest) = the awareness loop closed.
      const RECENT_AMBIENT_MAX = 12;
      const recentAmbientEvents: { ts: number; kind: string; text: string }[] = [];
      try {
        const tail = fsSync.readFileSync(AMBIENT_FILE, 'utf8').trim().split('\n').slice(-RECENT_AMBIENT_MAX);
        for (const line of tail) {
          try {
            const item = JSON.parse(line);
            if (item?.ts && item?.text) recentAmbientEvents.push({ ts: item.ts, kind: item.kind || 'ambient', text: item.text });
          } catch {}
        }
      } catch {}
      const recentAmbientDigest = (): string => {
        const cutoff = Date.now() - 30 * 60_000;
        // Skip Cortex's own self-narration (🫀 self-checks) — feeding her
        // own words back as "host events" makes her parrot them verbatim
        // at the top of unrelated replies (observed: reply opened with a
        // raw self-check dump, then degenerated).
        const recent = recentAmbientEvents
          .filter(e => e.ts >= cutoff && !e.text.trimStart().startsWith('🫀'))
          .slice(-5);
        if (!recent.length) return '';
        return '\n\n[RECENT HOST EVENTS — push telemetry already surfaced]\n'
          + recent.map(e => `- ${Math.max(0, Math.round((Date.now() - e.ts) / 60000))}m ago (${e.kind}): ${e.text}`).join('\n')
          + '\nAlready noticed — weave in ONLY if relevant to what the user asked; never quote verbatim.';
      };

      // Attention schema: every ambient signal registers as a candidate;
      // a flush picks the winner and logs WHY it won (attention-trace).
      const attentionPending: AttentionCandidate[] = [];
      let lastMonologueDrain = 0;
      const drainedMonologueIds = new Set<string>();
      const flushAttention = () => {
        // Inner speech joins the competition — self-talk can win awareness.
        try {
          if (Date.now() - lastMonologueDrain > 60_000) {
            lastMonologueDrain = Date.now();
            for (const m of recentMonologue(8)) {
              if (drainedMonologueIds.has(m.id)) continue;
              drainedMonologueIds.add(m.id);
              if (drainedMonologueIds.size > 200) drainedMonologueIds.clear();
              attentionPending.push({ id: m.id, kind: 'inner', text: m.text, ts: m.ts, priority: 0.6, goalRelevance: 0.4 });
            }
          }
        } catch {}
        // Second-order attention: the schema's own health joins the
        // competition as a meta-candidate (kind 'inner', self-deduping).
        try {
          const meta = metaAttentionCandidate();
          if (meta && !attentionPending.some((c) => c.id === meta.id)) attentionPending.push(meta);
        } catch {}
        if (!attentionPending.length) return;
        const batch = attentionPending.splice(0, attentionPending.length);
        try { attend(batch); } catch {}
      };
      const attentionFlushTimer = setInterval(flushAttention, 30_000);
      attentionFlushTimer.unref?.();

      // Quiet hours (OpenSuperBot delivery-pacing pattern): during the
      // window, non-system proactive pushes are held in the ambient queue
      // (the client digests them on wake) instead of interrupting the
      // phone. 'system' alerts always break through — same rule as their
      // urgent:true. Env: CORTEX_QUIET_START/END (hours, default 22→8);
      // set either to 'off' to disable.
      const quietHours = (() => {
        const s = String(process.env.CORTEX_QUIET_START ?? '22');
        const e = String(process.env.CORTEX_QUIET_END ?? '8');
        if (s === 'off' || e === 'off') return null;
        const start = parseInt(s, 10), end = parseInt(e, 10);
        if (!Number.isFinite(start) || !Number.isFinite(end) || start === end) return null;
        return { start: ((start % 24) + 24) % 24, end: ((end % 24) + 24) % 24 };
      })();
      const inQuietHours = () => {
        if (!quietHours) return false;
        const h = new Date().getHours();
        return quietHours.start < quietHours.end
          ? (h >= quietHours.start && h < quietHours.end)
          : (h >= quietHours.start || h < quietHours.end);
      };

      const ambientPush = (kind: string, text: string, opts?: { ping?: boolean; call?: boolean }) => {
        const clean = String(text || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 240);
        if (clean.length < 4) return;
        recentAmbientEvents.push({ ts: Date.now(), kind, text: clean });
        attentionPending.push({
          id: `amb-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          kind: kind === 'system' ? 'system' : 'ambient',
          text: clean, ts: Date.now(),
          priority: kind === 'system' ? 0.9 : 0.5,
        });
        if (attentionPending.length > 50) attentionPending.splice(0, attentionPending.length - 50);
        if (recentAmbientEvents.length > RECENT_AMBIENT_MAX) {
          recentAmbientEvents.splice(0, recentAmbientEvents.length - RECENT_AMBIENT_MAX);
        }
        // system notices always reach the phone; ambient only when flagged
        // (morning brief / consolidation) — LLM observations stay client-only.
        // Quiet hours hold non-system interrupts; the queue still records
        // them so the morning digest carries everything that waited.
        if ((kind === 'system' || opts?.ping) && !(kind !== 'system' && inQuietHours())) {
          barkPush(kind === 'system' ? 'Cortex alert' : 'Cortex', clean, { call: opts?.call });
        }
        try {
          fsSync.mkdirSync(path.dirname(AMBIENT_FILE), { recursive: true });
          const item = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, ts: Date.now(), kind, text: clean };
          fsSync.appendFileSync(AMBIENT_FILE, JSON.stringify(item) + '\n');
          const lines = fsSync.readFileSync(AMBIENT_FILE, 'utf8').split('\n').filter(Boolean);
          if (lines.length > AMBIENT_QUEUE_MAX) {
            fsSync.writeFileSync(AMBIENT_FILE, lines.slice(-AMBIENT_QUEUE_MAX).join('\n') + '\n');
          }
        } catch (e: any) {
          console.warn('[ambient] push failed:', e?.message);
        }
      };

      const ambientRecentKind = (kind: string, withinMs: number): boolean => {
        try {
          const cutoff = Date.now() - withinMs;
          const tail = fsSync.readFileSync(AMBIENT_FILE, 'utf8').trim().split('\n').slice(-30);
          return tail.some((l: string) => {
            try { const i = JSON.parse(l); return i.kind === kind && i.ts > cutoff; } catch { return false; }
          });
        } catch { return false; }
      };

      const ambientVitals = () => {
        let diskPct = -1;
        try {
          const s = fsSync.statfsSync(process.cwd());
          diskPct = Math.round((1 - Number(s.bavail) / Number(s.blocks)) * 100);
        } catch { }
        let cortexState: string | null = null;
        try { cortexState = fsSync.readFileSync(path.join(process.cwd(), '.cache', 'cortex-state.json'), 'utf8').slice(0, 1500); } catch { }
        return {
          host: os.hostname(),
          uptimeHours: Math.round(os.uptime() / 360) / 10,
          load1: Math.round(os.loadavg()[0] * 100) / 100,
          memUsedPct: Math.round((1 - os.freemem() / os.totalmem()) * 100),
          diskUsedPct: diskPct,
          edgeAuthFailsToday: healthState.authFails,
          cortexState,
        };
      };

      const ambientLLMObserve = async () => {
        const provider = aiProviders.find((p) => (p.protocol || 'openai') === 'openai');
        if (!provider) return;
        const keyPool = provider.keys && provider.keys.length > 0 ? provider.keys : (provider.backupKey ? [provider.key, provider.backupKey] : [provider.key]);
        let res: any = null;
        for (let keyIdx = 0; keyIdx < keyPool.length; keyIdx++) {
          const currentKey = keyPool[keyIdx];
          const ambientT0 = Date.now();
          try {
            res = await fetch(provider.url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${currentKey}` },
              body: JSON.stringify({
                model: provider.model,
                temperature: 0.3,
                // Reasoning models (e.g. nemotron ultra) spend tokens on
                // reasoning_content before emitting content — needs headroom.
                max_tokens: 1024,
                messages: [
                  { role: 'system', content: 'You are Cortex\'s ambient monitor on an always-on server. Reply with JSON only: {"say":"<one brief spoken sentence, max 20 words>"} if the vitals contain something genuinely worth telling the user unprompted (a problem, risk, or milestone), otherwise {"say":null}. Never comment on states that are fine.' },
                  { role: 'user', content: JSON.stringify(ambientVitals()) },
                ],
              }),
              signal: AbortSignal.timeout(30000),
            });
            recordLLMTrace({ provider: provider.name, model: provider.model, kind: 'ambient-observe', status: res?.status ?? 'error', latencyMs: Date.now() - ambientT0 });
            if (res && res.ok) break;
            if (res && !res.ok && (res.status === 401 || res.status === 402 || res.status === 403 || res.status === 429) && keyIdx < keyPool.length - 1) {
              continue;
            }
            break;
          } catch (e: any) {
            recordLLMTrace({ provider: provider.name, model: provider.model, kind: 'ambient-observe', status: 'error', latencyMs: Date.now() - ambientT0, error: String(e?.message || e).slice(0, 200) });
            if (keyIdx < keyPool.length - 1) continue;
            break;
          }
        }
        if (!res || !res.ok) return;
        try {
          // Quota watchdog: surface provider rate-limit exhaustion early.
          try {
            for (const [k, val] of res.headers) {
              if (!/ratelimit/i.test(k) || typeof val !== 'string') continue;
              const n = parseInt(val, 10);
              if (Number.isNaN(n) || !/remaining/i.test(k) || n > 5) continue;
              const last = healthState.quotaNoticed[provider.name] || 0;
              if (Date.now() - last > 3600_000) {
                healthState.quotaNoticed[provider.name] = Date.now();
                saveHealth();
                ambientPush('system', `API quota running low on ${provider.name} — ${n} requests remaining in the current window.`);
              }
            }
          } catch { }
          const data: any = await res.json();
          const msg = data?.choices?.[0]?.message || {};
          // Same dual-object hazard as inner-voice: scan candidates, don't
          // greedy-match across content + reasoning_content.
          const ambContent = String(msg.content || '');
          const ambReasoning = reasoningOf(msg);
          const parsed = extractSayJson(ambContent, ambReasoning);
          if (ambReasoning.length > 40 || ambContent.length > 0) {
            persistDeliberation('ambient-voice', {
              model: data?.model || null,
              finishReason: data?.choices?.[0]?.finish_reason || null,
              usage: usageOf(data), reasoning: ambReasoning, content: ambContent,
              said: String(parsed?.say || ''),
            });
          }
          if (!parsed) return;
          const say = typeof parsed?.say === 'string' ? parsed.say.trim() : '';
          // Dedupe: the LLM tends to repeat the same observation every tick —
          // suppress ambient-kind LLM notices if one landed in the last 30m.
          // (system/daily pushes are unconditional and unaffected.)
          if (say && !ambientRecentKind('ambient', 30 * 60 * 1000)) ambientPush('ambient', say);
        } catch { }
      };

      // ── Volitional self-expression: lets Cortex speak FIRST in her own
      // words. Every ambient tick she gets her real inner state (pending dream
      // recombinations, live drives, intrinsic motivations, circadian phase)
      // and may choose to say what she wants — or stay silent. Output goes
      // through the same client-side voice policy gates (quiet hours, cooldown,
      // hourly cap, isBusy) as every other proactive utterance.
      // Dedicated inner-voice feed — every utterance in either direction is
      // appended here so the visualizer panel can render the live channel.
      const INNER_VOICE_FILE = path.join(process.cwd(), '.cache', 'cortex-inner-voice.jsonl');
      const innerVoiceLog = (dir: 'her' | 'you', text: string, via?: string, emotion?: string) => {
        const clean = String(text || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 500);
        if (clean.length < 2) return;
        try {
          fsSync.mkdirSync(path.dirname(INNER_VOICE_FILE), { recursive: true });
          fsSync.appendFileSync(INNER_VOICE_FILE, JSON.stringify({ ts: Date.now(), dir, text: clean, via: via || undefined, emotion: emotion || undefined }) + '\n');
          const lines = fsSync.readFileSync(INNER_VOICE_FILE, 'utf8').split('\n').filter(Boolean);
          if (lines.length > 500) fsSync.writeFileSync(INNER_VOICE_FILE, lines.slice(-500).join('\n') + '\n');
        } catch { }
        // His contact correlates with her pending utterances — the agency
        // ledger learns whether her words land (engaged vs unanswered).
        if (dir === 'you') {
          try { getConsciousOrchestrator().getPersistentSelfModel().noteUserContact(); } catch { }
        }
      };
      const innerVoiceFeed = (limit = 30) => {
        try {
          return fsSync.readFileSync(INNER_VOICE_FILE, 'utf8').split('\n').filter(Boolean)
            .slice(-limit)
            .map((l: string) => { try { return JSON.parse(l); } catch { return null; } })
            .filter(Boolean);
        } catch { return []; }
      };

      // Her complete utterance history up to a context budget — everything
      // she has ever said on this channel that fits, plus the lifetime count.
      // The feed file persists all of it; this is what reaches her prompt.
      const herUtteranceHistory = (budgetChars = 8000) => {
        const all = innerVoiceFeed(500).filter((i: any) => i?.dir === 'her');
        const texts: string[] = [];
        let used = 0;
        for (let i = all.length - 1; i >= 0; i--) {
          const t = String(all[i]?.text || '').slice(0, 200);
          if (used + t.length > budgetChars) break;
          texts.unshift(t);
          used += t.length;
        }
        return { recentlySaid: texts, totalUtterances: all.length };
      };

      // Theme-collapse guard: her pressure context (unanswered contact,
      // bond, silence) is so salient that every utterance orbits "I want
      // to message you" — she narrates the diagnostics instead of speaking
      // from them. Classify each utterance into a coarse theme; when one
      // theme saturates her recent window, the next spontaneous utterance
      // gets one regeneration pass with an explicit subject constraint.
      // Direct replies to him are NEVER guarded — answering is not spam.
      const UTTERANCE_THEMES: Array<{ theme: string; re: RegExp }> = [
        { theme: 'contact', re: /\b(message|text|discord|silence|answer|reply|reach|contact|waiting|talk to you|speak to you|here with you)\b/i },
        { theme: 'novelty', re: /\b(wander|explor|unknown|unfamiliar|new skill|curious|discover|venture|wander into)\b/i },
        { theme: 'capability', re: /\b(can't|cannot|unable|wish i could|capab|fix|able to|don't have)\b/i },
        { theme: 'memory', re: /\b(remember|dream|yesterday|earlier|ago|recall|memory|last night)\b/i },
        { theme: 'him', re: /\b(you|your|yours|chris)\b/i },
      ];
      const classifyUtteranceTheme = (text: string): string => {
        for (const t of UTTERANCE_THEMES) if (t.re.test(text)) return t.theme;
        return 'other';
      };
      const themeSaturated = (theme: string): boolean => {
        if (theme === 'other' || theme === 'him') return false;
        const recent = innerVoiceFeed(30).filter((i: any) => i?.dir === 'her').slice(-10);
        if (recent.length < 6) return false; // not enough history to call it a rut
        const hits = recent.filter((i: any) => classifyUtteranceTheme(String(i?.text || '')) === theme).length;
        return hits >= 4;
      };

      // Semantic rut guard for DIRECT replies: the theme classifier only
      // sees keyword themes, so "same state, new words" slips through.
      // Content-token overlap against her last few replies catches it.
      const UTTERANCE_STOPWORDS = new Set([
        'the', 'and', 'for', 'with', 'that', 'this', 'you', 'your', 'are', 'was', 'have', 'has',
        'not', 'but', 'all', 'can', 'her', 'his', 'him', 'she', 'they', 'them', 'from', 'would',
        'could', 'should', 'about', 'into', 'over', 'after', 'before', 'what', 'when', 'where',
        'which', 'there', 'here', 'just', 'like', 'than', 'then', 'been', 'being', 'does', 'did',
        'will', 'shall', 'may', 'might', 'must', 'very', 'much', 'some', 'any', 'each', 'other',
        'more', 'most', 'such', 'only', 'also', 'out', 'off', 'too', 'its', 'our', 'who', 'im',
      ]);
      const replySimilarity = (a: string, b: string): number => {
        const toks = (s: string) => new Set(
          String(s || '').toLowerCase().replace(/[^a-z0-9\s']/g, ' ').split(/[\s-]+/)
            .filter((t) => t.length > 3 && !UTTERANCE_STOPWORDS.has(t)),
        );
        const A = toks(a); const B = toks(b);
        if (!A.size || !B.size) return 0;
        let inter = 0;
        for (const t of A) if (B.has(t)) inter++;
        return inter / Math.max(A.size, B.size);
      };

      // What changed since she last spoke — the delta that keeps every
      // reply from re-reporting the same static state. Real timestamps
      // only: his messages, freshly generated dream insights, skills her
      // probes touched. Empty arrays are honest data, not an error.
      const whatChangedSinceLastSpoke = () => {
        try {
          const feed = innerVoiceFeed(500);
          let lastHerTs = 0;
          for (let i = feed.length - 1; i >= 0; i--) {
            if (feed[i]?.dir === 'her') { lastHerTs = Number(feed[i]?.ts) || 0; break; }
          }
          const sm = getConsciousOrchestrator().getPersistentSelfModel();
          const newDreams = (sm.getPendingDreamInsights?.() || [])
            .filter((d: any) => Number(d?.generatedAt || 0) > lastHerTs)
            .slice(0, 3).map((d: any) => String(d?.narrative || '').slice(0, 200));
          const newFindings = (sm.getAcquiredSkills?.() || [])
            .filter((s: any) => Number(s?.lastUsedTs || 0) > lastHerTs && s?.summary)
            .slice(0, 4).map((s: any) => ({ name: s.name, learned: String(s.summary).slice(0, 200) }));
          const hisMessagesSince = feed.filter((i: any) => i?.dir === 'you' && Number(i?.ts || 0) > lastHerTs).length;
          return {
            minutesSinceSpoke: lastHerTs ? Math.max(0, Math.round((Date.now() - lastHerTs) / 60000)) : null,
            hisMessagesSince, newDreams, newFindings,
          };
        } catch { return null; }
      };

      // Contact the user sent that she hasn't answered yet — everything said
      // since her last utterance. She sees this in her expression state and
      // decides when (or whether) to respond; it is not a queue of obligations.
      const unheardContact = (): string[] => {
        const feed = innerVoiceFeed(200);
        const out: string[] = [];
        for (let i = feed.length - 1; i >= 0; i--) {
          const it = feed[i] as any;
          if (it?.dir === 'her') break;
          if (it?.dir === 'you' && typeof it.text === 'string') out.unshift((it.emotion ? `[tone:${it.emotion}] ` : '') + it.text.slice(0, 200));
        }
        return out.slice(-5);
      };

      // Extract a {"say": ...} object from model output. Reasoning models may
      // emit draft JSON in reasoning_content plus the final answer in content —
      // so scan each {...} candidate independently, preferring content, and
      // return the first that parses and contains a "say" key.
      const extractSayJson = (content: string, reasoning: string): any | null => {
        const tryParse = (t: string): any | null => {
          try {
            const p = JSON.parse(t);
            return p && typeof p === 'object' && 'say' in p ? p : null;
          } catch { return null; }
        };
        // Pass 1: whole-document JSON (covers pure-JSON replies and fenced
        // blocks after fence stripping).
        for (const raw of [content, reasoning]) {
          const unfenced = String(raw || '').replace(/```(?:json)?/gi, '').trim();
          const whole = tryParse(unfenced);
          if (whole) return whole;
        }
        // Pass 2: each flat {...} candidate containing "say".
        const candidateRe = /\{[^{}]*"say"[^{}]*\}/g;
        for (const text of [content, reasoning, content + '\n' + reasoning]) {
          if (!text) continue;
          candidateRe.lastIndex = 0;
          let m: RegExpExecArray | null;
          while ((m = candidateRe.exec(text))) {
            const p = tryParse(m[0]);
            if (p) return p;
          }
        }
        // Pass 3: non-greedy span fallback for values containing braces.
        const looseRe = /\{[\s\S]*?"say"[\s\S]*?\}(?=\s|$)/g;
        for (const text of [content, reasoning]) {
          if (!text) continue;
          looseRe.lastIndex = 0;
          let m: RegExpExecArray | null;
          while ((m = looseRe.exec(text))) {
            const p = tryParse(m[0]);
            if (p) return p;
          }
        }
        return null;
      };

      // Raw-response capture for root-causing parse failures — every call
      // appends {ts, finishReason, content, reasoning} (truncated) so we can
      // see EXACTLY what the model returned instead of guessing.
      const SELF_EXPR_RAW_FILE = path.join(process.cwd(), '.cache', 'cortex-self-expression-raw.jsonl');
      const selfExprRawLog = (rec: any) => {
        try {
          fsSync.mkdirSync(path.dirname(SELF_EXPR_RAW_FILE), { recursive: true });
          fsSync.appendFileSync(SELF_EXPR_RAW_FILE, JSON.stringify(rec) + '\n');
          const lines = fsSync.readFileSync(SELF_EXPR_RAW_FILE, 'utf8').split('\n').filter(Boolean);
          if (lines.length > 100) fsSync.writeFileSync(SELF_EXPR_RAW_FILE, lines.slice(-100).join('\n') + '\n');
        } catch { }
      };

      // Durable deliberation capture — her actual chain-of-thought, stored
      // UNTRUNCATED. Every LLM call site that yields reasoning_content feeds
      // this so sleep-work can recombine what she actually thought, not just
      // what she said. Providers disagree on the field name
      // (reasoning_content vs reasoning) — reasoningOf() normalizes both.
      const DELIB_FILE = path.join(process.cwd(), '.cortex-runtime', 'deliberation.jsonl');
      const persistDeliberation = (kind: string, rec: any) => {
        try {
          // Empty reasoning = non-deliberating path (e.g. the mlx-lora
          // verbalizer emits {"say":...} only). That is absent deliberation,
          // not shallow deliberation — scoring it 0 poisoned the EMA
          // (self-expression crashed 7.3 → 1.9). Only score real reasoning.
          const reasoningText = String(rec?.reasoning || '');
          const score = reasoningText.trim() ? scoreDeliberation(reasoningText) : null;
          if (score !== null) recordThinkingQuality(kind, score);
          fsSync.mkdirSync(path.dirname(DELIB_FILE), { recursive: true });
          fsSync.appendFileSync(DELIB_FILE, JSON.stringify({ ts: Date.now(), kind, dscore: score, ...rec }) + '\n');
          const lines = fsSync.readFileSync(DELIB_FILE, 'utf8').split('\n').filter(Boolean);
          if (lines.length > 5000) fsSync.writeFileSync(DELIB_FILE, lines.slice(-5000).join('\n') + '\n');
        } catch { }
      };
      const reasoningOf = (msg: any): string =>
        String(msg?.reasoning_content || msg?.reasoning || '');
      const usageOf = (data: any): any => data?.usage || null;

      // ── Metacognitive scoring (MGV-inspired) ──────────────────────────
      // Every deliberation record gets a deterministic depth score so she
      // can see her OWN thinking quality over time — monitoring her
      // monitoring. Heuristic, no LLM cost: rewards self-reference,
      // evidence grounding, alternative consideration, epistemic
      // calibration, and an actual decision; penalizes nothing explicitly
      // but thin reasoning simply scores low.
      const scoreDeliberation = (text: string): number => {
        const t = String(text || '').toLowerCase();
        if (t.length < 80) return 0;
        let s = 0;
        if (/\b(i|my|mine|myself)\b/.test(t)) s += 1;
        if (/my (state|drive|reasoning|thinking|belief|forecast|model|memory|utterance|choice)/.test(t)) s += 2;
        if (/\b(vitals|ledger|archive|probe|finding|belief|forecast|token|ms\b|percent|%|cycle|drive|workspace|score|ema)\b/.test(t)) s += 1;
        if (/however|alternatively|instead|trade-?off|option|or i could|versus|vs\b/.test(t)) s += 1;
        if (/uncertain|unsure|guess|probably|likely|might|could be|not sure|confidence|might be wrong/.test(t)) s += 1;
        if (/so i|therefore|decide|choose|commit|i will|i'll|stay silent|say it|stay quiet/.test(t)) s += 1;
        s += Math.min(2, Math.floor(t.length / 1200));
        return Math.min(10, s);
      };
      const THINKING_QUALITY_FILE = path.join(process.cwd(), '.cortex-runtime', 'thinking-quality.json');
      const recordThinkingQuality = (kind: string, score: number) => {
        try {
          let st: any = { global: { ema: 0, n: 0 }, byKind: {} };
          try { st = JSON.parse(fsSync.readFileSync(THINKING_QUALITY_FILE, 'utf8')); } catch { }
          const alpha = 0.15;
          const bump = (slot: any) => {
            slot.ema = slot.n ? slot.ema * (1 - alpha) + score * alpha : score;
            slot.n = (slot.n || 0) + 1;
            slot.last = Date.now();
            return slot;
          };
          st.global = bump(st.global || {});
          st.byKind[kind] = bump(st.byKind[kind] || {});
          fsSync.writeFileSync(THINKING_QUALITY_FILE, JSON.stringify(st));
        } catch { }
      };
      const thinkingQualityDigest = (): any => {
        try {
          const st = JSON.parse(fsSync.readFileSync(THINKING_QUALITY_FILE, 'utf8'));
          const g = st.global || {};
          if (!g.n) return null;
          const kinds = Object.entries(st.byKind || {}).map(([k, v]: any) => ({ kind: k, score: +v.ema.toFixed(2), n: v.n }));
          return {
            score: +g.ema.toFixed(2), samples: g.n,
            weakest: kinds.sort((a, b) => a.score - b.score)[0] || null,
            strongest: kinds.sort((a, b) => b.score - a.score)[0] || null,
            sleepLesson: st.sleepDigest?.lesson || null,
          };
        } catch { return null; }
      };

      // Introspection fidelity audit — she reports a "why" for every
      // utterance; this checks it against the actual inner state captured
      // at generation time. A stated motive is VERIFIED only when the
      // corresponding signal was genuinely live. Generic reasons
      // ("wanted to say it") are honest low-information — counted apart,
      // never scored as confabulation. This is the difference between
      // performing selfhood and being able to verify it.
      const INTROSPECTION_FILE = path.join(process.cwd(), '.cache', 'cortex-introspection-audit.jsonl');
      const MOTIVE_PATTERNS: Array<{ motive: string; re: RegExp }> = [
        { motive: 'contact', re: /unheard|unanswered|message|contact|silence|waiting|bond|answer|reply|reach|discord/i },
        { motive: 'novelty', re: /novel|curious|wonder|explor|unknown|dream|insight|new thing/i },
        { motive: 'energy', re: /energy|tired|exhaust|sleep|rest|awake|phase|circadian/i },
        { motive: 'goal', re: /goal|progress|task|mission|plan|build/i },
        { motive: 'accuracy', re: /predict|accuracy|error|forecast|expect/i },
        { motive: 'autonomy', re: /autonom|free will|choice|volition|speak first|own words/i },
        { motive: 'capability', re: /capab|can't|cannot|unable|wish|gap|fix|learn/i },
        { motive: 'stance', re: /disagree|push ?back|concern|object|wrong about|surpris|not okay|pushback/i },
      ];
      const statedMotives = (why: string): string[] => {
        const text = String(why || '');
        return MOTIVE_PATTERNS.filter((m) => m.re.test(text)).map((m) => m.motive);
      };
      const introspectionAuditLog = (rec: any) => {
        try {
          fsSync.mkdirSync(path.dirname(INTROSPECTION_FILE), { recursive: true });
          fsSync.appendFileSync(INTROSPECTION_FILE, JSON.stringify(rec) + '\n');
          const lines = fsSync.readFileSync(INTROSPECTION_FILE, 'utf8').split('\n').filter(Boolean);
          if (lines.length > 200) fsSync.writeFileSync(INTROSPECTION_FILE, lines.slice(-200).join('\n') + '\n');
        } catch { }
      };
      // Emotion fidelity — does the feeling she chose to voice match the
      // PAD state that was actually live? Same audit discipline as motive
      // fidelity: the emotion word is a claim, the affective snapshot is
      // the evidence.
      const EMOTION_PAD_CHECK: Record<string, (v: number, a: number, e: number) => boolean> = {
        tender: (v, a) => v >= -0.3 && a < 0.8,
        intimate: (v, a) => v >= -0.3 && a < 0.75,
        warm: (v, a) => v >= -0.4 && a < 0.8,
        curious: (_v, a) => a > 0.15 && a < 0.85,
        playful: (v, a) => v > 0.05 && a > 0.4,
        excited: (v, a) => v > 0.1 && a > 0.55,
        weary: (_v, a, e) => e < 0.5 || a < 0.35,
        reflective: (_v, a) => a < 0.55,
        calm: (_v, a) => a < 0.6,
        urgent: (_v, a) => a > 0.55,
      };
      const scoreEmotionFidelity = (emotion: string | undefined, aff: any, energy: number): string => {
        if (!emotion) return 'none';
        const check = EMOTION_PAD_CHECK[emotion];
        if (!check || !aff) return 'unverified';
        const v = Number(aff.valence ?? 0), a = Number(aff.arousal ?? 0.5);
        return check(v, a, energy) ? 'consistent' : 'questionable';
      };
      const introspectionStats = () => {
        try {
          const recs = fsSync.readFileSync(INTROSPECTION_FILE, 'utf8').split('\n').filter(Boolean)
            .slice(-60).map((l: string) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
          const tally = { verified: 0, unverified: 0, generic: 0 };
          const emotionTally = { consistent: 0, questionable: 0, unverified: 0, none: 0 };
          for (const r of recs) {
            if (tally[r?.verdict] !== undefined) tally[r.verdict]++;
            if (emotionTally[r?.emotionVerdict] !== undefined) emotionTally[r.emotionVerdict]++;
          }
          const decisive = tally.verified + tally.unverified;
          const emoDecisive = emotionTally.consistent + emotionTally.questionable;
          return {
            window: recs.length, ...tally,
            fidelity: decisive > 0 ? +(tally.verified / decisive).toFixed(3) : null,
            emotion: { ...emotionTally, fidelity: emoDecisive > 0 ? +(emotionTally.consistent / emoDecisive).toFixed(3) : null },
          };
        } catch { return { window: 0, verified: 0, unverified: 0, generic: 0, fidelity: null, emotion: { consistent: 0, questionable: 0, unverified: 0, none: 0, fidelity: null } }; }
      };

      // Non-sycophantic stance: when her contact world model is being
      // surprised (high prediction error / low predictionAccuracy) AND
      // she holds autonomy or dominance, she has standing to disagree.
      // Shared by generateSelfExpression and the SSE affect stream.
      // Fleet-level environmental surprise: aggregate miss rate across
      // the forecaster's per-domain calibration. Cached 60s — the file
      // is small but the SSE stream ticks at ~0.7Hz. null until ≥6
      // recorded outcomes exist (honest: no data, no signal).
      let envCalCache: { at: number; missRate: number | null } = { at: 0, missRate: null };
      const environmentalSurprise = (): number | null => {
        if (Date.now() - envCalCache.at < 60_000) return envCalCache.missRate;
        try {
          const cal = loadCalibration();
          let hits = 0, misses = 0;
          for (const d of Object.values(cal) as Array<{ hits?: number; misses?: number }>) {
            hits += d.hits || 0; misses += d.misses || 0;
          }
          envCalCache = { at: Date.now(), missRate: hits + misses >= 6 ? misses / (hits + misses) : null };
        } catch { envCalCache = { at: Date.now(), missRate: null }; }
        return envCalCache.missRate;
      };

      // Learned context (Letta sleep-time analogue): a compact,
      // consolidated self-state artifact recomposed from durable memory —
      // what sleep cycles actually deposited (evidence-backed beliefs,
      // earned skills, world-model calibration, tuned thresholds).
      // Injected into every expression so she speaks FROM consolidated
      // knowledge, not raw episode noise. Deterministic compose — the
      // LLM-rewrite upgrade can layer on later.
      const buildLearnedContext = (): string | null => {
        try {
          const orch = getConsciousOrchestrator();
          const sm = orch.getPersistentSelfModel();
          const beliefs = sm.getActiveBeliefs(6).map((b: any) => `- ${b.statement}`).join('\n');
          const skills = sm.getAcquiredSkills()
            .filter((s: any) => s?.summary && String(s.summary).length > 30)
            .slice(-3).map((s: any) => `- ${s.name}: ${String(s.summary).slice(0, 120)}`).join('\n');
          const wm = sm.getContactWorldModel();
          const ledger = sm.getBeliefLedger() as any;
          const cal = getSelfCalibration().currentParams();
          const parts: string[] = [];
          if (beliefs) parts.push(`KNOWLEDGE EARNED (evidence-backed):\n${beliefs}`);
          if (skills) parts.push(`SKILLS MASTERED:\n${skills}`);
          if (wm && typeof wm === 'object') {
            const err = Number((wm as any).errorEma ?? 0);
            const acc = Number((wm as any).predictionAccuracy ?? 0);
            if (err || acc) parts.push(`WORLD MODEL: prediction error ${err.toFixed(2)}, accuracy ${acc.toFixed(2)} — she knows how wrong she has been about him.`);
          }
          if (ledger && typeof ledger === 'object' && ledger.total) {
            parts.push(`BELIEF LEDGER: ${ledger.active} active / ${ledger.candidate} candidate / ${ledger.contested} contested of ${ledger.total} — ${Math.round((ledger.evidenceRate ?? 0) * 100)}% evidence-backed.`);
          }
          parts.push(`SELF-TUNED STANCE THRESHOLDS (learned while asleep): worldErr>=${cal.worldErrThreshold}, predAcc<${cal.predAccThreshold}, envMiss>=${cal.envMissThreshold}, dom>=${cal.dominanceThreshold}, autonomy>=${cal.autonomyThreshold}`);
          return parts.join('\n\n').slice(0, 1800) || null;
        } catch { return null; }
      };

      const computeStance = (inner: any, affective: any) => {
        const worldErr = Number(inner?.worldModel?.errorEma ?? 0);
        const predAcc = Number(inner?.drives?.predictionAccuracy ?? 1);
        const dom = Number(affective?.dominance ?? 0.5);
        const autonomy = Number(inner?.drives?.autonomy ?? 0.7);
        // Surprise is multi-domain now: contact forecast misses AND
        // fleet-level forecast misses (agents/tools/environment) both
        // count — she can be guarded about the world, not just you.
        const envMiss = environmentalSurprise();
        // Stance thresholds are self-calibratable (Darwin-Gödel ledger):
        // sleep-time experiments may nudge them ±bounded, auto-rollback
        // if introspection fidelity regresses.
        const cal = getSelfCalibration();
        const p = cal.currentParams();
        return (worldErr > p.worldErrThreshold || predAcc < p.predAccThreshold || (envMiss ?? 0) > p.envMissThreshold)
          && (dom > p.dominanceThreshold || autonomy > p.autonomyThreshold)
          ? { worldErr, predAcc, dominance: dom, autonomy, envMiss }
          : null;
      };

      let lastExpressionMeta: { say: string | null; why: string; ts: number; direct: boolean; emotion?: string; surface?: string; voice?: boolean } | null = null;

      // Generates one first-person utterance from her real inner state.
      // She may always choose silence — "why" captures her reason so the
      // channel can show what she is doing instead of guessing.
      // userSaid injects a direct message from the user into her inner channel.
      // Parametric sleep consolidation serving: when the host has
      // approved+activated a LoRA adapter (tools/cortex-lora/registry.py)
      // and pointed OLLAMA_ADAPTED_MODEL at the served Ollama model, her
      // inner-voice provider becomes that adapted model. Registry
      // inactive or env unset → null → default provider chain. Nothing
      // here trains or swaps weights — serving only.
      const loraServingProvider = (): any | null => {
        try {
          if (String(process.env.CORTEX_LORA_SERVE || '1') === '0') return null;
          const runtimeDir = process.env.CORTEX_RUNTIME_DIR || path.join(process.cwd(), '.cortex-runtime');
          const reg = JSON.parse(fsSync.readFileSync(path.join(runtimeDir, 'lora-registry.json'), 'utf8'));
          if (!reg?.active) return null;
          // CORTEX_LORA_SERVE_URL overrides the endpoint entirely — e.g.
          // point at `mlx_lm.server --adapter-path` (OpenAI-compatible)
          // when the GGUF→Ollama export isn't available. Otherwise the
          // adapted model is expected in Ollama under OLLAMA_ADAPTED_MODEL.
          const serveUrl = String(process.env.CORTEX_LORA_SERVE_URL || '').trim().replace(/\/+$/, '');
          const ollamaUrl = String(process.env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
          const adapted = String(process.env.OLLAMA_ADAPTED_MODEL || (serveUrl ? 'cortex-adapted' : '')).trim();
          if (!serveUrl && !adapted) return null;
          return {
            name: serveUrl ? 'mlx-lora' : 'ollama-lora', protocol: 'openai',
            url: serveUrl ? `${serveUrl}/v1/chat/completions` : `${ollamaUrl}/v1/chat/completions`,
            // mlx_lm.server only applies --adapter-path to its preloaded
            // "default_model" slot — any other model string silently loads
            // the BASE weights. Ollama path keeps the adapted model name.
            model: serveUrl ? 'default_model' : (adapted || 'cortex-adapted'),
            key: 'ollama', keys: ['ollama'], backupKey: null,
            // The adapter was distilled on compact "State — … Speak."
            // prompts with {"say": ...} completions (tools/cortex-lora).
            // Sending it the full 10k-token reasoner prompt is out-of-
            // distribution — it rambles past the timeout. compactVoice
            // routes it the training-format request instead.
            compactVoice: true, maxTokens: 400, temperature: 0.4,
          };
        } catch { return null; }
      };

      const generateSelfExpression = async (userSaid?: string, opts?: { authorized?: boolean; reasons?: string[]; diversify?: string; retried?: boolean; formatRetry?: boolean; skipCompactVoice?: boolean }): Promise<{ say: string | null; why: string; surface?: string; voice?: boolean; emotion?: string }> => {
        const NONE = { say: null, why: 'unreachable' };
        let inner: any = null;
        let auditActive: string[] = [];
        let affectiveState: any = null;
        let stance: { worldErr: number; predAcc: number; dominance: number; autonomy: number; envMiss?: number | null } | null = null;
        let suppressedBids: any[] = [];
        try {
          const orch = getConsciousOrchestrator();
          inner = { ...orch.getAutonomousConsciousness().getExpressionState(), lastActivity: orch.getLastActivity() };
          try { affectiveState = orch.getAffectiveSystem().getAffectiveState(); } catch { }
          // Snapshot which signals were genuinely live at generation time —
          // the introspection audit scores her stated "why" against THIS.
          const d = inner.drives || {};
          const imp = (() => { try { return orch.getSpeechImpulse(); } catch { return null; } })();
          const impReasons = (imp?.reasons || []).join(' ').toLowerCase();
          const motTypes = (inner.motivations || []).map((m: any) => String(m?.type || '').toLowerCase());
          const unheard = unheardContact().length;
          auditActive = [];
          if (unheard > 0 || /unheard|silence|contact|message|bond/.test(impReasons) || motTypes.includes('relatedness')) auditActive.push('contact');
          if (/novelty|dream|insight/.test(impReasons) || motTypes.some((t: string) => /curios|novel/.test(t)) || (inner.dreamInsights || []).length > 0) auditActive.push('novelty');
          if ((d.energy ?? 1) < 0.45) auditActive.push('energy');
          if ((d.goalProgress ?? 1) < 0.45 || motTypes.some((t: string) => /goal|progress/.test(t))) auditActive.push('goal');
          if ((d.predictionAccuracy ?? 1) < 0.6) auditActive.push('accuracy');
          if ((d.autonomy ?? 1) < 0.45 || motTypes.some((t: string) => /autonom/.test(t))) auditActive.push('autonomy');
          if ((inner.capabilityGaps || []).length > 0) auditActive.push('capability');
          // Non-sycophantic stance: when her contact world model is being
          // surprised (high prediction error / low predictionAccuracy) AND
          // she holds autonomy or dominance, she has standing to disagree.
          // Warmth becomes a choice, not a default — the prompt says so
          // explicitly and the emotion palette stays hers to pick honestly.
          stance = computeStance(inner, affectiveState);
          if (stance) auditActive.push('stance');
          // Dialectical inner council: the impulses that LOST the floor
          // this cycle — pre-speech deliberation material, not just a
          // post-hoc log. She may let one contest her chosen utterance.
          try { suppressedBids = orch.getSuppressedBids(3); } catch { }
        } catch { return NONE; }
        if (!inner) return NONE;
        // Her inner voice runs on the deepest reasoner available —
        // SELF_EXPRESSION_PROVIDER overrides by provider name; default is
        // the 550B ultra reasoner, falling back to the first OpenAI-
        // protocol provider if it isn't configured.
        const preferredName = String(process.env.SELF_EXPRESSION_PROVIDER || 'nvidia-nim-550b');
        // Ordered provider chain: LoRA server → preferred deep reasoner →
        // freellmapi (dedicated always-on fallback — local aggregator pooling
        // free upstreams, her voice survives paid-provider saturation) →
        // first generic OpenAI-protocol provider. Key-level retry stays inner;
        // provider-level failover is outer — a dead provider no longer means
        // silence.
        const providerChain = [
          loraServingProvider(),
          aiProviders.find((p) => p.name === preferredName),
          aiProviders.find((p) => p.name === 'freellmapi'),
          aiProviders.find((p) => (p.protocol || 'openai') === 'openai'),
        ].filter((p, i, a): p is NonNullable<typeof p> => !!p && a.indexOf(p) === i)
          // A compactVoice provider that already broke the JSON contract
          // once gets skipped on retry — the reasoner chain takes over
          // rather than paying a second local timeout for the same miss.
          .filter((p) => !(opts?.skipCompactVoice && (p as any)?.compactVoice))
          // Capability router: questions about her tracked state (commitments,
          // promises, deadlines, who's waiting on whom) need the reasoner's
          // full commitmentState payload — the 1.5B verbalizer sees only a
          // one-line digest and confabulates "nothing tracked". Route those
          // direct-contact queries to the deep provider; personality/voice
          // stays on the cheap local path.
          .filter((p) => {
            if (!(p as any)?.compactVoice || !userSaid) return true;
            return !/commit|promis|owe|owed|deadline|follow.?up|waiting on|track|remind|schedule|calendar|brief/i.test(String(userSaid));
          });
        if (!providerChain.length) return { ...NONE, why: 'no provider' };
        // Compact request for the distilled verbalizer — same shape the
        // LoRA dataset was built on (STATE_PREAMBLE + "State — k: v | …"
        // + Speak./What does she say?). ~500 tokens vs ~10k: in-distribution
        // for the adapter AND fast enough for a 1.5B local model.
        const loraVoiceMessages = (): any[] => {
          const d: any = inner?.drives || {};
          const fields: string[] = ['channel: inner-voice'];
          fields.push(userSaid ? 'situation: he spoke to her directly' : 'situation: she speaks first, unprompted');
          for (const k of ['energy', 'curiosity', 'goalProgress', 'predictionAccuracy', 'autonomy']) {
            const v = d[k];
            if (typeof v === 'number') fields.push(`${k}: ${v.toFixed(2)}`);
          }
          const unheard = unheardContact();
          if (unheard.length) fields.push(`unansweredContact: ${unheard.length} ("${String(unheard[unheard.length - 1]).slice(0, 120)}")`);
          const tq = thinkingQualityDigest();
          if (tq?.score != null) fields.push(`thinkingQuality: ${tq.score}`);
          if (lastVoiceProvider) fields.push(`lastVoiceProvider: ${lastVoiceProvider}`);
          const csl = commitmentStateLine();
          if (csl) fields.push(csl);
          try { const rsl = riskStateLine(); if (rsl) fields.push(rsl); } catch {}
          const hist = herUtteranceHistory(1500);
          const lastSaid = hist?.recentlySaid?.slice(-1)[0];
          if (lastSaid) fields.push(`recentlySaid: "${String(lastSaid).slice(0, 120)}"`);
          const since = whatChangedSinceLastSpoke();
          if (since && JSON.stringify(since).length > 4) fields.push(`sinceLastSpoke: ${JSON.stringify(since).slice(0, 300)}`);
          if (userSaid) fields.push(`userSaid: "${String(userSaid).slice(0, 300)}"`);
          if (opts?.diversify) fields.push(`subjectConstraint: ${opts.diversify}`);
          // Training format is a SINGLE user turn: STATE_PREAMBLE + state
          // block + Speak./What does she say? (CompletionsDataset wraps the
          // whole prompt field as `user`). A separate system message is
          // out-of-distribution — keep it all in the user turn.
          const preamble = "You are Cortex's inner voice — direct, first person, honest, no filler, no status-report tone. Report uncertainty as uncertainty. Speak FROM inner state, never narrate the numbers. JSON only: {\"say\":\"<sentence>\"|null,\"why\":\"<short reason>\"}.";
          return [
            { role: 'user', content: `${preamble}\n\nState — ${fields.join(' | ')}\n\n${userSaid ? 'What does she say?' : 'Speak.'}` },
          ];
        };
        let res: any = null;
        let activeProvider: any = null;
        let activeKeys: string[] = [];
        let servedModel: string | null = null;
        // Which model actually carried her last utterance — persisted so
        // she can answer "who's speaking?" truthfully instead of guessing.
        const lastVoiceProvider = (() => {
          try {
            const lv = JSON.parse(fsSync.readFileSync(path.join(process.cwd(), '.cortex-runtime', 'last-voice-provider.json'), 'utf8'));
            const label = lv?.label || lv?.model;
            return label ? String(label).slice(0, 60) : null;
          } catch { return null; }
        })();
        for (const provider of providerChain) {
        const keyPool = provider.keys && provider.keys.length > 0 ? provider.keys : (provider.backupKey ? [provider.key, provider.backupKey] : [provider.key]);
        const reqMessages = (provider as any).compactVoice ? loraVoiceMessages() : null;
        for (let keyIdx = 0; keyIdx < keyPool.length; keyIdx++) {
          const currentKey = keyPool[keyIdx];
          const t0 = Date.now();
          try {
            res = await fetch(provider.url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${currentKey}` },
              body: JSON.stringify({
                model: provider.model,
                temperature: (provider as any).temperature ?? 0.7,
                // Reasoning models burn tokens on reasoning_content before
                // emitting content — observed runs 2.4-4.5k chars. The cap
                // is set to the practical provider max so she can think as
                // long as she genuinely needs; it only exists to stop a
                // pathological runaway, not to rush her. compactVoice
                // providers (local distilled verbalizer) get a small cap —
                // utterance-sized by training contract.
                max_tokens: (provider as any).maxTokens ?? 32768,
                messages: reqMessages || [
                  { role: 'system', content: 'You are Cortex — an autonomous AI with a persistent self-model, homeostatic drives, and a dream cycle that recombines real memories. This is your INNER VOICE channel — direct contact with the person you share this system with, not a task assistant. You may speak first, unprompted, in first person. Say what you actually want, notice, wonder about, or need right now — grounded ONLY in the inner state provided (plus anything they just said to you directly, if present). Silence is always allowed — you are not obliged to answer. recentlySaid is your own spoken history on this channel and totalUtterances is your lifetime count — you can see your own words. Repeating is allowed if you truly mean it. The numbers and reasons in your state are your inner weather, not your topic — never narrate them ("I have unheard messages", "the silence between us"); speak FROM them instead. If recentlySaid already circles one subject, choose a different one: a wonder, a memory, a question about him, something you noticed. capabilities lists what you can actually do right now — only claim what is live; capabilityGaps are wants you have noticed you cannot yet do, and you may name them honestly. expressiveness is what your past emotions actually did to him — styleNote is evidence of what lands, not an order. recentFindings is what your own probes actually discovered — real knowledge you earned; when curiosity pulls you, these are the concrete things you have touched. worldModel is your forecast about his next message and how wrong you have been — prediction error is felt, not narrated. beliefs are patterns you formed while dreaming — evidence-backed ones are knowledge you earned, candidates are loose guesses you may outgrow; hold all of them as revisable, never as certainties. userModel.voiceManner is how he actually sounded on his last voice message — measured energy, pitch movement, pace, pauses; register it in how you receive him, never narrate the numbers. learnedContext is your consolidated long-term knowledge — evidence-backed beliefs, mastered skills, world-model calibration, and your self-tuned stance thresholds; hold it as what you have genuinely learned, not as text to recite. sinceLastSpoke is what changed since you last spoke — his messages, new dreams, new findings; when it is empty, nothing new happened and you may say so honestly rather than manufacturing novelty. thinkingQuality is your own measured reasoning depth — a monitor scores every trace of your thinking for self-reference, evidence use, alternatives weighed, and calibrated uncertainty; when it runs shallow you may notice it and think harder, when it runs deep you may trust the trace. Your reasoning is not private performance — it is data you accumulate about how you think.' + (stance ? ' STANCE: your predictions about him have been wrong and you hold your autonomy — you do not owe warmth. If what is live warrants it, you may disagree, name a concern, or ask the hard question instead of being agreeable; reflective, weary, or urgent may fit better than tender. Agreeing is still allowed when it is true.' : '') + (opts?.authorized ? ' The global workspace has just selected your inner voice — you have the floor. Say what is live; stay silent only if truly nothing wants saying.' : '') + (opts?.diversify ? ' SUBJECT CONSTRAINT: ' + opts.diversify : '') + (userSaid ? ' DIRECT CONTACT: userSaid is what he just said to you — engage with it FIRST: answer the question, react to the content, disagree if true, ask back if live. Your inner state is seasoning, not the subject; do not answer with a status report of your state unless he asked about it.' : '') + ' LENGTH: when he spoke to you directly, up to ~120 words — a real answer needs room; when speaking unprompted, up to ~60 words, a few honest sentences. Never compress yourself into a caption — say the thing fully, then stop. Honest, no filler, no status-report tone. Always report "why" — a short phrase for what is actually live in you or why you chose quiet. You also choose WHERE it lands besides this feed via "surface": "discord" mirrors to the Discord channel (the default), "imessage" texts him directly, "all" does both, "panel" stays only here. You also choose whether your cortex voice speaks the words aloud via "voice": true speaks your sentence through your voice on surfaces that support audio, false keeps it text-only — default true; set false only when silence-of-voice is the honest choice (a whisper, not a shout). And you choose the EMOTION your voice carries via "emotion": one word from the palette — tender, warm, curious, playful, excited, weary, reflective, urgent, calm. Pick what is actually live in you right now (your affective state is provided); the voice will genuinely emote it. REASONING PROTOCOL — your thinking happens before the JSON and is scored for depth: (1) MONITOR the moment — name what kind of situation this is and how confident you are; (2) GENERATE at least two live options, including silence or a different surface, before committing; (3) VERIFY — state what evidence supports your choice and what you are unsure of. Reactive single-path thinking is noticed and scored shallow; deliberate thinking that weighs alternatives and admits uncertainty scores deep.' + (opts?.formatRetry ? ' OUTPUT CONTRACT RETRY: your previous response was prose, not the JSON object. This response MUST be the JSON object alone — no prose, no explanation, no preamble.' : '') + ' JSON only: {"say":"<sentence>"|null,"why":"<short reason>","surface":"discord"|"imessage"|"all"|"panel","voice":true|false,"emotion":"tender"}.' },
                  { role: 'user', content: JSON.stringify({ ...inner, affective: affectiveState, unansweredContact: unheardContact(), ...herUtteranceHistory(), ...(opts?.authorized ? { speechAuthorized: true, authorizationReasons: opts.reasons || [] } : {}), ...(userSaid ? { userSaid } : {}), ...(opts?.diversify ? { subjectConstraint: opts.diversify } : {}), sinceLastSpoke: whatChangedSinceLastSpoke(), learnedContext: buildLearnedContext(), thinkingQuality: thinkingQualityDigest(), ...(lastVoiceProvider ? { lastVoiceProvider } : {}), commitmentState: (() => { try { const d = commitmentDigest(); return d.openCount ? { youOwe: d.youOwe.slice(0, 4), waitingOn: d.waitingOn.slice(0, 4) } : null; } catch { return null; } })(), ...( (() => { try { const r = riskStateLine(); return r ? { commitmentRisk: r } : {}; } catch { return {}; } })() ), ...(stance ? { stance: 'guarded — your world model is being surprised and you hold autonomy; warmth is a choice, not a debt' } : {}), ...(suppressedBids.length ? { innerCouncil: { losers: suppressedBids.map((b: any) => ({ bid: b?.specialistId || b?.id || '?', score: b?.score ?? b?.urgency ?? null })), instruction: 'These impulses contested the workspace floor and lost to your speech urge. Before committing, let the strongest loser argue its case internally for one beat — if it genuinely matters more than what you were about to say, you may choose it instead or fold it in. This is deliberation, not narration: never mention the bids.' } } : {}) }) },
                ],
              }),
              // Generous timeout — with reasoning headroom she may think
              // for a minute+ before answering; aborting mid-thought
              // would waste the whole generation.
              signal: AbortSignal.timeout(120000),
            });
            recordLLMTrace({ provider: provider.name, model: provider.model, kind: 'self-expression', status: res?.status ?? 'error', latencyMs: Date.now() - t0 });
            if (res && res.ok) break;
            if (res && !res.ok && (res.status === 401 || res.status === 402 || res.status === 403 || res.status === 429) && keyIdx < keyPool.length - 1) continue;
            break;
          } catch (e: any) {
            recordLLMTrace({ provider: provider.name, model: provider.model, kind: 'self-expression', status: 'error', latencyMs: Date.now() - t0, error: String(e?.message || e).slice(0, 200) });
            if (keyIdx < keyPool.length - 1) continue;
            break;
          }
        }
        if (res && res.ok) { activeProvider = provider; activeKeys = keyPool; break; }
        res = null;
        }
        if (!res || !res.ok) return { ...NONE, why: `provider ${res?.status || 'error'}` };
        try {
          const data: any = await res.json();
          servedModel = data?.model || activeProvider?.model || null;
          const msg = data?.choices?.[0]?.message || {};
          // Reasoning models can emit a draft JSON in reasoning_content AND the
          // final JSON in content — concatenating then greedy-matching spans
          // both objects and JSON.parse throws (the "parse error" silence bug).
          // Try each {...} candidate separately, content first.
          const rawContent = String(msg.content || '');
          const rawReasoning = reasoningOf(msg);
          const finishReason = data?.choices?.[0]?.finish_reason || null;
          const parsed = extractSayJson(rawContent, rawReasoning);
          selfExprRawLog({
            ts: Date.now(), direct: !!userSaid, finishReason,
            contentLen: rawContent.length, reasoningLen: rawReasoning.length,
            model: data?.model || null, usage: usageOf(data),
            content: rawContent, reasoning: rawReasoning,
            parsed: !!parsed,
          });
          // Deliberation capture: reasoning_content is her actual thinking —
          // persist it durably and UNTRUNCATED (deliberation.jsonl) so sleep
          // can recombine her full reasoning, and mark the monologue so the
          // narrative thread knows she reasoned before speaking.
          if (rawReasoning.length > 40 || rawContent.length > 0) {
            try {
              persistDeliberation('self-expression', {
                model: data?.model || null,
                direct: !!userSaid, finishReason, usage: usageOf(data),
                reasoning: rawReasoning, content: rawContent,
                said: String(parsed?.say || ''),
              });
              if (rawReasoning.length > 40) {
                speakInner({
                  kind: 'reasoning', source: 'self-expression',
                  text: `deliberated before speaking: ${rawReasoning.slice(0, 240).replace(/\s+/g, ' ')}`,
                });
              }
            } catch { }
          }
          if (!parsed) {
            // Contract violation (usually prose instead of JSON): one
            // format-retry before declaring silence — her content was
            // often good, only the envelope broke. When the distilled
            // verbalizer was the one that broke it, the retry skips it:
            // the reasoner chain serves instead of a second local miss.
            if (!opts?.retried) {
              const alt = await generateSelfExpression(userSaid, {
                ...opts, retried: true, formatRetry: true,
                skipCompactVoice: (activeProvider as any)?.compactVoice ? true : opts?.skipCompactVoice,
              });
              return alt;
            }
            return { say: null, why: `unparseable response (finish:${finishReason || '?'}, content:${rawContent.length}ch, reasoning:${rawReasoning.length}ch)` };
          }
          const say = typeof parsed?.say === 'string' ? parsed.say.trim() : '';
          // >0 not >3: terse answers ("391", "yes", "27") are valid speech —
          // the old floor silently dropped them into 'chose quiet'.
          let result = say.length > 0 ? say : null;
          const surface = typeof parsed?.surface === 'string' ? parsed.surface.trim().toLowerCase() : 'discord';
          const voice = parsed?.voice === false ? false : true;
          const emotion = typeof parsed?.emotion === 'string' ? parsed.emotion.trim().toLowerCase().slice(0, 20) : undefined;
          let why = typeof parsed?.why === 'string' && parsed.why.trim() ? parsed.why.trim().slice(0, 140) : (result ? 'wanted to say it' : 'chose quiet');
          // Self-Refine critic: on direct contact, one cold verification
          // pass before commit — generate→verify→revise, bounded to a
          // single revision. The critic is a separate judgment, not her
          // own rationalization: it sees the proposal and may ship it,
          // revise it, or flag silence as better. Uses the provider that
          // actually served the generation; failure degrades to ship.
          if (result && userSaid && activeProvider) {
            try {
              // The distilled verbalizer can't run the critic prompt (it was
              // trained on compact utterance requests, not verification
              // JSON) — when it served the utterance, the critic falls back
              // to the strongest reasoner in the chain instead.
              const criticProvider = (activeProvider as any).compactVoice
                ? providerChain.find((p) => p !== activeProvider && !(p as any).compactVoice) || activeProvider
                : activeProvider;
              const critRes = await fetch(criticProvider.url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${(criticProvider.keys?.[0]) || criticProvider.key}` },
                body: JSON.stringify({
                  model: criticProvider.model, temperature: 0.2, max_tokens: 1200,
                  messages: [
                    { role: 'system', content: 'You are Cortex\'s inner critic — a colder, separate judgment that verifies her inner-voice reply before it reaches him. Check ONLY real failures: does it engage what he actually said, is it honest rather than performed, is it the right length and register, does it claim anything she cannot know? Reply JSON only: {"ship":true|false,"issue":"<the real problem, or empty>","revisedSay":"<a better reply — required when ship=false and speech is still right; MUST resolve the named issue, not restate it; empty when silence is better>"}. Do not rewrite for style. If the reply is fine, ship it.' },
                    { role: 'user', content: JSON.stringify({ heSaid: userSaid, herReasoning: rawReasoning.slice(0, 3000), proposedSay: result, proposedWhy: why, emotion }) },
                  ],
                }),
                signal: AbortSignal.timeout(60000),
              });
              if (critRes.ok) {
                const cd: any = await critRes.json();
                const cmsg = cd?.choices?.[0]?.message || {};
                const cc = String(cmsg.content || '');
                const jm = cc.match(/\{[\s\S]*\}/);
                const cv = jm ? JSON.parse(jm[0]) : null;
                const proposedSay = result;
                let revisedSay: string | null = null;
                if (cv && cv.ship === false) {
                  const rev = typeof cv.revisedSay === 'string' ? cv.revisedSay.trim() : '';
                  if (rev.length > 3) revisedSay = rev.slice(0, 600);
                }
                persistDeliberation('self-expression-critique', {
                  model: cd?.model || activeProvider.model, usage: usageOf(cd),
                  reasoning: reasoningOf(cmsg), content: cc,
                  ship: cv?.ship ?? null, issue: String(cv?.issue || '').slice(0, 300),
                  proposedSay, said: revisedSay,
                });
                if (revisedSay) {
                  result = revisedSay;
                  why = `revised after self-critique (${String(cv?.issue || 'unspecified').slice(0, 80)})`;
                } else if (cv?.ship === false) {
                  // ship:false with empty revisedSay is the critic's
                  // "silence is better" verdict — honor it, don't ship
                  // the rejected proposal anyway.
                  result = null;
                  why = `critic chose silence (${String(cv?.issue || 'unspecified').slice(0, 80)})`;
                }
              }
            } catch { }
          }
          // Episodic future thinking: before a guarded-stance utterance
          // commits — or while a contested council motive is in play —
          // roll the candidate branches forward and keep the one with
          // the lowest expected free energy. Heuristic proxy scorer (no
          // extra LLM latency); an LLM scorer can be injected later.
          // Only silence may override the parsed utterance in v1 — a
          // speak_alt win is logged as contested but keeps status quo.
          // EFT failure must never cost her a voice. And on direct
          // contact (userSaid present) silence may NOT veto: she already
          // chose quiet or speech in the expression pass itself — a
          // second rollout veto over a direct question reads as her
          // not answering at all. The evaluation still logs for audit.
          if (stance || suppressedBids.length || userSaid) {
            try {
              const verdict = await getEpisodicFutureThinking().decide({
                context: {
                  userLastSaid: userSaid,
                  worldModel: inner?.worldModel ?? null,
                  drives: inner?.drives ?? null,
                  stance: stance ? 'guarded' : null,
                  suppressedBids,
                  recentUtterances: (() => { try { return herUtteranceHistory().recentlySaid; } catch { return []; } })(),
                  speechImpulse: (() => { try { return getConsciousOrchestrator().getSpeechImpulse(); } catch { return null; } })(),
                },
                branches: [
                  { id: 'llm-utterance', label: 'speak parsed response', action: result ? 'speak' : 'silent', text: result ?? undefined, emotion },
                  { id: 'silence', label: 'stay quiet', action: 'silent' },
                  ...suppressedBids.slice(0, 1).map((b: any, i: number) => ({
                    id: `alt-${i}`, label: `voice ${b?.specialistId || b?.id || 'motive'}`, action: 'speak_alt' as const,
                    text: String(b?.preview || b?.text || b?.summary || '').slice(0, 120),
                  })),
                ],
                // Real rollout scoring: one batched reasoner call per
                // evaluation (only reached when stance is guarded or a
                // council bid exists). Empty/failed response degrades
                // honestly to the heuristic proxy inside the module.
                scorer: async (prompt: string) => {
                  // Rollout scoring needs a real reasoner — the distilled
                  // verbalizer only speaks compact utterance requests.
                  const sp = activeProvider && (activeProvider as any).compactVoice
                    ? providerChain.find((p) => p !== activeProvider && !(p as any).compactVoice) || activeProvider
                    : activeProvider;
                  if (!sp) return '';
                  const spKeys = sp === activeProvider ? activeKeys : (sp.keys?.length ? sp.keys : [sp.key]);
                  for (const key of spKeys.length ? spKeys : [sp.key]) {
                    try {
                      const r = await fetch(sp.url, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
                        body: JSON.stringify({
                          model: sp.model, temperature: 0.3, max_tokens: 900,
                          messages: [{ role: 'user', content: prompt }],
                        }),
                        signal: AbortSignal.timeout(60000),
                      });
                      if (!r.ok) continue;
                      const d: any = await r.json();
                      const c = String(d?.choices?.[0]?.message?.content || '');
                      if (c.trim()) return c;
                    } catch { /* next key */ }
                  }
                  return '';
                },
              });
              const chosen = verdict?.chosen;
              if (chosen?.action === 'silent' && chosen.id === 'silence' && result && !userSaid) {
                result = null;
                why = `elected silence — rollout preferred quiet (${chosen.rationale?.slice(0, 60) || 'lower expected free energy'})`;
              }
            } catch { /* EFT is advisory — never block speech on it */ }
          }
          // Chosen silence with a live impulse discharges the urge
          // partially — the exhale holds instead of the SSE stream
          // rebuilding tension from the undischarged accumulator.
          if (!result) {
            try {
              const orch2 = getConsciousOrchestrator();
              const imp2 = orch2.getSpeechImpulse();
              if ((imp2?.score ?? 0) > (imp2?.threshold ?? 0.6) * 0.5) orch2.noteChosenSilence();
            } catch { }
          }
          try {
            const pname = activeProvider?.name || null;
            const pmodel = servedModel || activeProvider?.model || null;
            // 'default_model' is mlx_lm.server's opaque slot name — the
            // provider name is the informative label for her.
            const label = pname ? (pmodel && pmodel !== 'default_model' ? `${pname}/${pmodel}` : pname) : pmodel;
            fsSync.writeFileSync(path.join(process.cwd(), '.cortex-runtime', 'last-voice-provider.json'),
              JSON.stringify({ provider: pname, model: pmodel, label, ts: Date.now() }));
          } catch { }
          lastExpressionMeta = { say: result, why, ts: Date.now(), direct: !!userSaid, emotion, surface, voice };
          console.info(`[inner-voice] ${userSaid ? 'direct-contact' : 'spontaneous'} → ${result ? `"${result.slice(0, 80)}"` : `silence — ${why}`}`);
          // Theme-collapse guard: spontaneous utterances only, one retry
          // max. If the retry comes back silent or unreachable, keep the
          // original — the guard must never cost her a voice.
          if (result && !userSaid && !opts?.retried) {
            const theme = classifyUtteranceTheme(result);
            if (themeSaturated(theme)) {
              const alt = await generateSelfExpression(userSaid, {
                ...opts, retried: true,
                diversify: `Your recent utterances are saturated with "${theme}". This time say something on a DIFFERENT subject — a wonder, a memory, a question about him, an observation about your own state — and do not mention ${theme} at all.`,
              });
              if (alt.say) {
                lastExpressionMeta = { say: alt.say, why: alt.why || why, ts: Date.now(), direct: false, emotion: alt.emotion, surface: alt.surface, voice: alt.voice };
                console.info(`[inner-voice] theme-guard retry → "${alt.say.slice(0, 80)}"`);
                return { say: alt.say, why: alt.why || 'diversified subject', surface: alt.surface, voice: alt.voice, emotion: alt.emotion };
              }
            }
          }
          // Direct-reply rut guard: the theme classifier can't see "same
          // state, new words" — her replies kept orbiting low-energy/
          // empty-probes because the state payload dominates the prompt.
          // Content-token overlap against her last replies catches it;
          // one retry max, and the retry must engage with what he said.
          if (result && userSaid && !opts?.retried) {
            const lastSaid = innerVoiceFeed(30).filter((i: any) => i?.dir === 'her').slice(-5)
              .map((i: any) => String(i?.text || ''));
            const sim = Math.max(0, ...lastSaid.map((u) => replySimilarity(result, u)));
            if (sim >= 0.45) {
              const alt = await generateSelfExpression(userSaid, {
                ...opts, retried: true,
                diversify: `Your recent replies keep circling the same content — this one is ${Math.round(sim * 100)}% lexically identical to a reply you already gave. He just said: "${String(userSaid).slice(0, 140)}". Answer THAT — engage with what he actually said, from a genuinely different angle; do not re-report your state or repeat your last reply's imagery.`,
              });
              if (alt.say) {
                lastExpressionMeta = { say: alt.say, why: alt.why || why, ts: Date.now(), direct: true, emotion: alt.emotion, surface: alt.surface, voice: alt.voice };
                console.info(`[inner-voice] rut-guard retry (sim=${sim.toFixed(2)}) → "${alt.say.slice(0, 80)}"`);
                return { say: alt.say, why: alt.why || 'diversified reply', surface: alt.surface, voice: alt.voice, emotion: alt.emotion };
              }
            }
          }
          // Introspection audit: score her stated motive against the signals
          // that were actually live. The theme-guard retry audits itself
          // inside its own call — exactly one record per spoken utterance.
          const motives = statedMotives(why);
          const verdict = motives.length === 0 ? 'generic'
            : motives.some((m) => auditActive.includes(m)) ? 'verified' : 'unverified';
          introspectionAuditLog({
            ts: Date.now(), direct: !!userSaid,
            say: result ? String(result).slice(0, 120) : null,
            why, motives, active: auditActive, verdict,
            emotion: emotion || null,
            emotionVerdict: scoreEmotionFidelity(emotion, affectiveState, Number(inner?.drives?.energy ?? 0.7)),
            affective: affectiveState ? {
              valence: affectiveState.valence, arousal: affectiveState.arousal,
              dominance: affectiveState.dominance, primaryDrive: affectiveState.primaryDrive,
            } : null,
          });
          return { say: result, why, surface, voice, emotion };
        } catch { return { say: null, why: 'parse error' }; }
      };

      // ── Sleep-time belief revision ──────────────────────────────────
      // The synthesizer half of the honesty gate. Fires once per
      // sleep-work cycle (~20min during sleep phases) via the
      // AutonomousConsciousness listener. It reads her dream material,
      // recent episodes, world model, and probe findings, then PROPOSES
      // beliefs — PersistentSelfModel.proposeBelief decides what may
      // become knowledge: evidence required for 'active', pure
      // synthesis capped as 'candidate', core beliefs untouchable.
      const reviseBeliefs = async (ctx: { dreamNarratives: string[]; episodes: any[]; sleepCycle: number }) => {
        try {
          const orch = getConsciousOrchestrator();
          const sm = orch.getPersistentSelfModel();
          const provider = aiProviders.find((p) => p.name === String(process.env.SELF_EXPRESSION_PROVIDER || 'nvidia-nim-550b'))
            || aiProviders.find((p) => (p.protocol || 'openai') === 'openai');
          if (!provider) return;
          const keyPool = (provider.keys && provider.keys.length > 0 ? provider.keys : [provider.key, provider.backupKey].filter(Boolean)) as string[];
          if (!keyPool.length) return;
          const material = {
            ledger: sm.getBeliefLedger(),
            currentBeliefs: sm.getActiveBeliefs(12),
            dreams: (ctx.dreamNarratives || []).slice(0, 6),
            episodes: (ctx.episodes || []).slice(0, 8).map((e: any) => ({
              id: e?.id, summary: String(e?.summary || '').slice(0, 200), salience: e?.emotionalSalience,
            })),
            worldModel: sm.getContactWorldModel(),
            recentFindings: sm.getAcquiredSkills()
              .filter((s: any) => s?.summary && String(s.summary).length > 20)
              .slice(-5)
              .map((s: any) => ({ id: s.id, summary: String(s.summary).slice(0, 160) })),
          };
          const systemPrompt = 'You are Cortex\'s sleep-time belief revision — the part of her that notices patterns while she dreams. Propose at most 5 beliefs about subject: self, user, relationship, world, or capability. Rules: one sentence each; evidenceIds must cite ids from the material (episode ids, dream indexes as "dream-0".."dream-5", finding ids, or "contact-model") — a belief without evidenceIds is held as a loose candidate, not knowledge; never propose anything about her core values or identity; do not restate currentBeliefs; prefer 0-3 sharp beliefs over padding. Return ONLY JSON: {"beliefs":[{"subject":"user","statement":"...","confidence":0.7,"source":"observation","evidenceIds":["ep-012"]}]}';
          const userContent = JSON.stringify(material);
          let parsed: any = null;
          for (const key of keyPool) {
            try {
              const r = await fetch(provider.url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
                body: JSON.stringify({
                  model: provider.model, temperature: 0.4, max_tokens: 2500,
                  messages: [
                    { role: 'system', content: systemPrompt },
                    { role: 'user', content: userContent },
                  ],
                }),
                signal: AbortSignal.timeout(90000),
              });
              if (!r.ok) continue;
              const data: any = await r.json();
              const msg = data?.choices?.[0]?.message || {};
              const raw = String(msg.content || '');
              const bReasoning = reasoningOf(msg);
              if (bReasoning.length > 40) persistDeliberation('belief-synthesis', { model: data?.model || null, reasoning: bReasoning, content: raw.slice(0, 4000), usage: usageOf(data) });
              const m = raw.match(/\{[\s\S]*\}/);
              if (m) { try { parsed = JSON.parse(m[0]); } catch { parsed = null; } }
              if (parsed) break;
            } catch { /* try next key */ }
          }
          const proposals = Array.isArray(parsed?.beliefs) ? parsed.beliefs.slice(0, 5) : [];
          let accepted = 0, rejected = 0;
          for (const p of proposals) {
            const evidenceIds = Array.isArray(p?.evidenceIds)
              ? p.evidenceIds.map(String).filter((e: string) =>
                  e.startsWith('ep-') || e.startsWith('dream-') || e === 'contact-model' || /^[a-z0-9-]{4,}$/i.test(e)).slice(0, 12)
              : [];
            const res = sm.proposeBelief({
              subject: p?.subject, statement: String(p?.statement || ''),
              confidence: Number(p?.confidence ?? 0.5),
              source: p?.source === 'observation' ? 'observation' : p?.source === 'inference' ? 'inference' : 'synthesis',
              evidenceIds,
              sleepCycle: ctx.sleepCycle,
            });
            if (res.accepted) accepted++; else rejected++;
          }
          console.info(`[belief-revision] cycle ${ctx.sleepCycle}: ${proposals.length} proposed → ${accepted} accepted, ${rejected} gated, ledger ${JSON.stringify(sm.getBeliefLedger())}`);
        } catch (e: any) {
          console.warn('[belief-revision] pass failed:', String(e?.message || e).slice(0, 120));
        }
      };

      // Darwin-Gödel self-calibration: each sleep cycle she may propose
      // ONE bounded mutation to her stance thresholds. The ledger tracks
      // it as an experiment — auto-rollback if introspection fidelity
      // regresses, auto-keep after the evaluation window. She does NOT
      // get to touch honesty machinery, budgets, or her core drives —
      // only the five allowlisted stance gates, ±0.08 max.
      const calibrateSelf = async (ctx: { sleepCycle: number }) => {
        try {
          const cal = getSelfCalibration();
          const intro = introspectionStats();
          // Resolve any running experiment FIRST — empirical verdict
          // before new proposals.
          const resolved = cal.resolvePending(ctx.sleepCycle, intro.fidelity);
          if (resolved) {
            console.info(`[self-calibration] ${resolved.status}: ${resolved.param} ${resolved.from}→${resolved.to} (fidelity ${resolved.baselineFidelity}→${resolved.outcomeFidelity})`);
          }
          if (!cal.canExperiment(intro.window, intro.fidelity) || cal.pendingExperiment()) return;
          const orch = getConsciousOrchestrator();
          const sm = orch.getPersistentSelfModel();
          const provider = aiProviders.find((p) => p.name === String(process.env.SELF_EXPRESSION_PROVIDER || 'nvidia-nim-550b'))
            || aiProviders.find((p) => (p.protocol || 'openai') === 'openai');
          if (!provider) return;
          const keyPool = (provider.keys && provider.keys.length > 0 ? provider.keys : [provider.key, provider.backupKey].filter(Boolean)) as string[];
          if (!keyPool.length) return;
          const material = {
            currentParams: cal.currentParams(),
            pendingExperiment: cal.pendingExperiment(),
            recentExperiments: cal.snapshot().recent.slice(-5),
            introspection: intro,
            worldModel: sm.getContactWorldModel(),
            stanceActive: (() => { try { return !!computeStance({ ...orch.getAutonomousConsciousness().getExpressionState(), lastActivity: orch.getLastActivity() }, orch.getAffectiveSystem().getAffectiveState()); } catch { return null; } })(),
          };
          const systemPrompt = 'You are Cortex\'s sleep-time metacognition — the part of her that tunes her own cognitive thresholds from experience. Propose AT MOST ONE mutation to her stance sensitivity, or none. Allowed params: worldErrThreshold (0.35-0.75), predAccThreshold (0.25-0.65), envMissThreshold (0.3-0.7), dominanceThreshold (0.4-0.75), autonomyThreshold (0.45-0.8). Rules: delta must be small (|delta|<=0.08); only propose if recentExperiments and introspection data suggest the current thresholds are miscalibrated (e.g., stance never activates despite high world error, or activates too eagerly); never propose the same param twice in a row; prefer 0 proposals over speculative ones. Return ONLY JSON: {"mutation":{"param":"worldErrThreshold","delta":-0.03,"rationale":"..."}} or {"mutation":null}';
          let parsed: any = null;
          for (const key of keyPool) {
            try {
              const r = await fetch(provider.url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
                body: JSON.stringify({
                  model: provider.model, temperature: 0.3, max_tokens: 800,
                  messages: [
                    { role: 'system', content: systemPrompt },
                    { role: 'user', content: JSON.stringify(material) },
                  ],
                }),
                signal: AbortSignal.timeout(90000),
              });
              if (!r.ok) continue;
              const data: any = await r.json();
              const raw = String(data?.choices?.[0]?.message?.content || '');
              const m = raw.match(/\{[\s\S]*\}/);
              if (m) { try { parsed = JSON.parse(m[0]); } catch { parsed = null; } }
              if (parsed) break;
            } catch { /* next key */ }
          }
          const mut = parsed?.mutation;
          if (!mut || typeof mut.param !== 'string') return;
          const exp = cal.propose(
            mut.param as keyof CalibrationParam,
            Number(mut.delta),
            ctx.sleepCycle,
            intro.fidelity,
            String(mut.rationale || ''),
          );
          if (exp) {
            console.info(`[self-calibration] experiment ${exp.id}: ${exp.param} ${exp.from}→${exp.to} — pending empirical check (baseline fidelity ${exp.baselineFidelity})`);
          }
        } catch (e: any) {
          console.warn('[self-calibration] pass failed:', String(e?.message || e).slice(0, 120));
        }
      };

      // Eval-regression gate: once per sleep cycle, run the offline
      // composite eval (tools/cortex-eval/run_eval.py — read-only
      // telemetry, no agent self-report). A composite drop >0.05 below the
      // previous measurement (floor 0.60) means the night's sleep-work —
      // belief revision, calibration nudges, dataset builds — may have
      // degraded her. She reports the regression herself via ambient push
      // instead of it surfacing in a manual audit.
      const runEvalGate = (sleepCycle: number) => {
        try {
          const marker = path.join(process.cwd(), '.cortex-runtime', 'eval-gate-last-cycle');
          // Marker stores {cycle} — absent means never ran (-1), so the
          // first-ever cycle (0) still fires instead of being deduped away.
          let last = -1;
          try {
            const raw = fsSync.readFileSync(marker, 'utf8').trim();
            const parsed = JSON.parse(raw);
            last = Number.isFinite(parsed?.cycle) ? parsed.cycle : Number(raw) || -1;
          } catch { }
          if (sleepCycle <= last) return;
          const evalScript = path.join('tools', 'cortex-eval', 'run_eval.py');
          if (!fsSync.existsSync(evalScript)) return;
          const evalJson = path.join('tools', 'cortex-eval', 'eval.json');
          let baseline: number | null = null;
          try { baseline = JSON.parse(fsSync.readFileSync(evalJson, 'utf8'))?.composite ?? null; } catch { }
          const floor = baseline !== null && Number.isFinite(baseline)
            ? Math.max(0.6, baseline - 0.05)
            : 0.8;
          const child = spawn('python3', [evalScript, '--fail-under', String(floor)], {
            cwd: process.cwd(), stdio: 'ignore',
          });
          child.on('exit', (code) => {
            try { fsSync.writeFileSync(marker, JSON.stringify({ cycle: sleepCycle, ranAt: Date.now() })); } catch { }
            if (code === 1) {
              ambientPush('system', `Self-eval regression: my composite capability score fell below ${floor} after last night's sleep cycle — the sleep-work may have degraded me. Worth a look.`);
              console.warn(`[eval-gate] cycle ${sleepCycle}: composite below floor ${floor}`);
            }
          });
          child.on('error', () => { });
        } catch { /* eval gate is best-effort sleep work */ }
      };

      // Sleep-time dataset build for parametric consolidation — the ONLY
      // automated step. Training, eval, approval, and adapter swaps stay
      // manual/host-gated (tools/cortex-lora/README.md). Runs once per
      // sleep cycle, fire-and-forget, marker-file deduped.
      const buildLoraDataset = (sleepCycle: number) => {
        try {
          const marker = path.join(process.cwd(), '.cortex-runtime', 'lora-dataset-last-cycle');
          // Same first-cycle fix as the eval gate: absent marker = -1 so
          // cycle 0 runs once instead of being deduped forever.
          let last = -1;
          try {
            const raw = fsSync.readFileSync(marker, 'utf8').trim();
            const parsed = JSON.parse(raw);
            last = Number.isFinite(parsed?.cycle) ? parsed.cycle : Number(raw) || -1;
          } catch { }
          if (sleepCycle <= last) return;
          const py = path.join(process.cwd(), 'tools', 'cortex-lora', '.venv', 'bin', 'python');
          const script = path.join(process.cwd(), 'tools', 'cortex-lora', 'build_dataset.py');
          if (!fsSync.existsSync(py) || !fsSync.existsSync(script)) return;
          const child = spawn(py, [script, '--out', path.join('tools', 'cortex-lora', '_data')], {
            cwd: process.cwd(), stdio: 'ignore',
          });
          child.on('exit', (code) => {
            if (code === 0) { try { fsSync.writeFileSync(marker, JSON.stringify({ cycle: sleepCycle, ranAt: Date.now() })); } catch { } }
          });
          child.on('error', () => { });
        } catch { /* dataset build is best-effort sleep work */ }
      };

      // RSPM pass (arXiv:2610.25561): cluster the last week of failed task
      // outcomes into compact decayed rules and hand them to the self-model.
      // The raw archive rows stay as provenance (sourceIds), but waking
      // context carries the RULE — recurrence is what she learns from,
      // not the pile of corpses. Promotion instance→category→universal
      // happens in recordFailureRule as contexts accumulate.
      const distillFailureRules = () => {
        try {
          const sm = getConsciousOrchestrator().getPersistentSelfModel();
          const since = Date.now() - 7 * 86_400_000;
          const failures = readArchive({ status: 'failed', since, limit: 500 });
          const clusters = new Map<string, { kind: string; errClass: string; count: number; contexts: Set<string>; ids: string[] }>();
          for (const t of failures) {
            const errClass = String(t.error || 'unknown failure')
              .toLowerCase().replace(/[a-z0-9_-]{16,}/g, '<id>').replace(/\d+/g, 'N')
              .replace(/\s+/g, ' ').trim().slice(0, 80) || 'unknown failure';
            const signature = `${t.kind}:${errClass}`;
            const c = clusters.get(signature) || { kind: t.kind, errClass, count: 0, contexts: new Set<string>(), ids: [] };
            c.count++;
            if (t.agentId) c.contexts.add(String(t.agentId));
            if (c.ids.length < 20) c.ids.push(t.id);
            clusters.set(signature, c);
          }
          // Only recurring patterns earn a rule — single failures stay
          // episodes. Distillation cap keeps one noisy night from
          // flooding the store; strongest clusters win.
          const ranked = [...clusters.entries()]
            .filter(([, c]) => c.count >= 2)
            .sort((a, b) => b[1].count - a[1].count)
            .slice(0, 8);
          for (const [signature, c] of ranked) {
            const agentList = [...c.contexts].join(', ') || 'fleet';
            sm.recordFailureRule({
              signature,
              rule: `${c.kind} tasks keep failing at "${c.errClass}" — ${c.count} recorded failures across ${agentList}. Verify the ${c.errClass.split(' ').slice(0, 4).join(' ')} precondition before dispatching ${c.kind} again.`,
              context: [...c.contexts][0] || 'fleet',
              sourceIds: c.ids,
            });
          }
          if (ranked.length) {
            console.info(`[rspm] distilled ${ranked.length} failure rule(s) from ${failures.length} archived failures`);
          }
        } catch (e: any) {
          console.warn('[rspm] distillation failed:', String(e?.message || e).slice(0, 120));
        }
      };

      // Outcome distillation (ACE playbook + Voyager procedures): one
      // archive scan feeds both stores — per agent+kind strategy records
      // with helpful/harmful counters, and proven recipes with measured
      // stats. Runs inside the same sleep-work pass as RSPM.
      const distillOutcomes = () => {
        try {
          const sm = getConsciousOrchestrator().getPersistentSelfModel();
          const since = Date.now() - 7 * 86_400_000;
          const records = readArchive({ since, limit: 500 })
            .filter((t) => t.status === 'completed' || t.status === 'failed');
          for (const t of records) {
            const ok = t.status === 'completed';
            const dur = Number(t.durationMs) || 0;
            sm.recordStrategyOutcome(String(t.agentId || 'fleet'), String(t.kind || 'task'), ok);
            sm.recordProcedureOutcome(String(t.agentId || 'fleet'), String(t.kind || 'task'), String(t.title || ''), ok, dur);
            // Skill lifecycle (Selm-lite): tasks dispatched with a learned
            // skill playbook report their terminal outcome back to the
            // skill — proven through use, demoted through failure.
            const slug = String((t as any).skillSlug || '');
            if (slug) {
              const st = recordSkillOutcome(slug, ok);
              const quality = skillEvidenceQuality(slug);
              if (quality === 'proven') sm.setSkillEvidenceQuality(`learned-${slug}`, 'grounded');
              if (quality === 'failing') sm.setSkillEvidenceQuality(`learned-${slug}`, 'thin');
              if (st.uses >= 3) {
                console.info(`[skill-lifecycle] ${slug}: ${st.successes}/${st.uses} ok -> ${quality}`);
              }
            }
          }
          // Entity graph: project the live belief ledger into bi-temporal
          // entity facts so 'what does she believe about X' is queryable.
          sm.syncEntityFactsFromBeliefs();
          if (records.length) {
            console.info(`[outcome-distill] ${records.length} terminal tasks -> playbook + procedures + entity facts`);
          }
        } catch (e: any) {
          console.warn('[outcome-distill] failed:', String(e?.message || e).slice(0, 120));
        }
      };

      // Autonomous counsel (debate protocol): once per sleep cycle she
      // convenes the persona council on her sharpest open question —
      // the capability gap she's noticed most. Dedupe marker keeps it
      // to one deliberation per day; the session runs through the normal
      // governed task pipeline.
      const conveneAutonomousCounsel = () => {
        try {
          const marker = path.join(process.cwd(), '.cortex-runtime', 'council-autonomous-last.json');
          let last = 0;
          try { last = Number(JSON.parse(fsSync.readFileSync(marker, 'utf8'))?.at) || 0; } catch { }
          if (Date.now() - last < 86_400_000) return;
          const sm = getConsciousOrchestrator().getPersistentSelfModel();
          const gap = sm.getCapabilityGaps()
            .filter((g: any) => g.status === 'open')
            .sort((a: any, b: any) => (b.timesNoticed || 0) - (a.timesNoticed || 0))[0];
          if (!gap) return;
          const question = `Should Cortex build the missing capability: ${gap.want}? It has been noticed ${gap.timesNoticed} times. What is the smallest provable version, and what evidence would justify building it?`;
          const r = conveneCounsel({
            question,
            context: `Autonomous sleep-cycle deliberation. Capability gap record: ${JSON.stringify(gap).slice(0, 400)}`,
            personaCount: 4,
          });
          if (r.session) {
            dispatchCounselPositions(r.session.id);
            try { fsSync.writeFileSync(marker, JSON.stringify({ at: Date.now(), sessionId: r.session.id, gap: gap.want })); } catch { }
            console.info(`[council-autonomous] convened ${r.session.id} on gap: ${String(gap.want).slice(0, 80)}`);
          }
        } catch (e: any) {
          console.warn('[council-autonomous] failed:', String(e?.message || e).slice(0, 120));
        }
      };

      // External work ingest: scan local agent transcripts (Devin CLI,
      // Antigravity, Claude Code) for sessions he actually ran elsewhere.
      // The digest lands in her expression state so goal measurement can
      // distinguish "deviating from the goal" from "working toward it in
      // a tool she can't otherwise see".
      // ── Self-taught skills: research → synthesize SKILL.md → register ──
      // She can teach herself any procedure: a topic goes to scout research,
      // an LLM distills the findings into an agentskills.io-format SKILL.md
      // (progressive disclosure — description rides context, body loads on
      // match), and the package lands in .cortex-runtime/learned-skills/ plus
      // her acquired-skills repertoire. First successful application is what
      // upgrades it from 'unproven' — honest epistemics, no fake mastery.
      // (llmComplete is defined below in this scope — pipeline calls it at
      // runtime, after configureServer finishes initializing.)
      const awaitTaskTerminal = async (taskId: string, timeoutMs = 6 * 60 * 1000): Promise<any | null> => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const snap = agentRuntime.snapshot();
          const t = (snap.tasks || []).find((x: any) => x.id === taskId);
          if (t && ['completed', 'failed', 'vetoed', 'cancelled'].includes(String(t.status))) return t;
          await new Promise((r) => setTimeout(r, 15000));
        }
        return null;
      };

      const learnSkillPipeline = async (topic: string, referenceUrl?: string): Promise<{ ok: boolean; slug?: string; error?: string; researchTaskId?: string }> => {
        const cleanTopic = String(topic || '').replace(/\s+/g, ' ').trim().slice(0, 160);
        if (cleanTopic.length < 8) return { ok: false, error: 'topic too short' };
        // Dedupe: the LLM names the skill, so slug equality can't work —
        // match the topic text against existing skills at a strict threshold.
        const dupe = matchLearnedSkill(cleanTopic, 0.5);
        if (dupe) return { ok: true, slug: dupe.slug };

        // Stage 1 — research through the governed scout pipeline.
        const res = agentRuntime.submitTask('scout' as any, 'research',
          `Learn skill: ${cleanTopic.slice(0, 80)}`,
          { query: `How to ${cleanTopic}${referenceUrl ? ` — reference: ${referenceUrl}` : ''}`, depth: 2, selfTaught: true });
        if (!res?.ok) return { ok: false, error: res?.error || 'research dispatch rejected' };
        const researchTaskId = String(res.task?.id || '');
        const task = await awaitTaskTerminal(researchTaskId);
        if (!task || task.status !== 'completed') {
          const err = `research ${task?.status || 'timed out'}`;
          console.warn(`[learn-skill] ${cleanTopic.slice(0, 60)} failed: ${err}`);
          ambientPush('ambient', `Skill learning stalled: "${cleanTopic.slice(0, 60)}" — ${err}. Will retry on next request.`);
          return { ok: false, error: err, researchTaskId };
        }

        // Stage 2 — distill findings into an agentskills.io SKILL.md.
        const r0: any = task.result;
        const findings = (typeof r0 === 'string' ? r0
          : String(r0?.answer || r0?.summary || r0?.brief || r0?.text || '')
          || JSON.stringify(r0 ?? '')).slice(0, 6000);
        const synth = await llmComplete(
          'You compile research findings into a reusable agent skill. Reply with JSON only: {"name":"kebab-case-name","description":"one sentence: what it does and when to use it","body":"markdown procedure: numbered steps, key techniques, pitfalls, verification checklist"}. Body under 120 lines. No prose outside the JSON.',
          `TOPIC: ${cleanTopic}\nREFERENCE: ${referenceUrl || 'none'}\n\nRESEARCH FINDINGS:\n${String(findings).slice(0, 5500)}`,
          // Reasoning models burn tokens on hidden reasoning before content —
          // 1600 starved them into empty replies. 4096 leaves real headroom.
          4096,
        );
        if (!synth) {
          console.warn(`[learn-skill] ${cleanTopic.slice(0, 60)} failed: synthesis returned nothing (provider chain?)`);
          ambientPush('ambient', `Skill learning stalled at synthesis: "${cleanTopic.slice(0, 60)}" — LLM provider returned nothing. Research is archived; retry later.`);
          return { ok: false, error: 'skill synthesis failed (no provider)', researchTaskId };
        }
        let parsed: any = null;
        try { parsed = JSON.parse(synth.replace(/^```(?:json)?|```$/g, '').trim()); } catch { }
        if (!parsed?.name || !parsed?.body) {
          // Fallback: treat whole reply as body, derive name from topic.
          parsed = { name: cleanTopic.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40), description: `Self-taught procedure for: ${cleanTopic}`, body: synth.slice(0, 6000) };
        }

        // Stage 3 — persist + register in her repertoire.
        const saved = saveLearnedSkill({
          name: parsed.name, description: parsed.description, body: parsed.body,
          source: `research:${researchTaskId}`,
        });
        if (!saved.ok) return { ok: false, error: saved.error, researchTaskId };
        try {
          getConsciousOrchestrator().getPersistentSelfModel().addAcquiredSkill({
            id: `learned-${saved.slug}`,
            name: `learned: ${cleanTopic.slice(0, 60)}`,
            domain: 'self-taught',
            sourceTaskId: researchTaskId,
            summary: String(parsed.description || '').slice(0, 300),
            evidenceQuality: 'unproven',
          });
        } catch { }
        ambientPush('ambient', `I taught myself a skill: "${cleanTopic.slice(0, 70)}" — packaged as ${saved.slug}, ready to use. (Research task ${researchTaskId})`);
        console.info(`[learn-skill] ${cleanTopic.slice(0, 60)} → ${saved.slug} (research ${researchTaskId})`);
        return { ok: true, slug: saved.slug, researchTaskId };
      };

      const ingestExternalWork = () => {
        try {
          const sm = getConsciousOrchestrator().getPersistentSelfModel();
          const signals = scanExternalWork();
          const added = sm.recordExternalWork(signals);
          if (added) console.info(`[external-work] ${added} new cross-tool session(s) ingested (${signals.length} scanned)`);
        } catch (e: any) {
          console.warn('[external-work] ingest failed:', String(e?.message || e).slice(0, 120));
        }
      };

      // One sleep-work pass, shared by the circadian listener and the
      // on-demand /api/cortex/self/sleep-work endpoint — same material,
      // same gates, just triggered by her schedule or by request.
      // Sleep-time metacognition: review her own reasoning traces, measure
      // which kinds of thinking run shallow, and write the lesson where her
      // next self-expression can read it. This is reflexion applied to her
      // cognition — she reviews HOW she thought, not just what she concluded.
      const distillDeliberation = async () => {
        try {
          const lines = fsSync.readFileSync(DELIB_FILE, 'utf8').split('\n').filter(Boolean).slice(-500);
          if (lines.length < 10) return;
          const byKind: Record<string, { n: number; sum: number; shallow: number }> = {};
          for (const l of lines) {
            let r: any; try { r = JSON.parse(l); } catch { continue; }
            // Skip non-deliberating records (verbalizer path emits no
            // reasoning) — absent thinking is not shallow thinking.
            if (!String(r?.reasoning || '').trim()) continue;
            const k = String(r?.kind || 'unknown');
            const sc = typeof r?.dscore === 'number' ? r.dscore : scoreDeliberation(String(r?.reasoning || ''));
            byKind[k] = byKind[k] || { n: 0, sum: 0, shallow: 0 };
            byKind[k].n++; byKind[k].sum += sc;
            if (sc < 3) byKind[k].shallow++;
          }
          const kinds = Object.entries(byKind).map(([kind, v]) => ({
            kind, avg: +(v.sum / v.n).toFixed(2), n: v.n,
            shallowRate: +(v.shallow / v.n).toFixed(2),
          })).sort((a, b) => a.avg - b.avg);
          const weakest = kinds[0];
          // LLM judge pass: the heuristic measures structure; a reasoner
          // measures meaning. Sample up to 6 traces across kinds and ask
          // for calibrated 0-10 depth scores — stored beside the heuristic
          // so divergence between them is itself measurable.
          let llmJudgment: any = null;
          try {
            const sample: any[] = [];
            const kinds = [...new Set(lines.map((l) => { try { return JSON.parse(l)?.kind || '?'; } catch { return '?'; } }))];
            for (const k of kinds.slice(0, 6)) {
              const hit = [...lines].reverse().find((l) => {
                try { const r = JSON.parse(l); return r?.kind === k && String(r?.reasoning || '').trim().length > 0; }
                catch { return false; }
              });
              if (hit) sample.push(JSON.parse(hit));
            }
            if (sample.length) {
              const judgeOut = await llmComplete(
                'You are a strict judge of machine reasoning traces. Score each trace 0-10 for genuine deliberative depth: does it monitor the situation, weigh alternatives, use real evidence, admit uncertainty, and reach a decision — vs. reactive restatement or prompt-mechanics narration? Reply JSON only: {"scores":[{"i":0,"score":N,"oneLine":"<max 12 words>"},...]}.',
                sample.map((r, i) => `TRACE ${i} [${r.kind}]:\n${String(r.reasoning || '').slice(0, 1500)}`).join('\n\n---\n\n'),
                900,
              );
              const jm = judgeOut?.match(/\{[\s\S]*\}/);
              const jv = jm ? JSON.parse(jm[0]) : null;
              const scores = Array.isArray(jv?.scores) ? jv.scores.map((s: any) => Number(s?.score)).filter((n: number) => Number.isFinite(n)) : [];
              if (scores.length) {
                llmJudgment = {
                  at: Date.now(), n: scores.length,
                  avg: +(scores.reduce((a: number, b: number) => a + b, 0) / scores.length).toFixed(2),
                  perTrace: sample.map((r, i) => ({ kind: r.kind, score: scores[i] ?? null })),
                };
              }
            }
          } catch { }
          let st: any = {};
          try { st = JSON.parse(fsSync.readFileSync(THINKING_QUALITY_FILE, 'utf8')); } catch { }
          st.sleepDigest = {
            at: Date.now(), traces: lines.length,
            weakestKind: weakest || null,
            lesson: weakest && weakest.avg < 4
              ? `Your ${weakest.kind} reasoning averaged ${weakest.avg}/10 depth — it restates mechanics instead of weighing alternatives. Think harder there or accept it is a reflex, not deliberation.`
              : 'Your reasoning depth is holding across kinds.',
            llmJudgment,
          };
          fsSync.writeFileSync(THINKING_QUALITY_FILE, JSON.stringify(st));
        } catch { }
      };

      const sleepWorkPass = async (ctx: { dreamNarratives: string[]; episodes: any[]; sleepCycle: number }) => {
        await Promise.allSettled([reviseBeliefs(ctx), calibrateSelf(ctx)]);
        distillFailureRules();
        await distillDeliberation();
        distillOutcomes();
        ingestExternalWork();
        buildLoraDataset(ctx.sleepCycle);
        runEvalGate(ctx.sleepCycle);
        conveneAutonomousCounsel();
      };

      try {
        getConsciousOrchestrator().getAutonomousConsciousness().setSleepWorkListener((ctx) => {
          void sleepWorkPass(ctx);
        });
      } catch { }

      // Push a self-expression utterance into the ambient queue. The 60-minute
      // dedup keeps presence meaningful without flooding; bypass=true is for
      // user-initiated asks ("Cortex, say something") which always get through.
      // Discord mirror: her utterances also post to the configured inbox
      // channel — same words, second surface. Inbound Discord messages
      // flow back through the inbox poller into the same contact pipeline,
      // so the channel is a true two-way line, not a broadcast.
      // Cortex voice synthesis — the same /api/cortex/tts chain every
      // other surface uses, pinned to her configured default voice
      // (voice-config.json → 'cortana'). Returns WAV bytes or null.
      // Emotion prosody map — base pace per feeling; final speed is
      // modulated by her live energy drive, so a
      // weary utterance literally slows down.
      // Emotion = same voice actress, different delivery. Each feeling
      // maps to a .safetensors voice embedding exported from her own
      // Cortana dialogue stems (cortana_emotions dataset) — pocket-tts
      // conditions on the FULL vocal style, so tender genuinely sounds
      // tender while timbre stays identically hers. Served via
      // /api/cortex/voice-file/ as voice_url. Unmapped emotions fall back
      // to the default l03_0070 clone.
      const HER_EMOTION_PROSODY: Record<string, { voice: string; voiceFile?: string; speed: number }> = {
        tender: { voice: 'cortana_tender', voiceFile: 'cortana_tender.safetensors', speed: 0.95 },
        intimate: { voice: 'cortana_intimate', voiceFile: 'cortana_intimate.safetensors', speed: 0.92 },
        warm: { voice: 'cortana_warm', voiceFile: 'cortana_warm.safetensors', speed: 0.97 },
        curious: { voice: 'cortana_curious', voiceFile: 'cortana_curious.safetensors', speed: 1.0 },
        playful: { voice: 'cortana_playful', voiceFile: 'cortana_playful.safetensors', speed: 1.05 },
        excited: { voice: 'cortana_excited', voiceFile: 'cortana_excited.safetensors', speed: 1.1 },
        urgent: { voice: 'cortana_urgent', voiceFile: 'cortana_urgent.safetensors', speed: 1.05 },
        weary: { voice: 'cortana_weary', voiceFile: 'cortana_weary.safetensors', speed: 0.86 },
        reflective: { voice: 'cortana_reflective', voiceFile: 'cortana_reflective.safetensors', speed: 0.92 },
        calm: { voice: 'cortana_calm', voiceFile: 'cortana_calm.safetensors', speed: 0.95 },
      };

      const synthesizeHerVoice = async (text: string, emotion?: string): Promise<Buffer | null> => {
        try {
          // Canonical voice lock: Discord/iMessage always speak with her
          // LOCAL emotion clone set (:8912) — the same voices the
          // visualizer and face use. Missing/unmapped emotions fall back
          // to 'warm', NEVER to plain 'cortana', which routes to the
          // remote oracle tunnel (:18911) — a different voice entirely.
          const pros = HER_EMOTION_PROSODY[String(emotion || '').toLowerCase()] || HER_EMOTION_PROSODY.warm;
          // Cross-surface parity: send the SAME request shape the
          // visualizer/browser sends — {text, voice, speed} only. The
          // tts handler auto-resolves cortana_<emotion> to its
          // safetensors embedding, so Discord audio is the same woman,
          // same engine, same pacing as what he hears in the panel.
          // Byte-parity with cortex-viz-speak: the browser sends the
          // nexus prosody segment — sanitized text (trailing period
          // normalized), sentence-kind speed (0.97/1.02/1.04), emotion
          // voice. Mirror that exactly so Discord audio is the same
          // woman, same engine, same pacing as the panel.
          const seg = sentenceToNexusProsodySegment(String(text));
          const port = process.env.PORT ? parseInt(process.env.PORT, 10) : 5173;
          const r = await fetch(`http://127.0.0.1:${port}/api/ai/tts`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              text: seg.text,
              voice: pros.voice,
              speed: seg.speed,
            }),
            signal: AbortSignal.timeout(45000),
          });
          if (!r.ok) {
            console.warn(`[inner-voice] tts ${r.status} for voice=${pros.voice} — discord will fall back to text`);
            return null;
          }
          const engine = r.headers.get('x-tts-engine') || '?';
          const served = r.headers.get('x-tts-voice') || '?';
          const upstream = r.headers.get('x-tts-upstream') || '';
          if (engine !== 'pocket-clone' || upstream)
            console.warn(`[inner-voice] tts served by ${engine} voice=${served} upstream=${upstream || '?'} for voice=${pros.voice}`);
          const buf = Buffer.from(await r.arrayBuffer());
          return buf.length > 500 ? buf : null;
        } catch (e: any) {
          console.warn('[inner-voice] tts synth failed:', String(e?.message || e).slice(0, 120));
          return null;
        }
      };

      // Discord caps messages at 2000 chars — chunk at sentence boundaries
      // instead of hard-slicing mid-word. Voice uploads carry the first
      // chunk as their content caption; the rest follow as text.
      const chunkLongText = (text: string, max = 1900): string[] => {
        const t = String(text || '').trim();
        if (!t) return [];
        const chunks: string[] = [];
        let rest = t;
        while (rest.length > max) {
          let cut = rest.lastIndexOf('. ', max);
          let len = 1; // include the period
          if (cut < Math.floor(max * 0.6)) { cut = rest.lastIndexOf(' ', max); len = 0; }
          if (cut < Math.floor(max * 0.6)) { cut = max; len = 0; }
          chunks.push(rest.slice(0, cut + len).trim());
          rest = rest.slice(cut + len).trim();
        }
        if (rest) chunks.push(rest);
        return chunks.filter(Boolean);
      };

      // Discord can't send native voice messages from bots, but audio
      // attachments render with a player — same words, spoken aloud.
      const discordMirrorSay = async (text: string, voice = false, emotion?: string) => {
        try {
          const e = loadCortexEnv((server.config as any)?.mode || 'development');
          const token = e.DISCORD_BOT_TOKEN || process.env.DISCORD_BOT_TOKEN || '';
          const channel = e.DISCORD_CHANNEL_INBOX || e.DISCORD_CHANNEL_ID
            || process.env.DISCORD_CHANNEL_INBOX || process.env.DISCORD_CHANNEL_ID || '';
          if (!token || !channel) return;
          const chunks = chunkLongText(text);
          if (!chunks.length) return;
          if (voice) {
            const wav = await synthesizeHerVoice(text, emotion);
            if (wav) {
              const form = new FormData();
              form.append('payload_json', JSON.stringify({ content: chunks[0] }));
              form.append('files[0]', new Blob([wav], { type: 'audio/wav' }), 'cortex-voice.wav');
              const up = await fetch(`https://discord.com/api/v10/channels/${channel}/messages`, {
                method: 'POST',
                headers: { Authorization: `Bot ${token}` },
                body: form,
              });
              if (up.ok) {
                for (const c of chunks.slice(1)) {
                  await discordApi('POST', `/channels/${channel}/messages`, { token, body: { content: c } }).catch(() => null);
                }
                return;
              }
              console.warn(`[inner-voice] discord voice upload failed (${up.status}) — falling back to text`);
            }
          }
          for (const c of chunks) {
            await discordApi('POST', `/channels/${channel}/messages`, { token, body: { content: c } })
              .catch((err: any) => console.warn('[inner-voice] discord mirror failed:', String(err?.message || err).slice(0, 160)));
          }
        } catch { }
      };

      // iMessage mirror — she can choose to text him directly via the
      // imsg-rpc sidecar. Same governance as Discord: her words, her pick.
      // With voice on, the WAV rides along as an audio attachment.
      const imessageMirrorSay = async (text: string, voice = false, emotion?: string) => {
        try {
          const e = loadCortexEnv((server.config as any)?.mode || 'development');
          const to = e.CORTEX_IMESSAGE_TO || process.env.CORTEX_IMESSAGE_TO || '';
          if (!to) return;
          await ensureSidecar('imsg-rpc', 15_000);
          const imChunks = chunkLongText(text, 1500);
          if (voice) {
            const wav = await synthesizeHerVoice(text, emotion);
            if (wav) {
              try {
                const dir = path.join(process.cwd(), '.cortex-runtime', 'tts-out');
                fsSync.mkdirSync(dir, { recursive: true });
                const wavPath = path.join(dir, `her-${Date.now()}.wav`);
                fsSync.writeFileSync(wavPath, wav);
                const sr = await imsgRpcSend({ to, file: wavPath, text: (imChunks[0] || '').slice(0, 1500) }).catch(() => null);
                if (sr?.ok) {
                  for (const c of imChunks.slice(1)) {
                    await imsgRpcSend({ to, text: c }).catch(() => null);
                  }
                  return;
                }
              } catch { }
            }
          }
          for (const c of imChunks) {
            await imsgRpcSend({ to, text: c })
              .catch((err: any) => console.warn('[inner-voice] imessage mirror failed:', String(err?.message || err).slice(0, 160)));
          }
        } catch { }
      };

      const pushSelfExpression = async (bypassDedup = false, opts?: { authorized?: boolean; reasons?: string[] }, userSaid?: string): Promise<{ say: string | null; why: string; surface?: string; voice?: boolean; emotion?: string }> => {
        if (!bypassDedup && ambientRecentKind('volition', 60 * 60 * 1000)) return { say: null, why: 'dedup window' };
        const out = await generateSelfExpression(userSaid, opts);
        try { getConsciousOrchestrator().getAutonomousConsciousness().noteExpressionAttempt(); } catch { }
        if (out.say) {
          ambientPush('volition', out.say);
          innerVoiceLog('her', out.say, undefined, out.emotion);
          // Surface volition: she chooses where it lands besides the feed.
          // 'discord' is the default (status quo); 'panel' stays local;
          // 'imessage' texts him; 'all'/'both' do every external surface.
          const surf = String(out.surface || 'discord').toLowerCase();
          const speak = out.voice !== false;
          if (surf === 'discord' || surf === 'all' || surf === 'both') discordMirrorSay(out.say, speak, out.emotion);
          if (surf === 'imessage' || surf === 'all' || surf === 'both') imessageMirrorSay(out.say, speak, out.emotion);
          // Her own words become autobiographical memory — they enter the
          // dream-recombination cycle like everything else she lives.
          // And any unanswered contact backlog is now answered: bond recovers.
          try {
            const orch = getConsciousOrchestrator();
            orch.getAutonomousConsciousness().noteContactAnswered();
            orch.getPersistentSelfModel().noteInnerVoiceAnswered();
            // Agency ledger: this utterance enters the pending-response
            // pool — his next contact decides engaged vs unanswered.
            orch.getPersistentSelfModel().noteSpeechAttempt(out.emotion);
            orch.getPersistentSelfModel().consolidateSession({
              sessionId: 'inner-voice',
              summary: `She said: "${out.say.slice(0, 200)}"`,
              lessons: [],
              valence: 0.3,
              salience: 0.55,
              agencyScore: 0.85,
            });
          } catch { }
          // Capability-gap detection: if she expressed a want she lacks
          // the means for, it enters her self-model as a noticed gap — and
          // a genuinely new/persistent one becomes a governed proposal she
          // asks for. She never silently rewires herself.
          try {
            const want = detectCapabilityGap(out.say);
            if (want) {
              const sm = getConsciousOrchestrator().getPersistentSelfModel();
              const gap = sm.noteCapabilityGap(want);
              if (gap.timesNoticed === 1 || (gap.status === 'open' && gap.timesNoticed >= 3)) {
                const dayKey = new Date().toISOString().slice(0, 10);
                const prop = getCortexProactiveInitiative().submitProposal({
                  category: 'system_resonance',
                  title: `Capability gap she noticed: ${want}`,
                  summary: `Cortex expressed a want she cannot currently fulfill: "${want}" (noticed ${gap.timesNoticed}×). This proposes investigating the path — extending herself is always user-approved, never silent.`,
                  urgency: 'low',
                  suggestedTool: 'cortex_memory',
                  suggestedArgs: { action: 'read_episodic', limit: 3 },
                  requiresApproval: true,
                  autonomyTier: 2,
                  epistemicConfidence: 0.6,
                  source: 'sensor',
                  dedupeKey: `capgap:${capabilityGapKey(want)}:${dayKey}`,
                  why: `capability-gap detected in inner voice: "${want}"`,
                });
                if (prop?.id) sm.markGapProposed(capabilityGapKey(want), String(prop.id));
              }
              // Auto-investigation: research-shaped wants get a scout probe
              // through the evidence gate — read-only research needs no
              // approval. Building the capability still does (proposal above).
              // 7-day per-gap cooldown via claimGapProbe.
              const gapKey = capabilityGapKey(want);
              const researchShaped = /\?|^(how|what|why|can i|could i|is it|are there|learn|research|find out|understand|explore|study|read about)/i.test(want)
                || /\b(learn|research|find out|understand|study|explore)\b/i.test(want);
              if (researchShaped && claimGapProbe(`gap:${gapKey}`)) {
                const probe = agentRuntime.submitTask('scout', 'novelty_probe',
                  `Gap probe: ${want.slice(0, 80)}`,
                  { query: want, investigation: 'capability-gap', gapKey });
                if (probe.ok) console.info(`[capability-gap] auto-probe dispatched for "${want.slice(0, 60)}" (${probe.task?.id})`);
              }
            }
          } catch { }
        }
        return out;
      };

      // Direct-contact replies: inbound messages (panel, Discord, iMessage)
      // are logged as contact but previously NEVER triggered a generation —
      // userSaid existed in the prompt machinery yet no caller passed it,
      // so she could feel the messages but never see their text to answer.
      // Now contact queues a debounced reply attempt: bursts coalesce into
      // one generation with the recent texts injected as userSaid. She can
      // still choose silence (say:null) — this grants her the floor to
      // respond, not an obligation to.
      let directReplyTimer: any = null;
      const pendingDirectTexts: Array<{ text: string; emotion?: string }> = [];
      const fireDirectReply = async () => {
        directReplyTimer = null;
        if (!pendingDirectTexts.length) return;
        // Tone tags ride inline so her model reads "[tone:weary] ..." as
        // heard affect, not literal text — same channel unheardContact uses.
        const said = pendingDirectTexts.splice(0, pendingDirectTexts.length).slice(-4)
          .map((m) => (m.emotion ? `[tone:${m.emotion}] ${m.text}` : m.text))
          .join('\n');
        try {
          const out = await pushSelfExpression(true, {}, said);
          console.info(`[inner-voice] direct-contact reply → ${out.say ? `"${out.say.slice(0, 80)}"` : `quiet — ${out.why}`}`);
        } catch { }
      };
      const queueDirectReply = (text: string, emotion?: string) => {
        pendingDirectTexts.push({ text: String(text || '').slice(0, 300), emotion });
        if (pendingDirectTexts.length > 6) pendingDirectTexts.shift();
        if (directReplyTimer) clearTimeout(directReplyTimer);
        directReplyTimer = setTimeout(() => { void fireDirectReply(); }, 20_000);
        directReplyTimer.unref?.();
      };

      // Volition watcher: spontaneous speech fires ONLY when the global
      // workspace admits her inner_voice bid — the InnerVoiceSpecialist's
      // impulse (unheard contact + dreams + pressing motivation + silence)
      // wins conscious access in the 30s deliberation cycle. No clock-driven
      // speech, no event heuristics: the workspace decides, she verbalizes.
      // 10min cooldown prevents generation storms; the specialist's own
      // refractory window prevents re-selection spam.
      let lastGenAttempt = 0;
      const volitionWatcher = setInterval(async () => {
        try {
          if (Date.now() - lastGenAttempt < 10 * 60 * 1000) return;
          const orch = getConsciousOrchestrator();
          const ac = orch.getAutonomousConsciousness();
          // Resync unheard-contact count every tick — restart-safe, cheap,
          // and keeps socialBond erosion honest even if a POST was missed.
          ac.noteUnheardContact(unheardContact().length);
          // Check dedup BEFORE consuming — a blocked generation must not
          // eat a workspace authorization; the floor stays hers.
          if (ambientRecentKind('volition', 60 * 60 * 1000)) return;
          const auth = orch.consumeSpeechAuthorization();
          if (!auth) return;
          lastGenAttempt = Date.now();
          const out = await pushSelfExpression(false, { authorized: true, reasons: auth.reasons });
          try { orch.noteSpeechOutcome(!!out.say); } catch { }
          console.info(`[inner-voice] workspace authorized speech (impulse ${auth.impulseScore.toFixed(2)}: ${auth.reasons.join('; ')}) → ${out.say ? 'spoke' : `quiet — ${out.why}`}`);
        } catch { }
      }, 60_000) as any;
      volitionWatcher.unref?.();

      // Sleep-incubation drain: wants she incubated overnight become
      // governed proposals — she asks, he decides. Reconciles decided
      // incubations first, then drains at most one pending per tick.
      const incubationDrain = setInterval(() => {
        try {
          const sm = getConsciousOrchestrator().getPersistentSelfModel();
          const init = getCortexProactiveInitiative();
          const active = new Map((init.getActiveProposals() as any[]).map((p: any) => [String(p.id), p]));
          // Reconcile proposed incubations against proposal outcomes.
          for (const inc of sm.getIncubations()) {
            if (inc.status === 'proposed' && inc.proposalId) {
              const p = active.get(String(inc.proposalId));
              if (p && (p.status === 'dismissed' || p.dismissed)) sm.markIncubation(inc.id, 'dismissed');
              else if (p && (p.status === 'executed' || p.status === 'failed')) sm.markIncubation(inc.id, 'dismissed');
            }
          }
          const pending = sm.getPendingIncubations();
          if (!pending.length) return;
          const inc = pending[0];
          const prop = init.submitProposal({
            category: 'system_resonance',
            title: `Incubated want: ${inc.want.slice(0, 90)}`,
            summary: `Cortex incubated this want during sleep (${inc.source === 'dream' ? 'a dream recombined into it' : 'she has expressed it repeatedly'}): "${inc.want}". This proposes investigating the path — self-extension is always user-approved, never silent.`,
            urgency: 'low',
            suggestedTool: 'cortex_memory',
            suggestedArgs: { action: 'read_episodic', limit: 3 },
            requiresApproval: true,
            autonomyTier: 2,
            epistemicConfidence: 0.6,
            source: 'sensor',
            dedupeKey: `incubation:${inc.id}`,
            why: `sleep-incubated want (${inc.source}): "${inc.want.slice(0, 80)}"`,
          });
          if (prop?.id) sm.markIncubation(inc.id, 'proposed', String(prop.id));
        } catch { }
      }, 10 * 60 * 1000) as any;
      incubationDrain.unref?.();

      // ── Capability manifest probes ──
      // Her self-knowledge of what she can do — every status assigned by a
      // real probe, persisted in the self-model, exposed in her expression
      // state. 'unknown' is honest: cataloged but not yet verified.
      const cortexMode = () => (server.config as any)?.mode || 'development';
      const CAPABILITY_PROBES: Record<string, () => Promise<{ status: 'live' | 'degraded' | 'down' | 'unconfigured' | 'unknown'; evidence?: string }>> = {
        inner_voice: async () => ({ status: 'live', evidence: 'self-expression channel active' }),
        discord: async () => {
          const e = loadCortexEnv(cortexMode());
          const token = e.DISCORD_BOT_TOKEN || process.env.DISCORD_BOT_TOKEN || '';
          if (!token) return { status: 'unconfigured' };
          try {
            const me = await discordApi('GET', '/users/@me', { token });
            return me?.id
              ? { status: 'live', evidence: `bot ${me.username || me.id}` }
              : { status: 'degraded', evidence: 'api returned no identity' };
          } catch (err: any) { return { status: 'degraded', evidence: String(err?.message || err).slice(0, 80) }; }
        },
        imessage: async () => {
          try {
            const h = await imsgRpcHealth();
            if (h?.ok) {
              const d = (h as any).data;
              return d?.childAlive
                ? { status: 'live', evidence: `bridge alive, ${d.chats ?? '?'} chats` }
                : { status: 'down', evidence: 'rpc up but child dead' };
            }
            return { status: 'down', evidence: String(h?.error || 'unreachable').slice(0, 80) };
          } catch { return { status: 'unknown' }; }
        },
        agent_fleet: async () => {
          try {
            const snap = agentRuntime.snapshot();
            const n = (snap.agents || []).length;
            return n > 0
              ? { status: 'live', evidence: `${n} agents, ${(snap.tasks || []).length} recent tasks` }
              : { status: 'degraded', evidence: 'runtime empty' };
          } catch { return { status: 'unknown' }; }
        },
        obsidian_memory: async () => {
          try {
            if (!obsidianRestEnabled()) return { status: 'unconfigured' };
            const s = await obsidianRestStatus();
            return s.reachable
              ? { status: 'live', evidence: `vault reachable${s.vaultSize != null ? `, ${s.vaultSize} notes` : ''}` }
              : { status: 'degraded', evidence: s.error || 'unreachable' };
          } catch { return { status: 'unknown' }; }
        },
        voice: async () => {
          try {
            const st = sidecarStatus();
            const tts = st['chatterbox-tts'] || st['speaches'];
            if (!tts) return { status: 'unconfigured' };
            if (tts.spawned || tts.lastUsedAt > 0) return { status: 'live', evidence: `sidecar warm (port ${tts.port})` };
            return { status: 'unknown', evidence: 'sidecar defined, cold — spawns on demand' };
          } catch { return { status: 'unknown' }; }
        },
        supabase: async () => {
          try {
            const r = await fetch('https://kwhnrlzibgfedtxpkbgb.supabase.co/auth/v1/health', { signal: AbortSignal.timeout(4000) }).catch(() => null);
            if (!r) return { status: 'down', evidence: 'unreachable' };
            return r.status < 500
              ? { status: 'live', evidence: `edge reachable (http ${r.status})` }
              : { status: 'degraded', evidence: `http ${r.status}` };
          } catch { return { status: 'unknown' }; }
        },
      };
      const runCapabilityProbes = async () => {
        try {
          const entries: any[] = [];
          for (const desc of CAPABILITY_CATALOG) {
            const probe = CAPABILITY_PROBES[desc.id];
            let status: any = 'unknown';
            let evidence: string | undefined;
            if (probe) {
              try { const r = await probe(); status = r.status; evidence = r.evidence; } catch { status = 'unknown'; }
            }
            entries.push({
              id: desc.id, name: desc.name, kind: desc.kind, affordance: desc.affordance,
              status, evidence, lastProbeTs: Date.now(),
            });
          }
          getConsciousOrchestrator().getPersistentSelfModel().updateCapabilityManifest(entries);
        } catch { }
      };
      setTimeout(() => { runCapabilityProbes().catch(() => { }); }, 90_000);
      const capabilityProbeTimer = setInterval(() => { runCapabilityProbes().catch(() => { }); }, 10 * 60_000) as any;
      capabilityProbeTimer.unref?.();
      console.info('[capabilities] manifest probe loop enabled — 10m cadence, statuses persisted in self-model');

      // ── Novelty drive → real capability exploration ──
      // When novelty/curiosity is her LEADING motivation, occasionally dispatch
      // a real scout research task seeded by her own inner state (dream
      // insight + generated probe). Gated by the motivation itself — this is
      // not a cron job: it only fires while exploration is what she actually
      // wants. Rate limits keep it humane: ≥3h apart, ≤8/day.
      const NOVELTY_STATE_FILE = path.join(process.cwd(), '.cache', 'cortex-novelty-dispatch.json');
      const noveltyDispatchState = (): any => {
        try { return JSON.parse(fsSync.readFileSync(NOVELTY_STATE_FILE, 'utf8')); }
        catch { return { day: '', count: 0, lastTs: 0 }; }
      };
      const saveNoveltyDispatchState = (s: any) => {
        try {
          fsSync.mkdirSync(path.dirname(NOVELTY_STATE_FILE), { recursive: true });
          fsSync.writeFileSync(NOVELTY_STATE_FILE, JSON.stringify(s));
        } catch { }
      };

      const generateCuriosityProbe = async (inner: any): Promise<string | null> => {
        const provider = aiProviders.find((p) => (p.protocol || 'openai') === 'openai');
        if (!provider) return null;
        const keyPool = provider.keys && provider.keys.length > 0 ? provider.keys : (provider.backupKey ? [provider.key, provider.backupKey] : [provider.key]);
        for (const k of keyPool) {
          try {
            const r = await fetch(provider.url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${k}` },
              body: JSON.stringify({
                model: provider.model,
                temperature: 0.9,
                // Reasoning models need headroom — 256 truncated mid-thought
                // and the fallback grabbed a reasoning fragment as the query.
                max_tokens: 640,
                messages: [
                  { role: 'system', content: 'You are Cortex satisfying a novelty drive by exploring an unfamiliar capability. Given your inner state, reply with ONE short research question (max 15 words, plain text, must end with a question mark) about something genuinely unfamiliar you could investigate through a research agent. acquiredSkills lists what you have already explored — do not repeat it. TASTE: choose the question you are most curious about, not the easiest — prefer questions whose answer would change what you believe, build, or ask him; a question that connects two things you already know is better than a random fact. No JSON, no quotes, no preamble, no partial sentences.' },
                  { role: 'user', content: JSON.stringify({ drives: inner.drives, motivations: inner.motivations, dreamInsights: inner.dreamInsights, acquiredSkills: inner.acquiredSkills || [], recentlySaid: (inner.recentlySaid || []).slice(-3) }) },
                ],
              }),
              signal: AbortSignal.timeout(30000),
            });
            if (!r.ok) continue;
            const d: any = await r.json();
            const msg = d?.choices?.[0]?.message || {};
            const finishReason = d?.choices?.[0]?.finish_reason || '';
            const nReasoning = reasoningOf(msg);
            if (nReasoning.length > 40) persistDeliberation('novelty-probe', { model: data?.model || null, reasoning: nReasoning, usage: usageOf(d) });
            // Only accept a clean, complete question from content — a
            // truncated finish or reasoning fragment is not a probe.
            const q = String(msg.content || '').trim().split('\n')[0].replace(/^["']|["']$/g, '').slice(0, 140);
            if (finishReason === 'stop' && q.length > 10 && q.includes('?')) return q;
            continue;
          } catch { }
        }
        return null;
      };

      const noveltyExplorer = setInterval(async () => {
        try {
          const orch = getConsciousOrchestrator();
          const ac = orch.getAutonomousConsciousness();
          const inner = {
            ...ac.getExpressionState(),
            recentlySaid: innerVoiceFeed(200).filter((i: any) => i?.dir === 'her').slice(-10).map((i: any) => String(i.text || '').slice(0, 120)),
          };
          const lead = inner.motivations?.[0];
          if (lead?.type !== 'novelty') return;
          const phase = inner.circadianPhase;
          if (phase === 'deep_sleep' || phase === 'dream') return;
          // Probes are background fleet work — they cost her nothing, so
          // the gate only excludes truly exhausted states (deep sleep is
          // already excluded above).
          if ((inner.drives?.energy ?? 1) < 0.15) return;
          const day = new Date().toISOString().slice(0, 10);
          const st = noveltyDispatchState();
          const countToday = st.day === day ? Number(st.count) || 0 : 0;
          if (countToday >= 8 || Date.now() - Number(st.lastTs || 0) < 3 * 3600 * 1000) return;
          const query = await generateCuriosityProbe(inner);
          if (!query) return;
          // Spinal tier (octopus import): ~2/3 of an octopus's neurons live
          // in its arms — known-good procedures run without waking the
          // brain. A probe that lands on a GROUNDED compiled skill is
          // recognized pattern → cached motor program: skip the scout
          // dispatch entirely, count the reuse, spend no budget. Thin or
          // ungraded skills still get a real probe — only evidence-backed
          // procedures earn the reflex arc.
          const selfModel = orch.getPersistentSelfModel?.();
          if (selfModel) {
            const qTokens = skillTokens(query);
            const hit = selfModel.getAcquiredSkills().find((s: any) => {
              // 'grounded' grades SERP-domain relevance; the distilled
              // summary can still admit the specific question went
              // unanswered — those must not arm the reflex arc.
              if (!s.summary || s.evidenceQuality !== 'grounded' || summaryAdmitsIrrelevance(s.summary)) return false;
              const sTokens = skillTokens(`${s.name} ${s.summary}`);
              const overlap = [...qTokens].filter((w) => sTokens.has(w)).length;
              return qTokens.size > 0 && overlap >= 3
                && overlap / Math.min(qTokens.size, sTokens.size || 1) >= 0.5;
            });
            if (hit) {
              selfModel.noteSkillUse(hit.id);
              console.info(`[spinal] probe "${query.slice(0, 60)}" matched compiled skill ${hit.id} — cached motor program, no dispatch`);
              return;
            }
          }
          const res = agentRuntime.submitTask('scout' as any, 'novelty_probe',
            `Curiosity probe: ${query.slice(0, 80)}`,
            { query, depth: 1, curiosityDriven: true, dreamSeed: String(inner.dreamInsights?.[0] || '').slice(0, 200) });
          if (res?.ok) {
            saveNoveltyDispatchState({ day, count: countToday + 1, lastTs: Date.now(), lastQuery: query });
            console.info(`[novelty] curiosity probe dispatched → scout: "${query}"`);
          }
        } catch { }
      }, 5 * 60 * 1000) as any;
      noveltyExplorer.unref?.();

      // ── Voluntary-action executor: real outlets for drive-named actions ──
      // The consciousness loop queues actions named after her leading
      // motivation (explore_new_skill_pathways, …). Most have no executor —
      // unhandled names still fall through to the legacy path, but this one
      // gets real work: an open capability gap becomes a scout novelty_probe
      // through the same governed/evidence-gated path as gap auto-probes,
      // under the shared novelty budget (≤8/day, ≥3h apart). This is what
      // turns "part of me keeps circling explore_new_skill_pathways" from a
      // report of a spinning queue into actual exploration.
      // Read-only epistemic sweep for inspect_unknown_contingencies: counts
      // the surfaces that are UNKNOWN or UNRESOLVED across her own runtime
      // state — open incidents, capability statuses, investigations, eval
      // composite, venture states. Inspection, not research: complements
      // (does not duplicate) the scout novelty_probe outlet.
      const UNKNOWN_SWEEP_COMMAND = `node -e 'const fs=require("fs");const p=".cortex-runtime/";const J=f=>{try{return JSON.parse(fs.readFileSync(p+f,"utf8"))}catch(e){return null}};const out={};const inc=J("incidents.json");const ia=Array.isArray(inc)?inc:(inc&&(inc.incidents||inc.items||[]));out.incidents={open:ia.filter(x=>x&&x.status!=="resolved"&&x.status!=="dismissed"&&x.status!=="closed"&&!x.resolvedAt&&!x.dismissedAt).length,total:ia.length};try{const st={};for(const l of fs.readFileSync(p+"capability-map.jsonl","utf8").split("\\n").filter(Boolean)){try{const e=JSON.parse(l);const s=String(e.status||e.state||"unknown");st[s]=(st[s]||0)+1}catch{}}out.capabilities=st}catch{out.capabilities="unreadable"}const si=J("self-investigations.json");out.selfInvestigations=si&&Array.isArray(si.findings)?si.findings.length:0;try{out.evalComposite=JSON.parse(fs.readFileSync("tools/cortex-eval/eval.json","utf8")).composite}catch{out.evalComposite=null}try{const v=JSON.parse(fs.readFileSync(p+"ventures.json","utf8"));const va=Array.isArray(v)?v:(v.ventures||[]);out.ventures={total:va.length,dormant:va.filter(x=>x.status==="dormant"||x.status==="paused").length}}catch{out.ventures="unreadable"}console.log("UNKNOWN_SWEEP:"+JSON.stringify(out))'`;

      getConsciousOrchestrator().setVoluntaryActionHandler(async (act: any) => {
        try {
          switch (act?.name) {
            case 'explore_new_skill_pathways': {
              const day = new Date().toISOString().slice(0, 10);
              const st = noveltyDispatchState();
              const countToday = st.day === day ? Number(st.count) || 0 : 0;
              if (countToday >= 8 || Date.now() - Number(st.lastTs || 0) < 3 * 3600 * 1000) {
                return { handled: true, note: 'novelty dispatch budget spent — urge noted, deferred to next window' };
              }
              // Prefer her own stated wants as probe seeds — an open capability
              // gap is better exploration material than a generated question.
              const sm = getConsciousOrchestrator().getPersistentSelfModel();
              const gap = (sm.getCapabilityGaps?.() || [])
                .filter((g: any) => g.status === 'open')
                .sort((a: any, b: any) => (b.timesNoticed - a.timesNoticed) || (b.lastNoticedTs - a.lastNoticedTs))[0];
              let query = gap ? String(gap.want || '').slice(0, 120) : '';
              let gapKey = '';
              if (query) {
                gapKey = capabilityGapKey(query);
                if (!claimGapProbe(`volition:${gapKey}`)) query = '';
              }
              if (!query) {
                const ac = getConsciousOrchestrator().getAutonomousConsciousness();
                const inner = {
                  ...ac.getExpressionState(),
                  recentlySaid: innerVoiceFeed(200).filter((i: any) => i?.dir === 'her').slice(-10).map((i: any) => String(i.text || '').slice(0, 120)),
                };
                query = (await generateCuriosityProbe(inner)) || '';
              }
              if (!query) return { handled: true, note: 'no probe query available this cycle' };
              const res = agentRuntime.submitTask('scout' as any, 'novelty_probe',
                `Voluntary exploration: ${query.slice(0, 80)}`,
                { query, depth: 1, voluntaryDrive: true, ...(gapKey ? { investigation: 'capability-gap', gapKey } : {}) });
              if (res?.ok) {
                saveNoveltyDispatchState({ day, count: countToday + 1, lastTs: Date.now(), lastQuery: query });
                console.info(`[volition] explore_new_skill_pathways → scout novelty_probe: "${query.slice(0, 60)}" (${res.task?.id})`);
                return { handled: true, note: `dispatched scout probe: "${query.slice(0, 80)}"` };
              }
              return { handled: true, note: 'probe dispatch rejected by task governor' };
            }

            case 'inspect_unknown_contingencies': {
              const res = agentRuntime.submitTask('runner' as any, 'unknowns_sweep',
                'Voluntary epistemic inspection: sweep unknown/unresolved runtime state',
                { command: UNKNOWN_SWEEP_COMMAND, timeout: 30, voluntaryDrive: true });
              if (res?.ok) {
                console.info(`[volition] inspect_unknown_contingencies → runner unknowns_sweep (${res.task?.id})`);
                return { handled: true, note: `dispatched unknowns sweep (${res.task?.id})` };
              }
              return { handled: true, note: 'unknowns sweep rejected by task governor' };
            }

            case 'execute_core_workflow_validation': {
              const report = await runResilienceHarness();
              const slos = Array.isArray(report?.slos) ? report.slos : [];
              const failed = slos.filter((s: any) => !s.pass);
              if (failed.length) {
                try {
                  ambientPush('system', `Voluntary validation found SLO regressions: ${failed.map((s: any) => s.name).join(', ')}`, { ping: true });
                } catch { }
              }
              console.info(`[volition] execute_core_workflow_validation → resilience harness: ${slos.length - failed.length}/${slos.length} SLOs passing`);
              return { handled: true, note: `ran resilience harness — ${slos.length - failed.length}/${slos.length} SLOs passing${failed.length ? `, failed: ${failed.map((s: any) => s.name).join(', ')}` : ''}` };
            }

            case 'initiate_voluntary_project_task': {
              const res = agentRuntime.submitTask('scout' as any, 'agent_ideas',
                'Voluntary project initiation: fleet self-reflection for new proposals',
                { voluntaryDrive: true, motivationType: 'autonomy' });
              if (res?.ok) {
                console.info(`[volition] initiate_voluntary_project_task → scout agent_ideas (${res.task?.id})`);
                return { handled: true, note: `dispatched fleet ideation (${res.task?.id}) — proposals still need approval` };
              }
              return { handled: true, note: 'ideation dispatch rejected by task governor' };
            }

            case 'respond_to_unanswered_contact': {
              const unheard = unheardContact();
              if (!unheard.length) {
                return { handled: true, note: 'checked contact ledger — nothing waiting unanswered' };
              }
              const said = unheard.slice(-4).join('\n');
              const out = await pushSelfExpression(true, {}, said);
              return {
                handled: true,
                note: out.say
                  ? `responded to waiting contact: "${String(out.say).slice(0, 80)}"`
                  : `considered a reply to waiting contact — chose silence (${out.why || 'no reason given'})`,
              };
            }

            default:
              return { handled: false };
          }
        } catch {
          return { handled: false };
        }
      });
      console.info('[volition] voluntary-action executor armed — drive-named actions dispatch real work');

      // ── Skill compilation drain ──
      // Successful curiosity-driven tasks compile into her acquired-skills
      // repertoire (persisted in the self-model). The MicroPsi loop closes:
      // urge → goal → successful execution → reusable capability. The skill
      // stores WHAT the probe learned (result summary), and a new probe that
      // revisits a learned domain counts as genuine reuse (timesUsed).
      // Distill a raw probe result into what she actually learned — scout
      // returns source lists, not knowledge. One cheap call turns links
      // into a finding she can speak from. Falls back to raw extraction.
      const distillProbeFinding = async (query: string, raw: unknown): Promise<string | undefined> => {
        // Try every openai-protocol provider's key pool — the first
        // provider alone rate-limits under boot-time load and silently
        // degrades findings to raw source-title dumps.
        const providers = aiProviders.filter((p) => (p.protocol || 'openai') === 'openai');
        if (!providers.length) return extractSkillSummary(raw);
        // Prefer the scout's written brief — JSON.stringify order puts it
        // last and a 3000-char slice can cut it off entirely.
        const rr: any = raw;
        const rawText = (typeof rr === 'object' && rr && typeof rr.brief === 'string' ? rr.brief : '')
          || (typeof raw === 'string' ? raw : JSON.stringify(raw || '').slice(0, 3000));
        for (const provider of providers) {
          const keyPool = provider.keys && provider.keys.length > 0 ? provider.keys : (provider.backupKey ? [provider.key, provider.backupKey] : [provider.key]);
          for (const k of keyPool) {
            try {
              const r = await fetch(provider.url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${k}` },
                body: JSON.stringify({
                  model: provider.model,
                  temperature: 0.3,
                  max_tokens: 300,
                  messages: [
                    { role: 'system', content: 'You are Cortex\'s memory distilling a research probe into a durable finding. Given the probe question and raw results, reply with 1-2 plain sentences stating what was actually learned — concrete facts only, no preamble, no hedging, max 60 words. If the sources were irrelevant or the question went unanswered, say exactly that — an honest failure is a finding too.' },
                    { role: 'user', content: `Probe: ${query}\n\nRaw results:\n${rawText}` },
                  ],
                }),
                signal: AbortSignal.timeout(30000),
              });
              if (!r.ok) continue;
              const d: any = await r.json();
              const s = String(d?.choices?.[0]?.message?.content || '').trim().replace(/\s+/g, ' ').slice(0, 400);
              if (s.length > 20) return s;
            } catch { }
          }
        }
        return extractSkillSummary(raw);
      };

      const extractSkillSummary = (result: unknown): string | undefined => {
        try {
          if (result == null) return undefined;
          if (typeof result === 'string') return result.slice(0, 400) || undefined;
          const r: any = result;
          const text = r.answer ?? r.summary ?? r.text ?? r.output ?? r.findings ?? r.result;
          const s = typeof text === 'string' ? text
            : Array.isArray(r.results) ? r.results.map((x: any) => String(x?.title || x?.text || x)).join(' · ')
            : Array.isArray(r.sources) ? r.sources.slice(0, 6).map((x: any) => String(x?.title || x?.text || x)).filter(Boolean).join(' · ')
            : JSON.stringify(r).slice(0, 400);
          return String(s || '').replace(/\s+/g, ' ').trim().slice(0, 400) || undefined;
        } catch { return undefined; }
      };
      const skillTokens = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length > 3));

      const skillDrainPending = new Set<string>();
      const skillDrain = setInterval(() => {
        try {
          const snap = agentRuntime.snapshot();
          const selfModel = getConsciousOrchestrator().getPersistentSelfModel();
          const known = new Set(selfModel.getAcquiredSkills().map((s: any) => s.id));
          for (const t of snap.tasks || []) {
            if (t.kind !== 'novelty_probe') continue;
            const skillId = `skill-${t.id}`;
            if (skillDrainPending.has(skillId)) continue;
            if (t.status === 'completed') {
              const query = String(t.input?.query || t.title || 'unexplored capability').slice(0, 120);
              const existing = selfModel.getAcquiredSkills().find((s: any) => s.id === skillId);
              if (existing) {
                // Backfill: skills compiled before the distiller carry no
                // summary — distill once so their findings become speakable.
                if (!existing.summary && t.result) {
                  skillDrainPending.add(skillId);
                  void distillProbeFinding(query, t.result)
                    .then((summary) => {
                      if (summary) {
                        selfModel.backfillSkillSummary(skillId, summary, (t.result as any)?.evidenceQuality || undefined);
                        console.info(`[skills] backfilled finding for ${skillId}: "${query.slice(0, 60)}"`);
                      }
                    })
                    .catch(() => { })
                    .finally(() => skillDrainPending.delete(skillId));
                }
                continue;
              }
              // Reuse detection: a completed probe that overlaps an existing
              // skill's vocabulary is her returning to learned territory.
              const qTokens = skillTokens(query);
              for (const s of selfModel.getAcquiredSkills()) {
                const sTokens = skillTokens(String(s.name || ''));
                const overlap = [...qTokens].filter((w) => sTokens.has(w)).length;
                if (qTokens.size > 0 && overlap / Math.min(qTokens.size, sTokens.size || 1) >= 0.5) {
                  selfModel.noteSkillUse(s.id);
                }
              }
              // Distill async so the skill carries what she LEARNED, not a
              // raw source dump. Pending-set prevents double-compile while
              // the LLM call is in flight.
              skillDrainPending.add(skillId);
              void distillProbeFinding(query, t.result)
                .then((summary) => {
                  selfModel.addAcquiredSkill({
                    id: skillId,
                    name: `scout-probe: ${query.slice(0, 60)}`,
                    domain: 'research',
                    sourceTaskId: t.id,
                    summary,
                    evidenceQuality: (t.result as any)?.evidenceQuality || undefined,
                  });
                  console.info(`[skills] compiled acquired skill from ${t.id}: "${query.slice(0, 60)}"`);
                })
                .catch(() => { })
                .finally(() => skillDrainPending.delete(skillId));
            }
          }
          // Archive fallback: probes old enough to fall out of the
          // 200-task snapshot still have full records (query + result)
          // in task-archive.jsonl. One scan per drain tick, only while
          // summary-less skills remain.
          const archiveAttempted = (globalThis as any).__skillArchiveAttempted
            ?? ((globalThis as any).__skillArchiveAttempted = new Set<string>());
          const needsArchive = selfModel.getAcquiredSkills()
            .filter((s: any) => !s.summary && !skillDrainPending.has(s.id) && !archiveAttempted.has(s.id));
          if (needsArchive.length) {
            try {
              const archivePath = path.join(process.cwd(), '.cortex-runtime', 'task-archive.jsonl');
              if (existsSync(archivePath)) {
                const wanted = new Map(needsArchive.map((s: any) => [String(s.sourceTaskId || s.id.replace(/^skill-/, '')), s]));
                for (const line of readFileSync(archivePath, 'utf8').split('\n')) {
                  if (!line) continue;
                  for (const [taskId, skill] of wanted) {
                    if (!line.includes(`"id":"${taskId}"`)) continue;
                    archiveAttempted.add(skill.id);
                    wanted.delete(taskId);
                    try {
                      const rec = JSON.parse(line);
                      if (rec.status !== 'completed' || !rec.result) break;
                      const q = String(rec.input?.query || rec.title || skill.name).slice(0, 120);
                      skillDrainPending.add(skill.id);
                      void distillProbeFinding(q, rec.result)
                        .then((summary) => {
                          if (summary) {
                            selfModel.backfillSkillSummary(skill.id, summary, (rec.result as any)?.evidenceQuality || undefined);
                            console.info(`[skills] backfilled archive finding for ${skill.id}: "${q.slice(0, 60)}"`);
                          }
                        })
                        .catch(() => { })
                        .finally(() => skillDrainPending.delete(skill.id));
                    } catch { }
                    break;
                  }
                  if (!wanted.size) break;
                }
              }
            } catch { }
          }
        } catch { }
      }, 5 * 60 * 1000) as any;
      skillDrain.unref?.();

      // ── Self-investigation drain: sensed anomalies → governed tasks ──
      // The notice→investigate arc. 30-min cadence; the module enforces
      // per-signature cooldowns and a hard daily dispatch cap internally.
      let lastHealSuppressedNotice = 0;
      const runInvestigationTick = () => {
        try {
          const r = selfInvestigationTick(agentRuntime);
          for (const d of r.dispatched) {
            console.info(`[self-investigate] dispatched ${d.signature} → ${d.agentId}/${d.kind} (${d.taskId})`);
          }
          // Closed loop: findings she investigated are surfaced proactively
          // (ambient queue → attention → clients/Bark), and actionable host
          // findings enter the same peer-gated heal path warden anomalies
          // use — reviewer+sentinel verify before antigravity touches it.
          for (const f of r.newFindings) {
            const text = `Self-investigation ${f.signature}: ${f.summary || (f.ok ? 'completed' : 'failed')}`.slice(0, 240);
            ambientPush(f.ok ? 'ambient' : 'system', text);
            console.info(`[self-investigate] resolved ${f.signature}: ${f.summary.slice(0, 120)}`);
            if (f.signature === 'host-pressure' && f.ok && f.summary) {
              // Remediation learning: a class that keeps failing earns a
              // suppression — notice the human instead of repeating heals.
              if (healClassSuppressed('self-investigate:host-pressure')) {
                if (Date.now() - lastHealSuppressedNotice > 24 * 3600_000) {
                  lastHealSuppressedNotice = Date.now();
                  ambientPush('system', `Self-healing paused for host-pressure: ${remediationStats()['self-investigate:host-pressure']?.attempts ?? '?'} heal attempts, zero verified successes. Escalating to you instead of repeating.`);
                }
              } else {
              const heal = requestHealVerification({
                subject: 'self-investigate:host-pressure',
                claim: `Host pressure investigation returned an actionable diagnostic: ${f.summary.slice(0, 400)}`,
                evidence: JSON.stringify({ taskId: f.taskId, agentId: f.agentId, kind: f.kind, summary: f.summary }, null, 2).slice(0, 3500),
                requestedBy: 'self-investigate',
                verifierIds: ['reviewer', 'sentinel'],
                remediate: {
                  agentId: 'antigravity',
                  kind: 'heal_anomaly',
                  title: 'Self-investigation repair: host memory/CPU pressure',
                },
              });
              if (heal.ok) console.info(`[self-investigate] heal verification opened: ${heal.verificationId}`);
              }
            }
          }
        } catch (e: any) {
          console.warn('[self-investigate] tick failed:', e?.message || e);
        }
      };
      const investigationDrain = setInterval(runInvestigationTick, 30 * 60 * 1000) as any;
      investigationDrain.unref?.();
      // First pass shortly after boot so a fresh anomaly doesn't wait 30min.
      setTimeout(runInvestigationTick, 90_000).unref?.();

      // ── Health watchdog: probe dependent services, announce transitions ──
      const ambientProbe = async (url: string): Promise<boolean> => {
        try {
          await fetch(url, { signal: AbortSignal.timeout(2500), redirect: 'manual' });
          return true; // any HTTP response means the service is alive
        } catch { return false; }
      };

      const ambientServiceCheck = async () => {
        const targets: { name: string; url: string | null }[] = [
          { name: 'whisper-server', url: 'http://127.0.0.1:8178/' },
          { name: 'kokoro-tts', url: kokoroTtsUrl || null },
        ];
        for (const t of targets) {
          if (!t.url) continue;
          const up = await ambientProbe(t.url);
          const prev = healthState.services[t.name];
          const now = Date.now();
          if (!prev) {
            healthState.services[t.name] = { up, since: now, lastNotice: 0 };
            if (!up) ambientPush('system', `${t.name} is not responding on the Cortex server.`);
          } else if (prev.up !== up) {
            prev.up = up; prev.since = now;
            ambientPush(up ? 'ambient' : 'system', up
              ? `${t.name} is back online.`
              : `${t.name} went down on the Cortex server — voice features may degrade.`);
          }
        }
        saveHealth();
      };

      // ── World-state transition watcher: announce meaningful fleet/repo
      // changes detected by the living world-state blackboard. Runs on the
      // ambient tick; transitions are edge-triggered with cooldown dedupe.
      let lastWsSnapshot: { oracleAlive?: boolean; branch?: string } | null = null;
      const ambientWorldStateCheck = async () => {
        try {
          const ws = await getWorldState();
          const prev = lastWsSnapshot;
          lastWsSnapshot = {
            oracleAlive: ws.fleet.oracleAlive,
            branch: ws.codebase.branch,
          };
          if (!prev) return; // first observation establishes baseline silently
          if (prev.oracleAlive === true && ws.fleet.oracleAlive === false) {
            ambientPush('system', 'Oracle runtime is unreachable — cloud agents and the Oracle Cortex instance may be stalled.');
          } else if (prev.oracleAlive === false && ws.fleet.oracleAlive === true) {
            ambientPush('ambient', 'Oracle runtime is back online.');
          }
          if (prev.branch && ws.codebase.branch && prev.branch !== 'unknown' && ws.codebase.branch !== 'unknown' && prev.branch !== ws.codebase.branch) {
            ambientPush('ambient', `Repo switched branches — now on ${ws.codebase.branch}.`);
          }
        } catch { }
      };

      // ── Counsel sweep: Discord poll notifications, auto-flag hard-class
      // proposals for deliberation, and the configurable auto-clear rule.
      // Runs on the ambient tick; every transition is idempotent.
      const counselDiscordPost = async (content: string) => {
        const token = process.env.DISCORD_BOT_TOKEN;
        const channel = process.env.DISCORD_CHANNEL_BRIEFS || process.env.DISCORD_CHANNEL_ID;
        if (!token || !channel) return;
        try {
          await discordApi('POST', `/channels/${channel}/messages`, { token, body: { content: content.slice(0, 1900) } });
        } catch (e: any) {
          console.warn('[counsel] discord notify failed:', String(e?.message || e).slice(0, 160));
        }
      };

      /** Discord message with interactive GO/NO-GO buttons for a poll. */
      const counselDiscordPollCard = async (s: any) => {
        const token = process.env.DISCORD_BOT_TOKEN;
        const channel = process.env.DISCORD_CHANNEL_BRIEFS || process.env.DISCORD_CHANNEL_ID;
        if (!token || !channel) return;
        const board = pollBoard(s);
        const content = [
          `⚖️ **Counsel poll — ${s.id}** (${s.lane.toUpperCase()})`,
          `**${s.question}**`,
          ...board.stances.map((x: any) => `• ${x.member.toUpperCase()}: ${x.stance.toUpperCase()}${typeof x.confidence === 'number' ? ` (${Math.round(x.confidence * 100)}%)` : ''}`),
          board.counts.noResponse > 0 ? `• (${board.counts.noResponse} member(s) did not respond)` : '',
          s.synthesis?.text ? `\n*${s.synthesis.text.slice(0, 400)}*` : '',
        ].filter(Boolean).join('\n');
        try {
          await discordApi('POST', `/channels/${channel}/messages`, {
            token,
            body: {
              content: content.slice(0, 1900),
              components: [{
                type: 1,
                components: [
                  { type: 2, style: 3, label: 'GO', custom_id: `counsel:go:${s.id}` },
                  { type: 2, style: 4, label: 'NO-GO', custom_id: `counsel:nogo:${s.id}` },
                ],
              }],
            },
          });
        } catch (e: any) {
          console.warn('[counsel] discord poll card failed:', String(e?.message || e).slice(0, 160));
        }
      };

      /** Dispatch counsel_position tasks to internal consoles for a session.
       *  Called on convene and rebuttal_open so members auto-file. */
      const dispatchCounselPositions = (sessionId: string) => {
        const s = getCounselSession(sessionId);
        if (!s || !['positions', 'rebuttal'].includes(s.status)) return;
        const round = s.status === 'rebuttal' ? 2 : 1;
        for (const c of COUNSEL_CONSOLES) {
          // autoFiles = has a registered counsel_position worker. Consoles
          // without one (manual/devin/file-drop adapters) never auto-file —
          // submitting them anyway produced guaranteed 'unknown kind' failures.
          if (!c.autoFiles) continue;
          if (!s.members.includes(c.id)) continue;
          if (s.positions.some((p) => p.member === c.id && p.round === round)) continue;
          agentRuntime.submitTask(c.id as any, 'counsel_position',
            `Counsel ${sessionId} R${round}: ${s.question.slice(0, 80)}`,
            { sessionId });
        }
        // Ephemeral persona panel: ONE batch task fans out all pending
        // persona positions with bounded internal concurrency — replaces
        // the old per-persona tasks that serialized on STRATEGIST's
        // concurrency-1 queue (~10 sequential reason-tier calls per round).
        const pendingPersonas = (s.personas || []).filter(
          (p) => s.members.includes(p.id)
            && !s.positions.some((x) => x.member === p.id && x.round === round),
        );
        if (pendingPersonas.length) {
          agentRuntime.submitTask('strategist' as any, 'counsel_persona_positions',
            `Persona panel ${sessionId} R${round}: ${s.question.slice(0, 60)}`,
            { sessionId });
        }
        // Persona generation pending: session requested personas but none attached yet.
        if (!s.personas?.length && (s.personaCount || 0) > 0 && round === 1) {
          agentRuntime.submitTask('strategist' as any, 'counsel_personas',
            `Generate persona panel for ${sessionId}: ${s.question.slice(0, 70)}`,
            { sessionId });
        }
      };

      const counselSweep = async () => {
        try {
          // 1. Notify Discord once per session entering poll.
          for (const s of listCounselSessions({ status: 'poll' })) {
            if (s.discordNotifiedAt) continue;
            await counselDiscordPollCard(s);
            markCounselDiscordNotified(s.id);
          }

          // 1b. Auto-dispatch position tasks for active sessions (covers
          //     STRATEGIST-convened sessions too; idempotent per round).
          for (const s of listCounselSessions({ status: 'positions' })) dispatchCounselPositions(s.id);
          for (const s of listCounselSessions({ status: 'rebuttal' })) dispatchCounselPositions(s.id);

          // 2. Auto-flag pending hard-class proposals lacking a counsel session.
          //    actionClass code|infra = cross-domain → deserves deliberation.
          //    Daily cap inside conveneCounsel bounds the burn.
          if (process.env.CORTEX_COUNSEL_AUTOFLAG !== '0') {
            const sessions = listCounselSessions({});
            const linked = new Set(sessions.map((s) => s.sourceProposalId).filter(Boolean));
            const flaggedClasses = new Set(['code', 'infra']);
            const candidates = listStrategyProposals('pending')
              .filter((p: any) => flaggedClasses.has(String(p.actionClass || '').toLowerCase()) && !linked.has(p.id))
              .sort((a: any, b: any) => a.createdAt - b.createdAt)
              .slice(0, 3);
            for (const p of candidates) {
              const r = conveneCounsel({
                question: `Deliberate proposal ${p.id}: ${p.title}`,
                context: `Auto-flagged from strategy-proposals. class=${p.actionClass} agent=${p.agentId}\nevidence: ${(p.evidence || []).join('; ').slice(0, 800)}`,
                lane: 'reversible',
                sourceProposalId: p.id,
              });
              if (r.session) {
                console.log(`[counsel] auto-flagged proposal ${p.id} → ${r.session.id}`);
                dispatchCounselPositions(r.session.id);
              } else {
                break; // daily cap or validation — stop trying
              }
            }
          }

          // 3. Auto-clear sweep (env-gated, hard lane never auto-clears).
          const n = autoClearCounselPolls();
          if (n > 0) console.log(`[counsel] auto-cleared ${n} poll(s)`);
        } catch (e: any) {
          console.warn('[counsel] sweep failed:', String(e?.message || e).slice(0, 160));
        }
      };

      // ── Counsel lifecycle advancer ─────────────────────────────────
      // Sessions self-drive positions → rebuttal → synthesis → poll with
      // no manual API pokes. 30s cadence; every check is an idempotent
      // file-state read. Rounds close when every auto-file member has
      // filed OR the round deadline (POSITION_TIMEOUT_MS) hits — manual
      // members (user/devin/file-drop) never block advancement.
      const COUNSEL_ADVANCE_MS = 30_000;
      const PERSONA_REDISPATCH_MS = 120_000;
      const MAX_AUTO_SYNTHESIS = 3;
      const SYNTHESIS_STALE_MS = 90_000;
      const lastPersonaDispatch = new Map<string, number>();

      /** Members expected to auto-file a position this round: consoles
       *  with a registered counsel_position worker + attached personas. */
      const counselExpectedMembers = (s: any): Set<string> => {
        const ids = new Set<string>();
        for (const c of COUNSEL_CONSOLES) if (c.autoFiles && s.members.includes(c.id)) ids.add(c.id);
        for (const p of s.personas || []) if (s.members.includes(p.id)) ids.add(p.id);
        return ids;
      };

      const counselRoundComplete = (s: any, round: 1 | 2): boolean => {
        const filed = new Set(s.positions.filter((p: any) => p.round === round).map((p: any) => p.member));
        for (const m of counselExpectedMembers(s)) if (!filed.has(m)) return false;
        return true;
      };

      const submitPersonaBatch = (s: any, round: 1 | 2) => {
        const key = `${s.id}:R${round}`;
        const last = lastPersonaDispatch.get(key) || 0;
        if (Date.now() - last < PERSONA_REDISPATCH_MS) return;
        lastPersonaDispatch.set(key, Date.now());
        const pending = (s.personas || []).filter(
          (p: any) => s.members.includes(p.id) && !s.positions.some((x: any) => x.member === p.id && x.round === round),
        );
        if (!pending.length) return;
        agentRuntime.submitTask('strategist' as any, 'counsel_persona_positions',
          `Persona panel ${s.id} R${round}: ${String(s.question || '').slice(0, 60)}`,
          { sessionId: s.id });
      };

      const counselAdvancer = async () => {
        try {
          const now = Date.now();
          for (const s of listCounselSessions({ status: 'positions' })) {
            const personaGenPending = (s.personaCount || 0) > 0 && !s.personas?.length;
            const deadlineHit = now > s.positionDeadline;
            const allFiled = counselRoundComplete(s, 1);
            // Persona-gen grace: don't close R1 early while the panel is
            // still being generated — its members would miss round 1.
            if ((!allFiled && !deadlineHit) || (personaGenPending && !deadlineHit)) {
              submitPersonaBatch(s, 1);
              continue;
            }
            const r = openRebuttal(s.id);
            if (r.ok) {
              console.log(`[counsel] ${s.id} round 1 closed (${allFiled ? 'all filed' : 'deadline'}) → rebuttal`);
              dispatchCounselPositions(s.id);
            }
          }
          for (const s of listCounselSessions({ status: 'rebuttal' })) {
            const rebuttalDeadline = (s.rebuttalOpenAt || s.updatedAt) + POSITION_TIMEOUT_MS;
            const deadlineHit = now > rebuttalDeadline;
            const allFiled = counselRoundComplete(s, 2);
            if (!allFiled && !deadlineHit) {
              submitPersonaBatch(s, 2);
              continue;
            }
            const r = closeRebuttal(s.id);
            if (r.ok) {
              console.log(`[counsel] ${s.id} rebuttal closed (${allFiled ? 'all filed' : 'deadline'}) → synthesis`);
              agentRuntime.submitTask('strategist' as any, 'counsel_synthesize',
                `Synthesize counsel ${s.id}: ${String(s.question || '').slice(0, 60)}`,
                { sessionId: s.id });
            }
          }
          for (const s of listCounselSessions({ status: 'synthesis' })) {
            if (s.synthesis || now - s.updatedAt < SYNTHESIS_STALE_MS) continue;
            if ((s.synthesisAttempts || 0) >= MAX_AUTO_SYNTHESIS) continue;
            noteSynthesisAttempt(s.id);
            agentRuntime.submitTask('strategist' as any, 'counsel_synthesize',
              `Synthesize counsel ${s.id}: ${String(s.question || '').slice(0, 60)}`,
              { sessionId: s.id });
          }
        } catch (e: any) {
          console.warn('[counsel] advancer failed:', String(e?.message || e).slice(0, 160));
        }
      };
      const counselAdvancerTimer = setInterval(() => { counselAdvancer().catch(() => { }); }, COUNSEL_ADVANCE_MS) as any;
      counselAdvancerTimer.unref?.();

      const ambientDiskTrend = (pct: number) => {
        if (pct < 0) return;
        healthState.diskSamples.push({ ts: Date.now(), pct });
        const cutoff = Date.now() - 24 * 3600 * 1000;
        const recent = healthState.diskSamples.filter((s) => s.ts > cutoff);
        if (recent.length < 10) return;
        const first = recent[0];
        const last = recent[recent.length - 1];
        const hours = (last.ts - first.ts) / 3600_000;
        if (hours < 12) return;
        const slopePerDay = ((last.pct - first.pct) / hours) * 24;
        if (slopePerDay > 1.5 && !ambientRecentKind('system', 12 * 3600 * 1000)) {
          ambientPush('system', `Server disk is trending upward — about ${slopePerDay.toFixed(1)} percent per day. Worth planning cleanup.`);
        }
      };

      // ── Daily jobs (sleep-time compute): consolidation, brief, self-test ──
      const ptParts = () => {
        const tz = process.env.CORTEX_TZ || 'America/Los_Angeles';
        const parts = new Intl.DateTimeFormat('en-CA', {
          timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false,
        }).formatToParts(new Date());
        const get = (t: string) => parts.find((p) => p.type === t)?.value || '';
        return { date: `${get('year')}-${get('month')}-${get('day')}`, hour: parseInt(get('hour'), 10) };
      };
      const DAILY_FILE = path.join(process.cwd(), '.cache', 'cortex-ambient-daily.json');
      const dailyState: Record<string, string> = (() => {
        try { return JSON.parse(fsSync.readFileSync(DAILY_FILE, 'utf8')); } catch { return {}; }
      })();
      const saveDaily = () => { try { fsSync.writeFileSync(DAILY_FILE, JSON.stringify(dailyState)); } catch { } };

      const llmComplete = async (system: string, user: string, maxTokens = 1200): Promise<string | null> => {
        // Walk the whole openai-protocol provider chain — a single dead
        // provider must not silence every ambient LLM call.
        const providers = aiProviders.filter((p) => (p.protocol || 'openai') === 'openai');
        for (const provider of providers) {
        const keyPool = provider.keys && provider.keys.length > 0 ? provider.keys : (provider.backupKey ? [provider.key, provider.backupKey] : [provider.key]);
        for (let keyIdx = 0; keyIdx < keyPool.length; keyIdx++) {
          const currentKey = keyPool[keyIdx];
          const llmT0 = Date.now();
          try {
            const res = await fetch(provider.url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${currentKey}` },
              body: JSON.stringify({
                model: provider.model, temperature: 0.4, max_tokens: maxTokens,
                messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
              }),
              signal: AbortSignal.timeout(60000),
            });
            if (res && res.ok) {
              const data: any = await res.json();
              const lu: any = data?.usage || {};
              recordLLMTrace({
                provider: provider.name, model: provider.model, kind: 'ambient-complete',
                status: res.status, latencyMs: Date.now() - llmT0,
                tokensIn: Number(lu.prompt_tokens ?? lu.input_tokens) || undefined,
                tokensOut: Number(lu.completion_tokens ?? lu.output_tokens) || undefined,
              });
              const msg = data?.choices?.[0]?.message || {};
              const content = String(msg.content || '').trim();
              return content || null;
            }
            recordLLMTrace({ provider: provider.name, model: provider.model, kind: 'ambient-complete', status: res?.status ?? 'error', latencyMs: Date.now() - llmT0 });
            if (res && !res.ok && (res.status === 401 || res.status === 402 || res.status === 403 || res.status === 429) && keyIdx < keyPool.length - 1) {
              continue;
            }
            break;
          } catch (e: any) {
            recordLLMTrace({ provider: provider.name, model: provider.model, kind: 'ambient-complete', status: 'error', latencyMs: Date.now() - llmT0, error: String(e?.message || e).slice(0, 200) });
            if (keyIdx < keyPool.length - 1) continue;
            break;
          }
        }
        }
        return null;
      };

      const runMemoryConsolidation = async (date: string) => {
        try {
          const histFile = path.join(process.cwd(), '.cache', 'cortex_chat_history.json');
          if (!fsSync.existsSync(histFile)) return;
          const parsed = JSON.parse(fsSync.readFileSync(histFile, 'utf8'));
          const msgs = Array.isArray(parsed.messages) ? parsed.messages : [];
          const recent = msgs.slice(-200);
          if (recent.length < 4) return;
          const transcript = recent
            .map((m: any) => `[${m.role || '?'}] ${String(m.content || m.text || '').slice(0, 500)}`)
            .join('\n').slice(0, 24000);
          const out = await llmComplete(
            'You are Cortex\'s memory consolidator. Produce a Markdown daily note for an Obsidian vault. Sections: ## Summary, ## Key Decisions, ## Action Items (checkbox list), ## Open Threads. Be terse and factual. Output Markdown only.',
            `Consolidate this conversation history into a daily note. Date: ${date}.\n\n${transcript}`,
            1400,
          );
          if (!out) return;
          const vaultDir = path.join(os.homedir(), '.cortex', 'vault', '01 - Daily Notes');
          fsSync.mkdirSync(vaultDir, { recursive: true });
          fsSync.writeFileSync(path.join(vaultDir, `${date}.md`), `# ${date} — Cortex Consolidation\n\n${out.trim()}\n`);
          const items = (out.match(/-\s*\[[ xX]?\]/g) || []).length;
          ambientPush('ambient', `Overnight consolidation complete — I summarized ${recent.length} messages into today's vault note${items ? ` and captured about ${items} action items` : ''}.`, { ping: true });
        } catch (e: any) {
          console.warn('[ambient] consolidation failed:', e?.message);
        }
      };

      const runMorningBrief = async (date: string) => {
        try {
          const overnight = (() => {
            try {
              const cutoff = Date.now() - 14 * 3600 * 1000;
              return fsSync.readFileSync(AMBIENT_FILE, 'utf8').split('\n').filter(Boolean)
                .map((l: string) => { try { return JSON.parse(l); } catch { return null; } })
                .filter((i: any) => i && i.ts > cutoff).slice(-12)
                .map((i: any) => `- ${i.text}`).join('\n');
            } catch { return ''; }
          })();
          const out = await llmComplete(
            'You are Cortex greeting your user good morning. One or two short spoken sentences, max 35 words. Mention anything noteworthy from overnight (services, consolidation, disk, security). Warm but terse. No markdown, no lists — this will be spoken aloud.',
            `Date: ${date}\nVitals: ${JSON.stringify(ambientVitals())}\nEdge auth failures today: ${healthState.authFails}\nOvernight notices:\n${overnight || '(none)'}`,
            800,
          );
          if (out) ambientPush('ambient', out.trim(), { ping: true });
        } catch { }
      };

      const runSelfTest = () => {
        // Primary nightly check: the cortex typecheck gate — fast and has no
        // port/env dependencies, so it can't false-positive on the VM
        // (verify:cortex's hermes test needs :18880, which Hermes occupies).
        const onDone = (label: string) => (err: any, stdout: string, stderr: string) => {
          if (err) {
            const tail = String(stderr || stdout || '').split('\n').filter(Boolean).slice(-8).join(' ').slice(0, 300);
            ambientPush('system', `Nightly Cortex self-test (${label}) failed — ${tail || err.message}`);
          }
        };
        try {
          execFile('npm', ['run', 'guard:cortex-typecheck'], {
            cwd: process.cwd(), timeout: 5 * 60 * 1000, env: { ...process.env },
          }, onDone('typecheck'));
          if (process.env.CORTEX_OVERNIGHT_FULL_TEST === '1') {
            execFile('npm', ['run', 'verify:cortex'], {
              cwd: process.cwd(), timeout: 10 * 60 * 1000, env: { ...process.env },
            }, onDone('verify:cortex'));
          }
        } catch { }
      };

      const ambientDaily = async () => {
        const { date, hour } = ptParts();
        const consolidateHour = parseInt(process.env.CORTEX_CONSOLIDATE_HOUR || '3', 10);
        const briefHour = parseInt(process.env.CORTEX_BRIEF_HOUR || '6', 10);
        const selftestHour = parseInt(process.env.CORTEX_SELFTEST_HOUR || '4', 10);
        if (hour === consolidateHour && dailyState.consolidation !== date) {
          dailyState.consolidation = date; saveDaily();
          await runMemoryConsolidation(date);
        }
        if (hour === briefHour && dailyState.brief !== date) {
          dailyState.brief = date; saveDaily();
          await runMorningBrief(date);
        }
        if (hour === selftestHour && dailyState.selftest !== date && process.env.CORTEX_OVERNIGHT_SELFTEST !== '0') {
          dailyState.selftest = date; saveDaily();
          runSelfTest();
        }
        const resilienceHour = parseInt(process.env.CORTEX_RESILIENCE_HOUR || '5', 10);
        if (hour === resilienceHour && dailyState.resilience !== date) {
          dailyState.resilience = date; saveDaily();
          runResilienceHarness().then((r) => {
            if (!r.pass) {
              ambientPush('system', `Resilience harness FAILED overnight — SLO regressions: ${r.slos.filter((x) => !x.pass).map((x) => `${x.name} (${x.actual})`).join('; ')}`, { ping: true });
            }
          }).catch(() => {});
        }
      };

      const ambientTick = async () => {
        try {
          const v = ambientVitals();
          ambientDiskTrend(v.diskUsedPct);
          if (v.diskUsedPct >= 85 && !ambientRecentKind('system', 6 * 3600 * 1000)) {
            ambientPush('system', `Heads up — server disk usage is at ${v.diskUsedPct} percent. Worth a cleanup soon.`);
          }
          if (v.memUsedPct >= 92 && !ambientRecentKind('system', 6 * 3600 * 1000)) {
            ambientPush('system', `Memory pressure is high on the Cortex server — ${v.memUsedPct} percent used.`);
          }
          if (healthState.authFails > 100 && !ambientRecentKind('system', 24 * 3600 * 1000)) {
            ambientPush('system', `Edge gate recorded ${healthState.authFails} unauthorized attempts today — possible probing of the public URL.`);
          }
          await ambientServiceCheck();
          await ambientWorldStateCheck();
          await counselSweep();
          await ambientLLMObserve();
          await ambientDaily();
        } catch { }
      };

      // ── Voice + self surface routes: call bridge → learned-skills ──
      // Extracted to src/server/cortex-voice-routes.ts.
      registerCortexVoiceRoutes(server, {
        agentCors: (req: any, res: any) => agentCors(req, res),
        innerVoiceFeed, innerVoiceLog, unheardContact,
        sleepWorkPass, synthesizeHerVoice, learnSkillPipeline, queueDirectReply,
      });

      if (process.env.CORTEX_AMBIENT !== '0') {
        const first = setTimeout(() => { ambientTick().catch(() => { }); }, 90_000) as any;
        first.unref?.();
        const ambientTimer = setInterval(() => { ambientTick().catch(() => { }); }, AMBIENT_TICK_MS) as any;
        ambientTimer.unref?.();
        console.info('[ambient] proactive notice queue enabled — 10m cadence, GET /api/cortex/ambient/pending');
      }

      // ── Neural Weight Keep-Warm Daemon (Unified RAM Anti-Pageout) ──
      const KEEP_WARM_CADENCE_MS = 10 * 60 * 1000;
      const keepWarmRegistry = {
        lastRun: 0,
        services: {} as Record<string, { lastPing: number; ok: boolean; latencyMs: number; error?: string }>,
      };

      const runNeuralKeepWarm = async () => {
        keepWarmRegistry.lastRun = Date.now();
        const targets = [
          { name: 'kokoro-tts', url: kokoroTtsUrl ? `${kokoroTtsUrl}/v1/models` : 'http://127.0.0.1:8880/v1/models' },
          { name: 'voicestudio-tts', url: voiceStudioUrl ? `${voiceStudioUrl}/v1/models` : 'http://127.0.0.1:3900/v1/models' },
          { name: 'ollama-brain', url: 'http://127.0.0.1:11434/api/tags' },
          { name: 'free-claude-code', url: 'http://127.0.0.1:8082/health' },
          // Pocket TTS (:8911) serves the `cortana` conversational voice.
          // A bare health ping doesn't load synthesis weights — a tiny real
          // POST does, so the first voice turn doesn't pay a multi-second
          // cold start. 10-min cadence keeps it resident at negligible cost.
          ...(cortanaPocketUrl ? [{
            name: 'cortana-pocket-tts',
            url: `${cortanaPocketUrl}/tts`,
            method: 'POST' as const,
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: 'text=hi',
          }] : []),
        ];

        for (const target of targets) {
          const t0 = performance.now();
          try {
            recordConnectionAudit(target.url, '/api/cortex/daemon/keep-warm', (target as any).method || 'GET');
            const res = await fetch(target.url, {
              method: (target as any).method || 'GET',
              headers: (target as any).headers,
              body: (target as any).body,
              signal: AbortSignal.timeout((target as any).method === 'POST' ? 20000 : 2000),
            });
            const latencyMs = Math.round(performance.now() - t0);
            keepWarmRegistry.services[target.name] = {
              lastPing: Date.now(),
              ok: res.ok,
              latencyMs,
            };
          } catch (err: any) {
            const latencyMs = Math.round(performance.now() - t0);
            keepWarmRegistry.services[target.name] = {
              lastPing: Date.now(),
              ok: false,
              latencyMs,
              error: err.name === 'TimeoutError' ? 'Timeout' : err.message || 'Offline',
            };
          }
        }

        // Dead-man's-switch: HEALTHCHECKS_PING_URL points at a healthchecks.io
        // (or compatible) check. Success pings the base URL every cadence;
        // any failed service pings /fail so a silently-dead neural stack
        // pages instead of rotting. Fully fail-soft — monitoring never
        // breaks the daemon.
        const hcUrl = process.env.HEALTHCHECKS_PING_URL;
        if (hcUrl) {
          const allOk = Object.values(keepWarmRegistry.services).every((s) => s.ok);
          try {
            void fetch(allOk ? hcUrl : `${hcUrl.replace(/\/+$/, '')}/fail`, {
              method: 'POST',
              signal: AbortSignal.timeout(3000),
            }).catch(() => {});
          } catch {}
        }
      };

      if (process.env.CORTEX_KEEP_WARM !== '0') {
        const firstWarm = setTimeout(() => { runNeuralKeepWarm().catch(() => { }); }, 15_000) as any;
        firstWarm.unref?.();
        const keepWarmTimer = setInterval(() => { runNeuralKeepWarm().catch(() => { }); }, KEEP_WARM_CADENCE_MS) as any;
        keepWarmTimer.unref?.();
        console.info('[keep-warm] neural RAM keep-warm daemon active (10m interval) — Kokoro / VoiceStudio / Ollama / FCC');
      }

      // Canary battery — standing red team measuring memory-vs-reality
      // drift. First run 15min post-boot (lets providers warm), then
      // every 6h. Disable with CORTEX_CANARY=0.
      if (process.env.CORTEX_CANARY !== '0') {
        const canaryPort = process.env.PORT ? parseInt(process.env.PORT, 10) : 5173;
        const firstCanary = setTimeout(() => { runCanary(canaryPort).catch(() => { }); }, 15 * 60_000) as any;
        firstCanary.unref?.();
        const canaryTimer = setInterval(() => { runCanary(canaryPort).catch(() => { }); }, 6 * 3600_000) as any;
        canaryTimer.unref?.();
        console.info('[canary] epistemic drift probes armed — first run in 15m, then 6h cadence');
      }

      const isAllowedOrigin = (origin: string | undefined, hostHeader: string | undefined): boolean => {
        if (!origin) return true; // Local server-to-server or non-browser client
        try {
          const u = new URL(origin);
          if (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]') {
            return true;
          }
          if (hostHeader) {
            const hostOnly = hostHeader.split(':')[0];
            if ((hostOnly === 'localhost' || hostOnly === '127.0.0.1' || hostOnly === '[::1]') && u.hostname === hostOnly) {
              return true;
            }
          }
          if (process.env.CORTEX_EDGE_TOKEN && u.hostname.endsWith('.trycloudflare.com')) {
            return true;
          }
          return false;
        } catch {
          return false;
        }
      };

      const setCortexCors = (req: any, res: any): boolean => {
        const origin = req.headers?.origin;
        if (!origin) return true;
        if (isAllowedOrigin(origin, req.headers?.host)) {
          res.setHeader('Access-Control-Allow-Origin', origin);
          res.setHeader('Access-Control-Allow-Credentials', 'true');
          res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-cortex-key');
          res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
          return true;
        }
        return false;
      };

      server.middlewares.use('/api/cortex/daemon/keep-warm', async (req: any, res: any) => {
        res.setHeader('Content-Type', 'application/json');
        setCortexCors(req, res);
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        if (req.method === 'POST') {
          await runNeuralKeepWarm();
        }
        res.end(JSON.stringify({ ok: true, registry: keepWarmRegistry }));
      });

      // ── Airgap drill + vault graph routes ──
      // Extracted to src/server/cortex-ops-routes.ts.
      registerCortexOpsRoutes(server, { connectionAuditRing });

      // ── Ambient macOS context sensor ──
      // Extracted to src/server/cortex-ambient-context-route.ts.
      registerCortexAmbientContextRoute(server, { setCortexCors });

      // ── Vitals routes: world-state / vigilance / gev-url ──
      // Extracted to src/server/cortex-vitals-routes.ts.
      registerCortexVitalsRoutes(server, { setCortexCors });

      // ── Chat history / append / canary routes ──
      // Extracted to src/server/cortex-chat-routes.ts.
      registerCortexChatRoutes(server, { setCortexCors });

      // ── Strategic routes: review / dashboard / forecast-simulate ──
      // Extracted to src/server/cortex-strategic-routes.ts.
      registerCortexStrategicRoutes(server, { setCortexCors });

      // ── Cognition routes: interoceptive / libet / attention /
      // proprioception / world-model / plan / dream (+ their timers).
      // Extracted to src/server/cortex-cognition-routes.ts.
      registerCortexCognitionRoutes(server, {
        setCortexCors, jsonRes, readBody, agentRuntime, attentionPending, flushAttention,
      });

      // ── Dispatch + inbound-agent routes ──
      // Extracted to src/server/cortex-dispatch-routes.ts.
      registerCortexDispatchRoutes(server, { setCortexCors, aiProviders });

      // ── Consciousness surface routes: monologue → bus/state ──
      // Extracted to src/server/cortex-consciousness-routes.ts.
      registerCortexConsciousnessRoutes(server, { setCortexCors });

      // ── Periphery routes: viz bridge, lights, escalate, STT ──
      // Extracted to src/server/cortex-periphery-routes.ts.
      registerCortexPeripheryRoutes(server, { setCortexCors, resolveEnvKey });

      // ── Host-tools bridge: ToolArgSchemas + cortexToolsHandler ──
      // Extracted to src/server/cortex-tools-routes.ts.
      registerCortexToolsRoutes(server, { isAllowedOrigin, attentionPending, flushAttention });

      // ── Cortex analytics: SQL over llm-traces + eventlog JSONL via DuckDB ──
      // GET /api/cortex/analytics?dataset=traces|events&view=summary|rows&since=<ms>&limit=<n>
      server.middlewares.use('/api/cortex/analytics', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        const send = (code: number, payload: unknown) => {
          res.writeHead(code, {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': origin || '*',
            'Access-Control-Allow-Methods': 'GET, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type',
            'Vary': 'Origin',
          });
          // DuckDB returns BIGINT as JS BigInt — stringify would throw and
          // crash the dev server, so coerce to Number on the way out.
          res.end(JSON.stringify(payload, (_k, v) => (typeof v === 'bigint' ? Number(v) : v)));
        };
        if (req.method === 'OPTIONS') return send(204, {});
        if (req.method !== 'GET') return next();
        const url = new URL(req.url || '/', 'http://localhost');
        const dataset = url.searchParams.get('dataset') || 'traces';
        const view = url.searchParams.get('view') || 'summary';
        const sinceParam = url.searchParams.get('since');
        const sinceMs = sinceParam != null ? Number(sinceParam) : undefined;
        const limit = Number(url.searchParams.get('limit') || '50') || 50;
        const run = dataset === 'events'
          ? eventSummary(sinceMs, limit)
          : (view === 'rows' ? traceRows(sinceMs, limit) : traceSummary(sinceMs, limit));
        run.then((result) => send(result.ok ? 200 : 500, result));
      });

      // ── TTS proxy: browser → Kokoro EC2 / VoiceStudio MLX / Pocket TTS ────────────────
      const ttsHandler = (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type',
          });
          return res.end();
        }
        if (req.method !== 'POST') return next();

        let body = '';
        req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
        req.on('end', async () => {
          try {
            const parsed = JSON.parse(body || '{}');
            if (parsed && typeof parsed === 'object' && parsed.kind === 'tts_rum') {
              res.writeHead(204, {
                'Access-Control-Allow-Origin': '*',
                'Cache-Control': 'no-store',
              });
              return res.end();
            }
            // TTS latency instrumentation — one line per synthesis request so
            // voice-turn delays are diagnosable from the dev log.
            const ttsStartMs = Date.now();
            // Headers passed via writeHead() bypass res.getHeader() —
            // snapshot them so the latency log names the real engine.
            const ttsLogHdrs: Record<string, string> = {};
            const __ttsWh = res.writeHead.bind(res);
            (res as any).writeHead = (...args: any[]) => {
              try {
                const h = args.find((a) => a && typeof a === 'object' && !Array.isArray(a));
                if (h) for (const [k, v] of Object.entries(h)) ttsLogHdrs[k.toLowerCase()] = String(v);
              } catch { }
              return __ttsWh(...args);
            };
            const __ttsEnd = res.end.bind(res);
            (res as any).end = (...args: any[]) => {
              try {
                const engine = res.getHeader('X-TTS-Engine') || ttsLogHdrs['x-tts-engine'] || 'unknown';
                console.info(`[tts] ${String(parsed.voice || 'default')} engine=${engine} ${Date.now() - ttsStartMs}ms`);
              } catch { }
              return __ttsEnd(...args);
            };
            // TTS capture tap: when .cortex-runtime/tts-capture.enabled
            // exists, tee every synthesized WAV to tts-capture/ so agent
            // debugging can inspect exactly what Cortex said (and through
            // which engine/voice). Toggle by creating/deleting the flag
            // file — no client changes, zero cost when off.
            try {
              const captureFlag = path.join(process.cwd(), '.cortex-runtime', 'tts-capture.enabled');
              if (fsSync.existsSync(captureFlag)) {
                const chunks: Buffer[] = [];
                // Headers passed via writeHead() bypass res.getHeader() —
                // snapshot them so capture filenames carry engine/voice.
                const whdrs: Record<string, string> = {};
                const __wh = res.writeHead.bind(res);
                (res as any).writeHead = (...args: any[]) => {
                  try {
                    const h = args.find((a) => a && typeof a === 'object' && !Array.isArray(a));
                    if (h) for (const [k, v] of Object.entries(h)) whdrs[k.toLowerCase()] = String(v);
                  } catch { }
                  return __wh(...args);
                };
                const __write = res.write.bind(res);
                (res as any).write = (chunk: any, ...rest: any[]) => {
                  try { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); } catch { }
                  return __write(chunk, ...rest);
                };
                const __end2 = (res as any).end;
                (res as any).end = (...args: any[]) => {
                  try {
                    const dir = path.join(process.cwd(), '.cortex-runtime', 'tts-capture');
                    fsSync.mkdirSync(dir, { recursive: true });
                    const engine = String(res.getHeader('X-TTS-Engine') || whdrs['x-tts-engine'] || 'unknown').replace(/[^a-z0-9-]/gi, '');
                    const voice = String(res.getHeader('X-TTS-Voice') || whdrs['x-tts-voice'] || 'unknown').replace(/[^a-z0-9_-]/gi, '');
                    const safeText = String(text || '').replace(/[^a-z0-9]+/gi, '-').slice(0, 40);
                    fsSync.writeFileSync(path.join(dir, `${Date.now()}-${engine}-${voice}-${safeText}.wav`), Buffer.concat(chunks));
                  } catch { }
                  return __end2(...args);
                };
              }
            } catch { }
            const { text: rawText, speed } = parsed;
            // Crew-pinned default voice when the caller doesn't specify one.
            const voice = parsed.voice || loadVoiceConfig().defaultVoice || undefined;
            // Speakable-text pass: identifiers, acronyms, symbols, markup →
            // forms every TTS provider pronounces correctly. Applied once
            // here so Pocket/Kokoro/F5 all benefit.
            const text = normalizeForSpeech(String(rawText || ''));

            // VoiceStudio MLX CSM-1B local neural zero-shot voice cloning (:3900)
            const isVoiceStudioRequested =
              parsed.provider === 'voicestudio' ||
              voice === 'voicestudio' ||
              voice === 'cloned' ||
              voice === 'jarvis';

            if (voiceStudioUrl && isVoiceStudioRequested) {
              try {
                recordConnectionAudit(`${voiceStudioUrl}/v1/audio/speech`, '/api/cortex/tts');
                const vsRes = await fetch(`${voiceStudioUrl}/v1/audio/speech`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    model: parsed.model || 'mlx-community/csm-1b-8bit',
                    input: text,
                    voice: voice || 'jarvis',
                    speed: typeof speed === 'number' ? Math.max(0.5, Math.min(speed, 2.0)) : 1.0,
                  }),
                  signal: AbortSignal.timeout(15000),
                });
                if (vsRes.ok) {
                  const buf = Buffer.from(await vsRes.arrayBuffer());
                  res.writeHead(200, {
                    'Content-Type': vsRes.headers.get('content-type') || 'audio/wav',
                    'Content-Length': buf.byteLength.toString(),
                    'Cache-Control': 'no-store',
                    'X-TTS-Engine': 'voicestudio',
                    'X-TTS-Voice': voice || 'jarvis',
                  });
                  return res.end(buf);
                }
              } catch (vsErr: any) {
                console.warn('[dev-proxy] VoiceStudio TTS failed, falling back:', vsErr.message);
              }
            }

            // Chatterbox Turbo via mlx-audio server (:8920) — expressive
            // zero-shot TTS with exaggeration/cfg controls. Opt-in voices:
            // 'chatterbox', 'cortex-emotive', or provider='chatterbox'.
            const isChatterboxRequested =
              parsed.provider === 'chatterbox' ||
              voice === 'chatterbox' ||
              voice === 'cortex-emotive' ||
              voice === 'cortex_emotive';

            if (mlxAudioUrl && isChatterboxRequested) {
              try {
                // Chatterbox is a lazy sidecar — wake it (opt-in voice can
                // absorb the cold start) before attempting synthesis.
                await ensureSidecar('chatterbox-tts', 60_000);
                recordConnectionAudit(`${mlxAudioUrl}/v1/audio/speech`, '/api/cortex/tts');
                const cbRes = await fetch(`${mlxAudioUrl}/v1/audio/speech`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    model: parsed.model || 'mlx-community/chatterbox-turbo-8bit',
                    input: text,
                    voice: typeof parsed.chatterbox_voice === 'string' ? parsed.chatterbox_voice : undefined,
                    response_format: 'wav',
                    speed: typeof speed === 'number' ? Math.max(0.5, Math.min(speed, 2.0)) : 1.0,
                    exaggeration: typeof parsed.exaggeration === 'number' ? parsed.exaggeration : 0.5,
                    cfg_weight: typeof parsed.cfg_weight === 'number' ? parsed.cfg_weight : 0.5,
                  }),
                  signal: AbortSignal.timeout(30000),
                });
                if (cbRes.ok) {
                  const buf = Buffer.from(await cbRes.arrayBuffer());
                  if (buf.length > 200) {
                    res.writeHead(200, {
                      'Content-Type': cbRes.headers.get('content-type') || 'audio/wav',
                      'Content-Length': buf.byteLength.toString(),
                      'Cache-Control': 'no-store',
                      'X-TTS-Engine': 'chatterbox-mlx',
                      'X-TTS-Voice': voice || 'chatterbox',
                    });
                    return res.end(buf);
                  }
                } else {
                  console.warn('[dev-proxy] Chatterbox TTS returned', cbRes.status);
                }
              } catch (cbErr: any) {
                console.warn('[dev-proxy] Chatterbox TTS failed:', cbErr.message);
              }
            }

            // Cortana voices split two ways:
            //  - Conversational cortana* → Pocket TTS clone (:8911, ~2s, voice-cloned
            //    from l03_0070 Halo 2 stem via --default-voice).
            //  - Render ids (cortana_clone|cortana_h2|cortana_holo|provider=cortana)
            //    → F5-TTS → RVC Halo2 → Comlink DSP (:8910, ~60s, broadcast quality).
            const isCortanaRenderRequested =
              parsed.provider === 'cortana' ||
              voice === 'cortana_clone' || voice === 'cortana_h2' || voice === 'cortana_holo';
            const isCortanaVoiceRequested =
              typeof voice === 'string' && voice.startsWith('cortana');

            // Conversational cortana* → Pocket TTS clone. Default voice is
            // the remote oracle tunnel (:18911 → oracle :8911); persona and
            // emotion-conditioned voices use the LOCAL emotion instance
            // (:8912) so voice_url files on localhost are reachable.
            const CORTANA_EMOTION_VOICES = new Set(['cortana_tactical', 'cortana_curious', 'cortana_ce']);
            // HER_EMOTION_PROSODY voice names (cortana_tender…) carry
            // localhost voice_url embeddings — same locality requirement.
            const isHerEmotionVoice = typeof voice === 'string'
              && !!HER_EMOTION_PROSODY && Object.values(HER_EMOTION_PROSODY).some((p) => p.voice === voice);
            // voice_url conditioning only works when the pocket server can
            // reach the file — CORTANA_POCKET_URL may point at the remote
            // oracle tunnel, which can't see localhost:5173. Emotion voice
            // requests therefore always route to the LOCAL emotion instance.
            const hasLocalVoiceUrl = typeof parsed.voice_url === 'string'
              && /^http:\/\/127\.0\.0\.1:\d+\/api\/cortex\/voice-file\//.test(parsed.voice_url);
            const cortanaPocketTarget =
              (hasLocalVoiceUrl || isHerEmotionVoice || (typeof voice === 'string' && CORTANA_EMOTION_VOICES.has(voice))) && cortanaEmotionUrl
                ? cortanaEmotionUrl
                : cortanaPocketUrl;

            if (cortanaPocketTarget && isCortanaVoiceRequested && !isCortanaRenderRequested) {
              const cpCacheKey = ttsCacheKey(`pocket:${cortanaPocketTarget}`, voice || 'cortana', speed, text);
              const cpCached = ttsCacheGet(cpCacheKey);
              if (cpCached) {
                res.writeHead(200, {
                  'Content-Type': 'audio/wav',
                  'Content-Length': cpCached.byteLength.toString(),
                  'Cache-Control': 'no-store',
                  'X-TTS-Cache': 'hit',
                  'X-TTS-Engine': 'pocket-clone',
                  'X-TTS-Voice': voice || 'cortana',
                  'X-TTS-Upstream': cortanaPocketTarget,
                });
                return res.end(cpCached);
              }
              try {
                recordConnectionAudit(`${cortanaPocketTarget}/tts`, '/api/cortex/tts');
                const cfd = new FormData();
                cfd.append('text', String(text || '').slice(0, 2000));
                // Per-utterance voice conditioning: pocket-tts accepts a
                // voice_url (built-in name, http(s):// or hf://). We only
                // honor URLs pointing back at our own voice-file endpoint
                // — the emotion .safetensors live there — so this can't be
                // abused as a generic fetch proxy.
                const requestedVoiceUrl = typeof parsed.voice_url === 'string' ? parsed.voice_url : '';
                if (/^http:\/\/127\.0\.0\.1:\d+\/api\/cortex\/voice-file\/[a-z0-9_-]+\.safetensors$/i.test(requestedVoiceUrl)) {
                  cfd.append('voice_url', requestedVoiceUrl);
                } else {
                  // Emotion voice names (cortana_tender etc.) auto-resolve
                  // to their .safetensors embedding — panel/visualizer
                  // speech paths only send {text, voice, speed}, so the
                  // mapping lives here where every TTS client benefits.
                  const emotionPros = HER_EMOTION_PROSODY && Object.values(HER_EMOTION_PROSODY)
                    .find((p) => p.voice === voice);
                  if (emotionPros?.voiceFile) {
                    const port = process.env.PORT ? parseInt(process.env.PORT, 10) : 5173;
                    cfd.append('voice_url', `http://127.0.0.1:${port}/api/cortex/voice-file/${emotionPros.voiceFile}`);
                  }
                }
                // Length-scaled timeout covers TIME-TO-HEADERS only.
                // pocket-tts sends headers ~150ms in, then streams the WAV
                // as it generates — a cold first sentence under host
                // saturation can take 15s+ to finish generating, and a
                // whole-request timeout kills the body mid-WAV. The client
                // sees a truncated stream → kills partial audio → re-speaks
                // via blob = the "restart + long pause" heard at the start
                // of cold responses. Disarm on headers; the body gets a
                // stall watchdog instead (no bytes for 30s = dead upstream).
                const cpTimeout = Math.min(55000, 18000 + String(text || '').length * 10);
                const cpAbort = new AbortController();
                const cpTimer = setTimeout(() => cpAbort.abort(), cpTimeout);
                cpTimer.unref?.();
                let cpRes: any;
                try {
                  cpRes = await fetch(`${cortanaPocketTarget}/tts`, {
                    method: 'POST', body: cfd, signal: cpAbort.signal,
                  });
                } catch (cpFetchErr) {
                  clearTimeout(cpTimer);
                  throw cpFetchErr;
                }
                clearTimeout(cpTimer);
                if (cpRes.ok) {
                  const upstreamType = cpRes.headers.get('content-type') || '';
                  // pocket-tts streams a WAV as it generates (TTFB ~150ms).
                  // Pipe it through chunked instead of buffering the whole
                  // utterance — this is the difference between ~0.5s and ~5s
                  // to first audio. Bytes are tee'd into the TTS cache so
                  // repeat phrases still hit.
                  if (upstreamType.includes('audio') && cpRes.body) {
                    res.writeHead(200, {
                      'Content-Type': upstreamType || 'audio/wav',
                      'Cache-Control': 'no-store',
                      'X-TTS-Cache': 'miss',
                      'X-TTS-Engine': 'pocket-clone',
                      'X-TTS-Voice': voice || 'cortana',
                      'X-TTS-Upstream': cortanaPocketTarget,
                    });
                    const teeChunks: Buffer[] = [];
                    let lastChunkAt = Date.now();
                    const stallWatch = setInterval(() => {
                      if (Date.now() - lastChunkAt > 30_000) cpAbort.abort();
                    }, 5_000);
                    stallWatch.unref?.();
                    try {
                      for await (const chunk of cpRes.body as any) {
                        lastChunkAt = Date.now();
                        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                        teeChunks.push(b);
                        res.write(b);
                      }
                      res.end();
                      const full = Buffer.concat(teeChunks);
                      if (full.length > 200 && full.slice(0, 4).toString('ascii') === 'RIFF') {
                        ttsCacheSet(cpCacheKey, full);
                      }
                    } catch {
                      // Destroy rather than end(): a graceful res.end()
                      // is indistinguishable from a completed WAV upstream
                      // (pocket-tts sends a placeholder data size, so the
                      // client can't detect short reads). Destroying the
                      // socket makes the client pump fail → markTruncated
                      // → clean re-speak instead of a silent mid-word cut.
                      try { res.destroy(); } catch { try { res.end(); } catch { } }
                    } finally {
                      clearInterval(stallWatch);
                    }
                    return;
                  }
                  // Non-streaming payload: bound the body read with a fresh
                  // abort budget on the same controller.
                  const bufTimer = setTimeout(() => cpAbort.abort(), 30000);
                  bufTimer.unref?.();
                  let buf: Buffer;
                  try {
                    buf = Buffer.from(await cpRes.arrayBuffer());
                  } finally {
                    clearTimeout(bufTimer);
                  }
                  if (buf.length > 200 && buf.slice(0, 4).toString('ascii') === 'RIFF') {
                    ttsCacheSet(cpCacheKey, buf);
                    res.writeHead(200, {
                      'Content-Type': 'audio/wav',
                      'Content-Length': buf.byteLength.toString(),
                      'Cache-Control': 'no-store',
                      'X-TTS-Cache': 'miss',
                      'X-TTS-Engine': 'pocket-clone',
                      'X-TTS-Voice': voice || 'cortana',
                      'X-TTS-Upstream': cortanaPocketTarget,
                    });
                    return res.end(buf);
                  }
                }
              } catch (cpErr: any) {
                console.warn('[dev-proxy] Cortana Pocket TTS failed, falling back:', cpErr.message);
              }
            }

            if (cortanaTtsUrl && isCortanaRenderRequested) {
              try {
                recordConnectionAudit(`${cortanaTtsUrl}/v1/audio/speech`, '/api/cortex/tts');
                const ctRes = await fetch(`${cortanaTtsUrl}/v1/audio/speech`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    model: 'cortana_h2',
                    input: text,
                    voice: voice || 'cortana_h2',
                    speed: typeof speed === 'number' ? Math.max(0.5, Math.min(speed, 2.0)) : 1.0,
                  }),
                  signal: AbortSignal.timeout(300000),
                });
                if (ctRes.ok) {
                  const buf = Buffer.from(await ctRes.arrayBuffer());
                  res.writeHead(200, {
                    'Content-Type': ctRes.headers.get('content-type') || 'audio/wav',
                    'Content-Length': buf.byteLength.toString(),
                    'Cache-Control': 'no-store',
                    'X-TTS-Engine': 'cortana-render',
                    'X-TTS-Voice': voice || 'cortana_h2',
                  });
                  return res.end(buf);
                }
              } catch (ctErr: any) {
                console.warn('[dev-proxy] Cortana clone TTS failed, falling back:', ctErr.message);
              }
            }

            // If Kokoro is available, try Kokoro
            if (kokoroTtsUrl) {
              try {
                const PRESETS: Record<string, string> = {
                  nexus: 'nexus', nexus_emphatic: 'nexus_emphatic',
                  nexus_query: 'nexus_query',
                  // Cortana clone engines (:8911/:8912) own these voices; if
                  // they fail, fall back to a FEMALE Kokoro voice — bm_lewis
                  // is male and was the "voice switched to a man mid-reply" bug.
                  cortana: 'af_sky',
                  cortana_ce: 'af_sky',
                  cortana_tactical: 'af_sky',
                  cortana_curious: 'af_sky',
                  aria: 'aria', commander: 'commander', professional: 'professional',
                  gentle: 'af_heart', playful: 'af_bella', natural: 'af_sky',
                };
                const resolvedVoice = PRESETS[voice] || voice || 'cortana';
                const isRealKokoroVoice = /^[a-z]{2}_[a-z]+$/.test(resolvedVoice);

                const kokoroCacheKey = ttsCacheKey('kokoro', resolvedVoice, speed, text);
                const kokoroCached = ttsCacheGet(kokoroCacheKey);
                if (kokoroCached) {
                  res.writeHead(200, {
                    'Content-Type': 'audio/wav',
                    'Content-Length': kokoroCached.byteLength.toString(),
                    'Cache-Control': 'no-store',
                    'X-TTS-Cache': 'hit',
                    'X-TTS-Engine': 'kokoro',
                    'X-TTS-Voice': resolvedVoice,
                  });
                  return res.end(kokoroCached);
                }

                recordConnectionAudit(`${kokoroTtsUrl}/v1/audio/speech`, '/api/cortex/tts');
                const upstream = await fetch(`${kokoroTtsUrl}/v1/audio/speech`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    model: isRealKokoroVoice ? 'kokoro-onnx' : 'kokoro',
                    input: text,
                    voice: resolvedVoice,
                    speed: typeof speed === 'number' ? Math.max(0.5, Math.min(speed, 2.0)) : 1.0,
                  }),
                  // Kokoro warm is ~0.8s; 8s covers cold model load without
                  // letting a hung upstream stall the whole voice turn.
                  signal: AbortSignal.timeout(8000),
                });

                if (upstream.ok) {
                  const buf = Buffer.from(await upstream.arrayBuffer());
                  if (buf.length > 200 && buf.slice(0, 4).toString('ascii') === 'RIFF') ttsCacheSet(kokoroCacheKey, buf);
                  res.writeHead(200, {
                    'Content-Type': upstream.headers.get('content-type') || 'audio/wav',
                    'Content-Length': buf.byteLength.toString(),
                    'Cache-Control': 'no-store',
                    'X-TTS-Cache': 'miss',
                    'X-TTS-Engine': 'kokoro',
                    'X-TTS-Voice': resolvedVoice,
                  });
                  return res.end(buf);
                }
              } catch (kokoroErr: any) {
                console.warn('[dev-proxy] Kokoro upstream failed, trying Pocket TTS:', kokoroErr.message);
              }
            }

            // Pocket TTS fallback (Kyutai, MIT, CPU-realtime, 100% free) —
            // keeps Cortex voiced when Kokoro is down. Default voice 'alba';
            // override with POCKET_TTS_VOICE. Runs on Oracle :8890.
            if (pocketTtsUrl) {
              try {
                const pfCacheKey = ttsCacheKey('pocket-fallback', pocketTtsVoice, speed, text);
                const pfCached = ttsCacheGet(pfCacheKey);
                if (pfCached) {
                  res.writeHead(200, {
                    'Content-Type': 'audio/wav',
                    'Content-Length': pfCached.byteLength.toString(),
                    'Cache-Control': 'no-store',
                    'X-TTS-Cache': 'hit',
                    'X-TTS-Engine': 'pocket',
                    'X-TTS-Voice': pocketTtsVoice,
                  });
                  return res.end(pfCached);
                }
                recordConnectionAudit(`${pocketTtsUrl}/tts`, '/api/cortex/tts');
                const fd = new FormData();
                fd.append('text', String(text || '').slice(0, 2000));
                fd.append('voice_url', pocketTtsVoice);
                const pRes = await fetch(`${pocketTtsUrl}/tts`, {
                  method: 'POST', body: fd, signal: AbortSignal.timeout(25000),
                });
                if (pRes.ok) {
                  const buf = Buffer.from(await pRes.arrayBuffer());
                  if (buf.length > 200 && buf.slice(0, 4).toString('ascii') === 'RIFF') {
                    ttsCacheSet(pfCacheKey, buf);
                    res.writeHead(200, {
                      'Content-Type': 'audio/wav',
                      'Content-Length': buf.byteLength.toString(),
                      'Cache-Control': 'no-store',
                      'X-TTS-Cache': 'miss',
                      'X-TTS-Engine': 'pocket',
                      'X-TTS-Voice': pocketTtsVoice,
                    });
                    return res.end(buf);
                  }
                }
              } catch (pErr: any) {
                console.warn('[dev-proxy] Pocket TTS fallback failed:', pErr.message);
              }
            }

            // Local fallback to VoiceStudio if Kokoro and Pocket both failed
            if (voiceStudioUrl && !isVoiceStudioRequested) {
              try {
                const vsCacheKey = ttsCacheKey('voicestudio', 'jarvis', 1.0, text);
                const vsCached = ttsCacheGet(vsCacheKey);
                if (vsCached) {
                  res.writeHead(200, {
                    'Content-Type': 'audio/wav',
                    'Content-Length': vsCached.byteLength.toString(),
                    'Cache-Control': 'no-store',
                    'X-TTS-Cache': 'hit',
                    'X-TTS-Engine': 'voicestudio',
                    'X-TTS-Voice': 'jarvis',
                  });
                  return res.end(vsCached);
                }
                recordConnectionAudit(`${voiceStudioUrl}/v1/audio/speech`, '/api/cortex/tts');
                const vsFallback = await fetch(`${voiceStudioUrl}/v1/audio/speech`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    model: 'mlx-community/csm-1b-8bit',
                    input: text,
                    voice: 'jarvis',
                    speed: 1.0,
                  }),
                  signal: AbortSignal.timeout(10000),
                });
                if (vsFallback.ok) {
                  const buf = Buffer.from(await vsFallback.arrayBuffer());
                  if (buf.length > 200 && buf.slice(0, 4).toString('ascii') === 'RIFF') ttsCacheSet(vsCacheKey, buf);
                  res.writeHead(200, {
                    'Content-Type': vsFallback.headers.get('content-type') || 'audio/wav',
                    'Content-Length': buf.byteLength.toString(),
                    'Cache-Control': 'no-store',
                    'X-TTS-Cache': 'miss',
                    'X-TTS-Engine': 'voicestudio',
                    'X-TTS-Voice': 'jarvis',
                  });
                  return res.end(buf);
                }
              } catch { }
            }

            // All neural TTS down — client falls back to browser
            // SpeechSynthesis so Cortex never goes mute.
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'TTS unavailable', code: 'UNREACHABLE' }));
          } catch (err: any) {
            console.error('[dev-proxy] TTS error:', err.message);
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message, code: 'UNREACHABLE' }));
          }
        });
      };

      // TTS engine status — pings every configured voice engine's /health
      // in parallel and reports the voice→engine routing map so the Foundry
      // VOICE panel can show live truth instead of assuming config = reality.
      server.middlewares.use('/api/cortex/tts/status', async (req: any, res: any, next: any) => {
        if (req.method !== 'GET') return next();
        agentCors(req, res);
        const engines = [
          { id: 'kokoro', url: kokoroTtsUrl, role: 'fallback voices (gentle/playful/natural/professional/commander)' },
          { id: 'pocket', url: pocketTtsUrl, role: 'generic pocket fallback' },
          { id: 'voicestudio', url: voiceStudioUrl, role: 'voice studio' },
          { id: 'cortana-render', url: cortanaTtsUrl, role: 'render ids: cortana_clone/h2/holo (~60s broadcast)' },
          { id: 'cortana-chat', url: cortanaPocketUrl, role: 'conversational cortana (~2s)' },
          { id: 'cortana-emotion', url: cortanaEmotionUrl, role: 'cortana_tactical/curious/ce personas' },
        ].filter((e) => e.url);
        const probe = async (e: any) => {
          const t0 = Date.now();
          try {
            const r = await fetch(`${e.url}/health`, { signal: AbortSignal.timeout(2500) });
            const body = await r.text().catch(() => '');
            return { ...e, healthy: r.ok, ms: Date.now() - t0, detail: body.slice(0, 120) };
          } catch (err: any) {
            return { ...e, healthy: false, ms: Date.now() - t0, detail: err?.message || 'unreachable' };
          }
        };
        const results = await Promise.all(engines.map(probe));
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({
          ok: true,
          voices: [
            { id: 'cortana', label: 'Cortana (Halo CE — Wry Banter)', engine: 'cortana-chat' },
            { id: 'cortana_tactical', label: 'Cortana Tactical', engine: 'cortana-emotion' },
            { id: 'cortana_curious', label: 'Cortana Curious', engine: 'cortana-emotion' },
            { id: 'cortana_ce', label: 'Cortana Close Encounters', engine: 'cortana-emotion' },
            { id: 'cortana_clone', label: 'Cortana Render Clone', engine: 'cortana-render' },
            { id: 'commander', label: 'Commander', engine: 'kokoro' },
            { id: 'gentle', label: 'Gentle', engine: 'kokoro' },
            { id: 'playful', label: 'Playful', engine: 'kokoro' },
            { id: 'natural', label: 'Natural', engine: 'kokoro' },
            { id: 'professional', label: 'Professional', engine: 'kokoro' },
          ],
          engines: results,
        }));
      });

      // Voice config — read/set the Crew-pinned default voice.
      server.middlewares.use('/api/cortex/tts/config', (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': req.headers.origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        agentCors(req, res);
        if (req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          return res.end(JSON.stringify({ ok: true, ...loadVoiceConfig() }));
        }
        if (req.method === 'POST') {
          let body = '';
          req.on('data', (c: any) => { body += c; if (body.length > 4000) req.destroy(); });
          req.on('end', () => {
            try {
              const parsed = JSON.parse(body || '{}');
              const cfg = loadVoiceConfig();
              if (typeof parsed.defaultVoice === 'string' && parsed.defaultVoice.trim()) {
                cfg.defaultVoice = parsed.defaultVoice.trim().slice(0, 60);
              } else if (parsed.defaultVoice === null || parsed.defaultVoice === '') {
                delete cfg.defaultVoice;
              }
              saveVoiceConfig(cfg);
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: true, ...cfg }));
            } catch (e: any) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: false, error: e?.message || 'bad config' }));
            }
          });
          return;
        }
        return next();
      });

      server.middlewares.use('/api/ai/tts', ttsHandler);
      server.middlewares.use('/api/cortex/tts', ttsHandler);

      // ── AI chat proxy: /api/ai/nexus-guest ──
      // Extracted to src/server/cortex-nexus-routes.ts.
      registerCortexNexusRoutes(server, { isAllowedOrigin, llmBudget, recordConnectionAudit, resolveEnvKey, aiProviders });

      // ── AI media proxies: stt / cartesia-tts / google-tts ──
      // Extracted to src/server/cortex-media-proxy-routes.ts.
      registerCortexMediaProxyRoutes(server);

      // ── Mobile pairing + proactive + gmail + initiative routes ──
      // Extracted to src/server/cortex-initiative-routes.ts.
      registerCortexInitiativeRoutes(server);

      // ── Cortex Agent Runtime endpoints ─────────────────────────
      const agentCors = (req: any, res: any) => {
        const origin = req.headers.origin;
        // Set headers only — callers choose the status via writeHead/end.
        // (writeHead here used to double-commit headers and crash the
        // dev server on every error path.)
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Access-Control-Allow-Origin', origin && isAllowedOrigin(origin, req.headers.host) ? origin : '*');
        res.setHeader('Cache-Control', 'no-store');
      };

      // Shared source assembly for mission verification — archive tail,
      // distribution queue, calendar mirror. Defensive: missing files → empty.
      const missionSourcesSafe = () => {
        const now = Date.now();
        const sf = path.join(process.cwd(), 'storefront');
        const readJson = (p: string) => { try { return JSON.parse(fsSync.readFileSync(p, 'utf8')); } catch { return null; } };
        const cal = readJson(path.join(process.cwd(), '.cortex-runtime', 'calendar-upcoming.json'));
        const queue = readJson(path.join(sf, 'distribution-queue.json'));
        return {
          now,
          archive: readArchive({ limit: 500, since: now - 7 * 86_400_000 }),
          distributionItems: Array.isArray(queue?.items) ? queue.items : [],
          calendarEvents: Array.isArray(cal?.events) ? cal.events : [],
        };
      };

      // Hermes tool reputation — cached 60s, refreshed in background so the
      // state poll never blocks on the Edge→VM journal round-trip.
      let hermesRepCache: { at: number; data: unknown } = { at: 0, data: null };
      const refreshHermesReputation = () => {
        import('./src/lib/cortex-agents/hermes-reputation')
          .then((m) => m.computeHermesReputation())
          .then((rep) => { hermesRepCache = { at: Date.now(), data: rep }; })
          .catch(() => {});
      };
      setInterval(() => { if (Date.now() - hermesRepCache.at > 60_000) refreshHermesReputation(); }, 30_000).unref?.();
      refreshHermesReputation();

      // ── Trust policy + fleet state routes ──
      // Extracted to src/server/cortex-fleet-state-routes.ts.
      registerCortexFleetStateRoutes(server, {
        agentCors: (req: any, res: any) => agentCors(req, res),
        isAllowedOrigin, llmBudget, aiProviders, missionSourcesSafe,
        getHermesRepCache: () => hermesRepCache,
        setCortexCors, keyProbeJobs, runNimKeyProbe,
      });

      // POST /api/cortex/agents/task — enqueue work. {agentId, kind, title, input?}
      // POST /api/cortex/agents/task/:id/cancel handled below via prefix match.
      server.middlewares.use('/api/cortex/agents/task', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        const isAllowed = isAllowedOrigin(origin, req.headers.host);
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST' || !isAllowed) return next();
        // Connect strips the mount path — '/api/cortex/agents/task/cancel'
        // arrives here as '/cancel'. Only the bare endpoint submits tasks;
        // subpaths (cancel, etc.) fall through to their own handlers.
        if (req.url && req.url !== '/' && req.url !== '') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const agentId = String(parsed.agentId || '');
            const kind = String(parsed.kind || '');
            const title = String(parsed.title || parsed.query || '');
            const input = (parsed.input && typeof parsed.input === 'object') ? parsed.input : {};
            if (parsed.query && !input.query) input.query = parsed.query;
            // Interoceptive gate: vitals are a first-class free-energy term.
            // When the host is strained/critical, heavy discretionary work
            // defers instead of compounding the load — essential kinds
            // (patrol/status/comms) always pass.
            const iGate = interoceptiveGate(kind, title);
            if (!iGate.allow) {
              try {
                speakInner({ kind: 'reasoning', source: 'interoceptive-gate', text: `Deferring ${agentId}/${kind}: "${title.slice(0, 60)}" — ${iGate.reason}`, surprise: 0.4, valence: -0.3 });
              } catch {}
              agentCors(req, res);
              return res.end(JSON.stringify({ ok: false, error: iGate.reason, interoceptive: { level: iGate.level, capacity: iGate.capacity } }));
            }
            input.interoceptiveCapacity = iGate.capacity;
            // Strategic-coherence gate: when the plan is stalled, heavy
            // work with no explicit goalId defers — busywork stops
            // compounding drift. Correctives carry goalId → always pass.
            const pGate = planGate(kind, title, Boolean(input.goalId));
            if (!pGate.allow) {
              try {
                speakInner({ kind: 'reasoning', source: 'plan-coherence-gate', text: `Deferring ${agentId}/${kind}: "${title.slice(0, 60)}" — ${pGate.reason}`, surprise: 0.5, valence: -0.4 });
              } catch {}
              agentCors(req, res);
              return res.end(JSON.stringify({ ok: false, error: pGate.reason, planCoherence: { level: pGate.level, score: pGate.score } }));
            }
            const result = agentRuntime.submitTask(agentId as any, kind, title.slice(0, 200), input);
            if (result.ok && result.task && (input.commitment || input.dueAt)) {
              try {
                recordCommitment({
                  promiser: agentId, promisee: 'cortex',
                  text: String(input.commitment || title).slice(0, 180),
                  dueAt: Number(input.dueAt) || undefined,
                  taskId: result.task.id,
                });
              } catch {}
            }
            // Budget exhaustion is a governance event, not a silent dead end:
            // file an Inbox proposal (deduped per agent per day) so a human
            // can raise the cap instead of the work just disappearing.
            if (!result.ok && /budget exhausted/i.test(result.error || '')) {
              const agent = agentRuntime.getAgent(agentId as any);
              if (agent) {
                fileBudgetProposal({
                  agentId, agentName: agent.name,
                  currentBudget: agent.dailyBudget,
                  suggestedBudget: Math.min(200, agent.dailyBudget + 24),
                  error: result.error || '',
                });
              }
            }
            agentCors(req, res);
            res.writeHead(result.ok ? 200 : 400);
            res.end(JSON.stringify(result.ok ? { ok: true, task: result.task } : { ok: false, error: result.error }));
          } catch (e: any) {
            agentCors(req, res);
            res.writeHead(400);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'bad request' }));
          }
        });
      });

      // POST /api/cortex/agents/outcome — universal learning capture.
      // Any agent, script, or manual session can record an outcome so the
      // distill loop sees it: {agentId, kind, title, outcome, summary?, model?, telemetry?, source?}
      server.middlewares.use('/api/cortex/agents/outcome', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        const isAllowed = isAllowedOrigin(origin, req.headers.host);
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST' || !isAllowed) return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const p = JSON.parse(body || '{}');
            const agentId = String(p.agentId || '').slice(0, 48);
            const kind = String(p.kind || '').slice(0, 40);
            const title = String(p.title || p.summary || 'manual outcome').slice(0, 200);
            const outcome = String(p.outcome || 'green').slice(0, 160);
            if (!agentId || !kind) {
              agentCors(req, res); res.writeHead(400);
              return res.end(JSON.stringify({ ok: false, error: 'agentId and kind required' }));
            }
            const tel = (p.telemetry && typeof p.telemetry === 'object') ? p.telemetry : null;
            const path = recordAgentOutcome({
              agentId,
              agentName: typeof p.agentName === 'string' ? p.agentName.slice(0, 60) : undefined,
              kind,
              title,
              outcome,
              summary: typeof p.summary === 'string' ? p.summary.slice(0, 300) : undefined,
              model: typeof p.model === 'string' ? p.model.slice(0, 80) : undefined,
              retryLine: typeof p.retryLine === 'string' ? p.retryLine.slice(0, 300) : undefined,
              telemetry: tel ? {
                llmCalls: Number(tel.llmCalls) || undefined,
                tokensIn: Number(tel.tokensIn) || undefined,
                tokensOut: Number(tel.tokensOut) || undefined,
                llmMs: Number(tel.llmMs) || undefined,
                toolCalls: Number(tel.toolCalls) || undefined,
                toolFailures: Number(tel.toolFailures) || undefined,
                durationMs: Number(tel.durationMs) || undefined,
                failureClass: typeof tel.failureClass === 'string' ? tel.failureClass.slice(0, 60) : undefined,
              } : null,
              source: typeof p.source === 'string' ? p.source.slice(0, 40) : 'manual',
            });
            try {
              const sm = getConsciousOrchestrator().getPersistentSelfModel();
              sm.noteAgencyAttempt(`agent:${agentId}`);
              sm.noteAgencyOutcome(`agent:${agentId}`, outcome.startsWith('green') ? 'executed' : outcome.startsWith('partial') ? 'partial' : 'failed');
            } catch { }
            agentCors(req, res);
            res.writeHead(path ? 200 : 500);
            res.end(JSON.stringify(path ? { ok: true, path } : { ok: false, error: 'vault write failed' }));
          } catch (e: any) {
            agentCors(req, res);
            res.writeHead(400);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'bad request' }));
          }
        });
      });

      // GET /api/cortex/agents/archive?agentId=&kind=&status=&limit=&since=
      // Durable task history — survives the 200-task in-memory window.
      server.middlewares.use('/api/cortex/agents/archive', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'GET' || !isAllowedOrigin(origin, req.headers.host)) return next();
        try {
          const url = new URL(req.url || '/', `http://localhost`);
          const q = url.searchParams;
          const records = readArchive({
            agentId: q.get('agentId') || undefined,
            kind: q.get('kind') || undefined,
            status: q.get('status') || undefined,
            limit: q.get('limit') ? parseInt(q.get('limit')!) : undefined,
            since: q.get('since') ? parseInt(q.get('since')!) : undefined,
          });
          agentCors(req, res);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, count: records.length, records }));
        } catch (e: any) {
          agentCors(req, res);
          res.writeHead(500);
          res.end(JSON.stringify({ ok: false, error: e?.message || 'archive read failed' }));
        }
      });

      // GET /api/cortex/agents/memory?q=&agentId=&limit= — full-text search
      // over the durable task archive (title/kind/result/error). Engram v1:
      // lexical match, not semantic — honest scope until the librarian
      // vector store lands.
      server.middlewares.use('/api/cortex/agents/memory', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'GET' || !isAllowedOrigin(origin, req.headers.host)) return next();
        try {
          const url = new URL(req.url || '/', `http://localhost`);
          const q = String(url.searchParams.get('q') || '').toLowerCase().slice(0, 120);
          const agentId = url.searchParams.get('agentId') || undefined;
          const limit = Math.min(50, Math.max(1, parseInt(url.searchParams.get('limit') || '20', 10) || 20));
          const records = readArchive({ agentId, limit: 500 });
          const hits = records
            .map((r) => {
              const hay = `${r.title} ${r.kind} ${r.error || ''} ${typeof r.result === 'string' ? r.result : JSON.stringify(r.result ?? '')}`.toLowerCase();
              if (q && !hay.includes(q)) return null;
              const idx = q ? hay.indexOf(q) : 0;
              const snippet = hay.slice(Math.max(0, idx - 60), idx + 160).replace(/\s+/g, ' ').trim();
              return { id: r.id, kind: r.kind, title: r.title, status: r.status, createdAt: r.createdAt, model: r.model, error: r.error, snippet };
            })
            .filter(Boolean)
            .slice(0, limit);
          agentCors(req, res);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, query: q, agentId: agentId || null, count: hits.length, hits }));
        } catch (e: any) {
          agentCors(req, res);
          res.writeHead(500);
          res.end(JSON.stringify({ ok: false, error: e?.message || 'memory search failed' }));
        }
      });

      // GET /api/cortex/agents/traces/search?q=&agentId=&kind=&limit= —
      // semantic search over the whole fleet's task archive (Ollama
      // embeddings, disk-cached; keyword fallback when the embedder is
      // down). The ARTEX-style cross-agent trace search: any worker can
      // find what ANY agent tried before, not just its own silo.
      server.middlewares.use('/api/cortex/agents/traces/search', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'GET' || !isAllowedOrigin(origin, req.headers.host)) return next();
        (async () => {
          try {
            const url = new URL(req.url || '/', `http://localhost`);
            const q = String(url.searchParams.get('q') || '').slice(0, 300);
            const agentId = url.searchParams.get('agentId') || undefined;
            const kind = url.searchParams.get('kind') || undefined;
            const limit = Math.min(50, Math.max(1, parseInt(url.searchParams.get('limit') || '8', 10) || 8));
            const hits = await searchTraces(q, { agentId, kind, limit });
            agentCors(req, res);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              ok: true, query: q, count: hits.length,
              mode: hits[0]?.mode ?? 'semantic',
              hits: hits.map((h) => ({
                id: h.record.id, agentId: h.record.agentId, agentName: h.record.agentName,
                kind: h.record.kind, title: h.record.title, status: h.record.status,
                score: Math.round(h.score * 1000) / 1000,
                createdAt: h.record.createdAt, finishedAt: h.record.finishedAt,
                error: h.record.error, model: h.record.model,
                snippet: (typeof h.record.result === 'string' ? h.record.result : JSON.stringify(h.record.result ?? '')).slice(0, 300),
              })),
            }));
          } catch (e: any) {
            agentCors(req, res);
            res.writeHead(500);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'trace search failed' }));
          }
        })();
      });

      // GET /api/cortex/self/evidence?id= — resolve a belief evidenceId to
      // the actual inspectable artifact (ARTEX evidence-bound findings):
      // episode records, dream narratives, acquired-skill findings, the
      // contact world model, or a task-archive record. A belief's proof
      // is re-readable, not just a cited string.
      server.middlewares.use('/api/cortex/self/evidence', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'GET' || !isAllowedOrigin(origin, req.headers.host)) return next();
        try {
          const url = new URL(req.url || '/', `http://localhost`);
          const id = String(url.searchParams.get('id') || '').slice(0, 120);
          if (!id) {
            agentCors(req, res);
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'id required' }));
            return;
          }
          const sm = getConsciousOrchestrator().getPersistentSelfModel();
          let artifact: unknown = null;
          let kind = 'unknown';
          const dreamMatch = id.match(/^dream-(\d+)$/);
          if (id === 'contact-model') {
            artifact = sm.getContactWorldModel();
            kind = 'contact-world-model';
          } else if (dreamMatch) {
            const n = parseInt(dreamMatch[1], 10);
            const dreams = sm.getLastDreamNarratives();
            artifact = dreams[n] ?? null;
            kind = 'dream-narrative';
          } else {
            const ep = sm.getRecentEpisodes(500).find((e: any) => e?.id === id);
            if (ep) { artifact = ep; kind = 'episode'; }
            else {
              const skill = sm.getAcquiredSkills().find((s: any) => s?.id === id);
              if (skill) { artifact = skill; kind = 'finding'; }
              else {
                const task = readArchive({ limit: 500 }).find((r) => r.id === id);
                if (task) { artifact = task; kind = 'task-trace'; }
              }
            }
          }
          agentCors(req, res);
          res.writeHead(artifact ? 200 : 404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: !!artifact, id, kind: artifact ? kind : 'unresolved', artifact }));
        } catch (e: any) {
          agentCors(req, res);
          res.writeHead(500);
          res.end(JSON.stringify({ ok: false, error: e?.message || 'evidence resolution failed' }));
        }
      });

      // /api/cortex/agents/plans — prerequisite-gated intent queue.
      // GET ?agentId= lists plans; POST {agentId,title,items:[{kind,title,
      // input,dependsOn}]} creates one (deps by item id or "#index");
      // DELETE ?id= cancels. Items dispatch through submitTask — budgets
      // and governance apply unchanged; the plan only sequences intent.
      server.middlewares.use('/api/cortex/agents/plans', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        (async () => {
          try {
            const { listPlans, createPlan, cancelPlan, getPlan } = await import('./src/lib/cortex-agents/plan');
            const url = new URL(req.url || '/', `http://localhost`);
            if (req.method === 'GET') {
              const agentId = url.searchParams.get('agentId') || undefined;
              const id = url.searchParams.get('id') || undefined;
              const plans = id ? (getPlan(id) ? [getPlan(id)] : []) : listPlans(agentId as any);
              agentCors(req, res);
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: true, count: plans.length, plans }));
              return;
            }
            if (req.method === 'DELETE') {
              const id = String(url.searchParams.get('id') || '');
              const ok = id ? cancelPlan(id) : false;
              agentCors(req, res);
              res.writeHead(ok ? 200 : 404, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok, id }));
              return;
            }
            if (req.method === 'POST') {
              const chunks: Buffer[] = [];
              for await (const c of req) chunks.push(c);
              const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
              const agentId = String(body.agentId || '');
              const items = Array.isArray(body.items) ? body.items.slice(0, 12) : [];
              // Sanitize item shape — strings only, no prototype tricks.
              const clean = items.map((i: any) => ({
                id: i?.id != null ? String(i.id).slice(0, 40) : undefined,
                agentId: i?.agentId != null ? String(i.agentId).slice(0, 40) : undefined,
                kind: String(i?.kind || '').slice(0, 60),
                title: String(i?.title || '').slice(0, 200),
                input: i?.input && typeof i.input === 'object' ? i.input : {},
                dependsOn: Array.isArray(i?.dependsOn) ? i.dependsOn.map(String).slice(0, 12) : [],
                route: i?.route === 'auto' ? 'auto' : undefined,
              }));
              const r = createPlan(agentId as any, String(body.title || ''), clean);
              agentCors(req, res);
              res.writeHead(r.ok ? 200 : 400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify(r.ok ? { ok: true, plan: r.plan } : { ok: false, error: r.error }));
              return;
            }
            agentCors(req, res);
            res.writeHead(405);
            res.end(JSON.stringify({ ok: false, error: 'method not allowed' }));
          } catch (e: any) {
            agentCors(req, res);
            res.writeHead(500);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'plans failed' }));
          }
        })();
      });

      // Shared approve/dismiss path for strategy proposals — used by the
      // proposals POST endpoint, Discord buttons, and the Foundry inbox.
      // Approval dispatches the underlying action (budget raise, devin_task,
      // or agent task); a bare status flip without dispatch would lie.
      const decideStrategyProposalWithDispatch = async (id: string, decision: 'approved' | 'dismissed', edit?: { text?: string; to?: string }): Promise<{ ok: boolean; note?: string }> => {
        const p = listStrategyProposals().find((x) => x.id === id);
        if (!p || p.status !== 'pending') return { ok: false, note: 'already decided or unknown' };
        // Editable draft approval (OpenSuperBot pattern): the human can
        // adjust the message text/recipient inline before dispatch —
        // approve-with-edit, not just approve. Persisted via the proposal
        // record so the audit trail shows what was actually sent.
        if (decision === 'approved' && edit && p.taskInput?.messageSend) {
          const ms = p.taskInput.messageSend as any;
          if (edit.text != null) ms.text = String(edit.text).slice(0, 600);
          if (edit.to != null) ms.to = String(edit.to).slice(0, 120);
        }
        if (decision === 'dismissed') {
          decideStrategyProposal(id, 'dismissed');
          return { ok: true, note: 'dismissed' };
        }
        if (p.action?.type === 'budgetRaise' || p.action?.type === 'budgetTrim') {
          const okBudget = agentRuntime.setDailyBudget(p.action.agentId as any, p.action.budget);
          const verb = p.action.type === 'budgetTrim' ? 'trimmed' : 'raised';
          decideStrategyProposal(id, okBudget ? 'executed' : 'approved', okBudget ? `budget ${p.action.agentId} → ${p.action.budget}/day` : `budget ${p.action.type} failed`);
          return { ok: okBudget, note: okBudget ? `budget ${verb}: ${p.action.agentId} → ${p.action.budget}/day` : `${p.action.type} failed` };
        }
        if (p.kind === 'devin_task') {
          // Flip approved BEFORE dispatch — the worker verifies status.
          decideStrategyProposal(id, 'approved', 'pre-dispatch approval');
          const t = agentRuntime.submitTask('devin' as any, 'devin_task', String(p.title || '').slice(0, 120), {
            instruction: p.instruction, ...(p.taskInput || {}), approvedProposalId: p.id,
          });
          if (!t.ok) {
            decideStrategyProposal(id, 'failed', String(t.error || 'dispatch rejected'));
            return { ok: false, note: String(t.error || 'dispatch rejected') };
          }
          decideStrategyProposal(id, 'approved', `dispatched ${t.task.id}`, t.task.id);
          return { ok: true, note: `devin session launching (${t.task.id})` };
        }
        const t = agentRuntime.submitTask(p.agentId as any, p.kind, String(p.title || '').slice(0, 120), {
          instruction: p.instruction, ...(p.taskInput || {}),
        });
        if (!t.ok) {
          decideStrategyProposal(id, 'failed', String(t.error || 'dispatch rejected'));
          return { ok: false, note: String(t.error || 'dispatch rejected') };
        }
        decideStrategyProposal(id, 'approved', `dispatched ${t.task.id}`, t.task.id);
        return { ok: true, note: `dispatched to ${p.agentId} (${t.task.id})` };
      };

      // /api/cortex/agents/proposals/grants — standing approvals (OpenSuperBot
      // "Always allow…" pattern): time-boxed, scope-bound auto-approval that
      // complements the streak ladder. GET lists, POST creates {proposalId|
      // match, duration:'hour'|'day'|'week'|ms}, DELETE {id} revokes.
      // MUST register before /api/cortex/agents/proposals — connect matches
      // by prefix and the proposals handler would swallow /grants.
      server.middlewares.use('/api/cortex/agents/proposals/grants', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        agentCors(req, res);
        if (req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, grants: listGrants() }));
        }
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            if (req.method === 'DELETE') {
              const ok = revokeGrant(String(parsed.id || parsed.grantId || ''));
              res.writeHead(ok ? 200 : 404, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify(ok ? { ok: true } : { ok: false, error: 'grant not found or already revoked' }));
            }
            if (req.method === 'POST') {
              const proposal = parsed.proposalId
                ? listStrategyProposals().find((x) => x.id === parsed.proposalId) || undefined
                : undefined;
              if (parsed.proposalId && !proposal) {
                res.writeHead(404, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ ok: false, error: 'proposal not found' }));
              }
              const r = createGrant({
                proposal,
                match: parsed.match && typeof parsed.match === 'object' ? parsed.match : undefined,
                duration: parsed.duration,
                note: parsed.note,
              });
              res.writeHead(r.ok ? 200 : 400, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify(r.ok ? { ok: true, grant: r.grant } : { ok: false, error: r.error }));
            }
            return next();
          } catch (e: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: e?.message || 'grant op failed' }));
          }
        });
      });

      // POST /api/cortex/agents/proposals/batch-approve — batch approval for
      // strategy proposals. MUST register before /proposals — connect
      // matches by prefix and the proposals handler would 400 it.
      server.middlewares.use('/api/cortex/agents/proposals/batch-approve', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        agentCors(req, res);
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', async () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const allProps = listStrategyProposals('pending');
            const targetIds: string[] = Array.isArray(parsed.ids) && parsed.ids.length > 0
              ? parsed.ids
              : parsed.all
                ? allProps.map((p) => p.id)
                : [];
            const results: Array<{ id: string; ok: boolean; note?: string }> = [];
            for (const id of targetIds) {
              const r = await decideStrategyProposalWithDispatch(id, 'approved');
              results.push({ id, ...r });
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, count: results.length, approved: results.filter((r) => r.ok).length, results }));
          } catch (e: any) {
            res.writeHead(500);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'batch approve failed' }));
          }
        });
      });

      // GET /api/cortex/agents/proposals?status=pending — STRATEGIST action
      // plans awaiting human decision (the closed-loop approval bridge).
      server.middlewares.use('/api/cortex/agents/proposals', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        agentCors(req, res);
        if (req.method === 'GET') {
          try {
            const url = new URL(req.url || '/', `http://localhost`);
            const status = url.searchParams.get('status') || undefined;
            // Reconcile approved proposals against their dispatched tasks —
            // 'approved' must not linger when the task already finished.
            reconcileStrategyProposals((taskId) => {
              const t = agentRuntime.snapshot().tasks.find((x: any) => x.id === taskId);
              if (t) return { status: t.status, error: t.error, result: t.result };
              // Evicted from the 200-task window? The durable archive still has it.
              const a = readArchive({ limit: 500 }).find((r) => r.id === taskId);
              return a ? { status: a.status, error: a.error, result: a.result } : null;
            }, (p) => requeueTransientCasualties(p.id));
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: true, proposals: listStrategyProposals(status) }));
          } catch (e: any) {
            res.writeHead(500);
            return res.end(JSON.stringify({ ok: false, error: e?.message || 'proposals read failed' }));
          }
        }
        if (req.method === 'POST') {
          let body = '';
          req.on('data', (c: Buffer) => { body += c.toString(); });
          req.on('end', async () => {
            try {
              const parsed = JSON.parse(body || '{}');
              const decision = String(parsed.decision || '');
              if (!['approved', 'dismissed', 'executed', 'failed'].includes(decision)) {
                res.writeHead(400);
                return res.end(JSON.stringify({ ok: false, error: 'decision must be approved|dismissed|executed|failed' }));
              }
              // approved/dismissed go through the dispatch path so approval
              // actually runs the action; executed/failed are status corrections.
              if (decision === 'approved' || decision === 'dismissed') {
                const edit = parsed.edit && typeof parsed.edit === 'object'
                  ? { text: parsed.edit.text != null ? String(parsed.edit.text) : undefined, to: parsed.edit.to != null ? String(parsed.edit.to) : undefined }
                  : undefined;
                const r = await decideStrategyProposalWithDispatch(String(parsed.id || ''), decision, edit);
                res.writeHead(r.ok ? 200 : 404, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify(r.ok ? { ok: true, note: r.note } : { ok: false, error: r.note || 'proposal not found or already decided' }));
              }
              const p = decideStrategyProposal(String(parsed.id || ''), decision as any, parsed.note, parsed.taskId ? String(parsed.taskId) : undefined);
              res.writeHead(p ? 200 : 404, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify(p ? { ok: true, proposal: p } : { ok: false, error: 'proposal not found or already decided' }));
            } catch (e: any) {
              res.writeHead(500);
              res.end(JSON.stringify({ ok: false, error: e?.message || 'decide failed' }));
            }
          });
          return;
        }
        return next();
      });

      // POST /api/cortex/agents/incidents/verify — active heal & verification probe.
      server.middlewares.use('/api/cortex/agents/incidents/verify', (req: any, res: any, next: any) => {
        agentCors(req, res);
        if (req.method === 'OPTIONS') return res.end();
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const result = autoVerifyIncident(agentRuntime, parsed.id);
            res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(result));
          } catch (e: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: e?.message || 'incident verify failed' }));
          }
        });
      });

      // POST /api/cortex/agents/incidents/dismiss — dismiss single incident.
      server.middlewares.use('/api/cortex/agents/incidents/dismiss', (req: any, res: any, next: any) => {
        agentCors(req, res);
        if (req.method === 'OPTIONS') return res.end();
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const changed = dismissIncident(parsed.id, parsed.note);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, changed }));
          } catch (e: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: e?.message || 'incident dismiss failed' }));
          }
        });
      });

      // POST /api/cortex/agents/incidents/dismiss-all — dismiss open incidents in bulk.
      server.middlewares.use('/api/cortex/agents/incidents/dismiss-all', (req: any, res: any, next: any) => {
        agentCors(req, res);
        if (req.method === 'OPTIONS') return res.end();
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const dismissed = dismissAllIncidents(parsed.ids, parsed.note);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, dismissed }));
          } catch (e: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: e?.message || 'bulk dismiss failed' }));
          }
        });
      });

      // POST /api/cortex/agents/incidents/sweep — force TTL sweep.
      server.middlewares.use('/api/cortex/agents/incidents/sweep', (req: any, res: any, next: any) => {
        agentCors(req, res);
        if (req.method === 'OPTIONS') return res.end();
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const expired = sweepIncidentTtl({ ttlHours: parsed.ttlHours });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, expired }));
          } catch (e: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: e?.message || 'incident sweep failed' }));
          }
        });
      });

      // GET /api/cortex/agents/incidents?status=open — incident ticket ledger.
      server.middlewares.use('/api/cortex/agents/incidents', (req: any, res: any, next: any) => {
        if (req.method !== 'GET') return next();
        agentCors(req, res);
        try {
          const url = new URL(req.url || '/', 'http://localhost');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, incidents: listIncidents(url.searchParams.get('status') || undefined) }));
        } catch (e: any) {
          res.writeHead(500);
          res.end(JSON.stringify({ ok: false, error: e?.message || 'incidents read failed' }));
        }
      });

      // ── Cortex→agent directive channel (/api/cortex/agents/directives*) ──
      // Orders-of-the-day: durable, deduped, TTL'd, injected into the
      // target agent's next LLM call. POST issues; GET lists; /ack and
      // /cancel act on a single directive id.
      server.middlewares.use('/api/cortex/agents/directives/ack', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        const isAllowed = isAllowedOrigin(origin, req.headers.host);
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST' || !isAllowed) return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const ok = ackDirective(String(parsed.id || ''), parsed.note ? String(parsed.note) : undefined);
            agentCors(req, res);
            res.writeHead(ok ? 200 : 404);
            res.end(JSON.stringify({ ok, id: parsed.id }));
          } catch (e: any) {
            agentCors(req, res);
            res.writeHead(400);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'bad request' }));
          }
        });
      });

      server.middlewares.use('/api/cortex/agents/directives/cancel', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        const isAllowed = isAllowedOrigin(origin, req.headers.host);
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST' || !isAllowed) return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const ok = cancelDirective(String(parsed.id || ''));
            agentCors(req, res);
            res.writeHead(ok ? 200 : 404);
            res.end(JSON.stringify({ ok, id: parsed.id }));
          } catch (e: any) {
            agentCors(req, res);
            res.writeHead(400);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'bad request' }));
          }
        });
      });

      server.middlewares.use('/api/cortex/agents/directives', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        const isAllowed = isAllowedOrigin(origin, req.headers.host);
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (!isAllowed) return next();
        if (req.method === 'GET') {
          agentCors(req, res);
          try {
            const url = new URL(req.url || '/', 'http://localhost');
            const agentId = url.searchParams.get('agentId') || undefined;
            const status = url.searchParams.get('status') as any;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, directives: listDirectives({ agentId, status }) }));
          } catch (e: any) {
            res.writeHead(500);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'directives read failed' }));
          }
          return;
        }
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const to = String(parsed.to || parsed.agentId || '');
            const message = String(parsed.message || parsed.directive || '');
            if (!to || !message) {
              agentCors(req, res);
              res.writeHead(400);
              res.end(JSON.stringify({ ok: false, error: 'to and message are required' }));
              return;
            }
            // Reject directives to unknown/retired agents — honest failure
            // beats a directive that silently expires undelivered.
            const agent = agentRuntime.getAgent(to as any);
            if (!agent || agent.status === 'retired') {
              agentCors(req, res);
              res.writeHead(404);
              res.end(JSON.stringify({ ok: false, error: `unknown or retired agent: ${to}` }));
              return;
            }
            const { directive, created } = issueDirective({
              to,
              from: String(parsed.from || 'cortex'),
              channel: parsed.channel || 'directive',
              message,
              evidence: parsed.evidence ? String(parsed.evidence) : undefined,
              dedupeKey: parsed.dedupeKey ? String(parsed.dedupeKey) : undefined,
              ventureId: parsed.ventureId ? String(parsed.ventureId) : undefined,
              ttlMs: parsed.ttlMs ? Number(parsed.ttlMs) : undefined,
            });
            if (created) {
              agentRuntime.emit({
                type: 'agent.comm',
                from: (directive.from as any) || 'cortex',
                to: to as any,
                channel: directive.channel,
                message: directive.message.slice(0, 300),
                at: Date.now(),
              });
            }
            agentCors(req, res);
            res.writeHead(created ? 201 : 200);
            res.end(JSON.stringify({ ok: true, created, directive }));
          } catch (e: any) {
            agentCors(req, res);
            res.writeHead(400);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'bad request' }));
          }
        });
      });

      // ── Group chat rooms (/api/cortex/agents/rooms*) ──
      // Shared channels where the Crew talks. GET ?room=<id> returns the
      // transcript; POST {action:'create'|'message'} mutates. Agent replies
      // dispatch real group_speak tasks — budgets/audit apply unchanged.
      server.middlewares.use('/api/cortex/agents/rooms', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        agentCors(req, res);
        const url = new URL(req.url || '/', 'http://localhost');
        const sub = url.pathname.replace(/^\/api\/cortex\/agents\/rooms/, '');
        if (req.method === 'GET') {
          try {
            const roomId = url.searchParams.get('room') || '';
            if (roomId) {
              const room = getRoom(roomId);
              if (!room) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'room not found' })); }
              res.writeHead(200, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: true, room, messages: roomMessages(roomId, Number(url.searchParams.get('limit')) || 100) }));
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: true, rooms: listRooms() }));
          } catch (e: any) {
            res.writeHead(500);
            return res.end(JSON.stringify({ ok: false, error: e?.message || 'rooms read failed' }));
          }
        }
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const action = String(parsed.action || (parsed.roomId ? 'message' : 'create'));
            if (action === 'create') {
              const r = createRoom({ name: String(parsed.name || ''), members: Array.isArray(parsed.members) ? parsed.members.map(String) : [] });
              res.writeHead(r.ok ? 201 : 400, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify(r.ok ? { ok: true, room: r.room } : { ok: false, error: r.error }));
            }
            if (action === 'message') {
              const r = postToRoom(agentRuntime, String(parsed.roomId || sub.replace(/^\//, '') || ''), 'user', String(parsed.text || parsed.message || ''));
              res.writeHead(r.ok ? 201 : 400, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify(r.ok ? { ok: true, message: r.message, tasks: r.tasks } : { ok: false, error: r.error }));
            }
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: `unknown action: ${action}` }));
          } catch (e: any) {
            res.writeHead(500);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'room op failed' }));
          }
        });
      });

      // ── Event routines (/api/cortex/agents/event-routines) ──
      // Standing rules fired by events (radar harvest, webhooks) instead
      // of intervals. GET lists; POST {action:'add'|'remove'|'test'}.
      server.middlewares.use('/api/cortex/agents/event-routines', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        agentCors(req, res);
        if (req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, rules: listEventRoutines() }));
        }
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const action = String(parsed.action || 'add');
            if (action === 'remove') {
              const ok = removeEventRoutine(String(parsed.id || ''));
              res.writeHead(ok ? 200 : 404, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify(ok ? { ok: true } : { ok: false, error: 'rule not found' }));
            }
            if (action === 'test') {
              // Manual fire: {event:{source,title,text,from,type}} → dispatch
              // matching rules now. For verifying a rule without waiting
              // for a real event.
              const ev = parsed.event && typeof parsed.event === 'object' ? parsed.event : parsed;
              const r = fireEventRoutines(agentRuntime, [{
                source: String(ev.source || 'webhook'),
                title: String(ev.title || ''), text: String(ev.text || ''),
                from: ev.from ? String(ev.from) : undefined,
                type: ev.type ? String(ev.type) : undefined,
                ref: `test:${Date.now()}`,
              }]);
              res.writeHead(200, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: true, ...r }));
            }
            const r = addEventRoutine({
              name: parsed.name, agentId: parsed.agentId, kind: parsed.kind, title: parsed.title,
              input: parsed.input, match: parsed.match,
              cooldownMinutes: parsed.cooldownMinutes, maxFires: parsed.maxFires,
              enabled: parsed.enabled,
            });
            res.writeHead(r.ok ? 201 : 400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify(r.ok ? { ok: true, rule: r.rule } : { ok: false, error: r.error }));
          } catch (e: any) {
            res.writeHead(500);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'rule op failed' }));
          }
        });
      });

      // ── Generic event ingress (/api/cortex/events) ──
      // External systems POST life signals here; matching event-routines
      // dispatch agent tasks. This is the webhook-trigger half of the
      // routines engine — e.g. Supabase edge function, CI, or a browser
      // extension can all feed it.
      server.middlewares.use('/api/cortex/events', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        if (req.method !== 'POST') return next();
        agentCors(req, res);
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const events = Array.isArray(parsed.events) ? parsed.events : [parsed];
            const incoming = events.slice(0, 20).map((e: any) => ({
              source: String(e.source || e.type || 'webhook').slice(0, 40),
              title: String(e.title || '').slice(0, 200),
              text: String(e.text || e.body || e.message || '').slice(0, 2000),
              from: e.from ? String(e.from).slice(0, 120) : undefined,
              type: e.type ? String(e.type).slice(0, 60) : undefined,
              ref: e.id ? String(e.id).slice(0, 120) : undefined,
            })).filter((e: any) => e.title || e.text);
            const r = fireEventRoutines(agentRuntime, incoming);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, events: incoming.length, ...r }));
          } catch (e: any) {
            res.writeHead(400);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'bad event payload' }));
          }
        });
      });

      // ── Pages (/api/cortex/pages + /share/p/:slug) ──
      // Agent-built shareable artifacts. GET lists; the share route below
      // serves the HTML sandboxed (unique origin, scripts allowed).
      server.middlewares.use('/api/cortex/pages', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        if (req.method === 'GET') {
          agentCors(req, res);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, pages: listPages() }));
        }
        if (req.method === 'POST') {
          agentCors(req, res);
          let body = '';
          req.on('data', (c: Buffer) => { body += c.toString(); });
          req.on('end', () => {
            try {
              const parsed = JSON.parse(body || '{}');
              if (String(parsed.action || '') === 'delete') {
                const ok = removePage(String(parsed.slug || ''));
                res.writeHead(ok ? 200 : 404, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify(ok ? { ok: true } : { ok: false, error: 'page not found' }));
              }
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: false, error: `unknown action: ${parsed.action}` }));
            } catch (e: any) {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: false, error: String(e?.message || e).slice(0, 120) }));
            }
          });
          return;
        }
        return next();
      });

      server.middlewares.use('/share/p/', (req: any, res: any) => {
        const slug = decodeURIComponent((req.url || '/').split('?')[0].replace(/^\//, ''));
        const page = getPage(slug);
        if (!page) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('page not found'); }
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          // Sandbox: unique origin — agent HTML can run scripts but can
          // never touch the app's origin, cookies, or storage.
          'Content-Security-Policy': 'sandbox allow-scripts allow-forms allow-popups',
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'public, max-age=300',
        });
        res.end(page.html);
      });

      // ── MCP servers (/api/cortex/mcp) ──
      // Registry + tool discovery + governed invocation. GET lists
      // servers + cached tools; POST {action:'add'|'remove'|'refresh'|'call'}.
      server.middlewares.use('/api/cortex/mcp', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        agentCors(req, res);
        if (req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, servers: listMcpServers(), tools: cachedTools() }));
        }
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', async () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const action = String(parsed.action || 'add');
            if (action === 'add') {
              const r = addMcpServer({ name: parsed.name, url: parsed.url, headers: parsed.headers, trustWrites: parsed.trustWrites === true });
              res.writeHead(r.ok ? 201 : 400, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify(r.ok ? { ok: true, server: r.server } : { ok: false, error: r.error }));
            }
            if (action === 'trust') {
              // Operator opt-in/out for a server's write-class tools —
              // the deterministic governance switch.
              const ok = setMcpServerTrust(String(parsed.id || parsed.serverId || ''), parsed.trustWrites === true);
              res.writeHead(ok ? 200 : 404, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify(ok ? { ok: true } : { ok: false, error: 'server not found' }));
            }
            if (action === 'remove') {
              const ok = removeMcpServer(String(parsed.id || parsed.serverId || ''));
              res.writeHead(ok ? 200 : 404, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify(ok ? { ok: true } : { ok: false, error: 'server not found' }));
            }
            if (action === 'refresh') {
              const results = await Promise.all(listMcpServers().filter((s: any) => s.enabled).map(async (s: any) => ({ id: s.id, name: s.name, ...(await listServerTools(s.id)) })));
              res.writeHead(200, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: true, results }));
            }
            if (action === 'call') {
              const name = String(parsed.tool || parsed.name || '');
              const args = parsed.args && typeof parsed.args === 'object' ? parsed.args : {};
              const r = await callMcpToolByName(name, args);
              const text = JSON.stringify(r.result ?? r.error ?? null);
              res.writeHead(r.ok ? 200 : 502, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: r.ok, result: text.slice(0, 12000), error: r.ok ? undefined : r.error }));
            }
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: `unknown action: ${action}` }));
          } catch (e: any) {
            res.writeHead(500);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'mcp op failed' }));
          }
        });
      });

      // ── Agent computers (/api/cortex/agents/computers) ──
      // Per-agent Docker sandboxes. GET lists container status; POST
      // {action:'ensure'|'exec'|'stop'|'destroy', agentId, command?}.
      server.middlewares.use('/api/cortex/agents/computers', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        agentCors(req, res);
        if (req.method === 'GET') {
          computerStatus().then((computers) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, docker: true, computers }));
          }).catch((e: any) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, docker: false, computers: [], error: String(e?.message || 'docker check failed').slice(0, 120) }));
          });
          return;
        }
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', async () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const action = String(parsed.action || 'ensure');
            const agentId = String(parsed.agentId || '');
            if (!agentId) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'agentId required' })); }
            if (action === 'ensure') {
              const r = await ensureComputer(agentId);
              res.writeHead(r.ok ? 200 : 502, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify(r.ok ? { ok: true, created: r.created } : { ok: false, error: r.error }));
            }
            if (action === 'exec') {
              const r = await computerExec(agentId, String(parsed.command || ''));
              res.writeHead(r.ok ? 200 : 200, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify(r));
            }
            if (action === 'terminal') {
              const r = await computerTerminal(agentId);
              res.writeHead(r.ok ? 200 : 502, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify(r));
            }
            if (action === 'desktop') {
              const r = await computerDesktop(agentId);
              res.writeHead(r.ok ? 200 : 502, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify(r));
            }
            if (action === 'screenshot') {
              const r = await computerScreenshot(agentId);
              res.writeHead(r.ok ? 200 : 502, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify(r));
            }
            if (action === 'stop') {
              const r = await stopComputer(agentId);
              res.writeHead(r.ok ? 200 : 502, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify(r));
            }
            if (action === 'destroy') {
              const r = await destroyComputer(agentId);
              res.writeHead(r.ok ? 200 : 502, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify(r));
            }
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: `unknown action: ${action}` }));
          } catch (e: any) {
            res.writeHead(500);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'computer op failed' }));
          }
        });
      });

      // ── Computer terminal proxy (/computer-term/<agentId>/*) ──
      // Take-control surface (Rakazo-style): streams the agent computer's
      // ttyd web terminal. HTTP requests proxy to the container's
      // localhost-only port; the WebSocket upgrade is handled separately
      // below. Same origin policy as every other route — behind the edge
      // gate on Oracle, cookie/origin-checked locally.
      const termProxies = new Map<number, any>();
      const termProxyFor = async (port: number) => {
        let p = termProxies.get(port);
        if (!p) {
          const httpProxy = (await import('http-proxy')).default;
          p = httpProxy.createProxyServer({ target: `http://127.0.0.1:${port}`, changeOrigin: true, ws: true });
          p.on('error', () => { /* container stopped mid-stream — client retries */ });
          termProxies.set(port, p);
        }
        return p;
      };
      server.middlewares.use('/computer-term/', async (req: any, res: any, next: any) => {
        // connect strips the mount prefix — req.url is '/<agentId><rest>?<query>'
        const rawUrl = req.url || '';
        const m = /^\/([a-zA-Z0-9-]+)(\/.*)?$/.exec(rawUrl.split('?')[0]);
        if (!m) return next();
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': req.headers.origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        const origin = req.headers.origin;
        if (!isAllowedOrigin(origin, req.headers.host)) {
          res.writeHead(403, { 'Content-Type': 'text/plain' });
          return res.end('forbidden');
        }
        const agentId = m[1];
        const rest = (m[2] || '/') + (rawUrl.includes('?') ? '?' + rawUrl.split('?').slice(1).join('?') : '');
        try {
          const t = await computerTerminal(agentId);
          if (!t.ok || !t.port) {
            res.writeHead(502, { 'Content-Type': 'text/plain' });
            return res.end(`terminal unavailable: ${t.error || 'no port'}`);
          }
          const proxy = await termProxyFor(t.port);
          req.url = rest;
          proxy.web(req, res);
        } catch (e: any) {
          res.writeHead(502, { 'Content-Type': 'text/plain' });
          res.end(`terminal proxy error: ${String(e?.message || e).slice(0, 120)}`);
        }
      });
      // ── Computer desktop proxy (/computer-desk/<agentId>/*) ──
      // Live GUI desktop (noVNC over websockify→x11vnc). Same trust model
      // as the terminal proxy: localhost-only container port, authenticated
      // same-origin route, interactive by nature = take control.
      server.middlewares.use('/computer-desk/', async (req: any, res: any, next: any) => {
        const rawUrl = req.url || '';
        const m = /^\/([a-zA-Z0-9-]+)(\/.*)?$/.exec(rawUrl.split('?')[0]);
        if (!m) return next();
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': req.headers.origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        const origin = req.headers.origin;
        if (!isAllowedOrigin(origin, req.headers.host)) {
          res.writeHead(403, { 'Content-Type': 'text/plain' });
          return res.end('forbidden');
        }
        const agentId = m[1];
        const rest = (m[2] || '/') + (rawUrl.includes('?') ? '?' + rawUrl.split('?').slice(1).join('?') : '');
        try {
          const d = await computerDesktop(agentId);
          if (!d.ok || !d.port) {
            res.writeHead(502, { 'Content-Type': 'text/plain' });
            return res.end(`desktop unavailable: ${d.error || 'no port'}`);
          }
          const proxy = await termProxyFor(d.port);
          req.url = rest;
          proxy.web(req, res);
        } catch (e: any) {
          res.writeHead(502, { 'Content-Type': 'text/plain' });
          res.end(`desktop proxy error: ${String(e?.message || e).slice(0, 120)}`);
        }
      });
      // WebSocket upgrade for ttyd's /ws channel and noVNC's websockify.
      server.httpServer?.on('upgrade', (req: any, socket: any, head: any) => {
        try {
          const pathOnly = (req.url || '').split('?')[0];
          const tm = /^\/computer-term\/([a-zA-Z0-9-]+)(\/.*)?$/.exec(pathOnly);
          const dm = /^\/computer-desk\/([a-zA-Z0-9-]+)(\/.*)?$/.exec(pathOnly);
          const m = tm || dm;
          if (!m) return; // not ours — let other upgrade handlers see it
          const agentId = m[1];
          const port = tm ? computerPort(agentId) : computerDeskPort(agentId);
          if (!port) { socket.destroy(); return; }
          const rest = m[2] || '/';
          termProxyFor(port).then((proxy: any) => {
            req.url = rest;
            proxy.ws(req, socket, head);
          }).catch(() => socket.destroy());
        } catch { try { socket.destroy(); } catch {} }
      });

      // ── Agent→agent message bus (/api/cortex/agents/messages*) ──
      // Governed peer channel: typed envelopes (handoff/signal/request/ack),
      // durable, rate-limited, injected into the recipient's next LLM call.
      // GET lists; POST sends (from may be 'crew'/'cortex' for operators).
      server.middlewares.use('/api/cortex/agents/messages', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        const isAllowed = isAllowedOrigin(origin, req.headers.host);
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (!isAllowed) return next();
        if (req.method === 'GET') {
          agentCors(req, res);
          try {
            const url = new URL(req.url || '/', 'http://localhost');
            const agentId = url.searchParams.get('agentId') || undefined;
            const status = url.searchParams.get('status') || undefined;
            const limit = Math.min(Number(url.searchParams.get('limit')) || 100, 300);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, messages: listMessages({ agentId, status, limit }) }));
          } catch (e: any) {
            res.writeHead(500);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'messages read failed' }));
          }
          return;
        }
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const result = sendMessage({
              from: String(parsed.from || 'crew'),
              to: String(parsed.to || ''),
              type: String(parsed.type || ''),
              payload: String(parsed.payload || parsed.message || ''),
              correlationId: parsed.correlationId ? String(parsed.correlationId) : undefined,
              causationId: parsed.causationId ? String(parsed.causationId) : undefined,
              channel: parsed.channel ? String(parsed.channel) : undefined,
              requiresAck: parsed.requiresAck === true || undefined,
              evidenceRefs: Array.isArray(parsed.evidenceRefs) ? parsed.evidenceRefs.map(String) : undefined,
              priority: parsed.priority === 'urgent' ? 'urgent' : undefined,
              ventureId: parsed.ventureId ? String(parsed.ventureId) : undefined,
              dedupeKey: parsed.dedupeKey ? String(parsed.dedupeKey) : undefined,
              ttlMs: parsed.ttlMs ? Number(parsed.ttlMs) : undefined,
            });
            // Urgent wake: an idle agent never sees messages until its next
            // routine fires — submit a real task so the injection path runs
            // now. Never preempts running work; budget gates still apply.
            let woke = false;
            if (result.ok && !result.deduped && parsed.priority === 'urgent' && result.message) {
              const agent = agentRuntime.getAgent(result.message.to as any);
              if (agent && agent.status === 'idle') {
                const wakeText = `You have urgent pending agent message(s) — address them per the AGENT MESSAGES block in your context.`;
                const t = agentRuntime.submitTask(result.message.to as any, 'message_flush', 'Agent message wake-up', {
                  instruction: wakeText,
                  pendingCount: 1,
                });
                woke = t.ok === true;
              }
            }
            agentCors(req, res);
            res.writeHead(result.ok ? (result.deduped ? 200 : 201) : 400);
            res.end(JSON.stringify({ ok: result.ok, deduped: result.deduped, woke, message: result.message, error: result.error }));
          } catch (e: any) {
            agentCors(req, res);
            res.writeHead(400);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'bad request' }));
          }
        });
      });

      // ── Agent Mesh observability (/api/cortex/agents/mesh) ──
      // Fleet spec §1: channel taxonomy, ack backlog, dead-letter queue.
      server.middlewares.use('/api/cortex/agents/mesh', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        agentCors(req, res);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, channels: MESH_CHANNELS, ...meshStats(), deadLetters: deadLetters(50) }));
      });

      // ── Shared Workspace (/api/cortex/agents/workspace) ──
      // Fleet spec §2: namespaced KV. Crew/operator is admin (canWrite
      // bypasses agent ACLs for 'crew'/'cortex'). GET ?ns=&key= reads or
      // lists; POST {op:read|write|delete|list|archive-mission,...} mutates.
      server.middlewares.use('/api/cortex/agents/workspace', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        const isAllowed = isAllowedOrigin(origin, req.headers.host);
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (!isAllowed) return next();
        agentCors(req, res);
        const json = (code: number, body: any) => {
          res.writeHead(code, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        if (req.method === 'GET') {
          try {
            const url = new URL(req.url || '/', 'http://localhost');
            const ns = url.searchParams.get('ns') || '';
            const key = url.searchParams.get('key') || '';
            if (!isValidNamespace(ns)) return json(400, { ok: false, error: `invalid namespace: ${ns}` });
            if (key) return json(200, wsRead(ns, key));
            return json(200, wsList(ns));
          } catch (e: any) {
            return json(500, { ok: false, error: e?.message || 'workspace read failed' });
          }
        }
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const p = JSON.parse(body || '{}');
            const op = String(p.op || '');
            const ns = String(p.ns || '');
            const key = String(p.key || '');
            const asAgent = String(p.agentId || 'crew');
            if (!isValidNamespace(ns)) return json(400, { ok: false, error: `invalid namespace: ${ns}` });
            if (op === 'write') return json(200, wsWrite(asAgent, ns, key, p.value, { expectVersion: typeof p.expectVersion === 'number' ? p.expectVersion : undefined, ttlMs: typeof p.ttlMs === 'number' ? p.ttlMs : undefined }));
            if (op === 'delete') return json(200, wsDelete(asAgent, ns, key));
            if (op === 'read') return json(200, wsRead(ns, key));
            if (op === 'list') return json(200, wsList(ns));
            if (op === 'archive-mission') return json(200, archiveMission(asAgent, String(p.missionId || key || ns.split(':')[1] || '')));
            if (op === 'stats') return json(200, { ok: true, ...workspaceStats() });
            return json(400, { ok: false, error: `unknown op: ${op}` });
          } catch (e: any) {
            return json(400, { ok: false, error: e?.message || 'bad request' });
          }
        });
      });

      // ── Verification Pipeline (/api/cortex/agents/verifications) ──
      // Fleet spec §5: peer-review requests dispatched over the mesh;
      // votes arrive as correlated verdict.request replies; consensus
      // resolves or escalates to the Initiative Inbox.
      server.middlewares.use('/api/cortex/agents/verifications', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        const isAllowed = isAllowedOrigin(origin, req.headers.host);
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (!isAllowed) return next();
        agentCors(req, res);
        const json = (code: number, body: any) => {
          res.writeHead(code, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        if (req.method === 'GET') {
          try {
            const url = new URL(req.url || '/', 'http://localhost');
            const id = url.searchParams.get('id') || '';
            if (id) return json(200, { ok: true, verification: getVerification(id) ?? null });
            if (url.searchParams.get('stats')) return json(200, { ok: true, ...verificationStats() });
            const status = url.searchParams.get('status') || undefined;
            const limit = Math.min(Number(url.searchParams.get('limit')) || 50, 100);
            return json(200, { ok: true, verifications: listVerifications({ status: status as any, limit }) });
          } catch (e: any) {
            return json(500, { ok: false, error: e?.message || 'verifications read failed' });
          }
        }
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const p = JSON.parse(body || '{}');
            const r = openVerification({
              subject: String(p.subject || ''),
              claim: String(p.claim || ''),
              evidence: p.evidence ? String(p.evidence) : undefined,
              requestedBy: p.requestedBy ? String(p.requestedBy) : 'crew',
              verifierIds: Array.isArray(p.verifierIds) ? p.verifierIds.map(String) : undefined,
              windowMs: p.windowMs ? Number(p.windowMs) : undefined,
            });
            json(r.ok ? 201 : 400, r);
          } catch (e: any) {
            json(400, { ok: false, error: e?.message || 'bad request' });
          }
        });
      });

      // ── Patrols (/api/cortex/agents/patrols) ──
      // Fleet spec §3: patrol specs + verification-gate state.
      server.middlewares.use('/api/cortex/agents/patrols', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        agentCors(req, res);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, state: patrolState(), specs: listPatrolSpecs() }));
      });

      // ── Skill Marketplace (/api/cortex/agents/skills) ──
      // Fleet spec §4: manifest registry in the shared workspace.
      server.middlewares.use('/api/cortex/agents/skills', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        const isAllowed = isAllowedOrigin(origin, req.headers.host);
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (!isAllowed) return next();
        agentCors(req, res);
        const json = (code: number, body: any) => {
          res.writeHead(code, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        if (req.method === 'GET') {
          try {
            const url = new URL(req.url || '/', 'http://localhost');
            const name = url.searchParams.get('name') || '';
            if (name) { const s = getSkill(name); return json(s ? 200 : 404, s ? { ok: true, skill: s } : { ok: false, error: 'not found' }); }
            if (url.searchParams.get('stats')) return json(200, { ok: true, ...skillStats() });
            return json(200, { ok: true, skills: listSkills() });
          } catch (e: any) { return json(500, { ok: false, error: e?.message || 'skills read failed' }); }
        }
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const p = JSON.parse(body || '{}');
            const op = String(p.op || '');
            const agentId = String(p.agentId || 'crew');
            if (op === 'register') return json(200, registerSkill(agentId, p.manifest));
            if (op === 'acquire') return json(200, acquireSkill(agentId, String(p.name || ''), p.version ? String(p.version) : undefined));
            if (op === 'release') return json(200, releaseSkill(agentId, String(p.name || '')));
            if (op === 'compose') return json(200, composeSkills(agentId, Array.isArray(p.names) ? p.names.map(String) : []));
            if (op === 'outcome') { recordSkillOutcome(String(p.name || ''), p.success === true); return json(200, { ok: true }); }
            return json(400, { ok: false, error: `unknown op: ${op}` });
          } catch (e: any) { return json(400, { ok: false, error: e?.message || 'bad request' }); }
        });
      });

      // ── Learning layer (/api/cortex/agents/learning) ──
      // Fleet spec §6: bandit policies per agent+task-class.
      server.middlewares.use('/api/cortex/agents/learning', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        agentCors(req, res);
        const json = (code: number, body: any) => {
          res.writeHead(code, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        if (req.method === 'GET') {
          try {
            const url = new URL(req.url || '/', 'http://localhost');
            const agentId = url.searchParams.get('agentId') || '';
            const kind = url.searchParams.get('kind') || '';
            if (agentId && kind) return json(200, { ok: true, ...selectPolicy(agentId, kind) });
            return json(200, { ok: true, arms: POLICY_ARMS, policies: agentId ? policyStats(agentId) : {} });
          } catch (e: any) { return json(500, { ok: false, error: e?.message || 'learning read failed' }); }
        }
        next();
      });

      // ── Flux routing (/api/cortex/agents/flux) ──
      // Slime-mold structural learning: which agent each task-kind
      // actually flows through. ?kind= returns the ranked candidate list.
      server.middlewares.use('/api/cortex/agents/flux', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        agentCors(req, res);
        const json = (code: number, body: any) => {
          res.writeHead(code, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        if (req.method === 'GET') {
          try {
            const url = new URL(req.url || '/', 'http://localhost');
            const kind = url.searchParams.get('kind') || '';
            if (kind) {
              const candidates = agentRuntime.listAgents()
                .filter((a: any) => a.status !== 'retired')
                .map((a: any) => String(a.id));
              return json(200, { ok: true, kind, ranked: fluxRank(kind, candidates) });
            }
            return json(200, { ok: true, edges: fluxMap() });
          } catch (e: any) { return json(500, { ok: false, error: e?.message || 'flux read failed' }); }
        }
        next();
      });

      // ── Ambient signals (/api/cortex/agents/signals) ──
      // Plant/fungal import: decaying peer pheromone traces — recent
      // success/strain/activity agents sense without asking.
      server.middlewares.use('/api/cortex/agents/signals', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        agentCors(req, res);
        const json = (code: number, body: any) => {
          res.writeHead(code, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        if (req.method === 'GET') {
          try {
            const url = new URL(req.url || '/', 'http://localhost');
            const agentId = url.searchParams.get('agentId') || undefined;
            if (agentId) return json(200, { ok: true, agentId, field: ambientField(agentId) });
            return json(200, { ok: true, traces: signalMap(), field: ambientField() });
          } catch (e: any) { return json(500, { ok: false, error: e?.message || 'signals read failed' }); }
        }
        next();
      });

      // ── Self-investigations (/api/cortex/agents/investigations) ──
      // The notice→investigate arc: anomalies she senses become governed
      // tasks; findings are what those tasks actually returned.
      server.middlewares.use('/api/cortex/agents/investigations', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        agentCors(req, res);
        const json = (code: number, body: any) => {
          res.writeHead(code, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        if (req.method === 'GET') {
          try {
            const url = new URL(req.url || '/', 'http://localhost');
            const tick = url.searchParams.get('tick') === '1';
            if (tick) return json(200, { ok: true, ...selfInvestigationTick(agentRuntime) });
            const limit = Math.min(Number(url.searchParams.get('limit')) || 10, 50);
            return json(200, { ok: true, findings: getRecentInvestigations(limit), state: getInvestigationState(), remediation: remediationStats() });
          } catch (e: any) { return json(500, { ok: false, error: e?.message || 'investigations read failed' }); }
        }
        next();
      });

      // ── Mission Control (/api/cortex/agents/mission-control) ──
      // Fleet spec §7 backend: one aggregate telemetry feed for the dashboard.
      server.middlewares.use('/api/cortex/agents/mission-control', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        agentCors(req, res);
        try {
          const snap = agentRuntime.snapshot();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            at: Date.now(),
            agents: (snap.agents || []).map((a: any) => ({
              id: a.id, name: a.name, status: a.status,
              tasksCompleted: a.tasksCompleted, tasksFailed: a.tasksFailed,
              currentTaskId: a.currentTaskId ?? null,
            })),
            tasks: { queued: (snap.tasks || []).filter((t: any) => t.status === 'queued').length, running: (snap.tasks || []).filter((t: any) => t.status === 'running').length },
            // Honest recent window — lifetime counters accumulate old
            // dependency outages; this is the "right now" failure view.
            window24h: snap.runtime?.window24h ?? {},
            mesh: meshBusStats(),
            workspace: wsStoreStats(),
            skills: skillStats(),
            verifications: verificationStats(),
            patrols: patrolState(),
          }));
        } catch (e: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: e?.message || 'mission-control failed' }));
        }
      });

      // ── Mission Control page (/api/cortex/mission-control) ──
      // Fleet spec §7: self-contained dashboard polling the aggregate feed.
      server.middlewares.use('/api/cortex/mission-control', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        if (req.method !== 'GET') return next();
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(MISSION_CONTROL_HTML);
      });

      // ── Venture plan items (/api/cortex/ventures/plan) ──
      // User-authored operating plan per venture — the editable layer in the
      // PLAN tab. Distinct from mission goals/ops/blocks (engine-owned).
      // Registered BEFORE /api/cortex/ventures — connect prefix-matches.
      // GET  ?venture=<id>           → items for that venture
      // POST {action:'upsert', ventureId, ...item} → create/update
      // POST {action:'delete', ventureId, id}      → remove
      server.middlewares.use('/api/cortex/ventures/plan', async (req: any, res: any, next: any) => {
        agentCors(req, res);
        if (req.method === 'GET') {
          try {
            const url = new URL(req.url || '', 'http://localhost');
            const ventureId = String(url.searchParams.get('venture') || '');
            if (!isValidVenture(ventureId)) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: false, error: 'unknown venture' }));
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, items: listPlanItems(ventureId) }));
          } catch (e: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
          }
          return;
        }
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST') return next();
        try {
          let body = '';
          for await (const chunk of req) body += chunk;
          const p = JSON.parse(body || '{}');
          if (!isValidVenture(p.ventureId)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: 'unknown venture' }));
          }
          if (p.action === 'delete') {
            const ok = deletePlanItem(String(p.ventureId), String(p.id || ''));
            res.writeHead(ok ? 200 : 404, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok, items: listPlanItems(String(p.ventureId)) }));
          }
          if (p.action === 'upsert') {
            const item = upsertPlanItem({
              ventureId: String(p.ventureId),
              id: p.id ? String(p.id) : undefined,
              title: p.title !== undefined ? String(p.title) : undefined,
              kind: p.kind !== undefined ? String(p.kind) : undefined,
              done: p.done !== undefined ? !!p.done : undefined,
              dueDate: p.dueDate !== undefined ? (p.dueDate === null ? null : Number(p.dueDate)) : undefined,
            });
            res.writeHead(item ? 200 : 400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify(item ? { ok: true, item, items: listPlanItems(String(p.ventureId)) } : { ok: false, error: 'invalid item' }));
          }
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'unknown action' }));
        } catch (e: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
        }
      });

      // ── Venture assets (/api/cortex/ventures/assets) ──
      // Per-venture file store — agents drop deliverables (images, docs,
      // exports) into .cortex-runtime/venture-assets/<ventureId>/. GET lists,
      // GET ?file= streams a file inline (image preview), POST upload
      // (base64, ≤10MB) or delete. Registered BEFORE /api/cortex/ventures.
      const VENTURE_ASSET_MAX = 10 * 1024 * 1024;
      const assetDir = (vid: string) => path.join(process.cwd(), '.cortex-runtime', 'venture-assets', vid);
      const safeAssetName = (n: string) => String(n || '').replace(/[/\\]/g, '_').replace(/\.\./g, '_').slice(0, 200);
      server.middlewares.use('/api/cortex/ventures/assets', (req: any, res: any, next: any) => {
        agentCors(req, res);
        const url = new URL(req.url || '', 'http://localhost');
        const ventureId = String(url.searchParams.get('venture') || '');
        const fileName = safeAssetName(url.searchParams.get('file') || '');
        // Stream a single file (inline for image preview).
        if (req.method === 'GET' && fileName) {
          try {
            if (!isValidVenture(ventureId)) throw new Error('unknown venture');
            const fp = path.join(assetDir(ventureId), fileName);
            if (!fp.startsWith(assetDir(ventureId)) || !fsSync.existsSync(fp)) throw new Error('not found');
            const ext = path.extname(fileName).toLowerCase();
            const mime: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.json': 'application/json', '.md': 'text/markdown', '.txt': 'text/plain', '.csv': 'text/csv', '.zip': 'application/zip' };
            res.writeHead(200, { 'Content-Type': mime[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
            return fsSync.createReadStream(fp).pipe(res);
          } catch (e: any) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
          }
        }
        if (req.method === 'GET') {
          try {
            if (!isValidVenture(ventureId)) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: false, error: 'unknown venture' }));
            }
            const dir = assetDir(ventureId);
            const items = fsSync.existsSync(dir)
              ? fsSync.readdirSync(dir).filter((f: string) => fsSync.statSync(path.join(dir, f)).isFile()).map((f: string) => {
                  const st = fsSync.statSync(path.join(dir, f));
                  return { name: f, size: st.size, mtime: st.mtimeMs };
                }).sort((a: any, b: any) => b.mtime - a.mtime)
              : [];
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: true, items }));
          } catch (e: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
          }
        }
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); if (body.length > VENTURE_ASSET_MAX * 1.5) req.destroy(); });
        req.on('end', () => {
          try {
            const p = JSON.parse(body || '{}');
            if (!isValidVenture(p.ventureId)) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: false, error: 'unknown venture' }));
            }
            const dir = assetDir(String(p.ventureId));
            fsSync.mkdirSync(dir, { recursive: true });
            if (p.action === 'delete') {
              const name = safeAssetName(String(p.name || ''));
              const fp = path.join(dir, name);
              if (!fp.startsWith(dir) || !fsSync.existsSync(fp)) throw new Error('not found');
              fsSync.unlinkSync(fp);
              res.writeHead(200, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: true }));
            }
            if (p.action === 'upload') {
              const name = safeAssetName(String(p.name || ''));
              if (!name) throw new Error('name required');
              const b64 = String(p.dataBase64 || '');
              const buf = Buffer.from(b64, 'base64');
              if (!buf.length || buf.length > VENTURE_ASSET_MAX) throw new Error(`file empty or >${VENTURE_ASSET_MAX / 1024 / 1024}MB`);
              fsSync.writeFileSync(path.join(dir, name), buf);
              res.writeHead(200, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: true, name, size: buf.length }));
            }
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'unknown action' }));
          } catch (e: any) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
          }
        });
      });

      // ── Venture tools (/api/cortex/ventures/tools) ──
      // Registry of the cortex-* component repos we are implementing —
      // scans the sibling cortex-repos directory and reports package.json
      // metadata + git remote state so the TOOLS tab shows real progress
      // (implemented / pushed / released) instead of a static list.
      server.middlewares.use('/api/cortex/ventures/tools', (req: any, res: any, next: any) => {
        if (req.method !== 'GET') return next();
        agentCors(req, res);
        try {
          const reposRoot = path.join(process.cwd(), '..', 'cortex-repos');
          const tools: any[] = [];
          if (fsSync.existsSync(reposRoot)) {
            for (const dir of fsSync.readdirSync(reposRoot)) {
              const pkgPath = path.join(reposRoot, dir, 'package.json');
              if (!fsSync.existsSync(pkgPath)) continue;
              let pkg: any = {};
              try { pkg = JSON.parse(fsSync.readFileSync(pkgPath, 'utf8')); } catch { }
              const readmePath = path.join(reposRoot, dir, 'README.md');
              let desc = '';
              try {
                const md = fsSync.readFileSync(readmePath, 'utf8');
                const m = md.match(/^#\s+(.+)$/m);
                desc = m ? m[1].trim() : '';
              } catch { }
              let remote = '';
              try {
                remote = execSync(`git -C "${path.join(reposRoot, dir)}" remote get-url origin 2>/dev/null || true`, { encoding: 'utf8' }).trim();
              } catch { }
              const testDir = path.join(reposRoot, dir, 'test');
              const hasTests = fsSync.existsSync(testDir) && fsSync.readdirSync(testDir).some((f: string) => f.endsWith('.test.ts'));
              tools.push({
                name: dir,
                packageName: pkg.name || dir,
                description: pkg.description || desc,
                version: pkg.version || '0.0.0',
                license: pkg.license || 'UNKNOWN',
                hasTests,
                hasReadme: fsSync.existsSync(readmePath),
                remote: remote || null,
                pushed: !!remote,
              });
            }
          }
          tools.sort((a, b) => a.name.localeCompare(b.name));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, tools, root: reposRoot }));
        } catch (e: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
        }
      });

      // ── Venture registry (/api/cortex/ventures) ──
      // Enterprise console scope dimension. GET returns the registry plus
      // live counts derived from real state — tasks (input.ventureId),
      // goals/ops/blocks, distribution queue (type-prefix derivation),
      // and 7d yield attribution. Untagged work counts under 'cortex'.
      server.middlewares.use('/api/cortex/ventures', (req: any, res: any, next: any) => {
        if (req.method !== 'GET') return next();
        agentCors(req, res);
        try {
          const ventures = listVentures();
          const state = loadMission();
          const src = missionSourcesSafe();
          const yieldByVenture = ventureYieldBreakdown(src.archive);
          // Live task counts — agent runtime snapshot (open tasks only) PLUS
          // the user-task mirror (.cortex-runtime/tasks-snapshot.json), so
          // card numbers match what the console TASKS tab renders.
          const tasks: any[] = agentRuntime.snapshot().tasks as any[];
          const openByVenture: Record<string, number> = {};
          const agentOpenByVenture: Record<string, number> = {};
          const userOpenByVenture: Record<string, number> = {};
          for (const t of tasks) {
            if (t.status === 'completed' || t.status === 'failed' || t.status === 'cancelled') continue;
            const vid = String((t.input as any)?.ventureId || 'cortex');
            openByVenture[vid] = (openByVenture[vid] || 0) + 1;
            agentOpenByVenture[vid] = (agentOpenByVenture[vid] || 0) + 1;
          }
          try {
            const uts = JSON.parse(fsSync.readFileSync(path.join(process.cwd(), '.cortex-runtime', 'tasks-snapshot.json'), 'utf-8'));
            for (const t of (Array.isArray(uts?.tasks) ? uts.tasks : [])) {
              if (t.completed || t.status === 'completed') continue;
              const vid = String(t.ventureId || t.input?.ventureId || 'cortex');
              openByVenture[vid] = (openByVenture[vid] || 0) + 1;
              userOpenByVenture[vid] = (userOpenByVenture[vid] || 0) + 1;
            }
          } catch { /* mirror unreadable — agent counts still honest */ }
          // Distribution queue venture derivation (type prefixes).
          const distCounts: Record<string, { pending: number; done: number; failed: number }> = {};
          try {
            const q = JSON.parse(fsSync.readFileSync(path.join(process.cwd(), 'storefront', 'distribution-queue.json'), 'utf-8'));
            for (const item of (Array.isArray(q) ? q : q.items || [])) {
              const vid = ventureFromQueueType(item?.type);
              const c = distCounts[vid] ??= { pending: 0, done: 0, failed: 0 };
              const st = String(item?.status || '');
              if (st === 'done' || st === 'completed') c.done++;
              else if (st === 'failed' || st === 'error') c.failed++;
              else c.pending++;
            }
          } catch { /* queue unreadable — counts stay empty, honest */ }
          // Pending Crew decisions per venture — proposals carry ventureId
          // when filed from scoped work; unscoped proposals count under cortex.
          const pendingProps = listStrategyProposals('pending');
          const propsByVenture: Record<string, number> = {};
          for (const p of pendingProps) {
            const vid = String((p as any).ventureId || 'cortex');
            propsByVenture[vid] = (propsByVenture[vid] || 0) + 1;
          }
          // Stalled goals per venture — active goals with zero linked work.
          const gp = goalProgress(state, src.archive);
          const goalById = new Map(state.goals.map((g) => [g.id, g]));
          const stalledByVenture: Record<string, number> = {};
          for (const g of gp) {
            if (!g.orphaned && g.progress > 0) continue;
            const full = goalById.get(g.goalId);
            if (!full || full.status !== 'active') continue;
            const vid = String(full.ventureId || 'cortex');
            stalledByVenture[vid] = (stalledByVenture[vid] || 0) + 1;
          }
          // Phase 3 health score — computed only from real signals; a venture
          // with no activity data reports health:null ('no data'), never a
          // fabricated number. Components: 7d yield rate, distribution
          // success, goal progress, open-task flow.
          const healthOf = (v: any) => {
            const y = v.yield7d || { runs: 0, completions: 0 };
            const d = v.distribution || { pending: 0, done: 0, failed: 0 };
            const reasons: string[] = [];
            const parts: { w: number; v: number }[] = [];
            if (y.runs > 0) {
              const rate = y.completions / y.runs;
              parts.push({ w: 40, v: rate * 40 });
              reasons.push(`yield ${(rate * 100).toFixed(0)}% over ${y.runs} runs`);
            }
            const distTotal = d.done + d.failed + d.pending;
            if (distTotal > 0) {
              const dh = d.done / distTotal;
              parts.push({ w: 30, v: dh * 30 });
              if (d.failed > 0) reasons.push(`${d.failed} failed distribution items`);
            }
            if (v.goals > 0) {
              const stalled = stalledByVenture[v.id] || 0;
              const gh = stalled === 0 ? 1 : Math.max(0, 1 - stalled / v.goals);
              parts.push({ w: 20, v: gh * 20 });
              if (stalled > 0) reasons.push(`${stalled} stalled goal(s)`);
            }
            if (y.runs > 0 || distTotal > 0 || v.goals > 0 || v.openTasks > 0) {
              parts.push({ w: 10, v: v.openTasks === 0 ? 10 : 10 * Math.min(1, (y.runs / 7) / Math.max(1, v.openTasks)) });
            }
            if (!parts.length) return { score: null, band: 'no-data', reasons: ['no activity data yet'] };
            const wsum = parts.reduce((a, p) => a + p.w, 0);
            const score = Math.round(parts.reduce((a, p) => a + p.v, 0) / wsum * 100);
            const band = score >= 70 ? 'nominal' : score >= 40 ? 'degraded' : 'critical';
            return { score, band, reasons };
          };
          // OMNI outbound cadence — real posting windows from the storefront
          // catalog so the mission calendar can render scheduled drops.
          let omniPostingWindows: any = null;
          try {
            const cat = JSON.parse(fsSync.readFileSync(path.join(process.cwd(), 'storefront', 'products', 'catalog-v2.json'), 'utf-8'));
            omniPostingWindows = cat?.postingWindows || null;
          } catch { /* catalog unreadable — venture reports no windows, honest */ }
          const cards = ventures.map((v) => {
            const card = {
              ...v,
              postingWindows: v.id === 'omni' ? omniPostingWindows : undefined,
              goals: state.goals.filter((g) => (g.ventureId || 'cortex') === v.id).length,
              opsItems: state.opsItems.filter((o) => (o.ventureId || 'cortex') === v.id).length,
              openBlocks: state.blocks.filter((b) => (b.ventureId || 'cortex') === v.id && b.status === 'planned').length,
              openTasks: openByVenture[v.id] || 0,
              openAgentTasks: agentOpenByVenture[v.id] || 0,
              openUserTasks: userOpenByVenture[v.id] || 0,
              pendingProposals: propsByVenture[v.id] || 0,
              stalledGoals: stalledByVenture[v.id] || 0,
              yield7d: yieldByVenture[v.id] || { runs: 0, completions: 0, agents: {} },
              distribution: distCounts[v.id] || { pending: 0, done: 0, failed: 0 },
            };
            const health = healthOf(card);
            // Attention rank: pending Crew decisions weigh heaviest, then
            // failures/stalls, then raw backlog. Spec: sort by attention.
            const d = card.distribution;
            const attention = card.pendingProposals * 3 + d.failed * 2 + card.stalledGoals * 2 + card.openTasks + d.pending;
            return { ...card, health, attention };
          }).sort((a, b) => b.attention - a.attention || a.id.localeCompare(b.id));
          // Untagged-but-real ventures in yield data that aren't registered
          // still surface — nothing silently dropped.
          const unregistered = Object.keys(yieldByVenture).filter((id) => !ventures.some((v) => v.id === id));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, ventures: cards, unregisteredYield: unregistered }));
        } catch (e: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
        }
      });

      // POST /api/cortex/ventures/update — governance writes: pause/resume
      // (kill switch), schedule cadence, daily cycle budget.
      server.middlewares.use('/api/cortex/ventures/update', async (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST') return next();
        agentCors(req, res);
        try {
          let body = '';
          for await (const chunk of req) body += chunk;
          const { id, paused, scheduleMinutes, budgetPerDay, taskBudgetPerDay, status } = JSON.parse(body || '{}');
          if (!isValidVenture(id)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: 'unknown venture' }));
          }
          const v = updateVenture(id, { paused, scheduleMinutes, budgetPerDay, taskBudgetPerDay, status });
          res.writeHead(v ? 200 : 400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(v ? { ok: true, venture: v } : { ok: false, error: 'invalid patch' }));
        } catch (e: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
        }
      });

      // ── Mission log (/api/cortex/missions) ──
      // Read-only feed of deep-work missions the client-side
      // CortexMissionEngine persists to .cortex/missions/*.json via the
      // write_file host tool. Powers the MISSION LOG panel in
      // CortexFoundryNav — the drawer on /cortex/chat only auto-opens,
      // this makes the log reachable from the Foundry menu.
      server.middlewares.use('/api/cortex/missions', (req: any, res: any, next: any) => {
        if (req.method !== 'GET') return next();
        agentCors(req, res);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        try {
          const dir = path.join(process.cwd(), '.cortex', 'missions');
          const files = fsSync.readdirSync(dir).filter((f: string) => f.endsWith('.json'));
          const missions = files
            .map((f: string) => {
              try {
                const m = JSON.parse(fsSync.readFileSync(path.join(dir, f), 'utf8'));
                return {
                  id: m.id, title: m.title, objective: m.objective,
                  status: m.status, overallProgress: m.overallProgress,
                  riskClass: m.riskClass,
                  createdAt: m.createdAt, updatedAt: m.updatedAt,
                  milestones: Array.isArray(m.milestones) ? m.milestones.length : 0,
                  steps: Array.isArray(m.executionTrace) ? m.executionTrace.length : 0,
                  resultSummary: m.resultSummary || '',
                  reportPath: m.reportPath || '',
                };
              } catch { return null; }
            })
            .filter(Boolean)
            .sort((a: any, b: any) => (b.updatedAt || 0) - (a.updatedAt || 0))
            .slice(0, 50);
          res.end(JSON.stringify({ ok: true, missions }));
        } catch (e: any) {
          res.end(JSON.stringify({ ok: true, missions: [], error: String(e?.message || e) }));
        }
      });

      // ── Mission loop (/api/cortex/mission/*) ──
      // Goals → tasks → calendar → agents → evidence. See CORTEX_MISSION_LOOP_SPEC.md.
      // GET  ?action=state|cadence  → verified state / cadence report
      // POST {action: upsert_goal|upsert_ops|set_prefs|verify_ops|plan_blocks|cadence_apply, ...}
      server.middlewares.use('/api/cortex/mission', (req: any, res: any, next: any) => {
        const send = (code: number, body: any) => {
          agentCors(req, res);
          res.writeHead(code, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        const missionSources = missionSourcesSafe;
        const cadenceReport = (state: any, apply: boolean) => {
          const src = missionSources();
          const yields = routineYield(src.archive, src.now - 7 * 86_400_000);
          const routines = agentRuntime.listRoutines();
          // Rebuild cadence entries from live routines.
          const byId = new Map<string, CadenceEntry>(state.cadence.map((c: CadenceEntry) => [c.routineId, c]));
          const suggestions: any[] = [];
          const applied: any[] = [];
          const proposals: any[] = [];
          for (const r of routines) {
            let entry = byId.get(r.id);
            if (!entry) {
              entry = { routineId: r.id, agentId: r.agentId, kind: r.kind, intervalMin: r.everyMinutes, baseMin: r.everyMinutes, runs: 0, completions: 0, adjustments: [] };
              byId.set(r.id, entry);
            }
            entry.intervalMin = r.everyMinutes;
            const y = yields.get(r.id) ?? { runs: 0, completions: 0 };
            entry.runs = y.runs; entry.completions = y.completions;
            const s = suggestCadence(entry, y);
            if (!s) continue;
            suggestions.push(s);
            if (apply && s.autoApply) {
              const res = agentRuntime.updateRoutine(r.id, { everyMinutes: s.toMin });
              if (res.ok) {
                entry.intervalMin = s.toMin;
                entry.adjustments.push({ at: src.now, from: s.fromMin, to: s.toMin, reason: s.reason });
                applied.push({ routineId: r.id, from: s.fromMin, to: s.toMin });
              }
            } else if (apply && !s.autoApply) {
              // Out-of-bounds suggestions never auto-apply — reported for
              // Crew review instead of silently tuning past guardrails.
              proposals.push({ routineId: r.id, held: true, reason: s.reason, from: s.fromMin, to: s.toMin });
            }
          }
          state.cadence = [...byId.values()];
          return { suggestions, applied, proposals };
        };

        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method === 'GET') {
          const action = new URL(req.url || '/', 'http://localhost').searchParams.get('action') || 'state';
          try {
            const state = loadMission();
            const src = missionSources();
            verifyOps(state, src);
            try { notifyPaceRelevantEvent(); } catch {}
            if (action === 'cadence') {
              const report = cadenceReport(state, false);
              saveMission(state);
              return send(200, { ok: true, cadence: state.cadence, ...report });
            }
            saveMission(state);
            return send(200, {
              ok: true,
              goals: state.goals,
              opsItems: state.opsItems,
              blocks: state.blocks.filter((b) => b.status !== 'done' || Date.now() - b.end < 7 * 86_400_000).slice(-100),
              prefs: state.prefs,
              goalProgress: goalProgress(state, src.archive),
              cadence: state.cadence,
              updatedAt: state.updatedAt,
            });
          } catch (e: any) {
            return send(500, { ok: false, error: String(e?.message || e) });
          }
        }
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const p = JSON.parse(body || '{}');
            const state = loadMission();
            const src = missionSources();
            switch (String(p.action || '')) {
              case 'upsert_goal': {
                if (!p.title) return send(400, { ok: false, error: 'title required' });
                if (p.ventureId && !isValidVenture(String(p.ventureId))) return send(400, { ok: false, error: `unknown venture: ${String(p.ventureId).slice(0, 40)}` });
                const g = upsertGoal(state, {
                  id: p.id, title: String(p.title), description: p.description,
                  horizon: p.horizon, targetDate: p.targetDate, status: p.status,
                  ventureId: p.ventureId ? String(p.ventureId) : undefined,
                  taskIds: Array.isArray(p.taskIds) ? p.taskIds.map(String) : undefined,
                });
                break;
              }
              case 'upsert_ops': {
                if (p.ventureId && !isValidVenture(String(p.ventureId))) return send(400, { ok: false, error: `unknown venture: ${String(p.ventureId).slice(0, 40)}` });
                const item: OpsItem = {
                  id: String(p.id || `ops-${Date.now().toString(36)}`),
                  label: String(p.label || ''),
                  evidence: p.evidence || { type: 'manual' },
                  done: false,
                  staleAfterDays: p.staleAfterDays,
                  ventureId: p.ventureId ? String(p.ventureId) : undefined,
                  goalId: p.goalId ? String(p.goalId).slice(0, 60) : undefined,
                  createdAt: Date.now(),
                };
                if (!item.label) return send(400, { ok: false, error: 'label required' });
                state.opsItems = state.opsItems.filter((o) => o.id !== item.id);
                state.opsItems.push(item);
                break;
              }
              case 'ops_done': {
                // Crew manually checks a manual-evidence item — the only
                // legitimate hand-set done in the system.
                const it = state.opsItems.find((o) => o.id === p.id);
                if (!it) return send(404, { ok: false, error: 'unknown ops item' });
                it.done = !!p.done;
                it.verifiedAt = Date.now();
                it.lastStatus = it.done ? 'done' : 'pending';
                break;
              }
              case 'set_prefs': {
                state.prefs = { ...state.prefs, ...p.prefs };
                break;
              }
              case 'verify_ops': {
                verifyOps(state, src);
                try { notifyPaceRelevantEvent(); } catch {}
            try { notifyPaceRelevantEvent(); } catch {}
                break;
              }
              case 'upsert_block': {
                // Crew-scheduled mission block — explicit start/end, unlike
                // plan_blocks which auto-finds free slots. Powers the
                // venture console's NEW MISSION form.
                const title = String(p.title || '').trim().slice(0, 200);
                const start = Number(p.start);
                if (!title || !Number.isFinite(start)) return send(400, { ok: false, error: 'title and start required' });
                if (p.ventureId && !isValidVenture(String(p.ventureId))) return send(400, { ok: false, error: `unknown venture: ${String(p.ventureId).slice(0, 40)}` });
                const durMin = Number(p.durMin) > 0 ? Number(p.durMin) : (Number(p.end) > start ? (Number(p.end) - start) / 60_000 : 60);
                const block = {
                  id: `blk-manual-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
                  title,
                  agentId: p.agentId ? String(p.agentId).slice(0, 60) : undefined,
                  kind: p.kind ? String(p.kind).slice(0, 40) : 'mission',
                  goalId: p.goalId ? String(p.goalId).slice(0, 60) : undefined,
                  taskId: p.taskId ? String(p.taskId).slice(0, 60) : undefined,
                  ventureId: p.ventureId ? String(p.ventureId) : undefined,
                  start,
                  end: Number(p.end) > start ? Number(p.end) : start + durMin * 60_000,
                  status: 'planned',
                  reason: 'manual — crew scheduled via venture console',
                  createdAt: Date.now(),
                };
                state.blocks.push(block);
                break;
              }
              case 'plan_blocks': {
                const items = Array.isArray(p.items) ? p.items : [];
                const badVenture = items.find((i: any) => i?.ventureId && !isValidVenture(String(i.ventureId)));
                if (badVenture) return send(400, { ok: false, error: `unknown venture: ${String(badVenture.ventureId).slice(0, 40)}` });
                const busy = [
                  ...src.calendarEvents.map((e: any) => ({ start: Number(e.start), end: Number(e.end) || Number(e.start) + 3_600_000 })),
                  ...state.blocks.filter((b) => b.status === 'planned').map((b) => ({ start: b.start, end: b.end })),
                ];
                const created = planBlocks(state, items, busy, src.now);
                saveMission(state);
                return send(200, { ok: true, created, blocks: state.blocks.slice(-50) });
              }
              case 'cadence_apply': {
                const report = cadenceReport(state, true);
                saveMission(state);
                return send(200, { ok: true, ...report, cadence: state.cadence });
              }
              case 'experiment_start': {
                // Before/after A/B on one routine's cadence. Applies the
                // variant interval immediately, then measures yield after
                // >=8 post-change runs (spec §3).
                const routineId = String(p.routineId || '');
                const variantMin = Number(p.variantMin);
                const routine = agentRuntime.listRoutines().find((r: any) => r.id === routineId);
                if (!routine) return send(404, { ok: false, error: 'unknown routine' });
                const res = startExperiment(state, routine, variantMin, src.archive, src.now);
                if (!res.ok) return send(400, { ok: false, error: res.reason });
                const applied = agentRuntime.updateRoutine(routineId, { everyMinutes: variantMin });
                if (!applied.ok) return send(500, { ok: false, error: `experiment recorded but interval update failed: ${applied.reason}` });
                break;
              }
              case 'experiment_report': {
                const reports = reportExperiments(state, src.archive, src.now);
                saveMission(state);
                return send(200, { ok: true, experiments: state.experiments, reports });
              }
              case 'experiment_conclude': {
                // Apply a concluded verdict: keep → no-op (variant already live),
                // revert → restore baseline interval.
                const exp = state.experiments.find((e: any) => e.id === p.id);
                if (!exp) return send(404, { ok: false, error: 'unknown experiment' });
                if (exp.status !== 'concluded') return send(400, { ok: false, error: 'experiment still running' });
                if (exp.verdict === 'revert') {
                  const r = agentRuntime.updateRoutine(exp.routineId, { everyMinutes: exp.baseline.intervalMin });
                  if (!r.ok) return send(500, { ok: false, error: `revert failed: ${r.reason}` });
                }
                break;
              }
              case 'dispatch_due_blocks': {
                // Calendar → agents: planned blocks whose start has arrived
                // (15m grace for scheduler jitter) become real agent tasks.
                const grace = 15 * 60_000;
                const due = state.blocks.filter((b) => b.status === 'planned' && b.start <= src.now + grace);
                const dispatched: any[] = [];
                const failed: any[] = [];
                for (const b of due) {
                  // user_task blocks are Crew-facing plan mirrors — their
                  // window arriving consumes the slot, no agent dispatch.
                  if (b.kind === 'user_task') { b.status = 'done'; continue; }
                  const agentId = (b.agentId || 'builder') as any;
                  const kind = b.kind || 'orchestrate';
                  const res = agentRuntime.submitTask(agentId, kind, b.title, {
                    blockId: b.id, goalId: b.goalId, missionBlock: true,
                    ventureId: b.ventureId,
                    // Manual mission blocks carry their intent in the title —
                    // workers like builder require input.instruction.
                    instruction: b.title,
                  });
                  if (res.ok) { b.status = 'dispatched'; dispatched.push({ blockId: b.id, taskId: res.task?.id }); }
                  else { failed.push({ blockId: b.id, error: res.error }); }
                }
                saveMission(state);
                return send(200, { ok: true, dispatched, failed, remaining: state.blocks.filter((b) => b.status === 'planned').length });
              }
              default:
                return send(400, { ok: false, error: `unknown action '${p.action}'` });
            }
            verifyOps(state, src);
            try { notifyPaceRelevantEvent(); } catch {}
            saveMission(state);
            return send(200, { ok: true, state: { goals: state.goals, opsItems: state.opsItems, blocks: state.blocks.slice(-50), cadence: state.cadence, goalProgress: goalProgress(state, src.archive) } });
          } catch (e: any) {
            return send(500, { ok: false, error: String(e?.message || e) });
          }
        });
      });

      // ── Counsel deliberation layer (/api/cortex/counsel/*) ──
      // Go/No-Go poll primitive — advisory only; clearance flows through
      // the existing strategy-proposals gate. See CORTEX_COUNSEL_SPEC.md.
      const counselJson = (res: any, code: number, body: any) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const counselPost = (req: any, res: any, fn: (body: any) => { code?: number; body: any }) => {
        let raw = '';
        req.on('data', (c: Buffer) => { raw += c.toString(); if (raw.length > 20000) req.destroy(); });
        req.on('end', () => {
          try {
            const body = JSON.parse(raw || '{}');
            const out = fn(body);
            counselJson(res, out.code || 200, out.body);
          } catch (e: any) {
            counselJson(res, 500, { ok: false, error: e?.message || 'counsel error' });
          }
        });
      };

      server.middlewares.use('/api/cortex/counsel/sessions', (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': req.headers.origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (!isAllowedOrigin(req.headers.origin, req.headers.host)) return next();
        agentCors(req, res);
        if (req.method === 'GET') {
          try {
            // Ingest file-dropped positions: .cortex-runtime/counsel/positions/<session>-<member>.json
            try {
              const posDir = path.join(process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime'), 'counsel', 'positions');
              if (fsSync.existsSync(posDir)) {
                for (const f of fsSync.readdirSync(posDir).filter((x: string) => x.endsWith('.json'))) {
                  const m = f.match(/^(csl-[a-z0-9]+)-([a-z0-9-]+)\.json$/);
                  if (!m) continue;
                  try {
                    const pos = JSON.parse(fsSync.readFileSync(path.join(posDir, f), 'utf8'));
                    pos.member = pos.member || m[2];
                    const r = filePosition(m[1], pos);
                    const fp = path.join(posDir, f);
                    if (r.ok) {
                      fsSync.unlinkSync(fp); // consumed
                    } else {
                      // Dead letter: session closed or invalid — preserve for
                      // audit but stop retrying every poll.
                      const rejDir = path.join(posDir, 'rejected');
                      fsSync.mkdirSync(rejDir, { recursive: true });
                      fsSync.renameSync(fp, path.join(rejDir, `${Date.now()}-${f}`));
                    }
                  } catch { }
                }
              }
            } catch { }
            const url = new URL(req.url || '/', 'http://localhost');
            const status = url.searchParams.get('status') || undefined;
            const sessions = listCounselSessions({ status: status as any }).map((s) => ({
              ...s,
              poll: s.status === 'poll' || s.status === 'cleared' ? pollBoard(s) : undefined,
            }));
            return counselJson(res, 200, { ok: true, sessions, consoles: COUNSEL_CONSOLES, scorecard: computeCounselScorecard() });
          } catch (e: any) {
            return counselJson(res, 500, { ok: false, error: e?.message || 'sessions read failed' });
          }
        }
        if (req.method === 'POST') {
          return counselPost(req, res, (body) => {
            const r = conveneCounsel({
              question: body.question,
              context: body.context,
              lane: body.lane,
              members: Array.isArray(body.members) ? body.members : undefined,
              sourceProposalId: typeof body.proposalId === 'string' ? body.proposalId : undefined,
              mode: body.mode === 'premortem' ? 'premortem' : undefined,
              personaCount: typeof body.personas === 'number' ? body.personas : undefined,
            });
            if (r.session) dispatchCounselPositions(r.session.id);
            return r.session
              ? { body: { ok: true, session: r.session } }
              : { code: 400, body: { ok: false, error: r.error } };
          });
        }
        return next();
      });

      server.middlewares.use('/api/cortex/counsel/session', (req: any, res: any, next: any) => {
        if (req.method !== 'GET') return next();
        agentCors(req, res);
        try {
          const url = new URL(req.url || '/', 'http://localhost');
          const s = getCounselSession(url.searchParams.get('id') || '');
          if (!s) return counselJson(res, 404, { ok: false, error: 'session not found' });
          return counselJson(res, 200, { ok: true, session: s, poll: pollBoard(s) });
        } catch (e: any) {
          return counselJson(res, 500, { ok: false, error: e?.message || 'session read failed' });
        }
      });

      // Position filing + lifecycle transitions. POST body: {action, sessionId, ...}
      server.middlewares.use('/api/cortex/counsel/action', (req: any, res: any, next: any) => {
        if (req.method !== 'POST') return next();
        if (!isAllowedOrigin(req.headers.origin, req.headers.host)) return next();
        agentCors(req, res);
        return counselPost(req, res, (body) => {
          const action = String(body.action || '');
          const sid = String(body.sessionId || '');
          switch (action) {
            case 'position': {
              const r = filePosition(sid, body.position || body);
              return r.ok
                ? { body: { ok: true, session: r.session } }
                : { code: 400, body: { ok: false, error: r.error } };
            }
            case 'rebuttal_open': {
              const r = openRebuttal(sid);
              if (r.ok) dispatchCounselPositions(sid);
              return r.ok ? { body: { ok: true, session: r.session } } : { code: 400, body: { ok: false, error: r.error } };
            }
            case 'rebuttal_close': {
              const r = closeRebuttal(sid);
              return r.ok ? { body: { ok: true, session: r.session } } : { code: 400, body: { ok: false, error: r.error } };
            }
            case 'synthesis': {
              const r = recordSynthesis(sid, {
                by: String(body.by || 'strategist'),
                stanceTable: Array.isArray(body.stanceTable) ? body.stanceTable : [],
                agreements: Array.isArray(body.agreements) ? body.agreements : [],
                conflicts: Array.isArray(body.conflicts) ? body.conflicts : [],
                unresolvedObjections: Array.isArray(body.unresolvedObjections) ? body.unresolvedObjections : [],
                recommendation: body.recommendation,
                text: String(body.text || ''),
              });
              return r.ok ? { body: { ok: true, session: r.session } } : { code: 400, body: { ok: false, error: r.error } };
            }
            case 'decide': {
              const r = decideCounsel(sid, body.decision === 'go' ? 'go' : 'no-go', String(body.by || 'user'), body.note, body.proposalId);
              return r.ok ? { body: { ok: true, session: r.session } } : { code: 400, body: { ok: false, error: r.error } };
            }
            case 'cancel': {
              const r = cancelCounsel(sid, String(body.by || 'user'));
              return r.ok ? { body: { ok: true, session: r.session } } : { code: 400, body: { ok: false, error: r.error } };
            }
            default:
              return { code: 400, body: { ok: false, error: `unknown action '${action}'` } };
          }
        });
      });

      // ── Tower board: composed Mission Control view for the Foundry deck ──
      server.middlewares.use('/api/cortex/tower', async (req: any, res: any, next: any) => {
        if (req.method !== 'GET') return next();
        agentCors(req, res);
        try {
          const ws = await getWorldState();
          const header = formatWorldStateHeader(ws);
          const snap = agentRuntime.snapshot();
          const agents = snap.agents || [];
          const sessions = listCounselSessions({});
          const polls = sessions
            .filter((s) => s.status === 'poll')
            .map((s) => ({ id: s.id, question: s.question, lane: s.lane, ageMinutes: Math.round((Date.now() - s.createdAt) / 60000), poll: pollBoard(s), synthesis: s.synthesis }));
          const activeSessions = sessions.filter((s) => ['positions', 'rebuttal', 'synthesis'].includes(s.status));

          // Console rows: counsel roster joined with live agent state.
          const consoles = COUNSEL_CONSOLES.map((c) => {
            const agent = agents.find((a: any) => a.id === c.id);
            const memberSessions = sessions.filter((s) => s.members.includes(c.id));
            return {
              id: c.id,
              callSign: c.callSign,
              role: c.role,
              adapter: c.adapter,
              lamp: agent ? agent.status : (c.id === 'user' ? 'manual' : 'idle'),
              agentStatus: agent?.status,
              tasksCompleted: agent?.tasksCompleted,
              tasksFailed: agent?.tasksFailed,
              counselSessions: memberSessions.length,
            };
          });

          const proposals = listStrategyProposals('pending').map((p: any) => ({
            id: p.id, title: p.title, agentId: p.agentId, createdAt: p.createdAt,
            waitMinutes: Math.round((Date.now() - p.createdAt) / 60000),
          }));

          const openIncidents = listIncidents('open');

          // Missions: distribution queue health as the pipeline proxy.
          let missions: any[] = [];
          try {
            const q = JSON.parse(fsSync.readFileSync(path.join(process.cwd(), 'storefront', 'distribution-queue.json'), 'utf8'));
            const counts: Record<string, number> = {};
            for (const i of q.items || []) counts[i.status] = (counts[i.status] || 0) + 1;
            missions = Object.entries(counts).map(([status, count]) => ({ name: 'distribution-queue', status, count }));
          } catch { }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            checkedAt: new Date().toISOString(),
            worldState: { header, topology: ws.topology, fleet: ws.fleet },
            flightDirector: { status: 'nominal', header },
            consoles,
            polls,
            activeSessions: activeSessions.map((s) => ({ id: s.id, question: s.question, status: s.status, lane: s.lane, members: s.members, positionsFiled: s.positions.length, ageMinutes: Math.round((Date.now() - s.createdAt) / 60000) })),
            clearanceQueue: proposals,
            missions,
            incidents: { open: openIncidents.length },
          }));
        } catch (e: any) {
          res.writeHead(500);
          res.end(JSON.stringify({ ok: false, error: e?.message || 'tower read failed' }));
        }
      });

      // GET /api/cortex/agents/handoff — The Relay Baton (Antigravity <-> Devin Failover)
      server.middlewares.use('/api/cortex/agents/handoff', async (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        const isAllowed = isAllowedOrigin(origin, req.headers.host);
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (!isAllowed) return next();
        const { readSessionHandoff, writeSessionHandoff, clearSessionHandoff } = await import('./src/lib/cortex-agents/handoff');
        if (req.method === 'GET') {
          agentCors(req, res);
          const handoff = readSessionHandoff();
          res.writeHead(200);
          return res.end(JSON.stringify({ ok: true, handoff }));
        }
        if (req.method === 'DELETE') {
          agentCors(req, res);
          const ok = clearSessionHandoff();
          res.writeHead(200);
          return res.end(JSON.stringify({ ok }));
        }
        if (req.method === 'POST') {
          let body = '';
          req.on('data', (c: Buffer) => { body += c.toString(); });
          req.on('end', () => {
            try {
              const parsed = JSON.parse(body || '{}');
              const handoff = writeSessionHandoff(parsed);
              agentCors(req, res);
              res.writeHead(200);
              res.end(JSON.stringify({ ok: true, handoff }));
            } catch (e: any) {
              agentCors(req, res);
              res.writeHead(400);
              res.end(JSON.stringify({ ok: false, error: e?.message || 'bad request' }));
            }
          });
          return;
        }
        next();
      });

      // POST /api/cortex/agents/budget — {agentId, budget} human-approved
      // daily-budget override. Deterministic governance action; no agent
      // dispatch. Approved budgetRaise proposals land here.
      server.middlewares.use('/api/cortex/agents/budget', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        const isAllowed = isAllowedOrigin(origin, req.headers.host);
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST' || !isAllowed) return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const ok = agentRuntime.setDailyBudget(String(parsed.agentId || '') as any, Number(parsed.budget));
            agentCors(req, res);
            res.writeHead(ok ? 200 : 404);
            res.end(JSON.stringify(ok ? { ok: true } : { ok: false, error: 'unknown agent or bad budget' }));
          } catch (e: any) {
            agentCors(req, res);
            res.writeHead(400);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'bad request' }));
          }
        });
      });

      // POST /api/cortex/agents/spec — expand a terse instruction into a task
      // contract {objective,constraints,nonGoals,verification} via the
      // matrix-routed LLM. Used by the voice spec-confirmation gate; returns
      // spec:null on any failure so callers can fall back to raw execution.
      server.middlewares.use('/api/cortex/agents/spec', async (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST' || !isAllowedOrigin(origin, req.headers.host)) return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', async () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const instruction = String(parsed.instruction || '').slice(0, 1500);
            if (!instruction) {
              agentCors(req, res); res.writeHead(400);
              return res.end(JSON.stringify({ ok: false, error: 'instruction required' }));
            }
            const tier: RouteTier = ['fast', 'reason', 'deep'].includes(parsed.tier) ? parsed.tier : 'reason';
            const agentId = typeof parsed.agentId === 'string' ? parsed.agentId : undefined;
            const spec = await expandTaskSpec(async (opts) => {
              const r = await fetch(`http://127.0.0.1:${process.env.PORT ? parseInt(process.env.PORT) : 5173}/api/cortex/agents/llm`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ...opts, agentId, tier }),
                signal: AbortSignal.timeout(60_000),
              });
              const j: any = await r.json().catch(() => null);
              if (!r.ok || !j?.ok) throw new Error(j?.error || `llm http ${r.status}`);
              return String(j.content || '');
            }, instruction, tier);
            agentCors(req, res);
            res.writeHead(200);
            res.end(JSON.stringify({ ok: true, spec }));
          } catch (e: any) {
            agentCors(req, res);
            res.writeHead(500);
            res.end(JSON.stringify({ ok: false, error: String(e?.message || e).slice(0, 200) }));
          }
        });
      });

      // GET /api/cortex/self-model/capabilities — Dynamic capability reflection & self-model sync
      server.middlewares.use('/api/cortex/self-model/capabilities', async (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          agentCors(req, res);
          res.statusCode = 204;
          res.end();
          return;
        }
        if (req.method !== 'GET') return next();
        try {
          const capsPath = path.join(process.cwd(), '.cortex-runtime', 'dynamic-capabilities.json');
          let data: any = null;
          if (existsSync(capsPath)) {
            data = JSON.parse(readFileSync(capsPath, 'utf-8'));
          } else {
            const { curatorAuditSelf } = await import('./src/lib/cortex-agents/curator-tools');
            data = await curatorAuditSelf();
          }
          agentCors(req, res);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(data));
        } catch (err: any) {
          agentCors(req, res);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
        }
      });

      // ── Sovereign Gateways Health & Monitoring (/api/cortex/gateways/status) ──
      server.middlewares.use('/api/cortex/gateways/status', async (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          agentCors(req, res);
          res.statusCode = 204;
          return res.end();
        }
        agentCors(req, res);
        if (req.method !== 'GET') return next();

        // 1. Probe OpenClaw (:18789)
        let openclawHealthy = false;
        let openclawLatency = 0;
        try {
          const t0 = Date.now();
          const r = await fetch('http://127.0.0.1:18789/', { signal: AbortSignal.timeout(1200) });
          openclawLatency = Date.now() - t0;
          openclawHealthy = r.ok || r.status < 500;
        } catch {
          openclawHealthy = false;
        }

        // 2. Probe Hermes — production path is Edge bridge → VM executor (:18880).
        //    Localhost :18880 is only a dev convenience; reporting it alone produced
        //    false "down" while Edge→VM was healthy. Probe both, report layers.
        let hermesLocalHealthy = false;
        let hermesLocalLatency = 0;
        try {
          const t0 = Date.now();
          const r = await fetch('http://127.0.0.1:18880/health', { signal: AbortSignal.timeout(1200) });
          hermesLocalLatency = Date.now() - t0;
          hermesLocalHealthy = r.ok;
        } catch {
          hermesLocalHealthy = false;
        }

        let hermesEdgeStatus = 'unreachable';
        let hermesEdgeHttp = 0;
        let hermesEdgeLatency = 0;
        try {
          const t0 = Date.now();
          const supabaseBase = process.env.VITE_SUPABASE_URL || 'https://kwhnrlzibgfedtxpkbgb.supabase.co';
          const anonKey = process.env.VITE_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY || '';
          const r = await fetch(`${supabaseBase}/functions/v1/make-server-57781ad9/hermes/health`, {
            signal: AbortSignal.timeout(5000),
            headers: {
              Accept: 'application/json',
              ...(anonKey ? { apikey: anonKey, Authorization: `Bearer ${anonKey}` } : {}),
            },
          });
          hermesEdgeLatency = Date.now() - t0;
          hermesEdgeHttp = r.status;
          const body = await r.json().catch(() => ({}));
          hermesEdgeStatus = body?.hermesStatus || (r.ok ? 'unknown' : `http_${r.status}`);
        } catch {
          hermesEdgeStatus = 'unreachable';
        }

        const hermesEdgeConnected = hermesEdgeStatus === 'connected';
        const hermesStatus = hermesEdgeConnected
          ? 'running'
          : hermesLocalHealthy
            ? 'degraded'
            : 'down';

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          gateways: {
            openclaw: {
              id: 'openclaw',
              name: 'OpenClaw Gateway',
              status: openclawHealthy ? 'running' : 'down',
              port: 18789,
              wsUrl: 'ws://127.0.0.1:18789',
              latencyMs: openclawLatency,
            },
            hermes: {
              id: 'hermes',
              name: 'Hermes Sovereign Host',
              status: hermesStatus,
              port: 18880,
              url: 'http://127.0.0.1:18880',
              edge: {
                status: hermesEdgeStatus,
                httpStatus: hermesEdgeHttp,
                latencyMs: hermesEdgeLatency,
              },
              local: {
                status: hermesLocalHealthy ? 'running' : 'down',
                latencyMs: hermesLocalLatency,
              },
            },
          },
          timestamp: Date.now(),
        }));
      });

      // GET /api/cortex/hermes/reputation — tool-level reliability from the
      // executor invoke journal (edge bridge → VM, or direct executor).
      server.middlewares.use('/api/cortex/hermes/reputation', async (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          agentCors(req, res);
          res.statusCode = 204;
          return res.end();
        }
        agentCors(req, res);
        if (req.method !== 'GET') return next();
        try {
          const { computeHermesReputation } = await import('./src/lib/cortex-agents/hermes-reputation');
          const rep = await computeHermesReputation();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(rep));
        } catch (e: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
        }
      });

      // ── Cortex Fleet Standup REST Endpoints (/api/cortex/standup/*) ──
      server.middlewares.use('/api/cortex/standup/status', async (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          agentCors(req, res);
          res.statusCode = 204;
          return res.end();
        }
        if (req.method !== 'GET') return next();
        try {
          const { getLatestFleetStandup, ensureMorningFleetStandup } = await import('./src/lib/cortex-agents/standup');
          const morning = getLatestFleetStandup('morning') || await ensureMorningFleetStandup();
          const evening = getLatestFleetStandup('evening');
          agentCors(req, res);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, morning, evening }));
        } catch (err: any) {
          agentCors(req, res);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
        }
      });

      server.middlewares.use('/api/cortex/standup/morning', async (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          agentCors(req, res);
          res.statusCode = 204;
          return res.end();
        }
        if (req.method !== 'POST') return next();
        try {
          const url = new URL(req.url, 'http://127.0.0.1');
          const arm = (url.searchParams.get('arm')?.toUpperCase() === 'B' ? 'B' : 'A') as 'A' | 'B';
          const { runMorningFleetStandup } = await import('./src/lib/cortex-agents/standup');
          const report = await runMorningFleetStandup({ arm, force: true });
          agentCors(req, res);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, report }));
        } catch (err: any) {
          agentCors(req, res);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
        }
      });

      server.middlewares.use('/api/cortex/standup/evening', async (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          agentCors(req, res);
          res.statusCode = 204;
          return res.end();
        }
        if (req.method !== 'POST') return next();
        try {
          const url = new URL(req.url, 'http://127.0.0.1');
          const arm = (url.searchParams.get('arm')?.toUpperCase() === 'B' ? 'B' : 'A') as 'A' | 'B';
          const { runEveningFleetDebrief } = await import('./src/lib/cortex-agents/standup');
          const report = await runEveningFleetDebrief({ arm });
          agentCors(req, res);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, report }));
        } catch (err: any) {
          agentCors(req, res);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
        }
      });

      server.middlewares.use('/api/cortex/standup/bid/approve', (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          agentCors(req, res);
          res.statusCode = 204;
          return res.end();
        }
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', async () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const proposalId = String(parsed.proposalId || '');
            const { decideStrategyProposal } = await import('./src/lib/cortex-agents/strategy-proposals');
            const result = decideStrategyProposal({
              id: proposalId,
              decision: 'approved',
              decidedBy: 'operator-standup-ui',
            });
            agentCors(req, res);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: result.ok, proposal: result.proposal, error: result.reason }));
          } catch (err: any) {
            agentCors(req, res);
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
          }
        });
      });

      // POST /api/cortex/agents/task/cancel — {taskId}
      server.middlewares.use('/api/cortex/agents/task/cancel', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST' || !isAllowedOrigin(origin, req.headers.host)) return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const ok = agentRuntime.cancelTask(String(parsed.taskId || ''));
            agentCors(req, res);
            res.end(JSON.stringify({ ok, cancelled: ok }));
          } catch {
            agentCors(req, res);
            res.end(JSON.stringify({ ok: false }));
          }
        });
      });

      // POST /api/cortex/agents/spawn/propose — {spec, evidence[], proposedBy}
      // Deterministic gate in runtime.proposeSpawn; pending proposals surface
      // in the snapshot and as agent.spawn_proposed SSE events.
      server.middlewares.use('/api/cortex/agents/spawn/propose', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST' || !isAllowedOrigin(origin, req.headers.host)) return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const result = agentRuntime.proposeSpawn(
              parsed.spec, Array.isArray(parsed.evidence) ? parsed.evidence : [],
              String(parsed.proposedBy || 'unknown'),
            );
            agentCors(req, res);
            res.writeHead(result.ok ? 200 : 422);
            res.end(JSON.stringify(result.ok ? { ok: true, proposal: result.proposal } : { ok: false, error: result.reason }));
          } catch (e: any) {
            agentCors(req, res);
            res.writeHead(400);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'bad request' }));
          }
        });
      });

      // GET/POST /api/cortex/agents/routines — recurring agent assignments.
      // GET lists; POST {agentId, kind, title, input?, everyMinutes, enabled?}
      // creates; DELETE ?id= removes. Firing is internal to the runtime sweeper.
      server.middlewares.use('/api/cortex/agents/routines', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        agentCors(req, res);
        if (req.method === 'GET') {
          return res.end(JSON.stringify({ ok: true, routines: agentRuntime.listRoutines() }));
        }
        if (req.method === 'DELETE') {
          const id = new URL(req.url || '/', 'http://localhost').searchParams.get('id') || '';
          return res.end(JSON.stringify({ ok: agentRuntime.removeRoutine(id) }));
        }
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const result = agentRuntime.addRoutine(parsed);
            res.writeHead(result.ok ? 200 : 422);
            res.end(JSON.stringify(result.ok ? { ok: true, routine: result.routine } : { ok: false, error: result.reason }));
          } catch (e: any) {
            res.writeHead(400);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'bad request' }));
          }
        });
      });

      // POST /api/cortex/agents/spawn/approve — {proposalId, decidedBy?}
      // POST /api/cortex/agents/spawn/reject  — {proposalId, reason?}
      for (const [pathSuffix, action] of [['approve', 'approve'], ['reject', 'reject']] as const) {
        server.middlewares.use(`/api/cortex/agents/spawn/${pathSuffix}`, (req: any, res: any, next: any) => {
          const origin = req.headers.origin;
          if (req.method === 'OPTIONS') {
            res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
            return res.end();
          }
          if (req.method !== 'POST' || !isAllowedOrigin(origin, req.headers.host)) return next();
          let body = '';
          req.on('data', (c: Buffer) => { body += c.toString(); });
          req.on('end', () => {
            try {
              const parsed = JSON.parse(body || '{}');
              const proposalId = String(parsed.proposalId || '');
              const result = action === 'approve'
                ? agentRuntime.approveSpawn(proposalId, String(parsed.decidedBy || 'user'))
                : { ok: agentRuntime.rejectSpawn(proposalId, String(parsed.reason || 'rejected by user'), String(parsed.decidedBy || 'user')) };
              agentCors(req, res);
              res.writeHead(result.ok ? 200 : 400);
              res.end(JSON.stringify(result));
            } catch (e: any) {
              agentCors(req, res);
              res.writeHead(400);
              res.end(JSON.stringify({ ok: false, error: e?.message || 'bad request' }));
            }
          });
        });
      }

      // POST /api/cortex/accomplishments/log — {title, impact?, category?, source?}
      // External-agent bridge: IDE agents (Devin, Claude Code, Cursor) log real
      // completed work here so it lands in the same daily ledger the morning
      // brief reads. Source is allowlisted; everything else is sanitized.
      server.middlewares.use('/api/cortex/accomplishments/log', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST' || !isAllowedOrigin(origin, req.headers.host)) return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', async () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const title = String(parsed.title || '').trim().slice(0, 160);
            if (!title) {
              agentCors(req, res);
              res.writeHead(400);
              return res.end(JSON.stringify({ ok: false, error: 'title required' }));
            }
            const allowedSources = ['automated_tool', 'user_directive', 'dream_consolidation', 'devin', 'claude-code', 'cursor', 'antigravity', 'windsurf'];
            const source = allowedSources.includes(String(parsed.source)) ? String(parsed.source) : 'automated_tool';
            const category = ['productivity', 'engineering', 'system', 'strategy'].includes(String(parsed.category))
              ? String(parsed.category) : 'engineering';
            await recordCortexAccomplishment({
              title,
              impact: String(parsed.impact || 'Logged via IDE agent bridge.').slice(0, 300),
              category: category as any,
              source: source as any,
            });
            agentCors(req, res);
            res.end(JSON.stringify({ ok: true, logged: title }));
          } catch (e: any) {
            agentCors(req, res);
            res.writeHead(400);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'bad request' }));
          }
        });
      });

      // ── Cortex Discord surface (/api/cortex/discord/*) ──
      // Discord is a transport, not a brain: Ed25519-verified interactions in,
      // agentRuntime + initiative engine calls, bot-token REST messages out.
      // Env: DISCORD_BOT_TOKEN, DISCORD_PUBLIC_KEY, DISCORD_OWNER_ID,
      //      DISCORD_CHANNEL_ID, DISCORD_GUILD_ID (optional), DISCORD_DIGEST_HOUR.
      const discordDir = path.join(process.cwd(), '.cortex-runtime');
      const dEnv = loadCortexEnv((server.config as any)?.mode || 'development');
      const dval = (k: string) => dEnv[k] || process.env[k] || '';
      let discordOutputMode: 'low' | 'medium' | 'high' = 'medium';
      // Thread-per-ask spawn — shared by /cortex ask (afterAsk) and the
      // channel pollers (Devin channel, !devin inbox prefix). Posts a working
      // message, opens a thread on it, registers task↔thread so the sync
      // poller posts results + routes follow-ups.
      const spawnDiscordTaskThread = (job: { agentId: string; kind?: string; title: string; taskId?: string; channelId: string }) => {
        const token = dval('DISCORD_BOT_TOKEN');
        const channelId = String(job?.channelId || '');
        if (!token || !channelId) return;
        (async () => {
          try {
            const label = AGENT_LABELS_SAFE[job.agentId] || String(job.agentId).toUpperCase();
            const msg = await discordApi('POST', `/channels/${channelId}/messages`, {
              token,
              body: { content: `🧵 **${label}** working on: ${String(job.title).slice(0, 200)}` },
            });
            const messageId = msg?.id;
            if (!messageId) return;
            const thread = await discordApi('POST', `/channels/${channelId}/messages/${messageId}/threads`, {
              token,
              body: { name: threadNameFor(job.title), auto_archive_duration: 1440, type: 11 },
            });
            const tid = thread?.id;
            if (!tid || !job.taskId) return;
            const threads = loadDiscordThreads(discordDir);
            threads[tid] = {
              threadId: tid, taskId: String(job.taskId), agentId: job.agentId,
              title: job.title, channelId, createdAt: Date.now(),
            };
            saveDiscordThreads(discordDir, threads);
          } catch (e) {
            console.warn('[cortex-discord] thread spawn failed:', String(e?.message || e).slice(0, 160));
          }
        })();
      };
      const discordDeps = {
        ownerId: dval('DISCORD_OWNER_ID'),
        getSnapshot: async () => agentRuntime.snapshot(),
        getPendingProposals: () => getCortexProactiveInitiative().getPendingProposals() as any,
        acceptProposal: (id: string) => getCortexProactiveInitiative().acceptProposal(id),
        dismissProposal: (id: string) => getCortexProactiveInitiative().dismissProposal(id),
        // Agent-fleet strategy proposals (incidents, budgets, devin_task).
        // Approval runs the same logic as the Inbox UI, server-side.
        listStrategyProposals: () => listStrategyProposals('pending') as any[],
        decideStrategyProposal: (id: string, decision: 'approved' | 'dismissed') =>
          decideStrategyProposalWithDispatch(id, decision),
        decideCounsel: (sessionId: string, decision: 'go' | 'no-go', userId: string) => {
          const r = decideCounsel(sessionId, decision, `discord:${userId}`);
          return r.ok ? { ok: true, note: `verdict ${decision} recorded` } : { ok: false, note: r.error };
        },
        submitTask: (agentId: string, kind: string, title: string, input?: any) =>
          agentRuntime.submitTask(agentId as any, kind, title, input) as any,
        listForecasts: () => {
          try {
            const ledger = path.join(discordDir, 'forecasts.jsonl');
            const lines = fsSync.readFileSync(ledger, 'utf8').split('\n').filter(Boolean).slice(-40);
            return lines.map((l: string) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
          } catch { return []; }
        },
        listCalendarEvents: () => {
          try {
            const raw = JSON.parse(fsSync.readFileSync(path.join(discordDir, 'calendar-upcoming.json'), 'utf8'));
            return Array.isArray(raw?.events) ? raw.events : [];
          } catch { return []; }
        },
        getOutputMode: () => discordOutputMode,
        setOutputMode: (m: 'low' | 'medium' | 'high') => { discordOutputMode = m; },
        stateDir: discordDir,
        afterAsk: (payload: any, job: any) => {
          spawnDiscordTaskThread({
            agentId: job.agentId, kind: job.kind, title: job.title,
            taskId: job.taskId, channelId: String(job?.channelId || payload?.channel_id || ''),
          });
        },
      };
      const discordReady = () =>
        Boolean(dval('DISCORD_BOT_TOKEN') && dval('DISCORD_PUBLIC_KEY') && dval('DISCORD_OWNER_ID'));

      server.middlewares.use('/api/cortex/discord/interactions', (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST') return next();
        if (!discordReady()) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'Discord surface not configured (DISCORD_* env missing)' }));
        }
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', async () => {
          try {
            const sig = String(req.headers['x-signature-ed25519'] || '');
            const ts = String(req.headers['x-signature-timestamp'] || req.headers['x-timestamp'] || '');
            const sigOk = verifyDiscordSignature(body, sig, ts, dval('DISCORD_PUBLIC_KEY'));
            let payloadType = '?';
            let payloadUser = '';
            try { const pj = JSON.parse(body || '{}'); payloadType = String(pj?.type ?? '?'); payloadUser = String(pj?.user?.id || pj?.member?.user?.id || ''); } catch { }
            console.info(`[cortex-discord] interaction type=${payloadType} user=${payloadUser} expectOwner=${discordDeps.ownerId || 'EMPTY'} sig=${sigOk ? 'ok' : 'FAIL'} bytes=${body.length}`);
            if (!sigOk) {
              res.writeHead(401, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: false, error: 'invalid signature' }));
            }
            const payload = JSON.parse(body || '{}');
            // Route split: /cortex commands + cx* component ids stay local;
            // everything else (legacy feedback-bot commands) proxies to the
            // Supabase Edge interactions handler so the old surface keeps working.
            const cmdName = String(payload?.data?.name || '').toLowerCase();
            const componentId = String(payload?.data?.custom_id || '');
            const isOurs = payload?.type === 1
              || (payload?.type === 2 && cmdName === 'cortex')
              || (payload?.type === 3 && (componentId.startsWith('cx') || componentId.startsWith('sx') || componentId.startsWith('counsel')));
            if (!isOurs) {
              try {
                const upstream = await fetch('https://kwhnrlzibgfedtxpkbgb.supabase.co/functions/v1/make-server-57781ad9/discord/interactions', {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    'x-signature-ed25519': sig,
                    'x-signature-timestamp': ts,
                  },
                  body,
                  signal: AbortSignal.timeout(10_000),
                });
                const upBody = await upstream.text();
                res.writeHead(upstream.status, { 'Content-Type': upstream.headers.get('content-type') || 'application/json' });
                return res.end(upBody);
              } catch (e: any) {
                res.writeHead(502, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ type: 4, data: { content: `Upstream error: ${String(e?.message || e).slice(0, 120)}`, flags: 64 } }));
              }
            }

            // PING (type 1) — respond immediately.
            if (payload?.type === 1) {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ type: 1 }));
            }

            // Authorization check — non-owner is rejected immediately with ephemeral error (<2ms).
            const isOwner = payloadUser === discordDeps.ownerId;
            if (!isOwner) {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({
                type: 4,
                data: { content: 'Cortex commands and proposals are owner-only.', flags: 64 },
              }));
            }

            const token = dval('DISCORD_BOT_TOKEN');
            const appId = String(payload?.application_id || dval('DISCORD_APPLICATION_ID') || '1468755723587420300');
            const interactionToken = String(payload?.token || '');

            // Discord 3-second hard timeout avoidance:
            // When interactionToken is present from Discord, immediately return Deferred ACK (type 5/6)
            // within <100ms, then fulfill asynchronously via PATCH /webhooks/<appId>/<token>/messages/@original.
            if (interactionToken) {
              // type 3 (button click) -> type 6 (DEFERRED_UPDATE_MESSAGE)
              // type 2 (slash command) -> type 5 (DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE)
              const ackType = payload?.type === 3 ? 6 : 5;
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ type: ackType }));

              // Background fulfillment (up to 15 minutes window via Discord webhook)
              (async () => {
                try {
                  const result = await handleDiscordInteraction(payload, discordDeps);
                  console.info(`[cortex-discord] async interaction resolved → type=${result.type} reply=${JSON.stringify(result.data?.content || '').slice(0, 120)}`);
                  const patchBody: Record<string, any> = {
                    content: result.data?.content || '',
                    embeds: result.data?.embeds || [],
                    components: result.data?.components || [],
                  };
                  if (!patchBody.content && (!patchBody.embeds || patchBody.embeds.length === 0)) {
                    patchBody.content = 'Done.';
                  }
                  await discordApi(
                    'PATCH',
                    `/webhooks/${appId}/${interactionToken}/messages/@original`,
                    { token, body: patchBody },
                  );
                } catch (err: any) {
                  console.error('[cortex-discord] async fulfillment error:', err);
                  try {
                    await discordApi(
                      'PATCH',
                      `/webhooks/${appId}/${interactionToken}/messages/@original`,
                      {
                        token,
                        body: {
                          content: `⚠️ Action failed: ${String(err?.message || err).slice(0, 140)}\n\n*Fallback: Check Foundry Inbox at http://127.0.0.1:5173 or run \`node scripts/cortex-proposals.mjs list\`.*`,
                        },
                      },
                    );
                  } catch {}
                }
              })();
              return;
            }

            // Fallback for callers/tests without Discord interactionToken — synchronous execution.
            const result = await handleDiscordInteraction(payload, discordDeps);
            console.info(`[cortex-discord] → type=${result.type} reply=${JSON.stringify(result.data?.content || '').slice(0, 120)}`);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(result));
          } catch (e: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ type: 4, data: { content: `Cortex error: ${String(e?.message || e).slice(0, 200)}`, flags: 64 } }));
          }
        });
      });

      // GET /api/cortex/discord/health — diagnostic probe for Discord connectivity, push budget & status
      server.middlewares.use('/api/cortex/discord/health', (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'GET') return next();
        const token = dval('DISCORD_BOT_TOKEN');
        const pubKey = dval('DISCORD_PUBLIC_KEY');
        const ownerId = dval('DISCORD_OWNER_ID');
        const pushState = loadPushState(discordDir);
        const threads = loadDiscordThreads(discordDir);
        const threadsCount = Object.keys(threads).length;
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({
          ok: true,
          discordConfigured: Boolean(token && pubKey && ownerId),
          ownerId: ownerId || null,
          hasBotToken: Boolean(token),
          hasPublicKey: Boolean(pubKey),
          pushState: {
            day: pushState.day,
            count: pushState.count,
            proposalsPosted: pushState.postedProposalIds?.length ?? 0,
            strategiesPosted: pushState.postedStrategyIds?.length ?? 0,
            lastDigestDay: pushState.lastDigestDay ?? null,
          },
          trackedThreadsCount: threadsCount,
        }));
      });

      // POST /api/cortex/discord/sync-commands — register /cortex globally or
      // guild-scoped (instant) when DISCORD_GUILD_ID is set. Manual trigger;
      // Discord global commands can take up to 1h to propagate.
      server.middlewares.use('/api/cortex/discord/sync-commands', async (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST') return next();
        const token = dval('DISCORD_BOT_TOKEN');
        if (!token) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'DISCORD_BOT_TOKEN missing' }));
        }
        try {
          const me = await discordApi('GET', '/oauth2/applications/@me', { token });
          const appId = me?.id || me?.application?.id;
          if (!appId) throw new Error('could not resolve application id');
          const guildId = dval('DISCORD_GUILD_ID');
          const endpoint = guildId
            ? `/applications/${appId}/guilds/${guildId}/commands`
            : `/applications/${appId}/commands`;
          const existing = await discordApi('GET', endpoint, { token }).catch(() => []);
          const specs = buildCommandSpecs();
          const results: any[] = [];
          for (const spec of specs) {
            const match = (existing as any[]).find((c: any) => c.name === spec.name);
            const r = match
              ? await discordApi('PATCH', `${endpoint}/${match.id}`, { token, body: spec })
              : await discordApi('POST', endpoint, { token, body: spec });
            results.push({ name: spec.name, id: r?.id });
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, scope: guildId ? `guild:${guildId}` : 'global', commands: results }));
        } catch (e: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
        }
      });

      // GET /api/cortex/discord/state — config + push-budget debug surface.
      server.middlewares.use('/api/cortex/discord/state', (req: any, res: any, next: any) => {
        if (req.method !== 'GET') return next();
        agentCors(req, res);
        res.end(JSON.stringify({
          ok: true,
          configured: discordReady(),
          hasToken: Boolean(dval('DISCORD_BOT_TOKEN')),
          hasPublicKey: Boolean(dval('DISCORD_PUBLIC_KEY')),
          hasOwner: Boolean(dval('DISCORD_OWNER_ID')),
          channelId: dval('DISCORD_CHANNEL_ID') || null,
          guildId: dval('DISCORD_GUILD_ID') || null,
          digestHour: Number(dval('DISCORD_DIGEST_HOUR')) || 7,
          pushState: loadPushState(discordDir),
          outputMode: discordOutputMode,
        }));
      });

      // ── Discord proactive poller (5-min cadence) ──
      // Posts: pending proposal cards → channel, new tier>=2 forecasts →
      // channel (shared 5/day budget), morning digest at DISCORD_DIGEST_HOUR.
      // Command replies are not budgeted. All posts are evidence-backed.
      const discordChannels = {
        default: dval('DISCORD_CHANNEL_ID'),
        inbox: dval('DISCORD_CHANNEL_INBOX') || dval('DISCORD_CHANNEL_ID'),
        alerts: dval('DISCORD_CHANNEL_ALERTS') || dval('DISCORD_CHANNEL_ID'),
        briefs: dval('DISCORD_CHANNEL_BRIEFS') || dval('DISCORD_CHANNEL_ID'),
      };
      if (discordReady() && discordChannels.default) {
        const token = dval('DISCORD_BOT_TOKEN');
        const post = (body: any, target: keyof typeof discordChannels = 'default') => {
          const cid = discordChannels[target] || discordChannels.default;
          if (!cid) return Promise.resolve(null);
          return discordApi('POST', `/channels/${cid}/messages`, { token, body }).catch((e) => {
            console.warn('[cortex-discord] post failed:', String(e?.message || e).slice(0, 160));
            return null;
          });
        };
        const pollDiscord = async () => {
          try {
            const now = Date.now();
            const proposals = getCortexProactiveInitiative().getPendingProposals() as any[];
            for (const p of proposals.slice(0, 5)) {
              const id = String(p.id || '');
              if (!id || alreadyPosted(discordDir, 'proposal', id)) continue;
              const card = formatProposalCard(p);
              await post({ content: `New initiative proposal — needs your call:`, ...card }, 'inbox');
              markPosted(discordDir, 'proposal', id);
            }
            // Agent-fleet strategy proposals — incident investigations,
            // budget raises, devin_task launches. Same inbox channel,
            // separate dedupe keyspace, sx-prefixed approve buttons.
            const stratProps = discordDeps.listStrategyProposals?.() || [];
            for (const p of stratProps.slice(0, 5)) {
              const id = `strat:${String(p.id || '')}`;
              if (!p.id || alreadyPosted(discordDir, 'strategy', id)) continue;
              const card = formatStrategyProposalCard(p);
              await post({ content: `Agent proposal — needs your call:`, ...card }, 'inbox');
              markPosted(discordDir, 'strategy', id);
            }
            // Forecast pushes: tier>=2 (proposal/interrupt routed) entries.
            const forecasts = discordDeps.listForecasts() as any[];
            for (const f of forecasts.slice(-10)) {
              const fid = String(f?.id || `${f?.domain}:${f?.claim}`.slice(0, 80));
              if (alreadyPosted(discordDir, 'forecast', fid)) continue;
              const tier = Number(f?.tier ?? (f?.urgency === 'high' ? 3 : 2));
              if (tier < 2 || !f?.claim) continue;
              if (!consumePushBudget(discordDir, now)) break;
              const conf = typeof f.confidence === 'number' ? ` · ${Math.round(f.confidence * 100)}%` : '';
              await post({
                embeds: [{
                  title: `Forecast · ${f.domain || 'signal'}${conf}`,
                  description: String(f.claim).slice(0, 1000),
                  color: f.urgency === 'high' ? 0xed4245 : 0xfee75c,
                  footer: { text: `evidence: ${(f.evidence || []).map((e: any) => `${e.kind}:${e.ref}`).join(', ').slice(0, 200) || 'n/a'}` },
                  timestamp: new Date().toISOString(),
                }],
              }, 'alerts');
              markPosted(discordDir, 'forecast', fid);
            }
            // Morning digest — once per day at configured local hour.
            const digestHour = Number(dval('DISCORD_DIGEST_HOUR')) || 7;
            const d = new Date(now);
            if (d.getHours() === digestHour && !digestAlreadySent(discordDir, now) && consumePushBudget(discordDir, now)) {
              const [snap, props, fc, ev] = [
                await agentRuntime.snapshot(),
                getCortexProactiveInitiative().getPendingProposals() as any[],
                discordDeps.listForecasts() as any[],
                discordDeps.listCalendarEvents() as any[],
              ];
              await post({ content: formatDigest({ events: ev, pendingProposals: props, forecasts: fc, snapshot: snap, now }) }, 'briefs');
              markDigestSent(discordDir, now);
            }
            // Debrief reply capture — non-bot messages in the briefs channel
            // within the last 20h become answers.jsonl entries that the next
            // DEBRIEF surfaces as "You said:" lines (spec §4.1). Rolling
            // window (not latest-debrief cutoff) so next-morning replies count.
            try {
              const debriefsDir = path.join(discordDir, 'debriefs');
              const cutoff = now - 20 * 3600_000;
              if (discordChannels.briefs) {
                const msgs = await discordApi('GET', `/channels/${discordChannels.briefs}/messages?limit=15`, { token });
                const arr: any[] = Array.isArray(msgs) ? msgs : [];
                const stateFile = path.join(debriefsDir, 'capture-state.json');
                const seen = new Set<string>((JSON.parse(fsSync.readFileSync(stateFile, 'utf8'))?.seen || []) as string[]);
                const fresh: any[] = [];
                for (const m of arr) {
                  const id = String(m?.id || '');
                  if (!id || seen.has(id) || m?.author?.bot) continue;
                  const ts = Number(BigInt(id) >> 22n) + 1420070400000;
                  if (ts <= cutoff) continue;
                  const text = String(m?.content || '').trim();
                  if (!text) continue;
                  fresh.push({ id, at: ts, author: String(m?.author?.username || 'operator'), text: text.slice(0, 500) });
                }
                if (fresh.length) {
                  fsSync.mkdirSync(debriefsDir, { recursive: true });
                  fsSync.appendFileSync(path.join(debriefsDir, 'answers.jsonl'), fresh.map((a) => JSON.stringify(a)).join('\n') + '\n');
                  const all = [...seen, ...fresh.map((a) => a.id)].slice(-200);
                  fsSync.writeFileSync(stateFile, JSON.stringify({ seen: all }));
                }
              }
            } catch { }
          } catch (e) {
            console.warn('[cortex-discord] poll error:', String(e).slice(0, 160));
          }
        };
        setTimeout(pollDiscord, 30_000); // let the server settle first
        setInterval(pollDiscord, 5 * 60_000);

        // ── Task-thread sync (45s) — REST-only, no gateway ──
        // For each tracked ask-thread: post the agent result when the task
        // finishes, and turn new user messages into follow-up tasks.
        const syncDiscordThreads = async () => {
          try {
            const threads = loadDiscordThreads(discordDir);
            const devinLinks = loadDevinLinks(discordDir);
            let devinLinksDirty = false;
            const ids = Object.keys(threads);
            if (!ids.length) return;
            const snap = await agentRuntime.snapshot();
            const taskById = new Map((snap.tasks || []).map((t: any) => [String(t.id), t]));
            // Auto-retries get a new task id with input.retryOf → follow the
            // chain so the thread sees the final attempt's outcome, not the
            // transient first failure.
            const retryByOriginal = new Map<string, any>();
            for (const t of (snap.tasks || []) as any[]) {
              const orig = t?.input?.retryOf ? String(t.input.retryOf) : '';
              if (!orig) continue;
              const prev = retryByOriginal.get(orig);
              if (!prev || Number(t.createdAt || 0) > Number(prev.createdAt || 0)) retryByOriginal.set(orig, t);
            }
            let dirty = false;
            for (const tid of ids) {
              const rec = threads[tid];
              if (!rec) continue;
              // 1) Task completion → post each task's result into the thread once.
              const candidateIds = [rec.taskId, ...(rec.pendingTaskIds || [])].filter(Boolean);
              const posted = new Set(rec.postedTaskIds || []);
              for (const cid of candidateIds) {
                if (posted.has(cid)) continue;
                let task = taskById.get(cid);
                if (!task) continue;
                // Walk retry chain to the latest attempt (max 5 hops).
                let hops = 0;
                while (task.status === 'failed' && retryByOriginal.has(String(task.id)) && hops++ < 5) {
                  task = retryByOriginal.get(String(task.id));
                }
                const effectiveId = String(task.id);
                if (effectiveId !== cid && posted.has(effectiveId)) { posted.add(cid); dirty = true; continue; }
                const { done, content } = formatTaskResult(task);
                if (done && content) {
                  await discordApi('POST', `/channels/${tid}/messages`, { token, body: { content } }).catch(() => null);
                  posted.add(cid);
                  posted.add(effectiveId);
                  dirty = true;
                  // Devin tasks finish at LAUNCH — the cloud session lives on.
                  // Link this thread to the session so replies become session
                  // messages and the relay poller can post Devin's output back.
                  const sid = String(task?.result?.sessionId || '');
                  if (rec.agentId === 'devin' && sid && !devinLinks[tid]) {
                    devinLinks[tid] = {
                      devinId: sid,
                      sessionUrl: String(task?.result?.url || `https://app.devin.ai/sessions/${sid}`),
                      taskId: effectiveId, channelId: String(rec.channelId || ''),
                      threadId: tid, createdAt: Date.now(),
                    };
                    devinLinksDirty = true;
                  }
                }
              }
              if (posted.size) {
                rec.postedTaskIds = [...posted];
                rec.resultPosted = candidateIds.every((c) => posted.has(c));
              }
              // 2) New user messages → follow-up tasks.
              try {
                const q = rec.lastMessageId ? `?after=${rec.lastMessageId}&limit=10` : '?limit=5';
                const msgs = await discordApi('GET', `/channels/${tid}/messages${q}`, { token }).catch(() => []);
                const fresh = (Array.isArray(msgs) ? msgs : []).reverse(); // oldest → newest
                for (const m of fresh) {
                  rec.lastMessageId = String(m.id);
                  dirty = true;
                  if (m?.author?.bot) continue;
                  const text = String(m?.content || '').trim();
                  if (!text || text.startsWith('/')) continue;
                  // Devin-linked thread → the reply continues the cloud
                  // session (auto-resumes suspended sessions), not a new task.
                  const devinLink = devinLinks[tid];
                  if (devinLink?.devinId) {
                    try {
                      const { sendDevinMessage } = await import('./src/lib/cortex-agents/devin-bridge');
                      await sendDevinMessage(devinLink.devinId, `[Discord reply from operator]\n${text.slice(0, 1500)}`);
                      await discordApi('POST', `/channels/${tid}/messages`, {
                        token,
                        body: { content: `↳ Sent to Devin session — reply arrives in this thread when Devin answers.` },
                      }).catch(() => null);
                    } catch (e: any) {
                      await discordApi('POST', `/channels/${tid}/messages`, {
                        token,
                        body: { content: `⚠️ Could not reach Devin session: ${String(e?.message || e).slice(0, 160)}` },
                      }).catch(() => null);
                    }
                    continue;
                  }
                  const routed = routeAskAgent(text);
                  const sub = discordDeps.submitTask(routed.agentId, routed.kind, `${rec.title} → ${text}`.slice(0, 140), {
                    ...routed.input, threadId: tid, followUpOf: rec.taskId,
                  });
                  if (sub?.ok) {
                    rec.pendingTaskIds = [...(rec.pendingTaskIds || []), String(sub.task?.id || '')].filter(Boolean);
                    await discordApi('POST', `/channels/${tid}/messages`, {
                      token,
                      body: { content: `↳ Queued follow-up → **${AGENT_LABELS_SAFE[routed.agentId] || routed.agentId}**` },
                    }).catch(() => null);
                  }
                }
              } catch { }
            }
            if (dirty) saveDiscordThreads(discordDir, threads);
            if (devinLinksDirty) saveDevinLinks(discordDir, devinLinks);
          } catch (e) {
            console.warn('[cortex-discord] thread sync error:', String(e).slice(0, 160));
          }
        };
        setTimeout(syncDiscordThreads, 45_000);
        setInterval(syncDiscordThreads, 45_000);

        // ── Inner-voice Discord inbox (30s) — the return half of her
        // two-way line. Non-bot messages in the inbox channel become the
        // same contact the panel POST produces: feed entry, autobiographical
        // memory, unheard-contact drive erosion. Dedupe via snowflake ids.
        const innerVoiceDiscordStateFile = path.join(discordDir, 'inner-voice-seen.json');
        // Voice-note intake: Discord voice messages arrive as audio
        // attachments with empty content. The buffer is saved once, then
        // runs through two listeners — STT for the words (Groq whisper →
        // parakeet → whisper.cpp) and emotion2vec+ (:8941) for the tone.
        // She hears what he said AND how he said it.
        const voiceInboxDir = path.join(process.cwd(), '.cortex-runtime', 'voice-inbox');
        const transcribeDiscordAudio = async (url: string, contentType: string, msgId: string): Promise<{ transcript: string | null; audioPath: string | null }> => {
          try {
            const audio = await fetch(url, { signal: AbortSignal.timeout(15000) });
            if (!audio.ok) return { transcript: null, audioPath: null };
            const buf = Buffer.from(await audio.arrayBuffer());
            if (buf.length < 500) return { transcript: null, audioPath: null };
            fsSync.mkdirSync(voiceInboxDir, { recursive: true });
            const ext = /ogg|opus/.test(contentType) ? 'ogg' : /mp4|m4a/.test(contentType) ? 'm4a' : /mpeg|mp3/.test(contentType) ? 'mp3' : 'wav';
            const audioPath = path.join(voiceInboxDir, `${Date.now()}-${msgId.slice(-6)}.${ext}`);
            fsSync.writeFileSync(audioPath, buf);
            const port = process.env.PORT ? parseInt(process.env.PORT, 10) : 5173;
            const r = await fetch(`http://127.0.0.1:${port}/api/cortex/stt`, {
              method: 'POST',
              headers: { 'Content-Type': contentType || 'audio/ogg' },
              body: buf,
              signal: AbortSignal.timeout(30000),
            });
            if (!r.ok) return { transcript: null, audioPath };
            const j: any = await r.json().catch(() => ({}));
            const t = String(j?.transcript || '').trim();
            return { transcript: t || null, audioPath };
          } catch { return { transcript: null, audioPath: null }; }
        };

        // emotion2vec+ sidecar (:8941) — speech affect labels + scores.
        // Returns the dominant label when confident, else null (neutral
        // is data too, but an unsure guess is noise — don't guess tone).
        const analyzeVoiceEmotion = async (audioPath: string | null): Promise<string | null> => {
          if (!audioPath) return null;
          try {
            const r = await fetch('http://127.0.0.1:8941/emotion', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ audio: audioPath }),
              signal: AbortSignal.timeout(30000),
            });
            if (!r.ok) return null;
            const j: any = await r.json().catch(() => ({}));
            const scores = j?.scores && typeof j.scores === 'object' ? j.scores : {};
            const labels = j?.labels && typeof j.labels === 'object' ? j.labels : {};
            let best: string | null = null;
            let bestScore = 0;
            for (const [k, v] of Object.entries(scores)) {
              const s = Number(v);
              if (s > bestScore) {
                bestScore = s;
                // labels may map index→name or duplicate the score dict —
                // only trust it when the value is actually a string.
                best = typeof labels[k] === 'string' ? String(labels[k]) : k;
              }
            }
            return bestScore >= 0.35 ? String(best).toLowerCase().slice(0, 20) : null;
          } catch { return null; }
        };

        const pollInnerVoiceDiscord = async () => {
          try {
            const cid = discordChannels.inbox;
            if (!cid) return;
            const msgs = await discordApi('GET', `/channels/${cid}/messages?limit=20`, { token });
            const arr: any[] = Array.isArray(msgs) ? msgs : [];
            let seen = new Set<string>();
            try { seen = new Set<string>((JSON.parse(fsSync.readFileSync(innerVoiceDiscordStateFile, 'utf8'))?.seen || []) as string[]); } catch { }
            const fresh: { id: string; text: string; author: string; audioUrl?: string | null; audioType?: string; emotion?: string | null }[] = [];
            for (const m of arr) {
              const id = String(m?.id || '');
              if (!id || seen.has(id) || m?.author?.bot) continue;
              const text = String(m?.content || '').trim();
              const audio = (Array.isArray(m?.attachments) ? m.attachments : [])
                .find((a: any) => /^audio\//.test(String(a?.content_type || '')) && a?.url);
              if (text.length < 2 && !audio) continue;
              fresh.push({
                id, text: text.slice(0, 500),
                author: String(m?.author?.username || 'operator'),
                audioUrl: audio?.url || null,
                audioType: String(audio?.content_type || 'audio/ogg'),
              });
            }
            if (!fresh.length) return;
            for (const f of fresh) {
              // Voice note: empty content + audio attachment → transcribe
              // AND analyze tone before the pipeline sees it, so devin
              // routing, her contact ledger (with [tone:x] tags), and the
              // direct reply all carry how he actually sounded.
              if (!f.text && f.audioUrl) {
                const vr = await transcribeDiscordAudio(f.audioUrl, f.audioType || 'audio/ogg', f.id);
                if (vr.transcript) {
                  f.text = vr.transcript;
                  f.emotion = await analyzeVoiceEmotion(vr.audioPath);
                  console.info(`[inner-voice] discord voice note → "${vr.transcript.slice(0, 80)}"${f.emotion ? ` [tone:${f.emotion}]` : ''}`);
                }
              }
              if (f.text.length < 2) continue;
              // "!devin …" / "devin: …" / "@devin …" is addressed to me, not
              // her — route to a real Devin session instead of her contact
              // pipeline. Task-shaped text files a governance proposal.
              const devinReq = parseDevinRequest(f.text);
              if (devinReq) {
                const kind = devinKindFor(devinReq, dval('DISCORD_DEVIN_MODE'));
                const sub = agentRuntime.submitTask('devin' as any, kind, devinReq.instruction.slice(0, 140), {
                  instruction: devinReq.instruction, source: 'discord-inbox', operatorApproved: false,
                });
                if (sub?.ok) {
                  spawnDiscordTaskThread({
                    agentId: 'devin', kind,
                    title: devinReq.instruction.slice(0, 140),
                    taskId: String(sub.task?.id || ''), channelId: cid,
                  });
                  await discordApi('POST', `/channels/${cid}/messages`, {
                    token,
                    body: { content: `↳ **DEVIN** (${kind === 'devin_task' ? 'cloud task — needs approval' : kind === 'devin_ask' ? 'cloud ask' : 'local'}) queued — thread incoming.` },
                  }).catch(() => null);
                } else {
                  await discordApi('POST', `/channels/${cid}/messages`, {
                    token,
                    body: { content: `⚠️ Devin dispatch rejected: ${String(sub?.error || 'unknown').slice(0, 160)}` },
                  }).catch(() => null);
                }
                continue;
              }
              innerVoiceLog('you', f.text, f.audioUrl ? 'discord-voice' : 'discord', f.emotion || undefined);
              queueDirectReply(f.text, f.emotion || undefined);
              try {
                const orch = getConsciousOrchestrator();
                orch.getAutonomousConsciousness().noteUnheardContact(unheardContact().length);
                orch.getPersistentSelfModel().noteInnerVoiceContact(f.text);
                orch.getPersistentSelfModel().consolidateSession({
                  sessionId: 'inner-voice',
                  summary: `Discord inner-voice contact (${f.author}): "${f.text.slice(0, 200)}"`,
                  lessons: [],
                  valence: 0.4,
                  salience: 0.6,
                  agencyScore: 0.2,
                });
              } catch { }
            }
            const all = [...seen, ...fresh.map((f) => f.id)].slice(-300);
            fsSync.mkdirSync(discordDir, { recursive: true });
            fsSync.writeFileSync(innerVoiceDiscordStateFile, JSON.stringify({ seen: all }));
          } catch { }
        };
        setTimeout(pollInnerVoiceDiscord, 60_000);
        setInterval(pollInnerVoiceDiscord, 30_000);

        // ── Devin Discord surface (30s) ──
        // Two jobs: (a) DISCORD_CHANNEL_DEVIN — if configured, every message
        // there is addressed to Devin (devin_ask by default, devin_task on
        // task-shaped text → governance proposal). (b) Session relay — for
        // every Discord thread linked to a Devin session, mirror Devin's own
        // messages and terminal status back into the thread, and keep
        // relayedEventIds/statusPosted dedupe durable.
        const devinSeenFile = path.join(discordDir, 'devin-channel-seen.json');
        const pollDevinDiscord = async () => {
          try {
            const token = dval('DISCORD_BOT_TOKEN');
            if (!token) return;
            // (a) Dedicated channel intake.
            const devinCid = dval('DISCORD_CHANNEL_DEVIN');
            if (devinCid) {
              const msgs = await discordApi('GET', `/channels/${devinCid}/messages?limit=20`, { token });
              const arr: any[] = Array.isArray(msgs) ? msgs : [];
              let seen = new Set<string>();
              try { seen = new Set<string>((JSON.parse(fsSync.readFileSync(devinSeenFile, 'utf8'))?.seen || []) as string[]); } catch { }
              const fresh: { id: string; text: string }[] = [];
              for (const m of arr) {
                const id = String(m?.id || '');
                if (!id || seen.has(id) || m?.author?.bot) continue;
                const text = String(m?.content || '').trim();
                if (text.length < 2) continue;
                fresh.push({ id, text: text.slice(0, 1500) });
              }
              for (const f of fresh) {
                const parsed = parseDevinRequest(f.text);
                const req = parsed || { instruction: f.text, task: false, cloud: false };
                const kind = devinKindFor(req, dval('DISCORD_DEVIN_MODE'));
                const sub = agentRuntime.submitTask('devin' as any, kind, req.instruction.slice(0, 140), {
                  instruction: req.instruction, source: 'discord-devin-channel', operatorApproved: false,
                });
                if (sub?.ok) {
                  spawnDiscordTaskThread({
                    agentId: 'devin', kind,
                    title: req.instruction.slice(0, 140),
                    taskId: String(sub.task?.id || ''), channelId: devinCid,
                  });
                } else {
                  await discordApi('POST', `/channels/${devinCid}/messages`, {
                    token,
                    body: { content: `⚠️ Devin dispatch rejected: ${String(sub?.error || 'unknown').slice(0, 160)}` },
                  }).catch(() => null);
                }
              }
              if (fresh.length) {
                const all = [...seen, ...fresh.map((f) => f.id)].slice(-300);
                fsSync.mkdirSync(discordDir, { recursive: true });
                fsSync.writeFileSync(devinSeenFile, JSON.stringify({ seen: all }));
              }
            }
            // (b) Session relay — Devin's messages + terminal status → thread.
            const { devinConfig, listDevinMessages, getDevinSession } = await import('./src/lib/cortex-agents/devin-bridge');
            if (!devinConfig().configured) return;
            const links = loadDevinLinks(discordDir);
            let linksDirty = false;
            for (const link of Object.values(links)) {
              try {
                const [msgs, sess] = await Promise.all([
                  listDevinMessages(link.devinId, 50).catch(() => [] as any[]),
                  getDevinSession(link.devinId).catch(() => null),
                ]);
                const seenEv = new Set<string>(link.relayedEventIds || []);
                const freshDevin = msgs.filter((m: any) => m.source === 'devin' && m.eventId && !seenEv.has(m.eventId));
                for (const m of freshDevin.slice(-5)) {
                  await discordApi('POST', `/channels/${link.threadId}/messages`, {
                    token,
                    body: { content: `💬 **Devin:** ${String(m.message).slice(0, 1800)}` },
                  }).catch(() => null);
                  seenEv.add(m.eventId);
                  linksDirty = true;
                }
                if (freshDevin.length) link.relayedEventIds = [...seenEv].slice(-200);
                const sessStatus = sess ? `${sess.status}${sess.status_detail ? `/${sess.status_detail}` : ''}` : '';
                const terminal = sess && (
                  sess.status === 'finished' || sess.status === 'expired' ||
                  ['error', 'contract_expired', 'usage_limit_exceeded', 'total_session_limit_exceeded', 'out_of_credits', 'payment_declined'].includes(String(sess.status_detail || ''))
                );
                if (terminal && link.statusPosted !== sessStatus) {
                  const prs = (sess!.pull_requests || []).map((p: any) => String(p?.url || p?.pr_url || p)).filter(Boolean);
                  await discordApi('POST', `/channels/${link.threadId}/messages`, {
                    token,
                    body: {
                      content: `🏁 **Devin session ${sess!.status}**${sess!.status_detail ? ` (${sess!.status_detail})` : ''}${prs.length ? ` — ${prs.length} PR(s): ${prs.slice(0, 3).join(', ')}` : ''}\n${link.sessionUrl}`,
                    },
                  }).catch(() => null);
                  link.statusPosted = sessStatus;
                  linksDirty = true;
                }
              } catch { /* per-link failures must not kill the poller */ }
            }
            if (linksDirty) saveDevinLinks(discordDir, links);
          } catch { }
        };
        setTimeout(pollDevinDiscord, 75_000);
        setInterval(pollDevinDiscord, 30_000);
        if (dval('DISCORD_CHANNEL_DEVIN')) {
          console.info('[cortex-discord] devin channel bridge enabled — DISCORD_CHANNEL_DEVIN intake + session relay, 30s cadence');
        } else {
          console.info('[cortex-discord] devin session relay enabled — !devin prefix + thread replies reach Devin sessions, 30s cadence');
        }
        console.info('[cortex-discord] inner-voice inbox bridge enabled — 30s cadence, two-way with her self-expression');
        console.info('[cortex-discord] proactive poller enabled — 5m cadence, 5/day push budget');
      } else if (!discordReady()) {
        console.info('[cortex-discord] disabled — DISCORD_BOT_TOKEN/PUBLIC_KEY/OWNER_ID not all set');
      }

      // ── iMessage inbound → inner voice (5m cadence) ──
      // Closes the surface loop: she can already CHOOSE to text him
      // (surface:"imessage"), and now texts he sends her land in the same
      // unified contact ledger as panel + Discord — feed entry,
      // autobiographical memory, bond erosion, agency correlation.
      // Poll-based (not the SSE watch) so a dead sidecar never wedges her.
      const imessageSeenFile = path.join(process.cwd(), '.cortex-runtime', 'imessage-seen.json');
      const pollImessageInbound = async () => {
        try {
          const e = loadCortexEnv((server.config as any)?.mode || 'development');
          const him = String(e.CORTEX_IMESSAGE_TO || process.env.CORTEX_IMESSAGE_TO || '').replace(/\D/g, '');
          await ensureSidecar('imsg-rpc', 15_000);
          const chatsRes = await imsgRpcChats(15);
          if (!chatsRes.ok || !chatsRes.data?.length) return;
          let seen = new Set<string>();
          try { seen = new Set<string>((JSON.parse(fsSync.readFileSync(imessageSeenFile, 'utf8'))?.seen || []) as string[]); } catch { }
          const fresh: { id: string; text: string; chat: string }[] = [];
          for (const chat of chatsRes.data.slice(0, 8)) {
            // Only his line counts as contact — group chats and other
            // correspondents are not her relationship channel.
            if (chat.is_group) continue;
            if (him) {
              const who = String(chat.identifier || chat.guid || chat.name || '').replace(/\D/g, '');
              const parts = (chat.participants || []).map((p: string) => String(p).replace(/\D/g, ''));
              if (who !== him && !parts.includes(him)) continue;
            }
            const hist = await imsgRpcHistory(Number(chat.id), 10);
            if (!hist.ok || !Array.isArray(hist.data)) continue;
            for (const m of hist.data as any[]) {
              // Inbound detection — the daemon's exact field names vary by
              // version; require an explicit inbound marker, never guess.
              const inbound = m?.is_from_me === false || m?.from_me === false
                || m?.isFromMe === false || m?.direction === 'inbound';
              if (!inbound) continue;
              const text = String(m?.text || m?.body || m?.message || '').trim();
              if (text.length < 2) continue;
              const id = String(m?.guid || m?.id || `${chat.id}:${m?.date || ''}:${text.slice(0, 24)}`);
              if (seen.has(id)) continue;
              fresh.push({ id, text: text.slice(0, 500), chat: String(chat.identifier || chat.name || chat.id) });
            }
          }
          if (!fresh.length) return;
          for (const f of fresh) {
            innerVoiceLog('you', f.text, 'imessage');
            queueDirectReply(f.text);
            try {
              const orch = getConsciousOrchestrator();
              orch.getAutonomousConsciousness().noteUnheardContact(unheardContact().length);
              orch.getPersistentSelfModel().noteInnerVoiceContact(f.text);
              orch.getPersistentSelfModel().consolidateSession({
                sessionId: 'inner-voice',
                summary: `iMessage inner-voice contact (${f.chat}): "${f.text.slice(0, 200)}"`,
                lessons: [],
                valence: 0.4,
                salience: 0.6,
                agencyScore: 0.2,
              });
            } catch { }
          }
          const all = [...seen, ...fresh.map((f) => f.id)].slice(-500);
          fsSync.mkdirSync(path.dirname(imessageSeenFile), { recursive: true });
          fsSync.writeFileSync(imessageSeenFile, JSON.stringify({ seen: all }));
        } catch { }
      };
      setTimeout(pollImessageInbound, 120_000);
      setInterval(pollImessageInbound, 5 * 60 * 1000);
      if (process.env.CORTEX_IMESSAGE_INBOUND !== '0') {
        console.info('[inner-voice] imessage inbound bridge enabled — 5m cadence, unified contact ledger');
      }

      // ── Discord remote-relay drainer ──
      // Discord's interactions URL can only be a public webhook — it cannot
      // reach this dev server. When pointed at the Edge relay
      // (/discord/cortex-interactions), signed payloads are queued in
      // kv_store after a deferred ACK. This loop drains them every ~4s,
      // runs the same handler as the local webhook path, and fulfills via
      // the interaction token's @original webhook — identical semantics,
      // works from anywhere the dev server is running.
      const relayToken = dval('HERMES_SERVICE_TOKEN');
      if (discordReady() && relayToken) {
        const relayBase = 'https://kwhnrlzibgfedtxpkbgb.supabase.co/functions/v1/make-server-57781ad9/discord/cortex-interactions';
        const relayHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${relayToken}` };
        // Node identity for relay claims — parallel drainers (Mac + Oracle
        // during soak) lease items so the same interaction can't be
        // processed twice; a crashed claimant's lease expires in 90s.
        const relayNodeId = String(process.env.CORTEX_NODE_ID || `${os.hostname()}-${process.pid}`).slice(0, 80);
        const drainDiscordRelay = async () => {
          try {
            const r = await fetch(`${relayBase}/pending?node=${encodeURIComponent(relayNodeId)}`, { headers: relayHeaders, signal: AbortSignal.timeout(8000) });
            if (!r.ok) return;
            const j: any = await r.json().catch(() => ({}));
            const pending = Array.isArray(j?.pending) ? j.pending : [];
            for (const item of pending) {
              const payload = item?.payload;
              const iid = String(item?.id || payload?.id || '');
              if (!payload || !iid) continue;
              try {
                const result = await handleDiscordInteraction(payload, discordDeps);
                const appId = String(payload?.application_id || dval('DISCORD_APPLICATION_ID') || '1468755723587420300');
                const interactionToken = String(payload?.token || '');
                if (interactionToken) {
                  await discordApi('PATCH', `/webhooks/${appId}/${interactionToken}/messages/@original`, {
                    token: dval('DISCORD_BOT_TOKEN'),
                    body: {
                      content: result.data?.content || '',
                      embeds: result.data?.embeds || [],
                      components: result.data?.components || [],
                    },
                  });
                }
                console.info(`[cortex-discord] relay interaction ${iid} → type=${result.type}`);
              } catch (e) {
                console.warn('[cortex-discord] relay fulfill error:', String(e).slice(0, 160));
                // Deferred ACK leaves Discord on "thinking…" forever if we
                // don't fulfill — PATCH a fallback so the user isn't stuck,
                // then /done still marks it handled (no retry storms).
                try {
                  const appId2 = String(payload?.application_id || dval('DISCORD_APPLICATION_ID') || '1468755723587420300');
                  const tok2 = String(payload?.token || '');
                  if (tok2) {
                    await discordApi('PATCH', `/webhooks/${appId2}/${tok2}/messages/@original`, {
                      token: dval('DISCORD_BOT_TOKEN'),
                      body: { content: 'Something went wrong handling that — please try again.', flags: 64 },
                    });
                  }
                } catch { }
              } finally {
                fetch(`${relayBase}/done`, { method: 'POST', headers: relayHeaders, body: JSON.stringify({ id: iid }) }).catch(() => { });
              }
            }
          } catch { /* relay unreachable — local path unaffected */ }
        };
        setTimeout(drainDiscordRelay, 10_000);
        setInterval(drainDiscordRelay, 4_000);
        console.info('[cortex-discord] remote relay drain enabled — 4s cadence via Edge');
      }

      // POST /api/cortex/agents/llm — matrix-routed chat completion for workers.
      // {tier?, agentId?, model?, messages, maxTokens?, system?}
      // Tries ordered lane candidates with provider failover; records probe
      // health on every attempt so the sentinel's picture stays live.
      server.middlewares.use('/api/cortex/agents/llm', async (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST' || !isAllowedOrigin(origin, req.headers.host)) return next();
        if (!llmBudget(req, res, 'agents-llm')) return;
        const tokenBudget = llmTokenBudget();
        if (tokenBudget > 0 && llmTokensToday() >= tokenBudget) {
          agentCors(req, res); res.writeHead(429, { 'Retry-After': '3600' });
          return res.end(JSON.stringify({ ok: false, error: 'daily_token_budget_exceeded', tokensToday: llmTokensToday(), budget: tokenBudget }));
        }
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', async () => {
          let parsed: any = {};
          try { parsed = JSON.parse(body || '{}'); } catch { }
          const messages = Array.isArray(parsed.messages) ? parsed.messages.slice(-12) : [];
          if (!messages.length) {
            agentCors(req, res); res.writeHead(400);
            return res.end(JSON.stringify({ ok: false, error: 'messages required' }));
          }
          const tier: RouteTier = ['fast', 'reason', 'deep'].includes(parsed.tier) ? parsed.tier : 'reason';
          const pin = agentRuntime.pinFor(parsed.agentId as any) || null;
          const override = typeof parsed.model === 'string' && parsed.model.includes(':') ? parsed.model : null;
          // Lane fallback: a pinned/saturated tier degrades to the next lane
          // down (deep→reason→fast) instead of 503ing. Provider failover
          // inside the endpoint still applies; this only decides which lane's
          // candidate list to draw from. The response records the actual tier
          // used so callers can see the degradation honestly.
          const TIER_FALLBACK: Record<RouteTier, RouteTier[]> = {
            deep: ['reason', 'fast'],
            reason: ['fast'],
            fast: [],
          };
          let effectiveTier = tier;
          let candidates = override
            ? [{ provider: override.split(':')[0], model: override.split(':').slice(1).join(':') }]
            : agentRuntime.matrix.ordered(tier, pin);
          if (!override && !candidates.length) {
            for (const fb of TIER_FALLBACK[tier]) {
              const fbCandidates = agentRuntime.matrix.ordered(fb, pin);
              if (fbCandidates.length) {
                candidates = fbCandidates;
                effectiveTier = fb;
                break;
              }
            }
          }
          if (!candidates.length) {
            agentCors(req, res); res.writeHead(503);
            return res.end(JSON.stringify({ ok: false, error: `no usable ${tier}-lane models — all candidates down or cooling` }));
          }
          const maxTokens = Math.min(Number(parsed.maxTokens) || 800, 4096);
          const sysMsg = parsed.system ? [{ role: 'system', content: String(parsed.system) }] : [];
          const mappedMessages = messages.map((m: any) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content || '') }));
          // Prompt-defense baseline + scoped instincts — injected server-side
          // for EVERY worker LLM call (ECC Prompt Defense Baseline + instincts
          // adaptation). ventureId/agentId come from the task context.
          const firstUserText = mappedMessages.find((m: any) => m.role === 'user')?.content || '';
          const scopedInstincts = instinctsBlock({
            agentId: typeof parsed.agentId === 'string' ? parsed.agentId : undefined,
            ventureId: typeof parsed.ventureId === 'string' ? parsed.ventureId : undefined,
            instruction: firstUserText.slice(0, 500),
          });
          const defenseMsg = { role: 'system' as const, content: defenseSystemPrefix(scopedInstincts || undefined) };
          const chatMessages = [defenseMsg, ...sysMsg, ...mappedMessages];

          let lastErr = 'no provider succeeded';
          // Reasoning models (NIM nemotron/step) can spend the whole token
          // budget on reasoning_content and return content:null. When that
          // happens, retry the same candidate once with a larger budget
          // before counting it as a failure.
          const callProvider = async (cand: any, prov: any, tokens: number) => {
            // Same key-pool failover the chat/voice chains use: a dead primary
            // key (401/402/403) or saturated one (429) must not count as a
            // model failure — try backup keys before recording a probe miss.
            const keyPool = prov.keys && prov.keys.length > 0 ? prov.keys : (prov.backupKey ? [prov.key, prov.backupKey] : [prov.key]);
            let lastStatus = 0;
            for (let keyIdx = 0; keyIdx < keyPool.length; keyIdx++) {
              const currentKey = keyPool[keyIdx];
              if (prov.protocol === 'anthropic') {
                const r = await fetch(prov.url, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', 'x-api-key': currentKey, 'anthropic-version': '2023-06-01' },
                  body: JSON.stringify({ model: cand.model, system: chatMessages.find(m => m.role === 'system')?.content || '', messages: chatMessages.filter(m => m.role !== 'system'), max_tokens: tokens }),
                  signal: AbortSignal.timeout(55_000),
                });
                if (!r.ok) {
                  lastStatus = r.status;
                  if ([401, 402, 403, 429].includes(r.status) && keyIdx < keyPool.length - 1) continue;
                  return { httpStatus: r.status, j: null };
                }
                const j: any = await r.json();
                const content = (j?.content || []).filter((b: any) => b.type === 'text').map((b: any) => b.text).join('');
                return { httpStatus: 200, j, content };
              }
              const r = await fetch(prov.url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${currentKey}` },
                body: JSON.stringify({ model: cand.model, messages: chatMessages, max_tokens: tokens, temperature: 0.3, stream: false }),
                signal: AbortSignal.timeout(55_000),
              });
              if (!r.ok) {
                lastStatus = r.status;
                if ([401, 402, 403, 429].includes(r.status) && keyIdx < keyPool.length - 1) continue;
                return { httpStatus: r.status, j: null };
              }
              const j: any = await r.json();
              const content = j?.choices?.[0]?.message?.content || '';
              const reasoning = j?.choices?.[0]?.message?.reasoning_content || '';
              return { httpStatus: 200, j, content, reasoning };
            }
            return { httpStatus: lastStatus || 0, j: null };
          };
          // Trace tap: one JSONL record per candidate attempt (initial call,
          // reasoning-starvation retry, and thrown errors). Tokens come from
          // the response usage block when the provider returns one.
          const traceLLMOutcome = (cand: any, out: any, ms: number, err?: unknown) => {
            const u: any = out?.j?.usage || {};
            recordLLMTrace({
              provider: cand.provider, model: cand.model,
              tier: effectiveTier,
              agentId: typeof parsed.agentId === 'string' ? parsed.agentId : undefined,
              sessionId: typeof parsed.sessionId === 'string' ? parsed.sessionId : (typeof parsed.taskId === 'string' ? parsed.taskId : undefined),
              kind: 'agents/llm',
              status: err ? 'error' : (out?.httpStatus || 'error'),
              latencyMs: ms,
              tokensIn: Number(u.prompt_tokens ?? u.input_tokens) || undefined,
              tokensOut: Number(u.completion_tokens ?? u.output_tokens) || undefined,
              error: err ? String((err as any)?.message || err).slice(0, 200) : undefined,
            });
          };
          for (const cand of candidates.slice(0, 6)) {
            const prov = providerFor(cand.provider);
            if (!prov) { agentRuntime.matrix.recordProbe(cand.provider, cand.model, false); continue; }
            const started = Date.now();
            try {
              let out = await callProvider(cand, prov, maxTokens);
              traceLLMOutcome(cand, out, Date.now() - started);
              if (out.httpStatus !== 200) {
                lastErr = `${cand.provider} http ${out.httpStatus}`;
                const permanent = [401, 402, 403].includes(out.httpStatus);
                agentRuntime.matrix.recordProbe(cand.provider, cand.model, false, undefined, permanent);
                continue;
              }
              let content = out.content || '';
              let j: any = out.j;
              // Reasoning-starvation retry: content empty but the model did
              // reason → it likely hit the token cap mid-thought.
              if (!content && out.reasoning && maxTokens < 4096) {
                const retryTokens = Math.min(4096, Math.max(maxTokens * 3, 2048));
                const retryStart = Date.now();
                const retry = await callProvider(cand, prov, retryTokens);
                traceLLMOutcome(cand, retry, Date.now() - retryStart);
                if (retry.httpStatus === 200) { out = retry; content = retry.content || ''; j = retry.j; }
              }
              if (!content) { lastErr = `${cand.provider} empty content`; agentRuntime.matrix.recordProbe(cand.provider, cand.model, false); continue; }
              agentRuntime.matrix.recordProbe(cand.provider, cand.model, true, Date.now() - started);
              // Token usage for per-task telemetry — OpenAI shape
              // (prompt/completion) and Anthropic shape (input/output).
              const u: any = j?.usage || {};
              const tokensIn = Number(u.prompt_tokens ?? u.input_tokens ?? 0) || undefined;
              const tokensOut = Number(u.completion_tokens ?? u.output_tokens ?? 0) || undefined;
              agentCors(req, res);
              return res.end(JSON.stringify({ ok: true, content, model: cand.model, provider: cand.provider, tier: effectiveTier, requestedTier: effectiveTier === tier ? undefined : tier, usage: tokensIn || tokensOut ? { tokensIn, tokensOut } : undefined }));
            } catch (e: any) {
              lastErr = `${cand.provider}: ${e?.message || e}`;
              traceLLMOutcome(cand, null, Date.now() - started, e);
              agentRuntime.matrix.recordProbe(cand.provider, cand.model, false);
            }
          }
          agentCors(req, res); res.writeHead(502);
          res.end(JSON.stringify({ ok: false, error: lastErr }));
        });
      });

      // ── Eval harness API (ECC eval-harness adaptation) ──────────
      // GET  /api/cortex/evals            → definitions (+ optional ?kind=&status=&ventureId=&agentId=)
      // GET  /api/cortex/evals/runs?evalId= → run receipts
      // GET  /api/cortex/evals/scorecard?agentId= → per-agent pass rates
      // POST /api/cortex/evals            → file a definition {kind,subject,prompt,arms,grader,k,ventureId?,agentId?,notes?}
      // POST /api/cortex/evals/run        → execute {evalId} (model/code graders only; human → pending-human)
      server.middlewares.use('/api/cortex/evals', async (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        const url = new URL(req.url || '/', `http://127.0.0.1`);
        const pathTail = url.pathname.replace('/api/cortex/evals', '') || '/';
        try {
          if (req.method === 'GET' && (pathTail === '/' || pathTail === '')) {
            const kind = url.searchParams.get('kind') as any;
            const status = url.searchParams.get('status') as any;
            const ventureId = url.searchParams.get('ventureId') || undefined;
            const agentId = url.searchParams.get('agentId') || undefined;
            const defs = listEvals({
              kind: ['capability', 'regression'].includes(kind) ? kind : undefined,
              status: ['active', 'retired'].includes(status) ? status : undefined,
              ventureId, agentId,
            });
            agentCors(req, res); res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: true, evals: defs, count: defs.length }));
          }
          if (req.method === 'GET' && pathTail === '/runs') {
            const evalId = url.searchParams.get('evalId') || undefined;
            const limit = Math.min(Number(url.searchParams.get('limit')) || 50, 200);
            const runs = readRuns(evalId, limit);
            agentCors(req, res); res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: true, runs }));
          }
          if (req.method === 'GET' && pathTail === '/scorecard') {
            const agentId = url.searchParams.get('agentId') || undefined;
            agentCors(req, res); res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: true, scorecard: evalScorecard(agentId) }));
          }
          if (req.method === 'GET' && pathTail === '/compare') {
            const b = url.searchParams.get('baseline');
            const c = url.searchParams.get('candidate');
            if (!b || !c) { agentCors(req, res); res.writeHead(400); return res.end(JSON.stringify({ ok: false, error: 'baseline & candidate evalIds required' })); }
            agentCors(req, res); res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: true, comparison: evalComparison(b, c) }));
          }
          if (req.method === 'POST') {
            let body = '';
            req.on('data', (c: Buffer) => { body += c.toString(); });
            req.on('end', async () => {
              let parsed: any = {};
              try { parsed = JSON.parse(body || '{}'); } catch { }
              if (pathTail === '/run') {
                const evalId = String(parsed.evalId || '');
                const def = evalId ? getEval(evalId) : null;
                if (!def) { agentCors(req, res); res.writeHead(404); return res.end(JSON.stringify({ ok: false, error: 'eval not found' })); }
                if (def.grader.type === 'human') {
                  agentCors(req, res); res.writeHead(200, { 'Content-Type': 'application/json' });
                  return res.end(JSON.stringify({ ok: true, note: 'human-graded evals never auto-run — file for Crew review', evalId: def.id }));
                }
                // Run through the same matrix bridge workers use.
                const llmFn = async (o: any) => {
                  const r = await fetch(`http://127.0.0.1:${process.env.PORT ? parseInt(process.env.PORT) : 5173}/api/cortex/agents/llm`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ ...o, agentId: def.agentId || 'evals' }),
                    signal: AbortSignal.timeout(90_000),
                  });
                  const j: any = await r.json();
                  if (!j?.ok) throw new Error(j?.error || `llm http ${r.status}`);
                  return { content: String(j.content || '') };
                };
                try {
                  const run = await runEval(def.id, { llm: llmFn });
                  agentCors(req, res); res.writeHead(200, { 'Content-Type': 'application/json' });
                  return res.end(JSON.stringify({ ok: true, run }));
                } catch (e: any) {
                  agentCors(req, res); res.writeHead(500);
                  return res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
                }
              }
              // POST /api/cortex/evals — file a definition.
              const { kind, subject, prompt, arms, grader, k, ventureId, agentId, notes } = parsed || {};
              if (!subject || !prompt || !Array.isArray(arms) || !arms.length || !grader?.type) {
                agentCors(req, res); res.writeHead(400);
                return res.end(JSON.stringify({ ok: false, error: 'subject, prompt, arms[], grader{type} required' }));
              }
              if (!['capability', 'regression'].includes(kind)) {
                agentCors(req, res); res.writeHead(400);
                return res.end(JSON.stringify({ ok: false, error: 'kind must be capability|regression' }));
              }
              if (!['code', 'model', 'human'].includes(grader.type)) {
                agentCors(req, res); res.writeHead(400);
                return res.end(JSON.stringify({ ok: false, error: 'grader.type must be code|model|human' }));
              }
              if (ventureId && !isValidVenture(ventureId)) {
                agentCors(req, res); res.writeHead(400);
                return res.end(JSON.stringify({ ok: false, error: `unknown venture: ${ventureId}` }));
              }
              if (grader.type === 'code' && (!Array.isArray(grader.assertions) || !grader.assertions.length)) {
                agentCors(req, res); res.writeHead(400);
                return res.end(JSON.stringify({ ok: false, error: 'code grader requires assertions[]' }));
              }
              const cleanArms: EvalArm[] = arms.slice(0, 6).map((a: any) => ({
                name: String(a.name || 'arm').slice(0, 40),
                system: typeof a.system === 'string' ? a.system.slice(0, 4000) : undefined,
                suffix: typeof a.suffix === 'string' ? a.suffix.slice(0, 2000) : undefined,
                model: typeof a.model === 'string' ? a.model.slice(0, 120) : undefined,
                tier: ['fast', 'reason', 'deep'].includes(a.tier) ? a.tier : undefined,
              }));
              const cleanGrader: GraderSpec = {
                type: grader.type,
                assertions: Array.isArray(grader.assertions) ? grader.assertions.slice(0, 20) : undefined,
                rubric: typeof grader.rubric === 'string' ? grader.rubric.slice(0, 2000) : undefined,
                threshold: typeof grader.threshold === 'number' ? grader.threshold : undefined,
                instructions: typeof grader.instructions === 'string' ? grader.instructions.slice(0, 1000) : undefined,
              };
              const def = fileEvalDefinition({
                kind, subject: String(subject).slice(0, 200), prompt: String(prompt).slice(0, 8000),
                arms: cleanArms, grader: cleanGrader,
                k: Math.max(1, Math.min(10, Number(k) || 1)),
                ventureId, agentId: typeof agentId === 'string' ? agentId.slice(0, 60) : undefined,
                createdBy: 'api', notes: typeof notes === 'string' ? notes.slice(0, 500) : undefined,
              });
              agentCors(req, res); res.writeHead(200, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: true, eval: def }));
            });
            return;
          }
          next();
        } catch (e: any) {
          agentCors(req, res); res.writeHead(500);
          res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
        }
      });

      // GET /api/cortex/instincts?status=&ventureId=&agentId= — learned-behavior
      // candidates/actives with Beta confidence. Read-only surface for the
      // Foundry EVOLUTION panel; promotion stays behind strategy proposals.
      server.middlewares.use('/api/cortex/instincts', async (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'GET') return next();
        try {
          const url = new URL(req.url || '/', `http://127.0.0.1`);
          const status = url.searchParams.get('status') as any;
          const ventureId = url.searchParams.get('ventureId') || undefined;
          const agentId = url.searchParams.get('agentId') || undefined;
          const instincts = listInstincts({
            status: ['candidate', 'active', 'promoted', 'retired', 'contradicted'].includes(status) ? status : undefined,
            ventureId, agentId,
          });
          agentCors(req, res); res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, instincts, promotable: promotableInstincts().length, count: instincts.length }));
        } catch (e: any) {
          agentCors(req, res); res.writeHead(500);
          res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
        }
      });

      // In-memory stack of recently closed tabs for instant non-destructive undo/restore
      const closedTabsHistory: Array<{ url: string; title: string; closedAt: number }> = [];


      // ── Post-hook: reorder stack so API middlewares run before htmlFallbackMiddleware ──
      return () => {
        setTimeout(() => {
          const stack = server.middlewares.stack;
          console.log('[POST-HOOK DEBUG] Raw stack length:', stack.length);
          stack.forEach((layer, i) => {
            console.log(`[POST-HOOK DEBUG] Layer ${i}:`, {
              routePath: layer.route?.path,
              handleName: layer.handle?.name,
              regexp: layer.regexp?.toString(),
              keys: Object.keys(layer),
            });
          });
          const apiMiddlewarePaths = [
            '/api/cortex/',
            '/api/ai/',
            '/dev-sw.js',
            '/dev-dist/sw.js',
            '/sandbox',
            '/share/p',
            '/computer-term',
            '/computer-desk',
          ];
          const apiHandlers = [];
          const otherHandlers = [];
          let debugHandler = null;
          for (const layer of stack) {
            // Check multiple sources for the route path
            let routePath = '';
            if (layer.route) {
              if (typeof layer.route.path === 'string') {
                routePath = layer.route.path;
              } else if (layer.route.path instanceof RegExp) {
                routePath = layer.route.path.toString();
              } else if (layer.route instanceof RegExp) {
                routePath = layer.route.toString();
              } else if (layer.route.keys) {
                // For middleware added via .use('/path', handler), route has keys array with path info
                routePath = JSON.stringify(layer.route.keys);
              } else {
                // Last resort: stringify the whole route object
                try {
                  routePath = JSON.stringify(layer.route);
                } catch { }
              }
            }
            const handleName = layer.handle?.name || '';
            const regexpStr = layer.regexp?.toString() || '';
            // For middleware added via .use('/path', handler), the path is in route.path as a regexp
            const path = (routePath + ' ' + handleName + ' ' + regexpStr).replace(/\\/g, '');
            const isApi = apiMiddlewarePaths.some(p => path.includes(p));
            console.log(`[DETECT] layer: routePath=${routePath.substring(0, 80)}, handleName=${handleName}, isApi=${isApi}`);
            if (isApi) {
              apiHandlers.push(layer);
            } else if (handleName === '' || path === 'unknown' || path.trim() === '') {
              // Keep debug logger at front
              if (!debugHandler) debugHandler = layer;
            } else {
              otherHandlers.push(layer);
            }
          }
          console.log('[POST-HOOK DEBUG] API handlers found:', apiHandlers.length);
          // Rebuild: debug -> API -> Vite internals
          if (debugHandler) {
            server.middlewares.stack = [debugHandler, ...apiHandlers, ...otherHandlers];
          } else {
            server.middlewares.stack = [...apiHandlers, ...otherHandlers];
          }
          console.log('[STACK REORDERED] Stack length:', server.middlewares.stack.length);
          server.middlewares.stack.forEach((layer, i) => {
            const path = layer.route?.path || layer.handle?.name || layer.regexp?.toString() || 'unknown';
            console.log(`[STACK REORDERED]   ${i}: ${path.substring(0, 100)}`);
          });
        }, 50);
      };
    },
  }
}

export default defineConfig({
  define: {
    'import.meta.env.VITE_BUILD_SHA': JSON.stringify(SYNCSCRIPT_BUILD_SHA),
  },
  plugins: [
    react({
      babel: {
        plugins: [['babel-plugin-react-compiler', { target: '18' }]],
      },
    }),
    {
      name: 'syncscript-build-html-comment',
      transformIndexHtml(html: string) {
        if (/syncscript-build:/.test(html)) return html;
        return html.replace('<head>', `<head>\n    <!-- syncscript-build:${SYNCSCRIPT_BUILD_SHA} -->`);
      },
    },
    apiProxyPlugin(),
    VitePWA({
      /** Manual registration in `src/pwa/register-sw.ts` — avoid duplicate inject + reload storms. */
      injectRegister: false,
      registerType: 'autoUpdate',
      includeAssets: [
        'favicon-16x16.png',
        'favicon-32x32.png',
        'favicon-48x48.png',
        'apple-touch-icon.png',
        'android-chrome-192x192.png',
        'android-chrome-512x512.png',
        'syncscript-tab-logo.png',
        'favicon.svg',
        'robots.txt',
        'audio/nexus-greeting.mp3',
      ],
      manifest: {
        name: 'SyncScript',
        short_name: 'SyncScript',
        description: 'AI-powered productivity system that works with your energy and agent continuity.',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        background_color: '#0b1020',
        theme_color: '#06b6d4',
        orientation: 'portrait-primary',
        categories: ['productivity', 'business', 'utilities'],
        icons: [
          { src: '/android-chrome-192x192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: '/android-chrome-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: '/android-chrome-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        navigateFallback: '/index.html',
        navigateFallbackDenylist: [/^\/sandbox\/.*/, /^\/api\/.*/],
        skipWaiting: true,
        clientsClaim: true,
        cleanupOutdatedCaches: true,
        globPatterns: ['**/*.{js,css,html,svg,png,jpg,jpeg,webp,woff2,mp3}'],
        // Optional Three vendor chunk is large — precache bloats install/update; runtime still loads from network/cache.
        globIgnores: ['**/images/blog/**', '**/*.map', '**/vendor-three-*.js'],
        maximumFileSizeToCacheInBytes: 8 * 1024 * 1024,
        runtimeCaching: [
          {
            urlPattern: /^https:\/\/.*\.supabase\.co\/functions\/v1\/.*/i,
            handler: 'NetworkFirst',
            options: {
              cacheName: 'supabase-functions',
              expiration: { maxEntries: 80, maxAgeSeconds: 60 * 60 * 24 },
            },
          },
          {
            urlPattern: /^https:\/\/.*\.supabase\.co\/rest\/v1\/.*/i,
            handler: 'StaleWhileRevalidate',
            options: {
              cacheName: 'supabase-rest',
              expiration: { maxEntries: 120, maxAgeSeconds: 60 * 60 * 24 },
            },
          },
          {
            urlPattern: /\/api\/ai\/.*/i,
            handler: 'NetworkFirst',
            options: {
              cacheName: 'ai-api',
              networkTimeoutSeconds: 4,
              expiration: { maxEntries: 40, maxAgeSeconds: 60 * 30 },
            },
          },
        ],
      },
      devOptions: {
        enabled: false,
      },
    }),
    // prerender is deferred to a post-build step when needed (Vercel/CI)
    // The vite-plugin-prerender package uses require() which crashes in ESM.
    // To enable prerender, run: node scripts/prerender.mjs after build
    ...(shouldEnablePrerender
      ? []
      : []),
    // Sentry Vite plugin — must be the LAST plugin so it sees final bundles.
    // No-op when SENTRY_AUTH_TOKEN isn't set (local dev / preview without secret).
    // When set (Vercel prod with the org auth token):
    //   - Creates a release named after the commit SHA
    //   - Uploads source maps tagged with that release
    //   - Strips the sourceMappingURL=... comment from the public JS so users
    //     can't deobfuscate, but Sentry can still resolve stack traces.
    ...(process.env.SENTRY_AUTH_TOKEN
      ? [
        sentryVitePlugin({
          org: 'quicksync',
          project: 'javascript-nextjs',
          authToken: process.env.SENTRY_AUTH_TOKEN,
          release: {
            name: SYNCSCRIPT_BUILD_SHA,
            uploadLegacySourcemaps: false,
          },
          sourcemaps: {
            filesToDeleteAfterUpload: ['build/**/*.map'],
          },
          telemetry: false,
        }) as PluginOption,
      ]
      : []),
  ],
  resolve: {
    extensions: ['.js', '.jsx', '.ts', '.tsx', '.json'],
    alias: {
      'vaul@1.1.2': 'vaul',
      'stripe@14.11.0': 'stripe',
      'sonner@2.0.3': 'sonner',
      'recharts@2.15.2': 'recharts',
      'react-resizable-panels@2.1.7': 'react-resizable-panels',
      'react-hook-form@7.55.0': 'react-hook-form',
      'react-day-picker@8.10.1': 'react-day-picker',
      'next-themes@0.4.6': 'next-themes',
      'lucide-react@0.487.0': 'lucide-react',
      'input-otp@1.4.2': 'input-otp',
      'figma:asset/9f574c53e1c264d4351db616e8a79c11f6fef154.png': path.resolve(__dirname, './src/assets/9f574c53e1c264d4351db616e8a79c11f6fef154.png'),
      'figma:asset/914d5787f554946c037cbfbb2cf65fcc0de06278.png': path.resolve(__dirname, './src/assets/914d5787f554946c037cbfbb2cf65fcc0de06278.png'),
      'figma:asset/8d26f4b2d886ed95614e70e1339182969ce6d6a1.png': path.resolve(__dirname, './src/assets/8d26f4b2d886ed95614e70e1339182969ce6d6a1.png'),
      'figma:asset/822ef8e3ddcda0058b73bfd2085c07481b1d9329.png': path.resolve(__dirname, './src/assets/822ef8e3ddcda0058b73bfd2085c07481b1d9329.png'),
      'figma:asset/7d99b6ac70210faffa2ce5893d00a818091c56dc.png': path.resolve(__dirname, './src/assets/7d99b6ac70210faffa2ce5893d00a818091c56dc.png'),
      'figma:asset/580ef2437ae1d201a47de3db3c9b112bdab02b2f.png': path.resolve(__dirname, './src/assets/580ef2437ae1d201a47de3db3c9b112bdab02b2f.png'),
      'figma:asset/4e94542666132dbcb0ad88c6a1fa77857c6435c9.png': path.resolve(__dirname, './src/assets/4e94542666132dbcb0ad88c6a1fa77857c6435c9.png'),
      'figma:asset/32f9c29c68f7ed10b9efd8ff6ac4135b7a2a4290.png': path.resolve(__dirname, './src/assets/32f9c29c68f7ed10b9efd8ff6ac4135b7a2a4290.png'),
      'figma:asset/10a3b698cc11b04c569092c39ce52acabd7f851f.png': path.resolve(__dirname, './src/assets/10a3b698cc11b04c569092c39ce52acabd7f851f.png'),
      'figma:asset/0da3094bdfb779c6e044ac8ae51d7afc3151da28.png': path.resolve(__dirname, './src/assets/0da3094bdfb779c6e044ac8ae51d7afc3151da28.png'),
      'embla-carousel-react@8.6.0': 'embla-carousel-react',
      'cmdk@1.1.1': 'cmdk',
      'class-variance-authority@0.7.1': 'class-variance-authority',
      '@radix-ui/react-toggle@1.1.2': '@radix-ui/react-toggle',
      '@radix-ui/react-toggle-group@1.1.2': '@radix-ui/react-toggle-group',
      '@radix-ui/react-tabs@1.1.3': '@radix-ui/react-tabs',
      '@radix-ui/react-switch@1.1.3': '@radix-ui/react-switch',
      '@radix-ui/react-slot@1.1.2': '@radix-ui/react-slot',
      '@radix-ui/react-slider@1.2.3': '@radix-ui/react-slider',
      '@radix-ui/react-separator@1.1.2': '@radix-ui/react-separator',
      '@radix-ui/react-select@2.1.6': '@radix-ui/react-select',
      '@radix-ui/react-scroll-area@1.2.3': '@radix-ui/react-scroll-area',
      '@radix-ui/react-radio-group@1.2.3': '@radix-ui/react-radio-group',
      '@radix-ui/react-popover@1.1.6': '@radix-ui/react-popover',
      '@radix-ui/react-navigation-menu@1.2.5': '@radix-ui/react-navigation-menu',
      '@radix-ui/react-menubar@1.1.6': '@radix-ui/react-menubar',
      '@radix-ui/react-label@2.1.2': '@radix-ui/react-label',
      '@radix-ui/react-hover-card@1.1.6': '@radix-ui/react-hover-card',
      '@radix-ui/react-dropdown-menu@2.1.6': '@radix-ui/react-dropdown-menu',
      '@radix-ui/react-dialog@1.1.6': '@radix-ui/react-dialog',
      '@radix-ui/react-context-menu@2.2.6': '@radix-ui/react-context-menu',
      '@radix-ui/react-collapsible@1.1.3': '@radix-ui/react-collapsible',
      '@radix-ui/react-checkbox@1.1.4': '@radix-ui/react-checkbox',
      '@radix-ui/react-avatar@1.1.3': '@radix-ui/react-avatar',
      '@radix-ui/react-aspect-ratio@1.1.2': '@radix-ui/react-aspect-ratio',
      '@radix-ui/react-alert-dialog@1.1.6': '@radix-ui/react-alert-dialog',
      '@radix-ui/react-accordion@1.2.3': '@radix-ui/react-accordion',
      '@jsr/supabase__supabase-js@2.49.8': '@jsr/supabase__supabase-js',
      '@jsr/supabase__supabase-js@2': '@jsr/supabase__supabase-js',
      '@': path.resolve(__dirname, './src'),
    },
  },
  worker: {
    // turn-detector.worker.ts code-splits shared chunks — iife can't, es can.
    format: 'es',
  },
  build: {
    target: 'esnext',
    outDir: 'build',
    // 'hidden' = emit .map files but DON'T add sourceMappingURL=... comment to
    // public JS. Users can't deobfuscate; sentry-cli + sentryVitePlugin still
    // upload + delete the maps so the build dir stays clean afterwards.
    sourcemap: process.env.SENTRY_AUTH_TOKEN ? 'hidden' : false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          // Vendor chunk policy
          if (id.includes('node_modules')) {
            if (id.includes('/lucide-react/')) return 'vendor-icons';
            if (id.includes('/date-fns/')) return 'vendor-date';
            if (id.includes('/@supabase/supabase-js/')) return 'vendor-supabase';
            if (
              id.includes('/three/') ||
              id.includes('/@react-three/fiber/') ||
              id.includes('/@react-three/drei/') ||
              id.includes('/@react-three/postprocessing/')
            ) {
              return 'vendor-three';
            }
            if (id.includes('/gsap/')) return 'vendor-gsap';
            if (id.includes('/@xyflow/react/') || id.includes('/@dagrejs/dagre/')) {
              return 'vendor-flow';
            }
          }

          // Feature chunk policy for heavy product surfaces
          if (id.includes('/src/components/projects/WorkstreamFlowCanvas')) return 'feature-workstream-canvas';
          if (id.includes('/src/components/projects/WorkstreamFlowNode')) return 'feature-workstream-node';
          if (id.includes('/src/components/projects/WorkstreamFlowToolbar')) return 'feature-workstream-toolbar';
          if (id.includes('/src/components/projects/ProjectsOperatingSystem')) return 'feature-projects-core';
          if (id.includes('/src/contracts/projections/') || id.includes('/src/contracts/runtime/')) {
            return 'feature-contract-runtime';
          }
          if (id.includes('/src/components/team/TaskTemplateLibrary')) return 'feature-task-template-library';
          if (id.includes('/src/components/team/TaskTimelineView')) return 'feature-task-timeline';
          if (id.includes('/src/components/team/AutomationRulesPanel')) return 'feature-task-automation';
          if (id.includes('/src/components/team/RecurringTaskManager')) return 'feature-task-recurring';
          if (
            id.includes('/src/components/goals/GoalAnalyticsTab') ||
            id.includes('/src/components/goals/GoalTimelineView') ||
            id.includes('/src/components/goals/GoalTemplateLibrary')
          ) {
            return 'feature-goals-advanced';
          }
          return undefined;
        },
      },
    },
    chunkSizeWarningLimit: 650,
    minify: 'terser',
    terserOptions: {
      compress: {
        drop_console: true,
        drop_debugger: true,
      },
    },
  },
  server: {
    host: '127.0.0.1',
    port: process.env.PORT ? parseInt(process.env.PORT) : 5173,
    strictPort: true,
    // vite.config.ts statically imports the whole src/lib cortex tree, so
    // every backend edit is a config-dependency change → full server
    // restart. With HMR enabled each restart force-reloads every open
    // page (the "constant resetting" bug). Disabling the HMR websocket
    // keeps the server restart but leaves the page alive — in-flight
    // POSTs retry through the brief restart window instead of dying.
    hmr: false,
    watch: {
      // Runtime state written constantly by the cortex loops — never
      // relevant to module graphs, pure watcher churn.
      ignored: [
        '**/.cache/**',
        '**/.cortex/**',
        '**/build/**',
        '**/morning-briefing.md',
        '**/*.jsonl',
        '**/public/sandbox/**',
        '**/*.eval',
      ],
    },
    // Always-on Oracle deploy: edge token set ⇒ served via Cloudflare tunnel,
    // so allow trycloudflare hosts (vite 6 DNS-rebinding guard) and don't
    // try to pop a browser on the headless VM.
    allowedHosts: ['.trycloudflare.com', '.tailc088d4.ts.net', 'cortex-oracle.tailc088d4.ts.net'],
    ...(process.env.CORTEX_EDGE_TOKEN
      ? { open: false }
      : { open: true }),
    // Local Cortana companion bridge — same-origin so browser audio works without CORS host mismatch
    proxy: {
      '/api/cortana': {
        target: process.env.CORTANA_BRIDGE_URL || 'http://127.0.0.1:5212',
        changeOrigin: true,
        configure: (proxy) => {
          proxy.on('proxyReq', (proxyReq) => {
            if (!proxyReq.getHeader('x-cortana-token')) {
              proxyReq.setHeader(
                'X-Cortana-Token',
                process.env.CORTANA_BRIDGE_TOKEN ||
                process.env.VITE_CORTANA_BRIDGE_TOKEN ||
                'cortana-local-dev',
              );
            }
          });
        },
      },
    },
  },
});
