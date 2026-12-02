"""Global Surah Discovery & Gene Myers' Bit-Parallel Phonetic Search Engine."""
from __future__ import annotations

import os
import logging
from collections import defaultdict
from dataclasses import dataclass
from typing import Optional, List, Tuple, Dict
import numpy as np

import config
from config import DEFAULT_REF_NORM_PH_PATH, DEFAULT_PH_INDEX_PATH
from src.models import PhonemeToken
from src.matching.phonetics import (
    normalize_phoneme_query,
    ISTIAADHA_PH,
    BASMALAH_PH,
    TAKBEER_PH,
    TASMEE_PH,
    PRAYER_EXCLUDED_VERSES,
)
from src.matching.kernels import _bit_parallel_search_fast, _refine_match_start

logger = logging.getLogger(__name__)


# ═══════════════════════════════════════════════════════════════════════════════
# 1. FUZZY BIT-PARALLEL SUBSTRING MATCHER
# ═══════════════════════════════════════════════════════════════════════════════

@dataclass(slots=True)
class FuzzyMatch:
    start: int
    end: int
    dist: int


def _filter_overlapping(matches: List[FuzzyMatch]) -> List[FuzzyMatch]:
    if not matches:
        return []
    matches.sort(key=lambda m: (m.start, m.end, m.dist))
    filtered = [matches[0]]
    for nxt in matches[1:]:
        cur = filtered[-1]
        if nxt.start < cur.end:
            if nxt.dist < cur.dist or (nxt.dist == cur.dist and (nxt.end - nxt.start) < (cur.end - cur.start)):
                filtered[-1] = nxt
        else:
            filtered.append(nxt)
    return filtered


def find_near_matches(
    query: str,
    text: str | np.ndarray,
    max_dist: int = 0,
    max_l_dist: Optional[int] = None,
) -> List[FuzzyMatch]:
    """Finds near-matches using Gene Myers' 64-bit bit-parallel DP search with exact start refinement."""
    effective_dist = max_dist if max_l_dist is None else max_l_dist
    if not query or len(text) == 0 or effective_dist < 0:
        return []
    q_codes = np.array([ord(c) for c in query[:64]], dtype=np.int32)
    t_codes = text if isinstance(text, np.ndarray) else np.array([ord(c) for c in text], dtype=np.int32)
    starts, ends, dists = _bit_parallel_search_fast(q_codes, t_codes, effective_dist)
    raw = _filter_overlapping([FuzzyMatch(int(s), int(e), int(d)) for s, e, d in zip(starts, ends, dists)])
    return [FuzzyMatch(int(_refine_match_start(q_codes, t_codes, m.end, m.dist)), m.end, m.dist) for m in raw]


# ═══════════════════════════════════════════════════════════════════════════════
# 2. PHONETIC SEARCH OVER BINARY NPY INDEX
# ═══════════════════════════════════════════════════════════════════════════════

@dataclass(slots=True)
class SurahSearchResult:
    surah_number: int
    ayah_number: int
    distance: int
    end_ayah_number: Optional[int] = None


@dataclass(slots=True)
class SurahDetectionResult:
    surah: int
    start_ayah: int
    end_ayah: Optional[int] = None
    start_time: float = 0.0
    end_time: float = 0.0
    confidence: float = 1.0
    token_start_idx: int = 0
    token_end_idx: int = -1



def _adaptive_error_ratio(q_len: int) -> float:
    """Scales error tolerance dynamically with length to prevent short-phrase false matches."""
    if q_len < 16:
        return 0.15
    elif q_len < 28:
        return 0.20
    return 0.25


