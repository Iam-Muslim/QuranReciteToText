import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  backgroundDialogs,
  clearBackgroundDialogs,
  dismissBackgroundDialog,
  removeBackgroundDialog,
  restoreBackgroundDialog,
  stopBackgroundDialog,
  toggleBackgroundDialogPause,
  upsertBackgroundDialog,
} from '../backgroundDialogs';

afterEach(() => {
  clearBackgroundDialogs();
});

describe('backgroundDialogs store', () => {
  it('registers, updates in place, and restores minimized dialogs', () => {
    const onRestore = vi.fn();
    upsertBackgroundDialog({
      id: 'export',
      title: 'Uploading to Hugging Face',
      subtitle: '10% · 2.0 MB / 20.0 MB',
      percent: 10,
      status: 'running',
      canStop: true,
      onRestore,
    });

    upsertBackgroundDialog({
      id: 'export',
      title: 'Uploading to Hugging Face',
      subtitle: '65% · 13.0 MB / 20.0 MB',
      percent: 65,
      status: 'running',
      canStop: true,
      onRestore,
    });

    expect(backgroundDialogs.value).toHaveLength(1);
    expect(backgroundDialogs.value[0]?.percent).toBe(65);
    expect(backgroundDialogs.value[0]?.subtitle).toBe('65% · 13.0 MB / 20.0 MB');

    restoreBackgroundDialog('export');
    expect(onRestore).toHaveBeenCalledTimes(1);
  });

  it('tracks multiple simultaneous background dialogs and handles stop/dismiss', () => {
    const onStop = vi.fn();
    const onDismiss = vi.fn();

    upsertBackgroundDialog({
      id: 'alignment',
      title: '002.mp3',
      subtitle: 'Aligning · 40%',
      percent: 40,
      status: 'running',
      canStop: true,
      onRestore: vi.fn(),
      onStop,
    });

    upsertBackgroundDialog({
      id: 'update-setup',
      title: 'Studio setup complete',
      subtitle: 'Quran Recite Studio is ready!',
      percent: 100,
      status: 'done',
      canStop: false,
      onRestore: vi.fn(),
      onDismiss,
    });

    expect(backgroundDialogs.value).toHaveLength(2);

    stopBackgroundDialog('alignment');
    expect(onStop).toHaveBeenCalledTimes(1);

    dismissBackgroundDialog('update-setup');
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(backgroundDialogs.value.map((item) => item.id)).toEqual(['alignment']);

    removeBackgroundDialog('alignment');
    expect(backgroundDialogs.value).toHaveLength(0);
  });

  it('toggles pause/resume for a running dialog', () => {
    const onTogglePause = vi.fn();
    upsertBackgroundDialog({
      id: 'alignment',
      title: '002.mp3',
      subtitle: 'Paused · 40%',
      percent: 40,
      status: 'running',
      paused: true,
      canStop: true,
      onRestore: vi.fn(),
      onStop: vi.fn(),
      onTogglePause,
    });

    toggleBackgroundDialogPause('alignment');
    expect(onTogglePause).toHaveBeenCalledTimes(1);

    // Unknown ids are a safe no-op.
    toggleBackgroundDialogPause('missing');
    expect(onTogglePause).toHaveBeenCalledTimes(1);
  });
});
