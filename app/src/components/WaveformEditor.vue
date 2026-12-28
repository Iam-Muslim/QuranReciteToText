<template>
  <div class="waveform-editor glass-panel" :class="{ 'is-web': !isTauri }">
    <!-- Overview Minimap Track -->
    <div class="minimap-container" v-show="hasAudioLoaded">
      <div id="waveform-minimap" ref="minimapMount"></div>
    </div>

    <!-- Main Waveform & Multi-Track Container (QuranCaption Model) -->
    <div 
      class="waveform-container" 
      :class="{ 'drop-active': isDraggingFile, 'is-panning': isPanning }"
      @dragover.prevent="isDraggingFile = true"
      @dragleave.prevent="isDraggingFile = false"
      @drop.prevent="handleFileDrop"
      @wheel="handleTimelineWheel"
      @pointerdown="handleTimelinePointerDown"
      @touchstart="handleTimelineTouchStart"
      @touchmove="handleTimelineTouchMove"
      @touchend="handleTimelineTouchEnd"
    >
      <!-- Drop Overlay -->
      <div v-if="isDraggingFile" class="drag-drop-overlay">
        <UploadCloud :size="30" class="drop-icon" />
        <span class="drop-text">{{ isTauri ? 'Drop recitation audio here' : 'Tap to select recitation audio' }}</span>
      </div>

      <input
        type="file"
        ref="fileInput"
        accept="audio/*,video/*,.mp3,.wav,.m4a,.ogg,.flac,.aac,.opus"
        style="display: none"
        @change="handleFileUpload"
      />

      <!-- Uploading / Loading State (no segments yet) -->
      <div v-if="(isUploadingAudio || isAudioLoading) && !hasAudioLoaded && timelineSegments.length === 0" class="empty-audio-dropzone">
        <Loader2 :size="28" class="drop-icon animate-spin" />
        <span class="empty-title">{{ isUploadingAudio ? 'Uploading & generating FFmpeg waveform peaks...' : 'Loading recitation audio...' }}</span>
      </div>

      <!-- No audio yet & no segments yet -->
      <button
        v-else-if="!isUploadingAudio && !isAudioLoading && !hasAudioLoaded && projectStore.activeSurah.value && timelineSegments.length === 0"
        type="button"
        class="empty-audio-dropzone attach-audio-cta"
        @click.stop="triggerFileInput"
      >
        <UploadCloud :size="26" class="drop-icon" />
        <span class="empty-title">Add audio for this recitation</span>
        <span class="empty-formats">Click here or drop an audio file · mp3, wav, m4a, opus…</span>
      </button>

      <!-- Unified Tracks Stage so one viewport-space laser needle spans Waveform + Segments + Words -->
      <div
        class="timeline-tracks-stage"
        :class="{ 'is-timeline-dragging': Boolean(activeDraggingDividerId || activeDraggingBoundary) }"
        v-show="hasAudioLoaded || timelineSegments.length > 0"
      >
        <!-- Waveform Slot: WaveSurfer canvas or modern centered CTA when imported without audio -->
        <div class="waveform-slot">
          <!-- WaveSurfer Waveform Mount (Direct Pointer-Capture Scrubber + Peak Envelope) -->
          <div
            id="waveform-mount"
            ref="waveformMount"
            :class="{ 'is-hidden': !hasAudioLoaded }"
            @pointerdown="onWaveformPointerDown"
          ></div>

          <div
            v-if="(isUploadingAudio || isAudioLoading) && !hasAudioLoaded"
            class="waveform-slot-center"
          >
            <div class="empty-audio-dropzone attach-audio-cta is-compact waveform-slot-loading">
              <Loader2 :size="16" class="drop-icon animate-spin" />
              <span class="empty-title">{{ isUploadingAudio ? 'Generating waveform…' : 'Loading recitation audio…' }}</span>
            </div>
          </div>

          <div
            v-else-if="!hasAudioLoaded && projectStore.activeSurah.value"
            class="waveform-slot-center"
          >
            <button
              type="button"
              class="empty-audio-dropzone attach-audio-cta is-compact"
              title="Add audio for this recitation"
              @click.stop="triggerFileInput"
              @pointerdown.stop
            >
              <UploadCloud :size="16" class="drop-icon" />
              <span class="empty-title">Add audio for this recitation</span>
              <span class="empty-formats">· click or drop audio</span>
            </button>
          </div>
        </div>

        <!-- Track 1: Segments Lane (QuranCaption Multi-Segment Architecture) -->
        <div 
          class="track-viewport ayah-track-viewport" 
          ref="ayahTrackViewport"
        >
        <div 
          class="track-canvas" 
          :style="{ width: `${totalTimelineWidth}px` }"
        >
          <!-- Contiguous Segment Blocks Across Entire Recitation -->
          <div
            v-for="seg in visibleSegments"
            :key="seg.id"
            class="timeline-ayah-block"
            :class="{
              'ayah-selected': projectStore.activeAyahNumber.value === seg.ayahNumber,
              'ayah-active': isSegmentPlaying(seg)
            }"
            :style="{
              left: `${seg.start * zoomLevel}px`,
              width: `${Math.max(30, (seg.end - seg.start) * zoomLevel)}px`
            }"
            @click="handleSegmentClick(seg)"
            :title="`${seg.label}: [${seg.start.toFixed(2)}s - ${seg.end.toFixed(2)}s]`"
          >
            <!-- Left Segment Boundary Handle (Stretches Start into Silence) -->
            <div
              class="ayah-edge-handle edge-left"
              :class="{ 'is-dragging': activeDraggingBoundary?.id === seg.id && activeDraggingBoundary?.edge === 'start' }"
              @pointerdown.stop.prevent="startDragSegmentBoundary(seg, 'start', $event)"
              title="Drag segment start boundary into silence"
            >
              <div class="edge-grip-bar"></div>
            </div>

            <div class="segment-badges-row">
              <span class="ayah-label-badge">{{ seg.label }}</span>
              <span v-if="seg.isRepetition" class="badge-repetition" title="تكرار مقطع صوتي">إعادة</span>
            </div>
            <span v-if="seg.connectedUthmaniText" class="ayah-snippet-text">{{ seg.connectedUthmaniText }}</span>

            <!-- Right Segment Boundary Handle (Stretches End into Silence) -->
            <div
              class="ayah-edge-handle edge-right"
              :class="{ 'is-dragging': activeDraggingBoundary?.id === seg.id && activeDraggingBoundary?.edge === 'end' }"
              @pointerdown.stop.prevent="startDragSegmentBoundary(seg, 'end', $event)"
              title="Drag segment end boundary into silence"
            >
              <div class="edge-grip-bar"></div>
            </div>

            <!-- Floating tooltip while dragging Segment edge -->
            <div 
              v-if="activeDraggingBoundary?.id === seg.id" 
              class="boundary-time-tooltip"
            >
              {{ activeDraggingBoundary.time.toFixed(2) }}s
            </div>
          </div>
        </div>
      </div>

      <!-- Track 2: Word Alignment Track (Grouped by Segment, Independent Boundary Handles) -->
      <div 
        class="track-viewport word-track-viewport" 
        ref="wordTrackViewport"
      >
        <div 
          class="track-canvas" 
          :style="{ width: `${totalTimelineWidth}px` }"
        >
          <!-- One flat, windowed list of word blocks (O(visible) DOM, not O(surah)) -->
          <div
            v-for="block in visibleWordBlocks"
            :key="block.key"
            class="timeline-word-block"
            :class="{
              'word-karaoke-active': isTimelineWordActive(block.word),
              'word-selected': isTimelineWordSelected(block.word),
              'word-edited': block.word.is_edited
            }"
            :style="{
              left: `${block.word.start * zoomLevel}px`,
              width: `${Math.max(22, (block.word.end - block.word.start) * zoomLevel)}px`,
            }"
            @click="handleWordClick(block.word)"
            @contextmenu.prevent="handleContextMenu($event, block.word)"
            @touchstart.passive="onWordTouchStart($event, block.word)"
            @touchmove.passive="onWordTouchMove"
            @touchend="onWordTouchEnd"
            :title="`Word: ${block.word.word} | [${block.word.start.toFixed(2)}s - ${block.word.end.toFixed(2)}s]`"
          >
            <!-- Left Outer Boundary Handle (First word of segment or facing silence) -->
            <div
              v-if="block.startHandle"
              class="word-boundary-handle handle-start"
              :class="{ 'is-dragging': activeDraggingBoundary?.id === `${block.segment.id}_${block.index}` && activeDraggingBoundary?.edge === 'start' }"
              @pointerdown.stop.prevent="startDragWordBoundary(block.segment, block.word, block.index, 'start', $event)"
              title="Drag word start boundary into silence"
            >
              <div class="boundary-bracket">[</div>
              <div class="boundary-line"></div>
            </div>

            <span class="word-uthmani-text">{{ formatTimelineWord(block.word.word) }}</span>

            <!-- Letter cells in every view except Phonemes; the Phoneme tab
                 keeps its phoneme cells. Both sit on their own time span
                 below the word so the cursor moves cell by cell. -->
            <div
              v-if="projectStore.viewMode.value !== 'phoneme_inspector' && hasTimedLetterTimings(block.word.letters)"
              class="word-phonemes-layer word-letters-layer"
            >
              <div
                v-for="chip in getTimedLetterChips(block.word.word, block.word.letters)"
                :key="`lt_${chip.charIndex}_${chip.start}`"
                class="phoneme-tick-cell letter-tick-cell"
                :style="{
                  left: `${Math.max(0, (chip.start - block.word.start) * zoomLevel)}px`,
                  width: `${Math.max(12, (chip.end - chip.start) * zoomLevel)}px`,
                }"
                :title="`Letter ${chip.chipLabel} (#${chip.charIndex}) | [${chip.start.toFixed(3)}s - ${chip.end.toFixed(3)}s]`"
              >
                <span class="phoneme-tick-char letter-tick-char">{{ chip.chipLabel }}</span>
              </div>
            </div>

            <div
              v-else-if="block.word.phonemes && block.word.phonemes.length > 0"
              class="word-phonemes-layer"
            >
              <div
                v-for="(p, pIdx) in block.word.phonemes"
                :key="`ph_${pIdx}_${p.start}`"
                class="phoneme-tick-cell"
                :style="{
                  left: `${Math.max(0, (p.start - block.word.start) * zoomLevel)}px`,
                  width: `${Math.max(12, (p.end - p.start) * zoomLevel)}px`,
                }"
                :title="`Phoneme: ${p.phoneme} | [${p.start.toFixed(3)}s - ${p.end.toFixed(3)}s]`"
              >
                <span class="phoneme-tick-char">{{ formatPhonemeLabel(p.phoneme) }}</span>
              </div>
            </div>

            <!-- Right Outer Boundary Handle (Last word of segment or facing silence) -->
            <div
              v-if="block.endHandle"
              class="word-boundary-handle handle-end"
              :class="{ 'is-dragging': activeDraggingBoundary?.id === `${block.segment.id}_${block.index}` && activeDraggingBoundary?.edge === 'end' }"
              @pointerdown.stop.prevent="startDragWordBoundary(block.segment, block.word, block.index, 'end', $event)"
              title="Drag word end boundary into silence"
            >
              <div class="boundary-line"></div>
              <div class="boundary-bracket">]</div>
            </div>

            <!-- Floating tooltip while dragging Word boundary edge -->
            <div 
              v-if="activeDraggingBoundary?.id === `${block.segment.id}_${block.index}`" 
              class="boundary-time-tooltip"
            >
              {{ activeDraggingBoundary.time.toFixed(2) }}s
            </div>
          </div>

          <!-- Magnetic Shared-Vertex Vertical Dividers (Between Adjacent Words in SAME Segment) -->
          <div
            v-for="divider in visibleDividers"
            :key="divider.id"
            class="shared-divider-handle"
            :class="{ 'is-dragging': activeDraggingDividerId === divider.id }"
            :style="{ left: `${divider.time * zoomLevel}px` }"
            @pointerdown.stop.prevent="startDragDivider(divider, $event)"
            title="Drag shared boundary (Adjusts both adjacent words atomically)"
          >
            <div class="divider-line"></div>
            <div class="divider-grabber">
              <span class="divider-grip-dot"></span>
            </div>
            <!-- Real-time seconds pill when dragging -->
            <div v-if="activeDraggingDividerId === divider.id" class="divider-time-tooltip">
              {{ divider.time.toFixed(2) }}s
            </div>
          </div>
        </div>
      </div>

      <!-- Single continuous playhead across Waveform + Segments + Word tracks (viewport space) -->
      <div
        ref="waveformPlayheadLine"
        class="waveform-playhead"
      >
        <div
          class="waveform-playhead-handle"
          title="Drag playhead to scrub"
          @pointerdown.stop="onWaveformPointerDown"
        ></div>
      </div>
    </div>

      <!-- Interactive DAW Timeline Scrollbar (QuranCaption Pattern) -->
      <div 
        class="timeline-scrollbar-track" 
        ref="scrollbarTrack"
        v-show="(hasAudioLoaded || timelineSegments.length > 0) && totalTimelineWidth > viewportClientWidth"
        @pointerdown="handleScrollbarTrackClick"
      >
        <div 
          ref="scrollbarThumb"
          class="timeline-scrollbar-thumb"
          :style="{ width: `${scrollbarThumbWidth}px` }"
          @pointerdown.stop.prevent="startDragScrollbarThumb"
        ></div>
      </div>
    </div>

    <!-- Unified Static Control Bar (Fixed below timeline, zero floating overlap, zero empty gap) -->
    <div class="timeline-control-bar" v-show="hasAudioLoaded || timelineSegments.length > 0">
      <!-- Left: Playback Transport & Timecode -->
      <div class="control-bar-left">
        <button
          class="bar-btn prev-ayah-btn"
          @click="projectStore.jumpToPrevAyah()"
          title="Previous Ayah"
          :disabled="!hasAudioLoaded && timelineSegments.length === 0"
        >
          <ChevronLeft :size="15" />
        </button>

        <button
          class="bar-play-btn"
          @click="togglePlay"
          :title="isPlaying ? 'Pause (Space)' : 'Play (Space)'"
          :disabled="!hasAudioLoaded && timelineSegments.length === 0"
        >
          <Pause v-if="isPlaying" :size="14" />
          <Play v-else :size="14" />
        </button>

        <button
          class="bar-btn next-ayah-btn"
          @click="projectStore.jumpToNextAyah()"
          title="Next Ayah"
          :disabled="!hasAudioLoaded && timelineSegments.length === 0"
        >
          <ChevronRight :size="15" />
        </button>

        <div class="bar-divider"></div>

        <button
          class="bar-btn loop-btn"
          :class="{ 'loop-active': projectStore.loopMode.value !== 'none' }"
          @click="cycleLoopMode"
          :title="loopModeTitle"
        >
          <Repeat :size="13" />
          <span v-if="projectStore.loopMode.value !== 'none'" class="loop-indicator">
            {{ projectStore.loopMode.value === 'word' ? '1w' : '1v' }}
          </span>
        </button>

        <div class="time-readout">
          <span class="current-time">{{ formatAccurateTime(currentTime) }}</span>
          <span class="time-sep">/</span>
          <span class="total-time">{{ formatAccurateTime(duration) }}</span>
        </div>
      </div>

      <!-- Center: View Mode Switcher + Close Mushaf Font Size Stepper -->
      <div class="control-bar-center" v-if="projectStore.activeSurah.value" :class="{ 'is-open': viewMenuOpen }">
        <div class="view-and-font-cluster">
          <div class="view-toggle-pill">
            <button 
              class="toggle-btn" 
              :class="{ 'active': projectStore.viewMode.value === 'mushaf_page' }"
              @click="projectStore.viewMode.value = 'mushaf_page'; viewMenuOpen = false"
              title=" Mushaf Sacred Page"
            >
              <BookOpen :size="12" />
              <span class="view-label">Mushaf</span>
            </button>

            <button 
              class="toggle-btn" 
              :class="{ 'active': projectStore.viewMode.value === 'ayah_studio' }"
              @click="projectStore.viewMode.value = 'ayah_studio'; viewMenuOpen = false"
              title="Verses Studio Cards"
            >
              <ListTree :size="12" />
              <span class="view-label">Verses</span>
            </button>

            <button 
              class="toggle-btn" 
              :class="{ 'active': projectStore.viewMode.value === 'phoneme_inspector' }"
              @click="projectStore.viewMode.value = 'phoneme_inspector'; viewMenuOpen = false"
              title="Phoneme Atoms Inspector"
            >
              <Layers :size="12" />
              <span class="view-label">Phonemes</span>
            </button>

            <button 
              class="toggle-btn" 
              :class="{ 'active': projectStore.viewMode.value === 'letter_inspector' }"
              @click="projectStore.viewMode.value = 'letter_inspector'; viewMenuOpen = false"
              title="Uthmani Letters Precision Inspector"
            >
              <Type :size="12" />
              <span class="view-label">Letters</span>
            </button>
          </div>

          <!-- Font Size Stepper: placed immediately next to the Mushaf toggle -->
          <div 
            class="font-stepper-group" 
            v-if="projectStore.viewMode.value === 'mushaf_page' && projectStore.activeSurah.value" 
            title="Adjust Quran Font Size"
          >
            <button 
              class="stepper-btn" 
              @click="projectStore.setMushafFontSize(projectStore.mushafFontSize.value - 0.15)"
              title="Decrease Font Size"
              :disabled="projectStore.mushafFontSize.value <= 1.3"
            >
              <span>A-</span>
            </button>
            <span class="stepper-val">{{ Math.round((projectStore.mushafFontSize.value / 1.95) * 100) }}%</span>
            <button 
              class="stepper-btn" 
              @click="projectStore.setMushafFontSize(projectStore.mushafFontSize.value + 0.15)"
              title="Increase Font Size"
              :disabled="projectStore.mushafFontSize.value >= 3.2"
            >
              <span>A+</span>
            </button>
          </div>
        </div>
      </div>

      <!-- Right: View, Revise, Zoom & Speed -->
      <div class="control-bar-right">
        <!-- Mobile-only entry point for the view / font controls -->
        <button
          type="button"
          class="bar-btn view-menu-btn"
          :class="{ 'active': viewMenuOpen }"
          :aria-expanded="viewMenuOpen"
          aria-label="View options"
          title="View options"
          @click="viewMenuOpen = !viewMenuOpen"
        >
          <SlidersHorizontal :size="14" />
        </button>

        <!-- Revise Button -->
        <button
          class="bar-auditor-btn"
          :class="{
            'active': projectStore.issuesDrawerOpen.value,
            'has-issues': projectStore.surahStats.value.unresolvedIssues > 0,
            'has-critical': projectStore.surahStats.value.criticalWords > 0,
          }"
          @click="projectStore.issuesDrawerOpen.value = !projectStore.issuesDrawerOpen.value"
          title="Revise & Check Issues"
        >
          <ShieldAlert :size="13" v-if="projectStore.surahStats.value.unresolvedIssues > 0" class="auditor-icon" :class="projectStore.surahStats.value.criticalWords > 0 ? 'text-ruby' : 'text-normal'" />
          <ShieldCheck :size="13" v-else class="auditor-icon text-emerald" />
          <span class="bar-auditor-label">Revise</span>
          <span
            v-if="projectStore.surahStats.value.unresolvedIssues > 0"
            class="bar-auditor-badge"
            :class="{ critical: projectStore.surahStats.value.criticalWords > 0 }"
          >
            {{ projectStore.surahStats.value.unresolvedIssues }}
          </span>
        </button>

        <div class="bar-divider"></div>

        <div class="zoom-cluster">
          <input
            type="range"
            min="40"
            max="320"
            step="10"
            v-model.number="zoomLevel"
            @input="updateZoom"
            class="zoom-slider"
            title="Timeline Zoom (Ctrl + Wheel)"
          />
        </div>

        <div class="bar-divider"></div>

        <select v-model="playbackRate" @change="changePlaybackRate" class="speed-select" title="Playback speed">
          <option v-for="rate in SPEED_PRESETS" :key="rate" :value="rate">{{ speedLabel(rate) }}</option>
        </select>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, shallowRef, onMounted, onUnmounted, watch, computed, nextTick } from 'vue';
