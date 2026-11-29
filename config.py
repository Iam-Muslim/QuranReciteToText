"""Global Configuration & Tuning Dashboard for QuranReciteToText.

This is the SINGLE FILE to tune matching parameters, edit costs, repetition penalties,
CTC alignment blank weights, and acoustic silence thresholds across the entire pipeline.
"""

import os
from pathlib import Path
from typing import Optional

# ==============================================================================
# 1. BASE DIRECTORIES & RESOURCE PATHS
# ==============================================================================
PROJECT_ROOT = Path(__file__).parent.absolute()
DATA_PATH = PROJECT_ROOT / "data"

ONNX_DIR = DATA_PATH / "onnx"
MODEL_DIR = Path(os.environ.get("QC_WORD_TIMING_MODEL_DIR", ONNX_DIR))
DEFAULT_MODEL_PATH = str(MODEL_DIR / "zipformer_p_arabic_v3.int8.onnx")
DEFAULT_SILERO_PATH = str(MODEL_DIR / "silero_vad_half.onnx")
DEFAULT_TOKENS_PATH = str(ONNX_DIR / "tokens.txt")
DEFAULT_QURAN_PHONEMES_PATH = str(DATA_PATH / "ordered_quran_phonemes.json")
DEFAULT_REF_NORM_PH_PATH = str(DATA_PATH / "ref_norm_ph.txt")
DEFAULT_PH_INDEX_PATH = str(DATA_PATH / "ph_index.npy")
DEFAULT_OUTPUT_DIR = str(PROJECT_ROOT / "output")
EXPORT_ALL_ARTIFACTS: bool = True


# ==============================================================================
# 2. AUDIO & ACOUSTIC SPECIFICATIONS
# ==============================================================================
SAMPLE_RATE: int = 16000

# Encoder geometry, taken from the model itself:
#   ONNX metadata: model_type=zipformer2, decode_chunk_len=48, T=61
#   frontend: 10 ms fbank hop, 4x encoder subsampling (40 ms per output frame).
FBANK_SHIFT_S: float = 0.010
ENCODER_SUBSAMPLING: int = 4
CHUNK_LEN: int = 48                         # fbank frames consumed per streaming step
T_LEN: int = 61                             # fbank frames per encoder window (chunk + right context)
FRAME_RATE: float = 1.0 / (FBANK_SHIFT_S * ENCODER_SUBSAMPLING)  # 25 Hz
FRAME_STEP: float = 1.0 / FRAME_RATE        # 0.040 s per encoder frame
FLUSH_PAD_FRAMES: int = 36                  # 360 ms tail flush so the final chunk can emit

# CTC vocabulary, read from the model's own tokens.txt ("<token> <id>" per line).
def _read_token_table(path: str) -> list:
    table = []
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.rstrip("\n")
            if line:
                token, _, idx = line.rpartition(" ")
                table.append((token, int(idx)))
    return table

_TOKEN_TABLE = _read_token_table(DEFAULT_TOKENS_PATH)
VOCAB_SIZE: int = len(_TOKEN_TABLE)
BLANK_ID: int = dict(_TOKEN_TABLE)["<blank>"]

CLIP_AUDIO_PEAKS: bool = True               # Soft guard against clipping > 1.0

# Memory & Performance Optimization (On = New Way, Off = Old Way)
OPTIMIZED_FBANK: bool = True                # True (on): Memory-efficient batched Fbank extraction; False (off): Legacy unchunked mode
FBANK_BATCH_FRAMES: int = 4096              # Frame batch size for optimized Fbank



# ==============================================================================
# 3. PHASE 3 MATCHING & WRAPAROUND TUNING (TWEAK MATCHING HERE)
# ==============================================================================
COST_SUBSTITUTION: float = 1.00             # Standard substitution penalty
COST_DELETION: float = 1.00                 # Standard deletion penalty
COST_INSERTION: float = 0.75                # Standard insertion penalty
ACOUSTIC_CONFUSION_COST: float = 0.25       # Cost for acoustically similar pairs (ت/ط, د/ض, Madd vs Harakat)

