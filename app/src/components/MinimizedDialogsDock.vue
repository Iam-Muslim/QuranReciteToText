<template>
  <aside
    v-if="backgroundDialogs.length > 0"
    class="bg-dialogs-dock"
    aria-label="Background tasks"
  >
    <div
      v-for="item in backgroundDialogs"
      :key="item.id"
      class="bg-dock-card"
      :class="[`status-${item.status}`, { 'is-paused': item.paused }]"
      role="status"
      tabindex="0"
      :title="`Click to open ${item.title}`"
      @click="restoreBackgroundDialog(item.id)"
      @keydown.enter.prevent="restoreBackgroundDialog(item.id)"
      @keydown.space.prevent="restoreBackgroundDialog(item.id)"
    >
      <div
        class="bg-dock-ring"
        :class="{ indeterminate: item.status === 'running' && item.percent === null }"
        :style="ringStyle(item)"
      >
        <div class="bg-dock-ring-inner">
          <Check v-if="item.status === 'done'" :size="14" />
          <AlertTriangle v-else-if="item.status === 'error'" :size="14" />
          <Pause v-else-if="item.status === 'running' && item.paused" :size="13" />
          <span v-else-if="item.status === 'running'" class="bg-dock-spinner" />
          <Maximize2 v-else :size="13" />
        </div>
      </div>

      <div class="bg-dock-copy">
        <span class="bg-dock-title">{{ item.title }}</span>
        <span class="bg-dock-sub">{{ item.subtitle }}</span>
      </div>

      <div class="bg-dock-actions" @click.stop>
        <button
          v-if="item.status === 'running' && item.onTogglePause"
          type="button"
          class="bg-dock-icon"
          :title="item.paused ? 'Resume' : 'Pause'"
          :aria-label="item.paused ? 'Resume' : 'Pause'"
          @click="toggleBackgroundDialogPause(item.id)"
        >
          <Play v-if="item.paused" :size="12" />
          <Pause v-else :size="12" />
        </button>

        <button
          v-if="item.status === 'running' && item.canStop && item.onStop"
          type="button"
          class="bg-dock-icon danger"
          title="Stop"
          aria-label="Stop"
          @click="stopBackgroundDialog(item.id)"
        >
          <Square :size="11" />
        </button>

        <button
          type="button"
          class="bg-dock-icon"
          title="Reopen dialog"
          aria-label="Reopen dialog"
          @click="restoreBackgroundDialog(item.id)"
        >
          <Maximize2 :size="13" />
        </button>

        <button
          v-if="item.status !== 'running'"
          type="button"
          class="bg-dock-icon"
          title="Dismiss"
          aria-label="Dismiss"
          @click="dismissBackgroundDialog(item.id)"
        >
          <X :size="13" />
        </button>
      </div>
    </div>
  </aside>
</template>

<script setup lang="ts">
import { AlertTriangle, Check, Maximize2, Pause, Play, Square, X } from 'lucide-vue-next';
import {
  backgroundDialogs,
  dismissBackgroundDialog,
  restoreBackgroundDialog,
  stopBackgroundDialog,
  toggleBackgroundDialogPause,
  type BackgroundDialogEntry,
} from '../services/backgroundDialogs';

function ringStyle(item: BackgroundDialogEntry): Record<string, string> {
  if (item.status === 'done') return { '--dock-progress': '100%' };
  if (item.status === 'error' || item.percent === null) return { '--dock-progress': '0%' };
  const clamped = Math.max(0, Math.min(100, Math.round(item.percent)));
  return { '--dock-progress': `${clamped}%` };
}
</script>

<style scoped>
.bg-dialogs-dock {
  position: fixed;
  left: 18px;
  bottom: 18px;
  z-index: 1200;
  display: flex;
  flex-direction: column-reverse;
  gap: 8px;
  width: min(370px, calc(100vw - 32px));
  pointer-events: none;
}

.bg-dock-card {
  pointer-events: auto;
  display: flex;
  align-items: center;
  gap: 11px;
  padding: 10px 11px 10px 10px;
  border-radius: var(--radius-lg, 14px);
  border: 1px solid var(--border-medium, rgba(255, 255, 255, 0.14));
  background: var(--glass-bg, rgba(16, 18, 26, 0.92));
  backdrop-filter: blur(18px);
  box-shadow: var(--shadow-e4, 0 18px 42px rgba(0, 0, 0, 0.45));
  cursor: pointer;
  animation: dock-slide-in 0.18s ease-out both;
  transition: border-color 0.16s ease, transform 0.16s ease, box-shadow 0.16s ease;
}

