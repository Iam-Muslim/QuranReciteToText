/** Opens a project of a dataset as a new local project. */
import type { AlignerProject, CloudReciterProject } from '../../types/aligner';
import { createProject, isTauriEnvironment } from '../api';
import { safeProjectFileName, uniqueVaultFileName, vaultSave } from '../projectVault';
import { projectStore } from '../projectStore';
import { AUDIO_EXTENSION_PATTERN } from './audioFiles';
import { syncedHashesFor } from './fileHashes';
import {
  fetchCloudDocumentWithRetry,
  listRepoFiles,
  mapWithConcurrency,
  remoteHeadOid,
  type RepoFileEntry,
  throwIfAborted,
} from './hubRequests';
import { cloudProjectFolder, encodeRepoPath, labelFromFolder, paddedSurah, relativeToFolder } from './paths';
import { getHfRepo, getHfToken } from './settings';
import { parseCloudSurahDocument, type ParsedSurahDocument, surahFromDocument } from './surahDocuments';

export function cloudUrls(
  repo: string,
  folder: string,
  audioFormat: string,
  surahNumber: number,
  jsonRevision = 'main',
) {
  const prefix = `https://huggingface.co/datasets/${repo}/resolve`;
  const folderPath = folder ? `/${encodeRepoPath(folder)}` : '';
  const padded = String(surahNumber).padStart(3, '0');
  return {
    // Timings may be pinned to a commit during a pull; audio and peaks always
    // stream from the latest commit so later media updates are picked up.
    jsonUrl: `${prefix}/${encodeURIComponent(jsonRevision)}${folderPath}/json/${padded}.json`,
    peaksUrl: `${prefix}/main${folderPath}/peaks/${padded}.json`,
    audioUrl: audioFormat
      ? `${prefix}/main${folderPath}/audio/${padded}.${audioFormat}`
      : '',
  };
}

/** Manifest entries without available_surahs still open: inspect the folder. */
async function discoverSurahNumbers(repo: string, folder: string): Promise<number[]> {
  const files = await listRepoFiles(repo, undefined, folder);
  const numbers = new Set<number>();
  for (const file of files) {
    if (file.type !== 'file') continue;
    if (/(?:^|\/)peaks\/\d{1,3}\.json$/i.test(file.path)) continue;
    const match = file.path.match(/(?:^|\/)(\d{1,3})\.json$/i);
    if (!match) continue;
    const number = Number(match[1]);
    if (Number.isInteger(number) && number >= 1 && number <= 114) numbers.add(number);
  }
  return [...numbers].sort((a, b) => a - b);
}

async function discoverAudioFormat(repo: string, folder: string): Promise<string> {
  const files = await listRepoFiles(repo, undefined, folder);
  for (const file of files) {
    if (file.type !== 'file') continue;
    const match = new RegExp(`(?:^|/)audio/\\d{1,3}\\.(${AUDIO_EXTENSION_PATTERN})$`, 'i').exec(file.path);
    if (match) return match[1].toLowerCase();
  }
  return '';
}

function availableSurahNumbers(project: CloudReciterProject): number[] {
  return [...new Set(project.available_surahs ?? [])]
    .filter(number => Number.isInteger(number) && number >= 1 && number <= 114)
    .sort((a, b) => a - b);
}

