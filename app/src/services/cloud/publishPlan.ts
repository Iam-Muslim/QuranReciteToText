/** Works out what a publish would change, without sending anything. */
import { type CommitOperation, createRepo } from '@huggingface/hub';
import type { AlignerProject, CloudReciterProject, SurahItem } from '../../types/aligner';
import { getLocalFileSizes } from '../api';
import {
  AUDIO_EXTENSION_PATTERN,
  getSurahAudioBlob,
  hostedAudioExtension,
  inferAudioFormat,
  probeSurahAudioMetadata,
} from './audioFiles';
import type { UploadProgress } from './commitProgress';
import { verifyHfConnection } from './connection';
import { gitBlobOid, remoteMatchesJsonBlob, sha256Hex } from './fileHashes';
import {
  isAbortError,
  listRepoFiles,
  mapWithConcurrency,
  remoteHeadOid,
  type RepoFileEntry,
} from './hubRequests';
import {
  discoverOccupiedFolders,
  type ManifestDocument,
  readManifestDocument,
  replaceManifestEntry,
  serializeManifest,
} from './manifest';
import {
  jsonRelativePath,
  labelFromFolder,
  paddedSurah,
  peaksRelativePath,
  relativeToFolder,
  repoPath,
  resolveTargetFolder,
  stripFolderSlashes,
  uniqueFolderCandidate,
} from './paths';
import { DEFAULT_HF_REPO, getHfRepo, getHfToken, normalizeHfRepoInput } from './settings';
import { canonicalPeaksBlob, canonicalSurahBlob } from './surahDocuments';

export interface UploadHfProjectOptions {
  overwrite?: boolean;
  targetFolder?: string;
  commitMessage?: string;
  repo?: string;
  token?: string;
  uploadAudio?: boolean;
  audioFormat?: string;
  /** Stable local identity; prevents two same-named projects from sharing a folder. */
  projectId?: string;
  /** Remote HEAD captured at the last successful sync. */
  expectedParentCommit?: string;
  /** Commit anyway when the remote HEAD moved (last writer wins). */
  force?: boolean;
  abortSignal?: AbortSignal;
  onProgress?: (status: string) => void;
  onUploadProgress?: (progress: UploadProgress) => void;
}

/** Smallest possible identity for a local project, used for manifest entries. */
function identityOf(project: AlignerProject): string {
  // An imported cloud project keeps the remote identity; a local project uses
  // its generated id. Both are copied into settings on first publish.
  return project.settings?.cloud_project_id || project.id || '';
}

export interface HfSyncPlanItem {
  path: string;
  action: 'add' | 'modify' | 'delete' | 'unchanged';
  kind: 'json' | 'peaks' | 'audio' | 'manifest';
  bytes: number;
}

export interface HfUploadPlan {
  repo: string;
  folder: string;
  isCloudOrigin: boolean;
  remoteChecked: boolean;
  repoExists: boolean;
  headCommit: string;
  timingsBytes: number;
  peaksBytes: number;
  audioBytes: number;
  manifestBytes: number;
  totalUploadBytes: number;
  uploadFileCount: number;
  deleteFileCount: number;
  skippedFileCount: number;
  upToDate: boolean;
  collision?: {
    folder: string;
    suggestedFolder: string;
    existingProject?: CloudReciterProject;
    message: string;
  };
  conflict?: {
    changedCount: number;
    message: string;
  };
  error?: string;
  items: HfSyncPlanItem[];
}

export interface PreviewHfUploadOptions {
  repo?: string;
  token?: string;
  targetFolder?: string;
  projectId?: string;
  uploadAudio?: boolean;
  overwrite?: boolean;
  abortSignal?: AbortSignal;
}

interface ManifestLookupResult {
  existingIndex: number;
  existingEntry?: CloudReciterProject;
  collisionError?: string;
  suggestedFolder?: string;
}

