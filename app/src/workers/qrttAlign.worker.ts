/// <reference lib="webworker" />
/**
 * Web Worker running the `qrtt-rust` WebAssembly alignment pipeline.
 *
 * Silero VAD runs here through `onnxruntime-web/wasm`; the Zipformer CTC model runs in a pool of
 * `ctc.worker.ts` workers, which the page starts because not every browser lets a worker do so. Everything else (VAD post-processing, features, decoding, recovery,
 * alignment, matching, qiraat numbering and letter timings) is inside `/wasm/qrtt_vad.wasm`,
 * a copy of qrtt-rust/bindings/web/qrtt-web/qrtt_vad.wasm.
 */

import * as ort from 'onnxruntime-web/wasm';
import { CtcPool } from './ctcPool';

const WINDOW = 512;
const CONTEXT = 64;
const SAMPLE_RATE = 16000;

interface QrttWasmExports {
  memory: WebAssembly.Memory;
  qrtt_alloc(size: number): number;
  qrtt_dealloc(ptr: number, size: number): void;
  qrtt_result_ptr(): number;
  qrtt_result_len(): number;
  qrtt_init(
    versesPtr: number, versesLen: number,
    refNormPtr: number, refNormLen: number,
    npyPtr: number, npyLen: number,
    tokensPtr: number, tokensLen: number,
    surahInfoPtr: number, surahInfoLen: number,
  ): number;
  /** Name of the mapping file the qiraa needs; empty for the numbering of Hafs. */
  qrtt_mapping(qiraatPtr: number, qiraatLen: number): number;
  /** Starts a recording; the result is the VAD stream borders, in windows. */
  qrtt_begin(audioPtr: number, audioLen: number): number;
  /** Takes the speech probabilities; the result is the number of pieces to transcribe. */
  qrtt_speech(probsPtr: number, probsLen: number): number;
  /** Starts the second pass; the result is the number of gaps to transcribe. */
  qrtt_recover(): number;
  qrtt_features(piece: number): number;
  qrtt_heard(piece: number, lpPtr: number, lpLen: number, vocab: number): number;
  qrtt_finish(namePtr: number, nameLen: number, mappingPtr: number, mappingLen: number, blankPenalty: number): number;
  qrtt_clear(): void;
}

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

let wasm: QrttWasmExports | null = null;
let sileroSession: ort.InferenceSession | null = null;
let sileroHasSr = false;
let pool: CtcPool | null = null;
let cancelled = false;

function post(msg: Record<string, unknown>) {
  self.postMessage(msg);
}

function readResultBytes(): Uint8Array {
  const ptr = wasm!.qrtt_result_ptr();
  const len = wasm!.qrtt_result_len();
  return new Uint8Array(wasm!.memory.buffer, ptr, len).slice();
}

function readResultJson<T = any>(): T {
  return JSON.parse(textDecoder.decode(readResultBytes())) as T;
}

function readResultF32(): Float32Array {
  const bytes = readResultBytes();
  return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
}

/** After a failed call the result buffer holds the error text. */
function readError(): string {
  return textDecoder.decode(readResultBytes()) || 'WASM call failed';
}

function withBytes<T>(data: Uint8Array, fn: (ptr: number, len: number) => T): T {
  const len = data.byteLength;
  const ptr = wasm!.qrtt_alloc(Math.max(1, len));
  try {
    if (len > 0) {
      new Uint8Array(wasm!.memory.buffer, ptr, len).set(data);
    }
    return fn(ptr, len);
  } finally {
    wasm!.qrtt_dealloc(ptr, Math.max(1, len));
  }
}

function withF32<T>(data: Float32Array, fn: (ptr: number, count: number) => T): T {
  const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return withBytes(bytes, (ptr) => fn(ptr, data.length));
}

function checkRc(rc: number, label: string) {
  if (rc !== 0) {
    throw new Error(`${label}: ${readError()}`);
  }
}

async function runSileroStep(
  xBuf: Float32Array,
  streams: number,
  state: Float32Array,
): Promise<{ probs: Float32Array<ArrayBuffer>; state: Float32Array<ArrayBuffer> }> {
  const feeds: Record<string, ort.Tensor> = {
    input: new ort.Tensor('float32', xBuf, [streams, WINDOW + CONTEXT]),
    state: new ort.Tensor('float32', state, [2, streams, 128]),
  };
  if (sileroHasSr) {
    feeds.sr = new ort.Tensor('int64', BigInt64Array.from([16000n]), []);
  }
  const outs = await sileroSession!.run(feeds);
  const pOut = outs[sileroSession!.outputNames[0]];
  const sOut = outs[sileroSession!.outputNames[1]];
  const pData = pOut.data as Float32Array;
  const probs = new Float32Array(streams);
  for (let i = 0; i < streams; i++) probs[i] = pData[i];
  const nextState = new Float32Array(sOut.data as Float32Array);
  return { probs, state: nextState };
}

