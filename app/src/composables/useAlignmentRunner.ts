import { ref, computed, nextTick, type Ref } from 'vue';
import { projectStore } from '../services/projectStore';
import {
  runAlign,
  stopAlign,
  pauseAlign,
  resumeAlign,
  scanAudioDir,
  getAudioStreamUrl,
  isTauriEnvironment,
  audioTimestampStretchMs,
  normalizeAudioTimestamps,
} from '../services/api';
import { normalizeRiwayahKey } from '../services/RiwayahProvider';
import { isRecord } from '../services/jsonGuards';
import { runWebAlignment, stopWebAlignment } from '../services/webAligner';
import type { AlignEvent, AlignPrepEvent, AlignmentProgressEvent } from '../types/aligner';
import { open as openDialog } from '@tauri-apps/plugin-dialog';

export interface QueueItem {
  id: string;
  name: string;
  path: string;
  size: number;
  file?: File;
  status: 'pending' | 'aligning' | 'completed' | 'error';
  errorMessage?: string;
  /** Surahs committed to the project by this audio, shown as soon as they save. */
  completedSurahs?: number[];
}

export interface ScannedAudioFile {
  name: string;
  rel_path: string;
  full_path: string;
  size: number;
}

export interface LogEntry {
  text: string;
  type: 'info' | 'success' | 'warn' | 'error';
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string' && error.length > 0) return error;
  return 'Unknown error';
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(messageOf(error));
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function isAbsolutePath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('/') || value.startsWith('\\\\');
}

function nativePathOf(file: File): string {
  const path = (file as File & { path?: unknown }).path;
  if (typeof path !== 'string' || !isAbsolutePath(path)) {
    throw new Error(`"${file.name}" has no native file path. Choose audio through the Browse button.`);
  }
  return path;
}

function parseScannedFiles(payload: unknown): ScannedAudioFile[] {
  if (!isRecord(payload) || !Array.isArray(payload.audio_files)) {
    throw new Error('Folder scan returned an invalid response.');
  }

  return payload.audio_files.map((raw, index) => {
    if (!isRecord(raw)) {
      throw new Error(`Folder scan entry ${index + 1} is invalid.`);
    }
    const name = raw.name;
    const relPath = raw.rel_path;
    const fullPath = raw.path;
    const size = raw.size;
    if (typeof name !== 'string' || name.length === 0) {
      throw new Error(`Folder scan entry ${index + 1} has no name.`);
    }
    if (typeof relPath !== 'string' || relPath.length === 0) {
      throw new Error(`Folder scan entry ${index + 1} has no relative path.`);
    }
    if (typeof fullPath !== 'string' || !isAbsolutePath(fullPath)) {
      throw new Error(`Folder scan entry ${index + 1} has no absolute path.`);
    }
    if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) {
      throw new Error(`Folder scan entry ${index + 1} has an invalid size.`);
    }
    return {
      name,
      rel_path: relPath,
      full_path: fullPath.replace(/\\/g, '/'),
      size,
    };
  });
}

/** The engine can print for hours; older lines are dropped so the log never fills memory. */
const MAX_LOG_LINES = 2000;

