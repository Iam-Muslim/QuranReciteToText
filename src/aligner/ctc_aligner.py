"""Phase 2: CTC Viterbi Trellis Forced Alignment Engine.

Ultra-fast, high-precision acoustic forced alignment with Zipformer lookahead compensation,
canonical Tajweed sonorant handling, adaptive Viterbi trellising, and JIT-accelerated audio features.
"""

from __future__ import annotations

import math
from enum import IntEnum
from typing import Optional, List, Dict, Tuple, Callable
import numpy as np

import config
from config import (
    BLANK_ID,
    VOCAB_SIZE,
    SAMPLE_RATE,
    FRAME_RATE,
    FRAME_STEP,
    CTC_BLANK_PENALTY,
    LOOKAHEAD_OFFSET_FRAMES,
)
from src.models import PhonemeToken, PauseInterval


class AcousticAnchorType(IntEnum):
    """Domain-agnostic acoustic anchor behavior across CTC neural emission peaks:
    - SUSTAINED_HOLD: Right-anchored active speech hold (Madd/Ghunnah/long vowels).
    - GEMINATE_CLOSURE: Consonant occlusion before peak, release at/post peak (Shaddah).
    - BURST_RELEASE: Plosive closure release with acoustic echo tail (Qalqalah/stops).
    - STANDARD_CV: Syllabic unit with onset articulation near peak and vowel decay post-peak.
    """
    SUSTAINED_HOLD = 0
    GEMINATE_CLOSURE = 1
    BURST_RELEASE = 2
    STANDARD_CV = 3


_MADD_GHUNNAH_SUBS = ('اا', 'ۦۦ', 'ۥۥ', 'ممم', 'ننن', 'ںںں', '۾۾۾', 'ييي', 'ووو')
_MADD_GHUNNAH_EXACT = {'ں', '۾', 'ۥ', 'ۦ'}
_IDGHAM_INTO_NEXT_SUBS = ('ووو', 'ييي')


def default_quran_token_classifier(tok: str) -> AcousticAnchorType:
    """Classifies Quranic/Arabic phoneme tokens into physical acoustic anchor behaviors."""
    if 'ڇ' in tok:
        return AcousticAnchorType.BURST_RELEASE
    if any(m in tok for m in _MADD_GHUNNAH_SUBS) or tok in _MADD_GHUNNAH_EXACT:
        return AcousticAnchorType.SUSTAINED_HOLD
    base = [c for c in tok if c not in ('َ', 'ُ', 'ِ', 'ْ', 'ّ', 'ـ')]
    if len(base) >= 2 and base[0] == base[1]:
        return AcousticAnchorType.GEMINATE_CLOSURE
    return AcousticAnchorType.STANDARD_CV


def _get_pause_span(p: PauseInterval) -> Tuple[float, float, float, float]:
    """Extracts (start_sec, end_sec, cut_point, duration_sec) from a pause interval."""
    s = float(getattr(p, "start_sec", getattr(p, "start", 0.0)))
    e = float(getattr(p, "end_sec", getattr(p, "end", 0.0)))
    cut = float(getattr(p, "optimal_cut_point", getattr(p, "cut_point", (s + e) * 0.5)))
    dur = float(getattr(p, "duration_sec", getattr(p, "duration", e - s)))
    return s, e, cut, dur


def _compute_frame_db(audio_pcm: Optional[np.ndarray]) -> Tuple[Optional[np.ndarray], float]:
    """Computes the high-resolution RMS dB envelope and speech threshold from PCM.

    All geometry comes from config (10 ms hop / 20 ms window by default); the
    threshold is the same relative noise-floor rule the VAD uses.
    """
    hop_s = float(getattr(config, "ENERGY_HOP_S", 0.010))
    win_s = float(getattr(config, "ENERGY_WINDOW_S", 0.020))
    fallback = float(getattr(config, "ENERGY_SPEECH_TH_FALLBACK_DB", -38.0))
    f_hop = max(1, int(round(hop_s * SAMPLE_RATE)))
    f_len = max(f_hop, int(round(win_s * SAMPLE_RATE)))
    if audio_pcm is None or len(audio_pcm) < f_len:
        return None, fallback
    n_frames = (len(audio_pcm) - f_len) // f_hop
    if n_frames <= 0:
        return None, fallback
    strided = np.lib.stride_tricks.sliding_window_view(audio_pcm[:n_frames * f_hop + f_len], f_len)[::f_hop]
    rms_arr = np.sqrt(np.mean(strided ** 2, axis=-1))
    frame_db = 20.0 * np.log10(np.maximum(1e-5, rms_arr))
    noise_floor = float(np.percentile(frame_db, 2))
    speech_th_db = min(
        float(getattr(config, "ENERGY_SPEECH_TH_MAX_DB", -26.0)),
        max(
            noise_floor + float(getattr(config, "ENERGY_SPEECH_TH_MARGIN_DB", 4.0)),
            float(getattr(config, "ENERGY_SPEECH_TH_FLOOR_DB", -46.0)),
        ),
    )
    return frame_db, speech_th_db


