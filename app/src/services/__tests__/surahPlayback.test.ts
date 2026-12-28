import { describe, it, expect } from 'vitest';
import type { SurahItem } from '../../types/aligner';
import {
  evaluateSurahPlaybackAdvance,
  findNextSurahToPlay,
  getSurahTimeBounds,
  planSharedAudioClips,
  shiftSurahTimingsForClip,
} from '../surahPlayback';

function makeSurah(
  surahNumber: number,
  start: number,
  end: number,
  audioUrl: string,
  audioFile?: string,
): SurahItem {
  return {
    surah_number: surahNumber,
    surah_name_arabic: `سورة ${surahNumber}`,
    surah_name_english: `Surah ${surahNumber}`,
    audio_file: audioFile,
    audio_url: audioUrl,
    audio_duration_seconds: end,
    status: 'aligned',
        intro: {
          text: 'بسم الله الرحمن الرحيم',
          start,
          end: start + 2,
          words: [
            {
              word: 'بسم',
              location: `${surahNumber}:0:1`,
              start,
              end: start + 1,
              phonemes: [{ phoneme: 'b', start, end: start + 0.5 }],
            },
          ],
        },
        ayahs: [
          {
            ayah: 1,
            start: start + 2,
            end,
            segments: [
              {
                segment: 1,
                start: start + 2,
                end,
                  words: [
                    {
                      word: 'كلمة',
                      location: `${surahNumber}:1:1`,
                      start: start + 2,
                      end,
                      phonemes: [{ phoneme: 'k', start: start + 2, end: start + 2.5 }],
                    },
                  ],
          },
            ],
          },
        ],
  };
}

