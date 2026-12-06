# Quran Recitation Timing JSON — Format Guide

This guide explains how to parse the minimal timing JSON produced by **Quran Recite2Text**.
The JSON is designed for playback synchronization and word/letter highlighting. It is not a
full dataset document: it contains no Arabic text, phonemes, scores, provenance, segment
labels, audio paths, or statistics.

- Unit: **integer ticks of 10 ms**. `100 ticks = 1 second`.
- The unit is fixed by this format. There is no `unit` field.
- Every number is an integer except when you convert ticks to seconds.
- The timing JSON is versionless by design. The shape below is the stable contract.

---

## 1. Root shape

```json
{
  "surahs": [
    { "s": 36, "a": [ [ayah, startTick, words], ... ] }
  ],
  "intros": [
    [surah, phraseId, startTick, words]
  ]
}
```

- `surahs` is required and non-empty.
- `intros` is optional. It is omitted entirely when there are no intro phrases.
- Intros are placed **after** all surah blocks.
- A file contains one surah (single download) or several surahs (combined download).
- In the dataset ZIP, each surah file has the same root shape with one block in `surahs`.

### Surah block

```json
{ "s": 36, "a": [ ... ] }
```

- `s`: surah number, integer from `1` to `114`.
- `a`: chronological ayah occurrences. Each surah block appears once.
- `a` is required and non-empty.

### Ayah occurrence

```json
[ayahNumber, ayahStartTick, words]
```

- `ayahNumber`: 1-based ayah number.
- `ayahStartTick`: integer tick used as the anchor for word offsets.
- `words`: ordered word occurrences in this ayah occurrence.

**Important:** duplicate `ayahNumber` values are valid. They are separate chronological
occurrences of the same ayah (for example, a repeated ayah). Never deduplicate them. The same
applies to repeated words inside an ayah.

---

## 2. Word tuple

```json
[w, offsetTick, durationTick, letters?]
```

| Index | Name | Meaning |
|---|---|---|
| 0 | `w` | 1-based canonical word index inside the exact Uthmani ayah text |
| 1 | `offsetTick` | word start relative to `ayahStartTick` |
| 2 | `durationTick` | positive word duration in ticks |
| 3 | `letters` | optional flat letter array |

Reconstruct:

```text
wordStartTick = ayahStartTick + offsetTick
wordEndTick   = wordStartTick + durationTick
wordStartSec  = wordStartTick / 100
wordEndSec    = wordEndTick / 100
```

- `w` is **not** the array position. It is the canonical word number in the ayah text.
- A repeated word or repeated take keeps the same `w` again in a later tuple.
- `offsetTick` is normally non-negative, but it may be negative in edited data. The absolute
  word start must not be before `0`.
- `durationTick` is always positive.
- The fourth element is omitted when the word has no timed letters. Do not synthesize letters.

---

## 3. Letter timing array

```json
[charDelta, gapTick, durationTick, charDelta, gapTick, durationTick, ...]
```

The array is a flat sequence of **triples**. It is not a list of nested arrays.

| Position | Name | Meaning |
|---|---|---|
| first triple, index 0 | `charDelta` | absolute UTF-16 character index in the word |
| later triples | `charDelta` | delta from the previous letter's character index |
| first triple, index 1 | `gapTick` | gap from the word start |
| later triples | `gapTick` | gap from the previous letter's end |
| index 2 | `durationTick` | positive letter duration |

Reconstruct:

```text
charIndex = first ? charDelta : previousChar + charDelta

letterStartTick = first ? wordStartTick + gapTick : previousLetterEndTick + gapTick
letterEndTick   = letterStartTick + durationTick
```

- `charIndex` is a **UTF-16 code-unit offset** into the exact word string, the same indexing
  JavaScript uses for `slice()`. It is not a Unicode code-point offset and not a grapheme index.
- `charDelta` is zero for a repeated index and positive for a later character. Later deltas
  must not be negative.
- `gapTick` is signed. A negative gap means the letter starts before the previous letter ends
  (overlap). Consumers must add the gap, not clamp it.
- `letterStartTick` must not be negative. `durationTick` must be positive.
- Letters are ordered by `charIndex`, not necessarily by time. They may overlap in time.

---

## 4. Intros

Each intro phrase run is one root-level array:

```json
[surah, phraseId, startTick, words]
```

- `surah`: integer `1..114`. The surah block must exist in `surahs`.
- `phraseId`: one of the four phrase IDs below.
- `startTick`: anchor for the intro word offsets.
- `words`: word tuples in phrase order. Intro words use the same word/letter format.

