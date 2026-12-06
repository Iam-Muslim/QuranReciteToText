"""Phase 3 Matcher: 3D JumpDTW Dynamic Programming Quran Recitation Aligner.

Orchestrates forward recitation matching, repetition tracking,
and canonical Ayah segment construction from Medina Mushaf reference.
"""

from __future__ import annotations

import os
import json
import logging
import math
from dataclasses import dataclass
from typing import Optional, List, Dict, Any, Set, Tuple
from collections import defaultdict
import numpy as np

import config
from config import DEFAULT_QURAN_PHONEMES_PATH
from src.models import (
    PhonemeToken,
    QuranWord,
    QuranSegment,
    AyahSubSegment,
)
from src.matching.phonetics import (
    get_sub_cost_table,
    normalize_phoneme_query,
    detect_cross_word_sakin_merge,
    _compute_insertion_costs_fast,
    _compute_deletion_costs_fast,
    ISTIAADHA_TEXT,
    ISTIAADHA_PH,
    ZERO_COST_MARKERS,
    TAKBEER_TEXT,
    TAKBEER_PH,
    TASMEE_TEXT,
    TASMEE_PH,
    PRAYER_EXCLUDED_VERSES,
)
from src.aligner.ctc_aligner import (
    FRAME_STEP,
    _compute_frame_rms_db,
    compute_10ms_mel_band,
    compute_10ms_rms_db,
    find_idgham_release_boundary,
    find_wasl_spectral_boundary,
)
from src.matching.kernels import _global_viterbi_fast
from src.matching.reference import RefWord, SurahReferenceData
from src.matching.detector import SurahDetector, SurahDetectionResult, find_near_matches

logger = logging.getLogger(__name__)


# ═══════════════════════════════════════════════════════════════════════════════
# 1. MATCHER CONFIGURATION
# ═══════════════════════════════════════════════════════════════════════════════

@dataclass(frozen=True, slots=True)
class MatcherConfig:
    """Hyperparameter configuration for recitation alignment."""
    cost_substitution: float = getattr(config, "COST_SUBSTITUTION", 1.00)
    cost_deletion: float = getattr(config, "COST_DELETION", 1.00)
    cost_insertion: float = getattr(config, "COST_INSERTION", 0.75)
    acoustic_confusion_cost: float = getattr(config, "ACOUSTIC_CONFUSION_COST", 0.25)
    wrap_penalty: float = getattr(config, "WRAP_PENALTY", 0.80)
    wrap_span_weight: float = getattr(config, "WRAP_SPAN_WEIGHT", 0.05)
    min_word_coverage: float = getattr(config, "MIN_WORD_COVERAGE", 0.35)


# ═══════════════════════════════════════════════════════════════════════════════
# 2. WORD & SEGMENT BUILDERS
# ═══════════════════════════════════════════════════════════════════════════════

def _build_qword(rw: RefWord, tokens: List[PhonemeToken], score: float) -> QuranWord:
    """Creates a unified QuranWord instance with phoneme breakdown and raw ASR bounds."""
    r_start = tokens[0].raw_start if tokens[0].raw_start is not None else tokens[0].start
    r_end = tokens[-1].raw_end if tokens[-1].raw_end is not None else tokens[-1].end
    qw = QuranWord(
        word=rw.uthmani,
        location=rw.location,
        ref=rw.phoneme,
        start=round(tokens[0].start, 3),
        end=round(tokens[-1].end, 3),
        score=round(score, 2),
        phonemes=[t.to_dict() for t in tokens],
        raw_start=round(r_start, 3),
        raw_end=round(r_end, 3),
    )
    return qw



def _align_and_package_ayahs(
    aligned_tokens: List[PhonemeToken],
    ref_data: SurahReferenceData,
    start_word_index: int = 0,
    target_end_ayah: Optional[int] = None,
    matcher_cfg: Optional[MatcherConfig] = None,
) -> List[QuranSegment]:
    """Aligns speech tokens against Surah reference using JumpDTW Dynamic Programming."""
    if not aligned_tokens or ref_data.num_words == 0:
        return []

    cfg = matcher_cfg or MatcherConfig()
    total_tokens = len(aligned_tokens)
    asr_str = "".join(t.phoneme for t in aligned_tokens)

    # Fast char-to-token index lookup
    char_to_tok: List[int] = []
    for tok_idx, t in enumerate(aligned_tokens):
        char_to_tok.extend([tok_idx] * len(t.phoneme))
    char_to_tok.append(total_tokens)

    word_count = ref_data.num_words
    win_back = int(getattr(config, "MATCHER_WINDOW_BACK_WORDS", 2))
    win_pad = int(getattr(config, "MATCHER_WINDOW_PAD_WORDS", 150))
    win_forward = int(getattr(config, "MATCHER_WINDOW_FORWARD_WORDS", 30))
    min_phonemes_per_word = max(1.0, float(getattr(config, "MATCHER_MIN_PHONEMES_PER_WORD", 4.0)))
    win_start = max(0, start_word_index - win_back)

    # Robust window bounds: never truncate below the acoustic length estimate.
    est_words = int(math.ceil(len(asr_str) / min_phonemes_per_word)) + win_pad
    min_required_end = start_word_index + est_words

    if target_end_ayah is not None and target_end_ayah in ref_data.ayah_to_words:
        target_end_word = ref_data.ayah_to_words[target_end_ayah][-1].global_index + 1
        win_end = min(word_count, max(min_required_end, target_end_word + win_forward))
    else:
        win_end = min(word_count, min_required_end)

    p_start = ref_data.word_boundaries[win_start]
    p_end = ref_data.word_boundaries[win_end] if win_end < word_count else len(ref_data.full_phonemes)

    sub_r_str = ref_data.full_phonemes[p_start:p_end]
    n = len(sub_r_str)
    if n == 0:
        return []

    sub_phone_to_word = ref_data.flat_phone_to_word[p_start:p_end]
    p_codes = np.array([ord(c) for c in asr_str], dtype=np.int32)
    r_codes = np.array([ord(c) for c in sub_r_str], dtype=np.int32)

    diff = sub_phone_to_word[1:] != sub_phone_to_word[:-1]
    word_starts_mask = np.empty(n + 1, dtype=np.bool_)
    word_ends_mask = np.empty(n + 1, dtype=np.bool_)
    word_starts_mask[0] = True
    word_starts_mask[1:n] = diff
    word_starts_mask[n] = False
    word_ends_mask[0] = False
    word_ends_mask[1:n] = diff
    word_ends_mask[n] = True

    # Fast JIT-vectorized edit costs
    ins_costs = _compute_insertion_costs_fast(p_codes, cfg.cost_insertion, cfg.acoustic_confusion_cost)
    del_costs = _compute_deletion_costs_fast(r_codes, cfg.cost_deletion, cfg.acoustic_confusion_cost)
    sub_table = get_sub_cost_table(cfg.acoustic_confusion_cost)

    _, _, _, char_word_map, char_j_map = _global_viterbi_fast(
        p_codes=p_codes,
        r_codes=r_codes,
        r_phone_to_word=sub_phone_to_word,
        word_starts_mask=word_starts_mask,
        word_ends_mask=word_ends_mask,
        del_costs=del_costs,
        ins_costs=ins_costs,
        sub_table=sub_table,
        wrap_penalty=cfg.wrap_penalty,
        wrap_span_weight=cfg.wrap_span_weight,
    )

    matched_word_tokens: Dict[int, List[List[PhonemeToken]]] = defaultdict(list)
    matched_word_scores: Dict[int, float] = {}

    word_passes: List[Tuple[int, int, int]] = []
    curr_w = -1
    span_s = -1
    m = len(asr_str)

    for i in range(m):
        w = int(char_word_map[i])
        is_jump = (i > 0 and char_j_map[i] >= 0 and char_j_map[i - 1] >= 0 and char_j_map[i] < char_j_map[i - 1])
        if w != curr_w or is_jump:
            if curr_w >= 0 and span_s >= 0:
                word_passes.append((curr_w, span_s, i))
            curr_w = w
            span_s = i if w >= 0 else -1

    if curr_w >= 0 and span_s >= 0:
        word_passes.append((curr_w, span_s, m))

    min_cov = getattr(cfg, "min_word_coverage", getattr(config, "MIN_WORD_COVERAGE", 0.35))
    _harakat_straddle = frozenset("\u064E\u064F\u0650")
    skip_next_start_tok = -1

    for idx_wp, (w, s_char, e_char) in enumerate(word_passes):
        if e_char > s_char:
            t_s = char_to_tok[s_char]
            t_e = char_to_tok[e_char]
            if skip_next_start_tok >= 0:
                if t_s == skip_next_start_tok and t_s + 1 <= t_e:
                    t_s += 1
                skip_next_start_tok = -1

            rw = ref_data.words[w] if 0 <= w < word_count else None
            if (
                rw is not None
                and e_char < m
                and t_e < total_tokens
                and char_to_tok[e_char] == char_to_tok[e_char - 1]
            ):
                straddle_tok = aligned_tokens[t_e]
                sph = straddle_tok.phoneme
                if (
                    len(sph) == 2
                    and sph[1] in _harakat_straddle
                    and sph[0] != sph[1]
                    and rw.phoneme.endswith(sph[0])
                ):
                    w_next = int(char_word_map[e_char])
                    if w_next < 0 or not ref_data.words[w_next].phoneme.startswith(sph[0]):
                        t_e += 1
                        skip_next_start_tok = char_to_tok[e_char]

            if t_e > t_s and rw is not None:
                ref_len = len(rw.phoneme)

                # Reference boundary for word w within the current sub_r_str window
                w_j_start = ref_data.word_boundaries[w] - p_start
                w_j_end = ref_data.word_boundaries[w + 1] - p_start

                # Count unique reference phoneme positions covered in this pass
                covered_j = set()
                for i in range(s_char, e_char):
                    j = int(char_j_map[i])
                    if w_j_start <= j < w_j_end:
                        covered_j.add(j)

                ref_covered = len(covered_j)
                coverage = ref_covered / max(1, ref_len)

                # Pure coverage guard (no confidence check, robust to noisy/fast ASR):
                # 1. Short words (<= 2 chars like "وَ", "فَ") require at least 1 covered char.
                # 2. Longer words (>= 3 chars) require at least 2 covered chars AND coverage >= min_cov.
                if ref_len <= 2:
                    if ref_covered < 1:
                        continue
                else:
                    if ref_covered < 2 or coverage < min_cov:
                        continue

                w_toks = aligned_tokens[t_s:t_e]
                matched_word_tokens[w].append(w_toks)
                w_conf = sum(t.confidence for t in w_toks) / len(w_toks)
                matched_word_scores[w] = round(min(1.0, w_conf), 2)

    if not matched_word_tokens:
        return []

    # Build canonical Ayah segments
    min_w = min(matched_word_tokens.keys())
    max_w = max(matched_word_tokens.keys())
    start_ay = ref_data.words[min_w].ayah if min_w < word_count else 1
    end_ay = ref_data.words[max_w].ayah if max_w < word_count else ref_data.words[-1].ayah

    segments: List[QuranSegment] = []
    seg_number = 1

    for ay in range(start_ay, end_ay + 1):
        ay_words = ref_data.ayah_to_words.get(ay, [])
        if not ay_words:
            continue

        qwords: List[QuranWord] = []
        has_repeated = False

        for rw in ay_words:
            w_idx = rw.global_index
            passes = matched_word_tokens.get(w_idx)
            if passes:
                if len(passes) > 1:
                    has_repeated = True
                chosen_pass = passes[-1]
                score = matched_word_scores.get(w_idx, 1.0)
                qwords.append(_build_qword(rw, chosen_pass, score))

        if not qwords:
            continue

        if has_repeated and len(qwords) > 1:
            chosen_tokens = []
            next_start = float('inf')
            for rw in reversed(ay_words):
                w_idx = rw.global_index
                passes = matched_word_tokens.get(w_idx, [])
                if not passes:
                    continue
                word_tol = float(getattr(config, "MATCHER_WORD_BOUNDARY_TOLERANCE_S", 0.0))
                valid = [p for p in passes if p and (p[-1].end <= next_start + word_tol)]
                chosen = valid[-1] if valid else passes[0]
                chosen_tokens.append((rw, chosen))
                if chosen:
                    next_start = chosen[0].start

            chosen_tokens.reverse()
            qwords = [
                _build_qword(rw, p, matched_word_scores.get(rw.global_index, 1.0))
                for rw, p in chosen_tokens
            ]

        sub_segments: Optional[List[AyahSubSegment]] = None
        repeated_ranges: Optional[List[str]] = None
        repeated_text: Optional[List[str]] = None

        # Tier 1: Group word instances into passes (repetition tracking)
        passes: List[Tuple[List[QuranWord], bool]] = []

        if has_repeated:
            all_word_instances = []
            for rw in ay_words:
                w_idx = rw.global_index
                for p in matched_word_tokens.get(w_idx, []):
                    if p:
                        score = matched_word_scores.get(w_idx, 1.0)
                        all_word_instances.append((w_idx, _build_qword(rw, p, score)))

            all_word_instances.sort(key=lambda x: x[1].start or 0.0)

            current_pass: List[QuranWord] = []
            prev_w_idx = -1

            for w_idx, q_inst in all_word_instances:
                if current_pass and w_idx <= prev_w_idx:
                    passes.append((current_pass, len(passes) > 0))
                    current_pass = []
                current_pass.append(q_inst)
                prev_w_idx = w_idx

            if current_pass:
                passes.append((current_pass, len(passes) > 0))
        else:
            passes = [(qwords, False)]


        # Only split Ayah into sub_segments upon repetition passes
        sub_segs_list: List[AyahSubSegment] = []

        def _build_sub(pass_words: List[QuranWord], is_rep: bool) -> AyahSubSegment:
            sub_asr = " ".join("".join(p.get("phoneme", "") for p in (w.phonemes or [])) for w in pass_words if w.phonemes)
            return AyahSubSegment(
                sub_segment_number=len(sub_segs_list) + 1,
                start_time=pass_words[0].start or 0.0,
                end_time=pass_words[-1].end or 0.0,
                text=sub_asr,
                words_range=f"{pass_words[0].location}-{pass_words[-1].location}",
                is_repetition=is_rep,
                words=pass_words,
            )

        seen_locations: set[str] = set()

        def _append_chunk(chunk: List[QuranWord]) -> None:
            if not chunk:
                return

            # A subsegment is marked as a repetition if it contains ANY word that has already been recited earlier in this Ayah
            is_rep_chunk = (
                has_repeated
                and bool(chunk)
                and any((w.location in seen_locations) for w in chunk if w.location)
            )
            # Mark repetition flag on each individual word
            for w in chunk:
                if has_repeated and w.location and (w.location in seen_locations):
                    w.is_repetition = True
                else:
                    w.is_repetition = False
                if w.location:
                    seen_locations.add(w.location)

            sub_segs_list.append(_build_sub(chunk, is_rep_chunk))

        for pass_words, _ in passes:
            if pass_words:
                _append_chunk(pass_words)

        if has_repeated and sub_segs_list:
            sub_segments = sub_segs_list
            repeated_ranges = [s.words_range for s in sub_segments if s.is_repetition] or None
            repeated_text = [s.text for s in sub_segments if s.is_repetition] or None

        if sub_segments:
            seg_start = sub_segments[0].start_time
            seg_end = sub_segments[-1].end_time
        elif qwords:
            seg_start = qwords[0].start or 0.0
            seg_end = qwords[-1].end or 0.0
        else:
            all_ay_passes = [p for rw in ay_words for p in matched_word_tokens.get(rw.global_index, []) if p]
            seg_start = min(p[0].start for p in all_ay_passes) if all_ay_passes else 0.0
            seg_end = max(p[-1].end for p in all_ay_passes) if all_ay_passes else 0.0
        matched_ref_str = f"{ref_data.surah}:{ay}:1-{ref_data.surah}:{ay}:{len(ay_words)}"

        segments.append(QuranSegment(
            segment_number=seg_number,
            ayah=ay,
            surah_number=ref_data.surah,
            start_time=round(seg_start, 3),
            end_time=round(seg_end, 3),
            matched_ref=matched_ref_str,
            words=qwords,
            repeated_ranges=repeated_ranges,
            repeated_text=repeated_text,
            sub_segments=sub_segments,
        ))
        seg_number += 1

    return segments