async function runSilero(audio: Float32Array, splitPoints: number[]): Promise<Float32Array> {
  const nWin = Math.floor((audio.length + WINDOW - 1) / WINDOW);
  const windows = new Float32Array(nWin * WINDOW);
  windows.set(audio);

  if (nWin <= 3000 || splitPoints.length <= 2) {
    const probs = new Float32Array(nWin);
    const xBuf = new Float32Array(WINDOW + CONTEXT);
    let state = new Float32Array(2 * 128);
    for (let i = 0; i < nWin; i++) {
      if (cancelled) throw new Error('Stopped by user');
      xBuf.set(windows.subarray(i * WINDOW, (i + 1) * WINDOW), CONTEXT);
      const step = await runSileroStep(xBuf, 1, state);
      probs[i] = step.probs[0];
      state = step.state;
      xBuf.copyWithin(0, WINDOW, WINDOW + CONTEXT);
      if ((i + 1) % 250 === 0 || i + 1 === nWin) {
        const pct = ((i + 1) / Math.max(1, nWin)) * 100;
        post({
          type: 'progress',
          data: {
            stage: 'vad',
            percent: Math.round(pct),
            message: `Detecting speech… ${Math.round(pct)}%`,
          },
        });
      }
    }
    return probs;
  }

  // Batched silence-valley execution matching qrtt-rust/src/listen (Silero streams)
  const streams = splitPoints.length - 1;
  const chunks: Array<[number, number]> = [];
  let maxC = 0;
  for (let b = 0; b < streams; b++) {
    const a = splitPoints[b];
    const e = splitPoints[b + 1];
    chunks.push([a, e]);
    if (e - a > maxC) maxC = e - a;
  }
  const batched = new Float32Array(streams * maxC * WINDOW);
  for (let b = 0; b < streams; b++) {
    const [a, e] = chunks[b];
    batched.set(windows.subarray(a * WINDOW, e * WINDOW), b * maxC * WINDOW);
  }
  const xBuf = new Float32Array(streams * (WINDOW + CONTEXT));
  let state = new Float32Array(2 * streams * 128);
  const raw = new Float32Array(streams * maxC);

  for (let step = 0; step < maxC; step++) {
    if (cancelled) throw new Error('Stopped by user');
    for (let b = 0; b < streams; b++) {
      const dst = b * (WINDOW + CONTEXT) + CONTEXT;
      const src = b * maxC * WINDOW + step * WINDOW;
      xBuf.set(batched.subarray(src, src + WINDOW), dst);
    }
    const out = await runSileroStep(xBuf, streams, state);
    for (let b = 0; b < streams; b++) {
      raw[b * maxC + step] = out.probs[b];
    }
    state = out.state;
    for (let b = 0; b < streams; b++) {
      const base = b * (WINDOW + CONTEXT);
      xBuf.copyWithin(base, base + WINDOW, base + WINDOW + CONTEXT);
    }
    if ((step + 1) % 200 === 0 || step + 1 === maxC) {
      const pct = ((step + 1) / Math.max(1, maxC)) * 100;
      post({
        type: 'progress',
        data: {
          stage: 'vad',
          percent: Math.round(pct),
          message: `Detecting speech… ${Math.round(pct)}%`,
        },
      });
    }
  }

  const probs = new Float32Array(nWin);
  let cursor = 0;
  for (let b = 0; b < streams; b++) {
    const [a, e] = chunks[b];
    const len = e - a;
    probs.set(raw.subarray(b * maxC, b * maxC + len), cursor);
    cursor += len;
  }
  return probs;
}

interface InitPayload {
  type: 'init';
  sileroOnnx: ArrayBuffer;
  zipformerOnnx: Blob;
  ctcPorts: MessagePort[];
  tokensTxt: ArrayBuffer;
  versesJson: ArrayBuffer;
  refNormTxt: ArrayBuffer;
  phIndexNpy: ArrayBuffer;
  surahInfoJson: ArrayBuffer;
  wasmUrl: string;
}

interface AlignPayload {
  type: 'align';
  jobId: number;
  audioBuffer: ArrayBuffer;
  qiraat: string;
  mappingJson: ArrayBuffer | null;
  blankPenalty?: number;
}

