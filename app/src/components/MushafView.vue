<template>
  <div class="mushaf-container" ref="scroller">

    <!-- Empty State -->
    <div v-if="!projectStore.activeSurah.value" class="mushaf-empty-wrapper">
      <div class="mushaf-empty-card">
        <BookOpen :size="28" class="empty-icon" />
        <span class="empty-title">No Recitation Active</span>
        <span class="empty-sub">Select or align a recitation in the sidebar to view Mushaf.</span>
      </div>
    </div>

    <!-- VIEW 1: Sacred  Mushaf -->
    <div 
      v-else-if="projectStore.viewMode.value === 'mushaf_page'" 
      class="mushaf-page-wrapper"
    >
      <div class="mushaf-card">
        <!-- Basmalah -->
        <div 
          class="basmalah-row" 
          v-if="projectStore.activeSurah.value.intro && projectStore.activeSurah.value.intro.words && projectStore.activeSurah.value.intro.words.length > 0"
        >
          <span class="basmalah-words">
            <span
              v-for="w in projectStore.activeSurah.value.intro.words"
              :key="w.location"
              class="quran-word-item"
              @click="handleWordClick(w)"
              @contextmenu.prevent="handleContextMenu($event, w)"
              @touchstart.passive="onWordTouchStart($event, w)"
              @touchmove.passive="onWordTouchMove"
              @touchend="onWordTouchEnd"
              :id="`word_el_${w.location}`"
            >
              {{ arabic(w.word) }}
            </span>
          </span>
        </div>

        <!-- Sacred Verses Flow -->
        <div class="verses-flow arabic-quran-text" :style="{ fontSize: `${projectStore.mushafFontSize.value}rem` }">
          <template v-for="ayah in (projectStore.activeSurah.value?.ayahs || [])" :key="ayah.ayah">
            <span 
              class="ayah-inline-group" 
              :id="`ayah_block_${ayah.ayah}`"
            >
              <!-- Canonical Ayah Words -->
              <span 
                v-for="word in getCanonicalAyahWords(ayah)" 
                :key="word.location"
                class="quran-word-item"
                @click="handleWordClick(word)"
                @contextmenu.prevent="handleContextMenu($event, word)"
                @touchstart.passive="onWordTouchStart($event, word)"
                @touchmove.passive="onWordTouchMove"
                @touchend="onWordTouchEnd"
                :id="`word_el_${word.location}`"
              >
                {{ arabic(word.word) }}
              </span>

              <!--  Ayah End Marker -->
              <span class="ayah-symbol" @click="handleAyahClick(ayah)" :title="`Ayah ${ayah.ayah}`">
                <span class="ayah-num">{{ ayah.ayah }}</span>
              </span>
            </span>
          </template>
        </div>
      </div>
    </div>

    <!-- VIEW 2: Ayah Studio Workstation -->
    <div 
      v-else-if="projectStore.viewMode.value === 'ayah_studio'" 
      class="ayah-cards-wrapper"
    >
      <div 
        v-for="ayah in (projectStore.activeSurah.value?.ayahs || [])" 
        :key="ayah.ayah"
        class="ayah-row-card"
        :class="{ 'card-active': projectStore.activeAyahNumber.value === ayah.ayah }"
        :id="`ayah_card_${ayah.ayah}`"
      >
        <div class="ayah-row-left">
          <button class="ayah-play-pill" @click="playAyah(ayah)" title="Play Ayah">
            <Play :size="10" />
            <span>{{ ayah.ayah }}</span>
          </button>
          <span 
            v-if="getCrossHafsAyahLabel(ayah.ayah)" 
            class="cross-hafs-pill" 
            :title="`يقابل في ترقيم حفص: ${getCrossHafsAyahLabel(ayah.ayah)}`"
          >
            حفص: {{ getCrossHafsAyahLabel(ayah.ayah) }}
          </span>
          <span class="ayah-time-subtle">{{ ayah.start.toFixed(1) }}s</span>
        </div>

        <div class="ayah-row-words arabic-quran-text">
          <span 
            v-for="word in getCanonicalAyahWords(ayah)" 
            :key="word.location"
            class="quran-word-item"
            @click="handleWordClick(word)"
            @contextmenu.prevent="handleContextMenu($event, word)"
            @touchstart.passive="onWordTouchStart($event, word)"
            @touchmove.passive="onWordTouchMove"
            @touchend="onWordTouchEnd"
            :id="`verse_word_el_${word.location}`"
          >
            {{ arabic(word.word) }}
          </span>
        </div>
      </div>
    </div>

    <!-- VIEW 3: Phoneme Precision Inspector -->
    <div 
      v-else-if="projectStore.viewMode.value === 'phoneme_inspector'" 
      class="phoneme-inspector-wrapper"
    >
      <div 
        v-for="ayah in (projectStore.activeSurah.value?.ayahs || [])" 
        :key="ayah.ayah"
        class="phoneme-ayah-row"
        :id="`ayah_card_${ayah.ayah}`"
      >
        <div class="ph-ayah-index">{{ ayah.ayah }}</div>
        <div class="ph-segments-container">
          <div 
            v-for="(seg, sIdx) in (ayah.segments || [])" 
            :key="`ph_seg_${ayah.ayah}_${seg.segment}`"
            class="ph-segment-line"
            :class="{ 'is-repetition-segment': seg.is_repetition || sIdx > 0 }"
          >
            <div class="ph-segment-tag-row" v-if="(ayah.segments && ayah.segments.length > 1)">
              <span class="ph-seg-badge" :class="{ 'badge-rep': seg.is_repetition || sIdx > 0 }">
                {{ seg.is_repetition || sIdx > 0 ? `مقطع ${seg.segment} (إعادة)` : `المقطع ${seg.segment}` }}
              </span>
              <span class="ph-seg-timing">[{{ seg.start.toFixed(2) }}s - {{ seg.end.toFixed(2) }}s]</span>
            </div>

            <div class="ph-words-flow">
              <div 
                v-for="(word, wIdx) in seg.words" 
                :key="`ph_w_${ayah.ayah}_${sIdx}_${wIdx}_${word.start}`"
                class="ph-word-block"
                :data-ph-word="wordDomKey(word)"
                @click="handleWordClick(word)"
                :id="`ph_word_${word.location}_${sIdx}`"
              >
                <span class="ph-word-text">{{ arabic(word.word) }}</span>
                <div class="ph-chain" v-if="word.phonemes && word.phonemes.length">
                  <span 
                    v-for="(p, i) in word.phonemes" 
                    :key="i"
                    v-memo="[p.phoneme, p.start, p.end]"
                    class="ph-atom"
                    @click.stop="seekTo(p.start)"
                  >
                    {{ formatPhonemeLabel(p.phoneme) }}
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- VIEW 4: Uthmani Letters Precision Inspector -->
    <div
      v-else-if="projectStore.viewMode.value === 'letter_inspector'"
      class="phoneme-inspector-wrapper"
    >
      <div v-if="!letterInspectorHasTimings" class="lt-empty-banner">
        No Uthmani letter timings found in this surah. Enable <strong>Uthmani letters</strong> before aligning, or import JSON containing <code>letters</code>.
      </div>

      <div
        v-for="row in letterInspectorRows"
        :key="row.key"
        class="phoneme-ayah-row"
        :id="row.id"
      >
        <div class="ph-ayah-index">{{ row.ayahLabel }}</div>
        <div class="ph-segments-container">
          <div
            v-for="seg in row.segments"
            :key="seg.key"
            class="ph-segment-line"
            :class="{ 'is-repetition-segment': seg.isRep }"
          >
            <div class="ph-segment-tag-row" v-if="row.segments.length > 1">
              <span class="ph-seg-badge" :class="{ 'badge-rep': seg.isRep }">
                {{ seg.tagLabel }}
              </span>
              <span class="ph-seg-timing">{{ seg.timingLabel }}</span>
            </div>

            <div class="ph-words-flow">
              <div
                v-for="entry in seg.words"
                :key="entry.key"
                class="ph-word-block"
                :data-ph-word="entry.domKey"
                @click="handleWordClick(entry.word)"
                :id="entry.id"
              >
                <span class="lt-word-text" dir="rtl">{{ arabic(entry.word.word) }}</span>
                <div class="ph-chain lt-chain" v-if="entry.timedChips.length">
                  <span
                    v-for="chip in entry.timedChips"
                    :key="chip.charIndex"
                    v-memo="[chip.chipLabel, chip.start, chip.end]"
                    class="ph-atom lt-atom"
                    :title="`#${chip.charIndex} · ${chip.start.toFixed(3)}s – ${chip.end.toFixed(3)}s (${Math.round((chip.end - chip.start) * 1000)} ms)`"
                    @click.stop="seekTo(chip.start)"
                  >
                    {{ chip.chipLabel }}
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, nextTick, onMounted, onUnmounted, onUpdated } from 'vue';
import { projectStore } from '../services/projectStore';
import {
  activeLetterTiming,
  formatPhonemeLabel,
  getTimedLetterChips,
  hasTimedLetterTimings,
  toDisplayArabic,
} from '../services/arabicText';
import {
  getCanonicalAyahWords,
  resolveWordDomTarget,
  wordDomKey,
} from '../services/mushafHighlight';
import {
  buildLetterDisplaySlices,
  clearLetterHighlight,
  findWordTextNode,
  paintLetterHighlight,
  supportsLetterHighlight,
  type LetterDisplaySlice,
} from '../services/letterHighlight';
import { 
  RiwayahProvider, 
  isNonHafsRiwayah
} from '../services/RiwayahProvider';
import type { AlignedWord, AyahItem } from '../types/aligner';
import { 
  BookOpen, 
  Play
} from 'lucide-vue-next';

