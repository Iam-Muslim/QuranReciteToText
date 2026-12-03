<template>
  <form class="inline-rename-form" @submit.prevent="submit" @click.stop>
    <input
      ref="nameInputRef"
      v-model="draftName"
      type="text"
      class="inline-rename-input inline-rename-title"
      dir="auto"
      placeholder="Project name"
      :disabled="saving"
      maxlength="120"
      aria-label="Project name"
      @keydown.esc.stop.prevent="cancel"
    />

    <input
      v-if="showReciter"
      v-model="draftReciter"
      type="text"
      class="inline-rename-input inline-rename-reciter"
      dir="auto"
      placeholder="Reciter name"
      :disabled="saving"
      maxlength="120"
      aria-label="Reciter name"
      @keydown.esc.stop.prevent="cancel"
    />

    <p v-if="error" class="inline-rename-error">{{ error }}</p>

    <div class="inline-rename-actions">
      <button
        type="button"
        class="inline-rename-btn inline-rename-cancel"
        :disabled="saving"
        title="Cancel (Esc)"
        aria-label="Cancel rename"
        @click="cancel"
      >
        <X :size="12" />
        <span>Cancel</span>
      </button>

      <button
        type="submit"
        class="inline-rename-btn inline-rename-ok"
        :disabled="saving || draftName.trim().length === 0"
        title="Save changes (Enter)"
      >
        <Loader2 v-if="saving" :size="12" class="spin" />
        <Check v-else :size="12" />
        <span>{{ saving ? 'Saving…' : 'OK' }}</span>
      </button>
    </div>
  </form>
</template>

<script setup lang="ts">
import { nextTick, onMounted, ref, watch } from 'vue';
import { Check, Loader2, X } from 'lucide-vue-next';

const props = defineProps<{
  projectName: string;
  reciterName?: string;
  showReciter: boolean;
  saving: boolean;
  error?: string;
}>();

const emit = defineEmits<{
  save: [payload: { projectName: string; reciterName?: string }];
  cancel: [];
}>();

const nameInputRef = ref<HTMLInputElement | null>(null);
const draftName = ref(props.projectName);
const draftReciter = ref(props.reciterName ?? '');

watch(
  () => [props.projectName, props.reciterName] as const,
  ([nextName, nextReciter]) => {
    draftName.value = nextName;
    draftReciter.value = nextReciter ?? '';
  },
);

onMounted(() => {
  void nextTick(() => {
    const input = nameInputRef.value;
    if (!input) return;
    input.focus();
    input.select();
  });
});

function submit() {
  const trimmedName = draftName.value.trim();
  if (!trimmedName || props.saving) return;
  emit('save', {
    projectName: trimmedName,
    ...(props.showReciter ? { reciterName: draftReciter.value.trim() } : {}),
  });
}

function cancel() {
  if (props.saving) return;
  emit('cancel');
}
</script>

<style scoped>
.inline-rename-form {
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: 100%;
  animation: inlineFadeIn 0.16s cubic-bezier(0.16, 1, 0.3, 1);
}

@keyframes inlineFadeIn {
  from {
    opacity: 0;
    transform: translateY(-2px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.inline-rename-input {
  width: 100%;
  box-sizing: border-box;
  border: 1px solid var(--border-medium);
  border-radius: var(--radius-md);
  background: var(--bg-input);
  color: var(--text-main);
  outline: none;
  transition: border-color 0.15s ease, box-shadow 0.15s ease, background 0.15s ease;
}

.inline-rename-input:focus {
  border-color: var(--accent-primary);
  background: var(--bg-surface-elevated);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent-primary) 22%, transparent);
}

.inline-rename-input:disabled {
  opacity: 0.65;
}

.inline-rename-title {
  padding: 6px 9px;
  font-size: 13.5px;
  font-weight: 600;
  line-height: 1.3;
}

.inline-rename-reciter {
  padding: 5px 9px;
  font-size: 12px;
  color: var(--text-secondary, var(--text-muted));
}

.inline-rename-error {
  margin: 0;
  font-size: 11px;
  line-height: 1.35;
  color: var(--ruby-primary, #ef4444);
}

.inline-rename-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  margin-top: 2px;
}

.inline-rename-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 9px;
  border-radius: var(--radius-pill);
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
  border: 1px solid transparent;
  transition: all 0.14s ease;
}

.inline-rename-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.inline-rename-cancel {
  background: transparent;
  border-color: var(--border-subtle);
  color: var(--text-muted);
}

.inline-rename-cancel:hover:not(:disabled) {
  background: var(--bg-surface-hover);
  border-color: var(--border-medium);
  color: var(--text-main);
}

.inline-rename-ok {
  background: var(--emerald-primary, #10b981);
  color: #ffffff;
  border-color: transparent;
  box-shadow: 0 1px 4px rgba(16, 185, 129, 0.28);
}

.inline-rename-ok:hover:not(:disabled) {
  filter: brightness(1.06);
  transform: translateY(-0.5px);
}
</style>
