/// <reference types="node" />
import { describe, it, expect, vi, afterEach } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import {
  exportCanonicalJson,
  exportAllCanonicalJson,
  exportAllCanonicalJsonPreview,
  exportMinimalSurahJson,
  exportMinimalProjectJson,
  exportMinimalProjectPreview,
  exportSurahsAsZip,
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
import { INTRO_PHRASES } from '../minimalTiming';
import { TIMING_GUIDE_FILENAME, TIMING_GUIDE_MD } from '../timingGuide';
import type { AlignerProject, AlignedWord, LetterTimingTuple, SurahItem } from '../../types/aligner';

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

/* -------------------------------------------------------------------------
 * Minimal production timings
 * ---------------------------------------------------------------------- */

const BENCHMARK_ROOT = (() => {
  const candidates = [
    path.resolve(process.cwd(), '..', 'benchmark', 'model_bench'),
    path.resolve(process.cwd(), 'benchmark', 'model_bench'),
  ];
  return candidates.find(candidate => existsSync(candidate)) ?? candidates[0];
})();

const BENCHMARK_FIXTURES = existsSync(BENCHMARK_ROOT)
  ? readdirSync(BENCHMARK_ROOT, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && existsSync(path.join(BENCHMARK_ROOT, entry.name, 'output.json')))
    .map(entry => entry.name)
    .sort()
  : [];

const TIMING_TOLERANCE_SECONDS = 0.011;

function expectTimingClose(actual: number, expected: number, label: string): void {
  expect(Math.abs(actual - expected), label).toBeLessThanOrEqual(TIMING_TOLERANCE_SECONDS);
}

function loadBenchmarkSurahs(fixture: string): SurahItem[] {
  const file = path.join(BENCHMARK_ROOT, fixture, 'output.json');
  expect(existsSync(file), `Missing benchmark fixture ${fixture}/output.json`).toBe(true);
  const document = JSON.parse(readFileSync(file, 'utf8'));
  return parseCanonicalSurahs(document).surahs;
}

function minimalProject(surahs: SurahItem[]): AlignerProject {
  return {
    project_name: 'Benchmark',
    reciter: 'Benchmark',
    app_version: 'test',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    settings: { snapping_tolerance_ms: 25, auto_save_interval_s: 30, riwayah: 'Hafs' },
    surahs,
  };
}

function expectWordRoundTrip(
  restored: AlignedWord,
  original: AlignedWord,
  label: string,
  checkLocation: boolean,
): void {
  expect(restored.word, `${label}: text`).toBe(original.word);
  if (checkLocation) {
    expect(restored.location, `${label}: location`).toBe(original.location);
  }
  expectTimingClose(restored.start, original.start, `${label}: start`);
  expectTimingClose(restored.end, original.end, `${label}: end`);

  const originalLetters = original.letters ?? [];
  const restoredLetters = restored.letters ?? [];
  expect(restoredLetters.length, `${label}: letter count`).toBe(originalLetters.length);
  originalLetters.forEach((letter, index) => {
    const restoredLetter = restoredLetters[index];
    expect(restoredLetter, `${label}: missing letter ${index + 1}`).toBeDefined();
    expect(restoredLetter[0], `${label}: letter ${index + 1} charIndex`).toBe(letter[0]);
    expectTimingClose(restoredLetter[1], letter[1], `${label}: letter ${index + 1} start`);
    expectTimingClose(restoredLetter[2], letter[2], `${label}: letter ${index + 1} end`);
  });
}

function expectSurahRoundTrip(restored: SurahItem, original: SurahItem, label: string): void {
  expect(restored.surah_number, `${label}: surah number`).toBe(original.surah_number);

  const originalIntro = original.intro?.words ?? [];
  const restoredIntro = restored.intro?.words ?? [];
  expect(Boolean(restored.intro), `${label}: intro presence`).toBe(Boolean(original.intro));
  expect(restoredIntro.length, `${label}: intro word count`).toBe(originalIntro.length);
  originalIntro.forEach((word, index) => {
    expectWordRoundTrip(restoredIntro[index], word, `${label}: intro word ${index + 1}`, false);
  });

  expect(restored.ayahs.length, `${label}: ayah occurrence count`).toBe(original.ayahs.length);
  original.ayahs.forEach((originalAyah, ayahIndex) => {
    const restoredAyah = restored.ayahs[ayahIndex];
    expect(restoredAyah, `${label}: missing ayah occurrence ${ayahIndex + 1}`).toBeDefined();
    expect(restoredAyah.ayah, `${label}: ayah occurrence ${ayahIndex + 1} number`).toBe(originalAyah.ayah);

    const originalWords = originalAyah.segments.flatMap(segment => segment.words);
    const restoredWords = restoredAyah.segments.flatMap(segment => segment.words);
    expect(restoredWords.length, `${label}: ayah ${originalAyah.ayah} word count`).toBe(originalWords.length);
    originalWords.forEach((word, wordIndex) => {
      expectWordRoundTrip(
        restoredWords[wordIndex],
        word,
        `${label}: ayah ${originalAyah.ayah} occurrence ${ayahIndex + 1} word ${wordIndex + 1}`,
        true,
      );
    });
  });
}

function countLetters(words: AlignedWord[]): number {
  return words.reduce((total, word) => total + (word.letters?.length ?? 0), 0);
}

function countMinimalLetters(words: unknown[][]): number {
  return words.reduce((total, word) => {
    const flat = word[3];
    return total + (Array.isArray(flat) ? flat.length / 3 : 0);
  }, 0);
}

describe('Minimal production timing export', () => {
  it('finds the real benchmark fixtures', () => {
    expect(BENCHMARK_FIXTURES.length).toBeGreaterThanOrEqual(10);
  });

  describe.each(BENCHMARK_FIXTURES)('%s/output.json', (fixture) => {
    it('round-trips every ayah occurrence, word, and letter', () => {
      const original = loadBenchmarkSurahs(fixture);
      const text = exportMinimalProjectJson(minimalProject(original));
      const document = JSON.parse(text);

      expect(Object.keys(document).sort()).toEqual(
        document.intros ? ['intros', 'surahs'] : ['surahs'],
      );
      // No Arabic text, display metadata, or per-file format flags.
      expect(text).not.toMatch(/[\u0600-\u06FF]/);
      expect(text).not.toContain('"word"');
      expect(text).not.toContain('"text"');
      expect(text).not.toContain('"unit"');
      expect(text).not.toContain('"base"');
      expect(text).not.toContain('"v"');

      for (const block of document.surahs) {
        expect(Object.keys(block).sort()).toEqual(['a', 's']);
        for (const ayah of block.a) {
          expect(ayah).toHaveLength(3);
          for (const word of ayah[2]) {
            expect(word.length === 3 || word.length === 4).toBe(true);
            if (word[3] !== undefined) expect(word[3].length % 3).toBe(0);
          }
        }
      }

      const originalAyahWords = original.flatMap(surah =>
        surah.ayahs.flatMap(ayah => ayah.segments.flatMap(segment => segment.words)));
      const originalIntroWords = original.flatMap(surah => surah.intro?.words ?? []);
      const minimalAyahWords = document.surahs.flatMap((block: { a: unknown[][] }) =>
        block.a.flatMap(ayah => ayah[2] as unknown[][]));
      const minimalIntroWords = (document.intros ?? []).flatMap((intro: unknown[]) =>
        intro[3] as unknown[][]);

      expect(minimalAyahWords.length).toBe(originalAyahWords.length);
      expect(minimalIntroWords.length).toBe(originalIntroWords.length);
      expect(countMinimalLetters(minimalAyahWords)).toBe(countLetters(originalAyahWords));
      expect(countMinimalLetters(minimalIntroWords)).toBe(countLetters(originalIntroWords));

      const restored = parseCanonicalSurahs(document).surahs;
      expect(restored.map(surah => surah.surah_number)).toEqual(original.map(surah => surah.surah_number));
      original.forEach((surah, index) => {
        expectSurahRoundTrip(restored[index], surah, `${fixture} surah ${surah.surah_number}`);
      });
    });
  });

  it('sorts combined surahs and keeps every intro at the bottom', () => {
    const original = [...loadBenchmarkSurahs('069'), ...loadBenchmarkSurahs('036')];
    const document = JSON.parse(exportMinimalProjectJson(minimalProject(original)));

    expect(Object.keys(document)).toEqual(['surahs', 'intros']);
    expect(document.surahs.map((block: { s: number }) => block.s)).toEqual([36, 69]);
    expect(document.intros.map((intro: unknown[]) => intro[0])).toEqual([36, 69]);

    const sortedOriginal = [...original].sort((a, b) => a.surah_number - b.surah_number);
    const restored = parseCanonicalSurahs(document).surahs;
    restored.forEach((surah, index) => {
      expectSurahRoundTrip(surah, sortedOriginal[index], `combined surah ${surah.surah_number}`);
    });
  });

  it('exports one surah without text, metadata, or unit fields', () => {
    const [surah] = loadBenchmarkSurahs('036');
    const text = exportMinimalSurahJson(surah);
    const document = JSON.parse(text);
    const originalWords = surah.ayahs.flatMap(ayah =>
      ayah.segments.flatMap(segment => segment.words));
    const minimalWords = document.surahs[0].a.flatMap((ayah: unknown[]) => ayah[2] as unknown[][]);

    expect(document.surahs).toHaveLength(1);
    expect(document.surahs[0].s).toBe(36);
    expect(minimalWords.length).toBe(originalWords.length);
    expect(countMinimalLetters(minimalWords)).toBe(countLetters(originalWords));
    expect(text).not.toMatch(/[\u0600-\u06FF]/);
  });

  it('refuses to export a word that does not match the exact aligner text', () => {
    const [surah] = loadBenchmarkSurahs('036');
    const mismatched: SurahItem = {
      ...surah,
      ayahs: [{
        ...surah.ayahs[0],
        segments: [{
          ...surah.ayahs[0].segments[0],
          words: [{
            ...surah.ayahs[0].segments[0].words[0],
            word: 'بِسْمِ',
          }],
        }],
      }],
    };

    expect(() => exportMinimalSurahJson(mismatched)).toThrow(/does not match the bundled aligner timing text/);
  });

  it('keeps repeated ayah occurrences instead of deduplicating them', () => {
    const [surah] = loadBenchmarkSurahs('069');
    const repeatedAyahs = [22, 23, 24];
    const snapshot = (value: SurahItem) => value.ayahs
      .filter(ayah => repeatedAyahs.includes(ayah.ayah))
      .map(ayah => ({
        ayah: ayah.ayah,
        words: ayah.segments.flatMap(segment => segment.words.map(word => word.word)),
      }));

    const original = snapshot(surah);
    expect(original).toHaveLength(6);

    const restored = parseCanonicalSurahs(JSON.parse(exportMinimalSurahJson(surah))).surahs[0];
    expect(snapshot(restored)).toEqual(original);
  });

  it('bounds the preview while the full export keeps every surah', () => {
    const original = [
      ...loadBenchmarkSurahs('036'),
      ...loadBenchmarkSurahs('050'),
      ...loadBenchmarkSurahs('069'),
    ];
    const project = minimalProject(original);
    const preview = exportMinimalProjectPreview(project);

    expect(preview.truncated).toBe(true);
    expect(preview.text).toContain('"s":36');
    expect(preview.text).toContain('"s":50');
    expect(preview.text).not.toContain('"s":69');
    expect(preview.text).toContain('preview limited to the first 2 of 3 surahs');

    const full = JSON.parse(exportMinimalProjectJson(project));
    expect(full.surahs.map((block: { s: number }) => block.s)).toEqual([36, 50, 69]);
  });

  it('writes minimal timing files into the dataset ZIP', async () => {
    const [surah] = loadBenchmarkSurahs('036');
    const blob = await exportSurahsAsZip(minimalProject([surah]));
    const zip = await JSZip.loadAsync(await blob.arrayBuffer());

    const timingFile = zip.file('reciters/Benchmark/json/036.json');
    expect(timingFile).toBeTruthy();
    const text = await timingFile!.async('string');
    const document = JSON.parse(text);
    expect(document.surahs[0].s).toBe(36);
    expect(text).not.toMatch(/[\u0600-\u06FF]/);

    const manifestFile = zip.file('projects.json');
    expect(manifestFile).toBeTruthy();
    const manifest = JSON.parse(await manifestFile!.async('string'));
    expect(manifest[0].available_surahs).toEqual([36]);
    expect(manifest[0].folder).toBe('reciters/Benchmark');
  });

  it('includes the format guide at the ZIP root', async () => {
    const [surah] = loadBenchmarkSurahs('036');
    const blob = await exportSurahsAsZip(minimalProject([surah]));
    const zip = await JSZip.loadAsync(await blob.arrayBuffer());
    const guide = zip.file(TIMING_GUIDE_FILENAME);

    expect(guide).toBeTruthy();
    expect(await guide!.async('string')).toBe(TIMING_GUIDE_MD);
    expect(TIMING_GUIDE_MD).toContain('100 ticks = 1 second');
  });

  it('emits all four intro phrase IDs and preserves repeated phrases', () => {
    const [base] = loadBenchmarkSurahs('036');
    const phraseIds = [1, 2, 3, 4, 2] as const;
    let time = 0;
    const words: AlignedWord[] = phraseIds.flatMap(phraseId =>
      INTRO_PHRASES[phraseId].map((text, index) => {
        const start = time;
        time += 0.2;
        return {
          word: text,
          location: `36:0:${index + 1}`,
          start,
          end: start + 0.19,
        };
      }));

    const surah: SurahItem = {
      ...base,
      intro: { text: '', start: 0, end: time, words },
    };
    const document = JSON.parse(exportMinimalSurahJson(surah));

    expect(document.intros.map((intro: unknown[]) => intro[1])).toEqual([1, 2, 3, 4, 2]);
    expect(document.intros.map((intro: unknown[]) => intro[0])).toEqual([36, 36, 36, 36, 36]);
    const restored = parseCanonicalSurahs(document).surahs[0];
    expect(restored.intro?.words?.map(word => word.word)).toEqual(words.map(word => word.word));
  });

  it('rejects an intro that exists without word timings', () => {
    const [base] = loadBenchmarkSurahs('036');
    const surah: SurahItem = { ...base, intro: { text: '', start: 0, end: 1 } };
    expect(() => exportMinimalSurahJson(surah)).toThrow(/intro exists but has no word timings/);
  });

  it('preserves sub-tick words and letters with a one-tick duration', () => {
    const [base] = loadBenchmarkSurahs('036');
    const first = base.ayahs[0].segments[0].words[0];
    const tiny: AlignedWord = {
      ...first,
      start: 1.00001,
      end: 1.00002,
      letters: [[0, 1.00001, 1.00002] as LetterTimingTuple],
    };
    const surah: SurahItem = {
      ...base,
      ayahs: [{
        ...base.ayahs[0],
        start: 1,
        segments: [{ ...base.ayahs[0].segments[0], words: [tiny] }],
      }],
    };

    const document = JSON.parse(exportMinimalSurahJson(surah));
    const tuple = document.surahs[0].a[0][2][0];
    expect(tuple[2]).toBe(1);
    expect(tuple[3]).toEqual([0, 0, 1]);

    const restored = parseCanonicalSurahs(document).surahs[0].ayahs[0].segments[0].words[0];
    expect(restored.start).toBe(1);
    expect(restored.end).toBe(1.01);
  });

  it('reconstructs inferred repeated takes from repeated word indices', () => {
    const [base] = loadBenchmarkSurahs('036');
    const sourceAyah = base.ayahs[1];
    const firstTake = sourceAyah.segments[0].words.slice(0, 2);
    const secondTake = firstTake.map(word => ({
      ...word,
      start: word.start + 5,
      end: word.end + 5,
      letters: word.letters?.map(([charIndex, start, end]) =>
        [charIndex, start + 5, end + 5] as LetterTimingTuple),
    }));
    const sourceSegment = sourceAyah.segments[0];
    const surah: SurahItem = {
      ...base,
      ayahs: [{
        ...sourceAyah,
        start: firstTake[0].start,
        segments: [
          { ...sourceSegment, segment: 1, words: firstTake },
          { ...sourceSegment, segment: 2, words: secondTake },
        ],
      }],
    };

    const restored = parseCanonicalSurahs(JSON.parse(exportMinimalSurahJson(surah))).surahs[0].ayahs[0];
    expect(restored.segments).toHaveLength(2);
    expect(restored.segments[1].is_repetition).toBe(true);
    expect(restored.segments.map(segment => segment.words.map(word => word.location))).toEqual([
      ['36:2:1', '36:2:2'],
      ['36:2:1', '36:2:2'],
    ]);
  });

  it('rejects empty projects, empty surahs, and duplicate surahs', async () => {
    expect(() => exportMinimalProjectJson(minimalProject([]))).toThrow(/at least one surah/);
    await expect(exportSurahsAsZip(minimalProject([]))).rejects.toThrow(/no surahs/);

    const [surah] = loadBenchmarkSurahs('036');
    expect(() => exportMinimalSurahJson({ ...surah, ayahs: [] })).toThrow(/has no ayahs/);
    expect(() => exportMinimalProjectJson(minimalProject([surah, surah]))).toThrow(/Duplicate surah block/);
  });

  it('rejects word locations that claim a different ayah', () => {
    const [surah] = loadBenchmarkSurahs('036');
    const firstWord = surah.ayahs[0].segments[0].words[0];
    const mismatched: SurahItem = {
      ...surah,
      ayahs: [{
        ...surah.ayahs[0],
        segments: [{
          ...surah.ayahs[0].segments[0],
          words: [{ ...firstWord, location: '36:2:1' }],
        }],
      }],
    };

    expect(() => exportMinimalSurahJson(mismatched)).toThrow(/does not belong to surah 36 ayah 1/);
  });

  it('rejects malformed minimal documents instead of repairing them silently', () => {
    expect(() => parseCanonicalSurahs({
      surahs: [{ s: 36, a: [[1, 0, [[1, 0, 0]]]] }],
    })).toThrow(/duration must be a positive integer tick/);

    expect(() => parseCanonicalSurahs({
      surahs: [{ s: 36, a: [[1, 0, [[1, 0, 10]]]] }],
      intros: [[36, 9, 0, []]],
    })).toThrow(/phraseId/);

    expect(() => parseCanonicalSurahs({
      surahs: [
        { s: 36, a: [[1, 0, [[1, 0, 10]]]] },
        { s: 36, a: [[1, 0, [[1, 0, 10]]]] },
      ],
    })).toThrow(/duplicate surah block/);
  });
});
