import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRepo, deleteRepo } from '@huggingface/hub';
import type { AlignerProject, SurahItem } from '../../types/aligner';
import { FakeHub } from './fakeHub';

// Runs offline against an in-memory Hub. With HF_TEST_TOKEN set, the same
// tests run against a temporary private dataset on the real Hugging Face.
const LIVE_TOKEN = process.env.HF_TEST_TOKEN?.trim() ?? '';
const TOKEN = LIVE_TOKEN || 'hf_offline_token';
const fakeHub = new FakeHub();

vi.mock('../projectVault', async () => {
  const actual = await vi.importActual<typeof import('../projectVault')>('../projectVault');
  const saved = new Map<string, AlignerProject>();
  return {
    ...actual,
    vaultSave: vi.fn(async (fileName: string, project: AlignerProject) => {
      saved.set(fileName, JSON.parse(JSON.stringify(project)));
      return true;
    }),
    uniqueVaultFileName: vi.fn(async (baseName: string) => baseName),
    persistProjectAudio: vi.fn(async () => {}),
  };
});

import {
  verifyHfConnection,
  uploadProjectToHfDataset,
  fetchCloudProjects,
  openAndImportHfProject,
  syncProjectFromHf,
  deleteHfProject,
  setHfRepo,
  setHfToken,
} from '../cloudDataset';
import { projectStore } from '../projectStore';

function installStorage(): void {
  const store = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, String(value)),
    removeItem: (key: string) => store.delete(key),
    clear: () => store.clear(),
  });
}

function makeSurah(number: number, wordText = 'بِسْمِ', withAudio = false): SurahItem {
  const surah: SurahItem = {
    surah_number: number,
    surah_name_arabic: number === 1 ? 'الفاتحة' : 'الناس',
    surah_name_english: number === 1 ? 'Al-Faatiha' : 'An-Naas',
    status: 'verified',
    ayahs: [
      {
        ayah: 1,
        start: 0,
        end: 1.5,
        segments: [
          {
            segment: 1,
            start: 0,
            end: 1.5,
            words: [
              { word: wordText, location: `${number}:1:1`, start: 0, end: 0.7 },
              { word: 'اللَّهِ', location: `${number}:1:2`, start: 0.7, end: 1.5 },
            ],
          },
        ],
      },
    ],
  };
  if (withAudio) {
    // Minimal synthetic MP3 frame-like payload for live LFS upload & dedup testing.
    const bytes = new Uint8Array(2048);
    bytes[0] = 0xff;
    bytes[1] = 0xfb;
    bytes[2] = number;
    surah.audio_embedded = {
      name: `${String(number).padStart(3, '0')}.mp3`,
      mime: 'audio/mpeg',
      base64: Buffer.from(bytes).toString('base64'),
    };
  }
  return surah;
}

function makeLocalProject(id: string, name: string, reciter: string, surahs: SurahItem[]): AlignerProject {
  return {
    id,
    project_name: name,
    reciter,
    app_version: '2.0.0',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    settings: {
      snapping_tolerance_ms: 25,
      auto_save_interval_s: 30,
      riwayah: 'Hafs',
    },
    surahs,
  };
}

