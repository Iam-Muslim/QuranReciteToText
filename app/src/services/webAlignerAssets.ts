/**
 * Browser asset loader & Cache API store for the WASM + ONNX web aligner.
 *
 * In dev (`vite dev`), defaults to `/__qrtt_data` served read-only from `../data/`
 * by the Vite dev middleware in `vite.config.ts`.
 * The web build puts the same files in `/qrtt` (see `qrttBuildDataPlugin` in
 * `vite.config.ts`), with the 72.7 MB ONNX model cut into parts because Cloudflare
 * Pages takes at most 25 MiB per file. `VITE_QRTT_DATA_URL` can point to another
 * host that allows CORS and has the files whole.
 */

const CACHE_NAME = 'qrtt-web-assets-v1';

const HOSTED_DATA_URL = '/qrtt';
const MODEL_PATH = 'onnx/zipformer_p_arabic_v3.int8.onnx';
/** Must equal `MODEL_PARTS` in `vite.config.ts`. */
const MODEL_PARTS = 3;

export const CORE_ASSET_PATHS = [
  'onnx/silero_vad_half.onnx',
  'onnx/zipformer_p_arabic_v3.int8.onnx',
  'onnx/tokens.txt',
  'ordered_quran_phonemes.json',
  'ref_norm_ph.txt',
  'ph_index.npy',
  'surah_info.json',
] as const;

export const QIRAAT_MAPPING_PREFIX: Record<string, string | null> = {
  hafs: null,
  shouba: null,
  shubah: null,
  shuba: null,
  asim: null,
  warsh: 'warsh-to-hafs',
  nafi: 'warsh-to-hafs',
  qaloon: 'qaloon-to-hafs',
  qalun: 'qaloon-to-hafs',
  doori: 'duri-to-hafs',
  duri: 'duri-to-hafs',
  soosi: 'susi-to-hafs',
  susi: 'susi-to-hafs',
  bazzi: 'bazzi-to-hafs',
  qumbul: 'qunbul-to-hafs',
  qunbul: 'qunbul-to-hafs',
};

const QIRAAT_TO_RUST: Record<string, string> = {
  hafs: 'hafs',
  shouba: 'shubah',
  shubah: 'shubah',
  shuba: 'shubah',
  warsh: 'warsh',
  qaloon: 'qaloon',
  qalun: 'qaloon',
  doori: 'duri',
  duri: 'duri',
  soosi: 'susi',
  susi: 'susi',
  bazzi: 'bazzi',
  qumbul: 'qunbul',
  qunbul: 'qunbul',
};