const emit = defineEmits<{
  (e: 'word-context-menu', event: MouseEvent | TouchEvent, word: AlignedWord): void;
}>();

function arabic(text: string): string {
  return toDisplayArabic(text);
}

function getCrossHafsAyahLabel(ayahNum: number): string | null {
  const currentR = projectStore.project?.settings?.riwayah;
  if (!currentR || !isNonHafsRiwayah(currentR) || !projectStore.activeSurah.value) return null;
  const sNum = projectStore.activeSurah.value.surah_number;
  const hafsTargets = RiwayahProvider.riwayahToHafsAyahs(currentR, sNum, ayahNum);
  if (hafsTargets.length === 1 && hafsTargets[0] === ayahNum) return null;
  return hafsTargets.join('، ');
}

watch(
  () => projectStore.project?.settings?.riwayah,
  (newR) => {
    if (newR && isNonHafsRiwayah(newR)) {
      void RiwayahProvider.prefetch(newR);
    }
  },
  { immediate: true }
);

// The Mushaf holds a whole surah of words; binding the karaoke class on every
// word forced Vue to re-render all of them once per word. The highlight is now
// applied imperatively to the single active element instead.
const scroller = ref<HTMLElement | null>(null);
let highlightedEls: HTMLElement[] = [];
let followFrame = 0;
let pendingScrollWord: AlignedWord | null = null;