# ═══════════════════════════════════════════════════════════════════════════════
# 3. OPENING PREAMBLE EXTRACTION
# ═══════════════════════════════════════════════════════════════════════════════

ISTIAADHA_TEXT = "أَعُوذُ بِٱللَّهِ مِنَ ٱلشَّيْطَـٰنِ ٱلرَّجِيمِ"
ISTIAADHA_PH = "ءَعُۥۥذُبِللَااهِمِنَششَيطَاانِررَجِۦۦۦۦم"

ISTIAADHA_REF_DATA = SurahReferenceData(
    0,
    {
        "0:1": {
            "aya_text": ISTIAADHA_TEXT,
            "aya_phonemes_list": ["ءَعُۥۥذُ", "بِللَااهِ", "مِنَ", "ششَيطَاانِ", "ررَجِۦۦۦۦم"],
        }
    },
)

TAKBEER_REF_DATA = SurahReferenceData(
    0,
    {
        "0:2": {
            "aya_text": TAKBEER_TEXT,
            "aya_phonemes_list": ["ءَللَااهُ", "ءَكڇبَر"],
        }
    },
)

TASMEE_REF_DATA = SurahReferenceData(
    0,
    {
        "0:3": {
            "aya_text": TASMEE_TEXT,
            "aya_phonemes_list": ["سَمِعَ", "للَااهُ", "لِمَںںں", "حَمِدَه"],
        }
    },
)


def _slice_preamble_match(
    pattern: str,
    tokens: List[PhonemeToken],
    max_dist: Optional[int] = None,
    max_error_ratio: float = 0.28,
) -> Tuple[Optional[Tuple[float, float, List[PhonemeToken]]], List[PhonemeToken]]:
    """Fast bit-parallel slice for opening preamble using Gene Myers' kernel."""
    if not tokens:
        return None, tokens

    head_len = min(len(tokens), len(pattern) + 30)
    head_str = "".join(t.phoneme for t in tokens[:head_len])
    if max_dist is None:
        max_dist = max(2, int(len(pattern) * max_error_ratio))

    matches = find_near_matches(pattern, head_str, max_l_dist=max_dist)
    if matches and matches[0].start <= 14:
        m = matches[0]
        consumed = 0
        start_tok_idx = 0
        start_t, end_t = None, None
        k = len(tokens)
        for idx, tok in enumerate(tokens):
            consumed += len(tok.phoneme)
            if start_t is None and consumed > m.start:
                start_t = tok.start
                start_tok_idx = idx
            if consumed >= m.end:
                end_t = tok.end
                k = idx + 1
                break
        matched_toks = tokens[start_tok_idx:k]
        st = start_t if start_t is not None else (matched_toks[0].start if matched_toks else tokens[0].start)
        et = end_t if end_t is not None else (matched_toks[-1].end if matched_toks else tokens[-1].end)
        return (st, et, matched_toks), tokens[k:]

    return None, tokens


def _extract_opening_preamble(
    aligned_tokens: List[PhonemeToken],
    surah: int,
    start_ayah: int,
    ref_surah_1: SurahReferenceData,
) -> Tuple[Optional[Dict[str, Any]], List[PhonemeToken]]:
    """Detects and isolates prayer transition phrases (Takbeer/Tasmee'), Isti'adha, and/or Basmalah before Ayah 1."""
    if not aligned_tokens:
        return None, aligned_tokens

    curr = aligned_tokens
    intro_words: List[Dict[str, Any]] = []
    intro_texts: List[str] = []
    intro_starts: List[float] = []
    intro_ends: List[float] = []

    def _match_and_align(pattern: str, ref: SurahReferenceData, max_dist: Optional[int] = None) -> None:
        nonlocal curr
        res, curr = _slice_preamble_match(pattern, curr, max_dist=max_dist)
        if res:
            st, et, toks = res
            intro_starts.append(st)
            intro_ends.append(et)
            segs = _align_and_package_ayahs(
                aligned_tokens=toks,
                ref_data=ref,
                start_word_index=0,
                target_end_ayah=None,
            )
            if segs:
                if segs[0].sub_segments:
                    for sub in segs[0].sub_segments:
                        intro_texts.append(sub.text)
                        for w in sub.words:
                            intro_words.append(w.to_dict())
                elif segs[0].words:
                    intro_texts.append(" ".join("".join(p.get("phoneme", "") for p in (w.phonemes or [])) for w in segs[0].words if w.phonemes))
                    for w in segs[0].words:
                        intro_words.append(w.to_dict())

    # 1. Prayer transition phrases (Takbeer and/or Tasmee' in arbitrary prayer sequences)
    # Strictly excluded on Quranic verses containing or resembling Allahu Akbar / Tasmee' to avoid false matching
    if (surah, start_ayah) not in PRAYER_EXCLUDED_VERSES:
        for _ in range(6):
            prev_len = len(curr)
            # Try Takbeer
            _match_and_align(TAKBEER_PH, TAKBEER_REF_DATA, max_dist=3)
            if len(curr) < prev_len:
                continue
            # Try Tasmee'
            _match_and_align(TASMEE_PH, TASMEE_REF_DATA, max_dist=5)
            if len(curr) < prev_len:
                continue
            break

    # 3. Isti'adha (can precede any recitation)
    _match_and_align(ISTIAADHA_PH, ISTIAADHA_REF_DATA)

    # 4. Basmalah (Surahs 2-114 except 9)
    if surah not in (1, 9):
        basmalah_ph = "".join(w.phoneme for w in ref_surah_1.ayah_to_words[1])
        _match_and_align(basmalah_ph, ref_surah_1)

    if intro_texts:
        return {
            "start": round(min(intro_starts), 3),
            "end": round(max(intro_ends), 3),
            "transcribed_text": " ".join(intro_texts),
            "words": intro_words,
        }, curr

    return None, curr


# ═══════════════════════════════════════════════════════════════════════════════
# 4. CONSOLIDATED QURAN RECITATION MATCHER FACADE
# ═══════════════════════════════════════════════════════════════════════════════

# ═══════════════════════════════════════════════════════════════════════════════
# 2B. ACOUSTIC WASL / GEMINATE BOUNDARY REFINEMENT
# ═══════════════════════════════════════════════════════════════════════════════

_AR_DIACRITICS = set("\u064b\u064c\u064d\u064e\u064f\u0650\u0651\u0652\u0653\u0654\u0655\u0656\u0657\u0670\u06df\u06e1\u06e2\u06ed\u06e5\u06e6")
_AR_SHORT_VOWELS = {"\u064e", "\u064f", "\u0650"}
_TANWEEN = {"\u064b", "\u064c", "\u064d"}
_HAMZAT_WASL = "\u0671"
_PURE_MADD_BASE = set("اويۥۦـ")


def _strip_ar_marks(text: str) -> str:
    return "".join(c for c in text if c not in _AR_DIACRITICS)


def _ends_sakin_letter(word: str, letter: str) -> bool:
    """True when `word`'s final base consonant is `letter` with no trailing short vowel."""
    base = _strip_ar_marks(word)
    if not base.endswith(letter):
        return False
    pos = word.rfind(letter)
    trailing = word[pos + 1 :]
    return not any(c in _AR_SHORT_VOWELS or c in _TANWEEN for c in trailing)


def _is_geminate_consonant_token(phoneme: str) -> bool:
    """True for CTC geminate/lengthened consonant tokens (e.g. 'للَ', 'ررَ', 'ننننَ', 'ںںں')."""
    if len(phoneme) < 2 or phoneme.startswith("<"):
        return False
    if phoneme[0] in _PURE_MADD_BASE and len(set(phoneme)) == 1:
        return False
    return phoneme[0] == phoneme[1] or ("ں" in phoneme) or ("۾" in phoneme)


