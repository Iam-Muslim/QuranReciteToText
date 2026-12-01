import { ref, type Ref } from 'vue';
import WaveSurfer from 'wavesurfer.js';
import MinimapPlugin from 'wavesurfer.js/dist/plugins/minimap.esm.js';
import { projectStore } from '../services/projectStore';
import { isTauriEnvironment, getAudioStreamUrl, getAudioWaveform, getDuration } from '../services/api';
import type { AlignedWord, SurahItem } from '../types/aligner';

// Stored peaks describe amplitude over time; they are not audio. The renderer
// draws one bar per pixel from the buffer it is given, so a peaks-only buffer
// (one sample every ~50 ms) comes out as stairs. Drawing a 4 kHz buffer built
// from those peaks keeps the shape continuous at any zoom.
const DISPLAY_SAMPLE_RATE = 4000;
// At the default 120 px/s zoom this is one peak every 2 px, so the curve reads
// as audio rather than a coarse envelope. Projects stay a few hundred KB.
const PEAKS_PER_SECOND = 60;
const MAX_STORED_PEAKS = 40000;
// Below this density a remote recitation is re-decoded in the background.
const COARSE_PEAKS_PER_SECOND = 30;

/** Peak JSON is small; keep the last few per session instead of refetching. */
const waveformJsonCache = new Map<string, { peaks: number[]; duration: number }>();
const refineInFlight = new Set<string>();

