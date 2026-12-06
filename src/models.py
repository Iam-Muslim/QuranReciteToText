"""Unified Data Models for Transcription, CTC Alignment, and Quran Output Segments."""

from __future__ import annotations

import os
import json
import warnings
from collections import defaultdict
from enum import Enum
from dataclasses import dataclass, field
from typing import Optional, List, Dict, Any, Tuple
import numpy as np


@dataclass(slots=True)
class PhonemeToken:
    """Individual acoustic phoneme token with timestamps and confidence."""
    phoneme: str
    start: float
    end: float
    confidence: float = 1.0
    is_recovered: bool = False
    start_frame: Optional[int] = None
    end_frame: Optional[int] = None
    peak_frame: Optional[int] = None
    peak_timestamp: Optional[float] = None
    raw_start: Optional[float] = None
    raw_end: Optional[float] = None
    baseline_start: Optional[float] = None
    baseline_end: Optional[float] = None

    @property
    def duration(self) -> float:
        return self.end - self.start

    def to_dict(self) -> Dict[str, Any]:
        d = {"phoneme": self.phoneme, "start": round(self.start, 3), "end": round(self.end, 3)}
        if self.is_recovered: d["is_recovered"] = True
        if self.peak_timestamp is not None: d["peak_timestamp"] = round(self.peak_timestamp, 3)
        if self.peak_frame is not None: d["peak_frame"] = self.peak_frame
        return d

    def to_raw_dict(self, index: int) -> Dict[str, Any]:
        d = {"index": index, "phoneme": self.phoneme, "start": round(self.start, 3), "end": round(self.end, 3), "duration": round(self.duration, 3), "confidence": round(self.confidence, 2)}
        for k in ("start_frame", "end_frame", "peak_frame"):
            v = getattr(self, k)
            if v is not None: d[k] = v
        if self.peak_timestamp is not None: d["peak_timestamp"] = round(self.peak_timestamp, 3)
        # Trellis span before the energy/held-boundary fusion: the audit needs it to tell
        # an acoustic-hold letter (end - raw_end) from a plain one.
        if self.raw_start is not None:
            d["raw_start"] = round(self.raw_start, 3)
        if self.raw_end is not None:
            d["raw_end"] = round(self.raw_end, 3)
            d["held_ms"] = round(max(0.0, (self.end - self.raw_end) * 1000.0), 1)
        if self.is_recovered: d["is_recovered"] = True
        return d

    def to_aligned_dict(self, index: int) -> Dict[str, Any]:
        d = {"index": index, "phoneme": self.phoneme, "start_seconds": round(self.start, 3), "end_seconds": round(self.end, 3), "duration_seconds": round(self.duration, 3), "confidence": round(self.confidence, 2), "is_recovered": self.is_recovered}
        if self.start_frame is not None: d["start_frame"] = self.start_frame
        if self.end_frame is not None: d["end_frame"] = self.end_frame
        # Trellis emission span (peak run) vs fused boundary: the difference is the held
        # (blank) time the letter owns, which is what benchmark/timing_audit.py measures.
        if self.raw_start is not None:
            d["raw_start"] = round(self.raw_start, 3)
        if self.raw_end is not None:
            d["raw_end"] = round(self.raw_end, 3)
            d["held_ms"] = round(max(0.0, (self.end - self.raw_end) * 1000.0), 1)
        return d


@dataclass(slots=True)
class PauseInterval:
    """Continuous acoustic silence interval with duration and Tajweed pause classification."""
    start_sec: float
    end_sec: float
    duration_sec: float
    pause_type: str = "waqf"  # "waqf" (>= 0.45s) or "sakt" (0.20s - 0.45s)
    min_energy_db: Optional[float] = None
    cut_point: Optional[float] = None

    @property
    def optimal_cut_point(self) -> float:
        """Exact click-free acoustic cut point or midpoint of silence interval."""
        if self.cut_point is not None:
            return round(self.cut_point, 3)
        return round((self.start_sec + self.end_sec) / 2.0, 3)

    def to_dict(self) -> Dict[str, Any]:
        d = {
            "start": round(self.start_sec, 3),
            "end": round(self.end_sec, 3),
            "duration": round(self.duration_sec, 3),
            "type": self.pause_type,
            "cut_point": self.optimal_cut_point,
        }
        if self.min_energy_db is not None:
            d["min_energy_db"] = round(self.min_energy_db, 1)
        return d


