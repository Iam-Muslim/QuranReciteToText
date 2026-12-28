/** Renames and deletes projects of a dataset. */
import type { CommitOperation } from '@huggingface/hub';
import type { CloudReciterProject } from '../../types/aligner';
import { projectStore } from '../projectStore';
import { commitOperationsWithProgress } from './commitProgress';
import { listRepoFiles, remoteHeadOid } from './hubRequests';
import {
  buildCloudProjectsFromFilePaths,
  type ManifestDocument,
  readManifestDocument,
  replaceManifestEntry,
  serializeManifest,
} from './manifest';
import { cloudProjectFolder, stripFolderSlashes } from './paths';
import { getHfRepo, getHfToken, normalizeHfRepoInput } from './settings';

export interface DeleteCloudResult {
  success: boolean;
  deletedFiles: number;
  error?: string;
}

export interface RenameCloudInput {
  projectName: string;
  reciter?: string;
}

export interface RenameCloudResult {
  success: boolean;
  project?: CloudReciterProject;
  error?: string;
}

function resolveHfWriteCredentials(
  repoOverride?: string,
): { repo: string; token: string } | { error: string } {
  const repo = normalizeHfRepoInput(repoOverride ?? getHfRepo());
  const token = getHfToken().trim();
  if (token.length === 0) {
    return { error: 'A Hugging Face token with write permission is required.' };
  }
  return { repo, token };
}

function matchesCloudManifestEntry(
  entry: CloudReciterProject,
  project: CloudReciterProject,
  folder: string,
): boolean {
  return (
    stripFolderSlashes(entry.folder || entry.id) === folder
    || entry.id === project.id
    || Boolean(project.project_id && entry.project_id === project.project_id)
  );
}

function getLinkedActiveCloudProject(
  project: CloudReciterProject,
  folder: string,
  repo: string,
) {
  const active = projectStore.project;
  if (!active.settings) return null;
  // Two datasets may hold the same folder or project; only one is linked here.
  if (active.settings.cloud_repo && active.settings.cloud_repo !== repo) return null;
  const linked = (project.project_id && active.settings.cloud_project_id === project.project_id)
    || active.settings.cloud_folder === folder;
  return linked ? active : null;
}

async function flushActiveProjectChanges(active: { file_name?: string }) {
  if (active.file_name) {
    await projectStore.saveActiveProject().catch(() => false);
  } else {
    projectStore.scheduleAutosave();
  }
}

/**
 * Removes a whole project folder (timings + audio), its manifest entry, and the
 * manifest itself when it was the last project. Deletions are one commit.
 */
