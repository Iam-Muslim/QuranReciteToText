/** The audio of each surah: its format, its size and its bytes. */
import type { AlignerProject, SurahItem } from '../../types/aligner';
import { resolveAudioSourceUrl } from '../api';
import { isAbortError } from './hubRequests';
import { encodeRepoPath } from './paths';
import { requireString } from './values';

interface CloudAudio {
  blob: Blob;
  ext: string;
  size: number;
}

const AUDIO_EXTENSIONS = ['mp3', 'wav', 'm4a', 'ogg', 'flac', 'aac', 'opus'];

export const AUDIO_EXTENSION_PATTERN = AUDIO_EXTENSIONS.join('|');

export function extensionFromAudioPath(value?: string | null): string {
  if (!value) return '';
  const clean = value.split('?')[0].split('#')[0];
  const match = /\.([a-zA-Z0-9]+)$/.exec(clean);
  const ext = match ? match[1].toLowerCase() : '';
  return AUDIO_EXTENSIONS.includes(ext) ? ext : '';
}

function extensionFromMime(mime: string): string {
  const normalized = mime.trim().toLowerCase();
  if (normalized.includes('mpeg') || normalized.includes('mp3')) return 'mp3';
  if (normalized.includes('mp4') || normalized.includes('m4a')) return 'm4a';
  if (normalized.includes('wav')) return 'wav';
  if (normalized.includes('ogg')) return 'ogg';
  if (normalized.includes('flac')) return 'flac';
  if (normalized.includes('aac')) return 'aac';
  if (normalized.includes('opus')) return 'opus';
  return '';
}

function inferAudioExtension(surah: SurahItem, mime: string): string {
  const fromMime = mime ? extensionFromMime(mime) : '';
  if (fromMime) return fromMime;
  const fromPath = extensionFromAudioPath(surah.audio_embedded?.name)
    || extensionFromAudioPath(surah.audio_file)
    || extensionFromAudioPath(surah.audio_url);
  if (fromPath) return fromPath;
  throw new Error(`Unsupported audio MIME type: ${mime || 'unknown'}.`);
}

