# Quran Recitation Timing JSON — Format Guide

Minimal timing format produced by **Quran Recite2Text** for playback synchronization and word/letter highlighting. It contains timings only: no Arabic text, phonemes, scores, segment labels, audio paths, or metadata.

- **Unit:** integer ticks of **10 ms** (`100 ticks = 1 second`). Fixed by this spec (no `unit` field).
- **Types:** all stored numbers are integers; divide ticks by `100` to obtain seconds.
- **Versionless contract:** no schema version field.

---

## 1. Document, Surah & Ayah Shape

```json
{
  "surahs": [
    {
      "s": 36,
      "a": [
        [1, 573, [[1, 0, 417, [0, 0, 58, 1, 0, 359]]]]
      ]
    }
  ],
  "intros": [
    [1, 4, 0, [[1, 0, 45], [2, 45, 62]]]
  ]
}
```

- `surahs` *(required, non-empty)*: one block `{ "s": <1..114>, "a": [...] }` per surah, without duplicate `s` values. Single-surah exports have 1 block; combined exports have 1 or more.
- `intros` *(optional)*: omitted completely when empty; placed after `surahs`.
- **Ayah entry** `[ayahNumber, ayahStartTick, words]`:
  - `ayahNumber`: 1-based ayah number (`>= 1`).
  - `ayahStartTick`: non-negative integer anchor for word offsets.
  - `words`: ordered word tuples (`length >= 1`).
- **Repetitions:** duplicate `ayahNumber` entries in `a` and duplicate `w` entries in `words` represent separate chronological occurrences (repeated ayahs or retakes). **Never deduplicate them.**

---

## 2. Word & Letter Tuples

### Word tuple: `[w, offsetTick, durationTick, letters?]`

| Index | Field | Meaning |
|---|---|---|
| `0` | `w` | 1-based canonical word index in the ayah text (not array position) |
| `1` | `offsetTick` | integer offset relative to `ayahStartTick` (signed; `wordStartTick >= 0`) |
| `2` | `durationTick` | positive integer duration (`>= 1`) |
| `3` | `letters` | optional flat array of letter triples; omitted if word has no letter timings |

```text
wordStartTick = ayahStartTick + offsetTick
wordEndTick   = wordStartTick + durationTick
```

### Letter array: `[charDelta, gapTick, durationTick, ...]`

Flat sequence of triples (one triple per timed letter), ordered by UTF-16 `charIndex`:

| Triple offset | Field | Meaning |
|---|---|---|
| `0` | `charDelta` | first triple: absolute UTF-16 `charIndex`; later triples: delta from previous `charIndex` (`>= 0`) |
| `1` | `gapTick` | first triple: offset from `wordStartTick`; later triples: gap from previous letter end (`signed`) |
| `2` | `durationTick` | positive integer duration (`>= 1`) |

```text
charIndex       = first ? charDelta : previousChar + charDelta
letterStartTick = first ? wordStartTick + gapTick : previousLetterEndTick + gapTick
letterEndTick   = letterStartTick + durationTick
```

- `charIndex` is a **UTF-16 code-unit offset** into the exact word string (JavaScript `str.slice()` indexing), not a code-point or grapheme count.
- `gapTick` is **signed**. Negative values mean the letter begins before the previous letter ends (overlapping boundaries). Always add `gapTick`; never clamp to `0`. Do not assume `letterStartTick` is monotonically non-decreasing.

---

## 3. Intros

Each intro phrase run is `[surah, phraseId, startTick, words]`:

- `surah`: integer `1..114`; must correspond to an existing block in `surahs`.
- `phraseId`: `1..4` from the fixed table below.
- `startTick`: non-negative integer anchor for the intro's `words`.
- `words`: word tuples using the same encoding, with `w` indexed `1..phraseWordCount`.

| `phraseId` | Phrase | Words | Exact Uthmani tokens |
|---|---|---|---|
| `1` | Isti'adha | 5 | `أَعُوذُ` `بِٱللَّهِ` `مِنَ` `ٱلشَّيْطَـٰنِ` `ٱلرَّجِيمِ` |
| `2` | Takbeer | 2 | `اللَّهُ` `أَكْبَرُ` |
| `3` | Tasmee' | 4 | `سَمِعَ` `اللَّهُ` `لِمَنْ` `حَمِدَهُ` |
| `4` | Basmalah | 4 | `بِسْمِ` `ٱللَّهِ` `ٱلرَّحْمَـٰنِ` `ٱلرَّحِيمِ` |