type WorkerCommand = InitPayload | AlignPayload | { type: 'ctcCrashed'; index: number; message: string } | { type: 'cancel' };

async function handleInit(msg: InitPayload) {
  post({
    type: 'progress',
    data: { stage: 'loading', progress: 6, message: 'Loading WebAssembly alignment engine…' },
  });

  if (!wasm) {
    const res = await fetch(msg.wasmUrl);
    if (!res.ok) throw new Error(`Failed to fetch ${msg.wasmUrl} (HTTP ${res.status})`);
    const bytes = await res.arrayBuffer();
    const { instance } = await WebAssembly.instantiate(bytes, {});
    wasm = instance.exports as unknown as QrttWasmExports;
  }

  // The speech model takes longest to load, so it loads next to everything below.
  pool = new CtcPool(msg.ctcPorts, msg.zipformerOnnx);

  const versesBytes = new Uint8Array(msg.versesJson);
  const refNormBytes = new Uint8Array(msg.refNormTxt);
  const npyBytes = new Uint8Array(msg.phIndexNpy);
  const tokensBytes = new Uint8Array(msg.tokensTxt);
  const surahInfoBytes = new Uint8Array(msg.surahInfoJson);

  post({
    type: 'progress',
    data: { stage: 'loading', progress: 8, message: 'Indexing Quran phoneme reference…' },
  });

  // Allocate all init buffers sequentially so pointers remain valid inside WASM linear memory.
  const pVerses = wasm.qrtt_alloc(Math.max(1, versesBytes.byteLength));
  const pRef = wasm.qrtt_alloc(Math.max(1, refNormBytes.byteLength));
  const pNpy = wasm.qrtt_alloc(Math.max(1, npyBytes.byteLength));
  const pTok = wasm.qrtt_alloc(Math.max(1, tokensBytes.byteLength));
  const pInfo = wasm.qrtt_alloc(Math.max(1, surahInfoBytes.byteLength));
  try {
    new Uint8Array(wasm.memory.buffer, pVerses, versesBytes.byteLength).set(versesBytes);
    new Uint8Array(wasm.memory.buffer, pRef, refNormBytes.byteLength).set(refNormBytes);
    new Uint8Array(wasm.memory.buffer, pNpy, npyBytes.byteLength).set(npyBytes);
    new Uint8Array(wasm.memory.buffer, pTok, tokensBytes.byteLength).set(tokensBytes);
    if (surahInfoBytes.byteLength > 0) {
      new Uint8Array(wasm.memory.buffer, pInfo, surahInfoBytes.byteLength).set(surahInfoBytes);
    }
    const rc = wasm.qrtt_init(
      pVerses, versesBytes.byteLength,
      pRef, refNormBytes.byteLength,
      pNpy, npyBytes.byteLength,
      pTok, tokensBytes.byteLength,
      pInfo, surahInfoBytes.byteLength,
    );
    checkRc(rc, 'qrtt_init');
  } finally {
    wasm.qrtt_dealloc(pVerses, Math.max(1, versesBytes.byteLength));
    wasm.qrtt_dealloc(pRef, Math.max(1, refNormBytes.byteLength));
    wasm.qrtt_dealloc(pNpy, Math.max(1, npyBytes.byteLength));
    wasm.qrtt_dealloc(pTok, Math.max(1, tokensBytes.byteLength));
    wasm.qrtt_dealloc(pInfo, Math.max(1, surahInfoBytes.byteLength));
  }

  post({
    type: 'progress',
    data: { stage: 'loading', progress: 10, message: 'Initializing Silero VAD model…' },
  });
  ort.env.wasm.numThreads = 1;
  sileroSession = await ort.InferenceSession.create(new Uint8Array(msg.sileroOnnx), {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all',
  });
  sileroHasSr = sileroSession.inputNames.includes('sr');

  post({
    type: 'progress',
    data: { stage: 'loading', progress: 11, message: 'Initializing Zipformer CTC model…' },
  });
  await pool.ready();

  post({ type: 'ready' });
}

