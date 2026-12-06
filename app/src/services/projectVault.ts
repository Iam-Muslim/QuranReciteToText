/**
 * Browser project vault (IndexedDB).
 *
 * When the app runs as a plain web page (shared link on phone/desktop,
 * no Tauri), projects still need a home so a refresh or a revisit does
 * not lose imported recitation work. This vault stores:
 *
 *   - 'projects': full project JSON (timings + settings, sanitized
 *     exactly like the desktop autosave).
 *   - 'audio': per-surah audio Blobs keyed by "<file>::<surah>" — Blobs
 *     are stored natively, so no base64 bloat.
 *
 * Summaries mirror the Rust `list_projects` shape so ProjectsHub renders
 * the same cards in both environments.
 */
import type { AlignerProject, ProjectSummary, SurahItem } from '../types/aligner';

const DB_NAME = 'quran-studio-vault';
const DB_VERSION = 1;
const PROJECTS = 'projects';
const AUDIO = 'audio';
const KEY_SEP = '::';

let dbPromise: Promise<IDBDatabase> | null = null;
/** Surahs whose session audio is already mirrored into the vault. */
const audioPersisted = new Set<string>();

function available(): boolean {
  try {
    return typeof indexedDB !== 'undefined' && indexedDB !== null;
  } catch (error) {
    console.warn('IndexedDB availability check failed:', error);
    return false;
  }
}

function openDb(): Promise<IDBDatabase> {
  if (!available()) return Promise.reject(new Error('IndexedDB unavailable'));
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(PROJECTS)) db.createObjectStore(PROJECTS, { keyPath: 'file_name' });
      if (!db.objectStoreNames.contains(AUDIO)) db.createObjectStore(AUDIO, { keyPath: 'key' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      dbPromise = null;
      reject(req.error || new Error('IndexedDB open failed'));
    };
  });
  return dbPromise;
}

function tx(db: IDBDatabase, store: string, mode: IDBTransactionMode): IDBObjectStore {
  return db.transaction(store, mode).objectStore(store);
}

function asPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Stable vault key for a project — mirrors desktop `${name}.qproj`. */
export function safeProjectFileName(name: string): string {
  const stripped = String(name || '')
    .trim()
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .trim();
  const base = stripped.replace(/\.qproj$/i, '').trim();
  if (base.length === 0) throw new Error('Project name is required.');
  return `${base.slice(0, 80)}.qproj`;
}

function worstStatus(surahs: SurahItem[]): string {
  if (!surahs || surahs.length === 0) return 'needs_review';
  const set = new Set(surahs.map(s => s.status));
  if (set.has('unaligned')) return 'unaligned';
  if (set.has('needs_review')) return 'needs_review';
  if (set.has('aligned')) return 'aligned';
  return 'verified';
}

function buildSummary(project: AlignerProject, fileName: string, sizeBytes: number): ProjectSummary {
  const surahs = project.surahs ?? [];
  const rawName = typeof project.project_name === 'string' ? project.project_name.trim() : '';
  // A legacy/imported project may lack a name or riwayah; it must still be
  // listed and openable instead of breaking the whole vault listing.
  const projectName = rawName || String(fileName || '').replace(/\.qproj$/i, '');
  const riwayah = typeof project.settings?.riwayah === 'string' ? project.settings.riwayah : '';

  return {
    file_name: fileName,
    project_name: projectName,
    reciter: project.reciter ?? project.settings?.reciter_name ?? '',
    riwayah,
    status: (typeof project.status === 'string' && project.status.length > 0) ? project.status : worstStatus(surahs),
    surahs_count: surahs.length,
    surah_numbers: surahs.map(s => s.surah_number),
    primary_surah: surahs.length > 0
      ? {
          surah_number: surahs[0].surah_number,
          surah_name_arabic: surahs[0].surah_name_arabic,
          surah_name_english: surahs[0].surah_name_english,
        }
      : null,
    total_ayahs: surahs.reduce((n, s) => n + (s.ayahs?.length ?? 0), 0),
    total_duration: surahs.reduce(
      (n, s) => n + (typeof s.audio_duration_seconds === 'number' ? s.audio_duration_seconds : 0),
      0,
    ),
    created_at: project.created_at ?? new Date().toISOString(),
    updated_at: new Date().toISOString(),
    size_bytes: sizeBytes,
    cloud_origin: Boolean(project.settings?.cloud_origin),
    cloud_repo: project.settings?.cloud_repo ?? '',
  };
}

/** Stable audio key — the audio blob sits beside its project + surah. */
function audioKey(fileName: string, surahNumber: number): string {
  return `${fileName}${KEY_SEP}${surahNumber}`;
}

// ── Projects ──────────────────────────────────────────────────────────────────

export async function vaultSave(file_name: string, project: AlignerProject): Promise<void> {
  const db = await openDb();
  await asPromise(tx(db, PROJECTS, 'readwrite').put({ file_name, data: project }));
}

/**
 * Mirrors session audio (blob:/data: URLs) into the audio store so an
 * opened project keeps playing after a page reload. Same-size audio is
 * skipped — only the first appearance of each blob performs a write.
 */
