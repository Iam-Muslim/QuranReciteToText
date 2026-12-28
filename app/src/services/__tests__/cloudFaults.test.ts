import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AlignerProject, SurahItem } from '../../types/aligner';
import { FakeHub } from './fakeHub';

vi.mock('../projectVault', async () => {
  const actual = await vi.importActual<typeof import('../projectVault')>('../projectVault');
  return {
    ...actual,
    vaultSave: vi.fn(async () => true),
    uniqueVaultFileName: vi.fn(async (baseName: string) => baseName),
    persistProjectAudio: vi.fn(async () => {}),
  };
});

import {
  deleteHfProject,
  fetchCloudProjects,
  openAndImportHfProject,
  previewHfUploadPlan,
  renameHfProject,
  setHfRepo,
  setHfToken,
  syncProjectFromHf,
  uploadProjectToHfDataset,
  verifyHfConnection,
} from '../cloudDataset';
import { projectStore } from '../projectStore';

const REPO = 'tester/quran';
const TOKEN = 'hf_offline_token';
const options = { repo: REPO, token: TOKEN, uploadAudio: true };
let hub: FakeHub;

function surah(number: number, text = 'بِسْمِ', audioSeed = number): SurahItem {
  return {
    surah_number: number,
    surah_name_arabic: `سورة ${number}`,
    surah_name_english: `Surah ${number}`,
    status: 'verified',
    peaks: [0.1, 0.5, 0.2],
    audio_duration_seconds: 2,
    audio_embedded: {
      name: `${number}.mp3`,
      mime: 'audio/mpeg',
      base64: Buffer.alloc(4000, audioSeed).toString('base64'),
    },
    ayahs: [{
      ayah: 1, start: 0, end: 1,
      segments: [{ segment: 1, start: 0, end: 1, words: [{ word: text, location: `${number}:1:1`, start: 0, end: 1 }] }],
    }],
  };
}

function project(id: string, name: string, numbers: number[]): AlignerProject {
  return {
    id,
    project_name: name,
    reciter: name,
    app_version: '2.0.0',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    settings: { snapping_tolerance_ms: 25, auto_save_interval_s: 30, riwayah: 'Hafs' },
    surahs: numbers.map(number => surah(number)),
  };
}

const wordOf = (item: SurahItem) => item.ayahs[0].segments[0].words[0];
const upload = (target: AlignerProject, extra = {}) =>
  uploadProjectToHfDataset(target, { ...options, projectId: target.settings.cloud_project_id ?? target.id, ...extra });
const manifestNames = () => JSON.parse(hub.text(REPO, 'projects.json') ?? '[]').map((p: { project_name: string }) => p.project_name);

beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, String(value)),
    removeItem: (key: string) => store.delete(key),
  });
  hub = new FakeHub();
  hub.tokens.set(TOKEN, 'tester');
  hub.createRepo(REPO);
  vi.stubGlobal('fetch', hub.fetch);
  setHfRepo(REPO);
  setHfToken(TOKEN);
  vi.spyOn(projectStore, 'scheduleAutosave').mockImplementation(() => {});
  vi.spyOn(projectStore, 'saveActiveProject').mockResolvedValue(true);
  vi.spyOn(projectStore, 'selectSurah').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('what reaches the dataset', () => {
  it('stores timings, peaks and audio, and previews exactly the bytes it sends', async () => {
    const local = project('a', 'أحمد', [1, 2]);
    const plan = await previewHfUploadPlan(local, { ...options, projectId: 'a' });
    const result = await upload(local);
    expect(result.error).toBeUndefined();
    expect(hub.paths(REPO).filter(path => path.startsWith('reciters/'))).toEqual([
      'reciters/أحمد/audio/001.mp3', 'reciters/أحمد/audio/002.mp3',
      'reciters/أحمد/json/001.json', 'reciters/أحمد/json/002.json',
      'reciters/أحمد/peaks/001.json', 'reciters/أحمد/peaks/002.json',
    ]);
    expect(hub.uploadedLfsBytes).toBe(8000);
    expect(plan.audioBytes).toBe(8000);
    expect(plan.uploadFileCount).toBe(result.uploadedFiles?.length);
  });

  it('uploads only the audio that was replaced', async () => {
    const local = project('a', 'Ahmed', [1, 2]);
    await upload(local);
    hub.uploadedLfsBytes = 0;
    local.surahs[1].audio_embedded = surah(2, 'x', 77).audio_embedded;
    const result = await upload(local);
    expect(result.uploadedFiles?.filter(path => path.includes('/audio/'))).toEqual(['reciters/Ahmed/audio/002.mp3']);
    expect(hub.uploadedLfsBytes).toBe(4000);
  });

  it('removes every file of a surah that was deleted locally', async () => {
    const local = project('a', 'Ahmed', [1, 2]);
    await upload(local);
    local.surahs.pop();
    expect((await upload(local)).success).toBe(true);
    expect(hub.paths(REPO).filter(path => /002/.test(path))).toEqual([]);
    expect(hub.paths(REPO).filter(path => /001/.test(path))).toHaveLength(3);
  });

  it('imports a project page by page with streamed audio and peaks', async () => {
    await upload(project('a', 'أحمد', [1, 2, 3, 4, 5]));
    const [entry] = await fetchCloudProjects(REPO);
    const before = hub.requests.length;
    expect(await openAndImportHfProject(entry)).toBe(true);
    const imported = projectStore.project;
    expect(imported.surahs.map(item => item.surah_number)).toEqual([1, 2, 3, 4, 5]);
    const audio = await fetch(imported.surahs[4].audio_url!, { headers: { Range: 'bytes=0-9' } });
    expect([audio.status, (await audio.arrayBuffer()).byteLength]).toEqual([206, 10]);
    expect(hub.requests.slice(before).filter(line => line.includes('/audio/'))).toHaveLength(1);
  });
});

describe('a bad connection', () => {
  it('retries a server that is busy for a moment', async () => {
    let failures = 2;
    hub.intercept = (_method, path) => {
      if (path.startsWith('/lfs/') && failures-- > 0) return new Response('busy', { status: 503 });
    };
    const result = await upload(project('a', 'Ahmed', [1]));
    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);
  });

  it('changes nothing when the connection drops, and does not resend finished audio', async () => {
    const local = project('a', 'Ahmed', [1, 2]);
    hub.intercept = (_method, path) => {
      if (path.includes('/commit/')) throw new TypeError('Failed to fetch');
    };
    const failed = await upload(local);
    expect(failed.success).toBe(false);
    expect(hub.text(REPO, 'projects.json')).toBeUndefined();
    expect(local.settings.cloud_origin).toBeUndefined();

    hub.intercept = null;
    hub.uploadedLfsBytes = 0;
    expect((await upload(local)).success).toBe(true);
    expect(hub.uploadedLfsBytes).toBe(0);
  }, 20_000);

  it('recovers when the commit arrived but its answer was lost', async () => {
    const local = project('a', 'Ahmed', [1]);
    const real = hub.fetch;
    let lost = false;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await real(input, init);
      if (!lost && String(input).includes('/commit/')) {
        lost = true;
        throw new TypeError('Failed to fetch');
      }
      return response;
    });
    await upload(local);
    const again = await upload(local);
    expect(again.error).toBeUndefined();
    expect(again.success).toBe(true);
    expect(again.conflict).toBeFalsy();
    expect(manifestNames()).toEqual(['Ahmed']);
    expect(local.settings.cloud_commit_oid).toBe(hub.head(REPO).id);
  }, 20_000);

  it('cancels without leaving a commit behind', async () => {
    const abort = new AbortController();
    hub.intercept = (_method, path) => { if (path.startsWith('/lfs/')) abort.abort(); };
    const result = await upload(project('a', 'Ahmed', [1]), { abortSignal: abort.signal });
    expect(result).toMatchObject({ success: false, error: 'Sync cancelled.' });
    expect(hub.text(REPO, 'projects.json')).toBeUndefined();
  });

  it('fails an import cleanly when one surah cannot be read', async () => {
    await upload(project('a', 'Ahmed', [1, 2]));
    const [entry] = await fetchCloudProjects(REPO);
    projectStore.resetProject();
    hub.intercept = (_method, path) => {
      if (path.endsWith('/json/002.json')) return new Response('gone', { status: 500 });
    };
    await expect(openAndImportHfProject(entry)).rejects.toThrow(/Surah 2 could not be imported/);
    expect(projectStore.project.surahs).toHaveLength(0);
  });
});

