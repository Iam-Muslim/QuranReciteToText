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

# High-resolution energy envelope used for onset/decay evidence in the aligner.
# The envelope is analysis only: it never creates a timestamp, it only decides how far
# a letter's own voicing extends.
ENERGY_HOP_S: float = FBANK_SHIFT_S          # 10 ms analysis hop
ENERGY_WINDOW_S: float = 2.0 * FBANK_SHIFT_S # 20 ms analysis window
ENERGY_SPEECH_TH_MAX_DB: float = -26.0       # never call louder-than-this frames silence
ENERGY_SPEECH_TH_MARGIN_DB: float = 4.0      # speech threshold = noise floor + margin
ENERGY_SPEECH_TH_FLOOR_DB: float = -46.0     # ... clamped to this floor
ENERGY_SPEECH_TH_FALLBACK_DB: float = -38.0  # used when the envelope is unavailable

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

# Pause-cut search tolerances (seconds / dB). The cut itself always comes from the
# VAD interval; these values only bound where it is allowed to be searched.
MATCHER_PAUSE_SEARCH_AHEAD_S: float = 0.50
MATCHER_PAUSE_SEARCH_BACK_S: float = 1.00
MATCHER_PAUSE_SHALLOW_MAX_DB: float = -30.0
MATCHER_PAUSE_SHALLOW_MAX_S: float = 0.35
MATCHER_PAUSE_RAW_MARGIN_S: float = 0.08
MATCHER_PAUSE_RAW_CONTAIN_MARGIN_S: float = 0.12
MATCHER_PAUSE_GEOMETRIC_MARGIN_S: float = 0.04
MATCHER_PAUSE_INTERVAL_MARGIN_S: float = 0.15
MATCHER_REPETITION_MIN_GAP_S: float = 0.20
MATCHER_WASL_MAX_GAP_S: float = 0.280       # join smaller Wasl gaps at their midpoint
MATCHER_WORD_BOUNDARY_TOLERANCE_S: float = 0.05
MATCHER_GEMINATE_MIN_S: float = 0.25        # minimum span to treat a geminate as shared
MATCHER_ASSIM_MIN_HOLD_S: float = 0.12      # minimum held nasal/geminate to move to word 1
MATCHER_IDGHAM_WAW_YAA_MIN_S: float = 0.15
MATCHER_IKHFA_SHAFAWI_MIN_S: float = 0.30
MATCHER_PROCLITIC_MIN_S: float = 0.50


# ==============================================================================
# 4. PHASE 3A SURAH DISCOVERY & DETECTOR TUNING
# ==============================================================================
DETECTOR_ERROR_RATIO: float = 0.20          # Max Myers bit-parallel error tolerance for global detection
DETECTOR_MIN_PHONEMES: int = 12             # Minimum phonemes required to trigger detection probe


# ==============================================================================
# 5. PHASE 2 CTC FORCED ALIGNMENT TUNING
# ==============================================================================
# Blank prior in the trellis. Lowered 1.8 -> 0.5 after held-blank attribution made the
# path's camping in a token state pure harm (it swallowed the next letter's onset):
# measured mean MAE 83.4/90.2 ms -> 81.5/88.5 ms on surahs 78 + 69, same >200 ms count.
CTC_BLANK_PENALTY: float = float(os.environ.get("QC_BLANK_PENALTY", 0.5))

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
# centre. Measured, not guessed: benchmark/timing_audit.py --lookahead sweep on surah 78
# (78 interior words) gave 6.625 frames / 265 ms as the zero-bias anchor (interior word
# dStart p50 0.0 ms, dEnd p50 0.0 ms) against 7.625 frames (dStart p50 -38.5 ms).
ENCODER_ANCHOR_MEASURED_CORRECTION_FRAMES: float = -1.0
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

