import { reactive, computed, ref, toRaw } from 'vue';
import type {
  AlignerProject,
  SurahItem,
  AyahItem,
  AyahSegment,
  TimelineSegmentItem,
  AlignedWord,
  ConfidenceIssue,
  HistoryAction,
  StudioViewMode,
  StudioLoopMode
} from '../types/aligner';

/** Stable, opaque project identity used by Hugging Face sync and manifest entries. */
function generateProjectId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch (error) {
    console.warn('Could not use crypto.randomUUID:', error);
  }
  return `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Storage access can throw (Safari private mode, blocked cookies), so every
 * read is guarded and falls back to the default size.
 */
function readStoredFontSize(): number {
  if (typeof localStorage === 'undefined') return 1.95;
  try {
    return Number(localStorage.getItem('quran_mushaf_font_size')) || 1.95;
  } catch (error) {
    console.warn('Could not read mushaf font size:', error);
    return 1.95;
  }
}

const EMPTY_PROJECT: AlignerProject = {
  project_name: 'مشروع جديد',
  app_version: '2.0.0',
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
  settings: {
    snapping_tolerance_ms: 25,
    auto_save_interval_s: 30,
  },
  surahs: [],
};

import {
  getAudioStreamUrl,
  resolveAudioSourceUrl,
  splitAudioSegments,
  isTauriEnvironment,
  saveProject,
  createProject,
  loadProject,
  deleteProject,
  duplicateProject
} from './api';
import { vaultSave, vaultLoad, vaultDelete, vaultDuplicate, persistProjectAudio, safeProjectFileName, uniqueVaultFileName, vaultList } from './projectVault';
import { auditSurah, hasCanonicalPhonemeMap, loadCanonicalPhonemes } from './auditorEngine';
import { hasTimedLetterTimings } from './arabicText';
import { Quran } from './Quran';
import { AutosaveService, type SaveStatus } from './autosaveService';
import { parseCanonicalSurahs } from './segmentIngest';
import { getSurahTimeBounds, planSharedAudioClips, shiftSurahTimingsForClip } from './surahPlayback';
import type { Ref } from 'vue';

export { getAudioStreamUrl };

class ProjectStore {
  // Main Project Document (Starts empty, 0 demo surahs)
  public project = reactive<AlignerProject>(JSON.parse(JSON.stringify(EMPTY_PROJECT)));

  // Global View Tab ('projects' or 'studio')
  public currentTab = ref<'projects' | 'studio'>('projects');
  private canonicalPhonemesRevision = ref<number>(0);
  private loadingCanonicalPhonemes = false;
  private loadingQuranSurahIds = new Set<number>();
  private auditSuspended = false;
  private lastComputedIssues: ConfidenceIssue[] = [];
  public navigationRevision = ref<number>(0);
  public surahTransitionRevision = ref<number>(0);
  public isWordRangePlaying = ref<boolean>(false);
  private pendingSurahPlayback: {
    surahNumber: number;
    startTime: number;
    autoplay: boolean;
    continuous: boolean;
    revision: number;
  } | null = null;

  public setAuditSuspended(suspended: boolean): void {
    if (this.auditSuspended === suspended) return;
    this.auditSuspended = suspended;
    if (!suspended) {
      this.canonicalPhonemesRevision.value++;
    }
  }

  // Active Navigation & Playback State
  public activeSurahNumber = ref<number | null>(null);
  public activeAyahNumber = ref<number | null>(null);
  public activeWordLocation = ref<string | null>(null);
  public currentTime = ref<number>(0);
  /**
   * Latest playhead time, updated every animation frame without triggering
   * reactivity. DOM-driven letter karaoke reads this to stay at 60 fps while
   * `currentTime` is published at display rate.
   */
  public latestPlaybackTime = 0;
  public currentKaraokeLocation = ref<string | null>(null);
  /**
   * Word under the playhead, cached so the animation loop never filters the
   * whole surah on every frame. Cleared whenever the active surah changes.
   */
  private karaokeWord: AlignedWord | null = null;
  /** Set by the playback transport so UI selections can seek the audio directly. */
  private playbackSeekHandler: ((time: number) => void) | null = null;
  public isPlaying = ref<boolean>(false);
  public playbackRate = ref<number>(1.0);
  public zoomPxPerSec = ref<number>(120);
  public activeAudioUrl = ref<string | null>(null);
  public activeAudioFilePath = ref<string | null>(null);

  /** Imported timings JSON without audio: which surahs still need a recitation file. */
  public audioPrompt = ref<{ label: string; surahNumbers: number[] } | null>(null);
  public volume = ref<number>(1.0);
  public isMuted = ref<boolean>(false);

  // UI & View Mode States
  public viewMode = ref<StudioViewMode>('letter_inspector');
  public loopMode = ref<StudioLoopMode>('none');
  public autoScrollMushaf = ref<boolean>(true);
  public issuesDrawerOpen = ref<boolean>(false);
  public sidebarCollapsed = ref<boolean>(false);
  public isAuditing = ref<boolean>(true);
  public resolvedIssueIds = ref<Set<string>>(new Set());

  // Typography Sizing
  public mushafFontSize = ref<number>(readStoredFontSize());

  public setMushafFontSize(size: number) {
    const clamped = Math.max(1.3, Math.min(3.2, Number(size.toFixed(2))));
    this.mushafFontSize.value = clamped;
    if (typeof localStorage === 'undefined') return;
    try { localStorage.setItem('quran_mushaf_font_size', String(clamped)); } catch (error) { console.warn('Could not save mushaf font size:', error); }
  }

  // Undo / Redo Stack & Auto-Save
  public canUndo = ref(false);
  public canRedo = ref(false);
  private undoStack: HistoryAction[] = [];
  private redoStack: HistoryAction[] = [];
  private readonly maxHistoryDepth = 80;
  private saveChain: Promise<boolean> = Promise.resolve(true);
  /** Incremented whenever the whole document is replaced (load/reset). */
  private documentEpoch = 0;
  public autosave: AutosaveService;
  public isDirty: Ref<boolean>;
  public isSaving: Ref<boolean>;
  public lastSavedAt: Ref<Date | null>;
  public saveStatus: Ref<SaveStatus>;

  constructor() {
    this.autosave = new AutosaveService({
      saveFn: () => this.saveActiveProject(),
      intervalMs: Math.max(0, Number(this.project.settings.auto_save_interval_s) || 30) * 1000,
    });
    this.isDirty = this.autosave.isDirty;
    this.isSaving = this.autosave.isSaving;
    this.lastSavedAt = this.autosave.lastSavedAt;
    this.saveStatus = this.autosave.saveStatus;
  }

  /** Backfills an id on legacy projects; the id never changes afterwards. */
  private ensureProjectId(): string {
    const current = this.project.id;
    if (typeof current === 'string' && current.length > 0) {
      if (this.project.settings && !this.project.settings.cloud_project_id) {
        this.project.settings.cloud_project_id = current;
      }
      return current;
    }
    const id = generateProjectId();
    this.project.id = id;
    if (!this.project.settings) {
      this.project.settings = { snapping_tolerance_ms: 25, auto_save_interval_s: 30 };
    }
    this.project.settings.cloud_project_id = id;
    return id;
  }

  public scheduleAutosave(): void {
    this.autosave.markDirty();
  }

  public clearScheduledAutosave(): void {
    this.autosave.clearDebounce();
  }

  public async flushAutosave(): Promise<void> {
    await this.autosave.flush();
  }

  public saveActiveProject(): Promise<boolean> {
    // Serialized: a save requested while another runs waits for it instead of
    // being dropped, so the last edit set always reaches disk.
    const run = this.saveChain.then(() => this.performSave());
    this.saveChain = run.catch(() => false);
    return run;
  }

  private async performSave(): Promise<boolean> {
    // A project switch can happen while a save is in flight (async dialog,
    // IndexedDB lookup, Rust write). Both the payload and the file name are
    // captured before the first await, and the document epoch is re-checked
    // after each one, so one project can never be written into another's file.
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!this.project?.project_name) return false;
      const epoch = this.documentEpoch;
      const snapshot = this.buildPersistentSnapshot();
      const saveVersion = this.autosave.currentEditVersion;
      this.isSaving.value = true;
      this.saveStatus.value = 'saving';

      try {
        if (isTauriEnvironment()) {
          let fileName = snapshot.file_name || '';
          if (!fileName) {
            // First save of a project that did not come from create_project
            // (imported timings, opened .qproj): let Rust allocate a unique
            // file instead of overwriting a same-named project.
            const created = await createProject(snapshot.project_name, snapshot);
            if (this.documentEpoch !== epoch) continue;
            fileName = created.file;
          } else {
            await saveProject(fileName, snapshot);
            if (this.documentEpoch !== epoch) continue;
          }
          this.project.file_name = fileName;
        } else {
          // Browser vault: same snapshot shape, audio blobs stored beside it
          let fileName = snapshot.file_name || '';
          if (!fileName) {
            fileName = await uniqueVaultFileName(safeProjectFileName(snapshot.project_name), snapshot.created_at);
            if (this.documentEpoch !== epoch) continue;
          }
          await vaultSave(fileName, snapshot);
          if (this.documentEpoch !== epoch) continue;
          await persistProjectAudio(fileName, this.project.surahs || []);
          if (this.documentEpoch !== epoch) continue;
          this.project.file_name = fileName;
        }
        // Version-aware: edits made while this save ran stay dirty instead of
        // being marked saved and silently lost.
        this.autosave.confirmSaved(saveVersion);
        return true;
      } catch (err) {
        console.error('Auto-save failed:', err);
        this.saveStatus.value = 'error';
        return false;
      } finally {
        this.isSaving.value = false;
      }
    }
    return false;
  }

  /**
   * Disk-safe copy of the project: strips session-only blob: audio URLs.
   * Portable audio (embedded payload / data: URL) is kept so opening a shared
   * .qproj on the desktop build never loses its audio on the next autosave.
   * Uses toRaw to prevent recursive Proxy getter evaluation.
   */
  public buildPersistentSnapshot(): AlignerProject {
    const raw = toRaw(this.project);
    const surahs = (raw.surahs || []).map(s => {
      const rawS = toRaw(s);
      const url = typeof rawS.audio_url === 'string' ? rawS.audio_url : '';
      const isSessionBlob = url.startsWith('blob:');
      const isDataUrl = url.startsWith('data:');
      const hasEmbedded = Boolean(rawS.audio_embedded);
      if (!isSessionBlob && !(isDataUrl && hasEmbedded)) return rawS;

      const sCopy = { ...rawS };
      // blob: URLs die with the session. A data: URL is rehydrated from
      // audio_embedded on load, so persisting both would double the file.
      sCopy.audio_url = '';
      return sCopy;
    });

    return {
      ...raw,
      surahs,
      resolved_issue_ids: Array.from(this.resolvedIssueIds.value).filter((id) => typeof id === 'string'),
    };
  }

  // Active Surah getter
  public activeSurah = computed<SurahItem | undefined>(() => {
    return (this.project.surahs || []).find(s => s.surah_number === this.activeSurahNumber.value);
  });

  // Active Ayah getter
  public activeAyah = computed<AyahItem | undefined>(() => {
    if (!this.activeSurah.value || this.activeAyahNumber.value === null) return undefined;
    return (this.activeSurah.value.ayahs || []).find(a => a.ayah === this.activeAyahNumber.value);
  });

  // Flat list of words in active Ayah (or intro)
  public activeAyahWords = computed<AlignedWord[]>(() => {
    if (!this.activeSurah.value) return [];
    if (this.activeAyahNumber.value === null || this.activeAyahNumber.value === 0) {
      if (this.activeSurah.value.intro && this.activeSurah.value.intro.words) {
        return this.activeSurah.value.intro.words;
      }
    }
    const a = this.activeAyah.value;
    if (!a) return [];
    return (a.segments || []).flatMap(s => s.words || []);
  });

  // Flat list of words in active Surah
  public activeWords = computed<AlignedWord[]>(() => {
    if (!this.activeSurah.value) return [];
    const list: AlignedWord[] = [];
    if (this.activeSurah.value.intro && this.activeSurah.value.intro.words) {
      list.push(...this.activeSurah.value.intro.words);
    }
    for (const a of (this.activeSurah.value.ayahs || [])) {
      for (const seg of (a.segments || [])) {
        list.push(...(seg.words || []));
      }
    }
    return list;
  });

  /**
   * Whether any word in the active surah carries per-letter Uthmani timings.
   * Cheap early-exit scan, cached until the project or active surah changes.
   */
  public activeSurahHasLetterTimings = computed<boolean>(() => {
    const surah = this.activeSurah.value;
    if (!surah) return false;
    if ((surah.intro?.words || []).some(word => hasTimedLetterTimings(word.letters))) return true;
    for (const ayah of surah.ayahs || []) {
      for (const segment of ayah.segments || []) {
        if ((segment.words || []).some(word => hasTimedLetterTimings(word.letters))) return true;
      }
    }
    return false;
  });

  // Structured list of Timeline Segments in active Surah (matching QuranCaption segment/repetition model)
  public activeSegments = computed<TimelineSegmentItem[]>(() => {
    const surah = this.activeSurah.value;
    if (!surah) return [];

    const list: TimelineSegmentItem[] = [];

    // Intro (Isti'adha / Basmalah)
    if (surah.intro && surah.intro.words && surah.intro.words.length > 0) {
      const introWords = surah.intro.words;
      const start = surah.intro.start || introWords[0].start;
      const end = surah.intro.end || introWords[introWords.length - 1].end;
      list.push({
        id: `seg_intro_${surah.surah_number}`,
        surahNumber: surah.surah_number,
        ayahNumber: 0,
        segmentIndex: 0,
        type: 'intro',
        label: 'الاستعاذة والبسملة',
        start,
        end,
        duration: Math.max(0.1, end - start),
        isRepetition: false,
        transcribedText: surah.intro.text,
        connectedUthmaniText: introWords.map(w => w.word).join(' ') || surah.intro.text || '',
        words: introWords,
        hasIssues: false,
      });
    }

    // Ayahs & their individual segments (breath groups / repeated takes)
    const surahIssues = this.issues.value.filter(i => !i.resolved);

    for (const a of (surah.ayahs || [])) {
      const segs = a.segments || [];
      const hasMultipleSegs = segs.length > 1;

      for (let sIdx = 0; sIdx < segs.length; sIdx++) {
        const seg = segs[sIdx];
        const segWords = seg.words || [];
        let start = seg.start;
        let end = seg.end;
        if ((start === 0 && end === 0) || end <= start) {
          if (segWords.length > 0) {
            start = segWords[0].start;
            end = segWords[segWords.length - 1].end;
          }
        }

        const isRepetition = !!seg.is_repetition;
        const label = hasMultipleSegs ? `آية ${a.ayah} (${seg.segment || (sIdx + 1)})` : `آية ${a.ayah}`;

        // Cross-match unresolved auditor issues to this segment
        const segWordLocations = new Set(segWords.map(w => w.location).filter(Boolean));
        const matchingIssues = surahIssues.filter(iss => {
          if (iss.location && segWordLocations.has(iss.location)) return true;
          if (iss.ayah_number === a.ayah) {
            if (iss.timestamp >= start - 0.25 && iss.timestamp <= end + 0.25) return true;
            if (iss.type === 'missing_word') return true;
          }
          return false;
        });

        const hasIssues = matchingIssues.length > 0;
        const issueCount = matchingIssues.length;
        const hasCritical = matchingIssues.some(i => i.severity === 'critical');
        const issueSeverity: 'critical' | 'warning' | 'info' = hasCritical ? 'critical' : (hasIssues ? 'warning' : 'info');

        let issueBadgeLabel = '';
        if (matchingIssues.length > 0) {
          const first = matchingIssues[0];
          switch (first.type) {
            case 'missing_word': issueBadgeLabel = 'كلمة ناقصة'; break;
            case 'phoneme_mismatch': issueBadgeLabel = 'مخالفة فونيمات'; break;
            case 'phoneme_gap': issueBadgeLabel = 'فجوة فونيمات'; break;
            case 'extra_segment': issueBadgeLabel = 'جزء زائد'; break;
          }
          if (matchingIssues.length > 1) {
            issueBadgeLabel += ` (+${matchingIssues.length - 1})`;
          }
        }

        const issueTooltip = matchingIssues.length > 0
          ? matchingIssues.map(i => `• ${i.message}`).join('\n')
          : undefined;

        list.push({
          id: `seg_${surah.surah_number}_${a.ayah}_${seg.segment || sIdx}`,
          surahNumber: surah.surah_number,
          ayahNumber: a.ayah,
          segmentIndex: seg.segment || sIdx,
          type: 'segment',
          label,
          start,
          end,
          duration: Math.max(0.1, end - start),
          isRepetition,
          transcribedText: seg.transcribed_text,
          connectedUthmaniText: segWords.map(w => w.word).join(' '),
          words: segWords,
          hasIssues,
          issueSeverity,
          issueBadgeLabel,
          issueTooltip,
          issueCount,
        });
      }
    }

    return list;
  });

  public findSegmentForWord(target: AlignedWord | string): TimelineSegmentItem | undefined {
    if (typeof target === 'string') {
      return this.activeSegments.value.find(seg => seg.words.some(w => w.location === target));
    }
    return this.activeSegments.value.find(seg => seg.words.some(w => w === target));
  }

  // Active Word based on current audio time (Optimized to avoid re-evaluating 60 times/sec)
  public currentWordAtPlayhead = computed<AlignedWord | undefined>(() => {
    if (!this.currentKaraokeLocation.value) return undefined;
    // The frame loop keeps this object in sync with the location.
    if (this.karaokeWord && this.karaokeWord.location === this.currentKaraokeLocation.value) {
      return this.karaokeWord;
    }
    return this.findWordByLocation(this.currentKaraokeLocation.value);
  });

  // High performance playback updater. The karaoke highlight only moves when the
  // playhead crosses a word; the reactive clock is published at display rate so
  // progress listeners never force a full re-render on every animation frame.
  public updateCurrentTime(t: number, force: boolean = false) {
    this.latestPlaybackTime = t;
    // Fast path: still inside the cached word (no array scan).
    const cached = this.karaokeWord;
    if (cached && t >= cached.start && t <= cached.end) {
      this.publishCurrentTime(t, force);
      return;
    }

    // Slow path: runs once per word, not once per frame.
    const words = this.activeWords.value;
    let found: AlignedWord | null = null;
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      if (t >= w.start && t <= w.end) {
        found = w;
        break;
      }
    }
    this.karaokeWord = found;
    const foundLoc: string | null = found ? found.location : null;

    // A manually clicked word is a seek target, not a second permanent
    // highlight: once the playhead has moved on, the click selection is stale
    // and must not stay lit next to the word actually being played — except
    // while looping or replaying the selected word.
    if (
      this.isPlaying.value &&
      !this.isWordRangePlaying.value &&
      this.loopMode.value !== 'word' &&
      this.activeWordLocation.value !== null &&
      this.activeWordLocation.value !== foundLoc
    ) {
      this.activeWordLocation.value = null;
    }

    if (this.currentKaraokeLocation.value !== foundLoc) {
      this.currentKaraokeLocation.value = foundLoc;
      if (foundLoc) {
        const [, aStr] = foundLoc.split(':');
        if (aStr) {
          const aNum = parseInt(aStr);
          if (!isNaN(aNum) && aNum !== this.activeAyahNumber.value) {
            this.activeAyahNumber.value = aNum;
          }
        }
      }
    }

    this.publishCurrentTime(t, force);
  }

  /** Publish the reactive clock at ~10 Hz; the playhead itself is DOM-driven. */
  private publishCurrentTime(t: number, force: boolean) {
    if (force || Math.abs(t - this.currentTime.value) >= 0.1) {
      this.currentTime.value = t;
    }
  }

  /** Registered by the playback transport so any UI surface can seek audio. */
  public setPlaybackSeekHandler(handler: ((time: number) => void) | null) {
    this.playbackSeekHandler = handler;
  }

  /** Seek from selection UI without relying on a reactive-time watcher. */
  public requestSeek(time: number) {
    if (!Number.isFinite(time)) return;
    const target = Math.max(0, time);
    if (this.playbackSeekHandler) {
      this.playbackSeekHandler(target);
      return;
    }
    this.currentTime.value = target;
    this.updateCurrentTime(target, true);
  }

  /** Forget the cached playhead word when the visible document changes. */
  private resetKaraokeCursor() {
    this.karaokeWord = null;
    this.currentKaraokeLocation.value = null;
  }

  // Surah Health Stats
  public surahStats = computed(() => {
    const words = this.activeWords.value;
    const allIssues = this.issues.value;
    const unresolvedIssues = allIssues.filter(i => !i.resolved);
    const criticalCount = unresolvedIssues.filter(i => i.severity === 'critical').length;
    const warningCount = unresolvedIssues.filter(i => i.severity === 'warning').length;

    if (words.length === 0) {
      return {
        totalWords: 0,
        avgConfidence: 100,
        cleanWords: 0,
        warningWords: 0,
        criticalWords: 0,
        totalIssues: 0,
        unresolvedIssues: 0,
        resolvedIssues: 0,
      };
    }

    const cleanWords = Math.max(0, words.length - unresolvedIssues.length);
    const cleanPercent = Math.round((cleanWords / words.length) * 100);

    return {
      totalWords: words.length,
      avgConfidence: cleanPercent,
      cleanWords,
      warningWords: warningCount,
      criticalWords: criticalCount,
      totalIssues: allIssues.length,
      unresolvedIssues: unresolvedIssues.length,
      resolvedIssues: allIssues.length - unresolvedIssues.length,
    };
  });

  private ensureCanonicalPhonemesLoaded(surah: SurahItem): void {
    if (hasCanonicalPhonemeMap() || this.loadingCanonicalPhonemes) return;
    const needsFallback = (surah.ayahs || []).some(a =>
      (a.segments || []).some(seg =>
        (seg.words || []).some(w => !w.ref || !w.ref.trim()),
      ),
    );
    if (!needsFallback) return;
    this.loadingCanonicalPhonemes = true;
    loadCanonicalPhonemes()
      .then((loaded) => {
        if (loaded) {
          this.canonicalPhonemesRevision.value++;
        }
      })
      .finally(() => {
        this.loadingCanonicalPhonemes = false;
      });
  }

  private ensureQuranSurahLoaded(surahNumber: number): void {
    if (!Number.isInteger(surahNumber) || surahNumber < 1 || surahNumber > 114) return;
    const cached = Quran.surahs.find(s => s.id === surahNumber);
    if (cached && cached.verses.length > 0) return;
    if (this.loadingQuranSurahIds.has(surahNumber) || typeof fetch !== 'function') return;
    this.loadingQuranSurahIds.add(surahNumber);
    Quran.getSurah(surahNumber)
      .then((loaded) => {
        if (loaded.verses.length > 0) {
          this.canonicalPhonemesRevision.value++;
        }
      })
      .catch(() => { })
      .finally(() => {
        this.loadingQuranSurahIds.delete(surahNumber);
      });
  }

  // Automated Confidence Auditor Issues (Pure-TS Engine)
  public issues = computed<ConfidenceIssue[]>(() => {
    void this.canonicalPhonemesRevision.value;
    if (this.auditSuspended) return this.lastComputedIssues;
    const surah = this.activeSurah.value;
    if (!surah || !surah.ayahs || surah.ayahs.length === 0) {
      this.lastComputedIssues = [];
      return [];
    }
    this.ensureCanonicalPhonemesLoaded(surah);
    this.ensureQuranSurahLoaded(surah.surah_number);
    const result = auditSurah(surah, this.resolvedIssueIds.value);
    this.lastComputedIssues = result;
    return result;
  });

  // Manual Verification & Auditor Actions
  public toggleIssueVerified(issueId: string) {
    const nextSet = new Set(this.resolvedIssueIds.value);
    const isNowResolved = !nextSet.has(issueId);
    if (isNowResolved) {
      nextSet.add(issueId);
    } else {
      nextSet.delete(issueId);
    }
    this.resolvedIssueIds.value = nextSet;
    this.project.resolved_issue_ids = Array.from(nextSet);

    // Persist on word object so verification survives in project JSON
    const issue = this.issues.value.find(i => i.id === issueId);
    if (issue) {
      const word = this.findWordByLocation(issue.location, issue.timestamp);
      if (word) {
        word.is_verified = isNowResolved;
      }
    }
    this.autosave.markDirty();
  }

  public markIssueResolved(issueId: string, resolved: boolean = true) {
    const nextSet = new Set(this.resolvedIssueIds.value);
    if (resolved) {
      nextSet.add(issueId);
    } else {
      nextSet.delete(issueId);
    }
    this.resolvedIssueIds.value = nextSet;
    this.project.resolved_issue_ids = Array.from(nextSet);

    const issue = this.issues.value.find(i => i.id === issueId);
    if (issue) {
      const word = this.findWordByLocation(issue.location, issue.timestamp);
      if (word) {
        word.is_verified = resolved;
      }
    }
    this.autosave.markDirty();
  }

  // Update State & History
  private recordHistory(action: HistoryAction) {
    this.undoStack.push(action);
    if (this.undoStack.length > this.maxHistoryDepth) this.undoStack.shift();
    this.redoStack = [];
    this.updateHistoryFlags();
    this.autosave.markDirty();
  }

  public undo() {
    const action = this.undoStack.pop();
    if (!action) return;
    try {
      action.undo();
    } catch (error) {
      console.error('Failed to undo action:', error);
      this.undoStack.push(action);
      this.updateHistoryFlags();
      return;
    }
    this.redoStack.push(action);
    this.updateHistoryFlags();
    this.autosave.markDirty();
  }

  public redo() {
    const action = this.redoStack.pop();
    if (!action) return;
    try {
      action.redo();
    } catch (error) {
      console.error('Failed to redo action:', error);
      this.redoStack.push(action);
      this.updateHistoryFlags();
      return;
    }
    this.undoStack.push(action);
    this.updateHistoryFlags();
    this.autosave.markDirty();
  }

  private clearHistory() {
    this.undoStack = [];
    this.redoStack = [];
    this.updateHistoryFlags();
  }

  private updateHistoryFlags() {
    this.canUndo.value = this.undoStack.length > 0;
    this.canRedo.value = this.redoStack.length > 0;
  }

  public consumePendingSurahPlayback(surahNumber?: number) {
    const pending = this.pendingSurahPlayback;
    if (!pending) return null;
    if (surahNumber !== undefined && pending.surahNumber !== surahNumber) return null;
    this.pendingSurahPlayback = null;
    return pending;
  }

  // Navigation
  public selectSurah(surahNum: number, options?: { autoplay?: boolean; continuous?: boolean }) {
    const autoplay = options?.autoplay === true;
    const continuous = autoplay && options?.continuous === true;
    // Switching recitations manually must never carry over playback from the previous one.
    if (!autoplay) {
      this.isPlaying.value = false;
    }
    this.activeSurahNumber.value = surahNum;
    this.resetKaraokeCursor();
    this.activeWordLocation.value = null;

    const s = this.project.surahs.find(item => item.surah_number === surahNum);
    const nextRevision = this.surahTransitionRevision.value + 1;

    if (s) {
      const effectiveAudioUrl = resolveAudioSourceUrl(s);
      if (effectiveAudioUrl) s.audio_url = effectiveAudioUrl;
      // Always reset: a surah without audio must not inherit the previous one.
      this.activeAudioUrl.value = effectiveAudioUrl || null;
      this.activeAudioFilePath.value = s.audio_file || null;

      const bounds = getSurahTimeBounds(s);
      if (bounds) {
        this.activeAyahNumber.value = bounds.initialAyahNumber;
        this.pendingSurahPlayback = {
          surahNumber: surahNum,
          startTime: bounds.start,
          autoplay,
          continuous,
          revision: nextRevision,
        };
        if (!continuous) {
          this.updateCurrentTime(bounds.start, true);
        }
      } else {
        this.activeAyahNumber.value = null;
        this.pendingSurahPlayback = {
          surahNumber: surahNum,
          startTime: 0,
          autoplay,
          continuous,
          revision: nextRevision,
        };
        if (!continuous) {
          this.updateCurrentTime(0, true);
        }
        if (this.project.settings?.cloud_origin) {
          this.fetchCloudSurahTimingsOnDemand(s);
        }
      }
    } else {
      this.activeAyahNumber.value = null;
      this.pendingSurahPlayback = null;
      this.updateCurrentTime(0, true);
    }

    this.surahTransitionRevision.value = nextRevision;
  }

  public async fetchCloudSurahTimingsOnDemand(s: SurahItem) {
    try {
      const repo = this.project.settings?.cloud_repo || '';
      const folder = this.project.settings?.cloud_folder || '';
      if (!repo || !folder) return;

      const padded = String(s.surah_number).padStart(3, '0');
      const token = localStorage.getItem('quran_hf_access_token') || '';
      const headers: Record<string, string> = {};
      if (token) headers['Authorization'] = `Bearer ${token}`;

      const encodedFolder = folder
        .replace(/^\/+|\/+$/g, '')
        .split('/')
        .filter(segment => segment.length > 0)
        .map(segment => encodeURIComponent(segment))
        .join('/');
      const baseUrl = `https://huggingface.co/datasets/${repo}/resolve/main/${encodedFolder}`;
      let res = await fetch(`${baseUrl}/json/${padded}.json`, { headers });
      if (!res.ok) res = await fetch(`${baseUrl}/json/${s.surah_number}.json`, { headers });
      if (res.ok) {
        const raw = await res.json();
        const { normalizeRawAyahsToStudio } = await import('./cloudDataset');
        const rawAyahsSource = Array.isArray(raw) ? raw : (raw.ayahs || raw.surahs?.[0]?.ayahs || []);
        s.ayahs = normalizeRawAyahsToStudio(rawAyahsSource, s.surah_number);
        if (Array.isArray(raw.peaks)) s.peaks = raw.peaks;
        if (raw.duration || raw.duration_seconds) {
          s.audio_duration_seconds = Number(raw.duration || raw.duration_seconds);
        }
        if (raw.status) s.status = raw.status;

        if (this.activeSurahNumber.value === s.surah_number && s.ayahs.length > 0) {
          const arrivedBounds = getSurahTimeBounds(s);
          this.activeAyahNumber.value = arrivedBounds ? arrivedBounds.initialAyahNumber : s.ayahs[0].ayah;
          this.requestSeek(arrivedBounds ? arrivedBounds.start : s.ayahs[0].start);
          this.navigationRevision.value++;
        }
        this.autosave.markDirty();
      }
    } catch (err) {
      console.warn('Failed to load cloud surah on demand:', err);
    }
  }

  /**
   * Waveform peaks are what let the studio draw a recitation instantly and
   * stream its audio. Capture them once the audio has been decoded so they
   * travel with the project, its JSON export and any Hugging Face upload.
   */
  public recordAudioPeaks(peaks: number[], durationSeconds?: number): void {
    const surah = this.activeSurah.value;
    if (surah) this.applySurahPeaks(surah, peaks, durationSeconds);
  }

  public recordPeaksForAudioUrl(audioUrl: string, peaks: number[], durationSeconds?: number): void {
    const surah = this.project.surahs.find(item => {
      try {
        return resolveAudioSourceUrl(item) === audioUrl;
      } catch {
        return false;
      }
    });
    if (surah) this.applySurahPeaks(surah, peaks, durationSeconds);
  }

  private applySurahPeaks(surah: SurahItem, peaks: number[], durationSeconds?: number): void {
    if (peaks.length === 0) return;
    // Keep existing peaks only when they are at least as detailed; older projects
    // stored a coarse waveform that rendered as blocks.
    const existing = surah.peaks?.length ?? 0;
    if (existing >= Math.floor(peaks.length * 0.8)) return;
    surah.peaks = peaks;
    if (durationSeconds !== undefined && Number.isFinite(durationSeconds) && durationSeconds > 0) {
      surah.audio_duration_seconds = Number(durationSeconds.toFixed(3));
    }
    this.autosave.markDirty();
  }

  public selectAyah(ayahNum: number) {
    this.activeAyahNumber.value = ayahNum;
    const a = this.activeAyah.value;
    if (a) {
      this.navigationRevision.value++;
      this.requestSeek(a.start);
    }
  }

  public selectWord(location: string, seekAudio: boolean = true, targetTimestamp?: number) {
    this.activeWordLocation.value = location;
    const [, aStr] = location.split(':');
    if (aStr) {
      const parsedAyah = parseInt(aStr, 10);
      if (!Number.isNaN(parsedAyah)) {
        this.activeAyahNumber.value = parsedAyah;
      }
    }
    const word = this.findWordByLocation(location, targetTimestamp);
    const seekTarget = word
      ? (targetTimestamp !== undefined ? targetTimestamp : word.start)
      : targetTimestamp;
    if (seekAudio && seekTarget !== undefined && Number.isFinite(seekTarget)) {
      this.navigationRevision.value++;
      this.requestSeek(seekTarget);
    }
  }

  public findWordByLocation(location: string, nearTime?: number): AlignedWord | undefined {
    const matches = this.activeWords.value.filter(w => w.location === location);
    if (matches.length === 0) return undefined;
    if (nearTime === undefined || matches.length === 1) return matches[0];

    let closest = matches[0];
    let minDiff = Math.abs(matches[0].start - nearTime);
    for (let i = 1; i < matches.length; i++) {
      const diff = Math.abs(matches[i].start - nearTime);
      if (diff < minDiff) {
        minDiff = diff;
        closest = matches[i];
      }
    }
    return closest;
  }

  public setLoadedAudio(filePath: string, url: string, duration?: number) {
    this.activeAudioFilePath.value = filePath;
    this.activeAudioUrl.value = url;
    if (this.activeSurah.value) {
      this.activeSurah.value.audio_file = filePath;
      this.activeSurah.value.audio_url = url;
      if (duration && duration > 0) {
        this.activeSurah.value.audio_duration_seconds = duration;
      }
      this.autosave.markDirty();
    }
  }


  /**
   * Importing a timings JSON alone leaves its surah silent. The studio asks for
   * the recitation audio immediately instead of waiting for the user to find
   * the timeline dropzone; only surahs without a usable source are listed.
   */
  public promptForMissingAudio(label: string, surahNumbers: number[]): void {
    const missing = surahNumbers.filter(num => {
      const surah = this.project.surahs.find(s => s.surah_number === num);
      if (!surah) return false;
      return !resolveAudioSourceUrl(surah);
    });
    this.audioPrompt.value = missing.length > 0 ? { label, surahNumbers: missing } : null;
  }

  public dismissAudioPrompt(): void {
    this.audioPrompt.value = null;
  }

  /**
   * Attaches a chosen recitation file to one surah. `path` is the on-disk
   * source (desktop), `url` the playable source (asset:, blob: or data:).
   * The normal save mirrors the playable source into the browser vault.
   */
  public async attachAudioToSurah(
    surahNumber: number,
    audio: { path?: string; url: string; durationSeconds?: number },
  ): Promise<boolean> {
    const surah = this.project.surahs.find(s => s.surah_number === surahNumber);
    if (!surah || !audio.url) return false;
    surah.audio_url = audio.url;
    if (audio.path) surah.audio_file = audio.path;
    if (typeof audio.durationSeconds === 'number' && Number.isFinite(audio.durationSeconds) && audio.durationSeconds > 0) {
      surah.audio_duration_seconds = audio.durationSeconds;
    }
    if (this.activeSurahNumber.value === surahNumber) {
      this.activeAudioUrl.value = audio.url;
      this.activeAudioFilePath.value = surah.audio_file ?? null;
    }
    const prompt = this.audioPrompt.value;
    if (prompt) {
      const remaining = prompt.surahNumbers.filter(num => num !== surahNumber);
      this.audioPrompt.value = remaining.length > 0 ? { ...prompt, surahNumbers: remaining } : null;
    }
    this.autosave.markDirty();
    await this.saveActiveProject().catch(() => false);
    return true;
  }

  public jumpToPrevAyah() {
    if (!this.activeSurah.value || this.activeAyahNumber.value === null) return;
    const curAyah = this.activeAyahNumber.value;
    const ayahs = this.activeSurah.value.ayahs;
    const idx = ayahs.findIndex(a => a.ayah === curAyah);
    if (idx > 0) {
      this.selectAyah(ayahs[idx - 1].ayah);
    }
  }

  public jumpToNextAyah() {
    if (!this.activeSurah.value || this.activeAyahNumber.value === null) return;
    const curAyah = this.activeAyahNumber.value;
    const ayahs = this.activeSurah.value.ayahs;
    const idx = ayahs.findIndex(a => a.ayah === curAyah);
    if (idx !== -1 && idx < ayahs.length - 1) {
      this.selectAyah(ayahs[idx + 1].ayah);
    }
  }

  public jumpToNextIssue() {
    const allList = this.issues.value;
    if (allList.length === 0) return;
    const pending = allList.filter(i => !i.resolved);
    const targetList = pending.length > 0 ? pending : allList;
    const curLoc = this.activeWordLocation.value;
    const curTime = this.currentTime.value;

    let idx = -1;
    if (curLoc) {
      idx = targetList.findIndex(i => i.location === curLoc && Math.abs(i.timestamp - curTime) < 1.0);
      if (idx === -1) {
        idx = targetList.findIndex(i => i.location === curLoc);
      }
    }

    const nextIssue = (idx === -1 || idx === targetList.length - 1) ? targetList[0] : targetList[idx + 1];
    this.selectWord(nextIssue.location, true, nextIssue.timestamp);
  }

  // History Commit on MouseUp for Shared Dividers (Prevents flood during mousemove)
  public recordDividerHistory(
    leftWord: AlignedWord,
    rightWord: AlignedWord,
    oldLeftEnd: number,
    oldRightStart: number,
    newTime: number
  ) {
    const apply = (timeVal: number) => {
      leftWord.end = timeVal;
      rightWord.start = timeVal;
      leftWord.is_edited = true;
      rightWord.is_edited = true;
      this.updateAyahBounds(leftWord.location);
      this.updateAyahBounds(rightWord.location);
    };

    this.recordHistory({
      description: `Adjusted divider between "${leftWord.word}" and "${rightWord.word}" to ${newTime.toFixed(2)}s`,
      timestamp: Date.now(),
      undo: () => {
        leftWord.end = oldLeftEnd;
        rightWord.start = oldRightStart;
        this.updateAyahBounds(leftWord.location);
        this.updateAyahBounds(rightWord.location);
      },
      redo: () => apply(newTime),
    });
  }

  // History Commit on MouseUp for Word Outer Boundaries (Prevents flood during mousemove)
  public recordWordBoundaryHistory(
    word: AlignedWord,
    edge: 'start' | 'end',
    oldTime: number,
    newTime: number
  ) {
    const apply = (timeVal: number) => {
      if (edge === 'start') {
        word.start = timeVal;
      } else {
        word.end = timeVal;
      }
      word.is_edited = true;
      this.updateAyahBounds(word.location);
    };

    this.recordHistory({
      description: `Adjusted ${edge} boundary of "${word.word}" to ${newTime.toFixed(2)}s`,
      timestamp: Date.now(),
      undo: () => apply(oldTime),
      redo: () => apply(newTime),
    });
  }

  // Core Word Timing Adjustments (with Undo/Redo)
  public updateWordBoundary(target: AlignedWord | string, newStart: number, newEnd: number) {
    const word = typeof target === 'string' ? this.findWordByLocation(target) : target;
    if (!word) return;

    const oldStart = word.start;
    const oldEnd = word.end;
    const oldEdited = word.is_edited;

    const validStart = Math.max(0, Number(newStart.toFixed(2)));
    const validEnd = Math.max(validStart + 0.04, Number(newEnd.toFixed(2)));

    const apply = (s: number, e: number, ed: boolean) => {
      word.start = s;
      word.end = e;
      word.is_edited = ed;
      this.updateAyahBounds(word.location);
    };

    apply(validStart, validEnd, true);

    this.recordHistory({
      description: `Adjusted boundary of "${word.word}" to [${validStart}s - ${validEnd}s]`,
      timestamp: Date.now(),
      undo: () => apply(oldStart, oldEnd, !!oldEdited),
      redo: () => apply(validStart, validEnd, true),
    });
  }

  // Adjust Start Boundary of Word (Segment-aware: boundary words NEVER merge across segments!)
  public updateWordStart(target: AlignedWord | string, newStart: number) {
    const word = typeof target === 'string' ? this.findWordByLocation(target) : target;
    if (!word) return;

    const oldStart = word.start;
    const seg = this.findSegmentForWord(word);
    if (!seg) return;

    const sWords = seg.words;
    const wIdx = sWords.findIndex(w => w === word);
    if (wIdx === -1) return;

    // FIRST word of segment: Adjust start directly into preceding silence (NEVER merge with previous segment!)
    if (wIdx === 0) {
      let prevLimit = 0;
      for (const s of this.activeSegments.value) {
        if (s.id !== seg.id && s.end < oldStart) {
          if (s.end > prevLimit) prevLimit = s.end;
        }
      }
      const minTime = prevLimit;
      const maxTime = word.end - 0.02; // minimum duration 20ms
      const clampedStart = Math.max(minTime, Math.min(maxTime, Number(newStart.toFixed(3))));

      const apply = (s: number) => {
        word.start = s;
        word.is_edited = true;
        this.updateAyahBounds(word.location);
      };

      apply(clampedStart);

      this.recordHistory({
        description: `Adjusted segment start boundary of "${word.word}" to ${clampedStart}s`,
        timestamp: Date.now(),
        undo: () => apply(oldStart),
        redo: () => apply(clampedStart),
      });
      return;
    }

    // INTERMEDIATE word within the SAME segment:
    // Adjust start independently up to preceding word's end (zero gap-snapping, authentic aligner data)
    const minTime = sWords[wIdx - 1].end;
    const maxTime = word.end - 0.02;
    const clampedStart = Math.max(minTime, Math.min(maxTime, Number(newStart.toFixed(3))));

    const apply = (s: number) => {
      word.start = s;
      word.is_edited = true;
      this.updateAyahBounds(word.location);
    };

    apply(clampedStart);

    this.recordHistory({
      description: `Adjusted start boundary of "${word.word}" to ${clampedStart}s`,
      timestamp: Date.now(),
      undo: () => apply(oldStart),
      redo: () => apply(clampedStart),
    });
  }

  // Adjust End Boundary of Word (Segment-aware: boundary words NEVER merge across segments!)
  public updateWordEnd(target: AlignedWord | string, newEnd: number) {
    const word = typeof target === 'string' ? this.findWordByLocation(target) : target;
    if (!word) return;

    const oldEnd = word.end;
    const seg = this.findSegmentForWord(word);
    if (!seg) return;

    const sWords = seg.words;
    const wIdx = sWords.findIndex(w => w === word);
    if (wIdx === -1) return;

    // LAST word of segment: Adjust end directly into following silence (NEVER merge with next segment!)
    if (wIdx === sWords.length - 1) {
      let nextLimit = this.activeSurah.value?.audio_duration_seconds || 999999;
      for (const s of this.activeSegments.value) {
        if (s.id !== seg.id && s.start > oldEnd) {
          if (s.start < nextLimit) nextLimit = s.start;
        }
      }

      const minTime = word.start + 0.02; // minimum duration 20ms
      const maxTime = nextLimit;
      const clampedEnd = Math.max(minTime, Math.min(maxTime, Number(newEnd.toFixed(3))));

      const apply = (e: number) => {
        word.end = e;
        word.is_edited = true;
        this.updateAyahBounds(word.location);
      };

      apply(clampedEnd);

      this.recordHistory({
        description: `Adjusted segment end boundary of "${word.word}" to ${clampedEnd}s`,
        timestamp: Date.now(),
        undo: () => apply(oldEnd),
        redo: () => apply(clampedEnd),
      });
      return;
    }

    // INTERMEDIATE word within the SAME segment:
    // Adjust end independently down to next word's start (zero gap-snapping, authentic aligner data)
    const minTime = word.start + 0.02;
    const maxTime = sWords[wIdx + 1].start;
    const clampedEnd = Math.max(minTime, Math.min(maxTime, Number(newEnd.toFixed(3))));

    const apply = (e: number) => {
      word.end = e;
      word.is_edited = true;
      this.updateAyahBounds(word.location);
    };

    apply(clampedEnd);

    this.recordHistory({
      description: `Adjusted end boundary of "${word.word}" to ${clampedEnd}s`,
      timestamp: Date.now(),
      undo: () => apply(oldEnd),
      redo: () => apply(clampedEnd),
    });
  }

  // Segment Split (QuranCaption Pattern)
  public splitSegmentAtWord(location: string) {
    if (!this.activeSurah.value) return;
    for (const ayah of this.activeSurah.value.ayahs) {
      for (let sIdx = 0; sIdx < ayah.segments.length; sIdx++) {
        const seg = ayah.segments[sIdx];
        const wIdx = seg.words.findIndex(w => w.location === location);
        if (wIdx > 0) {
          const leftWords = seg.words.slice(0, wIdx);
          const rightWords = seg.words.slice(wIdx);

          const newSeg: AyahSegment = {
            segment: ayah.segments.length + 1,
            start: rightWords[0].start,
            end: rightWords[rightWords.length - 1].end,
            words: rightWords,
            transcribed_text: rightWords.map(w => w.word).join(' '),
          };

          // apply/revert are self-contained: redo never records a new action,
          // so the redo stack is preserved.
          const apply = () => {
            seg.words = leftWords;
            seg.end = leftWords[leftWords.length - 1].end;
            seg.transcribed_text = leftWords.map(w => w.word).join(' ');
            if (!ayah.segments.includes(newSeg)) ayah.segments.splice(sIdx + 1, 0, newSeg);
            this.updateAyahBounds(location);
          };
          const revert = () => {
            seg.words = [...leftWords, ...rightWords];
            seg.end = rightWords[rightWords.length - 1].end;
            seg.transcribed_text = [...leftWords, ...rightWords].map(w => w.word).join(' ');
            const currentIndex = ayah.segments.indexOf(newSeg);
            if (currentIndex !== -1) ayah.segments.splice(currentIndex, 1);
            this.updateAyahBounds(location);
          };

          apply();
          this.recordHistory({
            description: `Split segment in Ayah ${ayah.ayah} at word "${rightWords[0].word}"`,
            timestamp: Date.now(),
            undo: revert,
            redo: apply,
          });
          return;
        }
      }
    }
  }

  // Merge Adjacent Segments in Ayah (QuranCaption Pattern)
  public mergeSegmentsInAyah(ayahNumber: number, segmentIndex: number) {
    if (!this.activeSurah.value) return;
    const ayah = this.activeSurah.value.ayahs.find(a => a.ayah === ayahNumber);
    if (!ayah || segmentIndex < 0 || segmentIndex >= ayah.segments.length - 1) return;

    const segA = ayah.segments[segmentIndex];
    const segB = ayah.segments[segmentIndex + 1];

    const backupWordsA = [...segA.words];
    const backupEndA = segA.end;
    const backupTextA = segA.transcribed_text;

    const apply = () => {
      segA.words = [...backupWordsA, ...segB.words];
      segA.end = segB.end;
      segA.transcribed_text = segA.words.map(w => w.word).join(' ');
      const currentIndex = ayah.segments.indexOf(segB);
      if (currentIndex !== -1) ayah.segments.splice(currentIndex, 1);
      this.updateAyahBounds(segA.words[0].location);
    };
    const revert = () => {
      segA.words = backupWordsA;
      segA.end = backupEndA;
      segA.transcribed_text = backupTextA;
      if (!ayah.segments.includes(segB)) ayah.segments.splice(segmentIndex + 1, 0, segB);
      this.updateAyahBounds(segA.words[0].location);
    };

    apply();
    this.recordHistory({
      description: `Merged segments in Ayah ${ayah.ayah}`,
      timestamp: Date.now(),
      undo: revert,
      redo: apply,
    });
  }

  public nudgeWord(target: AlignedWord | string, deltaSeconds: number, edge: 'start' | 'end' | 'both' = 'both') {
    const word = typeof target === 'string' ? this.findWordByLocation(target) : target;
    if (!word) return;

    if (edge === 'start') {
      this.updateWordStart(word, word.start + deltaSeconds);
      return;
    }
    if (edge === 'end') {
      this.updateWordEnd(word, word.end + deltaSeconds);
      return;
    }

    let targetStart = Math.max(0, Number((word.start + deltaSeconds).toFixed(2)));
    let targetEnd = Math.max(targetStart + 0.04, Number((word.end + deltaSeconds).toFixed(2)));
    this.updateWordBoundary(word, targetStart, targetEnd);
  }

  // Split Word
  public splitWord(target: AlignedWord | string) {
    if (!this.activeSurah.value) return;
    for (const a of this.activeSurah.value.ayahs) {
      for (const seg of a.segments) {
        const idx = seg.words.findIndex(w => (typeof target === 'string' ? w.location === target : w === target));
        if (idx !== -1) {
          const original = seg.words[idx];
          const midTime = Number(((original.start + original.end) / 2).toFixed(2));
          const oldEnd = original.end;

          const clonedCopy = JSON.parse(JSON.stringify(original)) as AlignedWord;
          // Only the first word retains its phonemes and letters after a split; the added half starts blank.
          delete clonedCopy.phonemes;
          delete clonedCopy.letters;

          const cloneWord: AlignedWord = {
            ...clonedCopy,
            location: original.location,
            start: midTime,
            end: oldEnd,
            is_edited: true,
          };

          const apply = () => {
            original.end = midTime;
            original.is_edited = true;
            if (!seg.words.includes(cloneWord)) seg.words.splice(idx + 1, 0, cloneWord);
            this.updateAyahBounds(original.location);
          };
          const revert = () => {
            original.end = oldEnd;
            const currentIndex = seg.words.indexOf(cloneWord);
            if (currentIndex !== -1) seg.words.splice(currentIndex, 1);
            this.updateAyahBounds(original.location);
          };

          apply();
          this.recordHistory({
            description: `Split word "${original.word}"`,
            timestamp: Date.now(),
            undo: revert,
            redo: apply,
          });
          return;
        }
      }
    }
  }

  // Merge Word with Next
  public mergeWordWithNext(location: string) {
    if (!this.activeSurah.value) return;
    for (const a of this.activeSurah.value.ayahs) {
      for (const seg of a.segments) {
        const idx = seg.words.findIndex(w => w.location === location);
        if (idx !== -1 && idx < seg.words.length - 1) {
          const cur = seg.words[idx];
          const nxt = seg.words[idx + 1];
          const oldCurEnd = cur.end;
          const oldCurText = cur.word;
          const mergedText = `${oldCurText} ${nxt.word}`;

          const apply = () => {
            cur.end = nxt.end;
            cur.word = mergedText;
            cur.is_edited = true;
            const nextIndex = seg.words.indexOf(nxt);
            if (nextIndex !== -1) seg.words.splice(nextIndex, 1);
            this.updateAyahBounds(location);
          };
          const revert = () => {
            cur.end = oldCurEnd;
            cur.word = oldCurText;
            if (!seg.words.includes(nxt)) seg.words.splice(idx + 1, 0, nxt);
            this.updateAyahBounds(location);
          };

          apply();
          this.recordHistory({
            description: `Merged "${oldCurText}" with "${nxt.word}"`,
            timestamp: Date.now(),
            undo: revert,
            redo: apply,
          });
          return;
        }
      }
    }
  }

  // Delete Phantom Word
  public deleteWord(target: AlignedWord | string) {
    if (!this.activeSurah.value) return;
    for (const a of this.activeSurah.value.ayahs) {
      for (const seg of a.segments) {
        const idx = seg.words.findIndex(w => (typeof target === 'string' ? w.location === target : w === target));
        if (idx !== -1) {
          const deleted = seg.words[idx];
          const ayahLocation = deleted.location;
          const apply = () => {
            const currentIndex = seg.words.indexOf(deleted);
            if (currentIndex !== -1) seg.words.splice(currentIndex, 1);
            this.updateAyahBounds(ayahLocation);
          };
          const revert = () => {
            if (!seg.words.includes(deleted)) seg.words.splice(idx, 0, deleted);
            this.updateAyahBounds(ayahLocation);
          };

          apply();
          this.recordHistory({
            description: `Deleted word "${deleted.word}"`,
            timestamp: Date.now(),
            undo: revert,
            redo: apply,
          });
          return;
        }
      }
    }
  }

  // Manual Text / Timing Edit
  public editWord(location: string, newText: string, newScore: number) {
    const word = this.findWordByLocation(location);
    if (!word) return;

    const oldText = word.word;
    const oldScore = word.score;

    word.word = newText;
    word.score = newScore;
    word.is_edited = true;

    this.recordHistory({
      description: `Edited "${oldText}" to "${newText}"`,
      timestamp: Date.now(),
      undo: () => {
        word.word = oldText;
        word.score = oldScore;
      },
      redo: () => {
        word.word = newText;
        word.score = newScore;
      }
    });
  }

  // Rebind Word Location and Uthmani Text from Quranic Reference
  public rebindWordLocation(wordObj: AlignedWord, newLocation: string, newText: string) {
    const oldLocation = wordObj.location;
    const oldText = wordObj.word;

    const apply = (loc: string, txt: string) => {
      wordObj.location = loc;
      wordObj.word = txt;
      wordObj.is_edited = true;
      this.updateAyahBounds(loc);
    };

    apply(newLocation, newText);

    this.recordHistory({
      description: `Rebound word location from ${oldLocation} ("${oldText}") to ${newLocation} ("${newText}")`,
      timestamp: Date.now(),
      undo: () => apply(oldLocation, oldText),
      redo: () => apply(newLocation, newText),
    });
  }

  public updateAyahBounds(location: string) {
    const word = this.findWordByLocation(location);
    if (!word || !this.activeSurah.value) return;

    const [, aStr] = location.split(':');
    const ayahNum = parseInt(aStr);

    if (ayahNum === 0 && this.activeSurah.value.intro && this.activeSurah.value.intro.words) {
      const introWords = this.activeSurah.value.intro.words;
      if (introWords.length > 0) {
        this.activeSurah.value.intro.start = Math.min(...introWords.map(w => w.start));
        this.activeSurah.value.intro.end = Math.max(...introWords.map(w => w.end));
      }
      return;
    }

    const ayah = this.activeSurah.value.ayahs.find(a => a.ayah === ayahNum);
    if (!ayah) return;

    for (const seg of ayah.segments) {
      if (seg.words.length > 0) {
        seg.start = Math.min(...seg.words.map(w => w.start));
        seg.end = Math.max(...seg.words.map(w => w.end));
      }
    }

    const allStarts = ayah.segments.flatMap(s => s.words.map(w => w.start));
    const allEnds = ayah.segments.flatMap(s => s.words.map(w => w.end));
    if (allStarts.length > 0 && allEnds.length > 0) {
      ayah.start = Math.min(...allStarts);
      ayah.end = Math.max(...allEnds);
    }
  }

  // Mark Surah as Verified
  public toggleSurahVerified(surahNum: number) {
    const s = this.project.surahs.find(item => item.surah_number === surahNum);
    if (s) {
      s.status = s.status === 'verified' ? 'needs_review' : 'verified';
      this.autosave.markDirty();
      this.flushAutosave().catch(() => { });
    }
  }

  private isActiveLocalProject(fileName: string): boolean {
    const activeName = this.project?.project_name;
    const activeFile = this.project?.file_name;
    const stripped = fileName.replace(/\.qproj$/i, '');
    const safeTarget = safeProjectFileName(fileName);
    return Boolean(
      (activeFile && (activeFile === fileName || safeProjectFileName(activeFile) === safeTarget)) ||
      (activeName && (activeName === stripped || safeProjectFileName(activeName) === safeTarget))
    );
  }

  private async updateLocalProjectDocument(
    fileName: string,
    mutate: (data: AlignerProject) => void,
  ): Promise<AlignerProject | null> {
    const now = new Date().toISOString();
    if (!isTauriEnvironment()) {
      let vaultData = await vaultLoad(fileName);
      let actualKey = fileName;
      if (!vaultData?.project) {
        actualKey = safeProjectFileName(fileName);
        vaultData = await vaultLoad(actualKey);
      }
      if (!vaultData?.project) {
        const list = await vaultList();
        const match = list.find((item: any) =>
          item.file_name === fileName || item.project_name === fileName.replace(/\.qproj$/i, ''));
        if (match) {
          actualKey = match.file_name;
          vaultData = await vaultLoad(actualKey);
        }
      }
      if (!vaultData?.project) return null;

      mutate(vaultData.project);
      vaultData.project.updated_at = now;
      await vaultSave(actualKey, vaultData.project);
      return vaultData.project;
    }

    let actualFile = fileName;
    let data = await loadProject(actualFile);
    if (!data && !/\.qproj$/i.test(fileName)) {
      actualFile = `${fileName}.qproj`;
      data = await loadProject(actualFile);
    }
    if (!data) return null;

    mutate(data);
    data.updated_at = now;
    await saveProject(actualFile, data);
    return data;
  }

  /**
   * Review toggle for a whole project from the Projects hub — the hub-side
   * twin of the sidebar's per-surah ✓ button: one click marks every surah
   * reviewed (or sends everything back to review). Works on both desktop
   * files and browser-vault projects; returns true when the project ended
   * up verified.
   */
  public async toggleProjectReview(fileName: string): Promise<boolean> {
    let targetVerified = false;

    try {
      const isCurrentProject = this.isActiveLocalProject(fileName);
      const updated = await this.updateLocalProjectDocument(fileName, (data) => {
        targetVerified = data.status !== 'verified';
        data.status = targetVerified ? 'verified' : 'needs_review';
      });
      if (!updated) return false;

      if (isCurrentProject && this.project) {
        this.project.status = updated.status;
        this.isDirty.value = false;
      }

      return targetVerified;
    } catch (err) {
      console.error('Failed to toggle project review state:', err);
      return false;
    }
  }

  /**
   * Renames a local project (and optionally its reciter) on disk or in the
   * browser vault, keeping any matching open in-memory project in sync.
   */
  public async renameLocalProject(
    fileName: string,
    updates: { projectName: string; reciter?: string },
  ): Promise<{ success: boolean; project_name?: string; reciter?: string; updated_at?: string; error?: string }> {
    const nextName = updates.projectName.trim();
    if (!nextName) {
      return { success: false, error: 'Project name cannot be empty.' };
    }

    try {
      const isCurrentProject = this.isActiveLocalProject(fileName);

      const applyRename = (data: AlignerProject) => {
        const prevName = String(data.project_name || '').trim();
        const prevReciter = String(data.reciter ?? data.settings?.reciter_name ?? '').trim();
        let nextReciter = prevReciter;
        if (updates.reciter !== undefined) {
          nextReciter = updates.reciter.trim();
        } else if (prevReciter && prevReciter === prevName) {
          nextReciter = nextName;
        }

        data.project_name = nextName;
        data.reciter = nextReciter;
        if (data.settings && (data.settings.reciter_name !== undefined || updates.reciter !== undefined)) {
          if (nextReciter) data.settings.reciter_name = nextReciter;
          else delete data.settings.reciter_name;
        }
      };

      const updated = await this.updateLocalProjectDocument(fileName, applyRename);
      if (!updated) {
        return { success: false, error: 'Project file could not be found.' };
      }

      if (isCurrentProject && this.project) {
        this.project.project_name = updated.project_name;
        this.project.reciter = updated.reciter;
        if (this.project.settings) {
          if (updated.settings?.reciter_name) {
            this.project.settings.reciter_name = updated.settings.reciter_name;
          } else {
            delete this.project.settings.reciter_name;
          }
        }
        this.project.updated_at = updated.updated_at;
      }

      return {
        success: true,
        project_name: updated.project_name,
        reciter: updated.reciter ?? '',
        updated_at: updated.updated_at,
      };
    } catch (err) {
      console.error('Failed to rename project:', err);
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // Ingest Canonical Pipeline Output JSON Directly (Supports Multi-Surah Recitations)
  public loadAlignedSurah(
    canonicalOutput: any,
    audioPath?: string,
    audioUrl?: string,
    expectedAudioDurationSeconds?: number,
    strict: boolean = false,
    options: { autosave?: boolean } = {},
  ) {
    if (!canonicalOutput) return null;

    const { surahs, firstAddedSurahNum, warnings } = parseCanonicalSurahs(
      canonicalOutput,
      audioPath,
      audioUrl,
      expectedAudioDurationSeconds,
      { strict }
    );
    if (surahs.length === 0) return null;

    for (const newSurahObj of surahs) {
      const existingIdx = this.project.surahs.findIndex(s => s.surah_number === newSurahObj.surah_number);
      if (existingIdx !== -1) {
        this.project.surahs[existingIdx] = newSurahObj;
      } else {
        this.project.surahs.push(newSurahObj);
      }
    }
    this.project.surahs.sort((a, b) => (a.surah_number ?? 0) - (b.surah_number ?? 0));

    if (firstAddedSurahNum !== null) {
      this.activeSurahNumber.value = null;
      this.selectSurah(firstAddedSurahNum);
      const firstSurah = this.project.surahs.find(s => s.surah_number === firstAddedSurahNum);
      if (firstSurah) {
        const effectiveUrl = resolveAudioSourceUrl(firstSurah);
        if (effectiveUrl) {
          firstSurah.audio_url = effectiveUrl;
          this.activeAudioUrl.value = effectiveUrl;
        }
        if (firstSurah.audio_file) {
          this.activeAudioFilePath.value = firstSurah.audio_file;
        }
      }
      this.currentTab.value = 'studio';
    }

    this.isDirty.value = true;
    if (options.autosave === false) {
      // Batch alignment owns persistence: it saves as soon as the result is
      // ingested, so a crash or close cannot lose a finished audio.
      this.autosave.markDirty();
      this.autosave.clearDebounce();
    } else {
      this.scheduleAutosave();
      this.flushAutosave().catch(() => { });
    }
    return { surahs, firstAddedSurahNum, warnings };
  }

  /**
   * Opens a standalone canonical timings document as a new project.
   * Prompt-free paths (Projects hub → Import JSON) use this in both builds.
   */
  public async openTimingsDocument(
    name: string,
    document: unknown,
    riwayah?: string,
  ): Promise<{ surahs: SurahItem[]; firstAddedSurahNum: number | null; warnings: string[] } | null> {
    await this.flushAutosave().catch(() => { });
    this.resetProject();
    this.project.project_name = name.trim() || 'Imported timings';
    // Persisting/uploading requires a riwayah; Hafs is the engine default.
    this.project.settings.riwayah = (riwayah || 'Hafs').trim();
    this.ensureProjectId();
    const result = this.loadAlignedSurah(document, undefined, undefined, undefined, true);
    return result ?? null;
  }

  // Delete a single surah from project (works even if it's the only one!)
  private clearActiveSelection() {
    this.isPlaying.value = false;
    this.activeSurahNumber.value = null;
    this.activeAyahNumber.value = null;
    this.activeWordLocation.value = null;
    this.activeAudioUrl.value = null;
    this.activeAudioFilePath.value = null;
    this.pendingSurahPlayback = null;
    this.resetKaraokeCursor();
    this.requestSeek(0);
    this.surahTransitionRevision.value++;
  }

  public deleteSurah(surahNum: number) {
    const idx = this.project.surahs.findIndex(s => s.surah_number === surahNum);
    if (idx === -1) return;

    const removed = this.project.surahs[idx] as SurahItem;
    this.project.surahs.splice(idx, 1);
    if (this.project.surahs.length > 0) {
      this.selectSurah(this.project.surahs[0].surah_number);
    } else {
      this.clearActiveSelection();
    }

    this.recordHistory({
      description: `Delete Surah ${surahNum}`,
      timestamp: Date.now(),
      undo: () => {
        const at = Math.min(idx, this.project.surahs.length);
        this.project.surahs.splice(at, 0, removed);
        this.selectSurah(surahNum);
      },
      redo: () => {
        const current = this.project.surahs.findIndex(s => s.surah_number === surahNum);
        if (current === -1) return;
        this.project.surahs.splice(current, 1);
        if (this.activeSurahNumber.value === surahNum) {
          if (this.project.surahs.length > 0) this.selectSurah(this.project.surahs[0].surah_number);
          else this.clearActiveSelection();
        }
      },
    });
    this.flushAutosave().catch(() => { });
  }

  // Create New Project — desktop writes via Tauri IPC, browser via the vault
  public async createNewProject(name: string, reciter: string | undefined, riwayah: string, retries = 2): Promise<boolean> {
    const trimmedRiwayah = riwayah.trim();
    if (!trimmedRiwayah) {
      throw new Error('A riwayah is required to create a project.');
    }
    try {
      const id = generateProjectId();
      const projectData: Partial<AlignerProject> = {
        id,
        project_name: name,
        reciter: reciter ?? '',
        app_version: '2.0.0',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        settings: {
          snapping_tolerance_ms: 25,
          auto_save_interval_s: 30,
          riwayah: trimmedRiwayah,
          cloud_project_id: id,
        },
        surahs: [],
      };
      if (!isTauriEnvironment()) {
        // Same guarantee as the desktop create_project: never overwrite an
        // existing vault project that happens to share the name.
        projectData.file_name = await uniqueVaultFileName(safeProjectFileName(name), projectData.created_at);
        await vaultSave(projectData.file_name, projectData as AlignerProject);
        this.loadProject(projectData as AlignerProject);
        this.currentTab.value = 'studio';
        return true;
      }
      const result = await createProject(name, projectData);
      if (result?.file) {
        projectData.file_name = result.file;
        this.loadProject(projectData as AlignerProject);
        this.currentTab.value = 'studio';
        return true;
      }
    } catch (err) {
      if (retries > 0) {
        await new Promise(r => setTimeout(r, 600));
        return this.createNewProject(name, reciter, riwayah, retries - 1);
      }
      console.error('Failed to create project:', err);
      throw err instanceof Error ? err : new Error(String(err));
    }
    return false;
  }

  // Open Project by file name (.qproj) — desktop disk or browser vault
  public async openProjectByFileName(fileName: string): Promise<boolean> {
    try {
      if (!isTauriEnvironment()) {
        let vaultData = await vaultLoad(fileName);
        let actualKey = fileName;
        if (!vaultData?.project) {
          actualKey = safeProjectFileName(fileName);
          vaultData = await vaultLoad(actualKey);
        }
        if (!vaultData?.project) {
          const list = await vaultList();
          const match = list.find((item: any) =>
            item.file_name === fileName ||
            item.project_name === fileName.replace(/\.qproj$/i, '') ||
            safeProjectFileName(item.project_name) === safeProjectFileName(fileName)
          );
          if (match) {
            actualKey = match.file_name;
            vaultData = await vaultLoad(actualKey);
          }
        }
        if (vaultData?.project) {
          const data = vaultData.project;
          data.file_name = actualKey;
          // Session audio lives in the vault — attach its blob URLs before the
          // project is loaded, so the first selected surah is playable at once.
          for (const s of data.surahs || []) {
            const url = typeof s.audio_url === 'string' ? s.audio_url : '';
            if (/^(blob|data|https?|asset):/.test(url)) continue;
            const blob = vaultData.audio.get(s.surah_number);
            if (blob) s.audio_url = URL.createObjectURL(blob);
          }
          this.loadProject(data);
          this.currentTab.value = 'studio';
          return true;
        }
        return false;
      }
      let data = await loadProject(fileName);
      if (!data && !/\.qproj$/i.test(fileName)) {
        data = await loadProject(`${fileName}.qproj`);
      }
      if (data) {
        data.file_name = fileName;
        this.loadProject(data);
          await this.splitSharedSurahAudio().catch(() => 0);
          if (this.project.surahs && this.project.surahs.length > 0) {
            this.selectSurah(this.project.surahs[0].surah_number);
          }
          this.currentTab.value = 'studio';
          return true;
        }
      } catch (err) {
        console.error('Failed to open project file:', err);
      }
      return false;
    }

  // Reset in-memory project to clean empty slate
  public resetProject() {
    this.documentEpoch++;
    this.clearHistory();
    this.autosave.clearDebounce();
    this.autosave.markClean();
    for (const key of Object.keys(this.project)) {
      delete this.project[key as keyof typeof this.project];
    }
    Object.assign(this.project, JSON.parse(JSON.stringify(EMPTY_PROJECT)));
    delete this.project.file_name;
    this.activeSurahNumber.value = null;
    this.activeAyahNumber.value = null;
    this.activeWordLocation.value = null;
    this.activeAudioUrl.value = null;
    this.activeAudioFilePath.value = null;
    this.resetKaraokeCursor();
    this.requestSeek(0);
    this.isPlaying.value = false;
    this.resolvedIssueIds.value = new Set();
    try {
      localStorage.removeItem('quran_last_project_file');
    } catch (error) {
      console.warn('Could not remove last project file:', error);
    }
  }

  // Delete project file on disk (desktop) or in the browser vault
  public async deleteProjectFile(fileName: string): Promise<boolean> {
    try {
      if (!isTauriEnvironment()) await vaultDelete(fileName);
      else await deleteProject(fileName);

      const activeFileName = this.project.file_name || `${this.project.project_name}.qproj`;
      if (this.project.file_name === fileName || activeFileName === fileName) {
        this.resetProject();
      }
      return true;
    } catch (err) {
      console.error('Failed to delete project file:', err);
      return false;
    }
  }

  // Duplicate project file cleanly (QuranCaption ProjectService.duplicate)
  public async duplicateProjectFile(fileName: string): Promise<boolean> {
    try {
      if (!isTauriEnvironment()) {
        const newName = await vaultDuplicate(fileName);
        return !!newName;
      }
      await duplicateProject(fileName);
      return true;
    } catch (err) {
      console.error('Failed to duplicate project file:', err);
      return false;
    }
  }

  // Load Entire Project
  public loadProject(newProject: AlignerProject) {
    this.documentEpoch++;
    for (const key of Object.keys(this.project)) {
      delete this.project[key as keyof typeof this.project];
    }
    Object.assign(this.project, JSON.parse(JSON.stringify(EMPTY_PROJECT)), JSON.parse(JSON.stringify(newProject)));
    this.ensureProjectId();
    this.clearHistory();

    // Hydrate embedded (portable) audio: data URLs are valid everywhere,
    // and getAudioStreamUrl passes them through untouched.
    for (const s of this.project.surahs || []) {
      const emb = s.audio_embedded;
      if (emb?.base64 && typeof emb.mime === 'string' && emb.mime.length > 0 && !(typeof s.audio_url === 'string' && /^(blob|data):/.test(s.audio_url))) {
        s.audio_url = `data:${emb.mime};base64,${emb.base64}`;
      }
    }

    this.autosave.markClean();

    // Hydrate verified issue IDs saved on the project. Word-level verification
    // remains on words for backward compatibility; auditor checks both.
    const verified = new Set<string>();
    const persisted = this.project.resolved_issue_ids;
    if (Array.isArray(persisted)) {
      for (const id of persisted) {
        if (typeof id === 'string' && id.length > 0) verified.add(id);
      }
    }
    this.resolvedIssueIds.value = verified;

    if (this.project.file_name) {
      try {
        localStorage.setItem('quran_last_project_file', this.project.file_name);
      } catch (error) {
        console.warn('Could not save last project file:', error);
      }
    }

    if (this.project.surahs && this.project.surahs.length > 0) {
      const firstSurah = this.project.surahs[0];
      // Session-custom sources (data:/blob: — e.g. embedded portable audio) win over paths;
      // a bare "name.ext" in audio_file is not a real path (browser-imported sessions).
      const effUrl = resolveAudioSourceUrl(firstSurah);
      if (effUrl) firstSurah.audio_url = effUrl;
      this.activeAudioUrl.value = effUrl || null;
      this.activeAudioFilePath.value = firstSurah.audio_file || null;
      this.activeSurahNumber.value = null;
      this.selectSurah(firstSurah.surah_number);
    } else {
      this.activeSurahNumber.value = null;
      this.activeAyahNumber.value = null;
      this.activeWordLocation.value = null;
      this.activeAudioUrl.value = null;
      this.activeAudioFilePath.value = null;
      this.resetKaraokeCursor();
      this.requestSeek(0);
    }
  }

  private sharedSplitPromise: Promise<number> | null = null;

  /**
   * Splits any shared multi-surah local audio file into individual sample-accurate
   * per-surah MP3 files and shifts each surah's timings to 0-based coordinates.
   */
  public async splitSharedSurahAudio(onStatus?: (message: string) => void): Promise<number> {
    if (!isTauriEnvironment()) return 0;
    if (this.sharedSplitPromise) return this.sharedSplitPromise;

    const run = async (): Promise<number> => {
      const groups = planSharedAudioClips(this.project.surahs || []).filter(
        group => group.filePath.length > 0 && /[\\/:]/.test(group.filePath),
      );
      if (groups.length === 0) return 0;

      let totalSplit = 0;
      for (const group of groups) {
        onStatus?.(`Splitting shared audio into ${group.segments.length} per-surah MP3 files…`);
        const results = await splitAudioSegments(
          group.filePath,
          group.segments.map(seg => ({
            surah_number: seg.surahNumber,
            start: seg.start,
            end: seg.end,
          })),
        );
        const bySurah = new Map(results.map(r => [r.surah_number, r] as const));
        for (const seg of group.segments) {
          const cut = bySurah.get(seg.surahNumber);
          const target = this.project.surahs.find(s => s.surah_number === seg.surahNumber);
          if (!cut || !target) continue;
          const shifted = shiftSurahTimingsForClip(target, seg.start, seg.end, {
            audio_file: cut.path,
            audio_url: getAudioStreamUrl(cut.path),
            duration_seconds: cut.duration_seconds,
          });
          Object.assign(target, shifted);
          if (!shifted.audio_embedded) delete target.audio_embedded;
          if (!shifted.waveform_url) delete target.waveform_url;
          if (!shifted.peaks) delete target.peaks;
          if (this.activeSurahNumber.value === target.surah_number) {
            this.activeAudioFilePath.value = target.audio_file ?? null;
            this.activeAudioUrl.value = target.audio_url ?? null;
          }
          totalSplit++;
        }
      }

      if (totalSplit > 0) {
        this.autosave.markDirty();
        // Persist immediately: the alignment runner checkpoints the ingested
        // result first, but a crash during post-processing must not lose the
        // split files that are already on disk.
        await this.saveActiveProject().catch(() => false);
      }
      return totalSplit;
    };

    this.sharedSplitPromise = run().finally(() => {
      this.sharedSplitPromise = null;
    });
    return this.sharedSplitPromise;
  }
}

export const projectStore = new ProjectStore();