import { projectStore } from '../services/projectStore';
import { isTauriEnvironment, getAudioStreamUrl, resolveAudioSourceUrl } from '../services/api';
import type { AlignedWord, TimelineSegmentItem } from '../types/aligner';
import { 
  Play, 
  Pause, 
  ChevronLeft, 
  ChevronRight, 
  UploadCloud, 
  Repeat, 
  Loader2,
  BookOpen,
  ListTree,
  Layers,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Type
} from 'lucide-vue-next';
import { usePlaybackTransport } from '../composables/usePlaybackTransport';
import { useTimelineDrag } from '../composables/useTimelineDrag';
import { useTimelineWindow } from '../composables/useTimelineWindow';
import { formatPhonemeLabel, getTimedLetterChips, hasTimedLetterTimings, toDisplayArabic } from '../services/arabicText';
import {
  computeTimelineScrollForTime,
  END_CROSSING_GRACE_SECONDS,
  evaluateSurahPlaybackAdvance,
  getSurahTimeBounds,
  type NextSurahResolution,
} from '../services/surahPlayback';

const isTauri = isTauriEnvironment();
const viewMenuOpen = ref(false);

function closeViewMenuOnOutsidePointer(event: PointerEvent) {
  if (!viewMenuOpen.value) return;
  const target = event.target as HTMLElement | null;
  if (target?.closest('.control-bar-center, .view-menu-btn')) return;
  viewMenuOpen.value = false;
}