function embeddedBase64ByteLength(base64: string): number {
  const clean = base64.trim();
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

export async function getSurahAudioBlob(surah: SurahItem, signal?: AbortSignal): Promise<CloudAudio> {
  if (surah.audio_embedded) {
    const mime = requireString(surah.audio_embedded.mime, 'audio_embedded.mime');
    const base64 = requireString(surah.audio_embedded.base64, 'audio_embedded.base64');
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
    const blob = new Blob([bytes], { type: mime });
    return { blob, ext: inferAudioExtension(surah, mime), size: blob.size };
  }

  const url = resolveAudioSourceUrl(surah);
  if (url.length === 0) throw new Error(`Surah ${surah.surah_number} has no audio source.`);

  const response = await fetch(url, signal ? { signal } : undefined);
  if (!response.ok) throw new Error(`Could not read audio for surah ${surah.surah_number} (HTTP ${response.status}).`);
  const blob = await response.blob();
  if (blob.size === 0) throw new Error(`Audio for surah ${surah.surah_number} is empty.`);
  return { blob, ext: inferAudioExtension(surah, blob.type), size: blob.size };
}

/**
 * Lightweight audio byte-size probe for pre-upload commit planning: avoids reading
 * large desktop files into memory just to display total MBs before upload.
 */
export async function probeSurahAudioMetadata(
  surah: SurahItem,
  signal?: AbortSignal,
  knownByteSize?: number,
): Promise<{ ext: string; size: number; blob?: Blob }> {
  if (surah.audio_embedded?.base64) {
    const mime = requireString(surah.audio_embedded.mime, 'audio_embedded.mime');
    return {
      ext: inferAudioExtension(surah, mime),
      size: embeddedBase64ByteLength(surah.audio_embedded.base64),
    };
  }
  if (typeof knownByteSize === 'number' && Number.isFinite(knownByteSize) && knownByteSize > 0) {
    const ext = extensionFromAudioPath(surah.audio_file);
    if (ext) return { ext, size: knownByteSize };
  }
  const url = resolveAudioSourceUrl(surah);
  if (url.length === 0) throw new Error(`Surah ${surah.surah_number} has no audio source.`);

  if (/^https?:\/\//i.test(url)) {
    try {
      const head = await fetch(url, { method: 'HEAD', ...(signal ? { signal } : {}) });
      if (head.ok) {
        const contentLength = Number(head.headers.get('content-length') ?? 0);
        if (Number.isFinite(contentLength) && contentLength > 0) {
          return { ext: inferAudioExtension(surah, head.headers.get('content-type') ?? ''), size: contentLength };
        }
      }
      // Some local servers/proxies omit Content-Length on HEAD; a 1-byte range probe reads at most 1 byte.
      const ranged = await fetch(url, {
        method: 'GET',
        headers: { Range: 'bytes=0-0' },
        ...(signal ? { signal } : {}),
      });
      try {
        if (ranged.ok) {
          const rangeMatch = /\/(\d+)\s*$/i.exec(ranged.headers.get('content-range') ?? '');
          const totalSize = rangeMatch ? Number(rangeMatch[1]) : Number(ranged.headers.get('content-length') ?? 0);
          if (Number.isFinite(totalSize) && totalSize > 0) {
            return { ext: inferAudioExtension(surah, ranged.headers.get('content-type') ?? ''), size: totalSize };
          }
        }
      } finally {
        void ranged.body?.cancel?.().catch(() => {});
      }
    } catch (error) {
      if (isAbortError(error)) throw error;
    }
  }

  const audio = await getSurahAudioBlob(surah, signal);
  return { ext: audio.ext, size: audio.size, blob: audio.blob };
}

export async function inspectProjectAudioReachability(project: AlignerProject): Promise<{
  reachableCount: number;
  totalBytes: number;
  surahsWithAudio: number[];
}> {
  let reachableCount = 0;
  let totalBytes = 0;
  const surahsWithAudio: number[] = [];

  for (const surah of project.surahs ?? []) {
    if (surah.audio_embedded?.base64) {
      reachableCount++;
      totalBytes += embeddedBase64ByteLength(surah.audio_embedded.base64);
      surahsWithAudio.push(surah.surah_number);
      continue;
    }

    const url = resolveAudioSourceUrl(surah);
    const sessionUrl = /^(blob|data):/i.test(url);
    const localAsset = /^(?:asset:|https?:\/\/(?:asset\.localhost|127\.0\.0\.1|localhost)(?:[:/]|$))/i.test(url);
    const hostedPrefix = project.settings?.cloud_repo && project.settings?.cloud_folder
      ? `https://huggingface.co/datasets/${project.settings.cloud_repo}/resolve/main${project.settings.cloud_folder ? `/${encodeRepoPath(project.settings.cloud_folder)}` : ''}/audio/`
      : '';
    const hosted = hostedPrefix.length > 0 && url.toLowerCase().startsWith(hostedPrefix.toLowerCase())
      && new RegExp(`\\.(${AUDIO_EXTENSION_PATTERN})(?:\\?.*)?$`, 'i').test(url);
    if (sessionUrl || localAsset || hosted) {
      reachableCount++;
      surahsWithAudio.push(surah.surah_number);
    }
  }

  return { reachableCount, totalBytes, surahsWithAudio };
}

export function inferAudioFormat(project: AlignerProject): string {
  for (const surah of project.surahs ?? []) {
    const file = surah.audio_embedded?.name ?? surah.audio_file ?? surah.audio_url ?? '';
    const extension = file.split('?')[0].split('.').pop()?.toLowerCase() ?? '';
    if (AUDIO_EXTENSIONS.includes(extension)) return extension;
  }
  return '';
}

/**
 * Audio already committed under this project's own folder must never be
 * downloaded just to be uploaded again. Returns its extension when it matches.
 */
export function hostedAudioExtension(
  surah: SurahItem,
  repo: string,
  folder: string,
): string | null {
  const url = surah.audio_url?.trim() ?? '';
  const prefix = `https://huggingface.co/datasets/${repo}/resolve/main/`;
  if (!url.startsWith(prefix)) return null;
  const relative = url.slice(prefix.length);
  const audioPath = folder.length > 0 ? `${encodeRepoPath(folder)}/audio/` : 'audio/';
  if (!relative.startsWith(audioPath)) return null;
  const match = new RegExp(`\\.(${AUDIO_EXTENSION_PATTERN})$`, 'i').exec(relative);
  return match ? match[1].toLowerCase() : null;
}
