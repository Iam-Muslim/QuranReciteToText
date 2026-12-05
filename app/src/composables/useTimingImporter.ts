import { ref, computed, type Ref } from 'vue';
import { projectStore } from '../services/projectStore';
import {
  getAudioStreamUrl,
  getDuration,
  isTauriEnvironment,
  readTextFile,
  scanAudioDir
} from '../services/api';
import { open as openDialog } from '@tauri-apps/plugin-dialog';

export const EXAMPLE_TIMINGS_JSON = {
  surah: 1,
  ayahs: [
    {
      ayah: 1,
      words: [
        { location: '1:1:1', word: 'بِسْمِ', start: 0.12, end: 0.98 },
        { location: '1:1:2', word: 'اللَّهِ', start: 0.98, end: 1.86 },
        { location: '1:1:3', word: 'الرَّحْمَٰنِ', start: 1.86, end: 3.02 },
        { location: '1:1:4', word: 'الرَّحِيمِ', start: 3.02, end: 4.1 },
      ],
    },
  ],
};

export const EXAMPLE_TIMINGS_STRING = JSON.stringify(EXAMPLE_TIMINGS_JSON, null, 2);

export const TIMING_RULES: string[] = [
  'Accepted JSON: { "surah": 1, "ayahs": [...] } or { "surahs": [...] }.',
  'Surah numbers are 1–114; each ayah needs an explicit "ayah" number.',
  'Each word needs text ("word" or "text"), a position ("location": "surah:ayah:word" or "w"), and "start"/"end" in seconds.',
  'Seconds only. Milliseconds, filename-based surah detection, and auto-filled word text are not supported.',
  'Phonemes are optional: { "phoneme": "ب", "start": 0.12, "end": 0.31 }.',
  'Uthmani letters are optional: [charIndex, start, end] tuples relative to the word text.',
  'Single import: a timings JSON with or without its audio; the studio then asks for the audio file.',
  'Batch import pairs audio with a same-named JSON (002.mp3 + 002.json); JSON-only files are imported too.',
];

export interface TimingPair {
  id: string;
  base: string;
  audio?: { name: string; size: number; path?: string; file?: File };
  json?: { name: string; size: number; path?: string; file?: File; text?: string };
  status: 'pending' | 'importing' | 'completed' | 'error';
  errorMessage?: string;
  surah?: number;
  wordCount?: number;
}

interface TimingEntry {
  name: string;
  size: number;
  path?: string;
  file?: File;
  text?: string;
}

export const AUDIO_EXTS = ['mp3', 'wav', 'm4a', 'ogg', 'flac', 'aac', 'opus'];

