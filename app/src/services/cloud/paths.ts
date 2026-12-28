/** Folder and file names inside a dataset. */
import type { AlignerProject, CloudReciterProject } from '../../types/aligner';

export function stripFolderSlashes(value: string): string {
  return value.replace(/^\/+|\/+$/g, '');
}

function firstNonEmptyString(...values: Array<string | null | undefined>): string {
  for (const value of values) {
    const trimmed = typeof value === 'string' ? value.trim() : '';
    if (trimmed.length > 0) return trimmed;
  }
  return '';
}

function sanitizeFolderSegment(value: string): string {
  return value
    .replace(/[^a-zA-Z0-9_\u0600-\u06FF\s-]/g, '')
    .trim()
    .replace(/\s+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '');
}

/**
 * Resolves the target Hugging Face folder for a project, ignoring blank
 * optional fields such as `reciter: ""` and safely sanitizing project names.
 */
export function resolveTargetFolder(
  project: AlignerProject | null | undefined,
  targetFolderOverride?: string,
): string {
  if (!project) {
    throw new Error('No active project selected. Open or create a project before uploading.');
  }
  const explicit = stripFolderSlashes(targetFolderOverride?.trim() ?? '');
  if (explicit.length > 0) return explicit;

  const linked = stripFolderSlashes(project.settings?.cloud_folder?.trim() ?? '');
  if (linked.length > 0) return linked;

  const candidates = [
    project.reciter,
    project.settings?.reciter_name,
    project.project_name,
    project.id,
  ];
  for (const candidate of candidates) {
    const trimmed = typeof candidate === 'string' ? candidate.trim() : '';
    if (trimmed.length === 0) continue;
    const sanitized = sanitizeFolderSegment(trimmed);
    if (sanitized.length > 0) return `reciters/${sanitized}`;
  }
  if (firstNonEmptyString(...candidates).length > 0) {
    return 'reciters/project';
  }
  throw new Error('Please open a named project or choose a target folder before uploading.');
}

/** Path relative to the project folder, or null when it lives elsewhere. */
export function relativeToFolder(path: string, folder: string): string | null {
  const prefix = folder.length > 0 ? `${folder}/` : '';
  if (prefix.length > 0 && !path.startsWith(prefix)) return null;
  return path.slice(prefix.length);
}

/** Folder names may contain spaces or Arabic; encode each path segment once. */
export function encodeRepoPath(path: string): string {
  return stripFolderSlashes(path)
    .split('/')
    .filter(segment => segment.length > 0)
    .map(segment => encodeURIComponent(segment))
    .join('/');
}

/** An empty folder is a real place: a dataset whose files sit at its root. */
export function cloudProjectFolder(project: CloudReciterProject): string {
  return stripFolderSlashes(project.folder ?? project.id ?? '');
}

export function labelFromFolder(folder: string, fallback: string): string {
  const label = folder.split('/').filter(Boolean).pop() ?? fallback;
  return label.replace(/[_-]+/g, ' ').trim() || fallback;
}

export function uniqueFolderCandidate(
  folder: string,
  projects: CloudReciterProject[],
  occupiedFolders: Set<string> = new Set(),
): string {
  const taken = new Set<string>(occupiedFolders);
  for (const project of projects) {
    const clean = stripFolderSlashes(project.folder || '').toLowerCase();
    if (clean) taken.add(clean);
  }
  let suffix = 2;
  let candidate = `${folder}_${suffix}`;
  while (taken.has(candidate.toLowerCase())) {
    suffix++;
    candidate = `${folder}_${suffix}`;
  }
  return candidate;
}

export function paddedSurah(number: number): string {
  return String(number).padStart(3, '0');
}

export function jsonRelativePath(number: number): string {
  return `json/${paddedSurah(number)}.json`;
}

export function peaksRelativePath(number: number): string {
  return `peaks/${paddedSurah(number)}.json`;
}

/** Join a repo folder and a relative path without producing a leading slash. */
export function repoPath(folder: string, relative: string): string {
  return folder.length > 0 ? `${folder}/${relative}` : relative;
}