def _should_refine_wasl_geminate(prev_word: QuranWord, curr_word: QuranWord) -> bool:
    """Determines when `curr_word` owns a cross-word geminate consonant hold at its onset.

    Refines the vowel->hold transition when:
      1. `curr_word` starts with elided Hamzat-al-Wasl and `prev_word` does not bridge
         a nasal Idgham into it; OR
      2. Complete non-identical Idgham without ghunnah (`Tanween`/Sakin-`ن` -> `ل`/`ر`,
         or Sakin-`ل` -> `ر`) assimilates `prev_word`'s ending completely into `curr_word`'s
         geminate onset.
    Excludes identical-consonant Idgham Mithlayn (`بَل لَّجُّوا`, `أَقُل لَّكَ`, `قُل لَّوْ`),
    where ground truth assigns the absorbed hold duration to `prev_word`.
    """
    pphs = prev_word.phonemes or []
    cphs = curr_word.phonemes or []
    if not pphs or not cphs:
        return False

    cph0 = str(cphs[0].get("phoneme", ""))
    if not _is_geminate_consonant_token(cph0):
        return False

    left_uth = prev_word.word or ""
    right_uth = curr_word.word or ""
    right_ref = curr_word.ref or ""
    if not left_uth or not right_uth:
        return False

    l_base = _strip_ar_marks(left_uth)
    r_base = _strip_ar_marks(right_uth)
    if not l_base or not r_base:
        return False

    l_ends_tanween = any(c in _TANWEEN for c in left_uth[-4:])
    l_ends_sakin_nun = _ends_sakin_letter(left_uth, "ن")
    l_ends_sakin_lam = _ends_sakin_letter(left_uth, "ل")
    l_ends_sakin_mim = _ends_sakin_letter(left_uth, "م")

    has_hamzat_wasl = right_uth.startswith(_HAMZAT_WASL) or (
        len(r_base) >= 2 and r_base[0] == "ا" and bool(right_ref) and not right_ref.startswith("ء")
    )

    if has_hamzat_wasl:
        if l_ends_tanween or l_ends_sakin_nun:
            return False
        if l_ends_sakin_mim and r_base[0] in ("م", "ب"):
            return False
        return True

    # Identical-consonant Idgham Mithlayn: absorbed hold belongs to prev_word
    first_r_cons = r_base[0] if r_base[0] != _HAMZAT_WASL else (r_base[1] if len(r_base) > 1 else "")
    if first_r_cons and _ends_sakin_letter(left_uth, first_r_cons):
        return False

    # Complete Idgham Bila Ghunnah (Tanween/Sakin-ن -> ل/ر) & Mutaqaribayn (Sakin-ل -> ر)
    if cph0[0] in ("ل", "ر") and first_r_cons in ("ل", "ر"):
        if l_ends_tanween or l_ends_sakin_nun:
            return True
        if l_ends_sakin_lam and first_r_cons == "ر":
            return True

    return False


def _is_cross_ayah_boundary(prev_word: QuranWord, curr_word: QuranWord) -> bool:
    """True when `curr_word` begins a new ayah immediately after `prev_word` from another ayah."""
    ploc = (prev_word.location or "").split(":")
    cloc = (curr_word.location or "").split(":")
    if len(ploc) < 3 or len(cloc) < 3 or cloc[2] != "1":
        return False
    return ploc[:2] != cloc[:2]


def _has_pause_dip_between(
    rms_db: np.ndarray,
    global_p01: float,
    peak_time_s: float,
    curr_start_s: float,
    left_window_only: bool = False,
) -> bool:
    """True when >= 120ms of silence indicates an ayah-end Waqf pause rather than continuous Wasl."""
    n_rms = len(rms_db)
    if n_rms == 0:
        return False
    f0 = max(0, int(round(peak_time_s / FRAME_STEP)) + 1)
    f1 = min(n_rms, int(curr_start_s / FRAME_STEP + 1e-6))
    if f1 - f0 < 4:
        return False
    seg = rms_db[f0 : (min(f1, f0 + 10) if left_window_only else f1)]
    if len(seg) < 4:
        return False

    kp = min(4, len(seg) - 3)
    lv = int(np.argmax(seg[: kp + 1])) if kp >= 0 else 0
    left_db = float(seg[: lv + 1].max())
    thresh = left_db - 10.5
    noise_thresh = global_p01 + 5.0
    run = 0
    for val in seg[lv + 1 :]:
        if float(val) <= thresh or float(val) <= noise_thresh:
            run += 1
            if run >= 3:
                return True
        else:
            run = 0
    return False


def _classify_wasl_refinement(prev_word: QuranWord, curr_word: QuranWord) -> Optional[str]:
    """Classifies whether `(prev_word, curr_word)` qualifies for direct or cross-ayah Wasl refinement."""
    if _should_refine_wasl_geminate(prev_word, curr_word):
        return "direct"
    if not _is_cross_ayah_boundary(prev_word, curr_word):
        return None

    pphs = prev_word.phonemes or []
    cphs = curr_word.phonemes or []
    left_uth = prev_word.word or ""
    right_uth = curr_word.word or ""
    if not pphs or not cphs or not left_uth or not right_uth:
        return None
    if not any(c in _TANWEEN for c in left_uth[-4:]):
        return None

    cph0 = str(cphs[0].get("phoneme", ""))
    if not _is_geminate_consonant_token(cph0):
        return None

    r_base = _strip_ar_marks(right_uth)
    if not r_base:
        return None
    first_r_cons = r_base[0] if r_base[0] != _HAMZAT_WASL else (r_base[1] if len(r_base) > 1 else "")

    # Cross-ayah Tanween -> و/م Idgham Bi-Ghunnah when prev ref is in Waqf form (without trailing و/م)
    if (
        first_r_cons in ("و", "م")
        and cph0[0] == first_r_cons
        and not (prev_word.ref or "").endswith(("وو", "مم"))
    ):
        return "cross_ayah_wm"

    # Cross-ayah Tanween -> لِّ Idgham Bila Ghunnah when CTC absorbed initial لِ into prev's held tail
    curr_ref = curr_word.ref or ""
    if r_base.startswith("ل") and curr_ref.startswith("ل") and cph0[0] != "ل":
        ref_after_lam = curr_ref[1:].lstrip("\u064e\u064f\u0650")
        if ref_after_lam.startswith(cph0[0]):
            return "cross_ayah_dropped_lam"

    return None


def _resolve_wasl_peak_time(prev_word: QuranWord, mode: str) -> float:
    """Returns effective final-syllable peak time, stepping past spurious Waqf اا on continuous Tanween+ا."""
    pphs = prev_word.phonemes or []
    pk = float(pphs[-1].get("peak_timestamp") if pphs[-1].get("peak_timestamp") is not None else prev_word.start)
    if mode != "direct" and len(pphs) >= 2:
        l_base = _strip_ar_marks(prev_word.word or "")
        last_tok = str(pphs[-1].get("phoneme", ""))
        if l_base.endswith("ا") and last_tok in ("ا", "اا") and pphs[-2].get("peak_timestamp") is not None:
            return float(pphs[-2]["peak_timestamp"])
    return pk


_IDGHAM_DIAC = frozenset(
    "\u064B\u064C\u064D\u064E\u064F\u0650\u0651\u0652\u0653\u0654\u0655\u0656\u0657\u0658"
    "\u0659\u065A\u065B\u065C\u065D\u065E\u065F\u0670\u0640"
    + "".join(chr(c) for c in range(0x06D6, 0x06EE))
)
_TANWEEN_MARKS = frozenset("\u064B\u064C\u064D")
_VOWEL_MARKS = frozenset("\u064E\u064F\u0650\u064B\u064C\u064D\u0670")
_SUKUN_MARKS = frozenset("\u0652\u06E1")


def _parse_word_location(loc: Optional[str]) -> Optional[Tuple[int, int, int]]:
    if not loc:
        return None
    parts = loc.split(":")
    if len(parts) != 3:
        return None
    try:
        return int(parts[0]), int(parts[1]), int(parts[2])
    except ValueError:
        return None


def _is_sequential_word_pair(
    seg_p: QuranSegment,
    sub_p: Optional[AyahSubSegment],
    pw: QuranWord,
    seg_c: QuranSegment,
    sub_c: Optional[AyahSubSegment],
    cw: QuranWord,
    same_ayah_only: bool = False,
) -> bool:
    """True only when (pw, cw) are sequential in reading order without intervening repetitions."""
    lp = _parse_word_location(pw.location)
    lc = _parse_word_location(cw.location)
    if lp is None or lc is None or lp[0] != lc[0]:
        return False
    if lp[1] == lc[1] and lc[2] == lp[2] + 1:
        return (sub_p is None and sub_c is None) or (sub_p is sub_c)
    if not same_ayah_only and lc[1] == lp[1] + 1 and lc[2] == 1:
        p_is_seg_end = (
            (seg_p.words[-1] is pw if seg_p.words else False)
            if sub_p is None
            else (bool(seg_p.sub_segments) and seg_p.sub_segments[-1] is sub_p and bool(sub_p.words) and sub_p.words[-1] is pw)
        )
        c_is_seg_start = (
            (seg_c.words[0] is cw if seg_c.words else False)
            if sub_c is None
            else (bool(seg_c.sub_segments) and seg_c.sub_segments[0] is sub_c and bool(sub_c.words) and sub_c.words[0] is cw)
        )
        return p_is_seg_end and c_is_seg_start
    return False


def _is_intra_idgham_hold(pw: QuranWord, cw: QuranWord) -> bool:
    """True for intra-ayah Idgham (Bi-Ghunnah / Shafawi / Mithlayn!=ل) with geminated c0."""
    cphs = cw.phonemes or []
    pphs = pw.phonemes or []
    if not cphs or not pphs:
        return False
    c0_ph = str(cphs[0].get("phoneme", ""))
    if len(c0_ph) < 2 or c0_ph[0] != c0_ph[1]:
        return False

    w1 = pw.word or ""
    w2 = cw.word or ""
    if not w1 or not w2:
        return False

    c2 = ""
    for ch in w2:
        if ch not in _IDGHAM_DIAC:
            c2 = ch
            break
    if not c2 or c2 == "\u0671":
        return False

    if any(t in w1[-4:] for t in _TANWEEN_MARKS):
        return c2 in ("و", "ي", "م", "ن")

    i = len(w1) - 1
    trailing: List[str] = []
    while i >= 0 and w1[i] in _IDGHAM_DIAC:
        trailing.append(w1[i])
        i -= 1
    if i < 0:
        return False
    c1 = w1[i]
    is_sakin = any(m in _SUKUN_MARKS for m in trailing) or not any(m in _VOWEL_MARKS for m in trailing)
    if not is_sakin:
        return False

    if c1 == "ن" and c2 in ("و", "ي", "م", "ن"):
        return True
    if c1 == "م" and c2 == "م":
        return True
    return c1 == c2 and c1 not in ("ا", "ى", "و", "ي", "ل")


def _update_word_right_boundary(
    seg_p: QuranSegment,
    sub_p: Optional[AyahSubSegment],
    pw: QuranWord,
    new_t: float,
) -> None:
    if sub_p is not None and sub_p.words and sub_p.words[-1] is pw:
        sub_p.end_time = new_t
        if seg_p.sub_segments and seg_p.sub_segments[-1] is sub_p:
            seg_p.end_time = new_t
    elif sub_p is None and seg_p.words and seg_p.words[-1] is pw:
        seg_p.end_time = new_t


def _update_adjacent_segment_ends(
    seg_p: QuranSegment,
    sub_p: Optional[AyahSubSegment],
    pw: QuranWord,
    seg_c: QuranSegment,
    sub_c: Optional[AyahSubSegment],
    cw: QuranWord,
    new_t: float,
) -> None:
    _update_word_right_boundary(seg_p, sub_p, pw, new_t)

    if sub_c is not None and sub_c.words and sub_c.words[0] is cw:
        sub_c.start_time = new_t
        if seg_c.sub_segments and seg_c.sub_segments[0] is sub_c:
            seg_c.start_time = new_t
    elif sub_c is None and seg_c.words and seg_c.words[0] is cw:
        seg_c.start_time = new_t


_VOICELESS_OBSTRUENT_CONSONANTS = frozenset("صخثكشفقسطتحس")
_VOICELESS_FRICATIVE_CONSONANTS = frozenset("فشصسثحخ")
_PLOSIVE_ENDINGS = frozenset("قتطكدبج")
_CLOSING_ONSET_CONSONANTS = _VOICELESS_OBSTRUENT_CONSONANTS | frozenset("جمضظ")
_STOP_FRIC_ENDINGS = frozenset("تكقطدبجفسشخحذزثصضظ")
_VOWEL_OR_MADD_ENDINGS = frozenset("اويۦۥ\u064e\u064f\u0650")
_VOICED_IKHFA_RELEASES = frozenset("دطجذزظ")
_MADD_VOWEL_TOKENS = frozenset({"اا", "اااا", "ۦۦ", "ۦۦۦۦ", "ۥۥ", "ۥۥۥۥ"})


def _clamp_left_word_phonemes(pw: QuranWord, new_t: float) -> None:
    pphs = pw.phonemes or []
    pw.end = new_t
    for tok in pphs:
        if float(tok.get("start", 0.0)) > new_t:
            tok["start"] = new_t
        if float(tok.get("end", 0.0)) > new_t:
            tok["end"] = new_t
    if pphs:
        pphs[-1]["end"] = new_t


