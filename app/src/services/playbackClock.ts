export interface PlaybackClockStepInput {
  actual: number;
  now: number;
  rate: number;
  isPaused: boolean;
  isBuffering: boolean;
  hasAudioFrameReady: boolean;
}

/**
 * Monotonic phase-locked playback clock for 60/120fps timeline cursor motion.
 *
 * HTMLMediaElement.currentTime updates at coarse codec/mixer intervals and can lag
 * or fluctuate while streaming/buffering chunks. Instead of feeding raw steps or
 * fixed-gain negative drift into the DOM (which causes backward cursor vibration),
 * this clock integrates frame deltas cleanly and applies a frame-rate-independent,
 * velocity-clamped phase correction toward the audio clock.
 */
export class SmoothPlaybackClock {
  private started = false;
  private lastTime = 0;
  private lastNow = 0;
  private lastObservedActual = -1;
  private lastActualProgressAt = 0;
  private awaitingAudioFlow = false;

  public reset(audioTime: number, now: number = performance.now()): void {
    const safeTime = Number.isFinite(audioTime) && audioTime > 0 ? audioTime : 0;
    this.started = true;
    this.lastTime = safeTime;
    this.lastNow = now;
    this.lastObservedActual = safeTime;
    this.lastActualProgressAt = now;
    this.awaitingAudioFlow = false;
  }

  public stop(): void {
    this.started = false;
    this.awaitingAudioFlow = false;
  }

  public step(input: PlaybackClockStepInput): number {
    const actual = Number.isFinite(input.actual) && input.actual > 0 ? input.actual : 0;
    const now = input.now;
    const rate = input.rate > 0 && Number.isFinite(input.rate) ? input.rate : 1;

    if (!this.started) {
      this.reset(actual, now);
      this.awaitingAudioFlow = !input.hasAudioFrameReady || input.isBuffering;
      return actual;
    }

    const actualMoved = Math.abs(actual - this.lastObservedActual) > 0.0005;
    if (actualMoved) {
      this.lastObservedActual = actual;
      this.lastActualProgressAt = now;
      this.awaitingAudioFlow = false;
    }

    const dt = Math.min(0.1, Math.max(0, (now - this.lastNow) / 1000));
    this.lastNow = now;

    // Large seek / external jump (> 350ms): snap immediately instead of slewing.
    if (Math.abs(actual - this.lastTime) > 0.35) {
      this.lastTime = actual;
      this.lastObservedActual = actual;
      this.lastActualProgressAt = now;
      this.awaitingAudioFlow = false;
      return actual;
    }

    // Hold before the very first frame arrives on an unbuffered start, or during real stalls.
    const stalled =
      input.isPaused
      || (this.awaitingAudioFlow && !actualMoved)
      || (input.isBuffering && now - this.lastActualProgressAt > 120)
      || (now - this.lastActualProgressAt > 250);

    if (stalled) {
      return this.lastTime;
    }

    if (dt <= 0) {
      return this.lastTime;
    }

    const baseAdvance = dt * rate;
    const idealNext = this.lastTime + baseAdvance;
    const error = actual - idealNext;

    // Rate-clamped proportional PLL correction:
    // Net step remains strictly positive ([0.65x, 1.60x] * dt * rate), so the
    // cursor can never reverse direction or vibrate even when audio ticks are stepped.
    const gain = Math.min(0.25, dt * 3.0);
    const correction = Math.max(-0.35 * baseAdvance, Math.min(0.60 * baseAdvance, error * gain));
    const next = Math.max(0, idealNext + correction);

    this.lastTime = next;
    return next;
  }
}
