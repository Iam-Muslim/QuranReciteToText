/** Requests to the Hub: retries, cancelling and file lists. */
import { listCommits, listFiles } from '@huggingface/hub';
import { stripFolderSlashes } from './paths';
import { getHfHeaders, getHfToken } from './settings';

export function authHint(status: number): string {
  return status === 401 || status === 403
    ? ' The dataset may be private — add a Hugging Face token in Dataset Settings.'
    : '';
}

export interface RepoFileEntry {
  type: string;
  path: string;
  size: number;
  /** Git blob SHA-1 for small files; LFS/Xet metadata is exposed separately. */
  oid?: string;
  lfsOid?: string;
  xetHash?: string;
}

/** Raw file listing; one paginated call to the Hugging Face tree API. */
/** True for a Hub API 404 (empty repo, or a folder that does not exist yet). */
function isHubNotFound(error: unknown): boolean {
  return Boolean(
    error
    && typeof error === 'object'
    && (error as { statusCode?: number }).statusCode === 404,
  );
}

/** Bypass Chromium/WebView2 HTTP cache for Hub metadata, commits, and manifests. */
const noStoreFetch: typeof fetch = (input, init) => {
  if (!init) return fetch(input, { cache: 'no-store' });
  return init.cache ? fetch(input, init) : fetch(input, { ...init, cache: 'no-store' });
};

export const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

export const RETRY_DELAYS_MS = [350, 900, 1800];

export function isAbortError(error: unknown): boolean {
  return error instanceof DOMException
    ? error.name === 'AbortError'
    : Boolean(error && typeof error === 'object' && (error as { name?: string }).name === 'AbortError');
}

export function isTransientHubError(error: unknown): boolean {
  if (isAbortError(error)) return false;
  if (error && typeof error === 'object') {
    const status = (error as { statusCode?: number; status?: number }).statusCode
      ?? (error as { status?: number }).status;
    if (typeof status === 'number') {
      return RETRYABLE_HTTP_STATUSES.has(status);
    }
  }
  const message = error instanceof Error ? error.message : String(error);
  return /network|failed to fetch|load failed|econnreset|etimedout|timeout|502|503|504|429/i.test(message);
}

export async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  throwIfAborted(signal);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function retryTransientOperation<T>(
  operation: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    throwIfAborted(signal);
    if (attempt > 0) {
      await sleepWithAbort(RETRY_DELAYS_MS[attempt - 1], signal);
    }
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt >= RETRY_DELAYS_MS.length || !isTransientHubError(error)) {
        throw error;
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export async function fetchWithRetry(
  input: RequestInfo | URL,
  init?: RequestInit,
  signal?: AbortSignal,
): Promise<Response> {
  const effectiveSignal = signal ?? init?.signal ?? undefined;
  let lastError: unknown;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    throwIfAborted(effectiveSignal);
    if (attempt > 0) {
      await sleepWithAbort(RETRY_DELAYS_MS[attempt - 1], effectiveSignal);
    }
    try {
      const response = await fetch(input, {
        ...init,
        ...(effectiveSignal ? { signal: effectiveSignal } : {}),
      });
      if (!RETRYABLE_HTTP_STATUSES.has(response.status) || attempt >= RETRY_DELAYS_MS.length) {
        return response;
      }
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
      if (attempt >= RETRY_DELAYS_MS.length || !isTransientHubError(error)) {
        throw error;
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export async function listRepoFiles(
  repo: string,
  token?: string,
  path?: string,
  revision?: string,
  abortSignal?: AbortSignal,
): Promise<RepoFileEntry[]> {
  const accessToken = (token ?? getHfToken()).trim();
  const params: {
    repo: { type: 'dataset'; name: string };
    recursive: true;
    path?: string;
    revision?: string;
    accessToken?: string;
    fetch?: typeof fetch;
    abortSignal?: AbortSignal;
  } = { repo: { type: 'dataset', name: repo }, recursive: true, fetch: noStoreFetch };
  if (path) params.path = stripFolderSlashes(path);
  if (revision) params.revision = revision;
  if (accessToken.length > 0) params.accessToken = accessToken;
  if (abortSignal) params.abortSignal = abortSignal;

  return retryTransientOperation(async () => {
    const files: RepoFileEntry[] = [];
    try {
      for await (const entry of listFiles(params)) {
        throwIfAborted(abortSignal);
        files.push({
          type: entry.type,
          path: entry.path,
          size: entry.size ?? 0,
          oid: entry.oid,
          lfsOid: entry.lfs?.oid,
          xetHash: entry.xetHash,
        });
      }
    } catch (error) {
      // A brand-new project folder (or an empty dataset) does not exist yet.
      // Uploading must treat that as "no remote files", not as a failure.
      if (isHubNotFound(error)) return [];
      throw error;
    }
    return files;
  }, abortSignal);
}

async function fetchCloudDocument(url: string, signal?: AbortSignal): Promise<unknown> {
  const response = await fetch(url, { cache: 'no-store', headers: getHfHeaders(), signal });
  if (!response.ok) throw new Error(`Could not read ${url} (HTTP ${response.status}).`);
  return response.json();
}

/** A single transient network hiccup must not abort a whole project import. */
export async function fetchCloudDocumentWithRetry(url: string, signal?: AbortSignal): Promise<unknown> {
  try {
    return await fetchCloudDocument(url, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    await new Promise(resolve => setTimeout(resolve, 400));
    return fetchCloudDocument(url, signal);
  }
}

function abortError(): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('Import cancelled.', 'AbortError');
  }
  const error = new Error('Import cancelled.');
  error.name = 'AbortError';
  return error;
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

/** Bounded parallelism: fetch many surah files at once without flooding the host. */
export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      throwIfAborted(signal);
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await worker(items[index]);
    }
  });
  await Promise.all(runners);
  throwIfAborted(signal);
  return results;
}

export async function remoteHeadOid(repo: string, token: string, abortSignal?: AbortSignal): Promise<string> {
  return retryTransientOperation(async () => {
    try {
      for await (const commit of listCommits({
        repo: { type: 'dataset', name: repo },
        accessToken: token,
        batchSize: 1,
        fetch: noStoreFetch,
      })) {
        throwIfAborted(abortSignal);
        return commit.oid;
      }
    } catch (error) {
      // An existing but still-empty dataset has no commits yet.
      if (isHubNotFound(error)) return '';
      throw error;
    }
    return '';
  }, abortSignal);
}
