import { computed, ref, type Ref } from 'vue';
import type { AlignedWord, TimelineSegmentItem } from '../types/aligner';
import type { SharedDivider } from './useTimelineDrag';

/**
 * Timeline windowing.
 *
 * A full surah holds thousands of words (and tens of thousands of phonemes).
 * Mounting all of them makes every Vue render, drag frame and karaoke crossing
 * pay for the whole surah, which is what makes the timeline stutter and grow
 * heavier over time. Only the words inside a buffered time window around the
 * viewport are rendered; the window is re-published in coarse steps so scrolling
 * inside it never touches the DOM.
 */

export interface TimelineWordBlock {
  key: string;
  segment: TimelineSegmentItem;
  word: AlignedWord;
  index: number;
  /** True when this word starts a run of speech (segment edge or gap before it). */
  startHandle: boolean;
  /** True when this word ends a run of speech (segment edge or gap after it). */
  endHandle: boolean;
}

/** Extra time rendered on each side of the viewport, as a fraction of it. */
const OVERSCAN = 0.6;

export function useTimelineWindow(
  segments: Ref<TimelineSegmentItem[]>,
  zoomLevel: Ref<number>,
  viewportWidth: Ref<number>,
) {
  const windowStart = ref(0);
  const windowEnd = ref(0);
  const hasWindow = ref(false);

  function viewportSeconds(): number {
    const width = viewportWidth.value > 0 ? viewportWidth.value : 800;
    return Math.max(1, width / Math.max(1, zoomLevel.value));
  }

  /** Publish a new render window only when the viewport leaves the padded band. */
  function updateWindow(scrollLeft: number) {
    const span = viewportSeconds();
    const pad = span * OVERSCAN;
    const viewStart = Math.max(0, scrollLeft) / Math.max(1, zoomLevel.value);
    const nextStart = Math.max(0, viewStart - pad);
    const nextEnd = viewStart + span + pad;

    if (!hasWindow.value) {
      hasWindow.value = true;
      windowStart.value = nextStart;
      windowEnd.value = nextEnd;
      return;
    }

    // Safe band: the viewport can move half an overscan inside the rendered
    // window before anything needs to be re-rendered.
    const safeStart = windowStart.value + pad * 0.5;
    const safeEnd = windowEnd.value - pad * 0.5;
    if (viewStart >= safeStart && viewStart + span <= safeEnd) return;

    windowStart.value = nextStart;
    windowEnd.value = nextEnd;
  }

  /** Force the next scroll update to rebuild the window (zoom, resize, new surah). */
  function resetWindow() {
    hasWindow.value = false;
  }

  const visibleSegments = computed<TimelineSegmentItem[]>(() => {
    const list = segments.value;
    if (!hasWindow.value) return list;
    const start = windowStart.value;
    const end = windowEnd.value;
    return list.filter(seg => seg.end >= start && seg.start <= end);
  });

  const visibleWordBlocks = computed<TimelineWordBlock[]>(() => {
    const start = windowStart.value;
    const end = windowEnd.value;
    const blocks: TimelineWordBlock[] = [];

    for (const seg of visibleSegments.value) {
      const words = seg.words;
      for (let index = 0; index < words.length; index++) {
        const word = words[index];
        if (!hasWindow.value || (word.end >= start && word.start <= end)) {
          const prev = index > 0 ? words[index - 1] : null;
          const next = index < words.length - 1 ? words[index + 1] : null;
          blocks.push({
            key: `tl_${seg.id}_${index}`,
            segment: seg,
            word,
            index,
            startHandle: !prev || (word.start - prev.end) > 0.01,
            endHandle: !next || (next.start - word.end) > 0.01,
          });
        }
      }
    }

    return blocks;
  });

  const visibleDividers = computed<SharedDivider[]>(() => {
    const start = windowStart.value;
    const end = windowEnd.value;
    const dividers: SharedDivider[] = [];

    for (const seg of visibleSegments.value) {
      const words = seg.words;
      for (let index = 0; index < words.length - 1; index++) {
        const left = words[index];
        const right = words[index + 1];
        if (Math.abs(right.start - left.end) > 0.01) continue;
        const time = left.end;
        if (hasWindow.value && (time < start || time > end)) continue;
        dividers.push({
          id: `div_${seg.id}_${index}_${index + 1}`,
          segmentId: seg.id,
          leftIndex: index,
          rightIndex: index + 1,
          leftWord: left,
          rightWord: right,
          time,
        });
      }
    }

    return dividers;
  });

  return {
    windowStart,
    windowEnd,
    visibleSegments,
    visibleWordBlocks,
    visibleDividers,
    updateWindow,
    resetWindow,
  };
}
