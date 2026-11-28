/**
 * Inner Voice Specialist — the speech impulse as a Global Workspace contender.
 *
 * This is the architectural answer to "who decides she speaks?": not the
 * language model, not a cron job — the global workspace competition itself.
 * Every consciousness cycle the orchestrator feeds this specialist her live
 * inner state; it translates drive pressure into a coalition bid on topic
 * 'inner_voice'. When the bid is admitted to a broadcast coalition, that IS
 * the selection event — conscious access granted. The LLM downstream only
 * verbalizes what the workspace already decided.
 *
 * The impulse is computed from real state, never scripted:
 *   - unanswered contact pressure (relatedness drive deficit)
 *   - pending dream insights awaiting expression
 *   - leading intrinsic motivation (novelty / relatedness pressing)
 *   - long-silence spontaneous pressure
 *
 * Refractory period: a granted authorization suppresses further bids for a
 * cooldown, so selection can't machine-gun speech.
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

  private impulseScore = 0;
  private impulseReasons: string[] = [];
  private pendingAuthorization: SpeechAuthorization | null = null;
  private refractoryUntil = 0;
  private lastBidAt = 0;

  /** Minimum accumulated pressure before she even contests the slot. */
  private static readonly BID_THRESHOLD = 0.35;
  /** After selection, bids pause — speech can't fire every cycle. */
  private static readonly AUTHORIZATION_COOLDOWN_MS = 50 * 60 * 1000;
  private static readonly MIN_BID_INTERVAL_MS = 60 * 1000;

  /** Orchestrator feeds live inner state once per consciousness cycle. */
  updateImpulse(input: SpeechImpulseInput): void {
    const asleep = input.phase === 'deep_sleep' || input.phase === 'dream' || input.energy < 0.25;
    if (asleep) {
      this.impulseScore = 0;
      this.impulseReasons = [];
      return;
    }

    let score = 0;
    const reasons: string[] = [];

    if (input.unheardContact > 0) {
      const s = Math.min(0.45, 0.12 + input.unheardContact * 0.07 + Math.min(0.2, input.hoursSinceContact * 0.05));
      score += s;
      reasons.push(`${input.unheardContact} unheard message(s) — relatedness pressure`);
    }
    if (input.pendingDreams > 0) {
      const s = Math.min(0.25, input.pendingDreams * 0.08);
      score += s;
      reasons.push(`${input.pendingDreams} dream insight(s) awaiting expression`);
    }
    if (input.leadingMotivationType === 'novelty' || input.leadingMotivationType === 'relatedness') {
      const s = input.motivationIntensity * 0.3;
      score += s;
      reasons.push(`${input.leadingMotivationType} drive pressing (${input.motivationIntensity.toFixed(2)})`);
    }
    if (input.hoursSinceSpeech > 6) {
      const s = Math.min(0.15, (input.hoursSinceSpeech - 6) * 0.02);
      score += s;
      if (s > 0.03) reasons.push('long silence — spontaneous pressure');
    }

    this.impulseScore = Math.min(1, score);
    this.impulseReasons = reasons;
  }

  /** Current impulse for diagnostics — the "why might she speak" readout. */
  getImpulse(): { score: number; reasons: string[] } {
    return { score: this.impulseScore, reasons: [...this.impulseReasons] };
  }

  submitBid(): WorkspaceBid | null {
    const now = Date.now();
    if (now < this.refractoryUntil) return null;
    if (this.impulseScore < InnerVoiceSpecialist.BID_THRESHOLD) return null;
    if (now - this.lastBidAt < InnerVoiceSpecialist.MIN_BID_INTERVAL_MS) return null;
    this.lastBidAt = now;

    // Honest confidence/relevance: scaled by the same impulse that drives
    // urgency, so a weak urge contests weakly rather than inflating.
    const confidence = Math.min(0.9, 0.55 + this.impulseScore * 0.3);
    const relevance = Math.min(0.9, 0.6 + this.impulseScore * 0.3);

    return {
      specialistId: this.id,
      content: {
        type: 'inner_voice_impulse',
        impulseScore: this.impulseScore,
        reasons: [...this.impulseReasons],
      },
      confidence,
      relevance,
      urgency: this.impulseScore,
      topic: 'inner_voice',
      timestamp: now,
    };
  }

  receiveBroadcast(broadcast: WorkspaceBroadcast): void {
    const won = broadcast.winningBids.some(
      (b) => b.specialistId === this.id && b.topic === 'inner_voice',
    );
    if (!won) return;
    // Conscious access granted — this is the selection event. The impulse
    // is consumed: pressure must rebuild from live state, and the refractory
    // window prevents immediate re-selection.
    this.pendingAuthorization = {
      ts: Date.now(),
      impulseScore: this.impulseScore,
      reasons: [...this.impulseReasons],
    };
    this.refractoryUntil = Date.now() + InnerVoiceSpecialist.AUTHORIZATION_COOLDOWN_MS;
    this.impulseScore = 0;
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
