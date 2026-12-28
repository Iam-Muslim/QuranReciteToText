/** Checks the dataset and the access token. */
import { isRecord } from '../jsonGuards';
import { fetchWithRetry, isAbortError } from './hubRequests';
import { getHfRepo, getHfToken, normalizeHfRepoInput } from './settings';

export interface HfConnectionStatus {
  ok: boolean;
  /** Authenticated Hugging Face user, when the token is valid. */
  user?: string;
  /** Normalized "owner/repository" that was actually probed. */
  repo?: string;
  repoExists: boolean;
  error?: string;
}

export interface VerifyHfConnectionOptions {
  /**
   * Upload checks must prove a write token is present. Public dataset browsing
   * can probe anonymously, so the Dataset Settings test sets this to false.
   */
  requireToken?: boolean;
}

/**
 * Checks the token and the dataset before an upload, so a first export reports
 * "token invalid" / "dataset missing" instead of failing inside the commit.
 *
 * With `requireToken: false`, a missing token means "public read probe": the
 * dataset API is queried without Authorization. This is what the connection
 * dialog uses, so public datasets can be tested before a token is added.
 */
export async function verifyHfConnection(
  repoInput?: string,
  tokenInput?: string,
  abortSignal?: AbortSignal,
  options: VerifyHfConnectionOptions = {},
): Promise<HfConnectionStatus> {
  // An explicitly empty input must never silently fall back to the built-in
  // default dataset. Only a completely omitted argument means "use current".
  const rawRepo = repoInput === undefined ? getHfRepo() : repoInput.trim();
  if (rawRepo.length === 0) {
    return { ok: false, repoExists: false, error: 'Enter a Hugging Face dataset repository first.' };
  }

  let repo: string;
  try {
    repo = normalizeHfRepoInput(rawRepo);
  } catch (error) {
    return { ok: false, repoExists: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (!repo.includes('/')) {
    return { ok: false, repoExists: false, repo, error: 'Repository must use "owner/repository" format.' };
  }

  const token = (tokenInput ?? getHfToken()).trim();
  const publicProbe = token.length === 0 && options.requireToken === false;
  if (token.length === 0 && !publicProbe) {
    return { ok: false, repo, repoExists: false, error: 'Add a Hugging Face write token first.' };
  }

  const headers: Record<string, string> = token.length > 0
    ? { Authorization: `Bearer ${token}` }
    : {};
  let user = '';
  let repoInfoResult: PromiseSettledResult<Response>;
  try {
    const whoamiRequest: Promise<Response | null> = token.length > 0
      ? fetchWithRetry('https://huggingface.co/api/whoami-v2', { headers, cache: 'no-store' }, abortSignal)
      : Promise.resolve(null);
    const [whoamiSettled, repoSettled] = await Promise.allSettled([
      whoamiRequest,
      fetchWithRetry(`https://huggingface.co/api/datasets/${repo}`, { headers, cache: 'no-store' }, abortSignal),
    ]);
    repoInfoResult = repoSettled;
    if (whoamiSettled.status === 'rejected') throw whoamiSettled.reason;
    const whoami = whoamiSettled.value;
    if (whoami) {
      if (whoami.status === 401) {
        return { ok: false, repo, repoExists: false, error: 'Hugging Face rejected the token (401). Create a new token with write access.' };
      }
      if (!whoami.ok) {
        return { ok: false, repo, repoExists: false, error: `Could not verify the Hugging Face token (HTTP ${whoami.status}).` };
      }
      const identity: unknown = await whoami.json();
      if (isRecord(identity) && typeof identity.name === 'string') user = identity.name;
    }
  } catch (error) {
    if (isAbortError(error)) throw error;
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, repo, repoExists: false, error: `Could not reach Hugging Face: ${message}` };
  }

  if (repoInfoResult.status === 'rejected') {
    if (isAbortError(repoInfoResult.reason)) throw repoInfoResult.reason;
    // Never claim a successful public probe when the dataset request itself
    // failed. Keep the upload path's existing lenient behavior for authenticated
    // checks (the commit reports the real error).
    if (publicProbe) {
      const message = repoInfoResult.reason instanceof Error
        ? repoInfoResult.reason.message
        : String(repoInfoResult.reason);
      return { ok: false, repo, repoExists: false, error: `Could not reach Hugging Face: ${message}` };
    }
    return { ok: true, repo, user, repoExists: false };
  }
  const repoInfo = repoInfoResult.value;
  if (repoInfo.status === 200) return { ok: true, repo, user, repoExists: true };
  if (repoInfo.status === 404) return { ok: true, repo, user, repoExists: false };
  if (repoInfo.status === 401 || repoInfo.status === 403) {
    return {
      ok: false,
      repo,
      repoExists: false,
      error: token.length > 0
        ? `The token has no access to ${repo} (HTTP ${repoInfo.status}).`
        : `Dataset "${repo}" is private or not accessible. Add a Hugging Face token with read access.`,
    };
  }
  if (publicProbe) {
    return { ok: false, repo, repoExists: false, error: `Hugging Face returned HTTP ${repoInfo.status} for ${repo}.` };
  }
  // A private repo can hide behind unrelated codes; let the upload decide.
  return { ok: true, repo, user, repoExists: false };
}
