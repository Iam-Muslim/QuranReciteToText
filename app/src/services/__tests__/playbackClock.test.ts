import { describe, expect, it } from 'vitest';
import { SmoothPlaybackClock } from '../playbackClock';

describe('SmoothPlaybackClock', () => {
  it('stays strictly monotonic even when audio.currentTime updates in coarse 60ms steps', () => {
    const clock = new SmoothPlaybackClock();
    clock.reset(0, 1000);

    let prev = 0;
    // Simulate 120Hz (8.33ms) display frames with audio clock stepping only every ~50ms
    for (let frame = 1; frame <= 240; frame++) {
      const now = 1000 + frame * (1000 / 120);
      const elapsedSec = (now - 1000) / 1000;
      const coarseActual = Math.floor(elapsedSec / 0.05) * 0.05;

      const t = clock.step({
        actual: coarseActual,
        now,
        rate: 1,
        isPaused: false,
        isBuffering: false,
        hasAudioFrameReady: true,
      });

      expect(t).toBeGreaterThanOrEqual(prev);
      expect(Math.abs(t - elapsedSec)).toBeLessThan(0.08);
      prev = t;
    }
  });

  it('continues smoothing once audio flows even if readyState remains below 3 during streaming warmup', () => {
    const clock = new SmoothPlaybackClock();
    // Initial start with readyState < 3 waits until first frame arrives
    let t = clock.step({
      actual: 0,
      now: 1000,
      rate: 1,
      isPaused: false,
      isBuffering: false,
      hasAudioFrameReady: false,
    });
    expect(t).toBe(0);

    t = clock.step({
      actual: 0,
      now: 1016,
      rate: 1,
      isPaused: false,
      isBuffering: false,
      hasAudioFrameReady: false,
    });
    expect(t).toBe(0);

    // First real audio tick arrives, while readyState is still < 3 (progressive download)
    t = clock.step({
      actual: 0.02,
      now: 1032,
      rate: 1,
      isPaused: false,
      isBuffering: false,
      hasAudioFrameReady: false,
    });
    expect(t).toBeGreaterThan(0);
    expect(t).toBeLessThanOrEqual(0.03);

    // Next frame: audio clock still reports 0.02, cursor must keep advancing smoothly rather than stalling on raw actual
    const t2 = clock.step({
      actual: 0.02,
      now: 1048,
      rate: 1,
      isPaused: false,
      isBuffering: false,
      hasAudioFrameReady: false,
    });
    expect(t2).toBeGreaterThan(t);
  });

  it('holds steady on stall (>250ms without progress) and snaps on explicit seeks (>0.35s)', () => {
    const clock = new SmoothPlaybackClock();
    clock.reset(10, 2000);

    const advancing = clock.step({
      actual: 10.02,
      now: 2020,
      rate: 1,
      isPaused: false,
      isBuffering: false,
      hasAudioFrameReady: true,
    });
    expect(advancing).toBeGreaterThan(10);

    const frozen = clock.step({
      actual: 10.02,
      now: 2300,
      rate: 1,
      isPaused: false,
      isBuffering: false,
      hasAudioFrameReady: true,
    });
    expect(frozen).toBe(advancing);

    const jumped = clock.step({
      actual: 45.5,
      now: 2320,
      rate: 1,
      isPaused: false,
      isBuffering: false,
      hasAudioFrameReady: true,
    });
    expect(jumped).toBe(45.5);
  });
});