.bg-dock-card:hover {
  border-color: var(--accent-border, rgba(129, 140, 248, 0.45));
  transform: translateY(-1px);
}

.bg-dock-card.status-done {
  border-color: rgba(52, 211, 153, 0.34);
}

.bg-dock-card.status-error {
  border-color: rgba(248, 113, 113, 0.4);
}

.bg-dock-card.is-paused {
  border-color: rgba(245, 158, 11, 0.38);
}

.bg-dock-card.is-paused .bg-dock-ring {
  background: conic-gradient(#f59e0b var(--dock-progress, 0%), rgba(255, 255, 255, 0.08) 0);
  animation: none;
}

.bg-dock-card.is-paused .bg-dock-ring-inner {
  color: #fbbf24;
  animation: none;
}

.bg-dock-ring {
  position: relative;
  width: 38px;
  height: 38px;
  flex: none;
  display: grid;
  place-items: center;
  border-radius: 50%;
  background: conic-gradient(
    var(--accent-primary, #6366f1) var(--dock-progress, 0%),
    rgba(255, 255, 255, 0.08) 0
  );
}

.bg-dock-ring.indeterminate {
  background: conic-gradient(
    rgba(99, 102, 241, 0.45) 35%,
    rgba(255, 255, 255, 0.08) 0
  );
  animation: dock-ring-spin 1.4s linear infinite;
}

.bg-dock-ring.indeterminate .bg-dock-ring-inner {
  animation: dock-ring-spin-reverse 1.4s linear infinite;
}

.bg-dock-ring::before {
  content: '';
  position: absolute;
  inset: 3px;
  border-radius: 50%;
  background: #101218;
}

.status-done .bg-dock-ring {
  background: conic-gradient(var(--emerald-primary, #34d399) 100%, rgba(255, 255, 255, 0.08) 0);
}

.status-error .bg-dock-ring {
  background: conic-gradient(#f87171 100%, rgba(255, 255, 255, 0.08) 0);
}

.bg-dock-ring-inner {
  position: relative;
  z-index: 1;
  display: grid;
  place-items: center;
  color: var(--accent-hover, #818cf8);
}

.status-done .bg-dock-ring-inner {
  color: var(--emerald-primary, #34d399);
}

.status-error .bg-dock-ring-inner {
  color: #f87171;
}

.bg-dock-spinner {
  width: 13px;
  height: 13px;
  border-radius: 50%;
  border: 2px solid rgba(99, 102, 241, 0.25);
  border-top-color: var(--accent-hover, #818cf8);
  animation: dock-ring-spin 0.8s linear infinite;
}

.bg-dock-copy {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.bg-dock-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-main, #f1f5f9);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.bg-dock-sub {
  font-family: var(--font-mono, monospace);
  font-size: 10.5px;
  color: var(--text-dim, #94a3b8);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.bg-dock-actions {
  display: flex;
  align-items: center;
  gap: 5px;
  flex: none;
}

.bg-dock-icon {
  width: 28px;
  height: 28px;
  display: grid;
  place-items: center;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.07);
  background: rgba(255, 255, 255, 0.04);
  color: var(--text-muted, #94a3b8);
  cursor: pointer;
  transition: background 0.14s ease, color 0.14s ease, border-color 0.14s ease;
}

.bg-dock-icon:hover {
  background: rgba(255, 255, 255, 0.1);
  color: var(--text-main, #f8fafc);
}

.bg-dock-icon.danger {
  color: #fca5a5;
  border-color: rgba(239, 68, 68, 0.25);
}

.bg-dock-icon.danger:hover {
  background: rgba(239, 68, 68, 0.16);
}

@keyframes dock-slide-in {
  from {
    opacity: 0;
    transform: translateY(10px) scale(0.97);
  }
  to {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
}

@keyframes dock-ring-spin {
  to {
    transform: rotate(360deg);
  }
}

@keyframes dock-ring-spin-reverse {
  to {
    transform: rotate(-360deg);
  }
}

@media (max-width: 640px) {
  .bg-dialogs-dock {
    left: 12px;
    bottom: 12px;
    width: calc(100vw - 24px);
  }
}
</style>