describe('two people working on one dataset', () => {
  /** Runs once, after the app read the dataset and just before it commits. */
  function beforeCommit(action: () => void): void {
    let done = false;
    hub.intercept = (_method, path) => {
      if (done || !path.includes('/commit/')) return;
      done = true;
      action();
    };
  }

  it('keeps both projects when another one is published during the upload', async () => {
    const other = { id: 'other', project_name: 'Other', folder: 'reciters/Other', available_surahs: [1] };
    beforeCommit(() => hub.commit(REPO, 'other', { 'projects.json': JSON.stringify([other]), 'reciters/Other/json/001.json': '{}' }));
    const result = await upload(project('a', 'Ahmed', [1]));
    expect(result.error).toBeUndefined();
    expect(manifestNames()).toEqual(['Other', 'Ahmed']);
    expect(hub.text(REPO, 'reciters/Other/json/001.json')).toBe('{}');
  });

  it('never overwrites the same project when it changed during the upload', async () => {
    const local = project('a', 'Ahmed', [1]);
    await upload(local);
    const path = 'reciters/Ahmed/json/001.json';
    const theirs = hub.text(REPO, path)!.replace('بِسْمِ', 'ٱللَّهِ');
    wordOf(local.surahs[0]).word = 'ٱلرَّحِيمِ';
    beforeCommit(() => hub.commit(REPO, 'their edit', { [path]: theirs }));
    const result = await upload(local);
    expect(result).toMatchObject({ success: false, conflict: true });
    expect(hub.text(REPO, path)).toBe(theirs);
  });

  it('pulls added, changed and removed surahs', async () => {
    const mine = project('a', 'Ahmed', [1, 2]);
    await upload(mine);
    const theirs: AlignerProject = JSON.parse(JSON.stringify(mine));
    theirs.surahs = [surah(1, 'جديد'), surah(3)];
    expect((await upload(theirs)).success).toBe(true);

    const pulled = await syncProjectFromHf(mine, { repo: REPO, token: TOKEN });
    expect(pulled.error).toBeUndefined();
    expect(mine.surahs.map(item => item.surah_number)).toEqual([1, 3]);
    expect(wordOf(mine.surahs[0]).word).toBe('جديد');
    expect((await upload(mine)).upToDate).toBe(true);
  });
});

