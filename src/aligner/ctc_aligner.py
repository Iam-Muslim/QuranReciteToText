"""Phase 2: CTC Viterbi Trellis Forced Alignment Engine.

Ultra-fast forced alignment with Zipformer lookahead compensation and adaptive Viterbi trellising.
"""

from __future__ import annotations

import math
from typing import Optional, List, Dict, Tuple
import numpy as np

import config
from config import (
    BLANK_ID,
    VOCAB_SIZE,
    FRAME_RATE,
    FRAME_STEP,
    CTC_BLANK_PENALTY,
    LOOKAHEAD_OFFSET_FRAMES,
)
from src.models import PhonemeToken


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
    total_frames: int,
    l: int,
    band_width: int,
    b_id: int,
    blank_penalty: float,
) -> Tuple[np.ndarray, np.ndarray]:
    """Unified exact/banded CTC Viterbi Trellis forward pass."""
    backtrack = np.zeros((total_frames, band_width), dtype=np.uint8)
    v_prev = np.full(l, -1e30, dtype=np.float32)
    v_curr = np.full(l, -1e30, dtype=np.float32)

    v_prev[0] = lp[0, s_array[0]]
    if l > 1:
        v_prev[1] = lp[0, s_array[1]]

    for t in range(1, total_frames):
        base = s_base[t]
        reach_min = max(0, l - 2 * (total_frames - t) - 2)
        reach_max = min(l, 2 * t + 2)
        s_start = max(base, reach_min)
        s_end = min(min(l, base + band_width), reach_max)

        v_curr[max(0, base - 2):min(l, base + band_width + 2)].fill(-1e30)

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
                v_curr[s] = max_v + emit

        v_prev, v_curr = v_curr, v_prev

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
                raw_ends[k] = t + 1

    peak_frames = np.empty(n, dtype=np.int32)
    peak_confidences = np.empty(n, dtype=np.float32)
    for k in range(n):
        s_f, e_f = raw_starts[k], raw_ends[k]
        tok_id = token_ids[k]
        if s_f != -1:
            best_f = s_f
            max_lp = -1e30
            for f in range(s_f, e_f):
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
        bt, vp = _ctc_viterbi_forward(lp, s_arr, sk_m, s_b, 2, 3, 3, 250, 0.5)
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
    ) -> List[PhonemeToken]:
        """Performs exact DP Viterbi forced alignment over emission logprobs."""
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
        # Vectorized CTC state arrays
        token_ids = np.array([token2id.get(p.phoneme, b_id) for p in target_phonemes], dtype=np.int32)
        l = 2 * n + 1
        s_array = np.full(l, b_id, dtype=np.int32)
        s_array[1::2] = token_ids
        skip_mask = np.zeros(l, dtype=np.uint8)
        if n > 1:
            skip_mask[3::2] = (token_ids[1:] != token_ids[:-1]).astype(np.uint8)

        # Exact DP Viterbi Trellis when within memory budget (250M cells covers >10 min audio).
        # Only band very extreme multi-hour inputs, and retry unbanded if any state is missed.
        max_exact_cells = 250_000_000
        if total_frames * l <= max_exact_cells:
            band_width = l
            s_base = np.zeros(total_frames, dtype=np.int32)
        else:
            band_width = max(1024, min(l, max_exact_cells // max(1, total_frames)))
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

        # Forward Trellis DP
        backtrack, v_prev = _ctc_viterbi_forward(
            lp=lp, s_array=s_array, skip_mask=skip_mask, s_base=s_base,
            total_frames=total_frames, l=l, band_width=band_width,
            b_id=b_id, blank_penalty=blank_penalty,
        )

        # Backtracking & Boundary Extraction
        raw_starts, raw_ends, peak_frames, peak_confidences = _fast_backtrack_and_extract(
            backtrack=backtrack, s_base=s_base, v_prev=v_prev, lp=lp,
            token_ids=token_ids, total_frames=total_frames, l=l, band_width=band_width, n=n,
        )

        # If a banded pass missed any state, widen to exact unbanded DP instead of using fallbacks
        if band_width < l and np.any(raw_starts == -1):
            band_width = l
            s_base = np.zeros(total_frames, dtype=np.int32)
            backtrack, v_prev = _ctc_viterbi_forward(
                lp=lp, s_array=s_array, skip_mask=skip_mask, s_base=s_base,
                total_frames=total_frames, l=l, band_width=band_width,
                b_id=b_id, blank_penalty=blank_penalty,
            )
            raw_starts, raw_ends, peak_frames, peak_confidences = _fast_backtrack_and_extract(
                backtrack=backtrack, s_base=s_base, v_prev=v_prev, lp=lp,
                token_ids=token_ids, total_frames=total_frames, l=l, band_width=band_width, n=n,
            )

        # Blank attribution: assign blanks following each phoneme to that preceding
        # phoneme, stopping at the next phoneme's start.
        if held_attr and n > 1:
            for k in range(n - 1):
                if raw_ends[k] < 0 or raw_starts[k + 1] < 0:
                    continue
                limit = int(min(raw_starts[k + 1], total_frames))
                if limit > raw_ends[k]:
                    raw_ends[k] = limit

        s_secs = np.empty(n, dtype=np.float64)
        e_secs = np.empty(n, dtype=np.float64)
        pk_secs = np.empty(n, dtype=np.float64)
        for k in range(n):
            if raw_starts[k] != -1:
                s_val = max(0.0, (raw_starts[k] - lookahead) * actual_frame_step)
                e_val = max(s_val, (raw_ends[k] - lookahead) * actual_frame_step)
                pk_val = max(0.0, (float(peak_frames[k]) - lookahead) * actual_frame_step)
                s_secs[k] = s_val
                e_secs[k] = e_val
                pk_secs[k] = pk_val
            else:
                # Audio lacks frames for all phonemes in the CTC path: preserve input timing
                # without fabricating a synthetic 40 ms box or crushing neighbor timestamps.
                p_orig = target_phonemes[k]
                s_secs[k] = float(p_orig.start)
                e_secs[k] = float(p_orig.end)
                pk_secs[k] = float(p_orig.peak_timestamp if p_orig.peak_timestamp is not None else p_orig.start)
                peak_confidences[k] = float(p_orig.confidence)
                if p_orig.peak_frame is not None:
                    peak_frames[k] = int(p_orig.peak_frame)

        # Output PhonemeToken construction
        aligned: List[PhonemeToken] = []
        for i in range(n):
            s_final = float(min(audio_duration, max(0.0, s_secs[i])))
            e_final = float(min(audio_duration, max(s_final, e_secs[i])))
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
