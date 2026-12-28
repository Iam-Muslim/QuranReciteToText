/** Publishes the open project to its dataset folder. */
import type { CommitOutput } from '@huggingface/hub';
import type { AlignerProject, CloudReciterProject } from '../../types/aligner';
import { projectStore } from '../projectStore';
import { commitOperationsWithProgress } from './commitProgress';
import { isAbortError, listRepoFiles, remoteHeadOid } from './hubRequests';
import { readManifestDocument } from './manifest';
import { PROJECT_SWITCHED_MESSAGE, trackOpenProject } from './openProject';
import { jsonRelativePath, resolveTargetFolder } from './paths';
import {
  buildManifestEntryUpdate,
  prepareCommitPlan,
  remoteFolderFilesMatch,
  resolveManifestProjectMatch,
  type UploadHfProjectOptions,
} from './publishPlan';
import { getHfToken } from './settings';

export interface UploadCloudResult {
  success: boolean;
  folder: string;
  collision?: boolean;
  existingProject?: CloudReciterProject;
  suggestedFolder?: string;
  error?: string;
  uploadedFiles?: string[];
  deletedFiles?: string[];
  skippedFiles?: string[];
  commitOid?: string;
  /** Nothing differed from the remote; no commit was created. */
  upToDate?: boolean;
  /** Remote moved on since the last sync; nothing was committed. */
  conflict?: boolean;
}

function isCommitParentConflictError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const statusCode = (error as { statusCode?: number; status?: number } | null)?.statusCode
    ?? (error as { status?: number } | null)?.status;
  return statusCode === 409
    || statusCode === 412
    || /non-fast-forward|parentCommit|parent commit|precondition|conflict/i.test(message);
}