def _set_contiguous_word_boundary(
    seg_p: QuranSegment,
    sub_p: Optional[AyahSubSegment],
    pw: QuranWord,
    seg_c: QuranSegment,
    sub_c: Optional[AyahSubSegment],
    cw: QuranWord,
    new_t: float,
) -> None:
    """Applies a refined shared boundary timestamp `new_t` between adjacent words with clamping."""
    _clamp_left_word_phonemes(pw, new_t)
    cphs = cw.phonemes or []

    cw.start = new_t
    for tok in cphs:
        if float(tok.get("start", 0.0)) < new_t:
            tok["start"] = new_t
        if float(tok.get("end", 0.0)) < new_t:
            tok["end"] = new_t
    if cphs:
        cphs[0]["start"] = new_t
        if float(cphs[0].get("peak_timestamp", new_t)) < new_t:
            cphs[0]["peak_timestamp"] = new_t

    _update_adjacent_segment_ends(seg_p, sub_p, pw, seg_c, sub_c, cw, new_t)


def _find_10ms_release_onset(
    rms10: np.ndarray,
    lo_s: float,
    hi_s: float,
) -> Optional[float]:
    """Finds the 10ms RMS burst/release onset after a bilabial/dental nasal assimilation hold."""
    i0 = max(0, int(round(lo_s / 0.010)))
    i1 = min(len(rms10), int(round(hi_s / 0.010)))
    if i1 - i0 < 4:
        return None
    seg = rms10[i0:i1]
    best_j = -1
    best_jump = -999.0
    for j in range(2, len(seg) - 2):
        pre_min = float(np.min(seg[max(0, j - 3) : j + 1]))
        post_mean = float(np.mean(seg[j + 1 : min(len(seg), j + 4)]))
        jump = post_mean - pre_min
        if jump > best_jump:
            best_jump = jump
            best_j = j
    if best_j >= 0 and best_jump >= 2.5:
        return round((i0 + best_j - 1) * 0.010, 3)
    return None


def _find_10ms_closure_dip_entry(
    rms10: np.ndarray,
    pw: QuranWord,
    ps: float,
    drop_db: float = 4.5,
    max_pull_s: float = 0.110,
    right_win_frames: int = 8,
    f0_ch: str = "",
) -> Optional[float]:
    """Walks backward from `ps` through a consonant closure/frication valley to its entry frame."""
    pphs = pw.phonemes or []
    if not pphs or len(rms10) == 0:
        return None
    lph = str(pphs[-1].get("phoneme", ""))
    if lph and lph[-1] in _STOP_FRIC_ENDINGS:
        return None
    if pw.ref and pw.ref[-1] in _STOP_FRIC_ENDINGS and lph not in ("ا", "اا", "ۦ", "ۦۦ", "ۥ", "ۥۥ", "ںںں", "۾۾۾"):
        return None
    pk_prev = float(pphs[-1].get("peak_timestamp", ps))
    if pk_prev >= ps - 0.060 or (ps - pk_prev) >= 0.500:
        return None
    sa = max(0, int(round(max(float(pw.start) + 0.040, pk_prev + 0.020, ps - max_pull_s) / 0.010)))
    sb = min(len(rms10), int(round(ps / 0.010)))
    la = max(0, int(round(float(pphs[-1].get("start", pw.start)) / 0.010)))
    lb = max(la + 1, sa)
    ra = sb
    rb = min(len(rms10), sb + right_win_frames)
    if sb - sa < 3 or lb <= la or rb <= ra:
        return None

    left_lvl = float(np.percentile(rms10[la:lb], 85))
    right_lvl = float(np.percentile(rms10[ra:rb], 85))
    ref_lvl = min(left_lvl, right_lvl)
    is_ikh_fric = (
        str(pphs[-1].get("phoneme", "")) in ("ںںں", "۾۾۾")
        and f0_ch in _VOICELESS_FRICATIVE_CONSONANTS
    )

    def _scan_dip(v_lo: int, check_post_peak: bool) -> Optional[float]:
        min_idx = v_lo + int(np.argmin(rms10[v_lo:sb]))
        if float(rms10[min_idx]) > ref_lvl - drop_db:
            return None
        thresh = left_lvl - max(4.0, drop_db - 2.0)
        enter = min_idx
        while enter > sa and float(rms10[enter - 1]) <= thresh:
            enter -= 1
        if check_post_peak:
            exit_i = min_idx
            while exit_i + 1 < sb and float(rms10[exit_i + 1]) <= thresh:
                exit_i += 1
            post_peak = float(np.max(rms10[exit_i + 1 : sb])) if exit_i + 1 < sb else -99.0
            if post_peak >= left_lvl - 2.0:
                return None
        # For Ikhfa/Iqlab before voiceless fricatives, stop at the frication minimum rather
        # than walking backward into the preceding nasal murmur.
        target_idx = min_idx if is_ikh_fric else enter
        if sb - target_idx >= 3 and target_idx * 0.010 > float(pw.start):
            return round(target_idx * 0.010, 3)
        return None

    res = _scan_dip(max(sa, sb - 6), check_post_peak=False)
    if res is not None or is_ikh_fric:
        return res
    if sa < max(sa, sb - 6):
        return _scan_dip(sa, check_post_peak=True)
    return None


def _find_10ms_ba_forward_dip_entry(
    rms10: np.ndarray,
    pw: QuranWord,
    cw: QuranWord,
    drop_db: float = 4.0,
    max_push_s: float = 0.080,
) -> Optional[float]:
    """Refines bilabial `ب` onset to its closure dip entry, checking backward before forward."""
    t_back = _find_10ms_closure_dip_entry(
        rms10, pw, float(cw.start), drop_db=5.5, right_win_frames=8, f0_ch="ب"
    )
    if t_back is not None and float(pw.start) < t_back < float(cw.end):
        return t_back
    if len(rms10) == 0:
        return None
    ps = float(cw.start)
    sa = max(0, int(round((ps - 0.050) / 0.010)))
    sb = min(len(rms10), int(round(ps / 0.010)))
    ra = min(len(rms10), sb + 1)
    rb = min(len(rms10), int(round(min(float(cw.end) - 0.030, ps + max_push_s) / 0.010)))
    if sb <= sa + 1 or rb - ra < 3:
        return None

    left_lvl = float(np.percentile(rms10[sa:sb], 85))
    min_idx = ra + int(np.argmin(rms10[ra:rb]))
    if float(rms10[min_idx]) > left_lvl - drop_db:
        return None

    thresh = left_lvl - max(2.5, drop_db - 1.5)
    enter = min_idx
    while enter > ra and float(rms10[enter - 1]) <= thresh:
        enter -= 1
    exit_i = min_idx
    while exit_i + 1 < rb and float(rms10[exit_i + 1]) <= thresh:
        exit_i += 1
    if (exit_i - enter + 1) >= 2 and pw.start < enter * 0.010 < cw.end:
        return round(enter * 0.010, 3)
    return None


def _find_10ms_waw_mel_dip(
    audio_pcm: Optional[np.ndarray],
    pw: QuranWord,
    cw: QuranWord,
    max_right_s: float = 0.045,
    min_dip: float = 0.10,
) -> Optional[float]:
    """Refines an early contiguous `و` onset to its 10ms mid-band constriction minimum."""
    ps = float(cw.start)
    i0, band = compute_10ms_mel_band(
        audio_pcm,
        start_s=ps,
        end_s=min(float(cw.end) - 0.020, ps + max_right_s),
        band_lo=4,
        band_hi=14,
    )
    if band is None or len(band) < 3:
        return None
    km = int(np.argmin(band))
    if km <= 0:
        return None
    drop = float(band[0] - band[km])
    rise = float(np.max(band[km:]) - band[km]) if km < len(band) - 1 else 0.0
    if max(drop, rise) >= min_dip:
        cand = round((i0 + km) * 0.010, 3)
        if pw.start < cand < cw.end:
            return cand
    return None


def _find_small_gap_wasl_closure_entry(
    rms10: np.ndarray,
    pw: QuranWord,
    pk_prev: float,
    curr_start_s: float,
    drop_db: float = 6.0,
) -> Optional[float]:
    """Bridges a short voiceless geminate closure/frication valley mistaken for a pause."""
    pphs = pw.phonemes or []
    if not pphs or len(rms10) == 0:
        return None
    sa = max(0, int(round((pk_prev + 0.020) / 0.010)))
    sb = min(len(rms10), int(round(curr_start_s / 0.010)))
    la = max(0, int(round(float(pphs[-1].get("start", pw.start)) / 0.010)))
    lb = max(la + 1, min(sb, int(round((float(pw.end) - 0.020) / 0.010))))
    ra, rb = sb, min(len(rms10), sb + 10)
    if sb - sa < 3 or lb <= la or rb <= ra:
        return None

    left_lvl = float(np.percentile(rms10[la:lb], 85))
    right_lvl = float(np.percentile(rms10[ra:rb], 85))
    min_idx = sa + int(np.argmin(rms10[sa:sb]))
    if float(rms10[min_idx]) > min(left_lvl, right_lvl) - drop_db:
        return None

    enter = min_idx
    thresh = left_lvl - 4.0
    while enter > sa and float(rms10[enter - 1]) <= thresh:
        enter -= 1
    if sb - enter >= 3:
        return round(enter * 0.010, 3)
    return None


_SONORANT_MEL_ONSETS = frozenset("ملنعيهرذز")


def _find_10ms_sonorant_mel_dip(
    audio_pcm: Optional[np.ndarray],
    pw: QuranWord,
    cw: QuranWord,
    drop_m: float = 0.90,
    min_held_s: float = 0.06,
) -> Optional[float]:
    """Pulls back a vowel/sonorant-extended boundary when a 10ms mid-band constriction dip marks `cw`'s onset."""
    pphs = pw.phonemes or []
    if not pphs:
        return None
    ps = float(cw.start)
    lph = str(pphs[-1].get("phoneme", ""))
    pk_prev = float(pphs[-1].get("peak_timestamp", ps))
    is_cons_end = lph[-1:] in ("م", "ن", "ل")
    if not is_cons_end and ps - pk_prev < min_held_s:
        return None
    lo_s = (
        max(float(pw.start) + 0.030, ps - 0.140)
        if is_cons_end
        else max(float(pw.start) + 0.040, pk_prev + 0.020, ps - 0.130)
    )
    if lo_s + 0.050 >= ps:
        return None
    i0, mel_mid = compute_10ms_mel_band(
        audio_pcm,
        start_s=lo_s,
        end_s=min(float(cw.end), ps + 0.060),
        band_lo=4,
        band_hi=14,
    )
    if mel_mid is None or len(mel_mid) < 8:
        return None
    sb_k = int(round(ps / 0.010)) - i0
    if not (4 <= sb_k < len(mel_mid) - 2):
        return None
    left_m = float(np.percentile(mel_mid[: max(2, sb_k - 4)], 80))
    right_m = float(np.percentile(mel_mid[sb_k:], 80))
    km = int(np.argmin(mel_mid[2:sb_k])) + 2
    if left_m - float(mel_mid[km]) < drop_m or right_m - float(mel_mid[km]) < min(drop_m, 0.55):
        return None
    th_m = left_m - max(0.75, drop_m - 0.35)
    enter_k = km
    while enter_k > 1 and float(mel_mid[enter_k - 1]) <= th_m:
        enter_k -= 1
    exit_k = km
    while exit_k + 1 < sb_k and float(mel_mid[exit_k + 1]) <= th_m:
        exit_k += 1
    post_peak = float(np.max(mel_mid[exit_k + 1 : sb_k])) if exit_k + 1 < sb_k else -99.0
    if sb_k - enter_k >= 3 and (sb_k - exit_k <= 5 or post_peak < left_m - 0.35):
        cand = round((i0 + enter_k) * 0.010, 3)
        if pw.start < cand < cw.end and cand < ps and (cand - pk_prev) >= 0.085:
            return cand
    return None


