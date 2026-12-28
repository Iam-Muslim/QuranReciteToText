/** The dataset and access token the user chose. */

const STORAGE_KEY_REPO = 'quran_hf_dataset_repo';

const STORAGE_KEY_TOKEN = 'quran_hf_access_token';

export const DEFAULT_HF_REPO = 'TheGreatQuran/Quran-recite2text';

const memorySettings = new Map<string, string>();

function readSetting(key: string): string {
  const inMemory = memorySettings.get(key);
  if (inMemory !== undefined) return inMemory;
  if (typeof localStorage === 'undefined') return '';
  try {
    const stored = localStorage.getItem(key) ?? '';
    if (stored.length > 0) memorySettings.set(key, stored);
    return stored;
  } catch (error) {
    console.warn('Could not read cloud setting:', error);
    return '';
  }
}

function writeSetting(key: string, value: string): void {
  // Keep the value for this session even when storage is unavailable, so the
  // dataset the user just selected is the one used for the next request.
  memorySettings.set(key, value);
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(key, value);
  } catch (error) {
    console.warn('Could not write cloud setting:', error);
  }
}

/** Accepts Hugging Face URLs, "datasets/owner/repo", or "owner/repo". */
export function normalizeHfRepoInput(input: string): string {
  const cleaned = input.trim().replace(/\/+$/, '');
  if (cleaned.length === 0) return DEFAULT_HF_REPO;

  const datasetUrl = cleaned.match(/huggingface\.co\/datasets\/([^/?#]+\/[^/?#]+)/i);
  if (datasetUrl?.[1]) return datasetUrl[1];

  const plainUrl = cleaned.match(/huggingface\.co\/([^/?#]+\/[^/?#]+)/i);
  if (plainUrl?.[1]) return plainUrl[1];

  const shorthand = cleaned.match(/^(?:datasets\/)?([^/?#]+\/[^/?#]+)/i);
  if (shorthand?.[1]) return shorthand[1];

  throw new Error('Repository must use "owner/repository" format.');
}

export function getHfRepo(): string {
  const stored = readSetting(STORAGE_KEY_REPO);
  if (stored.length === 0) return DEFAULT_HF_REPO;
  return normalizeHfRepoInput(stored);
}

export function setHfRepo(repo: string): void {
  writeSetting(STORAGE_KEY_REPO, normalizeHfRepoInput(repo));
}

export function getHfToken(): string {
  return readSetting(STORAGE_KEY_TOKEN);
}

export function setHfToken(token: string): void {
  writeSetting(STORAGE_KEY_TOKEN, token.trim());
}

export function getHfHeaders(): Record<string, string> {
  const token = getHfToken();
  return token.length > 0 ? { Authorization: `Bearer ${token}` } : {};
}