export async function uploadProjectToHfDataset(
  project: AlignerProject,
  options: UploadHfProjectOptions = {},
): Promise<UploadCloudResult> {
  let folder = '';
  const tracked = trackOpenProject(project);

  try {
    const token = (options.token ?? getHfToken()).trim();
    if (token.length === 0) {
      return {
        success: false,
        folder: '',
        error: 'A Hugging Face token with write permission is required in Dataset Settings.',
      };
    }

    folder = resolveTargetFolder(project, options.targetFolder);
    const signal = options.abortSignal;
    const prepared = await prepareCommitPlan(project, { ...options, token, dryRun: false });
    const {
      repo, projectId, isCloudOrigin, head, surahNumbers, currentNumbers,
      remoteByPath, jsonFiles, audioPlans, desiredAudioPaths, audioFormat,
      deletePaths, operations, operationsWithoutManifest, uploadedFiles, skippedFiles,
      plan,
    } = prepared;
    let { manifestUpdate } = prepared;
    folder = prepared.folder;

    if (!tracked.isStillOpen()) {
      return { success: false, folder, error: PROJECT_SWITCHED_MESSAGE };
    }
    if (plan.conflict) {
      return { success: false, folder, conflict: true, error: plan.conflict.message };
    }
    if (plan.collision) {
      return {
        success: false,
        collision: true,
        folder,
        existingProject: plan.collision.existingProject,
        suggestedFolder: plan.collision.suggestedFolder,
        error: plan.collision.message,
      };
    }

    const entry = manifestUpdate.entry;
    const riwayah = manifestUpdate.riwayah;
    const contentOpsCount = operationsWithoutManifest.length;

    let commitOid: string | undefined = head || undefined;
    let postCommitRemoteByPath = remoteByPath;
    if (operations.length > 0) {
      const commitMessage = options.commitMessage?.trim()
        || `${isCloudOrigin ? 'Sync' : 'Publish'} ${project.project_name}: ${uploadedFiles.length} updated, ${deletePaths.length} removed [Quran Recite Studio]`;
      options.onProgress?.(`Committing ${uploadedFiles.length} files and ${deletePaths.length} deletions…`);

      const commitWithOptionalRebase = async (): Promise<CommitOutput | undefined> => {
        try {
          return await commitOperationsWithProgress(
            repo, token, operations, commitMessage, head || undefined,
            signal, options.onUploadProgress, options.onProgress,
          );
        } catch (commitError) {
          if (!isCommitParentConflictError(commitError) || options.expectedParentCommit || !tracked.isStillOpen()) {
            throw commitError;
          }
          const latestHead = await remoteHeadOid(repo, token, signal);
          if (!latestHead || latestHead === head) throw commitError;
          const latestRemoteFiles = await listRepoFiles(repo, token, folder, latestHead, signal);
          if (!remoteFolderFilesMatch(remoteByPath, latestRemoteFiles)) throw commitError;

          const latestManifestDoc = await readManifestDocument(repo, token, latestHead, signal);
          const latestMatch = resolveManifestProjectMatch(
            latestManifestDoc.entries, folder, project.project_name, projectId, isCloudOrigin,
            project.settings?.cloud_folder, Boolean(options.targetFolder), Boolean(options.overwrite),
          );
          if (latestMatch.collisionError || !tracked.isStillOpen()) throw commitError;

          options.onProgress?.('Rebasing commit onto latest dataset HEAD…');
          manifestUpdate = await buildManifestEntryUpdate({
            project, folder, repo, audioFormat, surahNumbers,
            manifestDocument: latestManifestDoc,
            existingIndex: latestMatch.existingIndex,
            existingEntry: latestMatch.existingEntry,
            hasContentOperations: contentOpsCount > 0,
            projectId,
          });
          const rebasedOperations = manifestUpdate.shouldWriteManifest
            ? [...operationsWithoutManifest, { operation: 'addOrUpdate' as const, path: 'projects.json', content: manifestUpdate.manifestContent }]
            : operationsWithoutManifest;
          return commitOperationsWithProgress(
            repo, token, rebasedOperations, commitMessage, latestHead,
            signal, options.onUploadProgress, options.onProgress,
          );
        }
      };

      const result = await commitWithOptionalRebase();
      const urlCommitMatch = result?.commit?.url
        ? /\/commit\/([0-9a-f]{7,64})(?:[?#]|$)/i.exec(result.commit.url)
        : null;
      commitOid = result?.commit?.oid || urlCommitMatch?.[1] || commitOid;
      if (!commitOid || commitOid === head) {
        commitOid = (await remoteHeadOid(repo, token, signal).catch(() => '')) || commitOid;
      }
      if (commitOid) {
        try {
          const committedFiles = await listRepoFiles(repo, token, folder, commitOid, signal);
          if (committedFiles.length > 0) {
            postCommitRemoteByPath = new Map(
              committedFiles.filter(file => file.type === 'file').map(file => [file.path, file] as const),
            );
          }
        } catch (err) {
          console.warn('Could not refresh committed remote file oids:', err);
        }
      }
    } else {
      options.onProgress?.('Already up to date — nothing to upload.');
    }

    options.onProgress?.('Updating local sync metadata…');
    const applySyncMetadata = (target: AlignerProject) => {
      if (!target.settings) {
        target.settings = { snapping_tolerance_ms: 25, auto_save_interval_s: 30, riwayah };
      }
      target.settings.cloud_origin = true;
      target.settings.cloud_folder = folder;
      target.settings.cloud_repo = repo;
      target.settings.cloud_id = entry.id;
      target.settings.cloud_project_id = projectId || entry.id;
      target.settings.cloud_commit_oid = commitOid;
      target.settings.cloud_last_sync = new Date().toISOString();
      target.settings.cloud_synced_files = Object.fromEntries(
        jsonFiles.filter(file => file.hash).map(file => [jsonRelativePath(file.surah.surah_number), file.hash]),
      );
      target.settings.cloud_remote_oids = Object.fromEntries(
        jsonFiles
          .map(file => [jsonRelativePath(file.surah.surah_number), postCommitRemoteByPath.get(file.path)?.oid || file.hash || ''] as const)
          .filter(([, oid]) => oid.length > 0),
      );
      const audioHashes: Record<string, string> = { ...(target.settings.cloud_audio_hashes ?? {}) };
      for (const key of Object.keys(audioHashes)) {
        if (!currentNumbers.has(Number(key))) delete audioHashes[key];
      }
      for (const plan of audioPlans) {
        if (plan.hash) {
          audioHashes[String(plan.surah.surah_number)] = plan.hash;
        } else if (plan.hosted) {
          const path = desiredAudioPaths.get(plan.surah.surah_number);
          const remote = path ? postCommitRemoteByPath.get(path) : undefined;
          if (remote?.lfsOid) audioHashes[String(plan.surah.surah_number)] = remote.lfsOid;
        }
      }
      target.settings.cloud_audio_hashes = audioHashes;
    };

    if (tracked.isStillOpen()) {
      applySyncMetadata(project);
      projectStore.scheduleAutosave();
      await projectStore.saveActiveProject().catch(err => {
        console.warn('Could not immediately persist cloud sync metadata:', err);
        return false;
      });
    } else if (tracked.fileName) {
      // Another project is open now: link the uploaded project in its own file.
      await projectStore.updateStoredProject(tracked.fileName, applySyncMetadata).catch(err => {
        console.warn('Could not store cloud sync metadata:', err);
        return null;
      });
    }

    return {
      success: true,
      folder,
      uploadedFiles,
      skippedFiles,
      deletedFiles: deletePaths,
      commitOid,
      upToDate: operations.length === 0,
    };
  } catch (error) {
    if (options.abortSignal?.aborted || isAbortError(error)) {
      return { success: false, folder, error: 'Sync cancelled.' };
    }
    const message = error instanceof Error ? error.message : String(error);
    if (isCommitParentConflictError(error)) {
      return {
        success: false,
        folder,
        conflict: true,
        error: 'The dataset changed while publishing. Pull the remote changes, then publish again.',
      };
    }
    return { success: false, folder, error: message };
  }
}