export async function deleteHfProject(
  project: CloudReciterProject,
  repoOverride?: string,
): Promise<DeleteCloudResult> {
  const creds = resolveHfWriteCredentials(repoOverride);
  if ('error' in creds) {
    return { success: false, deletedFiles: 0, error: creds.error };
  }
  const { repo, token } = creds;

  const folder = cloudProjectFolder(project);
  try {
    // One commit for reading and as the parent of the deletion: when someone
    // else publishes in between, the Hub refuses instead of losing their entry.
    const head = await remoteHeadOid(repo, token).catch(() => '');
    const files = await listRepoFiles(repo, token, undefined, head || undefined);
    const hasManifest = files.some(file => file.type === 'file' && file.path === 'projects.json');
    let manifest: ManifestDocument | null = null;
    if (hasManifest) {
      try {
        manifest = await readManifestDocument(repo, token, head || undefined);
      } catch (error) {
        console.warn('Could not parse projects.json before deleting; leaving it untouched:', error);
      }
    }

    const paths = files
      .filter(file => file.type === 'file')
      .map(file => file.path)
      .filter(path => {
        if (folder.length > 0) return path.startsWith(`${folder}/`);
        // Root-level single-project dataset.
        if (path === 'projects.json') return false;
        return /^(?:json|audio|peaks)\//.test(path) || /^\d{1,3}\.(?:json|mp3|wav|m4a|ogg|flac|aac|opus)$/i.test(path);
      });

    // Manifest change and file deletions belong to ONE commit: a failure must
    // never leave the index pointing at files that are already gone.
    const operations: CommitOperation[] = [];
    if (manifest) {
      const remaining = manifest.entries.filter(entry => !matchesCloudManifestEntry(entry, project, folder));
      if (remaining.length > 0) {
        operations.push({
          operation: 'addOrUpdate',
          path: 'projects.json',
          content: new Blob([serializeManifest(manifest, remaining)], { type: 'application/json' }),
        });
      } else if (hasManifest && !paths.includes('projects.json')) {
        paths.push('projects.json');
      }
    }
    for (const path of paths) operations.push({ operation: 'delete', path });
    if (operations.length === 0) return { success: true, deletedFiles: 0 };

    await commitOperationsWithProgress(
      repo,
      token,
      operations,
      `Delete ${project.project_name} [Quran Recite Studio]`,
      head || undefined,
    );

    const active = getLinkedActiveCloudProject(project, folder, repo);
    if (active?.settings) {
      delete active.settings.cloud_origin;
      delete active.settings.cloud_folder;
      delete active.settings.cloud_repo;
      delete active.settings.cloud_id;
      delete active.settings.cloud_project_id;
      delete active.settings.cloud_commit_oid;
      delete active.settings.cloud_last_sync;
      delete active.settings.cloud_audio_hashes;
      delete active.settings.cloud_synced_files;
      delete active.settings.cloud_remote_oids;
      await flushActiveProjectChanges(active);
    }
    return { success: true, deletedFiles: paths.length };
  } catch (error) {
    return {
      success: false,
      deletedFiles: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Updates a Hugging Face project's display name (and optionally reciter) in
 * `projects.json` using the configured write token, keeping any matching open
 * project in sync without touching its remote audio/timing folder.
 */
export async function renameHfProject(
  project: CloudReciterProject,
  updates: RenameCloudInput,
  repoOverride?: string,
): Promise<RenameCloudResult> {
  const creds = resolveHfWriteCredentials(repoOverride);
  if ('error' in creds) {
    return { success: false, error: creds.error };
  }
  const nextName = updates.projectName.trim();
  if (nextName.length === 0) {
    return { success: false, error: 'Project name cannot be empty.' };
  }

  const { repo, token } = creds;
  const folder = cloudProjectFolder(project);
  const prevName = (project.project_name || '').trim();
  const prevReciter = (project.reciter || '').trim();
  const nextReciter = updates.reciter !== undefined
    ? updates.reciter.trim()
    : (prevReciter && prevReciter === prevName ? nextName : (project.reciter ?? ''));
  if (nextName === prevName && nextReciter === prevReciter) {
    return { success: true, project: { ...project } };
  }

  try {
    const head = await remoteHeadOid(repo, token).catch(() => '');
    const manifestDoc = await readManifestDocument(repo, token, head || undefined);
    let manifest = manifestDoc.entries;
    if (manifestDoc.raw === null) {
      const files = await listRepoFiles(repo, token, undefined, head || undefined);
      manifest = buildCloudProjectsFromFilePaths(files.map(file => file.path), repo);
    }

    const existingIndex = manifest.findIndex(entry => matchesCloudManifestEntry(entry, project, folder));
    const base: CloudReciterProject = existingIndex >= 0 ? manifest[existingIndex] : { ...project };
    const now = new Date().toISOString();
    const updatedEntry: CloudReciterProject = {
      ...base,
      project_name: nextName,
      reciter: nextReciter,
      created_at: base.created_at ?? base.updated_at ?? now,
      updated_at: now,
    };
    if (updates.reciter !== undefined && base.reciter_english && base.reciter_english === prevReciter) {
      if (nextReciter.length > 0) updatedEntry.reciter_english = nextReciter;
      else delete updatedEntry.reciter_english;
    }

    replaceManifestEntry(base, updatedEntry);
    if (existingIndex >= 0) manifest[existingIndex] = updatedEntry;
    else manifest.push(updatedEntry);

    await commitOperationsWithProgress(
      repo,
      token,
      [{
        operation: 'addOrUpdate',
        path: 'projects.json',
        content: new Blob([serializeManifest(manifestDoc, manifest)], { type: 'application/json' }),
      }],
      `Rename ${project.project_name} to ${nextName} [Quran Recite Studio]`,
      head || undefined,
    );

    const active = getLinkedActiveCloudProject(project, folder, repo);
    if (active) {
      active.project_name = nextName;
      active.reciter = nextReciter;
      if (active.settings && (active.settings.reciter_name !== undefined || updates.reciter !== undefined)) {
        if (nextReciter) active.settings.reciter_name = nextReciter;
        else delete active.settings.reciter_name;
      }
      active.updated_at = now;
      await flushActiveProjectChanges(active);
    }

    return { success: true, project: updatedEntry };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