@dataclass(slots=True)
class RawTranscriptionResult:
    """Consolidated result of Phase 1 pure ONNX Zipformer CTC transcription."""
    phonemes: List[PhonemeToken] = field(default_factory=list)
    raw_tokens: List[str] = field(default_factory=list)
    raw_timestamps: List[float] = field(default_factory=list)
    logprobs_matrix: Optional[np.ndarray] = None
    num_frames: int = 0
    vocab_size: int = 251
    pause_timestamps: List[float] = field(default_factory=list)
    pause_intervals: List[PauseInterval] = field(default_factory=list)
    vad_time: float = 0.0
    noise_floor_db: Optional[float] = None
    silence_threshold_db: Optional[float] = None

    @property
    def raw_text(self) -> str:
        return " ".join(self.raw_tokens)


@dataclass(slots=True)
class RecoveryEvent:
    """Recovered speech event from an untranscribed deletion hole."""
    event_id: int
    gap_start: float
    gap_end: float
    gap_duration: float
    padded_start: float
    padded_end: float
    energy_db: float
    recovered_text: str
    recovered_phonemes: List[PhonemeToken] = field(default_factory=list)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "event_id": self.event_id,
            "gap_start": round(self.gap_start, 3), "gap_end": round(self.gap_end, 3),
            "gap_duration": round(self.gap_duration, 3), "padded_start": round(self.padded_start, 3),
            "padded_end": round(self.padded_end, 3), "energy_db": round(self.energy_db, 1),
            "recovered_text": self.recovered_text, "phoneme_count": len(self.recovered_phonemes),
            "recovered_phonemes": [
                {"phoneme": p.phoneme, "start": round(p.start, 3), "end": round(p.end, 3), "duration": round(p.duration, 3), "confidence": round(p.confidence, 2)}
                for p in self.recovered_phonemes
            ],
        }


@dataclass(slots=True)
class RecoverySummary:
    """Statistical summary of the speech recovery pass."""
    recovery_time_seconds: float
    scanned_gaps_count: int
    speech_holes_detected: int
    recovered_events_count: int
    recovered_phonemes_count: int
    energy_threshold_db: float = -35.0
    min_hole_duration_s: float = 0.40

    def to_dict(self) -> Dict[str, Any]:
        return {
            "recovery_time_seconds": round(self.recovery_time_seconds, 3),
            "scanned_gaps_count": self.scanned_gaps_count,
            "speech_holes_detected": self.speech_holes_detected,
            "recovered_events_count": self.recovered_events_count,
            "recovered_phonemes_count": self.recovered_phonemes_count,
            "energy_threshold_db": self.energy_threshold_db,
            "min_hole_duration_s": self.min_hole_duration_s,
        }


@dataclass(slots=True)
class SpeechRecoveryResult:
    """Consolidated result of speech recovery."""
    recovered_phonemes: List[PhonemeToken]
    recovery_events: List[RecoveryEvent]
    recovery_summary: RecoverySummary


@dataclass(slots=True)
class QuranWord:
    """Word-level timing entry aligned to the Medina Mushaf."""
    word: str
    location: Optional[str] = None
    ref: Optional[str] = None
    start: Optional[float] = None
    end: Optional[float] = None
    score: Optional[float] = None
    phonemes: Optional[List[Dict[str, Any]]] = None
    letters: Optional[List[List[Any]]] = None
    raw_start: Optional[float] = None
    raw_end: Optional[float] = None
    is_repetition: bool = False

    def to_dict(self) -> Dict[str, Any]:
        d = {
            "word": self.word,
            "location": self.location,
            "ref": self.ref,
            "start": round(self.start, 3) if self.start is not None else None,
            "end": round(self.end, 3) if self.end is not None else None,
            "score": round(self.score, 2) if self.score is not None else 0.0,
            "phonemes": self.phonemes if self.phonemes is not None else [],
        }
        if self.letters is not None:
            d["letters"] = self.letters
        if self.is_repetition:
            d["is_repetition"] = True
        return d


