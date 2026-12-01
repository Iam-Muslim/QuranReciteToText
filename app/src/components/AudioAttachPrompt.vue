<template>
  <div
    v-if="prompt"
    class="audio-prompt-backdrop"
    role="dialog"
    aria-modal="true"
    aria-labelledby="audio-prompt-title"
    @click.self="dismiss"
  >
    <div class="audio-prompt-card">
      <div class="audio-prompt-head">
        <div class="audio-prompt-orb">
          <UploadCloud :size="18" />
        </div>
        <div class="audio-prompt-copy">
          <h3 id="audio-prompt-title">Add the recitation audio</h3>
          <p>
            Timings imported from <strong dir="auto">{{ prompt.label }}</strong>. Attach the matching
            audio so playback and the waveform follow these segments.
          </p>
        </div>
        <button type="button" class="audio-prompt-close" title="Close" aria-label="Close" @click="dismiss">
          <X :size="14" />
        </button>
      </div>

      <ul class="audio-prompt-list">
        <li v-for="num in prompt.surahNumbers" :key="num" class="audio-prompt-row">
          <span class="audio-prompt-name">{{ surahTitle(num) }}</span>
          <button
            type="button"
            class="audio-prompt-pick"
            :disabled="busyNumber !== null"
            @click="choose(num)"
          >
            <span>{{ busyNumber === num ? 'Loading…' : 'Choose audio…' }}</span>
          </button>
        </li>
      </ul>

      <p v-if="error" class="audio-prompt-error">{{ error }}</p>

      <div class="audio-prompt-foot">
        <span class="audio-prompt-hint">MP3 · WAV · M4A · FLAC · OGG</span>
        <button type="button" class="audio-prompt-skip" @click="dismiss">Skip for now</button>
      </div>

      <input
        ref="fileInput"
        type="file"
        accept="audio/*,.mp3,.wav,.m4a,.ogg,.flac,.aac,.opus"
        style="display: none"
        @change="onFileChange"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { UploadCloud, X } from 'lucide-vue-next';
import { projectStore } from '../services/projectStore';
import { getAudioStreamUrl, getDuration, isTauriEnvironment } from '../services/api';

const AUDIO_EXTS = ['mp3', 'wav', 'm4a', 'ogg', 'flac', 'aac', 'opus'];

const prompt = computed(() => projectStore.audioPrompt.value);
const busyNumber = ref<number | null>(null);
const error = ref('');
const fileInput = ref<HTMLInputElement | null>(null);
const pendingSurah = ref<number | null>(null);

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function surahTitle(num: number): string {
  const surah = projectStore.project.surahs.find(s => s.surah_number === num);
  const name = surah?.surah_name_english || surah?.surah_name_arabic || '';
  return name ? `Surah ${num} · ${name}` : `Surah ${num}`;
}

function dismiss() {
  error.value = '';
  pendingSurah.value = null;
  projectStore.dismissAudioPrompt();
}

function probeDuration(url: string): Promise<number | undefined> {
  return new Promise(resolve => {
    const audio = document.createElement('audio');
    audio.preload = 'metadata';
    let settled = false;
    const done = (value?: number) => {
      if (settled) return;
      settled = true;
      audio.onloadedmetadata = null;
      audio.onerror = null;
      audio.src = '';
      resolve(value);
    };
    audio.onloadedmetadata = () => {
      const duration = audio.duration;
      done(Number.isFinite(duration) && duration > 0 ? duration : undefined);
    };
    audio.onerror = () => done(undefined);
    audio.src = url;
  });
}

async function attach(num: number, source: { path?: string; url: string; durationSeconds?: number }) {
  const ok = await projectStore.attachAudioToSurah(num, source);
  if (!ok) throw new Error('The audio could not be attached to this surah.');
  // Selecting the surah (re)loads the waveform with its new source.
  projectStore.selectSurah(num);
}

async function choose(num: number) {
  error.value = '';
  if (isTauriEnvironment()) {
    busyNumber.value = num;
    try {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const selected = await open({
        multiple: false,
        title: 'Select recitation audio',
        filters: [{ name: 'Audio', extensions: AUDIO_EXTS }],
      });
      if (!selected || typeof selected !== 'string') return;
      const url = getAudioStreamUrl(selected);
      let durationSeconds: number | undefined;
      try {
        durationSeconds = (await getDuration(selected)) / 1000;
      } catch (durationError) {
        console.warn('Audio duration unavailable:', durationError);
      }
      await attach(num, { path: selected, url, durationSeconds });
    } catch (attachError) {
      error.value = `Could not attach the audio: ${errorMessageOf(attachError)}`;
    } finally {
      busyNumber.value = null;
    }
    return;
  }

  pendingSurah.value = num;
  fileInput.value?.click();
}