def _find_10ms_forward_dip_entry(
    audio_pcm: Optional[np.ndarray],
    rms10: np.ndarray,
    pw: QuranWord,
    cw: QuranWord,
    use_mel: bool,
    drop_thr: float,
    max_right_s: float = 0.110,
) -> Optional[float]:
    """Advances an early contiguous boundary forward to the entry of `cw`'s constriction dip."""
    ps = float(cw.start)
    hi_t = min(float(cw.end) - 0.020, ps + max_right_s)
    if hi_t - ps < 0.040:
        return None

    if use_mel:
        i0, arr = compute_10ms_mel_band(
            audio_pcm,
            start_s=max(float(pw.start), ps - 0.060),
            end_s=hi_t + 0.060,
            band_lo=4,
            band_hi=14,
        )
        plateau_tol = 0.35
        edge_step = 0.70
    else:
        if len(rms10) == 0:
            return None
        i0 = max(0, int(round(max(float(pw.start), ps - 0.060) / 0.010)))
        i1 = min(len(rms10), int(round((hi_t + 0.060) / 0.010)))
        arr = rms10[i0:i1]
        plateau_tol = 2.5
        edge_step = max(3.5, drop_thr - 2.0)

    if arr is None or len(arr) < 10:
        return None
    ps_k = int(round(ps / 0.010)) - i0
    hi_k = min(len(arr) - 3, int(round(hi_t / 0.010)) - i0)
    if ps_k < 3 or hi_k - ps_k < 3:
        return None

    left_v = float(np.percentile(arr[:ps_k], 80 if use_mel else 85))
    if float(arr[ps_k]) < left_v - plateau_tol:
        return None
    km = ps_k + 1 + int(np.argmin(arr[ps_k + 1 : hi_k]))
    right_v = (
        float(np.percentile(arr[km : (len(arr) if use_mel else min(len(arr), km + 8))], 85))
        if km < len(arr) - 2
        else left_v
    )
    if min(left_v, right_v) - float(arr[km]) < drop_thr:
        return None

    th = left_v - edge_step
    enter = km
    while enter > ps_k and float(arr[enter - 1]) <= th:
        enter -= 1
    if enter > ps_k + 1:
        cand = round((i0 + enter) * 0.010, 3)
        if pw.start < cand < cw.end:
            return cand
    return None


def _refine_pause_word_tails(
    linear: List[Tuple[QuranSegment, Optional[AyahSubSegment], QuranWord]],
    rms10_db: np.ndarray,
) -> None:
    """Trims trailing silence/reverb tails on words preceding a real pause or audio end."""
    n10 = len(rms10_db)
    if n10 == 0 or not linear:
        return
    valid10 = rms10_db[rms10_db > -65.0]
    global_floor10 = float(np.percentile(valid10, 2)) if len(valid10) > 50 else float(np.percentile(rms10_db, 5))

    for i in range(len(linear)):
        seg_p, sub_p, pw = linear[i]
        is_last = i == len(linear) - 1
        nw = linear[i + 1][2] if not is_last else None
        gap = (float(nw.start) - float(pw.end)) if nw is not None else 999.0
        if gap <= 0.040:
            continue
        pphs = pw.phonemes or []
        if not pphs:
            continue
        lph_str = str(pphs[-1].get("phoneme", ""))
        is_madd = lph_str in _MADD_VOWEL_TOKENS

        ps = float(pw.start)
        pe = float(pw.end)
        lph_s = max(ps, float(pphs[-1].get("start", ps)))
        if is_last:
            sil_a = min(n10 - 2, max(0, int(round((pe + 0.040) / 0.010))))
            sil_b = min(n10, int(round((pe + 0.600) / 0.010)))
            sil_lvl = float(np.percentile(rms10_db[sil_a:sil_b], 25)) if sil_b - sil_a >= 6 else global_floor10
        else:
            sil_a = min(n10 - 2, max(0, int(round((pe + 0.020) / 0.010))))
            sil_b = min(n10, int(round((float(nw.start) - 0.010) / 0.010)))
            if sil_b - sil_a < 3:
                continue
            sil_lvl = float(np.percentile(rms10_db[sil_a:sil_b], 25))

        lp_a = max(0, int(round(max(ps, min(lph_s, pe - 0.120)) / 0.010)))
        lp_b = min(n10, max(lp_a + 2, int(round(pe / 0.010))))
        if lp_b <= lp_a:
            continue
        lp_sp = float(np.percentile(rms10_db[lp_a:lp_b], 85))
        if lp_sp - sil_lvl < 9.0:
            continue

        if is_madd:
            th = min(lp_sp - 6.0, sil_lvl + 8.5)
            min_i = max(int(round((lph_s + 0.040) / 0.010)), int(round((pe - 0.700) / 0.010)))
            ovh, min_trim_s = 0.020, 0.030
        else:
            th = min(lp_sp - 8.0, sil_lvl + 5.0)
            pk_t = float(pphs[-1].get("peak_timestamp", lph_s))
            min_i = max(int(round((pk_t + 0.040) / 0.010)), int(round((pe - 0.900) / 0.010)))
            ovh, min_trim_s = 0.060, 0.100

        end_i = min(n10, int(round(pe / 0.010)))
        cur = end_i
        blips = 0
        while cur > min_i:
            if float(rms10_db[cur - 1]) <= th:
                cur -= 1
                blips = 0
            elif blips < 1 and float(rms10_db[cur - 1]) <= th + 1.5:
                cur -= 1
                blips += 1
            else:
                break

        if cur < end_i and (end_i - cur) * 0.010 >= min_trim_s:
            new_t = min(pe, round(cur * 0.010 + ovh, 3))
            if ps < new_t < pe:
                _clamp_left_word_phonemes(pw, new_t)
                _update_word_right_boundary(seg_p, sub_p, pw, new_t)


def _restore_held_cross_word_boundaries(
    linear: List[Tuple[QuranSegment, Optional[AyahSubSegment], QuranWord]],
    held_baseline_starts: Optional[Dict[Tuple[Optional[int], str], float]],
    held_baseline_ends: Optional[Dict[Tuple[Optional[int], str], float]] = None,
) -> None:
    """Restores word boundaries only when held-blank attribution shifted a word's edge phoneme."""
    if (not held_baseline_starts and not held_baseline_ends) or not linear:
        return
    if held_baseline_starts:
        for idx, (seg_c, sub_c, cw) in enumerate(linear):
            if not cw.phonemes:
                continue
            c0 = cw.phonemes[0]
            b_start = held_baseline_starts.get((c0.get("peak_frame"), c0.get("phoneme")))
            if b_start is None:
                continue
            b_start = round(float(b_start), 3)
            if idx > 0:
                seg_p, sub_p, pw = linear[idx - 1]
                if abs(cw.start - pw.end) <= 0.002 and pw.start < b_start < cw.end:
                    _set_contiguous_word_boundary(seg_p, sub_p, pw, seg_c, sub_c, cw, b_start)
                    continue
            if cw.start < b_start < cw.end:
                c0["start"] = b_start
                cw.start = b_start
                if sub_c is not None and sub_c.words and sub_c.words[0] is cw:
                    sub_c.start_time = b_start
                if seg_c.words and seg_c.words[0] is cw:
                    seg_c.start_time = b_start
    if held_baseline_ends:
        for idx, (seg_p, sub_p, pw) in enumerate(linear):
            pphs = pw.phonemes or []
            if not pphs:
                continue
            p_last = pphs[-1]
            b_end = held_baseline_ends.get((p_last.get("peak_frame"), p_last.get("phoneme")))
            if b_end is None:
                continue
            b_end = round(float(b_end), 3)
            next_w = linear[idx + 1][2] if idx + 1 < len(linear) else None
            if pw.end < b_end and (next_w is None or b_end <= float(next_w.start) + 0.002):
                p_last["end"] = b_end
                pw.end = b_end
                _update_word_right_boundary(seg_p, sub_p, pw, b_end)


def _apply_baseline_intra_word_starts(
    linear: List[Tuple[QuranSegment, Optional[AyahSubSegment], QuranWord]],
    held_baseline_starts: Optional[Dict[Tuple[Optional[int], str], float]],
) -> List[Tuple[QuranWord, int, float]]:
    """Temporarily sets baseline starts on internal held phonemes during word-boundary refinement."""
    saved: List[Tuple[QuranWord, int, float]] = []
    if not held_baseline_starts or not linear:
        return saved
    seen_words: Set[int] = set()
    for _, _, w in linear:
        if id(w) in seen_words:
            continue
        seen_words.add(id(w))
        phs = w.phonemes or []
        if len(phs) < 2:
            continue
        ws, we = float(w.start), float(w.end)
        for j in range(1, len(phs)):
            tok = phs[j]
            b_start = held_baseline_starts.get((tok.get("peak_frame"), tok.get("phoneme")))
            if b_start is None:
                continue
            cur_s = float(tok.get("start", ws))
            prev_s = float(phs[j - 1].get("start", ws))
            hi = we if j + 1 >= len(phs) else float(phs[j + 1].get("end", we))
            b_clamped = round(min(we, min(hi, max(ws, max(prev_s, float(b_start))))), 3)
            if abs(b_clamped - cur_s) > 1e-4:
                saved.append((w, j, cur_s))
                tok["start"] = b_clamped
                phs[j - 1]["end"] = b_clamped
    return saved


def _restore_saved_intra_word_splits(
    saved_intra: List[Tuple[QuranWord, int, float]],
) -> None:
    """Restores held intra-word phoneme splits cleanly clamped inside refined word bounds."""
    for w, j, new_split in saved_intra:
        phs = w.phonemes or []
        if j <= 0 or j >= len(phs):
            continue
        lo = max(float(w.start), float(phs[j - 1].get("start", w.start)))
        hi = min(float(w.end), float(phs[j].get("end", w.end)))
        if lo > hi:
            continue
        split_t = round(min(hi, max(lo, new_split)), 3)
        phs[j - 1]["end"] = split_t
        phs[j]["start"] = split_t


def _collect_linear_words(
    segments: List[QuranSegment],
) -> List[Tuple[QuranSegment, Optional[AyahSubSegment], QuranWord]]:
    """Flattens segments (preferring sub-segments when present) into chronological word triples."""
    linear: List[Tuple[QuranSegment, Optional[AyahSubSegment], QuranWord]] = []
    for seg in segments:
        if seg.sub_segments:
            for sub in seg.sub_segments:
                for w in sub.words:
                    linear.append((seg, sub, w))
        else:
            for w in seg.words:
                linear.append((seg, None, w))
    return linear


