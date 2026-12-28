/** Spreads pieces of speech over several `ctc.worker.ts` workers. */

import type { CtcReply, CtcRequest } from './ctc.worker';

export interface Heard {
  logprobs: Float32Array;
  vocab: number;
}

/** The part of `MessagePort` the pool uses, so tests can stand in for it. */
export interface CtcPort {
  postMessage(msg: CtcRequest, transfer: Transferable[]): void;
  close(): void;
  onmessage: ((event: MessageEvent<CtcReply>) => void) | null;
}

/**
 * How many workers this device gets: half the logical cores, because the model gains little from
 * hyper-threads, and at most four. Every worker holds its own copy of the model, and a phone closes
 * a tab that takes too much memory, so phones get two, or one when they have little memory or do
 * not say how much they have (iPhone).
 */
export function ctcWorkerCount(cores = 2, memoryGb?: number, mobile = false): number {
  let most = 4;
  if (mobile) most = memoryGb !== undefined && memoryGb >= 4 ? 2 : 1;
  else if (memoryGb !== undefined && memoryGb <= 4) most = 2;
  return Math.max(1, Math.min(Math.floor(cores / 2), most));
}

class Slot {
  readonly ready: Promise<void>;
  readonly port: CtcPort;
  private settle: { resolve: (msg: CtcReply) => void; reject: (err: Error) => void } | null = null;

  private crash: Error | null = null;

  constructor(port: CtcPort, model: Blob, after: Promise<unknown>) {
    this.port = port;
    port.onmessage = ({ data }) => {
      if (data.type === 'error') this.settle?.reject(new Error(data.message));
      else this.settle?.resolve(data);
    };
    this.ready = after.then(() => this.ask({ type: 'init', model })).then(() => {});
    this.ready.catch(() => {});
  }

  private ask(msg: CtcRequest, transfer: Transferable[] = []): Promise<CtcReply> {
    return new Promise((resolve, reject) => {
      this.settle = { resolve, reject };
      if (this.crash) reject(this.crash);
      else this.port.postMessage(msg, transfer);
    });
  }

  crashed(message: string) {
    this.crash = new Error(message);
    this.settle?.reject(this.crash);
  }

  async run(feats: Float32Array): Promise<Heard> {
    const msg = await this.ask({ type: 'run', feats }, [feats.buffer as ArrayBuffer]);
    if (msg.type !== 'done') throw new Error('Unexpected reply from the speech model worker.');
    return msg;
  }
}

export class CtcPool {
  private slots: Slot[];
  private readonly started: readonly Slot[];

  constructor(ports: CtcPort[], model: Blob) {
    // The first one loads alone, so that work can begin as early as with a single worker.
    let loaded: Promise<unknown> = Promise.resolve();
    this.started = ports.map((port, i) => {
      const slot = new Slot(port, model, loaded);
      if (i === 0) loaded = slot.ready.catch(() => {});
      return slot;
    });
    this.slots = [...this.started];
  }

  get size(): number {
    return this.slots.length;
  }

  /** The page saw worker `index` crash; the worker itself can no longer say so. */
  crashed(index: number, message: string) {
    this.started[index]?.crashed(message);
  }

  /** Resolves when the first worker can start; the others join as they finish loading. */
  async ready(): Promise<void> {
    try {
      await Promise.any(this.slots.map((slot) => slot.ready));
    } catch (error) {
      throw (error as AggregateError).errors[0];
    }
  }

  /**
   * Transcribes pieces `0..count`. `features` and `heard` are called on this thread, `heard` in the
   * order the pieces finish. A worker that fails, for example for lack of memory, is dropped and its
   * piece goes to another one; only when none is left does the run fail.
   */
  run(
    count: number,
    features: (piece: number) => Float32Array,
    heard: (piece: number, result: Heard) => void,
  ): Promise<void> {
    if (count === 0) return Promise.resolve();
    if (this.slots.length === 0) return Promise.reject(new Error('The speech model could not be loaded.'));
    return new Promise((resolve, reject) => {
      const waiting = Array.from({ length: count }, (_, piece) => piece);
      const idle: Slot[] = [];
      let finished = 0;
      let over = false;

      const fail = (error: unknown) => {
        over = true;
        reject(error instanceof Error ? error : new Error(String(error)));
      };
      const drop = (slot: Slot, error: unknown) => {
        slot.port.close();
        this.slots = this.slots.filter((other) => other !== slot);
        if (this.slots.length === 0 && !over) fail(error);
      };
      const next = async (slot: Slot) => {
        if (over) return;
        const piece = waiting.shift();
        if (piece === undefined) {
          idle.push(slot);
          return;
        }
        let feats: Float32Array;
        try {
          feats = features(piece);
        } catch (error) {
          fail(error);
          return;
        }
        let result: Heard;
        try {
          result = await slot.run(feats);
        } catch (error) {
          waiting.unshift(piece);
          drop(slot, error);
          const other = idle.pop();
          if (other) void next(other);
          return;
        }
        if (over) return;
        try {
          heard(piece, result);
        } catch (error) {
          fail(error);
          return;
        }
        finished += 1;
        if (finished === count) {
          over = true;
          resolve();
        } else {
          void next(slot);
        }
      };

      for (const slot of [...this.slots]) {
        slot.ready.then(() => next(slot), (error) => drop(slot, error));
      }
    });
  }
}