# Repetition Penalties
WRAP_PENALTY: float = 0.80                  # Regularization penalty to prevent false backward jumps
WRAP_SPAN_WEIGHT: float = 0.05              # Additional cost per word spanned in backward jump

# Word Coverage Filtering (Prevents false words and phantom repetitions from stray phonemes)
MIN_WORD_COVERAGE: float = 0.35             # Minimum fraction of reference phonemes required to accept a word pass

# DTW search window around the requested start word. These are search bounds, not
# timings: they only decide how much reference text the matcher may consume.
MATCHER_WINDOW_BACK_WORDS: int = 2          # reference words visible before start_word_index
MATCHER_WINDOW_FORWARD_WORDS: int = 30      # extra words past a requested end ayah
MATCHER_WINDOW_PAD_WORDS: int = 150         # safety pad when no end ayah is requested
MATCHER_MIN_PHONEMES_PER_WORD: float = 4.0  # acoustic length -> word-count estimate

MATCHER_WASL_MAX_GAP_S: float = 0.0         # preserve raw acoustic gaps between words (no midpoint tiling)
MATCHER_WORD_BOUNDARY_TOLERANCE_S: float = 0.0


# ==============================================================================
# 4. PHASE 3A SURAH DISCOVERY & DETECTOR TUNING
# ==============================================================================
DETECTOR_ERROR_RATIO: float = 0.20          # Max Myers bit-parallel error tolerance for global detection
DETECTOR_MIN_PHONEMES: int = 12             # Minimum phonemes required to trigger detection probe


# ==============================================================================
# 5. PHASE 2 CTC FORCED ALIGNMENT TUNING
# ==============================================================================
# Blank prior in the trellis (measured 9-surah / 3,821-word sweep: 4.0 paired with
# 6.375-frame lookahead and held-blank attribution gives lowest overall MAE of 82.6 ms).
CTC_BLANK_PENALTY: float = float(os.environ.get("QC_BLANK_PENALTY", 4.0))

# Acoustic anchor of an emitted CTC frame (the "lookahead delay").
# The engine pushes a T_LEN window (61 fbank = 610 ms) every CHUNK_LEN step (48 fbank),
# so output frame j describes the audio at the CENTRE of its encoder window, i.e.
# j*40 ms + T_LEN/2*10 ms. Anchoring at the window start (the old
# (T_LEN - CHUNK_LEN) = 130 ms right-context value) left every letter late.
# Measured on surah 78 (benchmark/timing_audit.py, energy evidence, no GT): the first
# letter after a Waqf cut lands 120 ms AFTER the audible speech onset while the GT word
# starts 58 ms BEFORE it -> 178 ms of delay missing == T_LEN/2 == 175 ms.
ENCODER_WINDOW_ANCHOR_FBANK_FRAMES: float = T_LEN / 2.0
# The conv front-end shifts the emission one 40 ms frame earlier than the pure window
# centre. Measured on the 9-surah / 3,821-word GT benchmark: -1.25 frames (giving
# 6.375 frames / 255 ms lookahead) paired with CTC_BLANK_PENALTY=4.0 and held-blank
# attribution achieves lowest combined Start+End MAE (82.6 ms; dStart +8.8 ms, dEnd +9.9 ms).
ENCODER_ANCHOR_MEASURED_CORRECTION_FRAMES: float = -1.25
LOOKAHEAD_OFFSET_FRAMES: float = (
    ENCODER_WINDOW_ANCHOR_FBANK_FRAMES * FBANK_SHIFT_S / FRAME_STEP
    + ENCODER_ANCHOR_MEASURED_CORRECTION_FRAMES
)
# Manual override in 40 ms encoder frames (None = use the geometric anchor above).
# Positive = subtract more delay (shift every acoustic timestamp earlier).
# QC_LOOKAHEAD_FRAMES lets the benchmark sweep the anchor without editing this file.
LOOKAHEAD_OFFSET_OVERRIDE_FRAMES: Optional[float] = (
    float(os.environ["QC_LOOKAHEAD_FRAMES"]) if os.environ.get("QC_LOOKAHEAD_FRAMES") else None
)