class PhoneticSearch:
    """Fast global search over the normalized Quranic binary database."""

    def __init__(self):
        self._index_array: Optional[np.ndarray] = None
        self._ref_ph_norm: Optional[str] = None
        self._ref_codes: Optional[np.ndarray] = None
        self._ayah_starts: Dict[Tuple[int, int], int] = {}
        self._is_loaded: bool = False

    @property
    def is_loaded(self) -> bool:
        return self._is_loaded

    def load(self, ref_norm_ph_path: Optional[str] = None, ph_index_path: Optional[str] = None) -> None:
        if self._is_loaded:
            return
        ref_path = ref_norm_ph_path or DEFAULT_REF_NORM_PH_PATH
        npy_path = ph_index_path or DEFAULT_PH_INDEX_PATH

        if not os.path.exists(ref_path) or not os.path.exists(npy_path):
            raise FileNotFoundError(f"Missing phonetic reference files: {ref_path} or {npy_path}")

        with open(ref_path, "r", encoding="utf-8") as f:
            self._ref_ph_norm = f.read().strip()
        self._ref_codes = np.frombuffer(self._ref_ph_norm.encode("utf-32-le"), dtype="<i4").astype(np.int32, copy=False)

        arr = np.load(npy_path)
        if arr.ndim == 1:
            arr = arr.reshape(-1, 7)
        # Store only Surah (col 0) and Ayah (col 1) to conserve RAM
        self._index_array = arr[:, :2].astype(np.uint16)
        if len(self._index_array) > 0:
            # First index where (surah, ayah) changes gives O(1) prefix lookup
            changed = np.empty(len(self._index_array), dtype=np.bool_)
            changed[0] = True
            changed[1:] = (self._index_array[1:, 0] != self._index_array[:-1, 0]) | (
                self._index_array[1:, 1] != self._index_array[:-1, 1]
            )
            for idx in np.flatnonzero(changed):
                key = (int(self._index_array[idx, 0]), int(self._index_array[idx, 1]))
                self._ayah_starts.setdefault(key, int(idx))
        self._is_loaded = True

    def get_ayah_norm_prefix(self, surah: int, ayah: int, max_chars: int = 24) -> str:
        """Returns up to `max_chars` normalized reference phonemes starting at `(surah, ayah)`."""
        if not self._is_loaded or self._ref_ph_norm is None or self._index_array is None:
            return ""
        start = self._ayah_starts.get((surah, ayah))
        if start is None:
            return ""
        end = min(len(self._ref_ph_norm), start + max_chars)
        # Keep prefix strictly inside the same Surah
        while end > start and int(self._index_array[end - 1, 0]) != surah:
            end -= 1
        return self._ref_ph_norm[start:end]

    def search(self, query: str, error_ratio: Optional[float] = None) -> List[SurahSearchResult]:
        if not self._is_loaded or self._ref_codes is None or self._index_array is None:
            return []
        norm_query = normalize_phoneme_query(query)
        if not norm_query:
            return []

        ratio = error_ratio if error_ratio is not None else getattr(config, "DETECTOR_ERROR_RATIO", 0.20)
        max_edits = int(min(len(norm_query), 64) * ratio)
        outs = find_near_matches(norm_query, self._ref_codes, max_edits)

        results = []
        for out in outs:
            s_row = self._index_array[out.start]
            e_row = self._index_array[max(0, out.end - 1)]
            surah_s = int(s_row[0])
            surah_e = int(e_row[0])
            if surah_s == surah_e:
                results.append(SurahSearchResult(
                    surah_number=surah_s,
                    ayah_number=int(s_row[1]),
                    distance=out.dist,
                    end_ayah_number=int(e_row[1]),
                ))
            else:
                mid_idx = (out.start + out.end) // 2
                mid_row = self._index_array[mid_idx]
                target_surah = int(mid_row[0])
                if target_surah == surah_s:
                    results.append(SurahSearchResult(
                        surah_number=surah_s,
                        ayah_number=int(s_row[1]),
                        distance=out.dist,
                        end_ayah_number=int(mid_row[1]),
                    ))
                else:
                    results.append(SurahSearchResult(
                        surah_number=surah_e,
                        ayah_number=1,
                        distance=out.dist,
                        end_ayah_number=int(e_row[1]),
                    ))
        results.sort(key=lambda r: r.distance)
        return results



# ═══════════════════════════════════════════════════════════════════════════════
# 3. SURAH DISCOVERY & TIMELINE DETECTOR
def _merge_same_surah_clusters(
    cluster_list: List[List[Tuple[int, int, int, float]]]
) -> List[List[Tuple[int, int, int, float]]]:
    """Merges consecutive clusters belonging to the same Surah."""
    merged: List[List[Tuple[int, int, int, float]]] = []
    for c in cluster_list:
        if not merged:
            merged.append(c)
        elif c[0][1] == merged[-1][0][1]:
            merged[-1].extend(c)
        else:
            merged.append(c)
    return merged


