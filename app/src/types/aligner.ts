export interface PhonemeItem {
  phoneme: string;
  start: number;
  end: number;
}

/** Compact Uthmani letter timing tuple: [charIndex, startSeconds, endSeconds]. */
export type LetterTimingTuple = [number, number, number];

export interface AlignedWord {
  word: string;
  location: string;
  ref?: string;
  start: number;
  end: number;
  /** Acoustic confidence (0-1). Absent when the source data carries no score. */
  score?: number;
  is_edited?: boolean;
  is_phantom?: boolean;
  is_verified?: boolean;
  phonemes?: PhonemeItem[];
  /** Per-letter Uthmani timings indexed into `word`: [charIndex, start, end]. */
  letters?: LetterTimingTuple[];
  is_repetition?: boolean;
}

export interface AyahSegment {
  segment: number;
  start: number;
  end: number;
  transcribed_text?: string;
  words_range?: string;
  is_repetition?: boolean;
  words: AlignedWord[];
}

export interface TimelineSegmentItem {
  id: string;
  surahNumber: number;
  ayahNumber: number;
  segmentIndex: number;
  type: 'intro' | 'segment';
  label: string;
  start: number;
  end: number;
  duration: number;
  isRepetition: boolean;
  transcribedText?: string;
  connectedUthmaniText: string;
  words: AlignedWord[];
  hasIssues: boolean;
  hasCoverageGap?: boolean;
  gapWarning?: string;
  issueSeverity?: 'critical' | 'warning' | 'info';
  issueBadgeLabel?: string;
  issueTooltip?: string;
  issueCount?: number;
}


export interface AyahItem {
  ayah: number;
  start: number;
  end: number;
  matched_ref?: string;
  segments: AyahSegment[];
  repeated_ranges?: string[];
  repeated_text?: string[];
  is_repetition?: boolean;
}

export interface SurahIntro {
  text: string;
  start: number;
  end: number;
  words?: AlignedWord[];
}

export type SurahStatus = 'verified' | 'needs_review' | 'aligned' | 'unaligned';

export interface SurahItem {
  surah_number: number;
  surah_name_arabic: string;
  surah_name_english: string;
  audio_file?: string;
  audio_url?: string;
  waveform_url?: string;
  peaks?: number[];
  audio_duration_seconds?: number;
  /** Audio embedded as base64 inside exported .qproj files (portable/cloud transfer). Not persisted by autosave. */
  audio_embedded?: { name: string; mime: string; base64: string };
  status: SurahStatus;
  intro?: SurahIntro;
  ayahs: AyahItem[];
}

export interface CloudReciterProject {
  id: string;
  /** Stable identity of the project that owns this folder (never the display name). */
  project_id?: string;
  /** Commit OID this manifest entry was last published in. */
  last_commit?: string;
  project_name: string;
  reciter: string;
  reciter_english?: string;
  riwayah: string;
  status?: SurahStatus;
  folder: string;
  audio_format?: string;
  available_surahs?: number[];
  total_surahs?: number;
  description?: string;
  /** ISO timestamp when this project was first uploaded to Hugging Face. */
  created_at?: string;
  updated_at?: string;
}

export interface ProjectSettings {
  snapping_tolerance_ms: number;
  auto_save_interval_s: number;
  reciter_name?: string;
  riwayah?: string;
  cloud_repo?: string;
  cloud_folder?: string;
  cloud_id?: string;
  cloud_origin?: boolean;
  /** Stable project id used by Hugging Face sync; never derived from the display name. */
  cloud_project_id?: string;
  /** Remote HEAD at the last successful sync (optimistic concurrency guard). */
  cloud_commit_oid?: string;
  cloud_last_sync?: string;
  /** SHA-256 of audio already published, keyed by surah number. */
  cloud_audio_hashes?: Record<string, string>;
  /**
   * Canonical local hash of every published timing file at the last sync,
   * keyed by repo-relative path (`json/001.json`). Used to detect local edits
   * without any network request.
   */
  cloud_synced_files?: Record<string, string>;
  /**
   * Remote object id of every published timing file at the last sync. Lets a
   * pull skip files the remote has not touched, even when the remote bytes were
   * formatted by another tool.
   */
  cloud_remote_oids?: Record<string, string>;
}

export interface AlignerProject {
  file_name?: string;
  /** Stable identity; assigned once when the project is created/imported. */
  id?: string;
  project_name: string;
  reciter?: string;
  app_version: string;
  created_at: string;
  updated_at: string;
  settings: ProjectSettings;
  surahs: SurahItem[];
  resolved_issue_ids?: string[];
  /** Review state of the whole project; persisted in the .qproj document. */
  status?: SurahStatus;
}

export interface ProjectSummary {
  file_name: string;
  project_name: string;
  reciter?: string;
  riwayah?: string;
  status?: string;
  surahs_count: number;
  surah_numbers?: number[];
  primary_surah?: {
    surah_number: number;
    surah_name_arabic?: string;
    surah_name_english?: string;
  } | null;
  total_ayahs: number;
  total_duration: number;
  created_at?: string;
  updated_at: string;
  size_bytes: number;
  cloud_origin?: boolean;
  cloud_repo?: string;
  cloud_folder?: string;
  cloud_id?: string;
  cloud_project_id?: string;
}

export type IssueSeverity = 'critical' | 'warning' | 'info';
export type IssueType =
  | 'missing_word'
  | 'phoneme_mismatch'
  | 'phoneme_gap'
  | 'extra_segment';

export interface ConfidenceIssue {
  id: string;
  surah_number: number;
  ayah_number: number;
  location: string;
  word: string;
  timestamp: number;
  type: IssueType;
  message: string;
  severity: IssueSeverity;
  resolved: boolean;
  duration?: number;
  expected_duration?: number;
  ms_per_phoneme?: number;
  ref?: string;
  phoneme_mismatch?: {
    edit_distance: number;
    match_ratio: number;
    reference: string;
    attached: string;
  };
  phoneme_gap?: {
    index: number;
    gap_seconds: number;
    threshold: number;
    previous_phoneme: string;
    next_phoneme: string;
  };
  timing?: {
    duration_seconds: number;
    expected_duration_seconds: number;
    duration_ratio: number;
    ms_per_phoneme: number;
    phoneme_weight: number;
    max_ratio?: number;
  };
}

export interface HistoryAction {
  description: string;
  timestamp: number;
  undo: () => void;
  redo: () => void;
}

/** Structured `STATUS:` progress payload emitted by the Python aligner. */
export interface AlignmentProgressEvent {
  step?: string;
  stage?: string;
  message?: string;
  progress?: number;
  percent?: number;
  speed_x?: number;
  elapsed?: number;
  real_time_factor?: number;
}

/** Payload of the `align-prep` event emitted while pre-processing audio. */
export interface AlignPrepEvent {
  stage: 'normalize';
  percent?: number;
  message?: string;
}

/** Payloads streamed over the `align-event` Tauri channel. */
export type AlignEvent =
  | { type: 'start'; audio?: string }
  | { type: 'progress'; data: AlignmentProgressEvent }
  | { type: 'stderr'; text: string }
  | { type: 'complete'; code: number; audio_path: string; result: unknown }
  | { type: 'error'; code?: number; message: string };

export type StudioViewMode = 'mushaf_page' | 'ayah_studio' | 'phoneme_inspector' | 'letter_inspector';
export type StudioLoopMode = 'none' | 'ayah' | 'word';
