import { describe, it, expect, vi } from 'vitest';
import { ref } from 'vue';
import { parseCanonicalSurahs } from '../segmentIngest';
import { useTimingImporter } from '../../composables/useTimingImporter';
import { projectStore } from '../projectStore';

describe('Strict timings ingest', () => {
  it('accepts canonical aligner output with explicit locations and intro words', () => {
    const result = parseCanonicalSurahs({
      surahs: [
        {
          surah: 2,
          surah_number: 2,
          intro: {
            start: 0,
            end: 1.5,
            words: [{ word: 'بِسْمِ', location: '1:0:1', start: 0, end: 1.5 }],
          },
          ayahs: [
            {
              ayah: 1,
              start: 2,
              end: 4,
              segments: [
                {
                  segment: 1,
                  start: 2,
                  end: 4,
                  words: [{ word: 'الْحَمْدُ', location: '2:1:1', start: 2, end: 4, score: 0.98 }],
                },
              ],
            },
          ],
        },
      ],
    }, undefined, undefined, 10);

    expect(result.firstAddedSurahNum).toBe(2);
    expect(result.surahs[0].intro?.words?.[0].location).toBe('2:0:1');
    expect(result.surahs[0].ayahs[0].segments[0].words[0].location).toBe('2:1:1');
    expect(result.surahs[0].audio_duration_seconds).toBe(4);
  });

  it('rejects words without an explicit position', () => {
    expect(() => parseCanonicalSurahs({
      surah: 1,
      ayahs: [{ ayah: 1, words: [{ word: 'بِسْمِ', start: 0, end: 1 }] }],
    })).toThrow(/location.*w|"w"/);
  });

  it('rejects timings that exceed the paired audio duration', () => {
    expect(() => parseCanonicalSurahs({
      surah: 1,
      ayahs: [{
        ayah: 1,
        words: [{ w: 1, word: 'بِسْمِ', start: 6, end: 8 }],
      }],
    }, undefined, undefined, 5)).toThrow(/after the paired audio ends/);
  });

  it('keeps aligned words when a phoneme or score is malformed', () => {
    const result = parseCanonicalSurahs({
      total_surahs: 1,
      surahs: [{
        surah: 78,
        ayahs: [{
          ayah: 21,
          start: 100,
          end: 104,
          segments: [{
            segment: 1,
            start: 100,
            end: 104,
            words: [{
              word: 'عَمَّ',
              location: '78:21:4',
              ref: 'عَممممَ',
              start: 100,
              end: 104,
              score: 1.4,
              phonemes: [
                { phoneme: 'عَ', start: 100, end: 102 },
                { phoneme: 'مّ', start: 102, end: 102 },
              ],
            }],
          }],
        }],
      }],
    });

    const word = result.surahs[0].ayahs[0].segments[0].words[0];
    expect(word.location).toBe('78:21:4');
    expect(word.end).toBe(104);
    expect(word.score).toBeUndefined();
    expect(word.phonemes).toHaveLength(1);
    expect(result.warnings.join(' ')).toMatch(/phoneme needs text/);
    expect(result.warnings.join(' ')).toMatch(/score must be between 0 and 1/);
  });

  it('parses valid Uthmani letter timings and skips malformed or out-of-range entries cleanly', () => {
    const result = parseCanonicalSurahs({
      surah: 1,
      ayahs: [{
        ayah: 1,
        words: [{
          w: 1,
          word: 'بِسْمِ',
          start: 0.1,
          end: 0.9,
          letters: [
            [0, 0.1, 0.3],
            [2, 0.3, 0.6],
            [4, 0.6, 0.9],
            [99, 0.6, 0.7],
            [-1, 0.2, 0.3],
            [1, 0.5, 0.5],
          ],
        }],
      }],
    });

    const word = result.surahs[0].ayahs[0].segments[0].words[0];
    expect(word.letters).toEqual([
      [0, 0.1, 0.3],
      [2, 0.3, 0.6],
      [4, 0.6, 0.9],
    ]);
    expect(result.warnings.length).toBeGreaterThanOrEqual(3);
  });

  it('keeps the good surahs of an engine result when one surah came out empty', () => {
    const good = { surah: 1, ayahs: [{ ayah: 1, words: [{ w: 1, word: 'بِسْمِ', start: 0, end: 1 }] }] };
    const empty = { surah: 2, ayahs: [{ ayah: 1, segments: [] }] };
    const result = parseCanonicalSurahs({ surahs: [good, empty] }, undefined, undefined, undefined, { strict: false });
    expect(result.surahs.map(surah => surah.surah_number)).toEqual([1]);
    expect(result.warnings.join('\n')).toMatch(/Surah 2 has no usable word timings/);
    expect(() => parseCanonicalSurahs({ surahs: [empty] }, undefined, undefined, undefined, { strict: false }))
      .toThrow(/Surah 2 has no usable word timings/);
    expect(() => parseCanonicalSurahs({ surahs: [good, empty] })).toThrow();
  });

  it('merges split canonical surah blocks and multi-entry intros arrays cleanly', () => {
    const result = parseCanonicalSurahs({
      surahs: [
        {
          surah: 1,
          intros: [
            {
              start: 0.0,
              end: 1.0,
              words: [{ word: 'أَعُوذُ', location: 'intro:1:1', start: 0.0, end: 1.0 }],
            },
            {
              start: 1.2,
              end: 2.0,
              words: [{ word: 'بِسْمِ', location: 'intro:4:1', start: 1.2, end: 2.0 }],
            },
          ],
          ayahs: [
            {
              ayah: 1,
              words: [{ w: 1, word: 'بِسْمِ', start: 2.2, end: 3.0 }],
            },
          ],
        },
        {
          surah: 112,
          ayahs: [
            {
              ayah: 1,
              words: [{ w: 1, word: 'قُلْ', start: 4.0, end: 4.8 }],
            },
          ],
        },
        {
          surah: 1,
          ayahs: [
            {
              ayah: 1,
              words: [{ w: 1, word: 'بِسْمِ', start: 6.0, end: 6.8 }],
            },
            {
              ayah: 2,
              words: [{ w: 1, word: 'ٱلْحَمْدُ', start: 7.0, end: 8.0 }],
            },
          ],
        },
      ],
    });

    expect(result.surahs.map(s => s.surah_number)).toEqual([1, 112]);
    expect(result.surahs[0].intro?.words?.map(w => w.ref)).toEqual(['intro:1:1', 'intro:4:1']);
    expect(result.surahs[0].ayahs.map(a => a.ayah)).toEqual([1, 2]);
    expect(result.surahs[0].ayahs[0].segments).toHaveLength(2);
    expect(result.surahs[0].ayahs[0].segments[1].is_repetition).toBe(true);
  });
});

describe('Importing a list of files', () => {
  it('names the file that is being read, not one that was skipped', async () => {
    const names: string[] = [];
    const importer = useTimingImporter(
      () => undefined, ref(false), ref(false), ref(false), ref(''), ref(''), ref(''), ref(0),
    );
    const json = (surah: number) => JSON.stringify({
      surah,
      ayahs: [{ ayah: 1, words: [{ w: 1, word: 'كلمة', start: 0, end: 1 }] }],
    });
    vi.spyOn(projectStore, 'saveActiveProject').mockResolvedValue(true);
    const load = vi.spyOn(projectStore, 'loadAlignedSurah').mockImplementation(((data: { surah: number }) => {
      names.push(importer.importCurrentName.value);
      return { surahs: [{ surah_number: data.surah, ayahs: [] }], warnings: [] };
    }) as never);

    importer.groupTimingEntries([
      { name: '001.mp3', size: 1 },
      { name: '002.json', size: 1, text: json(2) },
      { name: '003.json', size: 1, text: json(3) },
    ]);
    await importer.startTimingImport();

    expect(load).toHaveBeenCalledTimes(2);
    expect(names).toEqual(['002.json', '003.json']);
    vi.restoreAllMocks();
  });
});
