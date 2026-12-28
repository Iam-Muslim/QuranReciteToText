import { describe, expect, it } from 'vitest';
import { CtcPool, ctcWorkerCount, type CtcPort } from '../../workers/ctcPool';
import type { CtcRequest } from '../../workers/ctc.worker';
import { downloadUrls } from '../webAlignerAssets';

/** Answers like ctc.worker.ts; the log-probabilities are the features times ten. */
class FakeWorker implements CtcPort {
  onmessage: CtcPort['onmessage'] = null;
  runs = 0;
  readonly fails: 'init' | 'run' | null;
  constructor(fails: 'init' | 'run' | null = null) { this.fails = fails; }
  postMessage(msg: CtcRequest) {
    const answer = (data: unknown) => setTimeout(() => this.onmessage?.({ data } as MessageEvent), 1);
    if (msg.type === this.fails) answer({ type: 'error', message: 'out of memory' });
    else if (msg.type === 'init') answer({ type: 'ready' });
    else {
      this.runs += 1;
      answer({ type: 'done', logprobs: msg.feats.map((v) => v * 10), vocab: 1 });
    }
  }
  close() {}
}

function start(...workers: FakeWorker[]) {
  return new CtcPool(workers, new Blob([]));
}

async function transcribe(pool: CtcPool, count: number) {
  const got: number[][] = [];
  await pool.run(count, (i) => Float32Array.of(i), (i, r) => { got.push([i, r.logprobs[0]]); });
  return got.sort((a, b) => a[0] - b[0]);
}

const expected = (count: number) => Array.from({ length: count }, (_, i) => [i, i * 10]);

describe('CtcPool', () => {
  it('gives every piece its own result and shares the work', async () => {
    const workers = [new FakeWorker(), new FakeWorker(), new FakeWorker()];
    const pool = start(...workers);
    await pool.ready();
    expect(await transcribe(pool, 20)).toEqual(expected(20));
    expect(await transcribe(pool, 7)).toEqual(expected(7));
    expect(workers.every((w) => w.runs > 0)).toBe(true);
    expect(await transcribe(pool, 0)).toEqual([]);
  });

  it('goes on without a worker that cannot load or fails', async () => {
    for (const broken of ['init', 'run'] as const) {
      for (const workers of [[new FakeWorker(broken), new FakeWorker()], [new FakeWorker(), new FakeWorker(broken)]]) {
        const pool = start(...workers);
        await pool.ready();
        expect(await transcribe(pool, 9)).toEqual(expected(9));
      }
    }
  });

  it('goes on when the page reports a crashed worker', async () => {
    const silent = new FakeWorker();
    silent.postMessage = () => {};
    const pool = start(silent, new FakeWorker());
    setTimeout(() => pool.crashed(0, 'crashed'), 5);
    await pool.ready();
    expect(await transcribe(pool, 4)).toEqual(expected(4));
  });

  it('reports the error when no worker is left', async () => {
    await expect(start(new FakeWorker('init'), new FakeWorker('init')).ready()).rejects.toThrow('out of memory');
    const pool = start(new FakeWorker('run'), new FakeWorker('run'));
    await pool.ready();
    await expect(transcribe(pool, 5)).rejects.toThrow('out of memory');
    await expect(transcribe(pool, 5)).rejects.toThrow();
  });
});

describe('web aligner setup', () => {
  it('chooses the number of workers by cores, memory and device', () => {
    expect(ctcWorkerCount(8, 8)).toBe(4);
    expect(ctcWorkerCount(8)).toBe(4);
    expect(ctcWorkerCount(8, 4)).toBe(2);
    expect(ctcWorkerCount(2, 8)).toBe(1);
    expect(ctcWorkerCount(1, 8)).toBe(1);
    expect(ctcWorkerCount(8, 8, true)).toBe(2);
    expect(ctcWorkerCount(8, 2, true)).toBe(1);
    expect(ctcWorkerCount(6, undefined, true)).toBe(1);
  });

  it('downloads the hosted model in parts and everything else whole', () => {
    const model = 'onnx/zipformer_p_arabic_v3.int8.onnx';
    expect(downloadUrls(`/qrtt/${model}`, model)).toEqual([0, 1, 2].map((i) => `/qrtt/${model}.part${i}`));
    expect(downloadUrls(`https://cdn.test/${model}`, model)).toEqual([`https://cdn.test/${model}`]);
    expect(downloadUrls('/qrtt/ph_index.npy', 'ph_index.npy')).toEqual(['/qrtt/ph_index.npy']);
  });
});
