"""Minimal production timing export (10 ms integer-tick arrays).

Python port of ``app/src/services/minimalTiming.ts``. This module is used by
both export paths (``PipelineResult.export_json`` and directory batch export)
to derive minimal timing files from the canonical output dictionary. It never
mutates the canonical artifacts and contains no display text, phonemes, scores,
or metadata.

Format::

    {"surahs": [{"s": 36, "a": [[ayah, startTick, words], ...]}], "intros": [...]}

Word tuple:   ``[w, offsetTick, durationTick, letters?]``
Letter array: flat ``[letterDelta, gapTick, durationTick, ...]`` triples
Intro tuple:  ``[surah, phraseId, startTick, words]``

See ``app/src/data/TIMING_JSON_FORMAT.md`` for the public contract.
"""

from __future__ import annotations

import json
import math
import os
import re
import unicodedata
from collections import Counter
from functools import lru_cache
from typing import Any, Dict, List, Mapping, NoReturn, Optional, Tuple

TICKS_PER_SECOND = 100

# Keep byte-for-byte in sync with STANDALONE_SMALL_LETTERS in
# src/dephonemizer.py and app/src/services/minimalTiming.ts.
STANDALONE_SMALL_LETTERS = frozenset({
    "\u0670",  # ٰ  Superscript Alef (Dagger Alef)
    "\u06E5",  # ۥ  Small Waw
    "\u06E6",  # ۦ  Small Yeh
    "\u06E7",  # ۧ  Small High Yeh
    "\u06E8",  # ۨ  Small High Noon
    "\u0654",  # ٔ  Hamza Above (on tatweel)
})


def is_letter_char(ch: str) -> bool:
    """True for characters that can hold a letter timing (Lo + standalone small letters)."""
    return unicodedata.category(ch) == "Lo" or ch in STANDALONE_SMALL_LETTERS


def letter_offsets(word: str, is_qpc: bool = False) -> List[int]:
    """Return 0-based code-point offsets of each timable letter in ``word``.

    When ``is_qpc=True`` (KFGQPC Madani Mushaf v4 / ``quran-ws/quran-engine``),
    ``أٓ`` (U+0623 + U+0653) emits two consecutive slots pointing to ``أ`` so
    it stays aligned 1-to-1 with ``ٔ + ا`` in ``text_uthmani`` across all 277
    occurrences (99.9974% exact across all 77,425 words).
    """
    out: List[int] = []
    n = len(word)
    for i, ch in enumerate(word):
        if not is_letter_char(ch):
            continue
        # 35:43:9: qpc writes ئ (U+064A + U+0654) for text_uthmani ئ
        if is_qpc and ch == "\u0654" and i > 0 and word[i - 1] == "\u064a":
            continue
        out.append(i)
        # 277 words: qpc combines [ٔ + ا] into أٓ (U+0623 + U+0653)
        if is_qpc and ch == "\u0623" and i + 1 < n and word[i + 1] == "\u0653":
            out.append(i)
        # 17:7:12: qpc omits small waw ۥ in لِيَسُـُٔواْ (vs لِيَسُـۥٓـُٔوا۟)
        if is_qpc and word == "لِيَسُـُٔواْ" and ch == "س":
            out.append(i)
    return out

# Keep byte-for-byte in sync with INTRO_PHRASES in
# app/src/services/minimalTiming.ts. These are the exact Uthmani spellings
# produced by the aligner; tests assert the parity.
INTRO_PHRASES: Dict[int, Tuple[str, ...]] = {
    1: ('أَعُوذُ', 'بِٱللَّهِ', 'مِنَ', 'ٱلشَّيْطَـٰنِ', 'ٱلرَّجِيمِ'),
    2: ('اللَّهُ', 'أَكْبَرُ'),
    3: ('سَمِعَ', 'اللَّهُ', 'لِمَنْ', 'حَمِدَهُ'),
    4: ('بِسْمِ', 'ٱللَّهِ', 'ٱلرَّحْمَـٰنِ', 'ٱلرَّحِيمِ'),
}

_LOCATION_RE = re.compile(r"^([0-9]+):([0-9]+):([0-9]+)$")

