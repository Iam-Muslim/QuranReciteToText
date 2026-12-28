import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AlignerProject, SurahItem } from '../../types/aligner';

const disk = vi.hoisted(() => ({
  files: new Map<string, string>(),
  /** Set to hold every write until it is released, like a slow disk. */
  gate: null as Promise<void> | null,
  splitAudioSegments: vi.fn(),
}));

vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../api')>('../api');
  return {
    ...actual,
    isTauriEnvironment: () => true,
    getAudioStreamUrl: (path: string) => (/^(blob|data|https?|asset):/.test(path) ? path : `asset://${path}`),
    resolveAudioSourceUrl: (source: { audio_url?: string; audio_file?: string }) =>
      source.audio_url || (source.audio_file ? `asset://${source.audio_file}` : ''),
    loadProject: async (file: string) => {
      const text = disk.files.get(file);
      if (!text) throw new Error(`Project not found: ${file}`);
      return JSON.parse(text);
    },
    saveProject: async (file: string, data: unknown) => {
      const text = JSON.stringify(data);
      if (disk.gate) await disk.gate;
      disk.files.set(file, text);
    },
    createProject: async (name: string, data: unknown) => {
      disk.files.set(`${name}.qproj`, JSON.stringify(data));
      return { file: `${name}.qproj` };
    },
    deleteProject: async (file: string) => { disk.files.delete(file); },
    duplicateProject: async (file: string) => {
      disk.files.set(file.replace('.qproj', ' Copy.qproj'), disk.files.get(file)!);
    },
    splitAudioSegments: disk.splitAudioSegments,
  };
});

import { projectStore } from '../projectStore';

function word(location: string, start: number, end: number) {
  return { word: 'كلمة', location, start, end };
}

function surah(number: number, overrides: Partial<SurahItem> = {}): SurahItem {
  const words = [1, 2, 3].map(w => word(`${number}:1:${w}`, w - 1, w));
  return {
    surah_number: number,
    surah_name_arabic: 'سورة',
    surah_name_english: `Surah ${number}`,
    status: 'aligned',
    audio_file: `C:/audio/${number}.mp3`,
    audio_duration_seconds: 10,
    ayahs: [{ ayah: 1, start: 0, end: 3, segments: [{ segment: 1, start: 0, end: 3, words }] }],
    ...overrides,
  };
}

function put(name: string, surahs: SurahItem[], projectName = name): void {
  const project: AlignerProject = {
    id: `id-${name}`,
    file_name: `${name}.qproj`,
    project_name: projectName,
    app_version: '2.0.0',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    settings: { snapping_tolerance_ms: 25, auto_save_interval_s: 30, riwayah: 'Hafs' },
    surahs,
  };
  disk.files.set(`${name}.qproj`, JSON.stringify(project));
}

const onDisk = (name: string): AlignerProject => JSON.parse(disk.files.get(`${name}.qproj`)!);
const firstWord = (project: AlignerProject) => project.surahs[0].ayahs[0].segments[0].words[0].word;

beforeEach(() => {
  disk.files.clear();
  disk.gate = null;
  disk.splitAudioSegments.mockReset().mockResolvedValue([]);
  put('A', [surah(1), surah(2)]);
  put('B', [surah(1)]);
});

afterEach(() => {
  projectStore.resetProject();
});