# Held-blank attribution inside the CTC trellis path.
# A held letter emits its peak and then blanks, so the model output looks like
# "A B ...... C ...... D". A blank run is the HOLD of a hold-capable letter:
#   - if the PRECEDING letter is hold-capable (B, C above), the run after it is its hold;
#   - if the INCOMING letter is hold-capable but the outgoing one is not (a geminate or
#     ghunnah peak fires at the END of its hold), the run opens the incoming letter;
#   - when both are hold-capable, the model's own posterior crossing decides the
#     handover - no invented fraction is used.
# VAD pauses keep their own frames; the relative energy cap trims blank time that is
# silence rather than phonation.
CTC_HELD_BLANK_ATTRIBUTION: bool = (
    os.environ.get("QC_HELD_ATTR", "1") != "0"
)
# Whether the extended hold end also becomes the boundary between the two letters.
# Off keeps the acoustic fusion (emission crossing + energy onset) for the boundary
# while the letter still owns the held blank time.
CTC_HELD_EXTEND_BOUNDARY: bool = (
    os.environ.get("QC_HELD_BOUNDARY", "1") != "0"
)

# Per-class letter span limits, in 40 ms encoder frames.
# Order matches the AcousticAnchorType enum:
#   (SUSTAINED_HOLD, GEMINATE_CLOSURE, BURST_RELEASE, STANDARD_CV)
#
# FLOORS: a letter cannot be shorter than this. One-frame letters are the model emitting
# a single peak for a stop or a shaddah onset (e.g. the ت of سُبَاتًۭا, the م of مِّن);
# with a 40 ms floor they collapse to a point and the next boundary has nothing to sit on.
# (Hard per-class hold ceilings were tried and measured worse: a CV letter legitimately
# holds 100-250 ms, so a fixed frame cap simply moved the boundary ~90 ms early. The
# voicing cap below is the same idea done with a relative, non-arbitrary criterion.)
CTC_MIN_LETTER_FRAMES_BY_CLASS: tuple = tuple(
    float(_v) for _v in (os.environ.get("QC_MIN_LETTER") or "2,2,1,1").split(",")
)

# Interior word-boundary fusion (Wasl connected speech, voiced transitions).
# How much each signal contributes to the boundary between two adjacent tokens:
#   1st = trellis path-switch frame  (model's own acoustic decision point)
#   2nd = measured 10ms onset from the RMS energy envelope (traced back from the peak)
#   3rd = legacy heuristic (emission peak - lead time) kept for stability
# Weights must sum to 1.0. Set all three to e.g. (0.0, 0.0, 1.0) to restore pure legacy behavior.
# Tuned by A/B benchmark on surah 50 (373 words vs QUD GT): (0.45,0.30,0.25) beat legacy
# start MAE 86.0->81.8ms, start p95 213->175ms, end median 60->55ms.
INTERIOR_BOUNDARY_WEIGHTS: tuple = (0.45, 0.30, 0.25)

# How far back from the incoming letter's emission the acoustic onset trace may look.
# "gap" = the whole interval since the previous letter's own boundary (no constant at all);
# a number = a fixed look-back in seconds. The fixed look-back is what kept 11 ayah-initial
# words on surah 78 265-891 ms late: a long hold's CTC emission fires mid-hold, so its true
# onset lies further back than any fixed window and the boundary could not reach it.
INTERIOR_ONSET_WINDOW: str = os.environ.get("QC_ONSET_WIN", "gap")

# Aligner boundary evidence windows (seconds / frames / dB). These only bound the
# acoustic trace; they do not invent a boundary.
TOKEN0_ONSET_LOOKBACK_S: float = 0.600       # first letter: how far back to trace its onset
PAUSE_OVERLAP_MIN_S: float = 0.06            # minimum overlap to bind a gap to a VAD pause
PAUSE_MATCH_MIN_DURATION_S: float = 0.15     # ... or the pause is at least this long
PAUSE_LOCAL_TH_MARGIN_DB: float = 4.0        # local speech threshold above pause valley
PAUSE_LOCAL_TH_FLOOR_DB: float = -45.0
CTC_LEAD_FRAMES_STANDARD: int = 2            # boundary lead before a standard CV peak
CTC_LEAD_FRAMES_GEMINATE: int = 3            # ... before a geminate/closure peak
CTC_BOUNDARY_PEAK_MARGIN_FRAMES: float = 0.5 # keep the boundary before the next peak