export function resolveManifestProjectMatch(
  manifest: CloudReciterProject[],
  folder: string,
  projectNameInput: string | undefined,
  projectId: string,
  isCloudOrigin: boolean,
  cloudFolderSetting: string | undefined,
  explicitTargetFolder: boolean,
  overwrite: boolean,
): ManifestLookupResult {
  const folderKey = folder.toLowerCase();
  const nameKey = (projectNameInput ?? '').trim().toLowerCase();
  const existingIndex = manifest.findIndex(entry =>
    entry.folder.toLowerCase() === folderKey
    || entry.id.toLowerCase() === folderKey
    || (Boolean(projectId) && entry.project_id === projectId)
    // A new local project must never silently reuse an existing project's
    // display name on its default folder; once an explicit new targetFolder
    // (such as suggestedFolder) is chosen, allow publishing there cleanly.
    || (!explicitTargetFolder && nameKey.length > 0 && (entry.project_name ?? '').trim().toLowerCase() === nameKey));
  const existingEntry = existingIndex >= 0 ? manifest[existingIndex] : undefined;

  if (!overwrite && existingEntry) {
    const sameProject = Boolean(
      (projectId && (
        existingEntry.project_id === projectId
        || existingEntry.id === projectId
        || existingEntry.folder === projectId
      ))
      // A legacy linked project owns its folder even before project_id existed.
      || (isCloudOrigin
        && cloudFolderSetting === folder
        && !existingEntry.project_id),
    );
    if (!sameProject) {
      return {
        existingIndex,
        existingEntry,
        suggestedFolder: uniqueFolderCandidate(folder, manifest),
        collisionError: `"${existingEntry.project_name || existingEntry.folder}" already exists in this dataset. Publish to a new folder instead of overwriting it.`,
      };
    }
  }

  return { existingIndex, existingEntry };
}

function collectChangedRemoteJsonPaths(
  jsonFiles: ReadonlyArray<{ surah: SurahItem; path: string }>,
  currentNumbers: ReadonlySet<number>,
  folder: string,
  isCloudOrigin: boolean,
  recordedRemoteOids: Record<string, string>,
  remoteByPath: ReadonlyMap<string, RepoFileEntry>,
  remoteJsonMatches: ReadonlyMap<string, boolean>,
): string[] {
  const hasRecordedSnapshot = Object.keys(recordedRemoteOids).length > 0;
  const changedOnRemote: string[] = [];

  for (const file of jsonFiles) {
    const rel = jsonRelativePath(file.surah.surah_number);
    const remote = remoteByPath.get(file.path);
    const recorded = recordedRemoteOids[rel];
    if (!remote) {
      if (recorded) changedOnRemote.push(file.path);
      continue;
    }
    if (remoteJsonMatches.get(file.path)) continue;
    if (!remote.oid) continue;
    if (recorded ? recorded !== remote.oid : (isCloudOrigin && hasRecordedSnapshot)) {
      changedOnRemote.push(file.path);
    }
  }

  if (hasRecordedSnapshot) {
    for (const remote of remoteByPath.values()) {
      const rel = relativeToFolder(remote.path, folder);
      const match = rel ? /^json\/(\d{1,3})\.json$/i.exec(rel) : null;
      if (!match) continue;
      const number = Number(match[1]);
      if (currentNumbers.has(number)) continue;
      const recorded = recordedRemoteOids[jsonRelativePath(number)];
      if (!recorded || (remote.oid && recorded !== remote.oid)) {
        changedOnRemote.push(remote.path);
      }
    }
  }

  return changedOnRemote;
}