# Canonical matcher location prefixes mapped to minimal intro phrase IDs.
_INTRO_LOC_TO_PHRASE: Dict[Tuple[int, int], int] = {
    (0, 1): 1,
    (0, 2): 2,
    (0, 3): 3,
    (1, 1): 4,
}


def _build_unique_intro_words() -> Dict[str, Tuple[int, int]]:
    counts = Counter(word for phrase in INTRO_PHRASES.values() for word in phrase)
    return {
        word: (phrase_id, word_index + 1)
        for phrase_id, phrase in INTRO_PHRASES.items()
        for word_index, word in enumerate(phrase)
        if counts[word] == 1
    }


_UNIQUE_INTRO_WORDS: Dict[str, Tuple[int, int]] = _build_unique_intro_words()


class MinimalTimingError(ValueError):
    """Raised when canonical data cannot be represented without loss."""


def _fail(message: str) -> NoReturn:
    raise MinimalTimingError(message)


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _finite_non_negative(value: Any, label: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        _fail(f"{label}: timing must be a finite non-negative number.")
    number = float(value)
    if not math.isfinite(number) or number < 0.0:
        _fail(f"{label}: timing must be a finite non-negative number.")
    return number


def _ticks(seconds: float) -> int:
    """Matches JavaScript ``Math.round`` for the non-negative timings used here."""
    return int(math.floor(seconds * TICKS_PER_SECOND + 0.5))


@lru_cache(maxsize=2)
def _timing_text_words(path: str) -> Dict[str, Tuple[str, ...]]:
    with open(path, "r", encoding="utf-8") as handle:
        raw = json.load(handle)
    if not isinstance(raw, dict):
        _fail("exact Quran timing text must be a JSON object keyed by surah:ayah.")

    words: Dict[str, Tuple[str, ...]] = {}
    for key, value in raw.items():
        text = value.get("aya_text") if isinstance(value, dict) else None
        if isinstance(text, str) and text.strip():
            words[str(key)] = tuple(text.strip().split())
    return words


def _load_timing_text(path: Optional[str]) -> Dict[str, Tuple[str, ...]]:
    if path is None:
        import config
        path = str(config.DEFAULT_QURAN_PHONEMES_PATH)
    return _timing_text_words(str(path))


def _ordered_surahs(output: Mapping[str, Any]) -> List[Tuple[int, List[Mapping[str, Any]]]]:
    if not isinstance(output, Mapping):
        _fail("canonical output must be an object.")

    blocks = output.get("surahs")
    if not isinstance(blocks, list) or not blocks:
        _fail("Minimal timings export requires at least one surah.")

    grouped: Dict[int, List[Mapping[str, Any]]] = {}
    for block in blocks:
        if not isinstance(block, Mapping):
            _fail("Minimal export encountered an invalid surah entry.")
        surah = block.get("surah")
        if not _is_int(surah) or not 1 <= surah <= 114:
            _fail(f"Surah {surah} is not a number between 1 and 114.")

        ayahs = block.get("ayahs")
        if not isinstance(ayahs, list) or not ayahs:
            _fail(f"Surah {surah} has no ayahs; nothing can be exported for it.")
        grouped.setdefault(surah, []).append(block)

    return [(surah, grouped[surah]) for surah in sorted(grouped)]


def _word_index(
    word: Mapping[str, Any],
    surah: int,
    ayah: int,
    fallback: int,
    label: str,
) -> int:
    location = word.get("location")
    if not isinstance(location, str) or not location.strip():
        return fallback

    match = _LOCATION_RE.fullmatch(location.strip())
    if match is None:
        _fail(f'{label}: location "{location}" must be surah:ayah:word.')
    location_surah, location_ayah, position = (int(part) for part in match.groups())
    if location_surah != surah or location_ayah != ayah:
        _fail(f'{label}: location "{location}" does not belong to surah {surah} ayah {ayah}.')
    if position < 1:
        _fail(f'{label}: location "{location}" has no valid word index.')
    return position


def _encode_letters(
    word: Mapping[str, Any],
    word_start_tick: int,
    word_text: str,
    label: str,
) -> List[int]:
    source = word.get("letters")
    if source is None:
        return []
    if not isinstance(source, (list, tuple)):
        _fail(f"{label}: letters must be an array of [charIndex, start, end] tuples.")
    raw = list(source)
    if not raw:
        return []

    tuples: List[Any] = []
    for entry in raw:
        if not isinstance(entry, (list, tuple)) or len(entry) < 3:
            _fail(f"{label}: letter entry must be [charIndex, start, end].")
        tuples.append(entry)
    # Sort before deriving deltas. A non-integer index is pushed to the front and
    # rejected below instead of raising an incidental TypeError while sorting.
    tuples.sort(key=lambda entry: (0, entry[0]) if _is_int(entry[0]) else (-1, 0))

    offsets = letter_offsets(word_text, is_qpc=False)
    char_to_ord = {ci: oi for oi, ci in enumerate(offsets)}

    by_ord: Dict[int, List[Tuple[int, int]]] = {}
    first_anchor: Optional[Tuple[int, int]] = None
    previous_char = -1
    for index, entry in enumerate(tuples):
        char_index = entry[0]
        if not _is_int(char_index) or char_index < 0 or char_index >= len(word_text):
            _fail(f"{label}: letter charIndex {char_index} is outside the word text.")
        if index > 0 and char_index < previous_char:
            _fail(f"{label}: letters must be ordered by charIndex.")
        letter_index = char_to_ord.get(char_index)
        if letter_index is None:
            _fail(
                f"{label}: letter charIndex {char_index} ({word_text[char_index]!r}) "
                "is not a timable letter offset."
            )

        start = _finite_non_negative(entry[1], f"{label} letter start")
        end = _finite_non_negative(entry[2], f"{label} letter end")
        if end < start:
            _fail(f"{label}: letter end must not be before its start.")

        # Quantization may round a short letter's endpoints to the same tick.
        # Preserve the occurrence with a one-tick duration instead of rejecting it.
        start_tick = _ticks(start)
        end_tick = _ticks(end)
        duration = max(1, end_tick - start_tick)
        if first_anchor is None:
            first_anchor = (start_tick, duration)
        by_ord.setdefault(letter_index, []).append((start_tick, duration))
        previous_char = char_index

    # Fill silent/assimilated letters (e.g. ٱل, silent ا۟/و) so every letter
    # ordinal 0..N-1 has a timestamp without inventing synthetic boundaries:
    # leading silent letters share the first pronounced letter's [start, dur];
    # internal/trailing silent letters share the preceding letter's [start, dur].
    assert first_anchor is not None
    filled: List[Tuple[int, int, int]] = []
    last_anchor: Optional[Tuple[int, int]] = None
    for ord_idx in range(len(offsets)):
        entries = by_ord.get(ord_idx)
        if entries:
            for st_tick, dur in entries:
                filled.append((ord_idx, st_tick, dur))
                last_anchor = (st_tick, dur)
        else:
            st_tick, dur = last_anchor if last_anchor is not None else first_anchor
            filled.append((ord_idx, st_tick, dur))

    out: List[int] = []
    previous_letter = 0
    previous_end = 0
    for idx, (letter_index, start_tick, duration) in enumerate(filled):
        letter_delta = letter_index if idx == 0 else letter_index - previous_letter
        gap = start_tick - word_start_tick if idx == 0 else start_tick - previous_end
        out.extend((letter_delta, gap, duration))
        previous_letter = letter_index
        previous_end = start_tick + duration
    return out


def _encode_word_tuple(
    word: Mapping[str, Any],
    base_start_tick: int,
    expected_text: str,
    position: int,
    label: str,
) -> List[Any]:
    actual_text = word.get("word")
    if actual_text != expected_text:
        _fail(
            f'{label}: word text "{actual_text}" does not match the bundled aligner '
            f'timing text "{expected_text}". Minimal export cannot preserve letter '
            "indices for this word."
        )

    start = _finite_non_negative(word.get("start"), f"{label} start")
    end = _finite_non_negative(word.get("end"), f"{label} end")
    if end <= start:
        _fail(f"{label}: word end must be after its start.")

    start_tick = _ticks(start)
    end_tick = _ticks(end)
    letters = _encode_letters(word, start_tick, expected_text, label)

    encoded: List[Any] = [position, start_tick - base_start_tick, max(1, end_tick - start_tick)]
    if letters:
        encoded.append(letters)
    return encoded


def _encode_ayah(
    surah: int,
    ayah: Mapping[str, Any],
    timing_text: Mapping[str, Tuple[str, ...]],
) -> List[Any]:
    if not isinstance(ayah, Mapping):
        _fail(f"Surah {surah}: cannot export an invalid ayah entry.")
    ayah_number = ayah.get("ayah")
    if not _is_int(ayah_number) or ayah_number < 1:
        _fail(f"Surah {surah}: cannot export an ayah without a valid ayah number.")

    segments = ayah.get("segments")
    if not isinstance(segments, list):
        segments = []
    words: List[Any] = []
    for index, segment in enumerate(segments):
        if not isinstance(segment, Mapping):
            _fail(f"Surah {surah} ayah {ayah_number}: segment #{index + 1} is invalid.")
        segment_words = segment.get("words")
        if "words" in segment and not isinstance(segment_words, list):
            _fail(f"Surah {surah} ayah {ayah_number}: segment #{index + 1} has invalid words.")
        if isinstance(segment_words, list):
            words.extend(segment_words)

    if not words:
        _fail(f"Surah {surah} ayah {ayah_number}: cannot export an ayah without words.")

    text_words = timing_text.get(f"{surah}:{ayah_number}")
    if not text_words:
        _fail(f"No exact timing text is bundled for {surah}:{ayah_number}.")

    start_tick = _ticks(_finite_non_negative(
        ayah.get("start"), f"Surah {surah} ayah {ayah_number} start"
    ))

    encoded: List[Any] = []
    for index, word in enumerate(words):
        if not isinstance(word, Mapping):
            _fail(f"Surah {surah} ayah {ayah_number}: word #{index + 1} is invalid.")
        position = _word_index(
            word,
            surah,
            ayah_number,
            index + 1,
            f"Surah {surah} ayah {ayah_number} word #{index + 1}",
        )
        if position > len(text_words):
            _fail(
                f"Surah {surah} ayah {ayah_number}: word index {position} is outside "
                "the exact timing text."
            )
        encoded.append(_encode_word_tuple(
            word,
            start_tick,
            text_words[position - 1],
            position,
            f"Surah {surah} ayah {ayah_number} word {position}",
        ))

    return [ayah_number, start_tick, encoded]


def _intro_sort_start(word: Mapping[str, Any]) -> float:
    start = word.get("start")
    if isinstance(start, bool) or not isinstance(start, (int, float)):
        return 0.0
    value = float(start)
    return value if math.isfinite(value) else 0.0


def _match_intro_phrase(
    words: List[Mapping[str, Any]],
    start: int,
) -> Optional[Tuple[int, int]]:
    for phrase_id in (1, 2, 3, 4):
        phrase = INTRO_PHRASES[phrase_id]
        if start + len(phrase) > len(words):
            continue
        if all(words[start + offset].get("word") == phrase[offset] for offset in range(len(phrase))):
            return phrase_id, len(phrase)
    return None


def _intro_word_ref(word: Mapping[str, Any]) -> Optional[Tuple[int, int]]:
    location = word.get("location")
    text = word.get("word")
    if isinstance(location, str):
        match = _LOCATION_RE.fullmatch(location.strip())
        if match:
            loc_s, loc_a, loc_w = int(match.group(1)), int(match.group(2)), int(match.group(3))
            phrase_id = _INTRO_LOC_TO_PHRASE.get((loc_s, loc_a))
            if phrase_id is not None:
                phrase = INTRO_PHRASES[phrase_id]
                if 1 <= loc_w <= len(phrase) and text == phrase[loc_w - 1]:
                    return phrase_id, loc_w
                return None

    if isinstance(text, str):
        return _UNIQUE_INTRO_WORDS.get(text)
    return None


def _encode_single_intro(surah: int, intro: Mapping[str, Any]) -> List[List[Any]]:
    if not isinstance(intro, Mapping):
        _fail(f"Surah {surah} intro: an intro exists but is invalid.")

    raw_words = intro.get("words")
    if not isinstance(raw_words, list) or not raw_words:
        _fail(
            f"Surah {surah} intro: an intro exists but has no word timings. "
            "Minimal export cannot preserve it."
        )
    for index, word in enumerate(raw_words):
        if not isinstance(word, Mapping):
            _fail(f"Surah {surah} intro: word #{index + 1} is invalid.")

    # Intro words are chronological. Sorting a copy keeps the export stable even
    # if an editor left the array slightly out of order.
    words = sorted(raw_words, key=_intro_sort_start)

    runs: List[List[Any]] = []
    index = 0
    while index < len(words):
        match = _match_intro_phrase(words, index)
        if match is not None:
            phrase_id, length = match
            phrase = INTRO_PHRASES[phrase_id]
            run_words = words[index:index + length]
            positions = list(range(1, length + 1))
            index += length
        else:
            ref = _intro_word_ref(words[index])
            if ref is None:
                _fail(
                    f'Surah {surah} intro: "{words[index].get("word")}" is not one of '
                    "the four supported intro phrases."
                )
            phrase_id, prev_pos = ref
            phrase = INTRO_PHRASES[phrase_id]
            run_words = [words[index]]
            positions = [prev_pos]
            index += 1
            while index < len(words):
                # Do not fold a full phrase into a preceding partial/repeated run.
                if _match_intro_phrase(words, index) is not None:
                    break
                next_ref = _intro_word_ref(words[index])
                if next_ref is None or next_ref[0] != phrase_id or next_ref[1] <= prev_pos:
                    break
                run_words.append(words[index])
                positions.append(next_ref[1])
                prev_pos = next_ref[1]
                index += 1

        start_tick = _ticks(_finite_non_negative(
            run_words[0].get("start"), f"Surah {surah} intro start"
        ))

        encoded: List[Any] = [
            _encode_word_tuple(
                word,
                start_tick,
                phrase[pos - 1],
                pos,
                f"Surah {surah} intro phrase {phrase_id} word {pos}",
            )
            for word, pos in zip(run_words, positions)
        ]
        runs.append([surah, phrase_id, start_tick, encoded])
    return runs


def _encode_intro_runs(block: Mapping[str, Any]) -> List[List[Any]]:
    surah = block["surah"]
    raw_intros = block.get("intros")
    if raw_intros is not None:
        if not isinstance(raw_intros, list) or not raw_intros:
            _fail(f"Surah {surah} intros: an intros entry exists but is invalid.")
        entries: List[Any] = raw_intros
    else:
        intro = block.get("intro")
        if intro is None:
            return []
        if isinstance(intro, list):
            if not intro:
                _fail(f"Surah {surah} intro: an intro exists but is invalid.")
            entries = intro
        else:
            entries = [intro]

    runs: List[List[Any]] = []
    for entry in entries:
        runs.extend(_encode_single_intro(surah, entry))
    return runs


def encode_minimal_timings(
    output: Mapping[str, Any],
    quran_phonemes_path: Optional[str] = None,
) -> Dict[str, Any]:
    """Encodes canonical output into the minimal production timing document.

    Args:
        output: Canonical dictionary returned by ``PipelineResult.to_output_dict``.
        quran_phonemes_path: Optional exact-text source. Defaults to
            ``config.DEFAULT_QURAN_PHONEMES_PATH``.

    Raises:
        MinimalTimingError: If any occurrence cannot be represented exactly.
    """
    grouped_blocks = _ordered_surahs(output)
    timing_text = _load_timing_text(quran_phonemes_path)

    intros: List[List[Any]] = []
    surahs: List[Dict[str, Any]] = []
    for surah, group in grouped_blocks:
        encoded_ayahs: List[List[Any]] = []
        for block in group:
            intros.extend(_encode_intro_runs(block))
            encoded_ayahs.extend(_encode_ayah(surah, ayah, timing_text) for ayah in block["ayahs"])
        surahs.append({
            "s": surah,
            "a": encoded_ayahs,
        })

    document: Dict[str, Any] = {"surahs": surahs}
    if intros:
        document["intros"] = intros
    return document


def write_minimal_timings(
    output: Mapping[str, Any],
    path: str,
    quran_phonemes_path: Optional[str] = None,
) -> None:
    """Encodes canonical output and writes the compact minimal timing file.

    If encoding fails, any older file at ``path`` is removed so it cannot be
    mistaken for a successful export of the current canonical data.
    """
    try:
        minimal = encode_minimal_timings(output, quran_phonemes_path)
    except Exception:
        if os.path.isfile(path):
            os.remove(path)
        raise

    with open(path, "w", encoding="utf-8") as handle:
        json.dump(minimal, handle, ensure_ascii=False, separators=(",", ":"))
