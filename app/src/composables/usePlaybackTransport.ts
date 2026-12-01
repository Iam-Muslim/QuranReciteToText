import { ref, type Ref } from 'vue';
import WaveSurfer from 'wavesurfer.js';
import MinimapPlugin from 'wavesurfer.js/dist/plugins/minimap.esm.js';
import { projectStore } from '../services/projectStore';
import { isTauriEnvironment, getAudioStreamUrl, getAudioWaveform, getDuration } from '../services/api';
import type { AlignedWord, SurahItem } from '../types/aligner';

// In-Memory Waveform Peaks Cache
const peaksCache = new Map<string, { peaks: number[]; duration: number; url: string }>();
const PEAK_BUCKETS = 1200;
const refineInFlight = new Set<string>();

/**
 * The timeline runs at ~120 px/s, so a fixed low peak count turns the waveform
 * into blocks. Scale the resolution with the recitation and keep it bounded.
 */
function peakCountFor(duration: number, scale = 1): number {
  if (!(duration > 0)) return PEAK_BUCKETS;
  return Math.max(600, Math.min(12000, Math.round(duration * 20 * scale)));
}

/**
 * Low-rate signed copy of the decoded audio (4 kHz is plenty for a 120 px/s
 * timeline). The renderer draws real samples from it, so the waveform keeps its
 * texture instead of flattening into peak blocks.
 */
function toDisplayBuffer(channel: Float32Array, sampleRate: number, duration: number, targetRate = 4000): AudioBuffer {
  const stride = Math.max(1, Math.round(sampleRate / targetRate));
  const length = Math.max(1, Math.floor(channel.length / stride));
  const data = new Float32Array(length);
  for (let index = 0; index < length; index++) data[index] = channel[index * stride];
  return {
    duration,
    length,
    sampleRate: sampleRate / stride,
    numberOfChannels: 1,
    getChannelData: () => data,
    copyFromChannel: () => {},
    copyToChannel: () => {},
  } as unknown as AudioBuffer;
}