onMounted(() => document.addEventListener('pointerdown', closeViewMenuOnOutsidePointer));
onUnmounted(() => document.removeEventListener('pointerdown', closeViewMenuOnOutsidePointer));

const emit = defineEmits<{
  (e: 'word-context-menu', event: MouseEvent | TouchEvent, word: AlignedWord): void;
}>();

const waveformMount = ref<HTMLElement | null>(null);
const minimapMount = ref<HTMLElement | null>(null);
const ayahTrackViewport = ref<HTMLElement | null>(null);
const wordTrackViewport = ref<HTMLElement | null>(null);
const scrollbarTrack = ref<HTMLElement | null>(null);
const scrollbarThumb = ref<HTMLElement | null>(null);
const fileInput = ref<HTMLInputElement | null>(null);
const segmentPlayheadLine = ref<HTMLElement | null>(null);
const wordPlayheadLine = ref<HTMLElement | null>(null);
const waveformPlayheadLine = ref<HTMLElement | null>(null);
const isDraggingFile = ref(false);
const isUploadingAudio = ref(false);
/** The word that was picked: a word recited twice has the same location in both places. */
const pickedWord = shallowRef<AlignedWord | null>(null);
let resizeObserver: ResizeObserver | null = null;

const selectedWord = computed<AlignedWord | undefined>(() => {
  const location = projectStore.activeWordLocation.value;
  if (!location) return undefined;
  const word = pickedWord.value;
  if (word?.location === location && projectStore.activeWords.value.includes(word)) return word;
  return projectStore.findWordByLocation(location, word?.start);
});