function wordElements(word: AlignedWord | null): HTMLElement[] {
  if (!word) return [];
  const target = resolveWordDomTarget(projectStore.viewMode.value, word);
  if (!target) return [];
  if (target.kind === 'phAttr') {
    return Array.from(document.querySelectorAll<HTMLElement>(`[data-ph-word="${target.value}"]`));
  }
  const el = document.getElementById(target.value);
  return el ? [el] : [];
}

/** Letter karaoke is always on wherever this surah has letter timings. */
const letterModeActive = computed(() =>
  projectStore.activeSurahHasLetterTimings.value &&
  supportsLetterHighlight(),
);

let highlightClass = 'active-karaoke';

function applyHighlight() {
  const mode = projectStore.viewMode.value;
  const active =
    mode === 'mushaf_page' ||
    mode === 'ayah_studio' ||
    mode === 'phoneme_inspector' ||
    mode === 'letter_inspector';
  const word = active ? (projectStore.currentWordAtPlayhead.value ?? null) : null;

  const next = wordElements(word);
  // The word keeps its normal wash; letter karaoke only changes the glyph color
  // on top of it, so both cues stay visible at the same time.
  const cls = mode === 'phoneme_inspector' || mode === 'letter_inspector'
    ? 'ph-active'
    : 'active-karaoke';

  if (cls === highlightClass && next.length === highlightedEls.length && next.every((el, i) => el === highlightedEls[i])) return;
  for (const el of highlightedEls) {
    el.classList.remove('active-karaoke');
    el.classList.remove('ph-active');
  }
  highlightClass = cls;
  highlightedEls = next;
  if (cls) {
    for (const el of next) el.classList.add(cls);
  }
}

