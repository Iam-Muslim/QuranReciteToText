import { describe, it, expect } from 'vitest';
import { getProjectFileName, normalizeProjectSummary } from '../projectSummary';

describe('normalizeProjectSummary', () => {
  it('sums multi-surah projects without locking the count to one', () => {
    const rawDiskProject = {
      project_name: 'Three Surahs Recitation',
      surahs: [
        { surah_number: 1, surah_name_arabic: 'الفاتحة', ayahs: [{}, {}, {}], audio_duration_seconds: 40 },
        { surah_number: 112, surah_name_arabic: 'الإخلاص', ayahs: [{}, {}, {}, {}], audio_duration_seconds: 25 },
        { surah_number: 113, surah_name_arabic: 'الفلق', ayahs: [{}, {}, {}, {}, {}], audio_duration_seconds: 30 },
      ],
    };

    const summary = normalizeProjectSummary(rawDiskProject);

    expect(summary.surahs_count).toBe(3);
    expect(summary.total_ayahs).toBe(12);
    expect(summary.total_duration).toBe(95);
    expect(summary.status).toBe('needs_review');
    expect(summary.primary_surah?.surah_name_arabic).toBe('الفاتحة');
    expect(summary.primary_surah?.surah_number).toBe(1);
    expect(summary.file_name).toBe('Three Surahs Recitation.qproj');
  });

  it('leaves project-level fields undefined for an empty project', () => {
    const summary = normalizeProjectSummary({ project_name: 'Empty Project', surahs: [] });

    expect(summary.surahs_count).toBe(0);
    expect(summary.total_ayahs).toBe(0);
    expect(summary.total_duration).toBe(0);
    expect(summary.status).toBeUndefined();
    expect(summary.primary_surah).toBeNull();
  });

  it('derives the display name from the file name when the project name is unusable', () => {
    const summary = normalizeProjectSummary({
      project_name: '.',
      file_name: 'My Recitation.qproj',
      surahs: [],
    });

    expect(summary.project_name).toBe('My Recitation');
    expect(summary.file_name).toBe('My Recitation.qproj');
  });

  it('keeps missing riwayah and reciter empty instead of inventing values', () => {
    const summary = normalizeProjectSummary({ project_name: 'Untitled', surahs: [] });

    expect(summary.riwayah).toBe('');
    expect(summary.reciter).toBe('');
    expect(summary.updated_at).toBe('');
  });

  it('strips heavy surahs/settings blobs while keeping cloud link metadata', () => {
    const summary = normalizeProjectSummary({
      project_name: 'Cached Cloud Clone',
      settings: {
        snapping_tolerance_ms: 25,
        auto_save_interval_s: 30,
        cloud_origin: true,
        cloud_repo: 'owner/ds',
        cloud_folder: 'reciters/demo',
        cloud_id: 'demo',
        cloud_project_id: 'proj_1',
        cloud_synced_files: { 'json/001.json': 'abc' },
      },
      surahs: [{ surah_number: 1, surah_name_arabic: 'الفاتحة', ayahs: [{}, {}] }],
    });

    expect((summary as any).surahs).toBeUndefined();
    expect((summary as any).settings).toBeUndefined();
    expect(summary.cloud_origin).toBe(true);
    expect(summary.cloud_repo).toBe('owner/ds');
    expect(summary.cloud_folder).toBe('reciters/demo');
    expect(summary.cloud_id).toBe('demo');
    expect(summary.cloud_project_id).toBe('proj_1');
  });
});

describe('getProjectFileName', () => {
  it('returns an empty string when there is no usable name', () => {
    expect(getProjectFileName({})).toBe('');
    expect(getProjectFileName({ project_name: '...' })).toBe('');
  });

  it('appends the .qproj extension once', () => {
    expect(getProjectFileName({ file_name: 'Surah 1' })).toBe('Surah 1.qproj');
    expect(getProjectFileName({ file_name: 'Surah 1.qproj' })).toBe('Surah 1.qproj');
  });
});
