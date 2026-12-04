import { readonly, ref } from 'vue';

export type BackgroundDialogStatus = 'idle' | 'running' | 'done' | 'error';

export interface BackgroundDialogEntry {
  id: string;
  title: string;
  subtitle: string;
  percent: number | null;
  status: BackgroundDialogStatus;
  /** True while the task is safely paused but still active. */
  paused?: boolean;
  canStop?: boolean;
  onRestore: () => void;
  onStop?: () => void;
  /** Toggles pause/resume for tasks that support being frozen in place. */
  onTogglePause?: () => void;
  onDismiss?: () => void;
}

const entries = ref<BackgroundDialogEntry[]>([]);

export const backgroundDialogs = readonly(entries);

/**
 * Registers or updates a minimized background dialog notice shown in the bottom-left dock.
 */
export function upsertBackgroundDialog(entry: BackgroundDialogEntry): void {
  const index = entries.value.findIndex((item) => item.id === entry.id);
  if (index === -1) {
    entries.value = [...entries.value, entry];
    return;
  }
  const next = entries.value.slice();
  next[index] = entry;
  entries.value = next;
}

/**
 * Removes a dialog entry from the bottom-left dock without altering its internal state.
 */
export function removeBackgroundDialog(id: string): void {
  const next = entries.value.filter((item) => item.id !== id);
  if (next.length !== entries.value.length) {
    entries.value = next;
  }
}

/**
 * Reopens the minimized dialog associated with the given dock entry.
 */
export function restoreBackgroundDialog(id: string): void {
  const entry = entries.value.find((item) => item.id === id);
  entry?.onRestore();
}

/**
 * Triggers the optional stop/cancel action for a running background dialog.
 */
export function stopBackgroundDialog(id: string): void {
  const entry = entries.value.find((item) => item.id === id);
  entry?.onStop?.();
}

/**
 * Toggles pause/resume for a background task that supports safe in-place pausing.
 */
export function toggleBackgroundDialogPause(id: string): void {
  const entry = entries.value.find((item) => item.id === id);
  entry?.onTogglePause?.();
}

/**
 * Dismisses a non-running notice and runs its optional cleanup hook.
 */
export function dismissBackgroundDialog(id: string): void {
  const entry = entries.value.find((item) => item.id === id);
  entry?.onDismiss?.();
  removeBackgroundDialog(id);
}

export function clearBackgroundDialogs(): void {
  entries.value = [];
}
