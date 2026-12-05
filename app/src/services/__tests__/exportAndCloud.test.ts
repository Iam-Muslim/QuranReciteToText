import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  exportCanonicalJson,
  exportAllCanonicalJson,
  exportAllCanonicalJsonPreview,
  exportPeaksJson,
  cleanPhonemes,
  cleanWordItem,
} from '../exporters';
import {
  normalizeHfRepoInput,
  normalizeRawAyahsToStudio,
  buildCloudProjectsFromFilePaths,
  fetchCloudProjects,
} from '../cloudDataset';
import { parseCanonicalSurahs } from '../segmentIngest';
import type { AlignerProject, SurahItem } from '../../types/aligner';

describe('Canonical JSON Exporter & Cloud Helpers', () => {
  const dummySurah: SurahItem = {
    surah_number: 1,
    surah_name_arabic: 'الفاتحة',
    surah_name_english: 'Al-Faatiha',
    audio_duration_seconds: 35.5,
    status: 'verified',
    peaks: [0.12, 0.45, 0.78, 0.23],
    intro: {
      text: 'أعوذ بالله من الشيطان الرجيم',
      start: 0,
      end: 3.2,
    },
    ayahs: [
      {
        ayah: 1,
        start: 3.3,
        end: 7.8,
        segments: [
          {
            segment: 1,
            start: 3.3,
            end: 7.8,
            words: [
              { word: 'بِسْمِ', location: '1:1:1', start: 3.3, end: 4.1, score: 0.99 },
              { word: 'اللَّهِ', location: '1:1:2', start: 4.15, end: 5.1, score: 0.98 },
              { word: 'الرَّحْمَٰنِ', location: '1:1:3', start: 5.15, end: 6.4, score: 0.95 },
              { word: 'الرَّحِيمِ', location: '1:1:4', start: 6.45, end: 7.8, score: 0.97 },
            ],
          },
        ],
      },
    ],
  };

  const dummyProject: AlignerProject = {
    app_version: '1.0.0',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    project_name: 'Mishary Alafasy Hafs',
    reciter: 'Mishary Rashid Alafasy',
    settings: {
      riwayah: 'Hafs',
      snapping_tolerance_ms: 25,
      auto_save_interval_s: 30,
      cloud_origin: true,
      cloud_folder: 'reciters/Mishary_Rashid_Alafasy',
      cloud_repo: 'Iam-Muslim/Quran-Recitations-Dataset',
    },
    surahs: [dummySurah],
  };

  it('exportCanonicalJson produces clean single-surah JSON without metadata bloat', () => {
    const jsonStr = exportCanonicalJson(dummySurah);
    const parsed = JSON.parse(jsonStr);

    expect(parsed.surah).toBe(1);
    // Verified: names/status/peaks are stripped from timing JSON; duration stays
    // as scalar timing metadata while peaks move to sidecar `peaks/NNN.json`.
    expect(parsed.surah_name_arabic).toBeUndefined();
    expect(parsed.surah_name_english).toBeUndefined();
    expect(parsed.status).toBeUndefined();
    expect(parsed.duration).toBe(35.5);
    expect(parsed.peaks).toBeUndefined();

    const peaksSidecar = JSON.parse(exportPeaksJson(dummySurah)!);
    expect(peaksSidecar).toEqual({ duration: 35.5, peaks: [0.12, 0.45, 0.78, 0.23] });

    expect(parsed.intro?.text).toBe('أعوذ بالله من الشيطان الرجيم');
    expect(parsed.ayahs).toHaveLength(1);
    expect(parsed.ayahs[0].words).toHaveLength(4);
    expect(parsed.ayahs[0].words[0].text).toBe('بِسْمِ');
    expect(parsed.ayahs[0].words[0].w).toBe(1);
    expect(parsed.ayahs[0].words[0].score).toBeUndefined();
  });

  it('exportAllCanonicalJson exports whole project with all surahs in canonical clean structure', () => {
    const jsonStr = exportAllCanonicalJson(dummyProject);
    const parsed = JSON.parse(jsonStr);

    expect(parsed.project_name).toBe('Mishary Alafasy Hafs');
    expect(parsed.reciter).toBe('Mishary Rashid Alafasy');
    expect(parsed.riwayah).toBe('Hafs');
    expect(parsed.surahs).toHaveLength(1);
    expect(parsed.surahs[0].surah).toBe(1);
    expect(parsed.surahs[0].surah_name_arabic).toBeUndefined();
    expect(parsed.surahs[0].duration).toBe(35.5);
    expect(parsed.surahs[0].peaks).toBeUndefined();
    expect(parsed.surahs[0].ayahs[0].words).toHaveLength(4);
  });

  it('ignores peaks/NNN.json sidecar files when discovering projects from repo paths', () => {
    const discovered = buildCloudProjectsFromFilePaths(
      [
        'reciters/Alafasy/json/001.json',
        'reciters/Alafasy/peaks/001.json',
        'reciters/Alafasy/audio/001.mp3',
      ],
      'owner/repo',
    );
    expect(discovered).toHaveLength(1);
    expect(discovered[0].folder).toBe('reciters/Alafasy');
    expect(discovered[0].available_surahs).toEqual([1]);
    expect(discovered[0].audio_format).toBe('mp3');
  });

  it('strips peak_frame and peak_timestamp from phonemes and round-trips correctly', () => {
    const surahWithPhonemePeaks: SurahItem = {
      surah_number: 1,
      surah_name_arabic: 'الفاتحة',
      surah_name_english: 'Al-Faatiha',
      status: 'verified',
      ayahs: [
        {
          ayah: 1,
          start: 0,
          end: 2.0,
          segments: [
            {
              segment: 1,
              start: 0,
              end: 2.0,
              words: [
                {
                  word: 'بِسْمِ',
                  location: '1:1:1',
                  start: 0,
                  end: 0.8,
                  score: 1.0,
                  phonemes: [
                    { phoneme: 'بِ', start: 0, end: 0.3, peak_frame: 69, peak_timestamp: 0.15 } as any,
                    { phoneme: 'س', start: 0.3, end: 0.55, peak_frame: 74, peak_timestamp: 0.4 } as any,
                  ],
                },
              ],
            },
          ],
        },
      ],
    };

    const exportedStr = exportCanonicalJson(surahWithPhonemePeaks);
    const parsed = JSON.parse(exportedStr);

    const firstWordPhonemes = parsed.ayahs[0].words[0].phonemes;
    expect(firstWordPhonemes).toHaveLength(2);
    expect(firstWordPhonemes[0].phoneme).toBe('بِ');
    expect(firstWordPhonemes[0].start).toBe(0);
    expect(firstWordPhonemes[0].end).toBe(0.3);
    // Verified: No peak frame or timestamp in export
    expect(firstWordPhonemes[0].peak_frame).toBeUndefined();
    expect(firstWordPhonemes[0].peak_timestamp).toBeUndefined();
  });

  it('preserves compact Uthmani letters across canonical export and cloud ingest', () => {
    const surahWithLetters: SurahItem = {
      surah_number: 1,
      surah_name_arabic: 'الفاتحة',
      surah_name_english: 'Al-Faatiha',
      status: 'verified',
      ayahs: [
        {
          ayah: 1,
          start: 0,
          end: 0.9,
          segments: [
            {
              segment: 1,
              start: 0,
              end: 0.9,
              words: [
                {
                  word: 'بِسْمِ',
                  location: '1:1:1',
                  start: 0.1,
                  end: 0.9,
                  letters: [
                    [0, 0.1, 0.35],
                    [2, 0.35, 0.6],
                    [4, 0.6, 0.9],
                  ],
                },
              ],
            },
          ],
        },
      ],
    };

    const parsed = JSON.parse(exportCanonicalJson(surahWithLetters));
    expect(parsed.ayahs[0].words[0].letters).toEqual([
      [0, 0.1, 0.35],
      [2, 0.35, 0.6],
      [4, 0.6, 0.9],
    ]);

    const ayahs = normalizeRawAyahsToStudio(parsed.ayahs, 1);
    expect(ayahs[0].segments[0].words[0].letters).toEqual([
      [0, 0.1, 0.35],
      [2, 0.35, 0.6],
      [4, 0.6, 0.9],
    ]);
  });

  it('imports cloud ayahs whose phrases only carry a words_range', () => {
    // Shape used by older Hugging Face datasets and by our own canonical export:
    // words live on the ayah, phrases only select a time window / index range.
    const ayahs = normalizeRawAyahsToStudio([{
      ayah: 1,
      start: 0,
      end: 2,
      phrases: [
        { phrase: 1, start: 0, end: 1, words_range: '1:1:1-1:1:2' },
        { phrase: 2, start: 1, end: 2, words_range: '1:1:3-1:1:4' },
      ],
      words: [
        { w: 1, text: 'a', start: 0, end: 0.5 },
        { w: 2, text: 'b', start: 0.5, end: 1 },
        { w: 3, text: 'c', start: 1, end: 1.5 },
        { w: 4, text: 'd', start: 1.5, end: 2 },
      ],
    }], 1);

    expect(ayahs[0].segments).toHaveLength(2);
    expect(ayahs[0].segments[0].words.map(word => word.word)).toEqual(['a', 'b']);
    expect(ayahs[0].segments[1].words.map(word => word.word)).toEqual(['c', 'd']);
  });

  it('normalizeHfRepoInput handles full URLs and shorthand', () => {
    expect(normalizeHfRepoInput('https://huggingface.co/datasets/TheGreatQuran/Quran-recite2text')).toBe('TheGreatQuran/Quran-recite2text');
    expect(normalizeHfRepoInput('https://huggingface.co/datasets/MyOrg/my-recitations/tree/main')).toBe('MyOrg/my-recitations');
    expect(normalizeHfRepoInput('user123/dataset456')).toBe('user123/dataset456');
    expect(normalizeHfRepoInput('')).toBe('TheGreatQuran/Quran-recite2text');
  });

  it('bounds the export-dialog preview for a 114-surah project', () => {
    const surahs = Array.from({ length: 114 }, (_, index) => ({
      ...dummySurah,
      surah_number: index + 1,
    }));
    const project: AlignerProject = {
      project_name: 'Full Mushaf',
      reciter: 'Test Reciter',
      app_version: '1.1.0',
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
      settings: { snapping_tolerance_ms: 50, auto_save_interval_s: 30, riwayah: 'Hafs' },
      surahs,
    };

    const preview = exportAllCanonicalJsonPreview(project);

    expect(preview.truncated).toBe(true);
    expect(preview.text).toContain('"total_surahs":114');
    expect(preview.text).toContain('preview limited to the first 2 of 114 surahs');
    expect(preview.text).not.toContain('"surah":3,');
    expect(preview.text.length).toBeLessThan(90_000);
  });

  it('returns the complete combined JSON when the project is small', () => {
    const project: AlignerProject = {
      project_name: 'Small Project',
      reciter: 'Test Reciter',
      app_version: '1.1.0',
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
      settings: { snapping_tolerance_ms: 50, auto_save_interval_s: 30, riwayah: 'Hafs' },
      surahs: [dummySurah],
    };

    const preview = exportAllCanonicalJsonPreview(project);

    expect(preview.truncated).toBe(false);
    const parsed = JSON.parse(preview.text) as { total_surahs: number; surahs: unknown[] };
    expect(parsed.total_surahs).toBe(1);
    expect(parsed.surahs).toHaveLength(1);
  });

  it('caps preview characters even when the surah count is small', () => {
    const longSurah: SurahItem = {
      ...dummySurah,
      ayahs: [{
        ...dummySurah.ayahs[0],
        segments: [{
          ...dummySurah.ayahs[0].segments[0],
          words: [{
            ...dummySurah.ayahs[0].segments[0].words[0],
            word: 'ا'.repeat(2_000),
          }],
        }],
      }],
    };
    const project: AlignerProject = {
      project_name: 'Long Surah',
      reciter: 'Test Reciter',
      app_version: '1.1.0',
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
      settings: { snapping_tolerance_ms: 50, auto_save_interval_s: 30, riwayah: 'Hafs' },
      surahs: [longSurah],
    };

    const preview = exportAllCanonicalJsonPreview(project, { maxChars: 1_000 });

    expect(preview.truncated).toBe(true);
    expect(preview.text).toContain('preview truncated');
    expect(preview.text.length).toBeLessThan(1_200);
  });

  it('correctly preserves phrases and is_repetition flags on repeated phrases and words', () => {
    const surahWithRepeats: SurahItem = {
      surah_number: 112,
      surah_name_arabic: 'الإخلاص',
      surah_name_english: 'Al-Ikhlaas',
      status: 'verified',
      ayahs: [
        {
          ayah: 1,
          start: 0,
          end: 6.0,
          segments: [
            {
              segment: 1,
              start: 0,
              end: 2.5,
              words: [
                { word: 'قُلْ', location: '112:1:1', start: 0, end: 0.8, score: 1 },
                { word: 'هُوَ', location: '112:1:2', start: 0.8, end: 1.5, score: 1 },
                { word: 'اللَّهُ', location: '112:1:3', start: 1.5, end: 2.0, score: 1 },
                { word: 'أَحَدٌ', location: '112:1:4', start: 2.0, end: 2.5, score: 1 },
              ],
            },
            {
              segment: 2,
              start: 3.5,
              end: 6.0,
              is_repetition: true,
              words: [
                { word: 'اللَّهُ', location: '112:1:3', start: 3.5, end: 4.5, score: 1, is_repetition: true },
                { word: 'أَحَدٌ', location: '112:1:4', start: 4.5, end: 6.0, score: 1, is_repetition: true },
              ],
            },
          ],
        },
      ],
    };

    const rawJson = exportCanonicalJson(surahWithRepeats);
    // Verified: ALWAYS minified (no formatting newlines)
    expect(rawJson).not.toContain('\n');

    const exported = JSON.parse(rawJson);
    expect(exported.ayahs[0].phrases).toHaveLength(2);
    expect(exported.ayahs[0].phrases[0].phrase).toBe(1);
    expect(exported.ayahs[0].phrases[1].phrase).toBe(2);

    // Repeated words keep their true canonical index w: 3 and w: 4 along the timeline: [1, 2, 3, 4, 3, 4]
    const wordIndices = exported.ayahs[0].words.map((w: any) => w.w);
    expect(wordIndices).toEqual([1, 2, 3, 4, 3, 4]);

    // Zero bloat: no redundant is_repetition flags in JSON
    expect(exported.ayahs[0].words[4].is_repetition).toBeUndefined();
    expect(exported.ayahs[0].words[4].w).toBe(3);
    expect(exported.ayahs[0].words[5].w).toBe(4);
  });

  it('round-trip test: exported unbloated canonical JSON is loaded by parseCanonicalSurahs', () => {
    const rawJson = exportCanonicalJson(dummySurah);
    const parsedJson = JSON.parse(rawJson);

    const { surahs, firstAddedSurahNum } = parseCanonicalSurahs(parsedJson);
    expect(surahs).toHaveLength(1);
    expect(firstAddedSurahNum).toBe(1);

    const s = surahs[0];
    expect(s.surah_number).toBe(1);
    expect(s.audio_duration_seconds).toBe(35.5);
    expect(s.peaks).toBeUndefined();
    expect(s.surah_name_arabic).toBe('الفاتحة');
    expect(s.surah_name_english).toBe('Al-Fatihah');
    expect(s.ayahs).toHaveLength(1);
    expect(s.ayahs[0].segments[0].words).toHaveLength(4);
    expect(s.ayahs[0].segments[0].words[0].word).toBe('بِسْمِ');
    expect(s.ayahs[0].segments[0].words[0].location).toBe('1:1:1');
  });

  it('cleanPhonemes and cleanWordItem handle string timestamps gracefully without dropping to 0', () => {
    const rawPhonemes = [
      { phoneme: 'بِ', start: '0.125', end: '0.345' },
      { phoneme: 'س', start_ms: '345', end_ms: '600' },
      ['مِ', '0.600', '0.850'],
    ];

    const cleaned = cleanPhonemes(rawPhonemes);
    expect(cleaned).toHaveLength(3);
    expect(cleaned[0]).toEqual({ phoneme: 'بِ', start: 0.125, end: 0.345 });
    expect(cleaned[1]).toEqual({ phoneme: 'س', start: 0.345, end: 0.6 });
    expect(cleaned[2]).toEqual({ phoneme: 'مِ', start: 0.6, end: 0.85 });

    const rawWord = {
      word: 'بِسْمِ',
      location: '1:1:1',
      start: '0.125',
      end: '0.850',
      phonemes: rawPhonemes,
    };
    const cleanedWord = cleanWordItem(rawWord);
    expect(cleanedWord.start).toBe(0.125);
    expect(cleanedWord.end).toBe(0.85);
    expect(cleanedWord.phonemes).toHaveLength(3);
  });
});