async function handleAlign(msg: AlignPayload) {
  if (!wasm || !sileroSession || !pool) {
    throw new Error('Web alignment worker is not initialized.');
  }
  cancelled = false;
  const audio = new Float32Array(msg.audioBuffer);
  const tStart = performance.now();

  try {
    // 1. Mapping file of the qiraa, if its ayahs are not numbered like Hafs
    const mappingBytes = msg.mappingJson ? new Uint8Array(msg.mappingJson) : new Uint8Array(0);
    checkRc(withBytes(textEncoder.encode(msg.qiraat || 'hafs'), (ptr, len) => wasm!.qrtt_mapping(ptr, len)), 'qrtt_mapping');
    const mappingName = readResultBytes();
    if (mappingName.length > 0 && mappingBytes.length === 0) {
      throw new Error(`The ayah mapping for "${msg.qiraat}" was not loaded.`);
    }

    // 2. Begin audio & compute silence-valley split points
    post({
      type: 'progress',
      data: { stage: 'vad', percent: 0, message: 'Analyzing audio energy…' },
    });
    checkRc(withF32(audio, (ptr, count) => wasm!.qrtt_begin(ptr, count)), 'qrtt_begin');
    const splitPoints = readResultJson<number[]>();
    const duration = audio.length / SAMPLE_RATE;

    // 3. Silero VAD inference via onnxruntime-web
    const probs = await runSilero(audio, splitPoints);
    if (cancelled) throw new Error('Stopped by user');

    // 4. Rust VAD post-processing + Kaldi 80-bin fbank
    post({
      type: 'progress',
      data: { stage: 'vad', percent: 100, message: 'Computing acoustic features…' },
    });
    checkRc(withF32(probs, (ptr, count) => wasm!.qrtt_speech(ptr, count)), 'qrtt_speech');
    const pieces = readResultJson<number>();

    // 5. Zipformer CTC over the pieces of speech, several at a time
    const features = (piece: number) => {
      checkRc(wasm!.qrtt_features(piece), 'qrtt_features');
      return readResultF32();
    };
    const heard = (piece: number, logprobs: Float32Array, vocab: number) => {
      if (cancelled) throw new Error('Stopped by user');
      checkRc(withF32(logprobs, (ptr, count) => wasm!.qrtt_heard(piece, ptr, count, vocab)), 'qrtt_heard');
    };
    const asrStart = performance.now();
    let done = 0;
    await pool.run(pieces, features, (piece, { logprobs, vocab }) => {
      heard(piece, logprobs, vocab);
      done += 1;
      const pct = (done / pieces) * 100;
      const elapsedSec = Math.max(0.001, (performance.now() - asrStart) / 1000);
      post({
        type: 'progress',
        data: {
          stage: 'transcribing',
          percent: Math.round(pct * 10) / 10,
          elapsed: Math.round(elapsedSec * 10) / 10,
          speed_x: Math.round((duration * done / pieces / elapsedSec) * 10) / 10,
          message: `Transcribing ${Math.round(pct)}%`,
        },
      });
    });

    // 6. Speech recovery pass over untranscribed gaps
    checkRc(wasm.qrtt_recover(), 'qrtt_recover');
    const gaps = readResultJson<number>();
    let recovered = 0;
    await pool.run(gaps, features, (gap, { logprobs, vocab }) => {
      heard(gap, logprobs, vocab);
      recovered += 1;
      post({
        type: 'progress',
        data: { stage: 'transcribing', percent: 100, message: `Recovering gap ${recovered}/${gaps}…` },
      });
    });

    // 7. Banded CTC Viterbi alignment + multi-surah matching + qiraat mapping + letter timings
    post({
      type: 'progress',
      data: { stage: 'aligning', percent: 0, message: 'Aligning word timings (CTC)…' },
    });
    checkRc(
      withBytes(mappingName, (namePtr, nameLen) => withBytes(mappingBytes, (ptr, len) =>
        wasm!.qrtt_finish(namePtr, nameLen, ptr, len, msg.blankPenalty ?? 4.0))),
      'qrtt_finish',
    );
    const result = readResultJson();
    const totalSec = Math.max(0.001, (performance.now() - tStart) / 1000);
    const rtf = duration / totalSec;

    post({
      type: 'progress',
      data: {
        stage: 'matching',
        percent: 100,
        message: 'Word matching complete',
      },
    });
    post({
      type: 'complete',
      jobId: msg.jobId,
      result,
      durationSeconds: duration,
      realTimeFactor: rtf,
    });
  } finally {
    wasm.qrtt_clear();
  }
}

self.onmessage = async (event: MessageEvent<WorkerCommand>) => {
  const msg = event.data;
  if (msg.type === 'cancel') {
    cancelled = true;
    return;
  }
  if (msg.type === 'ctcCrashed') {
    pool?.crashed(msg.index, msg.message);
    return;
  }
  try {
    if (msg.type === 'init') {
      await handleInit(msg);
    } else if (msg.type === 'align') {
      await handleAlign(msg);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    post({
      type: 'error',
      jobId: 'jobId' in msg ? msg.jobId : undefined,
      message,
    });
  }
};