export async function openAndImportHfProject(
  project: CloudReciterProject,
  onProgress?: (loaded: number, total: number) => void,
  signal?: AbortSignal,
): Promise<boolean> {
  throwIfAborted(signal);
  const repo = getHfRepo();
  const folder = cloudProjectFolder(project);
  const displayName = project.project_name?.trim() || labelFromFolder(folder, repo.split('/').pop() || repo);
  const reciter = project.reciter?.trim() || project.reciter_english?.trim() || '';
  const riwayah = project.riwayah?.trim() || 'Hafs';

  // Pin to the current remote HEAD so the tree listing and downloaded JSON belong
  // to the exact same commit snapshot for atomic future syncs and conflict checks.
  const remoteHead = await remoteHeadOid(repo, getHfToken()).catch(() => '');

  // Timings are the only files downloaded. Audio stays on Hugging Face and is
  // streamed by the studio (HTTP range) instead of being fetched in bulk.
  // One tree call also captures the object ids needed for cheap future syncs.
  let remoteFiles: RepoFileEntry[] = [];
  try {
    remoteFiles = await listRepoFiles(repo, getHfToken(), folder, remoteHead || undefined);
  } catch (error) {
    console.warn('Could not list the dataset before importing:', error);
  }
  const remoteJsonOids: Record<string, string> = {};
  const remoteAudioHashes: Record<string, string> = {};
  const remotePeakSurahs = new Set<number>();
  const remoteAudioFormats = new Map<number, string>();
  for (const file of remoteFiles) {
    if (file.type !== 'file') continue;
    const relative = relativeToFolder(file.path, folder);
    if (!relative) continue;
    const jsonMatch = /^json\/(\d{1,3})\.json$/i.exec(relative);
    if (jsonMatch && file.oid) remoteJsonOids[`json/${paddedSurah(Number(jsonMatch[1]))}.json`] = file.oid;
    const peakMatch = /^peaks\/(\d{1,3})\.json$/i.exec(relative);
    if (peakMatch) {
      const number = Number(peakMatch[1]);
      if (number >= 1 && number <= 114) remotePeakSurahs.add(number);
    }
    const audioMatch = new RegExp(`^audio/(\\d{1,3})\\.(${AUDIO_EXTENSION_PATTERN})$`, 'i').exec(relative);
    if (audioMatch) {
      remoteAudioFormats.set(Number(audioMatch[1]), audioMatch[2].toLowerCase());
      if (file.lfsOid) remoteAudioHashes[String(Number(audioMatch[1]))] = file.lfsOid;
    }
  }

  let surahNumbers = availableSurahNumbers(project);
  if (surahNumbers.length === 0) {
    surahNumbers = [...new Set(remoteFiles
      .map(file => relativeToFolder(file.path, folder))
      .map(relative => (relative ? /^json\/(\d{1,3})\.json$/i.exec(relative)?.[1] : undefined))
      .filter((value): value is string => Boolean(value))
      .map(Number)
      .filter(number => Number.isInteger(number) && number >= 1 && number <= 114))]
      .sort((a, b) => a - b);
  }
  if (surahNumbers.length === 0) surahNumbers = await discoverSurahNumbers(repo, folder);
  throwIfAborted(signal);
  if (surahNumbers.length === 0) {
    throw new Error(`Cloud project "${displayName}" contains no json/<surah>.json timings.`);
  }

  // The file list tells exactly which surahs have audio. A link to audio that
  // was never uploaded would fail to play and hide the "attach audio" prompt,
  // so the project-wide format is only a guess for when listing failed.
  const filesListed = remoteFiles.length > 0;
  let assumedAudioFormat = '';
  if (!filesListed) {
    assumedAudioFormat = (project.audio_format ?? '').toLowerCase() || await discoverAudioFormat(repo, folder);
  }
  throwIfAborted(signal);

  let loaded = 0;
  onProgress?.(0, surahNumbers.length);
  const surahs = await mapWithConcurrency(surahNumbers, 6, async surahNumber => {
    const audioFormat = filesListed ? remoteAudioFormats.get(surahNumber) ?? '' : assumedAudioFormat;
    const urls = cloudUrls(repo, folder, audioFormat, surahNumber, remoteHead || undefined);
    const streamUrls = cloudUrls(repo, folder, audioFormat, surahNumber);
    let document: ParsedSurahDocument;
    try {
      document = parseCloudSurahDocument(
        await fetchCloudDocumentWithRetry(urls.jsonUrl, signal),
        surahNumber,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Surah ${surahNumber} could not be imported: ${message}`);
    }
    loaded += 1;
    onProgress?.(loaded, surahNumbers.length);
    const waveformUrl = remotePeakSurahs.has(surahNumber) ? streamUrls.peaksUrl : undefined;
    return surahFromDocument(document, surahNumber, streamUrls.audioUrl, project.status, waveformUrl);
  }, signal);

  throwIfAborted(signal);

  // A legacy manifest entry has no project_id. The manifest's own id (or the
  // folder) is then the ownership token, so a re-export is a sync rather than a
  // foreign collision. New entries get a real project_id.
  const identity = project.project_id || project.id || folder;
  const syncedHashes = await syncedHashesFor(surahs);
  const projectData: AlignerProject = {
    id: identity,
    project_name: displayName,
    reciter,
    app_version: '2.0.0',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    settings: {
      snapping_tolerance_ms: 25,
      auto_save_interval_s: 30,
      ...(project.reciter_english ? { reciter_name: project.reciter_english } : {}),
      riwayah,
      cloud_origin: true,
      cloud_repo: repo,
      cloud_folder: folder,
      cloud_id: project.id,
      cloud_project_id: identity,
      cloud_commit_oid: remoteHead || project.last_commit,
      cloud_last_sync: new Date().toISOString(),
      cloud_synced_files: syncedHashes,
      cloud_remote_oids: remoteJsonOids,
      cloud_audio_hashes: remoteAudioHashes,
    },
    surahs,
  };
  if (isTauriEnvironment()) {
    // Rust allocates the project file, so importing never overwrites a local
    // project that happens to share the dataset's name.
    const created = await createProject(projectData.project_name, projectData);
    if (!created?.file) throw new Error('Could not create the imported project file.');
    projectData.file_name = created.file;
  } else {
    projectData.file_name = await uniqueVaultFileName(
      safeProjectFileName(projectData.project_name),
      projectData.created_at,
    );
    await vaultSave(projectData.file_name, projectData);
  }

  await projectStore.settlePendingEdits();
  projectStore.loadProject(projectData);
  projectStore.selectSurah(surahNumbers[0]);
  projectStore.currentTab.value = 'studio';
  return true;
}
