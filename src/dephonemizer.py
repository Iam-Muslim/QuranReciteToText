"""Phase 5 Uthmani Letter Timing via Quranic Dephonemization.

Projects aligned phoneme timings (``w.phonemes``) onto exact 0-based scalar
character indices in ``w.word`` using ``quran-transcript`` contextual rules
(``quran_phonetizer``, ``PhonetizerMappings.uth_to_ph``, ``chunck_phonemes``)
and acoustic-confusion-aware DP alignment.
"""

from __future__ import annotations

import logging
import unicodedata
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Sequence, Tuple

from quran_transcript import Aya, chunck_phonemes, default_moshaf, quran_phonetizer
from quran_transcript.alphabet import phonetic_groups as _phg, phonetics as _ph_alpha

from src.matching.phonetics import detect_cross_word_sakin_merge, get_sub_cost_table

logger = logging.getLogger(__name__)

# Non-Lo Unicode characters that represent real pronounced letter units rather
# than diacritics/marks: dagger Alef, small Waw/Yeh variants, small Noon,
# and Hamza Above (on tatweel).
_STANDALONE_SMALL_LETTERS: frozenset[str] = frozenset({
    "\u0670",  # ٰ  Arabic Letter Superscript Alef (Alif Khanjariya)
    "\u06E5",  # ۥ  Arabic Small Waw
    "\u06E6",  # ۦ  Arabic Small Yeh
    "\u06E7",  # ۧ  Arabic Small High Yeh
    "\u06E8",  # ۨ  Arabic Small High Noon
    "\u0654",  # ٔ  Arabic Hamza Above (carried by tatweel)
})

# Letters that serve as silent calligraphic seats when directly followed by U+0670
# (e.g., مُوسَىٰ -> ىٰ, ٱلصَّلَوٰةِ -> وٰ). Mapping ٰ onto that chair keeps Lo indices intact.
_DAGGER_CHAIR_LETTERS: frozenset[str] = frozenset({"\u0649", "\u0648"})
_DAGGER_ALEF = "\u0670"
_FATHATAN = "\u064B"
_ALEWAD_TRAILERS: frozenset[str] = frozenset({"\u0627", "\u0649"})
_MADD_ALIF = "\u0627"
_RESIDUAL_SET: frozenset[str] = frozenset(_phg.residuals)

# Acoustic confusion groups (vowel/glide interchange, nasal/liquid confusion)
_VOWEL_GLIDES: frozenset[str] = frozenset({"\u0627", "\u0648", "\u064A", "\u0649", "\u06E5", "\u06E6"})
_NASALS: frozenset[str] = frozenset({"\u0645", "\u0646", "\u06BA", "\u06FE"})
_LIQUIDS: frozenset[str] = frozenset({"\u0644", "\u0646", "\u0631"})
_HAMZAT_WASL = "\u0671"
_HAMZA = "\u0621"

# Precomputed acoustic substitution cost lookup table (reused from matcher)
_SUB_TABLE = get_sub_cost_table(confusion_cost=0.25)

# Lazy Aya loader cache (loaded only when cross-segment lookahead is needed)
_AYA_READER: Optional[Aya] = None


@dataclass(frozen=True, slots=True)
class _PhonemeSlot:
    chunk: str
    letter_idx: int


def _get_word_text(w: Any) -> str:
    return str(w.get("word", "") if isinstance(w, dict) else getattr(w, "word", "") or "")


def _get_word_loc(w: Any) -> str:
    return str(w.get("location", "") if isinstance(w, dict) else getattr(w, "location", "") or "")


def _get_word_phonemes(w: Any) -> List[Dict[str, Any]]:
    ph = w.get("phonemes") if isinstance(w, dict) else getattr(w, "phonemes", None)
    return list(ph) if ph else []


def _set_word_letters(w: Any, letters: List[List[Any]]) -> None:
    if isinstance(w, dict):
        w["letters"] = letters
    else:
        w.letters = letters


