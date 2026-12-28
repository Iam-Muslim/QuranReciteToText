import { ref, type Ref } from 'vue';
import WaveSurfer from 'wavesurfer.js';
import MinimapPlugin from 'wavesurfer.js/dist/plugins/minimap.esm.js';
import { projectStore } from '../services/projectStore';
import { drawPeakEnvelope, type WaveformChannelData } from '../components/waveform/peakEnvelope';
import { isTauriEnvironment, getAudioStreamUrl, getAudioWaveform, getDuration, resolveRemoteAudioProxyUrl } from '../services/api';
import { deriveTimingEnvelopePeaks, isRemoteAudioUrl, planAudioLoad, probeRemoteAudioDuration } from '../services/audioStream';
import { getHfToken } from '../services/cloudDataset';
import { SmoothPlaybackClock } from '../services/playbackClock';
import type { AlignedWord } from '../types/aligner';

// Stored peaks describe amplitude over time; they are not audio. They are drawn
// per pixel column by `drawPeakEnvelope`. Storing ~100 peaks/sec (capped at
// 60k) keeps projects compact while native local audio gets 200 peaks/sec.
const PEAKS_PER_SECOND = 100;
const MAX_STORED_PEAKS = 60000;
/** Any stored peaks array sparser than this (e.g. legacy 2400-bucket blobs) is refreshed. */
const MIN_ACCEPTABLE_PEAKS_PER_SEC = 18;
/** Estimated native peak rate when probe duration is unavailable. */
const NATIVE_PEAKS_PER_SECOND = 200;

type CachedWaveform = { peaks: number[]; duration: number };

/** Peak JSON is small; keep the last few per session instead of refetching. */
const waveformJsonCache = new Map<string, CachedWaveform>();
/** Session cache of FFmpeg-extracted native waveform peaks so switching surahs is instant. */
const nativeWaveformCache = new Map<string, CachedWaveform>();
/** Session cache of background-decoded remote waveforms so revisiting a surah is instant. */
const remoteDecodedWaveformCache = new Map<string, CachedWaveform>();
/** A long native recitation holds over a million peaks (about 10 MB). */
const MAX_NATIVE_WAVEFORMS = 8;
/** Remote waveforms are capped at 60k peaks and cost a download, so more are kept. */
const MAX_REMOTE_WAVEFORMS = 40;

/** Adds a waveform and drops the oldest ones, so a long session never fills memory. */
function rememberWaveform(cache: Map<string, CachedWaveform>, key: string, value: CachedWaveform, limit: number): void {
  cache.delete(key);
  cache.set(key, value);
  for (const oldest of cache.keys()) {
    if (cache.size <= limit) break;
    cache.delete(oldest);
  }
}
/** Cap background remote waveform decoding at 25 MB to protect bandwidth/RAM on huge recitations. */
const MAX_REMOTE_DECODE_BYTES = 25 * 1024 * 1024;

function peakCountFor(duration: number, scale = 1): number {
  if (!(duration > 0)) return MAX_STORED_PEAKS;
  return Math.max(600, Math.min(MAX_STORED_PEAKS, Math.round(duration * PEAKS_PER_SECOND * scale)));
}

/** Downsamples a high-resolution peak array to compact storage size using max-pooling per bucket. */
function downsamplePeaksForStorage(peaks: number[], duration: number): number[] {
  const target = peakCountFor(duration);
  if (peaks.length <= target) return peaks;
  const out = new Array<number>(target);
  const step = peaks.length / target;
  for (let b = 0; b < target; b++) {
    const from = Math.floor(b * step);
    const to = Math.min(peaks.length, Math.ceil((b + 1) * step));
    let m = 0;
    for (let i = from; i < to; i++) {
      const v = Math.abs(peaks[i]);
      if (v > m) m = v;
    }
    out[b] = Number(m.toFixed(4));
  }
  return out;
}

/** Minimal mono AudioBuffer; WaveSurfer's renderer only reads these fields. */
function samplesToBuffer(samples: Float32Array, sampleRate: number, duration: number): AudioBuffer {
  return {
    duration,
    length: samples.length,
    sampleRate,
    numberOfChannels: 1,
    getChannelData: () => samples,
    copyFromChannel: () => {},
    copyToChannel: () => {},
  } as unknown as AudioBuffer;
}

/**
 * Continuous curve through the peak envelope, drawn as a real waveform.
 *
 * The renderer derives each bar's height from the min and max sample in the
 * bar. Peak arrays hold absolute amplitudes, so feeding them in as-is gives
 * bars where min > 0 and every bar fills top-to-bottom: the "solid block"
 * waveform. The samples therefore oscillate around zero with the peak
 * amplitude, which is what a waveform actually looks like.
 */
function peaksToBuffer(peaks: number[], duration: number): AudioBuffer {
  // One sample per stored peak, drawn as-is. Nothing is synthesised or
  // interpolated across time: every loudness change and every silent gap in the
  // peaks appears at its real position, which is what makes the shape read as
  // audio. (The renderer takes the max absolute value of the samples covered by
  // a pixel, so amplitude alone is what matters here.)
  const samples = new Float32Array(peaks.length);
  for (let index = 0; index < peaks.length; index++) {
    const value = peaks[index];
    samples[index] = Number.isFinite(value) ? Math.abs(value) : 0;
  }
  return samplesToBuffer(samples, peaks.length / duration, duration);
}

function downsamplePeaks(channel: Float32Array, buckets: number): number[] {
  const peaks = new Array<number>(buckets).fill(0);
  const step = channel.length / buckets;
  for (let bucket = 0; bucket < buckets; bucket++) {
    const from = Math.floor(bucket * step);
    const to = Math.min(channel.length, Math.ceil((bucket + 1) * step));
    let peak = 0;
    for (let index = from; index < to; index++) {
      const value = Math.abs(channel[index]);
      if (value > peak) peak = value;
    }
    peaks[bucket] = Number(peak.toFixed(4));
  }
  return peaks;
}

/**
 * A flat peak set draws as one solid band across the whole track (measured:
 * 100% fill). Placeholders and fabricated envelopes look exactly like that, so
 * they are treated as "no peaks" and the audio itself is decoded instead.
 */
function isDegeneratePeaks(peaks: number[]): boolean {
  const stride = Math.max(1, Math.floor(peaks.length / 2000));
  let min = Infinity;
  let max = 0;
  const values = new Set<number>();
  for (let i = 0; i < peaks.length; i += stride) {
    const value = peaks[i];
    if (!Number.isFinite(value)) return true;
    if (value < min) min = value;
    if (value > max) max = value;
    if (values.size < 32) values.add(value);
  }
  if (!(max > 0)) return true;
  return values.size < 4 || max - min < max * 0.02;
}

/**
 * Picks the peaks worth drawing. Rejects flat/degenerate data as well as
 * stale ultra-coarse peak buffers (e.g. legacy 2400-bucket envelopes over long surahs)
 * that would render as wide polygon blobs instead of real audio waveforms.
 */
function choosePeaks(peaks: number[] | null | undefined, seconds = 0): number[] | null {
  if (!peaks || peaks.length < 2) return null;
  if (seconds > 30 && peaks.length / seconds < MIN_ACCEPTABLE_PEAKS_PER_SEC) {
    return null;
  }
  return isDegeneratePeaks(peaks) ? null : peaks;
}