| ID | Phrase | Word count | Exact Uthmani phrase (reference text) |
|---|---|---|---|
| `1` | Isti'adha | 5 | `أَعُوذُ بِٱللَّهِ مِنَ ٱلشَّيْطَـٰنِ ٱلرَّجِيمِ` |
| `2` | Takbeer | 2 | `اللَّهُ أَكْبَرُ` |
| `3` | Tasmee' | 4 | `سَمِعَ اللَّهُ لِمَنْ حَمِدَهُ` |
| `4` | Basmalah | 4 | `بِسْمِ ٱللَّهِ ٱلرَّحْمَـٰنِ ٱلرَّحِيمِ` |

- Intro `w` values are `1..phraseWordCount`, in phrase order. They are not ayah words.
- A surah may have several intro arrays. They are separate phrase runs.
- A phrase may be repeated; each repetition is another intro array.
- To rebuild one intro for display, decode all intro arrays for that surah, sort their words by
  start time (stable for equal starts), and concatenate them.
- The Arabic phrase table above is reference text for the guide. It is **not** stored in the
  timing JSON; the JSON stores only the phrase ID.

---

## 5. Word text is intentionally omitted

The JSON does not contain Arabic words. Letter `charIndex` values refer to the **exact Uthmani
text used by the aligner**, so you must hydrate word text before applying letter highlights.

For this project, the authoritative source is:

```text
data/ordered_quran_phonemes.json
  [ "surah:ayah" ] -> { "aya_text": "..." }
```

For each `surah:ayah`, read `aya_text`, trim it, and split on whitespace. The resulting array is
the `w` lookup table:

```text
textWords = aya_text.trim().split(/\s+/)
wordText  = textWords[w - 1]
```

Do **not** substitute a different Quran edition, a display-only text, or the app's
`public/quran/*.json` `c` field unless it is byte-for-byte identical to the aligner text.
Different Uthmani spellings have different combining marks and code-unit offsets, which would
put letter highlights on the wrong characters.

If you only need word/ayah synchronization, you can parse timings without the text. You cannot
place letter highlights reliably without the exact text.

The app performs this hydration automatically when a minimal JSON is imported.

---

## 6. Reference decoder (JavaScript)

This decoder is intentionally small and strict. It assumes the input has already been checked
against the rules above.

```js
const TICKS_PER_SECOND = 100;

function decodeWord(raw, baseStartTick, textWords) {
  const [w, offsetTick, durationTick, flatLetters] = raw;
  const text = textWords[w - 1];
  if (!text) throw new Error(`No word text for w=${w}`);

  const wordStartTick = baseStartTick + offsetTick;
  const wordEndTick = wordStartTick + durationTick;
  const letters = [];

  if (flatLetters) {
    let previousChar = 0;
    let previousEndTick = 0;

    for (let i = 0; i < flatLetters.length; i += 3) {
      const charDelta = flatLetters[i];
      const gapTick = flatLetters[i + 1];
      const letterDuration = flatLetters[i + 2];

      const charIndex = i === 0 ? charDelta : previousChar + charDelta;
      const letterStartTick = i === 0
        ? wordStartTick + gapTick
        : previousEndTick + gapTick;
      const letterEndTick = letterStartTick + letterDuration;

      letters.push({
        charIndex,
        start: letterStartTick / TICKS_PER_SECOND,
        end: letterEndTick / TICKS_PER_SECOND,
      });

      previousChar = charIndex;
      previousEndTick = letterEndTick;
    }
  }

  return {
    w,
    text,
    start: wordStartTick / TICKS_PER_SECOND,
    end: wordEndTick / TICKS_PER_SECOND,
    letters,
  };
}

function resolveAyahWords(surah, ayah) {
  // Replace this with your exact Uthmani text lookup.
  // textWordsByAyah[`${surah}:${ayah}`] must be the trimmed split of aya_text.
  return textWordsByAyah[`${surah}:${ayah}`];
}

function decodeDocument(document) {
  const result = { surahs: [], intros: [] };

  for (const block of document.surahs) {
    const surah = { s: block.s, ayahs: [] };
    for (const [ayah, startTick, rawWords] of block.a) {
      const textWords = resolveAyahWords(block.s, ayah);
      const words = rawWords.map(raw => decodeWord(raw, startTick, textWords));
      surah.ayahs.push({ ayah, start: startTick / TICKS_PER_SECOND, words });
    }
    result.surahs.push(surah);
  }

  for (const [surah, phraseId, startTick, rawWords] of document.intros ?? []) {
    const textWords = INTRO_PHRASES[phraseId];
    const words = rawWords.map(raw => decodeWord(raw, startTick, textWords));
    result.intros.push({ surah, phraseId, start: startTick / TICKS_PER_SECOND, words });
  }

  return result;
}
```

