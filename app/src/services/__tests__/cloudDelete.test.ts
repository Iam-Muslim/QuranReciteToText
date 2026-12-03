import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloudReciterProject } from '../../types/aligner';
import type { CommitOperation } from '@huggingface/hub';

const { commitIter, listFiles, listCommits } = vi.hoisted(() => ({
  commitIter: vi.fn(),
  listFiles: vi.fn(),
  listCommits: vi.fn(),
}));

vi.mock('@huggingface/hub', () => ({
  commitIter,
  listFiles,
  listCommits,
}));

import { deleteHfProject, renameHfProject, setHfToken } from '../cloudDataset';
import { projectStore } from '../projectStore';

interface RepoFile {
  type: 'file' | 'directory';
  path: string;
}

const state: { files: RepoFile[]; manifest: CloudReciterProject[] } = { files: [], manifest: [] };

function project(id: string, folder: string, name = id): CloudReciterProject {
  return {
    id,
    project_name: name,
    reciter: name,
    riwayah: 'Hafs',
    folder,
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

function committedOperations(): CommitOperation[] {
  expect(commitIter).toHaveBeenCalledTimes(1);
  return commitIter.mock.calls[0][0].operations as CommitOperation[];
}

async function manifestFrom(operations: CommitOperation[]): Promise<CloudReciterProject[] | null> {
  const op = operations.find(item => item.operation === 'addOrUpdate' && item.path === 'projects.json');
  if (!op || op.operation !== 'addOrUpdate') return null;
  const content = await (op.content as Blob).text();
  return JSON.parse(content) as CloudReciterProject[];
}

beforeEach(() => {
  installStorage();
  setHfToken('hf_test_token');
  state.files = [];
  state.manifest = [];
  commitIter.mockReset().mockImplementation(async function* () {
    return { commit: { oid: 'mock_oid', url: '' }, hookOutput: '' };
  });
  listFiles.mockReset().mockImplementation(() => (async function* () {
    for (const file of state.files) yield file;
  })());
  listCommits.mockReset().mockImplementation(() => (async function* () {
    yield { oid: 'head_oid_1' };
  })());
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(state.manifest), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('deleteHfProject', () => {
  it('deletes only the selected folder and keeps the other manifest entries', async () => {
    state.files = [
      { type: 'file', path: 'projects.json' },
      { type: 'file', path: 'keep/json/001.json' },
      { type: 'file', path: 'keep/audio/001.mp3' },
      { type: 'file', path: 'drop/json/002.json' },
      { type: 'file', path: 'drop/audio/002.mp3' },
    ];
    state.manifest = [project('keep', 'keep'), project('drop', 'drop')];

    const result = await deleteHfProject(project('drop', 'drop', 'Drop'), 'owner/dataset');

    expect(result).toEqual({ success: true, deletedFiles: 2 });
    const operations = committedOperations();
    expect(operations.filter(op => op.operation === 'delete').map(op => op.path)).toEqual([
      'drop/json/002.json',
      'drop/audio/002.mp3',
    ]);
    expect((await manifestFrom(operations))?.map(entry => entry.id)).toEqual(['keep']);
  });

  it('removes projects.json when the deleted project was the last one', async () => {
    state.files = [
      { type: 'file', path: 'projects.json' },
      { type: 'file', path: 'only/json/001.json' },
      { type: 'file', path: 'only/audio/001.wav' },
    ];
    state.manifest = [project('only', 'only')];

    const result = await deleteHfProject(project('only', 'only'), 'owner/dataset');

    expect(result.success).toBe(true);
    const operations = committedOperations();
    expect(operations.filter(op => op.operation === 'delete').map(op => op.path)).toEqual([
      'only/json/001.json',
      'only/audio/001.wav',
      'projects.json',
    ]);
    expect(await manifestFrom(operations)).toBeNull();
  });

  it('leaves a malformed manifest untouched but still deletes the folder', async () => {
    state.files = [
      { type: 'file', path: 'projects.json' },
      { type: 'file', path: 'drop/json/002.json' },
    ];
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{not json', { status: 200 })));

    const result = await deleteHfProject(project('drop', 'drop'), 'owner/dataset');

    expect(result).toEqual({ success: true, deletedFiles: 1 });
    const operations = committedOperations();
    expect(operations.filter(op => op.operation === 'delete').map(op => op.path)).toEqual(['drop/json/002.json']);
    expect(await manifestFrom(operations)).toBeNull();
  });

  it('refuses to delete without a write token', async () => {
    setHfToken('');
    const result = await deleteHfProject(project('drop', 'drop'), 'owner/dataset');
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/token/i);
    expect(listFiles).not.toHaveBeenCalled();
    expect(commitIter).not.toHaveBeenCalled();
  });
});

describe('renameHfProject', () => {
  it('updates project_name and reciter in projects.json and active linked project', async () => {
    state.manifest = [
      { ...project('keep', 'reciters/keep', 'Keep Project'), reciter: 'Keep Reciter' },
      { ...project('target', 'reciters/target', 'Old Project'), project_id: 'proj_123', reciter: 'Old Reciter', reciter_english: 'Old Reciter' },
    ];
    projectStore.project.project_name = 'Old Project';
    projectStore.project.reciter = 'Old Reciter';
    projectStore.project.settings = {
      snapping_tolerance_ms: 25,
      auto_save_interval_s: 30,
      reciter_name: 'Old Reciter',
      cloud_folder: 'reciters/target',
      cloud_project_id: 'proj_123',
    };

    const result = await renameHfProject(
      state.manifest[1] as CloudReciterProject,
      { projectName: 'New Project', reciter: 'New Reciter' },
      'owner/dataset',
    );

    expect(result.success).toBe(true);
    expect(result.project?.project_name).toBe('New Project');
    expect(result.project?.reciter).toBe('New Reciter');
    expect(result.project?.reciter_english).toBe('New Reciter');
    expect(projectStore.project.project_name).toBe('New Project');
    expect(projectStore.project.reciter).toBe('New Reciter');
    expect(projectStore.project.settings.reciter_name).toBe('New Reciter');

    const manifest = await manifestFrom(committedOperations());
    expect(manifest?.map(entry => ({ id: entry.id, name: entry.project_name, reciter: entry.reciter }))).toEqual([
      { id: 'keep', name: 'Keep Project', reciter: 'Keep Reciter' },
      { id: 'target', name: 'New Project', reciter: 'New Reciter' },
    ]);
  });

  it('refuses to rename without a write token', async () => {
    setHfToken('');
    const result = await renameHfProject(
      project('target', 'reciters/target', 'Old Project'),
      { projectName: 'New Project' },
      'owner/dataset',
    );
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/token/i);
    expect(commitIter).not.toHaveBeenCalled();
  });

  it('seeds projects.json from discovered folders when dataset had no manifest', async () => {
    state.files = [
      { type: 'file', path: 'reciters/alafasy/json/001.json' },
      { type: 'file', path: 'reciters/husary/json/001.json' },
    ];
    vi.stubGlobal('fetch', vi.fn(async () => new Response('Not Found', { status: 404 })));

    const result = await renameHfProject(
      { id: 'alafasy', project_name: 'alafasy', reciter: '', riwayah: 'Hafs', folder: 'reciters/alafasy' },
      { projectName: 'Alafasy Official' },
      'owner/dataset',
    );

    expect(result.success).toBe(true);
    const manifest = await manifestFrom(committedOperations());
    expect(manifest?.map(entry => entry.project_name)).toEqual(['Alafasy Official', 'husary']);
  });

  it('skips commits when name and reciter are unchanged and preserves first upload created_at', async () => {
    const noOp = await renameHfProject(
      { ...project('target', 'reciters/target', 'Same Name'), reciter: 'Same Reciter' },
      { projectName: 'Same Name', reciter: 'Same Reciter' },
      'owner/dataset',
    );
    expect(noOp.success).toBe(true);
    expect(listCommits).not.toHaveBeenCalled();
    expect(commitIter).not.toHaveBeenCalled();

    state.manifest = [
      {
        ...project('target', 'reciters/target', 'Old Name'),
        reciter: 'Old Reciter',
        created_at: '2024-03-10T12:00:00.000Z',
        updated_at: '2025-01-01T00:00:00.000Z',
      },
    ];
    const result = await renameHfProject(
      state.manifest[0] as CloudReciterProject,
      { projectName: 'New Name' },
      'owner/dataset',
    );
    expect(result.success).toBe(true);
    expect(result.project?.created_at).toBe('2024-03-10T12:00:00.000Z');
    const manifest = await manifestFrom(committedOperations());
    expect(manifest?.[0]?.created_at).toBe('2024-03-10T12:00:00.000Z');
  });
});