export function normalizeWebQiraat(raw: string): string {
  const key = raw.trim().toLowerCase().replace(/[\s'-]+/g, '_');
  return QIRAAT_TO_RUST[key] ?? 'hafs';
}

export function getWebDataBaseUrl(): string {
  const configured = (import.meta.env.VITE_QRTT_DATA_URL as string | undefined)?.trim();
  if (configured && configured.length > 0) {
    return configured.replace(/\/+$/, '');
  }
  if (import.meta.env.DEV) {
    return '/__qrtt_data';
  }
  return HOSTED_DATA_URL;
}

/** The addresses to download, in order, for the file that is cached under `url`. */
export function downloadUrls(url: string, relPath: string): string[] {
  if (relPath !== MODEL_PATH || url !== `${HOSTED_DATA_URL}/${MODEL_PATH}`) return [url];
  return Array.from({ length: MODEL_PARTS }, (_, i) => `${url}.part${i}`);
}

export function isLocalDevDataSource(): boolean {
  return getWebDataBaseUrl() === '/__qrtt_data';
}

export interface AssetDownloadProgress {
  file: string;
  loadedBytes: number;
  totalBytes: number;
  fileIndex: number;
  totalFiles: number;
  overallPercent: number;
  fromCache: boolean;
}

export interface LoadedCoreAssets {
  sileroOnnx: Uint8Array;
  zipformerOnnx: Uint8Array;
  tokensTxt: Uint8Array;
  versesJson: Uint8Array;
  refNormTxt: Uint8Array;
  phIndexNpy: Uint8Array;
  surahInfoJson: Uint8Array;
}

const KNOWN_SIZES: Record<string, number> = {
  'onnx/silero_vad_half.onnx': 1_280_395,
  'onnx/zipformer_p_arabic_v3.int8.onnx': 72_705_392,
  'onnx/tokens.txt': 2_597,
  'ordered_quran_phonemes.json': 5_188_058,
  'ref_norm_ph.txt': 623_772,
  'ph_index.npy': 4_366_532,
  'surah_info.json': 425_295,
};

function canUseCacheApi(): boolean {
  return typeof caches !== 'undefined' && typeof Request !== 'undefined';
}

export async function areWebModelsCached(): Promise<boolean> {
  if (!canUseCacheApi()) return false;
  const baseUrl = getWebDataBaseUrl();
  try {
    const cache = await caches.open(CACHE_NAME);
    for (const rel of CORE_ASSET_PATHS) {
      const hit = await cache.match(`${baseUrl}/${rel}`);
      if (!hit) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function fetchAssetWithCache(
  url: string,
  relPath: string,
  onChunk?: (loaded: number, total: number, fromCache: boolean) => void,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  let cache: Cache | null = null;
  if (canUseCacheApi()) {
    try {
      cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(url);
      if (cached) {
        const bytes = new Uint8Array(await cached.arrayBuffer());
        onChunk?.(bytes.byteLength, bytes.byteLength, true);
        return bytes;
      }
    } catch {
      cache = null;
    }
  }

  const chunks: Uint8Array[] = [];
  let received = 0;
  for (const partUrl of downloadUrls(url, relPath)) {
    const res = await fetch(partUrl, { signal });
    // A static host answers a missing file with the app's HTML page and status 200.
    if (!res.ok || !res.body || (res.headers.get('content-type') ?? '').includes('text/html')) {
      throw new Error(`Failed to fetch ${relPath} (HTTP ${res.status})`);
    }
    const reader = res.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.byteLength;
      onChunk?.(received, Math.max(received, KNOWN_SIZES[relPath] ?? 0), false);
    }
  }
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  if (cache) {
    try {
      const copy = new Response(bytes, {
        status: 200,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(bytes.byteLength),
        },
      });
      await cache.put(url, copy);
    } catch {
      // Storage quota exceeded — keep working in-memory for this session.
    }
  }

  return bytes;
}

export async function loadCoreWebAssets(
  onProgress?: (progress: AssetDownloadProgress) => void,
  signal?: AbortSignal,
): Promise<LoadedCoreAssets> {
  const baseUrl = getWebDataBaseUrl();
  const totalOverall = CORE_ASSET_PATHS.reduce((sum, rel) => sum + (KNOWN_SIZES[rel] ?? 0), 0);
  let completedBytes = 0;
  const results = new Map<string, Uint8Array>();

  for (let i = 0; i < CORE_ASSET_PATHS.length; i++) {
    const rel = CORE_ASSET_PATHS[i];
    const url = `${baseUrl}/${rel}`;
    const bytes = await fetchAssetWithCache(
      url,
      rel,
      (loaded, total, fromCache) => {
        const overallLoaded = completedBytes + loaded;
        const pct = totalOverall > 0 ? Math.min(100, (overallLoaded / totalOverall) * 100) : 100;
        onProgress?.({
          file: rel,
          loadedBytes: loaded,
          totalBytes: total,
          fileIndex: i + 1,
          totalFiles: CORE_ASSET_PATHS.length,
          overallPercent: pct,
          fromCache,
        });
      },
      signal,
    );
    completedBytes += KNOWN_SIZES[rel] ?? bytes.byteLength;
    results.set(rel, bytes);
  }

  return {
    sileroOnnx: results.get('onnx/silero_vad_half.onnx')!,
    zipformerOnnx: results.get('onnx/zipformer_p_arabic_v3.int8.onnx')!,
    tokensTxt: results.get('onnx/tokens.txt')!,
    versesJson: results.get('ordered_quran_phonemes.json')!,
    refNormTxt: results.get('ref_norm_ph.txt')!,
    phIndexNpy: results.get('ph_index.npy')!,
    surahInfoJson: results.get('surah_info.json')!,
  };
}

export async function loadMappingJson(
  qiraatRaw: string,
  signal?: AbortSignal,
): Promise<Uint8Array | null> {
  const key = normalizeWebQiraat(qiraatRaw);
  const prefix = QIRAAT_MAPPING_PREFIX[key] ?? null;
  if (!prefix) return null;
  const baseUrl = getWebDataBaseUrl();
  const rel = `mappings/${prefix}.json`;
  return fetchAssetWithCache(`${baseUrl}/${rel}`, rel, undefined, signal);
}
