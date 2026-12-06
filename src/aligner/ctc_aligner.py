"""Phase 2: CTC Viterbi Trellis Forced Alignment Engine.

Ultra-fast forced alignment with Zipformer lookahead compensation and adaptive Viterbi trellising.
"""

from __future__ import annotations

import math
from typing import Any, Optional, List, Dict, Set, Tuple
import numpy as np

import config
from config import (
    BLANK_ID,
    VOCAB_SIZE,
    FRAME_RATE,
    FRAME_STEP,
    SAMPLE_RATE,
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


_MEL_CACHE: Dict[Tuple[int, int, int], Tuple[np.ndarray, np.ndarray]] = {}


def _get_mel_filterbank(
    win: int,
    n_fft: int = 512,
    sample_rate: int = SAMPLE_RATE,
) -> Tuple[np.ndarray, np.ndarray]:
    """Builds and caches a 23-bin triangular log-mel filterbank and Hann window."""
    key = (win, n_fft, sample_rate)
    cached = _MEL_CACHE.get(key)
    if cached is not None:
        return cached

    def _hz2mel(f: float) -> float:
        return 2595.0 * math.log10(1.0 + f / 700.0)

    def _mel2hz(m: np.ndarray) -> np.ndarray:
        return 700.0 * (10.0 ** (m / 2595.0) - 1.0)

    mels = np.linspace(_hz2mel(20.0), _hz2mel(7600.0), 25)
    bins = np.floor((n_fft + 1) * _mel2hz(mels) / float(sample_rate)).astype(int)
    fb = np.zeros((23, n_fft // 2 + 1), dtype=np.float32)
    for m in range(1, 24):
        f0, f1, f2 = int(bins[m - 1]), int(bins[m]), int(bins[m + 1])
        for k in range(f0, f1):
            fb[m - 1, k] = (k - f0) / max(1, f1 - f0)
        for k in range(f1, f2):
            fb[m - 1, k] = (f2 - k) / max(1, f2 - f1)

    hann = np.hanning(win).astype(np.float32)
    _MEL_CACHE[key] = (fb, hann)
    return fb, hann


def _extract_40ms_logmel(
    audio_pcm: Optional[np.ndarray],
    f0: int,
    f1: int,
    frame_step: float = FRAME_STEP,
    sample_rate: int = SAMPLE_RATE,
) -> Optional[np.ndarray]:
    """Extracts 40ms-averaged 23-band log-mel features for frame range [f0, f1)."""
    if audio_pcm is None or len(audio_pcm) == 0 or f1 - f0 < 2:
        return None
    step = int(round(frame_step * sample_rate))
    hop = max(1, step // 4)
    win = int(round(0.025 * sample_rate))
    tail_pad = 3 * hop + win
    max_frames = (len(audio_pcm) - max(0, tail_pad - step)) // step
    f0 = max(0, f0)
    f1 = min(max_frames, f1)
    if f1 - f0 < 2:
        return None
    s0 = f0 * step
    s1 = (f1 - 1) * step + tail_pad
    if s1 > len(audio_pcm) or s1 - s0 < win:
        return None
    pcm_slice = np.asarray(audio_pcm[s0:s1], dtype=np.float32)
    nf40 = (1 + (len(pcm_slice) - win) // hop) // 4
    if nf40 < 2:
        return None
    fb, hann = _get_mel_filterbank(win=win, n_fft=512, sample_rate=sample_rate)
    idx = np.arange(win)[None, :] + np.arange(nf40 * 4)[:, None] * hop
    frames = pcm_slice[idx] * hann[None, :]
    spec = np.abs(np.fft.rfft(frames, n=512)) ** 2
    mel10 = np.log(np.maximum(spec @ fb.T, 1e-10))
    return mel10.reshape(nf40, 4, 23).mean(axis=1)


def _solve_2seg_sse(sub: np.ndarray) -> int:
    """Returns optimal 1..len(sub)-1 split index minimizing 2-segment piecewise-constant SSE."""
    t_len = len(sub)
    csum = np.vstack([np.zeros((1, sub.shape[1]), dtype=sub.dtype), np.cumsum(sub, axis=0)])
    csq = np.concatenate([np.zeros(1), np.cumsum(np.sum(sub * sub, axis=1), dtype=np.float64)])
    best_t, best_sse = 1, float("inf")
    total_vec = csum[t_len]
    total_sq = csq[t_len]
    for t in range(1, t_len):
        s_left = csum[t]
        s_right = total_vec - s_left
        sse1 = csq[t] - float(np.dot(s_left, s_left)) / t
        sse2 = (total_sq - csq[t]) - float(np.dot(s_right, s_right)) / (t_len - t)
        sse = sse1 + sse2
        if sse < best_sse:
            best_sse = sse
            best_t = t
    return best_t


def find_wasl_spectral_boundary(
    audio_pcm: Optional[np.ndarray],
    peak_time_s: float,
    curr_start_s: float,
    frame_step: float = FRAME_STEP,
    sample_rate: int = SAMPLE_RATE,
) -> Optional[float]:
    """Finds the 2-segment least-squares 40ms log-mel change-point between [peak_time_s, curr_start_s]."""
    f0 = max(0, int(round(peak_time_s / frame_step)) + 1)
    # Use floor (strictly pre-release) so the loud release burst at curr_start_s never pulls the split forward
    f1 = int(curr_start_s / frame_step + 1e-6)
    if f1 - f0 < 3:
        return None
    feats = _extract_40ms_logmel(audio_pcm, f0, f1, frame_step=frame_step, sample_rate=sample_rate)
    if feats is None or len(feats) < 3:
        return None
    nf40 = len(feats)

    # Skip past an initial pre-vowel consonant closure so 2-segment split targets vowel -> consonant hold
    lo = 0
    search_k = min(5, nf40 - 3)
    if search_k >= 2:
        v_score = feats[:, 3:18].mean(axis=1)
        k_peak = int(np.argmax(v_score[:search_k]))
        if k_peak > 0 and v_score[k_peak] - v_score[0] > 0.6:
            pre_min = float(v_score[:k_peak].min())
            post_min = float(v_score[k_peak + 1 : min(nf40, k_peak + 5)].min())
            if pre_min >= float(v_score[0]) - 0.15 and v_score[k_peak] - post_min > 0.4:
                lo = k_peak

    # Bound horizon to 360ms post-vowel so slow drift in long nasal murmurs cannot bias the split
    hi = min(nf40, lo + 9)
    if hi - lo < 3:
        hi = nf40

    best_t = _solve_2seg_sse(feats[lo:hi])
    return round((f0 + lo + best_t) * frame_step, 3)


def find_idgham_release_boundary(
    audio_pcm: Optional[np.ndarray],
    c0_start_s: float,
    c0_end_s: float,
    max_horizon_s: float = 0.16,
    frame_step: float = FRAME_STEP,
    sample_rate: int = SAMPLE_RATE,
    is_nasal: bool = False,
) -> Optional[float]:
    """Finds the 2-segment 40ms log-mel hold-to-release split inside an assimilated geminate token."""
    hi_t = min(c0_end_s, c0_start_s + max_horizon_s)
    f0 = max(0, int(round(c0_start_s / frame_step)))
    f1 = int(round(hi_t / frame_step))
    feats = _extract_40ms_logmel(audio_pcm, f0, f1, frame_step=frame_step, sample_rate=sample_rate)
    if feats is None or len(feats) < 2:
        return None

    # Cap trailing vowel->next-consonant drop so 2-segment SSE targets the hold->release transition
    vs = feats[:, 3:18].mean(axis=1)
    hi_f = len(feats)
    kp = int(np.argmax(vs))
    if 1 <= kp < len(vs) - 1 and float(vs[kp] - vs[-1]) >= 1.2:
        hi_f = max(2, kp + 1)
    sub = feats[:hi_f]
    best_t = _solve_2seg_sse(sub)

    # For nasal Idgham (مممم*/نننن*), if mid-band vowel energy already peaked at c0_start_s
    # and declines monotonically or surged right before c0_start_s without a further vowel rise,
    # c0_start_s is already at the release onset; do not push forward into the following consonant.
    if is_nasal:
        vd_mid = float(sub[best_t:, 3:18].mean() - sub[:best_t, 3:18].mean())
        if kp == 0 and float(vs[0] - vs[-1]) >= 0.60 and vd_mid <= -0.45:
            return None
        if f0 >= 2:
            fpre = _extract_40ms_logmel(audio_pcm, f0 - 2, f0 + 1, frame_step=frame_step, sample_rate=sample_rate)
            if fpre is not None and len(fpre) >= 3:
                pre_rise = float(fpre[2, 3:18].mean() - fpre[0, 3:18].mean())
                if pre_rise >= 0.60 and vd_mid <= 0.30:
                    return None

    # Centered +20ms past frame best_t*40ms to match the perceptual transition on continuous Idgham ramps.
    return round((f0 + best_t) * frame_step + 0.020, 3)


def _compute_frame_rms_db(
    audio_pcm: np.ndarray,
    frame_step: float = FRAME_STEP,
    sample_rate: int = SAMPLE_RATE,
) -> np.ndarray:
    """Computes frame-aligned RMS energy in dBFS."""
    step = int(round(frame_step * sample_rate))
    nf = len(audio_pcm) // step if step > 0 else 0
    if nf <= 0:
        return np.zeros(0, dtype=np.float32)
    x = np.asarray(audio_pcm[: nf * step], dtype=np.float32).reshape(nf, step)
    return (20.0 * np.log10(np.sqrt(np.mean(x * x, axis=1) + 1e-12) + 1e-12)).astype(np.float32)


def compute_10ms_rms_db(
    audio_pcm: Optional[np.ndarray],
    sample_rate: int = SAMPLE_RATE,
) -> np.ndarray:
    """Computes 10ms RMS energy in dBFS for fine acoustic boundary refinement."""
    if audio_pcm is None or len(audio_pcm) == 0:
        return np.zeros(0, dtype=np.float32)
    return _compute_frame_rms_db(audio_pcm, frame_step=0.010, sample_rate=sample_rate)


def compute_10ms_mel_band(
    audio_pcm: Optional[np.ndarray],
    start_s: float,
    end_s: float,
    band_lo: int = 4,
    band_hi: int = 14,
    sample_rate: int = SAMPLE_RATE,
) -> Tuple[int, Optional[np.ndarray]]:
    """Computes mean 10ms log-mel energy in `[band_lo:band_hi]` over `[start_s, end_s]`."""
    if audio_pcm is None or len(audio_pcm) == 0 or end_s <= start_s:
        return 0, None
    hop = int(round(0.010 * sample_rate))
    win = int(round(0.025 * sample_rate))
    i0 = max(0, int(round(start_s / 0.010)))
    s0 = i0 * hop
    n_f = max(1, int(round((end_s - start_s) / 0.010)))
    s1 = s0 + (n_f - 1) * hop + win
    if s1 > len(audio_pcm) or s1 - s0 < win:
        return i0, None
    fb, hann = _get_mel_filterbank(win=win, n_fft=512, sample_rate=sample_rate)
    x = np.asarray(audio_pcm[s0:s1], dtype=np.float32)
    idx = np.arange(win)[None, :] + np.arange(n_f)[:, None] * hop
    frames = x[idx] * hann[None, :]
    spec = np.abs(np.fft.rfft(frames, n=512)) ** 2
    mel = np.log(np.maximum(spec @ fb.T, 1e-10))
    return i0, mel[:, band_lo:band_hi].mean(axis=1)


def _apply_acoustic_held_blank_refinement(
    raw_starts: np.ndarray,
    raw_ends: np.ndarray,
    total_frames: int,
    lookahead: float,
    frame_step: float,
    audio_pcm: Optional[np.ndarray],
    pause_intervals: Optional[List[Any]],
) -> None:
    """Applies acoustic silence gating inside blank attribution and final-Waqf tail extension."""
    n = len(raw_starts)
    if n == 0:
        return

    rms = _compute_frame_rms_db(audio_pcm, frame_step=frame_step) if (audio_pcm is not None and len(audio_pcm) > 0) else np.zeros(0, dtype=np.float32)
    n_rms = len(rms)
    la_i = int(round(lookahead))
    valid_rms = rms[rms > -65.0] if n_rms > 0 else np.zeros(0, dtype=np.float32)
    global_p01 = (
        float(np.percentile(valid_rms, 2))
        if len(valid_rms) > 50
        else (float(np.percentile(rms, 5)) if n_rms > 0 else -55.0)
    )

    pause_mask = np.zeros(n_rms, dtype=bool)
    if n_rms > 0 and pause_intervals:
        for p_int in pause_intervals:
            ps = float(getattr(p_int, "start_sec", 0.0) if not isinstance(p_int, dict) else p_int.get("start", 0.0))
            pe = float(getattr(p_int, "end_sec", 0.0) if not isinstance(p_int, dict) else p_int.get("end", 0.0))
            pf0 = max(0, int(round(ps / frame_step)))
            pf1 = min(n_rms, int(round(pe / frame_step)))
            if pf1 > pf0:
                pause_mask[pf0:pf1] = True

    # Interior phoneme transitions: gate held blanks at genuine un-VADed silence valleys
    for k in range(n - 1):
        if raw_ends[k] < 0 or raw_starts[k + 1] < 0:
            continue
        limit = int(min(raw_starts[k + 1], total_frames))
        if limit <= raw_ends[k]:
            continue

        if n_rms > 0:
            pa = max(0, raw_ends[k] - la_i)
            pb = min(n_rms, limit - la_i)
            if pb - pa >= 3:
                l0 = max(0, raw_starts[k] - la_i)
                l1 = min(n_rms, max(pa + 1, l0 + 1))
                r0 = min(n_rms - 1, max(0, raw_starts[k + 1] - la_i))
                r1 = min(n_rms, max(r0 + 3, min(n_rms, raw_ends[k + 1] - la_i + 2)))
                left_db = float(np.max(rms[l0:l1])) if l1 > l0 else -20.0
                right_db = float(np.max(rms[r0:r1])) if r1 > r0 else -20.0
                quiet_cut = min(left_db - 11.0, right_db - 11.0, global_p01 + 6.0)
                is_sil = pause_mask[pa:pb] | (rms[pa:pb] <= quiet_cut)

                def _find_valleys(mask: np.ndarray, min_run: int) -> List[Tuple[int, int]]:
                    found: List[Tuple[int, int]] = []
                    r_start = -1
                    for j in range(len(mask)):
                        if mask[j]:
                            if r_start == -1:
                                r_start = j
                        elif r_start != -1:
                            rlen = j - r_start
                            if rlen >= min_run or (rlen >= 2 and bool(np.any(pause_mask[pa + r_start : pa + j]))):
                                found.append((pa + r_start, pa + j))
                            r_start = -1
                    if r_start != -1:
                        rlen = len(mask) - r_start
                        if rlen >= min_run or (rlen >= 2 and bool(np.any(pause_mask[pa + r_start : pb]))):
                            found.append((pa + r_start, pb))
                    return found

                # Locate contiguous silence valleys >= 3 frames (120 ms), or >= 2 frames overlapping a VAD pause
                valleys = _find_valleys(is_sil, 3)

                # Fallback for un-VADed pauses with room tone/reverb above global_p01 + 6 dB:
                # require >= 4 frames (160 ms, exceeding VAD_CLOSURE_MAX_S) and >= 12 dB drop from both sides.
                deep_fallback = False
                if not valleys and (pb - pa) >= 4:
                    rel_cut = min(left_db - 11.0, right_db - 11.0)
                    rel_sil = rms[pa:pb] <= rel_cut
                    rel_valleys = _find_valleys(rel_sil, 4)
                    if rel_valleys and (min(left_db, right_db) - float(np.min(rms[rel_valleys[-1][0]:rel_valleys[-1][1]]))) >= 12.0:
                        valleys = rel_valleys
                        is_sil = rel_sil
                        quiet_cut = rel_cut
                        deep_fallback = True

                if valleys:
                    v_start, v_end = valleys[-1]
                    v_min_db = float(np.min(rms[v_start:v_end]))
                    loc_l0 = max(l0, v_start - 12)
                    loc_left_db = float(np.max(rms[loc_l0:v_start])) if v_start > loc_l0 else left_db
                    loc_r1 = min(n_rms, max(v_end + 12, r1))
                    loc_right_db = float(np.max(rms[v_end:loc_r1])) if loc_r1 > v_end else right_db
                    if not deep_fallback and v_min_db > global_p01 + 4.0 and (min(loc_left_db, loc_right_db) - v_min_db) < 5.5:
                        raw_ends[k] = limit
                        continue
                    # Leave 1 frame (40 ms) decay overhang before stopping phoneme k at silence
                    stop_pcm = min(v_end, v_start + 1)
                    raw_ends[k] = min(limit, max(raw_ends[k], stop_pcm + la_i))

                    # Pull k+1 onset back only when >= 3 frames (120 ms) of sustained loud speech precede limit
                    resume_cut = max(quiet_cut + 5.0, right_db - 8.0)
                    rec_start = -1
                    for j in range(v_end - pa, pb - pa):
                        if not is_sil[j] and rms[pa + j] >= resume_cut:
                            if (pa + j + 1 >= pb) or (rms[pa + j + 1] >= quiet_cut + 2.0):
                                rec_start = pa + j
                                break
                    if rec_start != -1 and (pb - rec_start) >= 3 and (rec_start + la_i) > raw_ends[k]:
                        raw_starts[k + 1] = rec_start + la_i
                    continue

        raw_ends[k] = limit

    # Terminal phoneme (end-of-chunk / final Waqf): extend through trailing sustained voiced energy
    if n_rms > 0 and raw_ends[n - 1] >= 0:
        pa = max(0, int(round(raw_ends[n - 1] - lookahead)))
        if pa < n_rms:
            w_start = max(0, min(pa, int(round(raw_starts[max(0, n - 5)] - lookahead))))
            local_speech_db = float(np.percentile(rms[w_start : max(w_start + 1, pa + 1)], 75))
            tail_seg = rms[pa:]
            tail_min_db = float(np.percentile(tail_seg, 5)) if len(tail_seg) >= 8 else global_p01
            quiet_floor = min(global_p01, tail_min_db)
            stop_db = min(local_speech_db - 8.0, max(quiet_floor + 6.0, local_speech_db - 12.0))

            last_voiced = pa
            miss = 0
            for f in range(pa, n_rms):
                if rms[f] >= stop_db:
                    last_voiced = f + 1
                    miss = 0
                else:
                    miss += 1
                    if miss >= 4:
                        break
            if last_voiced > pa:
                ext_end = min(total_frames, int(round(last_voiced + lookahead)))
                if ext_end > raw_ends[n - 1]:
                    raw_ends[n - 1] = ext_end


_PLOSIVE_CONSONANTS = frozenset("قتطكدبج")
_MADD_BASE_VOWELS: Dict[str, str] = {
    "ا": "\u064e",
    "ۥ": "\u064f",
    "ۦ": "\u0650",
}


def _build_held_family_tables(
    token2id: Dict[str, int],
) -> Tuple[Dict[int, List[int]], Set[int], Dict[int, str], Set[int]]:
    """Builds structural phonetic families and held-token metadata from `token2id`.

    Derives pure Madd vowels, geminate/Ghunnah sustained tokens, plosive geminates,
    and disjoint sibling groups strictly from token surface structure rather than
    hardcoded token lists.
    """
    families: Dict[int, List[int]] = {}
    sustained_ids: Set[int] = set()
    madd_vowel: Dict[int, str] = {}
    plosive_geminate_ids: Set[int] = set()
    madd_groups: Dict[str, List[int]] = {base: [] for base in _MADD_BASE_VOWELS}

    for tok, tid in token2id.items():
        if not tok or tok.startswith("<"):
            continue
        stripped = tok.replace("ۜ", "")
        if stripped and stripped[0] in _MADD_BASE_VOWELS and set(stripped) == {stripped[0]}:
            base = stripped[0]
            madd_groups[base].append(tid)
            sustained_ids.add(tid)
            madd_vowel[tid] = _MADD_BASE_VOWELS[base]
        elif (len(tok) >= 2 and tok[0] == tok[1]) or ("ں" in tok) or ("۾" in tok):
            sustained_ids.add(tid)
            if tok[0] in _PLOSIVE_CONSONANTS:
                plosive_geminate_ids.add(tid)

    for grp in madd_groups.values():
        if len(grp) > 1:
            for tid in grp:
                families[tid] = list(grp)

    for tok, tid in token2id.items():
        if not tok or tok.startswith("<") or tid in families:
            continue
        if len(tok) >= 2 and tok[0] == tok[1]:
            base = tok[0]
            grp = [tid]
            for extra in (base * 2, base * 3):
                extra_id = token2id.get(extra)
                if extra_id is not None and extra_id not in grp:
                    grp.append(extra_id)
            if len(grp) > 1:
                families[tid] = grp

    return families, sustained_ids, madd_vowel, plosive_geminate_ids


def _is_pause_gap_between(
    rms_db: np.ndarray,
    speech_p85: float,
    split_f: int,
    limit: int,
    lookahead: float,
    is_sustained: bool,
) -> bool:
    """Returns True if `[split_f, limit)` crosses an un-VADed breath/silence gap."""
    n_rms = len(rms_db)
    if n_rms == 0:
        return False
    a0 = max(0, min(n_rms - 1, int(round(split_f - lookahead))))
    a1 = max(a0 + 1, min(n_rms, int(round(limit - lookahead))))
    sub_rms = rms_db[a0:a1]
    if len(sub_rms) < 5:
        return False

    pause_thresh = speech_p85 - 14.0
    if int(np.sum(sub_rms < pause_thresh)) >= 5 and float(np.min(sub_rms)) < pause_thresh - 4.0:
        return True
    if not is_sustained:
        interior = sub_rms[1:-1] if len(sub_rms) >= 6 else sub_rms
        if float(np.median(interior)) < speech_p85 - 9.0 or int(np.sum(interior < speech_p85 - 12.0)) >= 4:
            return True
    return False


def _find_plosive_closure_offset(
    rms10: np.ndarray,
    rs0: int,
    span: int,
    min_k_frames: int,
    lookahead: float,
    frame_step: float,
    speech_p85: float,
) -> Optional[int]:
    """Detects a geminate stop's pre-release acoustic closure drop inside `[rs0, rs0 + span)`."""
    n10 = len(rms10)
    if span < 7 or n10 == 0:
        return None
    base_idx = int(round(((rs0 - lookahead) * frame_step) / 0.010))
    step10 = max(1, int(round(frame_step / 0.010)))
    if base_idx + span * step10 <= 0 or base_idx >= n10:
        return None

    f_rms = np.empty(span, dtype=np.float64)
    for t in range(span):
        i0 = max(0, min(n10 - 1, base_idx + t * step10))
        i1 = max(i0 + 1, min(n10, base_idx + (t + 1) * step10))
        f_rms[t] = float(np.mean(rms10[i0:i1]))

    peak_early = float(np.max(f_rms[: max(2, span - 3)]))
    if peak_early < speech_p85 - 8.0:
        return None

    end_chk = span - 1 if f_rms[span - 1] <= peak_early - 5.0 else span - 2
    t_c = end_chk
    lo_bound = max(min_k_frames, 2)
    while t_c >= lo_bound and f_rms[t_c] <= peak_early - 6.5:
        t_c -= 1
    c_start = t_c + 1
    if c_start > end_chk or (span - c_start) < 3 or (end_chk - c_start + 1) < 3:
        return None

    min_val = float(np.min(f_rms[c_start : end_chk + 1]))
    # Distinguish plosive stop closure (~9..22 dB below speech) from a full silence pause.
    if min_val <= peak_early - 9.0 and min_val >= speech_p85 - 22.0:
        return c_start
    return None


def _find_logprob_held_split(
    lp_span: np.ndarray,
    rs_k: int,
    rs0: int,
    id0: int,
    id1: int,
    tok0_str: str,
    tok1_str: str,
    blank_id: int,
    families: Dict[int, List[int]],
    sustained_ids: Set[int],
    madd_vowel: Dict[int, str],
    plosive_geminate_ids: Set[int],
    rms10: np.ndarray,
    speech_p85: float,
    lookahead: float,
    frame_step: float,
    min_sustained_held: int = 3,
    min_other_held: int = 8,
) -> Optional[int]:
    """Finds optimal held boundary offset in `[rs0, limit)` or `None` if no held split."""
    span = lp_span.shape[0]
    min_k_frames = 1 if rs_k < rs0 else 2
    if min_k_frames >= span:
        return None

    is_sust1 = id1 in sustained_ids
    is_madd0 = id0 in madd_vowel

    # Never allow g0 to contain id1 or its equivalents (e.g., ممممِ -> ۾۾۾).
    raw_g0 = families.get(id0, [id0])
    raw_g1 = families.get(id1, [id1])
    g1 = [x for x in raw_g1 if x != id0] or [id1]
    g0 = [x for x in raw_g0 if x not in g1] or [id0]

    lp0 = np.max(lp_span[:, g0], axis=1).astype(np.float64)
    lp1 = np.max(lp_span[:, g1], axis=1).astype(np.float64)

    nb = lp_span.astype(np.float64).copy()
    nb[:, blank_id] = -1e9
    max_nb = np.max(nb, axis=1)
    top_nb_ids = np.argmax(nb, axis=1)
    raw_lp0 = lp_span[:, id0].astype(np.float64)
    margin0 = raw_lp0 - max_nb

    closure_off: Optional[int] = None
    if id1 in plosive_geminate_ids:
        closure_off = _find_plosive_closure_offset(
            rms10=rms10,
            rs0=rs0,
            span=span,
            min_k_frames=min_k_frames,
            lookahead=lookahead,
            frame_step=frame_step,
            speech_p85=speech_p85,
        )

    # Short non-sustained CV (or post-release plosive geminate) transitioning into any pure Madd
    # of its own vowel cannot hold for >=280ms without a pause; split once release settles into vowel.
    req_vowel = madd_vowel.get(id1)
    if req_vowel is not None and (id0 not in sustained_ids or id0 in plosive_geminate_ids) and req_vowel in tok0_str and span >= 7:
        last_strong = -1
        for t in range(min_k_frames, span):
            if float(raw_lp0[t]) >= -6.0 or float(lp_span[t, blank_id]) < -0.5:
                last_strong = t
        cv_off = max(min_k_frames + (1 if rs_k == rs0 and span >= 8 else 0), last_strong + 1)
        cv_off = min(cv_off, span - 4)
        if last_strong < span - 4 and (span - cv_off) >= 4:
            if closure_off is not None and closure_off < cv_off:
                return rs0 + closure_off
            return rs0 + cv_off

    diff = lp1 - lp0
    pref = np.cumsum(diff)
    best_off = min_k_frames + int(np.argmin(pref[min_k_frames - 1 :]))
    held_len = span - best_off
    gain = float(pref[-1] - pref[best_off - 1])

    # Re-anchor past the last genuine dominance pulse of token k so early chunk anticipation
    # (e.g. long Madd -> final consonant) cannot steal sustained frames before k finishes.
    # Before a sustained token (Madd/Ghunnah/Geminate), quiet <blank> echoes around -10..-12
    # are pre-release anticipation noise rather than active articulation of a short CV.
    anchor_lp_thr = -8.0 if (is_sust1 and not is_madd0) else -12.0
    last_id0_dom = -1
    for t in range(best_off, span - 1):
        if float(margin0[t]) >= -0.25 and (
            float(raw_lp0[t]) >= anchor_lp_thr or (is_madd0 and float(raw_lp0[t]) > float(lp1[t]) + 0.5)
        ):
            last_id0_dom = t
    if last_id0_dom >= best_off:
        anchor = max(min_k_frames, last_id0_dom + 1)
        if anchor < span:
            sub_diff = diff[anchor:]
            sp = np.concatenate(([0.0], np.cumsum(sub_diff)))
            best_off = anchor + int(np.argmin(sp[:-1]))
            held_len = span - best_off
            gain = float(sp[-1] - sp[best_off - anchor])
        else:
            gain = 0.0

    # Unvoweled continuant coda after Madd (e.g. ن, م, ر, ل) can hold 200..280ms (5..7 frames)
    # when it cleanly dominates top-1 non-blank throughout the suffix.
    is_post_madd_continuant = (
        is_madd0
        and (not is_sust1)
        and len(tok1_str) == 1
        and held_len >= 5
        and int(np.sum(top_nb_ids[best_off:] == id1)) >= held_len - 1
        and (gain / held_len) >= 1.5
    )
    req_held = min_sustained_held if is_sust1 else (5 if is_post_madd_continuant else min_other_held)
    dp_off: Optional[int] = best_off if (held_len >= req_held and gain > 0.0) else None

    # General non-blank exit for sustained tokens when an intermediate anticipated consonant
    # dominates the blank plateau before id1 spikes.
    exit_off: Optional[int] = None
    if is_sust1 and (dp_off is None or ((span - dp_off) <= 4 and dp_off > min_k_frames + 2)):
        t = span - 1
        while t >= min_k_frames:
            if float(margin0[t]) >= -0.35 or float(raw_lp0[t]) > -12.0:
                break
            t -= 1
        cand = t + 1
        if (span - cand) >= min_sustained_held and (dp_off is None or cand < dp_off):
            if float(np.mean(margin0[cand:])) <= -1.2:
                exit_off = cand

    candidates = [x for x in (dp_off, exit_off, closure_off) if x is not None and min_k_frames <= x < span]
    if candidates:
        return rs0 + min(candidates)
    return None


def _apply_logprob_held_blank_attribution(
    raw_starts: np.ndarray,
    raw_ends: np.ndarray,
    logprobs_matrix: np.ndarray,
    token_ids: np.ndarray,
    target_phonemes: List[PhonemeToken],
    token2id: Dict[str, int],
    blank_id: int,
    audio_pcm: Optional[np.ndarray],
    total_frames: int,
    lookahead: float,
    frame_step: float = FRAME_STEP,
) -> None:
    """Reassigns pre-release `<blank>` plateaus from token `k` to held token `k+1` via CTC logprobs."""
    n = len(raw_starts)
    if n < 2 or logprobs_matrix is None or len(logprobs_matrix) == 0:
        return

    families, sustained_ids, madd_vowel, plosive_geminate_ids = _build_held_family_tables(token2id)
    if audio_pcm is not None and len(audio_pcm) > 0:
        rms_db = _compute_frame_rms_db(audio_pcm, frame_step=frame_step, sample_rate=SAMPLE_RATE)
        rms10 = compute_10ms_rms_db(audio_pcm)
        speech_p85 = float(np.percentile(rms_db, 85)) if len(rms_db) > 0 else -20.0
    else:
        rms_db = np.zeros(0, dtype=np.float32)
        rms10 = np.zeros(0, dtype=np.float32)
        speech_p85 = -20.0

    orig_starts = raw_starts.copy()
    for k in range(n - 1):
        rs0 = int(orig_starts[k])
        rs1 = int(orig_starts[k + 1])
        if rs0 < 0 or raw_ends[k] < 0 or rs1 <= rs0:
            continue
        limit = int(min(rs1, total_frames))
        span = limit - rs0
        if span < 5:
            continue

        id0, id1 = int(token_ids[k]), int(token_ids[k + 1])
        if id0 == id1 or id0 == blank_id or id1 == blank_id:
            continue

        if int(raw_ends[k]) != limit:
            # Acoustic refinement trimmed at a pause valley; only recover brief plosive stop
            # closures (e.g. `قّ` after Madd) falsely flagged by VAD near release.
            if id1 in plosive_geminate_ids and 0 < (limit - int(raw_ends[k])) <= 4 and span >= 7:
                c_off = _find_plosive_closure_offset(
                    rms10=rms10,
                    rs0=rs0,
                    span=span,
                    min_k_frames=1 if int(raw_starts[k]) < rs0 else 2,
                    lookahead=lookahead,
                    frame_step=frame_step,
                    speech_p85=speech_p85,
                )
                if c_off is not None and (rs0 + c_off) <= int(raw_ends[k]):
                    raw_ends[k] = rs0 + c_off
                    raw_starts[k + 1] = rs0 + c_off
            continue

        split_f = _find_logprob_held_split(
            lp_span=logprobs_matrix[rs0:limit],
            rs_k=int(raw_starts[k]),
            rs0=rs0,
            id0=id0,
            id1=id1,
            tok0_str=target_phonemes[k].phoneme or "",
            tok1_str=target_phonemes[k + 1].phoneme or "",
            blank_id=blank_id,
            families=families,
            sustained_ids=sustained_ids,
            madd_vowel=madd_vowel,
            plosive_geminate_ids=plosive_geminate_ids,
            rms10=rms10,
            speech_p85=speech_p85,
            lookahead=lookahead,
            frame_step=frame_step,
        )
        if split_f is None or not (rs0 < split_f < limit):
            continue
        if _is_pause_gap_between(rms_db, speech_p85, split_f, limit, lookahead, id1 in sustained_ids):
            continue

        raw_ends[k] = split_f
        raw_starts[k + 1] = split_f


def _finalize_aligned_times(
    raw_starts: np.ndarray,
    raw_ends: np.ndarray,
    lookahead: float,
    frame_step: float,
    held_attr: bool,
    audio_pcm: Optional[np.ndarray],
    target_phonemes: List[PhonemeToken],
) -> Tuple[np.ndarray, np.ndarray]:
    """Converts trellis frame bounds to monotonic seconds with optional post-pause onset pullback."""
    n = len(raw_starts)
    s_secs = np.maximum(0.0, (raw_starts - lookahead) * frame_step)
    e_secs = np.maximum(s_secs, (raw_ends - lookahead) * frame_step)

    if held_attr and n > 0:
        _apply_post_pause_10ms_onset_pullback(
            s_secs=s_secs,
            e_secs=e_secs,
            audio_pcm=audio_pcm,
            target_phonemes=target_phonemes,
        )

    for k in range(1, n):
        if s_secs[k] < e_secs[k - 1]:
            s_secs[k] = e_secs[k - 1]
        if e_secs[k] < s_secs[k]:
            e_secs[k] = s_secs[k]

    for k in range(n - 2, -1, -1):
        if e_secs[k] > s_secs[k + 1]:
            e_secs[k] = s_secs[k + 1]
        if s_secs[k] > e_secs[k]:
            s_secs[k] = max(0.0, e_secs[k])

    return s_secs, e_secs


_POST_PAUSE_FRICATIVES = frozenset("فسشصثحخ")


def _apply_post_pause_10ms_onset_pullback(
    s_secs: np.ndarray,
    e_secs: np.ndarray,
    audio_pcm: Optional[np.ndarray],
    target_phonemes: Optional[List[PhonemeToken]] = None,
) -> None:
    """Refines post-pause phoneme onsets to 10ms acoustic speech onset out of silence."""
    rms10 = compute_10ms_rms_db(audio_pcm)
    n10 = len(rms10)
    if n10 == 0 or len(s_secs) == 0:
        return
    valid10 = rms10[rms10 > -65.0]
    p01_10 = float(np.percentile(valid10, 2)) if len(valid10) > 50 else float(np.percentile(rms10, 5))

    for k in range(len(s_secs)):
        ps = float(s_secs[k])
        pe = float(e_secs[k])
        prev_e = 0.0 if k == 0 else float(e_secs[k - 1])
        gap_prev = ps if k == 0 else (ps - prev_e)
        if gap_prev <= 0.040:
            continue
        look_back = min(gap_prev - 0.020, 0.140)
        if look_back < 0.040:
            continue

        sil_a = max(0, int(round((ps - min(gap_prev - 0.010, 0.240)) / 0.010)))
        sil_b = max(sil_a + 2, int(round((ps - look_back) / 0.010)))
        sil_db = float(np.percentile(rms10[sil_a:sil_b], 50)) if sil_b > sil_a else p01_10

        cw_a = max(0, int(round(ps / 0.010)))
        cw_b = min(n10, int(round(min(pe, ps + 0.250) / 0.010)))
        if cw_b <= cw_a:
            continue
        speech_db = float(np.percentile(rms10[cw_a:cw_b], 75))
        pulled = False
        if speech_db - sil_db >= 6.0:
            onset_cut = max(sil_db + 4.0, min(speech_db - 10.0, sil_db + 7.0))
            s_a = max(0, int(round((ps - look_back) / 0.010)))
            s_b = min(n10 - 1, int(round(ps / 0.010)))
            for j in range(s_a, s_b):
                if rms10[j] >= onset_cut and rms10[j + 1] >= onset_cut:
                    s_secs[k] = round(j * 0.010, 3)
                    pulled = True
                    break

        # High-frequency energy captures soft aspiration, frication, and glottal releases before broadband RMS rises
        ps_cur = float(s_secs[k])
        gap_cur = ps_cur if k == 0 else (ps_cur - prev_e)
        if gap_cur >= 0.080:
            lb_hi = min(gap_cur - 0.020, 0.180)
            win_s = max(0.0, ps_cur - min(gap_cur - 0.010, 0.280))
            win_e = min(pe, ps_cur + 0.080)
            i0, mel_hi = compute_10ms_mel_band(audio_pcm, win_s, win_e, band_lo=12, band_hi=23)
            if mel_hi is not None and len(mel_hi) >= 10:
                sil_k_end = max(3, int(round((ps_cur - lb_hi) / 0.010)) - i0)
                ps_k = min(len(mel_hi) - 1, int(round(ps_cur / 0.010)) - i0)
                if sil_k_end < ps_k - 2:
                    hi_sil = float(np.percentile(mel_hi[:sil_k_end], 50))
                    hi_sp = float(np.percentile(mel_hi[max(sil_k_end, ps_k - 4) :], 80))
                    if hi_sp - hi_sil >= 2.0:
                        hi_cut = hi_sil + max(1.0, min(2.0, 0.25 * (hi_sp - hi_sil)))
                        cur = ps_k
                        while cur > sil_k_end and mel_hi[cur - 1] >= hi_cut:
                            cur -= 1
                        if cur < ps_k and (ps_k - cur) >= 2:
                            cand = round((i0 + cur) * 0.010, 3)
                            if (k == 0 or cand > prev_e + 0.020) and cand < ps_cur:
                                s_secs[k] = cand
                                pulled = True
        if not pulled and target_phonemes is not None and k < len(target_phonemes):
            ph_s = target_phonemes[k].phoneme or ""
            if ph_s[:1] in _POST_PAUSE_FRICATIVES:
                win_s = max(0.0, ps - min(gap_prev - 0.010, 0.220))
                win_e = min(pe, ps + 0.080)
                i0, mel_hi = compute_10ms_mel_band(audio_pcm, win_s, win_e, band_lo=14, band_hi=23)
                if mel_hi is not None and len(mel_hi) >= 10:
                    sil_k_end = max(3, int(round((ps - look_back) / 0.010)) - i0)
                    ps_k = min(len(mel_hi) - 1, int(round(ps / 0.010)) - i0)
                    if sil_k_end < ps_k - 2:
                        hi_sil = float(np.percentile(mel_hi[:sil_k_end], 50))
                        hi_sp = float(np.percentile(mel_hi[max(sil_k_end, ps_k - 4) :], 80))
                        if hi_sp - hi_sil >= 2.0:
                            hi_cut = hi_sil + max(1.4, min(2.4, 0.45 * (hi_sp - hi_sil)))
                            cur = ps_k
                            while cur > sil_k_end and mel_hi[cur - 1] >= hi_cut:
                                cur -= 1
                            if cur < ps_k and (ps_k - cur) >= 3:
                                cand = round((i0 + cur) * 0.010, 3)
                                if (k == 0 or cand > prev_e + 0.020) and cand < ps - 0.020:
                                    s_secs[k] = cand


_POST_PAUSE_FRICATIVE_CONSONANTS = frozenset("فثخحشصس")
_POST_PAUSE_FRICATIVE_VOWELS = frozenset("\u064e\u064f\u0650")


def _apply_post_pause_fricative_logprob_pullback(
    s_secs: np.ndarray,
    base_s_secs: np.ndarray,
    e_secs: np.ndarray,
    lp: Optional[np.ndarray],
    target_phonemes: List[PhonemeToken],
    token2id: Dict[str, int],
    blank_id: int,
    lookahead: float,
    frame_step: float,
) -> None:
    """Pulls back post-pause voiceless fricative C+V onsets across >=2 bare consonant logprob frames."""
    if lp is None or lp.shape[0] == 0 or not token2id or len(target_phonemes) != len(s_secs):
        return
    num_frames, vocab_n = lp.shape
    use_slice = blank_id == vocab_n - 1
    lookahead_s = float(lookahead) * float(frame_step)
    n = len(target_phonemes)
    for k in range(n):
        ph = target_phonemes[k].phoneme
        if (
            len(ph) != 2
            or ph[0] not in _POST_PAUSE_FRICATIVE_CONSONANTS
            or ph[1] not in _POST_PAUSE_FRICATIVE_VOWELS
        ):
            continue
        prev_e = 0.0 if k == 0 else float(e_secs[k - 1])
        cur_s = float(s_secs[k])
        if k > 0 and cur_s - prev_e < 0.16:
            continue
        base_id = token2id.get(ph[0])
        if base_id is None or base_id == blank_id:
            continue
        ph_id = token2id.get(ph)
        f_ws = int(round((cur_s + lookahead_s) / frame_step))

        def _top_nb(fi: int) -> Tuple[int, float]:
            if use_slice:
                row = lp[fi, :blank_id]
                bk = int(np.argmax(row))
                return bk, float(row[bk])
            row = np.array(lp[fi], copy=True)
            row[blank_id] = -1e9
            bk = int(np.argmax(row))
            return bk, float(row[bk])

        df = 1
        if 0 <= f_ws - 1 < num_frames and ph_id is not None:
            bk1, blp1 = _top_nb(f_ws - 1)
            if bk1 == ph_id and blp1 >= -12.0:
                df = 2

        earliest: Optional[int] = None
        count = 0
        for step in range(df, 8):
            fi = f_ws - step
            if fi < 0 or fi >= num_frames:
                break
            bk, blp = _top_nb(fi)
            if bk == base_id and blp >= -14.5:
                earliest = fi
                count += 1
            else:
                break

        if count >= 2 and earliest is not None:
            new_s = round(earliest * frame_step - lookahead_s, 3)
            if (k == 0 or new_s > prev_e + 0.020) and 0.0 <= new_s < cur_s:
                s_secs[k] = new_s
                if new_s < float(base_s_secs[k]):
                    base_s_secs[k] = new_s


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
        audio_pcm: Optional[np.ndarray] = None,
        pause_intervals: Optional[List[Any]] = None,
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

        for k in range(n):
            if raw_starts[k] == -1:
                pk_val = target_phonemes[k].peak_frame
                fb = pk_val if pk_val is not None else int(round(target_phonemes[k].start / actual_frame_step))
                peak_frames[k] = int(np.clip(fb, 0, total_frames - 1))
                peak_confidences[k] = float(target_phonemes[k].confidence)
                raw_starts[k] = peak_frames[k]
                raw_ends[k] = min(total_frames, peak_frames[k] + 1)

        # Blank attribution: assign blanks following each phoneme to that preceding
        # phoneme, stopping at any genuine un-VADed silence valley or the next phoneme's start,
        # and extending the terminal phoneme through sustained trailing voiced energy.
        if held_attr and n > 0:
            _apply_acoustic_held_blank_refinement(
                raw_starts=raw_starts,
                raw_ends=raw_ends,
                total_frames=total_frames,
                lookahead=lookahead,
                frame_step=actual_frame_step,
                audio_pcm=audio_pcm,
                pause_intervals=pause_intervals,
            )

        base_s_secs, base_e_secs = _finalize_aligned_times(
            raw_starts=raw_starts,
            raw_ends=raw_ends,
            lookahead=lookahead,
            frame_step=actual_frame_step,
            held_attr=held_attr,
            audio_pcm=audio_pcm,
            target_phonemes=target_phonemes,
        )

        raw_starts_pre = raw_starts.copy()
        if held_attr and n > 0:
            _apply_logprob_held_blank_attribution(
                raw_starts=raw_starts,
                raw_ends=raw_ends,
                logprobs_matrix=lp,
                token_ids=token_ids,
                target_phonemes=target_phonemes,
                token2id=token2id,
                blank_id=b_id,
                audio_pcm=audio_pcm,
                total_frames=total_frames,
                lookahead=lookahead,
                frame_step=actual_frame_step,
            )

        s_secs, e_secs = _finalize_aligned_times(
            raw_starts=raw_starts,
            raw_ends=raw_ends,
            lookahead=lookahead,
            frame_step=actual_frame_step,
            held_attr=held_attr,
            audio_pcm=audio_pcm,
            target_phonemes=target_phonemes,
        )
        if held_attr and n > 0:
            # Preserve baseline post-pause acoustic pullbacks for tokens whose
            # start frame was not moved by held-blank attribution (shortening k's
            # end earlier must not alter k's post-pause onset pullback).
            for k in range(n):
                if raw_starts[k] == raw_starts_pre[k] and abs(s_secs[k] - base_s_secs[k]) > 1e-4:
                    prev_e = 0.0 if k == 0 else e_secs[k - 1]
                    if prev_e - 1e-4 <= base_s_secs[k] <= e_secs[k] + 1e-4:
                        s_secs[k] = min(e_secs[k], max(prev_e, base_s_secs[k]))
            _apply_post_pause_fricative_logprob_pullback(
                s_secs=s_secs,
                base_s_secs=base_s_secs,
                e_secs=e_secs,
                lp=lp,
                target_phonemes=target_phonemes,
                token2id=token2id,
                blank_id=b_id,
                lookahead=lookahead,
                frame_step=actual_frame_step,
            )
        pk_secs = np.maximum(0.0, (peak_frames.astype(np.float64) - lookahead) * actual_frame_step)

        # Output PhonemeToken construction
        aligned: List[PhonemeToken] = []
        for i in range(n):
            s_final = float(min(audio_duration, max(0.0, s_secs[i])))
            e_final = float(min(audio_duration, max(s_final, e_secs[i])))
            bs_final = float(min(audio_duration, max(0.0, base_s_secs[i])))
            be_final = float(min(audio_duration, max(bs_final, base_e_secs[i])))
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
                    baseline_start=round(bs_final, 3) if abs(bs_final - s_final) > 1e-4 else None,
                    baseline_end=round(be_final, 3) if abs(be_final - e_final) > 1e-4 else None,
                )
            )

        return aligned