def _trace_speech_onset_backward(
    frame_db_10ms: Optional[np.ndarray],
    pk_sec: float,
    earliest_sec: float,
    speech_th_db: float,
    default_sec: float,
) -> float:
    """Traces backwards in 10ms steps to detect true physical speech onset."""
    if frame_db_10ms is None or pk_sec <= 0.0:
        return default_sec

    hop_s = float(getattr(config, "ENERGY_HOP_S", 0.010))
    pk_idx = min(int(round(pk_sec / hop_s)), len(frame_db_10ms) - 1)
    earliest_idx = max(0, int(round(earliest_sec / hop_s)))
    if pk_idx <= earliest_idx:
        return default_sec

    onset_idx = pk_idx
    dip_count = 0
    for t in range(pk_idx, earliest_idx - 1, -1):
        if frame_db_10ms[t] >= speech_th_db:
            onset_idx = t
            dip_count = 0
        else:
            dip_count += 1
            if dip_count > 3:
                break
    return float(onset_idx * hop_s)


def _trace_speech_decay_forward(
    frame_db_10ms: Optional[np.ndarray],
    pk_sec: float,
    latest_sec: float,
    speech_th_db: float,
    default_sec: float,
    rel_drop_db: float = 0.0,
) -> float:
    """Traces forwards in 10ms steps to detect sound decay into pause."""
    if frame_db_10ms is None:
        return default_sec

    hop_s = float(getattr(config, "ENERGY_HOP_S", 0.010))
    pk_idx = int(round(pk_sec / hop_s))
    latest_idx = min(int(round(latest_sec / hop_s)), len(frame_db_10ms))
    if pk_idx >= latest_idx:
        return default_sec

    decay_th_db = speech_th_db
    if rel_drop_db > 0.0 and 0 <= pk_idx < len(frame_db_10ms):
        decay_th_db = max(speech_th_db, float(frame_db_10ms[pk_idx]) - rel_drop_db)

    decay_idx = pk_idx
    dip_count = 0
    for t in range(pk_idx + 1, latest_idx):
        if frame_db_10ms[t] >= decay_th_db:
            decay_idx = t + 1
            dip_count = 0
        else:
            dip_count += 1
            if dip_count > 3:
                break
    return float(decay_idx * hop_s)


try:
    from numba import njit
except ImportError:
    def njit(*args, **kwargs):
        def decorator(func):
            return func
        return decorator