export function baseName(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

export function extOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function useTimingImporter(
  addLog: (text: string, type?: 'info' | 'success' | 'warn' | 'error') => void,
  isRunning: Ref<boolean>,
  isComplete: Ref<boolean>,
  isAborted: Ref<boolean>,
  errorMessage: Ref<string>,
  statusMessage: Ref<string>,
  currentStage: Ref<any>,
  progressPercent: Ref<number>,
  onSingleSuccessCallback?: (info: { label: string; surahs: number[] }) => void
) {
  const timingPairs = ref<TimingPair[]>([]);
  const showFormatHelp = ref(false);
  const importIndex = ref(-1);
  const importTotal = ref(0);

  const importCurrentName = computed(() => {
    const pair = timingPairs.value[importIndex.value];
    return pair?.audio?.name ?? pair?.json?.name ?? pair?.base ?? '';
  });

  const importablePairs = computed(() =>
    timingPairs.value.filter(pair => pair.json && pair.status !== 'completed')
  );

  function pairNeedsAudio(pair: TimingPair): boolean {
    return !pair.audio;
  }

  /**
   * Adds the missing half of an already-listed pair. Picking the JSON first and
   * choosing its audio afterwards (the single-import flow) must pair them, not
   * fail with a duplicate-name error.
   */
  function mergeTimingPair(base: string, audio?: TimingEntry, json?: TimingEntry): void {
    const existing = timingPairs.value.find(pair => pair.base === base);
    if (!existing) return;
    let changed = false;
    if (audio) {
      if (existing.audio) {
        addLog(`${base}: audio is already paired — kept ${existing.audio.name}.`, 'warn');
      } else {
        existing.audio = { name: audio.name, size: audio.size, path: audio.path, file: audio.file };
        changed = true;
      }
    }
    if (json) {
      if (existing.json) {
        addLog(`${base}: JSON is already paired — kept ${existing.json.name}.`, 'warn');
      } else {
        existing.json = { name: json.name, size: json.size, path: json.path, file: json.file, text: json.text };
        changed = true;
      }
    }
    if (!changed) {
      addLog(`${base}: already in the list.`, 'warn');
      return;
    }
    existing.status = 'pending';
    existing.errorMessage = undefined;
    addLog(
      existing.audio && existing.json
        ? `${base}: audio + JSON paired.`
        : `${base}: ${json ? 'JSON' : 'audio'} added to the existing pair.`,
      'success'
    );
  }

  function groupTimingEntries(entries: TimingEntry[], options: { skipUnknown?: boolean } = {}): void {
    try {
      const audioByBase = new Map<string, TimingEntry>();
      const jsonByBase = new Map<string, TimingEntry>();

      for (const entry of entries) {
        const base = baseName(entry.name);
        if (!base) throw new Error(`Missing file name: ${entry.name || 'unknown'}.`);
        const ext = extOf(entry.name);
        if (AUDIO_EXTS.includes(ext)) {
          if (audioByBase.has(base)) throw new Error(`Duplicate audio file for "${base}".`);
          audioByBase.set(base, entry);
        } else if (ext === 'json') {
          if (jsonByBase.has(base)) throw new Error(`Duplicate JSON file for "${base}".`);
          jsonByBase.set(base, entry);
        } else {
          if (!options.skipUnknown) {
            throw new Error(`Unsupported file type: ${entry.name}. Select audio or JSON only.`);
          }
          addLog(`Skipped ${entry.name}: not an audio or JSON file.`, 'warn');
        }
      }

      const bases = new Set([...audioByBase.keys(), ...jsonByBase.keys()]);
      for (const base of bases) {
        if (timingPairs.value.some(pair => pair.base === base)) {
          mergeTimingPair(base, audioByBase.get(base), jsonByBase.get(base));
          continue;
        }
        const audio = audioByBase.get(base);
        const json = jsonByBase.get(base);
        timingPairs.value.push({
          id: base,
          base,
          status: 'pending',
          audio: audio ? { name: audio.name, size: audio.size, path: audio.path, file: audio.file } : undefined,
          json: json ? { name: json.name, size: json.size, path: json.path, file: json.file, text: json.text } : undefined,
        });
      }

      for (const base of audioByBase.keys()) {
        if (!jsonByBase.has(base)) addLog(`${base}: no same-named JSON found.`, 'warn');
      }
    } catch (error) {
      const message = errorMessageOf(error);
      errorMessage.value = message;
      addLog(message, 'error');
    }
  }

  // ── Single import: the timings JSON first, then its audio ──────────────────
  const singlePair = computed(() => timingPairs.value[0] ?? null);
  const singleReady = computed(() => Boolean(singlePair.value?.json && singlePair.value?.audio));

  function resetSinglePair(json: TimingEntry, audio?: TimingEntry): void {
    const base = baseName(json.name);
    timingPairs.value = [{
      id: base,
      base,
      status: 'pending',
      json: { name: json.name, size: json.size, path: json.path, file: json.file, text: json.text },
      ...(audio
        ? { audio: { name: audio.name, size: audio.size, path: audio.path, file: audio.file } }
        : {}),
    }];
  }

  function keepMatchingAudio(jsonName: string): TimingEntry | undefined {
    const audio = timingPairs.value[0]?.audio;
    return audio && baseName(audio.name) === baseName(jsonName) ? audio : undefined;
  }

  async function pickSingleJson() {
    if (isTauriEnvironment()) {
      try {
        const selected = await openDialog({
          directory: false,
          multiple: false,
          title: 'Select timings JSON',
          filters: [{ name: 'Timings JSON', extensions: ['json'] }],
        });
        if (!selected || typeof selected !== 'string') return;
        const name = selected.split(/[\\/]/).pop() || selected;
        resetSinglePair({ name, size: 0, path: selected }, keepMatchingAudio(name));
        errorMessage.value = '';
      } catch (error) {
        errorMessage.value = `File selection failed: ${errorMessageOf(error)}`;
        addLog(errorMessage.value, 'error');
      }
      return;
    }

    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.onchange = () => {
      const file = input.files?.[0];
      input.remove();
      if (!file) return;
      resetSinglePair({ name: file.name, size: file.size, file }, keepMatchingAudio(file.name));
      errorMessage.value = '';
    };
    document.body.appendChild(input);
    input.click();
  }

  async function pickSingleAudio() {
    const pair = timingPairs.value[0];
    if (!pair?.json) {
      errorMessage.value = 'Choose the timings JSON first.';
      return;
    }

    if (isTauriEnvironment()) {
      try {
        const selected = await openDialog({
          directory: false,
          multiple: false,
          title: 'Select recitation audio',
          filters: [{ name: 'Audio', extensions: AUDIO_EXTS }],
        });
        if (!selected || typeof selected !== 'string') return;
        const name = selected.split(/[\\/]/).pop() || selected;
        mergeTimingPair(pair.base, { name, size: 0, path: selected });
        errorMessage.value = '';
      } catch (error) {
        errorMessage.value = `File selection failed: ${errorMessageOf(error)}`;
        addLog(errorMessage.value, 'error');
      }
      return;
    }

    const input = document.createElement('input');
    input.type = 'file';
    input.accept = `audio/*,${AUDIO_EXTS.map(ext => `.${ext}`).join(',')}`;
    input.onchange = () => {
      const file = input.files?.[0];
      input.remove();
      if (!file) return;
      mergeTimingPair(pair.base, { name: file.name, size: file.size, file });
      errorMessage.value = '';
    };
    document.body.appendChild(input);
    input.click();
  }

  function clearSingleJson() {
    timingPairs.value = [];
  }

  function clearSingleAudio() {
    const pair = timingPairs.value[0];
    if (!pair) return;
    pair.audio = undefined;
    pair.status = 'pending';
    pair.errorMessage = undefined;
  }

  function onDropSingle(event: DragEvent) {
    const files = event.dataTransfer?.files;
    if (!files || files.length === 0) return;
    const entries: TimingEntry[] = Array.from(files).map(file => ({ name: file.name, size: file.size, file }));
    const json = entries.find(entry => extOf(entry.name) === 'json');
    const audio = entries.find(entry => AUDIO_EXTS.includes(extOf(entry.name)));
    if (!json) {
      const existing = timingPairs.value[0];
      if (audio && existing?.json) {
        mergeTimingPair(existing.base, audio);
        errorMessage.value = '';
        return;
      }
      errorMessage.value = 'Drop the timings JSON first.';
      return;
    }
    resetSinglePair(json, audio ?? keepMatchingAudio(json.name));
    errorMessage.value = '';
  }

  async function triggerTimingPick() {
    if (isTauriEnvironment()) {
      try {
        const selected = await openDialog({
          directory: false,
          multiple: true,
          title: 'Select Audio Files and Timings JSON',
          filters: [
            { name: 'Audio', extensions: AUDIO_EXTS },
            { name: 'Timings JSON', extensions: ['json'] }
          ]
        });
        if (!selected) return;
        const paths = Array.isArray(selected) ? selected : [selected];
        groupTimingEntries(paths.map(path => {
          const name = path.split(/[\\/]/).pop() || path;
          return { name, size: 0, path };
        }));
        return;
      } catch (error) {
        const message = `File selection failed: ${errorMessageOf(error)}`;
        errorMessage.value = message;
        addLog(message, 'error');
        return;
      }
    }

    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.accept = '.json,application/json,audio/*';
    input.onchange = () => {
      const files = input.files ? Array.from(input.files) : [];
      input.remove();
      if (files.length > 0) {
        groupTimingEntries(files.map(file => ({ name: file.name, size: file.size, file })));
      }
    };
    document.body.appendChild(input);
    input.click();
  }

  function onDropTiming(event: DragEvent) {
    const files = event.dataTransfer?.files;
    if (!files) return;
    groupTimingEntries(Array.from(files).map(file => ({ name: file.name, size: file.size, file })));
  }

  async function pickTimingFolder() {
    if (isTauriEnvironment()) {
      try {
        const selected = await openDialog({
          directory: true,
          multiple: false,
          title: 'Select Folder With Audio + JSON Pairs'
        });
        if (!selected || typeof selected !== 'string') return;

        const data = await scanAudioDir(selected);
        const files = Array.isArray(data?.audio_files) ? data.audio_files : [];
        const entries: TimingEntry[] = [];
        const missing: string[] = [];

        for (const file of files) {
          const name = String(file.name || '');
          const path = String(file.path || '');
          if (!name || !path || !AUDIO_EXTS.includes(extOf(name))) continue;
          const jsonPath = `${path.slice(0, path.lastIndexOf('.'))}.json`;
          try {
            const text = await readTextFile(jsonPath);
            entries.push({ name, size: Number(file.size || 0), path });
            entries.push({ name: `${baseName(name)}.json`, size: text.length, path: jsonPath, text });
          } catch (error) {
            const message = errorMessageOf(error);
            if (!message.includes('File not found')) throw error;
            missing.push(name);
          }
        }

        if (entries.length === 0) {
          errorMessage.value = 'No same-named audio/JSON pairs were found in this folder.';
          addLog(errorMessage.value, 'error');
          return;
        }
        groupTimingEntries(entries, { skipUnknown: true });
        if (missing.length > 0) {
          addLog(`${missing.length} audio file(s) skipped — no matching JSON: ${missing.slice(0, 3).join(', ')}`, 'warn');
        }
        return;
      } catch (error) {
        const message = `Folder scan failed: ${errorMessageOf(error)}`;
        errorMessage.value = message;
        addLog(message, 'error');
        return;
      }
    }

    const browserWindow = window as any;
    if (typeof browserWindow.showDirectoryPicker === 'function') {
      try {
        const handle = await browserWindow.showDirectoryPicker({ id: 'quran-timings-folder', mode: 'read' });
        if (!handle) return;
        const entries: TimingEntry[] = [];
        for await (const entry of handle.values()) {
          if (entry.kind !== 'file') continue;
          const file: File = await entry.getFile();
          if (AUDIO_EXTS.includes(extOf(file.name)) || extOf(file.name) === 'json') {
            entries.push({ name: file.name, size: file.size, file });
          }
        }
        groupTimingEntries(entries, { skipUnknown: true });
        return;
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') return;
        const message = `Folder selection failed: ${errorMessageOf(error)}`;
        errorMessage.value = message;
        addLog(message, 'error');
        return;
      }
    }

    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    (input as any).webkitdirectory = true;
    input.onchange = () => {
      const files = input.files ? Array.from(input.files) : [];
      input.remove();
      if (files.length > 0) {
        groupTimingEntries(files.map(file => ({ name: file.name, size: file.size, file })));
      }
    };
    document.body.appendChild(input);
    input.click();
  }

  async function readJsonText(pair: TimingPair): Promise<string> {
    if (pair.json?.file) return pair.json.file.text();
    if (pair.json?.text !== undefined) return pair.json.text;
    if (pair.json?.path) return readTextFile(pair.json.path);
    throw new Error('No JSON file is attached to this pair.');
  }

  function probeBlobDuration(url: string): Promise<number> {
    return new Promise((resolve, reject) => {
      const audio = document.createElement('audio');
      audio.preload = 'metadata';
      audio.onloadedmetadata = () => {
        const duration = audio.duration;
        audio.src = '';
        if (Number.isFinite(duration) && duration > 0) resolve(duration);
        else reject(new Error('Audio duration is unavailable.'));
      };
      audio.onerror = () => reject(new Error('Audio file could not be decoded.'));
      audio.src = url;
    });
  }

  async function readAudioDurationSeconds(pair: TimingPair): Promise<number | undefined> {
    if (!pair.audio) return undefined;
    if (pair.audio.path) {
      const durationMs = await getDuration(pair.audio.path);
      if (!Number.isFinite(durationMs) || durationMs <= 0) {
        throw new Error('Audio duration could not be read.');
      }
      return durationMs / 1000;
    }
    if (pair.audio.file) {
      const url = URL.createObjectURL(pair.audio.file);
      try {
        return await probeBlobDuration(url);
      } finally {
        URL.revokeObjectURL(url);
      }
    }
    throw new Error('The attached audio has no readable source.');
  }

  function removeTimingPair(id: string) {
    timingPairs.value = timingPairs.value.filter(pair => pair.id !== id);
  }

  async function startTimingImport() {
    const pairs = importablePairs.value;
    if (pairs.length === 0) return;

    isRunning.value = true;
    isComplete.value = false;
    isAborted.value = false;
    errorMessage.value = '';
    statusMessage.value = 'Importing timings…';
    currentStage.value = 'loading';
    progressPercent.value = 0;
    importTotal.value = pairs.length;
    addLog(`Importing ${pairs.length} timing pair(s).`, 'info');

    let imported = 0;
    const importedSurahs: number[] = [];
    for (let index = 0; index < pairs.length; index++) {
      if (isAborted.value) break;
      const pair = pairs[index];
      importIndex.value = index;
      pair.status = 'importing';
      statusMessage.value = `Importing ${pair.base}…`;

      try {
        const durationSeconds = await readAudioDurationSeconds(pair);
        const text = await readJsonText(pair);
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          throw new Error('The JSON file could not be parsed (invalid syntax).');
        }

        const audioPath = pair.audio?.path;
        const audioUrl = audioPath
          ? getAudioStreamUrl(audioPath)
          : pair.audio?.file ? URL.createObjectURL(pair.audio.file) : undefined;
        const result = projectStore.loadAlignedSurah(parsed, audioPath, audioUrl, durationSeconds, true);
        if (!result) throw new Error('No surahs were found in the JSON.');
        for (const warning of result.warnings) addLog(`${pair.base}: ${warning}`, 'warn');

        const firstSurah = result.surahs[0];
        pair.surah = firstSurah.surah_number;
        for (const surah of result.surahs) {
          if (!importedSurahs.includes(surah.surah_number)) importedSurahs.push(surah.surah_number);
        }
        pair.wordCount = firstSurah.ayahs.reduce(
          (total, ayah) => total + ayah.segments.reduce((sum, segment) => sum + segment.words.length, 0),
          0
        );
        pair.status = 'completed';
        imported++;
        addLog(`Imported ${pair.base} → Surah ${pair.surah} · ${pair.wordCount} words`, 'success');
        if (!pair.audio) {
          addLog(`${pair.base}: no audio attached — attach it on the timeline when ready.`, 'info');
        }
      } catch (error) {
        pair.status = 'error';
        pair.errorMessage = errorMessageOf(error);
        addLog(`${pair.base}: ${pair.errorMessage}`, 'error');
      }
      progressPercent.value = Math.round(((index + 1) / pairs.length) * 100);
    }

    isRunning.value = false;
    importIndex.value = -1;

    if (isAborted.value) {
      statusMessage.value = 'Import stopped.';
      return;
    }
    if (imported > 0 && imported === pairs.length) {
      await projectStore.splitSharedSurahAudio(msg => { statusMessage.value = msg; })
        .then(count => {
          if (count > 0) addLog(`Split shared audio into ${count} individual surah MP3 files.`, 'success');
        })
        .catch(error => addLog(`Audio split skipped: ${errorMessageOf(error)}`, 'warn'));
      currentStage.value = 'completed';
      progressPercent.value = 100;
      statusMessage.value = `Imported timings for ${imported} recitation(s).`;
      isComplete.value = true;
      try {
        await projectStore.saveActiveProject();
      } catch (error) {
        addLog(`Project save failed: ${errorMessageOf(error)}`, 'error');
      }
      if (pairs.length === 1 && onSingleSuccessCallback) {
        onSingleSuccessCallback({
          label: pairs[0].json?.name ?? `${pairs[0].base}.json`,
          surahs: importedSurahs,
        });
      }
      return;
    }
    if (imported > 0) {
      progressPercent.value = Math.round((imported / pairs.length) * 100);
      errorMessage.value = `Imported ${imported} of ${pairs.length}. Check the failed pairs.`;
      return;
    }
    errorMessage.value = 'Nothing was imported. Check the JSON files against the format guide.';
  }

  function saveExampleJson() {
    const blob = new Blob([EXAMPLE_TIMINGS_STRING], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'timings-example.json';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  }

  async function copyExampleJson() {
    try {
      await navigator.clipboard.writeText(EXAMPLE_TIMINGS_STRING);
    } catch (error) {
      const message = `Clipboard copy failed: ${errorMessageOf(error)}`;
      errorMessage.value = message;
      addLog(message, 'error');
    }
  }

  return {
    timingPairs,
    singlePair,
    singleReady,
    showFormatHelp,
    importIndex,
    importTotal,
    importCurrentName,
    importablePairs,
    pairNeedsAudio,
    groupTimingEntries,
    pickSingleJson,
    pickSingleAudio,
    clearSingleJson,
    clearSingleAudio,
    onDropSingle,
    triggerTimingPick,
    onDropTiming,
    pickTimingFolder,
    removeTimingPair,
    startTimingImport,
    saveExampleJson,
    copyExampleJson,
  };
}