def _suppress_sandwich_clusters(
    cluster_list: List[List[Tuple[int, int, int, float]]],
    inter_basmalah_hits: List[Tuple[int, int, int, float]],
) -> List[List[Tuple[int, int, int, float]]]:
    """Suppresses isolated 1-2 ayah Mutashabihat glitches sandwiched between two sections of the same Surah (A -> B -> A)."""
    if len(cluster_list) < 3:
        return cluster_list

    modified = True
    current = cluster_list
    while modified and len(current) >= 3:
        modified = False
        new_clusters: List[List[Tuple[int, int, int, float]]] = []
        i = 0
        while i < len(current):
            if 0 < i < len(current) - 1:
                prev_s = current[i - 1][0][1]
                next_s = current[i + 1][0][1]
                curr_s = current[i][0][1]
                if prev_s == next_s and curr_s != prev_s:
                    b_ayahs = [h[2] for h in current[i] if h[1] == curr_s]
                    ayah_span = (max(b_ayahs) - min(b_ayahs) + 1) if b_ayahs else 1
                    c_start = current[i][0][0]
                    prev_end = current[i - 1][-1][0]
                    has_bas = any(prev_end <= b[0] <= c_start + 16 for b in inter_basmalah_hits)
                    prev_ayahs = [h[2] for h in current[i - 1] if h[1] == prev_s]
                    next_ayahs = [h[2] for h in current[i + 1] if h[1] == next_s]
                    sequential_resume = (
                        bool(prev_ayahs)
                        and bool(next_ayahs)
                        and 0 < (min(next_ayahs) - max(prev_ayahs)) <= ayah_span + 2
                    )
                    if not has_bas and (ayah_span <= 2 or len(current[i]) <= 3 or sequential_resume):
                        # Suppress sandwich glitch: merge prev and next
                        new_clusters[-1].extend(current[i + 1])
                        i += 2  # skip current and next
                        modified = True
                        continue
            new_clusters.append(current[i])
            i += 1
        current = _merge_same_surah_clusters(new_clusters)
    return current


def _filter_spurious_edge_clusters(
    cluster_list: List[List[Tuple[int, int, int, float]]],
    inter_basmalah_hits: List[Tuple[int, int, int, float]],
) -> List[List[Tuple[int, int, int, float]]]:
    """Filters spurious 1-ayah edge clusters that lack Basmalah in multi-surah audio."""
    if len(cluster_list) <= 1:
        return cluster_list
    filtered = []
    for c in cluster_list:
        s = c[0][1]
        ayahs = [h[2] for h in c if h[1] == s]
        ayah_span = (max(ayahs) - min(ayahs) + 1) if ayahs else 1
        c_start = c[0][0]
        has_bas = any(abs(b[0] - c_start) <= 24 for b in inter_basmalah_hits)
        # In multi-surah, an isolated edge cluster with only 1 Ayah and <= 2 hits without Basmalah is a spurious glitch
        if ayah_span == 1 and len(c) <= 2 and not has_bas and len(cluster_list) > 1:
            continue
        filtered.append(c)
    return filtered if filtered else cluster_list