function downsamplePeaks(channel: Float32Array, buckets = PEAK_BUCKETS): number[] {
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
  buckets = peakCountFor(durationSeconds, 2),
): number[] | null {
  if (!surah || !(durationSeconds > 0)) return null;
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
  let approximatePeaksUrl: string | null = null;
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
      // Peaks are absolute amplitudes; auto-normalising a viewport turns a loud
      // sustained passage into a solid block.
      normalize: false,
      minPxPerSec: zoomLevel.value,
      autoScroll: true,
      autoCenter: true,
      hideScrollbar: true,
      dragToSeek: true,
      plugins: [minimapPlugin],
    });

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

  /**
   * A streamed remote recitation can play before its waveform is known. Decode
   * it once in the background, then swap the approximate envelope for the real
   * peaks and remember them for the next open.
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
        peaksCache.set(streamUrl, {
          peaks: downsamplePeaks(channel, peakCountFor(seconds, 2)),
          duration: seconds,
          url: streamUrl,
        });
        projectStore.recordPeaksForAudioUrl(streamUrl, downsamplePeaks(channel, peakCountFor(seconds)), seconds);
        if (currentlyLoadedAudioUrl === streamUrl && wavesurfer) {
          approximatePeaksUrl = null;
          duration.value = seconds;
          const display = toDisplayBuffer(channel, buffer.sampleRate, seconds);
          // Render the decoded samples directly: peaks alone look like blocks at
          // this zoom. `decodedData` keeps zoom re-renders on the same samples.
          (wavesurfer as unknown as { decodedData: AudioBuffer }).decodedData = display;
          await wavesurfer.getRenderer().render(display);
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

  /** Keep decoded peaks with the surah so exports (and Hugging Face) stay fast to reopen. */
  function persistDecodedPeaks() {
    if (approximatePeaksUrl !== null && approximatePeaksUrl === currentlyLoadedAudioUrl) return;
    const surah = projectStore.activeSurah.value;
    if (!surah || !wavesurfer) return;
    try {
      // A synthetic peaks buffer has exactly as many samples as its peak array;
      // only a real decode can provide a sharper waveform than what we have.
      const decoded = wavesurfer.getDecodedData();
      if (!decoded || decoded.length <= Math.max(1, surah.peaks?.length ?? 0) * 2) return;
      const seconds = wavesurfer.getDuration();
      const [peaks] = wavesurfer.exportPeaks({ channels: 1, maxLength: peakCountFor(seconds) });
      if (peaks && peaks.length > 0) projectStore.recordAudioPeaks(peaks, seconds);
    } catch (error) {
      console.warn('Could not capture waveform peaks for reuse:', error);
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

    try {
      const directPeaks = precomputedPeaks && precomputedPeaks.length > 0
        ? precomputedPeaks
        : projectStore.activeSurah.value?.peaks;

      if (directPeaks && directPeaks.length > 0) {
        const explicitDuration = knownDuration ?? projectStore.activeSurah.value?.audio_duration_seconds ?? 0;
        if (explicitDuration > 0) duration.value = explicitDuration;
        peaksCache.set(streamUrl, { peaks: directPeaks, duration: explicitDuration, url: streamUrl });
        await wavesurfer.load(
          streamUrl,
          [directPeaks],
          explicitDuration > 0 ? explicitDuration : undefined,
        );
        hasAudioLoaded.value = true;
        return;
      }

      const cached = peaksCache.get(streamUrl);
      if (cached) {
        duration.value = cached.duration;
        await wavesurfer.load(cached.url, [cached.peaks], cached.duration);
        hasAudioLoaded.value = true;
        return;
      }

      let peaksData: number[] | null = null;
      let durationSeconds: number | null = knownDuration ?? null;

      if (waveformUrl && !peaksCache.has(waveformUrl)) {
        try {
          const remote = await fetchRemotePeaks(waveformUrl);
          peaksData = remote.peaks;
          if (remote.duration > 0) durationSeconds = remote.duration;
          peaksCache.set(waveformUrl, { peaks: remote.peaks, duration: remote.duration, url: streamUrl });
        } catch (error) {
          console.warn('Could not load waveform peaks:', error);
        }
      }

      const nativePath = filePath?.trim() ?? '';
      const isNativeFile = isTauriEnvironment()
        && nativePath.length > 0
        && !/^(blob|data|https?):/.test(nativePath);

      if (isNativeFile) {
        try {
          durationSeconds = (await getDuration(nativePath)) / 1000;
          duration.value = durationSeconds;
        } catch (error) {
          console.warn('Exact audio duration unavailable:', error);
        }

        try {
          peaksData = await getAudioWaveform(nativePath);
          durationSeconds = peaksData.length / 100;
          duration.value = durationSeconds;
          peaksCache.set(streamUrl, { peaks: peaksData, duration: durationSeconds, url: streamUrl });
        } catch (error) {
          console.warn('Native waveform peaks unavailable:', error);
        }
      }

      if (peaksData && durationSeconds !== null && durationSeconds > 0) {
        await wavesurfer.load(streamUrl, [peaksData], durationSeconds);
      } else if (/^https?:/i.test(streamUrl)) {
        const streamDuration = durationSeconds
          ?? projectStore.activeSurah.value?.audio_duration_seconds
          ?? 0;
        const approximate = approximatePeaksFromTimings(projectStore.activeSurah.value, streamDuration);
        if (approximate) {
          // Peaks make WaveSurfer skip its fetch+decode step, so the audio element
          // streams the file while the waveform draws immediately.
          approximatePeaksUrl = streamUrl;
          duration.value = streamDuration;
          await wavesurfer.load(streamUrl, [approximate], streamDuration);
          void refineStreamedPeaks(streamUrl);
        } else {
          await wavesurfer.load(streamUrl);
        }
      } else {
        await wavesurfer.load(streamUrl);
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
