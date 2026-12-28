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

/** Larger recordings are not copied into the browser vault. */
const MAX_AUDIO_BYTES = 512 * 1024 * 1024;

let dbPromise: Promise<IDBDatabase> | null = null;
/**
 * Session audio already mirrored into the vault: audio key → source signature.
 * Without it every autosave would read each recitation back into memory just to
 * find out that nothing changed.
 */
const handledAudio = new Map<string, string>();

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
    req.onsuccess = () => {
      const db = req.result;
      // The browser may close the connection (storage cleared, newer version in
      // another tab). Reopen on next use instead of failing until a reload.
      db.onclose = () => { dbPromise = null; };
      db.onversionchange = () => {
        dbPromise = null;
        db.close();
      };
      resolve(db);
    };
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

/**
 * Runs writes in one transaction and resolves only when the browser has
 * committed them. A full disk is reported at commit time, after each single
 * request already looked successful.
 */
function writeTx(db: IDBDatabase, stores: string[], write: (transaction: IDBTransaction) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(stores, 'readwrite');
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error('Browser storage write failed'));
    write(transaction);
  });
}

/** Every audio key of one project, so its audio is found without reading all projects. */
function audioRange(fileName: string): IDBKeyRange {
  const prefix = `${fileName}${KEY_SEP}`;
  return IDBKeyRange.bound(prefix, `${prefix}\uffff`);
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
    updated_at: project.updated_at ?? project.created_at ?? new Date().toISOString(),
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
  await writeTx(db, [PROJECTS], t => { t.objectStore(PROJECTS).put({ file_name, data: project }); });
}

/** blob: URLs are unique; a data: URL holds the whole audio, so only a fingerprint is kept. */
function audioSignature(url: string): string {
  return url.startsWith('data:') ? `data:${url.length}:${url.slice(-64)}` : url;
}

/** Records that `url` is the audio already stored for this surah. */
export function rememberStoredAudio(fileName: string, surahNumber: number, url: string): void {
  handledAudio.set(audioKey(fileName, surahNumber), audioSignature(url));
}

/**
 * Mirrors session audio (blob:/data: URLs) into the audio store so an
 * opened project keeps playing after a page reload. Audio that is already
 * stored is skipped; replacing a recitation stores the new one.
 */
export async function persistProjectAudio(file_name: string, surahs: SurahItem[]): Promise<void> {
  for (const s of surahs || []) {
    const url = typeof s.audio_url === 'string' ? s.audio_url : '';
    if (!/^(blob|data):/.test(url)) continue;
    const key = audioKey(file_name, s.surah_number);
    if (handledAudio.get(key) === audioSignature(url)) continue;
    try {
      const blob = await (await fetch(url)).blob();
      if (!blob.size) continue;
      if (blob.size > MAX_AUDIO_BYTES) {
        console.warn(`Audio for ${key} is too large to keep in the browser.`);
      } else {
        const db = await openDb();
        const row = { key, blob, name: s.audio_file ?? '', size: blob.size };
        await writeTx(db, [AUDIO], t => { t.objectStore(AUDIO).put(row); });
      }
      rememberStoredAudio(file_name, s.surah_number, url);
    } catch (error) {
      console.warn('Could not persist audio for', key, error);
    }
  }
}

function summarizeRow(row: any): ProjectSummary | null {
  if (!row?.data) return null;
  try {
    let size = 0;
    try {
      size = JSON.stringify(row.data).length;
    } catch (error) {
      console.warn('Could not measure project size:', error);
    }
    return buildSummary(row.data, row.file_name, size);
  } catch (error) {
    console.warn(`Skipping unreadable vault project "${row.file_name}":`, error);
    return null;
  }
}

export async function vaultList(): Promise<ProjectSummary[]> {
  const db = await openDb();
  // One project at a time: a full recitation is many megabytes, and holding
  // all of them at once can crash the tab on a phone.
  const summaries = await new Promise<ProjectSummary[]>((resolve, reject) => {
    const found: ProjectSummary[] = [];
    const request = tx(db, PROJECTS, 'readonly').openCursor();
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        resolve(found);
        return;
      }
      const summary = summarizeRow(cursor.value);
      if (summary) found.push(summary);
      cursor.continue();
    };
  });
  // Sort by the project's creation/import date so the list order stays stable
  // instead of jumping every time a project is saved or opened.
  return summaries.sort((a, b) => {
    const ta = new Date(a.created_at || a.updated_at || 0).getTime() || 0;
    const tb = new Date(b.created_at || b.updated_at || 0).getTime() || 0;
    return tb - ta;
  });
}

async function readProject(file_name: string): Promise<AlignerProject | null> {
  const db = await openDb();
  const row = await asPromise<any>(tx(db, PROJECTS, 'readonly').get(file_name));
  return row?.data ?? null;
}

export async function vaultLoad(file_name: string): Promise<{ project: AlignerProject; audio: Map<number, Blob> } | null> {
  const project = await readProject(file_name);
  if (!project) return null;
  // Rehydrate per-surah audio blobs stored beside this project
  const audio = new Map<number, Blob>();
  try {
    const db = await openDb();
    const rows = await asPromise<any[]>(tx(db, AUDIO, 'readonly').getAll(audioRange(file_name)));
    const prefix = `${file_name}${KEY_SEP}`;
    for (const r of rows) {
      if (!r.blob) continue;
      const num = parseInt(r.key.slice(prefix.length), 10);
      if (num > 0) audio.set(num, r.blob);
    }
  } catch (error) {
    console.warn('Could not read vault audio:', error);
  }
  return { project, audio };
}

export async function vaultDelete(file_name: string): Promise<void> {
  const db = await openDb();
  await writeTx(db, [PROJECTS, AUDIO], t => {
    t.objectStore(PROJECTS).delete(file_name);
    t.objectStore(AUDIO).delete(audioRange(file_name));
  });
  // A later project with this name must store its own audio again.
  const prefix = `${file_name}${KEY_SEP}`;
  for (const key of [...handledAudio.keys()]) {
    if (key.startsWith(prefix)) handledAudio.delete(key);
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
    let existing: AlignerProject | null = null;
    try {
      existing = await readProject(candidate);
    } catch (error) {
      console.warn('Could not read vault file name:', error);
      return candidate;
    }
    if (!existing || (createdAt && existing.created_at === createdAt)) return candidate;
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
  // The recitations belong to the copy too, or it would open without sound.
  const audioRows = await asPromise<any[]>(tx(db, AUDIO, 'readonly').getAll(audioRange(file_name)));
  const prefix = `${file_name}${KEY_SEP}`;
  await writeTx(db, [PROJECTS, AUDIO], t => {
    t.objectStore(PROJECTS).put({ file_name: target, data: copy });
    for (const audioRow of audioRows) {
      t.objectStore(AUDIO).put({ ...audioRow, key: `${target}${KEY_SEP}${audioRow.key.slice(prefix.length)}` });
    }
  });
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