export async function buildManifestEntryUpdate(params: {
  project: AlignerProject;
  folder: string;
  repo: string;
  audioFormat: string;
  surahNumbers: number[];
  manifestDocument: ManifestDocument;
  existingIndex: number;
  existingEntry?: CloudReciterProject;
  hasContentOperations: boolean;
  projectId: string;
}) {
  const {
    project,
    folder,
    repo,
    audioFormat,
    surahNumbers,
    manifestDocument,
    existingIndex,
    existingEntry,
    hasContentOperations,
    projectId,
  } = params;

  const manifest = [...manifestDocument.entries];
  const projectName = project.project_name?.trim()
    || labelFromFolder(folder, repo.split('/').filter(Boolean).pop() || 'Recitation');
  const reciter = project.reciter?.trim() || project.settings?.reciter_name?.trim() || '';
  const riwayah = project.settings?.riwayah?.trim() || 'Hafs';
  const configuredEnglish = project.settings?.reciter_name?.trim();
  const reciterEnglish = configuredEnglish && (configuredEnglish !== reciter || Boolean(existingEntry?.reciter_english))
    ? configuredEnglish
    : existingEntry?.reciter_english;
  const now = new Date().toISOString();
  const entry: CloudReciterProject = {
    id: stripFolderSlashes(folder).replace(/^reciters\//, ''),
    ...(projectId ? { project_id: projectId } : {}),
    ...(existingEntry?.last_commit ? { last_commit: existingEntry.last_commit } : {}),
    project_name: projectName,
    reciter,
    ...(reciterEnglish ? { reciter_english: reciterEnglish } : {}),
    riwayah,
    folder,
    audio_format: audioFormat,
    available_surahs: surahNumbers,
    total_surahs: surahNumbers.length,
    description: 'Aligned with Quran Recite Studio.',
    created_at: existingEntry?.created_at ?? existingEntry?.updated_at ?? now,
    // Only bump the timestamp when something really changed; otherwise the
    // serialized manifest stays byte-identical and can be skipped.
    updated_at: existingEntry?.updated_at ?? now,
  };

  const metadataChanged = !existingEntry
    || existingEntry.project_name !== entry.project_name
    || existingEntry.reciter !== entry.reciter
    || (existingEntry.reciter_english ?? '') !== (entry.reciter_english ?? '')
    || existingEntry.riwayah !== entry.riwayah
    || (existingEntry.audio_format ?? '') !== (entry.audio_format ?? '')
    || (existingEntry.folder ?? '') !== entry.folder
    || (existingEntry.project_id ?? '') !== (entry.project_id ?? '')
    || JSON.stringify(existingEntry.available_surahs ?? []) !== JSON.stringify(entry.available_surahs ?? []);
  if (hasContentOperations || metadataChanged) entry.updated_at = new Date().toISOString();

  if (existingIndex >= 0) {
    manifest[existingIndex] = replaceManifestEntry(manifest[existingIndex], { ...manifest[existingIndex], ...entry });
  } else {
    manifest.push(entry);
  }

  const manifestText = serializeManifest(manifestDocument, manifest);
  const manifestContent = new Blob([manifestText], { type: 'application/json' });
  // Skip untouched manifests (even if an external tool formatted projects.json
  // with different whitespace/key ordering) whenever no files or metadata changed.
  const shouldWriteManifest = (manifestDocument.raw === null || hasContentOperations || metadataChanged)
    && manifestDocument.raw !== manifestText;

  return { entry, riwayah, manifestContent, shouldWriteManifest };
}

export function remoteFolderFilesMatch(
  beforeByPath: ReadonlyMap<string, RepoFileEntry>,
  afterFiles: ReadonlyArray<RepoFileEntry>,
): boolean {
  const afterByPath = new Map(
    afterFiles
      .filter(file => file.type === 'file')
      .map(file => [file.path, file] as const),
  );
  if (beforeByPath.size !== afterByPath.size) return false;
  for (const [path, prev] of beforeByPath) {
    const next = afterByPath.get(path);
    if (!next) return false;
    if ((prev.oid ?? '') !== (next.oid ?? '') || (prev.lfsOid ?? '') !== (next.lfsOid ?? '') || prev.size !== next.size) {
      return false;
    }
  }
  return true;
}

function emptyUploadPlan(repo: string, folder: string, isCloudOrigin: boolean, error?: string): HfUploadPlan {
  return {
    repo: repo || DEFAULT_HF_REPO,
    folder,
    isCloudOrigin,
    remoteChecked: false,
    repoExists: false,
    headCommit: '',
    timingsBytes: 0,
    peaksBytes: 0,
    audioBytes: 0,
    manifestBytes: 0,
    totalUploadBytes: 0,
    uploadFileCount: 0,
    deleteFileCount: 0,
    skippedFileCount: 0,
    upToDate: false,
    ...(error ? { error } : {}),
    items: [],
  };
}

interface PlannedAudio {
  surah: SurahItem;
  ext: string;
  hosted: boolean;
  size: number;
  blob?: Blob;
  hash?: string;
}

interface PreparedCommitPlan {
  repo: string;
  folder: string;
  token: string;
  projectId: string;
  isCloudOrigin: boolean;
  head: string;
  remoteChecked: boolean;
  repoExists: boolean;
  remoteError: string;
  surahNumbers: number[];
  currentNumbers: Set<number>;
  manifestDocument: ManifestDocument;
  existingIndex: number;
  existingEntry?: CloudReciterProject;
  remoteByPath: Map<string, RepoFileEntry>;
  jsonFiles: Array<{ surah: SurahItem; path: string; blob: Blob; hash: string }>;
  audioPlans: PlannedAudio[];
  desiredAudioPaths: Map<number, string>;
  audioFormat: string;
  deletePaths: string[];
  operations: CommitOperation[];
  operationsWithoutManifest: CommitOperation[];
  uploadedFiles: string[];
  skippedFiles: string[];
  manifestUpdate: Awaited<ReturnType<typeof buildManifestEntryUpdate>>;
  plan: HfUploadPlan;
}

export async function prepareCommitPlan(
  project: AlignerProject,
  options: UploadHfProjectOptions & { dryRun: boolean },
): Promise<PreparedCommitPlan> {
  const signal = options.abortSignal;
  const repo = normalizeHfRepoInput(options.repo ?? getHfRepo());
  const folder = resolveTargetFolder(project, options.targetFolder);
  const token = (options.token ?? getHfToken()).trim();
  const projectId = options.projectId ?? identityOf(project);
  const isCloudOrigin = Boolean(project.settings?.cloud_origin && project.settings?.cloud_folder);
  const surahs = project.surahs ?? [];
  const surahNumbers = surahs.map(surah => surah.surah_number).sort((a, b) => a - b);
  const currentNumbers = new Set(surahNumbers);

  let remoteChecked = false;
  let repoExists = false;
  let head = '';
  let manifestDocument: ManifestDocument = { entries: [], raw: null };
  let remoteFiles: RepoFileEntry[] = [];
  let remoteError = '';

  if (token.length > 0) {
    if (!options.dryRun) options.onProgress?.('Verifying Hugging Face access…');
    const [connection, headResult] = await Promise.all([
      verifyHfConnection(repo, token, signal),
      remoteHeadOid(repo, token, signal).then(
        value => ({ ok: true as const, value }),
        error => ({ ok: false as const, error }),
      ),
    ]);
    if (!connection.ok) {
      if (!options.dryRun) throw new Error(connection.error ?? 'Hugging Face connection failed.');
      remoteError = connection.error ?? 'Hugging Face connection failed.';
    } else {
      repoExists = connection.repoExists;
      remoteChecked = true;
      if (!repoExists && !options.dryRun) {
        options.onProgress?.(`Creating dataset ${repo}…`);
        try {
          await createRepo({ repo: { type: 'dataset', name: repo }, accessToken: token, visibility: 'public' });
          repoExists = true;
        } catch (createError) {
          const recheck = await verifyHfConnection(repo, token, signal);
          if (!recheck.repoExists) {
            const msg = createError instanceof Error ? createError.message : String(createError);
            throw new Error(`Dataset "${repo}" does not exist and could not be created: ${msg}`);
          }
          repoExists = true;
        }
      }
      if (repoExists) {
        if (!options.dryRun) options.onProgress?.('Reading the remote repository…');
        if (!headResult.ok) throw headResult.error;
        head = headResult.value;
        if (!options.dryRun && options.expectedParentCommit && head && options.expectedParentCommit !== head && !options.force) {
          return {
            repo, folder, token, projectId, isCloudOrigin, head, remoteChecked, repoExists, remoteError,
            surahNumbers, currentNumbers, manifestDocument, existingIndex: -1, remoteByPath: new Map(),
            jsonFiles: [], audioPlans: [], desiredAudioPaths: new Map(), audioFormat: '', deletePaths: [],
            operations: [], operationsWithoutManifest: [], uploadedFiles: [], skippedFiles: [],
            manifestUpdate: { entry: {} as CloudReciterProject, riwayah: 'Hafs', manifestContent: new Blob(), shouldWriteManifest: false },
            plan: {
              ...emptyUploadPlan(repo, folder, isCloudOrigin),
              remoteChecked: true, repoExists: true, headCommit: head,
              conflict: { changedCount: 1, message: 'The dataset changed since your last sync. Pull the remote changes first, or overwrite them explicitly.' },
            },
          };
        }
        [manifestDocument, remoteFiles] = await Promise.all([
          readManifestDocument(repo, token, head, signal),
          listRepoFiles(repo, token, folder, head, signal),
        ]);
      }
    }
  } else if (!options.dryRun) {
    throw new Error('A Hugging Face token with write permission is required in Dataset Settings.');
  }

  const manifest = manifestDocument.entries;
  const manifestMatch = remoteChecked && repoExists
    ? resolveManifestProjectMatch(
      manifest, folder, project.project_name, projectId, isCloudOrigin,
      project.settings?.cloud_folder, Boolean(options.targetFolder), Boolean(options.overwrite),
    )
    : { existingIndex: -1, existingEntry: undefined };

  const remoteByPath = new Map(
    remoteFiles.filter(file => file.type === 'file').map(file => [file.path, file] as const),
  );

  let collision: HfUploadPlan['collision'];
  if (manifestMatch.collisionError && manifestMatch.suggestedFolder) {
    collision = {
      folder,
      suggestedFolder: manifestMatch.suggestedFolder,
      existingProject: manifestMatch.existingEntry,
      message: manifestMatch.collisionError,
    };
  } else if (remoteChecked && repoExists && !isCloudOrigin && !options.overwrite && !manifestMatch.existingEntry && remoteByPath.size > 0) {
    const occupied = await discoverOccupiedFolders(repo, token, head, signal);
    occupied.add(folder.toLowerCase());
    collision = {
      folder,
      suggestedFolder: uniqueFolderCandidate(folder, manifest, occupied),
      message: `Folder "${folder}" already contains files on Hugging Face. Publish to a new folder instead of overwriting it.`,
    };
  }

  if (!options.dryRun) options.onProgress?.('Hashing local timings…');
  const jsonFiles = await mapWithConcurrency(surahs, 6, async surah => {
    const blob = canonicalSurahBlob(surah);
    return { surah, path: repoPath(folder, jsonRelativePath(surah.surah_number)), blob, hash: await gitBlobOid(blob) };
  }, signal);

  const peakFiles = (await mapWithConcurrency(surahs, 6, async surah => {
    const blob = canonicalPeaksBlob(surah);
    if (!blob) return null;
    return { surah, path: repoPath(folder, peaksRelativePath(surah.surah_number)), blob, hash: await gitBlobOid(blob) };
  }, signal)).filter((item): item is NonNullable<typeof item> => item !== null);

  if (!options.dryRun) options.onProgress?.('Comparing with published files…');
  const remoteJsonMatches = new Map<string, boolean>(
    await mapWithConcurrency(jsonFiles, 8, async file => [
      file.path,
      (await remoteMatchesJsonBlob(remoteByPath.get(file.path), file.hash, file.blob)).matches,
    ] as const, signal),
  );

  const recordedRemoteOids = project.settings?.cloud_remote_oids ?? {};
  const recordedSyncedFiles = project.settings?.cloud_synced_files ?? {};
  const changedOnRemote = remoteChecked && repoExists && !options.force
    ? collectChangedRemoteJsonPaths(jsonFiles, currentNumbers, folder, isCloudOrigin, recordedRemoteOids, remoteByPath, remoteJsonMatches)
    : [];
  const conflict = changedOnRemote.length > 0
    ? {
      changedCount: changedOnRemote.length,
      message: `Hugging Face has a newer version of this project (${changedOnRemote.length} file(s) changed on the dataset). Refetch the latest project before syncing your edits.`,
    }
    : undefined;

  const operations: CommitOperation[] = [];
  const uploadedFiles: string[] = [];
  const skippedFiles: string[] = [];
  const items: HfSyncPlanItem[] = [];
  let timingsBytes = 0;
  let peaksBytes = 0;
  let audioBytes = 0;

  for (const file of jsonFiles) {
    const rel = jsonRelativePath(file.surah.surah_number);
    const remote = remoteByPath.get(file.path);
    const unchanged = Boolean(
      remote && (
        remoteJsonMatches.get(file.path)
        || (recordedSyncedFiles[rel] === file.hash && recordedRemoteOids[rel] && recordedRemoteOids[rel] === remote.oid)
      ),
    );
    if (unchanged) {
      skippedFiles.push(file.path);
      items.push({ path: file.path, action: 'unchanged', kind: 'json', bytes: file.blob.size });
    } else {
      timingsBytes += file.blob.size;
      operations.push({ operation: 'addOrUpdate', path: file.path, content: file.blob });
      uploadedFiles.push(file.path);
      items.push({ path: file.path, action: remote ? 'modify' : 'add', kind: 'json', bytes: file.blob.size });
    }
  }

  const peakComparisons = await mapWithConcurrency(peakFiles, 8, async file => {
    const remote = remoteByPath.get(file.path);
    const matches = remote ? (await remoteMatchesJsonBlob(remote, file.hash, file.blob)).matches : false;
    return { file, remote, matches };
  }, signal);
  for (const { file, remote, matches } of peakComparisons) {
    if (matches) {
      skippedFiles.push(file.path);
      items.push({ path: file.path, action: 'unchanged', kind: 'peaks', bytes: file.blob.size });
    } else {
      peaksBytes += file.blob.size;
      operations.push({ operation: 'addOrUpdate', path: file.path, content: file.blob });
      uploadedFiles.push(file.path);
      items.push({ path: file.path, action: remote ? 'modify' : 'add', kind: 'peaks', bytes: file.blob.size });
    }
  }

  const localSizeByPath = new Map<string, number>();
  if (options.dryRun && options.uploadAudio) {
    const localPaths = Array.from(new Set(
      surahs.map(s => (s.audio_file ?? '').trim()).filter(p => p.length > 0),
    ));
    if (localPaths.length > 0) {
      const sizes = await getLocalFileSizes(localPaths).catch(() => []);
      localPaths.forEach((p, idx) => {
        const size = sizes[idx];
        if (typeof size === 'number' && Number.isFinite(size) && size > 0) {
          localSizeByPath.set(p, size);
        }
      });
    }
  }

  // A real upload reads whole recitations into memory; two at a time is enough.
  const audioPlans: PlannedAudio[] = options.uploadAudio
    ? await mapWithConcurrency(surahs, options.dryRun ? 6 : 2, async surah => {
      const hostedExt = hostedAudioExtension(surah, repo, folder);
      if (hostedExt) return { surah, ext: hostedExt, hosted: true, size: 0 };
      try {
        if (options.dryRun) {
          const knownSize = localSizeByPath.get((surah.audio_file ?? '').trim());
          const meta = await probeSurahAudioMetadata(surah, signal, knownSize);
          return { surah, ext: meta.ext, hosted: false, size: meta.size, blob: meta.blob };
        }
        options.onProgress?.(`Extracting audio for Surah ${paddedSurah(surah.surah_number)}…`);
        const audio = await getSurahAudioBlob(surah, signal);
        return { surah, ext: audio.ext, hosted: false, size: audio.size, blob: audio.blob, hash: await sha256Hex(audio.blob) };
      } catch (audioError) {
        if (isAbortError(audioError)) throw audioError;
        const remoteMatch = [...remoteByPath.values()].find(file => {
          const rel = relativeToFolder(file.path, folder);
          return rel ? new RegExp(`^audio/${paddedSurah(surah.surah_number)}\\.(${AUDIO_EXTENSION_PATTERN})$`, 'i').exec(rel) : null;
        });
        if (isCloudOrigin && remoteMatch) {
          const extMatch = /\.([^.]+)$/.exec(remoteMatch.path);
          if (extMatch) return { surah, ext: extMatch[1].toLowerCase(), hosted: true, size: 0 };
        }
        if (!options.dryRun) throw audioError;
        return { surah, ext: '', hosted: false, size: 0 };
      }
    }, signal)
    : [];

  const desiredAudioPaths = new Map<number, string>();
  const uploadedExtensions = new Set<string>();
  let hostedSkippedCount = 0;

  await mapWithConcurrency(audioPlans, 2, async plan => {
    if (!plan.ext || plan.hosted) return;
    const path = repoPath(folder, `audio/${paddedSurah(plan.surah.surah_number)}.${plan.ext}`);
    const remote = remoteByPath.get(path);
    const recorded = project.settings?.cloud_audio_hashes?.[String(plan.surah.surah_number)] ?? '';
    if (remote && remote.size === plan.size && (remote.lfsOid || recorded) && !plan.hash) {
      const blob = plan.blob ?? (await getSurahAudioBlob(plan.surah, signal)).blob;
      plan.hash = await sha256Hex(blob);
      if (!options.dryRun) plan.blob = blob;
    }
  }, signal);

  for (const plan of audioPlans) {
    if (!plan.ext) continue;
    const path = repoPath(folder, `audio/${paddedSurah(plan.surah.surah_number)}.${plan.ext}`);
    desiredAudioPaths.set(plan.surah.surah_number, path);
    uploadedExtensions.add(plan.ext);
    if (plan.hosted) {
      if (options.dryRun) {
        hostedSkippedCount++;
        items.push({ path, action: 'unchanged', kind: 'audio', bytes: 0 });
      }
      continue;
    }
    const remote = remoteByPath.get(path);
    const recorded = project.settings?.cloud_audio_hashes?.[String(plan.surah.surah_number)] ?? '';
    const unchanged = Boolean(
      remote && remote.size === plan.size && plan.hash && (
        (remote.lfsOid && remote.lfsOid === plan.hash)
        || (recorded === plan.hash)
      ),
    );
    if (unchanged) {
      skippedFiles.push(path);
      items.push({ path, action: 'unchanged', kind: 'audio', bytes: plan.size });
    } else {
      audioBytes += plan.size;
      if (plan.blob) operations.push({ operation: 'addOrUpdate', path, content: plan.blob });
      uploadedFiles.push(path);
      items.push({ path, action: remote ? 'modify' : 'add', kind: 'audio', bytes: plan.size });
    }
  }

  const folderPrefix = folder.length > 0 ? `${folder}/` : '';
  const deletePaths: string[] = [];
  for (const file of remoteFiles) {
    if (file.type !== 'file' || !folderPrefix || !file.path.startsWith(folderPrefix)) continue;
    const relPath = file.path.slice(folderPrefix.length);
    const match = /^(?:json|audio|peaks)\/(\d{1,3})\.[^/]+$/.exec(relPath);
    if (!match) continue;
    const number = Number(match[1]);
    const isAudio = relPath.startsWith('audio/');
    const isPeaks = relPath.startsWith('peaks/');
    if (!currentNumbers.has(number) || (isAudio && desiredAudioPaths.has(number) && desiredAudioPaths.get(number) !== file.path)) {
      deletePaths.push(file.path);
      operations.push({ operation: 'delete', path: file.path });
      items.push({ path: file.path, action: 'delete', kind: isAudio ? 'audio' : isPeaks ? 'peaks' : 'json', bytes: 0 });
    }
  }

  let audioFormat = '';
  if (uploadedExtensions.size > 1) {
    if (!options.dryRun) throw new Error('Uploaded audio files use different formats; normalize them before uploading.');
  } else if (uploadedExtensions.size === 1) {
    [audioFormat] = uploadedExtensions;
  } else if (manifestMatch.existingEntry) {
    audioFormat = manifestMatch.existingEntry.audio_format ?? '';
  } else if (options.audioFormat) {
    audioFormat = options.audioFormat.trim().toLowerCase();
  } else {
    audioFormat = inferAudioFormat(project);
  }

  const manifestUpdate = await buildManifestEntryUpdate({
    project, folder, repo, audioFormat, surahNumbers, manifestDocument,
    existingIndex: manifestMatch.existingIndex, existingEntry: manifestMatch.existingEntry,
    hasContentOperations: operations.length > 0, projectId,
  });

  const operationsWithoutManifest = [...operations];
  let manifestBytes = 0;
  if (manifestUpdate.shouldWriteManifest) {
    manifestBytes = manifestUpdate.manifestContent.size;
    operations.push({ operation: 'addOrUpdate', path: 'projects.json', content: manifestUpdate.manifestContent });
    uploadedFiles.push('projects.json');
    items.push({ path: 'projects.json', action: manifestDocument.raw === null ? 'add' : 'modify', kind: 'manifest', bytes: manifestBytes });
  }

  return {
    repo, folder, token, projectId, isCloudOrigin, head, remoteChecked, repoExists, remoteError,
    surahNumbers, currentNumbers, manifestDocument, existingIndex: manifestMatch.existingIndex,
    existingEntry: manifestMatch.existingEntry, remoteByPath, jsonFiles, audioPlans, desiredAudioPaths,
    audioFormat, deletePaths, operations, operationsWithoutManifest, uploadedFiles, skippedFiles, manifestUpdate,
    plan: {
      repo,
      folder,
      isCloudOrigin,
      remoteChecked,
      repoExists,
      headCommit: head,
      timingsBytes,
      peaksBytes,
      audioBytes,
      manifestBytes,
      totalUploadBytes: timingsBytes + peaksBytes + audioBytes + manifestBytes,
      uploadFileCount: uploadedFiles.length,
      deleteFileCount: deletePaths.length,
      skippedFileCount: skippedFiles.length + hostedSkippedCount,
      upToDate: remoteChecked && !collision && !conflict && uploadedFiles.length === 0 && deletePaths.length === 0,
      collision,
      conflict,
      ...(remoteError ? { error: remoteError } : {}),
      items,
    },
  };
}

/**
 * Dry-run Git diff & payload estimator: inspects remote file OIDs (no file
 * downloads) and local audio/timing sizes so the UI can show exact MB size
 * and collisions/conflicts before pressing Upload.
 */
export async function previewHfUploadPlan(
  project: AlignerProject | null | undefined,
  options: PreviewHfUploadOptions = {},
): Promise<HfUploadPlan> {
  let repo = '';
  let folder = '';
  const isCloudOrigin = Boolean(project?.settings?.cloud_origin && project?.settings?.cloud_folder);
  try {
    repo = normalizeHfRepoInput(options.repo ?? getHfRepo());
    folder = resolveTargetFolder(project, options.targetFolder);
    const prepared = await prepareCommitPlan(project as AlignerProject, { ...options, dryRun: true });
    return prepared.plan;
  } catch (error) {
    return emptyUploadPlan(repo, folder, isCloudOrigin, isAbortError(error) ? undefined : (error instanceof Error ? error.message : String(error)));
  }
}
