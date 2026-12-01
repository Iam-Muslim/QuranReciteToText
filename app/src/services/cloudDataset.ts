import type {
  CloudReciterProject,
  SurahStatus,
  AlignerProject,
  AyahItem,
  AyahSegment,
  AlignedWord,
  SurahItem,
} from '../types/aligner';
import { projectStore } from './projectStore';
import { isTauriEnvironment, createProject, resolveAudioSourceUrl } from './api';
import { vaultSave, safeProjectFileName, uniqueVaultFileName } from './projectVault';
import { uploadFiles } from '@huggingface/hub';
import { exportCanonicalJson, cleanPhonemes } from './exporters';
import { getSurahMeta } from '../data/quranMetadata';

const STORAGE_KEY_REPO = 'quran_hf_dataset_repo';
const STORAGE_KEY_TOKEN = 'quran_hf_access_token';
const DEFAULT_HF_REPO = 'TheGreatQuran/Quran-recite2text';

type UnknownRecord = Record<string, unknown>;

interface ParsedSurahDocument {
  surah: number;
  surahNameArabic?: string;
  surahNameEnglish?: string;
  duration?: number;
  status?: SurahStatus;
  peaks?: number[];
  intro?: SurahItem['intro'];
  ayahs: AyahItem[];
}

interface CloudAudio {
  blob: Blob;
  ext: string;
  size: number;
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Missing required cloud field: ${field}.`);
  }
  return value.trim();
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error(`Cloud field ${field} must be a string.`);
  return value.trim().length > 0 ? value.trim() : undefined;
}

function requireNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Cloud field ${field} must be a finite number.`);
  }
  return value;
}

function optionalNumber(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  return requireNumber(value, field);
}

function requireBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`Cloud field ${field} must be a boolean.`);
  return value;
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  return requireBoolean(value, field);
}

function parseStatus(value: unknown, field: string): SurahStatus | undefined {
  if (value === undefined) return undefined;
  const valid: SurahStatus[] = ['verified', 'needs_review', 'aligned', 'unaligned'];
  if (typeof value !== 'string' || !valid.includes(value as SurahStatus)) {
    throw new Error(`Cloud field ${field} has an invalid status.`);
  }
  return value as SurahStatus;
}

function parseSurahNumber(value: unknown, field: string): number {
  const number = requireNumber(value, field);
  if (!Number.isInteger(number) || number < 1 || number > 114) {
    throw new Error(`Cloud field ${field} must be a surah number between 1 and 114.`);
  }
  return number;
}

/** Word positions are per-ayah and can exceed 114 (e.g. 2:282). */
function parseWordIndex(value: unknown, field: string): number {
  const number = requireNumber(value, field);
  if (!Number.isInteger(number) || number < 1) {
    throw new Error(`Cloud field ${field} must be a word index of 1 or greater.`);
  }
  return number;
}

function parseStringArray(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw new Error(`Cloud field ${field} must be an array of strings.`);
  }
  return value as string[];
}

function parsePeaks(value: unknown): number[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some(item => typeof item !== 'number' || !Number.isFinite(item))) {
    throw new Error('Cloud field peaks must be an array of finite numbers.');
  }
  return value as number[];
}

function stripFolderSlashes(value: string): string {
  return value.replace(/^\/+|\/+$/g, '');
}

function readSetting(key: string): string {
  try {
    return localStorage.getItem(key) ?? '';
  } catch (error) {
    console.warn('Could not read cloud setting:', error);
    return '';
  }
}

function writeSetting(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch (error) {
    console.warn('Could not write cloud setting:', error);
    // Storage can be unavailable in private browsing; the in-memory value still works.
  }
}

