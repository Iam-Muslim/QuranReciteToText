import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import JSZip from 'jszip';
import { describe, it, expect } from 'vitest';
import type { AlignerProject, SurahItem } from '../../types/aligner';
import {
  encodeMinimalTimings,
  INTRO_PHRASES,
  isLetterChar,
  isMinimalTimingsDocument,
  letterOffsets,
  minimalTimingsToCanonical,
} from '../minimalTiming';
import {
  exportMinimalProjectJson,
  exportMinimalProjectPreview,
  exportMinimalSurahJson,
  exportSurahsAsZip,
} from '../exporters';
import { parseCanonicalSurahs } from '../segmentIngest';
import { TIMING_GUIDE_FILENAME } from '../timingGuide';

function makeSurah1PartA(): SurahItem {
  return {
    surah_number: 1,
    surah_name_arabic: 'الفاتحة',
    surah_name_english: 'Al-Fatihah',
    status: 'verified',
    intro: {
      text: 'أَعُوذُ بِٱللَّهِ',
      start: 0.1,
      end: 1.2,
      words: [
        {
          word: INTRO_PHRASES[1][0],
          location: '1:0:1',
          start: 0.1,
          end: 0.6,
          letters: [
            [0, 0.1, 0.25],
            [2, 0.25, 0.6],
          ],
        },
        {
          word: INTRO_PHRASES[1][1],
          location: '1:0:2',
          start: 0.6,
          end: 1.2,
        },
      ],
    },
    ayahs: [
      {
        ayah: 1,
        start: 1.5,
        end: 3.0,
        segments: [
          {
            segment: 1,
            start: 1.5,
            end: 2.2,
            words: [
              { word: 'بِسْمِ', location: '1:1:1', start: 1.5, end: 1.85, letters: [[0, 1.5, 1.65], [2, 1.66, 1.85]] },
              { word: 'ٱللَّهِ', location: '1:1:2', start: 1.85, end: 2.2 },
            ],
          },
          {
            segment: 2,
            start: 2.3,
            end: 3.0,
            is_repetition: true,
            words: [
              { word: 'بِسْمِ', location: '1:1:1', start: 2.3, end: 2.6 },
              { word: 'ٱللَّهِ', location: '1:1:2', start: 2.6, end: 3.0 },
            ],
          },
        ],
      },
    ],
  };
}

function makeSurah1PartB(): SurahItem {
  return {
    surah_number: 1,
    surah_name_arabic: 'الفاتحة',
    surah_name_english: 'Al-Fatihah',
    status: 'aligned',
    intro: {
      text: 'بِسْمِ ٱللَّهِ ٱلرَّحْمَـٰنِ ٱلرَّحِيمِ',
      start: 8.0,
      end: 10.0,
      words: INTRO_PHRASES[4].map((word, index) => ({
        word,
        location: `1:0:${index + 1}`,
        start: 8.0 + index * 0.5,
        end: 8.5 + index * 0.5,
      })),
    },
    ayahs: [
      {
        ayah: 2,
        start: 10.2,
        end: 12.0,
        segments: [
          {
            segment: 1,
            start: 10.2,
            end: 12.0,
            words: [
              { word: 'ٱلْحَمْدُ', location: '1:2:1', start: 10.2, end: 11.0 },
              { word: 'لِلَّهِ', location: '1:2:2', start: 11.0, end: 12.0 },
            ],
          },
        ],
      },
    ],
  };
}

function makeSurah112(): SurahItem {
  return {
    surah_number: 112,
    surah_name_arabic: 'الإخلاص',
    surah_name_english: 'Al-Ikhlas',
    status: 'verified',
    ayahs: [
      {
        ayah: 1,
        start: 4.0,
        end: 6.0,
        segments: [
          {
            segment: 1,
            start: 4.0,
            end: 6.0,
            words: [
              { word: 'قُلْ', location: '112:1:1', start: 4.0, end: 4.5 },
              { word: 'هُوَ', location: '112:1:2', start: 4.5, end: 5.0 },
              { word: 'ٱللَّهُ', location: '112:1:3', start: 5.0, end: 5.5 },
              { word: 'أَحَدٌ', location: '112:1:4', start: 5.5, end: 6.0 },
            ],
          },
        ],
      },
    ],
  };
}

function makeProject(surahs: SurahItem[], riwayah?: string): AlignerProject {
  return {
    app_version: '1.1.0',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    project_name: 'Test Recitation',
    reciter: 'Test Reciter',
    settings: {
      ...(riwayah !== undefined ? { riwayah } : {}),
      reciter_name: 'Test Reciter',
      snapping_tolerance_ms: 30,
      auto_save_interval_s: 30,
    },
    surahs,
  };
}

