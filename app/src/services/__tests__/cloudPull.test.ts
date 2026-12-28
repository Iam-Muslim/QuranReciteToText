import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import type { AlignerProject, SurahItem } from '../../types/aligner';

const { listFiles, listCommits } = vi.hoisted(() => ({
  listFiles: vi.fn(),
  listCommits: vi.fn(),
}));

vi.mock('@huggingface/hub', () => ({
  listFiles,
  listCommits,
}));

import { syncProjectFromHf } from '../cloudDataset';
import { projectStore } from '../projectStore';
import { MemoryIndexedDb } from './memoryIndexedDb';
import { exportCanonicalJson } from '../exporters';

interface RepoFile {
  type: 'file' | 'directory';
  path: string;
  size: number;
  oid?: string;
}

const OLD_HEAD = 'old_commit';
const NEW_HEAD = 'new_commit';

function gitBlobOid(content: string): string {
  const bytes = Buffer.from(content, 'utf8');
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

function surah(number: number, word = 'word'): SurahItem {
  return {
    surah_number: number,
    surah_name_arabic: 'الفاتحة',
    surah_name_english: 'Al-Faatiha',
    status: 'verified',
    ayahs: [{
      ayah: 1,
      start: 0,
      end: 1,
      segments: [{
        segment: 1,
        start: 0,
        end: 1,
        words: [{ word, location: `${number}:1:1`, start: 0, end: 1 }],
      }],
    }],
  };
}

function project(surahs: SurahItem[]): AlignerProject {
  return {
    id: 'p1',
    project_name: 'Ahmed',
    reciter: 'Ahmed',
    app_version: '2.0.0',
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-01-01T00:00:00.000Z',
    settings: {
      snapping_tolerance_ms: 25,
      auto_save_interval_s: 30,
      riwayah: 'Hafs',
      cloud_origin: true,
      cloud_repo: 'owner/dataset',
      cloud_folder: 'reciters/Ahmed',
      cloud_project_id: 'p1',
      cloud_commit_oid: OLD_HEAD,
    },
    surahs,
  };
}

function installStorage(): void {
  const store = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, String(value)),
    removeItem: (key: string) => store.delete(key),
    clear: () => store.clear(),
  });
}

function setRemote(files: RepoFile[], head = NEW_HEAD): void {
  listFiles.mockReset().mockImplementation(() => (async function* () {
    for (const file of files) yield file;
  })());
  listCommits.mockReset().mockImplementation(() => (async function* () {
    yield { oid: head, title: head, message: '', authors: [], date: new Date() };
  })());
}