let focusedAyahEl: HTMLElement | null = null;
function applyAyahFocus() {
  const ayahNum = projectStore.activeAyahNumber.value;
  const next = ayahNum ? ayahElement(ayahNum) : null;
  if (next === focusedAyahEl) return;
  focusedAyahEl?.classList.remove('ayah-focused');
  focusedAyahEl = next;
  focusedAyahEl?.classList.add('ayah-focused');
}

/** Scrolls on the next frame; the highlight itself is applied immediately. */
function scheduleFollowScroll(word: AlignedWord) {
  pendingScrollWord = word;
  if (followFrame) return;
  followFrame = requestAnimationFrame(() => {
    followFrame = 0;
    const target = pendingScrollWord;
    pendingScrollWord = null;
    if (!target) return;
    if (!projectStore.autoScrollMushaf.value) return;
    const el = activeWordElement(target);
    if (el) {
      keepInComfortZone(el);
      return;
    }
    const locParts = target.location.split(':');
    if (locParts.length >= 2) keepInComfortZone(ayahElement(locParts[1]));
  });
}

/** Scroll only when the word leaves the vertical comfort band (no smooth scroll). */
function keepInComfortZone(el: HTMLElement | null) {
  const root = scroller.value;
  if (!root || !el) return;
  const view = root.getBoundingClientRect();
  const rect = el.getBoundingClientRect();
  if (rect.height === 0) return;
  const top = view.top + view.height * 0.22;
  const bottom = view.top + view.height * 0.78;
  if (rect.top >= top && rect.bottom <= bottom) return;
  const delta = (rect.top + rect.height / 2) - (view.top + view.height / 2);
  if (Math.abs(delta) < 2) return;
  root.scrollTop = Math.max(0, root.scrollTop + delta);
}

/**
 * The element that shows a word in the view that is currently open: the mushaf
 * spans, the Ayah Studio rows, or the phoneme inspector word blocks. Following
 * the playhead has to resolve through here, because each view gives the same
 * word a different element.
 */
function activeWordElement(word: AlignedWord): HTMLElement | null {
  return wordElements(word)[0] ?? null;
}

function ayahElement(ayahNum: string | number): HTMLElement | null {
  return document.getElementById(`ayah_card_${ayahNum}`) || document.getElementById(`ayah_block_${ayahNum}`);
}

const letterInspectorRows = computed(() => {
  const surah = projectStore.activeSurah.value;
  if (!surah) return [];

  const mapWord = (word: AlignedWord, key: string, id?: string) => {
    const timedChips = getTimedLetterChips(word.word, word.letters);
    return { word, key, id, domKey: wordDomKey(word), timedChips };
  };

  const rows = [];
  if (surah.intro?.words?.length) {
    rows.push({
      key: 'lt_intro',
      id: undefined as string | undefined,
      ayahLabel: '0',
      segments: [{
        key: 'lt_intro_seg',
        isRep: false,
        tagLabel: '',
        timingLabel: '',
        words: surah.intro.words.map((w, i) => mapWord(w, `lt_intro_${i}_${w.start}`)),
      }],
    });
  }
  for (const ayah of surah.ayahs || []) {
    rows.push({
      key: `lt_${ayah.ayah}`,
      id: `ayah_card_${ayah.ayah}`,
      ayahLabel: String(ayah.ayah),
      segments: (ayah.segments || []).map((seg, sIdx) => {
        const isRep = seg.is_repetition || sIdx > 0;
        return {
          key: `lt_seg_${ayah.ayah}_${seg.segment}`,
          isRep,
          tagLabel: isRep ? `مقطع ${seg.segment} (إعادة)` : `المقطع ${seg.segment}`,
          timingLabel: `[${seg.start.toFixed(2)}s - ${seg.end.toFixed(2)}s]`,
          words: (seg.words || []).map((w, wIdx) =>
            mapWord(w, `lt_w_${ayah.ayah}_${sIdx}_${wIdx}_${w.start}`, `lt_word_${w.location}_${sIdx}`),
          ),
        };
      }),
    });
  }
  return rows;
});