export async function persistProjectAudio(file_name: string, surahs: SurahItem[]): Promise<void> {
  for (const s of surahs || []) {
    const url = typeof s.audio_url === 'string' ? s.audio_url : '';
    if (!/^(blob|data):/.test(url)) continue;
    const key = audioKey(file_name, s.surah_number);
    try {
      const blob = await (await fetch(url)).blob();
      if (!blob.size || blob.size > 512 * 1024 * 1024) continue;
      const sig = `${key}:${blob.size}`;
      if (audioPersisted.has(sig)) continue;
      const db = await openDb();
      await asPromise(tx(db, AUDIO, 'readwrite').put({ key, blob, name: s.audio_file ?? '', size: blob.size }));
      audioPersisted.add(sig);
    } catch (error) {
      console.warn('Could not persist audio for', key, error);
    }
  }
}

export async function vaultList(): Promise<ProjectSummary[]> {
  const db = await openDb();
  const rows = await asPromise<any[]>(tx(db, PROJECTS, 'readonly').getAll());
  const summaries: ProjectSummary[] = [];
  for (const row of rows) {
    if (!row?.data) continue;
    try {
      let size = 0;
      try {
        size = JSON.stringify(row.data).length;
      } catch (error) {
        console.warn('Could not measure project size:', error);
      }
      summaries.push(buildSummary(row.data, row.file_name, size));
    } catch (error) {
      console.warn(`Skipping unreadable vault project "${row.file_name}":`, error);
    }
  }
  // Sort by the project's creation/import date so the list order stays stable
  // instead of jumping every time a project is saved or opened.
  return summaries.sort((a, b) => {
    const ta = new Date(a.created_at || a.updated_at || 0).getTime() || 0;
    const tb = new Date(b.created_at || b.updated_at || 0).getTime() || 0;
    return tb - ta;
  });
}

export async function vaultLoad(file_name: string): Promise<{ project: AlignerProject; audio: Map<number, Blob> } | null> {
  const db = await openDb();
  const row = await asPromise<any>(tx(db, PROJECTS, 'readonly').get(file_name));
  if (!row || !row.data) return null;
  // Rehydrate per-surah audio blobs stored beside this project
  const audio = new Map<number, Blob>();
  try {
    const all = await asPromise<any[]>(tx(db, AUDIO, 'readonly').getAll());
    const prefix = `${file_name}${KEY_SEP}`;
    for (const r of all) {
      if (typeof r.key !== 'string' || !r.key.startsWith(prefix) || !r.blob) continue;
      const num = parseInt(r.key.slice(prefix.length), 10);
      if (num > 0) audio.set(num, r.blob);
    }
  } catch (error) {
      console.warn('Could not read vault audio:', error);
    }
  return { project: row.data as AlignerProject, audio };
}

export async function vaultDelete(file_name: string): Promise<void> {
  const db = await openDb();
  const prefix = `${file_name}${KEY_SEP}`;
  await asPromise(tx(db, PROJECTS, 'readwrite').delete(file_name));
  const all = await asPromise<any[]>(tx(db, AUDIO, 'readonly').getAllKeys());
  for (const k of all) {
    if (typeof k === 'string' && k.startsWith(prefix)) {
      await asPromise(tx(db, AUDIO, 'readwrite').delete(k));
    }
  }
}

/**
 * Picks a free vault key. A key is only taken when a DIFFERENT project
 * (different created_at) owns it, so an ongoing save keeps its own name while
 * unrelated projects with identical names never clobber each other.
 */
export async function uniqueVaultFileName(preferred: string, createdAt?: string): Promise<string> {
  const base = preferred.replace(/\.qproj$/i, '');
  let candidate = preferred;
  let n = 2;
  for (;;) {
    let existing: Awaited<ReturnType<typeof vaultLoad>> = null;
    try {
      existing = await vaultLoad(candidate);
    } catch (error) {
      console.warn('Could not read vault file name:', error);
      return candidate;
    }
    if (!existing || (createdAt && existing.project.created_at === createdAt)) return candidate;
    candidate = `${base} (${n++}).qproj`;
  }
}

export async function vaultDuplicate(file_name: string): Promise<string | null> {
  const db = await openDb();
  const row = await asPromise<any>(tx(db, PROJECTS, 'readonly').get(file_name));
  if (!row?.data) return null;
  const base = (row.file_name ?? file_name).replace(/\.qproj$/i, '');
  let target = `${base} Copy.qproj`;
  let n = 2;
  const existing = new Set(await asPromise<any[]>(tx(db, PROJECTS, 'readonly').getAllKeys()));
  while (existing.has(target)) target = `${base} Copy ${n++}.qproj`;
  const copy: AlignerProject = JSON.parse(JSON.stringify(row.data));
  copy.file_name = target;
  copy.project_name = target.replace(/\.qproj$/i, '');
  copy.updated_at = new Date().toISOString();
  await asPromise(tx(db, PROJECTS, 'readwrite').put({ file_name: target, data: copy }));
  return target;
}

/** Requests persistent storage from browser so mobile OS won't evict local projects. */
export async function ensurePersistentStorage(): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.storage && navigator.storage.persist) {
    try {
      const isPersisted = await navigator.storage.persisted();
      if (!isPersisted) {
        return await navigator.storage.persist();
      }
      return true;
    } catch (error) {
      console.warn('Persistent storage request failed:', error);
      return false;
    }
  }
  return false;
}