let playbackStartedAtOrBeforeEnd = true;
let surahEndTransitionLocked = false;
let surahEffectSeq = 0;

function scrollTimelineToTime(targetTime: number) {
  nextTick(() => {
    const targetScroll = computeTimelineScrollForTime(
      targetTime,
      zoomLevel.value,
      viewportClientWidth.value,
    );
    resetWindow();
    setTimelineScroll(targetScroll);
    updatePlayheadDirect(targetTime);
    syncTrackScroll();
  });
}

/** Read on every animation frame while playing; recalculated only when a timing changes. */
const activeSurahBounds = computed(() => getSurahTimeBounds(projectStore.activeSurah.value));

function updatePlaybackReferenceTime(t: number) {
  const bounds = activeSurahBounds.value;
  playbackStartedAtOrBeforeEnd = !bounds || t <= bounds.end + END_CROSSING_GRACE_SECONDS;
}

function executeSurahAutoAdvance(target: NextSurahResolution, seamless: boolean) {
  const ws = transport.getWaveSurfer();
  if (!ws || surahEndTransitionLocked) return;
  surahEndTransitionLocked = true;

  if (target.sameAudio) {
    projectStore.selectSurah(target.surah.surah_number, {
      autoplay: true,
      continuous: true,
    });
    playbackStartedAtOrBeforeEnd = true;

    if (!seamless) {
      transport.seekToTime(target.startTime);
      scrollTimelineToTime(target.startTime);
    }

    if (!transport.isPlaying.value) {
      void ws.play().catch(() => {
        transport.isPlaying.value = false;
        projectStore.isPlaying.value = false;
      });
    }
    queueMicrotask(() => {
      surahEndTransitionLocked = false;
    });
    return;
  }

  // Cross-audio advance: halt the old audio synchronously so no tick leaks into the new surah.
  if (transport.isPlaying.value || projectStore.isPlaying.value) {
    try { ws.pause(); } catch { /* ignore */ }
  }
  transport.stopPlaybackClock();
  transport.isPlaying.value = false;
  transport.setPendingPlayAfterLoad(true);
  projectStore.selectSurah(target.surah.surah_number, {
    autoplay: true,
    continuous: false,
  });
}

