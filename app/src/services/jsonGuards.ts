/**
 * Small runtime guards shared by every JSON ingest path.
 *
 * Timings arrive from the aligner, from Hugging Face, and from hand-edited
 * files, so every payload is untrusted. These helpers existed as private
 * copies in three services; keeping one definition means a fix lands everywhere.
 */

export type UnknownRecord = Record<string, unknown>;

/** True for plain objects only — arrays and null are rejected. */
export function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Coerces numbers or numeric strings; anything else is undefined. */
export function numberOr(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/** Reads `<key>` seconds, falling back to `<key>_ms` milliseconds. */
export function secondsOf(raw: UnknownRecord, key: string): number | undefined {
  const direct = numberOr(raw[key]);
  if (direct !== undefined) return direct;
  const millis = numberOr(raw[`${key}_ms`]);
  return millis === undefined ? undefined : millis / 1000;
}

/** Rounds to a fixed number of decimals (default 3 = millisecond resolution). */
export function round(value: number, decimals = 3): number {
  const factor = Math.pow(10, decimals);
  return Math.round(value * factor) / factor;
}