@dataclass(slots=True)
class AyahSubSegment:
    """Ayah sub-segment (e.g. for repetition or contiguous phrase tracking)."""
    sub_segment_number: int
    start_time: float
    end_time: float
    text: str
    words_range: str
    is_repetition: bool = False
    words: List[QuranWord] = field(default_factory=list)

    def to_dict(self) -> Dict[str, Any]:
        d = {
            "segment": self.sub_segment_number,
            "start": round(self.start_time, 3),
            "end": round(self.end_time, 3),
            "transcribed_text": self.text,
            "words": [w.to_dict() for w in self.words],
        }
        if self.words_range:
            d["words_range"] = self.words_range
        if self.is_repetition:
            d["is_repetition"] = True
        return d


@dataclass(slots=True)
class QuranSegment:
    """Canonical 1-Ayah segment containing aligned words, subsegments, and metadata."""
    segment_number: int
    ayah: int = 1
    surah_number: int = 1
    start_time: float = 0.0
    end_time: float = 0.0
    matched_ref: str = ""
    words: List[QuranWord] = field(default_factory=list)
    repeated_ranges: Optional[List[Any]] = None
    repeated_text: Optional[List[str]] = None
    sub_segments: Optional[List[AyahSubSegment]] = None
    intro: Optional[Dict[str, Any]] = None

    def to_dict(self) -> Dict[str, Any]:
        real_ayah = self.ayah if self.ayah is not None else self.segment_number
        if self.matched_ref and ":" in self.matched_ref:
            try:
                real_ayah = int(self.matched_ref.split(":")[1])
            except Exception:
                pass

        d: Dict[str, Any] = {
            "ayah": real_ayah,
            "start": round(self.start_time, 3),
            "end": round(self.end_time, 3),
            "matched_ref": self.matched_ref,
        }
        if self.repeated_ranges:
            d["repeated_ranges"] = self.repeated_ranges
        if self.repeated_text:
            d["repeated_text"] = self.repeated_text

        if self.sub_segments:
            d["segments"] = [s.to_dict() for s in self.sub_segments]
        else:
            seg_asr = " ".join("".join(p.get("phoneme", "") for p in (w.phonemes or [])) for w in self.words if w.phonemes)
            d["segments"] = [
                {
                    "segment": 1,
                    "start": round(self.start_time, 3),
                    "end": round(self.end_time, 3),
                    "transcribed_text": seg_asr,
                    "words": [w.to_dict() for w in self.words],
                }
            ]
        return d


@dataclass(slots=True)
class PipelineProfiling:
    """Profiling breakdown for all pipeline stages."""
    audio_duration: float = 0.0
    load_time: float = 0.0
    vad_time: float = 0.0
    asr_time: float = 0.0
    recovery_time: float = 0.0
    alignment_time: float = 0.0
    match_time: float = 0.0
    export_time: float = 0.0
    total_time: float = 0.0

    @property
    def real_time_factor(self) -> float:
        return (self.audio_duration / self.total_time) if self.total_time > 0 else 0.0

    @property
    def asr_real_time_factor(self) -> float:
        return (self.audio_duration / self.asr_time) if self.asr_time > 0 else 0.0