def _next_mushaf_word(loc: str) -> Optional[str]:
    """Looks up the canonical following Uthmani word in the Surah when a segment ends."""
    global _AYA_READER
    parts = loc.split(":")
    if len(parts) != 3:
        return None
    try:
        sura, aya, widx = int(parts[0]), int(parts[1]), int(parts[2])
    except ValueError:
        return None
    if sura < 1 or sura > 114 or aya < 1:
        return None
    try:
        if _AYA_READER is None:
            _AYA_READER = Aya(sura, aya)
        else:
            _AYA_READER.set(sura, aya)
        info = _AYA_READER.get()
        if widx < len(info.uthmani_words):
            return info.uthmani_words[widx]
        if not _AYA_READER.is_last():
            nxt = _AYA_READER.step(1).get()
            if nxt.uthmani_words:
                return nxt.uthmani_words[0]
    except Exception:
        return None
    return None


def _extract_word_slots(
    word_text: str,
    word_offset: int,
    ph_text: str,
    uth_to_ph: Sequence[Any],
) -> List[_PhonemeSlot]:
    """Maps every phonetic chunk emitted for ``word_text`` to its target letter index."""
    wlen = len(word_text)
    if wlen == 0:
        return []

    slots: List[_PhonemeSlot] = []
    active_letter_idx: Optional[int] = None

    # Pre-scan silent trailing Alewad seats (e.g., trailing ا in مِهَـٰدًۭا or ى in هُدًۭى)
    silent_alewad_seat: Optional[int] = None
    for idx in range(wlen - 1, -1, -1):
        ch = word_text[idx]
        if ch in _ALEWAD_TRAILERS:
            mp = uth_to_ph[word_offset + idx]
            if mp.deleted or mp.pos[0] == mp.pos[1]:
                silent_alewad_seat = idx
            break
        if unicodedata.category(ch) != "Mn":
            break

    for i in range(wlen):
        ch = word_text[i]
        mp = uth_to_ph[word_offset + i]
        ph_s, ph_e = mp.pos
        if mp.deleted or ph_e <= ph_s:
            continue

        seg_ph = ph_text[ph_s:ph_e]
        # Attach leading residual marks (harakat, Qalqalah, Imala) directly onto the
        # preceding phonetic slot so consonant+harakah stays one atomic chunk matching w.phonemes.
        lead_len = 0
        while lead_len < len(seg_ph) and seg_ph[lead_len] in _RESIDUAL_SET:
            lead_len += 1
        if lead_len > 0 and slots:
            slots[-1] = _PhonemeSlot(
                chunk=slots[-1].chunk + seg_ph[:lead_len],
                letter_idx=slots[-1].letter_idx,
            )
            seg_ph = seg_ph[lead_len:]
        if not seg_ph.strip():
            continue

        chunks = chunck_phonemes(seg_ph)
        if not chunks:
            stripped = seg_ph.strip()
            if not stripped:
                continue
            chunks = chunck_phonemes(stripped) or [stripped]

        cat = unicodedata.category(ch)
        if cat == "Lo":
            target = i
            active_letter_idx = i
            for ck in chunks:
                slots.append(_PhonemeSlot(chunk=ck, letter_idx=target))
        elif ch in _STANDALONE_SMALL_LETTERS:
            if (
                ch == _DAGGER_ALEF
                and i > 0
                and word_text[i - 1] in _DAGGER_CHAIR_LETTERS
                and (uth_to_ph[word_offset + i - 1].deleted or uth_to_ph[word_offset + i - 1].pos[0] == uth_to_ph[word_offset + i - 1].pos[1])
            ):
                target = i - 1
            else:
                target = i
            active_letter_idx = target
            for ck in chunks:
                slots.append(_PhonemeSlot(chunk=ck, letter_idx=target))
        else:
            # Diacritic / harakah / tanween / shaddah-qalqalah: attach to host letter,
            # except Madd Alewad ('اا' after fathatan) which sounds the trailing ا/ى when present.
            host = active_letter_idx if active_letter_idx is not None else 0
            if (
                ch == _FATHATAN
                and silent_alewad_seat is not None
                and silent_alewad_seat > i
                and chunks
                and all(c == _MADD_ALIF for c in chunks[-1])
            ):
                for ck in chunks[:-1]:
                    slots.append(_PhonemeSlot(chunk=ck, letter_idx=host))
                slots.append(_PhonemeSlot(chunk=chunks[-1], letter_idx=silent_alewad_seat))
                active_letter_idx = silent_alewad_seat
            else:
                for ck in chunks:
                    slots.append(_PhonemeSlot(chunk=ck, letter_idx=host))

    return slots