describe('moving on to the next surah', () => {
  const shared = 'https://host/shared.mp3';
  const evaluate = (surahs: SurahItem[], time: number, extra = {}) => evaluateSurahPlaybackAdvance({
    surahs,
    currentSurahNumber: surahs[0].surah_number,
    currentAudioTime: time,
    audioDuration: 0,
    loopMode: 'none',
    isRangePlaying: false,
    playbackStartedAtOrBeforeEnd: true,
    isMediaEnded: false,
    ...extra,
  });
  const next = (surahs: SurahItem[], time: number, extra = {}) =>
    evaluate(surahs, time, extra).target?.surah.surah_number;

  it('follows the recording when both surahs share it', () => {
    const surahs = [makeSurah(1, 0, 10, shared), makeSurah(2, 12, 20, shared)];
    expect(next(surahs, 9.9)).toBeUndefined();
    expect(next(surahs, 10.05)).toBeUndefined();
    expect(next(surahs, 10.1)).toBe(2);
    expect(evaluate(surahs, 11.7)).toMatchObject({ action: 'advance', seamless: true });
  });

  it('waits for the end of a file of its own, or for a short pause before a long tail', () => {
    const surahs = [makeSurah(1, 0, 10, 'https://host/1.mp3'), makeSurah(2, 0, 20, 'https://host/2.mp3')];
    expect(next(surahs, 10.8, { audioDuration: 11 })).toBeUndefined();
    expect(next(surahs, 10.96, { audioDuration: 11 })).toBe(2);
    expect(next(surahs, 10.3, { audioDuration: 60 })).toBeUndefined();
    expect(next(surahs, 10.4, { audioDuration: 60 })).toBe(2);
    // The file may end a moment before the last word is marked to end.
    expect(next(surahs, 9.95, { audioDuration: 9.98 })).toBe(2);
    expect(next(surahs, 3, { isMediaEnded: true })).toBe(2);
  });

  it('reads no other surah while the current one is still playing', () => {
    const surahs = [makeSurah(1, 0, 10, shared), makeSurah(2, 12, 20, shared)];
    Object.defineProperty(surahs[1], 'ayahs', { get: () => { throw new Error('scanned'); } });
    const currentBounds = getSurahTimeBounds(surahs[0]);
    expect(evaluate(surahs, 5, { currentBounds })).toEqual({ action: 'none' });
  });

  it('continues in list order after the last surah of a shared recording', () => {
    const surahs = [makeSurah(2, 12, 20, shared), makeSurah(1, 0, 10, shared), makeSurah(3, 0, 5, 'https://host/3.mp3')];
    expect(findNextSurahToPlay(surahs, 1)?.surah.surah_number).toBe(2);
    expect(findNextSurahToPlay(surahs, 2)?.surah.surah_number).toBe(3);
    expect(findNextSurahToPlay(surahs, 3)).toBeNull();
  });
});

    describe('multi-surah shared audio splitting', () => {
      it('ignores separate audio files and single-surah projects', () => {
        const separate = [
          makeSurah(1, 0, 10, 'blob:http://localhost/one', 'C:\\Audio\\001.mp3'),
          makeSurah(2, 0, 20, 'blob:http://localhost/two', 'C:\\Audio\\002.mp3'),
        ];
        expect(planSharedAudioClips(separate)).toEqual([]);
        expect(planSharedAudioClips([separate[0]])).toEqual([]);
      });

        it('plans non-overlapping chronological cut windows even when sidebar surahs are unordered', () => {
          const sharedUrl = 'asset://localhost/recitations/juz_amma.mp3';
          const sharedFile = 'C:\\Audio\\juz_amma.mp3';
          // Ordered in file: Surah 79 (100..200) -> Surah 78 (0.4..99.8) -> Surah 80 (200.2..300)
          const surah79 = makeSurah(79, 100.0, 200.0, sharedUrl, sharedFile);
          const surah78 = makeSurah(78, 0.4, 99.8, sharedUrl, sharedFile);
          const surah80 = makeSurah(80, 200.2, 300.0, sharedUrl, sharedFile);
          surah78.audio_duration_seconds = 310;
          surah79.audio_duration_seconds = 310;
          surah80.audio_duration_seconds = 310;

            const groups = planSharedAudioClips([surah79, surah78, surah80]);
            expect(groups).toHaveLength(1);
            expect(groups[0].filePath).toBe(sharedFile);
            const segs = groups[0].segments;
            expect(segs.map(s => s.surahNumber)).toEqual([78, 79, 80]);

          // First surah near 0 starts cleanly at 0; tiny 0.2s gaps clamp at exact midpoints
          expect(segs[0].start).toBe(0);
          expect(segs[0].end).toBe(99.9);
          expect(segs[1].start).toBe(99.9);
          expect(segs[1].end).toBe(200.1);
          expect(segs[2].start).toBe(200.1);
          expect(segs[2].end).toBe(300.6);
        });

          it('shifts intro, ayahs, segments, words, phonemes, and slices peaks to 0-based clip time', () => {
            const surah = makeSurah(79, 100.0, 120.0, 'asset://localhost/full.mp3', 'C:\\Audio\\full.mp3');
            surah.audio_duration_seconds = 200;
            // 200 peaks -> 1 peak per second
            surah.peaks = Array.from({ length: 200 }, (_, i) => Number((i / 200).toFixed(3)));
            surah.audio_embedded = { name: 'full.mp3', mime: 'audio/mpeg', base64: 'AAA=' };

              const shifted = shiftSurahTimingsForClip(surah, 99.5, 120.5, {
                audio_file: 'C:\\Splits\\079.mp3',
                audio_url: 'asset://localhost/splits/079.mp3',
                duration_seconds: 21,
              });

            expect(shifted.audio_file).toBe('C:\\Splits\\079.mp3');
            expect(shifted.audio_url).toBe('asset://localhost/splits/079.mp3');
            expect(shifted.audio_embedded).toBeUndefined();
            expect(shifted.audio_duration_seconds).toBe(21);
            expect(shifted.intro?.start).toBe(0.5);
            expect(shifted.intro?.end).toBe(2.5);
            expect(shifted.intro?.words?.[0].start).toBe(0.5);
            expect(shifted.intro?.words?.[0].phonemes?.[0].start).toBe(0.5);
            expect(shifted.ayahs[0].start).toBe(2.5);
            expect(shifted.ayahs[0].end).toBe(20.5);
            expect(shifted.ayahs[0].segments[0].words[0].start).toBe(2.5);
            expect(shifted.ayahs[0].segments[0].words[0].phonemes?.[0].end).toBe(3);
            expect(shifted.peaks?.length).toBe(22);
          });

  it('gives the first clip only its own part of the waveform', () => {
    const surah = makeSurah(78, 0.4, 50, 'asset://localhost/full.mp3', 'C:\\Audio\\full.mp3');
    surah.audio_duration_seconds = 200;
    surah.peaks = Array.from({ length: 200 }, (_, i) => i / 200);
    expect(shiftSurahTimingsForClip(surah, 0, 50).peaks).toEqual(surah.peaks.slice(0, 50));
  });
        });
