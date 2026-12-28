/** The project list of a dataset: projects.json, or the folders when it has none. */
import type { CloudReciterProject, SurahStatus } from '../../types/aligner';
import { isRecord } from '../jsonGuards';
import { AUDIO_EXTENSION_PATTERN } from './audioFiles';
import { authHint, fetchWithRetry, isAbortError, listRepoFiles } from './hubRequests';
import { labelFromFolder, stripFolderSlashes } from './paths';
import { getHfHeaders, getHfRepo, normalizeHfRepoInput } from './settings';
import { optionalString, parseStatus, parseSurahList } from './values';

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

  const entry: CloudReciterProject = {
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
  manifestRecords.set(entry, value);
  return entry;
}

function manifestListKey(data: Record<string, unknown>): string | undefined {
  return ['projects', 'reciters', 'entries'].find(key => Array.isArray(data[key]));
}

function extractManifestEntries(data: unknown): unknown[] {
  if (Array.isArray(data)) return data;
  const key = isRecord(data) ? manifestListKey(data) : undefined;
  if (key) return (data as Record<string, unknown[]>)[key];
  throw new Error('projects.json must contain an array of projects.');
}

export interface ManifestDocument {
  entries: CloudReciterProject[];
  raw: string | null;
  /** Set when projects.json is an object around the list instead of a plain list. */
  wrapper?: Record<string, unknown>;
}

/** Fields this app reads and writes itself; every other field belongs to another tool. */
const MANIFEST_FIELDS = new Set([
  'id', 'project_id', 'last_commit', 'project_name', 'reciter', 'reciter_english', 'riwayah', 'status',
  'folder', 'audio_format', 'available_surahs', 'total_surahs', 'description', 'created_at', 'updated_at',
]);

/** The record each entry was read from, so that a rewrite loses nothing. */
const manifestRecords = new WeakMap<CloudReciterProject, Record<string, unknown>>();

/** Entry that replaces `base` in projects.json, with the fields of `base` this app does not know. */
export function replaceManifestEntry(base: CloudReciterProject | undefined, entry: CloudReciterProject): CloudReciterProject {
  const foreign = Object.entries((base && manifestRecords.get(base)) ?? {})
    .filter(([key]) => !MANIFEST_FIELDS.has(key));
  manifestRecords.set(entry, { ...entry, ...Object.fromEntries(foreign) });
  return entry;
}

/**
 * projects.json is shared by every project of the dataset: entries that did not
 * change are written back exactly as they were read.
 */
export function serializeManifest(document: ManifestDocument, entries: CloudReciterProject[]): string {
  const records = entries.map(entry => manifestRecords.get(entry) ?? entry);
  const key = document.wrapper ? manifestListKey(document.wrapper) : undefined;
  return JSON.stringify(key ? { ...document.wrapper, [key]: records } : records, null, 2);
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

export async function discoverOccupiedFolders(repo: string, token: string, revision?: string, abortSignal?: AbortSignal): Promise<Set<string>> {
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

export async function readManifestDocument(
  repo: string,
  token: string,
  revision?: string,
  abortSignal?: AbortSignal,
): Promise<ManifestDocument> {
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
    ...(isRecord(data) ? { wrapper: data } : {}),
  };
}
