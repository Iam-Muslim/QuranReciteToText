/// <reference lib="webworker" />
/**
 * Runs the Zipformer CTC model on one piece of speech at a time.
 *
 * The page starts several of these and connects each to `qrttAlign.worker.ts` with a message port.
 * Every piece starts from zeroed states, so the pieces can run side by side and the result does not
 * depend on how many workers there are.
 */

import * as ort from 'onnxruntime-web/wasm';

const NUM_BINS = 80;
const CHUNK_LEN = 48;
const T_LEN = 61;
const FLUSH_PAD_FRAMES = 36;

export type CtcRequest = { type: 'init'; model: Blob } | { type: 'run'; feats: Float32Array };
export type CtcReply =
  | { type: 'ready' }
  | { type: 'done'; logprobs: Float32Array; vocab: number }
  | { type: 'error'; message: string };

let session: ort.InferenceSession | null = null;

async function load(model: Blob) {
  // One thread each: the speed comes from the number of workers, and threads inside
  // onnxruntime-web would need cross-origin isolation headers.
  ort.env.wasm.numThreads = 1;
  session = await ort.InferenceSession.create(new Uint8Array(await model.arrayBuffer()), {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all',
  });
}

async function transcribe(feats: Float32Array): Promise<{ logprobs: Float32Array; vocab: number }> {
  if (!session) throw new Error('The speech model is not loaded.');
  const frames = Math.floor(feats.length / NUM_BINS);
  if (frames === 0) return { logprobs: new Float32Array(0), vocab: 0 };

  const chunks = Math.ceil((frames + FLUSH_PAD_FRAMES) / CHUNK_LEN);
  const padded = new Float32Array(Math.max(T_LEN, (chunks - 1) * CHUNK_LEN + T_LEN) * NUM_BINS);
  padded.set(feats);

  const feeds: Record<string, ort.Tensor> = {};
  const stateNames: string[] = [];
  for (const meta of session.inputMetadata) {
    if (meta.name === 'x' || !meta.isTensor) continue;
    const dims = meta.shape.map((d) => (typeof d === 'number' ? d : 1));
    const size = dims.reduce((a, b) => a * b, 1);
    feeds[meta.name] = meta.type === 'int64'
      ? new ort.Tensor('int64', new BigInt64Array(size), dims)
      : new ort.Tensor('float32', new Float32Array(size), dims);
    stateNames.push(meta.name);
  }

  const parts: Float32Array[] = [];
  let vocab = 0;
  for (let pos = 0; (pos + T_LEN) * NUM_BINS <= padded.length; pos += CHUNK_LEN) {
    const x = padded.subarray(pos * NUM_BINS, (pos + T_LEN) * NUM_BINS);
    const out = await session.run({ ...feeds, x: new ort.Tensor('float32', x, [1, T_LEN, NUM_BINS]) });
    const lp = out[session.outputNames[0]];
    vocab = Number(lp.dims[lp.dims.length - 1]);
    parts.push((lp.data as Float32Array).slice());
    stateNames.forEach((name, k) => { feeds[name] = out[session!.outputNames[k + 1]]; });
  }

  const logprobs = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    logprobs.set(part, at);
    at += part.length;
  }
  return { logprobs, vocab };
}

async function answer(port: MessagePort, msg: CtcRequest) {
  const reply = (out: CtcReply, transfer: Transferable[] = []) => port.postMessage(out, transfer);
  try {
    if (msg.type === 'init') {
      await load(msg.model);
      reply({ type: 'ready' });
    } else {
      const { logprobs, vocab } = await transcribe(msg.feats);
      reply({ type: 'done', logprobs, vocab }, [logprobs.buffer]);
    }
  } catch (error) {
    reply({ type: 'error', message: error instanceof Error ? error.message : String(error) });
  }
}

// The only message from the page is the port to the alignment worker.
self.onmessage = (event: MessageEvent<MessagePort>) => {
  const port = event.data;
  port.onmessage = ({ data }: MessageEvent<CtcRequest>) => void answer(port, data);
};