@dataclass(slots=True)
class PipelineResult:
    """Consolidated result of the entire pipeline execution."""
    audio_duration_seconds: float
    raw_phonemes: List[PhonemeToken]
    recovered_phonemes: List[PhonemeToken]
    recovery_events: List[RecoveryEvent]
    recovery_summary: RecoverySummary
    ctc_aligned_phonemes: List[PhonemeToken]
    segments: List[QuranSegment] = field(default_factory=list)
    total_processing_time_seconds: float = 0.0
    profiling: Optional[PipelineProfiling] = None
    pause_timestamps: List[float] = field(default_factory=list)
    pause_intervals: List[PauseInterval] = field(default_factory=list)
    qiraat: str = "hafs"

    @staticmethod
    def _merge_block_intros(segments: List[QuranSegment]) -> Optional[Dict[str, Any]]:
        intros = [s.intro for s in segments if getattr(s, "intro", None)]
        if not intros:
            return None
        if len(intros) == 1:
            return intros[0]

        merged_words = sorted(
            (w for intro in intros for w in (intro.get("words") or [])),
            key=lambda w: float(w.get("start", 0.0)) if isinstance(w.get("start"), (int, float)) else 0.0,
        )
        starts = [float(intro["start"]) for intro in intros if isinstance(intro.get("start"), (int, float))]
        ends = [float(intro["end"]) for intro in intros if isinstance(intro.get("end"), (int, float))]
        merged: Dict[str, Any] = {"words": merged_words}
        if starts:
            merged["start"] = min(starts)
        if ends:
            merged["end"] = max(ends)
        return merged

    def to_output_dict(self) -> Dict[str, Any]:
        """Returns the canonical output dictionary containing chronological surah blocks, ayahs, and word timings."""
        surah_blocks: List[Tuple[int, List[QuranSegment]]] = []
        for s in self.segments:
            if surah_blocks and surah_blocks[-1][0] == s.surah_number:
                surah_blocks[-1][1].append(s)
            else:
                surah_blocks.append((s.surah_number, [s]))

        return {
            "total_surahs": len(surah_blocks),
            "surahs": [
                {
                    "surah": k,
                    **({"intro": intro} if (intro := self._merge_block_intros(v)) else {}),
                    "ayahs": [s.to_dict() for s in v],
                }
                for k, v in surah_blocks
            ],
        }

    def export_json(self, output_dir: str = ".") -> Dict[str, str]:
        """Exports all canonical JSON artifacts plus the minimal timing file."""
        os.makedirs(output_dir, exist_ok=True)
        dur = round(self.audio_duration_seconds, 3)

        artifacts = {
            "raw_transcription.json": {
                "audio_duration_seconds": dur,
                "total_tokens": len(self.raw_phonemes),
                "raw_text": "".join(p.phoneme for p in self.raw_phonemes),
                "pause_intervals": [p.to_dict() for p in self.pause_intervals],
                "pause_timestamps": self.pause_timestamps,
                "phoneme_tokens": [p.to_raw_dict(i + 1) for i, p in enumerate(self.raw_phonemes)],
            },
            "recovered_speech.json": {
                "audio_duration_seconds": dur,
                "recovery_summary": self.recovery_summary.to_dict() if self.recovery_summary is not None else {},
                "recovery_events": [e.to_dict() for e in self.recovery_events] if self.recovery_events else [],
            },
            "ctc_aligned_phonemes.json": {
                "audio_duration_seconds": dur,
                "total_phonemes": len(self.ctc_aligned_phonemes),
                "raw_text": "".join(p.phoneme for p in self.ctc_aligned_phonemes),
                "aligned_phonemes": [p.to_aligned_dict(i + 1) for i, p in enumerate(self.ctc_aligned_phonemes)],
            },
            "output.json": self.to_output_dict(),
        }
        paths = {}
        for fname, data in artifacts.items():
            fpath = os.path.join(output_dir, fname)
            with open(fpath, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False, indent=2)
            paths[fname] = fpath

        # Derived production timing file. Canonical artifacts are already on
        # disk, so a minimal export error can never alter them. If encoding
        # fails, the writer removes any older output_min.json so it cannot be
        # mistaken for the new output.json.
        minimal_path = os.path.join(output_dir, "output_min.json")
        qiraat_norm = (self.qiraat or "hafs").strip().lower()
        if qiraat_norm != "hafs":
            if os.path.isfile(minimal_path):
                os.remove(minimal_path)
            warnings.warn(
                f"Skipping output_min.json export for non-Hafs qiraat '{self.qiraat}'. "
                "Minimal timing export requires Hafs text coordinates.",
                UserWarning,
                stacklevel=2,
            )
            return paths

        from src.minimal_export import write_minimal_timings

        write_minimal_timings(artifacts["output.json"], minimal_path)
        paths["output_min.json"] = minimal_path
        return paths


class PipelineStage(str, Enum):
    """Processing stages for progress callbacks."""
    idle = "idle"
    loading = "loading"
    vad = "vad"
    transcribing = "transcribing"
    recovering = "recovering"
    aligning = "aligning"
    matching = "matching"
    exporting = "exporting"
    completed = "completed"
    error = "error"


@dataclass(slots=True)
class PipelineProgressEvent:
    """Typed real-time progress update emitted during pipeline execution."""
    stage: PipelineStage
    percent: float
    elapsed_seconds: float
    speed_x: Optional[float] = None
    message: str = ""