def _phonetize_words(
    words_text: Sequence[str],
    sura_idx: int,
) -> Tuple[str, Any, List[Tuple[int, int]]]:
    """Runs ``quran_phonetizer`` on space-joined real Uthmani words and returns word char spans."""
    joined = " ".join(words_text)
    res = quran_phonetizer(joined, default_moshaf, remove_spaces=False, sura_idx=sura_idx)
    spans: List[Tuple[int, int]] = []
    pos = 0
    for w in words_text:
        spans.append((pos, pos + len(w)))
        pos += len(w) + 1
    return res.phonemes, res.mappings.uth_to_ph, spans


def _resolve_next_word_text(
    word_idx: int,
    words_text: Sequence[str],
    next_clause_word: Optional[str],
    loc: str,
) -> Optional[str]:
    """Resolves the immediately following Mushaf word text for cross-word Tajweed context."""
    nxt_w = words_text[word_idx + 1] if word_idx + 1 < len(words_text) else next_clause_word
    return nxt_w if nxt_w is not None else _next_mushaf_word(loc)


def _resolve_trailing_assim_context(
    word_text: str,
    next_word_text: Optional[str],
) -> Optional[Tuple[int, Tuple[str, str]]]:
    """Returns ``(trailing_letter_idx, (ref_base, target_base))`` for assimilated cross-word merges."""
    merge_info = detect_cross_word_sakin_merge(word_text, next_word_text)
    if merge_info is None:
        return None
    letter_idx, lch, target_base = merge_info
    if lch == target_base:
        return None
    return (letter_idx, (lch, target_base))


def _pair_cost(
    ref_chunk: str,
    pred_ph: str,
    trailing_assim: Optional[Tuple[str, str]] = None,
) -> float:
    """Acoustic-aware substitution cost between a reference phoneme chunk and an aligned token."""
    if ref_chunk == pred_ph:
        return 0.0
    rb = ref_chunk[0]
    pb = pred_ph[0]
    if rb == pb:
        return 0.01
    if trailing_assim is not None and (rb, pb) == trailing_assim:
        return 0.05
    rc = ord(rb)
    pc = ord(pb)
    if rc < 2048 and pc < 2048:
        base_cost = float(_SUB_TABLE[rc, pc])
    else:
        base_cost = 1.0
    if base_cost >= 1.0:
        if (rb in _VOWEL_GLIDES and pb in _VOWEL_GLIDES) or (
            rb in _NASALS and pb in _NASALS
        ) or (rb in _LIQUIDS and pb in _LIQUIDS):
            base_cost = 0.25
    # Slight tie-break (+0.05) so exact base equality (0.0/0.01) beats equivalence rules (و vs ۥ).
    return base_cost + 0.05