def _refine_wasl_geminate_boundaries(
    segments: List[QuranSegment],
    audio_pcm: Optional[np.ndarray],
    held_baseline_starts: Optional[Dict[Tuple[Optional[int], str], float]] = None,
    held_baseline_ends: Optional[Dict[Tuple[Optional[int], str], float]] = None,
) -> None:
    """Refines merged word boundaries on continuous Wasl, Idgham, Iqlab/Ikhfa, and obstruent onsets."""
    if not segments:
        return

    linear = _collect_linear_words(segments)

    _restore_held_cross_word_boundaries(linear, held_baseline_starts, held_baseline_ends)

    if audio_pcm is None or len(audio_pcm) == 0:
        return

    # Run cross-word and pause-tail boundary refiners using baseline intra-word
    # phoneme boundaries so intra-word held-letter splits never shift or degrade
    # any word start/end timing against ground truth.
    saved_intra = _apply_baseline_intra_word_starts(linear, held_baseline_starts)

    rms_db: Optional[np.ndarray] = None
    global_p01: float = -55.0
    rms10_db: Optional[np.ndarray] = None

    def _ensure_rms() -> Tuple[np.ndarray, float]:
        nonlocal rms_db, global_p01
        if rms_db is None:
            rms_db = _compute_frame_rms_db(audio_pcm, frame_step=FRAME_STEP)
            global_p01 = float(np.percentile(rms_db, 1)) if len(rms_db) > 0 else -55.0
        return rms_db, global_p01

    def _ensure_rms10() -> np.ndarray:
        nonlocal rms10_db
        if rms10_db is None:
            rms10_db = compute_10ms_rms_db(audio_pcm)
        return rms10_db

    for i in range(1, len(linear)):
        seg_p, sub_p, pw = linear[i - 1]
        seg_c, sub_c, cw = linear[i]
        gap_pw_cw = cw.start - pw.end
        mode = _classify_wasl_refinement(pw, cw)
        if abs(gap_pw_cw) > 0.02:
            # Voiceless geminate holds on Wasl words (e.g. سسَ / ططَ) can be split as short gaps
            # during acoustic silence gating; bridge them at the closure/frication entry.
            if (
                mode == "direct"
                and 0.02 < gap_pw_cw <= 0.24
                and _is_sequential_word_pair(seg_p, sub_p, pw, seg_c, sub_c, cw, same_ayah_only=False)
            ):
                cphs = cw.phonemes or []
                c0_ch = str(cphs[0].get("phoneme", ""))[:1] if cphs else ""
                if c0_ch in _VOICELESS_OBSTRUENT_CONSONANTS:
                    pk_prev = _resolve_wasl_peak_time(pw, mode)
                    new_t = _find_small_gap_wasl_closure_entry(_ensure_rms10(), pw, pk_prev, cw.start)
                    if new_t is not None and pw.start < new_t < cw.end:
                        _set_contiguous_word_boundary(seg_p, sub_p, pw, seg_c, sub_c, cw, new_t)
            elif (
                0.02 < gap_pw_cw <= 0.14
                and _is_sequential_word_pair(seg_p, sub_p, pw, seg_c, sub_c, cw, same_ayah_only=True)
            ):
                # Short intra-ayah gaps after plosive codas above room-tone floor are stop closures, not pauses.
                pphs = pw.phonemes or []
                lph = str(pphs[-1].get("phoneme", "")) if pphs else ""
                if len(lph) == 1 and lph in _PLOSIVE_ENDINGS:
                    r_db, p01 = _ensure_rms()
                    f0 = max(0, int(round(float(pw.end) / FRAME_STEP)))
                    f1 = min(len(r_db), int(round(float(cw.start) / FRAME_STEP)) + 1)
                    if f1 > f0 and float(np.min(r_db[f0:f1])) > p01 + 4.0:
                        _set_contiguous_word_boundary(seg_p, sub_p, pw, seg_c, sub_c, cw, float(cw.start))
            continue

        if mode is not None:
            if not _is_sequential_word_pair(seg_p, sub_p, pw, seg_c, sub_c, cw, same_ayah_only=False):
                continue

            pphs = pw.phonemes or []
            cphs = cw.phonemes or []
            pk_prev = _resolve_wasl_peak_time(pw, mode)

            # Voiceless geminate closures inside an ayah (e.g. سّ / شّ) naturally dip in RMS,
            # so only apply the RMS pause-dip guard across cross-ayah boundaries.
            if mode != "direct":
                r_db, p01 = _ensure_rms()
                if mode == "cross_ayah_wm":
                    if _has_pause_dip_between(r_db, p01, pk_prev, cw.start, left_window_only=False):
                        continue
                elif mode == "cross_ayah_dropped_lam":
                    if (cw.start - pk_prev) < 0.20 or _has_pause_dip_between(
                        r_db, p01, pk_prev, cw.start, left_window_only=True
                    ):
                        continue

            if (
                mode == "cross_ayah_dropped_lam"
                and not _strip_ar_marks(pw.word or "").endswith("ا")
                and str(pphs[-1].get("phoneme", "")) in ("م", "ن")
            ):
                new_t = round((int(round(pk_prev / FRAME_STEP)) + 1) * FRAME_STEP, 3)
            else:
                new_t = find_wasl_spectral_boundary(
                    audio_pcm=audio_pcm,
                    peak_time_s=pk_prev,
                    curr_start_s=cw.start,
                )
            if new_t is None or not (pw.start < new_t < cw.end) or new_t >= cw.start:
                continue

            _set_contiguous_word_boundary(seg_p, sub_p, pw, seg_c, sub_c, cw, new_t)
        elif _is_intra_idgham_hold(pw, cw) and _is_sequential_word_pair(
            seg_p, sub_p, pw, seg_c, sub_c, cw, same_ayah_only=True
        ):
            pphs = pw.phonemes or []
            cphs = cw.phonemes or []
            c0_s = float(cphs[0].get("start", cw.start))
            c0_e = float(cphs[0].get("end", cw.end))
            c0_ph = str(cphs[0].get("phoneme", ""))
            r_db, p01 = _ensure_rms()
            pk_prev = float(pphs[-1].get("peak_timestamp", pw.start)) if pphs else pw.start
            if (
                c0_ph[:1] in ("و", "ي", "م", "ن")
                and (cw.start - pk_prev) >= 0.30
                and _has_pause_dip_between(r_db, p01, pk_prev, cw.start, left_window_only=False)
            ):
                continue
            if _has_pause_dip_between(r_db, p01, c0_s, min(c0_e, c0_s + 0.16), left_window_only=False):
                continue
            idg_hor = 0.20 if (c0_ph[:1] in ("و", "ي", "ع") and (c0_e - c0_s) >= 0.20) else 0.16
            new_t = find_idgham_release_boundary(
                audio_pcm=audio_pcm,
                c0_start_s=c0_s,
                c0_end_s=c0_e,
                max_horizon_s=idg_hor,
                is_nasal=c0_ph[:1] in ("م", "ن"),
            )
            if new_t is None or not (pw.start < new_t < c0_e) or not (pw.start < new_t < cw.end):
                continue
            if (c0_e - c0_s) >= 0.060 and new_t > c0_e - 0.030:
                new_t = round(c0_e - 0.030, 3)
                if not (pw.start < new_t < c0_e):
                    continue

            _set_contiguous_word_boundary(seg_p, sub_p, pw, seg_c, sub_c, cw, new_t)
        elif _is_sequential_word_pair(seg_p, sub_p, pw, seg_c, sub_c, cw, same_ayah_only=False):
            pphs = pw.phonemes or []
            cphs = cw.phonemes or []
            if not pphs or not cphs:
                continue
            lph = str(pphs[-1].get("phoneme", ""))
            fph = str(cphs[0].get("phoneme", ""))
            f0_ch = fph[:1]
            is_gem_f0 = len(fph) >= 2 and fph[0] == fph[1]

            # Iqlab (۾۾۾ -> ب*) and Ikhfa before voiced stop/affricate/fricative (ںںں -> د/ط/ج/ذ/ز/ظ):
            # CTC ends the nasal hold before the voiced release onset.
            if (lph == "۾۾۾" and f0_ch == "ب") or (lph == "ںںں" and f0_ch in _VOICED_IKHFA_RELEASES):
                r_db, p01 = _ensure_rms()
                anchor_t = float(pphs[-2].get("peak_timestamp", pw.start)) if len(pphs) >= 2 else pw.start
                if _has_pause_dip_between(r_db, p01, anchor_t, cw.start, left_window_only=False):
                    continue
                r10 = _ensure_rms10()
                lo_s = max(float(pphs[-1].get("start", pw.start)) + 0.020, pw.end - 0.020)
                hi_s = min(cw.end - 0.040, pw.end + 0.160)
                new_t = _find_10ms_release_onset(r10, lo_s, hi_s)
                if new_t is not None and pw.start < new_t < cw.end:
                    _set_contiguous_word_boundary(seg_p, sub_p, pw, seg_c, sub_c, cw, new_t)
            elif not _is_cross_ayah_boundary(pw, cw) and not is_gem_f0:
                if f0_ch in _CLOSING_ONSET_CONSONANTS or (
                    f0_ch == "ء" and (fph == "ءِ" or not (lph and lph[-1] in _STOP_FRIC_ENDINGS))
                ):
                    r10 = _ensure_rms10()
                    if f0_ch == "ج":
                        drop_db = 4.0
                    elif (f0_ch == "ء" and fph != "ءِ") or f0_ch == "ظ":
                        drop_db = 5.5
                    else:
                        drop_db = 4.5
                    rw_f = 10 if f0_ch in _VOICELESS_FRICATIVE_CONSONANTS else 8
                    new_t = _find_10ms_closure_dip_entry(
                        r10, pw, cw.start, drop_db=drop_db, right_win_frames=rw_f, f0_ch=f0_ch
                    )
                    if new_t is not None and pw.start < new_t < cw.end:
                        _set_contiguous_word_boundary(seg_p, sub_p, pw, seg_c, sub_c, cw, new_t)
                elif f0_ch == "ب":
                    new_t = _find_10ms_ba_forward_dip_entry(_ensure_rms10(), pw, cw)
                    if new_t is not None and pw.start < new_t < cw.end:
                        _set_contiguous_word_boundary(seg_p, sub_p, pw, seg_c, sub_c, cw, new_t)
                elif f0_ch == "و":
                    max_r = 0.065 if (lph and lph[-1] in _VOWEL_OR_MADD_ENDINGS) else 0.050
                    new_t = _find_10ms_waw_mel_dip(audio_pcm, pw, cw, max_right_s=max_r, min_dip=0.12)
                    if new_t is not None and pw.start < new_t < cw.end:
                        _set_contiguous_word_boundary(seg_p, sub_p, pw, seg_c, sub_c, cw, new_t)
                elif (
                    f0_ch in _SONORANT_MEL_ONSETS
                    and lph
                    and (lph[-1] in _VOWEL_OR_MADD_ENDINGS or lph[-1] in ("م", "ن", "ل"))
                    and not (pw.ref and pw.ref[-1] in _STOP_FRIC_ENDINGS)
                ):
                    new_t = _find_10ms_sonorant_mel_dip(audio_pcm, pw, cw)
                    if new_t is not None and pw.start < new_t < cw.end:
                        _set_contiguous_word_boundary(seg_p, sub_p, pw, seg_c, sub_c, cw, new_t)
                elif f0_ch == "د" and lph and lph[-1] in _VOWEL_OR_MADD_ENDINGS:
                    new_t = _find_10ms_forward_dip_entry(
                        audio_pcm, _ensure_rms10(), pw, cw, use_mel=False, drop_thr=6.0, max_right_s=0.140
                    )
                    if new_t is not None and pw.start < new_t < cw.end:
                        _set_contiguous_word_boundary(seg_p, sub_p, pw, seg_c, sub_c, cw, new_t)
                if lph == "ںںں":
                    new_t = _find_10ms_forward_dip_entry(
                        audio_pcm, _ensure_rms10(), pw, cw, use_mel=False, drop_thr=8.0, max_right_s=0.120
                    )
                    if new_t is not None and pw.start < new_t < cw.end:
                        _set_contiguous_word_boundary(seg_p, sub_p, pw, seg_c, sub_c, cw, new_t)
                elif f0_ch == "ه" and lph and lph[-1] in _VOWEL_OR_MADD_ENDINGS:
                    new_t = _find_10ms_waw_mel_dip(audio_pcm, pw, cw, max_right_s=0.075, min_dip=0.25)
                    if new_t is not None and pw.start < new_t < cw.end:
                        _set_contiguous_word_boundary(seg_p, sub_p, pw, seg_c, sub_c, cw, new_t)
                elif f0_ch in ("ل", "ن", "ي") and lph and lph[-1] in _VOWEL_OR_MADD_ENDINGS:
                    new_t = _find_10ms_forward_dip_entry(
                        audio_pcm, _ensure_rms10(), pw, cw, use_mel=True, drop_thr=0.95, max_right_s=0.110
                    )
                    if new_t is not None and pw.start < new_t < cw.end:
                        _set_contiguous_word_boundary(seg_p, sub_p, pw, seg_c, sub_c, cw, new_t)

    _refine_pause_word_tails(linear, _ensure_rms10())
    _restore_saved_intra_word_splits(saved_intra)


_REF_SKIP_CHARS = frozenset(chr(cp) for cp in ZERO_COST_MARKERS)