# Blank attribution inside the CTC trellis path (on by default so trailing blanks belong
# to the preceding phoneme until the next phoneme onset, preventing ~175 ms early word ends;
# set QC_HELD_ATTR=0 to preserve raw emitted phoneme end times).
CTC_HELD_BLANK_ATTRIBUTION: bool = (
    os.environ.get("QC_HELD_ATTR", "1") != "0"
)

PAUSE_OVERLAP_MIN_S: float = 0.06            # minimum overlap to bind a gap to a VAD pause
PAUSE_MATCH_MIN_DURATION_S: float = 0.15     # ... or the pause is at least this long


# ==============================================================================
# 6. UNIFIED TAJWEED ACOUSTIC SILENCE & PAUSE ENGINE (VAD)
# ==============================================================================
VAD_BACKEND: str = "silero_dual_check"      # "energy" or "silero_dual_check"
VAD_SILERO_THRESHOLD: float = 0.45          # Silero speech onset probability threshold
VAD_MADD_PERIODICITY_TH: float = 0.45       # Normalized autocorrelation peak for held Madd ("ييييي")
VAD_MADD_MIN_ENERGY_DB: float = -38.0       # Minimum floor dB for held letter detection
VAD_MIN_PAUSE_S: float = 0.20               # Natural Waqf pause threshold (seconds)
VAD_SAKT_MIN_PAUSE_S: float = 0.16          # Sakt pause detection threshold (seconds)
VAD_CLOSURE_MAX_S: float = 0.14             # Max intra-word stop closure / Qalqalah bridge (seconds)
VAD_ADAPTIVE: bool = True                   # Dynamic noise-floor adaptation
VAD_ONSET_DB: float = -35.0                 # Fallback speech onset energy threshold (dB)
VAD_OFFSET_DB: float = -42.0                # Fallback speech offset energy threshold (dB)
VAD_HANGOVER_S: float = 0.08                # 80ms hangover buffer
VAD_MAX_PAD_S: float = 0.25                 # 250ms clean silence margin on both sides of each segment
VAD_PREROLL_S: float = 0.20                 # 200ms pre-roll margin

RESET_ENCODER_ON_SILENCE: bool = True       # Encoder state reset at Waqf boundaries


# ==============================================================================
# 7. SPEECH RECOVERY CONTROLS (INTRA-SEGMENT HOLE RE-TRANSCRIPTION)
# ==============================================================================
ENABLE_SPEECH_RECOVERY: bool = True          # Targeted re-transcription of severe deletion holes
SPEECH_RECOVERY_MODE: str = "legacy"             # "legacy" (default, exact original -55dB brute-force), "adaptive" (VAD noise floor), or "off"
SPEECH_RECOVERY_MIN_HOLE_DURATION_S: float = 1.40  # Minimum gap duration to inspect
SPEECH_RECOVERY_PADDING_PRE_S: float = 0.16        # 160ms pre-roll for causal conv states ramp-up
SPEECH_RECOVERY_PADDING_POST_S: float = 0.24       # 240ms flush padding for trailing vowels
SPEECH_RECOVERY_MIN_PHONEMES_IN_GAP: int = 2       # Minimum tokens to accept recovered speech

# Recovery seam tolerances (seconds / dB). "legacy" keeps the original brute-force
# energy gate; "adaptive" gates on the VAD noise floor instead.
RECOVERY_LEGACY_ENERGY_DB: float = -55.0
RECOVERY_ENERGY_MARGIN_DB: float = 4.0
RECOVERY_FALLBACK_ENERGY_DB: float = -38.0
RECOVERY_PEAK_EDGE_TOLERANCE_S: float = 0.08
RECOVERY_DEDUP_WINDOW_S: float = 0.20

# A segment-local token whose start is this far past the segment end is a flush
# artefact from the streaming tail, not a real letter.
SEGMENT_TOKEN_EDGE_TOLERANCE_S: float = 0.40


# ==============================================================================
# 8. RUNTIME CONCURRENCY
# ==============================================================================
NUM_SEGMENT_WORKERS: int = 1