@njit(fastmath=True, cache=True)
def _ctc_viterbi_forward(
    lp: np.ndarray,
    s_array: np.ndarray,
    skip_mask: np.ndarray,
    s_base: np.ndarray,
    dur_mu: np.ndarray,
    total_frames: int,
    l: int,
    band_width: int,
    b_id: int,
    blank_penalty: float,
    dur_lambda: float,
) -> Tuple[np.ndarray, np.ndarray]:
    """Unified exact/banded CTC Viterbi Trellis forward pass with duration prior."""
    backtrack = np.zeros((total_frames, band_width), dtype=np.uint8)
    age_prev = np.zeros(l, dtype=np.int32)
    age_curr = np.zeros(l, dtype=np.int32)
    v_prev = np.full(l, -1e30, dtype=np.float32)
    v_curr = np.full(l, -1e30, dtype=np.float32)

    v_prev[0] = lp[0, s_array[0]]
    if l > 1:
        v_prev[1] = lp[0, s_array[1]]
    age_prev[0] = 1
    if l > 1:
        age_prev[1] = 1

    for t in range(1, total_frames):
        base = s_base[t]
        reach_min = max(0, l - 2 * (total_frames - t) - 2)
        reach_max = min(l, 2 * t + 2)
        s_start = max(base, reach_min)
        s_end = min(min(l, base + band_width), reach_max)

        v_curr[max(0, base - 2):min(l, base + band_width + 2)].fill(-1e30)
        age_curr[max(0, base - 2):min(l, base + band_width + 2)].fill(0)

        for s in range(s_start, s_end):
            c0 = v_prev[s]
            c1 = v_prev[s - 1] if s > 0 else -1e30
            c2 = v_prev[s - 2] if (skip_mask[s] == 1 and s >= 2) else -1e30

            max_v = c0
            best_step = 0
            if c1 > max_v:
                max_v = c1
                best_step = 1
            if c2 > max_v:
                max_v = c2
                best_step = 2

            backtrack[t, s - base] = best_step

            if max_v > -1e29:
                tok_class = s_array[s]
                emit = lp[t, tok_class]
                if tok_class == b_id:
                    emit -= blank_penalty
                elif best_step == 0 and s % 2 == 1 and dur_lambda > 0.0:
                    emit -= dur_lambda * (age_prev[s] + 1 - dur_mu[s // 2])
                v_curr[s] = max_v + emit
                age_curr[s] = age_prev[s] + 1 if best_step == 0 else 1

        v_prev, v_curr = v_curr, v_prev
        age_prev, age_curr = age_curr, age_prev

    return backtrack, v_prev


@njit(fastmath=True, cache=True)
def _fast_backtrack_and_extract(
    backtrack: np.ndarray,
    s_base: np.ndarray,
    v_prev: np.ndarray,
    lp: np.ndarray,
    token_ids: np.ndarray,
    total_frames: int,
    l: int,
    band_width: int,
    n: int,
) -> Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """C-speed backtracking and boundary extraction without array allocations in Python."""
    curr_s = l - 1
    if l > 1 and v_prev[l - 2] > v_prev[l - 1]:
        curr_s = l - 2

    if v_prev[curr_s] <= -1e29:
        max_score = -1e30
        for s in range(l - 1, -1, -1):
            if v_prev[s] > max_score:
                max_score = v_prev[s]
                curr_s = s

    state_path = np.empty(total_frames, dtype=np.int32)
    for t in range(total_frames - 1, -1, -1):
        state_path[t] = curr_s
        if t > 0:
            base = s_base[t]
            col = curr_s - base
            if 0 <= col < band_width:
                step = int(backtrack[t, col])
            elif curr_s > base + band_width - 1:
                step = 1
            else:
                step = 0
            curr_s = max(0, curr_s - step)

    raw_starts = np.full(n, -1, dtype=np.int32)
    raw_ends = np.full(n, -1, dtype=np.int32)
    for t in range(total_frames):
        s = state_path[t]
        if s % 2 == 1:
            k = s // 2
            if k < n:
                if raw_starts[k] == -1:
                    raw_starts[k] = t
                raw_ends[k] = t

    peak_frames = np.empty(n, dtype=np.int32)
    peak_confidences = np.empty(n, dtype=np.float32)
    for k in range(n):
        s_f, e_f = raw_starts[k], raw_ends[k]
        tok_id = token_ids[k]
        if s_f != -1:
            best_f = s_f
            max_lp = -1e30
            for f in range(s_f, e_f + 1):
                if state_path[f] == 2 * k + 1:
                    lp_val = lp[f, tok_id]
                    if lp_val > max_lp:
                        max_lp = lp_val
                        best_f = f
            peak_frames[k] = best_f

            runner_up = -1e30
            for c in range(lp.shape[1]):
                if c != tok_id:
                    v = lp[best_f, c]
                    if v > runner_up:
                        runner_up = v
            diff = max_lp - runner_up
            peak_confidences[k] = diff if diff > 0.1 else 0.1
        else:
            peak_frames[k] = -1
            peak_confidences[k] = 0.5

    return raw_starts, raw_ends, peak_frames, peak_confidences


def warmup_aligner_jit() -> None:
    """Pre-compiles JIT functions with dummy arrays so first audio run is instant."""
    try:
        lp = np.zeros((2, 251), dtype=np.float32)
        s_arr = np.zeros(3, dtype=np.int32)
        sk_m = np.zeros(3, dtype=np.uint8)
        s_b = np.zeros(2, dtype=np.int32)
        d_mu = np.zeros(1, dtype=np.float32)
        bt, vp = _ctc_viterbi_forward(lp, s_arr, sk_m, s_b, d_mu, 2, 3, 3, 250, 0.5, 0.0)
        _fast_backtrack_and_extract(bt, s_b, vp, lp, np.array([1], dtype=np.int32), 2, 3, 3, 1)
    except Exception:
        pass


class CtcViterbiAligner:
    """Exact dynamic programming Viterbi Trellis alignment over acoustic emission logprobs."""
    default_blank_id: int = BLANK_ID   # from tokens.txt ("<blank>")
    frame_rate: float = FRAME_RATE     # 25.0 Hz (40 ms per frame)
    frame_step: float = FRAME_STEP     # 0.040 s
    vocab_size: int = VOCAB_SIZE       # number of lines in tokens.txt

    @classmethod
    def align_phonemes(
        cls,
        target_phonemes: List[PhonemeToken],
        audio_duration: float,
        token2id: Dict[str, int],
        logprobs_matrix: Optional[np.ndarray],
        num_frames: Optional[int] = None,
        custom_blank_id: Optional[int] = None,
        pause_intervals: Optional[List[PauseInterval]] = None,
        audio_pcm: Optional[np.ndarray] = None,
        token_classifier: Optional[Callable[[str], AcousticAnchorType]] = None,
    ) -> List[PhonemeToken]:
        """Performs exact DP Viterbi forced alignment with Tajweed acoustic modeling."""
        if not target_phonemes:
            return []

        b_id = custom_blank_id if custom_blank_id is not None else token2id.get("<blank>", token2id.get("<blk>", token2id.get("_", cls.default_blank_id)))
        n = len(target_phonemes)

        lp = logprobs_matrix
        if lp is not None and lp.ndim == 2:
            total_frames = lp.shape[0] if num_frames is None else num_frames
            vocab_width = lp.shape[1]
        elif lp is not None and lp.ndim == 1:
            # The model's output width is authoritative; fall back to tokens.txt only
            # when the caller did not provide a frame count to divide by.
            vocab_width = (len(lp) // int(num_frames)) if num_frames else cls.vocab_size
            total_frames = (len(lp) // vocab_width) if num_frames is None else num_frames
            lp = lp.reshape(-1, vocab_width)
        else:
            vocab_width = cls.vocab_size
            total_frames = int(math.ceil(audio_duration * cls.frame_rate)) if num_frames is None else num_frames

        # The model's output grid is fixed at FRAME_STEP (40 ms). Dividing the audio
        # duration by the frame count rescales that grid to the container length and
        # introduces a cumulative drift; timestamps are clamped to audio_duration at
        # output instead.
        actual_frame_step = cls.frame_step

        if lp is None or total_frames <= 0 or lp.shape[0] < total_frames:
            return [
                PhonemeToken(
                    phoneme=p.phoneme, start=p.start, end=p.end, confidence=p.confidence,
                    is_recovered=p.is_recovered, start_frame=p.start_frame,
                    end_frame=p.end_frame, peak_frame=p.peak_frame, peak_timestamp=p.peak_timestamp,
                    raw_start=p.raw_start if p.raw_start is not None else p.start,
                    raw_end=p.raw_end if p.raw_end is not None else p.end,
                )
                for p in target_phonemes
            ]

        # Config pre-fetching (single lookup, zero inner-loop overhead)
        lookahead = float(getattr(config, "LOOKAHEAD_OFFSET_FRAMES", LOOKAHEAD_OFFSET_FRAMES))
        _lookahead_override = getattr(config, "LOOKAHEAD_OFFSET_OVERRIDE_FRAMES", None)
        if _lookahead_override is not None:
            lookahead = float(_lookahead_override)
        held_attr = bool(getattr(config, "CTC_HELD_BLANK_ATTRIBUTION", True))
        blank_penalty = float(getattr(config, "CTC_BLANK_PENALTY", CTC_BLANK_PENALTY))
        clamp_mode = str(getattr(config, "PAUSE_END_CLAMP_MODE", "start"))
        micro_pause_gap = float(getattr(config, "MICRO_PAUSE_MIN_GAP_S", 0.28))
        pause_rel_drop = float(getattr(config, "PAUSE_DECAY_REL_DROP_DB", 14.0))
        final_rel_drop = float(getattr(config, "FINAL_DECAY_REL_DROP_DB", 14.0))
        final_trace_max_s = float(getattr(config, "FINAL_DECAY_TRACE_MAX_S", 3.50))
        w_switch, w_onset, w_prior = getattr(config, "INTERIOR_BOUNDARY_WEIGHTS", (0.45, 0.30, 0.25))
        onset_win_cfg = str(getattr(config, "INTERIOR_ONSET_WINDOW", "0.30")).lower()
        onset_win_s = None if onset_win_cfg == "gap" else float(onset_win_cfg)

        # Vectorized CTC state arrays
        token_ids = np.array([token2id.get(p.phoneme, b_id) for p in target_phonemes], dtype=np.int32)
        l = 2 * n + 1
        s_array = np.full(l, b_id, dtype=np.int32)
        s_array[1::2] = token_ids
        skip_mask = np.zeros(l, dtype=np.uint8)
        if n > 1:
            skip_mask[3::2] = (token_ids[1:] != token_ids[:-1]).astype(np.uint8)

        # Adaptive Trellis Banding
        if l > 512:
            band_width = 512
            pk_frames, pk_states = [], []
            last_pk = -1
            for k in range(n):
                pk = target_phonemes[k].peak_frame
                if pk is not None and pk > last_pk:
                    pk_frames.append(pk)
                    pk_states.append(2 * k + 1)
                    last_pk = pk

            if len(pk_frames) < 2:
                s_guide = np.linspace(0, l - 1, total_frames, dtype=np.int32)
            else:
                s_guide = np.interp(
                    np.arange(total_frames, dtype=np.float64),
                    np.array(pk_frames, dtype=np.float64),
                    np.array(pk_states, dtype=np.float64),
                ).astype(np.int32)
            s_base = np.clip(s_guide - (band_width // 2), 0, max(0, l - band_width)).astype(np.int32)
        else:
            band_width = l
            s_base = np.zeros(total_frames, dtype=np.int32)

        # Token classification & duration prior
        classifier = token_classifier or default_quran_token_classifier
        token_classes = [classifier(target_phonemes[k].phoneme) for k in range(n)]

        dur_lambda = float(getattr(config, "CTC_DURATION_PRIOR_LAMBDA", 0.0)) if getattr(config, "CTC_DURATION_PRIOR_ENABLED", True) else 0.0
        dur_mu = np.zeros(n, dtype=np.float32)
        if dur_lambda > 0.0:
            mu_defaults = getattr(config, "CTC_DURATION_PRIOR_MU_FRAMES", (15.0, 2.0, 2.0, 3.0))
            for i, c in enumerate(token_classes):
                dur_mu[i] = float(mu_defaults[c])

        # Forward Trellis DP
        backtrack, v_prev = _ctc_viterbi_forward(
            lp=lp, s_array=s_array, skip_mask=skip_mask, s_base=s_base,
            dur_mu=dur_mu, total_frames=total_frames, l=l, band_width=band_width,
            b_id=b_id, blank_penalty=blank_penalty, dur_lambda=dur_lambda,
        )

        # Backtracking & Boundary Extraction
        raw_starts, raw_ends, peak_frames, peak_confidences = _fast_backtrack_and_extract(
            backtrack=backtrack, s_base=s_base, v_prev=v_prev, lp=lp,
            token_ids=token_ids, total_frames=total_frames, l=l, band_width=band_width, n=n,
        )

        for k in range(n):
            if raw_starts[k] == -1:
                pk_val = target_phonemes[k].peak_frame
                fb = pk_val if pk_val is not None else int(round(target_phonemes[k].start / actual_frame_step))
                peak_frames[k] = int(np.clip(fb, 0, total_frames - 1))
                peak_confidences[k] = float(target_phonemes[k].confidence)
                raw_starts[k] = raw_ends[k] = peak_frames[k]

        # Held-blank attribution. A blank run is the HOLD of a hold-capable letter:
        #   - "A B ...... C ...... D" with B and C held: the run after B belongs to B
        #     (its voicing follows its peak), the run after C belongs to C.
        #   - When the outgoing letter is a plain CV and the incoming one is a
        #     geminate/ghunnah/burst, the model emits the incoming peak only after its
        #     hold, so the run opens the incoming letter instead.
        #   - When both are hold-capable, the model's own posterior crossing decides
        #     the handover; no fraction is invented.
        # A VAD pause keeps its own frames: the extension never crosses its onset.
        if held_attr and n > 1:
            pause_limits = []
            if pause_intervals:
                for _p in pause_intervals:
                    _p_s = _get_pause_span(_p)[0]
                    pause_limits.append(int(math.floor(_p_s / actual_frame_step + lookahead)))
            hold_classes = (
                int(AcousticAnchorType.SUSTAINED_HOLD),
                int(AcousticAnchorType.GEMINATE_CLOSURE),
                int(AcousticAnchorType.BURST_RELEASE),
            )
            for k in range(n - 1):
                if raw_ends[k] < 0 or raw_starts[k + 1] < 0:
                    continue
                limit = int(min(raw_starts[k + 1], total_frames))
                for pf in pause_limits:
                    if raw_ends[k] < pf < limit:
                        limit = pf
                if limit <= raw_ends[k]:
                    continue

                prev_hold = int(token_classes[k]) in hold_classes
                next_hold = int(token_classes[k + 1]) in hold_classes

                if next_hold and not prev_hold:
                    # The incoming hold begins before its own emission peak.
                    raw_starts[k + 1] = int(raw_ends[k])
                elif prev_hold and next_hold:
                    # Both hold-capable: use the model's handover inside the run.
                    mid = None
                    if lp is not None and lp.ndim == 2:
                        _tk, _tp = int(token_ids[k + 1]), int(token_ids[k])
                        _lo, _hi = int(raw_ends[k]), int(limit)
                        if (_tk != _tp and _tk < lp.shape[1] and _tp < lp.shape[1]
                                and _hi - _lo >= 1):
                            _d = lp[_lo:_hi + 1, _tk] - lp[_lo:_hi + 1, _tp]
                            _win = np.flatnonzero(_d >= 0.0)
                            if _win.size:
                                mid = int(_lo + int(_win[0]))
                    if mid is None:
                        mid = (int(raw_ends[k]) + int(limit)) // 2
                    raw_ends[k] = mid
                else:
                    # Plain CV (or outgoing hold only): the run is the outgoing hold.
                    raw_ends[k] = limit

        # Parabolic Sub-Frame Peak Fitting
        cont_peak_frames = peak_frames.astype(np.float64).copy()
        if lp is not None and lp.ndim == 2:
            for k in range(n):
                pk, tok = peak_frames[k], token_ids[k]
                if 0 < pk < total_frames - 1 and tok < lp.shape[1]:
                    y0, y1, y2 = float(lp[pk - 1, tok]), float(lp[pk, tok]), float(lp[pk + 1, tok])
                    denom = 2.0 * (y0 - 2.0 * y1 + y2)
                    if y1 > y0 and y1 > y2 and denom < -1e-6:
                        cont_peak_frames[k] = pk + float(np.clip((y0 - y2) / denom, -0.5, 0.5))

        # Sub-Frame Emission-Crossing Refinement
        refined_switch_s = None
        if lp is not None and lp.ndim == 2 and getattr(config, "EMISSION_CROSSING_REFINEMENT", True):
            refined_switch_s = np.full(n, np.nan, dtype=np.float64)
            for k in range(1, n):
                tk, tp = int(token_ids[k]), int(token_ids[k - 1])
                if tk == tp or tk >= lp.shape[1] or tp >= lp.shape[1]:
                    continue
                t0 = int(raw_starts[k])
                if t0 < 0:
                    continue
                lo, hi = max(0, t0 - 2), min(total_frames - 1, t0 + 1)
                d = lp[lo:hi + 1, tk] - lp[lo:hi + 1, tp]
                for i in range(len(d) - 1):
                    a, b = float(d[i]), float(d[i + 1])
                    if a < 0.0 <= b:
                        frac = (-a / (b - a)) if (b - a) > 1e-9 else 0.5
                        refined_switch_s[k] = (float(lo + i) + float(np.clip(frac, 0.0, 1.0)) - lookahead) * actual_frame_step
                        break

        # High-Resolution Acoustic Energy Contour
        frame_db_10ms, speech_th_db = _compute_frame_db(audio_pcm)
        # Per-class span floors: a one-frame letter (single CTC peak for a stop release or a
        # shaddah onset) has no room to carry a boundary, so each class gets its own floor.
        _min_frames_by_class = getattr(config, "CTC_MIN_LETTER_FRAMES_BY_CLASS", (2.0, 2.0, 1.0, 1.0))
        min_durs = np.array(
            [max(1.0, float(_min_frames_by_class[int(c)])) for c in token_classes],
            dtype=np.float64,
        ) * actual_frame_step

        s_secs = np.maximum(0.0, (raw_starts - lookahead) * actual_frame_step)
        e_secs = np.maximum(s_secs + min_durs, (raw_ends - lookahead) * actual_frame_step)
        pk_secs = np.maximum(0.0, (cont_peak_frames - lookahead) * actual_frame_step)

        # Token 0 onset
        token0_lookback = float(getattr(config, "TOKEN0_ONSET_LOOKBACK_S", 0.600))
        s_secs[0] = max(0.0, _trace_speech_onset_backward(
            frame_db_10ms=frame_db_10ms,
            pk_sec=pk_secs[0],
            earliest_sec=max(0.0, pk_secs[0] - token0_lookback),
            speech_th_db=speech_th_db,
            default_sec=s_secs[0],
        ))

        # Token Boundaries across Sequence (Waqf vs Wasl)
        for k in range(1, n):
            gap_s_sec, gap_e_sec = e_secs[k - 1], s_secs[k]
            gap_dur = gap_e_sec - gap_s_sec

            matched_pause = None
            if pause_intervals:
                overlap_min = float(getattr(config, "PAUSE_OVERLAP_MIN_S", 0.06))
                pause_min = float(getattr(config, "PAUSE_MATCH_MIN_DURATION_S", 0.15))
                for p in pause_intervals:
                    p_s, p_e, _, p_dur = _get_pause_span(p)
                    if p_s <= gap_e_sec and p_e >= gap_s_sec:
                        overlap = min(gap_e_sec, p_e) - max(gap_s_sec, p_s)
                        if overlap >= overlap_min or p_dur >= pause_min:
                            matched_pause = p
                            break

            c_prev, c_curr = token_classes[k - 1], token_classes[k]

            is_micro_pause = False
            if (
                matched_pause is None
                and gap_dur >= micro_pause_gap
                and c_curr not in (AcousticAnchorType.SUSTAINED_HOLD, AcousticAnchorType.GEMINATE_CLOSURE, AcousticAnchorType.BURST_RELEASE)
                and frame_db_10ms is not None
            ):
                hop_s = float(getattr(config, "ENERGY_HOP_S", 0.010))
                g_idx_s, g_idx_e = int(round(gap_s_sec / hop_s)), int(round(gap_e_sec / hop_s))
                if 0 <= g_idx_s < len(frame_db_10ms) and 0 <= g_idx_e < len(frame_db_10ms) and g_idx_s < g_idx_e:
                    if float(np.min(frame_db_10ms[g_idx_s:g_idx_e + 1])) < speech_th_db:
                        is_micro_pause = True

            if matched_pause is not None or is_micro_pause:
                # ─── WAQF / SAKT PAUSE GAP ───
                p_start_lim = None
                if matched_pause is not None:
                    p_s, p_e, p_cut, _ = _get_pause_span(matched_pause)
                    # Which point of the pause each side is allowed to reach.
                    #   cut   : the pause's own cut point (inside the silence)
                    #   start : silence onset for the end, cut point for the start
                    #   edge  : the physics - end at the silence onset, start at speech resume
                    if clamp_mode == "edge":
                        p_end_lim, p_start_lim = p_s, p_e
                    elif clamp_mode == "cut":
                        p_end_lim = p_cut
                    else:
                        p_end_lim = p_s
                    p_min_db = getattr(matched_pause, "min_energy_db", None)
                    th_margin = float(getattr(config, "PAUSE_LOCAL_TH_MARGIN_DB", 4.0))
                    th_floor = float(getattr(config, "PAUSE_LOCAL_TH_FLOOR_DB", -45.0))
                    local_th = speech_th_db if (p_min_db is None or math.isnan(p_min_db)) else min(speech_th_db, max(p_min_db + th_margin, th_floor))
                else:
                    p_cut = (gap_s_sec + gap_e_sec) * 0.5
                    p_end_lim = p_cut
                    local_th = speech_th_db

                e_secs[k - 1] = max(
                    s_secs[k - 1] + min_durs[k - 1],
                    _trace_speech_decay_forward(
                        frame_db_10ms=frame_db_10ms,
                        pk_sec=pk_secs[k - 1],
                        latest_sec=p_end_lim,
                        speech_th_db=speech_th_db,
                        default_sec=min(p_end_lim, e_secs[k - 1] + 2 * actual_frame_step),
                        rel_drop_db=pause_rel_drop,
                    ),
                )
                earliest_s = max(e_secs[k - 1], p_start_lim if p_start_lim is not None else p_cut)
                s_onset = _trace_speech_onset_backward(
                    frame_db_10ms=frame_db_10ms,
                    pk_sec=pk_secs[k],
                    earliest_sec=earliest_s,
                    speech_th_db=local_th,
                    default_sec=s_secs[k],
                )
                s_secs[k] = max(earliest_s, s_onset)
            else:
                # ─── WASL CONNECTED SPEECH ───
                lead_frames = int(getattr(
                    config,
                    "CTC_LEAD_FRAMES_GEMINATE" if c_curr == AcousticAnchorType.GEMINATE_CLOSURE
                    else "CTC_LEAD_FRAMES_STANDARD",
                    3 if c_curr == AcousticAnchorType.GEMINATE_CLOSURE else 2,
                ))
                lead = lead_frames * actual_frame_step
                min_boundary = max(s_secs[k - 1] + min_durs[k - 1],
                                   pk_secs[k - 1] + min_durs[k - 1] * 0.5)
                target_boundary = pk_secs[k] - lead

                # Held-blank attribution left the two letters contiguous: the CTC switch
                # frame (sub-frame emission crossing when available) IS the boundary, so
                # keep it instead of re-inventing it from the energy envelope.
                if (held_attr and getattr(config, "CTC_HELD_EXTEND_BOUNDARY", True)
                        and gap_s_sec >= gap_e_sec - 1e-9):
                    boundary = s_secs[k]
                    if refined_switch_s is not None:
                        _rs = float(refined_switch_s[k])
                        if not math.isnan(_rs):
                            boundary = max(min_boundary, min(_rs, s_secs[k]))
                    e_secs[k - 1] = boundary
                    s_secs[k] = boundary
                    continue

                if (c_prev == AcousticAnchorType.SUSTAINED_HOLD or
                        c_curr in (AcousticAnchorType.GEMINATE_CLOSURE, AcousticAnchorType.BURST_RELEASE)):
                    boundary = max(min_boundary, min(e_secs[k - 1], target_boundary))
                elif c_curr == AcousticAnchorType.SUSTAINED_HOLD and not any(
                    m in target_phonemes[k].phoneme for m in _IDGHAM_INTO_NEXT_SUBS
                ):
                    boundary = max(min_boundary, min(e_secs[k - 1] + actual_frame_step, target_boundary))
                else:
                    # Voiced-voiced interior transition fusion
                    gap = s_secs[k] - e_secs[k - 1]
                    ref_s = (e_secs[k - 1] + s_secs[k]) * 0.5 if gap > 0 else e_secs[k - 1]
                    prior_sec = max(min_boundary, min(ref_s, target_boundary))

                    switch_sec = s_secs[k]
                    if refined_switch_s is not None:
                        _rs = float(refined_switch_s[k])
                        if not math.isnan(_rs):
                            switch_sec = _rs

                    if frame_db_10ms is not None:
                        _earliest = min_boundary if onset_win_s is None \
                            else max(s_secs[k] - onset_win_s, min_boundary)
                        onset_sec = _trace_speech_onset_backward(
                            frame_db_10ms=frame_db_10ms,
                            pk_sec=pk_secs[k],
                            earliest_sec=_earliest,
                            speech_th_db=speech_th_db,
                            default_sec=switch_sec,
                        )
                        boundary = w_switch * switch_sec + w_onset * onset_sec + w_prior * prior_sec
                    else:
                        tot_w = w_switch + w_prior
                        boundary = (w_switch * switch_sec + w_prior * prior_sec) / (tot_w if tot_w > 0.0 else 1.0)
                    boundary = max(min_boundary, min(boundary, target_boundary))

                # Closure onset pull was pulling boundaries ~100ms too early into pre-voicing dips:
                # Retain the fused acoustic boundary (switch frame + energy onset + prior) instead of forcing to earliest dip.

                # Hard invariant: retain the configured margin before the emission peak.
                peak_margin = float(getattr(config, "CTC_BOUNDARY_PEAK_MARGIN_FRAMES", 0.5))
                boundary = min(boundary, max(min_boundary, pk_secs[k] - actual_frame_step * peak_margin))
                e_secs[k - 1] = boundary
                s_secs[k] = boundary

        # Final Token Offset Decay
        e_secs[n - 1] = max(
            s_secs[n - 1] + min_durs[n - 1],
            _trace_speech_decay_forward(
                frame_db_10ms=frame_db_10ms,
                pk_sec=pk_secs[n - 1],
                latest_sec=min(audio_duration, pk_secs[n - 1] + final_trace_max_s),
                speech_th_db=speech_th_db,
                default_sec=min(audio_duration, e_secs[n - 1] + 2 * actual_frame_step),
                rel_drop_db=final_rel_drop,
            ),
        )

        # A letter cannot outlive its own voicing: trim each end where the envelope has fallen
        # rel_drop below that letter's own peak. Held-blank attribution otherwise hands the
        # letter the silence after it, which is what made 600-850 ms late word ends.
        cap_mode = str(getattr(config, "LETTER_END_VOICING_CAP", "all")).lower()
        if cap_mode != "off" and frame_db_10ms is not None:
            cap_classes = (int(AcousticAnchorType.SUSTAINED_HOLD),) if cap_mode == "hold" \
                else (0, 1, 2, 3)
            for k in range(n):
                if int(token_classes[k]) not in cap_classes or e_secs[k] <= pk_secs[k]:
                    continue
                capped = _trace_speech_decay_forward(
                    frame_db_10ms=frame_db_10ms,
                    pk_sec=pk_secs[k],
                    latest_sec=e_secs[k],
                    speech_th_db=speech_th_db,
                    default_sec=e_secs[k],
                    rel_drop_db=pause_rel_drop,
                )
                if capped < e_secs[k]:
                    e_secs[k] = max(s_secs[k] + min_durs[k], capped)

        # Pause protection: enforce click-free cut point boundary between phrases
        if pause_intervals:
            for p in pause_intervals:
                p_s, p_e, p_cut, _ = _get_pause_span(p)
                if p_e <= p_s:
                    continue
                pre_pause_clamp = p_cut if clamp_mode == "cut" else p_s
                # A letter whose start landed inside the pause starts when speech resumes.
                start_snap = p_e if clamp_mode == "edge" else p_cut
                for k in range(n):
                    if s_secs[k] < p_cut < e_secs[k]:
                        e_secs[k] = max(s_secs[k] + min_durs[k], pre_pause_clamp)
                    elif p_s <= s_secs[k] < start_snap:
                        s_secs[k] = start_snap
                        if e_secs[k] <= s_secs[k]:
                            e_secs[k] = s_secs[k] + min_durs[k]

        # Strict forward and backward monotonicity (Zero Overlap Guaranteed!)
        for k in range(1, n):
            if s_secs[k] < e_secs[k - 1]:
                s_secs[k] = e_secs[k - 1]
            if e_secs[k] < s_secs[k] + min_durs[k]:
                e_secs[k] = s_secs[k] + min_durs[k]

        for k in range(n - 2, -1, -1):
            if e_secs[k] > s_secs[k + 1]:
                e_secs[k] = s_secs[k + 1]
            if s_secs[k] > e_secs[k] - min_durs[k]:
                s_secs[k] = max(0.0, e_secs[k] - min_durs[k])

        # Output PhonemeToken construction
        aligned: List[PhonemeToken] = []
        for i in range(n):
            s_final = float(min(audio_duration, max(0.0, s_secs[i])))
            e_final = float(min(audio_duration, max(s_final + min_durs[i], e_secs[i])))
            pk_final = float(min(audio_duration, max(s_final, min(e_final, pk_secs[i]))))
            p_orig = target_phonemes[i]

            aligned.append(
                PhonemeToken(
                    phoneme=p_orig.phoneme,
                    start=round(s_final, 3),
                    end=round(e_final, 3),
                    confidence=round(float(peak_confidences[i]), 2),
                    is_recovered=p_orig.is_recovered,
                    start_frame=int(round(s_final / actual_frame_step)),
                    end_frame=int(round(e_final / actual_frame_step)),
                    peak_frame=int(peak_frames[i]),
                    peak_timestamp=round(pk_final, 3),
                    raw_start=p_orig.raw_start if p_orig.raw_start is not None else p_orig.start,
                    raw_end=p_orig.raw_end if p_orig.raw_end is not None else p_orig.end,
                )
            )

        return aligned