# Duration prior in the CTC trellis (Phase 2 only; does not affect matching).
# While a token state "stays" the path pays LAMBDA*(age - MU) per stay frame, where MU is
# the expected occupancy in 40ms frames for that Tajweed class. Blank/waqf states exempt.
# Order of MU tuple: (SUSTAINED_HOLD, GEMINATE_CLOSURE, BURST_RELEASE, STANDARD_CV).
# Set LAMBDA = 0.0 (or ENABLED = False) to restore the legacy no-prior trellis.
CTC_DURATION_PRIOR_ENABLED: bool = True
CTC_DURATION_PRIOR_LAMBDA: float = 0.0   # 0.15-0.40 tested: neutral on surah-50 bench; raise to activate
CTC_DURATION_PRIOR_MU_FRAMES: tuple = (15.0, 2.0, 2.0, 3.0)

# Sub-frame emission-crossing refinement (Phase 2): interpolate the logprob crossing
# between adjacent phonemes inside their shared 40ms switch frame, when both tokens
# differ. Bypassing raw_starts frame-quantization; the fuser still blends with the
# energy onset trace and the legacy anchor, so a poor crossing cannot dominate.
EMISSION_CROSSING_REFINEMENT: bool = True

# Minimum raw-boundary gap (seconds) treated as an acoustic micro-pause (Sakt/breath)
# inside connected phrases. Legacy behavior: 0.28. Lowering to the Sakt threshold
# (0.16) lets the energy-traced split handle shorter dips inside phrases instead of
# falling back to the fused heuristic boundary.
MICRO_PAUSE_MIN_GAP_S: float = 0.28   # 0.16 tested: neutral (no raw gaps land in this band)

# Final-token (ayah-end) decay trace: stop when envelope falls REL_DROP_DB below the
# word's own peak energy instead of riding absolute silence (fixes +400-750ms end tails),
# and hard-cap the trace window (was a fixed 0.800s).
FINAL_DECAY_REL_DROP_DB: float = 20.0
FINAL_DECAY_TRACE_MAX_S: float = 3.50
PAUSE_DECAY_REL_DROP_DB: float = 20.0

# Where a boundary is placed when it falls inside a VAD Waqf pause (aligner-side only).
#   "cut"   legacy: both sides snap to the pause's optimal cut point, a point INSIDE the
#           silence. Measured on surah 78: starts that land there come out -113 ms early
#           (the cut sits ~half a pause before the next word's audible onset) and ends that
#           land there come out +448 ms late (the cut sits inside the decay).
#   "start" end snaps to the silence onset; start still snaps to the cut point.
#   "edge"  both sides snap to the physical edges of the pause: end = silence onset,
#           start = speech resume. Least artificial: no arbitrary point inside the silence.
# QC_CLAMP overrides for a sweep.
PAUSE_END_CLAMP_MODE: str = os.environ.get("QC_CLAMP", "edge")

# A letter must not outlive its own voicing. After all boundary decisions, each letter's end
# is trimmed to the point where the 10 ms energy envelope has fallen PAUSE_DECAY_REL_DROP_DB
# below that letter's own peak - the same relative criterion the pause traces already use, so
# no new number is invented. Without it, held-blank attribution hands a letter the silence
# that follows it: 27 of 134 words on surah 78 ended 600-850 ms late, every one of them a
# tanween madd (اا) or a word-final noon whose tail had absorbed the following gap.
# "all" = every class, "hold" = sustained holds only, "off" = disable.
LETTER_END_VOICING_CAP: str = os.environ.get("QC_END_CAP", "hold")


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

# Maximum time (seconds) a word/phoneme end may be extended when snapping it to a
# detected VAD cut. A reciter can hold a waqf/breath for many seconds; without a cap
# the last phoneme of the preceding word inherits that entire silence. 6 s is a
# starting value, not a recitation rule - override with QC_VAD_END_SNAP_MAX_S.
VAD_END_SNAP_MAX_S: float = float(os.environ.get("QC_VAD_END_SNAP_MAX_S", "6.0"))

RESET_ENCODER_ON_SILENCE: bool = True       # Encoder state reset at Waqf boundaries
SUBSEGMENT_MIN_PAUSE_S: float = 0.25        # Minimum pause duration (seconds) to split Ayah into Subsegment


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
RECOVERY_MIN_TOKEN_S: float = 0.02

# A segment-local token whose start is this far past the segment end is a flush
# artefact from the streaming tail, not a real letter.
SEGMENT_TOKEN_EDGE_TOLERANCE_S: float = 0.40


# ==============================================================================
# 8. RUNTIME CONCURRENCY
# ==============================================================================
NUM_SEGMENT_WORKERS: int = 1
