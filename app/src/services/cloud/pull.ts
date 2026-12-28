/** Brings the newer files of a dataset into the open project. */
import type { AlignerProject, SurahItem } from '../../types/aligner';
import { createProject, isTauriEnvironment } from '../api';
import { persistProjectAudio, safeProjectFileName, uniqueVaultFileName, vaultSave } from '../projectVault';
import { projectStore } from '../projectStore';
import { AUDIO_EXTENSION_PATTERN, extensionFromAudioPath } from './audioFiles';
import { cloudUrls } from './download';
import { gitBlobOid, remoteMatchesJsonBlob } from './fileHashes';
import {
  fetchCloudDocumentWithRetry,
  listRepoFiles,
  mapWithConcurrency,
  remoteHeadOid,
  type RepoFileEntry,
  throwIfAborted,
} from './hubRequests';
import { PROJECT_SWITCHED_MESSAGE, trackOpenProject } from './openProject';
import { jsonRelativePath, relativeToFolder, stripFolderSlashes } from './paths';
import { getHfRepo, getHfToken, normalizeHfRepoInput } from './settings';
import {
  canonicalSurahBlob,
  parseCloudSurahDocument,
  type ParsedSurahDocument,
  surahFromDocument,
} from './surahDocuments';

/**
 * Carries the audio of the local surah over to its freshly pulled timings, for
 * a surah whose audio was never uploaded.
 */
function keepLocalAudio(pulled: SurahItem, local: SurahItem): void {
  if (local.audio_file) pulled.audio_file = local.audio_file;
  if (local.audio_url) pulled.audio_url = local.audio_url;
  if (local.audio_embedded) pulled.audio_embedded = local.audio_embedded;
  if (pulled.audio_duration_seconds === undefined && local.audio_duration_seconds !== undefined) {
    pulled.audio_duration_seconds = local.audio_duration_seconds;
  }
  if (!pulled.peaks && !pulled.waveform_url) {
    if (local.peaks) pulled.peaks = local.peaks;
    if (local.waveform_url) pulled.waveform_url = local.waveform_url;
  }
}

export type CloudSyncStrategy = 'discard' | 'keep-local-copy';

export interface SyncHfProjectOptions {
  repo?: string;
  token?: string;
  /**
   * What to do when the linked project has local edits and the remote has newer
   * commits. Omit it to receive `needsDecision` and let the user choose.
   */
  strategy?: CloudSyncStrategy;
  abortSignal?: AbortSignal;
  onProgress?: (status: string) => void;
  onDownloadProgress?: (loaded: number, total: number) => void;
}

export interface SyncHfProjectResult {
  success: boolean;
  /** The remote HEAD already equals the last synced commit. */
  upToDate?: boolean;
  /** Local edits exist; call again with a `strategy`. */
  needsDecision?: boolean;
  localChanges?: boolean;
  added?: number;
  updated?: number;
  removed?: number;
  /** Number of timing JSON files actually downloaded. */
  downloaded?: number;
  /** File name of the copy made when keeping local edits. */
  copyFile?: string;
  commitOid?: string;
  error?: string;
}

