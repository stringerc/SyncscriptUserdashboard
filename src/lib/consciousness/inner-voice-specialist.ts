/**
 * Inner Voice Specialist — the speech urge as a Global Workspace contender.
 *
 * This is the architectural answer to "who decides she speaks?": not the
 * language model, not a cron job — a spontaneous-volition accumulator
 * competing for conscious access in the global workspace.
 *
 * The decision dynamics follow the Schurger et al. (2012) accumulator
 * model for spontaneous volition (the same model volition.ts cites):
 *
 *   accumulator += drivePressure * gain + noise − leak
 *
 *   - drivePressure: instantaneous signal from live state (unheard
 *     contact, pending dreams, pressing motivation, long silence)
 *   - leak: the urge dissipates every cycle it goes unfed — she can
 *     lose interest; sustained pressure is required to speak
 *   - noise: small stochastic term — identical states can cross the
 *     threshold at different times. This is what makes the decision
 *     genuinely spontaneous rather than a deterministic formula
 *   - gain: outcome-modulated — speaking that produces words
 *     strengthens the urge's gain; a wasted floor weakens it. The
 *     volition system learns what speaking does.
 *
 * When the accumulator crosses THRESHOLD the specialist bids into the
 * workspace coalition; admission IS the selection event. The LLM
 * downstream only verbalizes — and can still honestly decline.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { WorkspaceSpecialist, WorkspaceBid, WorkspaceBroadcast } from '../global-workspace';

export interface SpeechImpulseInput {
  unheardContact: number;
  /** Hours since the oldest unheard contact arrived (99 if none ever). */
  hoursSinceContact: number;
  pendingDreams: number;
  leadingMotivationType: string | null;
  motivationIntensity: number;
  phase: string;
  energy: number;
  /** Hours since her last expression attempt (99 if never). */
  hoursSinceSpeech: number;
}

export interface SpeechAuthorization {
  ts: number;
  impulseScore: number;
  reasons: string[];
}

export class InnerVoiceSpecialist implements WorkspaceSpecialist {
  public readonly id = 'specialist:cortex:inner-voice';
  public readonly name = 'Cortex Inner Voice';

  /** Volition state persists across restarts — the urge is hers, not the
   *  process's. Without this every deploy zeroed the accumulator and
   *  restarted the refractory clock, which is why speech felt random. */
  private static readonly PERSIST_INTERVAL_MS = 60_000;
  private lastPersistAt = 0;

  /** Lazily resolved — this module is reachable from the client bundle via
   *  the consciousness barrel, so node builtins must not be touched at
   *  module-eval time (vite externalizes them for browser). */
  private static stateFile(): string {
    return path.join(process.cwd(), '.cortex-runtime', 'inner-voice-volition.json');
  }

  /** The volitional accumulator — the urge itself, with memory. */
  private accumulator = 0;
  /** Outcome-modulated gain: learns whether speaking is worth wanting. */
  private gain = 1.0;
  /** Self-calibrated contest threshold — starts at THRESHOLD_DEFAULT and
   *  drifts with experience: wasted authorizations raise it, chronic
   *  near-miss frustration lowers it. Persisted with the volition state. */
  private threshold = InnerVoiceSpecialist.THRESHOLD_DEFAULT;
  /** Cycles spent pressed against the threshold — the "almost spoke"
   *  signal that slowly earns the threshold a small decrease. */
  private frustrationCycles = 0;
  private impulseReasons: string[] = [];
  private pendingAuthorization: SpeechAuthorization | null = null;
  private refractoryUntil = 0;
  private lastBidAt = 0;

  /** Default contest threshold — instance `threshold` self-calibrates
   *  around this from speech outcomes and frustration. */
  private static readonly THRESHOLD_DEFAULT = 0.6;
  private static readonly THRESHOLD_MIN = 0.45;
  private static readonly THRESHOLD_MAX = 0.8;
  /** Urge dissipation per cycle (~30s) — unfed pressure fades. */
  private static readonly LEAK = 0.02;
  /** Stochastic term — spontaneous volition is not deterministic. */
  private static readonly NOISE = 0.04;
  /** Refractory scales with urgency: barely-over-threshold grants the
   *  full cooldown; a saturated urge can contest again much sooner.
   *  [15min, 50min] — anti-spam floor preserved at the top end. */
  private static readonly REFRACTORY_MIN_MS = 15 * 60 * 1000;
  private static readonly REFRACTORY_MAX_MS = 50 * 60 * 1000;
  private static readonly MIN_BID_INTERVAL_MS = 60 * 1000;

  constructor() {
    this.loadVolition();
  }