describe('Hugging Face dataset discovery without projects.json', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('builds projects from nested json/ and root json layouts, pairing audio formats', () => {
    const projects = buildCloudProjectsFromFilePaths([
      'reciters/Ahmed/json/001.json',
      'reciters/Ahmed/json/002.json',
      'reciters/Ahmed/audio/001.mp3',
      'reciters/Ahmed/audio/002.mp3',
      'other/root/036.json',
      'other/root/audio/036.wav',
      'projects.json',
      'README.md',
    ], 'owner/dataset');

    expect(projects).toHaveLength(2);

    const ahmed = projects.find(project => project.folder === 'reciters/Ahmed');
    expect(ahmed).toBeTruthy();
    expect(ahmed?.id).toBe('Ahmed');
    expect(ahmed?.available_surahs).toEqual([1, 2]);
    expect(ahmed?.total_surahs).toBe(2);
    expect(ahmed?.audio_format).toBe('mp3');

    const root = projects.find(project => project.folder === 'other/root');
    expect(root?.available_surahs).toEqual([36]);
    expect(root?.audio_format).toBe('wav');
  });

  it('ignores folders that have audio but no timing JSON', () => {
    const projects = buildCloudProjectsFromFilePaths([
      'audio-only/audio/001.mp3',
      'audio-only/audio/002.mp3',
    ], 'owner/dataset');
    expect(projects).toEqual([]);
  });

  it('parses a lenient manifest and infers missing display fields', async () => {
    const manifest = {
      projects: [
        {
          id: 'reciters/Sheikh_Ahmed',
          available_surahs: [1, '2', 999, '036'],
          status: 'VERIFIED',
          audio_format: 'MP3',
        },
      ],
    };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(manifest), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })));

    const [project] = await fetchCloudProjects('owner/dataset');
    expect(project.folder).toBe('reciters/Sheikh_Ahmed');
    expect(project.project_name).toBe('Sheikh Ahmed');
    expect(project.reciter).toBe('');
    expect(project.riwayah).toBe('Hafs');
    expect(project.status).toBe('verified');
    expect(project.audio_format).toBe('mp3');
    expect(project.available_surahs).toEqual([1, 2, 36]);
  });

  it('retries transient errors when fetching projects.json before succeeding', async () => {
    let calls = 0;
    const manifest = [{ id: 'reciters/Retried', folder: 'reciters/Retried', available_surahs: [1] }];
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls++;
      if (calls === 1) {
        return new Response('Service Unavailable', { status: 503 });
      }
      return new Response(JSON.stringify(manifest), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }));

    const projects = await fetchCloudProjects('owner/dataset');
    expect(calls).toBe(2);
    expect(projects).toHaveLength(1);
    expect(projects[0].folder).toBe('reciters/Retried');
  });
});