describe('unsaved edits', () => {
  it('are saved before another project is opened', async () => {
    await projectStore.openProjectByFileName('A.qproj');
    projectStore.editWord('1:1:1', 'تعديل', 1);
    await projectStore.openProjectByFileName('B.qproj');
    expect(firstWord(onDisk('A'))).toBe('تعديل');
    expect(firstWord(onDisk('B'))).toBe('كلمة');
    expect(projectStore.project.file_name).toBe('B.qproj');
  });

  it('are saved even when an older save is still writing', async () => {
    await projectStore.openProjectByFileName('A.qproj');
    let release!: () => void;
    disk.gate = new Promise(resolve => { release = resolve; });
    projectStore.editWord('1:1:1', 'أول', 1);
    const slowSave = projectStore.saveActiveProject();
    await Promise.resolve();
    projectStore.editWord('1:1:1', 'ثان', 1);
    const opening = projectStore.openProjectByFileName('B.qproj');
    release();
    await Promise.all([slowSave, opening]);
    expect(firstWord(onDisk('A'))).toBe('ثان');
  });

  it('are saved when the app closes, but a stuck disk never keeps it open', async () => {
    await projectStore.openProjectByFileName('A.qproj');
    projectStore.editWord('1:1:1', 'تعديل', 1);
    await projectStore.settleBeforeExit();
    expect(firstWord(onDisk('A'))).toBe('تعديل');

    let release!: () => void;
    disk.gate = new Promise(resolve => { release = resolve; });
    projectStore.editWord('1:1:1', 'آخر', 1);
    await projectStore.settleBeforeExit(20);
    expect(firstWord(onDisk('A'))).toBe('تعديل');
    release();
    await projectStore.settlePendingEdits();
  });

  it('survive marking the open project as reviewed', async () => {
    await projectStore.openProjectByFileName('A.qproj');
    projectStore.editWord('1:1:1', 'تعديل', 1);
    expect(await projectStore.toggleProjectReview('A.qproj')).toBe(true);
    expect(onDisk('A').status).toBe('verified');
    expect(firstWord(onDisk('A'))).toBe('تعديل');
    expect(projectStore.project.status).toBe('verified');
  });

  it('are part of a duplicate', async () => {
    await projectStore.openProjectByFileName('A.qproj');
    projectStore.editWord('1:1:1', 'تعديل', 1);
    await projectStore.duplicateProjectFile('A.qproj');
    expect(firstWord(onDisk('A Copy'))).toBe('تعديل');
  });
});

