import type {
  SurahItem,
  AlignerProject,
  PhonemeItem,
  LetterTimingTuple,
} from '../types/aligner';
import JSZip from 'jszip';
import { isNonHafsRiwayah } from './RiwayahProvider';
import { encodeMinimalTimings } from './minimalTiming';
import { TIMING_GUIDE_FILENAME, TIMING_GUIDE_MD } from './timingGuide';

/**
 * Export pipeline.
 *
 * The app has two distinct data products:
 *
 * 1. Minimal production timings (downloads)
 *    `minimalTiming.ts` documents the compact array format. It preserves every
 *    word/letter timing occurrence while omitting text, phonemes, scores, and
 *    provenance. Word text is hydrated from the exact aligner Uthmani table on
 *    import, so letter indices stay valid. This is what the Download tab emits.
 *
 * 2. Canonical timings (the aligner / Hugging Face format)
 *    Compact `{ surah, ayahs }` JSON used for aligner interoperability and
 *    cloud datasets. cloudDataset.ts and the aligner response keep using it.
 *
 * Both preserve the canonical word index and the compact letter tuples
 * `[charIndex, start, end]`, so either document can be re-imported.
 */

export function sanitizeBatchExportFileName(name: string): string {
  let safeName = '';
  for (const character of name) {
    safeName += character.charCodeAt(0) <= 31 || '<>:"/\\|?*'.includes(character) ? '_' : character;
  }
  const sanitized = safeName.replace(/[. ]+$/g, '').trim();
  if (!sanitized) throw new Error('Export name must contain at least one usable character.');
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(sanitized)
    ? `_${sanitized}`
    : sanitized;
}

function secondsOf(value: unknown, millis: unknown): number {
  const direct = Number(value);
  if (value !== undefined && value !== null && value !== '' && Number.isFinite(direct)) return direct;
  const ms = Number(millis);
  if (millis !== undefined && millis !== null && millis !== '' && Number.isFinite(ms)) return ms / 1000;
  throw new Error('Word timestamp must be a finite number of seconds.');
}

function wordIndexOf(word: RawWord): number {
  if (typeof word.w === 'number' && word.w > 0) return word.w;
  if (typeof word.word_index === 'number' && word.word_index > 0) return word.word_index;
  if (typeof word.location === 'string') {
    const parts = word.location.trim().split(':');
    if (parts.length >= 3) {
      const parsed = Number(parts[2]);
      if (Number.isInteger(parsed) && parsed > 0) return parsed;
    }
  }
  throw new Error('Word is missing a valid word index.');
}

interface RawWord {
  w?: unknown;
  word_index?: unknown;
  location?: unknown;
  word?: unknown;
  text?: unknown;
  start?: unknown;
  end?: unknown;
  start_ms?: unknown;
  end_ms?: unknown;
  phonemes?: unknown;
  letters?: unknown;
}

export function cleanLetters(raw: unknown, maxCharCount?: number): LetterTimingTuple[] {
  if (!Array.isArray(raw)) return [];
  const out: LetterTimingTuple[] = [];
  for (const item of raw) {
    if (!Array.isArray(item) || item.length < 3) continue;
    const idx = Number(item[0]);
    const start = Number(item[1]);
    const end = Number(item[2]);
    if (
      Number.isInteger(idx) &&
      idx >= 0 &&
      (maxCharCount === undefined || idx < maxCharCount) &&
      Number.isFinite(start) &&
      Number.isFinite(end) &&
      start >= 0 &&
      end > start
    ) {
      out.push([idx, Number(start.toFixed(3)), Number(end.toFixed(3))]);
    }
  }
  return out;
}

export function cleanPhonemes(raw: unknown): PhonemeItem[] {
  if (!Array.isArray(raw)) return [];
  const out: PhonemeItem[] = [];
  for (const item of raw) {
    if (!item) continue;
    if (Array.isArray(item) && item.length >= 3) {
      const phoneme = String(item[0] || '').trim();
      const start = Number(item[1]);
      const end = Number(item[2]);
      if (phoneme && Number.isFinite(start) && Number.isFinite(end)) {
        out.push({ phoneme, start: Number(start.toFixed(3)), end: Number(end.toFixed(3)) });
      }
      continue;
    }
    const source = item as Record<string, unknown>;
    const phoneme = String(source.phoneme || '').trim();
    if (!phoneme) continue;
    try {
      out.push({
        phoneme,
        start: Number(secondsOf(source.start, source.start_ms).toFixed(3)),
        end: Number(secondsOf(source.end, source.end_ms).toFixed(3)),
      });
    } catch (error) {
      console.warn('Skipping a phoneme with invalid timings:', error);
    }
  }
  return out;
}