def _split_intra_surah_resets(
    cluster_list: List[List[Tuple[int, int, int, float]]],
    aligned_phonemes: List[PhonemeToken],
    inter_basmalah_hits: List[Tuple[int, int, int, float]],
    sample_length: int,
) -> List[List[Tuple[int, int, int, float]]]:
    """Splits a same-surah cluster on teaser resets, Basmalah resets, or inter-rak'ah prayer phrases."""
    if not cluster_list:
        return cluster_list

    total_toks = len(aligned_phonemes)
    result: List[List[Tuple[int, int, int, float]]] = []
    for c in cluster_list:
        if len(c) < 2:
            result.append(c)
            continue

        cur = list(c)
        while len(cur) >= 2:
            surah = cur[0][1]
            split_idx: Optional[int] = None

            # Condition 1: explicit Basmalah probe inside cluster (excluding 27:30 internal Basmalah)
            for b in inter_basmalah_hits:
                b_off = b[0]
                if cur[0][0] < b_off < cur[-1][0]:
                    k = next((idx for idx, h in enumerate(cur) if h[0] >= b_off), None)
                    if k is not None and 0 < k < len(cur):
                        prev_ay = cur[k - 1][2]
                        next_ay = cur[k][2]
                        is_naml_internal = surah == 27 and prev_ay <= 31 and next_ay >= 29 and next_ay >= prev_ay
                        if not is_naml_internal:
                            split_idx = k
                            break

            # Condition 2: strong backward jump back to opening ayahs with forward confirmation
            if split_idx is None:
                for k in range(1, len(cur)):
                    ay_prev = cur[k - 1][2]
                    ay_curr = cur[k][2]
                    if ay_curr <= 3 and (ay_prev - ay_curr) >= 5:
                        rem = len(cur) - k
                        lookahead = cur[k : k + min(3, rem)]
                        if rem >= 2 and all(h[2] < ay_prev - 2 for h in lookahead):
                            split_idx = k
                            break

            # Condition 3: unprobed inter-rak'ah gap (>= 20 tokens) containing Takbeer / Tasmee' / Isti'adha
            if split_idx is None:
                for k in range(1, len(cur)):
                    off_prev, _, ay_prev, _ = cur[k - 1]
                    off_curr, _, ay_curr, _ = cur[k]
                    if off_curr - off_prev < 20:
                        continue
                    lo_ay = max(1, min(ay_prev, ay_curr) - 1)
                    hi_ay = max(ay_prev, ay_curr) + 1
                    excluded = any((surah, a) in PRAYER_EXCLUDED_VERSES for a in range(lo_ay, min(hi_ay + 1, lo_ay + 10)))
                    if excluded:
                        continue
                    g_toks = aligned_phonemes[off_prev : min(total_toks, off_curr + sample_length)]
                    g_str = "".join(t.phoneme for t in g_toks)
                    found_prayer = False
                    if len(g_str) >= len(TAKBEER_PH) - 4 and find_near_matches(TAKBEER_PH, g_str, max_l_dist=3):
                        found_prayer = True
                    elif len(g_str) >= len(TASMEE_PH) - 6 and find_near_matches(TASMEE_PH, g_str, max_l_dist=5):
                        found_prayer = True
                    elif surah != 16 and len(g_str) >= len(ISTIAADHA_PH) - 6:
                        max_d_ist = max(3, int(len(ISTIAADHA_PH) * 0.28))
                        if find_near_matches(ISTIAADHA_PH, g_str, max_l_dist=max_d_ist):
                            found_prayer = True
                    if found_prayer:
                        split_idx = k
                        break

            if split_idx is None:
                break
            result.append(cur[:split_idx])
            cur = cur[split_idx:]

        if cur:
            result.append(cur)

    return result