function handleLoopCheck(t: number) {
  const ws = transport.getWaveSurfer();
  if (!ws || !transport.isPlaying.value) return;

  if (projectStore.loopMode.value === 'word' && selectedWord.value) {
    const w = selectedWord.value;
    if (t >= w.end - 0.015) {
      transport.seekToTime(w.start);
    }
    return;
  }
  if (projectStore.loopMode.value === 'ayah' && projectStore.activeAyah.value) {
    const a = projectStore.activeAyah.value;
    if (t >= a.end - 0.015) {
      transport.seekToTime(a.start);
    }
    return;
  }

  if (surahEndTransitionLocked) return;
  const decision = evaluateSurahPlaybackAdvance({
    surahs: projectStore.project.surahs,
    currentSurahNumber: projectStore.activeSurahNumber.value,
    currentAudioTime: t,
    audioDuration: duration.value || ws.getDuration() || 0,
    loopMode: projectStore.loopMode.value,
    isRangePlaying: projectStore.isWordRangePlaying.value,
    playbackStartedAtOrBeforeEnd,
    isMediaEnded: false,
    currentBounds: activeSurahBounds.value,
  });
  if (decision.action === 'advance' && decision.target) {
    executeSurahAutoAdvance(decision.target, decision.seamless === true);
  }
}

function handleMediaEnded() {
  const ws = transport.getWaveSurfer();
  if (!ws) return;

  // Keep single-word / single-ayah loop active even if the loop end hits EOF.
  if (projectStore.loopMode.value === 'word' && selectedWord.value) {
    transport.seekToTime(selectedWord.value.start);
    void ws.play().catch(() => {});
    return;
  }
  if (projectStore.loopMode.value === 'ayah' && projectStore.activeAyah.value) {
    transport.seekToTime(projectStore.activeAyah.value.start);
    void ws.play().catch(() => {});
    return;
  }

  if (surahEndTransitionLocked) return;
  const decision = evaluateSurahPlaybackAdvance({
    surahs: projectStore.project.surahs,
    currentSurahNumber: projectStore.activeSurahNumber.value,
    currentAudioTime: ws.getCurrentTime(),
    audioDuration: duration.value || ws.getDuration() || 0,
    loopMode: projectStore.loopMode.value,
    isRangePlaying: projectStore.isWordRangePlaying.value,
    playbackStartedAtOrBeforeEnd: true,
    isMediaEnded: true,
  });
  if (decision.action === 'advance' && decision.target) {
    executeSurahAutoAdvance(decision.target, false);
  }
}

const transport = usePlaybackTransport(
  waveformMount,
  minimapMount,
  segmentPlayheadLine,
  wordPlayheadLine,
  waveformPlayheadLine,
  ayahTrackViewport,
  wordTrackViewport,
  handleLoopCheck,
  handleScrollPosition,
  {
    onPlayStart: (t) => updatePlaybackReferenceTime(t),
    onSeeked: (t) => {
      if (!surahEndTransitionLocked) {
        updatePlaybackReferenceTime(t);
      }
    },
    onMediaEnded: () => handleMediaEnded(),
  },
);

const {
  isPlaying,
  currentTime,
  duration,
  zoomLevel,
  playbackRate,
  hasAudioLoaded,
  isAudioLoading,
  viewportClientWidth,
  initWaveSurfer,
  loadAudioUrl,
  togglePlay,
  skipBackward,
  skipForward,
  adjustZoom,
  updateZoom,
  changePlaybackRate,
  SPEED_PRESETS,
  auditionSelectedWord,
  syncTrackScroll,
  setTimelineScroll,
  onWaveformPointerDown,
  updateViewportDimensions,
  updatePlayheadDirect,
  handleThemeChanged,
  destroy: destroyTransport,
} = transport;

// Timeline Segments
const timelineSegments = computed<TimelineSegmentItem[]>(() => {
  return projectStore.activeSegments.value;
});

// Total timeline canvas width in pixels
const totalTimelineWidth = computed(() => {
  let dur = duration.value;
  if (!dur || dur <= 0) {
    const segments = timelineSegments.value;
    if (segments.length > 0) {
      dur = segments[segments.length - 1].end + 1.0;
    }
  }
  return Math.max(800, Math.ceil(dur * zoomLevel.value));
});

// Scrollbar calculations
const scrollbarThumbWidth = computed(() => {
  if (totalTimelineWidth.value <= 0 || viewportClientWidth.value <= 0) return 0;
  const ratio = viewportClientWidth.value / totalTimelineWidth.value;
  if (ratio >= 1) return 0;
  const trackW = scrollbarTrack.value?.clientWidth || viewportClientWidth.value;
  return Math.max(32, Math.round(ratio * trackW));
});

/** One scroll callback: move the thumb and window the word/verse lanes. */
function handleScrollPosition(scrollLeft: number) {
  positionScrollbarThumb(scrollLeft);
  updateWindow(scrollLeft);
}

/**
 * The thumb follows the waveform scroll through a direct transform. Publishing
 * the scroll offset reactively would re-render every timeline word each frame.
 */
function positionScrollbarThumb(scrollLeft: number) {
  const el = scrollbarThumb.value;
  if (!el) return;
  const total = totalTimelineWidth.value;
  const vp = viewportClientWidth.value;
  if (vp <= 0 || total <= vp) {
    el.style.transform = 'translateX(0px)';
    return;
  }
  const trackW = scrollbarTrack.value?.clientWidth || vp;
  const maxThumbLeft = Math.max(0, trackW - scrollbarThumbWidth.value);
  const maxScroll = total - vp;
  const progress = maxScroll > 0 ? Math.max(0, Math.min(1, scrollLeft / maxScroll)) : 0;
  el.style.transform = `translateX(${Math.round(progress * maxThumbLeft)}px)`;
}

// Only the words, dividers and verses inside the visible window are rendered.
// A full surah is thousands of nodes; mounting all of them is what made the
// timeline heavy and slower the longer a project stayed open.
const {
  visibleSegments,
  visibleWordBlocks,
  visibleDividers,
  updateWindow,
  resetWindow,
} = useTimelineWindow(timelineSegments, zoomLevel, viewportClientWidth);

const {
  isPanning,
  activeDraggingDividerId,
  activeDraggingBoundary,
  startDragDivider,
  startDragWordBoundary,
  startDragSegmentBoundary,
  handleTimelinePointerDown,
  consumeSuppressedTap,
  handleScrollbarTrackClick,
  startDragScrollbarThumb,
  handleTimelineWheel: handleWheelRaw,
  handleTimelineTouchStart,
  handleTimelineTouchMove,
  handleTimelineTouchEnd,
} = useTimelineDrag(
  transport.getWaveSurfer,
  zoomLevel,
  duration,
  totalTimelineWidth,
  viewportClientWidth,
  scrollbarThumbWidth,
  scrollbarTrack,
  setTimelineScroll,
  adjustZoom,
  transport.pauseFollow
);