export function cleanWordItem(value: RawWord) {
  const text = value.word ?? value.text;
  if (typeof text !== 'string' || text.length === 0) throw new Error('Word is missing text.');
  const phonemes = cleanPhonemes(value.phonemes);
  const letters = cleanLetters(value.letters, text.length);
  const ref = typeof (value as { ref?: unknown }).ref === 'string'
    ? (value as { ref?: string }).ref?.trim()
    : undefined;
  return {
    w: wordIndexOf(value),
    text,
    ...(ref && ref.length > 0 ? { ref } : {}),
    start: Number(secondsOf(value.start, value.start_ms).toFixed(3)),
    end: Number(secondsOf(value.end, value.end_ms).toFixed(3)),
    ...(phonemes.length > 0 ? { phonemes } : {}),
    ...(letters.length > 0 ? { letters } : {}),
  };
}

/** Surah -> ayah -> word (+ phrases when an ayah was recorded in several takes). */
function buildCleanAyahs(surah: SurahItem) {
  return (surah.ayahs || []).map(ayah => {
    const segments = Array.isArray(ayah.segments) ? ayah.segments : [];
    const words = segments.flatMap(segment => segment.words || []);
    const cleanWords = words.map(word => cleanWordItem(word as unknown as RawWord));

    const phrases = segments.map((segment, index) => {
      const segmentWords = segment.words || [];
      const start = segmentWords[0]?.start ?? segment.start;
      const end = segmentWords[segmentWords.length - 1]?.end ?? segment.end;
      return {
        phrase: segment.segment || index + 1,
        start: Number(start.toFixed(3)),
        end: Number(end.toFixed(3)),
      };
    });

    const start = cleanWords[0]?.start ?? ayah.start;
    const end = cleanWords[cleanWords.length - 1]?.end ?? ayah.end;

    return {
      ayah: ayah.ayah,
      start: Number(start.toFixed(3)),
      end: Number(end.toFixed(3)),
      ...(phrases.length > 1 ? { phrases } : {}),
      words: cleanWords,
    };
  });
}

function cleanIntro(intro: SurahItem['intro']) {
  if (!intro) return undefined;
  const words = intro.words && intro.words.length > 0
    ? intro.words.map(word => cleanWordItem(word as unknown as RawWord))
    : undefined;
  return {
    start: Number((words?.[0].start ?? intro.start).toFixed(3)),
    end: Number((words?.[words.length - 1]?.end ?? intro.end).toFixed(3)),
    ...(intro.text ? { text: intro.text } : {}),
    ...(words ? { words } : {}),
  };
}

/**
 * Timing JSON stays focused on surah/ayah/word timings (plus scalar audio
 * duration). Waveform visualization peaks live separately (see exportPeaksJson
 * and Hugging Face `peaks/NNN.json` sidecars) so timing files stay compact.
 */
function canonicalSurahDocument(surah: SurahItem) {
  const intro = cleanIntro(surah.intro);
  const duration = surah.audio_duration_seconds;
  return {
    surah: surah.surah_number,
    ...(typeof duration === 'number' && Number.isFinite(duration) && duration > 0
      ? { duration: Number(duration.toFixed(3)) }
      : {}),
    ayahs: buildCleanAyahs(surah),
    ...(intro ? { intro } : {}),
  };
}

function exportCanonicalSurahGroupJson(
  surahNumber: number,
  group: SurahItem[],
  minify: boolean,
): string {
  if (group.length === 1) {
    return exportCanonicalJson(group[0], minify);
  }
  const intro = cleanIntro(group.find(item => item.intro)?.intro);
  const doc = {
    surah: surahNumber,
    ayahs: group.flatMap(buildCleanAyahs),
    ...(intro ? { intro } : {}),
  };
  return minify ? JSON.stringify(doc) : JSON.stringify(doc, null, 2);
}

/** Sidecar waveform peaks document (`peaks/NNN.json`) for instant remote streaming. */
export function exportPeaksJson(surah: SurahItem, minify: boolean = true): string | null {
  const peaks = Array.isArray(surah.peaks) && surah.peaks.length > 0 ? surah.peaks : null;
  if (!peaks) return null;
  const duration = surah.audio_duration_seconds;
  const doc = {
    ...(typeof duration === 'number' && Number.isFinite(duration) && duration > 0
      ? { duration: Number(duration.toFixed(3)) }
      : {}),
    peaks,
  };
  return minify ? JSON.stringify(doc) : JSON.stringify(doc, null, 2);
}