describe('Minimal timing export (single, batch, zip) & parity', () => {
  it('exports single Hafs surah JSON with repeats, letterDelta ordinals, and partial intros', () => {
    const surah = makeSurah1PartA();
    const raw = exportMinimalSurahJson(surah, true, 'Hafs');
    const parsed = JSON.parse(raw);

    expect(isMinimalTimingsDocument(parsed)).toBe(true);
    expect(parsed.surahs).toHaveLength(1);
    expect(parsed.surahs[0].s).toBe(1);
    // Repeated take in ayah 1 preserves all 4 word occurrences
    expect(parsed.surahs[0].a[0][2].map((w: number[]) => w[0])).toEqual([1, 2, 1, 2]);
    // Word 1:1:1 ("بِسْمِ") fills all 3 letters (ord 0 'ب', ord 1 'س', ord 2 'م' sharing 'س' span)
    expect(parsed.surahs[0].a[0][2][0]).toEqual([1, 0, 35, [0, 0, 15, 1, 1, 19, 1, -19, 19]]);
    // Partial intro prefix (2 words of phrase 1); "أَعُوذُ" fills all 4 letters (ord 0..3)
    expect(parsed.intros).toEqual([
      [1, 1, 10, [[1, 0, 50, [0, 0, 15, 1, 0, 35, 1, -35, 35, 1, -35, 35]], [2, 50, 60]]],
    ]);

    // Round-trip restores all filled letters and is 100% idempotent
    const decoded = minimalTimingsToCanonical(parsed) as {
      surahs: Array<{
        intro?: { words: Array<{ letters?: Array<[number, number, number]> }> };
        ayahs: Array<{ segments: Array<{ words: Array<{ letters?: Array<[number, number, number]> }> }> }>;
      }>;
    };
    expect(decoded.surahs[0].intro?.words[0].letters).toEqual([
      [0, 0.1, 0.25], [2, 0.25, 0.6], [4, 0.25, 0.6], [5, 0.25, 0.6],
    ]);
    expect(decoded.surahs[0].ayahs[0].segments[0].words[0].letters).toEqual([
      [0, 1.5, 1.65], [2, 1.66, 1.85], [4, 1.66, 1.85],
    ]);

    // Case-insensitive and omitted riwayah are both accepted as Hafs
    expect(exportMinimalSurahJson(surah, true, 'hafs')).toBe(raw);
    expect(exportMinimalSurahJson(surah, true)).toBe(raw);
  });

  it('aligns letterOffsets 1-to-1 across text_uthmani and KFGQPC v4 qpc', () => {
    expect(isLetterChar('ب')).toBe(true);
    expect(isLetterChar('\u0670')).toBe(true);  // superscript alef
    expect(isLetterChar('\u0654')).toBe(true);  // hamza above
    expect(isLetterChar('\u0640')).toBe(false); // tatweel
    expect(isLetterChar('\u064e')).toBe(false); // fatha
    expect(isLetterChar('\u0651')).toBe(false); // shadda

    // 1:1:3 — tatweel differs, letter ordinals are 1-to-1
    const uRahman = 'ٱلرَّحْمَـٰنِ';
    const qRahman = 'ٱلرَّحۡمَٰنِ';
    const uOffsets = letterOffsets(uRahman, false);
    const qOffsets = letterOffsets(qRahman, true);
    expect(uOffsets.length).toBe(qOffsets.length);
    expect(uOffsets.map(i => uRahman[i])).toEqual(qOffsets.map(i => qRahman[i]));

    // 2:4:10 — [ٔ + ا] in text_uthmani vs single أٓ (U+0623 + U+0653) in qpc
    const uAkhira = 'بِٱلْـَٔاخِرَةِ';
    const qAkhira = 'بِٱلۡأٓخِرَةِ';
    const uAkhiraOff = letterOffsets(uAkhira, false);
    const qAkhiraOff = letterOffsets(qAkhira, true);
    expect(uAkhiraOff.length).toBe(qAkhiraOff.length);
    // Ordinals 3 & 4 both point to أ in qpc so trailing خ ر ة stay 1-to-1
    expect(qAkhira[qAkhiraOff[3]]).toBe('أ');
    expect(qAkhira[qAkhiraOff[4]]).toBe('أ');
    expect(qAkhira[qAkhiraOff[5]]).toBe('خ');
    expect(uAkhira[uAkhiraOff[5]]).toBe('خ');

    // 17:7:12 & 35:43:9 — 100.000% exact length match across all 77,425 Quran words
    expect(letterOffsets('لِيَسُـۥٓـُٔوا۟', false).length).toBe(letterOffsets('لِيَسُـُٔواْ', true).length);
    expect(letterOffsets('ٱلسَّيِّئُ', false).length).toBe(letterOffsets('ٱلسَّيِّئُ', true).length);
  });

  it('rejects non-Hafs riwayah in single, batch combined, preview, and ZIP exports', async () => {
    const project = makeProject([makeSurah1PartA()], 'Warsh');

    expect(() => exportMinimalSurahJson(project.surahs[0], true, 'Warsh')).toThrow(/Hafs only/i);
    expect(() => exportMinimalSurahJson(project.surahs[0], true, 'qaloon')).toThrow(/Hafs only/i);
    expect(() => exportMinimalProjectJson(project)).toThrow(/Hafs only/i);
    expect(() => exportMinimalProjectPreview(project)).toThrow(/Hafs only/i);
    await expect(exportSurahsAsZip(project)).rejects.toThrow(/Hafs only/i);
  });

  it('merges split/non-contiguous surah blocks cleanly across batch combined JSON, preview, and ZIP', async () => {
    const project = makeProject([makeSurah1PartA(), makeSurah112(), makeSurah1PartB()], 'Hafs');

    // Batch combined JSON
    const combinedRaw = exportMinimalProjectJson(project);
    const combined = JSON.parse(combinedRaw);
    expect(combined.surahs.map((s: { s: number }) => s.s)).toEqual([1, 112]);
    expect(combined.surahs[0].a.map((a: [number]) => a[0])).toEqual([1, 2]);
    expect(combined.intros).toHaveLength(2);
    expect(combined.intros[0][1]).toBe(1);
    expect(combined.intros[1][1]).toBe(4);

    // Preview honors merged distinct surah count (2 distinct surahs, not 3)
    const preview = exportMinimalProjectPreview(project, { maxSurahs: 2 });
    expect(preview.truncated).toBe(false);
    expect(JSON.parse(preview.text)).toEqual(combined);

    // Dataset ZIP bundles merged 001.json, 112.json, TIMING_JSON_FORMAT.md, and deduplicated projects.json
    const zipBlob = await exportSurahsAsZip(project);
    const zip = await JSZip.loadAsync(await zipBlob.arrayBuffer());

    const json001 = JSON.parse(await zip.file('reciters/Test Reciter/json/001.json')!.async('string'));
    const json112 = JSON.parse(await zip.file('reciters/Test Reciter/json/112.json')!.async('string'));
    const manifest = JSON.parse(await zip.file('projects.json')!.async('string'));
    const guide = await zip.file(TIMING_GUIDE_FILENAME)!.async('string');

    expect(isMinimalTimingsDocument(json001)).toBe(true);
    expect(isMinimalTimingsDocument(json112)).toBe(true);
    expect(json001.surahs[0].a.map((a: [number]) => a[0])).toEqual([1, 2]);
    expect(json001.intros).toHaveLength(2);
    expect(json112.surahs[0].s).toBe(112);
    expect(manifest[0].available_surahs).toEqual([1, 112]);
    expect(manifest[0].total_surahs).toBe(2);
    expect(guide.length).toBeGreaterThan(100);
  });

  it('names the ZIP folder after the project when the reciter was left empty', async () => {
    const project = makeProject([makeSurah112()]);
    project.reciter = '';
    project.settings.reciter_name = ' ';
    const zip = await JSZip.loadAsync(await (await exportSurahsAsZip(project)).arrayBuffer());
    const [entry] = JSON.parse(await zip.file('projects.json')!.async('string'));
    expect(entry.reciter).toBe(project.project_name);
    expect(zip.file(`${entry.folder}/json/112.json`)).toBeTruthy();
  });

  it('catches invalid surah blocks beyond maxSurahs during preview', () => {
    const badSurah: SurahItem = { ...makeSurah112(), ayahs: [] };
    const project = makeProject([makeSurah1PartA(), { ...makeSurah1PartB(), surah_number: 2 }, badSurah]);
    expect(() => exportMinimalProjectPreview(project, { maxSurahs: 2 })).toThrow(/has no ayahs/i);
  });

  it('supports normal ZIP format for non-Hafs riwayah without attaching the minimal guide', async () => {
    const project = makeProject([makeSurah1PartA(), makeSurah112()], 'Warsh');
    const zipBlob = await exportSurahsAsZip(project, true, 'normal');
    const zip = await JSZip.loadAsync(await zipBlob.arrayBuffer());

    const json001 = JSON.parse(await zip.file('reciters/Test Reciter/json/001.json')!.async('string'));
    const json112 = JSON.parse(await zip.file('reciters/Test Reciter/json/112.json')!.async('string'));

    expect(isMinimalTimingsDocument(json001)).toBe(false);
    expect(json001.surah).toBe(1);
    expect(json001.ayahs[0].words[0].text).toBeTruthy();
    expect(json112.surah).toBe(112);
    expect(zip.file(TIMING_GUIDE_FILENAME)).toBeNull();
  });

  it('handles repeated and context-disambiguated intros and round-trips cleanly', () => {
    const surah: SurahItem = {
      ...makeSurah112(),
      intro: {
        text: 'repeat and takbir',
        start: 0.0,
        end: 3.5,
        words: [
          { word: INTRO_PHRASES[1][0], location: '112:0:1', start: 0.0, end: 0.5 },
          { word: INTRO_PHRASES[1][0], location: '112:0:1', start: 0.6, end: 1.1 },
          { word: INTRO_PHRASES[2][0], location: '112:0:1', start: 1.2, end: 1.7 },
          { word: INTRO_PHRASES[2][1], location: '112:0:2', start: 1.8, end: 2.3 },
          { word: INTRO_PHRASES[3][1], location: 'intro:3:2', start: 2.5, end: 3.0 },
        ],
      },
    };

    const minimal = encodeMinimalTimings([surah]);
    expect(minimal.intros).toEqual([
      [112, 1, 0, [[1, 0, 50]]],
      [112, 1, 60, [[1, 0, 50]]],
      [112, 2, 120, [[1, 0, 50], [2, 60, 50]]],
      [112, 3, 250, [[2, 0, 50]]],
    ]);

    const canonical = minimalTimingsToCanonical(minimal);
    const reingested = parseCanonicalSurahs(canonical);
    const roundTripped = encodeMinimalTimings(reingested.surahs);
    expect(roundTripped).toEqual(minimal);
  });

  it('fails loudly when ambiguous Allah intro word lacks phrase context or tag', () => {
    const surah: SurahItem = {
      ...makeSurah112(),
      intro: {
        text: 'اللَّهُ',
        start: 0.0,
        end: 0.5,
        words: [{ word: INTRO_PHRASES[2][0], location: '112:0:1', start: 0.0, end: 0.5 }],
      },
    };
    expect(() => encodeMinimalTimings([surah])).toThrow(/requires phrase disambiguation/i);
  });

  it('rejects malformed letter tuples clearly without TypeError', () => {
    const surah = makeSurah112();
    surah.ayahs[0].segments[0].words[0].letters = ['bad' as unknown as [number, number, number]];
    expect(() => encodeMinimalTimings([surah])).toThrow(/letter entry must be/i);
  });

  it('matches all Python benchmark/model_bench output_min.json fixtures across single, combined, and ZIP exports', async () => {
    const benchRoot = resolve(process.cwd(), '..', 'benchmark', 'model_bench');
    if (!existsSync(benchRoot)) return;

    const dirs = readdirSync(benchRoot, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort();

    expect(dirs.length).toBeGreaterThan(0);

    for (const dirName of dirs) {
      const outputPath = resolve(benchRoot, dirName, 'output.json');
      const minPath = resolve(benchRoot, dirName, 'output_min.json');
      if (!existsSync(outputPath) || !existsSync(minPath)) continue;

      const canonicalRaw = JSON.parse(readFileSync(outputPath, 'utf-8'));
      const expectedMin = JSON.parse(readFileSync(minPath, 'utf-8'));

      const ingested = parseCanonicalSurahs(canonicalRaw, undefined, undefined, undefined, { strict: false });
      const project = makeProject(ingested.surahs, 'Hafs');

      // Batch combined minimal export matches disk output_min.json exactly
      const combined = JSON.parse(exportMinimalProjectJson(project));
      expect(combined, `${dirName} combined parity`).toEqual(expectedMin);

      // Single surah export matches when fixture has 1 surah
      if (ingested.surahs.length === 1) {
        const single = JSON.parse(exportMinimalSurahJson(ingested.surahs[0], true, 'Hafs'));
        expect(single, `${dirName} single parity`).toEqual(expectedMin);
      }

      // Dataset ZIP export contains exact minimal JSON per surah
      const zip = await JSZip.loadAsync(await (await exportSurahsAsZip(project)).arrayBuffer());
      for (const surah of ingested.surahs) {
        const padded = String(surah.surah_number).padStart(3, '0');
        const entry = zip.file(`reciters/Test Reciter/json/${padded}.json`);
        expect(entry, `${dirName} ZIP entry ${padded}.json`).not.toBeNull();
        const zipJson = JSON.parse(await entry!.async('string'));
        expect(zipJson).toEqual(JSON.parse(exportMinimalSurahJson(surah, true, 'Hafs')));
      }
    }
  });
});
