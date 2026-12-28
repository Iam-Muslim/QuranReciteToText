import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AlignedWord } from '../../types/aligner';
import { exportMinimalProjectJson } from '../exporters';
import { exactAyahWords } from '../minimalTiming';
import { projectStore } from '../projectStore';

const ayah = (number: number) => exactAyahWords(112, number)!;

function word(ayahNumber: number, index: number, start: number, end: number): AlignedWord {
  return { word: ayah(ayahNumber)[index - 1], location: `112:${ayahNumber}:${index}`, start, end };
}

/** Ayah 2 is recited twice (0–2 s, then 5–7 s); ayah 3 follows after a silence. */
beforeEach(() => {
  vi.spyOn(projectStore, 'saveActiveProject').mockResolvedValue(true);
  projectStore.loadProject({
    project_name: 'Editing',
    settings: { riwayah: 'Hafs' },
    surahs: [{
      surah_number: 112,
      surah_name_arabic: 'الإخلاص',
      surah_name_english: 'Al-Ikhlas',
      status: 'aligned',
      audio_duration_seconds: 20,
      ayahs: [
        {
          ayah: 2, start: 0, end: 7,
          segments: [
            { segment: 1, start: 0, end: 2, words: [word(2, 1, 0, 1), word(2, 2, 1, 2)] },
            { segment: 2, start: 5, end: 7, words: [word(2, 1, 5, 6), word(2, 2, 6, 7)] },
          ],
        },
        {
          ayah: 3, start: 10, end: 12,
          segments: [{ segment: 1, start: 10, end: 12, words: [word(3, 1, 10, 10.6), word(3, 2, 10.6, 11.2), word(3, 3, 11.2, 12)] }],
        },
      ],
    }],
  } as never);
  projectStore.selectSurah(112);
});

const segments = () => projectStore.activeSegments.value;
const document = () => JSON.stringify(projectStore.activeSurah.value);

describe('editing words', () => {
  it('stops a word at the next segment, also on the second edit', () => {
    const last = segments()[0].words[1];
    projectStore.updateWordEnd(last, 9);
    expect(last.end).toBe(5);
    projectStore.updateWordEnd(last, 9);
    expect(last.end).toBe(5);
  });

  it('stops a word at the previous segment, also on the second edit', () => {
    const first = segments()[1].words[0];
    projectStore.updateWordStart(first, 1);
    expect(first.start).toBe(2);
    projectStore.updateWordStart(first, 1);
    expect(first.start).toBe(2);
  });

  it('adds nothing to undo when the word is at its limit already', () => {
    const last = segments()[0].words[1];
    projectStore.updateWordEnd(last, 5);
    projectStore.updateWordEnd(last, 9);
    projectStore.undo();
    expect(last.end).toBe(2);
    expect(projectStore.canUndo.value).toBe(false);
  });

  it('gives a word back exactly as it was, with its "edited" mark', () => {
    const before = document();
    const [first, second] = segments()[2].words;
    projectStore.updateWordStart(first, 9.5);
    projectStore.updateWordEnd(second, 11);
    projectStore.splitWord(second);
    projectStore.rebindWordLocation(second, '112:3:3', ayah(3)[2]);
    second.end = 10.8;
    second.is_edited = true;
    projectStore.recordWordBoundaryHistory(second, 'end', 10.8, 10.7, true);
    while (projectStore.canUndo.value) projectStore.undo();
    expect(document()).toBe(before);
  });

  it('remembers what a word was before the drag marked it as edited', () => {
    const [first, second] = segments()[2].words;
    first.end = 10.5;
    second.start = 10.5;
    first.is_edited = true;
    second.is_edited = true;
    projectStore.recordDividerHistory(first, second, 10.6, 10.6, 10.5, undefined, false);
    projectStore.undo();
    expect([first.end, second.start]).toEqual([10.6, 10.6]);
    expect([first.is_edited, second.is_edited]).toEqual([undefined, false]);

    first.start = 9.8;
    first.is_edited = true;
    projectStore.recordWordBoundaryHistory(first, 'start', 10, 9.8, undefined);
    projectStore.undo();
    expect([first.start, first.is_edited]).toEqual([10, undefined]);
  });

  it('exports the project after a word was corrected', () => {
    const wrong = segments()[2].words[1];
    wrong.ref = 'old sounds';
    wrong.letters = [[0, 10.6, 10.8], [2, 10.8, 11.2]];
    projectStore.rebindWordLocation(wrong, '112:3:3', ayah(3)[2]);
    expect(wrong.letters).toBeUndefined();
    expect(wrong.ref).toBeUndefined();
    expect(() => exportMinimalProjectJson(projectStore.project)).not.toThrow();
    projectStore.undo();
    expect(wrong.letters).toHaveLength(2);
    expect(wrong.ref).toBe('old sounds');
  });
});
