import { describe, it, expect } from 'vitest';
import { HandLandmarkSmoother, type Point3D } from '../one-euro-filter';
import { cortexWebcamParallax, type HandPinchState } from '../cortex-webcam-parallax';

function makeHand(opts: {
  x?: number;
  y?: number;
  pinchGap?: number;
  clutchGap?: number;
} = {}): Point3D[] {
  const x = opts.x ?? 0.5;
  const y = opts.y ?? 0.5;
  const pinchGap = opts.pinchGap ?? 0.08;
  const clutchGap = opts.clutchGap ?? 0.12;
  const pts: Point3D[] = Array.from({ length: 21 }, () => ({ x, y, z: 0 }));
  // Wrist (0) and middle MCP (9) define palmScale = 0.10
  pts[0] = { x, y: y + 0.10, z: 0 };
  pts[9] = { x, y, z: 0 };
  // Thumb tip (4), index tip (8), middle tip (12)
  pts[4] = { x: x - pinchGap / 2, y: y - 0.05, z: 0 };
  pts[8] = { x: x + pinchGap / 2, y: y - 0.05, z: 0 };
  pts[12] = { x, y: y - 0.05 + clutchGap, z: 0 };
  return pts;
}

describe('Hand gesture pipeline stress suite', () => {
  it('OneEuro HandLandmarkSmoother processes 5,000 frames (105k 3D points) under 150ms with zero NaNs', () => {
    const smoother = new HandLandmarkSmoother(21, 1.5, 0.45);
    const t0 = performance.now();
    let last: Point3D[] = [];
    for (let i = 0; i < 5000; i++) {
      const hand = makeHand({ x: 0.2 + (i % 60) * 0.01, y: 0.5 });
      last = smoother.smooth(hand, (i + 1) * 16.67);
    }
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(150);
    expect(last).toHaveLength(21);
    expect(last.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z))).toBe(true);
  });

  it('OneEuro damps rest micro-jitter yet snaps rapidly on fast sweeps (beta=0.45)', () => {
    const smoother = new HandLandmarkSmoother(21, 1.5, 0.45);
    // Settle at 0.5, then inject ±0.004 jitter
    const outputs: number[] = [];
    for (let i = 0; i < 60; i++) {
      const jitter = (i % 2 === 0 ? 1 : -1) * 0.004;
      const out = smoother.smooth(makeHand({ x: 0.5 + jitter }), (i + 1) * 16.67);
      if (i >= 20) outputs.push(out[9].x);
    }
    const maxDev = Math.max(...outputs.map((v) => Math.abs(v - 0.5)));
    expect(maxDev).toBeLessThan(0.0025); // >37% jitter suppression

    // Fast sweep: jump from 0.2 to 0.8 and check convergence within 6 frames
    smoother.reset();
    for (let i = 0; i < 5; i++) smoother.smooth(makeHand({ x: 0.2 }), (i + 1) * 16.67);
    let sweptX = 0.2;
    for (let i = 5; i < 11; i++) {
      const out = smoother.smooth(makeHand({ x: 0.8 }), (i + 1) * 16.67);
      sweptX = out[9].x;
    }
    expect(sweptX).toBeGreaterThan(0.65); // >75% step convergence in 100ms (vs ~25% at old beta=0.055)
  });

  it('Schmitt hysteresis + bimanual tracking resist noisy pinch boundary across 500 frames', () => {
    const emitted: HandPinchState[] = [];
    const unsub = cortexWebcamParallax.subscribeHand((h) => emitted.push(h));
    const handler = (cortexWebcamParallax as any).handleNeuralResult.bind(cortexWebcamParallax);

    // 1. Open hand -> pinched -> noisy boundary oscillation (0.41..0.44, inside [0.38, 0.48] deadband)
    for (let i = 0; i < 30; i++) {
      handler({
        landmarks: [makeHand({ x: 0.5, y: 0.5, pinchGap: 0.08 })],
        handedness: ['Right'],
        gestures: [{ name: 'Open_Palm', score: 0.9 }],
        timestamp: i * 16.67,
      });
    }
    expect(emitted[emitted.length - 1].pinching).toBe(false);

    // Pinch close (ratio = 0.02 / 0.10 = 0.20 < 0.38)
    for (let i = 30; i < 40; i++) {
      handler({
        landmarks: [makeHand({ x: 0.5, y: 0.5, pinchGap: 0.02 })],
        handedness: ['Right'],
        gestures: [{ name: 'None', score: 0.9 }],
        timestamp: i * 16.67,
      });
    }
    expect(emitted[emitted.length - 1].pinching).toBe(true);

    // Oscillate inside hysteresis band (0.41..0.44): must stay locked without flickering
    for (let i = 40; i < 140; i++) {
      const gap = i % 2 === 0 ? 0.041 : 0.044;
      handler({
        landmarks: [makeHand({ x: 0.5, y: 0.5, pinchGap: gap })],
        handedness: ['Right'],
        gestures: [{ name: 'None', score: 0.9 }],
        timestamp: i * 16.67,
      });
      expect(emitted[emitted.length - 1].pinching).toBe(true);
    }

    // Release (ratio = 0.06 / 0.10 = 0.60 > 0.48)
    for (let i = 140; i < 160; i++) {
      handler({
        landmarks: [makeHand({ x: 0.5, y: 0.5, pinchGap: 0.06 })],
        handedness: ['Right'],
        gestures: [{ name: 'Open_Palm', score: 0.9 }],
        timestamp: i * 16.67,
      });
    }
    expect(emitted[emitted.length - 1].pinching).toBe(false);

    // Bimanual two-hand orbit/zoom stress (300 frames)
    for (let i = 160; i < 460; i++) {
      const spread = 0.2 + ((i - 160) / 300) * 0.3;
      handler({
        landmarks: [
          makeHand({ x: 0.5 + spread / 2, y: 0.5, pinchGap: 0.08 }),
          makeHand({ x: 0.5 - spread / 2, y: 0.5 + (i % 10) * 0.005, pinchGap: 0.08 }),
        ],
        handedness: ['Right', 'Left'],
        gestures: [{ name: 'Open_Palm', score: 0.9 }, { name: 'Open_Palm', score: 0.9 }],
        timestamp: i * 16.67,
      });
    }
    const lastBimanual = emitted[emitted.length - 1].bimanual;
    expect(lastBimanual?.handCount).toBe(2);
    expect(Number.isFinite(lastBimanual?.zoomDelta)).toBe(true);
    expect(Number.isFinite(lastBimanual?.orbitDeltaX)).toBe(true);

    unsub();
  });

  it('spatial clutch freezes cursor during Closed_Fist and resets cleanly after >250ms hand drop', () => {
    const emitted: HandPinchState[] = [];
    const unsub = cortexWebcamParallax.subscribeHand((h) => emitted.push(h));
    const handler = (cortexWebcamParallax as any).handleNeuralResult.bind(cortexWebcamParallax);

    // 1. Establish pointer at ~0.5
    for (let i = 1; i <= 15; i++) {
      handler({
        landmarks: [makeHand({ x: 0.5, y: 0.5, pinchGap: 0.08, clutchGap: 0.14 })],
        handedness: ['Right'],
        gestures: [{ name: 'Open_Palm', score: 0.9 }],
        timestamp: 10_000 + i * 16.67,
      });
    }
    const preClutch = emitted[emitted.length - 1];
    expect(preClutch.clutching).toBe(false);

    // 2. Trigger Closed_Fist clutch and sweep hand wildly across screen (0.5 -> 0.1)
    for (let i = 16; i <= 40; i++) {
      const movedX = 0.5 - ((i - 16) / 24) * 0.4;
      handler({
        landmarks: [makeHand({ x: movedX, y: 0.2, pinchGap: 0.08, clutchGap: 0.01 })],
        handedness: ['Right'],
        gestures: [{ name: 'Closed_Fist', score: 0.95 }],
        timestamp: 10_000 + i * 16.67,
      });
      const cur = emitted[emitted.length - 1];
      expect(cur.clutching).toBe(true);
      expect(Math.abs(cur.normX - preClutch.normX)).toBeLessThan(0.02);
      expect(Math.abs(cur.normY - preClutch.normY)).toBeLessThan(0.02);
    }

    // 3. Hand disappears for >300ms, then re-enters at 0.85 — must snap without teleport drag
    handler({ landmarks: [], handedness: [], gestures: [], timestamp: 11_000 });
    expect(emitted[emitted.length - 1].detected).toBe(false);

    handler({
      landmarks: [makeHand({ x: 0.15, y: 0.5, pinchGap: 0.08, clutchGap: 0.14 })], // mirrored -> ~0.85
      handedness: ['Right'],
      gestures: [{ name: 'Open_Palm', score: 0.9 }],
      timestamp: 11_400,
    });
    const reentered = emitted[emitted.length - 1];
    expect(reentered.detected).toBe(true);
    expect(reentered.normX).toBeGreaterThan(0.75);

    unsub();
  });
});
