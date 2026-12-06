"""Round-trip and contract tests for the Python minimal timing exporter."""

from __future__ import annotations

import copy
import json
import re
import tempfile
import unittest
from pathlib import Path
from typing import Any, Dict, List, Tuple
from unittest.mock import patch

from src import AudioPipeline

from src.minimal_timing import (
    INTRO_PHRASES,
    TICKS_PER_SECOND,
    MinimalTimingError,
    encode_minimal_timings,
)
from src.models import PipelineResult, QuranSegment, QuranWord, RecoverySummary

ROOT = Path(__file__).resolve().parents[1]
BENCHMARK_ROOT = ROOT / "benchmark" / "model_bench"
TIMING_TEXT_PATH = ROOT / "data" / "ordered_quran_phonemes.json"
TIMING_TOLERANCE_SECONDS = 0.011
FORBIDDEN_MARKERS = ('"word"', '"text"', '"unit"', '"base"', '"v"')
ARABIC_RE = re.compile(r"[\u0600-\u06FF]")


def _load_timing_words() -> Dict[str, List[str]]:
    with open(TIMING_TEXT_PATH, "r", encoding="utf-8") as handle:
        raw = json.load(handle)
    return {
        key: value["aya_text"].strip().split()
        for key, value in raw.items()
        if isinstance(value, dict) and isinstance(value.get("aya_text"), str) and value["aya_text"].strip()
    }


TIMING_WORDS = _load_timing_words()


def _fixtures() -> List[Path]:
    return sorted(
        path / "output.json"
        for path in BENCHMARK_ROOT.iterdir()
        if path.is_dir() and (path / "output.json").exists()
    )


def _canonical_words(block: Dict[str, Any]) -> List[Dict[str, Any]]:
    return [
        word
        for ayah in block.get("ayahs", [])
        for segment in ayah.get("segments", [])
        for word in segment.get("words", [])
    ]


def _minimal_words(block: Dict[str, Any]) -> List[List[Any]]:
    return [word for ayah in block.get("a", []) for word in ayah[2]]


def _count_letters(words: List[Dict[str, Any]]) -> int:
    return sum(len(word.get("letters") or []) for word in words)


