import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloudReciterProject } from '../../types/aligner';

const { uploadFiles, deleteFiles, listFiles } = vi.hoisted(() => ({
  uploadFiles: vi.fn(),
  deleteFiles: vi.fn(),
  listFiles: vi.fn(),
}));

vi.mock('@huggingface/hub', () => ({
  uploadFiles,
  deleteFiles,
  listFiles,
}));

import { deleteHfProject, setHfToken } from '../cloudDataset';

interface RepoFile {
  type: 'file' | 'directory';
  path: string;
}

const state: { files: RepoFile[]; manifest: unknown } = { files: [], manifest: [] };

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

beforeEach(() => {
  installStorage();
  setHfToken('hf_test_token');
  state.files = [];
  state.manifest = [];
  uploadFiles.mockReset();
  deleteFiles.mockReset();
  listFiles.mockReset().mockImplementation(() => (async function* () {
    for (const file of state.files) yield file;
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
    expect(deleteFiles).toHaveBeenCalledTimes(1);
    expect(deleteFiles.mock.calls[0][0].paths).toEqual([
      'drop/json/002.json',
      'drop/audio/002.mp3',
    ]);

    expect(uploadFiles).toHaveBeenCalledTimes(1);
    const uploaded = uploadFiles.mock.calls[0][0];
    expect(uploaded.files[0].path).toBe('projects.json');
    const manifest = JSON.parse(await uploaded.files[0].content.text());
    expect(manifest.map((entry: CloudReciterProject) => entry.id)).toEqual(['keep']);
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
    expect(uploadFiles).not.toHaveBeenCalled();
    expect(deleteFiles.mock.calls[0][0].paths).toEqual([
      'only/json/001.json',
      'only/audio/001.wav',
      'projects.json',
    ]);
  });

  it('leaves a malformed manifest untouched but still deletes the folder', async () => {
    state.files = [
      { type: 'file', path: 'projects.json' },
      { type: 'file', path: 'drop/json/002.json' },
    ];
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{not json', { status: 200 })));

    const result = await deleteHfProject(project('drop', 'drop'), 'owner/dataset');

    expect(result).toEqual({ success: true, deletedFiles: 1 });
    expect(uploadFiles).not.toHaveBeenCalled();
    expect(deleteFiles.mock.calls[0][0].paths).toEqual(['drop/json/002.json']);
  });

  it('refuses to delete without a write token', async () => {
    setHfToken('');
    const result = await deleteHfProject(project('drop', 'drop'), 'owner/dataset');
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/token/i);
    expect(listFiles).not.toHaveBeenCalled();
    expect(deleteFiles).not.toHaveBeenCalled();
  });
});