function handleTimelineWheel(e: WheelEvent) {
  handleWheelRaw(e, hasAudioLoaded.value);
}

// Zoom, resize or a new surah changes what "visible" means: rebuild the window.
watch([zoomLevel, viewportClientWidth, timelineSegments], () => {
  resetWindow();
  const ws = transport.getWaveSurfer();
  updateWindow(ws ? ws.getScroll() : 0);
});

function formatAccurateTime(secs: number): string {
  if (isNaN(secs) || secs < 0) secs = 0;
  const m = Math.floor(secs / 60);
  const s = Math.floor(secs % 60);
  const ms = Math.floor((secs % 1) * 100);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms).padStart(2, '0')}`;
}

function resolveSurahAudioUrl(s: { audio_file?: string | null; audio_url?: string | null }): string | null {
  return resolveAudioSourceUrl(s) || null;
}

function handleSegmentClick(seg: TimelineSegmentItem) {
  if (consumeSuppressedTap()) return;
  projectStore.selectAyah(seg.ayahNumber);
  const ws = transport.getWaveSurfer();
  if (ws) {
    ws.setTime(seg.start);
    updatePlayheadDirect(seg.start);
  }
}

function handleWordClick(w: AlignedWord) {
  if (consumeSuppressedTap()) return;
  pickedWord.value = w;
  projectStore.selectWord(w.location, false);
  const ws = transport.getWaveSurfer();
  if (ws) {
    ws.setTime(w.start);
    updatePlayheadDirect(w.start);
  }
}

function isTimelineWordActive(w: AlignedWord): boolean {
  if (projectStore.currentKaraokeLocation.value !== w.location) return false;
  // A repeated segment can give two words the same location; the start time
  // keeps the highlight on the one under the playhead only.
  const active = projectStore.currentWordAtPlayhead.value;
  return !active || Math.abs(active.start - w.start) < 0.001;
}

function isTimelineWordSelected(w: AlignedWord): boolean {
  if (isPlaying.value && projectStore.loopMode.value !== 'word' && !projectStore.isWordRangePlaying.value) return false;
  return selectedWord.value === w;
}

function isSegmentPlaying(seg: TimelineSegmentItem): boolean {
  return projectStore.activeAyahNumber.value === seg.ayahNumber;
}

function formatTimelineWord(text: string): string {
  // U+06DF ۟ and U+06E0 ۠ (the Uthmani silent-letter zeros) are part of the
  // Quran text; this used to strip them, which is why the marks vanished.
  return toDisplayArabic(text || '');
}



let waveLongPressTimer: ReturnType<typeof setTimeout> | null = null;
let waveTouchDidMove = false;

function onWordTouchStart(e: TouchEvent, word: AlignedWord) {
  waveTouchDidMove = false;
  if (waveLongPressTimer) clearTimeout(waveLongPressTimer);
  waveLongPressTimer = setTimeout(() => {
    if (!waveTouchDidMove) {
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
  waveTouchDidMove = true;
  if (waveLongPressTimer) {
    clearTimeout(waveLongPressTimer);
    waveLongPressTimer = null;
  }
}

function onWordTouchEnd() {
  if (waveLongPressTimer) {
    clearTimeout(waveLongPressTimer);
    waveLongPressTimer = null;
  }
}

function handleContextMenu(e: MouseEvent | TouchEvent, w: AlignedWord) {
  emit('word-context-menu', e, w);
}

const loopModeTitle = computed(() => {
  const mode = projectStore.loopMode.value;
  if (mode === 'ayah') return 'Continuous Loop: 1v (repeats active verse) — click for 1w';
  if (mode === 'word') return 'Continuous Loop: 1w (repeats selected word) — click to turn off';
  return 'Continuous Loop: Off — click to repeat verse (1v) or word (1w)';
});

function cycleLoopMode() {
  const modes: ('none' | 'ayah' | 'word')[] = ['none', 'ayah', 'word'];
  const curIdx = modes.indexOf(projectStore.loopMode.value);
  projectStore.loopMode.value = modes[(curIdx + 1) % modes.length];
}

function speedLabel(rate: number): string {
  return `${Number.isInteger(rate) ? rate.toFixed(1) : rate}×`;
}

const AUDIO_PICKER_EXTS = ['mp3', 'wav', 'm4a', 'ogg', 'flac', 'aac', 'opus', 'webm', 'mp4'];

async function attachSelectedAudio(path: string, url: string) {
  const activeSurah = projectStore.activeSurah.value;
  if (activeSurah) {
    await projectStore.attachAudioToSurah(activeSurah.surah_number, { path, url });
  } else {
    projectStore.setLoadedAudio(path, url);
  }
  await loadAudioUrl(url, path);
}

async function triggerFileInput() {
  if (isTauri) {
    try {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const selected = await open({
        multiple: false,
        title: 'Select recitation audio',
        filters: [{ name: 'Audio', extensions: AUDIO_PICKER_EXTS }],
      });
      if (!selected || typeof selected !== 'string') return;
      isUploadingAudio.value = true;
      hasAudioLoaded.value = false;
      try {
        const assetUrl = getAudioStreamUrl(selected);
        await attachSelectedAudio(selected, assetUrl);
      } finally {
        isUploadingAudio.value = false;
      }
      return;
    } catch (error) {
      console.warn('Native audio dialog failed, falling back to browser file input:', error);
    }
  }
  fileInput.value?.click();
}

function handleFileUpload(event: Event) {
  const target = event.target as HTMLInputElement;
  const file = target.files?.[0];
  if (!file) return;
  void loadLocalFile(file);
  target.value = '';
}

function handleFileDrop(e: DragEvent) {
  isDraggingFile.value = false;
  const file = e.dataTransfer?.files?.[0];
  if (file && (
    file.type.startsWith('audio/') ||
    file.type.startsWith('video/') ||
    /\.(mp3|wav|m4a|ogg|flac|aac|opus|webm|mp4)$/i.test(file.name)
  )) {
    void loadLocalFile(file);
  }
}

async function loadLocalFile(file: File) {
  isUploadingAudio.value = true;
  hasAudioLoaded.value = false;

  try {
    const nativePath = (file as { path?: unknown }).path;
    if (typeof nativePath === 'string' && (/^[A-Za-z]:[\\/]/.test(nativePath) || nativePath.startsWith('/')) && isTauriEnvironment()) {
      const assetUrl = getAudioStreamUrl(nativePath);
      await attachSelectedAudio(nativePath, assetUrl);
    } else {
      const localBlobUrl = URL.createObjectURL(file);
      await attachSelectedAudio(file.name, localBlobUrl);
    }
  } catch (error) {
    console.error('Audio load failed:', error);
    throw error;
  } finally {
    isUploadingAudio.value = false;
  }
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!target || !(target instanceof HTMLElement)) return false;
  return (
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.tagName === 'SELECT' ||
    target.isContentEditable ||
    !!target.closest('input, textarea, select, [contenteditable="true"]')
  );
}

/**
 * The timeline stays mounted behind the Projects tab and behind dialogs. Its
 * shortcuts must not change words nobody can see.
 */
function isTimelineInFront(): boolean {
  if (projectStore.currentTab.value !== 'studio') return false;
  const dialogs = document.querySelectorAll('[role="dialog"], .modal-backdrop');
  return !Array.from(dialogs).some(dialog => dialog.getClientRects().length > 0);
}

function handleKeydown(e: KeyboardEvent) {
  if (isTypingTarget(e.target)) return;

  if (!isTimelineInFront()) {
    // Space still pauses a recitation that keeps playing, except on a button.
    const onControl = e.target instanceof HTMLElement && e.target.closest('button, a, [role="button"]');
    if (e.code === 'Space' && !onControl && projectStore.isPlaying.value) {
      e.preventDefault();
      togglePlay();
    }
    return;
  }

  const ws = transport.getWaveSurfer();

  if (e.code === 'Space') {
    e.preventDefault();
    if (e.shiftKey) {
      auditionSelectedWord(selectedWord.value);
    } else {
      togglePlay();
    }
    return;
  }

  if ((e.key === 'p' || e.key === 'P') && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    auditionSelectedWord(selectedWord.value);
    return;
  }

  if ((e.key === 'j' || e.key === 'J') && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    skipBackward(2);
    return;
  }
  if ((e.key === 'k' || e.key === 'K') && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    togglePlay();
    return;
  }
  if ((e.key === 'l' || e.key === 'L') && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    skipForward(2);
    return;
  }

  if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && selectedWord.value) {
    e.preventDefault();
    const nudgeAmount = (e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 0.05 : 0.025);
    projectStore.nudgeWord(selectedWord.value, nudgeAmount, 'end');
    return;
  }

  if ((e.key === 'w' || e.key === 'W') && !e.ctrlKey && !e.metaKey && !e.altKey && selectedWord.value) {
    e.preventDefault();
    const curTime = ws ? ws.getCurrentTime() : currentTime.value;
    projectStore.updateWordStart(selectedWord.value, curTime);
    return;
  }
  if ((e.key === 'e' || e.key === 'E') && !e.ctrlKey && !e.metaKey && !e.altKey && selectedWord.value) {
    e.preventDefault();
    const curTime = ws ? ws.getCurrentTime() : currentTime.value;
    projectStore.updateWordEnd(selectedWord.value, curTime);
    return;
  }

  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault();
    const step = e.shiftKey ? 0.2 : 0.05;
    const direction = e.key === 'ArrowLeft' ? -1 : 1;
    if (ws) {
      const cur = ws.getCurrentTime() || currentTime.value;
      const newT = Math.max(0, Math.min(duration.value, cur + direction * step));
      ws.setTime(newT);
      currentTime.value = newT;
      projectStore.updateCurrentTime(newT);
      updatePlayheadDirect(newT);
    }
  }

  if (e.key === 'PageUp' || e.key === 'PageDown') {
    e.preventDefault();
    const curT = ws?.getCurrentTime() || currentTime.value;
    const segments = projectStore.activeSegments.value;
    if (segments.length > 0) {
      if (e.key === 'PageDown') {
        const nextSeg = segments.find(s => s.start > curT + 0.1);
        if (nextSeg && ws) {
          ws.setTime(nextSeg.start);
          currentTime.value = nextSeg.start;
          projectStore.updateCurrentTime(nextSeg.start);
          updatePlayheadDirect(nextSeg.start);
        }
      } else {
        const prevSegs = segments.filter(s => s.start < curT - 0.1);
        const prevSeg = prevSegs.length > 0 ? prevSegs[prevSegs.length - 1] : null;
        if (prevSeg && ws) {
          ws.setTime(prevSeg.start);
          currentTime.value = prevSeg.start;
          projectStore.updateCurrentTime(prevSeg.start);
          updatePlayheadDirect(prevSeg.start);
        }
      }
    }
  }

  if (e.key === 'Home' || ((e.key === 'i' || e.key === 'I') && !e.ctrlKey && !e.metaKey)) {
    e.preventDefault();
    if (ws) {
      ws.setTime(0);
      currentTime.value = 0;
      projectStore.updateCurrentTime(0);
      updatePlayheadDirect(0);
    }
  }

  if (e.key === '[' && selectedWord.value) {
    e.preventDefault();
    projectStore.nudgeWord(selectedWord.value, e.shiftKey ? -0.05 : -0.01, 'end');
  }
  if (e.key === ']' && selectedWord.value) {
    e.preventDefault();
    projectStore.nudgeWord(selectedWord.value, e.shiftKey ? 0.05 : 0.01, 'end');
  }
  if (e.key === 'Tab') {
    e.preventDefault();
    projectStore.jumpToNextIssue();
  }

  if ((e.key === 'v' || e.key === 'V') && !e.ctrlKey && !e.metaKey && !e.altKey && projectStore.activeWordLocation.value) {
    const loc = projectStore.activeWordLocation.value;
    const curTime = ws ? ws.getCurrentTime() : currentTime.value;
    let issue = projectStore.issues.value.find(i => i.location === loc && Math.abs(i.timestamp - curTime) < 1.0);
    if (!issue) {
      issue = projectStore.issues.value.find(i => i.location === loc);
    }
    if (issue) {
      e.preventDefault();
      projectStore.toggleIssueVerified(issue.id);
    }
  }

  if (e.ctrlKey && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    if (e.shiftKey) {
      projectStore.redo();
    } else {
      projectStore.undo();
    }
  }
  if (e.ctrlKey && e.key.toLowerCase() === 'y') {
    e.preventDefault();
    projectStore.redo();
  }
}

onMounted(() => {
  initWaveSurfer();
  window.addEventListener('keydown', handleKeydown);
  window.addEventListener('quran-theme-changed', handleThemeChanged);

  if (waveformMount.value) {
    resizeObserver = new ResizeObserver(() => {
      updateViewportDimensions();
      syncTrackScroll();
    });
    resizeObserver.observe(waveformMount.value);
  }

  watch(
    [
      () => projectStore.activeSurah.value,
      () => projectStore.activeAudioUrl.value,
      () => projectStore.surahTransitionRevision.value,
    ],
    async ([s]) => {
      const seq = ++surahEffectSeq;
      if (!s) {
        // No active surah (e.g. last recitation deleted): drop the loaded
        // audio so the waveform/timeline hide instead of showing stale data.
        surahEndTransitionLocked = false;
        transport.clearLoadedAudio();
        currentTime.value = 0;
        projectStore.updateCurrentTime(0, true);
        updatePlayheadDirect(0);
        return;
      }

      const pending = projectStore.consumePendingSurahPlayback(s.surah_number);
      const bounds = getSurahTimeBounds(s);
      const targetStart = pending ? pending.startTime : (bounds ? bounds.start : 0);
      const autoplay = pending?.autoplay === true;
      const continuous = pending?.continuous === true && autoplay;

      const url = resolveSurahAudioUrl(s);
      const streamUrl = url ? transport.resolveAudioStreamUrl(url, s.audio_file) : null;
      const sameLoadedAudio = Boolean(streamUrl && transport.isStreamUrlLoaded(streamUrl));
      const ws = transport.getWaveSurfer();

      if (sameLoadedAudio && ws) {
        surahEndTransitionLocked = false;
        if (continuous) {
          if (!transport.isPlaying.value) {
            void ws.play().catch(() => {
              transport.isPlaying.value = false;
              projectStore.isPlaying.value = false;
            });
          }
          return;
        }

        if (transport.isPlaying.value || projectStore.isPlaying.value) {
          try { ws.pause(); } catch { /* ignore */ }
        }
        transport.setPendingPlayAfterLoad(false);
        transport.isPlaying.value = false;
        projectStore.isPlaying.value = false;
        transport.stopPlaybackClock();

        transport.seekToTime(targetStart);
        playbackStartedAtOrBeforeEnd = true;

        nextTick(() => {
          if (seq !== surahEffectSeq) return;
          scrollTimelineToTime(targetStart);
        });
        return;
      }

      if (!url || !streamUrl) {
        surahEndTransitionLocked = false;
        transport.clearLoadedAudio();
        currentTime.value = targetStart;
        projectStore.updateCurrentTime(targetStart, true);
        updatePlayheadDirect(targetStart);
        return;
      }

      if (ws && (transport.isPlaying.value || projectStore.isPlaying.value)) {
        try { ws.pause(); } catch { /* ignore */ }
      }
      transport.isPlaying.value = false;
      if (!autoplay) {
        projectStore.isPlaying.value = false;
      }
      transport.stopPlaybackClock();
      transport.setPendingPlayAfterLoad(autoplay);

      // Start at the surah's first verse offset (which may be mid-audio for multi-surah files).
      currentTime.value = targetStart;
      projectStore.updateCurrentTime(targetStart, true);
      updatePlayheadDirect(targetStart);
      playbackStartedAtOrBeforeEnd = true;

      await loadAudioUrl(
        url,
        s.audio_file,
        s.waveform_url,
        s.audio_duration_seconds,
        s.peaks,
        targetStart,
      );
      if (seq !== surahEffectSeq) return;
      surahEndTransitionLocked = false;

      scrollTimelineToTime(targetStart);
    },
    { immediate: true },
  );

  watch(
    () => projectStore.currentTab.value,
    (tab) => {
      if (tab === 'studio') {
        nextTick(() => {
          updateViewportDimensions();
          syncTrackScroll();
          const ws = transport.getWaveSurfer();
          if (ws) {
            try {
              ws.setOptions({ minPxPerSec: zoomLevel.value });
            } catch (error) {
              console.warn('Could not apply zoom level:', error);
            }
          }
          if (projectStore.activeSurah.value) {
            const s = projectStore.activeSurah.value;
            const url = resolveSurahAudioUrl(s);
            const streamUrl = url ? transport.resolveAudioStreamUrl(url, s.audio_file) : null;
            if (url && streamUrl && !transport.isStreamUrlLoaded(streamUrl)) {
              const seekTarget = projectStore.currentTime.value > 0
                ? projectStore.currentTime.value
                : (getSurahTimeBounds(s)?.start ?? 0);
              void loadAudioUrl(
                url,
                s.audio_file,
                s.waveform_url,
                s.audio_duration_seconds,
                s.peaks,
                seekTarget,
              ).then(() => scrollTimelineToTime(seekTarget));
            }
          }
        });
      }
    }
  );
});

onUnmounted(() => {
  window.removeEventListener('keydown', handleKeydown);
  window.removeEventListener('quran-theme-changed', handleThemeChanged);
  if (waveLongPressTimer) {
    clearTimeout(waveLongPressTimer);
    waveLongPressTimer = null;
  }
  if (resizeObserver) {
    resizeObserver.disconnect();
  }
  destroyTransport();
});

watch(() => projectStore.currentTime.value, (newT) => {
  // During playback or an audio swap the transport is the single clock owner.
  if (projectStore.isPlaying.value || transport.isLoadingAudio()) return;
  const ws = transport.getWaveSurfer();
  if (ws && Math.abs(ws.getCurrentTime() - newT) > 0.15) {
    ws.setTime(newT);
  }
});

watch(
  [() => projectStore.activeWordLocation.value, () => projectStore.navigationRevision.value],
  ([loc, revision], [, previousRevision]) => {
    const ws = transport.getWaveSurfer();
    if (!ws) return;
    // A word clicked here is known already; elsewhere it is the copy nearest to the playhead.
    const clicked = revision === previousRevision && pickedWord.value?.location === loc ? pickedWord.value : undefined;
    const word = clicked ?? (loc ? projectStore.findWordByLocation(loc, projectStore.currentTime.value) : undefined);
    pickedWord.value = word ?? null;

    const targetTime = word ? word.start : projectStore.currentTime.value;
    if (!Number.isFinite(targetTime)) return;

    const targetPx = targetTime * zoomLevel.value;
    const currentScroll = ws.getScroll();
    const vpWidth = viewportClientWidth.value;

    if (targetPx < currentScroll || targetPx > (currentScroll + vpWidth - 120)) {
      const targetScroll = Math.max(0, targetPx - vpWidth / 3);
      ws.setScroll(targetScroll);
      syncTrackScroll();
    }
  }
);

defineExpose({
  triggerFileInput,
});
</script>

<style scoped src="./waveform/waveformEditor.css"></style>