function peakCountFor(duration: number, scale = 1): number {
  if (!(duration > 0)) return MAX_STORED_PEAKS;
  return Math.max(600, Math.min(MAX_STORED_PEAKS, Math.round(duration * PEAKS_PER_SECOND * scale)));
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

/** Continuous curve through the peak envelope, so bars never step. */
function peaksToBuffer(peaks: number[], duration: number): AudioBuffer {
  const length = Math.max(2, Math.round(duration * DISPLAY_SAMPLE_RATE));
  const samples = new Float32Array(length);
  const step = peaks.length > 1 ? (peaks.length - 1) / (length - 1) : 0;
  for (let index = 0; index < length; index++) {
    const position = index * step;
    const from = Math.min(peaks.length - 1, Math.floor(position));
    const to = Math.min(peaks.length - 1, from + 1);
    const mix = position - from;
    samples[index] = peaks[from] * (1 - mix) + peaks[to] * mix;
  }
  return samplesToBuffer(samples, DISPLAY_SAMPLE_RATE, duration);
}

/** Decoded audio -> display buffer, keeping the loudest sample of each window. */
function channelToBuffer(channel: Float32Array, sampleRate: number, duration: number): AudioBuffer {
  const stride = Math.max(1, Math.round(sampleRate / DISPLAY_SAMPLE_RATE));
  const length = Math.max(1, Math.floor(channel.length / stride));
  const samples = new Float32Array(length);
  for (let index = 0; index < length; index++) {
    let peak = 0;
    const end = Math.min(channel.length, (index + 1) * stride);
    for (let at = index * stride; at < end; at++) {
      const value = Math.abs(channel[at]);
      if (value > peak) peak = value;
    }
    samples[index] = peak;
  }
  return samplesToBuffer(samples, sampleRate / stride, duration);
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
 * Rough speech envelope from the word timings, used only until the real audio
 * is decoded. It lets a remote recitation render and start streaming at once
 * instead of waiting for a full download.
 */
function approximatePeaksFromTimings(
  surah: SurahItem | null | undefined,
  durationSeconds: number,
): number[] | null {
  if (!surah || !(durationSeconds > 0)) return null;
  const buckets = peakCountFor(durationSeconds, 2);
  const coverage = new Array<number>(buckets).fill(0);
  const span = durationSeconds / buckets;
  let hasSpeech = false;
  for (const ayah of surah.ayahs ?? []) {
    for (const segment of ayah.segments ?? []) {
      for (const word of segment.words ?? []) {
        if (!Number.isFinite(word.start) || !Number.isFinite(word.end) || word.end <= word.start) continue;
        hasSpeech = true;
        const from = Math.max(0, Math.floor(word.start / span));
        const to = Math.min(buckets - 1, Math.floor(word.end / span));
        for (let bucket = from; bucket <= to; bucket++) {
          const bucketStart = bucket * span;
          const bucketEnd = bucketStart + span;
          const overlap = Math.min(word.end, bucketEnd) - Math.max(word.start, bucketStart);
          if (overlap > 0) coverage[bucket] = Math.min(1, coverage[bucket] + overlap / span);
        }
      }
    }
  }
  if (!hasSpeech) return null;
  return coverage.map(value => (value > 0 ? Number((0.2 + Math.min(1, value) * 0.8).toFixed(4)) : 0));
}

export function usePlaybackTransport(
  waveformMount: Ref<HTMLElement | null>,
  minimapMount: Ref<HTMLElement | null>,
  segmentPlayheadLine: Ref<HTMLElement | null>,
  wordPlayheadLine: Ref<HTMLElement | null>,
  ayahTrackViewport: Ref<HTMLElement | null>,
  wordTrackViewport: Ref<HTMLElement | null>,
  onLoopCheck?: (t: number) => void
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
  const currentScrollLeft = ref(0);
  const viewportClientWidth = ref(800);

  function updatePlayheadDirect(t: number) {
    const px = t * zoomLevel.value;
    if (segmentPlayheadLine.value) {
      segmentPlayheadLine.value.style.transform = `translateX(${px}px)`;
    }
    if (wordPlayheadLine.value) {
      wordPlayheadLine.value.style.transform = `translateX(${px}px)`;
    }
  }

  function startPlaybackClock() {
    if (playbackRafId !== null) return;
    const tick = (now: number) => {
      if (!wavesurfer || !isPlaying.value) {
        playbackRafId = null;
        return;
      }
      const t = wavesurfer.getCurrentTime();
      updatePlayheadDirect(t);
      projectStore.updateCurrentTime(t);
      if (onLoopCheck) onLoopCheck(t);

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
    if (wavesurfer) {
      const t = wavesurfer.getCurrentTime();
      currentTime.value = t;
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
          wavesurfer.setTime(details.seekTime);
          currentTime.value = details.seekTime;
          projectStore.updateCurrentTime(details.seekTime);
          updatePlayheadDirect(details.seekTime);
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

  function syncTrackScroll() {
    if (!wavesurfer) return;
    const scrollLeft = wavesurfer.getScroll();
    currentScrollLeft.value = scrollLeft;
    if (wordTrackViewport.value && Math.abs(wordTrackViewport.value.scrollLeft - scrollLeft) > 1) {
      wordTrackViewport.value.scrollLeft = scrollLeft;
    }
    if (ayahTrackViewport.value && Math.abs(ayahTrackViewport.value.scrollLeft - scrollLeft) > 1) {
      ayahTrackViewport.value.scrollLeft = scrollLeft;
    }
  }

  function onTrackViewportScroll(event: Event) {
    const el = event.target as HTMLElement;
    if (!el || !wavesurfer) return;
    if (Math.abs(wavesurfer.getScroll() - el.scrollLeft) > 1) {
      wavesurfer.setScroll(el.scrollLeft);
      syncTrackScroll();
    }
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
      cursorWidth: 1.5,
      height: 105,
      // WaveSurfer normalises against the whole buffer, not the viewport, so the
      // scale stays stable while scrolling and quiet recitations stay visible.
      normalize: true,
      minPxPerSec: zoomLevel.value,
      autoScroll: true,
      autoCenter: true,
      hideScrollbar: true,
      dragToSeek: true,
      plugins: [minimapPlugin],
    });

    if (import.meta.env.DEV) (window as unknown as { __ws?: WaveSurfer }).__ws = wavesurfer;

    wavesurfer.on('play', () => {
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
      if (!isPlaying.value) {
        updatePlayheadDirect(t);
        currentTime.value = t;
        projectStore.updateCurrentTime(t);
      }
      if (onLoopCheck) onLoopCheck(t);
    });

    wavesurfer.on('seeking', (t: number) => {
      currentTime.value = t;
      projectStore.updateCurrentTime(t);
      updatePlayheadDirect(t);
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

  function validatePeaks(value: unknown): number[] {
    if (!Array.isArray(value) || value.length === 0 || value.some(peak =>
      typeof peak !== 'number' || !Number.isFinite(peak))) {
      throw new Error('Waveform peaks must be a non-empty array of finite numbers.');
    }
    return value as number[];
  }

  async function fetchRemotePeaks(waveformUrl: string): Promise<{ peaks: number[]; duration: number }> {
    const response = await fetch(waveformUrl);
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
      await wavesurfer.getRenderer().render(peaksToBuffer(peaks, seconds));
    } catch (error) {
      console.warn('Could not draw the waveform from peaks:', error);
    }
  }

  /** Peaks let WaveSurfer skip fetch+decode, so remote audio starts at once. */
  async function loadWithPeaks(streamUrl: string, peaks: number[], seconds: number) {
    if (!wavesurfer) return;
    await wavesurfer.load(streamUrl, [peaks], seconds > 0 ? seconds : undefined);
    await renderPeaks(peaks, seconds > 0 ? seconds : wavesurfer.getDuration());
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

  /**
   * A streamed recitation plays before its audio is decoded. Decode it once in
   * the background, draw the real samples and remember peaks for next time.
   */
  async function refineStreamedPeaks(streamUrl: string) {
    if (refineInFlight.has(streamUrl)) return;
    refineInFlight.add(streamUrl);
    try {
      const response = await fetch(streamUrl);
      if (!response.ok) return;
      const bytes = await response.arrayBuffer();
      const AudioContextCtor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioContextCtor) return;
      const context = new AudioContextCtor();
      try {
        const buffer = await context.decodeAudioData(bytes);
        const channel = buffer.getChannelData(0);
        const seconds = Number(buffer.duration.toFixed(3));
        projectStore.recordPeaksForAudioUrl(streamUrl, downsamplePeaks(channel, peakCountFor(seconds)), seconds);
        if (currentlyLoadedAudioUrl === streamUrl && wavesurfer) {
          duration.value = seconds;
          await wavesurfer.getRenderer().render(channelToBuffer(channel, buffer.sampleRate, seconds));
        }
      } finally {
        void context.close().catch(() => {});
      }
    } catch (error) {
      console.warn('Audio is streaming, but its precise waveform could not be decoded:', error);
    } finally {
      refineInFlight.delete(streamUrl);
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

  /** Desktop: FFmpeg peaks are the cheapest known waveform for a native file. */
  async function loadNativePeaks(streamUrl: string, nativePath: string) {
    try {
      const seconds = (await getDuration(nativePath)) / 1000;
      if (seconds > 0) duration.value = seconds;
      const peaks = await getAudioWaveform(nativePath);
      if (peaks.length >= 2) await loadWithPeaks(streamUrl, peaks, seconds || peaks.length / 100);
      else await wavesurfer?.load(streamUrl);
    } catch (error) {
      console.warn('Native waveform peaks unavailable:', error);
      await wavesurfer?.load(streamUrl);
    }
  }

  /** Remote: use stored/remote peaks, else the word timings until audio decodes. */
  async function loadRemoteFromPeaks(streamUrl: string, waveformUrl: string | null | undefined, seconds: number) {
    const remote = waveformUrl ? await fetchCachedPeaks(waveformUrl) : null;
    const peaks = remote?.peaks;
    const total = seconds || remote?.duration || 0;
    if (peaks && peaks.length >= 2) {
      await loadWithPeaks(streamUrl, peaks, total);
      return;
    }
    const approximate = approximatePeaksFromTimings(projectStore.activeSurah.value, total);
    if (approximate) {
      await loadWithPeaks(streamUrl, approximate, total);
      void refineStreamedPeaks(streamUrl);
    } else {
      await wavesurfer?.load(streamUrl);
    }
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
    if (inFlightLoadUrl === streamUrl) return;
    inFlightLoadUrl = streamUrl;
    currentlyLoadedAudioUrl = streamUrl;

    const surah = projectStore.activeSurah.value;
    const storedPeaks = precomputedPeaks?.length ? precomputedPeaks : surah?.peaks;
    const seconds = knownDuration ?? surah?.audio_duration_seconds ?? 0;
    const nativePath = filePath?.trim() ?? '';
    const isNativeFile = isTauriEnvironment()
      && nativePath.length > 0
      && !/^(blob|data|https?):/.test(nativePath);

    try {
      if (!/^https?:/i.test(streamUrl)) {
        // Local audio decodes in milliseconds and yields its real waveform.
        await wavesurfer.load(streamUrl);
      } else if (storedPeaks && storedPeaks.length >= 2) {
        await loadWithPeaks(streamUrl, storedPeaks, seconds);
        if (storedPeaks.length < seconds * COARSE_PEAKS_PER_SECOND) {
          void refineStreamedPeaks(streamUrl);
        }
      } else if (isNativeFile) {
        await loadNativePeaks(streamUrl, nativePath);
      } else {
        await loadRemoteFromPeaks(streamUrl, waveformUrl, seconds);
      }
      hasAudioLoaded.value = true;
    } catch (loadError) {
      if (!(loadError instanceof Error && loadError.name === 'AbortError')) {
        console.error('Failed to load audio:', loadError);
      }
    } finally {
      if (inFlightLoadUrl === streamUrl) inFlightLoadUrl = null;
    }
  }

  function togglePlay() {
    if (!wavesurfer) return;
    const media = (wavesurfer as any).getMediaElement?.();
    const hasSource = !!(media?.src || currentlyLoadedAudioUrl);
    if (!hasSource) return;

    if (!hasAudioLoaded.value && wavesurfer.getDuration() > 0) {
      hasAudioLoaded.value = true;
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
  }

  function updateZoom() {
    if (!wavesurfer) return;
    wavesurfer.zoom(zoomLevel.value);
    projectStore.zoomPxPerSec.value = zoomLevel.value;
    syncTrackScroll();
  }

  const SPEED_PRESETS = [0.5, 0.65, 0.75, 0.85, 1.0, 1.15, 1.25, 1.5, 1.75, 2.0];

  function changePlaybackRate() {
    if (!wavesurfer) return;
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

    wavesurfer.setTime(clampStart);
    currentTime.value = clampStart;
    projectStore.updateCurrentTime(clampStart);
    updatePlayheadDirect(clampStart);
    wavesurfer.play();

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
    currentScrollLeft,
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
    handleThemeChanged,
    stopPlaybackClock,
    destroy,
  };
}