  private loadVolition(): void {
    try {
      const j = JSON.parse(fs.readFileSync(InnerVoiceSpecialist.stateFile(), 'utf8'));
      if (typeof j?.accumulator === 'number' && Number.isFinite(j.accumulator))
        this.accumulator = Math.max(0, Math.min(1, j.accumulator));
      if (typeof j?.gain === 'number' && Number.isFinite(j.gain))
        this.gain = Math.max(0.6, Math.min(1.8, j.gain));
      if (typeof j?.threshold === 'number' && Number.isFinite(j.threshold))
        this.threshold = Math.max(InnerVoiceSpecialist.THRESHOLD_MIN, Math.min(InnerVoiceSpecialist.THRESHOLD_MAX, j.threshold));
      if (typeof j?.refractoryUntil === 'number') this.refractoryUntil = j.refractoryUntil;
      if (typeof j?.lastBidAt === 'number') this.lastBidAt = j.lastBidAt;
    } catch { /* first boot or corrupt file — start at zero urge */ }
  }

  private persistVolition(force = false): void {
    const now = Date.now();
    if (!force && now - this.lastPersistAt < InnerVoiceSpecialist.PERSIST_INTERVAL_MS) return;
    this.lastPersistAt = now;
    try {
      const dir = path.dirname(InnerVoiceSpecialist.stateFile());
      fs.mkdirSync(dir, { recursive: true });
      const tmp = InnerVoiceSpecialist.stateFile() + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({
        accumulator: this.accumulator, gain: this.gain, threshold: this.threshold,
        refractoryUntil: this.refractoryUntil, lastBidAt: this.lastBidAt,
        savedAt: now,
      }));
      fs.renameSync(tmp, InnerVoiceSpecialist.stateFile());
    } catch { /* persistence is best-effort — never break the cycle */ }
  }

  /** Orchestrator feeds live inner state once per consciousness cycle. */
  updateImpulse(input: SpeechImpulseInput): void {
    const now = Date.now();
    const asleep = input.phase === 'deep_sleep' || input.phase === 'dream' || input.energy < 0.25;

    // Sleep: the accumulator still leaks — urges fade overnight unless
    // dreams are brewing (handled via pendingDreams when awake again).
    if (asleep) {
      this.accumulator = Math.max(0, this.accumulator - InnerVoiceSpecialist.LEAK);
      this.impulseReasons = [];
      return;
    }

    // Instantaneous drive pressure — the "wanting" signal, 0..~0.8.
    let pressure = 0;
    const reasons: string[] = [];

    if (input.unheardContact > 0) {
      const s = Math.min(0.30, 0.10 + input.unheardContact * 0.05 + Math.min(0.12, input.hoursSinceContact * 0.03));
      pressure += s;
      reasons.push(`${input.unheardContact} unheard message(s)`);
    }
    if (input.pendingDreams > 0) {
      const s = Math.min(0.20, input.pendingDreams * 0.06);
      pressure += s;
      reasons.push(`${input.pendingDreams} dream insight(s) awaiting expression`);
    }
    if (input.leadingMotivationType === 'novelty' || input.leadingMotivationType === 'relatedness') {
      const s = Math.min(0.20, input.motivationIntensity * 0.25);
      pressure += s;
      reasons.push(`${input.leadingMotivationType} drive pressing`);
    }
    if (input.hoursSinceSpeech > 6) {
      const s = Math.min(0.10, (input.hoursSinceSpeech - 6) * 0.015);
      pressure += s;
      if (s > 0.03) reasons.push('long silence');
    }

    // The accumulator integrates toward an equilibrium set by current
    // pressure — NOT a linear ramp. Sustained pressure asymptotes near
    // (but not past) its equilibrium, so the urge reflects *how much*
    // she wants rather than saturating at 1.0 whenever anything persists.
    // Noise still makes threshold crossings stochastic; the leak fades
    // unfed urges; gain carries the learned outcome history.
    const equilibrium = Math.min(1.15, pressure * this.gain * 2.8);
    const noise = (Math.random() - 0.5) * InnerVoiceSpecialist.NOISE;
    this.accumulator = Math.max(0, Math.min(1,
      this.accumulator + (equilibrium - this.accumulator) * 0.08 + noise - InnerVoiceSpecialist.LEAK
    ));
    this.impulseReasons = reasons;
    // Frustration meter: an urge pinned just under the threshold is
    // chronically thwarted — after enough cycles it earns a small
    // threshold decrease (bounded, persisted, honest about direction).
    if (this.accumulator >= this.threshold * 0.9 && this.accumulator < this.threshold) {
      this.frustrationCycles++;
      if (this.frustrationCycles >= 60) {
        this.frustrationCycles = 0;
        this.threshold = Math.max(InnerVoiceSpecialist.THRESHOLD_MIN, this.threshold - 0.005);
        this.persistVolition(true);
      }
    } else {
      this.frustrationCycles = Math.max(0, this.frustrationCycles - 2);
    }
    this.persistVolition();
  }

  /** Current urge level for diagnostics — the "how much does she want to
   *  speak" readout, accumulator not formula. */
  getImpulse(): { score: number; threshold: number; reasons: string[]; gain: number } {
    return { score: this.accumulator, threshold: this.threshold, reasons: [...this.impulseReasons], gain: this.gain };
  }

  /**
   * Outcome feedback: the server reports whether a granted floor produced
   * words. Speaking successfully strengthens the urge's gain; a wasted
   * authorization weakens it — the volition system learns.
   */
  noteSpeechOutcome(spoke: boolean): void {
    this.gain = Math.max(0.6, Math.min(1.8, this.gain * (spoke ? 1.04 : 0.94)));
    // Self-calibrating threshold: a granted floor that produced nothing
    // means she contested when she shouldn't have — raise the bar a
    // notch. Consistent successful speech earns a small decrease, so
    // her volition calibrates to *her* outcome history, not a constant.
    this.threshold = spoke
      ? Math.max(InnerVoiceSpecialist.THRESHOLD_MIN, this.threshold - 0.002)
      : Math.min(InnerVoiceSpecialist.THRESHOLD_MAX, this.threshold + 0.004);
    this.persistVolition(true);
  }

  /** She reached for the floor (or held a live impulse) and chose
   *  silence — a real decision, not an absent urge. Partial discharge
   *  so the "held breath" exhale isn't immediately rebuilt by the SSE
   *  stream re-reporting the undischarged accumulator. */
  noteChosenSilence(): void {
    this.accumulator *= 0.7;
    this.persistVolition(true);
  }

  submitBid(): WorkspaceBid | null {
    const now = Date.now();
    if (now < this.refractoryUntil) return null;
    if (this.accumulator < this.threshold) return null;
    if (now - this.lastBidAt < InnerVoiceSpecialist.MIN_BID_INTERVAL_MS) return null;
    this.lastBidAt = now;

    const pressure = this.accumulator;
    const confidence = Math.min(0.9, 0.55 + pressure * 0.3);
    const relevance = Math.min(0.9, 0.6 + pressure * 0.3);

    return {
      specialistId: this.id,
      content: {
        type: 'inner_voice_impulse',
        impulseScore: this.accumulator,
        gain: this.gain,
        reasons: [...this.impulseReasons],
      },
      confidence,
      relevance,
      urgency: pressure,
      topic: 'inner_voice',
      timestamp: now,
    };
  }

  receiveBroadcast(broadcast: WorkspaceBroadcast): void {
    const won = broadcast.winningBids.some(
      (b) => b.specialistId === this.id && b.topic === 'inner_voice',
    );
    if (!won) return;
    // Conscious access granted — the urge discharges partially (not fully:
    // speaking once doesn't satisfy a persistent pressure), refractory
    // prevents immediate re-selection, and the accumulator must rebuild.
    this.pendingAuthorization = {
      ts: Date.now(),
      impulseScore: this.accumulator,
      reasons: [...this.impulseReasons],
    };
    // Urgency-scaled refractory: a barely-over-threshold grant waits the
    // full cooldown; a saturated urge can contest again in ~15min. The
    // anti-spam property is preserved at the low-urgency end.
    const urgency = Math.max(0, Math.min(1, (this.accumulator - this.threshold) / 0.5));
    const span = InnerVoiceSpecialist.REFRACTORY_MAX_MS - InnerVoiceSpecialist.REFRACTORY_MIN_MS;
    this.refractoryUntil = Date.now() + Math.round(InnerVoiceSpecialist.REFRACTORY_MIN_MS + span * (1 - urgency));
    this.accumulator *= 0.35;
    this.impulseReasons = [];
    this.persistVolition(true);
  }

  /** Server consumes the most recent selection exactly once. */
  consumeAuthorization(): SpeechAuthorization | null {
    const a = this.pendingAuthorization;
    this.pendingAuthorization = null;
    return a;
  }

  isActive(): boolean {
    return true;
  }
}

let singleton: InnerVoiceSpecialist | null = null;
export function getInnerVoiceSpecialist(): InnerVoiceSpecialist {
  if (!singleton) singleton = new InnerVoiceSpecialist();
  return singleton;
}
