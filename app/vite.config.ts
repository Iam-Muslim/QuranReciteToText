import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import vue from '@vitejs/plugin-vue';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const QRTT_DATA_ROOT = path.resolve(__dirname, '..', 'data');

const MIME_TYPES: Record<string, string> = {
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.onnx': 'application/octet-stream',
  '.npy': 'application/octet-stream',
  '.wasm': 'application/wasm',
};

/**
 * Dev-only middleware serving `../data/*` read-only at `/__qrtt_data/*`
 * so the 72.7 MB ONNX model is never copied into `app/public/` or git.
 */
function qrttDevDataPlugin(): Plugin {
  return {
    name: 'qrtt-dev-data',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/__qrtt_data', (req, res, next) => {
        if (!req.url || req.method !== 'GET') return next();
        const relPath = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '');
        const resolved = path.resolve(QRTT_DATA_ROOT, relPath);
        if (!resolved.startsWith(QRTT_DATA_ROOT + path.sep) && resolved !== QRTT_DATA_ROOT) {
          res.statusCode = 403;
          res.end('Forbidden');
          return;
        }
        fs.stat(resolved, (err, stats) => {
          if (err || !stats.isFile()) {
            res.statusCode = 404;
            res.end('Not found');
            return;
          }
          const ext = path.extname(resolved).toLowerCase();
          res.setHeader('Content-Type', MIME_TYPES[ext] || 'application/octet-stream');
          res.setHeader('Content-Length', String(stats.size));
          res.setHeader('Cache-Control', 'no-cache');
          fs.createReadStream(resolved).pipe(res);
        });
      });
    },
  };
}

const DATA_FILES = [
  'onnx/silero_vad_half.onnx',
  'onnx/tokens.txt',
  'ordered_quran_phonemes.json',
  'ref_norm_ph.txt',
  'ph_index.npy',
  'surah_info.json',
];
const MODEL_FILE = 'onnx/zipformer_p_arabic_v3.int8.onnx';
const MODEL_DOWNLOAD_PY = path.resolve(__dirname, '..', 'src', 'model_download.py');
/** Must equal `MODEL_PARTS` in `src/services/webAlignerAssets.ts`. */
const MODEL_PARTS = 3;
const MAX_HOSTED_FILE = 25 * 1024 * 1024; // Cloudflare Pages

interface ModelSpec {
  url: string;
  size: number;
  sha256: string;
}