/** The inspector lists ayah words only, so its empty state follows those rows. */
const letterInspectorHasTimings = computed(() =>
  letterInspectorRows.value.some(row =>
    row.segments.some(seg => seg.words.some(word => word.timedChips.length > 0)),
  ),
);

// Reading the clock in the template would re-render every word of the surah ten
// times a second, so the playing phoneme or letter is marked on its element.
/** [start, end, start, end, …] of every `.ph-atom`, in document order. */
const inspectorAtomTimes = computed<number[]>(() => {
  const times: number[] = [];
  if (projectStore.viewMode.value === 'letter_inspector') {
    for (const row of letterInspectorRows.value) {
      for (const seg of row.segments) {
        for (const word of seg.words) {
          for (const chip of word.timedChips) times.push(chip.start, chip.end);
        }
      }
    }
  } else if (projectStore.viewMode.value === 'phoneme_inspector') {
    for (const ayah of projectStore.activeSurah.value?.ayahs || []) {
      for (const seg of ayah.segments || []) {
        for (const word of seg.words || []) {
          for (const phoneme of word.phonemes || []) times.push(phoneme.start, phoneme.end);
        }
      }
    }
  }
  return times;
});

let playingAtoms: Element[] = [];

function markPlayingAtoms() {
  const times = inspectorAtomTimes.value;
  const next: Element[] = [];
  const atoms = scroller.value?.getElementsByClassName('ph-atom');
  if (atoms && times.length > 0) {
    const t = projectStore.currentTime.value;
    for (let i = 0; i < times.length; i += 2) {
      if (t >= times[i] && t <= times[i + 1]) {
        const atom = atoms[i / 2];
        if (atom) next.push(atom);
      }
    }
  }
  for (const atom of playingAtoms) if (!next.includes(atom)) atom.classList.remove('atom-playing');
  for (const atom of next) atom.classList.add('atom-playing');
  playingAtoms = next;
}

onMounted(markPlayingAtoms);
onUpdated(markPlayingAtoms);
watch(() => projectStore.currentTime.value, markPlayingAtoms, { flush: 'post' });

function handleWordClick(word: AlignedWord) {
  projectStore.selectWord(word.location, true);
}

function handleAyahClick(ayah: AyahItem) {
  projectStore.selectAyah(ayah.ayah);
}

function playAyah(ayah: AyahItem) {
  projectStore.selectAyah(ayah.ayah);
}

function seekTo(t: number) {
  projectStore.requestSeek(t);
}

// ---- Uthmani letter karaoke ------------------------------------------------
// One registered Range paints the active letter through the CSS Custom
// Highlight API. The whole surah stays plain text, so this adds no per-letter
// DOM, no layout work, and no Vue re-renders.
let letterFrame = 0;
let letterWordRef: AlignedWord | null = null;
let letterSlices: LetterDisplaySlice[] = [];
let letterTextNode: Text | null = null;
let letterLastIndex: number | null = null;
let letterLastTime = Number.NEGATIVE_INFINITY;
let letterPainted = false;

function clearPaintedLetter() {
  if (!letterPainted) return;
  clearLetterHighlight();
  letterPainted = false;
  letterLastIndex = null;
}

function resetLetterTracking() {
  clearPaintedLetter();
  letterWordRef = null;
  letterSlices = [];
  letterTextNode = null;
  letterLastIndex = null;
  letterLastTime = Number.NEGATIVE_INFINITY;
}

function stopLetterLoop() {
  if (letterFrame) {
    cancelAnimationFrame(letterFrame);
    letterFrame = 0;
  }
  resetLetterTracking();
}

function startLetterLoop() {
  if (letterFrame || !letterModeActive.value) return;
  letterFrame = requestAnimationFrame(letterTick);
}

/**
 * Runs on every frame while playing. While paused it runs once per change:
 * `startLetterLoop` is called whenever the playhead, the word or the page moves.
 */