/** Accepts Hugging Face URLs, "datasets/owner/repo", or "owner/repo". */
export function normalizeHfRepoInput(input: string): string {
  const cleaned = input.trim().replace(/\/+$/, '');
  if (cleaned.length === 0) return DEFAULT_HF_REPO;

  const datasetUrl = cleaned.match(/huggingface\.co\/datasets\/([^/?#]+\/[^/?#]+)/i);
  if (datasetUrl?.[1]) return datasetUrl[1];

  const plainUrl = cleaned.match(/huggingface\.co\/([^/?#]+\/[^/?#]+)/i);
  if (plainUrl?.[1]) return plainUrl[1];

  const shorthand = cleaned.match(/^(?:datasets\/)?([^/?#]+\/[^/?#]+)/i);
  if (shorthand?.[1]) return shorthand[1];

  throw new Error('Repository must use "owner/repository" format.');
}

export function getHfRepo(): string {
  const stored = readSetting(STORAGE_KEY_REPO);
  if (stored.length === 0) return DEFAULT_HF_REPO;
  return normalizeHfRepoInput(stored);
}

export function setHfRepo(repo: string): void {
  writeSetting(STORAGE_KEY_REPO, normalizeHfRepoInput(repo));
}

export function getHfToken(): string {
  return readSetting(STORAGE_KEY_TOKEN);
}

export function setHfToken(token: string): void {
  writeSetting(STORAGE_KEY_TOKEN, token.trim());
}

function getHfHeaders(): Record<string, string> {
  const token = getHfToken();
  return token.length > 0 ? { Authorization: `Bearer ${token}` } : {};
}

function parseCloudProject(value: unknown, index: number): CloudReciterProject {
  if (!isRecord(value)) throw new Error(`Cloud manifest entry ${index + 1} is invalid.`);

  const id = requireString(value.id, `manifest[${index}].id`);
  const projectName = requireString(value.project_name, `manifest[${index}].project_name`);
  const reciter = requireString(value.reciter, `manifest[${index}].reciter`);
  const riwayah = requireString(value.riwayah, `manifest[${index}].riwayah`);
  const folder = stripFolderSlashes(requireString(value.folder, `manifest[${index}].folder`));
  const audioFormat = (optionalString(value.audio_format, `manifest[${index}].audio_format`) ?? '').toLowerCase();

  if (value.available_surahs !== undefined && !Array.isArray(value.available_surahs)) {
    throw new Error(`manifest[${index}].available_surahs must be an array.`);
  }
  const availableSurahs = value.available_surahs === undefined
    ? undefined
    : (value.available_surahs as unknown[]).map((entry, surahIndex) =>
      parseSurahNumber(entry, `manifest[${index}].available_surahs[${surahIndex}]`));

  return {
    id,
    project_name: projectName,
    reciter,
    reciter_english: optionalString(value.reciter_english, `manifest[${index}].reciter_english`),
    riwayah,
    status: parseStatus(value.status, `manifest[${index}].status`),
    folder,
    audio_format: audioFormat,
    available_surahs: availableSurahs,
    total_surahs: availableSurahs?.length,
    description: optionalString(value.description, `manifest[${index}].description`),
    updated_at: optionalString(value.updated_at, `manifest[${index}].updated_at`),
  };
}

export async function fetchCloudProjects(repoOverride?: string): Promise<CloudReciterProject[]> {
  const repo = normalizeHfRepoInput(repoOverride ?? getHfRepo());
  const response = await fetch(
    `https://huggingface.co/datasets/${repo}/resolve/main/projects.json`,
    { cache: 'no-cache', headers: getHfHeaders() },
  );
  if (!response.ok) {
    throw new Error(`Could not read projects.json from ${repo} (HTTP ${response.status}).`);
  }

  const manifest = await response.json();
  if (!Array.isArray(manifest)) {
    throw new Error(`projects.json in ${repo} must contain an array.`);
  }
  return manifest.map((entry, index) => parseCloudProject(entry, index));
}

function cloudUrls(repo: string, folder: string, audioFormat: string, surahNumber: number) {
  const base = `https://huggingface.co/datasets/${repo}/resolve/main/${folder}`;
  const padded = String(surahNumber).padStart(3, '0');
  return {
    jsonUrl: `${base}/json/${padded}.json`,
    audioUrl: `${base}/audio/${padded}.${audioFormat}`,
  };
}

async function fetchCloudDocument(url: string): Promise<unknown> {
  const response = await fetch(url, { cache: 'no-cache', headers: getHfHeaders() });
  if (!response.ok) throw new Error(`Could not read ${url} (HTTP ${response.status}).`);
  return response.json();
}

function parseWord(value: unknown, surah: number, ayah: number, field: string): AlignedWord {
  if (!isRecord(value)) throw new Error(`${field} must be an object.`);
  const position = parseWordIndex(value.w, `${field}.w`);
  const text = requireString(value.text, `${field}.text`);
  const start = requireNumber(value.start, `${field}.start`);
  const end = requireNumber(value.end, `${field}.end`);
  if (end < start) throw new Error(`${field}.end must not be before start.`);

  const phonemes = value.phonemes === undefined ? undefined : cleanPhonemes(value.phonemes as unknown[]);
  const score = optionalNumber(value.score, `${field}.score`);
  return {
    word: text,
    location: `${surah}:${ayah}:${position}`,
    start,
    end,
    ...(score !== undefined ? { score } : {}),
    ...(phonemes && phonemes.length > 0 ? { phonemes } : {}),
    ...(optionalBoolean(value.is_repetition, `${field}.is_repetition`) === true ? { is_repetition: true } : {}),
  };
}

function parseWordRange(value: unknown): [number, number] | null {
  if (typeof value !== 'string') return null;
  const match = value.trim().match(/^(?:\d+):\d+:(\d+)\s*-\s*(?:\d+:){0,2}(\d+)$/);
  if (!match) return null;
  const from = Number(match[1]);
  const to = Number(match[2]);
  return Number.isInteger(from) && Number.isInteger(to) ? [from, to] : null;
}

/**
 * Phrase blocks exist in two published shapes:
 *  - nested:  { phrase, start, end, words: [...] }
 *  - range:   { phrase, start, end, words_range } with the ayah's flat `words`
 *             (this is what the canonical export and older datasets contain)
 */
function parsePhrase(
  value: unknown,
  index: number,
  surah: number,
  ayah: number,
  field: string,
  flatWords: AlignedWord[] | null,
): AyahSegment {
  if (!isRecord(value)) throw new Error(`${field}[${index}] must be an object.`);
  const start = requireNumber(value.start, `${field}[${index}].start`);
  const end = requireNumber(value.end, `${field}[${index}].end`);

  let words: AlignedWord[];
  if (Array.isArray(value.words)) {
    words = value.words.map((word, wordIndex) =>
      parseWord(word, surah, ayah, `${field}[${index}].words[${wordIndex}]`));
  } else if (flatWords) {
    // Words belong to the ayah; the phrase picks the ones centred inside its
    // window, so a boundary word is never counted by two phrases.
    const tolerance = 0.01;
    words = flatWords.filter(word => {
      const middle = (word.start + word.end) / 2;
      return middle >= start - tolerance && middle <= end + tolerance;
    });
    if (words.length === 0) {
      const range = parseWordRange(value.words_range);
      if (range) {
        words = flatWords.filter(word => {
          const position = Number(word.location.split(':').pop());
          return position >= range[0] && position <= range[1];
        });
      }
    }
  } else {
    throw new Error(`${field}[${index}] has no words; add a words array or an ayah-level words list.`);
  }

  return {
    segment: requireNumber(value.phrase, `${field}[${index}].phrase`),
    start,
    end,
    is_repetition: optionalBoolean(value.is_repetition, `${field}[${index}].is_repetition`),
    words,
  };
}

function parseAyah(value: unknown, index: number, surah: number): AyahItem {
  if (!isRecord(value)) throw new Error(`Cloud ayah ${index + 1} is invalid.`);
  const ayah = parseSurahNumber(value.ayah, `ayahs[${index}].ayah`);
  const start = requireNumber(value.start, `ayahs[${index}].start`);
  const end = requireNumber(value.end, `ayahs[${index}].end`);

  const flatWords = Array.isArray(value.words)
    ? value.words.map((word, wordIndex) =>
      parseWord(word, surah, ayah, `ayahs[${index}].words[${wordIndex}]`))
    : null;

  let segments: AyahSegment[];
  if (Array.isArray(value.phrases) && value.phrases.length > 0) {
    segments = value.phrases
      .map((phrase, phraseIndex) =>
        parsePhrase(phrase, phraseIndex, surah, ayah, `ayahs[${index}].phrases`, flatWords))
      .filter(segment => segment.words.length > 0);
    if (segments.length === 0 && flatWords && flatWords.length > 0) {
      segments = [{ segment: 1, start, end, words: flatWords }];
    }
  } else if (flatWords && flatWords.length > 0) {
    segments = [{ segment: 1, start, end, words: flatWords }];
  } else {
    throw new Error(`Cloud ayah ${ayah} has neither phrases nor words.`);
  }
  if (segments.length === 0) {
    throw new Error(`Cloud ayah ${ayah} has no usable word timings.`);
  }

  return {
    ayah,
    start,
    end,
    segments,
    ...(optionalBoolean(value.is_repetition, `ayahs[${index}].is_repetition`) === true ? { is_repetition: true } : {}),
    ...(parseStringArray(value.repeated_ranges, `ayahs[${index}].repeated_ranges`)
      ? { repeated_ranges: parseStringArray(value.repeated_ranges, `ayahs[${index}].repeated_ranges`) }
      : {}),
    ...(parseStringArray(value.repeated_text, `ayahs[${index}].repeated_text`)
      ? { repeated_text: parseStringArray(value.repeated_text, `ayahs[${index}].repeated_text`) }
      : {}),
  };
}

function parseIntro(value: unknown, surah: number): SurahItem['intro'] {
  if (!isRecord(value)) throw new Error('Cloud intro must be an object.');
  if (!Array.isArray(value.words)) throw new Error('Cloud intro.words must be an array.');
  const words = value.words.map((word, index) => parseWord(word, surah, 0, `intro.words[${index}]`));
  const text = optionalString(value.text, 'intro.text');
  return {
    text: text ?? '',
    start: requireNumber(value.start, 'intro.start'),
    end: requireNumber(value.end, 'intro.end'),
    words,
  };
}

export function normalizeRawAyahsToStudio(rawAyahs: unknown, surahNumber: number): AyahItem[] {
  if (!Array.isArray(rawAyahs)) {
    throw new Error(`Cloud surah ${surahNumber} has no ayahs array.`);
  }
  return rawAyahs.map((ayah, index) => parseAyah(ayah, index, surahNumber));
}

function parseCloudSurahDocument(raw: unknown, expectedSurah: number): ParsedSurahDocument {
  if (!isRecord(raw)) throw new Error(`Cloud surah ${expectedSurah} JSON must be an object.`);
  const surah = parseSurahNumber(raw.surah, 'surah');
  if (surah !== expectedSurah) {
    throw new Error(`Cloud JSON declares surah ${surah} but ${expectedSurah} was requested.`);
  }

  return {
    surah,
    surahNameArabic: optionalString(raw.surah_name_arabic, 'surah_name_arabic'),
    surahNameEnglish: optionalString(raw.surah_name_english, 'surah_name_english'),
    duration: optionalNumber(raw.duration, 'duration'),
    status: parseStatus(raw.status, 'status'),
    peaks: parsePeaks(raw.peaks),
    intro: raw.intro === undefined ? undefined : parseIntro(raw.intro, surah),
    ayahs: normalizeRawAyahsToStudio(raw.ayahs, surah),
  };
}

function availableSurahNumbers(project: CloudReciterProject): number[] {
  if (!project.available_surahs || project.available_surahs.length === 0) {
    throw new Error(`Cloud project "${project.project_name}" has no available surahs.`);
  }
  return [...new Set(project.available_surahs)].sort((a, b) => a - b);
}

/** Bounded parallelism: fetch many surah files at once without flooding the host. */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await worker(items[index]);
    }
  });
  await Promise.all(runners);
  return results;
}

export async function openAndImportHfProject(
  project: CloudReciterProject,
  onProgress?: (loaded: number, total: number) => void,
): Promise<boolean> {
  const repo = getHfRepo();
  const folder = stripFolderSlashes(project.folder);
  const audioFormat = (project.audio_format ?? '').toLowerCase();
  const surahNumbers = availableSurahNumbers(project);
  const reciter = requireString(project.reciter, 'reciter');
  const riwayah = requireString(project.riwayah, 'riwayah');
  const displayName = requireString(project.project_name, 'project_name');

  // Every surah JSON is independent: download them together, not one by one.
  let loaded = 0;
  onProgress?.(0, surahNumbers.length);
  const surahs = await mapWithConcurrency(surahNumbers, 6, async surahNumber => {
    const urls = cloudUrls(repo, folder, audioFormat, surahNumber);
    const document = parseCloudSurahDocument(await fetchCloudDocument(urls.jsonUrl), surahNumber);
    const meta = getSurahMeta(surahNumber);
    loaded += 1;
    onProgress?.(loaded, surahNumbers.length);

    return {
      surah_number: surahNumber,
      surah_name_arabic: document.surahNameArabic ?? meta.arabic,
      surah_name_english: document.surahNameEnglish ?? meta.english,
      ...(audioFormat ? { audio_url: urls.audioUrl } : {}),
      status: document.status ?? project.status ?? 'needs_review',
      ...(document.duration !== undefined ? { audio_duration_seconds: document.duration } : {}),
      ...(document.peaks ? { peaks: document.peaks } : {}),
      ...(document.intro ? { intro: document.intro } : {}),
      ayahs: document.ayahs,
    } satisfies SurahItem;
  });

  const projectData: AlignerProject = {
    project_name: displayName,
    reciter,
    app_version: '2.0.0',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    settings: {
      snapping_tolerance_ms: 25,
      confidence_warning_threshold: 0.85,
      auto_save_interval_s: 30,
      reciter_name: project.reciter_english ?? reciter,
      riwayah,
      cloud_origin: true,
      cloud_repo: repo,
      cloud_folder: folder,
      cloud_id: project.id,
    },
    surahs,
  };
  if (isTauriEnvironment()) {
    // Rust allocates the project file, so importing never overwrites a local
    // project that happens to share the dataset's name.
    const created = await createProject(projectData.project_name, projectData);
    if (!created?.file) throw new Error('Could not create the imported project file.');
    projectData.file_name = created.file;
  } else {
    projectData.file_name = await uniqueVaultFileName(
      safeProjectFileName(projectData.project_name),
      projectData.created_at,
    );
    await vaultSave(projectData.file_name, projectData);
  }

  projectStore.loadProject(projectData);
  projectStore.selectSurah(surahNumbers[0]);
  projectStore.currentTab.value = 'studio';
  return true;
}

export interface UploadCloudResult {
  success: boolean;
  folder: string;
  collision?: boolean;
  existingProject?: CloudReciterProject;
  suggestedFolder?: string;
  error?: string;
  uploadedFiles?: string[];
}

export interface UploadHfProjectOptions {
  overwrite?: boolean;
  targetFolder?: string;
  commitMessage?: string;
  repo?: string;
  token?: string;
  uploadAudio?: boolean;
  audioFormat?: string;
  onProgress?: (status: string) => void;
}

export async function checkCloudProjectCollision(
  folder: string,
  repoName?: string,
): Promise<{ collision: boolean; existing?: CloudReciterProject; suggestedFolder: string }> {
  const repo = normalizeHfRepoInput(repoName ?? getHfRepo());
  const target = stripFolderSlashes(folder);
  const projects = await fetchCloudProjects(repo);
  const match = projects.find(project =>
    project.folder.toLowerCase() === target.toLowerCase() || project.id.toLowerCase() === target.toLowerCase());

  if (!match) return { collision: false, suggestedFolder: target };

  let suffix = 2;
  let candidate = `${target}_${suffix}`;
  while (projects.some(project => project.folder.toLowerCase() === candidate.toLowerCase())) {
    suffix++;
    candidate = `${target}_${suffix}`;
  }
  return { collision: true, existing: match, suggestedFolder: candidate };
}

function extensionFromMime(mime: string): string {
  const normalized = mime.trim().toLowerCase();
  if (normalized.includes('mpeg') || normalized.includes('mp3')) return 'mp3';
  if (normalized.includes('mp4') || normalized.includes('m4a')) return 'm4a';
  if (normalized.includes('wav')) return 'wav';
  if (normalized.includes('ogg')) return 'ogg';
  if (normalized.includes('flac')) return 'flac';
  throw new Error(`Unsupported audio MIME type: ${mime}.`);
}

export async function getSurahAudioBlob(surah: SurahItem): Promise<CloudAudio> {
  if (surah.audio_embedded) {
    const mime = requireString(surah.audio_embedded.mime, 'audio_embedded.mime');
    const base64 = requireString(surah.audio_embedded.base64, 'audio_embedded.base64');
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
    const blob = new Blob([bytes], { type: mime });
    return { blob, ext: extensionFromMime(mime), size: blob.size };
  }

  const url = resolveAudioSourceUrl(surah);
  if (url.length === 0) throw new Error(`Surah ${surah.surah_number} has no audio source.`);

  const response = await fetch(url);
  if (!response.ok) throw new Error(`Could not read audio for surah ${surah.surah_number} (HTTP ${response.status}).`);
  const blob = await response.blob();
  if (blob.size === 0) throw new Error(`Audio for surah ${surah.surah_number} is empty.`);
  return { blob, ext: extensionFromMime(blob.type), size: blob.size };
}

export async function inspectProjectAudioReachability(project: AlignerProject): Promise<{
  reachableCount: number;
  totalBytes: number;
  surahsWithAudio: number[];
}> {
  let reachableCount = 0;
  let totalBytes = 0;
  const surahsWithAudio: number[] = [];

  for (const surah of project.surahs ?? []) {
    if (surah.audio_embedded?.base64) {
      reachableCount++;
      totalBytes += Math.round((surah.audio_embedded.base64.length * 3) / 4);
      surahsWithAudio.push(surah.surah_number);
      continue;
    }

    const url = resolveAudioSourceUrl(surah);
    const sessionUrl = /^(blob|data):/.test(url);
    const localAsset = /^https?:\/\/(asset\.localhost|127\.0\.0\.1|localhost)/.test(url);
    if (sessionUrl || localAsset) {
      reachableCount++;
      surahsWithAudio.push(surah.surah_number);
    }
  }

  return { reachableCount, totalBytes, surahsWithAudio };
}

function targetFolderFor(project: AlignerProject, options: UploadHfProjectOptions): string {
  if (options.targetFolder) return stripFolderSlashes(options.targetFolder);
  if (project.settings?.cloud_folder) return stripFolderSlashes(project.settings.cloud_folder);

  const name = project.reciter ?? project.settings?.reciter_name ?? project.project_name;
  if (!name || name.trim().length === 0) {
    throw new Error('Set a reciter name or choose a target folder before uploading.');
  }
  const sanitized = name.replace(/[^a-zA-Z0-9_\u0600-\u06FF\s-]/g, '').trim().replace(/\s+/g, '_');
  return `reciters/${sanitized}`;
}

async function readManifest(repo: string, token: string): Promise<CloudReciterProject[]> {
  const response = await fetch(`https://huggingface.co/datasets/${repo}/resolve/main/projects.json`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (response.status === 404) return [];
  if (!response.ok) throw new Error(`Could not read projects.json (HTTP ${response.status}).`);

  const data = await response.json();
  if (!Array.isArray(data)) throw new Error('projects.json must contain an array.');
  return data.map((entry, index) => parseCloudProject(entry, index));
}

function inferAudioFormat(project: AlignerProject): string {
  const known = ['mp3', 'wav', 'm4a', 'ogg', 'flac', 'aac', 'opus'];
  for (const surah of project.surahs ?? []) {
    const file = surah.audio_embedded?.name ?? surah.audio_file ?? '';
    const extension = file.split('.').pop()?.toLowerCase() ?? '';
    if (known.includes(extension)) return extension;
  }
  return '';
}

export async function uploadProjectToHfDataset(
  project: AlignerProject,
  options: UploadHfProjectOptions = {},
): Promise<UploadCloudResult> {
  const repo = normalizeHfRepoInput(options.repo ?? getHfRepo());
  const token = (options.token ?? getHfToken()).trim();
  if (token.length === 0) {
    return {
      success: false,
      folder: '',
      error: 'A Hugging Face token with write permission is required in Dataset Settings.',
    };
  }

  const folder = targetFolderFor(project, options);
  const isCloudOrigin = Boolean(project.settings?.cloud_origin && project.settings?.cloud_folder);

  try {
    options.onProgress?.('Verifying destination repository…');
    if (!options.overwrite && !isCloudOrigin) {
      const collision = await checkCloudProjectCollision(folder, repo);
      if (collision.collision) {
        return {
          success: false,
          collision: true,
          folder,
          existingProject: collision.existing,
          suggestedFolder: collision.suggestedFolder,
          error: `A recitation project already exists in folder "${folder}".`,
        };
      }
    }

    options.onProgress?.('Serializing canonical Surah JSON timings…');
    const files: Array<{ path: string; content: Blob }> = [];
    const uploadedExtensions = new Set<string>();

    for (const surah of project.surahs ?? []) {
      const padded = String(surah.surah_number).padStart(3, '0');
      files.push({
        path: `${folder}/json/${padded}.json`,
        content: new Blob([exportCanonicalJson(surah, true)], { type: 'application/json' }),
      });

      if (options.uploadAudio) {
        options.onProgress?.(`Extracting audio for Surah ${padded}…`);
        const audio = await getSurahAudioBlob(surah);
        files.push({ path: `${folder}/audio/${padded}.${audio.ext}`, content: audio.blob });
        uploadedExtensions.add(audio.ext);
      }
    }

    options.onProgress?.('Fetching repository manifest…');
    const manifest = await readManifest(repo, token);
    const existingIndex = manifest.findIndex(entry =>
      entry.folder.toLowerCase() === folder.toLowerCase() || entry.id.toLowerCase() === folder.toLowerCase());

    // Audio format is metadata only. Timing-only uploads are valid: the
    // manifest simply declares no audio for a project that has none.
    let audioFormat = '';
    if (uploadedExtensions.size > 1) {
      throw new Error('Uploaded audio files use different formats; normalize them before uploading.');
    } else if (uploadedExtensions.size === 1) {
      [audioFormat] = uploadedExtensions;
    } else if (existingIndex >= 0) {
      audioFormat = manifest[existingIndex].audio_format ?? '';
    } else if (options.audioFormat) {
      audioFormat = options.audioFormat.trim().toLowerCase();
    } else {
      audioFormat = inferAudioFormat(project);
    }

    const surahNumbers = (project.surahs ?? []).map(surah => surah.surah_number).sort((a, b) => a - b);
    const reciter = requireString(project.reciter ?? project.settings?.reciter_name, 'reciter');
    const riwayah = requireString(project.settings?.riwayah, 'riwayah');
    const entry: CloudReciterProject = {
      id: stripFolderSlashes(folder).replace(/^reciters\//, ''),
      project_name: requireString(project.project_name, 'project_name'),
      reciter,
      reciter_english: project.settings?.reciter_name,
      riwayah,
      folder,
      audio_format: audioFormat,
      available_surahs: surahNumbers,
      total_surahs: surahNumbers.length,
      description: 'Aligned with Quran Recite Studio.',
      updated_at: new Date().toISOString(),
    };

    if (existingIndex >= 0) manifest[existingIndex] = { ...manifest[existingIndex], ...entry };
    else manifest.push(entry);

    files.push({
      path: 'projects.json',
      content: new Blob([JSON.stringify(manifest, null, 2)], { type: 'application/json' }),
    });

    options.onProgress?.(`Uploading ${files.length} files to Hugging Face…`);
    const commitMessage = options.commitMessage
      ?? `${isCloudOrigin ? 'Update' : 'Add'} ${project.project_name} [Quran Recite Studio]`;
    await uploadFiles({
      repo: { type: 'dataset', name: repo },
      accessToken: token,
      commitTitle: commitMessage,
      files,
    });

    options.onProgress?.('Updating local sync metadata…');
    if (!project.settings) {
      project.settings = {
        snapping_tolerance_ms: 25,
        confidence_warning_threshold: 0.85,
        auto_save_interval_s: 30,
        riwayah,
      };
    }
    project.settings.cloud_origin = true;
    project.settings.cloud_folder = folder;
    project.settings.cloud_repo = repo;
    project.settings.cloud_id = entry.id;
    projectStore.scheduleAutosave();

    return { success: true, folder, uploadedFiles: files.map(file => file.path) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { success: false, folder, error: message };
  }
}