def _align_slots_to_tokens(
    slots: Sequence[_PhonemeSlot],
    tokens: Sequence[Dict[str, Any]],
    trailing_assim_ctx: Optional[Tuple[int, Tuple[str, str]]] = None,
) -> Tuple[float, List[Tuple[int, int]]]:
    """Aligns canonical letter slots against ASR-aligned ``w['phonemes']`` via DP.

    Returns ``(total_edit_cost, [(slot_idx, tok_idx), ...])`` in strictly increasing order.
    """
    n = len(slots)
    m = len(tokens)
    if n == 0 or m == 0:
        return (float(n + m), [])

    ins_cost = 1.0
    del_cost = 1.0

    dp = [[0.0] * (m + 1) for _ in range(n + 1)]
    back = [[0] * (m + 1) for _ in range(n + 1)]  # 1: match/sub, 2: del(ref), 3: ins(pred)

    for i in range(1, n + 1):
        dp[i][0] = dp[i - 1][0] + del_cost
        back[i][0] = 2
    for j in range(1, m + 1):
        dp[0][j] = dp[0][j - 1] + ins_cost
        back[0][j] = 3

    for i in range(1, n + 1):
        slot_i = slots[i - 1]
        ref_ck = slot_i.chunk
        row_assim = (
            trailing_assim_ctx[1]
            if (trailing_assim_ctx is not None and slot_i.letter_idx == trailing_assim_ctx[0])
            else None
        )
        dp_i = dp[i]
        dp_prev = dp[i - 1]
        back_i = back[i]
        for j in range(1, m + 1):
            pred_ph = str(tokens[j - 1].get("phoneme", ""))
            sub_val = dp_prev[j - 1] + (
                _pair_cost(ref_ck, pred_ph, trailing_assim=row_assim) if pred_ph else 1.2
            )
            del_val = dp_prev[j] + del_cost
            ins_val = dp_i[j - 1] + ins_cost
            if sub_val <= del_val and sub_val <= ins_val:
                dp_i[j] = sub_val
                back_i[j] = 1
            elif del_val <= ins_val:
                dp_i[j] = del_val
                back_i[j] = 2
            else:
                dp_i[j] = ins_val
                back_i[j] = 3

    pairs: List[Tuple[int, int]] = []
    i, j = n, m
    while i > 0 or j > 0:
        op = back[i][j]
        if op == 1:
            pairs.append((i - 1, j - 1))
            i -= 1
            j -= 1
        elif op == 2:
            i -= 1
        else:
            j -= 1
    pairs.reverse()
    return dp[n][m], pairs


def _resolve_token_assignments(
    word_text: str,
    slots: Sequence[_PhonemeSlot],
    tokens: Sequence[Dict[str, Any]],
    pairs: Sequence[Tuple[int, int]],
) -> Tuple[Dict[int, List[int]], Dict[int, int], set[int]]:
    """Refines DP alignments by merging split repeat tokens and recovering spoken Hamzat Wasl.

    Returns:
        - ``letter_to_toks``: mapping ``letter_idx -> sorted list of token indices``
        - ``wasl_tok_by_letter``: extra Hamzat Wasl recoveries ``{letter_idx: tok_idx}``
        - ``used_toks``: set of all token indices consumed
    """
    tok_to_letter: Dict[int, int] = {}
    for s_i, t_i in pairs:
        tok_to_letter[t_i] = slots[s_i].letter_idx

    # 1. Absorb consecutive unaligned same-base tokens (e.g., split vowel ['اا','اا'] in قَالَ)
    m = len(tokens)
    for t_i in range(m):
        if t_i in tok_to_letter:
            continue
        cur_ph = str(tokens[t_i].get("phoneme", ""))
        if not cur_ph:
            continue
        if t_i - 1 in tok_to_letter and str(tokens[t_i - 1].get("phoneme", ""))[:1] == cur_ph[0]:
            tok_to_letter[t_i] = tok_to_letter[t_i - 1]
        elif t_i + 1 in tok_to_letter and str(tokens[t_i + 1].get("phoneme", ""))[:1] == cur_ph[0]:
            tok_to_letter[t_i] = tok_to_letter[t_i + 1]

    # 2. Recover spoken Hamzat Wasl ('ٱ') when ASR emitted 'ء' inside an orthographic gap
    wasl_tok_by_letter: Dict[int, int] = {}
    used_letters = set(tok_to_letter.values())
    for t_i in range(m):
        if t_i in tok_to_letter:
            continue
        cur_ph = str(tokens[t_i].get("phoneme", ""))
        if not cur_ph or cur_ph[0] != _HAMZA:
            continue
        left_li = max((tok_to_letter[k] for k in range(t_i - 1, -1, -1) if k in tok_to_letter), default=-1)
        right_li = min((tok_to_letter[k] for k in range(t_i + 1, m) if k in tok_to_letter), default=len(word_text))
        for li in range(left_li + 1, right_li):
            if word_text[li] == _HAMZAT_WASL and li not in used_letters:
                tok_to_letter[t_i] = li
                wasl_tok_by_letter[li] = t_i
                used_letters.add(li)
                break

    letter_to_toks: Dict[int, List[int]] = {}
    for t_i, li in tok_to_letter.items():
        letter_to_toks.setdefault(li, []).append(t_i)
    for toks in letter_to_toks.values():
        toks.sort()

    return letter_to_toks, wasl_tok_by_letter, set(tok_to_letter.keys())


