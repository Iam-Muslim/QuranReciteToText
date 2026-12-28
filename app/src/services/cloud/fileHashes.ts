/** File hashes, to know what changed without downloading it. */
import type { SurahItem } from '../../types/aligner';
import { mapWithConcurrency, type RepoFileEntry } from './hubRequests';
import { jsonRelativePath } from './paths';
import { canonicalSurahBlob } from './surahDocuments';

export async function sha256Hex(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest)).map(byte => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Compares a local timing JSON blob against a remote Hub tree entry, supporting
 * both regular Git blobs (`remote.oid` = blob SHA-1) and LFS/Xet-backed JSON
 * files (`remote.lfsOid` = content SHA-256, where `remote.oid` is a pointer).
 */
export async function remoteMatchesJsonBlob(
  remote: RepoFileEntry | undefined,
  localGitOid: string,
  localBlob: Blob,
  localSha256?: string,
): Promise<{ matches: boolean; sha256?: string }> {
  if (!remote) return { matches: false, sha256: localSha256 };
  if (localGitOid && remote.oid && remote.oid === localGitOid) {
    return { matches: true, sha256: localSha256 };
  }
  if (remote.lfsOid) {
    const digest = localSha256 ?? await sha256Hex(localBlob);
    return { matches: remote.lfsOid === digest, sha256: digest };
  }
  return { matches: false, sha256: localSha256 };
}

/**
 * Git's blob object id: SHA-1 of `blob <size>\0<content>`. Hugging Face reports
 * this exact value for small (non-LFS) files, so comparing it locally is a
 * byte-for-byte "is this file already on the remote?" check with no download.
 */
export async function gitBlobOid(blob: Blob): Promise<string> {
  try {
    const header = new TextEncoder().encode(`blob ${blob.size}\0`);
    const bytes = new Uint8Array(header.length + blob.size);
    bytes.set(header, 0);
    bytes.set(new Uint8Array(await blob.arrayBuffer()), header.length);
    const digest = await crypto.subtle.digest('SHA-1', bytes);
    return Array.from(new Uint8Array(digest)).map(byte => byte.toString(16).padStart(2, '0')).join('');
  } catch (error) {
    // No WebCrypto SHA-1: fall back to uploading instead of skipping wrongly.
    console.warn('Could not hash a timing file:', error);
    return '';
  }
}

export async function syncedHashesFor(surahs: SurahItem[]): Promise<Record<string, string>> {
  const entries = await mapWithConcurrency(surahs, 6, async surah => {
    const hash = await gitBlobOid(canonicalSurahBlob(surah));
    return [jsonRelativePath(surah.surah_number), hash] as const;
  });
  const hashes: Record<string, string> = {};
  for (const [path, hash] of entries) {
    if (hash) hashes[path] = hash;
  }
  return hashes;
}