function letterTick() {
  letterFrame = 0;
  if (!letterModeActive.value) {
    resetLetterTracking();
    return;
  }
  if (projectStore.isPlaying.value) letterFrame = requestAnimationFrame(letterTick);

  const word = projectStore.currentWordAtPlayhead.value;
  if (!word || !hasTimedLetterTimings(word.letters)) {
    clearPaintedLetter();
    letterLastTime = projectStore.latestPlaybackTime;
    return;
  }

  const time = projectStore.latestPlaybackTime;
  // Most frames stay inside the same letter: one comparison, no DOM work.
  if (word === letterWordRef && time === letterLastTime && letterTextNode?.isConnected) return;
  letterLastTime = time;

  if (word !== letterWordRef) {
    clearPaintedLetter();
    letterWordRef = word;
    letterSlices = buildLetterDisplaySlices(word.word, word.letters);
    letterTextNode = null;
    letterLastIndex = null;
  }

  if (!letterTextNode?.isConnected) {
    letterTextNode = findWordTextNode(wordElements(word)[0] ?? null);
    if (!letterTextNode) {
      clearPaintedLetter();
      return;
    }
    letterLastIndex = null;
  }

  const timing = activeLetterTiming(word.letters, time);
  if (!timing) {
    clearPaintedLetter();
    return;
  }

  const index = timing[0];
  if (index === letterLastIndex && letterPainted) return;

  const slice = letterSlices.find(entry => entry.charIndex === index);
  if (!slice || !paintLetterHighlight(letterTextNode, slice.displayStart, slice.displayLength)) {
    clearPaintedLetter();
    return;
  }
  letterLastIndex = index;
  letterPainted = true;
}

onMounted(() => {
  projectStore.onPlayheadMoved = startLetterLoop;
  startLetterLoop();
});
// The page was redrawn: the painted letter may sit on a text that is gone.
onUpdated(startLetterLoop);
watch(() => hasTimedLetterTimings(projectStore.currentWordAtPlayhead.value?.letters), startLetterLoop);

let longPressTimer: ReturnType<typeof setTimeout> | null = null;
let touchDidMove = false;

function onWordTouchStart(e: TouchEvent, word: AlignedWord) {
  touchDidMove = false;
  if (longPressTimer) clearTimeout(longPressTimer);
  longPressTimer = setTimeout(() => {
    if (!touchDidMove) {
      if (typeof navigator !== 'undefined' && navigator.vibrate) {
        try { navigator.vibrate(30); } catch (error) {
          console.warn('Vibration failed:', error);
        }
      }
      handleContextMenu(e, word);
    }
  }, 450);
}

function onWordTouchMove() {
  touchDidMove = true;
  if (longPressTimer) {
    clearTimeout(longPressTimer);
    longPressTimer = null;
  }
}

function onWordTouchEnd() {
  if (longPressTimer) {
    clearTimeout(longPressTimer);
    longPressTimer = null;
  }
}

onUnmounted(() => {
  if (longPressTimer) {
    clearTimeout(longPressTimer);
    longPressTimer = null;
  }
  if (followFrame) cancelAnimationFrame(followFrame);
  if (projectStore.onPlayheadMoved === startLetterLoop) projectStore.onPlayheadMoved = null;
  stopLetterLoop();
  for (const el of highlightedEls) {
    el.classList.remove('active-karaoke');
    el.classList.remove('ph-active');
  }
  highlightedEls = [];
  focusedAyahEl?.classList.remove('ayah-focused');
  focusedAyahEl = null;
});

function handleContextMenu(event: MouseEvent | TouchEvent, word: AlignedWord) {
  projectStore.selectWord(word.location, false);
  emit('word-context-menu', event, word);
}

// The highlight is applied synchronously in the same tick the playhead crosses
// the word (flush: 'sync'), so it can never paint one frame behind the timeline.
watch(() => projectStore.currentWordAtPlayhead.value, (word) => {
  startLetterLoop();
  applyHighlight();
  if (word) scheduleFollowScroll(word);
}, { flush: 'sync' });

watch(() => projectStore.activeAyahNumber.value, (ayahNum) => {
  // While playing, the word watcher drives the scroll.
  if (!ayahNum || !projectStore.autoScrollMushaf.value || projectStore.isPlaying.value) return;
  if (projectStore.currentWordAtPlayhead.value) return;
  nextTick(() => keepInComfortZone(ayahElement(ayahNum)));
});