export function exportCanonicalJson(surah: SurahItem, minify: boolean = true): string {
  const doc = canonicalSurahDocument(surah);
  return minify ? JSON.stringify(doc) : JSON.stringify(doc, null, 2);
}

function buildCombinedDocument(
  project: AlignerProject,
  surahs: SurahItem[],
  totalSurahs: number = surahs.length,
) {
  return {
    project_name: project.project_name,
    reciter: project.reciter,
    ...(project.settings?.riwayah ? { riwayah: project.settings.riwayah } : {}),
    total_surahs: totalSurahs,
    surahs: surahs.map(canonicalSurahDocument),
  };
}

export function exportAllCanonicalJson(project: AlignerProject, minify: boolean = true): string {
  const doc = buildCombinedDocument(project, project.surahs || []);
  return minify ? JSON.stringify(doc) : JSON.stringify(doc, null, 2);
}

/* -------------------------------------------------------------------------
 * Minimal production export
 *
 * Downloadable timing JSON carries only what playback and highlighting need:
 * surah, ayah, word index/timing, and letter timings. Word text is hydrated on
 * import from the exact aligner Uthmani table, so letter char indices remain
 * valid. See minimalTiming.ts for the format contract.
 * ---------------------------------------------------------------------- */

function stringifyTimingDocument(document: unknown, minify: boolean): string {
  return minify ? JSON.stringify(document) : JSON.stringify(document, null, 2);
}

function assertHafsMinimalExport(riwayah?: string): void {
  if (riwayah === undefined || riwayah === null) return;
  const trimmed = String(riwayah).trim();
  if (!trimmed) return;
  if (isNonHafsRiwayah(trimmed)) {
    throw new Error(
      `Minimal timing export currently supports Hafs only (project riwayah is "${trimmed}").`,
    );
  }
  const normalized = trimmed.toLowerCase();
  if (normalized !== 'hafs' && normalized !== 'حفص') {
    throw new Error(
      `Minimal timing export currently supports Hafs only (project riwayah is "${trimmed}").`,
    );
  }
}

function groupSurahsByNumber(surahs: SurahItem[]): [number, SurahItem[]][] {
  const byNumber = new Map<number, SurahItem[]>();
  for (const surah of surahs) {
    if (!surah || typeof surah !== 'object') {
      throw new Error('Minimal export encountered an invalid surah entry.');
    }
    const n = surah.surah_number;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 114) {
      throw new Error(`Surah ${String(n)} is not a number between 1 and 114.`);
    }
    if (!Array.isArray(surah.ayahs) || surah.ayahs.length === 0) {
      throw new Error(`Surah ${n} has no ayahs; nothing can be exported for it.`);
    }
    const bucket = byNumber.get(n) ?? [];
    bucket.push(surah);
    byNumber.set(n, bucket);
  }
  return Array.from(byNumber.entries()).sort((a, b) => a[0] - b[0]);
}

/** Single-surah minimal document. The root is still `{ surahs: [...] }`. */
export function exportMinimalSurahJson(
  surah: SurahItem,
  minify: boolean = true,
  riwayah?: string,
): string {
  assertHafsMinimalExport(riwayah);
  return stringifyTimingDocument(encodeMinimalTimings([surah]), minify);
}

/** Combined multi-surah minimal document. Every intro is emitted after surahs. */
export function exportMinimalProjectJson(project: AlignerProject, minify: boolean = true): string {
  assertHafsMinimalExport(project.settings?.riwayah);
  return stringifyTimingDocument(encodeMinimalTimings(project.surahs || []), minify);
}

export interface CanonicalPreview {
  text: string;
  truncated: boolean;
}

/**
 * Bounded preview for the export dialog. A full mushaf holds tens of thousands
 * of words; serializing and rendering all of them inside a <pre> blocks the
 * WebView before the dialog can even paint. Keep the real total_surahs but show
 * only the first few surahs. The complete document is still produced by
 * exportAllCanonicalJson() when the user copies or downloads.
 */
export function exportAllCanonicalJsonPreview(
  project: AlignerProject,
  options: { maxSurahs?: number; maxChars?: number } = {},
): CanonicalPreview {
  const maxSurahs = Math.max(1, options.maxSurahs ?? 2);
  const maxChars = Math.max(1_000, options.maxChars ?? 80_000);
  const surahs = project.surahs || [];
  const sampleSurahs = surahs.slice(0, maxSurahs);
  // Same document builder as the real export, so the preview shape cannot drift.
  const text = JSON.stringify(buildCombinedDocument(project, sampleSurahs, surahs.length));
  if (sampleSurahs.length >= surahs.length && text.length <= maxChars) {
    return { text, truncated: false };
  }
  const reason = sampleSurahs.length < surahs.length
    ? `… preview limited to the first ${sampleSurahs.length} of ${surahs.length} surahs.`
    : '… preview truncated.';
  return {
    text: `${text.slice(0, maxChars)}\n\n${reason} The full file is generated when you copy or download.`,
    truncated: true,
  };
}