describe(`Hugging Face end-to-end push/pull/sync (${LIVE_TOKEN ? 'live' : 'offline'})`, () => {
  let repo = '';
  let username = '';
  let pushedProject!: AlignerProject;

  beforeAll(async () => {
    if (!LIVE_TOKEN) {
      fakeHub.tokens.set(TOKEN, 'tester');
      vi.stubGlobal('fetch', fakeHub.fetch);
    }
    const res = await fetch('https://huggingface.co/api/whoami-v2', {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    if (!res.ok) throw new Error(`HF_TEST_TOKEN rejected (${res.status})`);
    const whoami = (await res.json()) as { name: string };
    username = whoami.name;
    repo = `${username}/q2t-live-test-${Date.now().toString(36)}`;
    await createRepo({
      repo: { type: 'dataset', name: repo },
      accessToken: TOKEN,
      private: true,
    });
  }, 60_000);

  afterAll(async () => {
    if (!repo || !LIVE_TOKEN) return;
    try {
      await deleteRepo({
        repo: { type: 'dataset', name: repo },
        accessToken: TOKEN,
      });
    } catch (err) {
      console.warn(`Cleanup of temporary repo ${repo} failed:`, err);
    }
  }, 60_000);

  beforeEach(() => {
    installStorage();
    if (!LIVE_TOKEN) vi.stubGlobal('fetch', fakeHub.fetch);
    setHfRepo(repo);
    setHfToken(TOKEN);
    vi.spyOn(projectStore, 'scheduleAutosave').mockImplementation(() => {});
    vi.spyOn(projectStore, 'saveActiveProject').mockResolvedValue(true);
    vi.spyOn(projectStore, 'selectSurah').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('verifies token and isolated private dataset', async () => {
    const status = await verifyHfConnection(repo, TOKEN);
    expect(status.error).toBeUndefined();
    expect(status.ok).toBe(true);
    expect(status.user).toBe(username);
    expect(status.repoExists).toBe(true);

    const bad = await verifyHfConnection(repo, 'hf_invalid_token_000000');
    expect(bad.ok).toBe(false);
  }, 20_000);

  it('publishes a new Arabic project, avoids false newer-version alarms, and syncs incrementally', async () => {
    pushedProject = makeLocalProject(
      'live-proj-1',
      'القارئ التجريبي',
      'القارئ التجريبي',
      [makeSurah(1, 'بِسْمِ', true), makeSurah(114, 'قُلْ', true)],
    );

    const first = await uploadProjectToHfDataset(pushedProject, {
      repo,
      token: TOKEN,
      uploadAudio: true,
      projectId: pushedProject.id,
    });
    expect(first.error).toBeUndefined();
    expect(first.success).toBe(true);
    expect(first.conflict).toBeFalsy();
    expect(first.collision).toBeFalsy();
    expect(first.folder).toBe('reciters/القارئ_التجريبي');
    expect(first.commitOid).toBeTruthy();
    expect(pushedProject.settings.cloud_origin).toBe(true);
    expect(pushedProject.settings.cloud_commit_oid).toBe(first.commitOid);

    // Immediately re-pushing or checking pull must report up-to-date with zero false alarms.
    const immediatePush = await uploadProjectToHfDataset(pushedProject, {
      repo,
      token: TOKEN,
      uploadAudio: true,
      projectId: pushedProject.id,
    });
    expect(immediatePush.success).toBe(true);
    expect(immediatePush.conflict).toBeFalsy();
    expect(immediatePush.upToDate).toBe(true);
    expect(immediatePush.uploadedFiles).toEqual([]);

    const immediatePull = await syncProjectFromHf(pushedProject, { repo, token: TOKEN });
    expect(immediatePull.success).toBe(true);
    expect(immediatePull.upToDate).toBe(true);

    // Edit only surah 1 locally: only 001.json + projects.json should upload (not 114.json or any audio).
    pushedProject.surahs[0].ayahs[0].segments[0].words[0].word = 'الْحَمْدُ';
    const incremental = await uploadProjectToHfDataset(pushedProject, {
      repo,
      token: TOKEN,
      uploadAudio: true,
      projectId: pushedProject.id,
    });
    expect(incremental.success).toBe(true);
    expect(incremental.conflict).toBeFalsy();
    expect(incremental.uploadedFiles).toContain('reciters/القارئ_التجريبي/json/001.json');
    expect(incremental.uploadedFiles).toContain('projects.json');
    expect(incremental.uploadedFiles).not.toContain('reciters/القارئ_التجريبي/json/114.json');
    expect(incremental.uploadedFiles?.some(p => p.includes('/audio/'))).toBe(false);
  }, 60_000);

  it('prevents new local project from overwriting existing HF project even with different reciter', async () => {
    const colliding = makeLocalProject(
      'live-proj-brand-new',
      'القارئ التجريبي', // same project_name!
      'قارئ اخر',       // different reciter folder -> ExportModal passes targetFolder!
      [makeSurah(1, 'مَالِكِ', false)],
    );

    // First verify same-reciter/same-name without targetFolder returns collision
    const collidingSameFolder = makeLocalProject(
      'live-proj-brand-new-2',
      'القارئ التجريبي',
      'القارئ التجريبي',
      [makeSurah(1, 'مَالِكِ', false)],
    );
    const col1 = await uploadProjectToHfDataset(collidingSameFolder, {
      repo,
      token: TOKEN,
      uploadAudio: false,
      projectId: collidingSameFolder.id,
    });
    expect(col1.success).toBe(false);
    expect(col1.collision).toBe(true);
    expect(col1.suggestedFolder).toBe('reciters/القارئ_التجريبي_2');

    // Uploading to suggestedFolder succeeds cleanly without touching original project.
    const uploadedNew = await uploadProjectToHfDataset(collidingSameFolder, {
      repo,
      token: TOKEN,
      targetFolder: col1.suggestedFolder,
      uploadAudio: false,
      projectId: collidingSameFolder.id,
    });
    expect(uploadedNew.success).toBe(true);
    expect(uploadedNew.folder).toBe('reciters/القارئ_التجريبي_2');

    const cloudList = await fetchCloudProjects(repo);
    expect(cloudList.map(p => p.folder)).toContain('reciters/القارئ_التجريبي');
    expect(cloudList.map(p => p.folder)).toContain('reciters/القارئ_التجريبي_2');

    // Different reciter folder with colliding project_name:
    // keep testing to verify behavior in this repo.
    const col2 = await uploadProjectToHfDataset(colliding, {
      repo,
      token: TOKEN,
      uploadAudio: false,
      projectId: colliding.id,
    });
    expect(col2.collision).toBe(true);
  }, 60_000);

  it('fetches, imports, detects remote divergence, and pulls deltas cleanly', async () => {
    const list = await fetchCloudProjects(repo);
    const target = list.find(p => p.folder === 'reciters/القارئ_التجريبي');
    expect(target).toBeTruthy();

    // Import into a fresh local session ("client B").
    const ok = await openAndImportHfProject(target!);
    expect(ok).toBe(true);
    const clientB: AlignerProject = JSON.parse(JSON.stringify(projectStore.project));
    expect(clientB.settings.cloud_origin).toBe(true);
    expect(clientB.settings.cloud_folder).toBe('reciters/القارئ_التجريبي');
    expect(clientB.surahs.map(s => s.surah_number)).toEqual([1, 114]);

    // Client B checking push/pull right after import must see zero false conflicts.
    const afterImportPush = await uploadProjectToHfDataset(clientB, {
      repo,
      token: TOKEN,
      uploadAudio: true,
      projectId: clientB.settings.cloud_project_id,
    });
    expect(afterImportPush.success).toBe(true);
    expect(afterImportPush.upToDate).toBe(true);

    // Client A edits surah 114 and pushes -> HF moves ahead.
    pushedProject.surahs[1].ayahs[0].segments[0].words[0].word = 'أَعُوذُ';
    const clientAPush = await uploadProjectToHfDataset(pushedProject, {
      repo,
      token: TOKEN,
      uploadAudio: false,
      projectId: pushedProject.id,
    });
    expect(clientAPush.success).toBe(true);

    // Client B edits surah 114 locally (creating a real divergence) and tries to push: MUST BE BLOCKED!
    clientB.surahs[1].ayahs[0].segments[0].words[0].word = 'مِنْ';
    const blockedPush = await uploadProjectToHfDataset(clientB, {
      repo,
      token: TOKEN,
      uploadAudio: false,
      projectId: clientB.settings.cloud_project_id,
    });
    expect(blockedPush.success).toBe(false);
    expect(blockedPush.conflict).toBe(true);

    // Client B pulls -> asks for decision because clientB has local edits.
    const ask = await syncProjectFromHf(clientB, { repo, token: TOKEN });
    expect(ask.needsDecision).toBe(true);

    // Client B chooses discard -> pulls only changed surah 114.
    const pulled = await syncProjectFromHf(clientB, { repo, token: TOKEN, strategy: 'discard' });
    expect(pulled.success).toBe(true);
    expect(pulled.downloaded).toBe(1);
    expect(clientB.surahs[1].ayahs[0].segments[0].words[0].word).toBe('أَعُوذُ');

    // Now Client B edits surah 1 and pushes cleanly!
    clientB.surahs[0].ayahs[0].segments[0].words[0].word = 'الرَّحْمَٰنِ';
    const pushAfterPull = await uploadProjectToHfDataset(clientB, {
      repo,
      token: TOKEN,
      uploadAudio: false,
      projectId: clientB.settings.cloud_project_id,
    });
    expect(pushAfterPull.success).toBe(true);
    expect(pushAfterPull.uploadedFiles).toEqual([
      'reciters/القارئ_التجريبي/json/001.json',
      'projects.json',
    ]);
  }, 60_000);

  it('deletes a single project then the final project + manifest cleanly', async () => {
    const list = await fetchCloudProjects(repo);
    expect(list.length).toBeGreaterThanOrEqual(2);

    const dropSecondary = list.find(p => p.folder === 'reciters/القارئ_التجريبي_2');
    expect(dropSecondary).toBeTruthy();
    const del1 = await deleteHfProject(dropSecondary!, repo);
    expect(del1.success).toBe(true);

    const remaining = await fetchCloudProjects(repo);
    expect(remaining.some(p => p.folder === 'reciters/القارئ_التجريبي_2')).toBe(false);
    expect(remaining.some(p => p.folder === 'reciters/القارئ_التجريبي')).toBe(true);
  }, 40_000);
});