watch(() => projectStore.activeAyahNumber.value, () => applyAyahFocus(), { flush: 'sync' });
watch(() => projectStore.activeWordLocation.value, () => applyHighlight(), { flush: 'sync' });
watch(() => projectStore.isPlaying.value, () => {
  startLetterLoop();
  applyHighlight();
}, { flush: 'sync' });
watch(letterModeActive, (active) => {
  if (active) startLetterLoop();
  else stopLetterLoop();
  applyHighlight();
  nextTick(() => applyHighlight());
}, { flush: 'sync' });
watch(() => projectStore.activeSurah.value, () => {
  resetLetterTracking();
  startLetterLoop();
  nextTick(() => { applyHighlight(); applyAyahFocus(); });
});
watch(() => projectStore.viewMode.value, () => {
  resetLetterTracking();
  // The new view's DOM only exists after this tick; reapply the word wash then
  // so letter and word highlighting stay visible across view switches.
  nextTick(() => {
    applyHighlight();
    applyAyahFocus();
  });
}, { flush: 'sync' });
</script>

<style scoped>
.mushaf-container {
  flex: 1;
  overflow-y: auto;
  padding: 12px 24px 36px;
  display: flex;
  flex-direction: column;
  background: var(--bg-base);
}

@media (max-width: 700px) {
  .mushaf-container {
    padding: 8px 10px 24px;
  }
}

/* Empty State */
.mushaf-empty-wrapper {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 40px;
}
.mushaf-empty-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 8px;
  padding: 36px 40px;
  border-radius: var(--radius-lg);
  background: var(--bg-surface);
  border: 1px dashed var(--border-subtle);
  max-width: 380px;
}
.empty-icon {
  color: var(--text-muted);
  margin-bottom: 4px;
}
.empty-title {
  font-size: var(--text-md);
  font-weight: 600;
}
.empty-sub {
  font-size: var(--text-xs);
  color: var(--text-muted);
  line-height: 1.4;
}

/* VIEW 1:  Mushaf */
.mushaf-page-wrapper {
  display: flex;
  justify-content: center;
  padding: 4px 0 24px;
}

.mushaf-card {
  max-width: 880px;
  width: 100%;
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-lg);
  padding: 28px 40px 44px;
  box-shadow: var(--shadow-e2);
}

@media (max-width: 700px) {
  .mushaf-card {
    padding: 18px 16px 26px;
  }
}

/* Basmalah Row */
.basmalah-row {
  text-align: center;
  margin-bottom: 24px;
  direction: rtl;
}
.basmalah-words {
  font-family: var(--font-arabic);
  font-size: 1.65rem;
  color: var(--text-main);
}

.verses-flow {
  font-size: 1.95rem;
  line-height: 2.3;
  color: var(--text-main);
  text-align: justify;
  text-align-last: center;
  word-spacing: 5px;
}

.ayah-inline-group {
  display: inline;
}

/* Authentic  Ayah End Marker */
.ayah-symbol {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  margin: 0 6px;
  border-radius: 50%;
  border: 1.5px solid var(--gold-border);
  background: var(--gold-subtle);
  cursor: pointer;
  vertical-align: middle;
  transition: all var(--dur-fast) var(--ease-out);
  user-select: none;
}
.ayah-symbol:hover {
  border-color: var(--gold-primary);
  background: rgba(var(--gold-rgb), 0.20);
  transform: scale(1.08);
}
.ayah-num {
  font-family: var(--font-mono);
  font-size: 10px;
  font-weight: 700;
  color: var(--gold-primary);
  line-height: 1;
}

/* VIEW 2: Ayah Studio Workstation */
.ayah-cards-wrapper {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-width: 880px;
  margin: 0 auto;
  width: 100%;
}

.ayah-row-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 18px;
  border-radius: var(--radius-md);
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  transition: all var(--dur-fast) var(--ease-out);
}
.ayah-row-card.card-active {
  border-color: var(--accent-border);
  background: var(--bg-surface-elevated);
  box-shadow: 0 0 0 1px var(--accent-subtle), var(--shadow-e1);
}