function newProjectId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch (error) {
    console.warn('Could not use crypto.randomUUID:', error);
  }
  return `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/** Saves the current in-memory project as a new, unlinked local project. */
async function duplicateProjectSnapshot(project: AlignerProject): Promise<string> {
  const snapshot: AlignerProject = JSON.parse(JSON.stringify(project));
  snapshot.id = newProjectId();
  snapshot.project_name = `${project.project_name || 'Project'} (my version)`;
  snapshot.created_at = new Date().toISOString();
  snapshot.updated_at = snapshot.created_at;
  snapshot.file_name = undefined;
  if (snapshot.settings) {
    const settings = snapshot.settings as unknown as Record<string, unknown>;
    for (const key of [
      'cloud_origin',
      'cloud_folder',
      'cloud_repo',
      'cloud_id',
      'cloud_project_id',
      'cloud_commit_oid',
      'cloud_last_sync',
      'cloud_audio_hashes',
      'cloud_synced_files',
      'cloud_remote_oids',
    ]) {
      delete settings[key];
    }
  }

  if (isTauriEnvironment()) {
    const created = await createProject(snapshot.project_name, snapshot);
    if (!created?.file) throw new Error('Could not save a copy of the local project.');
    snapshot.file_name = created.file;
    return created.file;
  }

  const fileName = await uniqueVaultFileName(
    safeProjectFileName(snapshot.project_name),
    snapshot.created_at,
  );
  snapshot.file_name = fileName;
  await vaultSave(fileName, snapshot);
  // Keep playable session audio beside the copy too.
  await persistProjectAudio(fileName, project.surahs ?? []);
  return fileName;
}

/** True when the timings of `project` no longer match the hashes taken earlier. */
async function editedSince(project: AlignerProject, hashes: ReadonlyMap<number, string>): Promise<boolean> {
  const surahs = project.surahs ?? [];
  if (surahs.length !== hashes.size) return true;
  for (const surah of surahs) {
    if (await gitBlobOid(canonicalSurahBlob(surah)) !== hashes.get(surah.surah_number)) return true;
  }
  return false;
}

/**
 * Pulls newer commits from the linked dataset using git-style content hashes.
 *
 * Only timing JSON that actually changed is downloaded; audio is never fetched
 * (it keeps streaming from the Hub). When the local project also has edits the
 * caller gets `needsDecision` once, then chooses either to discard them or to
 * keep them as a separate local copy.
 */
export async function syncProjectFromHf(
  project: AlignerProject,
  options: SyncHfProjectOptions = {},
): Promise<SyncHfProjectResult> {
  const settings = project.settings;
  if (!settings?.cloud_origin || !settings.cloud_folder) {
    return { success: false, error: 'This project is not linked to a Hugging Face dataset yet. Publish it first.' };
  }

  const repo = normalizeHfRepoInput(options.repo ?? settings.cloud_repo ?? getHfRepo());
  const token = (options.token ?? getHfToken()).trim();
  const folder = stripFolderSlashes(settings.cloud_folder);
  const signal = options.abortSignal;
  const tracked = trackOpenProject(project);

  try {
    throwIfAborted(signal);
    options.onProgress?.('Checking the remote commit…');
    const head = await remoteHeadOid(repo, token);
    if (!head) return { success: false, error: 'The dataset has no commits yet.' };
    if (head === settings.cloud_commit_oid) {
      return { success: true, upToDate: true, commitOid: head };
    }

    options.onProgress?.('Listing remote timing files…');
    const remoteFiles = await listRepoFiles(repo, token, folder, head);
    const remoteJson = new Map<number, RepoFileEntry>();
    const remoteAudio = new Map<number, RepoFileEntry>();
    const remotePeaks = new Set<number>();
    for (const file of remoteFiles) {
      if (file.type !== 'file') continue;
      const relative = relativeToFolder(file.path, folder);
      if (!relative) continue;
      const jsonMatch = /^json\/(\d{1,3})\.json$/i.exec(relative);
      if (jsonMatch) {
        const number = Number(jsonMatch[1]);
        if (number >= 1 && number <= 114) remoteJson.set(number, file);
        continue;
      }
      const peakMatch = /^peaks\/(\d{1,3})\.json$/i.exec(relative);
      if (peakMatch) {
        const number = Number(peakMatch[1]);
        if (number >= 1 && number <= 114) remotePeaks.add(number);
        continue;
      }
      const audioMatch = new RegExp(`^audio/(\\d{1,3})\\.(${AUDIO_EXTENSION_PATTERN})$`, 'i').exec(relative);
      if (audioMatch) {
        const number = Number(audioMatch[1]);
        if (number >= 1 && number <= 114) remoteAudio.set(number, file);
      }
    }
    if (remoteJson.size === 0) {
      return { success: false, error: 'The remote folder has no timing JSON files.' };
    }

    const localByNumber = new Map(
      (project.surahs ?? []).map(surah => [surah.surah_number, surah] as const),
    );
    const recordedLocal = settings.cloud_synced_files ?? {};
    const recordedRemote = settings.cloud_remote_oids ?? {};
    const hasRecordedRemote = Object.keys(recordedRemote).length > 0;

    // If the repo HEAD moved solely because another project in the dataset was
    // updated, this project's remote folder is identical to our last snapshot.
    if (hasRecordedRemote) {
      let remoteProjectChanged = false;
      for (const [number, remote] of remoteJson) {
        const recorded = recordedRemote[jsonRelativePath(number)];
        if (!recorded || !remote.oid || recorded !== remote.oid) {
          remoteProjectChanged = true;
          break;
        }
      }
      if (!remoteProjectChanged) {
        for (const rel of Object.keys(recordedRemote)) {
          const match = /^json\/(\d{1,3})\.json$/i.exec(rel);
          if (match && !remoteJson.has(Number(match[1]))) {
            remoteProjectChanged = true;
            break;
          }
        }
      }
      if (!remoteProjectChanged) {
        const recordedAudio = settings.cloud_audio_hashes ?? {};
        for (const [number, remote] of remoteAudio) {
          if (remote.lfsOid && recordedAudio[String(number)] && recordedAudio[String(number)] !== remote.lfsOid) {
            remoteProjectChanged = true;
            break;
          }
        }
      }
      if (!remoteProjectChanged) {
        settings.cloud_commit_oid = head;
        projectStore.scheduleAutosave();
        await projectStore.saveActiveProject().catch(() => false);
        return { success: true, upToDate: true, commitOid: head };
      }
    }

    const localHashes = new Map<number, string>();
    const localBlobs = new Map<number, Blob>();
    await mapWithConcurrency([...localByNumber.values()], 6, async surah => {
      const blob = canonicalSurahBlob(surah);
      localBlobs.set(surah.surah_number, blob);
      localHashes.set(surah.surah_number, await gitBlobOid(blob));
      return surah.surah_number;
    }, signal);

    const remoteMatchByNumber = new Map<number, boolean>();
    for (const [number] of localByNumber) {
      const remote = remoteJson.get(number);
      const localBlob = localBlobs.get(number);
      if (remote && localBlob) {
        const check = await remoteMatchesJsonBlob(remote, localHashes.get(number) ?? '', localBlob);
        remoteMatchByNumber.set(number, check.matches);
      } else {
        remoteMatchByNumber.set(number, false);
      }
    }

    const isLocalDirty = (number: number): boolean => {
      const surah = localByNumber.get(number);
      if (!surah) return false;
      const localHash = localHashes.get(number) ?? '';
      const recorded = recordedLocal[jsonRelativePath(number)];
      if (recorded) return Boolean(localHash && localHash !== recorded);
      // No sync record (legacy project): matching the remote exactly is clean.
      return !remoteMatchByNumber.get(number);
    };

    const deletedLocally = Object.keys(recordedLocal).some(rel => {
      const match = /^json\/(\d{1,3})\.json$/i.exec(rel);
      return match ? !localByNumber.has(Number(match[1])) : false;
    });
    const localChanges = deletedLocally || [...localByNumber.keys()].some(isLocalDirty);
    if (localChanges && !options.strategy) {
      return { success: false, needsDecision: true, localChanges: true };
    }

    const plans = [...remoteJson.keys()]
      .sort((a, b) => a - b)
      .map(number => {
        const remote = remoteJson.get(number)!;
        const local = localByNumber.get(number);
        const recorded = recordedRemote[jsonRelativePath(number)];
        const remoteUnchanged = Boolean(recorded && remote.oid && recorded === remote.oid);
        const contentMatches = Boolean(local && remoteMatchByNumber.get(number));
        const dirty = isLocalDirty(number);
        // Keep local bytes when the remote has not moved and the local copy is
        // clean; otherwise fetch the authoritative remote content.
        const download = !local || (!contentMatches && (!remoteUnchanged || dirty));
        return { number, remote, local, download };
      });

    const toDownload = plans.filter(plan => plan.download);
    let loaded = 0;
    options.onDownloadProgress?.(0, toDownload.length);
    const documents = await mapWithConcurrency(toDownload, 6, async plan => {
      const url = cloudUrls(repo, folder, '', plan.number, head).jsonUrl;
      let document: ParsedSurahDocument;
      try {
        document = parseCloudSurahDocument(
          await fetchCloudDocumentWithRetry(url, signal),
          plan.number,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Surah ${plan.number} could not be synced: ${message}`);
      }
      loaded += 1;
      options.onDownloadProgress?.(loaded, toDownload.length);
      return { number: plan.number, document };
    }, signal);
    const documentByNumber = new Map(documents.map(item => [item.number, item.document] as const));
    if (!tracked.isStillOpen()) return { success: false, error: PROJECT_SWITCHED_MESSAGE };

    // The studio stays usable during the download. Edits made meanwhile are
    // local edits like any other: ask before replacing them.
    if (!options.strategy && await editedSince(project, localHashes)) {
      return { success: false, needsDecision: true, localChanges: true };
    }

    // Copy first: the steps below change the local surahs in place.
    let copyFile: string | undefined;
    if (options.strategy === 'keep-local-copy' && localChanges) {
      options.onProgress?.('Saving your current version as a separate project…');
      copyFile = await duplicateProjectSnapshot(project);
    }

    const newSurahs: SurahItem[] = [];
    const newSynced: Record<string, string> = {};
    const newRemoteOids: Record<string, string> = {};
    for (const plan of plans) {
      // Only audio that really is on the Hub may replace the local source.
      const audioFormat = extensionFromAudioPath(remoteAudio.get(plan.number)?.path);
      const urls = cloudUrls(repo, folder, audioFormat, plan.number);
      const audioUrl = urls.audioUrl;
      const waveformUrl = remotePeaks.has(plan.number) ? urls.peaksUrl : undefined;
      const document = documentByNumber.get(plan.number);
      let surah: SurahItem;
      if (document) {
        surah = surahFromDocument(document, plan.number, audioUrl, plan.local?.status, waveformUrl);
        if (!audioUrl && plan.local) keepLocalAudio(surah, plan.local);
      } else if (plan.local) {
        surah = plan.local;
        if (audioUrl) surah.audio_url = audioUrl;
        if (waveformUrl && !surah.peaks) surah.waveform_url = waveformUrl;
      } else {
        continue;
      }
      newSurahs.push(surah);
      const hash = document
        ? await gitBlobOid(canonicalSurahBlob(surah))
        : (localHashes.get(plan.number) ?? '');
      if (hash) newSynced[jsonRelativePath(plan.number)] = hash;
      if (plan.remote.oid) newRemoteOids[jsonRelativePath(plan.number)] = plan.remote.oid;
    }

    if (!tracked.isStillOpen()) return { success: false, error: PROJECT_SWITCHED_MESSAGE, copyFile };

    options.onProgress?.('Applying remote changes…');
    const now = new Date().toISOString();
    project.surahs = newSurahs;
    // Undo steps point at the words that were just replaced.
    projectStore.clearHistory();
    project.updated_at = now;
    if (!project.settings) {
      project.settings = { snapping_tolerance_ms: 25, auto_save_interval_s: 30 };
    }
    const nextSettings = project.settings;
    nextSettings.cloud_origin = true;
    nextSettings.cloud_repo = repo;
    nextSettings.cloud_folder = folder;
    nextSettings.cloud_commit_oid = head;
    nextSettings.cloud_last_sync = now;
    nextSettings.cloud_synced_files = newSynced;
    nextSettings.cloud_remote_oids = newRemoteOids;

    const audioHashes: Record<string, string> = { ...(nextSettings.cloud_audio_hashes ?? {}) };
    for (const key of Object.keys(audioHashes)) {
      if (!remoteJson.has(Number(key))) delete audioHashes[key];
    }
    for (const [number, file] of remoteAudio) {
      if (file.lfsOid) audioHashes[String(number)] = file.lfsOid;
    }
    nextSettings.cloud_audio_hashes = audioHashes;

    const activeNumber = projectStore.activeSurahNumber.value;
    if (activeNumber !== null && !remoteJson.has(activeNumber) && newSurahs.length > 0) {
      projectStore.selectSurah(newSurahs[0].surah_number);
    }

    projectStore.scheduleAutosave();
    await projectStore.saveActiveProject();

    return {
      success: true,
      added: plans.filter(plan => !plan.local).length,
      updated: toDownload.filter(plan => Boolean(plan.local)).length,
      removed: [...localByNumber.keys()].filter(number => !remoteJson.has(number)).length,
      downloaded: toDownload.length,
      copyFile,
      commitOid: head,
    };
  } catch (error) {
    if (signal?.aborted) return { success: false, error: 'Sync cancelled.' };
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
