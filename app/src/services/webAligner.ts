/**
 * Main-thread controller for the in-browser `qrtt-rust` WASM + `onnxruntime-web` aligner.
 *
 * Keeps the Web Worker warm across multiple files in a session, decodes audio files
 * to 16 kHz mono Float32 PCM using Web Audio (`OfflineAudioContext`), downloads &
 * caches models via Cache API (`webAlignerAssets.ts`), and emits `AlignmentProgressEvent`
 * updates matching the desktop runner's UI contract.
 */

import type { AlignmentProgressEvent } from '../types/aligner';
import {
  areWebModelsCached,
  isLocalDevDataSource,
  loadCoreWebAssets,
  loadMappingJson,
  normalizeWebQiraat,
  type AssetDownloadProgress,
} from './webAlignerAssets';

import { ctcWorkerCount } from '../workers/ctcPool';

export { areWebModelsCached };

export interface WebAlignResult {
  result: unknown;
  durationSeconds: number;
  realTimeFactor: number;
}

export interface WebAlignCallbacks {
  onProgress?: (event: AlignmentProgressEvent) => void;
  onLog?: (text: string, type?: 'info' | 'success' | 'warn' | 'error') => void;
}

let worker: Worker | null = null;
/** The speech model workers; `worker` talks to them over message ports. */
let ctcWorkers: Worker[] = [];
let workerReady = false;
let initPromise: Promise<void> | null = null;
let nextJobId = 1;
let activeReject: ((err: Error) => void) | null = null;
let activeAbortController: AbortController | null = null;
let activeProgressCb: ((event: AlignmentProgressEvent) => void) | null = null;

function createAbortError(): Error {
  const err = new Error('Stopped by user');
  err.name = 'AbortError';
  return err;
}

function destroyWorker() {
  if (worker) {
    try {
      worker.terminate();
    } catch {
      // ignore
    }
    worker = null;
  }
  for (const ctc of ctcWorkers) ctc.terminate();
  ctcWorkers = [];
  workerReady = false;
  initPromise = null;
}

/** Starts the speech model workers and returns the ports to them. */
function startCtcWorkers(aligner: Worker): MessagePort[] {
  const count = ctcWorkerCount(
    navigator.hardwareConcurrency || 2,
    (navigator as { deviceMemory?: number }).deviceMemory,
    /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent),
  );
  return Array.from({ length: count }, (_, index) => {
    const ctc = new Worker(new URL('../workers/ctc.worker.ts', import.meta.url), { type: 'module' });
    const { port1, port2 } = new MessageChannel();
    ctc.onerror = (event) => aligner.postMessage({
      type: 'ctcCrashed',
      index,
      message: event.message || 'The speech model worker crashed.',
    });
    ctc.postMessage(port2, [port2]);
    ctcWorkers.push(ctc);
    return port1;
  });
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export async function decodeAudioToPcm16k(file: File): Promise<Float32Array> {
  const arrayBuf = await file.arrayBuffer();
  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) {
    throw new Error('This browser does not support Web Audio decoding.');
  }
  const probe = new AudioCtx();
  let decoded: AudioBuffer;
  try {
    decoded = await probe.decodeAudioData(arrayBuf.slice(0));
  } finally {
    await probe.close().catch(() => {});
  }

  const targetRate = 16000;
  const frameCount = Math.max(1, Math.ceil(decoded.duration * targetRate));
  const offline = new OfflineAudioContext(1, frameCount, targetRate);
  const src = offline.createBufferSource();
  src.buffer = decoded;
  src.connect(offline.destination);
  src.start(0);
  const rendered = await offline.startRendering();
  const pcm = rendered.getChannelData(0).slice();

  // Match qrtt-rust/src/audio.rs::normalize_peaks(audio, true)
  let peak = 0;
  for (let i = 0; i < pcm.length; i++) {
    const a = Math.abs(pcm[i]);
    if (a > peak) peak = a;
  }
  if (peak > 1.0) {
    for (let i = 0; i < pcm.length; i++) {
      pcm[i] /= peak;
    }
  }
  return pcm;
}