def _letters_from_assignment(
    letter_to_toks: Dict[int, List[int]],
    tokens: Sequence[Dict[str, Any]],
) -> List[List[Any]]:
    """Aggregates matched token spans ``[start, end]`` per scalar Uthmani letter index."""
    out: List[List[Any]] = []
    for idx in sorted(letter_to_toks.keys()):
        starts: List[float] = []
        ends: List[float] = []
        for t_i in letter_to_toks[idx]:
            tok = tokens[t_i]
            t_s = tok.get("start")
            t_e = tok.get("end")
            if t_s is not None and t_e is not None:
                starts.append(float(t_s))
                ends.append(float(t_e))
        if starts and ends:
            out.append([idx, round(min(starts), 3), round(max(ends), 3)])
    return out


def _pick_best_slots_and_align(
    primary_slots: List[_PhonemeSlot],
    word_idx: int,
    words_text: Sequence[str],
    sura_idx: int,
    loc: str,
    tokens: List[Dict[str, Any]],
    next_clause_word: Optional[str],
) -> Tuple[List[_PhonemeSlot], List[Tuple[int, int]]]:
    """Uses primary segment context first, and falls back to Waqf/Wasl contexts only on mismatch."""
    nxt_w = _resolve_next_word_text(word_idx, words_text, next_clause_word, loc)
    cur_w = words_text[word_idx]
    trailing_assim_ctx = _resolve_trailing_assim_context(cur_w, nxt_w)

    best_cost, best_pairs = _align_slots_to_tokens(
        primary_slots, tokens, trailing_assim_ctx=trailing_assim_ctx
    )
    if best_cost <= 0.05 and len(best_pairs) == len(primary_slots):
        return primary_slots, best_pairs

    best_slots = primary_slots
    prev_w = words_text[word_idx - 1] if word_idx > 0 else None

    candidates: List[Tuple[List[str], int]] = []
    # 1. Waqf right after this word (handles mid-segment pauses)
    if word_idx + 1 < len(words_text):
        waqf_seq = ([prev_w, cur_w], 1) if prev_w else ([cur_w], 0)
        candidates.append(waqf_seq)
    # 2. Wasl with following word (handles Wasl across ayah/segment boundaries)
    if nxt_w and word_idx + 1 == len(words_text):
        wasl_seq = ([prev_w, cur_w, nxt_w], 1) if prev_w else ([cur_w, nxt_w], 0)
        candidates.append(wasl_seq)
    # 3. Start-of-utterance + Waqf (handles pause before and after word -> Hamzat Wasl pronounced)
    if prev_w is not None:
        candidates.append(([cur_w], 0))

    for cand_words, target_pos in candidates:
        ph_text, uth_to_ph, spans = _phonetize_words(cand_words, sura_idx)
        cand_slots = _extract_word_slots(
            cand_words[target_pos], spans[target_pos][0], ph_text, uth_to_ph
        )
        cost, pairs = _align_slots_to_tokens(
            cand_slots, tokens, trailing_assim_ctx=trailing_assim_ctx
        )
        if cost + 1e-6 < best_cost:
            best_cost = cost
            best_slots = cand_slots
            best_pairs = pairs
            if best_cost <= 0.05 and len(best_pairs) == len(cand_slots):
                break

    return best_slots, best_pairs