def _recover_missing_leading_phonemes_from_logprobs(
    segments: List[QuranSegment],
    logprobs_matrix: Optional[np.ndarray],
    token2id: Optional[Dict[str, int]],
    blank_id: int = config.BLANK_ID,
    frame_step: float = config.FRAME_STEP,
    lookahead_frames: float = config.LOOKAHEAD_OFFSET_FRAMES,
) -> None:
    """Recovers omitted/substituted leading canonical phonemes from non-blank top-1 logprobs."""
    if logprobs_matrix is None or not token2id or len(logprobs_matrix) == 0:
        return
    lp = logprobs_matrix
    num_frames, vocab_n = lp.shape
    use_slice = blank_id == vocab_n - 1
    lookahead_s = float(lookahead_frames) * float(frame_step)

    linear: List[Tuple[QuranSegment, Optional[AyahSubSegment], QuranWord]] = []
    for seg in segments:
        if seg.sub_segments:
            for sub in seg.sub_segments:
                for w in sub.words:
                    linear.append((seg, sub, w))
        else:
            for w in seg.words:
                linear.append((seg, None, w))

    for i, (seg, sub, w) in enumerate(linear):
        if not w.phonemes or not w.ref or w.word.startswith(_HAMZAT_WASL):
            continue
        ref_clean = "".join(c for c in w.ref if c not in _REF_SKIP_CHARS)
        if not ref_clean:
            continue
        ph0 = str(w.phonemes[0].get("phoneme", ""))
        if not ph0 or ph0[0] == ref_clean[0]:
            continue
        if ref_clean[0] == "و" and ph0[0] == "ۥ":
            continue
        if ph0[0] not in ref_clean[1:3]:
            continue

        r0 = ref_clean[0]
        exp_tok = (
            ref_clean[:2]
            if (len(ref_clean) >= 2 and ref_clean[1] in _AR_SHORT_VOWELS)
            else r0
        )
        cand_id_to_tok: Dict[int, str] = {}
        for tok in (exp_tok, r0):
            tid = token2id.get(tok)
            if tid is not None and tid != blank_id:
                cand_id_to_tok.setdefault(int(tid), tok)
        if not cand_id_to_tok:
            continue

        prv_item = linear[i - 1] if i > 0 else None
        prv_seg, prv_sub, prv = prv_item if prv_item is not None else (None, None, None)
        prv_pk = (
            float(prv.phonemes[-1].get("peak_timestamp", prv.end))
            if (prv is not None and prv.phonemes)
            else (w.start - 2.5)
        )
        lo_t = max(0.0, prv_pk + 0.08, w.start - 3.0)
        hi_t = w.start - 0.04
        if hi_t <= lo_t:
            continue
        f0 = max(0, int((lo_t + lookahead_s) / frame_step))
        f1 = min(num_frames, int((hi_t + lookahead_s) / frame_step))
        if f1 <= f0:
            continue

        cluster: List[Tuple[int, float, str]] = []
        for fi in range(f0, f1):
            if use_slice:
                row = lp[fi, :blank_id]
                bk = int(np.argmax(row))
                blp = float(row[bk])
            else:
                row = np.array(lp[fi], copy=True)
                row[blank_id] = -1e9
                bk = int(np.argmax(row))
                blp = float(row[bk])
            bph = cand_id_to_tok.get(bk)
            if bph is not None and blp >= -11.0:
                if not cluster or fi - cluster[-1][0] <= 2:
                    cluster.append((fi, blp, bph))
                else:
                    break
            elif cluster and fi - cluster[-1][0] > 2:
                break

        if not cluster:
            continue
        best_fi, best_lp, best_bph = max(cluster, key=lambda x: x[1])
        new_t = round(best_fi * frame_step - lookahead_s, 3)
        old_start = float(w.start)
        if new_t < 0.0 or new_t >= old_start:
            continue
        if prv is not None and new_t <= float(prv.start) + 0.02:
            continue

        w.phonemes.insert(
            0,
            {
                "phoneme": best_bph,
                "start": new_t,
                "end": round(old_start, 3),
                "confidence": round(float(math.exp(max(-20.0, best_lp))), 2),
                "is_recovered": True,
                "start_frame": int(round(new_t / frame_step)),
                "end_frame": int(round(old_start / frame_step)),
                "peak_frame": best_fi,
                "peak_timestamp": new_t,
            },
        )

        w.start = new_t
        if sub is not None and sub.words and sub.words[0] is w:
            sub.start_time = new_t
            if seg.sub_segments and seg.sub_segments[0] is sub:
                seg.start_time = new_t
        elif seg.words and seg.words[0] is w:
            seg.start_time = new_t

        if prv is not None and abs(float(prv.end) - old_start) <= 0.005 and new_t > float(prv.start):
            prv.end = new_t
            if prv.phonemes:
                prv.phonemes[-1]["end"] = new_t
                prv.phonemes[-1]["end_frame"] = int(round(new_t / frame_step))
            if prv_sub is not None and prv_sub.words and prv_sub.words[-1] is prv:
                prv_sub.end_time = new_t
                if prv_seg is not None and prv_seg.sub_segments and prv_seg.sub_segments[-1] is prv_sub:
                    prv_seg.end_time = new_t
            elif prv_seg is not None and prv_seg.words and prv_seg.words[-1] is prv:
                prv_seg.end_time = new_t


_MADD_SUFFIX_TOKENS = ("اااا", "اا", "ۥۥۥۥ", "ۥۥ", "ۦۦۦۦ", "ۦۦ")


def _reclaim_trailing_unconsumed_madd(
    segments: List[QuranSegment],
    aligned_phonemes: List[PhonemeToken],
    logprobs_matrix: Optional[np.ndarray],
    blank_id: int = config.BLANK_ID,
    frame_step: float = config.FRAME_STEP,
    lookahead_frames: float = config.LOOKAHEAD_OFFSET_FRAMES,
) -> None:
    """Reclaims a trailing madd phoneme left unconsumed before a dropped word or pause, bounded by next emission peak."""
    if not segments or not aligned_phonemes or logprobs_matrix is None or len(logprobs_matrix) == 0:
        return
    lp = logprobs_matrix
    num_frames, vocab_n = lp.shape
    use_slice = blank_id == vocab_n - 1
    lookahead_s = float(lookahead_frames) * float(frame_step)

    linear: List[Tuple[QuranSegment, Optional[AyahSubSegment], QuranWord]] = []
    for seg in segments:
        if seg.sub_segments:
            for sub in seg.sub_segments:
                for w in sub.words:
                    linear.append((seg, sub, w))
        else:
            for w in seg.words:
                linear.append((seg, None, w))

    consumed_starts = {
        round(float(p["start"]), 3)
        for _, _, w in linear
        for p in (w.phonemes or [])
        if p.get("start") is not None
    }
    ap_by_start: Dict[float, PhonemeToken] = {}
    for ap in aligned_phonemes:
        ap_by_start.setdefault(round(float(ap.start), 3), ap)

    for i, (seg_p, sub_p, pw) in enumerate(linear):
        nw = linear[i + 1][2] if i + 1 < len(linear) else None
        gap = (float(nw.start) - float(pw.end)) if nw is not None else 999.0
        if gap < 0.250 or not pw.phonemes or not pw.ref:
            continue
        lph = str(pw.phonemes[-1].get("phoneme", ""))
        tail_madd: Optional[str] = None
        for m_tok in _MADD_SUFFIX_TOKENS:
            if pw.ref.endswith(m_tok) and not lph.startswith(m_tok[0]):
                tail_madd = m_tok[0]
                break
        if not tail_madd:
            continue

        pw_e = round(float(pw.end), 3)
        cand_ap: Optional[PhonemeToken] = None
        for dt in (0.0, 0.005, -0.005, 0.010, -0.010, 0.015, -0.015):
            key = round(pw_e + dt, 3)
            ap = ap_by_start.get(key)
            if ap is not None and ap.phoneme.startswith(tail_madd) and key not in consumed_starts:
                cand_ap = ap
                break
        if cand_ap is None:
            continue

        hi_cap = min(float(cand_ap.end), float(nw.start)) if nw is not None else float(cand_ap.end)
        f0 = max(0, int(round((pw_e + lookahead_s) / frame_step)) + 1)
        f1 = min(num_frames - 1, int(round((hi_cap + lookahead_s) / frame_step)))
        bound_t = round(hi_cap, 3)
        for fi in range(f0, f1 + 1):
            if use_slice:
                top_nb = float(np.max(lp[fi, :blank_id]))
            else:
                row = lp[fi].copy()
                row[blank_id] = -1e9
                top_nb = float(np.max(row))
            if top_nb >= -2.5:
                bound_t = min(bound_t, round(fi * frame_step - lookahead_s, 3))
                break

        if bound_t > pw_e + 0.020:
            ph_dict = cand_ap.to_dict()
            ph_dict["start"] = pw_e
            ph_dict["end"] = bound_t
            pw.phonemes.append(ph_dict)
            pw.end = bound_t
            _update_word_right_boundary(seg_p, sub_p, pw, bound_t)


def _snapshot_trailing_phoneme_ends(
    linear: List[Tuple[QuranSegment, Optional[AyahSubSegment], QuranWord]],
) -> Dict[int, float]:
    """Records each word's pre-refinement last-phoneme end timestamp by object id."""
    ends: Dict[int, float] = {}
    for _, _, w in linear:
        phs = w.phonemes
        if phs and id(w) not in ends:
            ends[id(w)] = float(phs[-1]["end"])
    return ends


def _split_cross_word_tajweed_merges(
    linear: List[Tuple[QuranSegment, Optional[AyahSubSegment], QuranWord]],
    pre_refine_ends: Dict[int, float],
) -> None:
    """Splits absorbed cross-word Idgham holds out of ``pw.phonemes[-1]`` with zero word-boundary drift.

    When Phase 3 stretches ``pw.phonemes[-1]`` forward across an assimilated geminate hold,
    the preceding phoneme regains its pre-refinement end time ``t_pre`` and ``pw`` receives
    a trailing recovered consonant token spanning ``[t_pre, pw.end]`` so Phase 5 letter timing
    can time word 1's final consonant without shifting any word start or end boundary.
    """
    for i in range(1, len(linear)):
        seg_p, sub_p, pw = linear[i - 1]
        seg_c, sub_c, cw = linear[i]
        if not _is_sequential_word_pair(seg_p, sub_p, pw, seg_c, sub_c, cw, same_ayah_only=False):
            continue
        if abs(float(cw.start) - float(pw.end)) > 0.005:
            continue

        merge_info = detect_cross_word_sakin_merge(pw.word, cw.word)
        if merge_info is None:
            continue
        _, lch, target_base = merge_info

        pphs = pw.phonemes
        cphs = cw.phonemes
        if not pphs or not cphs or cphs[0].get("is_recovered"):
            continue
        c0_base = str(cphs[0].get("phoneme", ""))[:1]
        p_last = pphs[-1]
        lph_str = str(p_last.get("phoneme", ""))
        lph_base = lph_str[:1]
        is_bare_coda = bool(lph_base) and all(ch == lph_base for ch in lph_str)
        if c0_base != target_base or not lph_base or (is_bare_coda and lph_base in (lch, target_base)):
            continue

        t_pre = pre_refine_ends.get(id(pw))
        if t_pre is None:
            continue
        p_s = float(p_last["start"])
        pw_e = float(pw.end)
        t_pre_r = round(t_pre, 3)
        pw_e_r = round(pw_e, 3)
        p_s_r = round(p_s, 3)
        if not (p_s + 1e-4 < t_pre < pw_e - 1e-4 and p_s_r < t_pre_r < pw_e_r):
            continue

        p_last["end"] = t_pre_r
        if p_last.get("peak_timestamp") is not None and float(p_last["peak_timestamp"]) > t_pre:
            p_last["peak_timestamp"] = t_pre_r
        pphs.append({
            "phoneme": target_base,
            "start": t_pre_r,
            "end": pw_e_r,
            "is_recovered": True,
        })


