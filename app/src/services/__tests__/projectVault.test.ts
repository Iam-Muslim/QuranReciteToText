import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AlignerProject, SurahItem } from '../../types/aligner';
import { MemoryIndexedDb } from './memoryIndexedDb';

type Vault = typeof import('../projectVault');

let db: MemoryIndexedDb;
let vault: Vault;
let audioReads: string[];

function surah(number: number, audioUrl = ''): SurahItem {
  return {
    surah_number: number,
    surah_name_arabic: 'الفاتحة',
    surah_name_english: 'Al-Faatiha',
    status: 'aligned',
    audio_url: audioUrl,
    audio_duration_seconds: 10,
    ayahs: [{ ayah: 1, start: 0, end: 1, segments: [] }],
  };
}

function project(name: string, overrides: Partial<AlignerProject> = {}): AlignerProject {
  return {
    project_name: name,
    app_version: '2.0.0',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-02-02T00:00:00.000Z',
    settings: { snapping_tolerance_ms: 25, auto_save_interval_s: 30, riwayah: 'Hafs' },
    surahs: [surah(1)],
    ...overrides,
  };
}

async function storedAudio(fileName: string, number: number): Promise<string | undefined> {
  return (await vault.vaultLoad(fileName))?.audio.get(number)?.text();
}

beforeEach(async () => {
  db = new MemoryIndexedDb();
  audioReads = [];
  vi.stubGlobal('indexedDB', db);
  vi.stubGlobal('IDBKeyRange', MemoryIndexedDb.KeyRange);
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    audioReads.push(url);
    // Same length for every recitation: size alone cannot tell them apart.
    return new Response(`audio ${url.slice(-1)}`);
  }));
  vi.resetModules();
  vault = await import('../projectVault');
});

afterEach(() => vi.unstubAllGlobals());

describe('browser project vault', () => {
  it('reads each recitation once, not on every autosave', async () => {
    const surahs = [surah(1, 'blob:a'), surah(2, 'blob:b')];
    await vault.persistProjectAudio('A.qproj', surahs);
    await vault.persistProjectAudio('A.qproj', surahs);
    await vault.persistProjectAudio('A.qproj', surahs);
    expect(audioReads).toEqual(['blob:a', 'blob:b']);
  });

  it('does not store audio again that was just loaded from the vault', async () => {
    vault.rememberStoredAudio('A.qproj', 1, 'blob:a');
    await vault.persistProjectAudio('A.qproj', [surah(1, 'blob:a')]);
    expect(audioReads).toEqual([]);
  });

  it('stores a replaced recitation even when it has the same size', async () => {
    await vault.vaultSave('A.qproj', project('A'));
    await vault.persistProjectAudio('A.qproj', [surah(1, 'blob:a')]);
    await vault.persistProjectAudio('A.qproj', [surah(1, 'blob:b')]);
    expect(await storedAudio('A.qproj', 1)).toBe('audio b');
  });

  it('copies the audio when a project is duplicated', async () => {
    await vault.vaultSave('A.qproj', project('A'));
    await vault.persistProjectAudio('A.qproj', [surah(1, 'blob:a')]);
    expect(await vault.vaultDuplicate('A.qproj')).toBe('A Copy.qproj');
    expect(await storedAudio('A Copy.qproj', 1)).toBe('audio a');
    expect(await storedAudio('A.qproj', 1)).toBe('audio a');
  });

  it('deletes only the audio of the deleted project, and stores it again for a new one', async () => {
    for (const name of ['A', 'A 2']) {
      await vault.vaultSave(`${name}.qproj`, project(name));
      await vault.persistProjectAudio(`${name}.qproj`, [surah(1, 'blob:a')]);
    }
    await vault.vaultDelete('A.qproj');
    expect(await vault.vaultLoad('A.qproj')).toBeNull();
    expect([...db.rows('audio').keys()]).toEqual(['A 2.qproj::1']);

    await vault.vaultSave('A.qproj', project('A'));
    await vault.persistProjectAudio('A.qproj', [surah(1, 'blob:a')]);
    expect(await storedAudio('A.qproj', 1)).toBe('audio a');
  });

  it('reports a write the browser could not commit', async () => {
    await vault.vaultSave('A.qproj', project('A'));
    db.failCommits = true;
    await expect(vault.vaultSave('A.qproj', project('Changed'))).rejects.toThrow(/Quota/);
  });

  it('lists projects newest first with their own dates', async () => {
    await vault.vaultSave('Old.qproj', project('Old'));
    await vault.vaultSave('New.qproj', project('New', { created_at: '2026-03-03T00:00:00.000Z' }));
    const list = await vault.vaultList();
    expect(list.map(item => item.project_name)).toEqual(['New', 'Old']);
    expect(list[1].updated_at).toBe('2026-02-02T00:00:00.000Z');
    expect(list[1].total_ayahs).toBe(1);
  });

  it('keeps two timings files with the same name as two projects', async () => {
    const { projectStore } = await import('../projectStore');
    const timings = (word: string) => ({ surah: 1, ayahs: [{ ayah: 1, words: [{ w: 1, word, start: 0, end: 1 }] }] });
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-05-05T00:00:00Z') });
    try {
      await projectStore.openTimingsDocument('Recitation', timings('بِسْمِ'));
      await projectStore.settlePendingEdits();
      vi.setSystemTime(new Date('2026-05-05T00:01:00Z'));
      await projectStore.openTimingsDocument('Recitation', timings('ٱللَّهِ'));
      await projectStore.settlePendingEdits();
    } finally {
      vi.useRealTimers();
    }
    expect([...db.rows('projects').keys()].sort()).toEqual(['Recitation (2).qproj', 'Recitation.qproj']);
  });
});
