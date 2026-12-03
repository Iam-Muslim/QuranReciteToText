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
import { vaultSave, safeProjectFileName, uniqueVaultFileName, persistProjectAudio } from './projectVault';
import {
  listFiles,
  createRepo,
  commitIter,
  listCommits,
  type CommitOperation,
  type CommitOutput,
} from '@huggingface/hub';
import { exportCanonicalJson, exportPeaksJson, cleanPhonemes } from './exporters';
import { getSurahMeta } from '../data/quranMetadata';
import { isRecord } from './jsonGuards';

const STORAGE_KEY_REPO = 'quran_hf_dataset_repo';
const STORAGE_KEY_TOKEN = 'quran_hf_access_token';
const DEFAULT_HF_REPO = 'TheGreatQuran/Quran-recite2text';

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

function parseStatus(value: unknown, _field: string): SurahStatus | undefined {
  // Status is cosmetic metadata: an unknown or missing value must never stop a
  // dataset from opening. Older manifests used free-form labels here.
  if (typeof value !== 'string') return undefined;
  const valid: SurahStatus[] = ['verified', 'needs_review', 'aligned', 'unaligned'];
  const normalized = value.trim().toLowerCase();
  return valid.includes(normalized as SurahStatus) ? normalized as SurahStatus : undefined;
}

function parseSurahNumber(value: unknown, field: string): number {
  const number = requireNumber(value, field);
  if (!Number.isInteger(number) || number < 1 || number > 114) {
    throw new Error(`Cloud field ${field} must be a surah number between 1 and 114.`);
  }
  return number;
}

/** Al-Baqarah alone has 286 ayahs, so this must not reuse the surah range. */
function parseAyahNumber(value: unknown, field: string): number {
  const number = requireNumber(value, field);
  if (!Number.isInteger(number) || number < 1 || number > 286) {
    throw new Error(`Cloud field ${field} must be an ayah number between 1 and 286.`);
  }
  return number;
}

