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
  lfs?: { oid: string; size: number; pointerSize: number };
}

const HEAD = 'head_commit_1';
const NEXT = 'commit_2';

function gitBlobOid(content: string): string {
  const bytes = Buffer.from(content, 'utf8');
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

function sha256(content: string): string {
  return createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex');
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
    if (/\/resolve\/[^/]+\/projects\.json/.test(url)) {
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

/** A folder that has never been published: the Hub tree API answers 404. */
function setMissingFolder(): void {
  listFiles.mockReset().mockImplementation(() => (async function* () {
    const error = new Error('Api error with status 404');
    (error as Error & { statusCode?: number }).statusCode = 404;
    throw error;
  })());
}

beforeEach(() => {
  installStorage();
  setHfToken('hf_test_token');
  vi.spyOn(projectStore, 'scheduleAutosave').mockImplementation(() => {});
  vi.spyOn(projectStore, 'saveActiveProject').mockResolvedValue(true);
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

  it('publishes into a brand-new folder instead of failing with a 404', async () => {
    const local = project([1]);
    stubFetch(null);
    setMissingFolder();

    const result = await uploadProjectToHfDataset(local, {
      repo: 'owner/dataset',
      token: 'hf_test_token',
      projectId: 'p1',
      uploadAudio: false,
    });

    expect(result.success).toBe(true);
    expect(result.conflict).toBeFalsy();
    expect(result.collision).toBeFalsy();
    expect(commitIter).toHaveBeenCalledTimes(1);
    const params = commitIter.mock.calls[0][0];
    expect(params.parentCommit).toBe(HEAD);
    const written = (params.operations as CommitOperation[])
      .filter(op => op.operation === 'addOrUpdate')
      .map(op => op.path);
    expect(written).toContain('reciters/Ahmed/json/001.json');
    expect(written).toContain('projects.json');
  });

  it('refuses to overwrite an existing project that has the same name', async () => {
    const local = project([1]);
    const manifest = [{
      id: 'Ahmed-legacy',
      project_id: 'another-project',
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

    const result = await uploadProjectToHfDataset(local, {
      repo: 'owner/dataset',
      token: 'hf_test_token',
      projectId: 'p1',
      uploadAudio: false,
    });

    expect(result.success).toBe(false);
    expect(result.collision).toBe(true);
    expect(result.suggestedFolder).toBe('reciters/Ahmed_2');
    expect(commitIter).not.toHaveBeenCalled();
  });

  it('blocks a push that would overwrite a timing edited on the dataset', async () => {
    const local = project([1]);
    const localHash = gitBlobOid(exportCanonicalJson(local.surahs[0], true));
    local.settings.cloud_remote_oids = { 'json/001.json': 'oid-at-last-sync' };
    local.settings.cloud_synced_files = { 'json/001.json': localHash };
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
      { type: 'file', path: 'reciters/Ahmed/json/001.json', size: 10, oid: 'oid-edited-remotely' },
    ]);

    const result = await uploadProjectToHfDataset(local, {
      repo: 'owner/dataset',
      token: 'hf_test_token',
      projectId: 'p1',
      uploadAudio: false,
    });

    expect(result.success).toBe(false);
    expect(result.conflict).toBe(true);
    expect(result.error).toMatch(/changed on the dataset/i);
    expect(commitIter).not.toHaveBeenCalled();
  });

  it('commits on top of the latest HEAD when only another project changed', async () => {
    const local = project([1, 2]);
    const hash1 = gitBlobOid(exportCanonicalJson(local.surahs[0], true));
    local.settings.cloud_commit_oid = 'stale-local-head';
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
    listCommits.mockReset().mockImplementation(() => (async function* () {
      yield { oid: NEXT, title: 'other project', message: '', authors: [], date: new Date() };
    })());

    const result = await uploadProjectToHfDataset(local, {
      repo: 'owner/dataset',
      token: 'hf_test_token',
      projectId: 'p1',
      uploadAudio: false,
    });

    expect(result.success).toBe(true);
    expect(commitIter).toHaveBeenCalledTimes(1);
    expect(commitIter.mock.calls[0][0].parentCommit).toBe(NEXT);
    expect(commitIter.mock.calls[0][0].useXet).toBe(false);
    expect(typeof commitIter.mock.calls[0][0].fetch).toBe('function');
    expect(local.settings.cloud_commit_oid).toBe(NEXT);
  });

  it('uploads a colliding new local project into the suggested new folder without overwriting', async () => {
    const local = project([1]);
    local.id = 'local-new-id';
    local.settings.cloud_origin = false;
    delete local.settings.cloud_folder;
    delete local.settings.cloud_project_id;
    delete local.settings.cloud_commit_oid;

    const manifest = [{
      id: 'Ahmed',
      project_id: 'another-project',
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

    const first = await uploadProjectToHfDataset(local, {
      repo: 'owner/dataset',
      token: 'hf_test_token',
      projectId: 'local-new-id',
      uploadAudio: false,
    });
    expect(first.success).toBe(false);
    expect(first.collision).toBe(true);
    expect(first.suggestedFolder).toBe('reciters/Ahmed_2');

    setMissingFolder();
    const second = await uploadProjectToHfDataset(local, {
      repo: 'owner/dataset',
      token: 'hf_test_token',
      projectId: 'local-new-id',
      targetFolder: first.suggestedFolder,
      uploadAudio: false,
    });
    expect(second.success).toBe(true);
    expect(second.collision).toBeFalsy();
    expect(second.folder).toBe('reciters/Ahmed_2');
    expect(commitIter).toHaveBeenCalledTimes(1);
    const written = (commitIter.mock.calls[0][0].operations as CommitOperation[])
      .filter(op => op.operation === 'addOrUpdate')
      .map(op => op.path);
    expect(written).toContain('reciters/Ahmed_2/json/001.json');
    expect(written).toContain('projects.json');
  });

  it('blocks push when Hugging Face added new surahs since the last fetch', async () => {
    const local = project([1]);
    const hash1 = gitBlobOid(exportCanonicalJson(local.surahs[0], true));
    local.settings.cloud_remote_oids = { 'json/001.json': hash1 };
    local.settings.cloud_synced_files = { 'json/001.json': hash1 };
    const manifest = [{
      id: 'Ahmed',
      project_id: 'p1',
      project_name: 'Ahmed',
      reciter: 'Ahmed',
      riwayah: 'Hafs',
      folder: 'reciters/Ahmed',
      audio_format: '',
      available_surahs: [1, 2],
      total_surahs: 2,
      description: 'Aligned with Quran Recite Studio.',
      updated_at: '2024-01-01T00:00:00.000Z',
    }];
    stubFetch(JSON.stringify(manifest, null, 2));
    setRemoteFiles([
      { type: 'file', path: 'reciters/Ahmed/json/001.json', size: 10, oid: hash1 },
      { type: 'file', path: 'reciters/Ahmed/json/002.json', size: 10, oid: 'remote-added-002' },
    ]);

    const result = await uploadProjectToHfDataset(local, {
      repo: 'owner/dataset',
      token: 'hf_test_token',
      projectId: 'p1',
      uploadAudio: false,
    });

    expect(result.success).toBe(false);
    expect(result.conflict).toBe(true);
    expect(result.error).toMatch(/newer version/i);
    expect(commitIter).not.toHaveBeenCalled();
  });

  it('does not trigger a false newer-version alarm after publishing a new project stored via LFS', async () => {
    const local = project([1]);
    local.id = 'brand-new-id';
    local.settings.cloud_origin = false;
    delete local.settings.cloud_folder;
    delete local.settings.cloud_project_id;
    delete local.settings.cloud_commit_oid;

    const json1 = exportCanonicalJson(local.surahs[0], true);
    const lfsDigest1 = sha256(json1);
    const lfsPointerOid1 = 'lfs_pointer_git_oid_v1';

    stubFetch(null);
    let committed = false;
    listFiles.mockReset().mockImplementation(() => (async function* () {
      if (!committed) {
        const error = new Error('Api error with status 404');
        (error as Error & { statusCode?: number }).statusCode = 404;
        throw error;
      }
      yield {
        type: 'file',
        path: 'reciters/Ahmed/json/001.json',
        size: json1.length,
        oid: lfsPointerOid1,
        lfs: { oid: lfsDigest1, size: json1.length, pointerSize: 130 },
      };
    })());
    commitIter.mockReset().mockImplementation(async function* () {
      committed = true;
      return { commit: { oid: NEXT, url: '' }, hookOutput: '' };
    });

    const first = await uploadProjectToHfDataset(local, {
      repo: 'owner/dataset',
      token: 'hf_test_token',
      projectId: 'brand-new-id',
      uploadAudio: false,
    });

    expect(first.success).toBe(true);
    expect(projectStore.saveActiveProject).toHaveBeenCalled();
    expect(local.settings.cloud_remote_oids?.['json/001.json']).toBe(lfsPointerOid1);

    // Next sync: repo HEAD moved due to another project, and local surah 1 is edited.
    const manifestAfter = [{
      id: 'Ahmed',
      project_id: 'brand-new-id',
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
    stubFetch(JSON.stringify(manifestAfter, null, 2));
    listCommits.mockReset().mockImplementation(() => (async function* () {
      yield { oid: NEXT, title: 'sync', message: '', authors: [], date: new Date() };
    })());

    // Without local edits: 0 files uploaded, no conflict.
    const noChange = await uploadProjectToHfDataset(local, {
      repo: 'owner/dataset',
      token: 'hf_test_token',
      projectId: 'brand-new-id',
      uploadAudio: false,
    });
    expect(noChange.success).toBe(true);
    expect(noChange.conflict).toBeFalsy();
    expect(noChange.upToDate).toBe(true);

    // With local edit: pushes cleanly with no false "newer version" block.
    local.surahs[0].ayahs[0].segments[0].words[0].word = 'الْحَمْدُ';
    const second = await uploadProjectToHfDataset(local, {
      repo: 'owner/dataset',
      token: 'hf_test_token',
      projectId: 'brand-new-id',
      uploadAudio: false,
    });
    expect(second.success).toBe(true);
    expect(second.conflict).toBeFalsy();
    expect(second.uploadedFiles).toContain('reciters/Ahmed/json/001.json');
  });

  it('does not treat a remote entry missing oid as deleted or newer when locally edited', async () => {
    const local = project([1]);
    const originalHash = gitBlobOid(exportCanonicalJson(local.surahs[0], true));
    local.settings.cloud_remote_oids = { 'json/001.json': originalHash };
    local.settings.cloud_synced_files = { 'json/001.json': originalHash };
    local.surahs[0].ayahs[0].segments[0].words[0].word = 'edited';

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
      { type: 'file', path: 'reciters/Ahmed/json/001.json', size: 10 },
    ]);

    const result = await uploadProjectToHfDataset(local, {
      repo: 'owner/dataset',
      token: 'hf_test_token',
      projectId: 'p1',
      uploadAudio: false,
    });

    expect(result.success).toBe(true);
    expect(result.conflict).toBeFalsy();
    expect(commitIter).toHaveBeenCalledTimes(1);
  });

  it('blocks push when Hugging Face deleted a synced surah even without local edits', async () => {
    const local = project([1, 2]);
    const hash1 = gitBlobOid(exportCanonicalJson(local.surahs[0], true));
    const hash2 = gitBlobOid(exportCanonicalJson(local.surahs[1], true));
    local.settings.cloud_remote_oids = { 'json/001.json': hash1, 'json/002.json': hash2 };
    local.settings.cloud_synced_files = { 'json/001.json': hash1, 'json/002.json': hash2 };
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

    expect(result.success).toBe(false);
    expect(result.conflict).toBe(true);
    expect(commitIter).not.toHaveBeenCalled();
  });

  it('skips untouched surahs and externally formatted manifests on incremental sync', async () => {
    const local = project([1, 2]);
    const origHash1 = gitBlobOid(exportCanonicalJson(local.surahs[0], true));
    const externalOid1 = 'external_non_canonical_blob_oid';
    const hash2 = gitBlobOid(exportCanonicalJson(local.surahs[1], true));
    local.settings.cloud_remote_oids = { 'json/001.json': externalOid1, 'json/002.json': hash2 };
    local.settings.cloud_synced_files = { 'json/001.json': origHash1, 'json/002.json': hash2 };

    // External key order in projects.json should not trigger an empty commit when nothing changed.
    const externalManifestRaw = JSON.stringify([{
      folder: 'reciters/Ahmed',
      project_id: 'p1',
      id: 'Ahmed',
      project_name: 'Ahmed',
      reciter: 'Ahmed',
      riwayah: 'Hafs',
      audio_format: '',
      available_surahs: [1, 2],
      total_surahs: 2,
      description: 'Aligned with Quran Recite Studio.',
      updated_at: '2024-01-01T00:00:00.000Z',
    }]);
    stubFetch(externalManifestRaw);
    setRemoteFiles([
      { type: 'file', path: 'reciters/Ahmed/json/001.json', size: 10, oid: externalOid1 },
      { type: 'file', path: 'reciters/Ahmed/json/002.json', size: 10, oid: hash2 },
    ]);

    const upToDate = await uploadProjectToHfDataset(local, {
      repo: 'owner/dataset',
      token: 'hf_test_token',
      projectId: 'p1',
      uploadAudio: false,
    });
    expect(upToDate.success).toBe(true);
    expect(upToDate.upToDate).toBe(true);
    expect(commitIter).not.toHaveBeenCalled();

    // Edit only surah 2: externally formatted surah 1 stays skipped!
    local.surahs[1].ayahs[0].segments[0].words[0].word = 'الرَّحِيمِ';
    const pushed = await uploadProjectToHfDataset(local, {
      repo: 'owner/dataset',
      token: 'hf_test_token',
      projectId: 'p1',
      uploadAudio: false,
    });
    expect(pushed.success).toBe(true);
    expect(pushed.uploadedFiles).toEqual(['reciters/Ahmed/json/002.json', 'projects.json']);
    expect(pushed.skippedFiles).toContain('reciters/Ahmed/json/001.json');
  });

  it('reuses already-published remote audio when a local audio blob URL is no longer readable', async () => {
    const local = project([1]);
    local.surahs[0].audio_url = 'blob:http://localhost/expired-session-url';
    local.surahs[0].ayahs[0].segments[0].words[0].word = 'edited';
    stubFetch(null);
    setRemoteFiles([
      { type: 'file', path: 'reciters/Ahmed/json/001.json', size: 10, oid: 'old' },
      { type: 'file', path: 'reciters/Ahmed/audio/001.mp3', size: 4096 },
    ]);

    const result = await uploadProjectToHfDataset(local, {
      repo: 'owner/dataset',
      token: 'hf_test_token',
      projectId: 'p1',
      uploadAudio: true,
    });

    expect(result.success).toBe(true);
    expect(result.uploadedFiles).toEqual(['reciters/Ahmed/json/001.json', 'projects.json']);
  });
});