describe('project identity', () => {
  it('renaming another project with the same display name leaves the open one alone', async () => {
    put('Twin 1', [surah(1)], 'Twin');
    put('Twin 2', [surah(1)], 'Twin');
    await projectStore.openProjectByFileName('Twin 1.qproj');
    await projectStore.renameLocalProject('Twin 2.qproj', { projectName: 'Renamed' });
    expect(projectStore.project.project_name).toBe('Twin');
    expect(onDisk('Twin 2').project_name).toBe('Renamed');
  });

  it('a deleted project is not written back by a save that was still running', async () => {
    await projectStore.openProjectByFileName('A.qproj');
    let release!: () => void;
    disk.gate = new Promise(resolve => { release = resolve; });
    projectStore.editWord('1:1:1', 'تعديل', 1);
    const saving = projectStore.saveActiveProject();
    const deleting = projectStore.deleteProjectFile('A.qproj');
    const lateSave = projectStore.saveActiveProject();
    release();
    await Promise.all([saving, deleting, lateSave]);
    expect([...disk.files.keys()]).toEqual(['B.qproj']);
  });

  it('gives every new project its own creation date', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-05-05T00:00:00Z') });
    try {
      projectStore.resetProject();
      const first = projectStore.project.created_at;
      vi.setSystemTime(new Date('2026-05-05T00:01:00Z'));
      projectStore.resetProject();
      expect(projectStore.project.created_at).not.toBe(first);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('work that finishes after another project was opened', () => {
  const result = {
    surah: 3,
    ayahs: [{ ayah: 1, words: [{ w: 1, word: 'الٓمٓ', start: 0, end: 2 }] }],
  };

  it('saves an alignment result into the project it was started in', async () => {
    await projectStore.openProjectByFileName('B.qproj');
    const stored = await projectStore.addAlignedSurahsToStoredProject(
      'A.qproj', result, 'C:/audio/3.mp3', 'asset://C:/audio/3.mp3', 'Hafs',
    );
    expect(stored?.surahs.map(s => s.surah_number)).toEqual([3]);
    expect(stored?.surahCount).toBe(3);
    expect(onDisk('A').surahs.map(s => s.surah_number)).toEqual([1, 2, 3]);
    expect(projectStore.project.surahs.map(s => s.surah_number)).toEqual([1]);
  });

  it('reports a project that no longer exists, so the result is not lost', async () => {
    const stored = await projectStore.addAlignedSurahsToStoredProject(
      'Gone.qproj', result, 'C:/audio/3.mp3', 'asset://C:/audio/3.mp3', 'Hafs',
    );
    expect(stored).toBeNull();
  });

  it('never shifts the timings of the newly opened project after an audio split', async () => {
    const shared = 'C:/audio/shared.mp3';
    put('Shared', [
      surah(1, { audio_file: shared }),
      surah(2, {
        audio_file: shared,
        ayahs: [{ ayah: 1, start: 5, end: 6, segments: [{ segment: 1, start: 5, end: 6, words: [word('2:1:1', 5, 6)] }] }],
      }),
    ]);
    put('Other', [surah(2, {
      ayahs: [{ ayah: 1, start: 5, end: 6, segments: [{ segment: 1, start: 5, end: 6, words: [word('2:1:1', 5, 6)] }] }],
    })]);
    let finishSplit!: (clips: unknown[]) => void;
    disk.splitAudioSegments.mockImplementation(() => new Promise(resolve => { finishSplit = resolve; }));

    const openingShared = projectStore.openProjectByFileName('Shared.qproj');
    await vi.waitFor(() => expect(disk.splitAudioSegments).toHaveBeenCalled());
    const openingOther = projectStore.openProjectByFileName('Other.qproj');
    await vi.waitFor(() => expect(projectStore.project.file_name).toBe('Other.qproj'));
    finishSplit([
      { surah_number: 1, path: 'C:/s/1.mp3', duration_seconds: 4 },
      { surah_number: 2, path: 'C:/s/2.mp3', duration_seconds: 2 },
    ]);
    await Promise.all([openingShared, openingOther]);

    expect(projectStore.project.surahs[0].ayahs[0].start).toBe(5);
    expect(projectStore.project.surahs[0].audio_file).toBe('C:/audio/2.mp3');
  });
});

describe('timing edits', () => {
  const ayah = (number: number) => projectStore.project.surahs.find(s => s.surah_number === number)!.ayahs[0];

  it('deleting the last word shortens its ayah, and undo restores it from another surah', async () => {
    await projectStore.openProjectByFileName('A.qproj');
    projectStore.deleteWord('1:1:3');
    expect(ayah(1).end).toBe(2);
    expect(ayah(1).segments[0].end).toBe(2);

    projectStore.selectSurah(2);
    projectStore.undo();
    expect(ayah(1).end).toBe(3);
    expect(ayah(2).end).toBe(3);
  });

  it('never moves the start of a word past its own end', async () => {
    await projectStore.openProjectByFileName('A.qproj');
    const words = ayah(1).segments[0].words;
    words[0].end = 2.5; // overlaps the whole second word
    projectStore.updateWordStart(words[1], 0.5);
    expect(words[1].start).toBeLessThan(words[1].end);
  });

  it('replacing the audio drops the old waveform and embedded copy', async () => {
    put('Peaks', [surah(1, {
      peaks: [0.1, 0.2],
      audio_embedded: { name: 'x', mime: 'audio/mpeg', base64: 'AAAA' },
    })]);
    await projectStore.openProjectByFileName('Peaks.qproj');
    await projectStore.attachAudioToSurah(1, { path: 'C:/new.mp3', url: 'asset://C:/new.mp3' });
    expect(projectStore.project.surahs[0].peaks).toBeUndefined();
    expect(projectStore.project.surahs[0].audio_embedded).toBeUndefined();
  });

  it('attaching audio to a silent surah keeps the waveform it came with', async () => {
    put('Silent', [surah(1, { audio_file: '', peaks: [0.1, 0.2] })]);
    await projectStore.openProjectByFileName('Silent.qproj');
    await projectStore.attachAudioToSurah(1, { path: 'C:/new.mp3', url: 'asset://C:/new.mp3' });
    expect(projectStore.project.surahs[0].peaks).toEqual([0.1, 0.2]);
  });
});
