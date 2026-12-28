/** Reads single values out of JSON that other tools may have written. */
import type { SurahStatus } from '../../types/aligner';

export function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Missing required cloud field: ${field}.`);
  }
  return value.trim();
}

/** Other tools write `null` for "no value"; it means the same as a missing field. */
export function isMissing(value: unknown): value is null | undefined {
  return value === undefined || value === null;
}

export function optionalString(value: unknown, field: string): string | undefined {
  if (isMissing(value)) return undefined;
  if (typeof value !== 'string') throw new Error(`Cloud field ${field} must be a string.`);
  return value.trim().length > 0 ? value.trim() : undefined;
}

export function requireNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Cloud field ${field} must be a finite number.`);
  }
  return value;
}

export function optionalNumber(value: unknown, field: string): number | undefined {
  if (isMissing(value)) return undefined;
  return requireNumber(value, field);
}

function requireBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`Cloud field ${field} must be a boolean.`);
  return value;
}

export function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (isMissing(value)) return undefined;
  return requireBoolean(value, field);
}

export function parseStatus(value: unknown, _field: string): SurahStatus | undefined {
  // Status is cosmetic metadata: an unknown or missing value must never stop a
  // dataset from opening. Older manifests used free-form labels here.
  if (typeof value !== 'string') return undefined;
  const valid: SurahStatus[] = ['verified', 'needs_review', 'aligned', 'unaligned'];
  const normalized = value.trim().toLowerCase();
  return valid.includes(normalized as SurahStatus) ? normalized as SurahStatus : undefined;
}

export function parseSurahNumber(value: unknown, field: string): number {
  const number = requireNumber(value, field);
  if (!Number.isInteger(number) || number < 1 || number > 114) {
    throw new Error(`Cloud field ${field} must be a surah number between 1 and 114.`);
  }
  return number;
}

/** Al-Baqarah alone has 286 ayahs, so this must not reuse the surah range. */
export function parseAyahNumber(value: unknown, field: string): number {
  const number = requireNumber(value, field);
  if (!Number.isInteger(number) || number < 1 || number > 286) {
    throw new Error(`Cloud field ${field} must be an ayah number between 1 and 286.`);
  }
  return number;
}

/** Accepts [1, "2", 36] and skips junk instead of failing the whole manifest. */
export function parseSurahList(value: unknown, field: string): number[] | undefined {
  if (isMissing(value)) return undefined;
  if (!Array.isArray(value)) throw new Error(`Cloud field ${field} must be an array.`);
  const numbers: number[] = [];
  for (const entry of value) {
    const number = typeof entry === 'string' ? Number(entry.trim()) : entry;
    if (typeof number === 'number' && Number.isInteger(number) && number >= 1 && number <= 114) {
      numbers.push(number);
    }
  }
  return [...new Set(numbers)];
}

/** Word positions are per-ayah and can exceed 114 (e.g. 2:282). */
export function parseWordIndex(value: unknown, field: string): number {
  const number = requireNumber(value, field);
  if (!Number.isInteger(number) || number < 1) {
    throw new Error(`Cloud field ${field} must be a word index of 1 or greater.`);
  }
  return number;
}

export function parseStringArray(value: unknown, field: string): string[] | undefined {
  if (isMissing(value)) return undefined;
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw new Error(`Cloud field ${field} must be an array of strings.`);
  }
  return value as string[];
}

export function parsePeaks(value: unknown): number[] | undefined {
  if (isMissing(value)) return undefined;
  if (!Array.isArray(value) || value.some(item => typeof item !== 'number' || !Number.isFinite(item))) {
    throw new Error('Cloud field peaks must be an array of finite numbers.');
  }
  return value as number[];
}