def _annotate_word_clause(
    words: Sequence[Any],
    sura_idx: int,
    next_clause_word: Optional[str] = None,
) -> None:
    """Computes and attaches ``letters`` in-place for a contiguous list of ``QuranWord`` / dicts."""
    if not words:
        return

    words_text = [_get_word_text(w) for w in words]
    ph_text, uth_to_ph, spans = _phonetize_words(words_text, sura_idx)

    for idx, w in enumerate(words):
        tokens = _get_word_phonemes(w)
        if not tokens:
            _set_word_letters(w, [])
            continue
        w_text = words_text[idx]
        primary_slots = _extract_word_slots(w_text, spans[idx][0], ph_text, uth_to_ph)
        best_slots, pairs = _pick_best_slots_and_align(
            primary_slots=primary_slots,
            word_idx=idx,
            words_text=words_text,
            sura_idx=sura_idx,
            loc=_get_word_loc(w),
            tokens=tokens,
            next_clause_word=next_clause_word,
        )
        letter_to_toks, _, _ = _resolve_token_assignments(w_text, best_slots, tokens, pairs)
        _set_word_letters(w, _letters_from_assignment(letter_to_toks, tokens))


def _classify_letter_slot(word_text: str, letter_idx: int, chunks: Sequence[str]) -> str:
    """Classifies a letter slot into a phonological bucket for Tajweed duration analysis."""
    joined = "".join(chunks)
    if _ph_alpha.qlqla in joined:
        return "qalqalah"
    if letter_idx < len(word_text) and word_text[letter_idx] == _DAGGER_ALEF:
        return "madd"
    if any(
        len(ck) >= 2 and ck[0] in ("\u0627", "\u06E5", "\u06E6") and ck.count(ck[0]) == len(ck)
        for ck in chunks
    ):
        return "madd"
    # Geminate / Shaddah or prolonged consonant (non-nasal or shaddah)
    next_idx = letter_idx + 1
    has_shadda = next_idx < len(word_text) and word_text[next_idx] == "\u0651"
    first_ck = chunks[0] if chunks else ""
    if first_ck and first_ck[0] in ("\u0645", "\u0646", "\u06BA", "\u06FE") and (
        has_shadda or len(first_ck) >= 3 or first_ck[0] in ("\u06BA", "\u06FE")
    ):
        return "ghunnah"
    if has_shadda or any(len(ck) >= 3 and ck[0] == ck[1] and ck[0] not in ("\u0627", "\u06E5", "\u06E6") for ck in chunks):
        return "geminate"
    return "normal"


