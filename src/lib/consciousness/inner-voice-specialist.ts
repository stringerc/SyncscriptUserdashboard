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

  /** The volitional accumulator — the urge itself, with memory. */
  private accumulator = 0;
  /** Outcome-modulated gain: learns whether speaking is worth wanting. */
  private gain = 1.0;
  private impulseReasons: string[] = [];
  private pendingAuthorization: SpeechAuthorization | null = null;
  private refractoryUntil = 0;
  private lastBidAt = 0;

  /** Accumulator must reach this to contest the floor. */
  private static readonly THRESHOLD = 0.6;
  /** Urge dissipation per cycle (~30s) — unfed pressure fades. */
  private static readonly LEAK = 0.02;
  /** Stochastic term — spontaneous volition is not deterministic. */
  private static readonly NOISE = 0.04;
  /** After selection, bids pause — speech can't fire every cycle. */
  private static readonly AUTHORIZATION_COOLDOWN_MS = 50 * 60 * 1000;
  private static readonly MIN_BID_INTERVAL_MS = 60 * 1000;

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
    const equilibrium = Math.min(1, pressure * this.gain * 2.4);
    const noise = (Math.random() - 0.5) * InnerVoiceSpecialist.NOISE;
    this.accumulator = Math.max(0, Math.min(1,
      this.accumulator + (equilibrium - this.accumulator) * 0.08 + noise - InnerVoiceSpecialist.LEAK
    ));
    this.impulseReasons = reasons;
  }

  /** Current urge level for diagnostics — the "how much does she want to
   *  speak" readout, accumulator not formula. */
  getImpulse(): { score: number; reasons: string[]; gain: number } {
    return { score: this.accumulator, reasons: [...this.impulseReasons], gain: this.gain };
  }

  /**
   * Outcome feedback: the server reports whether a granted floor produced
   * words. Speaking successfully strengthens the urge's gain; a wasted
   * authorization weakens it — the volition system learns.
   */
  noteSpeechOutcome(spoke: boolean): void {
    this.gain = Math.max(0.6, Math.min(1.8, this.gain * (spoke ? 1.04 : 0.94)));
  }

  submitBid(): WorkspaceBid | null {
    const now = Date.now();
    if (now < this.refractoryUntil) return null;
    if (this.accumulator < InnerVoiceSpecialist.THRESHOLD) return null;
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
    this.refractoryUntil = Date.now() + InnerVoiceSpecialist.AUTHORIZATION_COOLDOWN_MS;
    this.accumulator *= 0.35;
    this.impulseReasons = [];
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