/** Reads `MODEL_URL`, `MODEL_SIZE`, and `MODEL_SHA256` from `src/model_download.py` (single source of truth). */
function readModelSpec(): ModelSpec {
  const source = fs.readFileSync(MODEL_DOWNLOAD_PY, 'utf8');
  const urlMatch = source.match(/^MODEL_URL\s*=\s*["']([^"']+)["']/m);
  const sizeMatch = source.match(/^MODEL_SIZE\s*=\s*([0-9_]+)/m);
  const shaMatch = source.match(/^MODEL_SHA256\s*=\s*["']([0-9a-fA-F]{64})["']/m);

  if (!urlMatch || !sizeMatch || !shaMatch) {
    throw new Error(`Could not parse MODEL_URL/MODEL_SIZE/MODEL_SHA256 from ${MODEL_DOWNLOAD_PY}`);
  }

  const size = Number(sizeMatch[1].replace(/_/g, ''));
  if (!Number.isSafeInteger(size) || size <= 0) {
    throw new Error(`Invalid MODEL_SIZE "${sizeMatch[1]}" in ${MODEL_DOWNLOAD_PY}`);
  }

  return {
    url: urlMatch[1],
    size,
    sha256: shaMatch[1].toLowerCase(),
  };
}

async function verifyModelFile(filePath: string, spec: ModelSpec): Promise<boolean> {
  const stats = fs.statSync(filePath);
  if (stats.size !== spec.size) return false;
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex') === spec.sha256;
}

async function downloadModel(modelPath: string, spec: ModelSpec): Promise<void> {
  const partPath = `${modelPath}.part`;
  const maxAttempts = 3;
  fs.mkdirSync(path.dirname(modelPath), { recursive: true });

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch(spec.url, {
        headers: { 'User-Agent': 'QuranReciteToText-WebBuild' },
        signal: AbortSignal.timeout(120_000),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`);
      }
      if ((res.headers.get('content-type') ?? '').includes('text/html')) {
        throw new Error('Unexpected HTML response instead of ONNX model');
      }
      if (!res.body) {
        throw new Error('Empty response body');
      }

      const hash = crypto.createHash('sha256');
      let bytes = 0;
      const hasher = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          hash.update(chunk);
          bytes += chunk.length;
          callback(null, chunk);
        },
      });

      await pipeline(
        Readable.fromWeb(res.body as WebReadableStream<Uint8Array>),
        hasher,
        fs.createWriteStream(partPath),
      );

      if (bytes !== spec.size) {
        throw new Error(`Size mismatch: expected ${spec.size} bytes, got ${bytes}`);
      }
      const sha256 = hash.digest('hex');
      if (sha256 !== spec.sha256) {
        throw new Error(`Checksum mismatch: expected ${spec.sha256}, got ${sha256}`);
      }

      fs.renameSync(partPath, modelPath);
      return;
    } catch (err) {
      fs.rmSync(partPath, { force: true });
      if (attempt === maxAttempts) throw err;
      const delayMs = attempt * 2000;
      console.warn(
        `[qrtt-build-data] Model download attempt ${attempt}/${maxAttempts} failed: ${err instanceof Error ? err.message : String(err)}. Retrying in ${delayMs / 1000}s...`,
      );
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

/**
 * Website build: puts the alignment data in `dist/qrtt`, the model in parts.
 * If the model file is not present locally, downloads and verifies it from the
 * GitHub Release so CI/Cloudflare Pages builds work without committing 72.7 MB to Git.
 * Desktop build (Tauri sets TAURI_ENV_PLATFORM): the Python engine does the work there, so the
 * browser engine is taken out of `dist` and the installer does not grow.
 */
function qrttBuildDataPlugin(): Plugin {
  let outDir = '';
  return {
    name: 'qrtt-build-data',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    async closeBundle() {
      if (process.env.TAURI_ENV_PLATFORM) {
        fs.rmSync(path.join(outDir, 'wasm'), { recursive: true, force: true });
        const assets = path.join(outDir, 'assets');
        for (const name of fs.readdirSync(assets)) {
          if (/^(ort-wasm|qrttAlign\.worker|ctc\.worker)/.test(name)) fs.rmSync(path.join(assets, name));
        }
        return;
      }
      const target = path.join(outDir, 'qrtt');
      fs.mkdirSync(path.join(target, 'onnx'), { recursive: true });
      for (const file of DATA_FILES) fs.copyFileSync(path.join(QRTT_DATA_ROOT, file), path.join(target, file));
      fs.cpSync(path.join(QRTT_DATA_ROOT, 'mappings'), path.join(target, 'mappings'), { recursive: true });

      const modelPath = path.join(QRTT_DATA_ROOT, MODEL_FILE);
      const hasCustomDataUrl = Boolean(process.env.VITE_QRTT_DATA_URL?.trim());
      if (hasCustomDataUrl && !fs.existsSync(modelPath)) {
        console.log(`[qrtt-build-data] Skipping model download (VITE_QRTT_DATA_URL is set).`);
        return;
      }

      const skipVerify = process.env.QRTT_SKIP_MODEL_VERIFY === '1';
      let needsDownload = !fs.existsSync(modelPath);
      let spec: ModelSpec | null = null;

      if (!needsDownload && !skipVerify) {
        spec = readModelSpec();
        const valid = await verifyModelFile(modelPath, spec);
        if (!valid) {
          console.warn(
            `[qrtt-build-data] Existing data/${MODEL_FILE} failed size/SHA-256 verification; re-downloading...`,
          );
          needsDownload = true;
        }
      }

      if (needsDownload) {
        spec ??= readModelSpec();
        try {
          console.log(`[qrtt-build-data] Downloading ${MODEL_FILE} from GitHub Releases...`);
          await downloadModel(modelPath, spec);
          console.log(
            `[qrtt-build-data] Downloaded and verified ${MODEL_FILE} (${spec.size.toLocaleString()} bytes).`,
          );
        } catch (err) {
          const message = `data/${MODEL_FILE} is missing or invalid and download failed: ${err instanceof Error ? err.message : String(err)}`;
          if (process.env.CI) throw new Error(message);
          console.warn(message);
          return;
        }
      }
      const model = fs.readFileSync(modelPath);
      const size = Math.ceil(model.length / MODEL_PARTS);
      if (size > MAX_HOSTED_FILE) throw new Error('The model needs more parts: raise MODEL_PARTS in both files.');
      for (let i = 0; i < MODEL_PARTS; i++) {
        fs.writeFileSync(path.join(target, `${MODEL_FILE}.part${i}`), model.subarray(i * size, (i + 1) * size));
      }
    },
  };
}

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [vue(), qrttDevDataPlugin(), qrttBuildDataPlugin()],
  worker: {
    format: 'es',
  },
  optimizeDeps: {
    exclude: ['onnxruntime-web'],
  },
  // Prevent vite from obscuring rust errors
  clearScreen: false,
  server: {
    port: 5173,
    strictPort: true,
    host: '127.0.0.1',
    watch: {
      ignored: [
        '**/.cache/**',
        '**/userData/**',
        '**/output/**',
        '**/dist/**',
        '**/*.qproj',
        '**/*.mp3',
        '**/*.wav',
        '**/.git/**',
        '**/node_modules/**',
        '**/src-tauri/**',
      ],
    },
  },
  build: {
    chunkSizeWarningLimit: 800,
    rollupOptions: {
      output: {
        manualChunks(id: string) {
          if (id.includes('wavesurfer.js')) {
            return 'vendor-wavesurfer';
          }
          if (id.includes('jszip')) {
            return 'vendor-jszip';
          }
        },
      },
    },
  },
});