def _count_minimal_letters(words: List[List[Any]]) -> int:
    return sum(len(word[3]) // 3 for word in words if len(word) == 4)


def _decode_word(
    raw: Any,
    base_start_tick: int,
    text_words: List[str],
    surah: int,
    ayah: int,
    label: str,
) -> Dict[str, Any]:
    if not isinstance(raw, list) or len(raw) not in (3, 4):
        raise AssertionError(f"{label}: word must be [w, offsetTick, durationTick, letters?].")
    position, offset, duration = raw[0], raw[1], raw[2]
    if not isinstance(position, int) or isinstance(position, bool) or not 1 <= position <= len(text_words):
        raise AssertionError(f"{label}: w is outside the exact text.")
    if not isinstance(offset, int) or isinstance(offset, bool):
        raise AssertionError(f"{label}: offset must be an integer.")
    if not isinstance(duration, int) or isinstance(duration, bool) or duration <= 0:
        raise AssertionError(f"{label}: duration must be a positive integer.")
    start_tick = base_start_tick + offset
    if start_tick < 0:
        raise AssertionError(f"{label}: word starts before the clip.")

    letters: List[List[float]] = []
    if len(raw) == 4:
        flat = raw[3]
        if not isinstance(flat, list) or not flat or len(flat) % 3 != 0:
            raise AssertionError(f"{label}: letters must be non-empty flat triples.")
        previous_char = 0
        previous_end = 0
        word_text = text_words[position - 1]
        for index in range(0, len(flat), 3):
            char_delta, gap, letter_duration = flat[index], flat[index + 1], flat[index + 2]
            if not isinstance(char_delta, int) or isinstance(char_delta, bool):
                raise AssertionError(f"{label}: char delta must be an integer.")
            if index > 0 and char_delta < 0:
                raise AssertionError(f"{label}: later char delta must not be negative.")
            if not isinstance(gap, int) or isinstance(gap, bool):
                raise AssertionError(f"{label}: letter gap must be an integer.")
            if not isinstance(letter_duration, int) or isinstance(letter_duration, bool) or letter_duration <= 0:
                raise AssertionError(f"{label}: letter duration must be positive.")
            char_index = char_delta if index == 0 else previous_char + char_delta
            if not 0 <= char_index < len(word_text):
                raise AssertionError(f"{label}: letter char index is outside the word text.")
            letter_start = start_tick + gap if index == 0 else previous_end + gap
            if letter_start < 0:
                raise AssertionError(f"{label}: letter starts before the clip.")
            letter_end = letter_start + letter_duration
            letters.append([
                char_index,
                letter_start / TICKS_PER_SECOND,
                letter_end / TICKS_PER_SECOND,
            ])
            previous_char = char_index
            previous_end = letter_end

    return {
        "w": position,
        "word": text_words[position - 1],
        "location": f"{surah}:{ayah}:{position}",
        "start": start_tick / TICKS_PER_SECOND,
        "end": (start_tick + duration) / TICKS_PER_SECOND,
        "letters": letters,
    }


def _decode_document(document: Dict[str, Any]) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    if not isinstance(document, dict) or set(document) - {"surahs", "intros"}:
        raise AssertionError("minimal document has an unexpected root shape.")
    raw_surahs = document.get("surahs")
    if not isinstance(raw_surahs, list) or not raw_surahs:
        raise AssertionError("minimal document has no surah blocks.")

    surahs: List[Dict[str, Any]] = []
    seen: set[int] = set()
    for raw_block in raw_surahs:
        if not isinstance(raw_block, dict) or set(raw_block) != {"s", "a"}:
            raise AssertionError("minimal surah block must contain exactly s and a.")
        surah = raw_block["s"]
        if not isinstance(surah, int) or isinstance(surah, bool) or not 1 <= surah <= 114:
            raise AssertionError("minimal surah number is invalid.")
        if surah in seen:
            raise AssertionError("minimal document contains a duplicate surah.")
        seen.add(surah)
        raw_ayahs = raw_block["a"]
        if not isinstance(raw_ayahs, list) or not raw_ayahs:
            raise AssertionError("minimal surah has no ayahs.")

        ayahs: List[Dict[str, Any]] = []
        for raw_ayah in raw_ayahs:
            if not isinstance(raw_ayah, list) or len(raw_ayah) != 3:
                raise AssertionError("minimal ayah must be [ayah, startTick, words].")
            ayah_number, start_tick, raw_words = raw_ayah
            if not isinstance(ayah_number, int) or isinstance(ayah_number, bool) or ayah_number < 1:
                raise AssertionError("minimal ayah number is invalid.")
            if not isinstance(start_tick, int) or isinstance(start_tick, bool) or start_tick < 0:
                raise AssertionError("minimal ayah start is invalid.")
            if not isinstance(raw_words, list) or not raw_words:
                raise AssertionError("minimal ayah has no words.")
            text_words = TIMING_WORDS.get(f"{surah}:{ayah_number}")
            if not text_words:
                raise AssertionError("minimal ayah has no exact timing text.")
            words = [
                _decode_word(
                    raw,
                    start_tick,
                    text_words,
                    surah,
                    ayah_number,
                    f"Surah {surah} ayah {ayah_number} word #{index + 1}",
                )
                for index, raw in enumerate(raw_words)
            ]
            ayahs.append({"ayah": ayah_number, "start": start_tick / TICKS_PER_SECOND, "words": words})
        surahs.append({"surah": surah, "ayahs": ayahs})

    intros: List[Dict[str, Any]] = []
    raw_intros = document.get("intros")
    if raw_intros is not None:
        if not isinstance(raw_intros, list):
            raise AssertionError("minimal intros must be an array.")
        for raw_intro in raw_intros:
            if not isinstance(raw_intro, list) or len(raw_intro) != 4:
                raise AssertionError("minimal intro must be [s, phraseId, startTick, words].")
            surah, phrase_id, start_tick, raw_words = raw_intro
            if surah not in seen:
                raise AssertionError("minimal intro references a missing surah.")
            phrase = INTRO_PHRASES.get(phrase_id)
            if phrase is None:
                raise AssertionError("minimal intro phrase id is invalid.")
            if not isinstance(start_tick, int) or isinstance(start_tick, bool) or start_tick < 0:
                raise AssertionError("minimal intro start is invalid.")
            if not isinstance(raw_words, list) or len(raw_words) != len(phrase):
                raise AssertionError("minimal intro word count is invalid.")
            words = [
                _decode_word(
                    raw,
                    start_tick,
                    list(phrase),
                    surah,
                    0,
                    f"Surah {surah} intro phrase {phrase_id} word {index + 1}",
                )
                for index, raw in enumerate(raw_words)
            ]
            if any(word["w"] != index + 1 for index, word in enumerate(words)):
                raise AssertionError("minimal intro word indices are not in phrase order.")
            intros.append({
                "surah": surah,
                "phrase_id": phrase_id,
                "start": start_tick / TICKS_PER_SECOND,
                "words": words,
            })

    return surahs, intros


def _assert_timing_close(actual: float, expected: float, label: str) -> None:
    if abs(actual - expected) > TIMING_TOLERANCE_SECONDS + 1e-9:
        raise AssertionError(f"{label}: {actual} != {expected}")


def _assert_word_round_trip(
    decoded: Dict[str, Any],
    original: Dict[str, Any],
    label: str,
    check_location: bool,
) -> None:
    if decoded["word"] != original["word"]:
        raise AssertionError(f"{label}: text")
    if check_location and decoded["location"] != original.get("location"):
        raise AssertionError(f"{label}: location")
    _assert_timing_close(decoded["start"], original["start"], f"{label}: start")
    _assert_timing_close(decoded["end"], original["end"], f"{label}: end")

    original_letters = original.get("letters") or []
    decoded_letters = decoded["letters"]
    if len(decoded_letters) != len(original_letters):
        raise AssertionError(f"{label}: letter count")
    for index, (decoded_letter, original_letter) in enumerate(zip(decoded_letters, original_letters)):
        if decoded_letter[0] != original_letter[0]:
            raise AssertionError(f"{label}: letter {index + 1} char index")
        _assert_timing_close(decoded_letter[1], original_letter[1], f"{label}: letter {index + 1} start")
        _assert_timing_close(decoded_letter[2], original_letter[2], f"{label}: letter {index + 1} end")


def _assert_surah_round_trip(
    decoded: Dict[str, Any],
    original: Dict[str, Any],
    intro_words: List[Dict[str, Any]],
) -> None:
    label = f"Surah {original['surah']}"
    if decoded["surah"] != original["surah"]:
        raise AssertionError(f"{label}: surah number")

    original_intro = (original.get("intro") or {}).get("words") or []
    if len(intro_words) != len(original_intro):
        raise AssertionError(f"{label}: intro word count")
    for index, (decoded_word, original_word) in enumerate(zip(intro_words, original_intro)):
        _assert_word_round_trip(decoded_word, original_word, f"{label}: intro word {index + 1}", False)

    if len(decoded["ayahs"]) != len(original["ayahs"]):
        raise AssertionError(f"{label}: ayah occurrence count")
    for ayah_index, (decoded_ayah, original_ayah) in enumerate(zip(decoded["ayahs"], original["ayahs"])):
        if decoded_ayah["ayah"] != original_ayah["ayah"]:
            raise AssertionError(f"{label}: ayah occurrence {ayah_index + 1} number")
        original_words = [
            word
            for segment in original_ayah.get("segments", [])
            for word in segment.get("words", [])
        ]
        decoded_words = decoded_ayah["words"]
        if len(decoded_words) != len(original_words):
            raise AssertionError(f"{label}: ayah {original_ayah['ayah']} word count")
        for word_index, (decoded_word, original_word) in enumerate(zip(decoded_words, original_words)):
            _assert_word_round_trip(
                decoded_word,
                original_word,
                f"{label}: ayah {original_ayah['ayah']} word {word_index + 1}",
                True,
            )


def _split_takes(words: List[Dict[str, Any]]) -> List[List[Dict[str, Any]]]:
    takes: List[List[Dict[str, Any]]] = []
    current: List[Dict[str, Any]] = []
    previous_position = 0
    for word in words:
        if current and word["w"] <= previous_position:
            takes.append(current)
            current = []
        current.append(word)
        previous_position = word["w"]
    if current:
        takes.append(current)
    return takes


class MinimalTimingExporterTests(unittest.TestCase):
    def test_benchmark_fixtures_round_trip_every_occurrence(self) -> None:
        fixtures = _fixtures()
        self.assertGreaterEqual(len(fixtures), 10)

        for fixture in fixtures:
            with self.subTest(fixture=fixture.parent.name):
                with open(fixture, "r", encoding="utf-8") as handle:
                    canonical = json.load(handle)

                document = encode_minimal_timings(canonical)
                text = json.dumps(document, ensure_ascii=False, separators=(",", ":"))
                self.assertFalse(ARABIC_RE.search(text))
                for marker in FORBIDDEN_MARKERS:
                    self.assertNotIn(marker, text)
                self.assertEqual(set(document), {"surahs", "intros"} if document.get("intros") else {"surahs"})

                decoded_surahs, decoded_intros = _decode_document(document)
                original_surahs = canonical["surahs"]
                self.assertEqual([block["s"] for block in document["surahs"]], [block["surah"] for block in original_surahs])
                for decoded, original in zip(decoded_surahs, original_surahs):
                    intro_words = [
                        word
                        for intro in decoded_intros
                        if intro["surah"] == original["surah"]
                        for word in intro["words"]
                    ]
                    _assert_surah_round_trip(decoded, original, intro_words)

                    original_words = _canonical_words(original)
                    minimal_words = _minimal_words(next(
                        block for block in document["surahs"] if block["s"] == original["surah"]
                    ))
                    self.assertEqual(len(minimal_words), len(original_words))
                    self.assertEqual(_count_minimal_letters(minimal_words), _count_letters(original_words))

                    original_intro_words = (original.get("intro") or {}).get("words") or []
                    minimal_intro_words = [
                        word
                        for intro in document.get("intros", [])
                        if intro[0] == original["surah"]
                        for word in intro[3]
                    ]
                    self.assertEqual(len(minimal_intro_words), len(original_intro_words))
                    self.assertEqual(_count_minimal_letters(minimal_intro_words), _count_letters(original_intro_words))

    def test_format_constants_match_typescript_contract(self) -> None:
        source = (ROOT / "app/src/services/minimalTiming.ts").read_text(encoding="utf-8")
        tick_match = re.search(r"export const MINIMAL_TICKS_PER_SECOND = (\d+);", source)
        self.assertIsNotNone(tick_match)
        self.assertEqual(int(tick_match.group(1)), TICKS_PER_SECOND)

        block = source.split(
            "export const INTRO_PHRASES: Record<IntroPhraseId, readonly string[]> = {",
            1,
        )[1].split("};", 1)[0]
        ts_phrases: Dict[int, Tuple[str, ...]] = {}
        for line in block.splitlines():
            match = re.match(r"\s*(\d+): \[(.*)\],", line)
            if match:
                ts_phrases[int(match.group(1))] = tuple(re.findall(r"'([^']*)'", match.group(2)))
        self.assertEqual(ts_phrases, INTRO_PHRASES)

        guide = (ROOT / "app/src/data/TIMING_JSON_FORMAT.md").read_text(encoding="utf-8")
        self.assertIn("100 ticks = 1 second", guide)

        # The app hydrates letter indices from timingText.json; the Python
        # exporter validates them against ordered_quran_phonemes.json. Both
        # files must contain the same exact Uthmani text.
        with open(TIMING_TEXT_PATH, "r", encoding="utf-8") as handle:
            source = json.load(handle)
        source_text = {
            key: value["aya_text"].strip()
            for key, value in source.items()
            if isinstance(value, dict) and isinstance(value.get("aya_text"), str)
        }
        with open(ROOT / "app/src/data/timingText.json", "r", encoding="utf-8") as handle:
            app_text = json.load(handle)
        self.assertEqual(app_text, source_text)

    def test_all_intro_ids_and_repeated_phrases_are_preserved(self) -> None:
        with open(BENCHMARK_ROOT / "036" / "output.json", "r", encoding="utf-8") as handle:
            canonical = json.load(handle)

        phrase_ids = (1, 2, 3, 4, 2)
        words: List[Dict[str, Any]] = []
        time = 0.0
        for phrase_id in phrase_ids:
            for index, text in enumerate(INTRO_PHRASES[phrase_id]):
                words.append({
                    "word": text,
                    "location": f"36:0:{index + 1}",
                    "start": time,
                    "end": time + 0.19,
                })
                time += 0.2
        canonical["surahs"][0]["intro"] = {"start": 0.0, "end": time, "words": words}

        document = encode_minimal_timings(canonical)
        self.assertEqual([intro[1] for intro in document["intros"]], list(phrase_ids))
        self.assertEqual([intro[0] for intro in document["intros"]], [36] * len(phrase_ids))
        _, decoded_intros = _decode_document(document)
        self.assertEqual(
            [word["word"] for intro in decoded_intros for word in intro["words"]],
            [word["word"] for word in words],
        )

    def test_repeated_takes_keep_every_word_occurrence(self) -> None:
        with open(BENCHMARK_ROOT / "036" / "output.json", "r", encoding="utf-8") as handle:
            canonical = json.load(handle)

        ayah = canonical["surahs"][0]["ayahs"][1]
        source_segment = ayah["segments"][0]
        first_take = copy.deepcopy(source_segment["words"][:2])
        second_take = copy.deepcopy(first_take)
        for word in second_take:
            word["start"] += 5.0
            word["end"] += 5.0
            if word.get("letters"):
                word["letters"] = [
                    [letter[0], letter[1] + 5.0, letter[2] + 5.0]
                    for letter in word["letters"]
                ]
        ayah["segments"] = [
            {**source_segment, "segment": 1, "words": first_take},
            {**source_segment, "segment": 2, "is_repetition": True, "words": second_take},
        ]

        document = encode_minimal_timings(canonical)
        decoded_surahs, _ = _decode_document(document)
        decoded_ayah = next(
            ayah for ayah in decoded_surahs[0]["ayahs"]
            if ayah["ayah"] == canonical["surahs"][0]["ayahs"][1]["ayah"]
        )
        takes = _split_takes(decoded_ayah["words"])
        self.assertEqual(len(takes), 2)
        self.assertEqual([word["word"] for word in takes[0]], [word["word"] for word in first_take])
        self.assertEqual([word["word"] for word in takes[1]], [word["word"] for word in second_take])

    def test_sub_tick_word_and_letter_keep_one_tick(self) -> None:
        with open(BENCHMARK_ROOT / "036" / "output.json", "r", encoding="utf-8") as handle:
            canonical = json.load(handle)

        source_ayah = canonical["surahs"][0]["ayahs"][0]
        source_word = copy.deepcopy(source_ayah["segments"][0]["words"][0])
        source_word.update({
            "start": 1.00001,
            "end": 1.00002,
            "letters": [[0, 1.00001, 1.00002]],
        })
        source_ayah["start"] = 1.0
        source_ayah["segments"] = [{**source_ayah["segments"][0], "words": [source_word]}]

        document = encode_minimal_timings(canonical)
        tuple_ = document["surahs"][0]["a"][0][2][0]
        self.assertEqual(tuple_[2], 1)
        self.assertEqual(tuple_[3], [0, 0, 1])

        decoded_surahs, _ = _decode_document(document)
        restored = decoded_surahs[0]["ayahs"][0]["words"][0]
        self.assertEqual(restored["start"], 1.0)
        self.assertEqual(restored["end"], 1.01)

    def test_rejects_unrepresentable_data(self) -> None:
        with open(BENCHMARK_ROOT / "036" / "output.json", "r", encoding="utf-8") as handle:
            canonical = json.load(handle)

        def assert_rejected(mutator: Any, pattern: str) -> None:
            broken = copy.deepcopy(canonical)
            mutator(broken)
            with self.assertRaisesRegex(MinimalTimingError, pattern):
                encode_minimal_timings(broken)

        assert_rejected(
            lambda value: value["surahs"][0]["ayahs"][0]["segments"][0]["words"][0].update({"word": "wrong"}),
            "does not match the bundled aligner timing text",
        )
        assert_rejected(
            lambda value: value["surahs"].append(copy.deepcopy(value["surahs"][0])),
            "Duplicate surah block 36",
        )
        assert_rejected(lambda value: value.update({"surahs": []}), "at least one surah")
        assert_rejected(
            lambda value: value["surahs"][0]["ayahs"][0]["segments"][0]["words"][0].update({"location": "36:2:1"}),
            "does not belong to surah 36 ayah 1",
        )
        assert_rejected(
            lambda value: value["surahs"][0]["ayahs"][0]["segments"][0].update({"words": []}),
            "cannot export an ayah without words",
        )
        assert_rejected(
            lambda value: value["surahs"][0]["ayahs"][0]["segments"].append({
                "segment": 2,
                "words": None,
            }),
            "has invalid words",
        )
        assert_rejected(
            lambda value: value["surahs"][0].update({"intro": {"words": []}}),
            "intro exists but has no word timings",
        )
        assert_rejected(
            lambda value: value["surahs"][0].update({"intro": {}}),
            "intro exists but has no word timings",
        )
        assert_rejected(
            lambda value: value["surahs"][0].update({"intro": {"words": [{"word": "wrong", "start": 0, "end": 1}]}}),
            "not one of the four supported intro phrases",
        )
        assert_rejected(
            lambda value: value["surahs"][0]["ayahs"][0]["segments"][0]["words"][0].update({
                "letters": [[999, 0, 0.1]],
            }),
            "outside the word text",
        )
        assert_rejected(
            lambda value: value["surahs"][0]["ayahs"][0]["segments"][0]["words"][0].update({"end": 0}),
            "word end must be after its start",
        )
        assert_rejected(
            lambda value: value["surahs"][0]["ayahs"][0].update({"start": -1}),
            "finite non-negative",
        )

    def test_export_json_adds_minimal_without_changing_canonical_output(self) -> None:
        first_word_text = TIMING_WORDS["36:1"][0]
        segment = QuranSegment(
            segment_number=1,
            ayah=1,
            surah_number=36,
            start_time=5.73,
            end_time=9.9,
            matched_ref="36:1",
            words=[QuranWord(
                word=first_word_text,
                location="36:1:1",
                start=5.73,
                end=9.9,
                letters=[[0, 5.73, 6.305], [1, 6.305, 9.9]],
            )],
        )

        def make_result(word_text: str) -> PipelineResult:
            segment.words[0].word = word_text
            return PipelineResult(
                audio_duration_seconds=10.0,
                raw_phonemes=[],
                recovered_phonemes=[],
                recovery_events=[],
                recovery_summary=RecoverySummary(0.0, 0, 0, 0, 0),
                ctc_aligned_phonemes=[],
                segments=[segment],
            )

        with tempfile.TemporaryDirectory() as output_dir:
            result = make_result(first_word_text)
            paths = result.export_json(output_dir)
            canonical = result.to_output_dict()
            expected_canonical = json.dumps(canonical, ensure_ascii=False, indent=2)
            expected_minimal = json.dumps(
                encode_minimal_timings(canonical),
                ensure_ascii=False,
                separators=(",", ":"),
            )

            self.assertEqual(
                set(paths),
                {"raw_transcription.json", "recovered_speech.json", "ctc_aligned_phonemes.json", "output.json", "output_min.json"},
            )
            self.assertEqual(
                (Path(output_dir) / "output.json").read_text(encoding="utf-8"),
                expected_canonical,
            )
            self.assertEqual(
                (Path(output_dir) / "output_min.json").read_text(encoding="utf-8"),
                expected_minimal,
            )
            self.assertNotRegex((Path(output_dir) / "output_min.json").read_text(encoding="utf-8"), ARABIC_RE)

        with tempfile.TemporaryDirectory() as output_dir:
            make_result(first_word_text).export_json(output_dir)
            self.assertTrue((Path(output_dir) / "output_min.json").exists())

            broken = make_result("wrong")
            expected_canonical = json.dumps(broken.to_output_dict(), ensure_ascii=False, indent=2)
            with self.assertRaises(MinimalTimingError):
                broken.export_json(output_dir)

            self.assertEqual(
                (Path(output_dir) / "output.json").read_text(encoding="utf-8"),
                expected_canonical,
            )
            self.assertFalse((Path(output_dir) / "output_min.json").exists())

    def test_batch_directory_writes_minimal_companions(self) -> None:
        def canonical_doc(ayah: int) -> Dict[str, Any]:
            word_text = TIMING_WORDS[f"112:{ayah}"][0]
            return {
                "total_surahs": 1,
                "surahs": [{
                    "surah": 112,
                    "ayahs": [{
                        "ayah": ayah,
                        "start": 0.0,
                        "end": 1.0,
                        "segments": [{
                            "segment": 1,
                            "start": 0.0,
                            "end": 1.0,
                            "words": [{
                                "word": word_text,
                                "location": f"112:{ayah}:1",
                                "start": 0.0,
                                "end": 1.0,
                            }],
                        }],
                    }],
                }],
            }

        class FakeBatchResult:
            profiling = None

            def __init__(self, output: Dict[str, Any]) -> None:
                self._output = output

            def to_output_dict(self) -> Dict[str, Any]:
                return copy.deepcopy(self._output)

        documents = [canonical_doc(1), canonical_doc(2)]
        with tempfile.TemporaryDirectory() as tmp:
            input_dir = Path(tmp) / "input"
            output_dir = Path(tmp) / "output"
            input_dir.mkdir()
            (input_dir / "001.mp3").write_bytes(b"")
            (input_dir / "002.mp3").write_bytes(b"")

            pipeline = AudioPipeline()
            queue = iter(documents)
            pipeline.process_pcm = lambda **_: FakeBatchResult(next(queue))

            with patch("src.AudioDecoder.load_audio_file", return_value=None):
                summary = pipeline.process_directory(
                    str(input_dir),
                    str(output_dir),
                    live_profile=False,
                    json_progress=False,
                )

            self.assertEqual(summary["total_files"], 2)
            self.assertEqual(summary["succeeded"], ["001.mp3", "002.mp3"])
            self.assertEqual(summary["failed"], [])

            for stem, document in (("001", documents[0]), ("002", documents[1])):
                canonical_path = output_dir / f"{stem}.json"
                minimal_path = output_dir / f"{stem}_min.json"
                self.assertEqual(
                    canonical_path.read_text(encoding="utf-8"),
                    json.dumps(document, ensure_ascii=False, indent=2),
                )
                self.assertEqual(
                    minimal_path.read_text(encoding="utf-8"),
                    json.dumps(
                        encode_minimal_timings(document),
                        ensure_ascii=False,
                        separators=(",", ":"),
                    ),
                )
                self.assertNotRegex(minimal_path.read_text(encoding="utf-8"), ARABIC_RE)

            merged_doc = json.loads((output_dir / "all_surahs.json").read_text(encoding="utf-8"))
            self.assertEqual(
                (output_dir / "all_surahs_min.json").read_text(encoding="utf-8"),
                json.dumps(
                    encode_minimal_timings(merged_doc),
                    ensure_ascii=False,
                    separators=(",", ":"),
                ),
            )


if __name__ == "__main__":
    unittest.main()