def diagnose_word_clause(
    words: Sequence[Any],
    sura_idx: int,
    next_clause_word: Optional[str] = None,
) -> List[Dict[str, Any]]:
    """Returns detailed per-letter canonical-vs-aligned diagnostics for benchmarking."""
    if not words:
        return []

    words_text = [_get_word_text(w) for w in words]
    ph_text, uth_to_ph, spans = _phonetize_words(words_text, sura_idx)
    out: List[Dict[str, Any]] = []

    for idx, w in enumerate(words):
        w_text = words_text[idx]
        w_loc = _get_word_loc(w)
        nxt_w = _resolve_next_word_text(idx, words_text, next_clause_word, w_loc)
        trailing_assim_ctx = _resolve_trailing_assim_context(w_text, nxt_w)
        tokens = _get_word_phonemes(w)
        primary_slots = _extract_word_slots(w_text, spans[idx][0], ph_text, uth_to_ph)
        best_slots, pairs = _pick_best_slots_and_align(
            primary_slots=primary_slots,
            word_idx=idx,
            words_text=words_text,
            sura_idx=sura_idx,
            loc=w_loc,
            tokens=tokens,
            next_clause_word=next_clause_word,
        )

        # Resolve letter-to-token assignments (including repeat merges & spoken Hamzat Wasl)
        letter_to_toks, wasl_tok_by_letter, used_toks = _resolve_token_assignments(
            w_text, best_slots, tokens, pairs
        )
        extra_tokens = [tokens[t_i] for t_i in range(len(tokens)) if t_i not in used_toks]

        slots_by_letter: Dict[int, List[int]] = {}
        for s_i, sl in enumerate(best_slots):
            slots_by_letter.setdefault(sl.letter_idx, []).append(s_i)
        pair_by_slot: Dict[int, int] = {s_i: t_i for s_i, t_i in pairs}

        all_letter_indices = sorted(set(slots_by_letter.keys()) | set(wasl_tok_by_letter.keys()))
        pronounced_letters = set(all_letter_indices)
        silent_indices = [
            i for i, ch in enumerate(w_text)
            if (unicodedata.category(ch) == "Lo" or ch in _STANDALONE_SMALL_LETTERS)
            and i not in pronounced_letters
        ]

        letters_diag: List[Dict[str, Any]] = []
        for l_idx in all_letter_indices:
            if l_idx in wasl_tok_by_letter and l_idx not in slots_by_letter:
                tok = tokens[wasl_tok_by_letter[l_idx]]
                t_s = float(tok["start"])
                t_e = float(tok["end"])
                raw_e = tok.get("raw_end")
                held = max(0.0, (t_e - float(raw_e)) * 1000.0) if raw_e is not None else 0.0
                letters_diag.append({
                    "letter_idx": l_idx,
                    "char": w_text[l_idx] if l_idx < len(w_text) else "",
                    "taj_class": "normal",
                    "ref_ph": "ٱ(ء)",
                    "pred_ph": str(tok.get("phoneme", "")),
                    "status": "TAJWEED_EQUIV",
                    "start": round(t_s, 3),
                    "end": round(t_e, 3),
                    "held_ms": round(held, 1),
                })
                continue

            s_indices = slots_by_letter[l_idx]
            ref_chunks = [best_slots[s_i].chunk for s_i in s_indices]
            tok_indices = letter_to_toks.get(l_idx, [])
            matched_toks = [tokens[t_i] for t_i in tok_indices]
            taj_class = _classify_letter_slot(w_text, l_idx, ref_chunks)

            if not matched_toks:
                status = "MISSED_PHONEME"
                pred_ph = ""
                start = None
                end = None
                held_ms = 0.0
            else:
                pred_ph = "+".join(str(t.get("phoneme", "")) for t in matched_toks)
                start = min(float(t["start"]) for t in matched_toks)
                end = max(float(t["end"]) for t in matched_toks)
                raw_ends = [float(t["raw_end"]) for t in matched_toks if t.get("raw_end") is not None]
                held_ms = max(0.0, (end - max(raw_ends)) * 1000.0) if raw_ends else 0.0

                row_assim = (
                    trailing_assim_ctx[1]
                    if (trailing_assim_ctx is not None and l_idx == trailing_assim_ctx[0])
                    else None
                )
                costs = [
                    _pair_cost(
                        best_slots[s_i].chunk,
                        str(tokens[pair_by_slot[s_i]].get("phoneme", "")),
                        trailing_assim=row_assim,
                    )
                    for s_i in s_indices if s_i in pair_by_slot
                ]
                max_c = max(costs) if costs else 0.0
                if len([s_i for s_i in s_indices if s_i in pair_by_slot]) < len(s_indices):
                    status = "PARTIAL_MATCH"
                elif max_c <= 0.015:
                    status = "MATCHED_EXACT"
                elif max_c <= 0.06:
                    status = "TAJWEED_EQUIV"
                else:
                    status = "SUBSTITUTED"

            letters_diag.append({
                "letter_idx": l_idx,
                "char": w_text[l_idx] if l_idx < len(w_text) else "",
                "taj_class": taj_class,
                "ref_ph": "+".join(ref_chunks),
                "pred_ph": pred_ph,
                "status": status,
                "start": round(start, 3) if start is not None else None,
                "end": round(end, 3) if end is not None else None,
                "held_ms": round(held_ms, 1),
            })

        out.append({
            "word": w,
            "letters_diag": letters_diag,
            "silent_indices": silent_indices,
            "extra_tokens": extra_tokens,
        })
    return out


