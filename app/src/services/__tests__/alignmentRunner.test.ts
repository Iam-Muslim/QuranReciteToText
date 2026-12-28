import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';

const api = vi.hoisted(() => ({
  runAlign: vi.fn(),
  audioTimestampStretchMs: vi.fn(),
  listeners: new Map<string, (event: { payload: unknown }) => Promise<void> | void>(),
}));

vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../api')>('../api');
  return {
    ...actual,
    isTauriEnvironment: () => true,
    getAudioStreamUrl: (path: string) => `asset://${path}`,
    runAlign: api.runAlign,
    stopAlign: vi.fn().mockResolvedValue(undefined),
    pauseAlign: vi.fn().mockResolvedValue(true),
    resumeAlign: vi.fn().mockResolvedValue(true),
    audioTimestampStretchMs: api.audioTimestampStretchMs,
  };
});

vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, handler: (event: { payload: unknown }) => void) => {
    api.listeners.set(name, handler);
    return () => { if (api.listeners.get(name) === handler) api.listeners.delete(name); };
  },
}));

import { useAlignmentRunner } from '../../composables/useAlignmentRunner';
import { projectStore } from '../projectStore';

function setup(names: string[]) {
  const isRunning = ref(false);
  const isAborted = ref(false);
  const runner = useAlignmentRunner(
    isRunning, ref(false), isAborted, ref(''), ref('Hafs'), ref(true), ref(null),
  );
  runner.filesQueue.value = names.map((name, index) => ({
    id: String(index), name, path: `C:/audio/${name}`, size: 1, status: 'pending' as const,
  }));
  return { runner, isRunning };
}

const complete = (path: string, surah: number) => api.listeners.get('align-event')!({
  payload: {
    type: 'complete',
    code: 0,
    audio_path: path,
    result: { surah, ayahs: [{ ayah: 1, words: [{ w: 1, word: 'كلمة', start: 0, end: 1 }] }] },
  },
});

beforeEach(() => {
  api.listeners.clear();
  api.runAlign.mockReset().mockResolvedValue(undefined);
  api.audioTimestampStretchMs.mockReset().mockResolvedValue(0);
  vi.spyOn(projectStore, 'saveActiveProject').mockResolvedValue(true);
});

afterEach(() => {
  projectStore.resetProject();
  vi.restoreAllMocks();
});

describe('alignment batch', () => {
  it('does not list a file as completed when it was stopped before the engine started', async () => {
    let finishCheck!: (ms: number) => void;
    api.audioTimestampStretchMs.mockImplementation(() => new Promise(resolve => { finishCheck = resolve; }));
    const { runner, isRunning } = setup(['1.mp3', '2.mp3']);
    const batch = runner.startFilesAlignmentQueue();
    await vi.waitFor(() => expect(api.audioTimestampStretchMs).toHaveBeenCalled());

    runner.stopBatch();
    finishCheck(0);
    await batch;

    expect(runner.filesQueue.value.map(item => item.status)).toEqual(['error', 'error']);
    expect(api.runAlign).not.toHaveBeenCalled();
    expect(isRunning.value).toBe(false);
  });

  it('a stopped batch does not wake up inside the next one', async () => {
    const checks: Array<(ms: number) => void> = [];
    api.audioTimestampStretchMs.mockImplementation(() => new Promise(resolve => { checks.push(resolve); }));
    const { runner } = setup(['old-1.mp3', 'old-2.mp3']);
    const stopped = runner.startFilesAlignmentQueue();
    await vi.waitFor(() => expect(checks).toHaveLength(1));
    runner.stopBatch();

    runner.filesQueue.value = [{ id: 'n', name: 'new.mp3', path: 'C:/audio/new.mp3', size: 1, status: 'pending' }];
    const next = runner.startFilesAlignmentQueue();
    await vi.waitFor(() => expect(checks).toHaveLength(2));
    checks[0](0);
    await stopped;
    checks[1](0);
    await vi.waitFor(() => expect(api.runAlign).toHaveBeenCalled());
    await complete('C:/audio/new.mp3', 1);
    await next;

    expect(api.runAlign.mock.calls.map(([request]) => request.audio_path)).toEqual(['C:/audio/new.mp3']);
    expect(runner.filesQueue.value.map(item => item.status)).toEqual(['completed']);
  });

  it('sends results to the project the batch was started in', async () => {
    const stored = vi.spyOn(projectStore, 'addAlignedSurahsToStoredProject')
      .mockResolvedValue({ surahs: [], warnings: [], surahCount: 5, wordCount: 90 });
    projectStore.project.file_name = 'A.qproj';
    const { runner } = setup(['1.mp3']);
    const batch = runner.startFilesAlignmentQueue();
    await vi.waitFor(() => expect(api.runAlign).toHaveBeenCalled());
    projectStore.project.file_name = 'B.qproj';
    await complete('C:/audio/1.mp3', 1);
    await batch;

    expect(stored).toHaveBeenCalledWith('A.qproj', expect.anything(), 'C:/audio/1.mp3', 'asset://C:/audio/1.mp3', 'Hafs');
    expect(projectStore.project.surahs).toHaveLength(0);
    expect(runner.filesQueue.value[0].status).toBe('completed');
    expect(runner.storedElsewhere.value).toEqual({ fileName: 'A.qproj', surahCount: 5, wordCount: 90 });
  });
});