def _close_intra_word_gaps(
    linear: List[Tuple[QuranSegment, Optional[AyahSubSegment], QuranWord]],
    audio_pcm: Optional[np.ndarray],
    logprobs_matrix: Optional[np.ndarray],
    token2id: Optional[Dict[str, int]],
    blank_id: int = config.BLANK_ID,
    frame_step: float = FRAME_STEP,
    lookahead_frames: float = config.LOOKAHEAD_OFFSET_FRAMES,
) -> None:
    """Pulls pause-stranded trailing tokens back to pre-pause speech and closes continuous internal gaps."""
    if not linear:
        return
    rms10 = compute_10ms_rms_db(audio_pcm) if (audio_pcm is not None and len(audio_pcm) > 0) else None
    n10 = len(rms10) if rms10 is not None else 0
    if n10 > 0:
        valid10 = rms10[rms10 > -70.0]
        floor_db = float(np.percentile(valid10, 5)) if len(valid10) > 50 else float(np.percentile(rms10, 5))
    else:
        floor_db = -55.0
    la_s = float(lookahead_frames) * float(frame_step)
    has_lp = logprobs_matrix is not None and len(logprobs_matrix) > 0 and bool(token2id)

    def _pct(t0: float, t1: float, fn: Any, default: float) -> float:
        if n10 == 0:
            return default
        a = max(0, min(n10 - 1, int(round(t0 / 0.010))))
        b = min(n10, max(a + 1, int(round(t1 / 0.010))))
        return float(fn(rms10[a:b])) if b > a else default

    def _blank_split_before(p0: Dict[str, Any], s0: float, e0: float, min_tail_s: float) -> Optional[float]:
        if not has_lp or (e0 - s0) < 0.200:
            return None
        id0 = token2id.get(str(p0.get("phoneme", "")))
        if id0 is None:
            return None
        f0 = max(1, int(round((s0 + la_s) / frame_step)) + 2)
        f1 = min(len(logprobs_matrix) - 1, int(round((e0 + la_s) / frame_step)))
        sf = f1
        while sf > f0 and float(logprobs_matrix[sf, blank_id]) >= -0.5 and float(logprobs_matrix[sf, id0]) < -6.0:
            sf -= 1
        if not (f0 <= sf < f1):
            return None
        cand = round(float(sf) * frame_step - la_s, 3)
        return cand if (s0 + 0.040 <= cand <= e0 - min_tail_s) else None

    for idx, (seg_p, sub_p, pw) in enumerate(linear):
        phs = pw.phonemes or []
        if len(phs) < 2:
            continue
        nw = linear[idx + 1][2] if idx + 1 < len(linear) else None
        nw_gap = (float(nw.start) - float(pw.end)) if nw is not None else 999.0

        for i in range(len(phs) - 1):
            p0, p1 = phs[i], phs[i + 1]
            s0, e0 = float(p0.get("start", pw.start)), float(p0.get("end", pw.end))
            s1, e1 = float(p1.get("start", pw.end)), float(p1.get("end", pw.end))
            gap_s = s1 - e0
            if gap_s <= 0.005:
                continue

            p1_tok = str(p1.get("phoneme", ""))
            is_sustained_p1 = p1_tok in _MADD_VOWEL_TOKENS or (len(p1_tok) >= 2 and p1_tok[0] == p1_tok[1])
            tail_rem = len(phs) - (i + 1)

            if rms10 is not None and i >= 1 and (e0 - float(pw.start)) >= 0.200:
                left85 = _pct(float(pw.start), e0, lambda x: np.percentile(x, 85), -20.0)
                gap_min = _pct(e0, s1, np.min, -55.0)
                tail_hi = (float(pw.end) - 0.040) if (nw is not None and nw_gap <= 0.020 and (float(pw.end) - s1) >= 0.080) else float(pw.end)
                tail75 = _pct(s1, max(s1 + 0.015, tail_hi), lambda x: np.percentile(x, 75), -55.0)
                is_quiet_tail = gap_s >= 0.120 and tail75 <= left85 - 7.5 and gap_min <= left85 - 11.0
                is_madd_dip_tail = (
                    tail_rem == 1 and p1_tok in _MADD_VOWEL_TOKENS and nw_gap >= 0.120
                    and gap_s >= 0.035 and tail75 <= left85 - 9.0 and gap_min <= floor_db + 1.0
                )
                is_paused_end_tail = (
                    gap_s >= 0.120 and gap_min <= floor_db + 1.0
                    and (
                        (tail_rem == 1 and nw_gap <= 0.020 and (e1 - s1) <= 0.160)
                        or (gap_s >= 0.250 and i >= 2 and (e0 - float(pw.start)) >= 0.400)
                    )
                )
                if is_quiet_tail or is_madd_dip_tail or is_paused_end_tail:
                    pre_end = round(e0, 3)
                    split_t = _blank_split_before(p0, s0, pre_end, 0.040) if is_sustained_p1 else None
                    if split_t is None:
                        split_t = round(max(s0 + 0.030, pre_end - min(0.080, 0.4 * (e0 - s0))), 3)
                    p0["end"] = split_t
                    if p0.get("peak_timestamp") is not None and float(p0["peak_timestamp"]) > split_t:
                        p0["peak_timestamp"] = split_t
                    phs[i + 1 :] = [p1]
                    p1["start"] = split_t
                    p1["end"] = pre_end
                    pw.end = pre_end
                    _update_word_right_boundary(seg_p, sub_p, pw, pre_end)
                    break

            split_t = _blank_split_before(p0, s0, round(e0, 3), 0.020) if is_sustained_p1 else None
            if split_t is not None:
                p0["end"] = split_t
                if p0.get("peak_timestamp") is not None and float(p0["peak_timestamp"]) > split_t:
                    p0["peak_timestamp"] = split_t
                p1["start"] = split_t
            else:
                p1["start"] = round(e0, 3)


def _finalize_segment_boundaries(
    segments: List[QuranSegment],
    aligned_phonemes: List[PhonemeToken],
    audio_pcm: Optional[np.ndarray],
    held_baseline_starts: Dict[Tuple[Optional[int], str], float],
    held_baseline_ends: Dict[Tuple[Optional[int], str], float],
    logprobs_matrix: Optional[np.ndarray],
    token2id: Optional[Dict[str, int]],
) -> None:
    """Applies cross-word Wasl refinement, unconsumed madd reclaim, missing-head recovery, merge splits, and gap closure."""
    linear = _collect_linear_words(segments)
    pre_refine_ends = _snapshot_trailing_phoneme_ends(linear)
    _refine_wasl_geminate_boundaries(segments, audio_pcm, held_baseline_starts, held_baseline_ends)
    _reclaim_trailing_unconsumed_madd(segments, aligned_phonemes, logprobs_matrix)
    _recover_missing_leading_phonemes_from_logprobs(
        segments,
        logprobs_matrix=logprobs_matrix,
        token2id=token2id,
    )
    _split_cross_word_tajweed_merges(linear, pre_refine_ends)
    _close_intra_word_gaps(
        linear,
        audio_pcm=audio_pcm,
        logprobs_matrix=logprobs_matrix,
        token2id=token2id,
    )


class QuranMatcher:
    """Unified Quran Recitation Alignment Engine."""

    def __init__(self, config: Optional[MatcherConfig] = None):
        self.config = config or MatcherConfig()
        self.detector = SurahDetector()
        self._verses: Dict[str, Any] = {}
        self._surah_refs: Dict[int, SurahReferenceData] = {}
        self._is_initialized = False

    @property
    def is_initialized(self) -> bool:
        return self._is_initialized

    def initialize_from_file(
        self,
        json_file_path: Optional[str] = None,
        ref_norm_ph_path: Optional[str] = None,
        ph_index_path: Optional[str] = None,
    ) -> None:
        path = json_file_path or DEFAULT_QURAN_PHONEMES_PATH
        if not os.path.exists(path):
            raise FileNotFoundError(f"Quran phonemes file not found: {path}")

        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
            self._verses = data.get("verses", data)

        self.detector.initialize(
            ref_norm_ph_path=ref_norm_ph_path,
            ph_index_path=ph_index_path,
        )
        self._is_initialized = True

    def _get_surah_ref(self, surah: int) -> SurahReferenceData:
        if surah not in self._surah_refs:
            self._surah_refs[surah] = SurahReferenceData(surah, self._verses)
        return self._surah_refs[surah]

    def match_segments(
        self,
        aligned_phonemes: List[PhonemeToken],
        audio_duration: float = 0.0,
        target_surah: Optional[int] = None,
        start_ayah: Optional[int] = None,
        audio_pcm: Optional[np.ndarray] = None,
        logprobs_matrix: Optional[np.ndarray] = None,
        token2id: Optional[Dict[str, int]] = None,
    ) -> List[QuranSegment]:
        if not self._is_initialized:
            self.initialize_from_file()
        if not aligned_phonemes or not self._verses:
            return []

        held_baseline_starts = {
            (t.peak_frame, t.phoneme): float(t.baseline_start)
            for t in aligned_phonemes
            if t.baseline_start is not None
        }
        held_baseline_ends = {
            (t.peak_frame, t.phoneme): float(t.baseline_end)
            for t in aligned_phonemes
            if t.baseline_end is not None
        }

        # 1. Automatic Multi-Surah / Single-Surah Detection
        if target_surah is not None:
            detected_surah = target_surah
            detected_start_ayah = start_ayah
            detected_end_ayah: Optional[int] = None
            sections = [
                SurahDetectionResult(
                    surah=detected_surah,
                    start_ayah=detected_start_ayah or 1,
                    end_ayah=detected_end_ayah,
                    token_start_idx=0,
                    token_end_idx=len(aligned_phonemes),
                )
            ]
        else:
            sections = self.detector.detect_multi_surah(aligned_phonemes)

        if not sections:
            sections = [SurahDetectionResult(surah=1, start_ayah=1, token_start_idx=0, token_end_idx=len(aligned_phonemes))]

        if len(sections) == 1:
            det_res = sections[0]
            detected_surah = det_res.surah
            detected_start_ayah = det_res.start_ayah
            detected_end_ayah = None
            if det_res.end_ayah is not None and det_res.end_ayah > det_res.start_ayah:
                detected_end_ayah = det_res.end_ayah
            logger.info(
                "Detected Surah %d starting at Ayah %d (confidence=%.2f)",
                detected_surah,
                detected_start_ayah,
                det_res.confidence,
            )
            segs = self._align_surah_section(
                tokens=aligned_phonemes,
                surah=detected_surah,
                start_ayah=detected_start_ayah or 1,
                end_ayah=detected_end_ayah,
            )
            _finalize_segment_boundaries(
                segs,
                aligned_phonemes=aligned_phonemes,
                audio_pcm=audio_pcm,
                held_baseline_starts=held_baseline_starts,
                held_baseline_ends=held_baseline_ends,
                logprobs_matrix=logprobs_matrix,
                token2id=token2id,
            )
            return segs

        # Multi-Surah Recitation Sequential Alignment
        logger.info("Multi-Surah recitation detected: %d distinct Surah sections found", len(sections))
        all_segments: List[QuranSegment] = []
        global_seg_idx = 1

        for sec in sections:
            sec_tokens = aligned_phonemes[sec.token_start_idx : sec.token_end_idx]
            if not sec_tokens:
                continue

            sec_surah = sec.surah
            sec_start_ay = sec.start_ayah or 1
            sec_end_ay = sec.end_ayah if (sec.end_ayah is not None and sec.end_ayah > sec_start_ay) else None

            logger.info(
                "Aligning section Surah %d (Ayah %d to %s, confidence=%.2f, tokens=[%d:%d])",
                sec_surah,
                sec_start_ay,
                str(sec_end_ay or "end"),
                sec.confidence,
                sec.token_start_idx,
                sec.token_end_idx,
            )

            segs = self._align_surah_section(
                tokens=sec_tokens,
                surah=sec_surah,
                start_ayah=sec_start_ay,
                end_ayah=sec_end_ay,
            )

            for seg in segs:
                seg.segment_number = global_seg_idx
                global_seg_idx += 1
                all_segments.append(seg)

        _finalize_segment_boundaries(
            all_segments,
            aligned_phonemes=aligned_phonemes,
            audio_pcm=audio_pcm,
            held_baseline_starts=held_baseline_starts,
            held_baseline_ends=held_baseline_ends,
            logprobs_matrix=logprobs_matrix,
            token2id=token2id,
        )
        return all_segments

    def _align_surah_section(
        self,
        tokens: List[PhonemeToken],
        surah: int,
        start_ayah: int,
        end_ayah: Optional[int],
    ) -> List[QuranSegment]:
        """Aligns a continuous section against a specific Surah reference with preamble extraction."""
        intro_dict, remaining_tokens = _extract_opening_preamble(
            aligned_tokens=tokens,
            surah=surah,
            start_ayah=start_ayah,
            ref_surah_1=self._get_surah_ref(1),
        )

        ref_data = self._get_surah_ref(surah)
        effective_start_ayah = start_ayah
        has_basmalah = bool(intro_dict and any(w.get("location", "").startswith("1:1:") for w in intro_dict.get("words", [])))
        if has_basmalah:
            effective_start_ayah = 1
        elif len(remaining_tokens) < len(tokens) and len(remaining_tokens) >= 10 and self.detector.is_initialized:
            # Re-probe post-preamble head when non-Basmalah preamble (Takbeer/Tasmee'/Isti'adha) shifted the first probe
            probe_q = "".join(t.phoneme for t in remaining_tokens[:35])
            norm_q = normalize_phoneme_query(probe_q)
            if len(norm_q) >= 10:
                res = self.detector._phonetic_search.search(probe_q, error_ratio=0.25)
                q_len = min(len(norm_q), 64)
                for r in res:
                    if r.surah_number == surah and (r.distance / max(1, q_len)) <= 0.25:
                        effective_start_ayah = r.ayah_number
                        break
        start_word_idx = ref_data.ayah_start_word_index.get(effective_start_ayah, 0)

        segs = _align_and_package_ayahs(
            aligned_tokens=remaining_tokens,
            ref_data=ref_data,
            start_word_index=start_word_idx,
            target_end_ayah=end_ayah,
            matcher_cfg=self.config,
        )

        if intro_dict and segs:
            segs[0].intro = intro_dict

        return segs


# Backward compatibility alias
QuranWordMatcher = QuranMatcher