export function usePlaybackTransport(
  waveformMount: Ref<HTMLElement | null>,
  minimapMount: Ref<HTMLElement | null>,
  segmentPlayheadLine: Ref<HTMLElement | null>,
  wordPlayheadLine: Ref<HTMLElement | null>,
  waveformPlayheadLine: Ref<HTMLElement | null>,
  ayahTrackViewport: Ref<HTMLElement | null>,
  wordTrackViewport: Ref<HTMLElement | null>,
  onLoopCheck?: (t: number) => void,
  onScrollSync?: (scrollLeft: number) => void,
  callbacks?: {
    onPlayStart?: (t: number) => void;
    onSeeked?: (t: number) => void;
    onMediaEnded?: () => void;
  },
) {
  let wavesurfer: WaveSurfer | null = null;
  let minimapPlugin: any = null;
  let currentlyLoadedAudioUrl: string | null = null;
  let playbackRafId: number | null = null;
  let lastTimecodeUpdate = 0;

  const isPlaying = ref(false);
  const currentTime = ref(0);
  const duration = ref(0);
  const zoomLevel = ref(120);
  const playbackRate = ref(1.0);
  const hasAudioLoaded = ref(false);
  const isAudioLoading = ref(false);
  const viewportClientWidth = ref(800);

  let lastDisplayTime = 0;
  let lastProgressRenderAt = 0;

  /**
   * The continuous waveform + track playhead lives in viewport space, driven by GPU
   * subpixel translate3d so the needle and translated lanes glide without stair-stepping.
   */
  function positionWaveformPlayhead(scrollOverride?: number) {
    const el = waveformPlayheadLine.value;
    if (!el) return;
    const scroll = scrollOverride !== undefined
      ? scrollOverride
      : (wavesurfer ? wavesurfer.getScroll() : 0);
    const x = lastDisplayTime * zoomLevel.value - scroll;
    el.style.transform = `translate3d(${x.toFixed(3)}px, 0, 0)`;
  }

  function updatePlayheadDirect(t: number, scrollOverride?: number) {
    lastDisplayTime = t;
    const px = t * zoomLevel.value;
    const tx = `translate3d(${px.toFixed(3)}px, 0, 0)`;
    if (segmentPlayheadLine.value) {
      segmentPlayheadLine.value.style.transform = tx;
    }
    if (wordPlayheadLine.value) {
      wordPlayheadLine.value.style.transform = tx;
    }
    positionWaveformPlayhead(scrollOverride);
  }

  // --- Smooth playback clock -------------------------------------------------
  // <audio>.currentTime updates in coarse steps (~20-50ms) and can report
  // readyState < 3 during initial progressive streaming. SmoothPlaybackClock keeps
  // rAF motion monotonic and rate-clamped so the cursor glides without vibrating.
  const playbackClock = new SmoothPlaybackClock();
  let mediaBuffering = false;

  function syncPlaybackClock(audioTime: number) {
    mediaBuffering = false;
    playbackClock.reset(audioTime, performance.now());
  }

  function advancePlaybackClock(actual: number, now: number = performance.now()): number {
    const media = wavesurfer?.getMediaElement();
    const t = playbackClock.step({
      actual,
      now,
      rate: playbackRate.value || 1,
      isPaused: media ? media.paused : false,
      isBuffering: mediaBuffering,
      hasAudioFrameReady: media ? media.readyState >= 3 : true,
    });
    if (media && Math.abs(actual - t) < 0.05 && !media.paused && media.readyState >= 3) {
      mediaBuffering = false;
    }
    return t;
  }

  // --- Playhead follow (the "eye comfort zone") -----------------------------
  // WaveSurfer's own autoScroll/autoCenter jump the viewport when the cursor
  // reaches the edge of the screen, which is exactly the jumpy behaviour we do
  // not want. We drive the scroll ourselves from the single playback clock:
  // the cursor never leaves the middle band, and once it reaches the right edge
  // of that band the timeline glides with it (one native scroll per frame).
  const FOLLOW_RIGHT = 0.58;
  /** Suppresses following briefly after the user scrolls the timeline by hand. */
  let followResumeAt = 0;

  function pauseFollow(ms = 1800) {
    followResumeAt = performance.now() + ms;
  }

  function followPlayhead(t: number) {
    if (!wavesurfer) return;
    if (performance.now() < followResumeAt) return;
    const vp = viewportClientWidth.value;
    if (vp <= 0) return;

    const px = t * zoomLevel.value;
    const scroll = wavesurfer.getScroll();
    const offset = px - scroll;
    // Pan only once the cursor reaches the right edge of the band. Panning back
    // for a cursor left of it dragged a manual click away from the spot that
    // was clicked, so the cursor always ended up parked mid-screen.
    if (offset <= vp * FOLLOW_RIGHT) return;

    // Fractional scroll: follow smoothly without a deadband jump when scroll begins.
    const target = Math.max(0, px - vp * FOLLOW_RIGHT);
    if (target <= scroll + 0.01) return;
    setTimelineScroll(target);
  }

  function syncProgressOverlay(t: number) {
    const total = duration.value;
    if (total > 0 && wavesurfer) {
      wavesurfer.getRenderer().renderProgress(t / total, true);
      (wavesurfer as unknown as { emit: (event: string, ...args: unknown[]) => void }).emit('timeupdate', t);
    }
  }

  /** Single seek path used by pointer scrub, store, media session, and range playback. */
  function seekToTime(t: number) {
    if (!wavesurfer) return;
    const target = Math.max(0, t);
    wavesurfer.setTime(target);
    syncPlaybackClock(target);
    currentTime.value = target;
    projectStore.updateCurrentTime(target, true);
    updatePlayheadDirect(target);
    syncProgressOverlay(target);
    lastProgressRenderAt = performance.now();
    callbacks?.onSeeked?.(target);
  }

  function startPlaybackClock() {
    if (playbackRafId !== null) return;
    if (wavesurfer) syncPlaybackClock(wavesurfer.getCurrentTime());
    lastProgressRenderAt = 0;
    const tick = (now: number) => {
      if (!wavesurfer || !isPlaying.value) {
        playbackRafId = null;
        return;
      }
      const actual = wavesurfer.getCurrentTime();
      const media = wavesurfer.getMediaElement();
      if (activePlaybackRange && !media?.seeking) {
        if (rangeAwaitingSeekSync) {
          if (actual <= activePlaybackRange.end || now - rangeStartedAt >= 200) {
            rangeAwaitingSeekSync = false;
          }
        }
        if (!rangeAwaitingSeekSync && actual >= activePlaybackRange.end - 0.015) {
          if (projectStore.loopMode.value === 'word') {
            rangeStartedAt = now;
            seekToTime(activePlaybackRange.start);
            playbackRafId = requestAnimationFrame(tick);
            return;
          }
          const { onComplete, end } = activePlaybackRange;
          stopTimeRange();
          wavesurfer.pause();
          seekToTime(end);
          if (onComplete) onComplete();
          return;
        }
      }
      // Hand over progress/timeupdate ticks strictly to our throttled compositor loop so
      // WaveSurfer's internal 60/120fps frameScheduler doesn't paint Shadow DOM + Minimap every frame.
      (wavesurfer as unknown as { frameScheduler?: { stop?: () => void } }).frameScheduler?.stop?.();
      const t = advancePlaybackClock(actual, now);
      lastDisplayTime = t;
      // Follow first: the playhead's screen position depends on the new scroll.
      followPlayhead(t);
      updatePlayheadDirect(t);
      // Throttle WaveSurfer's Shadow DOM clipPath progress & Minimap update (~12fps)
      // so the main compositor loop stays completely tear-free at 60-120fps.
      if (now - lastProgressRenderAt >= 80) {
        syncProgressOverlay(t);
        lastProgressRenderAt = now;
      }
      projectStore.updateCurrentTime(t);
      // Loop boundaries use the media clock so a loop never overshoots.
      if (!activePlaybackRange && onLoopCheck) onLoopCheck(actual);

      if (now - lastTimecodeUpdate >= 100) {
        currentTime.value = t;
        lastTimecodeUpdate = now;
      }

      playbackRafId = requestAnimationFrame(tick);
    };
    playbackRafId = requestAnimationFrame(tick);
  }

  function stopPlaybackClock() {
    if (playbackRafId !== null) {
      cancelAnimationFrame(playbackRafId);
      playbackRafId = null;
    }
    playbackClock.stop();
    if (wavesurfer) {
      const t = wavesurfer.getCurrentTime();
      currentTime.value = t;
      projectStore.updateCurrentTime(t, true);
      updatePlayheadDirect(t);
      syncProgressOverlay(t);
    }
  }
  let wakeLockSentinel: WakeLockSentinel | null = null;
  let wakeLockWanted = false;

  function dropWakeLock(sentinel: WakeLockSentinel) {
    sentinel.release().catch(error => console.warn('Screen wake lock could not be released:', error));
  }

  async function requestWakeLock() {
    wakeLockWanted = true;
    if (typeof navigator !== 'undefined' && 'wakeLock' in navigator) {
      try {
        const sentinel = await navigator.wakeLock.request('screen');
        // Paused before the lock arrived, or a quick play–pause–play asked twice:
        // a lock nobody holds a reference to would keep the screen on forever.
        if (!wakeLockWanted || (wakeLockSentinel && !wakeLockSentinel.released)) dropWakeLock(sentinel);
        else wakeLockSentinel = sentinel;
      } catch (error) {
        console.warn('Screen wake lock unavailable:', error);
      }
    }
  }

  function releaseWakeLock() {
    wakeLockWanted = false;
    if (wakeLockSentinel) {
      dropWakeLock(wakeLockSentinel);
      wakeLockSentinel = null;
    }
  }

  function syncMediaSessionPosition() {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
    if (!duration.value || duration.value <= 0) return;
    try {
      navigator.mediaSession.setPositionState({
        duration: Math.max(0, duration.value),
        playbackRate: playbackRate.value,
        position: Math.min(duration.value, Math.max(0, currentTime.value)),
      });
    } catch (error) {
      console.warn('Media Session position update failed:', error);
    }
  }

  function updateMediaSession() {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    const s = projectStore.activeSurah.value;
    const project = projectStore.project;
    const reciter = project?.reciter ?? project?.settings?.reciter_name ?? '';
    const surahName = s ? [s.surah_name_arabic, s.surah_name_english].filter(Boolean).join(' · ') : 'Quran Recitation';

    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: surahName,
        artist: reciter,
        album: project?.project_name ?? '',
        artwork: [
          { src: '/logo.png', sizes: '512x512', type: 'image/png' }
        ]
      });

      navigator.mediaSession.setActionHandler('play', () => { togglePlay(); });
      navigator.mediaSession.setActionHandler('pause', () => { togglePlay(); });
      navigator.mediaSession.setActionHandler('seekbackward', (details) => { skipBackward(details?.seekOffset ?? 3); });
      navigator.mediaSession.setActionHandler('seekforward', (details) => { skipForward(details?.seekOffset ?? 3); });
      navigator.mediaSession.setActionHandler('seekto', (details) => {
        if (details.seekTime !== undefined && wavesurfer) {
          seekToTime(details.seekTime);
          syncMediaSessionPosition();
        }
      });
      navigator.mediaSession.setActionHandler('previoustrack', () => { projectStore.jumpToPrevAyah(); });
      navigator.mediaSession.setActionHandler('nexttrack', () => { projectStore.jumpToNextAyah(); });
      syncMediaSessionPosition();
    } catch (error) {
      console.warn('Media Session update failed:', error);
    }
  }

  function handleThemeChanged() {
    if (!wavesurfer) return;
    const cs = getComputedStyle(document.documentElement);
    const read = (name: string, fallback: string) => cs.getPropertyValue(name).trim() || fallback;
    const next = {
      accent: read('--accent-primary', '#2e7ce4'),
      wave: read('--wave-base', '#4a4a50'),
      waveDim: read('--wave-base-dim', '#333338'),
      cursor: read('--playhead-color', '#ffffff'),
    };
    try {
      wavesurfer.setOptions({ waveColor: next.wave, progressColor: next.accent, cursorColor: next.cursor });
    } catch (error) {
      console.warn('WaveSurfer theme update failed:', error);
    }
    try {
      (minimapPlugin as unknown as { setOptions: (options: object) => void } | null)?.setOptions?.({
        waveColor: next.waveDim,
        progressColor: next.accent,
        cursorColor: next.cursor,
      });
    } catch (error) {
      console.warn('Minimap theme update failed:', error);
    }
  }

  function updateViewportDimensions() {
    const width = waveformMount.value?.clientWidth;
    if (width !== undefined && width > 0) viewportClientWidth.value = width;
  }

  /**
   * Single-source-of-truth compositor scroll controller:
   * Translates the Ayah and Word `.track-canvas` layers via GPU `translate3d`
   * in lockstep with WaveSurfer's scroll offset and the playhead needle —
   * eliminating native 3-scroller ping-pong, mobile touch-scroll lag, and
   * subpixel cursor vibration across Web, Android Web, and App.
   */
  let isSyncingScroll = false;

  function applyVisualScroll(scrollLeft: number) {
    const tx = `translate3d(${(-scrollLeft).toFixed(3)}px, 0, 0)`;

    const ayahCanvas = ayahTrackViewport.value?.firstElementChild as HTMLElement | null;
    if (ayahCanvas) ayahCanvas.style.transform = tx;

    const wordCanvas = wordTrackViewport.value?.firstElementChild as HTMLElement | null;
    if (wordCanvas) wordCanvas.style.transform = tx;

    onScrollSync?.(scrollLeft);
    positionWaveformPlayhead(scrollLeft);
  }

  function syncTrackScroll() {
    if (!wavesurfer || isSyncingScroll) return;
    isSyncingScroll = true;
    applyVisualScroll(wavesurfer.getScroll());
    isSyncingScroll = false;
  }

  function setTimelineScroll(targetScroll: number) {
    if (!wavesurfer || isSyncingScroll) return;
    isSyncingScroll = true;
    const clamped = Math.max(0, targetScroll);
    wavesurfer.setScroll(clamped);
    applyVisualScroll(wavesurfer.getScroll());
    isSyncingScroll = false;
  }

  function onTrackViewportScroll() {
    // Track viewports use overflow-x: hidden + GPU translate3d; kept for API compatibility.
  }

  // --- Zero-latency Pointer Capture waveform scrubber ----------------------
  let scrubRafId: number | null = null;
  let activeScrubTarget: HTMLElement | null = null;
  let activeScrubPointerId: number | null = null;
  let activeScrubCleanup: (() => void) | null = null;

  function cancelScrub() {
    if (scrubRafId !== null) {
      cancelAnimationFrame(scrubRafId);
      scrubRafId = null;
    }
    if (activeScrubTarget && activeScrubPointerId !== null) {
      try {
        if (activeScrubTarget.hasPointerCapture(activeScrubPointerId)) {
          activeScrubTarget.releasePointerCapture(activeScrubPointerId);
        }
      } catch {
        // ignore if already released
      }
    }
    activeScrubTarget = null;
    activeScrubPointerId = null;
    if (activeScrubCleanup) {
      const cleanup = activeScrubCleanup;
      activeScrubCleanup = null;
      cleanup();
    }
  }

  function clientXToTimelineTime(clientX: number): number {
    if (!waveformMount.value || !wavesurfer) return 0;
    const rect = waveformMount.value.getBoundingClientRect();
    const scroll = wavesurfer.getScroll();
    const total = duration.value > 0 ? duration.value : (wavesurfer.getDuration() || 0);
    const xInStage = clientX - rect.left + scroll;
    const t = Math.max(0, xInStage / zoomLevel.value);
    return total > 0 ? Math.min(total, t) : t;
  }

  function onWaveformPointerDown(e: PointerEvent) {
    if (!wavesurfer || !waveformMount.value) return;
    if (e.button !== 0 || !e.isPrimary) return;
    if (e.altKey) return; // Alt+drag is handled as timeline pan

    e.preventDefault();
    cancelScrub();
    pauseFollow(4000);

    const captureEl = (e.currentTarget as HTMLElement | null) || waveformMount.value;
    activeScrubTarget = captureEl;
    activeScrubPointerId = e.pointerId;
    try {
      captureEl.setPointerCapture(e.pointerId);
    } catch {
      // ignore on unsupported environments
    }

    let latestClientX = e.clientX;
    let latestTime = clientXToTimelineTime(latestClientX);
    let lastAudioSeekAt = 0;
    let lastAudioSeekTime = -1;

    // Immediate visual snap at pointer down (0ms latency)
    updatePlayheadDirect(latestTime);
    currentTime.value = latestTime;
    projectStore.updateCurrentTime(latestTime);

    const commitScrubFrame = () => {
      scrubRafId = null;
      if (!wavesurfer) return;
      const t = clientXToTimelineTime(latestClientX);
      latestTime = t;
      updatePlayheadDirect(t);
      currentTime.value = t;
      projectStore.updateCurrentTime(t);

      const now = performance.now();
      if (now - lastAudioSeekAt >= 90 && Math.abs(t - lastAudioSeekTime) >= 0.025) {
        wavesurfer.setTime(t);
        syncPlaybackClock(t);
        syncProgressOverlay(t);
        lastAudioSeekAt = now;
        lastAudioSeekTime = t;
      }
    };

    const onMove = (moveEvt: PointerEvent) => {
      if (moveEvt.pointerId !== e.pointerId) return;
      latestClientX = moveEvt.clientX;
      pauseFollow(4000);
      if (scrubRafId === null) {
        scrubRafId = requestAnimationFrame(commitScrubFrame);
      }
    };

    const finishScrub = (endEvt: PointerEvent) => {
      if (endEvt.pointerId !== e.pointerId) return;
      if (scrubRafId !== null) {
        cancelAnimationFrame(scrubRafId);
        scrubRafId = null;
      }
      latestTime = clientXToTimelineTime(endEvt.clientX);
      cancelScrub();
      seekToTime(latestTime);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', finishScrub);
    window.addEventListener('pointercancel', finishScrub);

    activeScrubCleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finishScrub);
      window.removeEventListener('pointercancel', finishScrub);
    };
  }

  // --- Peak-envelope waveform ----------------------------------------------
  // The drawn buffer is tracked explicitly: a peaks-only load has no decoded
  // audio to measure, so normalisation has to come from the buffer being drawn
  // (one global peak, never per canvas slice, or amplitude would jump at seams).
  let renderSourceBuffer: AudioBuffer | null = null;
  let peakScaleBuffer: AudioBuffer | null = null;
  let peakScale = 1;

  /** 1 / loudest sample, the scale WaveSurfer's `normalize` applies. */
  function peakScaleFor(buffer: AudioBuffer | null | undefined): number {
    if (!buffer) return 1;
    if (buffer === peakScaleBuffer) return peakScale;
    let loudest = 0;
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
      const samples = buffer.getChannelData(channel);
      for (let index = 0; index < samples.length; index++) {
        const value = Math.abs(samples[index]);
        if (value > loudest) loudest = value;
      }
    }
    peakScaleBuffer = buffer;
    peakScale = loudest > 0 ? 1 / loudest : 1;
    return peakScale;
  }

  function renderPeakEnvelope(data: WaveformChannelData, ctx: CanvasRenderingContext2D) {
    const buffer = renderSourceBuffer ?? wavesurfer?.getDecodedData() ?? null;
    drawPeakEnvelope(data, ctx, peakScaleFor(buffer));
  }

  function initWaveSurfer() {
    if (!waveformMount.value) return;

    const cs = getComputedStyle(document.documentElement);
    const read = (name: string, fallback: string) => cs.getPropertyValue(name).trim() || fallback;
    const tokens = {
      accent: read('--accent-primary', '#2e7ce4'),
      wave: read('--wave-base', '#4a4a50'),
      waveDim: read('--wave-base-dim', '#333338'),
      cursor: read('--playhead-color', '#ffffff'),
    };

    minimapPlugin = MinimapPlugin.create({
      container: minimapMount.value || undefined,
      height: 22,
      waveColor: tokens.waveDim,
      progressColor: tokens.accent,
      cursorColor: tokens.cursor,
    });

    wavesurfer = WaveSurfer.create({
      container: waveformMount.value,
      waveColor: tokens.wave,
      progressColor: tokens.accent,
      cursorColor: tokens.cursor,
      // The single playhead line above the waveform is driven by our smoothed
      // clock; WaveSurfer's own cursor comes from a different (coarser) clock
      // and made the cursor look doubled and vibrating.
      cursorWidth: 0,
      // Must match #waveform-mount in waveformEditor.css. A taller canvas
      // painted from the vertical centre extended past the mount and covered
      // the segment lanes underneath it.
      height: 90,
      // Stream through an <audio> element so the browser issues HTTP range
      // requests and buffers ahead. The default WebAudio backend downloads the
      // complete recitation before it can play a single word.
      backend: 'MediaElement',
      // WaveSurfer normalises against the whole buffer, not the viewport, so the
      // scale stays stable while scrolling and quiet recitations stay visible.
      normalize: true,
      // Audacity/Audition-style rendering: the min/max peak envelope filled and
      // mirrored around zero, with the RMS core inside it, instead of
      // WaveSurfer's one-point-per-sample line.
      renderFunction: renderPeakEnvelope,
      // Never stretch a short surah to the window. WaveSurfer's default
      // (fillParent) widens the timeline to the viewport whenever
      // duration * minPxPerSec is narrower than it, so the real scale became
      // viewportWidth / duration while the word lanes and the playhead still
      // used zoomLevel. A click then landed on the wrong time (and the cursor
      // sat at the middle of the screen), which is the bug being fixed: with
      // fillParent off, one second is zoomLevel pixels everywhere.
      fillParent: false,
      minPxPerSec: zoomLevel.value,
      // Follow is driven by the playback clock (see followPlayhead) so the
      // cursor stays in the comfort band instead of snapping at the edge.
      autoScroll: false,
      autoCenter: false,
      hideScrollbar: true,
      // Scrubbing & touch gestures are driven directly by Pointer Capture + rAF
      // in onWaveformPointerDown instead of WaveSurfer's 200ms debounced Shadow DOM handler.
      interact: false,
      dragToSeek: false,
      plugins: [minimapPlugin],
    });

    const mediaElement = wavesurfer.getMediaElement();
    let stallRecoveryAttemptedForSrc = '';
    if (mediaElement) {
      // Always stream with preload='auto' so Chromium/WebView2 buffers the opening chunk
      // immediately instead of suspending at HAVE_METADATA and stalling on first Play.
      mediaElement.preload = 'auto';
      mediaElement.setAttribute('playsinline', '');
      mediaElement.addEventListener('error', () => {
        if (!mediaElement.getAttribute('src') || !isPlayerOnActiveLoad()) return;
        failedLoadGen = activeLoadGeneration;
        currentlyLoadedAudioUrl = null;
        hasAudioLoaded.value = false;
      });
      mediaElement.addEventListener('loadedmetadata', () => {
        if (Number.isFinite(mediaElement.duration) && mediaElement.duration > 0) {
          duration.value = mediaElement.duration;
        }
        updateViewportDimensions();
        syncTrackScroll();
      });
      mediaElement.addEventListener('waiting', () => {
        mediaBuffering = true;
      });
      mediaElement.addEventListener('stalled', () => {
        mediaBuffering = true;
      });
      mediaElement.addEventListener('canplay', () => {
        mediaBuffering = false;
        if (wavesurfer) syncPlaybackClock(wavesurfer.getCurrentTime());
      });
      mediaElement.addEventListener('playing', () => {
        mediaBuffering = false;
        stallRecoveryAttemptedForSrc = '';
        if (wavesurfer) syncPlaybackClock(wavesurfer.getCurrentTime());
      });
    }

    const recoverIdlePlayStall = () => {
      if (!wavesurfer || !mediaElement) return;
      const src = mediaElement.currentSrc || mediaElement.src;
      if (!src || mediaElement.paused || mediaElement.ended) return;
      if (mediaElement.readyState >= 3) return;
      if (stallRecoveryAttemptedForSrc === src) return;
      stallRecoveryAttemptedForSrc = src;

      const resumeAt = wavesurfer.getCurrentTime();
      mediaElement.preload = 'auto';
      mediaElement.load();
      if (resumeAt > 0) wavesurfer.setTime(resumeAt);
      void mediaElement.play().catch(() => {});
    };

    if (import.meta.env.DEV) (window as unknown as { __ws?: WaveSurfer }).__ws = wavesurfer;

    let suppressFinishAdvance = false;

    // UI selections (Mushaf, phoneme inspector, ayah list) seek through here.
    projectStore.setPlaybackSeekHandler(seekToTime);

    wavesurfer.on('play', () => {
      suppressFinishAdvance = false;
      if (mediaElement && mediaElement.preload !== 'auto') {
        mediaElement.preload = 'auto';
      }
      if (mediaElement && mediaElement.readyState < 3) {
        mediaBuffering = true;
        // If Chromium suspended the fetch (NETWORK_IDLE while unbuffered), auto-kick
        // playback cleanly instead of leaving the user stuck until Stop + Play.
        if (mediaElement.networkState === HTMLMediaElement.NETWORK_IDLE) {
          recoverIdlePlayStall();
        }
      } else {
        mediaBuffering = false;
      }
      hasAudioLoaded.value = true;
      isPlaying.value = true;
      projectStore.isPlaying.value = true;
      callbacks?.onPlayStart?.(wavesurfer!.getCurrentTime());
      startPlaybackClock();
      updateMediaSession();
      if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
        try {
          navigator.mediaSession.playbackState = 'playing';
        } catch (error) {
          console.warn('Media Session playback state update failed:', error);
        }
      }
      syncMediaSessionPosition();
      void requestWakeLock();
    });

    wavesurfer.on('pause', () => {
      const wasRange = activePlaybackRange !== null;
      if (wasRange && mediaElement?.ended) {
        suppressFinishAdvance = true;
      }
      stopTimeRange();
      isPlaying.value = false;
      projectStore.isPlaying.value = false;
      stopPlaybackClock();
      releaseWakeLock();
      if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
        try {
          navigator.mediaSession.playbackState = 'paused';
        } catch (error) {
          console.warn('Media Session playback state update failed:', error);
        }
      }
      syncMediaSessionPosition();
    });

    wavesurfer.on('finish', () => {
      if (suppressFinishAdvance) {
        suppressFinishAdvance = false;
        return;
      }
      callbacks?.onMediaEnded?.();
    });

    wavesurfer.on('timeupdate', (t: number) => {
      // While playing, the animation clock owns the cursor and the loop check.
      if (isPlaying.value) return;
      updatePlayheadDirect(t);
      currentTime.value = t;
      projectStore.updateCurrentTime(t, true);
    });

    wavesurfer.on('seeking', (t: number) => {
      syncPlaybackClock(t);
      currentTime.value = t;
      projectStore.updateCurrentTime(t, true);
      updatePlayheadDirect(t);
      callbacks?.onSeeked?.(t);
    });

    // A click or a drag maps the pointer to a time. Show that time at once:
    // WaveSurfer debounces its own seek by 200 ms while paused, so the visible
    // cursor only moved in steps instead of sticking to the mouse.
    const showPointerTime = (t: number) => {
      if (!Number.isFinite(t)) return;
      const total = duration.value;
      const clamped = total > 0 ? Math.min(Math.max(0, t), total) : Math.max(0, t);
      updatePlayheadDirect(clamped);
    };

    wavesurfer.on('dragstart', () => {
      // Scrubbing by hand: do not let the follow band fight the mouse.
      pauseFollow(4000);
    });

    // A plain click only moves the cursor: the view stays, and following keeps
    // working, so it must not be paused here.
    wavesurfer.on('interaction', (t: number) => {
      showPointerTime(t);
    });

    wavesurfer.on('drag', (relativeX: number) => {
      pauseFollow(4000);
      const total = duration.value;
      if (total > 0) showPointerTime(relativeX * total);
    });

    wavesurfer.on('ready', () => {
      hasAudioLoaded.value = true;
      persistDecodedPeaks();
      const loadedDuration = wavesurfer?.getDuration();
      if (typeof loadedDuration === 'number' && Number.isFinite(loadedDuration)) {
        duration.value = loadedDuration;
      }
      updateViewportDimensions();
      syncTrackScroll();
      updatePlayheadDirect(currentTime.value);
    });

    wavesurfer.on('decode', (dur: number) => {
      if (dur > 0) {
        duration.value = dur;
        hasAudioLoaded.value = true;
        updateViewportDimensions();
        syncTrackScroll();
      }
    });

    wavesurfer.on('error', (err) => {
      if (!isPlayerOnActiveLoad()) return;
      console.error('WaveSurfer audio load error:', err, 'for streamUrl:', currentlyLoadedAudioUrl);
      failedLoadGen = activeLoadGeneration;
      currentlyLoadedAudioUrl = null;
      hasAudioLoaded.value = false;
    });

    wavesurfer.on('scroll', () => {
      syncTrackScroll();
    });
  }

  let inFlightLoadUrl: string | null = null;
  let inFlightLoadPromise: Promise<void> | null = null;
  let activeLoadGeneration = 0;
  let failedLoadGen = -1;
  /** Load that last gave the player a source. */
  let playerLoadGeneration = -1;
  let pendingPlayAfterLoad = false;
  let remoteDecodeController: AbortController | null = null;

  function loadIntoPlayer(streamUrl: string, peaks?: Float32Array[], seconds?: number): Promise<void> | undefined {
    playerLoadGeneration = activeLoadGeneration;
    return wavesurfer?.load(streamUrl, peaks, seconds);
  }

  /**
   * False while a newer surah is still being prepared: the player then holds the
   * previous audio, whose late error must not be blamed on the new one.
   */
  function isPlayerOnActiveLoad(): boolean {
    return playerLoadGeneration === activeLoadGeneration;
  }

  function cancelRemoteDecode() {
    if (remoteDecodeController) {
      remoteDecodeController.abort();
      remoteDecodeController = null;
    }
  }

  function validatePeaks(value: unknown): number[] {
    if (!Array.isArray(value) || value.length === 0 || value.some(peak =>
      typeof peak !== 'number' || !Number.isFinite(peak))) {
      throw new Error('Waveform peaks must be a non-empty array of finite numbers.');
    }
    return value as number[];
  }

  /** Fetches public or HF-token-authenticated assets, retrying unauthenticated if a token triggers CORS/auth failure. */
  async function fetchHfAware(url: string, init: RequestInit = {}): Promise<Response> {
    const token = getHfToken().trim();
    const isHf = /^https:\/\/([^/]+\.)?(huggingface\.co|hf\.co)\//i.test(url);
    if (!token || !isHf) return fetch(url, init);

    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${token}`);
    try {
      const response = await fetch(url, { ...init, headers });
      if (response.status !== 401 && response.status !== 403) return response;
    } catch (error) {
      if (init.signal?.aborted) throw error;
    }
    return fetch(url, init);
  }

  async function fetchRemotePeaks(waveformUrl: string): Promise<{ peaks: number[]; duration: number }> {
    const response = await fetchHfAware(waveformUrl);
    if (!response.ok) throw new Error(`Could not read waveform peaks (HTTP ${response.status}).`);
    const data: unknown = await response.json();

    if (Array.isArray(data)) return { peaks: validatePeaks(data), duration: 0 };
    if (typeof data === 'object' && data !== null) {
      const record = data as Record<string, unknown>;
      const duration = typeof record.duration === 'number' && Number.isFinite(record.duration) ? record.duration : 0;
      return { peaks: validatePeaks(record.peaks), duration };
    }
    throw new Error('Waveform peaks JSON must be an array or an object with a peaks array.');
  }

  function resolveStreamUrl(url: string, filePath?: string | null): string {
    const source = url.trim();
    if (/^(blob|data|https?):/.test(source)) return source;

    const nativePath = filePath?.trim() ?? '';
    if (nativePath.length > 0) return getAudioStreamUrl(nativePath);
    throw new Error(`Unsupported audio source: ${source}`);
  }

  /** Draw stored peaks as a continuous waveform instead of bars per peak. */
  async function renderPeaks(peaks: number[], seconds: number) {
    if (!wavesurfer || !(seconds > 0)) return;
    try {
      const buffer = peaksToBuffer(peaks, seconds);
      // A peaks-only load never decodes audio, so the renderer normalises
      // against this synthetic buffer instead of the audio element.
      renderSourceBuffer = buffer;
      await wavesurfer.getRenderer().render(buffer);
    } catch (error) {
      console.warn('Could not draw the waveform from peaks:', error);
    }
  }

  /** Loads peaks directly into WaveSurfer so decodedData, Minimap, and zoom stay in sync. */
  async function loadWithPeaks(streamUrl: string, peaks: number[], seconds: number) {
    if (!wavesurfer) return;
    const known = seconds > 0;
    const samples = new Float32Array(peaks.length);
    for (let i = 0; i < peaks.length; i++) {
      const v = peaks[i];
      samples[i] = Number.isFinite(v) ? Math.abs(v) : 0;
    }
    if (known) {
      renderSourceBuffer = samplesToBuffer(samples, peaks.length / seconds, seconds);
    } else {
      renderSourceBuffer = null;
    }
    await loadIntoPlayer(streamUrl, [samples], known ? seconds : undefined);
    const resolvedDuration = known ? seconds : wavesurfer.getDuration();
    if (!known && resolvedDuration > 0) {
      await renderPeaks(peaks, resolvedDuration);
    }
  }

  async function fetchCachedPeaks(waveformUrl: string) {
    const cached = waveformJsonCache.get(waveformUrl);
    if (cached) return cached;
    try {
      const remote = await fetchRemotePeaks(waveformUrl);
      rememberWaveform(waveformJsonCache, waveformUrl, remote, MAX_REMOTE_WAVEFORMS);
      return remote;
    } catch (error) {
      console.warn('Could not load waveform peaks:', error);
      return null;
    }
  }

  async function decodeAudioBytesToPeaks(bytes: ArrayBuffer, peakScale = 2): Promise<{ peaks: number[]; seconds: number } | null> {
    const AudioContextCtor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioContextCtor) return null;
    const context = new AudioContextCtor();
    try {
      const buffer = await context.decodeAudioData(bytes);
      const channel = buffer.getChannelData(0);
      const seconds = Number(buffer.duration.toFixed(3));
      const peaks = downsamplePeaks(channel, peakCountFor(seconds, peakScale));
      return { peaks, seconds };
    } finally {
      void context.close().catch(() => {});
    }
  }

  /** Local/blob audio is already on disk: decode it once for a true waveform. */
  async function decodeLocalPeaks(streamUrl: string) {
    try {
      const response = await fetch(streamUrl);
      if (!response.ok) return null;
      const decoded = await decodeAudioBytesToPeaks(await response.arrayBuffer(), 2);
      if (!decoded) return null;
      const storagePeaks = downsamplePeaksForStorage(decoded.peaks, decoded.seconds);
      projectStore.recordPeaksForAudioUrl(streamUrl, storagePeaks, decoded.seconds);
      return decoded;
    } catch (error) {
      console.warn('Local audio could not be decoded for peaks:', error);
      return null;
    }
  }

  /** Updates both main canvas and Minimap in place without reloading or glitching the active <audio> element. */
  function applyPeaksInPlace(peaks: number[], seconds: number) {
    if (!wavesurfer || !(seconds > 0) || peaks.length < 2) return;
    const buffer = peaksToBuffer(peaks, seconds);
    renderSourceBuffer = buffer;
    const samples = buffer.getChannelData(0);
    wavesurfer.setOptions({ peaks: [samples], duration: seconds });
    (wavesurfer as unknown as { emit: (event: string, ...args: unknown[]) => void }).emit('decode', seconds);
    syncProgressOverlay(wavesurfer.getCurrentTime());
  }

  async function readBoundedResponseBytes(response: Response, maxBytes: number, controller: AbortController): Promise<ArrayBuffer | null> {
    const lengthHeader = Number(response.headers.get('content-length') ?? '0');
    if (Number.isFinite(lengthHeader) && lengthHeader > maxBytes) {
      controller.abort();
      return null;
    }
    if (!response.body) {
      const buf = await response.arrayBuffer();
      return buf.byteLength <= maxBytes ? buf : null;
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          controller.abort();
          return null;
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const combined = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return combined.buffer;
  }

  /** Replaces a timing-derived placeholder envelope with real decoded audio peaks once fetched within the size cap. */
  async function refineRemotePeaksInBackground(
    playbackUrl: string,
    cacheKeyUrl: string,
    fallbackSeconds: number,
    loadGen: number,
  ) {
    cancelRemoteDecode();
    const controller = new AbortController();
    remoteDecodeController = controller;
    try {
      const response = await fetchHfAware(playbackUrl, { signal: controller.signal });
      if (!response.ok || loadGen !== activeLoadGeneration || controller.signal.aborted) return;
      const bytes = await readBoundedResponseBytes(response, MAX_REMOTE_DECODE_BYTES, controller);
      if (!bytes || loadGen !== activeLoadGeneration || controller.signal.aborted) return;

      const decoded = await decodeAudioBytesToPeaks(bytes, 2);
      if (!decoded || loadGen !== activeLoadGeneration || controller.signal.aborted) return;
      if (decoded.peaks.length < 2 || isDegeneratePeaks(decoded.peaks)) return;

      const resolvedSeconds = fallbackSeconds > 0 ? fallbackSeconds : decoded.seconds;
      rememberWaveform(
        remoteDecodedWaveformCache,
        cacheKeyUrl,
        { peaks: decoded.peaks, duration: resolvedSeconds },
        MAX_REMOTE_WAVEFORMS,
      );
      if (!(duration.value > 0) && resolvedSeconds > 0) {
        duration.value = resolvedSeconds;
      }
      applyPeaksInPlace(decoded.peaks, resolvedSeconds);
    } catch (error) {
      if (!(error instanceof Error && error.name === 'AbortError')) {
        console.warn('Background remote waveform decode skipped:', error);
      }
    } finally {
      if (remoteDecodeController === controller) {
        remoteDecodeController = null;
      }
    }
  }

  /** Keep decoded peaks with the surah so exports reopen without decoding. */
  function persistDecodedPeaks() {
    const surah = projectStore.activeSurah.value;
    const decoded = wavesurfer?.getDecodedData();
    // A peaks-only load synthesises a buffer at peak rate (~20 Hz); only a real
    // decode is more detailed than what the project already stores.
    if (!surah || !decoded || decoded.sampleRate < 1000) return;
    try {
      const seconds = wavesurfer!.getDuration();
      const [peaks] = wavesurfer!.exportPeaks({ channels: 1, maxLength: peakCountFor(seconds) });
      if (peaks && peaks.length > 0) projectStore.recordAudioPeaks(peaks, seconds);
    } catch (error) {
      console.warn('Could not capture waveform peaks for reuse:', error);
    }
  }

  /** Desktop: FFmpeg peaks are the crispest known waveform for a native file on disk. */
  async function loadNativePeaks(streamUrl: string, nativePath: string, loadGen: number) {
    try {
      const cached = nativeWaveformCache.get(nativePath);
      let seconds = cached?.duration ?? 0;
      let peaks = cached?.peaks ?? null;

      if (!peaks) {
        const [durationResult, waveformResult] = await Promise.allSettled([
          getDuration(nativePath),
          getAudioWaveform(nativePath),
        ]);
        if (loadGen !== activeLoadGeneration) return;

        if (durationResult.status === 'fulfilled' && durationResult.value > 0) {
          seconds = durationResult.value / 1000;
        }
        if (waveformResult.status === 'fulfilled') {
          peaks = waveformResult.value;
        }
        if (peaks && peaks.length >= 2 && !isDegeneratePeaks(peaks)) {
          const resolvedDur = seconds > 0 ? seconds : peaks.length / NATIVE_PEAKS_PER_SECOND;
          rememberWaveform(nativeWaveformCache, nativePath, { peaks, duration: resolvedDur }, MAX_NATIVE_WAVEFORMS);
          seconds = resolvedDur;
        }
      }

      if (loadGen !== activeLoadGeneration) return;
      if (seconds > 0) duration.value = seconds;

      if (peaks && peaks.length >= 2 && !isDegeneratePeaks(peaks)) {
        const activeSurah = projectStore.activeSurah.value;
        // Persist compact peaks onto surahs that have none yet (e.g. fresh import/alignment)
        // without dirtying already-saved projects that already carry peaks.
        if (activeSurah && !activeSurah.peaks?.length && seconds > 0) {
          projectStore.recordAudioPeaks(downsamplePeaksForStorage(peaks, seconds), seconds);
        }
        await loadWithPeaks(streamUrl, peaks, seconds || peaks.length / NATIVE_PEAKS_PER_SECOND);
      } else {
        // Flat FFmpeg output would paint a solid band; decode the real audio.
        await loadIntoPlayer(streamUrl);
      }
    } catch (error) {
      if (loadGen !== activeLoadGeneration) return;
      console.warn('Native waveform peaks unavailable:', error);
      await loadIntoPlayer(streamUrl);
    }
  }

  /**
   * Streams remote audio via range requests (`<audio>`) immediately using cached,
   * sidecar (`peaks/NNN.json`), or timing-envelope peaks. When sidecar peaks are
   * unavailable, upgrades the placeholder envelope asynchronously from the real
   * audio stream (within the 25 MB cap) without interrupting playback.
   */
  async function loadRemoteFromPeaks(
    playbackUrl: string,
    cacheKeyUrl: string,
    waveformUrl: string | null | undefined,
    seconds: number,
    loadGen: number,
  ) {
    const decodedCached = remoteDecodedWaveformCache.get(cacheKeyUrl);
    if (decodedCached && choosePeaks(decodedCached.peaks, seconds || decodedCached.duration)) {
      const resolved = seconds || decodedCached.duration;
      if (resolved > 0) {
        await loadWithPeaks(playbackUrl, decodedCached.peaks, resolved);
        return;
      }
    }

    const remote = waveformUrl ? await fetchCachedPeaks(waveformUrl) : null;
    if (loadGen !== activeLoadGeneration) return;
    const total = seconds || remote?.duration || 0;
    const remotePeaks = choosePeaks(remote?.peaks, total);
    if (remotePeaks && total > 0) {
      await loadWithPeaks(playbackUrl, remotePeaks, total);
      return;
    }

    const timingEnvelope = total > 0
      ? deriveTimingEnvelopePeaks(projectStore.activeSurah.value, total)
      : null;

    if (total > 0) {
      await loadWithPeaks(playbackUrl, timingEnvelope ?? [0.0001, 0.0001], total);
      if (loadGen === activeLoadGeneration) {
        void refineRemotePeaksInBackground(playbackUrl, cacheKeyUrl, total, loadGen);
      }
      return;
    }

    // Last resort when even duration could not be probed from metadata.
    await loadIntoPlayer(playbackUrl);
  }

  function resolveAudioStreamUrl(url: string, filePath?: string | null): string | null {
    try {
      return resolveStreamUrl(url, filePath);
    } catch {
      return null;
    }
  }

  function isStreamUrlLoaded(streamUrl: string): boolean {
    return currentlyLoadedAudioUrl === streamUrl && hasAudioLoaded.value;
  }

  function isLoadingAudio(): boolean {
    return inFlightLoadPromise !== null;
  }

  function setPendingPlayAfterLoad(play: boolean) {
    pendingPlayAfterLoad = play;
  }

  function clearLoadedAudio() {
    activeLoadGeneration++;
    cancelRemoteDecode();
    inFlightLoadUrl = null;
    inFlightLoadPromise = null;
    pendingPlayAfterLoad = false;
    currentlyLoadedAudioUrl = null;
    hasAudioLoaded.value = false;
    isAudioLoading.value = false;
    stopTimeRange();
    if (wavesurfer && (isPlaying.value || projectStore.isPlaying.value)) {
      try { wavesurfer.pause(); } catch { /* ignore */ }
    }
    isPlaying.value = false;
    projectStore.isPlaying.value = false;
    stopPlaybackClock();
  }

  async function loadAudioUrl(
    url: string,
    filePath?: string | null,
    waveformUrl?: string | null,
    knownDuration?: number | null,
    precomputedPeaks?: number[] | null,
    initialSeekTime?: number,
  ) {
    if (!wavesurfer) return;

    const streamUrl = resolveStreamUrl(url, filePath);
    if (currentlyLoadedAudioUrl === streamUrl && hasAudioLoaded.value) return;
    if (inFlightLoadUrl === streamUrl && inFlightLoadPromise) {
      await inFlightLoadPromise;
      return;
    }

    inFlightLoadUrl = streamUrl;
    // The player is about to leave the previous audio, so going back to it
    // before this load ends has to load it again.
    currentlyLoadedAudioUrl = null;
    const loadGen = ++activeLoadGeneration;
    cancelRemoteDecode();
    isAudioLoading.value = true;
    const requestedSeek = initialSeekTime !== undefined && Number.isFinite(initialSeekTime)
      ? Math.max(0, initialSeekTime)
      : (projectStore.currentTime.value > 0 ? projectStore.currentTime.value : 0);

    const loadTask = (async () => {
      // A real audio load must normalise against its own decoded buffer.
      renderSourceBuffer = null;

      const surah = projectStore.activeSurah.value;
      let seconds = knownDuration ?? surah?.audio_duration_seconds ?? 0;
      const storedPeaks = choosePeaks(
        precomputedPeaks && precomputedPeaks.length ? precomputedPeaks : surah?.peaks,
        seconds,
      );
      const nativePath = filePath?.trim() ?? '';
      const isNativeFile = isTauriEnvironment()
        && nativePath.length > 0
        && !/^(blob|data|https?):/.test(nativePath);
      const isRemote = !isNativeFile && isRemoteAudioUrl(streamUrl);
      const media = wavesurfer!.getMediaElement();
      if (media) {
        // Keep preload='auto' so the proxy / CDN buffers the opening chunk around the cursor
        // immediately rather than suspending after metadata and stalling on first Play.
        media.preload = 'auto';
      }

      try {
        const playbackUrl = isRemote && isTauriEnvironment()
          ? await resolveRemoteAudioProxyUrl(streamUrl, getHfToken())
          : streamUrl;
        if (loadGen !== activeLoadGeneration) return;

        if (isRemote && !(seconds > 0)) {
          // A metadata probe costs only the container header chunk; never the full file.
          seconds = await probeRemoteAudioDuration(playbackUrl);
          if (loadGen !== activeLoadGeneration) return;
        }

        const plan = planAudioLoad({
          isRemote,
          isNativeFile,
          knownDuration: seconds,
          hasStoredPeaks: Boolean(storedPeaks && storedPeaks.length >= 2),
        });

        if (plan.strategy === 'native-peaks') {
          await loadNativePeaks(playbackUrl, nativePath, loadGen);
        } else if (plan.strategy === 'local-decode') {
          // blob:/data: audio is local; decode once for the real waveform.
          const decoded = await decodeLocalPeaks(playbackUrl);
          if (loadGen !== activeLoadGeneration) return;
          if (decoded) {
            duration.value = decoded.seconds;
            await loadWithPeaks(playbackUrl, decoded.peaks, decoded.seconds);
          } else if (storedPeaks && storedPeaks.length >= 2 && seconds > 0) {
            await loadWithPeaks(playbackUrl, storedPeaks, seconds);
          } else {
            await loadIntoPlayer(playbackUrl);
          }
        } else if (plan.strategy === 'stored-peaks' && storedPeaks) {
          await loadWithPeaks(playbackUrl, storedPeaks, seconds);
        } else {
          await loadRemoteFromPeaks(playbackUrl, streamUrl, waveformUrl, seconds, loadGen);
        }
        // A newer load owns the player now; its state must not be cleared.
        if (loadGen !== activeLoadGeneration) return;
        if (failedLoadGen === loadGen || media?.error) {
          currentlyLoadedAudioUrl = null;
          hasAudioLoaded.value = false;
          pendingPlayAfterLoad = false;
          return;
        }
        currentlyLoadedAudioUrl = streamUrl;
        hasAudioLoaded.value = true;

        // Re-apply any cursor position set before WaveSurfer's player.setSrc() cleared pendingTime.
        const preserveTime = initialSeekTime !== undefined && Number.isFinite(initialSeekTime)
          ? Math.max(0, initialSeekTime)
          : (projectStore.currentTime.value > 0 ? projectStore.currentTime.value : requestedSeek);
        if (preserveTime > 0) {
          seekToTime(preserveTime);
        }

        if (pendingPlayAfterLoad) {
          pendingPlayAfterLoad = false;
          void wavesurfer!.play().catch(() => {
            isPlaying.value = false;
            projectStore.isPlaying.value = false;
          });
        }
      } catch (loadError) {
        if (loadGen !== activeLoadGeneration) return;
        if (!(loadError instanceof Error && loadError.name === 'AbortError')) {
          console.error('Failed to load audio:', loadError);
          currentlyLoadedAudioUrl = null;
          hasAudioLoaded.value = false;
          pendingPlayAfterLoad = false;
        }
      } finally {
        if (loadGen === activeLoadGeneration) {
          inFlightLoadUrl = null;
          inFlightLoadPromise = null;
          isAudioLoading.value = false;
        }
      }
    })();

    inFlightLoadPromise = loadTask;
    await loadTask;
  }

  function togglePlay() {
    if (!wavesurfer) return;
    const media = (wavesurfer as any).getMediaElement?.() as HTMLAudioElement | null | undefined;
    if (inFlightLoadPromise && !(media?.currentSrc || media?.src)) {
      pendingPlayAfterLoad = !pendingPlayAfterLoad;
      return;
    }
    const hasSource = !!(media?.currentSrc || media?.src || currentlyLoadedAudioUrl);
    if (!hasSource) return;

    if (media && media.preload !== 'auto') {
      media.preload = 'auto';
    }

    if (!hasAudioLoaded.value && wavesurfer.getDuration() > 0) {
      hasAudioLoaded.value = true;
    }

    // If Chromium suspended a remote <audio> fetch at NETWORK_IDLE before buffering frames,
    // reload and restore cursor position before calling play() so audio starts immediately.
    if (
      media &&
      media.paused &&
      media.readyState < 3 &&
      media.networkState === HTMLMediaElement.NETWORK_IDLE
    ) {
      const resumeAt = wavesurfer.getCurrentTime();
      media.preload = 'auto';
      media.load();
      if (resumeAt > 0) wavesurfer.setTime(resumeAt);
    }

    wavesurfer.playPause();
  }

  function skipBackward(amount: number) {
    if (!wavesurfer) return;
    wavesurfer.setTime(Math.max(0, wavesurfer.getCurrentTime() - amount));
  }

  function skipForward(amount: number) {
    if (!wavesurfer) return;
    const end = duration.value > 0 ? duration.value : wavesurfer.getDuration();
    wavesurfer.setTime(Math.min(end, wavesurfer.getCurrentTime() + amount));
  }

  function adjustZoom(delta: number, clientX?: number) {
    if (!wavesurfer) return;
    const oldZoom = zoomLevel.value;
    const newZoom = Math.max(40, Math.min(320, oldZoom + delta));
    if (newZoom === oldZoom) return;

    const currentScroll = wavesurfer.getScroll();
    const vpWidth = viewportClientWidth.value;

    let focalOffset = vpWidth / 2;
    if (clientX !== undefined && waveformMount.value) {
      const rect = waveformMount.value.getBoundingClientRect();
      const relX = clientX - rect.left;
      if (relX >= 0 && relX <= vpWidth) {
        focalOffset = relX;
      }
    }

    const focalTime = (currentScroll + focalOffset) / oldZoom;

    zoomLevel.value = newZoom;
    wavesurfer.zoom(newZoom);
    projectStore.zoomPxPerSec.value = newZoom;

    const targetScroll = Math.max(0, focalTime * newZoom - focalOffset);
    setTimelineScroll(targetScroll);
    updatePlayheadDirect(lastDisplayTime);
  }

  function updateZoom() {
    if (!wavesurfer) return;
    wavesurfer.zoom(zoomLevel.value);
    projectStore.zoomPxPerSec.value = zoomLevel.value;
    syncTrackScroll();
    updatePlayheadDirect(lastDisplayTime);
  }

  const SPEED_PRESETS = [0.5, 0.65, 0.75, 0.85, 1.0, 1.15, 1.25, 1.5, 1.75, 2.0];

  function changePlaybackRate() {
    if (!wavesurfer) return;
    syncPlaybackClock(wavesurfer.getCurrentTime());
    wavesurfer.setPlaybackRate(playbackRate.value);
    projectStore.playbackRate.value = playbackRate.value;
  }

  let activePlaybackRange: { start: number; end: number; onComplete?: () => void } | null = null;
  let rangeStartedAt = 0;
  let rangeAwaitingSeekSync = false;

  function stopTimeRange() {
    activePlaybackRange = null;
    rangeAwaitingSeekSync = false;
    projectStore.isWordRangePlaying.value = false;
  }

  /**
   * Plays ONLY the precise slice from startTime to endTime and halts immediately.
   * Boundary checks run at rAF frequency inside startPlaybackClock().
   */
  function playTimeRange(startTime: number, endTime: number, onComplete?: () => void) {
    if (!wavesurfer) return;
    stopTimeRange();

    const clampStart = Math.max(0, startTime);
    const clampEnd = Math.max(clampStart, endTime);

    const media = wavesurfer.getMediaElement();
    if (media) {
      if (media.preload !== 'auto') media.preload = 'auto';
      if (media.readyState < 3 && media.networkState === HTMLMediaElement.NETWORK_IDLE) {
        media.load();
      }
    }

    const prevTime = wavesurfer.getCurrentTime();
    activePlaybackRange = { start: clampStart, end: clampEnd, onComplete };
    rangeStartedAt = performance.now();
    rangeAwaitingSeekSync = prevTime > clampEnd;
    projectStore.isWordRangePlaying.value = true;

    seekToTime(clampStart);
    void wavesurfer.play().catch(() => {
      stopTimeRange();
    });
  }

  function auditionSelectedWord(word: AlignedWord | undefined | null) {
    if (!wavesurfer || !word) return;
    playTimeRange(word.start, word.end);
  }

  function auditionAyah(ayahNumber: number) {
    const s = projectStore.activeSurah.value;
    const ayah = s?.ayahs.find(a => a.ayah === ayahNumber);
    if (!ayah) return;
    playTimeRange(ayah.start, ayah.end);
  }

  function destroy() {
    activeLoadGeneration++;
    cancelRemoteDecode();
    cancelScrub();
    projectStore.setPlaybackSeekHandler(null);
    stopTimeRange();
    releaseWakeLock();
    stopPlaybackClock();
    if (wavesurfer) {
      wavesurfer.destroy();
      wavesurfer = null;
    }
  }

  return {
    getWaveSurfer: () => wavesurfer,
    isPlaying,
    currentTime,
    duration,
    zoomLevel,
    playbackRate,
    hasAudioLoaded,
    isAudioLoading,
    viewportClientWidth,
    initWaveSurfer,
    loadAudioUrl,
    resolveAudioStreamUrl,
    isStreamUrlLoaded,
    isLoadingAudio,
    setPendingPlayAfterLoad,
    clearLoadedAudio,
    togglePlay,
    skipBackward,
    skipForward,
    seekToTime,
    adjustZoom,
    updateZoom,
    changePlaybackRate,
    SPEED_PRESETS,
    auditionSelectedWord,
    auditionAyah,
    playTimeRange,
    stopTimeRange,
    syncTrackScroll,
    setTimelineScroll,
    onTrackViewportScroll,
    onWaveformPointerDown,
    updateViewportDimensions,
    updatePlayheadDirect,
    pauseFollow,
    handleThemeChanged,
    stopPlaybackClock,
    destroy,
  };
}