async function onFileChange(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  const num = pendingSurah.value;
  pendingSurah.value = null;
  if (!file || num === null) return;

  busyNumber.value = num;
  error.value = '';
  try {
    const url = URL.createObjectURL(file);
    const durationSeconds = await probeDuration(url);
    await attach(num, { path: file.name, url, durationSeconds });
  } catch (attachError) {
    error.value = `Could not attach the audio: ${errorMessageOf(attachError)}`;
  } finally {
    busyNumber.value = null;
  }
}
</script>

<style scoped>
.audio-prompt-backdrop {
  position: fixed;
  inset: 0;
  z-index: 200;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: rgba(0, 0, 0, 0.5);
  backdrop-filter: blur(3px);
}

.audio-prompt-card {
  width: min(480px, 100%);
  background: var(--bg-panel, #16181d);
  border: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.08));
  border-radius: var(--radius-lg, 14px);
  box-shadow: var(--shadow-e4, 0 18px 48px rgba(0, 0, 0, 0.45));
  padding: 18px 18px 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.audio-prompt-head {
  display: flex;
  align-items: flex-start;
  gap: 10px;
}

.audio-prompt-orb {
  flex: 0 0 auto;
  width: 34px;
  height: 34px;
  border-radius: 10px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--accent-primary, #6ea8fe);
  background: color-mix(in srgb, var(--accent-primary, #6ea8fe) 14%, transparent);
  border: 1px solid color-mix(in srgb, var(--accent-primary, #6ea8fe) 30%, transparent);
}

.audio-prompt-copy {
  flex: 1;
  min-width: 0;
}

.audio-prompt-copy h3 {
  margin: 0 0 4px;
  font-size: 14px;
  font-weight: 600;
  color: var(--text-main, #f0f2f5);
}

.audio-prompt-copy p {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-muted, #9aa3ad);
}

.audio-prompt-copy strong {
  color: var(--text-main, #f0f2f5);
  font-weight: 600;
}

.audio-prompt-close {
  flex: 0 0 auto;
  width: 26px;
  height: 26px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-muted, #9aa3ad);
  cursor: pointer;
}

.audio-prompt-close:hover {
  background: var(--bg-input, rgba(255, 255, 255, 0.06));
  color: var(--text-main, #f0f2f5);
}

.audio-prompt-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 220px;
  overflow-y: auto;
}

.audio-prompt-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 10px;
  border-radius: var(--radius-md, 10px);
  background: var(--bg-input, rgba(255, 255, 255, 0.04));
  border: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.08));
}

.audio-prompt-name {
  font-size: 12.5px;
  color: var(--text-main, #f0f2f5);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.audio-prompt-pick {
  flex: 0 0 auto;
  padding: 5px 10px;
  border-radius: 8px;
  border: 1px solid color-mix(in srgb, var(--accent-primary, #6ea8fe) 40%, transparent);
  background: color-mix(in srgb, var(--accent-primary, #6ea8fe) 14%, transparent);
  color: var(--accent-primary, #6ea8fe);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}

.audio-prompt-pick:disabled {
  opacity: 0.6;
  cursor: default;
}

.audio-prompt-error {
  margin: 0;
  font-size: 11.5px;
  color: var(--accent-danger, #f87171);
}

.audio-prompt-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  border-top: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.08));
  padding-top: 10px;
}

.audio-prompt-hint {
  font-size: 10.5px;
  letter-spacing: 0.03em;
  color: var(--text-muted, #9aa3ad);
}

.audio-prompt-skip {
  padding: 6px 12px;
  border-radius: 8px;
  border: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.12));
  background: transparent;
  color: var(--text-muted, #9aa3ad);
  font-size: 11.5px;
  cursor: pointer;
}

.audio-prompt-skip:hover {
  color: var(--text-main, #f0f2f5);
  border-color: var(--border-medium, rgba(255, 255, 255, 0.2));
}
</style>