describe('pulling into a project that is being worked on', () => {
  /** Timings are on the Hub, the recitation was never uploaded. */
  async function publishedWithoutAudio(numbers: number[]) {
    const mine = project('a', 'Ahmed', numbers);
    expect((await upload(mine, { uploadAudio: false })).success).toBe(true);
    for (const item of mine.surahs) {
      delete item.audio_embedded;
      item.audio_file = `D:\\recitations\\${item.surah_number}.mp3`;
      item.audio_url = `http://asset.localhost/${item.surah_number}.mp3`;
    }
    const path = 'reciters/Ahmed/json/001.json';
    hub.commit(REPO, 'their edit', { [path]: hub.text(REPO, path)!.replace('بِسْمِ', 'ٱللَّهِ') });
    return mine;
  }

  it('keeps the local recitation of surahs whose audio is not on the Hub', async () => {
    const mine = await publishedWithoutAudio([1, 2]);
    const pulled = await syncProjectFromHf(mine, { repo: REPO, token: TOKEN });
    expect(pulled).toMatchObject({ success: true, downloaded: 1 });
    expect(wordOf(mine.surahs[0]).word).toBe('ٱللَّهِ');
    expect(mine.surahs.map(item => item.audio_file)).toEqual(['D:\\recitations\\1.mp3', 'D:\\recitations\\2.mp3']);
    expect(mine.surahs.map(item => item.audio_url)).toEqual(['http://asset.localhost/1.mp3', 'http://asset.localhost/2.mp3']);
  });

  it('asks before replacing words that were edited during the download', async () => {
    const mine = await publishedWithoutAudio([1]);
    hub.intercept = (_method, path) => {
      if (path.endsWith('/json/001.json')) wordOf(mine.surahs[0]).word = 'ٱلرَّحِيمِ';
    };
    const pulled = await syncProjectFromHf(mine, { repo: REPO, token: TOKEN });
    expect(pulled).toMatchObject({ success: false, needsDecision: true });
    expect(wordOf(mine.surahs[0]).word).toBe('ٱلرَّحِيمِ');
  });

  it('forgets undo steps of the words it replaced', async () => {
    const mine = await publishedWithoutAudio([1]);
    const clear = vi.spyOn(projectStore, 'clearHistory');
    await syncProjectFromHf(mine, { repo: REPO, token: TOKEN });
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it('imports a surah without audio as silent instead of linking a missing file', async () => {
    await upload(project('a', 'Ahmed', [1]));
    const second = hub.text(REPO, 'reciters/Ahmed/json/001.json')!.replace('"surah":1', '"surah":2');
    hub.commit(REPO, 'timings only', { 'reciters/Ahmed/json/002.json': second });
    const [entry] = await fetchCloudProjects(REPO);
    await openAndImportHfProject({ ...entry, available_surahs: [1, 2] });
    expect(projectStore.project.surahs[0].audio_url).toMatch(/audio\/001\.mp3$/);
    expect(projectStore.project.surahs[1].audio_url).toBeUndefined();
  });
});

describe('datasets shared with other tools', () => {
  const foreign = { id: 'other', project_name: 'Other', folder: 'reciters/Other', reciter: null, license: 'cc0' };

  it('writes the other entries, their unknown fields and the wrapper back untouched', async () => {
    hub.commit(REPO, 'seed', { 'projects.json': JSON.stringify({ version: 3, projects: [foreign] }) });
    const local = project('a', 'Ahmed', [1]);
    expect((await upload(local)).error).toBeUndefined();
    let manifest = JSON.parse(hub.text(REPO, 'projects.json')!);
    expect(manifest.version).toBe(3);
    expect(manifest.projects[0]).toEqual(foreign);

    const [other, mine] = await fetchCloudProjects(REPO);
    expect((await renameHfProject(other, { projectName: 'Renamed' }, REPO)).error).toBeUndefined();
    expect((await deleteHfProject(mine, REPO)).error).toBeUndefined();
    manifest = JSON.parse(hub.text(REPO, 'projects.json')!);
    expect(manifest).toMatchObject({ version: 3, projects: [{ id: 'other', project_name: 'Renamed', license: 'cc0' }] });
    expect(manifest.projects).toHaveLength(1);
  });

  it('refuses to delete over an entry published at the same moment', async () => {
    await upload(project('a', 'Ahmed', [1]));
    const [entry] = await fetchCloudProjects(REPO);
    hub.intercept = (_method, path) => {
      if (!path.includes('/commit/')) return;
      hub.intercept = null;
      hub.commit(REPO, 'other', { 'projects.json': JSON.stringify([entry, foreign]) });
    };
    expect((await deleteHfProject(entry, REPO)).success).toBe(false);
    expect(manifestNames()).toEqual(['Ahmed', 'Other']);
  });

  it('leaves the open project alone when its twin in another dataset is deleted', async () => {
    hub.createRepo('tester/second');
    await upload(project('a', 'Ahmed', [1]));
    await upload(project('a', 'Ahmed', [1]), { repo: 'tester/second' });
    const [entry] = await fetchCloudProjects(REPO);
    await openAndImportHfProject(entry);
    const [twin] = await fetchCloudProjects('tester/second');
    expect((await deleteHfProject(twin, 'tester/second')).success).toBe(true);
    expect(projectStore.project.settings.cloud_origin).toBe(true);
    expect(projectStore.project.settings.cloud_repo).toBe(REPO);
  });

  it('opens and deletes a dataset whose files sit at its root', async () => {
    await upload(project('a', 'Ahmed', [1]));
    const timings = hub.text(REPO, 'reciters/Ahmed/json/001.json')!;
    hub.createRepo('tester/root');
    hub.commit('tester/root', 'files', { 'json/001.json': timings, 'audio/001.mp3': Buffer.alloc(10), 'README.md': 'hi' });
    setHfRepo('tester/root');
    const [entry] = await fetchCloudProjects('tester/root');
    expect(await openAndImportHfProject(entry)).toBe(true);
    expect(projectStore.project.surahs[0].audio_url).toMatch(/resolve\/main\/audio\/001\.mp3$/);
    expect(await deleteHfProject(entry, 'tester/root')).toMatchObject({ success: true, deletedFiles: 2 });
    expect(hub.paths('tester/root')).toEqual(['.gitattributes', 'README.md']);
  });

  it('reads back an intro that has a time but no words', async () => {
    const local = project('a', 'Ahmed', [1]);
    local.surahs[0].intro = { text: '', start: 0, end: 0.5, words: [] };
    await upload(local);
    const [entry] = await fetchCloudProjects(REPO);
    expect(await openAndImportHfProject(entry)).toBe(true);
    expect(projectStore.project.surahs[0].intro).toMatchObject({ start: 0, end: 0.5, words: [] });
  });
});

describe('managing the dataset', () => {
  it('renames a project without moving its files', async () => {
    await upload(project('a', 'Ahmed', [1]));
    const files = hub.paths(REPO);
    const [entry] = await fetchCloudProjects(REPO);
    const result = await renameHfProject(entry, { projectName: 'محمد', reciter: 'محمد' }, REPO);
    expect(result.error).toBeUndefined();
    expect(manifestNames()).toEqual(['محمد']);
    expect(hub.paths(REPO)).toEqual(files);
  });

  it('deletes one project and leaves its neighbour with a similar name alone', async () => {
    await upload(project('a', 'Ahmed', [1]));
    await upload(project('b', 'Ahmed Ali', [1]));
    const entry = (await fetchCloudProjects(REPO)).find(item => item.project_name === 'Ahmed')!;
    expect((await deleteHfProject(entry, REPO)).success).toBe(true);
    expect(manifestNames()).toEqual(['Ahmed Ali']);
    expect(hub.paths(REPO).filter(path => path.startsWith('reciters/'))).toHaveLength(3);
    expect(hub.paths(REPO).every(path => !path.startsWith('reciters/Ahmed/'))).toBe(true);
  });

  it('explains a private dataset and a refused token', async () => {
    hub.createRepo('tester/private', true);
    setHfToken('');
    await expect(fetchCloudProjects('tester/private')).rejects.toThrow(/token/i);
    expect((await verifyHfConnection('tester/private', 'hf_wrong')).ok).toBe(false);
    expect((await verifyHfConnection('tester/private', TOKEN))).toMatchObject({ ok: true, user: 'tester', repoExists: true });
  });

  it('creates the dataset on the first upload', async () => {
    const result = await uploadProjectToHfDataset(project('a', 'Ahmed', [1]), { ...options, repo: 'tester/new', projectId: 'a' });
    expect(result.error).toBeUndefined();
    expect(hub.text('tester/new', 'reciters/Ahmed/json/001.json')).toContain('بِسْمِ');
  });
});