export function useAlignmentRunner(
  isRunning: Ref<boolean>,
  isComplete: Ref<boolean>,
  isAborted: Ref<boolean>,
  errorMessage: Ref<string>,
  selectedRiwayah: Ref<string>,
  fastMode: Ref<boolean>,
  consoleBoxRef: Ref<HTMLElement | null>,
  onSingleSuccessCallback?: () => void,
  letterTiming?: Ref<boolean>,
) {
  let alignEventUnlisten: (() => void) | null = null;
  let alignPrepUnlisten: (() => void) | null = null;
  let elapsedTimer: ReturnType<typeof setInterval> | null = null;
  let nextQueueId = 1;
  /** Bumped by every batch, so a stopped batch that is still winding down never touches the next one. */
  let batchSequence = 0;
  /** File of the project this batch belongs to; another project may be opened while it runs. */
  let batchProjectFile: string | undefined;
  /** Totals of that project, once a result was saved into it while another one was open. */
  const storedElsewhere = ref<{ fileName: string; surahCount: number; wordCount: number } | null>(null);
  /** Rejects the in-flight run so a stopped batch can never hang forever. */
  let abortRunning: ((error: Error) => void) | null = null;
  /**
   * Pause/resume IPC calls are serialized: a rapid Pause→Resume click must
   * never let the native freeze land *after* the thaw. The queue guarantees
   * the last requested state is always the last one applied.
   */
  let pauseTransition: Promise<unknown> = Promise.resolve();

  const currentStage = ref<'idle' | 'loading' | 'vad' | 'transcribing' | 'aligning' | 'matching' | 'completed'>('idle');
  const progressPercent = ref(0);
  const speedX = ref(0);
  const statusMessage = ref('Ready');
  const runStartedAt = ref(0);
  const elapsedSeconds = ref(0);
  const isPaused = ref(false);
  let pausedAtMs = 0;

  const consoleLogs = ref<LogEntry[]>([]);
  const showLogs = ref(false);

  const filesQueue = ref<QueueItem[]>([]);
  const currentQueueIndex = ref(0);

  const dirPath = ref('');
  const isScanningDir = ref(false);
  const dirScanError = ref('');
  const scannedFiles = ref<ScannedAudioFile[]>([]);

  const elapsedLabel = computed(() => {
    if (!isRunning.value || elapsedSeconds.value <= 0) return '';
    const total = elapsedSeconds.value;
    if (total < 60) return `${total}s`;
    const minutes = Math.floor(total / 60);
    const seconds = total % 60;
    return `${minutes}:${seconds.toString().padStart(2, '0')}`;
  });

  const progressIndeterminate = computed(() =>
    isRunning.value
    && (currentStage.value === 'idle' || currentStage.value === 'loading' || currentStage.value === 'vad'),
  );

  const currentProcessingFileName = computed(() => {
    const item = filesQueue.value[currentQueueIndex.value];
    return item ? item.name : '';
  });

  const currentStageLabel = computed(() => {
    switch (currentStage.value) {
      case 'loading': return 'Initializing engine';
      case 'vad': return 'Voice Detection';
      case 'transcribing': return `ASR Transcription ${speedX.value > 0 ? `(${speedX.value.toFixed(1)}x)` : ''}`;
      case 'aligning': return 'Neural Alignment';
      case 'matching': return 'Quran Matching';
      case 'completed': return 'Completed';
      default: return 'Processing';
    }
  });

  const scannedTotalBytes = computed(() => scannedFiles.value.reduce((total, file) => total + file.size, 0));
  const queueTotalBytes = computed(() => filesQueue.value.reduce((total, item) => total + item.size, 0));

  function startElapsedTimer() {
    stopElapsedTimer();
    runStartedAt.value = Date.now();
    elapsedSeconds.value = 0;
    elapsedTimer = setInterval(() => {
      if (isPaused.value) return;
      elapsedSeconds.value = Math.floor((Date.now() - runStartedAt.value) / 1000);
    }, 1000);
  }

  function stopElapsedTimer() {
    if (elapsedTimer === null) return;
    clearInterval(elapsedTimer);
    elapsedTimer = null;
  }

  function cleanupListeners() {
    if (alignEventUnlisten !== null) {
      alignEventUnlisten();
      alignEventUnlisten = null;
    }
    if (alignPrepUnlisten !== null) {
      alignPrepUnlisten();
      alignPrepUnlisten = null;
    }
  }

  function addLog(text: string, type: LogEntry['type'] = 'info') {
    consoleLogs.value.push({ text, type });
    if (consoleLogs.value.length > MAX_LOG_LINES) {
      consoleLogs.value.splice(0, consoleLogs.value.length - MAX_LOG_LINES);
    }
    if (type === 'error') showLogs.value = true;
    nextTick(() => {
      if (consoleBoxRef.value) {
        consoleBoxRef.value.scrollTop = consoleBoxRef.value.scrollHeight;
      }
    });
  }

  function requireDesktop() {
    if (!isTauriEnvironment()) {
      throw new Error('Alignment is only available in the Quran Recite Studio desktop application.');
    }
  }

  async function pickDirectory() {
    isScanningDir.value = true;
    dirScanError.value = '';
    try {
      requireDesktop();
      const selected = await openDialog({
        directory: true,
        multiple: false,
        title: 'Select Folder Containing Quran Recitations',
      });
      if (typeof selected !== 'string') return;
      dirPath.value = selected;
      await scanDirectory();
    } catch (error) {
      if (!isAbortError(error)) dirScanError.value = messageOf(error);
    } finally {
      isScanningDir.value = false;
    }
  }

  async function scanDirectory() {
    const directory = dirPath.value.trim();
    if (directory.length === 0) {
      dirScanError.value = 'Enter a folder path.';
      return;
    }

    isScanningDir.value = true;
    dirScanError.value = '';
    scannedFiles.value = [];

    try {
      requireDesktop();
      scannedFiles.value = parseScannedFiles(await scanAudioDir(directory));
      if (scannedFiles.value.length === 0) {
        dirScanError.value = 'No audio files found in directory.';
      }
    } catch (error) {
      dirScanError.value = messageOf(error);
    } finally {
      isScanningDir.value = false;
    }
  }

  async function triggerFilePick() {
    if (!isTauriEnvironment()) {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = 'audio/*,.mp3,.wav,.m4a,.ogg,.flac,.aac,.opus';
      input.multiple = true;
      input.onchange = () => {
        if (input.files && input.files.length > 0) {
          addFilesToQueue(Array.from(input.files));
        }
      };
      input.click();
      return;
    }

    try {
      requireDesktop();
      const selected = await openDialog({
        directory: false,
        multiple: true,
        title: 'Select Recitation Audio Files',
        filters: [{ name: 'Audio Files', extensions: ['mp3', 'wav', 'm4a', 'ogg', 'flac', 'aac', 'opus'] }],
      });
      if (!selected) return;

      const paths = Array.isArray(selected) ? selected : [selected];
      for (const path of paths) {
        if (typeof path !== 'string' || !isAbsolutePath(path)) {
          throw new Error('File picker returned an invalid path.');
        }
      }
      addQueueItems(paths.map(path => ({
        name: path.split(/[\\/]/).pop() ?? path,
        path: path.replace(/\\/g, '/'),
        size: 0,
      })));
    } catch (error) {
      if (!isAbortError(error)) {
        errorMessage.value = messageOf(error);
        addLog(`Could not choose audio: ${errorMessage.value}`, 'error');
      }
    }
  }

  function onDropFiles(event: DragEvent) {
    const files = event.dataTransfer?.files;
    if (!files || files.length === 0) return;
    addFilesToQueue(Array.from(files));
  }

  function addFilesToQueue(files: File[]) {
    if (!isTauriEnvironment()) {
      addQueueItems(files.map(file => ({
        name: file.name,
        path: file.name,
        size: file.size,
        file,
      })));
      return;
    }

    const items: Array<{ name: string; path: string; size: number; file?: File }> = [];
    for (const file of files) {
      try {
        items.push({ name: file.name, path: nativePathOf(file), size: file.size });
      } catch (error) {
        errorMessage.value = messageOf(error);
        addLog(errorMessage.value, 'error');
      }
    }
    addQueueItems(items);
  }

  function addQueueItems(items: Array<{ name: string; path: string; size: number; file?: File }>) {
    for (const item of items) {
      filesQueue.value.push({
        id: `queue-${nextQueueId++}`,
        name: item.name,
        path: item.path,
        size: item.size,
        file: item.file,
        status: 'pending',
      });
    }
  }

  function removeQueueItem(index: number) {
    filesQueue.value.splice(index, 1);
  }

  function clearQueue() {
    filesQueue.value = [];
  }

  /** Holds the batch before the next file while the user has paused. */
  function waitWhilePaused(): Promise<void> {
    if (!isPaused.value) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const tick = () => {
        if (!isPaused.value || isAborted.value) resolve();
        else setTimeout(tick, 120);
      };
      tick();
    });
  }

  function enqueuePauseTransition(task: () => Promise<void>): Promise<void> {
    const run = pauseTransition.then(task, task);
    pauseTransition = run.catch(() => undefined);
    return run;
  }

  function pauseBatch(): Promise<void> {
    if (!isRunning.value || isPaused.value) return Promise.resolve();

    // Flip the UI first so the queue cannot start another file while the
    // native pause command is in flight.
    isPaused.value = true;
    pausedAtMs = Date.now();
    if (!isTauriEnvironment()) {
      statusMessage.value = 'Paused — the queue will hold after the current file.';
      addLog('Queue paused at the next file boundary.', 'info');
      return Promise.resolve();
    }
    statusMessage.value = 'Pausing alignment safely…';
    addLog('Pause requested — freezing the active step without discarding data.', 'info');

    return enqueuePauseTransition(async () => {
      // A resume or stop may have arrived before this task ran.
      if (!isPaused.value) return;

      try {
        const suspended = await pauseAlign();
        if (!isPaused.value || isAborted.value) {
          // Resume/stop won the race after the native call started: thaw the
          // worker so it can never be left frozen in the background.
          await resumeAlign().catch(() => false);
          return;
        }
        statusMessage.value = suspended
          ? 'Paused — the engine is frozen in place. Resume continues from the exact point.'
          : 'Paused — the queue is waiting at a safe point.';
        addLog(
          suspended
            ? 'Engine frozen in place. All partial work is preserved.'
            : 'Queue paused at the file boundary.',
          'success',
        );
      } catch (error) {
        if (!isPaused.value || isAborted.value) return;
        // Even if the OS freeze is unavailable, the queue still stops safely at
        // the next file boundary; nothing is restarted or discarded.
        statusMessage.value = 'Paused — the queue will stop at the next safe point.';
        addLog(`Engine could not be frozen mid-step; pausing at the next boundary. ${messageOf(error)}`, 'warn');
      }
    });
  }

  function resumeBatch(): Promise<void> {
    if (!isRunning.value || !isPaused.value) return Promise.resolve();

    if (!isTauriEnvironment()) {
      if (pausedAtMs > 0) runStartedAt.value += Date.now() - pausedAtMs;
      pausedAtMs = 0;
      isPaused.value = false;
      addLog('Queue resumed.', 'success');
      return Promise.resolve();
    }

    statusMessage.value = 'Resuming alignment…';
    return enqueuePauseTransition(async () => {
      if (!isPaused.value) return;

      try {
        const resumed = await resumeAlign();
        if (!isPaused.value) return;
        if (pausedAtMs > 0) {
          runStartedAt.value += Date.now() - pausedAtMs;
        }
        pausedAtMs = 0;
        isPaused.value = false;
        addLog(
          resumed
            ? 'Alignment resumed exactly where it paused.'
            : 'Queue resumed.',
          'success',
        );
      } catch (error) {
        pausedAtMs = 0;
        isPaused.value = false;
        errorMessage.value = `Could not resume the alignment engine: ${messageOf(error)}`;
        addLog(errorMessage.value, 'error');
        // A frozen worker that cannot be thawed would leave the batch hanging.
        // Stopping preserves every surah that was already committed.
        stopBatch();
      }
    });
  }

  function stopBatch() {
    isPaused.value = false;
    pausedAtMs = 0;
    isAborted.value = true;
    if (!isTauriEnvironment()) {
      stopWebAlignment();
    } else {
      // Thaw before the force-kill so even a suspended worker is guaranteed to
      // terminate; stop_align still runs if resuming reports an error.
      resumeAlign()
        .catch(() => false)
        .finally(() => {
          stopAlign().catch(error => addLog(`Could not stop alignment: ${messageOf(error)}`, 'warn'));
        });
    }
    abortRunning?.(new Error('Stopped by user'));
    cleanupListeners();

    for (let index = currentQueueIndex.value; index < filesQueue.value.length; index++) {
      const item = filesQueue.value[index];
      if (item.status === 'pending' || item.status === 'aligning') {
        item.status = 'error';
        item.errorMessage = 'Stopped by user';
      }
    }
    isRunning.value = false;
    statusMessage.value = 'Batch alignment stopped by user.';
    addLog('Batch alignment stopped by user.', 'warn');
  }

  function executeAlignment(item: QueueItem): Promise<void> {
    if (!isTauriEnvironment()) {
      if (!item.file) {
        return Promise.reject(new Error(`"${item.name}" is missing its browser File reference.`));
      }
      return runAlignmentWeb(item.file, item);
    }
    requireDesktop();
    return runAlignmentTauri(item.path);
  }

  async function runAlignmentWeb(file: File, queueItem: QueueItem): Promise<void> {
    const { result, durationSeconds, realTimeFactor } = await runWebAlignment(
      file,
      normalizeRiwayahKey(selectedRiwayah.value).toLowerCase(),
      {
        onProgress: (data) => handleProgressEvent(data),
        onLog: (text, type) => addLog(text, type ?? 'info'),
      },
    );

    if (isAborted.value) throw new Error('Stopped by user');
    if (projectStore.project?.settings) {
      projectStore.project.settings.riwayah = selectedRiwayah.value;
    }

    const blobUrl = URL.createObjectURL(file);
    const ingested = projectStore.loadAlignedSurah(
      result,
      file.name,
      blobUrl,
      durationSeconds,
      false,
      { autosave: false },
    );
    if (!ingested) {
      URL.revokeObjectURL(blobUrl);
      throw new Error('Alignment result contained no usable surah data.');
    }
    for (const warning of ingested.warnings) addLog(warning, 'warn');

    currentStage.value = 'completed';
    progressPercent.value = 100;
    statusMessage.value = 'Saving aligned surahs…';
    const saved = await projectStore.saveActiveProject();
    if (isAborted.value) return;

    const surahNumbers = ingested.surahs
      .map(surah => surah.surah_number)
      .filter((num): num is number => typeof num === 'number');
    queueItem.completedSurahs = [
      ...new Set([...(queueItem.completedSurahs ?? []), ...surahNumbers]),
    ];
    const label = surahNumbers.length === 1
      ? `Surah ${surahNumbers[0]}`
      : `${surahNumbers.length} surahs`;
    addLog(
      saved
        ? `${label} aligned in browser (${realTimeFactor.toFixed(2)}× RTF) and saved.`
        : `${label} aligned in browser (${realTimeFactor.toFixed(2)}× RTF); save pending.`,
      saved ? 'success' : 'warn',
    );
    statusMessage.value = `Alignment complete (${realTimeFactor.toFixed(2)}× RTF)!`;
    projectStore.currentTab.value = 'studio';
  }

  async function runAlignmentTauri(audioPath: string): Promise<void> {
    cleanupListeners();

    const { listen } = await import('@tauri-apps/api/event');

    let resolveCompletion!: () => void;
    let rejectCompletion!: (error: Error) => void;
    let settled = false;
    const completion = new Promise<void>((resolve, reject) => {
      resolveCompletion = resolve;
      rejectCompletion = reject;
    });
    // Stop can reject this before the code below is waiting for it.
    completion.catch(() => undefined);

    // One settle point: complete, error and stop can race, and the second
    // event must never re-settle the promise or leak listeners.
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      abortRunning = null;
      cleanupListeners();
      if (error) rejectCompletion(error);
      else resolveCompletion();
    };
    abortRunning = error => finish(error);

    alignEventUnlisten = await listen<AlignEvent>('align-event', async (event) => {
      const payload = event.payload;
      if (payload.type === 'complete' && payload.audio_path.length === 0) {
        finish(new Error('Alignment completed without an audio path.'));
        return;
      }

      try {
        await handleAlignEvent(payload);
      } catch (error) {
        finish(asError(error));
        return;
      }

      if (payload.type === 'complete') finish();
      else if (payload.type === 'error') finish(new Error(payload.message));
    });

    alignPrepUnlisten = await listen<AlignPrepEvent>('align-prep', (event) => {
      const data = event.payload;
      if (data.stage !== 'normalize') return;

      const percent = finiteNumber(data.percent);
      currentStage.value = 'loading';
      if (typeof data.message === 'string' && data.message.length > 0) {
        statusMessage.value = data.message;
      } else {
        statusMessage.value = percent === undefined
          ? 'Normalizing audio timestamps…'
          : `Normalizing audio timestamps… ${percent.toFixed(0)}%`;
      }
      if (percent !== undefined) {
        progressPercent.value = Math.max(progressPercent.value, 2 + clamp(percent, 0, 100) * 0.13);
      }
    });

    try {
      currentStage.value = 'loading';
      statusMessage.value = 'Checking audio timestamps…';
      progressPercent.value = Math.max(progressPercent.value, 2);
      try {
        const stretchMs = await audioTimestampStretchMs(audioPath);
        if (stretchMs > 500) {
          addLog(`Audio PTS stretch detected (${stretchMs}ms). Normalizing timestamps to prevent drift…`, 'warn');
          statusMessage.value = 'Normalizing audio timestamps…';
          await normalizeAudioTimestamps(audioPath);
          addLog('Audio timestamps normalized successfully.', 'success');
        }
      } catch (error) {
        addLog(`Timestamp pre-check skipped: ${messageOf(error)}`, 'warn');
      }

      // `settled` also covers a stop followed at once by a new batch. A
      // stopped file must fail here, or it would be listed as completed.
      if (isAborted.value || settled) throw new Error('Stopped by user');

      // A pause requested during timestamp normalization holds here, before
      // the engine is dispatched, so the file starts only after resume.
      await waitWhilePaused();
      if (isAborted.value || settled) throw new Error('Stopped by user');

      statusMessage.value = 'Launching alignment engine…';
      await runAlign({
        audio_path: audioPath,
        fast: fastMode.value,
        qiraat: normalizeRiwayahKey(selectedRiwayah.value).toLowerCase(),
        letter_timing: letterTiming ? letterTiming.value : true,
      });

      // Covers the tiny window where pause landed while the worker was still
      // starting. The transition queue keeps this from racing a resume/stop.
      if (isPaused.value && !isAborted.value) {
        await enqueuePauseTransition(async () => {
          if (!isPaused.value || isAborted.value) return;
          await pauseAlign().catch(() => false);
          if (!isPaused.value) await resumeAlign().catch(() => false);
        });
      }

      await completion;
    } catch (error) {
      // Once settled, the listeners may already belong to the next batch.
      if (!settled) {
        abortRunning = null;
        cleanupListeners();
      }
      throw error;
    }
  }

  /**
   * Another project was opened while this audio was being aligned: save the
   * result into the project the batch was started in, not into the open one.
   */
  async function storeInBatchProject(result: unknown, audioPath: string): Promise<boolean> {
    const fileName = batchProjectFile;
    if (!fileName || projectStore.project.file_name === fileName) return false;
    const queueItem = filesQueue.value[currentQueueIndex.value];
    const stored = await projectStore.addAlignedSurahsToStoredProject(
      fileName,
      result,
      audioPath,
      getAudioStreamUrl(audioPath),
      selectedRiwayah.value,
    );
    if (!stored) return false;
    storedElsewhere.value = { fileName, surahCount: stored.surahCount, wordCount: stored.wordCount };
    for (const warning of stored.warnings) addLog(warning, 'warn');
    if (queueItem) queueItem.completedSurahs = stored.surahs.map(surah => surah.surah_number);
    currentStage.value = 'completed';
    progressPercent.value = 100;
    statusMessage.value = 'Alignment complete!';
    addLog(`Saved to "${fileName.replace(/\.qproj$/i, '')}", the project this batch was started in.`, 'success');
    return true;
  }

  async function handleAlignEvent(event: AlignEvent) {
    if (event.type === 'start') {
      currentStage.value = 'loading';
      progressPercent.value = Math.max(progressPercent.value, 2);
      statusMessage.value = 'Starting alignment engine…';
      addLog(event.audio ? `Engine starting: ${event.audio}` : 'Engine starting…', 'info');
      return;
    }

    if (event.type === 'stderr') {
      addLog(event.text, 'warn');
      return;
    }

    if (event.type === 'error') {
      errorMessage.value = event.message;
      addLog(`Alignment error: ${event.message}`, 'error');
      return;
    }

    if (event.type === 'progress') {
      handleProgressEvent(event.data);
      return;
    }

    if (!event.result) {
      throw new Error('Alignment completed without result data.');
    }

    const audioPath = event.audio_path;
    if (await storeInBatchProject(event.result, audioPath)) return;
    if (projectStore.project?.settings) {
      projectStore.project.settings.riwayah = selectedRiwayah.value;
    }
    // Non-strict: the engine's own output is repaired/skipped word by word
    // instead of being rejected as a whole.
    const ingested = projectStore.loadAlignedSurah(
      event.result,
      audioPath,
      getAudioStreamUrl(audioPath),
      undefined,
      false,
      { autosave: false },
    );
    if (!ingested) {
      throw new Error('Alignment result contained no usable surah data.');
    }
    for (const warning of ingested.warnings) addLog(warning, 'warn');

    // Commit the finished audio immediately, before the optional
    // per-surah MP3 split. A crash or close during post-processing can
    // then never lose the alignment result itself.
    currentStage.value = 'completed';
    progressPercent.value = 100;
    statusMessage.value = 'Saving aligned surahs…';
    const saved = await projectStore.saveActiveProject();
    if (isAborted.value) return;
    batchProjectFile = projectStore.project.file_name;

    const queueItem = filesQueue.value[currentQueueIndex.value];
    const surahNumbers = ingested.surahs
      .map(surah => surah.surah_number)
      .filter((num): num is number => typeof num === 'number');
    const markCommitted = () => {
      if (queueItem) {
        queueItem.completedSurahs = [
          ...new Set([...(queueItem.completedSurahs ?? []), ...surahNumbers]),
        ];
      }
      const label = surahNumbers.length === 1
        ? `Surah ${surahNumbers[0]}`
        : `${surahNumbers.length} surahs`;
      addLog(`${label} saved to the project.`, 'success');
    };
    if (saved) markCommitted();
    else addLog('Alignment finished, but this audio could not be saved yet. It will retry before the batch ends.', 'warn');

    if (ingested.surahs.length > 1) {
      statusMessage.value = 'Splitting audio into per-surah MP3 files…';
      // The split owns its own save (only when it actually changed
      // surah audio), so the pre-split save above remains the durable
      // checkpoint if splitting is interrupted.
      await projectStore.splitSharedSurahAudio(msg => { statusMessage.value = msg; })
        .then(count => {
          if (count > 0) addLog(`Split audio into ${count} individual surah MP3 files.`, 'success');
        })
        .catch(error => addLog(`Audio split skipped: ${messageOf(error)}`, 'warn'));
    }

    // `isDirty` is the source of truth: a failed pre-split save may
    // still have been recovered by the split's own save.
    const persisted = !projectStore.isDirty.value;
    if (persisted && !saved) markCommitted();
    if (!persisted) {
      addLog('This audio is in the project but not on disk yet. It will retry before the batch ends.', 'warn');
    }
    statusMessage.value = persisted ? 'Alignment complete!' : 'Alignment complete — save pending.';
    projectStore.currentTab.value = 'studio';
  }

  function handleProgressEvent(data: AlignmentProgressEvent) {
    // Events already queued before the process froze must not overwrite
    // the paused status text.
    if (isPaused.value) return;

    const message = typeof data.message === 'string' && data.message.length > 0 ? data.message : '';
    if (message.length > 0) statusMessage.value = message;

    if (data.stage === 'loading' || data.step === 'loading') {
      currentStage.value = 'loading';
      const progress = finiteNumber(data.progress);
      progressPercent.value = Math.max(progressPercent.value, progress === undefined ? 4 : clamp(progress, 0, 12));
      if (message.length === 0) statusMessage.value = 'Initializing engine & models…';
      return;
    }

    if (data.stage === 'vad' || data.stage === 'preparing') {
      currentStage.value = 'vad';
      progressPercent.value = Math.max(progressPercent.value, 15);
      if (message.length === 0) {
        const elapsed = finiteNumber(data.elapsed);
        statusMessage.value = elapsed !== undefined && elapsed > 0
          ? `Voice detection finished in ${elapsed.toFixed(1)}s`
          : 'Decoding audio…';
      }
      return;
    }

    if (data.stage === 'transcribing') {
      currentStage.value = 'transcribing';
      const percent = finiteNumber(data.percent);
      if (percent !== undefined) {
        progressPercent.value = Math.max(progressPercent.value, Math.min(80, 15 + percent * 0.65));
      }
      const speed = finiteNumber(data.speed_x);
      if (speed !== undefined && speed > 0) speedX.value = speed;
      if (message.length === 0) {
        statusMessage.value = percent === undefined ? 'ASR transcription in progress…' : `ASR: ${percent.toFixed(0)}%`;
      }
      return;
    }

    if (data.stage === 'aligning') {
      currentStage.value = 'aligning';
      progressPercent.value = Math.max(progressPercent.value, 85);
      if (message.length === 0) statusMessage.value = 'CTC trellis alignment…';
      return;
    }

    if (data.stage === 'matching') {
      currentStage.value = 'matching';
      progressPercent.value = Math.max(progressPercent.value, 93);
      if (message.length === 0) statusMessage.value = 'Quran matching…';
      return;
    }

    if (data.stage === 'completed') {
      currentStage.value = 'completed';
      progressPercent.value = 100;
      if (message.length > 0) {
        statusMessage.value = message;
        return;
      }
      const realTimeFactor = finiteNumber(data.real_time_factor);
      statusMessage.value = realTimeFactor === undefined ? 'Done' : `Done (${realTimeFactor.toFixed(1)}x RTF)`;
    }
  }

  async function startFilesAlignmentQueue() {
    if (filesQueue.value.length === 0) return;

    const batch = ++batchSequence;
    batchProjectFile = projectStore.project.file_name;
    storedElsewhere.value = null;
    isRunning.value = true;
    isComplete.value = false;
    isAborted.value = false;
    errorMessage.value = '';
    consoleLogs.value = [];
    currentQueueIndex.value = 0;
    currentStage.value = 'loading';
    progressPercent.value = 0;
    speedX.value = 0;
    isPaused.value = false;
    pausedAtMs = 0;
    statusMessage.value = 'Preparing alignment…';

    for (let index = 0; index < filesQueue.value.length; index++) {
      if (isAborted.value) break;
      // A paused batch holds here, between files. The active file (if
      // any) is frozen separately at the OS level by pauseBatch().
      await waitWhilePaused();
      if (batch !== batchSequence) return;
      if (isAborted.value) break;

      currentQueueIndex.value = index;
      const item = filesQueue.value[index];

      try {
        if (isTauriEnvironment() && !isAbsolutePath(item.path)) {
          throw new Error(`"${item.name}" has no native file path. Choose audio through the Browse button.`);
        }

        item.status = 'aligning';
        item.completedSurahs = undefined;
        currentStage.value = 'loading';
        progressPercent.value = 0;
        speedX.value = 0;
        statusMessage.value = `Aligning ${item.name}…`;
        addLog(`Processing [${index + 1}/${filesQueue.value.length}] ${item.name}`, 'info');

        await executeAlignment(item);
        if (batch !== batchSequence) return;
        item.status = 'completed';
      } catch (error) {
        if (batch !== batchSequence) return;
        if (isAborted.value) {
          item.status = 'error';
          item.errorMessage = 'Aborted';
          addLog(`Stopped ${item.name}`, 'warn');
          break;
        }
        item.status = 'error';
        item.errorMessage = messageOf(error);
        addLog(`Error processing ${item.name}: ${item.errorMessage}`, 'error');
      }
    }

    // A pause requested right as the last file finished must not leave
    // the warm worker frozen after the batch is over.
    if (isPaused.value) {
      isPaused.value = false;
      pausedAtMs = 0;
      if (isTauriEnvironment()) {
        await resumeAlign().catch(() => false);
      }
    }

    isRunning.value = false;
    if (isAborted.value) return;

    const failed = filesQueue.value.filter(item => item.status === 'error').length;
    const added = filesQueue.value.length - failed;
    isComplete.value = added > 0;
    statusMessage.value = failed === 0
      ? `Aligned ${added} recitation(s).`
      : `Aligned ${added} of ${filesQueue.value.length}; ${failed} failed — check the log.`;
    if (failed > 0) {
      errorMessage.value = `${failed} recitation(s) failed to align.`;
      addLog(errorMessage.value, 'error');
    }

    // Each finished audio was already saved. This is only a safety net
    // for edits that happened after the last commit or a failed save.
    if (projectStore.isDirty.value) {
      projectStore.saveActiveProject()
        .then(saved => {
          if (saved) addLog('Project saved.', 'success');
        })
        .catch(error => addLog(`Could not save project: ${messageOf(error)}`, 'error'));
    }

    if (filesQueue.value.length === 1 && added === 1 && onSingleSuccessCallback) {
      setTimeout(() => {
        if (!isAborted.value && isComplete.value) onSingleSuccessCallback();
      }, 700);
    }
  }

  async function startDirAlignment() {
    if (scannedFiles.value.length === 0) return;

    filesQueue.value = scannedFiles.value.map(file => ({
      id: `queue-${nextQueueId++}`,
      name: file.name,
      path: file.full_path,
      size: file.size,
      status: 'pending' as const,
    }));
    scannedFiles.value = [];
    dirPath.value = '';

    await startFilesAlignmentQueue();
  }

  function cleanup() {
    cleanupListeners();
    stopElapsedTimer();
  }

  return {
    currentStage,
    progressPercent,
    speedX,
    statusMessage,
    elapsedSeconds,
    elapsedLabel,
    progressIndeterminate,
    currentProcessingFileName,
    currentStageLabel,
    consoleLogs,
    showLogs,
    filesQueue,
    currentQueueIndex,
    dirPath,
    isScanningDir,
    dirScanError,
    scannedFiles,
    scannedTotalBytes,
    queueTotalBytes,
    isPaused,
    storedElsewhere,
    startElapsedTimer,
    stopElapsedTimer,
    addLog,
    pickDirectory,
    scanDirectory,
    triggerFilePick,
    onDropFiles,
    addFilesToQueue,
    removeQueueItem,
    clearQueue,
    stopBatch,
    pauseBatch,
    resumeBatch,
    startFilesAlignmentQueue,
    startDirAlignment,
    cleanup,
  };
}