A surah may have multiple intro tuples (e.g., Isti'adha + Basmalah, or repeated phrases). To assemble a single intro timeline per surah, decode all matching intro tuples, concatenate their words, and sort stably by word start time.

---

## 4. Word Text Hydration (Required for Letter Highlights)

Word text is omitted from the JSON. Because letter `charIndex` offsets index into the **exact Uthmani text used by the aligner**, you must hydrate from the matching canonical source before highlighting letters:

- Repo Python dataset: `data/ordered_quran_phonemes.json` (`data["surah:ayah"].aya_text`)
- App bundle: `app/src/data/timingText.json` (`timingText["surah:ayah"]`)

```js
const textWords = ayaText.trim().split(/\s+/);
const wordText = textWords[w - 1];
```

Do **not** substitute another Mushaf spelling (such as display text in `public/quran/*.json` `c`) unless verified UTF-16 code-unit identical; differing diacritics/code points will shift letter highlights. For ayah/word sync without letter highlights, text hydration is optional.

---

## 5. Reference Decoder (JavaScript)

```js
const TICKS_PER_SECOND = 100;

const INTRO_PHRASES = {
  1: ['أَعُوذُ', 'بِٱللَّهِ', 'مِنَ', 'ٱلشَّيْطَـٰنِ', 'ٱلرَّجِيمِ'],
  2: ['اللَّهُ', 'أَكْبَرُ'],
  3: ['سَمِعَ', 'اللَّهُ', 'لِمَنْ', 'حَمِدَهُ'],
  4: ['بِسْمِ', 'ٱللَّهِ', 'ٱلرَّحْمَـٰنِ', 'ٱلرَّحِيمِ'],
};

function decodeWord(raw, baseStartTick, textWords) {
  const [w, offsetTick, durationTick, flatLetters] = raw;
  const text = textWords?.[w - 1];
  if (!text) throw new Error(`Missing word text for w=${w}`);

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

function decodeDocument(doc, textWordsByAyah) {
  const surahs = doc.surahs.map((block) => ({
    s: block.s,
    ayahs: block.a.map(([ayah, startTick, rawWords]) => {
      const textWords = textWordsByAyah[`${block.s}:${ayah}`];
      return {
        ayah,
        start: startTick / TICKS_PER_SECOND,
        words: rawWords.map((raw) => decodeWord(raw, startTick, textWords)),
      };
    }),
  }));

  const intros = (doc.intros ?? []).map(([surah, phraseId, startTick, rawWords]) => ({
    surah,
    phraseId,
    start: startTick / TICKS_PER_SECOND,
    words: rawWords.map((raw) => decodeWord(raw, startTick, INTRO_PHRASES[phraseId])),
  }));

  return { surahs, intros };
}
```

---

## 6. Worked Example

```json
{"surahs":[{"s":36,"a":[[1,573,[[1,0,417,[0,0,58,1,0,359]]]]]}]}
```

- Ayah `36:1` starts at `573` = **5.73 s**.
- Word `1`: starts at `573 + 0` = **5.73 s**, duration `417` -> ends at **9.90 s**.
- Letter 1: `charIndex = 0`, `gap = 0` -> **5.73 s**, duration `58` -> ends at **6.31 s**.
- Letter 2: `charIndex = 0 + 1 = 1`, `gap = 0` from `6.31 s` -> **6.31 s**, duration `359` -> ends at **9.90 s**.

---

## 7. Quantization, Repetitions & Validation

- **10 ms quantization:** Each endpoint rounds to the nearest 10 ms tick (max 5 ms shift per endpoint; ~11 ms tolerance when comparing against 1 ms source timings). Zero-tick rounded durations are clamped to `1` tick (`10 ms`).
- **Repeated-take reconstruction:** Because retakes are emitted in chronological order, split an ayah into segments whenever a word's `w` is `<= previousW`; any take after the first is a repetition. (Breath pauses that do not reset `w` are not represented.)
- **Strict validation:** Reject (never silently repair) if:
  - root is not an object, `surahs` is missing/empty, or `intros` exists and is not an array;
  - any surah `s` is outside `1..114`, duplicated, or has empty `a`;
  - any ayah tuple is not `[int>=1, int>=0, nonEmptyWords]`;
  - any word tuple is not length 3 or 4, `w` is out of range for the hydrated text, `offsetTick` produces `wordStartTick < 0`, or `durationTick <= 0`;
  - `letters`, when present, is empty or has length not divisible by 3, has negative later `charDelta`, `letterStartTick < 0`, out-of-bounds UTF-16 `charIndex`, or `durationTick <= 0`;
  - an intro has `phraseId` outside `1..4`, missing target `surah` in `surahs`, negative `startTick`, empty `words`, or `w` outside `1..phraseWordCount`.

---

## 8. Export Packaging

- **Single-surah & combined JSON exports:** Use the root schema above; the app automatically saves `TIMING_JSON_FORMAT.md` beside Minimal JSON exports (not attached to Normal canonical exports).
- **Dataset ZIP (`Minimal` format):** Contains `TIMING_JSON_FORMAT.md`, `projects.json`, and `reciters/<reciter>/json/NNN.json` (each 1-block minimal JSON).
- **Dataset ZIP (`Normal` format):** Contains `projects.json` and canonical `reciters/<reciter>/json/NNN.json` files without `TIMING_JSON_FORMAT.md`.
