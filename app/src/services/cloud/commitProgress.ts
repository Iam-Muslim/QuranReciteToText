/** Sends a commit with real upload progress, and stops it when it stalls. */
import { commitIter, type CommitOperation, type CommitOutput } from '@huggingface/hub';
import {
  fetchWithRetry,
  isTransientHubError,
  RETRY_DELAYS_MS,
  RETRYABLE_HTTP_STATUSES,
  sleepWithAbort,
  throwIfAborted,
} from './hubRequests';

export interface UploadProgress {
  /** 0-100, weighted by file size. */
  percent: number;
  uploadedBytes: number;
  totalBytes: number;
  label: string;
}

function operationPath(operation: CommitOperation): string {
  return operation.path;
}

function operationSize(operation: CommitOperation): number {
  if (operation.operation !== 'addOrUpdate') return 0;
  return operation.content instanceof Blob ? operation.content.size || 0 : 0;
}

interface UploadProgressHint {
  path?: string;
  progressCallback: (progress: number) => void;
  part?: number;
  numParts?: number;
}

export function formatMegabytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0.00 MB';
  const mb = bytes / (1024 * 1024);
  if (mb >= 100) return `${mb.toFixed(0)} MB`;
  if (mb >= 10) return `${mb.toFixed(1)} MB`;
  if (mb >= 0.01) return `${mb.toFixed(2)} MB`;
  const kb = Math.max(1, Math.round(bytes / 1024));
  return `< 0.01 MB (${kb} KB)`;
}

const multipartUploadTracking = new WeakMap<
  (progress: number) => void,
  { numParts: number; partsProgress: Record<number, number> }
>();

/**
 * `fetch` with real upload progress.
 *
 * The Hub only reports upload progress through the non-standard `progressHint`
 * option, and plain `fetch` ignores it. Routing those PUT/POST bodies through
 * XMLHttpRequest gives byte-accurate progress (and makes stalls visible instead
 * of freezing the bar for minutes during one large request).
 *
 * Every other request is forwarded untouched to the platform `fetch`.
 */
const FORBIDDEN_XHR_HEADERS = new Set(['host', 'content-length', 'connection', 'origin', 'referer', 'user-agent']);