function ensureWorker(callbacks?: WebAlignCallbacks, signal?: AbortSignal): Promise<void> {
  if (worker && workerReady) return Promise.resolve();
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const cached = await areWebModelsCached();
    const localDev = isLocalDevDataSource();
    if (!cached) {
      callbacks?.onLog?.(
        localDev
          ? 'Loading local alignment models from project data/ folder into browser cache (~84 MB, no internet download)…'
          : 'Downloading alignment models for first-time browser use (~84 MB, cached offline afterwards)…',
        'info',
      );
    } else {
      callbacks?.onLog?.('Loading cached alignment models from browser storage…', 'info');
    }

    const onDownload = (p: AssetDownloadProgress) => {
      const scaledPct = Math.max(1, Math.min(10, (p.overallPercent / 100) * 10));
      const sizeLabel = `${formatMb(p.loadedBytes)} / ${formatMb(p.totalBytes)}`;
      callbacks?.onProgress?.({
        stage: 'loading',
        progress: scaledPct,
        message: p.fromCache
          ? `Loading cached models… ${Math.round(p.overallPercent)}%`
          : localDev
            ? `Loading local models (${sizeLabel})… ${Math.round(p.overallPercent)}%`
            : `Downloading models (${sizeLabel})… ${Math.round(p.overallPercent)}%`,
      });
    };

    const assets = await loadCoreWebAssets(onDownload, signal);
    if (signal?.aborted) throw createAbortError();

    worker = new Worker(new URL('../workers/qrttAlign.worker.ts', import.meta.url), {
      type: 'module',
    });

    await new Promise<void>((resolve, reject) => {
      const w = worker!;
      const handleMsg = (event: MessageEvent) => {
        const msg = event.data;
        if (msg.type === 'progress') {
          activeProgressCb?.(msg.data);
          callbacks?.onProgress?.(msg.data);
        } else if (msg.type === 'ready') {
          w.removeEventListener('message', handleMsg);
          w.removeEventListener('error', handleErr);
          workerReady = true;
          resolve();
        } else if (msg.type === 'error') {
          w.removeEventListener('message', handleMsg);
          w.removeEventListener('error', handleErr);
          reject(new Error(msg.message || 'Worker initialization failed.'));
        }
      };
      const handleErr = (err: ErrorEvent) => {
        w.removeEventListener('message', handleMsg);
        w.removeEventListener('error', handleErr);
        reject(new Error(err.message || 'Web alignment worker failed to start.'));
      };
      w.addEventListener('message', handleMsg);
      w.addEventListener('error', handleErr);

      // Handed over without a copy: each file was read into a buffer of its own.
      const sileroBuf = assets.sileroOnnx.buffer as ArrayBuffer;
      const ctcPorts = startCtcWorkers(w);
      const tokensBuf = assets.tokensTxt.buffer as ArrayBuffer;
      const versesBuf = assets.versesJson.buffer as ArrayBuffer;
      const refNormBuf = assets.refNormTxt.buffer as ArrayBuffer;
      const npyBuf = assets.phIndexNpy.buffer as ArrayBuffer;
      const infoBuf = assets.surahInfoJson.buffer as ArrayBuffer;

      w.postMessage(
        {
          type: 'init',
          sileroOnnx: sileroBuf,
          zipformerOnnx: new Blob([assets.zipformerOnnx as Uint8Array<ArrayBuffer>]),
          ctcPorts,
          tokensTxt: tokensBuf,
          versesJson: versesBuf,
          refNormTxt: refNormBuf,
          phIndexNpy: npyBuf,
          surahInfoJson: infoBuf,
          wasmUrl: '/wasm/qrtt_vad.wasm',
        },
        [...ctcPorts, sileroBuf, tokensBuf, versesBuf, refNormBuf, npyBuf, infoBuf],
      );
    });
  })().catch((err) => {
    destroyWorker();
    throw err;
  });

  return initPromise;
}

export async function runWebAlignment(
  file: File,
  qiraatRaw: string,
  callbacks?: WebAlignCallbacks,
): Promise<WebAlignResult> {
  const abortController = new AbortController();
  activeAbortController = abortController;
  activeProgressCb = callbacks?.onProgress ?? null;

  try {
    await ensureWorker(callbacks, abortController.signal);
    if (abortController.signal.aborted) throw createAbortError();

    const qiraat = normalizeWebQiraat(qiraatRaw);
    const mappingBytes = await loadMappingJson(qiraat, abortController.signal);
    if (abortController.signal.aborted) throw createAbortError();

    callbacks?.onProgress?.({
      stage: 'vad',
      percent: 0,
      message: 'Decoding audio to 16 kHz PCM…',
    });
    const pcm = await decodeAudioToPcm16k(file);
    if (abortController.signal.aborted) throw createAbortError();

    const jobId = nextJobId++;
    const w = worker!;

    return await new Promise<WebAlignResult>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error, value?: WebAlignResult) => {
        if (settled) return;
        settled = true;
        activeReject = null;
        w.removeEventListener('message', onMsg);
        w.removeEventListener('error', onErr);
        if (err) reject(err);
        else resolve(value!);
      };

      activeReject = (err) => finish(err);

      const onMsg = (event: MessageEvent) => {
        const msg = event.data;
        if (msg.type === 'progress') {
          callbacks?.onProgress?.(msg.data);
        } else if (msg.type === 'complete' && msg.jobId === jobId) {
          finish(undefined, {
            result: msg.result,
            durationSeconds: msg.durationSeconds,
            realTimeFactor: msg.realTimeFactor,
          });
        } else if (msg.type === 'error' && (msg.jobId === undefined || msg.jobId === jobId)) {
          finish(new Error(msg.message || 'Web alignment failed.'));
        }
      };

      const onErr = (err: ErrorEvent) => {
        destroyWorker();
        finish(new Error(err.message || 'Web alignment worker crashed.'));
      };

      w.addEventListener('message', onMsg);
      w.addEventListener('error', onErr);

      const audioBuf = pcm.buffer as ArrayBuffer;
      const mappingBuf = mappingBytes ? mappingBytes.slice().buffer : null;
      const transfer: Transferable[] = [audioBuf];
      if (mappingBuf) transfer.push(mappingBuf);

      w.postMessage(
        {
          type: 'align',
          jobId,
          audioBuffer: audioBuf,
          qiraat,
          mappingJson: mappingBuf,
          blankPenalty: 4.0,
        },
        transfer,
      );
    });
  } finally {
    if (activeAbortController === abortController) {
      activeAbortController = null;
    }
    activeProgressCb = null;
  }
}

export function stopWebAlignment() {
  if (activeAbortController) {
    activeAbortController.abort();
    activeAbortController = null;
  }
  if (activeReject) {
    activeReject(createAbortError());
    activeReject = null;
  }
  if (worker) {
    try {
      worker.postMessage({ type: 'cancel' });
    } catch {
      // ignore
    }
    // Terminate so any synchronous ONNX WASM execution stops immediately.
    destroyWorker();
  }
}

export function disposeWebAligner() {
  destroyWorker();
}
