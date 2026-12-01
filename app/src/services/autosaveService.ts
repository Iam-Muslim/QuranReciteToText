import { ref } from 'vue';

export type SaveStatus = 'saved' | 'saving' | 'unsaved' | 'error';

export interface AutosaveOptions {
  /** Quiet period after the last edit before saving. */
  debounceMs?: number;
  /** Safety-net save interval while edits stay dirty. 0 disables it. */
  intervalMs?: number;
  saveFn: () => Promise<boolean>;
}

/**
 * Save state machine.
 *
 * - `markDirty()` marks the project unsaved and schedules a debounced save.
 * - A second timer saves at least once every `intervalMs` while still dirty.
 * - `flush()` saves immediately; a flush requested mid-save is queued once.
 * - `markClean()` is the single place that records "saved".
 */
export class AutosaveService {
  public isDirty = ref(false);
  public isSaving = ref(false);
  public lastSavedAt = ref<Date | null>(null);
  public saveStatus = ref<SaveStatus>('saved');

  private readonly debounceMs: number;
  private readonly saveFn: () => Promise<boolean>;

  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private intervalTimer: ReturnType<typeof setInterval> | null = null;
  private pendingFlush = false;
  /** Bumped on every edit so a save can tell whether newer edits landed. */
  private editVersion = 0;
  /** Highest edit version a completed save has already accounted for. */
  private confirmedVersion = -1;

  /** Version to capture together with a save snapshot. */
  public get currentEditVersion(): number {
    return this.editVersion;
  }

  /**
   * Records a completed save. If edits landed while it was writing, the
   * project stays dirty and is saved again instead of being marked clean.
   * Older save completions cannot override a newer one.
   */
  public confirmSaved(version: number): void {
    if (version < this.confirmedVersion) return;
    this.confirmedVersion = version;
    if (this.editVersion !== version) {
      this.isDirty.value = true;
      this.saveStatus.value = 'unsaved';
      this.scheduleDebounced();
      return;
    }
    this.markClean();
  }

  constructor(options: AutosaveOptions) {
    this.debounceMs = options.debounceMs ?? 800;
    this.saveFn = options.saveFn;

    if (typeof window !== 'undefined') this.initLifecycle();
    this.startInterval(options.intervalMs ?? 0);
  }

  private initLifecycle(): void {
    const saveIfDirty = () => {
      if (this.isDirty.value) void this.flush();
    };

    window.addEventListener('beforeunload', event => {
      if (!this.isDirty.value) return;
      void this.flush();
      event.preventDefault();
      event.returnValue = '';
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') saveIfDirty();
    });

    window.addEventListener('pagehide', saveIfDirty);
    window.addEventListener('blur', saveIfDirty);
  }

  private startInterval(intervalMs: number): void {
    if (intervalMs <= 0) return;
    this.intervalTimer = setInterval(() => {
      if (this.isDirty.value && !this.isSaving.value) void this.flush();
    }, intervalMs);
  }

  public markDirty(): void {
    this.editVersion++;
    this.isDirty.value = true;
    this.saveStatus.value = 'unsaved';
    this.scheduleDebounced();
  }

  public markClean(): void {
    this.isDirty.value = false;
    this.lastSavedAt.value = new Date();
    this.saveStatus.value = 'saved';
    this.clearDebounce();
  }

  public scheduleDebounced(): void {
    this.clearDebounce();
    this.debounceTimer = setTimeout(() => void this.flush(), this.debounceMs);
  }

  public clearDebounce(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  public async flush(): Promise<void> {
    this.clearDebounce();

    if (!this.isDirty.value) return;
    if (this.isSaving.value) {
      this.pendingFlush = true;
      return;
    }

    this.isSaving.value = true;
    this.saveStatus.value = 'saving';
    const version = this.editVersion;

    try {
      const saved = await this.saveFn();
      if (!saved) this.saveStatus.value = 'error';
      else this.confirmSaved(version);
    } catch (error) {
      console.error('Autosave failed:', error);
      this.saveStatus.value = 'error';
    } finally {
      this.isSaving.value = false;
      if (this.pendingFlush) {
        this.pendingFlush = false;
        if (this.isDirty.value) void this.flush();
      }
    }
  }

  public destroy(): void {
    this.clearDebounce();
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
  }
}