.ayah-row-left {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}
.ayah-play-pill {
  display: flex;
  align-items: center;
  gap: 4px;
  background: var(--bg-surface-elevated);
  border: 1px solid var(--border-subtle);
  color: var(--text-secondary);
  border-radius: var(--radius-pill);
  padding: 3px 9px;
  font-size: 11px;
  font-family: var(--font-mono);
  font-weight: 600;
  cursor: pointer;
  transition: all var(--dur-fast) var(--ease-out);
}
.ayah-play-pill:hover {
  background: var(--accent-primary);
  border-color: var(--accent-primary);
  color: #ffffff;
}
.ayah-time-subtle {
  font-family: var(--font-mono);
  font-size: 10px;
  color: var(--text-muted);
}
.cross-hafs-pill {
  font-size: 9px;
  color: #a78bfa;
  background: rgba(167, 139, 250, 0.1);
  border: 1px solid rgba(167, 139, 250, 0.25);
  padding: 1px 6px;
  border-radius: var(--radius-pill);
}

.ayah-row-words {
  direction: rtl;
  font-family: var(--font-arabic) !important;
  font-size: 1.65rem;
  line-height: 2;
}

/* VIEW 3: Phonemes */
.phoneme-inspector-wrapper {
  max-width: 880px;
  margin: 0 auto;
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.phoneme-ayah-row {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 10px 14px;
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
}
.ph-ayah-index {
  font-family: var(--font-mono);
  font-weight: 700;
  font-size: 11px;
  color: var(--accent-primary);
  padding-top: 4px;
}
.ph-segments-container {
  display: flex;
  flex-direction: column;
  gap: 8px;
  flex: 1;
}
.ph-segment-line {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  border-radius: var(--radius-xs);
  background: var(--bg-input);
  border: 1px solid var(--border-subtle);
}
.ph-segment-line.is-repetition-segment {
  border-style: dashed;
}
.ph-segment-tag-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.ph-seg-badge {
  font-size: 10px;
  font-weight: 600;
  color: var(--text-muted);
  background: var(--bg-surface);
  padding: 2px 7px;
  border-radius: var(--radius-xs);
}
.ph-seg-badge.badge-rep {
  color: #a5b4fc;
  background: rgba(99, 102, 241, 0.15);
}
.ph-seg-timing {
  font-family: var(--font-mono);
  font-size: 10px;
  color: var(--text-dim);
}
.ph-words-flow {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  direction: rtl;
}
.ph-word-block {
  background: var(--bg-surface-elevated);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-xs);
  padding: 4px 6px;
  display: flex;
  flex-direction: column;
  align-items: center;
  cursor: pointer;
  transition: all var(--dur-fast) var(--ease-out);
}
.ph-word-block.ph-active {
  border-color: var(--emerald-primary);
  background: rgba(16, 185, 129, 0.15);
}
.ph-word-text {
  font-family: var(--font-arabic);
  font-size: 1.1rem;
  color: var(--text-main);
}
.ph-chain {
  display: flex;
  gap: 2px;
  margin-top: 2px;
}
.ph-atom {
  font-family: var(--font-arabic);
  font-size: 10px;
  color: var(--text-secondary);
  background: var(--bg-base);
  border: 1px solid var(--border-subtle);
  padding: 1px 4px;
  border-radius: 2px;
  cursor: pointer;
}
.ph-atom.atom-playing {
  background: var(--emerald-primary);
  border-color: var(--emerald-primary);
  color: #ffffff;
}

/* Light Theme High-Contrast Overrides */
html[data-theme='light'] .cross-hafs-pill {
  color: #6d28d9;
  background: #ede9fe;
  border-color: #c4b5fd;
}
html[data-theme='light'] .ph-seg-badge.badge-rep {
  color: #4338ca;
  background: #e0e7ff;
}
html[data-theme='light'] .ph-word-block.ph-active {
  border-color: var(--emerald-primary);
  background: #d1fae5;
}
html[data-theme='light'] .ph-atom.atom-playing {
  background: var(--emerald-primary);
  border-color: var(--emerald-primary);
  color: #ffffff;
}

/* VIEW 4: Uthmani Letters */
.lt-empty-banner {
  padding: 9px 14px;
  border-radius: var(--radius-sm);
  border: 1px dashed var(--border-subtle);
  background: var(--bg-surface);
  color: var(--text-muted);
  font-size: 12px;
  text-align: center;
}
.lt-word-text {
  font-family: var(--font-arabic);
  font-size: 1.2rem;
  line-height: 1.5;
  color: var(--text-main);
  unicode-bidi: plaintext;
}
.lt-atom {
  font-size: 11px;
  padding: 1px 5px;
}
</style>