async function sendTrackedXhrOnce(
  url: string,
  init: RequestInit,
  progressHint: UploadProgressHint,
  onActivity?: () => void,
): Promise<Response> {
  const signal = init.signal;
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  const xhr = new XMLHttpRequest();
  xhr.open(init.method!, url, true);

  if (init.headers) {
    new Headers(init.headers).forEach((value, key) => {
      if (key && !FORBIDDEN_XHR_HEADERS.has(key.toLowerCase())) {
        try {
          xhr.setRequestHeader(key, value);
        } catch {
          // Ignore browser-restricted header names rather than failing the upload.
        }
      }
    });
  }

  const updateProgress = (fraction: number) => {
    const clamped = Math.max(0, Math.min(0.9999999999, fraction));
    if (progressHint.part !== undefined && progressHint.numParts !== undefined) {
      let tracking = multipartUploadTracking.get(progressHint.progressCallback);
      if (!tracking) {
        tracking = { numParts: progressHint.numParts, partsProgress: {} };
        multipartUploadTracking.set(progressHint.progressCallback, tracking);
      }
      tracking.partsProgress[progressHint.part] = clamped;
      const total = Object.values(tracking.partsProgress).reduce((sum, value) => sum + value, 0);
      progressHint.progressCallback(total >= tracking.numParts ? 0.9999999999 : total / tracking.numParts);
      return;
    }
    progressHint.progressCallback(clamped);
  };

  xhr.upload.addEventListener('progress', event => {
    onActivity?.();
    if (!event.lengthComputable || event.total <= 0) return;
    updateProgress(event.loaded === event.total ? 0.9999999999 : event.loaded / event.total);
  });

  const onAbort = () => xhr.abort();
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    return await new Promise<Response>((resolve, reject) => {
      xhr.addEventListener('load', () => {
        onActivity?.();
        if (xhr.status === 0) {
          reject(new Error('Network error while uploading a file.'));
          return;
        }
        const headers = new Headers();
        for (const line of xhr.getAllResponseHeaders().trim().split(/[\r\n]+/)) {
          const index = line.indexOf(':');
          if (index <= 0) continue;
          headers.set(line.slice(0, index).trim(), line.slice(index + 1).trim());
        }
        const emptyStatus = xhr.status === 204 || xhr.status === 205 || xhr.status === 304;
        resolve(new Response(emptyStatus ? null : (xhr.responseText || null), {
          status: xhr.status,
          statusText: xhr.statusText,
          headers,
        }));
      });
      xhr.addEventListener('error', () => reject(new Error('Network error while uploading a file.')));
      xhr.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      xhr.send(init.body as XMLHttpRequestBodyInit);
    });
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

async function fetchWithUploadProgress(
  input: RequestInfo | URL,
  init?: RequestInit,
  onActivity?: () => void,
): Promise<Response> {
  const hint = (init as (RequestInit & { progressHint?: UploadProgressHint }) | undefined)?.progressHint;
  const body = init?.body;
  const bodyIsSendable = typeof body === 'string'
    || body instanceof ArrayBuffer
    || ArrayBuffer.isView(body)
    || body instanceof Blob
    || (typeof File !== 'undefined' && body instanceof File);
  const canTrack = Boolean(
    hint
    && init
    && bodyIsSendable
    && (init.method === 'PUT' || init.method === 'POST')
    && typeof XMLHttpRequest !== 'undefined'
    && typeof input === 'string',
  );
  if (!canTrack) {
    const response = await fetchWithRetry(input, init, init?.signal ?? undefined);
    onActivity?.();
    return response;
  }

  const progressHint = hint as UploadProgressHint;
  const signal = init!.signal ?? undefined;
  let lastError: unknown;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    throwIfAborted(signal);
    if (attempt > 0) {
      // Reset progress for a retried chunk before re-sending.
      if (progressHint.part !== undefined && progressHint.numParts !== undefined) {
        const tracking = multipartUploadTracking.get(progressHint.progressCallback);
        if (tracking) tracking.partsProgress[progressHint.part] = 0;
      } else {
        progressHint.progressCallback(0);
      }
      await sleepWithAbort(RETRY_DELAYS_MS[attempt - 1], signal);
      onActivity?.();
    }
    try {
      const response = await sendTrackedXhrOnce(input as string, init!, progressHint, onActivity);
      if (response.status === 0 || (RETRYABLE_HTTP_STATUSES.has(response.status) && attempt < RETRY_DELAYS_MS.length)) {
        lastError = new Error(`Upload request failed (HTTP ${response.status}).`);
        continue;
      }
      return response;
    } catch (error) {
      lastError = error;
      if (attempt >= RETRY_DELAYS_MS.length || !isTransientHubError(error)) {
        throw error;
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/** Abort an upload that has made no progress for this long. */
const UPLOAD_STALL_TIMEOUT_MS = 120_000;

const UPLOAD_STALL_CHECK_MS = 2_000;

/**
 * One atomic commit carrying upserts AND deletions, streamed with real progress.
 *
 * We deliberately use the plain LFS/multipart transfer instead of Xet by default.
 * Xet uploads one large xorb per request with no browser upload-progress events,
 * which made a 20 MB file look frozen at ~10% for minutes; LFS multipart is the
 * mature, resumable-by-part path. Files that did not change are already filtered
 * out before this point, so no bandwidth is wasted either way.
 */
export async function commitOperationsWithProgress(
  repo: string,
  token: string,
  operations: CommitOperation[],
  commitTitle: string,
  parentCommit?: string,
  abortSignal?: AbortSignal,
  onUploadProgress?: (progress: UploadProgress) => void,
  onStatus?: (status: string) => void,
): Promise<CommitOutput | undefined> {
  const totalBytes = operations.reduce((sum, op) => sum + operationSize(op), 0);
  const sizeByPath = new Map(operations.map(op => [operationPath(op), operationSize(op)]));
  const sent = new Map<string, number>();
  const activeTransferPaths = new Set<string>();
  const dedupedPaths = new Set<string>();
  let reportedPercent = -1;
  let reportedTotalBytes = -1;
  let lastActivityAt = Date.now();
  let stalled = false;

  const transferAbort = new AbortController();
  const onCallerAbort = () => transferAbort.abort();
  abortSignal?.addEventListener('abort', onCallerAbort, { once: true });
  if (abortSignal?.aborted) transferAbort.abort();

  const touchActivity = () => {
    lastActivityAt = Date.now();
  };

  const stallTimer = setInterval(() => {
    if (transferAbort.signal.aborted) return;
    if (Date.now() - lastActivityAt >= UPLOAD_STALL_TIMEOUT_MS) {
      stalled = true;
      transferAbort.abort();
    }
  }, UPLOAD_STALL_CHECK_MS);

  const publish = (label: string, force = false) => {
    if (!onUploadProgress) return;
    let dedupedBytes = 0;
    for (const path of dedupedPaths) dedupedBytes += sizeByPath.get(path) ?? 0;
    const networkTotalBytes = Math.max(0, totalBytes - dedupedBytes);
    let uploadedBytes = 0;
    for (const [path, value] of sent) {
      if (!dedupedPaths.has(path)) uploadedBytes += (sizeByPath.get(path) ?? 0) * value;
    }
    const percent = networkTotalBytes > 0
      ? Math.min(99, Math.round((uploadedBytes / networkTotalBytes) * 100))
      : 0;
    if (!force && percent === reportedPercent && networkTotalBytes === reportedTotalBytes) return;
    reportedPercent = percent;
    reportedTotalBytes = networkTotalBytes;
    const effectiveLabel = dedupedBytes > 0 && label === 'Uploading files…'
      ? (networkTotalBytes > 0
          ? `Uploading files… (${formatMegabytes(dedupedBytes)} already on HF)`
          : 'Already on Hugging Face — finalizing commit…')
      : label;
    onUploadProgress({ percent, uploadedBytes: Math.round(uploadedBytes), totalBytes: networkTotalBytes, label: effectiveLabel });
  };

  const trackedFetch: typeof fetch = (input, init) => {
    const hint = (init as (RequestInit & { progressHint?: UploadProgressHint }) | undefined)?.progressHint;
    if (hint?.path) activeTransferPaths.add(hint.path);
    return fetchWithUploadProgress(input, init, touchActivity);
  };

  let result: CommitOutput | undefined;
  try {
    const iterator = commitIter({
      repo: { type: 'dataset', name: repo },
      accessToken: token,
      title: commitTitle,
      operations,
      parentCommit,
      useXet: false,
      // SHA-256 off the main thread for large uploads; skip worker setup for small metadata commits.
      useWebWorkers: totalBytes > 512 * 1024,
      fetch: trackedFetch,
      abortSignal: transferAbort.signal,
    });

    while (true) {
      const next = await iterator.next();
      touchActivity();
      if (next.done) {
        result = next.value;
        break;
      }
      const event = next.value;
      if (event.event === 'phase') {
        const label = event.phase === 'preuploading'
          ? 'Checking files…'
          : event.phase === 'uploadingLargeFiles'
            ? 'Uploading files…'
            : 'Finalizing commit…';
        onStatus?.(label);
        publish(label, true);
        continue;
      }
      if (event.state === 'error') continue;
      // Hashing happens before a single byte is sent; counting it would push the
      // bar to 100% before the upload even starts. Only transfer progress counts.
      if (event.state === 'hashing') {
        publish('Hashing files…');
        continue;
      }
      const clampedProgress = Math.max(0, Math.min(1, event.progress));
      if (clampedProgress < 1) {
        activeTransferPaths.add(event.path);
        dedupedPaths.delete(event.path);
        sent.set(event.path, clampedProgress);
        publish('Uploading files…');
      } else if (!activeTransferPaths.has(event.path)) {
        // When HF's LFS batch endpoint omits actions.upload (blob already stored on HF),
        // @huggingface/hub emits progress: 1 with zero network bytes transferred.
        // Subtract it from remaining network bytes instead of jumping uploadedBytes ahead.
        dedupedPaths.add(event.path);
        sent.delete(event.path);
        publish('Uploading files…', true);
      } else {
        sent.set(event.path, 1);
        publish('Uploading files…');
      }
    }
  } catch (error) {
    if (stalled) {
      throw new Error('Upload stalled with no progress for 2 minutes. Check your connection and try again.');
    }
    throw error;
  } finally {
    clearInterval(stallTimer);
    abortSignal?.removeEventListener('abort', onCallerAbort);
  }

  let dedupedBytes = 0;
  for (const path of dedupedPaths) dedupedBytes += sizeByPath.get(path) ?? 0;
  const finalTotalBytes = Math.max(0, totalBytes - dedupedBytes);
  onUploadProgress?.({ percent: 100, uploadedBytes: finalTotalBytes, totalBytes: finalTotalBytes, label: 'Committed' });
  return result;
}
