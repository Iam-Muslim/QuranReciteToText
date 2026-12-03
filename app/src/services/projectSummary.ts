import type { ProjectSummary } from '../types/aligner';

function readOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

/** Canonical `.qproj` file name, or an empty string when the summary has no usable name. */
export function getProjectFileName(p: any): string {
  const raw = typeof p?.file_name === 'string' ? p.file_name.trim() : '';
  if (raw) {
    return /\.qproj$/i.test(raw) ? raw : `${raw}.qproj`;
  }
  const name = String(p?.project_name || '').trim().replace(/^\.+|\.+$/g, '');
  return name ? `${name}.qproj` : '';
}

function cleanProjectDisplayName(name: string): string {
  if (!name) return '';
  return name
    .replace(/\s*[-–—·]\s*[\u0600-\u06FFA-Za-z\s'\-]+\s*\(\d+\)\s*$/u, '')
    .replace(/\s*[-–—·]\s*\(\d+\)\s*$/u, '')
    .replace(/\s*\(\d+\)\s*$/u, '')
    .replace(/\s*[-–—·]\s*[\u0600-\u06FFA-Za-z\s'\-]{2,40}$/u, '')
    .trim();
}

/**
 * Normalizes a raw project record (disk, vault, cloud) into a `ProjectSummary`.
 * Missing optional data is left undefined instead of being invented.
 */
export function normalizeProjectSummary(p: any): ProjectSummary {
  const surahs: any[] = Array.isArray(p.surahs) ? p.surahs : [];
  const surahsCount = surahs.length > 0
    ? surahs.length
    : (typeof p.surahs_count === 'number' ? p.surahs_count : 0);

  const firstSurah = surahs[0];
  const primarySurah = firstSurah && typeof firstSurah.surah_number === 'number'
    ? {
        surah_number: firstSurah.surah_number,
        surah_name_arabic: readOptionalString(firstSurah.surah_name_arabic),
        surah_name_english: readOptionalString(firstSurah.surah_name_english),
      }
    : null;

  const totalAyahs = typeof p.total_ayahs === 'number' && p.total_ayahs > 0
    ? p.total_ayahs
    : surahs.reduce((sum: number, s: any) => sum + (Array.isArray(s.ayahs) ? s.ayahs.length : 0), 0);

  const totalDuration = typeof p.total_duration === 'number' && p.total_duration > 0
    ? p.total_duration
    : surahs.reduce((sum: number, s: any) => sum + (typeof s.audio_duration_seconds === 'number' ? s.audio_duration_seconds : 0), 0);

  const status: string | undefined = typeof p.status === 'string' && p.status.length > 0
    ? p.status
    : surahs.length > 0
      ? (surahs.every((s: any) => s.status === 'verified') ? 'verified' : 'needs_review')
      : undefined;

  const fileName = getProjectFileName(p);
  const rawProjectName = readOptionalString(p.project_name) ?? readOptionalString(p.name);
  const cleanBase = fileName.replace(/\.qproj$/i, '').replace(/^[.\s]+|[.\s]+$/g, '');
  const chosenName = rawProjectName && rawProjectName !== '.' ? rawProjectName : cleanBase;
  const projectName = cleanProjectDisplayName(chosenName);

  const settings = p.settings && typeof p.settings === 'object' ? p.settings : undefined;

  return {
    file_name: fileName,
    project_name: projectName,
    reciter: readOptionalString(p.reciter) ?? readOptionalString(settings?.reciter_name) ?? '',
    riwayah: readOptionalString(p.riwayah) ?? readOptionalString(settings?.riwayah) ?? '',
    status,
    surahs_count: surahsCount,
    surah_numbers: Array.isArray(p.surah_numbers)
      ? p.surah_numbers.filter((n: unknown): n is number => typeof n === 'number')
      : surahs.map((s: any) => s.surah_number).filter((n: unknown): n is number => typeof n === 'number'),
    primary_surah: primarySurah,
    total_ayahs: totalAyahs,
    total_duration: totalDuration,
    created_at: readOptionalString(p.created_at),
    updated_at: readOptionalString(p.updated_at) ?? readOptionalString(p.created_at) ?? '',
    size_bytes: typeof p.size_bytes === 'number' ? p.size_bytes : 0,
    cloud_origin: Boolean(settings?.cloud_origin || p.cloud_origin),
    cloud_repo: readOptionalString(settings?.cloud_repo) ?? readOptionalString(p.cloud_repo) ?? '',
    cloud_folder: readOptionalString(settings?.cloud_folder) ?? readOptionalString(p.cloud_folder),
    cloud_id: readOptionalString(settings?.cloud_id) ?? readOptionalString(p.cloud_id),
    cloud_project_id: readOptionalString(settings?.cloud_project_id) ?? readOptionalString(p.cloud_project_id),
  };
}
