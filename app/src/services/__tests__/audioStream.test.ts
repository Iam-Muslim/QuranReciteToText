import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  deriveTimingEnvelopePeaks,
  isRemoteAudioUrl,
  planAudioLoad,
  probeRemoteAudioDuration,
} from '../audioStream';

class FakeAudio {
  duration = 0;
  preload = '';
  src = '';
  private listeners = new Map<string, EventListener>();

  addEventListener(type: string, listener: EventListener): void {
    this.listeners.set(type, listener);
  }

  removeEventListener(type: string, listener: EventListener): void {
    if (this.listeners.get(type) === listener) this.listeners.delete(type);
  }

  removeAttribute(): void {
    this.src = '';
  }

  load(): void {}

  emit(type: string): void {
    this.listeners.get(type)?.({} as Event);
  }
}

function installFakeAudio(): () => FakeAudio {
  let instance: FakeAudio | null = null;
  vi.stubGlobal('Audio', class extends FakeAudio {
    constructor() {
      super();
      instance = this;
    }
  });
  return () => {
    if (!instance) throw new Error('FakeAudio was not constructed');
    return instance;
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('audio load policy', () => {
  it('detects remote urls without treating native paths, asset URLs, or blobs as remote', () => {
    expect(isRemoteAudioUrl('https://huggingface.co/a.mp3')).toBe(true);
    expect(isRemoteAudioUrl('HTTP://example.test/a.mp3')).toBe(true);
    expect(isRemoteAudioUrl('asset://localhost/a.mp3')).toBe(false);
    expect(isRemoteAudioUrl('http://asset.localhost/C%3A%5Caudio%5Ca.mp3')).toBe(false);
    expect(isRemoteAudioUrl('https://asset.localhost/C%3A%5Caudio%5Ca.mp3')).toBe(false);
    expect(isRemoteAudioUrl('blob:http://localhost/abc')).toBe(false);
    expect(isRemoteAudioUrl('C:\\audio\\a.mp3')).toBe(false);
  });

  it('always prefers native-peaks for local files even if isRemote is passed true', () => {
    expect(planAudioLoad({
      isRemote: true,
      isNativeFile: true,
      knownDuration: 640,
      hasStoredPeaks: false,
    })).toEqual({ strategy: 'native-peaks', needsDurationProbe: false });
  });

  it('uses stored peaks for a remote surah with a known duration', () => {
    const plan = planAudioLoad({
      isRemote: true,
      isNativeFile: false,
      knownDuration: 412,
      hasStoredPeaks: true,
    });
    expect(plan).toEqual({ strategy: 'stored-peaks', needsDurationProbe: false });
  });

  it('derives an envelope and probes metadata when a remote duration is unknown', () => {
    const plan = planAudioLoad({
      isRemote: true,
      isNativeFile: false,
      knownDuration: 0,
      hasStoredPeaks: true,
    });
    expect(plan).toEqual({ strategy: 'remote-envelope', needsDurationProbe: true });
  });

  it('never downloads a remote surah just because no peaks are stored', () => {
    const plan = planAudioLoad({
      isRemote: true,
      isNativeFile: false,
      knownDuration: 90,
      hasStoredPeaks: false,
    });
    expect(plan.strategy).toBe('remote-envelope');
    expect(plan.needsDurationProbe).toBe(false);
  });

  it('routes native files through the native peak extractor', () => {
    expect(planAudioLoad({
      isRemote: false,
      isNativeFile: true,
      knownDuration: 30,
      hasStoredPeaks: true,
    })).toEqual({ strategy: 'native-peaks', needsDurationProbe: false });
  });

  it('decodes local blob audio instead of probing it', () => {
    expect(planAudioLoad({
      isRemote: false,
      isNativeFile: false,
      knownDuration: 0,
      hasStoredPeaks: false,
    })).toEqual({ strategy: 'local-decode', needsDurationProbe: false });
  });
});

describe('probeRemoteAudioDuration', () => {
  it('reads metadata only and returns the duration', async () => {
    const audio = installFakeAudio();
    const pending = probeRemoteAudioDuration('https://example.test/surah.mp3');

    audio().duration = 123.456;
    audio().emit('loadedmetadata');

    await expect(pending).resolves.toBe(123.456);
    expect(audio().preload).toBe('metadata');
    expect(audio().src).toBe('');
  });

  it('returns 0 when the source errors', async () => {
    const audio = installFakeAudio();
    const pending = probeRemoteAudioDuration('https://example.test/missing.mp3');

    audio().emit('error');

    await expect(pending).resolves.toBe(0);
  });

  it('returns 0 for a non-positive duration', async () => {
    const audio = installFakeAudio();
    const pending = probeRemoteAudioDuration('https://example.test/empty.mp3');

    audio().duration = 0;
    audio().emit('loadedmetadata');

    await expect(pending).resolves.toBe(0);
  });

  it('times out without leaving a listener behind', async () => {
    vi.useFakeTimers();
    const audio = installFakeAudio();
    const pending = probeRemoteAudioDuration('https://example.test/slow.mp3', 5000);

    await vi.advanceTimersByTimeAsync(5000);

    await expect(pending).resolves.toBe(0);
    expect(audio().src).toBe('');
  });
});

describe('deriveTimingEnvelopePeaks', () => {
  it('builds speech activity envelope from word timings without fetching audio', () => {
    const peaks = deriveTimingEnvelopePeaks({
      ayahs: [{
        segments: [{
          words: [
            { start: 1.0, end: 2.0 },
            { start: 5.0, end: 6.5 },
          ],
        }],
      }],
    }, 10);

    expect(peaks).not.toBeNull();
    expect(peaks!.length).toBeGreaterThanOrEqual(80);
    expect(Math.max(...peaks!)).toBeGreaterThan(0.5);
    expect(Math.min(...peaks!)).toBe(0);
  });

  it('returns null when no word timings exist', () => {
    expect(deriveTimingEnvelopePeaks({ ayahs: [] }, 10)).toBeNull();
  });
});