function stubJsonFetch(documents: Record<number, SurahItem>): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const match = /\/json\/(\d{1,3})\.json(?:\?|$)/.exec(url);
    if (!match) return new Response('not found', { status: 404 });
    const document = documents[Number(match[1])];
    if (!document) return new Response('not found', { status: 404 });
    return new Response(exportCanonicalJson(document, true), { status: 200 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

beforeEach(() => {
  installStorage();
  vi.spyOn(projectStore, 'scheduleAutosave').mockImplementation(() => {});
  vi.spyOn(projectStore, 'saveActiveProject').mockResolvedValue(true);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('syncProjectFromHf (pull)', () => {
  it('is a one-request no-op when the remote HEAD matches the last sync', async () => {
    const local = project([surah(1)]);
    setRemote([], OLD_HEAD);
    const fetchMock = stubJsonFetch({});

    const result = await syncProjectFromHf(local);

    expect(result).toEqual({ success: true, upToDate: true, commitOid: OLD_HEAD });
    expect(listFiles).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('downloads only the timing file whose remote content changed', async () => {
    const local = project([surah(1), surah(2, 'old')]);
    const hash1 = gitBlobOid(exportCanonicalJson(local.surahs[0], true));
    const hash2 = gitBlobOid(exportCanonicalJson(local.surahs[1], true));
    local.settings.cloud_synced_files = {
      'json/001.json': hash1,
      'json/002.json': hash2,
    };
    local.settings.cloud_remote_oids = {
      'json/001.json': hash1,
      'json/002.json': hash2,
    };
    const remoteSurah2 = surah(2, 'new');
    const remoteHash2 = gitBlobOid(exportCanonicalJson(remoteSurah2, true));
    setRemote([
      { type: 'file', path: 'reciters/Ahmed/json/001.json', size: 10, oid: hash1 },
      { type: 'file', path: 'reciters/Ahmed/json/002.json', size: 10, oid: remoteHash2 },
    ]);
    const fetchMock = stubJsonFetch({ 2: remoteSurah2 });

    const result = await syncProjectFromHf(local);

    expect(result.success).toBe(true);
    expect(result.downloaded).toBe(1);
    expect(result.updated).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain('/json/002.json');
    expect(local.surahs[0].ayahs[0].segments[0].words[0].word).toBe('word');
    expect(local.surahs[1].ayahs[0].segments[0].words[0].word).toBe('new');
    expect(local.settings.cloud_commit_oid).toBe(NEW_HEAD);
    expect(local.settings.cloud_remote_oids?.['json/002.json']).toBe(remoteHash2);
  });

  it('asks once before discarding local edits', async () => {
    const local = project([surah(1, 'edited')]);
    local.settings.cloud_synced_files = {
      'json/001.json': gitBlobOid(exportCanonicalJson(surah(1, 'original'), true)),
    };
    local.settings.cloud_remote_oids = {
      'json/001.json': gitBlobOid(exportCanonicalJson(surah(1, 'original'), true)),
    };
    const remoteSurah = surah(1, 'remote');
    setRemote([
      {
        type: 'file',
        path: 'reciters/Ahmed/json/001.json',
        size: 10,
        oid: gitBlobOid(exportCanonicalJson(remoteSurah, true)),
      },
    ]);
    const fetchMock = stubJsonFetch({ 1: remoteSurah });

    const result = await syncProjectFromHf(local);

    expect(result.needsDecision).toBe(true);
    expect(result.localChanges).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(local.surahs[0].ayahs[0].segments[0].words[0].word).toBe('edited');
  });

  it('keeps the local audio in the copy made before pulling', async () => {
    const db = new MemoryIndexedDb();
    vi.stubGlobal('indexedDB', db);
    vi.stubGlobal('IDBKeyRange', MemoryIndexedDb.KeyRange);
    const local = project([surah(1, 'edited'), surah(2)]);
    local.surahs[1].audio_url = 'https://my.server/2.mp3';
    const hash1 = gitBlobOid(exportCanonicalJson(surah(1, 'original'), true));
    const hash2 = gitBlobOid(exportCanonicalJson(local.surahs[1], true));
    local.settings.cloud_synced_files = { 'json/001.json': hash1, 'json/002.json': hash2 };
    local.settings.cloud_remote_oids = { 'json/001.json': hash1, 'json/002.json': hash2 };
    setRemote([
      { type: 'file', path: 'reciters/Ahmed/json/001.json', size: 10, oid: 'moved' },
      { type: 'file', path: 'reciters/Ahmed/json/002.json', size: 10, oid: hash2 },
      { type: 'file', path: 'reciters/Ahmed/audio/002.mp3', size: 10, oid: 'a2' },
    ]);
    stubJsonFetch({ 1: surah(1, 'remote') });

    const result = await syncProjectFromHf(local, { strategy: 'keep-local-copy' });

    expect(result.success).toBe(true);
    const copy = db.rows('projects').get(result.copyFile!).data as AlignerProject;
    expect(copy.surahs[0].ayahs[0].segments[0].words[0].word).toBe('edited');
    expect(copy.surahs[1].audio_url).toBe('https://my.server/2.mp3');
    expect(local.surahs[1].audio_url).toContain('huggingface.co');
  });

  it('changes nothing when another project was opened during the pull', async () => {
    const local = project([surah(1, 'original')]);
    local.file_name = 'A.qproj';
    const hash = gitBlobOid(exportCanonicalJson(local.surahs[0], true));
    local.settings.cloud_synced_files = { 'json/001.json': hash };
    local.settings.cloud_remote_oids = { 'json/001.json': hash };
    setRemote([{ type: 'file', path: 'reciters/Ahmed/json/001.json', size: 10, oid: 'moved' }]);
    const other = surah(1, 'other project');
    vi.stubGlobal('fetch', vi.fn(async () => {
      Object.assign(local, { id: 'p2', file_name: 'B.qproj', surahs: [other] });
      return new Response(exportCanonicalJson(surah(1, 'remote'), true), { status: 200 });
    }));

    const result = await syncProjectFromHf(local);

    expect(result.success).toBe(false);
    expect(local.surahs[0].ayahs[0].segments[0].words[0].word).toBe('other project');
  });

  it('replaces local edits with the remote version when discarding', async () => {
    const local = project([surah(1, 'edited')]);
    local.settings.cloud_synced_files = {
      'json/001.json': gitBlobOid(exportCanonicalJson(surah(1, 'original'), true)),
    };
    local.settings.cloud_remote_oids = {
      'json/001.json': gitBlobOid(exportCanonicalJson(surah(1, 'original'), true)),
    };
    const remoteSurah = surah(1, 'remote');
    setRemote([
      {
        type: 'file',
        path: 'reciters/Ahmed/json/001.json',
        size: 10,
        oid: gitBlobOid(exportCanonicalJson(remoteSurah, true)),
      },
    ]);
    stubJsonFetch({ 1: remoteSurah });

    const result = await syncProjectFromHf(local, { strategy: 'discard' });

    expect(result.success).toBe(true);
    expect(result.downloaded).toBe(1);
    expect(local.surahs[0].ayahs[0].segments[0].words[0].word).toBe('remote');
    expect(local.settings.cloud_commit_oid).toBe(NEW_HEAD);
  });

  it('fast-forwards commit oid without prompting when only another project moved HEAD', async () => {
    const local = project([surah(1, 'local-unsynced-edit')]);
    const origHash = gitBlobOid(exportCanonicalJson(surah(1, 'original'), true));
    local.settings.cloud_synced_files = { 'json/001.json': origHash };
    local.settings.cloud_remote_oids = { 'json/001.json': origHash };
    setRemote([
      { type: 'file', path: 'reciters/Ahmed/json/001.json', size: 10, oid: origHash },
    ]);
    const fetchMock = stubJsonFetch({});

    const result = await syncProjectFromHf(local);

    expect(result).toEqual({ success: true, upToDate: true, commitOid: NEW_HEAD });
    expect(result.needsDecision).toBeFalsy();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(local.settings.cloud_commit_oid).toBe(NEW_HEAD);
    expect(local.surahs[0].ayahs[0].segments[0].words[0].word).toBe('local-unsynced-edit');
  });

  it('treats locally deleting a previously synced surah as a local edit before pulling', async () => {
    const local = project([surah(1, 'original')]);
    const hash1 = gitBlobOid(exportCanonicalJson(surah(1, 'original'), true));
    const hash2 = gitBlobOid(exportCanonicalJson(surah(2, 'original'), true));
    local.settings.cloud_synced_files = { 'json/001.json': hash1, 'json/002.json': hash2 };
    local.settings.cloud_remote_oids = { 'json/001.json': hash1, 'json/002.json': hash2 };
    setRemote([
      { type: 'file', path: 'reciters/Ahmed/json/001.json', size: 10, oid: hash1 },
      { type: 'file', path: 'reciters/Ahmed/json/002.json', size: 10, oid: 'remote_updated_2' },
    ]);

    const result = await syncProjectFromHf(local);

    expect(result.needsDecision).toBe(true);
    expect(result.localChanges).toBe(true);
  });
});
