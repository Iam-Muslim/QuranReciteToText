import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AlignerProject } from '../../types/aligner';

const {
  isTauriEnvironment,
  loadProject,
  saveProject,
  vaultLoad,
  vaultList,
  vaultSave,
} = vi.hoisted(() => ({
  isTauriEnvironment: vi.fn(),
  loadProject: vi.fn(),
  saveProject: vi.fn(),
  vaultLoad: vi.fn(),
  vaultList: vi.fn(),
  vaultSave: vi.fn(),
}));

vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../api')>('../api');
  return {
    ...actual,
    isTauriEnvironment,
    loadProject,
    saveProject,
  };
});

vi.mock('../projectVault', async () => {
  const actual = await vi.importActual<typeof import('../projectVault')>('../projectVault');
  return {
    ...actual,
    vaultLoad,
    vaultList,
    vaultSave,
  };
});

import { projectStore } from '../projectStore';

function makeProject(overrides: Partial<AlignerProject> = {}): AlignerProject {
  return {
    file_name: 'sample.qproj',
    project_name: 'Old Name',
    reciter: 'Old Reciter',
    app_version: '2.0.0',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    settings: {
      snapping_tolerance_ms: 25,
      auto_save_interval_s: 30,
      reciter_name: 'Old Reciter',
      riwayah: 'Hafs',
    },
    surahs: [],
    ...overrides,
  };
}

beforeEach(() => {
  isTauriEnvironment.mockReset().mockReturnValue(true);
  loadProject.mockReset();
  saveProject.mockReset().mockResolvedValue(undefined);
  vaultLoad.mockReset();
  vaultList.mockReset().mockResolvedValue([]);
  vaultSave.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  projectStore.resetProject();
});

describe('projectStore.renameLocalProject', () => {
  it('rejects empty project names without writing', async () => {
    const res = await projectStore.renameLocalProject('sample.qproj', { projectName: '   ' });
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/empty/i);
    expect(saveProject).not.toHaveBeenCalled();
  });

  it('renames project and reciter on disk and syncs active in-memory project', async () => {
    const diskDoc = makeProject();
    loadProject.mockResolvedValue(diskDoc);
    projectStore.loadProject(makeProject());

    const res = await projectStore.renameLocalProject('sample.qproj', {
      projectName: 'New Name',
      reciter: 'New Reciter',
    });

    expect(res.success).toBe(true);
    expect(res.project_name).toBe('New Name');
    expect(res.reciter).toBe('New Reciter');
    expect(saveProject).toHaveBeenCalledTimes(1);
    const saved = saveProject.mock.calls[0][1] as AlignerProject;
    expect(saved.project_name).toBe('New Name');
    expect(saved.reciter).toBe('New Reciter');
    expect(saved.settings.reciter_name).toBe('New Reciter');
    expect(projectStore.project.project_name).toBe('New Name');
    expect(projectStore.project.reciter).toBe('New Reciter');
    expect(projectStore.project.settings.reciter_name).toBe('New Reciter');
  });

  it('keeps hidden identical reciter synced when only project name is edited in vault mode', async () => {
    isTauriEnvironment.mockReturnValue(false);
    const vaultDoc = makeProject({
      project_name: 'Same Title',
      reciter: 'Same Title',
      settings: { snapping_tolerance_ms: 25, auto_save_interval_s: 30, riwayah: 'Hafs' },
    });
    vaultLoad.mockResolvedValue({ project: vaultDoc, audio: new Map() });

    const res = await projectStore.renameLocalProject('sample.qproj', {
      projectName: 'Updated Title',
    });

    expect(res.success).toBe(true);
    expect(vaultSave).toHaveBeenCalledTimes(1);
    const saved = vaultSave.mock.calls[0][1] as AlignerProject;
    expect(saved.project_name).toBe('Updated Title');
    expect(saved.reciter).toBe('Updated Title');
  });
});
