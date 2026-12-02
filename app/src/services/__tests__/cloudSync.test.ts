import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import type { AlignerProject, SurahItem } from '../../types/aligner';
import type { CommitOperation } from '@huggingface/hub';

const { commitIter, listFiles, listCommits, createRepo } = vi.hoisted(() => ({
  commitIter: vi.fn(),
  listFiles: vi.fn(),
  listCommits: vi.fn(),
  createRepo: vi.fn(),
}));

vi.mock('@huggingface/hub', () => ({
  commitIter,
  listFiles,
  listCommits,
  createRepo,
}));

import { uploadProjectToHfDataset, setHfToken } from '../cloudDataset';
import { projectStore } from '../projectStore';
import { exportCanonicalJson } from '../exporters';

interface RepoFile {
  type: 'file' | 'directory';
  path: string;
  size: number;
  oid?: string;
}

const HEAD = 'head_commit_1';
const NEXT = 'commit_2';

function gitBlobOid(content: string): string {
  const bytes = Buffer.from(content, 'utf8');
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

function surah(number: number): SurahItem {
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
        words: [{ word: 'بِسْمِ', location: `${number}:1:1`, start: 0, end: 1 }],
      }],
    }],
  };
}

function project(numbers: number[]): AlignerProject {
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
      cloud_commit_oid: HEAD,
    },
    surahs: numbers.map(surah),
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

function stubFetch(manifestRaw: string | null): void {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/whoami-v2')) {
      return new Response(JSON.stringify({ name: 'tester' }), { status: 200 });
    }
    if (url.includes('/api/datasets/')) {
      return new Response('{}', { status: 200 });
    }
    if (url.includes('/resolve/main/projects.json')) {
      return manifestRaw === null
        ? new Response('not found', { status: 404 })
        : new Response(manifestRaw, { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }));
}

function setRemoteFiles(files: RepoFile[]): void {
  listFiles.mockReset().mockImplementation(() => (async function* () {
    for (const file of files) yield file;
  })());
}

beforeEach(() => {
  installStorage();
  setHfToken('hf_test_token');
  vi.spyOn(projectStore, 'scheduleAutosave').mockImplementation(() => {});
  commitIter.mockReset().mockImplementation(async function* () {
    return { commit: { oid: NEXT, url: '' }, hookOutput: '' };
  });
  listCommits.mockReset().mockImplementation(() => (async function* () {
    yield { oid: HEAD, title: 'head', message: '', authors: [], date: new Date() };
  })());
  createRepo.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('uploadProjectToHfDataset git-style diff', () => {
  it('uploads only changed timings, deletes removed surahs, and updates the manifest', async () => {
    const local = project([1, 2]);
    const hash1 = gitBlobOid(exportCanonicalJson(local.surahs[0], true));
    const manifest = [{
      id: 'Ahmed',
      project_id: 'p1',
      project_name: 'Ahmed',
      reciter: 'Ahmed',
      riwayah: 'Hafs',
      folder: 'reciters/Ahmed',
      audio_format: '',
      available_surahs: [1, 3],
      total_surahs: 2,
      description: 'Aligned with Quran Recite Studio.',
      updated_at: '2024-01-01T00:00:00.000Z',
    }];
    stubFetch(JSON.stringify(manifest, null, 2));
    setRemoteFiles([
      { type: 'file', path: 'reciters/Ahmed/json/001.json', size: 10, oid: hash1 },
      { type: 'file', path: 'reciters/Ahmed/json/003.json', size: 10, oid: 'stale' },
    ]);

    const result = await uploadProjectToHfDataset(local, {
      repo: 'owner/dataset',
      token: 'hf_test_token',
      projectId: 'p1',
      uploadAudio: false,
    });

    expect(result.success).toBe(true);
    expect(result.upToDate).toBeFalsy();
    expect(commitIter).toHaveBeenCalledTimes(1);

    const params = commitIter.mock.calls[0][0];
    const operations = params.operations as CommitOperation[];
    const written = operations
      .filter(op => op.operation === 'addOrUpdate')
      .map(op => op.path);
    const deleted = operations
      .filter(op => op.operation === 'delete')
      .map(op => op.path);

    expect(written).toContain('reciters/Ahmed/json/002.json');
    expect(written).toContain('projects.json');
    expect(written).not.toContain('reciters/Ahmed/json/001.json');
    expect(deleted).toEqual(['reciters/Ahmed/json/003.json']);
    expect(params.parentCommit).toBe(HEAD);

    expect(result.deletedFiles).toEqual(['reciters/Ahmed/json/003.json']);
    expect(local.settings.cloud_commit_oid).toBe(NEXT);
    expect(local.settings.cloud_synced_files?.['json/001.json']).toBe(hash1);
    expect(local.settings.cloud_remote_oids?.['json/002.json']).toBeTruthy();
  });

  it('creates no commit when every remote byte already matches', async () => {
    const local = project([1]);
    const hash1 = gitBlobOid(exportCanonicalJson(local.surahs[0], true));
    const manifest = [{
      id: 'Ahmed',
      project_id: 'p1',
      project_name: 'Ahmed',
      reciter: 'Ahmed',
      riwayah: 'Hafs',
      folder: 'reciters/Ahmed',
      audio_format: '',
      available_surahs: [1],
      total_surahs: 1,
      description: 'Aligned with Quran Recite Studio.',
      updated_at: '2024-01-01T00:00:00.000Z',
    }];
    stubFetch(JSON.stringify(manifest, null, 2));
    setRemoteFiles([
      { type: 'file', path: 'reciters/Ahmed/json/001.json', size: 10, oid: hash1 },
    ]);

    const result = await uploadProjectToHfDataset(local, {
      repo: 'owner/dataset',
      token: 'hf_test_token',
      projectId: 'p1',
      uploadAudio: false,
    });

    expect(result.success).toBe(true);
    expect(result.upToDate).toBe(true);
    expect(result.uploadedFiles).toEqual([]);
    expect(commitIter).not.toHaveBeenCalled();
  });
});