/**
 * Bounded minimal-timing preview. Only the first few surahs are encoded so a
 * whole-mushaf preview cannot block the WebView; the complete document is built
 * by exportMinimalProjectJson() when the user copies or downloads.
 */
export function exportMinimalProjectPreview(
  project: AlignerProject,
  options: { maxSurahs?: number; maxChars?: number } = {},
): CanonicalPreview {
  assertHafsMinimalExport(project.settings?.riwayah);
  const maxSurahs = Math.max(1, options.maxSurahs ?? 2);
  const maxChars = Math.max(1_000, options.maxChars ?? 80_000);
  const rawSurahs = project.surahs || [];
  if (rawSurahs.length === 0) {
    throw new Error('Minimal timings export requires at least one surah.');
  }
  const groups = groupSurahsByNumber(rawSurahs);
  const sampleGroups = groups.slice(0, maxSurahs);
  const sampleSurahs = sampleGroups.flatMap(([, items]) => items);
  const text = JSON.stringify(encodeMinimalTimings(sampleSurahs));
  if (sampleGroups.length >= groups.length && text.length <= maxChars) {
    return { text, truncated: false };
  }
  const reason = sampleGroups.length < groups.length
    ? `… preview limited to the first ${sampleGroups.length} of ${groups.length} surahs.`
    : '… preview truncated.';
  return {
    text: `${text.slice(0, maxChars)}\n\n${reason} The full file is generated when you copy or download.`,
    truncated: true,
  };
}

/** The reciter is optional and stored as '' when unknown: use the first name that is filled in. */
function exportReciterName(project: AlignerProject): string {
  return [project.reciter, project.settings?.reciter_name, project.project_name]
    .find(name => typeof name === 'string' && name.trim().length > 0) ?? '';
}

function manifestEntry(project: AlignerProject, folder: string, audioFormat: string) {
  const reciter = exportReciterName(project);
  const projectSurahs = project.surahs || [];
  const number = Array.from(new Set(projectSurahs.map(surah => surah.surah_number))).sort((a, b) => a - b);
  return {
    id: folder.replace(/^reciters\//, ''),
    ...(project.id ? { project_id: project.id } : {}),
    project_name: project.project_name,
    reciter,
    reciter_english: project.settings?.reciter_name,
    riwayah: project.settings?.riwayah,
    folder,
    audio_format: audioFormat,
    available_surahs: number,
    total_surahs: number.length,
    description: 'Quran recitation timings dataset package.',
    updated_at: new Date().toISOString(),
  };
}

export type ExportFormat = 'minimal' | 'normal';

/**
 * Dataset ZIP: reciters/<reciter>/json/NNN.json + guide + projects.json manifest.
 * Defaults to `'minimal'`; pass `'normal'` for standard canonical surah JSONs.
 */
export async function exportSurahsAsZip(
  project: AlignerProject,
  minify: boolean = true,
  format: ExportFormat = 'minimal',
): Promise<Blob> {
  if (format === 'minimal') {
    assertHafsMinimalExport(project.settings?.riwayah);
  }
  const rawName = exportReciterName(project);
  if (!rawName) throw new Error('Project is missing a reciter name.');
  const safeReciter = sanitizeBatchExportFileName(rawName);
  const folder = `reciters/${safeReciter}`;

  const zip = new JSZip();
  const jsonFolder = zip.folder(`${folder}/json`);
  const surahs = project.surahs || [];
  if (surahs.length === 0) {
    throw new Error('Project has no surahs to export.');
  }
  const groups = groupSurahsByNumber(surahs);
  for (const [surahNumber, group] of groups) {
    const name = String(surahNumber).padStart(3, '0');
    const content = format === 'minimal'
      ? stringifyTimingDocument(encodeMinimalTimings(group), minify)
      : exportCanonicalSurahGroupJson(surahNumber, group, minify);
    jsonFolder?.file(`${name}.json`, content);
  }
  if (format === 'minimal') {
    zip.file(TIMING_GUIDE_FILENAME, TIMING_GUIDE_MD);
  }
  zip.file('projects.json', JSON.stringify([manifestEntry(project, folder, '')]));

  return zip.generateAsync({ type: 'blob' });
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function downloadFile(content: string, filename: string, mimeType: string = 'application/json') {
  downloadBlob(new Blob([content], { type: `${mimeType};charset=utf-8` }), filename);
}

export { downloadBlob };
