import fs from 'node:fs';
import path from 'node:path';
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
/** Must equal `MODEL_PARTS` in `src/services/webAlignerAssets.ts`. */
const MODEL_PARTS = 3;
const MAX_HOSTED_FILE = 25 * 1024 * 1024; // Cloudflare Pages

/**
 * Website build: puts the alignment data in `dist/qrtt`, the model in parts.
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
    closeBundle() {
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
      if (!fs.existsSync(modelPath)) {
        const message = `data/${MODEL_FILE} is missing: this build cannot align recitations.`;
        if (process.env.CI) throw new Error(message);
        console.warn(message);
        return;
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