def _intro_groups(intro_words: Sequence[Any]) -> List[Tuple[int, List[Any]]]:
    """Splits intro words into coherent clauses (Isti'adha/Takbeer/Tasmee vs Basmala)."""
    groups: List[Tuple[int, List[Any]]] = []
    cur_kind: Optional[str] = None
    cur_sura = 0
    cur_list: List[Any] = []

    for w in intro_words:
        loc = _get_word_loc(w)
        if loc.startswith("0:1:"):
            kind, sura = "istiadha", 0
        elif loc.startswith("0:2:"):
            kind, sura = "takbeer", 0
        elif loc.startswith("0:3:"):
            kind, sura = "tasmee", 0
        else:
            kind, sura = "basmala", 1
        if kind != cur_kind:
            if cur_list:
                groups.append((cur_sura, cur_list))
            cur_kind = kind
            cur_sura = sura
            cur_list = [w]
        else:
            cur_list.append(w)
    if cur_list:
        groups.append((cur_sura, cur_list))
    return groups


def populate_letter_timings(segments: Sequence[Any]) -> None:
    """Phase 5 enrichment: populates ``word.letters`` for every segment and intro block."""
    if not segments:
        return

    # Annotate intros first (Isti'adha / Takbeer / Tasmee / Basmala)
    seen_intros: set[int] = set()
    for seg_idx, seg in enumerate(segments):
        intro = getattr(seg, "intro", None)
        if intro and isinstance(intro, dict) and intro.get("words") and id(intro) not in seen_intros:
            seen_intros.add(id(intro))
            groups = _intro_groups(intro["words"])
            for g_i, (g_sura, g_words) in enumerate(groups):
                nxt_w = _get_word_text(groups[g_i + 1][1][0]) if g_i + 1 < len(groups) else (
                    _get_word_text(seg.words[0]) if getattr(seg, "words", None) else None
                )
                try:
                    _annotate_word_clause(g_words, sura_idx=g_sura, next_clause_word=nxt_w)
                except Exception as exc:
                    logger.warning("Dephonemizer intro failed (sura=%s): %s", g_sura, exc)

    # Annotate chronological recitation segments (and any distinct sub-segments)
    for seg_idx, seg in enumerate(segments):
        sura = int(getattr(seg, "surah_number", 0) or 0)
        nxt_seg_word: Optional[str] = None
        if seg_idx + 1 < len(segments):
            nxt_words = getattr(segments[seg_idx + 1], "words", None)
            if nxt_words:
                nxt_seg_word = _get_word_text(nxt_words[0])

        annotated_word_ids: set[int] = set()
        if getattr(seg, "words", None):
            try:
                _annotate_word_clause(seg.words, sura_idx=sura, next_clause_word=nxt_seg_word)
                annotated_word_ids.update(id(w) for w in seg.words)
            except Exception as exc:
                logger.warning("Dephonemizer failed on segment %s:%s: %s", sura, getattr(seg, "ayah", "?"), exc)

        sub_segments = getattr(seg, "sub_segments", None)
        if sub_segments:
            for sub in sub_segments:
                sub_words = getattr(sub, "words", None)
                if sub_words and any(id(w) not in annotated_word_ids for w in sub_words):
                    try:
                        _annotate_word_clause(sub_words, sura_idx=sura, next_clause_word=nxt_seg_word)
                        annotated_word_ids.update(id(w) for w in sub_words)
                    except Exception as exc:
                        logger.warning("Dephonemizer failed on sub_segment %s:%s: %s", sura, getattr(seg, "ayah", "?"), exc)