`textWordsByAyah` is your exact-text lookup from section 5. `INTRO_PHRASES` is the phrase table
from section 4.

---

## 7. Worked example

A real single-word fragment:

```json
{"surahs":[{"s":36,"a":[[1,573,[[1,0,417,[0,0,58,1,0,359]]]]]}]}
```

- Ayah 1 starts at tick `573` = **5.73 s**.
- Word 1 starts at `573 + 0` = **5.73 s**, duration `417` ticks = **4.17 s**, so it ends at
  **9.90 s**.
- Letter 1: `charDelta=0` -> character index `0`; gap `0` -> starts at **5.73 s**;
  duration `58` -> **0.58 s**, ends at **6.31 s**.
- Letter 2: `charDelta=1` -> character index `1`; gap `0` from the previous letter end
  -> starts at **6.31 s**; duration `359` -> **3.59 s**, ends at **9.90 s**.

---

## 8. Quantization and timing tolerance

Timings are quantized to 10 ms ticks. Each endpoint can move by up to 5 ms when encoded.
A very short word or letter whose endpoints round to the same tick is preserved with a
one-tick duration rather than being dropped.

When comparing a parsed file to richer source data, expect small differences. A tolerance of
about 11 ms is appropriate for endpoint comparisons. Do not reject data merely because a
10 ms-quantized value differs from a 1 ms source value.

---

## 9. Repetitions and segment labels

The minimal format does not store `segments`, `is_repetition`, `matched_ref`, or review flags.
It preserves the actual occurrences instead:

- A repeated ayah is another ayah tuple with the same `ayahNumber`.
- A repeated word/take is another word tuple with the same `w`.
- A repeated intro phrase is another intro array with the same `phraseId`.

The app reconstructs repeated takes for display when a word's `w` is **less than or equal to**
the previous word's `w`; that starts a new segment and later segments are marked as repetitions.
This recovers all repeated takes in the benchmark data without adding bytes to the JSON.

If you need exact breath-group boundaries that do not reset `w`, they are not part of this
minimal contract. Word and letter timings remain correct either way.

---

## 10. ZIP layout

A dataset ZIP contains:

```text
TIMING_JSON_FORMAT.md
projects.json
reciters/<Reciter_Name>/json/001.json
reciters/<Reciter_Name>/json/002.json
...
```

- Each `NNN.json` is a minimal document for one surah.
- `projects.json` is the manifest consumed by the app and Hugging Face tooling.
- This guide is included at the ZIP root.
- Audio files, when included, live under the reciter folder and are not referenced by the
  timing JSON.

Single-surah and combined downloads use the same root document shape and do not include a ZIP
wrapper. Use the app's **Download .md** button to save this guide next to them.

---

## 11. Validation checklist

A strict parser should reject:

- a non-object root, missing/empty `surahs`, or a non-array `intros`;
- a surah block without integer `s` in `1..114`, or a duplicate surah block;
- an ayah tuple that is not exactly `[ayah, startTick, words]`;
- an ayah number below `1`, an empty word list, or a negative/non-integer start tick;
- a word tuple that is not length 3 or 4, a `w` outside the exact text, a non-integer offset,
  or a non-positive duration;
- a letter array whose length is not a multiple of 3, a negative later `charDelta`, a
  `charIndex` outside the word text, or a non-positive letter duration;
- an intro phrase ID outside `1..4`, an intro for a missing surah, or an intro word list whose
  length or `w` order does not match the phrase;
- a word location that claims to belong to a different surah/ayah.

Reject invalid data instead of guessing. Silent repair hides broken highlights.

---

## 12. Quick reference

```text
100 ticks = 1 second

Surah block:   { "s": <1..114>, "a": [ ayah, ... ] }
Ayah:          [ ayahNumber, startTick, [ word, ... ] ]
Word:          [ w, offsetTick, durationTick, letters? ]
Letters:       [ charDelta, gapTick, durationTick, ... ]  (flat triples)
Intro:         [ surah, phraseId, startTick, [ word, ... ] ]

wordStart = ayahStart + offset
letterStart = first ? wordStart + gap : previousLetterEnd + gap
charIndex = first ? charDelta : previousChar + charDelta
```

No text, no phonemes, no scores, no segment labels, no metadata, no per-file unit field.
