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
import { isTauriEnvironment, createProject, resolveAudioSourceUrl, getLocalFileSizes } from './api';
import { vaultSave, safeProjectFileName, uniqueVaultFileName, persistProjectAudio } from './projectVault';
import {
  listFiles,
  createRepo,
  commitIter,
  listCommits,
  type CommitOperation,
  type CommitOutput,
} from '@huggingface/hub';
import { exportCanonicalJson, exportPeaksJson, cleanPhonemes, cleanLetters } from './exporters';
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

function firstNonEmptyString(...values: Array<string | null | undefined>): string {
  for (const value of values) {
    const trimmed = typeof value === 'string' ? value.trim() : '';
    if (trimmed.length > 0) return trimmed;
  }
  return '';
}

function sanitizeFolderSegment(value: string): string {
  return value
    .replace(/[^a-zA-Z0-9_\u0600-\u06FF\s-]/g, '')
    .trim()
    .replace(/\s+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '');
}

/**
 * Resolves the target Hugging Face folder for a project, ignoring blank
 * optional fields such as `reciter: ""` and safely sanitizing project names.
 */
export function resolveTargetFolder(
  project: AlignerProject | null | undefined,
  targetFolderOverride?: string,
): string {
  if (!project) {
    throw new Error('No active project selected. Open or create a project before uploading.');
  }
  const explicit = stripFolderSlashes(targetFolderOverride?.trim() ?? '');
  if (explicit.length > 0) return explicit;

  const linked = stripFolderSlashes(project.settings?.cloud_folder?.trim() ?? '');
  if (linked.length > 0) return linked;

  const candidates = [
    project.reciter,
    project.settings?.reciter_name,
    project.project_name,
    project.id,
  ];
  for (const candidate of candidates) {
    const trimmed = typeof candidate === 'string' ? candidate.trim() : '';
    if (trimmed.length === 0) continue;
    const sanitized = sanitizeFolderSegment(trimmed);
    if (sanitized.length > 0) return `reciters/${sanitized}`;
  }
  if (firstNonEmptyString(...candidates).length > 0) {
    return 'reciters/project';
  }
  throw new Error('Please open a named project or choose a target folder before uploading.');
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

const memorySettings = new Map<string, string>();

function readSetting(key: string): string {
  const inMemory = memorySettings.get(key);
  if (inMemory !== undefined) return inMemory;
  if (typeof localStorage === 'undefined') return '';
  try {
    const stored = localStorage.getItem(key) ?? '';
    if (stored.length > 0) memorySettings.set(key, stored);
    return stored;
  } catch (error) {
    console.warn('Could not read cloud setting:', error);
    return '';
  }
}

function writeSetting(key: string, value: string): void {
  // Keep the value for this session even when storage is unavailable, so the
  // dataset the user just selected is the one used for the next request.
  memorySettings.set(key, value);
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(key, value);
  } catch (error) {
    console.warn('Could not write cloud setting:', error);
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
    created_at: optionalString(value.created_at, `manifest[${index}].created_at`)
      ?? optionalString(value.uploaded_at, `manifest[${index}].uploaded_at`),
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

const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const RETRY_DELAYS_MS = [350, 900, 1800];

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException
    ? error.name === 'AbortError'
    : Boolean(error && typeof error === 'object' && (error as { name?: string }).name === 'AbortError');
}

function isTransientHubError(error: unknown): boolean {
  if (isAbortError(error)) return false;
  if (error && typeof error === 'object') {
    const status = (error as { statusCode?: number; status?: number }).statusCode
      ?? (error as { status?: number }).status;
    if (typeof status === 'number') {
      return RETRYABLE_HTTP_STATUSES.has(status);
    }
  }
  const message = error instanceof Error ? error.message : String(error);
  return /network|failed to fetch|load failed|econnreset|etimedout|timeout|502|503|504|429/i.test(message);
}

async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  throwIfAborted(signal);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function retryTransientOperation<T>(
  operation: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    throwIfAborted(signal);
    if (attempt > 0) {
      await sleepWithAbort(RETRY_DELAYS_MS[attempt - 1], signal);
    }
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt >= RETRY_DELAYS_MS.length || !isTransientHubError(error)) {
        throw error;
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function fetchWithRetry(
  input: RequestInfo | URL,
  init?: RequestInit,
  signal?: AbortSignal,
): Promise<Response> {
  const effectiveSignal = signal ?? init?.signal ?? undefined;
  let lastError: unknown;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    throwIfAborted(effectiveSignal);
    if (attempt > 0) {
      await sleepWithAbort(RETRY_DELAYS_MS[attempt - 1], effectiveSignal);
    }
    try {
      const response = await fetch(input, {
        ...init,
        ...(effectiveSignal ? { signal: effectiveSignal } : {}),
      });
      if (!RETRYABLE_HTTP_STATUSES.has(response.status) || attempt >= RETRY_DELAYS_MS.length) {
        return response;
      }
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
      if (attempt >= RETRY_DELAYS_MS.length || !isTransientHubError(error)) {
        throw error;
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function listRepoFiles(
  repo: string,
  token?: string,
  path?: string,
  revision?: string,
  abortSignal?: AbortSignal,
): Promise<RepoFileEntry[]> {
  const accessToken = (token ?? getHfToken()).trim();
  const params: {
    repo: { type: 'dataset'; name: string };
    recursive: true;
    path?: string;
    revision?: string;
    accessToken?: string;
    fetch?: typeof fetch;
    abortSignal?: AbortSignal;
  } = { repo: { type: 'dataset', name: repo }, recursive: true, fetch: noStoreFetch };
  if (path) params.path = stripFolderSlashes(path);
  if (revision) params.revision = revision;
  if (accessToken.length > 0) params.accessToken = accessToken;
  if (abortSignal) params.abortSignal = abortSignal;

  return retryTransientOperation(async () => {
    const files: RepoFileEntry[] = [];
    try {
      for await (const entry of listFiles(params)) {
        throwIfAborted(abortSignal);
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
  }, abortSignal);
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
  const letters = value.letters === undefined ? undefined : cleanLetters(value.letters as unknown[], text.length);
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
    ...(letters && letters.length > 0 ? { letters } : {}),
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
  /** Normalized "owner/repository" that was actually probed. */
  repo?: string;
  repoExists: boolean;
  error?: string;
}

export interface VerifyHfConnectionOptions {
  /**
   * Upload checks must prove a write token is present. Public dataset browsing
   * can probe anonymously, so the Dataset Settings test sets this to false.
   */
  requireToken?: boolean;
}

/**
 * Checks the token and the dataset before an upload, so a first export reports
 * "token invalid" / "dataset missing" instead of failing inside the commit.
 *
 * With `requireToken: false`, a missing token means "public read probe": the
 * dataset API is queried without Authorization. This is what the connection
 * dialog uses, so public datasets can be tested before a token is added.
 */
export async function verifyHfConnection(
  repoInput?: string,
  tokenInput?: string,
  abortSignal?: AbortSignal,
  options: VerifyHfConnectionOptions = {},
): Promise<HfConnectionStatus> {
  // An explicitly empty input must never silently fall back to the built-in
  // default dataset. Only a completely omitted argument means "use current".
  const rawRepo = repoInput === undefined ? getHfRepo() : repoInput.trim();
  if (rawRepo.length === 0) {
    return { ok: false, repoExists: false, error: 'Enter a Hugging Face dataset repository first.' };
  }

  let repo: string;
  try {
    repo = normalizeHfRepoInput(rawRepo);
  } catch (error) {
    return { ok: false, repoExists: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (!repo.includes('/')) {
    return { ok: false, repoExists: false, repo, error: 'Repository must use "owner/repository" format.' };
  }

  const token = (tokenInput ?? getHfToken()).trim();
  const publicProbe = token.length === 0 && options.requireToken === false;
  if (token.length === 0 && !publicProbe) {
    return { ok: false, repo, repoExists: false, error: 'Add a Hugging Face write token first.' };
  }

  const headers: Record<string, string> = token.length > 0
    ? { Authorization: `Bearer ${token}` }
    : {};
  let user = '';
  let repoInfoResult: PromiseSettledResult<Response>;
  try {
    const whoamiRequest: Promise<Response | null> = token.length > 0
      ? fetchWithRetry('https://huggingface.co/api/whoami-v2', { headers, cache: 'no-store' }, abortSignal)
      : Promise.resolve(null);
    const [whoamiSettled, repoSettled] = await Promise.allSettled([
      whoamiRequest,
      fetchWithRetry(`https://huggingface.co/api/datasets/${repo}`, { headers, cache: 'no-store' }, abortSignal),
    ]);
    repoInfoResult = repoSettled;
    if (whoamiSettled.status === 'rejected') throw whoamiSettled.reason;
    const whoami = whoamiSettled.value;
    if (whoami) {
      if (whoami.status === 401) {
        return { ok: false, repo, repoExists: false, error: 'Hugging Face rejected the token (401). Create a new token with write access.' };
      }
      if (!whoami.ok) {
        return { ok: false, repo, repoExists: false, error: `Could not verify the Hugging Face token (HTTP ${whoami.status}).` };
      }
      const identity: unknown = await whoami.json();
      if (isRecord(identity) && typeof identity.name === 'string') user = identity.name;
    }
  } catch (error) {
    if (isAbortError(error)) throw error;
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, repo, repoExists: false, error: `Could not reach Hugging Face: ${message}` };
  }

  if (repoInfoResult.status === 'rejected') {
    if (isAbortError(repoInfoResult.reason)) throw repoInfoResult.reason;
    // Never claim a successful public probe when the dataset request itself
    // failed. Keep the upload path's existing lenient behavior for authenticated
    // checks (the commit reports the real error).
    if (publicProbe) {
      const message = repoInfoResult.reason instanceof Error
        ? repoInfoResult.reason.message
        : String(repoInfoResult.reason);
      return { ok: false, repo, repoExists: false, error: `Could not reach Hugging Face: ${message}` };
    }
    return { ok: true, repo, user, repoExists: false };
  }
  const repoInfo = repoInfoResult.value;
  if (repoInfo.status === 200) return { ok: true, repo, user, repoExists: true };
  if (repoInfo.status === 404) return { ok: true, repo, user, repoExists: false };
  if (repoInfo.status === 401 || repoInfo.status === 403) {
    return {
      ok: false,
      repo,
      repoExists: false,
      error: token.length > 0
        ? `The token has no access to ${repo} (HTTP ${repoInfo.status}).`
        : `Dataset "${repo}" is private or not accessible. Add a Hugging Face token with read access.`,
    };
  }
  if (publicProbe) {
    return { ok: false, repo, repoExists: false, error: `Hugging Face returned HTTP ${repoInfo.status} for ${repo}.` };
  }
  // A private repo can hide behind unrelated codes; let the upload decide.
  return { ok: true, repo, user, repoExists: false };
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

async function discoverOccupiedFolders(repo: string, token: string, revision?: string, abortSignal?: AbortSignal): Promise<Set<string>> {
  const occupied = new Set<string>();
  try {
    const files = await listRepoFiles(repo, token, undefined, revision, abortSignal);
    for (const project of buildCloudProjectsFromFilePaths(files.map(f => f.path), repo)) {
      const clean = stripFolderSlashes(project.folder || '').toLowerCase();
      if (clean) occupied.add(clean);
    }
    for (const file of files) {
      if (file.type === 'directory' && file.path.includes('/')) {
        occupied.add(stripFolderSlashes(file.path).toLowerCase());
      }
    }
  } catch (error) {
    if (isAbortError(error)) throw error;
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

async function remoteHeadOid(repo: string, token: string, abortSignal?: AbortSignal): Promise<string> {
  return retryTransientOperation(async () => {
    try {
      for await (const commit of listCommits({
        repo: { type: 'dataset', name: repo },
        accessToken: token,
        batchSize: 1,
        fetch: noStoreFetch,
      })) {
        throwIfAborted(abortSignal);
        return commit.oid;
      }
    } catch (error) {
      // An existing but still-empty dataset has no commits yet.
      if (isHubNotFound(error)) return '';
      throw error;
    }
    return '';
  }, abortSignal);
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

function extensionFromAudioPath(value?: string | null): string {
  if (!value) return '';
  const clean = value.split('?')[0].split('#')[0];
  const match = /\.([a-zA-Z0-9]+)$/.exec(clean);
  const ext = match ? match[1].toLowerCase() : '';
  return AUDIO_EXTENSIONS.includes(ext) ? ext : '';
}

function extensionFromMime(mime: string): string {
  const normalized = mime.trim().toLowerCase();
  if (normalized.includes('mpeg') || normalized.includes('mp3')) return 'mp3';
  if (normalized.includes('mp4') || normalized.includes('m4a')) return 'm4a';
  if (normalized.includes('wav')) return 'wav';
  if (normalized.includes('ogg')) return 'ogg';
  if (normalized.includes('flac')) return 'flac';
  if (normalized.includes('aac')) return 'aac';
  if (normalized.includes('opus')) return 'opus';
  return '';
}

function inferAudioExtension(surah: SurahItem, mime: string): string {
  const fromMime = mime ? extensionFromMime(mime) : '';
  if (fromMime) return fromMime;
  const fromPath = extensionFromAudioPath(surah.audio_embedded?.name)
    || extensionFromAudioPath(surah.audio_file)
    || extensionFromAudioPath(surah.audio_url);
  if (fromPath) return fromPath;
  throw new Error(`Unsupported audio MIME type: ${mime || 'unknown'}.`);
}

function embeddedBase64ByteLength(base64: string): number {
  const clean = base64.trim();
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

async function getSurahAudioBlob(surah: SurahItem, signal?: AbortSignal): Promise<CloudAudio> {
  if (surah.audio_embedded) {
    const mime = requireString(surah.audio_embedded.mime, 'audio_embedded.mime');
    const base64 = requireString(surah.audio_embedded.base64, 'audio_embedded.base64');
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
    const blob = new Blob([bytes], { type: mime });
    return { blob, ext: inferAudioExtension(surah, mime), size: blob.size };
  }

  const url = resolveAudioSourceUrl(surah);
  if (url.length === 0) throw new Error(`Surah ${surah.surah_number} has no audio source.`);

  const response = await fetch(url, signal ? { signal } : undefined);
  if (!response.ok) throw new Error(`Could not read audio for surah ${surah.surah_number} (HTTP ${response.status}).`);
  const blob = await response.blob();
  if (blob.size === 0) throw new Error(`Audio for surah ${surah.surah_number} is empty.`);
  return { blob, ext: inferAudioExtension(surah, blob.type), size: blob.size };
}

/**
 * Lightweight audio byte-size probe for pre-upload commit planning: avoids reading
 * large desktop files into memory just to display total MBs before upload.
 */
async function probeSurahAudioMetadata(
  surah: SurahItem,
  signal?: AbortSignal,
  knownByteSize?: number,
): Promise<{ ext: string; size: number; blob?: Blob }> {
  if (surah.audio_embedded?.base64) {
    const mime = requireString(surah.audio_embedded.mime, 'audio_embedded.mime');
    return {
      ext: inferAudioExtension(surah, mime),
      size: embeddedBase64ByteLength(surah.audio_embedded.base64),
    };
  }
  if (typeof knownByteSize === 'number' && Number.isFinite(knownByteSize) && knownByteSize > 0) {
    const ext = extensionFromAudioPath(surah.audio_file);
    if (ext) return { ext, size: knownByteSize };
  }
  const url = resolveAudioSourceUrl(surah);
  if (url.length === 0) throw new Error(`Surah ${surah.surah_number} has no audio source.`);

  if (/^https?:\/\//i.test(url)) {
    try {
      const head = await fetch(url, { method: 'HEAD', ...(signal ? { signal } : {}) });
      if (head.ok) {
        const contentLength = Number(head.headers.get('content-length') ?? 0);
        if (Number.isFinite(contentLength) && contentLength > 0) {
          return { ext: inferAudioExtension(surah, head.headers.get('content-type') ?? ''), size: contentLength };
        }
      }
      // Some local servers/proxies omit Content-Length on HEAD; a 1-byte range probe reads at most 1 byte.
      const ranged = await fetch(url, {
        method: 'GET',
        headers: { Range: 'bytes=0-0' },
        ...(signal ? { signal } : {}),
      });
      try {
        if (ranged.ok) {
          const rangeMatch = /\/(\d+)\s*$/i.exec(ranged.headers.get('content-range') ?? '');
          const totalSize = rangeMatch ? Number(rangeMatch[1]) : Number(ranged.headers.get('content-length') ?? 0);
          if (Number.isFinite(totalSize) && totalSize > 0) {
            return { ext: inferAudioExtension(surah, ranged.headers.get('content-type') ?? ''), size: totalSize };
          }
        }
      } finally {
        void ranged.body?.cancel?.().catch(() => {});
      }
    } catch (error) {
      if (isAbortError(error)) throw error;
    }
  }

  const audio = await getSurahAudioBlob(surah, signal);
  return { ext: audio.ext, size: audio.size, blob: audio.blob };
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
      totalBytes += embeddedBase64ByteLength(surah.audio_embedded.base64);
      surahsWithAudio.push(surah.surah_number);
      continue;
    }

    const url = resolveAudioSourceUrl(surah);
    const sessionUrl = /^(blob|data):/i.test(url);
    const localAsset = /^(?:asset:|https?:\/\/(?:asset\.localhost|127\.0\.0\.1|localhost)(?:[:/]|$))/i.test(url);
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

async function readManifestDocument(
  repo: string,
  token: string,
  revision?: string,
  abortSignal?: AbortSignal,
): Promise<{ entries: CloudReciterProject[]; raw: string | null }> {
  // Pin the manifest to the commit we are about to use as the commit parent.
  // If HEAD moved afterwards the commit is rejected instead of silently
  // dropping another client's manifest entry.
  const ref = revision && revision.length > 0 ? revision : 'main';
  const headers: Record<string, string> = token.length > 0 ? { Authorization: `Bearer ${token}` } : {};
  const response = await fetchWithRetry(
    `https://huggingface.co/datasets/${repo}/resolve/${encodeURIComponent(ref)}/projects.json`,
    {
      headers,
      // Never merge into a stale cached manifest: that is how entries vanish.
      cache: 'no-store',
    },
    abortSignal,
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
  path?: string;
  progressCallback: (progress: number) => void;
  part?: number;
  numParts?: number;
}

export function formatMegabytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0.00 MB';
  const mb = bytes / (1024 * 1024);
  if (mb >= 100) return `${mb.toFixed(0)} MB`;
  if (mb >= 10) return `${mb.toFixed(1)} MB`;
  if (mb >= 0.01) return `${mb.toFixed(2)} MB`;
  const kb = Math.max(1, Math.round(bytes / 1024));
  return `< 0.01 MB (${kb} KB)`;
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
const FORBIDDEN_XHR_HEADERS = new Set(['host', 'content-length', 'connection', 'origin', 'referer', 'user-agent']);

async function sendTrackedXhrOnce(
  url: string,
  init: RequestInit,
  progressHint: UploadProgressHint,
  onActivity?: () => void,
): Promise<Response> {
  const signal = init.signal;
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  const xhr = new XMLHttpRequest();
  xhr.open(init.method!, url, true);

  if (init.headers) {
    new Headers(init.headers).forEach((value, key) => {
      if (key && !FORBIDDEN_XHR_HEADERS.has(key.toLowerCase())) {
        try {
          xhr.setRequestHeader(key, value);
        } catch {
          // Ignore browser-restricted header names rather than failing the upload.
        }
      }
    });
  }

  const updateProgress = (fraction: number) => {
    const clamped = Math.max(0, Math.min(0.9999999999, fraction));
    if (progressHint.part !== undefined && progressHint.numParts !== undefined) {
      let tracking = multipartUploadTracking.get(progressHint.progressCallback);
      if (!tracking) {
        tracking = { numParts: progressHint.numParts, partsProgress: {} };
        multipartUploadTracking.set(progressHint.progressCallback, tracking);
      }
      tracking.partsProgress[progressHint.part] = clamped;
      const total = Object.values(tracking.partsProgress).reduce((sum, value) => sum + value, 0);
      progressHint.progressCallback(total >= tracking.numParts ? 0.9999999999 : total / tracking.numParts);
      return;
    }
    progressHint.progressCallback(clamped);
  };

  xhr.upload.addEventListener('progress', event => {
    onActivity?.();
    if (!event.lengthComputable || event.total <= 0) return;
    updateProgress(event.loaded === event.total ? 0.9999999999 : event.loaded / event.total);
  });

  const onAbort = () => xhr.abort();
  signal?.addEventListener('abort', onAbort, { once: true });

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
      xhr.send(init.body as XMLHttpRequestBodyInit);
    });
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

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
    const response = await fetchWithRetry(input, init, init?.signal ?? undefined);
    onActivity?.();
    return response;
  }

  const progressHint = hint as UploadProgressHint;
  const signal = init!.signal ?? undefined;
  let lastError: unknown;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    throwIfAborted(signal);
    if (attempt > 0) {
      // Reset progress for a retried chunk before re-sending.
      if (progressHint.part !== undefined && progressHint.numParts !== undefined) {
        const tracking = multipartUploadTracking.get(progressHint.progressCallback);
        if (tracking) tracking.partsProgress[progressHint.part] = 0;
      } else {
        progressHint.progressCallback(0);
      }
      await sleepWithAbort(RETRY_DELAYS_MS[attempt - 1], signal);
      onActivity?.();
    }
    try {
      const response = await sendTrackedXhrOnce(input as string, init!, progressHint, onActivity);
      if (response.status === 0 || (RETRYABLE_HTTP_STATUSES.has(response.status) && attempt < RETRY_DELAYS_MS.length)) {
        lastError = new Error(`Upload request failed (HTTP ${response.status}).`);
        continue;
      }
      return response;
    } catch (error) {
      lastError = error;
      if (attempt >= RETRY_DELAYS_MS.length || !isTransientHubError(error)) {
        throw error;
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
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
  const activeTransferPaths = new Set<string>();
  const dedupedPaths = new Set<string>();
  let reportedPercent = -1;
  let reportedTotalBytes = -1;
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
    let dedupedBytes = 0;
    for (const path of dedupedPaths) dedupedBytes += sizeByPath.get(path) ?? 0;
    const networkTotalBytes = Math.max(0, totalBytes - dedupedBytes);
    let uploadedBytes = 0;
    for (const [path, value] of sent) {
      if (!dedupedPaths.has(path)) uploadedBytes += (sizeByPath.get(path) ?? 0) * value;
    }
    const percent = networkTotalBytes > 0
      ? Math.min(99, Math.round((uploadedBytes / networkTotalBytes) * 100))
      : 0;
    if (!force && percent === reportedPercent && networkTotalBytes === reportedTotalBytes) return;
    reportedPercent = percent;
    reportedTotalBytes = networkTotalBytes;
    const effectiveLabel = dedupedBytes > 0 && label === 'Uploading files…'
      ? (networkTotalBytes > 0
          ? `Uploading files… (${formatMegabytes(dedupedBytes)} already on HF)`
          : 'Already on Hugging Face — finalizing commit…')
      : label;
    onUploadProgress({ percent, uploadedBytes: Math.round(uploadedBytes), totalBytes: networkTotalBytes, label: effectiveLabel });
  };

  const trackedFetch: typeof fetch = (input, init) => {
    const hint = (init as (RequestInit & { progressHint?: UploadProgressHint }) | undefined)?.progressHint;
    if (hint?.path) activeTransferPaths.add(hint.path);
    return fetchWithUploadProgress(input, init, touchActivity);
  };

  let result: CommitOutput | undefined;
  try {
    const iterator = commitIter({
      repo: { type: 'dataset', name: repo },
      accessToken: token,
      title: commitTitle,
      operations,
      parentCommit,
      useXet: false,
      // SHA-256 off the main thread for large uploads; skip worker setup for small metadata commits.
      useWebWorkers: totalBytes > 512 * 1024,
      fetch: trackedFetch,
      abortSignal: transferAbort.signal,
    });

    while (true) {
      const next = await iterator.next();
      touchActivity();
      if (next.done) {
        result = next.value;
        break;
      }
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
      const clampedProgress = Math.max(0, Math.min(1, event.progress));
      if (clampedProgress < 1) {
        activeTransferPaths.add(event.path);
        dedupedPaths.delete(event.path);
        sent.set(event.path, clampedProgress);
        publish('Uploading files…');
      } else if (!activeTransferPaths.has(event.path)) {
        // When HF's LFS batch endpoint omits actions.upload (blob already stored on HF),
        // @huggingface/hub emits progress: 1 with zero network bytes transferred.
        // Subtract it from remaining network bytes instead of jumping uploadedBytes ahead.
        dedupedPaths.add(event.path);
        sent.delete(event.path);
        publish('Uploading files…', true);
      } else {
        sent.set(event.path, 1);
        publish('Uploading files…');
      }
    }
  } catch (error) {
    if (stalled) {
      throw new Error('Upload stalled with no progress for 2 minutes. Check your connection and try again.');
    }
    throw error;
  } finally {
    clearInterval(stallTimer);
    abortSignal?.removeEventListener('abort', onCallerAbort);
  }

  let dedupedBytes = 0;
  for (const path of dedupedPaths) dedupedBytes += sizeByPath.get(path) ?? 0;
  const finalTotalBytes = Math.max(0, totalBytes - dedupedBytes);
  onUploadProgress?.({ percent: 100, uploadedBytes: finalTotalBytes, totalBytes: finalTotalBytes, label: 'Committed' });
  return result;
}

  export interface HfSyncPlanItem {
    path: string;
    action: 'add' | 'modify' | 'delete' | 'unchanged';
    kind: 'json' | 'peaks' | 'audio' | 'manifest';
    bytes: number;
  }

  export interface HfUploadPlan {
    repo: string;
    folder: string;
    isCloudOrigin: boolean;
    remoteChecked: boolean;
    repoExists: boolean;
    headCommit: string;
    timingsBytes: number;
    peaksBytes: number;
    audioBytes: number;
    manifestBytes: number;
    totalUploadBytes: number;
    uploadFileCount: number;
    deleteFileCount: number;
    skippedFileCount: number;
    upToDate: boolean;
    collision?: {
      folder: string;
      suggestedFolder: string;
      existingProject?: CloudReciterProject;
      message: string;
    };
    conflict?: {
      changedCount: number;
      message: string;
    };
    error?: string;
    items: HfSyncPlanItem[];
  }

  export interface PreviewHfUploadOptions {
    repo?: string;
    token?: string;
    targetFolder?: string;
    projectId?: string;
    uploadAudio?: boolean;
    overwrite?: boolean;
    abortSignal?: AbortSignal;
  }

  interface ManifestLookupResult {
    existingIndex: number;
    existingEntry?: CloudReciterProject;
    collisionError?: string;
    suggestedFolder?: string;
  }

  function resolveManifestProjectMatch(
    manifest: CloudReciterProject[],
    folder: string,
    projectNameInput: string | undefined,
    projectId: string,
    isCloudOrigin: boolean,
    cloudFolderSetting: string | undefined,
    explicitTargetFolder: boolean,
    overwrite: boolean,
  ): ManifestLookupResult {
    const folderKey = folder.toLowerCase();
    const nameKey = (projectNameInput ?? '').trim().toLowerCase();
    const existingIndex = manifest.findIndex(entry =>
      entry.folder.toLowerCase() === folderKey
      || entry.id.toLowerCase() === folderKey
      || (Boolean(projectId) && entry.project_id === projectId)
      // A new local project must never silently reuse an existing project's
      // display name on its default folder; once an explicit new targetFolder
      // (such as suggestedFolder) is chosen, allow publishing there cleanly.
      || (!explicitTargetFolder && nameKey.length > 0 && (entry.project_name ?? '').trim().toLowerCase() === nameKey));
    const existingEntry = existingIndex >= 0 ? manifest[existingIndex] : undefined;

    if (!overwrite && existingEntry) {
      const sameProject = Boolean(
        (projectId && (
          existingEntry.project_id === projectId
          || existingEntry.id === projectId
          || existingEntry.folder === projectId
        ))
        // A legacy linked project owns its folder even before project_id existed.
        || (isCloudOrigin
          && cloudFolderSetting === folder
          && !existingEntry.project_id),
      );
      if (!sameProject) {
        return {
          existingIndex,
          existingEntry,
          suggestedFolder: uniqueFolderCandidate(folder, manifest),
          collisionError: `"${existingEntry.project_name || existingEntry.folder}" already exists in this dataset. Publish to a new folder instead of overwriting it.`,
        };
      }
    }

    return { existingIndex, existingEntry };
  }

  function collectChangedRemoteJsonPaths(
    jsonFiles: ReadonlyArray<{ surah: SurahItem; path: string }>,
    currentNumbers: ReadonlySet<number>,
    folder: string,
    isCloudOrigin: boolean,
    recordedRemoteOids: Record<string, string>,
    remoteByPath: ReadonlyMap<string, RepoFileEntry>,
    remoteJsonMatches: ReadonlyMap<string, boolean>,
  ): string[] {
    const hasRecordedSnapshot = Object.keys(recordedRemoteOids).length > 0;
    const changedOnRemote: string[] = [];

    for (const file of jsonFiles) {
      const rel = jsonRelativePath(file.surah.surah_number);
      const remote = remoteByPath.get(file.path);
      const recorded = recordedRemoteOids[rel];
      if (!remote) {
        if (recorded) changedOnRemote.push(file.path);
        continue;
      }
      if (remoteJsonMatches.get(file.path)) continue;
      if (!remote.oid) continue;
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
        if (!recorded || (remote.oid && recorded !== remote.oid)) {
          changedOnRemote.push(remote.path);
        }
      }
    }

    return changedOnRemote;
  }

  async function buildManifestEntryUpdate(params: {
    project: AlignerProject;
    folder: string;
    repo: string;
    audioFormat: string;
    surahNumbers: number[];
    manifestDocument: { entries: CloudReciterProject[]; raw: string | null };
    existingIndex: number;
    existingEntry?: CloudReciterProject;
    hasContentOperations: boolean;
    projectId: string;
  }) {
    const {
      project,
      folder,
      repo,
      audioFormat,
      surahNumbers,
      manifestDocument,
      existingIndex,
      existingEntry,
      hasContentOperations,
      projectId,
    } = params;

    const manifest = [...manifestDocument.entries];
    const projectName = project.project_name?.trim()
      || labelFromFolder(folder, repo.split('/').filter(Boolean).pop() || 'Recitation');
    const reciter = project.reciter?.trim() || project.settings?.reciter_name?.trim() || '';
    const riwayah = project.settings?.riwayah?.trim() || 'Hafs';
    const configuredEnglish = project.settings?.reciter_name?.trim();
    const reciterEnglish = configuredEnglish && (configuredEnglish !== reciter || Boolean(existingEntry?.reciter_english))
      ? configuredEnglish
      : existingEntry?.reciter_english;
    const now = new Date().toISOString();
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
      created_at: existingEntry?.created_at ?? existingEntry?.updated_at ?? now,
      // Only bump the timestamp when something really changed; otherwise the
      // serialized manifest stays byte-identical and can be skipped.
      updated_at: existingEntry?.updated_at ?? now,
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
    if (hasContentOperations || metadataChanged) entry.updated_at = new Date().toISOString();

    if (existingIndex >= 0) manifest[existingIndex] = { ...manifest[existingIndex], ...entry };
    else manifest.push(entry);

    const manifestContent = new Blob([JSON.stringify(manifest, null, 2)], { type: 'application/json' });
    const manifestText = await manifestContent.text();
    // Skip untouched manifests (even if an external tool formatted projects.json
    // with different whitespace/key ordering) whenever no files or metadata changed.
    const shouldWriteManifest = (manifestDocument.raw === null || hasContentOperations || metadataChanged)
      && manifestDocument.raw !== manifestText;

    return { entry, riwayah, manifestContent, shouldWriteManifest };
  }

  function remoteFolderFilesMatch(
    beforeByPath: ReadonlyMap<string, RepoFileEntry>,
    afterFiles: ReadonlyArray<RepoFileEntry>,
  ): boolean {
    const afterByPath = new Map(
      afterFiles
        .filter(file => file.type === 'file')
        .map(file => [file.path, file] as const),
    );
    if (beforeByPath.size !== afterByPath.size) return false;
    for (const [path, prev] of beforeByPath) {
      const next = afterByPath.get(path);
      if (!next) return false;
      if ((prev.oid ?? '') !== (next.oid ?? '') || (prev.lfsOid ?? '') !== (next.lfsOid ?? '') || prev.size !== next.size) {
        return false;
      }
    }
    return true;
  }

  function isCommitParentConflictError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    const statusCode = (error as { statusCode?: number; status?: number } | null)?.statusCode
      ?? (error as { status?: number } | null)?.status;
    return statusCode === 409
      || statusCode === 412
      || /non-fast-forward|parentCommit|parent commit|precondition|conflict/i.test(message);
  }

function emptyUploadPlan(repo: string, folder: string, isCloudOrigin: boolean, error?: string): HfUploadPlan {
  return {
    repo: repo || DEFAULT_HF_REPO,
    folder,
    isCloudOrigin,
    remoteChecked: false,
    repoExists: false,
    headCommit: '',
    timingsBytes: 0,
    peaksBytes: 0,
    audioBytes: 0,
    manifestBytes: 0,
    totalUploadBytes: 0,
    uploadFileCount: 0,
    deleteFileCount: 0,
    skippedFileCount: 0,
    upToDate: false,
    ...(error ? { error } : {}),
    items: [],
  };
}

interface PlannedAudio {
  surah: SurahItem;
  ext: string;
  hosted: boolean;
  size: number;
  blob?: Blob;
  hash?: string;
}

interface PreparedCommitPlan {
  repo: string;
  folder: string;
  token: string;
  projectId: string;
  isCloudOrigin: boolean;
  head: string;
  remoteChecked: boolean;
  repoExists: boolean;
  remoteError: string;
  surahNumbers: number[];
  currentNumbers: Set<number>;
  manifestDocument: { entries: CloudReciterProject[]; raw: string | null };
  existingIndex: number;
  existingEntry?: CloudReciterProject;
  remoteByPath: Map<string, RepoFileEntry>;
  jsonFiles: Array<{ surah: SurahItem; path: string; blob: Blob; hash: string }>;
  audioPlans: PlannedAudio[];
  desiredAudioPaths: Map<number, string>;
  audioFormat: string;
  deletePaths: string[];
  operations: CommitOperation[];
  operationsWithoutManifest: CommitOperation[];
  uploadedFiles: string[];
  skippedFiles: string[];
  manifestUpdate: Awaited<ReturnType<typeof buildManifestEntryUpdate>>;
  plan: HfUploadPlan;
}

async function prepareCommitPlan(
  project: AlignerProject,
  options: UploadHfProjectOptions & { dryRun: boolean },
): Promise<PreparedCommitPlan> {
  const signal = options.abortSignal;
  const repo = normalizeHfRepoInput(options.repo ?? getHfRepo());
  const folder = resolveTargetFolder(project, options.targetFolder);
  const token = (options.token ?? getHfToken()).trim();
  const projectId = options.projectId ?? identityOf(project);
  const isCloudOrigin = Boolean(project.settings?.cloud_origin && project.settings?.cloud_folder);
  const surahs = project.surahs ?? [];
  const surahNumbers = surahs.map(surah => surah.surah_number).sort((a, b) => a - b);
  const currentNumbers = new Set(surahNumbers);

  let remoteChecked = false;
  let repoExists = false;
  let head = '';
  let manifestDocument: { entries: CloudReciterProject[]; raw: string | null } = { entries: [], raw: null };
  let remoteFiles: RepoFileEntry[] = [];
  let remoteError = '';

  if (token.length > 0) {
    if (!options.dryRun) options.onProgress?.('Verifying Hugging Face access…');
    const [connection, headResult] = await Promise.all([
      verifyHfConnection(repo, token, signal),
      remoteHeadOid(repo, token, signal).then(
        value => ({ ok: true as const, value }),
        error => ({ ok: false as const, error }),
      ),
    ]);
    if (!connection.ok) {
      if (!options.dryRun) throw new Error(connection.error ?? 'Hugging Face connection failed.');
      remoteError = connection.error ?? 'Hugging Face connection failed.';
    } else {
      repoExists = connection.repoExists;
      remoteChecked = true;
      if (!repoExists && !options.dryRun) {
        options.onProgress?.(`Creating dataset ${repo}…`);
        try {
          await createRepo({ repo: { type: 'dataset', name: repo }, accessToken: token, visibility: 'public' });
          repoExists = true;
        } catch (createError) {
          const recheck = await verifyHfConnection(repo, token, signal);
          if (!recheck.repoExists) {
            const msg = createError instanceof Error ? createError.message : String(createError);
            throw new Error(`Dataset "${repo}" does not exist and could not be created: ${msg}`);
          }
          repoExists = true;
        }
      }
      if (repoExists) {
        if (!options.dryRun) options.onProgress?.('Reading the remote repository…');
        if (!headResult.ok) throw headResult.error;
        head = headResult.value;
        if (!options.dryRun && options.expectedParentCommit && head && options.expectedParentCommit !== head && !options.force) {
          return {
            repo, folder, token, projectId, isCloudOrigin, head, remoteChecked, repoExists, remoteError,
            surahNumbers, currentNumbers, manifestDocument, existingIndex: -1, remoteByPath: new Map(),
            jsonFiles: [], audioPlans: [], desiredAudioPaths: new Map(), audioFormat: '', deletePaths: [],
            operations: [], operationsWithoutManifest: [], uploadedFiles: [], skippedFiles: [],
            manifestUpdate: { entry: {} as CloudReciterProject, riwayah: 'Hafs', manifestContent: new Blob(), shouldWriteManifest: false },
            plan: {
              ...emptyUploadPlan(repo, folder, isCloudOrigin),
              remoteChecked: true, repoExists: true, headCommit: head,
              conflict: { changedCount: 1, message: 'The dataset changed since your last sync. Pull the remote changes first, or overwrite them explicitly.' },
            },
          };
        }
        [manifestDocument, remoteFiles] = await Promise.all([
          readManifestDocument(repo, token, head, signal),
          listRepoFiles(repo, token, folder, head, signal),
        ]);
      }
    }
  } else if (!options.dryRun) {
    throw new Error('A Hugging Face token with write permission is required in Dataset Settings.');
  }

  const manifest = manifestDocument.entries;
  const manifestMatch = remoteChecked && repoExists
    ? resolveManifestProjectMatch(
      manifest, folder, project.project_name, projectId, isCloudOrigin,
      project.settings?.cloud_folder, Boolean(options.targetFolder), Boolean(options.overwrite),
    )
    : { existingIndex: -1, existingEntry: undefined };

  const remoteByPath = new Map(
    remoteFiles.filter(file => file.type === 'file').map(file => [file.path, file] as const),
  );

  let collision: HfUploadPlan['collision'];
  if (manifestMatch.collisionError && manifestMatch.suggestedFolder) {
    collision = {
      folder,
      suggestedFolder: manifestMatch.suggestedFolder,
      existingProject: manifestMatch.existingEntry,
      message: manifestMatch.collisionError,
    };
  } else if (remoteChecked && repoExists && !isCloudOrigin && !options.overwrite && !manifestMatch.existingEntry && remoteByPath.size > 0) {
    const occupied = await discoverOccupiedFolders(repo, token, head, signal);
    occupied.add(folder.toLowerCase());
    collision = {
      folder,
      suggestedFolder: uniqueFolderCandidate(folder, manifest, occupied),
      message: `Folder "${folder}" already contains files on Hugging Face. Publish to a new folder instead of overwriting it.`,
    };
  }

  if (!options.dryRun) options.onProgress?.('Hashing local timings…');
  const jsonFiles = await mapWithConcurrency(surahs, 6, async surah => {
    const blob = canonicalSurahBlob(surah);
    return { surah, path: repoPath(folder, jsonRelativePath(surah.surah_number)), blob, hash: await gitBlobOid(blob) };
  }, signal);

  const peakFiles = (await mapWithConcurrency(surahs, 6, async surah => {
    const blob = canonicalPeaksBlob(surah);
    if (!blob) return null;
    return { surah, path: repoPath(folder, peaksRelativePath(surah.surah_number)), blob, hash: await gitBlobOid(blob) };
  }, signal)).filter((item): item is NonNullable<typeof item> => item !== null);

  if (!options.dryRun) options.onProgress?.('Comparing with published files…');
  const remoteJsonMatches = new Map<string, boolean>(
    await mapWithConcurrency(jsonFiles, 8, async file => [
      file.path,
      (await remoteMatchesJsonBlob(remoteByPath.get(file.path), file.hash, file.blob)).matches,
    ] as const, signal),
  );

  const recordedRemoteOids = project.settings?.cloud_remote_oids ?? {};
  const recordedSyncedFiles = project.settings?.cloud_synced_files ?? {};
  const changedOnRemote = remoteChecked && repoExists && !options.force
    ? collectChangedRemoteJsonPaths(jsonFiles, currentNumbers, folder, isCloudOrigin, recordedRemoteOids, remoteByPath, remoteJsonMatches)
    : [];
  const conflict = changedOnRemote.length > 0
    ? {
      changedCount: changedOnRemote.length,
      message: `Hugging Face has a newer version of this project (${changedOnRemote.length} file(s) changed on the dataset). Refetch the latest project before syncing your edits.`,
    }
    : undefined;

  const operations: CommitOperation[] = [];
  const uploadedFiles: string[] = [];
  const skippedFiles: string[] = [];
  const items: HfSyncPlanItem[] = [];
  let timingsBytes = 0;
  let peaksBytes = 0;
  let audioBytes = 0;

  for (const file of jsonFiles) {
    const rel = jsonRelativePath(file.surah.surah_number);
    const remote = remoteByPath.get(file.path);
    const unchanged = Boolean(
      remote && (
        remoteJsonMatches.get(file.path)
        || (recordedSyncedFiles[rel] === file.hash && recordedRemoteOids[rel] && recordedRemoteOids[rel] === remote.oid)
      ),
    );
    if (unchanged) {
      skippedFiles.push(file.path);
      items.push({ path: file.path, action: 'unchanged', kind: 'json', bytes: file.blob.size });
    } else {
      timingsBytes += file.blob.size;
      operations.push({ operation: 'addOrUpdate', path: file.path, content: file.blob });
      uploadedFiles.push(file.path);
      items.push({ path: file.path, action: remote ? 'modify' : 'add', kind: 'json', bytes: file.blob.size });
    }
  }

  const peakComparisons = await mapWithConcurrency(peakFiles, 8, async file => {
    const remote = remoteByPath.get(file.path);
    const matches = remote ? (await remoteMatchesJsonBlob(remote, file.hash, file.blob)).matches : false;
    return { file, remote, matches };
  }, signal);
  for (const { file, remote, matches } of peakComparisons) {
    if (matches) {
      skippedFiles.push(file.path);
      items.push({ path: file.path, action: 'unchanged', kind: 'peaks', bytes: file.blob.size });
    } else {
      peaksBytes += file.blob.size;
      operations.push({ operation: 'addOrUpdate', path: file.path, content: file.blob });
      uploadedFiles.push(file.path);
      items.push({ path: file.path, action: remote ? 'modify' : 'add', kind: 'peaks', bytes: file.blob.size });
    }
  }

  const localSizeByPath = new Map<string, number>();
  if (options.dryRun && options.uploadAudio) {
    const localPaths = Array.from(new Set(
      surahs.map(s => (s.audio_file ?? '').trim()).filter(p => p.length > 0),
    ));
    if (localPaths.length > 0) {
      const sizes = await getLocalFileSizes(localPaths).catch(() => []);
      localPaths.forEach((p, idx) => {
        const size = sizes[idx];
        if (typeof size === 'number' && Number.isFinite(size) && size > 0) {
          localSizeByPath.set(p, size);
        }
      });
    }
  }

  const audioPlans: PlannedAudio[] = options.uploadAudio
    ? await mapWithConcurrency(surahs, 6, async surah => {
      const hostedExt = hostedAudioExtension(surah, repo, folder);
      if (hostedExt) return { surah, ext: hostedExt, hosted: true, size: 0 };
      try {
        if (options.dryRun) {
          const knownSize = localSizeByPath.get((surah.audio_file ?? '').trim());
          const meta = await probeSurahAudioMetadata(surah, signal, knownSize);
          return { surah, ext: meta.ext, hosted: false, size: meta.size, blob: meta.blob };
        }
        options.onProgress?.(`Extracting audio for Surah ${paddedSurah(surah.surah_number)}…`);
        const audio = await getSurahAudioBlob(surah, signal);
        return { surah, ext: audio.ext, hosted: false, size: audio.size, blob: audio.blob, hash: await sha256Hex(audio.blob) };
      } catch (audioError) {
        if (isAbortError(audioError)) throw audioError;
        const remoteMatch = [...remoteByPath.values()].find(file => {
          const rel = relativeToFolder(file.path, folder);
          return rel ? new RegExp(`^audio/${paddedSurah(surah.surah_number)}\\.(${AUDIO_EXTENSION_PATTERN})$`, 'i').exec(rel) : null;
        });
        if (isCloudOrigin && remoteMatch) {
          const extMatch = /\.([^.]+)$/.exec(remoteMatch.path);
          if (extMatch) return { surah, ext: extMatch[1].toLowerCase(), hosted: true, size: 0 };
        }
        if (!options.dryRun) throw audioError;
        return { surah, ext: '', hosted: false, size: 0 };
      }
    }, signal)
    : [];

  const desiredAudioPaths = new Map<number, string>();
  const uploadedExtensions = new Set<string>();
  let hostedSkippedCount = 0;

  await mapWithConcurrency(audioPlans, 4, async plan => {
    if (!plan.ext || plan.hosted) return;
    const path = repoPath(folder, `audio/${paddedSurah(plan.surah.surah_number)}.${plan.ext}`);
    const remote = remoteByPath.get(path);
    const recorded = project.settings?.cloud_audio_hashes?.[String(plan.surah.surah_number)] ?? '';
    if (remote && remote.size === plan.size && (remote.lfsOid || recorded) && !plan.hash) {
      const blob = plan.blob ?? (await getSurahAudioBlob(plan.surah, signal)).blob;
      plan.hash = await sha256Hex(blob);
      if (!options.dryRun) plan.blob = blob;
    }
  }, signal);

  for (const plan of audioPlans) {
    if (!plan.ext) continue;
    const path = repoPath(folder, `audio/${paddedSurah(plan.surah.surah_number)}.${plan.ext}`);
    desiredAudioPaths.set(plan.surah.surah_number, path);
    uploadedExtensions.add(plan.ext);
    if (plan.hosted) {
      if (options.dryRun) {
        hostedSkippedCount++;
        items.push({ path, action: 'unchanged', kind: 'audio', bytes: 0 });
      }
      continue;
    }
    const remote = remoteByPath.get(path);
    const recorded = project.settings?.cloud_audio_hashes?.[String(plan.surah.surah_number)] ?? '';
    const unchanged = Boolean(
      remote && remote.size === plan.size && plan.hash && (
        (remote.lfsOid && remote.lfsOid === plan.hash)
        || (recorded === plan.hash)
      ),
    );
    if (unchanged) {
      skippedFiles.push(path);
      items.push({ path, action: 'unchanged', kind: 'audio', bytes: plan.size });
    } else {
      audioBytes += plan.size;
      if (plan.blob) operations.push({ operation: 'addOrUpdate', path, content: plan.blob });
      uploadedFiles.push(path);
      items.push({ path, action: remote ? 'modify' : 'add', kind: 'audio', bytes: plan.size });
    }
  }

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
      operations.push({ operation: 'delete', path: file.path });
      items.push({ path: file.path, action: 'delete', kind: isAudio ? 'audio' : 'json', bytes: 0 });
    }
  }

  let audioFormat = '';
  if (uploadedExtensions.size > 1) {
    if (!options.dryRun) throw new Error('Uploaded audio files use different formats; normalize them before uploading.');
  } else if (uploadedExtensions.size === 1) {
    [audioFormat] = uploadedExtensions;
  } else if (manifestMatch.existingEntry) {
    audioFormat = manifestMatch.existingEntry.audio_format ?? '';
  } else if (options.audioFormat) {
    audioFormat = options.audioFormat.trim().toLowerCase();
  } else {
    audioFormat = inferAudioFormat(project);
  }

  const manifestUpdate = await buildManifestEntryUpdate({
    project, folder, repo, audioFormat, surahNumbers, manifestDocument,
    existingIndex: manifestMatch.existingIndex, existingEntry: manifestMatch.existingEntry,
    hasContentOperations: operations.length > 0, projectId,
  });

  const operationsWithoutManifest = [...operations];
  let manifestBytes = 0;
  if (manifestUpdate.shouldWriteManifest) {
    manifestBytes = manifestUpdate.manifestContent.size;
    operations.push({ operation: 'addOrUpdate', path: 'projects.json', content: manifestUpdate.manifestContent });
    uploadedFiles.push('projects.json');
    items.push({ path: 'projects.json', action: manifestDocument.raw === null ? 'add' : 'modify', kind: 'manifest', bytes: manifestBytes });
  }

  return {
    repo, folder, token, projectId, isCloudOrigin, head, remoteChecked, repoExists, remoteError,
    surahNumbers, currentNumbers, manifestDocument, existingIndex: manifestMatch.existingIndex,
    existingEntry: manifestMatch.existingEntry, remoteByPath, jsonFiles, audioPlans, desiredAudioPaths,
    audioFormat, deletePaths, operations, operationsWithoutManifest, uploadedFiles, skippedFiles, manifestUpdate,
    plan: {
      repo,
      folder,
      isCloudOrigin,
      remoteChecked,
      repoExists,
      headCommit: head,
      timingsBytes,
      peaksBytes,
      audioBytes,
      manifestBytes,
      totalUploadBytes: timingsBytes + peaksBytes + audioBytes + manifestBytes,
      uploadFileCount: uploadedFiles.length,
      deleteFileCount: deletePaths.length,
      skippedFileCount: skippedFiles.length + hostedSkippedCount,
      upToDate: remoteChecked && !collision && !conflict && uploadedFiles.length === 0 && deletePaths.length === 0,
      collision,
      conflict,
      ...(remoteError ? { error: remoteError } : {}),
      items,
    },
  };
}

/**
 * Dry-run Git diff & payload estimator: inspects remote file OIDs (no file
 * downloads) and local audio/timing sizes so the UI can show exact MB size
 * and collisions/conflicts before pressing Upload.
 */
export async function previewHfUploadPlan(
  project: AlignerProject | null | undefined,
  options: PreviewHfUploadOptions = {},
): Promise<HfUploadPlan> {
  let repo = '';
  let folder = '';
  const isCloudOrigin = Boolean(project?.settings?.cloud_origin && project?.settings?.cloud_folder);
  try {
    repo = normalizeHfRepoInput(options.repo ?? getHfRepo());
    folder = resolveTargetFolder(project, options.targetFolder);
    const prepared = await prepareCommitPlan(project as AlignerProject, { ...options, dryRun: true });
    return prepared.plan;
  } catch (error) {
    return emptyUploadPlan(repo, folder, isCloudOrigin, isAbortError(error) ? undefined : (error instanceof Error ? error.message : String(error)));
  }
}

export async function uploadProjectToHfDataset(
  project: AlignerProject,
  options: UploadHfProjectOptions = {},
): Promise<UploadCloudResult> {
  let folder = '';

  try {
    const token = (options.token ?? getHfToken()).trim();
    if (token.length === 0) {
      return {
        success: false,
        folder: '',
        error: 'A Hugging Face token with write permission is required in Dataset Settings.',
      };
    }

    folder = resolveTargetFolder(project, options.targetFolder);
    const signal = options.abortSignal;
    const prepared = await prepareCommitPlan(project, { ...options, token, dryRun: false });
    const {
      repo, projectId, isCloudOrigin, head, surahNumbers, currentNumbers,
      remoteByPath, jsonFiles, audioPlans, desiredAudioPaths, audioFormat,
      deletePaths, operations, operationsWithoutManifest, uploadedFiles, skippedFiles,
      plan,
    } = prepared;
    let { manifestUpdate } = prepared;
    folder = prepared.folder;

    if (plan.conflict) {
      return { success: false, folder, conflict: true, error: plan.conflict.message };
    }
    if (plan.collision) {
      return {
        success: false,
        collision: true,
        folder,
        existingProject: plan.collision.existingProject,
        suggestedFolder: plan.collision.suggestedFolder,
        error: plan.collision.message,
      };
    }

    const entry = manifestUpdate.entry;
    const riwayah = manifestUpdate.riwayah;
    const contentOpsCount = operationsWithoutManifest.length;

    let commitOid: string | undefined = head || undefined;
    let postCommitRemoteByPath = remoteByPath;
    if (operations.length > 0) {
      const commitMessage = options.commitMessage?.trim()
        || `${isCloudOrigin ? 'Sync' : 'Publish'} ${project.project_name}: ${uploadedFiles.length} updated, ${deletePaths.length} removed [Quran Recite Studio]`;
      options.onProgress?.(`Committing ${uploadedFiles.length} files and ${deletePaths.length} deletions…`);

      const commitWithOptionalRebase = async (): Promise<CommitOutput | undefined> => {
        try {
          return await commitOperationsWithProgress(
            repo, token, operations, commitMessage, head || undefined,
            signal, options.onUploadProgress, options.onProgress,
          );
        } catch (commitError) {
          if (!isCommitParentConflictError(commitError) || options.expectedParentCommit) {
            throw commitError;
          }
          const latestHead = await remoteHeadOid(repo, token, signal);
          if (!latestHead || latestHead === head) throw commitError;
          const latestRemoteFiles = await listRepoFiles(repo, token, folder, latestHead, signal);
          if (!remoteFolderFilesMatch(remoteByPath, latestRemoteFiles)) throw commitError;

          const latestManifestDoc = await readManifestDocument(repo, token, latestHead, signal);
          const latestMatch = resolveManifestProjectMatch(
            latestManifestDoc.entries, folder, project.project_name, projectId, isCloudOrigin,
            project.settings?.cloud_folder, Boolean(options.targetFolder), Boolean(options.overwrite),
          );
          if (latestMatch.collisionError) throw commitError;

          options.onProgress?.('Rebasing commit onto latest dataset HEAD…');
          manifestUpdate = await buildManifestEntryUpdate({
            project, folder, repo, audioFormat, surahNumbers,
            manifestDocument: latestManifestDoc,
            existingIndex: latestMatch.existingIndex,
            existingEntry: latestMatch.existingEntry,
            hasContentOperations: contentOpsCount > 0,
            projectId,
          });
          const rebasedOperations = manifestUpdate.shouldWriteManifest
            ? [...operationsWithoutManifest, { operation: 'addOrUpdate' as const, path: 'projects.json', content: manifestUpdate.manifestContent }]
            : operationsWithoutManifest;
          return commitOperationsWithProgress(
            repo, token, rebasedOperations, commitMessage, latestHead,
            signal, options.onUploadProgress, options.onProgress,
          );
        }
      };

      const result = await commitWithOptionalRebase();
      const urlCommitMatch = result?.commit?.url
        ? /\/commit\/([0-9a-f]{7,64})(?:[?#]|$)/i.exec(result.commit.url)
        : null;
      commitOid = result?.commit?.oid || urlCommitMatch?.[1] || commitOid;
      if (!commitOid || commitOid === head) {
        commitOid = (await remoteHeadOid(repo, token, signal).catch(() => '')) || commitOid;
      }
      if (commitOid) {
        try {
          const committedFiles = await listRepoFiles(repo, token, folder, commitOid, signal);
          if (committedFiles.length > 0) {
            postCommitRemoteByPath = new Map(
              committedFiles.filter(file => file.type === 'file').map(file => [file.path, file] as const),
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
      jsonFiles.filter(file => file.hash).map(file => [jsonRelativePath(file.surah.surah_number), file.hash]),
    );
    project.settings.cloud_remote_oids = Object.fromEntries(
      jsonFiles
        .map(file => [jsonRelativePath(file.surah.surah_number), postCommitRemoteByPath.get(file.path)?.oid || file.hash || ''] as const)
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
    if (options.abortSignal?.aborted || isAbortError(error)) {
      return { success: false, folder, error: 'Sync cancelled.' };
    }
    const message = error instanceof Error ? error.message : String(error);
    if (isCommitParentConflictError(error)) {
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

                            export interface RenameCloudInput {
                              projectName: string;
                              reciter?: string;
                            }

                            export interface RenameCloudResult {
                              success: boolean;
                              project?: CloudReciterProject;
                              error?: string;
                            }

                            function resolveHfWriteCredentials(
                              repoOverride?: string,
                            ): { repo: string; token: string } | { error: string } {
                              const repo = normalizeHfRepoInput(repoOverride ?? getHfRepo());
                              const token = getHfToken().trim();
                              if (token.length === 0) {
                                return { error: 'A Hugging Face token with write permission is required.' };
                              }
                              return { repo, token };
                            }

                            function matchesCloudManifestEntry(
                              entry: CloudReciterProject,
                              project: CloudReciterProject,
                              folder: string,
                            ): boolean {
                              return (
                                stripFolderSlashes(entry.folder || entry.id) === folder
                                || entry.id === project.id
                                || Boolean(project.project_id && entry.project_id === project.project_id)
                              );
                            }

                            function getLinkedActiveCloudProject(
                              project: CloudReciterProject,
                              folder: string,
                            ) {
                              const active = projectStore.project;
                              if (!active.settings) return null;
                              const linked = (project.project_id && active.settings.cloud_project_id === project.project_id)
                                || active.settings.cloud_folder === folder;
                              return linked ? active : null;
                            }

                            /**
                             * Removes a whole project folder (timings + audio), its manifest entry, and the
                             * manifest itself when it was the last project. Deletions are one commit.
                             */
                            export async function deleteHfProject(
                              project: CloudReciterProject,
                              repoOverride?: string,
                            ): Promise<DeleteCloudResult> {
                              const creds = resolveHfWriteCredentials(repoOverride);
                              if ('error' in creds) {
                                return { success: false, deletedFiles: 0, error: creds.error };
                              }
                              const { repo, token } = creds;

                              const folder = stripFolderSlashes(project.folder || project.id || '');
                              try {
                                const files = await listRepoFiles(repo, token);
                                const hasManifest = files.some(file => file.type === 'file' && file.path === 'projects.json');
                                let manifest: CloudReciterProject[] | null = null;
                                if (hasManifest) {
                                  try {
                                    manifest = (await readManifestDocument(repo, token)).entries;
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
                                  const remaining = manifest.filter(entry => !matchesCloudManifestEntry(entry, project, folder));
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

                                const active = getLinkedActiveCloudProject(project, folder);
                                if (active?.settings) {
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

                            /**
                             * Updates a Hugging Face project's display name (and optionally reciter) in
                             * `projects.json` using the configured write token, keeping any matching open
                             * project in sync without touching its remote audio/timing folder.
                             */
                            export async function renameHfProject(
                              project: CloudReciterProject,
                              updates: RenameCloudInput,
                              repoOverride?: string,
                            ): Promise<RenameCloudResult> {
                              const creds = resolveHfWriteCredentials(repoOverride);
                              if ('error' in creds) {
                                return { success: false, error: creds.error };
                              }
                              const nextName = updates.projectName.trim();
                              if (nextName.length === 0) {
                                return { success: false, error: 'Project name cannot be empty.' };
                              }

                              const { repo, token } = creds;
                              const folder = stripFolderSlashes(project.folder || project.id || '');
                              const prevName = (project.project_name || '').trim();
                              const prevReciter = (project.reciter || '').trim();
                              const nextReciter = updates.reciter !== undefined
                                ? updates.reciter.trim()
                                : (prevReciter && prevReciter === prevName ? nextName : (project.reciter ?? ''));
                              if (nextName === prevName && nextReciter === prevReciter) {
                                return { success: true, project: { ...project } };
                              }

                              try {
                                const head = await remoteHeadOid(repo, token).catch(() => '');
                                const manifestDoc = await readManifestDocument(repo, token, head || undefined);
                                let manifest = manifestDoc.entries;
                                if (manifestDoc.raw === null) {
                                  const files = await listRepoFiles(repo, token, undefined, head || undefined);
                                  manifest = buildCloudProjectsFromFilePaths(files.map(file => file.path), repo);
                                }

                                const existingIndex = manifest.findIndex(entry => matchesCloudManifestEntry(entry, project, folder));
                                const base: CloudReciterProject = existingIndex >= 0 ? manifest[existingIndex] : { ...project };
                                const now = new Date().toISOString();
                                const updatedEntry: CloudReciterProject = {
                                  ...base,
                                  project_name: nextName,
                                  reciter: nextReciter,
                                  created_at: base.created_at ?? base.updated_at ?? now,
                                  updated_at: now,
                                };
                                if (updates.reciter !== undefined && base.reciter_english && base.reciter_english === prevReciter) {
                                  if (nextReciter.length > 0) updatedEntry.reciter_english = nextReciter;
                                  else delete updatedEntry.reciter_english;
                                }

                                if (existingIndex >= 0) manifest[existingIndex] = updatedEntry;
                                else manifest.push(updatedEntry);

                                await commitOperationsWithProgress(
                                  repo,
                                  token,
                                  [{
                                    operation: 'addOrUpdate',
                                    path: 'projects.json',
                                    content: new Blob([JSON.stringify(manifest, null, 2)], { type: 'application/json' }),
                                  }],
                                  `Rename ${project.project_name} to ${nextName} [Quran Recite Studio]`,
                                  head || undefined,
                                );

                                const active = getLinkedActiveCloudProject(project, folder);
                                if (active) {
                                  active.project_name = nextName;
                                  active.reciter = nextReciter;
                                  if (active.settings && (active.settings.reciter_name !== undefined || updates.reciter !== undefined)) {
                                    if (nextReciter) active.settings.reciter_name = nextReciter;
                                    else delete active.settings.reciter_name;
                                  }
                                  active.updated_at = now;
                                  projectStore.scheduleAutosave();
                                }

                                return { success: true, project: updatedEntry };
                              } catch (error) {
                                return {
                                  success: false,
                                  error: error instanceof Error ? error.message : String(error),
                                };
                              }
                            }