/** Accepts [1, "2", 36] and skips junk instead of failing the whole manifest. */
function parseSurahList(value: unknown, field: string): number[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new Error(`Cloud field ${field} must be an array.`);
  const numbers: number[] = [];
  for (const entry of value) {
    const number = typeof entry === 'string' ? Number(entry.trim()) : entry;
    if (typeof number === 'number' && Number.isInteger(number) && number >= 1 && number <= 114) {
      numbers.push(number);
    }
  }
  return [...new Set(numbers)];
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

/** Path relative to the project folder, or null when it lives elsewhere. */
function relativeToFolder(path: string, folder: string): string | null {
  const prefix = folder.length > 0 ? `${folder}/` : '';
  if (prefix.length > 0 && !path.startsWith(prefix)) return null;
  return path.slice(prefix.length);
}

/** Folder names may contain spaces or Arabic; encode each path segment once. */
function encodeRepoPath(path: string): string {
  return stripFolderSlashes(path)
    .split('/')
    .filter(segment => segment.length > 0)
    .map(segment => encodeURIComponent(segment))
    .join('/');
}

const AUDIO_EXTENSIONS = ['mp3', 'wav', 'm4a', 'ogg', 'flac', 'aac', 'opus'];
const AUDIO_EXTENSION_PATTERN = AUDIO_EXTENSIONS.join('|');

function readSetting(key: string): string {
  if (typeof localStorage === 'undefined') return '';
  try {
    return localStorage.getItem(key) ?? '';
  } catch (error) {
    console.warn('Could not read cloud setting:', error);
    return '';
  }
}

function writeSetting(key: string, value: string): void {
  if (typeof localStorage === 'undefined') return;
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

/**
 * Manifest entries are read leniently: `folder`/`id` can be inferred from one
 * another and every human-readable field has a fallback. A dataset written by
 * another tool must open without edits.
 */
function parseCloudProject(value: unknown, index: number): CloudReciterProject {
  if (!isRecord(value)) throw new Error(`Cloud manifest entry ${index + 1} is invalid.`);

  const folder = stripFolderSlashes(
    optionalString(value.folder, `manifest[${index}].folder`)
    ?? optionalString(value.id, `manifest[${index}].id`)
    ?? '',
  );
  if (folder.length === 0) {
    throw new Error(`Cloud manifest entry ${index + 1} has no folder or id.`);
  }

  const folderLabel = labelFromFolder(folder, folder);
  const id = optionalString(value.id, `manifest[${index}].id`) ?? folder;
  const projectName = optionalString(value.project_name, `manifest[${index}].project_name`) ?? folderLabel;
  const reciter = optionalString(value.reciter, `manifest[${index}].reciter`)
    ?? optionalString(value.reciter_english, `manifest[${index}].reciter_english`)
    ?? '';
  // Only show a reciter subtitle when the user actually added one; never fall back to the project name.
  const riwayah = optionalString(value.riwayah, `manifest[${index}].riwayah`) ?? 'Hafs';
  const audioFormat = (optionalString(value.audio_format, `manifest[${index}].audio_format`) ?? '').toLowerCase();
  const availableSurahs = parseSurahList(value.available_surahs, `manifest[${index}].available_surahs`);

  return {
    id,
    project_id: optionalString(value.project_id, `manifest[${index}].project_id`),
    last_commit: optionalString(value.last_commit, `manifest[${index}].last_commit`),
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

function extractManifestEntries(data: unknown): unknown[] {
  if (Array.isArray(data)) return data;
  if (isRecord(data)) {
    for (const key of ['projects', 'reciters', 'entries']) {
      if (Array.isArray(data[key])) return data[key] as unknown[];
    }
  }
  throw new Error('projects.json must contain an array of projects.');
}

function authHint(status: number): string {
  return status === 401 || status === 403
    ? ' The dataset may be private — add a Hugging Face token in Dataset Settings.'
    : '';
}

/**
 * A dataset is valid without projects.json. When the manifest is absent (or
 * empty), the folder tree is the only source of truth: every `<folder>/json/NNN.json`
 * becomes a project, and matching `<folder>/audio/NNN.ext` supplies the format.
 */
export function buildCloudProjectsFromFilePaths(paths: string[], repo: string): CloudReciterProject[] {
  interface Discovered {
    surahs: Set<number>;
    hasTimings: boolean;
    audioExt: string;
  }
  const folders = new Map<string, Discovered>();
  const folderFor = (folder: string): Discovered => {
    const key = stripFolderSlashes(folder);
    let entry = folders.get(key);
    if (!entry) {
      entry = { surahs: new Set(), hasTimings: false, audioExt: '' };
      folders.set(key, entry);
    }
    return entry;
  };
  const addSurah = (folder: string, value: string, isTiming: boolean) => {
    const number = Number(value);
    if (!Number.isInteger(number) || number < 1 || number > 114) return;
    const entry = folderFor(folder);
    entry.surahs.add(number);
    if (isTiming) entry.hasTimings = true;
  };

  for (const rawPath of paths) {
    const path = rawPath.replace(/^\/+/, '');
    if (/(?:^|\/)peaks\/\d{1,3}\.json$/i.test(path)) continue;
    const jsonMatch = path.match(/^(?:(.*)\/)?json\/(\d{1,3})\.json$/i)
      ?? path.match(/^(?:(.*)\/)?(\d{1,3})\.json$/i);
    if (jsonMatch) {
      addSurah(jsonMatch[1] ?? '', jsonMatch[2], true);
      continue;
    }
    // Try the `<folder>/audio/NNN.ext` layout first so the greedy folder group
    // cannot swallow the `audio/` segment and orphan the audio format.
    const audioMatch = new RegExp(
      `^(?:(.*)\\/)?audio\\/(\\d{1,3})\\.(${AUDIO_EXTENSION_PATTERN})$`,
      'i',
    ).exec(path) ?? new RegExp(
      `^(?:(.*)\\/)?(\\d{1,3})\\.(${AUDIO_EXTENSION_PATTERN})$`,
      'i',
    ).exec(path);
    if (audioMatch) {
      const entry = folderFor(audioMatch[1] ?? '');
      if (!entry.audioExt) entry.audioExt = audioMatch[3].toLowerCase();
    }
  }

  const repoLabel = repo.split('/').filter(Boolean).pop() ?? repo;
  return [...folders.entries()]
    .filter(([, entry]) => entry.hasTimings && entry.surahs.size > 0)
    .map(([folder, entry]) => {
      const label = folder.split('/').filter(Boolean).pop() ?? repoLabel;
      const display = label.replace(/[_-]+/g, ' ').trim() || repoLabel;
      return {
        id: folder.length > 0 ? folder.replace(/^reciters\//, '') : repoLabel,
        project_name: display,
        reciter: '',
        riwayah: 'Hafs',
        status: 'needs_review' as SurahStatus,
        folder,
        audio_format: entry.audioExt,
        available_surahs: [...entry.surahs].sort((a, b) => a - b),
        total_surahs: entry.surahs.size,
        description: 'Discovered from dataset files (no projects.json).',
      };
    })
    .sort((a, b) => a.folder.localeCompare(b.folder));
}

export interface RepoFileEntry {
  type: string;
  path: string;
  size: number;
  /** Git blob SHA-1 for small files; LFS/Xet metadata is exposed separately. */
  oid?: string;
  lfsOid?: string;
  xetHash?: string;
}

/** Raw file listing; one paginated call to the Hugging Face tree API. */
/** True for a Hub API 404 (empty repo, or a folder that does not exist yet). */
function isHubNotFound(error: unknown): boolean {
  return Boolean(
    error
    && typeof error === 'object'
    && (error as { statusCode?: number }).statusCode === 404,
  );
}

/** Bypass Chromium/WebView2 HTTP cache for Hub metadata, commits, and manifests. */
const noStoreFetch: typeof fetch = (input, init) => {
  if (!init) return fetch(input, { cache: 'no-store' });
  return init.cache ? fetch(input, init) : fetch(input, { ...init, cache: 'no-store' });
};

async function listRepoFiles(
  repo: string,
  token?: string,
  path?: string,
  revision?: string,
): Promise<RepoFileEntry[]> {
  const accessToken = (token ?? getHfToken()).trim();
  const params: {
    repo: { type: 'dataset'; name: string };
    recursive: true;
    path?: string;
    revision?: string;
    accessToken?: string;
    fetch?: typeof fetch;
  } = { repo: { type: 'dataset', name: repo }, recursive: true, fetch: noStoreFetch };
  if (path) params.path = stripFolderSlashes(path);
  if (revision) params.revision = revision;
  if (accessToken.length > 0) params.accessToken = accessToken;

  const files: RepoFileEntry[] = [];
  try {
    for await (const entry of listFiles(params)) {
      files.push({
        type: entry.type,
        path: entry.path,
        size: entry.size ?? 0,
        oid: entry.oid,
        lfsOid: entry.lfs?.oid,
        xetHash: entry.xetHash,
      });
    }
  } catch (error) {
    // A brand-new project folder (or an empty dataset) does not exist yet.
    // Uploading must treat that as "no remote files", not as a failure.
    if (isHubNotFound(error)) return [];
    throw error;
  }
  return files;
}

async function discoverCloudProjects(repo: string): Promise<CloudReciterProject[]> {
  try {
    const files = await listRepoFiles(repo);
    return buildCloudProjectsFromFilePaths(files.map(file => file.path), repo);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Could not list the dataset "${repo}": ${message}. Check the repository name and token in Dataset Settings.`,
    );
  }
}

async function fetchManifestWithRetry(url: string): Promise<Response> {
  let lastError: unknown;
  const delays = [0, 400, 900];
  for (let i = 0; i < delays.length; i++) {
    if (delays[i] > 0) {
      await new Promise(resolve => setTimeout(resolve, delays[i]));
    }
    try {
      const response = await fetch(url, { cache: 'no-store', headers: getHfHeaders() });
      // Do not retry deterministic 4xx client errors (except 429 rate-limit)
      if (response.ok || (response.status >= 400 && response.status < 500 && response.status !== 429)) {
        return response;
      }
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export async function fetchCloudProjects(repoOverride?: string): Promise<CloudReciterProject[]> {
  const repo = normalizeHfRepoInput(repoOverride ?? getHfRepo());
  const url = `https://huggingface.co/datasets/${repo}/resolve/main/projects.json`;
  const response = await fetchManifestWithRetry(url);

  if (response.status === 404) {
    // No manifest: fall back to the folder tree instead of failing.
    return discoverCloudProjects(repo);
  }
  if (!response.ok) {
    throw new Error(`Could not read projects.json from ${repo} (HTTP ${response.status}).${authHint(response.status)}`);
  }

  let manifest: unknown;
  try {
    manifest = await response.json();
  } catch {
    // If projects.json was corrupted or returned non-JSON HTML, try discovering folder tree before failing.
    try {
      const discovered = await discoverCloudProjects(repo);
      if (discovered.length > 0) return discovered;
    } catch {
      // fall through to clear invalid JSON error
    }
    throw new Error(`projects.json in ${repo} is not valid JSON.`);
  }
  const projects = extractManifestEntries(manifest).map((entry, index) => parseCloudProject(entry, index));
  if (projects.length === 0) return discoverCloudProjects(repo);
  return projects;
}

function cloudUrls(
  repo: string,
  folder: string,
  audioFormat: string,
  surahNumber: number,
  jsonRevision = 'main',
) {
  const prefix = `https://huggingface.co/datasets/${repo}/resolve`;
  const folderPath = folder ? `/${encodeRepoPath(folder)}` : '';
  const padded = String(surahNumber).padStart(3, '0');
  return {
    // Timings may be pinned to a commit during a pull; audio and peaks always
    // stream from the latest commit so later media updates are picked up.
    jsonUrl: `${prefix}/${encodeURIComponent(jsonRevision)}${folderPath}/json/${padded}.json`,
    peaksUrl: `${prefix}/main${folderPath}/peaks/${padded}.json`,
    audioUrl: audioFormat
      ? `${prefix}/main${folderPath}/audio/${padded}.${audioFormat}`
      : '',
  };
}

/** Manifest entries without available_surahs still open: inspect the folder. */
async function discoverSurahNumbers(repo: string, folder: string): Promise<number[]> {
  const files = await listRepoFiles(repo, undefined, folder);
  const numbers = new Set<number>();
  for (const file of files) {
    if (file.type !== 'file') continue;
    if (/(?:^|\/)peaks\/\d{1,3}\.json$/i.test(file.path)) continue;
    const match = file.path.match(/(?:^|\/)(\d{1,3})\.json$/i);
    if (!match) continue;
    const number = Number(match[1]);
    if (Number.isInteger(number) && number >= 1 && number <= 114) numbers.add(number);
  }
  return [...numbers].sort((a, b) => a - b);
}

async function discoverAudioFormat(repo: string, folder: string): Promise<string> {
  const files = await listRepoFiles(repo, undefined, folder);
  for (const file of files) {
    if (file.type !== 'file') continue;
    const match = new RegExp(`(?:^|/)audio/\\d{1,3}\\.(${AUDIO_EXTENSION_PATTERN})$`, 'i').exec(file.path);
    if (match) return match[1].toLowerCase();
  }
  return '';
}

async function fetchCloudDocument(url: string, signal?: AbortSignal): Promise<unknown> {
  const response = await fetch(url, { cache: 'no-store', headers: getHfHeaders(), signal });
  if (!response.ok) throw new Error(`Could not read ${url} (HTTP ${response.status}).`);
  return response.json();
}

/** A single transient network hiccup must not abort a whole project import. */
async function fetchCloudDocumentWithRetry(url: string, signal?: AbortSignal): Promise<unknown> {
  try {
    return await fetchCloudDocument(url, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    await new Promise(resolve => setTimeout(resolve, 400));
    return fetchCloudDocument(url, signal);
  }
}

function abortError(): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('Import cancelled.', 'AbortError');
  }
  const error = new Error('Import cancelled.');
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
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
  const ref = optionalString(value.ref, `${field}.ref`);
  return {
    word: text,
    location: `${surah}:${ayah}:${position}`,
    ...(ref ? { ref } : {}),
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
  const ayah = parseAyahNumber(value.ayah, `ayahs[${index}].ayah`);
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

  const matchedRef = optionalString(value.matched_ref, `ayahs[${index}].matched_ref`);
  return {
    ayah,
    start,
    end,
    ...(matchedRef ? { matched_ref: matchedRef } : {}),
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
  return [...new Set(project.available_surahs ?? [])]
    .filter(number => Number.isInteger(number) && number >= 1 && number <= 114)
    .sort((a, b) => a - b);
}

function labelFromFolder(folder: string, fallback: string): string {
  const label = folder.split('/').filter(Boolean).pop() ?? fallback;
  return label.replace(/[_-]+/g, ' ').trim() || fallback;
}

/** Bounded parallelism: fetch many surah files at once without flooding the host. */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      throwIfAborted(signal);
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await worker(items[index]);
    }
  });
  await Promise.all(runners);
  throwIfAborted(signal);
  return results;
}

export async function openAndImportHfProject(
  project: CloudReciterProject,
  onProgress?: (loaded: number, total: number) => void,
  signal?: AbortSignal,
): Promise<boolean> {
  throwIfAborted(signal);
  const repo = getHfRepo();
  const folder = stripFolderSlashes(project.folder || project.id || '');
  const displayName = project.project_name?.trim() || labelFromFolder(folder, repo.split('/').pop() || repo);
  const reciter = project.reciter?.trim() || project.reciter_english?.trim() || '';
  const riwayah = project.riwayah?.trim() || 'Hafs';

  // Pin to the current remote HEAD so the tree listing and downloaded JSON belong
  // to the exact same commit snapshot for atomic future syncs and conflict checks.
  const remoteHead = await remoteHeadOid(repo, getHfToken()).catch(() => '');

  // Timings are the only files downloaded. Audio stays on Hugging Face and is
  // streamed by the studio (HTTP range) instead of being fetched in bulk.
  // One tree call also captures the object ids needed for cheap future syncs.
  let remoteFiles: RepoFileEntry[] = [];
  try {
    remoteFiles = await listRepoFiles(repo, getHfToken(), folder, remoteHead || undefined);
  } catch (error) {
    console.warn('Could not list the dataset before importing:', error);
  }
  const remoteJsonOids: Record<string, string> = {};
  const remoteAudioHashes: Record<string, string> = {};
  const remotePeakSurahs = new Set<number>();
  let treeAudioFormat = '';
  for (const file of remoteFiles) {
    if (file.type !== 'file') continue;
    const relative = relativeToFolder(file.path, folder);
    if (!relative) continue;
    const jsonMatch = /^json\/(\d{1,3})\.json$/i.exec(relative);
    if (jsonMatch && file.oid) remoteJsonOids[`json/${paddedSurah(Number(jsonMatch[1]))}.json`] = file.oid;
    const peakMatch = /^peaks\/(\d{1,3})\.json$/i.exec(relative);
    if (peakMatch) {
      const number = Number(peakMatch[1]);
      if (number >= 1 && number <= 114) remotePeakSurahs.add(number);
    }
    const audioMatch = new RegExp(`^audio/(\\d{1,3})\\.(${AUDIO_EXTENSION_PATTERN})$`, 'i').exec(relative);
    if (audioMatch) {
      if (!treeAudioFormat) treeAudioFormat = audioMatch[2].toLowerCase();
      if (file.lfsOid) remoteAudioHashes[String(Number(audioMatch[1]))] = file.lfsOid;
    }
  }

  let surahNumbers = availableSurahNumbers(project);
  if (surahNumbers.length === 0) {
    surahNumbers = [...new Set(remoteFiles
      .map(file => relativeToFolder(file.path, folder))
      .map(relative => (relative ? /^json\/(\d{1,3})\.json$/i.exec(relative)?.[1] : undefined))
      .filter((value): value is string => Boolean(value))
      .map(Number)
      .filter(number => Number.isInteger(number) && number >= 1 && number <= 114))]
      .sort((a, b) => a - b);
  }
  if (surahNumbers.length === 0) surahNumbers = await discoverSurahNumbers(repo, folder);
  throwIfAborted(signal);
  if (surahNumbers.length === 0) {
    throw new Error(`Cloud project "${displayName}" contains no json/<surah>.json timings.`);
  }

  let audioFormat = (project.audio_format ?? '').toLowerCase() || treeAudioFormat;
  if (audioFormat.length === 0) audioFormat = await discoverAudioFormat(repo, folder);
  throwIfAborted(signal);

  let loaded = 0;
  onProgress?.(0, surahNumbers.length);
  const surahs = await mapWithConcurrency(surahNumbers, 6, async surahNumber => {
    const urls = cloudUrls(repo, folder, audioFormat, surahNumber, remoteHead || undefined);
    const streamUrls = cloudUrls(repo, folder, audioFormat, surahNumber);
    let document: ParsedSurahDocument;
    try {
      document = parseCloudSurahDocument(
        await fetchCloudDocumentWithRetry(urls.jsonUrl, signal),
        surahNumber,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Surah ${surahNumber} could not be imported: ${message}`);
    }
    loaded += 1;
    onProgress?.(loaded, surahNumbers.length);
    const waveformUrl = remotePeakSurahs.has(surahNumber) ? streamUrls.peaksUrl : undefined;
    return surahFromDocument(document, surahNumber, streamUrls.audioUrl, project.status, waveformUrl);
  }, signal);

  throwIfAborted(signal);

  // A legacy manifest entry has no project_id. The manifest's own id (or the
  // folder) is then the ownership token, so a re-export is a sync rather than a
  // foreign collision. New entries get a real project_id.
  const identity = project.project_id || project.id || folder;
  const syncedHashes = await syncedHashesFor(surahs);
  const projectData: AlignerProject = {
    id: identity,
    project_name: displayName,
    reciter,
    app_version: '2.0.0',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    settings: {
      snapping_tolerance_ms: 25,
      auto_save_interval_s: 30,
      ...(project.reciter_english ? { reciter_name: project.reciter_english } : {}),
      riwayah,
      cloud_origin: true,
      cloud_repo: repo,
      cloud_folder: folder,
      cloud_id: project.id,
      cloud_project_id: identity,
      cloud_commit_oid: remoteHead || project.last_commit,
      cloud_last_sync: new Date().toISOString(),
      cloud_synced_files: syncedHashes,
      cloud_remote_oids: remoteJsonOids,
      cloud_audio_hashes: remoteAudioHashes,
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
  deletedFiles?: string[];
  skippedFiles?: string[];
  commitOid?: string;
  /** Nothing differed from the remote; no commit was created. */
  upToDate?: boolean;
  /** Remote moved on since the last sync; nothing was committed. */
  conflict?: boolean;
}

export interface UploadProgress {
  /** 0-100, weighted by file size. */
  percent: number;
  uploadedBytes: number;
  totalBytes: number;
  label: string;
}

export interface UploadHfProjectOptions {
  overwrite?: boolean;
  targetFolder?: string;
  commitMessage?: string;
  repo?: string;
  token?: string;
  uploadAudio?: boolean;
  audioFormat?: string;
  /** Stable local identity; prevents two same-named projects from sharing a folder. */
  projectId?: string;
  /** Remote HEAD captured at the last successful sync. */
  expectedParentCommit?: string;
  /** Commit anyway when the remote HEAD moved (last writer wins). */
  force?: boolean;
  abortSignal?: AbortSignal;
  onProgress?: (status: string) => void;
  onUploadProgress?: (progress: UploadProgress) => void;
}

export interface HfConnectionStatus {
  ok: boolean;
  /** Authenticated Hugging Face user, when the token is valid. */
  user?: string;
  repoExists: boolean;
  error?: string;
}

/**
 * Checks the token and the dataset before an upload, so a first export reports
 * "token invalid" / "dataset missing" instead of failing inside the commit.
 */
export async function verifyHfConnection(
  repoInput?: string,
  tokenInput?: string,
): Promise<HfConnectionStatus> {
  const repo = normalizeHfRepoInput(repoInput ?? getHfRepo());
  const token = (tokenInput ?? getHfToken()).trim();
  if (token.length === 0) {
    return { ok: false, repoExists: false, error: 'Add a Hugging Face write token first.' };
  }

  const headers = { Authorization: `Bearer ${token}` };
  let user = '';
  try {
    const whoami = await fetch('https://huggingface.co/api/whoami-v2', { headers, cache: 'no-store' });
    if (whoami.status === 401) {
      return { ok: false, repoExists: false, error: 'Hugging Face rejected the token (401). Create a new token with write access.' };
    }
    if (!whoami.ok) {
      return { ok: false, repoExists: false, error: `Could not verify the Hugging Face token (HTTP ${whoami.status}).` };
    }
    const identity: unknown = await whoami.json();
    if (isRecord(identity) && typeof identity.name === 'string') user = identity.name;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, repoExists: false, error: `Could not reach Hugging Face: ${message}` };
  }

  try {
    const repoInfo = await fetch(`https://huggingface.co/api/datasets/${repo}`, { headers, cache: 'no-store' });
    if (repoInfo.status === 200) return { ok: true, user, repoExists: true };
    if (repoInfo.status === 404) return { ok: true, user, repoExists: false };
    if (repoInfo.status === 401 || repoInfo.status === 403) {
      return { ok: false, repoExists: false, error: `The token has no access to ${repo} (HTTP ${repoInfo.status}).` };
    }
    // A private repo can hide behind unrelated codes; let the upload decide.
    return { ok: true, user, repoExists: false };
  } catch {
    return { ok: true, user, repoExists: false };
  }
}

function uniqueFolderCandidate(
  folder: string,
  projects: CloudReciterProject[],
  occupiedFolders: Set<string> = new Set(),
): string {
  const taken = new Set<string>(occupiedFolders);
  for (const project of projects) {
    const clean = stripFolderSlashes(project.folder || '').toLowerCase();
    if (clean) taken.add(clean);
  }
  let suffix = 2;
  let candidate = `${folder}_${suffix}`;
  while (taken.has(candidate.toLowerCase())) {
    suffix++;
    candidate = `${folder}_${suffix}`;
  }
  return candidate;
}

async function discoverOccupiedFolders(repo: string, token: string, revision?: string): Promise<Set<string>> {
  const occupied = new Set<string>();
  try {
    const files = await listRepoFiles(repo, token, undefined, revision);
    for (const project of buildCloudProjectsFromFilePaths(files.map(f => f.path), repo)) {
      const clean = stripFolderSlashes(project.folder || '').toLowerCase();
      if (clean) occupied.add(clean);
    }
    for (const file of files) {
      if (file.type === 'directory' && file.path.includes('/')) {
        occupied.add(stripFolderSlashes(file.path).toLowerCase());
      }
    }
  } catch {
    // Non-fatal: manifest-based uniqueness still applies.
  }
  return occupied;
}

/** Smallest possible identity for a local project, used for manifest entries. */
function identityOf(project: AlignerProject): string {
  // An imported cloud project keeps the remote identity; a local project uses
  // its generated id. Both are copied into settings on first publish.
  return project.settings?.cloud_project_id || project.id || '';
}

async function remoteHeadOid(repo: string, token: string): Promise<string> {
  try {
    for await (const commit of listCommits({
      repo: { type: 'dataset', name: repo },
      accessToken: token,
      batchSize: 1,
      fetch: noStoreFetch,
    })) {
      return commit.oid;
    }
  } catch (error) {
    // An existing but still-empty dataset has no commits yet.
    if (isHubNotFound(error)) return '';
    throw error;
  }
  return '';
}

async function sha256Hex(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest)).map(byte => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Compares a local timing JSON blob against a remote Hub tree entry, supporting
 * both regular Git blobs (`remote.oid` = blob SHA-1) and LFS/Xet-backed JSON
 * files (`remote.lfsOid` = content SHA-256, where `remote.oid` is a pointer).
 */
async function remoteMatchesJsonBlob(
  remote: RepoFileEntry | undefined,
  localGitOid: string,
  localBlob: Blob,
  localSha256?: string,
): Promise<{ matches: boolean; sha256?: string }> {
  if (!remote) return { matches: false, sha256: localSha256 };
  if (localGitOid && remote.oid && remote.oid === localGitOid) {
    return { matches: true, sha256: localSha256 };
  }
  if (remote.lfsOid) {
    const digest = localSha256 ?? await sha256Hex(localBlob);
    return { matches: remote.lfsOid === digest, sha256: digest };
  }
  return { matches: false, sha256: localSha256 };
}

/**
 * Git's blob object id: SHA-1 of `blob <size>\0<content>`. Hugging Face reports
 * this exact value for small (non-LFS) files, so comparing it locally is a
 * byte-for-byte "is this file already on the remote?" check with no download.
 */
async function gitBlobOid(blob: Blob): Promise<string> {
  try {
    const header = new TextEncoder().encode(`blob ${blob.size}\0`);
    const bytes = new Uint8Array(header.length + blob.size);
    bytes.set(header, 0);
    bytes.set(new Uint8Array(await blob.arrayBuffer()), header.length);
    const digest = await crypto.subtle.digest('SHA-1', bytes);
    return Array.from(new Uint8Array(digest)).map(byte => byte.toString(16).padStart(2, '0')).join('');
  } catch (error) {
    // No WebCrypto SHA-1: fall back to uploading instead of skipping wrongly.
    console.warn('Could not hash a timing file:', error);
    return '';
  }
}

function paddedSurah(number: number): string {
  return String(number).padStart(3, '0');
}

function jsonRelativePath(number: number): string {
  return `json/${paddedSurah(number)}.json`;
}

function peaksRelativePath(number: number): string {
  return `peaks/${paddedSurah(number)}.json`;
}

/** Join a repo folder and a relative path without producing a leading slash. */
function repoPath(folder: string, relative: string): string {
  return folder.length > 0 ? `${folder}/${relative}` : relative;
}

function canonicalSurahBlob(surah: SurahItem): Blob {
  return new Blob([exportCanonicalJson(surah, true)], { type: 'application/json' });
}

function canonicalPeaksBlob(surah: SurahItem): Blob | null {
  const payload = exportPeaksJson(surah, true);
  return payload ? new Blob([payload], { type: 'application/json' }) : null;
}

/** One SurahItem from a parsed cloud document, shared by import and pull. */
function surahFromDocument(
  document: ParsedSurahDocument,
  surahNumber: number,
  audioUrl: string,
  fallbackStatus?: SurahStatus,
  waveformUrl?: string,
): SurahItem {
  const meta = getSurahMeta(surahNumber);
  return {
    surah_number: surahNumber,
    surah_name_arabic: document.surahNameArabic ?? meta.arabic,
    surah_name_english: document.surahNameEnglish ?? meta.english,
    ...(audioUrl ? { audio_url: audioUrl } : {}),
    ...(waveformUrl && !document.peaks ? { waveform_url: waveformUrl } : {}),
    status: document.status ?? fallbackStatus ?? 'needs_review',
    ...(document.duration !== undefined ? { audio_duration_seconds: document.duration } : {}),
    ...(document.peaks ? { peaks: document.peaks } : {}),
    ...(document.intro ? { intro: document.intro } : {}),
    ayahs: document.ayahs,
  };
}

async function syncedHashesFor(surahs: SurahItem[]): Promise<Record<string, string>> {
  const entries = await mapWithConcurrency(surahs, 6, async surah => {
    const hash = await gitBlobOid(canonicalSurahBlob(surah));
    return [jsonRelativePath(surah.surah_number), hash] as const;
  });
  const hashes: Record<string, string> = {};
  for (const [path, hash] of entries) {
    if (hash) hashes[path] = hash;
  }
  return hashes;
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

async function getSurahAudioBlob(surah: SurahItem): Promise<CloudAudio> {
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
    const hostedPrefix = project.settings?.cloud_repo && project.settings?.cloud_folder
      ? `https://huggingface.co/datasets/${project.settings.cloud_repo}/resolve/main${project.settings.cloud_folder ? `/${encodeRepoPath(project.settings.cloud_folder)}` : ''}/audio/`
      : '';
    const hosted = hostedPrefix.length > 0 && url.toLowerCase().startsWith(hostedPrefix.toLowerCase())
      && new RegExp(`\\.(${AUDIO_EXTENSION_PATTERN})(?:\\?.*)?$`, 'i').test(url);
    if (sessionUrl || localAsset || hosted) {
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

async function readManifestDocument(
  repo: string,
  token: string,
  revision?: string,
): Promise<{ entries: CloudReciterProject[]; raw: string | null }> {
  // Pin the manifest to the commit we are about to use as the commit parent.
  // If HEAD moved afterwards the commit is rejected instead of silently
  // dropping another client's manifest entry.
  const ref = revision && revision.length > 0 ? revision : 'main';
  const response = await fetch(
    `https://huggingface.co/datasets/${repo}/resolve/${encodeURIComponent(ref)}/projects.json`,
    {
      headers: { Authorization: `Bearer ${token}` },
      // Never merge into a stale cached manifest: that is how entries vanish.
      cache: 'no-store',
    },
  );
  if (response.status === 404) return { entries: [], raw: null };
  if (!response.ok) throw new Error(`Could not read projects.json (HTTP ${response.status}).${authHint(response.status)}`);

  const raw = await response.text();
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`projects.json in ${repo} is not valid JSON.`);
  }
  return {
    entries: extractManifestEntries(data).map((entry, index) => parseCloudProject(entry, index)),
    raw,
  };
}

async function readManifest(repo: string, token: string): Promise<CloudReciterProject[]> {
  return (await readManifestDocument(repo, token)).entries;
}

function inferAudioFormat(project: AlignerProject): string {
  for (const surah of project.surahs ?? []) {
    const file = surah.audio_embedded?.name ?? surah.audio_file ?? surah.audio_url ?? '';
    const extension = file.split('?')[0].split('.').pop()?.toLowerCase() ?? '';
    if (AUDIO_EXTENSIONS.includes(extension)) return extension;
  }
  return '';
}

/**
 * Audio already committed under this project's own folder must never be
 * downloaded just to be uploaded again. Returns its extension when it matches.
 */
function hostedAudioExtension(
  surah: SurahItem,
  repo: string,
  folder: string,
): string | null {
  const url = surah.audio_url?.trim() ?? '';
  const prefix = `https://huggingface.co/datasets/${repo}/resolve/main/`;
  if (!url.startsWith(prefix)) return null;
  const relative = url.slice(prefix.length);
  const audioPath = folder.length > 0 ? `${encodeRepoPath(folder)}/audio/` : 'audio/';
  if (!relative.startsWith(audioPath)) return null;
  const match = new RegExp(`\\.(${AUDIO_EXTENSION_PATTERN})$`, 'i').exec(relative);
  return match ? match[1].toLowerCase() : null;
}

function operationPath(operation: CommitOperation): string {
  return operation.path;
}

function operationSize(operation: CommitOperation): number {
  if (operation.operation !== 'addOrUpdate') return 0;
  return operation.content instanceof Blob ? operation.content.size || 0 : 0;
}

interface UploadProgressHint {
  progressCallback: (progress: number) => void;
  part?: number;
  numParts?: number;
}

const multipartUploadTracking = new WeakMap<
  (progress: number) => void,
  { numParts: number; partsProgress: Record<number, number> }
>();

/**
 * `fetch` with real upload progress.
 *
 * The Hub only reports upload progress through the non-standard `progressHint`
 * option, and plain `fetch` ignores it. Routing those PUT/POST bodies through
 * XMLHttpRequest gives byte-accurate progress (and makes stalls visible instead
 * of freezing the bar for minutes during one large request).
 *
 * Every other request is forwarded untouched to the platform `fetch`.
 */
async function fetchWithUploadProgress(
  input: RequestInfo | URL,
  init?: RequestInit,
  onActivity?: () => void,
): Promise<Response> {
  const hint = (init as (RequestInit & { progressHint?: UploadProgressHint }) | undefined)?.progressHint;
  const body = init?.body;
  const bodyIsSendable = typeof body === 'string'
    || body instanceof ArrayBuffer
    || ArrayBuffer.isView(body)
    || body instanceof Blob
    || (typeof File !== 'undefined' && body instanceof File);
  const canTrack = Boolean(
    hint
    && init
    && bodyIsSendable
    && (init.method === 'PUT' || init.method === 'POST')
    && typeof XMLHttpRequest !== 'undefined'
    && typeof input === 'string',
  );
  if (!canTrack) {
    const response = await fetch(input, init);
    onActivity?.();
    return response;
  }

  const progressHint = hint as UploadProgressHint;
  const xhr = new XMLHttpRequest();
  xhr.open(init!.method!, input as string, true);

  if (init!.headers) {
    new Headers(init!.headers).forEach((value, key) => {
      if (key) xhr.setRequestHeader(key, value);
    });
  }

  xhr.upload.addEventListener('progress', event => {
    onActivity?.();
    if (!event.lengthComputable || event.total <= 0) return;
    if (progressHint.part !== undefined && progressHint.numParts !== undefined) {
      let tracking = multipartUploadTracking.get(progressHint.progressCallback);
      if (!tracking) {
        tracking = { numParts: progressHint.numParts, partsProgress: {} };
        multipartUploadTracking.set(progressHint.progressCallback, tracking);
      }
      tracking.partsProgress[progressHint.part] = event.loaded / event.total;
      const total = Object.values(tracking.partsProgress).reduce((sum, value) => sum + value, 0);
      progressHint.progressCallback(total >= tracking.numParts ? 0.9999999999 : total / tracking.numParts);
      return;
    }
    progressHint.progressCallback(event.loaded === event.total ? 0.9999999999 : event.loaded / event.total);
  });

  const signal = init!.signal;
  const onAbort = () => xhr.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) {
    signal.removeEventListener('abort', onAbort);
    throw new DOMException('Aborted', 'AbortError');
  }

  try {
    return await new Promise<Response>((resolve, reject) => {
      xhr.addEventListener('load', () => {
        onActivity?.();
        const headers = new Headers();
        for (const line of xhr.getAllResponseHeaders().trim().split(/[\r\n]+/)) {
          const index = line.indexOf(':');
          if (index <= 0) continue;
          headers.set(line.slice(0, index).trim(), line.slice(index + 1).trim());
        }
        resolve(new Response(xhr.responseText || null, {
          status: xhr.status,
          statusText: xhr.statusText,
          headers,
        }));
      });
      xhr.addEventListener('error', () => reject(new Error('Network error while uploading a file.')));
      xhr.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      xhr.send(body as XMLHttpRequestBodyInit);
    });
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

/** Abort an upload that has made no progress for this long. */
const UPLOAD_STALL_TIMEOUT_MS = 120_000;
const UPLOAD_STALL_CHECK_MS = 2_000;

/**
 * One atomic commit carrying upserts AND deletions, streamed with real progress.
 *
 * We deliberately use the plain LFS/multipart transfer instead of Xet by default.
 * Xet uploads one large xorb per request with no browser upload-progress events,
 * which made a 20 MB file look frozen at ~10% for minutes; LFS multipart is the
 * mature, resumable-by-part path. Files that did not change are already filtered
 * out before this point, so no bandwidth is wasted either way.
 */
async function commitOperationsWithProgress(
  repo: string,
  token: string,
  operations: CommitOperation[],
  commitTitle: string,
  parentCommit?: string,
  abortSignal?: AbortSignal,
  onUploadProgress?: (progress: UploadProgress) => void,
  onStatus?: (status: string) => void,
): Promise<CommitOutput | undefined> {
  const totalBytes = operations.reduce((sum, op) => sum + operationSize(op), 0);
  const sizeByPath = new Map(operations.map(op => [operationPath(op), operationSize(op)]));
  const sent = new Map<string, number>();
  let reportedPercent = -1;
  let lastActivityAt = Date.now();
  let stalled = false;

  const transferAbort = new AbortController();
  const onCallerAbort = () => transferAbort.abort();
  abortSignal?.addEventListener('abort', onCallerAbort, { once: true });
  if (abortSignal?.aborted) transferAbort.abort();

  const touchActivity = () => {
    lastActivityAt = Date.now();
  };

  const stallTimer = setInterval(() => {
    if (transferAbort.signal.aborted) return;
    if (Date.now() - lastActivityAt >= UPLOAD_STALL_TIMEOUT_MS) {
      stalled = true;
      transferAbort.abort();
    }
  }, UPLOAD_STALL_CHECK_MS);

  const publish = (label: string, force = false) => {
    if (!onUploadProgress) return;
    let uploadedBytes = 0;
    for (const [path, value] of sent) uploadedBytes += (sizeByPath.get(path) ?? 0) * value;
    const percent = totalBytes > 0
      ? Math.min(99, Math.round((uploadedBytes / totalBytes) * 100))
      : 0;
    if (!force && percent === reportedPercent) return;
    reportedPercent = percent;
    onUploadProgress({ percent, uploadedBytes: Math.round(uploadedBytes), totalBytes, label });
  };

  const trackedFetch: typeof fetch = (input, init) => fetchWithUploadProgress(input, init, touchActivity);

  const run = async (useXet: boolean): Promise<CommitOutput | undefined> => {
    const iterator = commitIter({
      repo: { type: 'dataset', name: repo },
      accessToken: token,
      title: commitTitle,
      operations,
      parentCommit,
      useXet,
      // SHA-256 off the main thread so editing stays responsive during a sync.
      useWebWorkers: true,
      fetch: trackedFetch,
      abortSignal: transferAbort.signal,
    });

    while (true) {
      const next = await iterator.next();
      touchActivity();
      if (next.done) return next.value;
      const event = next.value;
      if (event.event === 'phase') {
        const label = event.phase === 'preuploading'
          ? 'Checking files…'
          : event.phase === 'uploadingLargeFiles'
            ? 'Uploading files…'
            : 'Finalizing commit…';
        onStatus?.(label);
        publish(label, true);
        continue;
      }
      if (event.state === 'error') continue;
      // Hashing happens before a single byte is sent; counting it would push the
      // bar to 100% before the upload even starts. Only transfer progress counts.
      if (event.state === 'hashing') {
        publish('Hashing files…');
        continue;
      }
      sent.set(event.path, Math.max(0, Math.min(1, event.progress)));
      publish('Uploading files…');
    }
  };

  let result: CommitOutput | undefined;
  try {
    result = await run(false);
  } catch (error) {
    if (stalled) {
      throw new Error('Upload stalled with no progress for 2 minutes. Check your connection and try again.');
    }
    throw error;
  } finally {
    clearInterval(stallTimer);
    abortSignal?.removeEventListener('abort', onCallerAbort);
  }

  onUploadProgress?.({ percent: 100, uploadedBytes: totalBytes, totalBytes, label: 'Committed' });
  return result;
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
  const projectId = options.projectId ?? identityOf(project);
  const isCloudOrigin = Boolean(project.settings?.cloud_origin && project.settings?.cloud_folder);

  try {
    options.onProgress?.('Verifying Hugging Face access…');
    const connection = await verifyHfConnection(repo, token);
    if (!connection.ok) {
      return { success: false, folder: '', error: connection.error ?? 'Hugging Face connection failed.' };
    }
    if (!connection.repoExists) {
      options.onProgress?.(`Creating dataset ${repo}…`);
      try {
        await createRepo({
          repo: { type: 'dataset', name: repo },
          accessToken: token,
          visibility: 'public',
        });
      } catch (createError) {
        // Another client may have created it in the meantime: only fail when
        // the dataset is still missing after the attempt.
        const recheck = await verifyHfConnection(repo, token);
        if (!recheck.repoExists) {
          const message = createError instanceof Error ? createError.message : String(createError);
          return {
            success: false,
            folder,
            error: `Dataset "${repo}" does not exist and could not be created: ${message}`,
          };
        }
      }
    }

    options.onProgress?.('Reading the remote repository…');
    // Branch from the latest commit and read the manifest pinned to that exact
    // commit. This is race-free (the commit is rejected if HEAD moves) and it
    // does not block when a *different* project was published in the meantime.
    const head = await remoteHeadOid(repo, token);
    if (options.expectedParentCommit && head && options.expectedParentCommit !== head && !options.force) {
      return {
        success: false,
        folder,
        conflict: true,
        error: 'The dataset changed since your last sync. Pull the remote changes first, or overwrite them explicitly.',
      };
    }

    const manifestDocument = await readManifestDocument(repo, token, head);
    const manifest = manifestDocument.entries;
    const folderKey = folder.toLowerCase();
    const nameKey = (project.project_name ?? '').trim().toLowerCase();
    const explicitTargetFolder = Boolean(options.targetFolder);
    const existingIndex = manifest.findIndex(entry =>
      entry.folder.toLowerCase() === folderKey
      || entry.id.toLowerCase() === folderKey
      || (Boolean(projectId) && entry.project_id === projectId)
      // A new local project must never silently reuse an existing project's
      // display name on its default folder; once an explicit new targetFolder
      // (such as suggestedFolder) is chosen, allow publishing there cleanly.
      || (!explicitTargetFolder && nameKey.length > 0 && (entry.project_name ?? '').trim().toLowerCase() === nameKey));
    const existingEntry = existingIndex >= 0 ? manifest[existingIndex] : undefined;

    if (!options.overwrite && existingEntry) {
      const sameProject = Boolean(
        (projectId && (
          existingEntry.project_id === projectId
          || existingEntry.id === projectId
          || existingEntry.folder === projectId
        ))
        // A legacy linked project owns its folder even before project_id existed.
        || (isCloudOrigin
          && project.settings?.cloud_folder === folder
          && !existingEntry.project_id),
      );
      if (!sameProject) {
        return {
          success: false,
          collision: true,
          folder,
          existingProject: existingEntry,
          suggestedFolder: uniqueFolderCandidate(folder, manifest),
          error: `"${existingEntry.project_name || existingEntry.folder}" already exists in this dataset. Publish to a new folder instead of overwriting it.`,
        };
      }
    }

    options.onProgress?.('Hashing local timings…');
    const surahs = project.surahs ?? [];
    const surahNumbers = surahs.map(surah => surah.surah_number).sort((a, b) => a - b);
    const currentNumbers = new Set(surahNumbers);
    const operations: CommitOperation[] = [];
    const uploadedFiles: string[] = [];
    const skippedFiles: string[] = [];
    const uploadedExtensions = new Set<string>();

    options.onProgress?.('Comparing with published files…');
    // One recursive tree call gives every remote object id: enough to decide
    // what changed without downloading a single file. Pinned to `head`, so the
    // diff and the manifest belong to the same commit.
    const remoteFiles = await listRepoFiles(repo, token, folder, head);
    const remoteByPath = new Map(
      remoteFiles
        .filter(file => file.type === 'file')
        .map(file => [file.path, file] as const),
    );

    // Even if projects.json is missing/stale, a brand-new unlinked local project
    // must never silently overwrite or delete files in an occupied remote folder.
    if (!isCloudOrigin && !options.overwrite && !existingEntry && remoteByPath.size > 0) {
      const occupied = await discoverOccupiedFolders(repo, token, head);
      occupied.add(folder.toLowerCase());
      return {
        success: false,
        collision: true,
        folder,
        suggestedFolder: uniqueFolderCandidate(folder, manifest, occupied),
        error: `Folder "${folder}" already contains files on Hugging Face. Publish to a new folder instead of overwriting it.`,
      };
    }

    const jsonFiles = await mapWithConcurrency(surahs, 6, async surah => {
      const blob = canonicalSurahBlob(surah);
      return {
        surah,
        path: repoPath(folder, jsonRelativePath(surah.surah_number)),
        blob,
        hash: await gitBlobOid(blob),
      };
    }, options.abortSignal);

    // Non-fast-forward protection for this project: block pushing when Hugging
    // Face has edits, additions, or deletions made after our last fetch/sync.
    const remoteJsonMatches = new Map<string, boolean>();
    for (const file of jsonFiles) {
      const remote = remoteByPath.get(file.path);
      const check = await remoteMatchesJsonBlob(remote, file.hash, file.blob);
      remoteJsonMatches.set(file.path, check.matches);
    }

    const recordedRemoteOids = project.settings?.cloud_remote_oids ?? {};
    const recordedSyncedFiles = project.settings?.cloud_synced_files ?? {};
    const hasRecordedSnapshot = Object.keys(recordedRemoteOids).length > 0;

    if (!options.force) {
      const changedOnRemote: string[] = [];

      for (const file of jsonFiles) {
        const rel = jsonRelativePath(file.surah.surah_number);
        const remote = remoteByPath.get(file.path);
        const recorded = recordedRemoteOids[rel];
        if (!remote) {
          // Remotely deleted after our last sync/fetch -> remote is newer.
          if (recorded) changedOnRemote.push(file.path);
          continue;
        }
        if (remoteJsonMatches.get(file.path)) continue;
        // Remote entry has no Git/LFS oid (e.g. partial API listing): cannot
        // prove remote diverged from our snapshot.
        if (!remote.oid) continue;
        // Differing remote content vs our last sync snapshot (edited or newly added on HF).
        if (recorded ? recorded !== remote.oid : (isCloudOrigin && hasRecordedSnapshot)) {
          changedOnRemote.push(file.path);
        }
      }

      if (hasRecordedSnapshot) {
        for (const remote of remoteByPath.values()) {
          const rel = relativeToFolder(remote.path, folder);
          const match = rel ? /^json\/(\d{1,3})\.json$/i.exec(rel) : null;
          if (!match) continue;
          const number = Number(match[1]);
          if (currentNumbers.has(number)) continue;
          const recorded = recordedRemoteOids[jsonRelativePath(number)];
          // Added remotely after fetch, or updated remotely before we deleted it locally.
          if (!recorded || (remote.oid && recorded !== remote.oid)) {
            changedOnRemote.push(remote.path);
          }
        }
      }

      if (changedOnRemote.length > 0) {
        return {
          success: false,
          folder,
          conflict: true,
          error: `Hugging Face has a newer version of this project (${changedOnRemote.length} file(s) changed on the dataset). Refetch the latest project before syncing your edits.`,
        };
      }
    }

    for (const file of jsonFiles) {
      const rel = jsonRelativePath(file.surah.surah_number);
      const remote = remoteByPath.get(file.path);
      const localUnchanged = Boolean(recordedSyncedFiles[rel] && recordedSyncedFiles[rel] === file.hash);
      const remoteUnchanged = Boolean(recordedRemoteOids[rel] && remote?.oid && recordedRemoteOids[rel] === remote.oid);
      // Git/LFS semantics: identical bytes OR both sides untouched since last sync -> skip.
      if (remote && (remoteJsonMatches.get(file.path) || (localUnchanged && remoteUnchanged))) {
        skippedFiles.push(file.path);
        continue;
      }
      operations.push({ operation: 'addOrUpdate', path: file.path, content: file.blob });
      uploadedFiles.push(file.path);
    }

    // Upload waveform peaks separately into `peaks/NNN.json` so timing files stay
    // lean and word-timing edits never re-upload waveform peak arrays.
    const peakFiles = (await mapWithConcurrency(surahs, 6, async surah => {
      const blob = canonicalPeaksBlob(surah);
      if (!blob) return null;
      return {
        surah,
        path: repoPath(folder, peaksRelativePath(surah.surah_number)),
        blob,
        hash: await gitBlobOid(blob),
      };
    }, options.abortSignal)).filter((item): item is NonNullable<typeof item> => item !== null);

    for (const file of peakFiles) {
      const remote = remoteByPath.get(file.path);
      const check = await remoteMatchesJsonBlob(remote, file.hash, file.blob);
      if (remote && check.matches) {
        skippedFiles.push(file.path);
        continue;
      }
      operations.push({ operation: 'addOrUpdate', path: file.path, content: file.blob });
      uploadedFiles.push(file.path);
    }

    // Audio preparation is the expensive part: bounded parallelism, with the
    // SHA-256 computed once and reused for remote dedup + local sync metadata.
    const audioPlans = options.uploadAudio
      ? await mapWithConcurrency(surahs, 4, async surah => {
        const hostedExt = hostedAudioExtension(surah, repo, folder);
        if (hostedExt) {
          return { surah, ext: hostedExt, hosted: true as const };
        }
        options.onProgress?.(`Extracting audio for Surah ${paddedSurah(surah.surah_number)}…`);
        try {
          const audio = await getSurahAudioBlob(surah);
          return {
            surah,
            ext: audio.ext,
            hosted: false as const,
            blob: audio.blob,
            hash: await sha256Hex(audio.blob),
          };
        } catch (audioError) {
          // If session audio (e.g., revoked blob: URL) isn't readable locally
          // anymore, keep the already-published audio on Hugging Face instead of
          // aborting a timing-only sync.
          const remoteAudioMatch = [...remoteByPath.values()].find(file => {
            const rel = relativeToFolder(file.path, folder);
            return rel
              ? new RegExp(`^audio/${paddedSurah(surah.surah_number)}\\.(${AUDIO_EXTENSION_PATTERN})$`, 'i').exec(rel)
              : null;
          });
          if (isCloudOrigin && remoteAudioMatch) {
            const extMatch = /\.([^.]+)$/.exec(remoteAudioMatch.path);
            if (extMatch) return { surah, ext: extMatch[1].toLowerCase(), hosted: true as const };
          }
          throw audioError;
        }
      }, options.abortSignal)
      : [];

    const desiredAudioPaths = new Map<number, string>();
    for (const plan of audioPlans) {
      desiredAudioPaths.set(
        plan.surah.surah_number,
        repoPath(folder, `audio/${paddedSurah(plan.surah.surah_number)}.${plan.ext}`),
      );
    }

    for (const plan of audioPlans) {
      const path = desiredAudioPaths.get(plan.surah.surah_number)!;
      uploadedExtensions.add(plan.ext);
      // Audio already published in this very folder is never downloaded just
      // to be uploaded again.
      if (plan.hosted) continue;
      const remote = remoteByPath.get(path);
      const recorded = project.settings?.cloud_audio_hashes?.[String(plan.surah.surah_number)] ?? '';
      const unchanged = Boolean(plan.hash && remote && (
        // LFS files expose the SHA-256 content id directly.
        (remote.lfsOid && remote.lfsOid === plan.hash)
        // Xet files expose a Merkle hash we cannot compute locally; a matching
        // size plus the hash we recorded at the last sync is the safe fallback.
        || (remote.size === plan.blob.size && recorded === plan.hash)
      ));
      if (unchanged) {
        skippedFiles.push(path);
        continue;
      }
      operations.push({ operation: 'addOrUpdate', path, content: plan.blob });
      uploadedFiles.push(path);
    }

    // True sync: remove published files whose surah no longer exists locally,
    // plus an old audio file superseded by a different format.
    const folderPrefix = folder.length > 0 ? `${folder}/` : '';
    const deletePaths: string[] = [];
    for (const file of remoteFiles) {
      if (file.type !== 'file' || !folderPrefix || !file.path.startsWith(folderPrefix)) continue;
      const match = /^(?:json|audio|peaks)\/(\d{1,3})\.[^/]+$/.exec(file.path.slice(folderPrefix.length));
      if (!match) continue;
      const number = Number(match[1]);
      const isAudio = file.path.includes('/audio/');
      if (!currentNumbers.has(number) || (isAudio && desiredAudioPaths.has(number) && desiredAudioPaths.get(number) !== file.path)) {
        deletePaths.push(file.path);
      }
    }
    for (const path of deletePaths) operations.push({ operation: 'delete', path });

    options.onProgress?.('Preparing repository manifest…');
    // Audio format is metadata only. Timing-only uploads are valid: the
    // manifest simply declares no audio for a project that has none.
    let audioFormat = '';
    if (uploadedExtensions.size > 1) {
      throw new Error('Uploaded audio files use different formats; normalize them before uploading.');
    } else if (uploadedExtensions.size === 1) {
      [audioFormat] = uploadedExtensions;
    } else if (existingEntry) {
      audioFormat = existingEntry.audio_format ?? '';
    } else if (options.audioFormat) {
      audioFormat = options.audioFormat.trim().toLowerCase();
    } else {
      audioFormat = inferAudioFormat(project);
    }

    const projectName = project.project_name?.trim()
      || labelFromFolder(folder, repo.split('/').filter(Boolean).pop() || 'Recitation');
    const reciter = project.reciter?.trim() || project.settings?.reciter_name?.trim() || '';
    const riwayah = project.settings?.riwayah?.trim() || 'Hafs';
    const configuredEnglish = project.settings?.reciter_name?.trim();
    const reciterEnglish = configuredEnglish && (configuredEnglish !== reciter || Boolean(existingEntry?.reciter_english))
      ? configuredEnglish
      : existingEntry?.reciter_english;
    const entry: CloudReciterProject = {
      id: stripFolderSlashes(folder).replace(/^reciters\//, ''),
      ...(projectId ? { project_id: projectId } : {}),
      ...(existingEntry?.last_commit ? { last_commit: existingEntry.last_commit } : {}),
      project_name: projectName,
      reciter,
      ...(reciterEnglish ? { reciter_english: reciterEnglish } : {}),
      riwayah,
      folder,
      audio_format: audioFormat,
      available_surahs: surahNumbers,
      total_surahs: surahNumbers.length,
      description: 'Aligned with Quran Recite Studio.',
      // Only bump the timestamp when something really changed; otherwise the
      // serialized manifest stays byte-identical and can be skipped.
      updated_at: existingEntry?.updated_at ?? new Date().toISOString(),
    };

    const metadataChanged = !existingEntry
      || existingEntry.project_name !== entry.project_name
      || existingEntry.reciter !== entry.reciter
      || (existingEntry.reciter_english ?? '') !== (entry.reciter_english ?? '')
      || existingEntry.riwayah !== entry.riwayah
      || (existingEntry.audio_format ?? '') !== (entry.audio_format ?? '')
      || (existingEntry.folder ?? '') !== entry.folder
      || (existingEntry.project_id ?? '') !== (entry.project_id ?? '')
      || JSON.stringify(existingEntry.available_surahs ?? []) !== JSON.stringify(entry.available_surahs ?? []);
    if (operations.length > 0 || metadataChanged) entry.updated_at = new Date().toISOString();

    if (existingIndex >= 0) manifest[existingIndex] = { ...manifest[existingIndex], ...entry };
    else manifest.push(entry);

    const manifestContent = new Blob([JSON.stringify(manifest, null, 2)], { type: 'application/json' });
    const manifestText = await manifestContent.text();
    // Skip untouched manifests (even if an external tool formatted projects.json
    // with different whitespace/key ordering) whenever no files or metadata changed.
    const shouldWriteManifest = manifestDocument.raw === null
      || operations.length > 0
      || metadataChanged;
    if (shouldWriteManifest && manifestDocument.raw !== manifestText) {
      operations.push({ operation: 'addOrUpdate', path: 'projects.json', content: manifestContent });
      uploadedFiles.push('projects.json');
    }

    let commitOid: string | undefined = head || undefined;
    let postCommitRemoteByPath = remoteByPath;
    if (operations.length > 0) {
      const commitMessage = options.commitMessage
        ?? `${isCloudOrigin ? 'Sync' : 'Publish'} ${project.project_name}: ${uploadedFiles.length} updated, ${deletePaths.length} removed [Quran Recite Studio]`;
      options.onProgress?.(`Committing ${uploadedFiles.length} files and ${deletePaths.length} deletions…`);
      const result = await commitOperationsWithProgress(
        repo,
        token,
        operations,
        commitMessage,
        head || undefined,
        options.abortSignal,
        options.onUploadProgress,
        options.onProgress,
      );
      const urlCommitMatch = result?.commit?.url
        ? /\/commit\/([0-9a-f]{7,64})(?:[?#]|$)/i.exec(result.commit.url)
        : null;
      commitOid = result?.commit?.oid || urlCommitMatch?.[1] || commitOid;
      if (!commitOid || commitOid === head) {
        commitOid = (await remoteHeadOid(repo, token).catch(() => '')) || commitOid;
      }
      if (commitOid) {
        try {
          const committedFiles = await listRepoFiles(repo, token, folder, commitOid);
          if (committedFiles.length > 0) {
            postCommitRemoteByPath = new Map(
              committedFiles
                .filter(file => file.type === 'file')
                .map(file => [file.path, file] as const),
            );
          }
        } catch (err) {
          console.warn('Could not refresh committed remote file oids:', err);
        }
      }
    } else {
      options.onProgress?.('Already up to date — nothing to upload.');
    }

    options.onProgress?.('Updating local sync metadata…');
    if (!project.settings) {
      project.settings = { snapping_tolerance_ms: 25, auto_save_interval_s: 30, riwayah };
    }
    project.settings.cloud_origin = true;
    project.settings.cloud_folder = folder;
    project.settings.cloud_repo = repo;
    project.settings.cloud_id = entry.id;
    project.settings.cloud_project_id = projectId || entry.id;
    project.settings.cloud_commit_oid = commitOid;
    project.settings.cloud_last_sync = new Date().toISOString();
    project.settings.cloud_synced_files = Object.fromEntries(
      jsonFiles
        .filter(file => file.hash)
        .map(file => [jsonRelativePath(file.surah.surah_number), file.hash]),
    );
    project.settings.cloud_remote_oids = Object.fromEntries(
      jsonFiles
        .map(file => [
          jsonRelativePath(file.surah.surah_number),
          postCommitRemoteByPath.get(file.path)?.oid || file.hash || '',
        ] as const)
        .filter(([, oid]) => oid.length > 0),
    );
    const audioHashes: Record<string, string> = { ...(project.settings.cloud_audio_hashes ?? {}) };
    for (const key of Object.keys(audioHashes)) {
      if (!currentNumbers.has(Number(key))) delete audioHashes[key];
    }
    for (const plan of audioPlans) {
      if (plan.hash) {
        audioHashes[String(plan.surah.surah_number)] = plan.hash;
      } else if (plan.hosted) {
        const path = desiredAudioPaths.get(plan.surah.surah_number);
        const remote = path ? postCommitRemoteByPath.get(path) : undefined;
        if (remote?.lfsOid) audioHashes[String(plan.surah.surah_number)] = remote.lfsOid;
      }
    }
    project.settings.cloud_audio_hashes = audioHashes;
    projectStore.scheduleAutosave();
    await projectStore.saveActiveProject().catch(err => {
      console.warn('Could not immediately persist cloud sync metadata:', err);
      return false;
    });

    return {
      success: true,
      folder,
      uploadedFiles,
      skippedFiles,
      deletedFiles: deletePaths,
      commitOid,
      upToDate: operations.length === 0,
    };
  } catch (error) {
    if (options.abortSignal?.aborted) {
      return { success: false, folder, error: 'Sync cancelled.' };
    }
    const message = error instanceof Error ? error.message : String(error);
    const statusCode = (error as { statusCode?: number } | null)?.statusCode;
    // A commit rejected because HEAD moved is a benign, retryable conflict, not
    // a corrupt state: nothing was written.
    if (statusCode === 409 || statusCode === 412 || /non-fast-forward|parentCommit|parent commit|precondition|conflict/i.test(message)) {
      return {
        success: false,
        folder,
        conflict: true,
        error: 'The dataset changed while publishing. Pull the remote changes, then publish again.',
      };
    }
    return { success: false, folder, error: message };
  }
}

export type CloudSyncStrategy = 'discard' | 'keep-local-copy';

export interface SyncHfProjectOptions {
  repo?: string;
  token?: string;
  /**
   * What to do when the linked project has local edits and the remote has newer
   * commits. Omit it to receive `needsDecision` and let the user choose.
   */
  strategy?: CloudSyncStrategy;
  abortSignal?: AbortSignal;
  onProgress?: (status: string) => void;
  onDownloadProgress?: (loaded: number, total: number) => void;
}

export interface SyncHfProjectResult {
  success: boolean;
  /** The remote HEAD already equals the last synced commit. */
  upToDate?: boolean;
  /** Local edits exist; call again with a `strategy`. */
  needsDecision?: boolean;
  localChanges?: boolean;
  added?: number;
  updated?: number;
  removed?: number;
  /** Number of timing JSON files actually downloaded. */
  downloaded?: number;
  /** File name of the copy made when keeping local edits. */
  copyFile?: string;
  commitOid?: string;
  error?: string;
}

function newProjectId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch (error) {
    console.warn('Could not use crypto.randomUUID:', error);
  }
  return `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/** Saves the current in-memory project as a new, unlinked local project. */
async function duplicateProjectSnapshot(project: AlignerProject): Promise<string> {
  const snapshot: AlignerProject = JSON.parse(JSON.stringify(project));
  snapshot.id = newProjectId();
  snapshot.project_name = `${project.project_name || 'Project'} (my version)`;
  snapshot.created_at = new Date().toISOString();
  snapshot.updated_at = snapshot.created_at;
  snapshot.file_name = undefined;
  if (snapshot.settings) {
    const settings = snapshot.settings as unknown as Record<string, unknown>;
    for (const key of [
      'cloud_origin',
      'cloud_folder',
      'cloud_repo',
      'cloud_id',
      'cloud_project_id',
      'cloud_commit_oid',
      'cloud_last_sync',
      'cloud_audio_hashes',
      'cloud_synced_files',
      'cloud_remote_oids',
    ]) {
      delete settings[key];
    }
  }

  if (isTauriEnvironment()) {
    const created = await createProject(snapshot.project_name, snapshot);
    if (!created?.file) throw new Error('Could not save a copy of the local project.');
    snapshot.file_name = created.file;
    return created.file;
  }

  const fileName = await uniqueVaultFileName(
    safeProjectFileName(snapshot.project_name),
    snapshot.created_at,
  );
  snapshot.file_name = fileName;
  await vaultSave(fileName, snapshot);
  // Keep playable session audio beside the copy too.
  await persistProjectAudio(fileName, project.surahs ?? []);
  return fileName;
}

/**
 * Pulls newer commits from the linked dataset using git-style content hashes.
 *
 * Only timing JSON that actually changed is downloaded; audio is never fetched
 * (it keeps streaming from the Hub). When the local project also has edits the
 * caller gets `needsDecision` once, then chooses either to discard them or to
 * keep them as a separate local copy.
 */
export async function syncProjectFromHf(
  project: AlignerProject,
  options: SyncHfProjectOptions = {},
): Promise<SyncHfProjectResult> {
  const settings = project.settings;
  if (!settings?.cloud_origin || !settings.cloud_folder) {
    return { success: false, error: 'This project is not linked to a Hugging Face dataset yet. Publish it first.' };
  }

  const repo = normalizeHfRepoInput(options.repo ?? settings.cloud_repo ?? getHfRepo());
  const token = (options.token ?? getHfToken()).trim();
  const folder = stripFolderSlashes(settings.cloud_folder);
  const signal = options.abortSignal;

  try {
    throwIfAborted(signal);
    options.onProgress?.('Checking the remote commit…');
    const head = await remoteHeadOid(repo, token);
    if (!head) return { success: false, error: 'The dataset has no commits yet.' };
    if (head === settings.cloud_commit_oid) {
      return { success: true, upToDate: true, commitOid: head };
    }

    options.onProgress?.('Listing remote timing files…');
    const remoteFiles = await listRepoFiles(repo, token, folder, head);
    const remoteJson = new Map<number, RepoFileEntry>();
    const remoteAudio = new Map<number, RepoFileEntry>();
    const remotePeaks = new Set<number>();
    let treeAudioFormat = '';
    for (const file of remoteFiles) {
      if (file.type !== 'file') continue;
      const relative = relativeToFolder(file.path, folder);
      if (!relative) continue;
      const jsonMatch = /^json\/(\d{1,3})\.json$/i.exec(relative);
      if (jsonMatch) {
        const number = Number(jsonMatch[1]);
        if (number >= 1 && number <= 114) remoteJson.set(number, file);
        continue;
      }
      const peakMatch = /^peaks\/(\d{1,3})\.json$/i.exec(relative);
      if (peakMatch) {
        const number = Number(peakMatch[1]);
        if (number >= 1 && number <= 114) remotePeaks.add(number);
        continue;
      }
      const audioMatch = new RegExp(`^audio/(\\d{1,3})\\.(${AUDIO_EXTENSION_PATTERN})$`, 'i').exec(relative);
      if (audioMatch) {
        const number = Number(audioMatch[1]);
        if (number >= 1 && number <= 114) remoteAudio.set(number, file);
        if (!treeAudioFormat) treeAudioFormat = audioMatch[2].toLowerCase();
      }
    }
    if (remoteJson.size === 0) {
      return { success: false, error: 'The remote folder has no timing JSON files.' };
    }
    const audioFormat = treeAudioFormat || inferAudioFormat(project);

    const localByNumber = new Map(
      (project.surahs ?? []).map(surah => [surah.surah_number, surah] as const),
    );
    const recordedLocal = settings.cloud_synced_files ?? {};
    const recordedRemote = settings.cloud_remote_oids ?? {};
    const hasRecordedRemote = Object.keys(recordedRemote).length > 0;

    // If the repo HEAD moved solely because another project in the dataset was
    // updated, this project's remote folder is identical to our last snapshot.
    if (hasRecordedRemote) {
      let remoteProjectChanged = false;
      for (const [number, remote] of remoteJson) {
        const recorded = recordedRemote[jsonRelativePath(number)];
        if (!recorded || !remote.oid || recorded !== remote.oid) {
          remoteProjectChanged = true;
          break;
        }
      }
      if (!remoteProjectChanged) {
        for (const rel of Object.keys(recordedRemote)) {
          const match = /^json\/(\d{1,3})\.json$/i.exec(rel);
          if (match && !remoteJson.has(Number(match[1]))) {
            remoteProjectChanged = true;
            break;
          }
        }
      }
      if (!remoteProjectChanged) {
        const recordedAudio = settings.cloud_audio_hashes ?? {};
        for (const [number, remote] of remoteAudio) {
          if (remote.lfsOid && recordedAudio[String(number)] && recordedAudio[String(number)] !== remote.lfsOid) {
            remoteProjectChanged = true;
            break;
          }
        }
      }
      if (!remoteProjectChanged) {
        settings.cloud_commit_oid = head;
        projectStore.scheduleAutosave();
        await projectStore.saveActiveProject().catch(() => false);
        return { success: true, upToDate: true, commitOid: head };
      }
    }

    const localHashes = new Map<number, string>();
    const localBlobs = new Map<number, Blob>();
    await mapWithConcurrency([...localByNumber.values()], 6, async surah => {
      const blob = canonicalSurahBlob(surah);
      localBlobs.set(surah.surah_number, blob);
      localHashes.set(surah.surah_number, await gitBlobOid(blob));
      return surah.surah_number;
    }, signal);

    const remoteMatchByNumber = new Map<number, boolean>();
    for (const [number] of localByNumber) {
      const remote = remoteJson.get(number);
      const localBlob = localBlobs.get(number);
      if (remote && localBlob) {
        const check = await remoteMatchesJsonBlob(remote, localHashes.get(number) ?? '', localBlob);
        remoteMatchByNumber.set(number, check.matches);
      } else {
        remoteMatchByNumber.set(number, false);
      }
    }

    const isLocalDirty = (number: number): boolean => {
      const surah = localByNumber.get(number);
      if (!surah) return false;
      const localHash = localHashes.get(number) ?? '';
      const recorded = recordedLocal[jsonRelativePath(number)];
      if (recorded) return Boolean(localHash && localHash !== recorded);
      // No sync record (legacy project): matching the remote exactly is clean.
      return !remoteMatchByNumber.get(number);
    };

    const deletedLocally = Object.keys(recordedLocal).some(rel => {
      const match = /^json\/(\d{1,3})\.json$/i.exec(rel);
      return match ? !localByNumber.has(Number(match[1])) : false;
    });
    const localChanges = deletedLocally || [...localByNumber.keys()].some(isLocalDirty);
    if (localChanges && !options.strategy) {
      return { success: false, needsDecision: true, localChanges: true };
    }

    const plans = [...remoteJson.keys()]
      .sort((a, b) => a - b)
      .map(number => {
        const remote = remoteJson.get(number)!;
        const local = localByNumber.get(number);
        const recorded = recordedRemote[jsonRelativePath(number)];
        const remoteUnchanged = Boolean(recorded && remote.oid && recorded === remote.oid);
        const contentMatches = Boolean(local && remoteMatchByNumber.get(number));
        const dirty = isLocalDirty(number);
        // Keep local bytes when the remote has not moved and the local copy is
        // clean; otherwise fetch the authoritative remote content.
        const download = !local || (!contentMatches && (!remoteUnchanged || dirty));
        return { number, remote, local, download };
      });

    const toDownload = plans.filter(plan => plan.download);
    let loaded = 0;
    options.onDownloadProgress?.(0, toDownload.length);
    const documents = await mapWithConcurrency(toDownload, 6, async plan => {
      const url = cloudUrls(repo, folder, audioFormat, plan.number, head).jsonUrl;
      let document: ParsedSurahDocument;
      try {
        document = parseCloudSurahDocument(
          await fetchCloudDocumentWithRetry(url, signal),
          plan.number,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Surah ${plan.number} could not be synced: ${message}`);
      }
      loaded += 1;
      options.onDownloadProgress?.(loaded, toDownload.length);
      return { number: plan.number, document };
    }, signal);
    const documentByNumber = new Map(documents.map(item => [item.number, item.document] as const));

    const newSurahs: SurahItem[] = [];
    const newSynced: Record<string, string> = {};
    const newRemoteOids: Record<string, string> = {};
    for (const plan of plans) {
      const urls = cloudUrls(repo, folder, audioFormat, plan.number);
      const audioUrl = audioFormat ? urls.audioUrl : '';
      const waveformUrl = remotePeaks.has(plan.number) ? urls.peaksUrl : undefined;
      const document = documentByNumber.get(plan.number);
      let surah: SurahItem;
      if (document) {
        surah = surahFromDocument(document, plan.number, audioUrl, plan.local?.status, waveformUrl);
      } else if (plan.local) {
        surah = plan.local;
        if (audioUrl) surah.audio_url = audioUrl;
        if (waveformUrl && !surah.peaks) surah.waveform_url = waveformUrl;
      } else {
        continue;
      }
      newSurahs.push(surah);
      const hash = document
        ? await gitBlobOid(canonicalSurahBlob(surah))
        : (localHashes.get(plan.number) ?? '');
      if (hash) newSynced[jsonRelativePath(plan.number)] = hash;
      if (plan.remote.oid) newRemoteOids[jsonRelativePath(plan.number)] = plan.remote.oid;
    }

    let copyFile: string | undefined;
    if (options.strategy === 'keep-local-copy' && localChanges) {
      options.onProgress?.('Saving your current version as a separate project…');
      copyFile = await duplicateProjectSnapshot(project);
    }

    options.onProgress?.('Applying remote changes…');
    const now = new Date().toISOString();
    project.surahs = newSurahs;
    project.updated_at = now;
    if (!project.settings) {
      project.settings = { snapping_tolerance_ms: 25, auto_save_interval_s: 30 };
    }
    const nextSettings = project.settings;
    nextSettings.cloud_origin = true;
    nextSettings.cloud_repo = repo;
    nextSettings.cloud_folder = folder;
    nextSettings.cloud_commit_oid = head;
    nextSettings.cloud_last_sync = now;
    nextSettings.cloud_synced_files = newSynced;
    nextSettings.cloud_remote_oids = newRemoteOids;

    const audioHashes: Record<string, string> = { ...(nextSettings.cloud_audio_hashes ?? {}) };
    for (const key of Object.keys(audioHashes)) {
      if (!remoteJson.has(Number(key))) delete audioHashes[key];
    }
    for (const [number, file] of remoteAudio) {
      if (file.lfsOid) audioHashes[String(number)] = file.lfsOid;
    }
    nextSettings.cloud_audio_hashes = audioHashes;

    const activeNumber = projectStore.activeSurahNumber.value;
    if (activeNumber !== null && !remoteJson.has(activeNumber) && newSurahs.length > 0) {
      projectStore.selectSurah(newSurahs[0].surah_number);
    }

    projectStore.scheduleAutosave();
    await projectStore.saveActiveProject();

    return {
      success: true,
      added: plans.filter(plan => !plan.local).length,
      updated: toDownload.filter(plan => Boolean(plan.local)).length,
      removed: [...localByNumber.keys()].filter(number => !remoteJson.has(number)).length,
      downloaded: toDownload.length,
      copyFile,
      commitOid: head,
    };
  } catch (error) {
    if (signal?.aborted) return { success: false, error: 'Sync cancelled.' };
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface DeleteCloudResult {
  success: boolean;
  deletedFiles: number;
  error?: string;
}

/**
 * Removes a whole project folder (timings + audio), its manifest entry, and the
 * manifest itself when it was the last project. Deletions are one commit.
 */
export async function deleteHfProject(
  project: CloudReciterProject,
  repoOverride?: string,
): Promise<DeleteCloudResult> {
  const repo = normalizeHfRepoInput(repoOverride ?? getHfRepo());
  const token = getHfToken().trim();
  if (token.length === 0) {
    return { success: false, deletedFiles: 0, error: 'A Hugging Face token with write permission is required.' };
  }

  const folder = stripFolderSlashes(project.folder || project.id || '');
  try {
    const files = await listRepoFiles(repo, token);
    const hasManifest = files.some(file => file.type === 'file' && file.path === 'projects.json');
    let manifest: CloudReciterProject[] | null = null;
    if (hasManifest) {
      try {
        manifest = await readManifest(repo, token);
      } catch (error) {
        console.warn('Could not parse projects.json before deleting; leaving it untouched:', error);
      }
    }

    const paths = files
      .filter(file => file.type === 'file')
      .map(file => file.path)
      .filter(path => {
        if (folder.length > 0) return path.startsWith(`${folder}/`);
        // Root-level single-project dataset.
        if (path === 'projects.json') return false;
        return /^(?:json|audio)\//.test(path) || /^\d{1,3}\.(?:json|mp3|wav|m4a|ogg|flac|aac|opus)$/i.test(path);
      });

    // Manifest change and file deletions belong to ONE commit: a failure must
    // never leave the index pointing at files that are already gone.
    const operations: CommitOperation[] = [];
    if (manifest) {
      const remaining = manifest.filter(entry =>
        stripFolderSlashes(entry.folder || entry.id) !== folder
        && entry.id !== project.id
        && !(project.project_id && entry.project_id === project.project_id));
      if (remaining.length > 0) {
        operations.push({
          operation: 'addOrUpdate',
          path: 'projects.json',
          content: new Blob([JSON.stringify(remaining, null, 2)], { type: 'application/json' }),
        });
      } else if (hasManifest && !paths.includes('projects.json')) {
        paths.push('projects.json');
      }
    }
    for (const path of paths) operations.push({ operation: 'delete', path });
    if (operations.length === 0) return { success: true, deletedFiles: 0 };

    await commitOperationsWithProgress(
      repo,
      token,
      operations,
      `Delete ${project.project_name} [Quran Recite Studio]`,
    );

    const active = projectStore.project;
    if (active.settings && (
      (project.project_id && active.settings.cloud_project_id === project.project_id)
      || active.settings.cloud_folder === folder
    )) {
      delete active.settings.cloud_origin;
      delete active.settings.cloud_folder;
      delete active.settings.cloud_repo;
      delete active.settings.cloud_id;
      delete active.settings.cloud_project_id;
      delete active.settings.cloud_commit_oid;
      delete active.settings.cloud_last_sync;
      delete active.settings.cloud_audio_hashes;
      delete active.settings.cloud_synced_files;
      delete active.settings.cloud_remote_oids;
      projectStore.scheduleAutosave();
    }
    return { success: true, deletedFiles: paths.length };
  } catch (error) {
    return {
      success: false,
      deletedFiles: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
