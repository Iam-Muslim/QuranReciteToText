import { ref, type Ref } from 'vue';
import WaveSurfer from 'wavesurfer.js';
import MinimapPlugin from 'wavesurfer.js/dist/plugins/minimap.esm.js';
import { projectStore } from '../services/projectStore';
import { drawPeakEnvelope, type WaveformChannelData } from '../components/waveform/peakEnvelope';
import { isTauriEnvironment, getAudioStreamUrl, getAudioWaveform, getDuration, resolveRemoteAudioProxyUrl } from '../services/api';
import { deriveTimingEnvelopePeaks, isRemoteAudioUrl, planAudioLoad, probeRemoteAudioDuration } from '../services/audioStream';
import { getHfToken } from '../services/cloudDataset';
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

/** Peak JSON is small; keep the last few per session instead of refetching. */
const waveformJsonCache = new Map<string, { peaks: number[]; duration: number }>();
/** Session cache of FFmpeg-extracted native waveform peaks so switching surahs is instant. */
const nativeWaveformCache = new Map<string, { peaks: number[]; duration: number }>();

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
  onScrollSync?: (scrollLeft: number) => void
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
  const viewportClientWidth = ref(800);

  let lastDisplayTime = 0;

  /** The waveform + track playhead lives in viewport space, so it follows scroll cleanly. */
  function positionWaveformPlayhead() {
    const el = waveformPlayheadLine.value;
    if (!el) return;
    const scroll = wavesurfer ? wavesurfer.getScroll() : 0;
    const x = lastDisplayTime * zoomLevel.value - scroll;
    // Half-pixel steps: smooth at 60 fps without subpixel shimmer.
    el.style.transform = `translateX(${Math.round(x * 2) / 2}px)`;
  }

  function updatePlayheadDirect(t: number) {
    lastDisplayTime = t;
    const px = t * zoomLevel.value;
    if (segmentPlayheadLine.value) {
      segmentPlayheadLine.value.style.transform = `translateX(${Math.round(px * 2) / 2}px)`;
    }
    if (wordPlayheadLine.value) {
      wordPlayheadLine.value.style.transform = `translateX(${Math.round(px * 2) / 2}px)`;
    }
    positionWaveformPlayhead();
  }

  // --- Smooth playback clock -------------------------------------------------
  // <audio>.currentTime is reported in coarse steps (tens of ms in WebView2),
  // so drawing it directly makes the cursor stutter/vibrate. Predict the time
  // from the last anchor at performance.now() and correct drift slowly.
  let clockAnchorTime = 0;
  let clockAnchorPerf = 0;
  let clockRate = 1;
  let clockStarted = false;
  let mediaBuffering = false;
  let lastObservedActual = -1;
  let lastActualProgressAt = 0;

  function syncPlaybackClock(audioTime: number) {
    clockAnchorTime = audioTime;
    clockAnchorPerf = performance.now();
    clockRate = playbackRate.value || 1;
    clockStarted = true;
    lastObservedActual = audioTime;
    lastActualProgressAt = clockAnchorPerf;
  }

  function advancePlaybackClock(actual: number): number {
    const now = performance.now();
    const media = wavesurfer?.getMediaElement();
    if (Math.abs(actual - lastObservedActual) > 0.0005) {
      lastObservedActual = actual;
      lastActualProgressAt = now;
      mediaBuffering = false;
    }

    // Never drift forward while <audio> is still buffering / paused before first audio frame.
    const isStalledWaiting = media
      ? (mediaBuffering || media.readyState < 3 || media.paused || now - lastActualProgressAt > 250)
      : false;
    if (!clockStarted || isStalledWaiting) {
      clockAnchorTime = actual;
      clockAnchorPerf = now;
      clockRate = playbackRate.value || 1;
      clockStarted = true;
      return actual;
    }

    const predicted = clockAnchorTime + ((now - clockAnchorPerf) / 1000) * clockRate;
    const drift = actual - predicted;
    // A real seek/jump: re-anchor instead of trying to correct it gradually.
    if (Math.abs(drift) > 0.35) {
      syncPlaybackClock(actual);
      return actual;
    }
    clockAnchorTime += drift * 0.06;
    const time = clockAnchorTime + ((now - clockAnchorPerf) / 1000) * clockRate;
    return time > 0 ? time : 0;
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

    // Fractional scroll: rounding to whole pixels makes the whole timeline (and
    // every line inside it) step once per pixel instead of gliding.
    const target = Math.max(0, px - vp * FOLLOW_RIGHT);
    if (Math.abs(target - scroll) < 0.5) return;
    wavesurfer.setScroll(target);
    syncTrackScroll();
  }

  /** Single seek path used by the store, media session and range playback. */
  function seekToTime(t: number) {
    if (!wavesurfer) return;
    const target = Math.max(0, t);
    wavesurfer.setTime(target);
    syncPlaybackClock(target);
    currentTime.value = target;
    projectStore.updateCurrentTime(target, true);
    updatePlayheadDirect(target);
    // Leave the view where it is. Re-centring the scroll here pulled the cursor
    // away from the clicked spot; playback pans it only when it reaches the
    // right edge of the comfort band (see followPlayhead).
  }

  function startPlaybackClock() {
    if (playbackRafId !== null) return;
    if (wavesurfer) syncPlaybackClock(wavesurfer.getCurrentTime());
    const tick = (now: number) => {
      if (!wavesurfer || !isPlaying.value) {
        playbackRafId = null;
        return;
      }
      const actual = wavesurfer.getCurrentTime();
      const t = advancePlaybackClock(actual);
      // Follow first: the playhead's screen position depends on the new scroll.
      followPlayhead(t);
      updatePlayheadDirect(t);
      // WaveSurfer's progress fill and the minimap cursor are driven by its own
      // `timeupdate`, which only fires a few times a second from the media
      // element. Feed both from the smooth clock so they move every frame.
      const total = duration.value;
      if (total > 0 && wavesurfer) {
        wavesurfer.getRenderer().renderProgress(t / total, true);
        // `emit` is typed as protected, but it is the documented way to feed a
        // WaveSurfer event (the minimap plugin listens on it).
        (wavesurfer as unknown as { emit: (event: string, ...args: unknown[]) => void }).emit('timeupdate', t);
      }
      projectStore.updateCurrentTime(t);
      // Loop boundaries use the media clock so a loop never overshoots.
      if (onLoopCheck) onLoopCheck(actual);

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
    clockStarted = false;
    if (wavesurfer) {
      const t = wavesurfer.getCurrentTime();
      currentTime.value = t;
      projectStore.updateCurrentTime(t, true);
      updatePlayheadDirect(t);
    }
  }
  let wakeLockSentinel: any = null;

  async function requestWakeLock() {
    if (typeof navigator !== 'undefined' && 'wakeLock' in navigator) {
      try {
        wakeLockSentinel = await (navigator as any).wakeLock.request('screen');
      } catch (error) {
        console.warn('Screen wake lock unavailable:', error);
      }
    }
  }

  function releaseWakeLock() {
    if (wakeLockSentinel) {
      try {
        wakeLockSentinel.release();
      } catch (error) {
        console.warn('Screen wake lock could not be released:', error);
      }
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
   * Copies the waveform scroll to the word and verse lanes.
   * Never published through a reactive ref: during playback it changes on every
   * animation frame and would re-render the timeline. The guard keeps the three
   * scrollers from echoing scroll events back at each other.
   */
  let isSyncingScroll = false;
  let lastProgrammaticScrollLeft = 0;
  let suppressScrollEchoUntil = 0;

  function syncTrackScroll() {
    if (!wavesurfer || isSyncingScroll) return;
    isSyncingScroll = true;
    const scrollLeft = wavesurfer.getScroll();
    lastProgrammaticScrollLeft = scrollLeft;
    suppressScrollEchoUntil = performance.now() + 80;
    onScrollSync?.(scrollLeft);
    if (wordTrackViewport.value && Math.abs(wordTrackViewport.value.scrollLeft - scrollLeft) >= 0.25) {
      wordTrackViewport.value.scrollLeft = scrollLeft;
    }
    if (ayahTrackViewport.value && Math.abs(ayahTrackViewport.value.scrollLeft - scrollLeft) >= 0.25) {
      ayahTrackViewport.value.scrollLeft = scrollLeft;
    }
    isSyncingScroll = false;
    positionWaveformPlayhead();
  }

  function onTrackViewportScroll(event: Event) {
    const el = event.target as HTMLElement;
    if (!el || !wavesurfer || isSyncingScroll) return;
    // Ignore asynchronous native scroll events caused by programmatic syncTrackScroll
    // (including 1px browser integer/DPI scrollLeft quantization).
    if (
      performance.now() < suppressScrollEchoUntil &&
      Math.abs(el.scrollLeft - lastProgrammaticScrollLeft) <= 2.5
    ) {
      return;
    }
    if (Math.abs(wavesurfer.getScroll() - el.scrollLeft) > 1.5) {
      // A real user scroll: let them look around without playback snapping back.
      pauseFollow();
      wavesurfer.setScroll(el.scrollLeft);
      syncTrackScroll();
    }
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
      dragToSeek: true,
      plugins: [minimapPlugin],
    });

    const mediaElement = wavesurfer.getMediaElement();
    let stallRecoveryAttemptedForSrc = '';
    if (mediaElement) {
      // Always stream with preload='auto' so Chromium/WebView2 buffers the opening chunk
      // immediately instead of suspending at HAVE_METADATA and stalling on first Play.
      mediaElement.preload = 'auto';
      mediaElement.setAttribute('playsinline', '');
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

    // UI selections (Mushaf, phoneme inspector, ayah list) seek through here.
    projectStore.setPlaybackSeekHandler(seekToTime);

    wavesurfer.on('play', () => {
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
      console.error('WaveSurfer audio load error:', err, 'for streamUrl:', currentlyLoadedAudioUrl);
    });

    wavesurfer.on('scroll', () => {
      syncTrackScroll();
    });
  }

  let inFlightLoadUrl: string | null = null;
  let inFlightLoadPromise: Promise<void> | null = null;
  let activeLoadGeneration = 0;
  let pendingPlayAfterLoad = false;

  function validatePeaks(value: unknown): number[] {
    if (!Array.isArray(value) || value.length === 0 || value.some(peak =>
      typeof peak !== 'number' || !Number.isFinite(peak))) {
      throw new Error('Waveform peaks must be a non-empty array of finite numbers.');
    }
    return value as number[];
  }

  async function fetchRemotePeaks(waveformUrl: string): Promise<{ peaks: number[]; duration: number }> {
    const token = getHfToken().trim();
    const headers: Record<string, string> = {};
    if (token && /^https:\/\/([^/]+\.)?(huggingface\.co|hf\.co)\//i.test(waveformUrl)) {
      headers.Authorization = `Bearer ${token}`;
    }
    const response = await fetch(waveformUrl, Object.keys(headers).length ? { headers } : undefined);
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
    await wavesurfer.load(streamUrl, [samples], known ? seconds : undefined);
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
      waveformJsonCache.set(waveformUrl, remote);
      return remote;
    } catch (error) {
      console.warn('Could not load waveform peaks:', error);
      return null;
    }
  }

  /** Local/blob audio is already on disk: decode it once for a true waveform. */
  async function decodeLocalPeaks(streamUrl: string) {
    try {
      const response = await fetch(streamUrl);
      if (!response.ok) return null;
      const bytes = await response.arrayBuffer();
      const AudioContextCtor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioContextCtor) return null;
      const context = new AudioContextCtor();
      try {
        const buffer = await context.decodeAudioData(bytes);
        const channel = buffer.getChannelData(0);
        const seconds = Number(buffer.duration.toFixed(3));
        const displayPeaks = downsamplePeaks(channel, peakCountFor(seconds, 2));
        const storagePeaks = downsamplePeaksForStorage(displayPeaks, seconds);
        projectStore.recordPeaksForAudioUrl(streamUrl, storagePeaks, seconds);
        return { peaks: displayPeaks, seconds };
      } finally {
        void context.close().catch(() => {});
      }
    } catch (error) {
      console.warn('Local audio could not be decoded for peaks:', error);
      return null;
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
          nativeWaveformCache.set(nativePath, { peaks, duration: resolvedDur });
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
        await wavesurfer?.load(streamUrl);
      }
    } catch (error) {
      if (loadGen !== activeLoadGeneration) return;
      console.warn('Native waveform peaks unavailable:', error);
      await wavesurfer?.load(streamUrl);
    }
  }

  /**
   * Remote audio is NEVER downloaded in full to build peaks. Use stored peaks,
   * the dataset waveform JSON, or a lightweight envelope from word timings, so
   * `<audio>` streams only 512 KB range chunks around the playback cursor.
   */
  async function loadRemoteFromPeaks(streamUrl: string, waveformUrl: string | null | undefined, seconds: number) {
    const remote = waveformUrl ? await fetchCachedPeaks(waveformUrl) : null;
    const total = seconds || remote?.duration || 0;
    const timingEnvelope = total > 0
      ? deriveTimingEnvelopePeaks(projectStore.activeSurah.value, total)
      : null;
    const peaks = choosePeaks(remote?.peaks, total) ?? timingEnvelope;

    if (peaks && total > 0) {
      await loadWithPeaks(streamUrl, peaks, total);
      return;
    }

    if (total > 0) {
      await loadWithPeaks(streamUrl, [0.0001, 0.0001], total);
      return;
    }

    // Last resort when even duration could not be probed from metadata.
    await wavesurfer?.load(streamUrl);
  }

  async function loadAudioUrl(
    url: string,
    filePath?: string | null,
    waveformUrl?: string | null,
    knownDuration?: number | null,
    precomputedPeaks?: number[] | null,
  ) {
    if (!wavesurfer) return;

    const streamUrl = resolveStreamUrl(url, filePath);
    if (currentlyLoadedAudioUrl === streamUrl && hasAudioLoaded.value) return;
    if (inFlightLoadUrl === streamUrl && inFlightLoadPromise) {
      await inFlightLoadPromise;
      return;
    }

    inFlightLoadUrl = streamUrl;
    const loadGen = ++activeLoadGeneration;
    const requestedSeek = projectStore.currentTime.value > 0 ? projectStore.currentTime.value : 0;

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
            await wavesurfer!.load(playbackUrl);
          }
        } else if (plan.strategy === 'stored-peaks' && storedPeaks) {
          await loadWithPeaks(playbackUrl, storedPeaks, seconds);
        } else {
          await loadRemoteFromPeaks(playbackUrl, waveformUrl, seconds);
        }
        if (loadGen !== activeLoadGeneration) return;
        currentlyLoadedAudioUrl = streamUrl;
        hasAudioLoaded.value = true;

        // Re-apply any cursor position set before WaveSurfer's player.setSrc() cleared pendingTime.
        const preserveTime = projectStore.currentTime.value > 0
          ? projectStore.currentTime.value
          : requestedSeek;
        if (preserveTime > 0) {
          wavesurfer!.setTime(preserveTime);
          updatePlayheadDirect(preserveTime);
        }

        if (pendingPlayAfterLoad) {
          pendingPlayAfterLoad = false;
          void wavesurfer!.play();
        }
      } catch (loadError) {
        if (!(loadError instanceof Error && loadError.name === 'AbortError')) {
          console.error('Failed to load audio:', loadError);
        }
      } finally {
        if (inFlightLoadUrl === streamUrl) {
          inFlightLoadUrl = null;
          inFlightLoadPromise = null;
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
    wavesurfer.setScroll(targetScroll);
    syncTrackScroll();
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

  let activeRangeListener: ((t: number) => void) | null = null;

  function stopTimeRange() {
    if (!wavesurfer) return;
    if (activeRangeListener) {
      wavesurfer.un('timeupdate', activeRangeListener);
      activeRangeListener = null;
    }
  }

  /**
   * Plays ONLY the precise slice from startTime to endTime and halts immediately.
   * Prevents wasteful forward buffering on large cloud audio files.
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

    seekToTime(clampStart);
    void wavesurfer.play().catch(() => {});

    activeRangeListener = (t: number) => {
      if (t >= clampEnd) {
        wavesurfer?.pause();
        stopTimeRange();
        if (onComplete) onComplete();
      }
    };
    wavesurfer.on('timeupdate', activeRangeListener);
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
    viewportClientWidth,
    initWaveSurfer,
    loadAudioUrl,
    togglePlay,
    skipBackward,
    skipForward,
    adjustZoom,
    updateZoom,
    changePlaybackRate,
    SPEED_PRESETS,
    auditionSelectedWord,
    auditionAyah,
    playTimeRange,
    stopTimeRange,
    syncTrackScroll,
    onTrackViewportScroll,
    updateViewportDimensions,
    updatePlayheadDirect,
    pauseFollow,
    handleThemeChanged,
    stopPlaybackClock,
    destroy,
  };
}