class SurahDetector:
    """Discovers recited Surah and Ayah range in continuous recitation audio."""

    def __init__(self):
        self._phonetic_search = PhoneticSearch()
        self._is_initialized = False

    @property
    def is_initialized(self) -> bool:
        return self._is_initialized

    def initialize(
        self,
        ref_norm_ph_path: Optional[str] = None,
        ph_index_path: Optional[str] = None,
        **kwargs,
    ) -> None:
        if self._is_initialized:
            return
        self._phonetic_search.load(ref_norm_ph_path=ref_norm_ph_path, ph_index_path=ph_index_path)
        self._is_initialized = True

    def detect_single_surah(
        self, aligned_phonemes: List[PhonemeToken], sample_length: int = 35
    ) -> SurahDetectionResult:
        if not aligned_phonemes:
            return SurahDetectionResult(surah=1, start_ayah=1, end_ayah=1)

        total_toks = len(aligned_phonemes)

        # Probe opening window offsets to be robust to Isti'adha, Basmalah, or intro silence
        probe_offsets = [off for off in (0, 8, 16, 24, 32, 48, 64, 80, 100, 120, 150, 180) if off + 15 <= total_toks]
        if not probe_offsets and total_toks >= 6:
            probe_offsets = [0]

        surah_scores: Dict[int, float] = defaultdict(float)
        surah_counts: Dict[int, int] = defaultdict(int)
        surah_candidates: Dict[int, List[Tuple[int, float, int, int]]] = defaultdict(list)

        def _probe_slice(offset: int) -> None:
            for slen in (16, 28):
                slice_tokens = aligned_phonemes[offset:offset + slen]
                q = "".join(p.phoneme for p in slice_tokens)
                norm_q = normalize_phoneme_query(q)
                q_len = min(len(norm_q), 64)
                if q_len >= 6:
                    ratio = _adaptive_error_ratio(q_len)
                    res = self._phonetic_search.search(q, error_ratio=ratio)
                    if res:
                        best_d = res[0].distance
                        for b in res:
                            if b.distance > best_d + 1:
                                break
                            norm_dist = b.distance / max(1, q_len)
                            w = max(0.01, 1.0 - norm_dist)
                            if b.distance > best_d:
                                w *= 0.6
                            surah_scores[b.surah_number] += w
                            surah_counts[b.surah_number] += 1
                            surah_candidates[b.surah_number].append((b.distance, norm_dist, b.ayah_number, offset))

        for offset in probe_offsets:
            _probe_slice(offset)

        # Adaptive sweep fallback: if opening probes found no match or noisy match (long intro/Dua)
        best_norm_pre = min((c[1] for c_list in surah_candidates.values() for c in c_list), default=1.0)
        if (not surah_candidates or best_norm_pre > 0.35) and total_toks > 180:
            for offset in range(210, total_toks - sample_length, 45):
                _probe_slice(offset)
                curr_best = min((c[1] for c_list in surah_candidates.values() for c in c_list), default=1.0)
                if curr_best <= 0.20:
                    break

        if surah_candidates:
            # If Surah 1:1 (Basmalah) matched but a non-1 Surah exists with strong votes, select non-1
            non_1_surahs = {s: sc for s, sc in surah_scores.items() if s != 1}
            if non_1_surahs and surah_counts[1] <= 2 and all(c[2] == 1 for c in surah_candidates.get(1, [])):
                best_surah = max(non_1_surahs.keys(), key=lambda s: (surah_counts[s], surah_scores[s]))
            else:
                best_surah = max(surah_scores.keys(), key=lambda s: (surah_counts[s], surah_scores[s]))

            best_list = surah_candidates[best_surah]
            best_list.sort(key=lambda c: (c[0], c[1]))
            _, best_norm, _, best_offset = best_list[0]

            # Outlier-resistant start Ayah: consider probes within best_distance + 2
            min_dist = best_list[0][0]
            reliable_probes = [c for c in best_list if c[0] <= min_dist + 2]
            # Resolve start Ayah from the earliest temporal probe window (near t ≈ 0s)
            earliest_off = min(c[3] for c in reliable_probes)
            opening_probes = [c for c in reliable_probes if c[3] <= earliest_off + 32]
            opening_probes.sort(key=lambda c: (c[0], c[1], c[2], c[3]))
            start_ayah = opening_probes[0][2]

            # Determine end Ayah by probing near the recitation tail
            confirmed_end_ayah: Optional[int] = None
            if total_toks > sample_length:
                tail_offsets = [
                    total_toks - sample_length,
                    total_toks - sample_length - 15,
                    total_toks - sample_length - 35,
                    total_toks - sample_length - 60,
                    total_toks - sample_length - 90,
                    total_toks - sample_length - 120,
                ]
                for end_offset in tail_offsets:
                    if end_offset > best_offset and end_offset >= 0:
                        slice_tokens = aligned_phonemes[end_offset:end_offset + sample_length]
                        q = "".join(p.phoneme for p in slice_tokens)
                        norm_q = normalize_phoneme_query(q)
                        q_len = min(len(norm_q), 64)
                        if len(norm_q) >= 6:
                            ratio = _adaptive_error_ratio(q_len)
                            res = self._phonetic_search.search(q, error_ratio=ratio)
                            for r in res:
                                if r.surah_number == best_surah and r.ayah_number >= start_ayah:
                                    target_ay = r.end_ayah_number or r.ayah_number
                                    confirmed_end_ayah = max(confirmed_end_ayah or start_ayah, target_ay)
                                    break
                            if confirmed_end_ayah is not None:
                                break

            return SurahDetectionResult(
                surah=best_surah,
                start_ayah=start_ayah,
                end_ayah=confirmed_end_ayah,
                start_time=aligned_phonemes[0].start,
                end_time=aligned_phonemes[-1].end,
                confidence=max(0.5, 1.0 - best_norm),
            )


        return SurahDetectionResult(
            surah=1,
            start_ayah=1,
            end_ayah=None,
            start_time=aligned_phonemes[0].start,
            end_time=aligned_phonemes[-1].end,
            confidence=0.5,
        )

    def detect_multi_surah(
        self,
        aligned_phonemes: List[PhonemeToken],
        sample_length: int = 24,
        step: int = 16,
    ) -> List[SurahDetectionResult]:
        """Discovers sequential Surahs in continuous recitation audio (Waqf, Sakt, Wasl, with or without Basmalah)."""
        if not aligned_phonemes:
            return [SurahDetectionResult(surah=1, start_ayah=1, end_ayah=1, token_start_idx=0, token_end_idx=0)]

        total_toks = len(aligned_phonemes)
        if total_toks < 60:
            single = self.detect_single_surah(aligned_phonemes)
            single.token_start_idx = 0
            single.token_end_idx = total_toks
            return [single]

        # 1. Timeline sliding probe using Gene Myers' 64-bit Bit-Parallel search
        # Dense step=16 guarantees reliable hits for short 3-ayah Surahs (103, 106, 108, 112)
        effective_step = 16 if step == 16 else (step or 16)
        probe_hits: List[Tuple[int, int, int, float]] = []  # (offset, surah, ayah, norm_dist)
        active_surah: Optional[int] = None
        active_ayah: Optional[int] = None
        for offset in range(0, max(1, total_toks - 12), effective_step):
            slice_tokens = aligned_phonemes[offset : offset + sample_length]
            q = "".join(p.phoneme for p in slice_tokens)
            norm_q = normalize_phoneme_query(q)
            q_len = min(len(norm_q), 64)
            if q_len < 10:
                continue

            ratio = _adaptive_error_ratio(q_len)
            res = self._phonetic_search.search(q, error_ratio=ratio)
            if res:
                top = res[0]
                chosen = top
                if active_surah is not None:
                    # Break Mutashabihat ties in favor of the active Surah when continuing monotonically
                    for cand in res:
                        if cand.surah_number == active_surah:
                            if cand.distance == top.distance or (
                                cand.distance <= top.distance + 1
                                and active_ayah is not None
                                and 0 <= cand.ayah_number - active_ayah <= 4
                            ):
                                chosen = cand
                                break
                norm_d = chosen.distance / max(1, q_len)
                if norm_d <= 0.22:
                    probe_hits.append((offset, chosen.surah_number, chosen.ayah_number, norm_d))
                    active_surah = chosen.surah_number
                    active_ayah = chosen.ayah_number

        if not probe_hits:
            single = self.detect_single_surah(aligned_phonemes)
            single.token_start_idx = 0
            single.token_end_idx = total_toks
            return [single]

        # 2. Local inter-surah Basmalah disambiguation
        # A (1:1) hit is genuine Al-Fatiha Ayah 1 only when locally followed by (1:2+);
        # otherwise (even if Al-Fatiha is recited elsewhere in a Taraweeh recording) it is an inter-surah Basmalah.
        inter_basmalah_hits: List[Tuple[int, int, int, float]] = []
        filtered_hits: List[Tuple[int, int, int, float]] = []
        for h in probe_hits:
            if h[1] == 1 and h[2] == 1:
                is_local_fatiha = any(
                    other[1] == 1 and other[2] >= 2 and h[0] < other[0] <= h[0] + 64
                    for other in probe_hits
                )
                if not is_local_fatiha:
                    inter_basmalah_hits.append(h)
                else:
                    filtered_hits.append(h)
            else:
                filtered_hits.append(h)

        if not filtered_hits:
            single = self.detect_single_surah(aligned_phonemes)
            single.token_start_idx = 0
            single.token_end_idx = total_toks
            return [single]

        # 3. Temporal grouping into consecutive candidate clusters
        clusters: List[List[Tuple[int, int, int, float]]] = []
        for h in filtered_hits:
            if not clusters:
                clusters.append([h])
            elif h[1] == clusters[-1][0][1]:
                clusters[-1].append(h)
            else:
                clusters.append([h])

        # 4. Filter isolated noise spikes (< 2 hits) and merge consecutive same-surah clusters
        valid_clusters = [c for c in clusters if len(c) >= 2]
        clusters = _merge_same_surah_clusters(valid_clusters)

        # 5. Minimum Macro-Block Support Filter
        # In multi-Surah recitations, an independent Surah block must have at least 2 hits (to support short 3-ayah Surahs)
        if len(clusters) > 1:
            clusters = [c for c in clusters if len([h for h in c if h[1] == c[0][1]]) >= 2]

        # 5.1 Suppress A -> B -> A sandwich false positives (e.g. 1-ayah Mutashabihat glitches)
        clusters = _suppress_sandwich_clusters(clusters, inter_basmalah_hits)

        # 5.2 Filter spurious 1-ayah edge glitches lacking Basmalah
        clusters = _filter_spurious_edge_clusters(clusters, inter_basmalah_hits)

        # Merge adjacent clusters if any same-surah neighbors remain
        clusters = _merge_same_surah_clusters(clusters)

        # 5.3 Split intra-surah restarts / teaser intros / inter-rak'ah prayer boundaries
        clusters = _split_intra_surah_resets(clusters, aligned_phonemes, inter_basmalah_hits, sample_length)

        # If filtered to empty or single cluster, fallback to proven single-surah detector
        if not clusters or len(clusters) == 1:
            single = self.detect_single_surah(aligned_phonemes)
            single.token_start_idx = 0
            single.token_end_idx = total_toks
            return [single]

        # 6. Build timeline partitions with acoustic pause snapping
        results: List[SurahDetectionResult] = []
        num_clusters = len(clusters)
        prev_end = 0

        for i, cluster in enumerate(clusters):
            surah = cluster[0][1]
            surah_hits = [c for c in cluster if c[1] == surah]
            ayahs = [c[2] for c in surah_hits] if surah_hits else [c[2] for c in cluster]
            s_ayah = min(ayahs)
            e_ayah = max(ayahs)

            tok_start = 0 if i == 0 else prev_end

            if i + 1 < num_clusters:
                next_surah = clusters[i + 1][0][1]
                next_hits = [c for c in clusters[i + 1] if c[1] == next_surah]
                off_last = surah_hits[-1][0] if surah_hits else cluster[-1][0]
                off_next = next_hits[0][0] if next_hits else clusters[i + 1][0][0]

                # Check if a prayer phrase (Takbeer/Tasmee') or preamble (Isti'adha/Basmalah) is recited in the transition gap
                gap_tok_start = max(0, off_last)
                gap_tok_end = min(total_toks, off_next + sample_length)
                gap_tokens = aligned_phonemes[gap_tok_start:gap_tok_end]
                gap_str = "".join(t.phoneme for t in gap_tokens)

                preamble_candidates: List[int] = []

                # A. Takbeer check in transition gap
                # Strictly excluded on Quranic verses containing or resembling Allahu Akbar (e.g. 29:45, 88:24)
                if (surah, e_ayah) not in PRAYER_EXCLUDED_VERSES and (next_surah, 1) not in PRAYER_EXCLUDED_VERSES:
                    if len(gap_str) >= len(TAKBEER_PH) - 4:
                        max_d_tak = 3
                        tak_m = find_near_matches(TAKBEER_PH, gap_str, max_l_dist=max_d_tak)
                        if tak_m:
                            consumed = 0
                            for g_i, tok in enumerate(gap_tokens):
                                consumed += len(tok.phoneme)
                                if consumed > tak_m[0].start:
                                    preamble_candidates.append(gap_tok_start + g_i)
                                    break

                # B. Tasmee' check in transition gap
                # Strictly excluded on Quranic verses resembling Tasmee' (e.g. 58:1, 3:181)
                if (surah, e_ayah) not in PRAYER_EXCLUDED_VERSES and (next_surah, 1) not in PRAYER_EXCLUDED_VERSES:
                    if len(gap_str) >= len(TASMEE_PH) - 6:
                        max_d_tas = 5
                        tas_m = find_near_matches(TASMEE_PH, gap_str, max_l_dist=max_d_tas)
                        if tas_m:
                            consumed = 0
                            for g_i, tok in enumerate(gap_tokens):
                                consumed += len(tok.phoneme)
                                if consumed > tas_m[0].start:
                                    preamble_candidates.append(gap_tok_start + g_i)
                                    break

                # C. Isti'adha check in transition gap
                if len(gap_str) >= len(ISTIAADHA_PH) - 6:
                    max_d_ist = max(3, int(len(ISTIAADHA_PH) * 0.28))
                    ist_m = find_near_matches(ISTIAADHA_PH, gap_str, max_l_dist=max_d_ist)
                    if ist_m:
                        consumed = 0
                        for g_i, tok in enumerate(gap_tokens):
                            consumed += len(tok.phoneme)
                            if consumed > ist_m[0].start:
                                preamble_candidates.append(gap_tok_start + g_i)
                                break

                # D. Basmalah check in transition gap (prefer exact start offset over coarse probe window offset)
                gap_bas_probes = [h for h in inter_basmalah_hits if gap_tok_start <= h[0] <= off_next]
                bas_found = False
                if len(gap_str) >= len(BASMALAH_PH) - 6:
                    max_d_bas = max(3, int(len(BASMALAH_PH) * 0.28))
                    bas_m = find_near_matches(BASMALAH_PH, gap_str, max_l_dist=max_d_bas)
                    if bas_m:
                        consumed = 0
                        for g_i, tok in enumerate(gap_tokens):
                            consumed += len(tok.phoneme)
                            if consumed > bas_m[0].start:
                                preamble_candidates.append(gap_tok_start + g_i)
                                bas_found = True
                                break
                if not bas_found and gap_bas_probes:
                    preamble_candidates.append(gap_bas_probes[0][0])

                preamble_tok_idx = min(preamble_candidates) if preamble_candidates else None

                # Boundary assignment:
                if preamble_tok_idx is not None and preamble_tok_idx > off_last:
                    # Place boundary before the preamble so Surah B receives all preamble tokens
                    tok_end = preamble_tok_idx
                else:
                    # No preamble detected: pinpoint where next_surah's opening ayah actually begins
                    # so trailing phonemes of Cluster A aren't truncated at coarse probe step `off_next`.
                    next_s_ayah = min(c[2] for c in next_hits) if next_hits else clusters[i + 1][0][2]
                    target_prefix = self._phonetic_search.get_ayah_norm_prefix(next_surah, next_s_ayah, max_chars=20)
                    tok_end = None
                    if len(target_prefix) >= 10:
                        pfx_end = min(total_toks, off_next + max(sample_length, 48))
                        pfx_tokens = aligned_phonemes[gap_tok_start:pfx_end]
                        tok_norm_lens = [len(normalize_phoneme_query(t.phoneme)) for t in pfx_tokens]
                        norm_gap = "".join(normalize_phoneme_query(t.phoneme) for t in pfx_tokens)
                        max_d_pfx = max(2, int(len(target_prefix) * 0.25))
                        pfx_m = find_near_matches(target_prefix, norm_gap, max_l_dist=max_d_pfx)
                        if pfx_m:
                            consumed = 0
                            for g_i, n_len in enumerate(tok_norm_lens):
                                consumed += n_len
                                if consumed > pfx_m[0].start and n_len > 0:
                                    cand_end = gap_tok_start + g_i
                                    if off_last < cand_end < pfx_end:
                                        tok_end = cand_end
                                    break
                    if tok_end is None:
                        mid = (off_last + sample_length + off_next) // 2
                        tok_end = max(off_last + 1, min(mid, off_next))
            else:
                tok_end = total_toks

            prev_end = tok_end

            # Determine end ayah: if final cluster, probe tail like detect_single_surah
            confirmed_end: Optional[int] = e_ayah if e_ayah > s_ayah else None
            if i == num_clusters - 1 and (tok_end - tok_start) > sample_length:
                tail_offsets = [
                    tok_end - sample_length,
                    tok_end - sample_length - 15,
                    tok_end - sample_length - 35,
                    tok_end - sample_length - 60,
                ]
                for end_offset in tail_offsets:
                    if end_offset >= tok_start:
                        slice_toks = aligned_phonemes[end_offset : end_offset + sample_length]
                        q = "".join(p.phoneme for p in slice_toks)
                        norm_q = normalize_phoneme_query(q)
                        q_l = min(len(norm_q), 64)
                        if len(norm_q) >= 6:
                            res = self._phonetic_search.search(q, error_ratio=_adaptive_error_ratio(q_l))
                            for r in res:
                                if r.surah_number == surah and r.ayah_number >= s_ayah:
                                    target_ay = r.end_ayah_number or r.ayah_number
                                    confirmed_end = max(confirmed_end or s_ayah, target_ay)
                                    break
                            if confirmed_end is not None:
                                break

            norm_vals = [c[3] for c in surah_hits] if surah_hits else [c[3] for c in cluster]
            avg_norm = sum(norm_vals) / len(norm_vals)
            results.append(
                SurahDetectionResult(
                    surah=surah,
                    start_ayah=s_ayah,
                    end_ayah=confirmed_end,
                    start_time=aligned_phonemes[tok_start].start,
                    end_time=aligned_phonemes[min(tok_end - 1, total_toks - 1)].end,
                    confidence=round(max(0.5, 1.0 - avg_norm), 2),
                    token_start_idx=tok_start,
                    token_end_idx=tok_end,
                )
            )

        return results

