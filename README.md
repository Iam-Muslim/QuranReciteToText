<div align="right" dir="rtl">

<sub>ربنا تقبل منا انك انت السميع العليم &bull; الحمد لله رب العالمين &bull; بفضل الله وبرحمته</sub>

</div>

<p align="center">
<img width="2400" height="720" alt="banner" src="https://github.com/user-attachments/assets/fb31bb34-8c2d-47fc-9087-e67a2c5e9f17" />
</p>

<div align="center">

[![Web Editor](https://img.shields.io/badge/Web%20App-quranrecite.pages.dev-10b981?style=flat-square)](https://quranrecite.pages.dev)
[![Desktop Releases](https://img.shields.io/badge/Desktop%20App-.exe%20%7C%20Linux-0f172a?style=flat-square&logo=github)](https://github.com/Iam-Muslim/QuranReciteToText/releases/latest)
[![Engine](https://img.shields.io/badge/ONNX-Zipformer%20INT8%20(CPU)-005CED?style=flat-square)](https://huggingface.co/Quran-Lab/zipformer_p-arabic-v3)



<p>
  <a href="#aligner-studio-web--desktop">App</a> &bull;
  <a href="#core-capabilities">Features</a> &bull;
  <a href="#building-the-app">Build App</a> &bull;
  <a href="#cli--python-api">CLI &amp; Python</a> &bull;
  <a href="#output-schema">Output Schema</a> &bull;
  <a href="#license-لوجه-الله-تعالى">License</a>
</p>

<p>
  <a href="https://github.com/Iam-Muslim/QuranReciteToText/releases/latest/download/QuranRecite2Text.Windows.exe">
    <img src=".github/assets/download-windows.svg" alt="Download for Windows" width="232" height="48" />
  </a>
  &nbsp;&nbsp;
  <a href="https://github.com/Iam-Muslim/QuranReciteToText/releases/latest/download/QuranRecite2Text.Linux.AppImage">
    <img src=".github/assets/download-linux.svg" alt="Download for Linux" width="232" height="48" />
  </a>
  &nbsp;&nbsp;
  <a href="https://quranrecite.pages.dev">
    <img src=".github/assets/open-web.svg" alt="Open on Web" width="232" height="48" />
  </a>
</p>

<br />

<p>
  <img src=".github/assets/showcase-cover.png" alt="Quran Recite2Text — Desktop & Android Showcase: Align Audio, Revise & Edit Timings, and Sync to Hugging Face" width="900" />
</p>

</div>

---

Fast, offline Quran Karim forced alignment on **CPU** powered by **Zipformer INT8 ONNX** (`zipformer_p_arabic_v3.int8.onnx`) and **Silero VAD**. Aligns any recitation audio or video down to **word-level and letter/phoneme-level timestamps**—built for **word-by-word Mushaf highlighting** and **making reciter training datasets**.

## Aligner Studio (Web & Desktop)

You do not need to use the CLI or edit JSON by hand:

- **Web App (Desktop & Mobile)**: [**quranrecite.pages.dev**](https://quranrecite.pages.dev)
  Mobile-friendly aligner editor in the browser. Load audio and timing JSON, inspect every word and letter on the waveform, fix flagged boundaries, export datasets, and **sync directly with Hugging Face**.
- **Desktop App (`.exe` / Linux)**: [**Latest Release**](https://github.com/Iam-Muslim/QuranReciteToText/releases/latest)
  Instant-download the Tauri desktop build — [**Windows (`.exe`)**](https://github.com/Iam-Muslim/QuranReciteToText/releases/latest/download/QuranRecite2Text.Windows.exe) &bull; [**Linux (`.AppImage`)**](https://github.com/Iam-Muslim/QuranReciteToText/releases/latest/download/QuranRecite2Text.Linux.AppImage) &bull; [**Linux (`.deb`)**](https://github.com/Iam-Muslim/QuranReciteToText/releases/latest/download/QuranRecite2Text.Linux.deb) — to run the local CPU alignment engine directly from the UI with live progress.

### Studio Features

- **Waveform & Mushaf Editor**: Interactive `wavesurfer.js` timeline synced with the Mushaf. Nudge word boundaries (`[` / `]` for ±10 ms, `Shift+[` / `Shift+]` for ±50 ms), split, merge, edit, or delete words with Undo/Redo.
- **Confidence Auditor**: Automatically flags low-confidence words, gaps, and overlaps (`Tab` to jump to the next issue).
- **Direct Hugging Face Integration**: Fetch existing reciter datasets from Hugging Face or upload aligned surah JSONs and audio directly from the UI (`@huggingface/hub`, defaults to `TheGreatQuran/Quran-recite2text` or any custom dataset repo).
- **Dataset Export**: Export single-surah JSON (`001.json`), merged project JSON, or full dataset `.zip` bundles.

---

## Core Capabilities

- **Up to Letter-Level Timing for Every Word**: Produces start/end timestamps and peak frames for every word and each underlying Arabic letter/phoneme (`phonemes` array), ready for real-time word-by-word highlighting or training speech and Tajweed models.
- **Fast on CPU, Works Offline**: Runs on standard CPUs via `onnxruntime` and Numba JIT—no GPU and no PyTorch. The speech model (`zipformer_p_arabic_v3.int8.onnx`, ~73 MB) is downloaded once, on first use; after that, alignment needs no internet. `silero_vad_half.onnx` and `tokens.txt` are included in `data/onnx/`.
- **Automatic Surah & Ayah Detection**: Identifies recited verses from audio alone using Myers bit-parallel matching and DTW alignment.
- **Handles Real Recitations**: Tracks pauses (*Waqf*), restarts (*Ibtida'*), repetitions (*Takrar*), Isti'adha, Basmalah, and prayer Takbeers without breaking timeline sync.
- **Tajweed-Aware VAD**: Silero VAD paired with a Madd periodicity guard prevents premature cuts on held vowels (*Madd*) and stop closures (*Qalqalah*).
- **Cross-Qiraat Support**: Maps verse numbers, splits, and merges across Hafs, Warsh, Qalun, Al-Duri, Al-Susi, Al-Bazzi, Qunbul, Shu'bah, Hisham, and Ibn Wardan (`data/mappings/`).



## CLI & Python API

### Setup

Requires **Python 3.11+** and `ffmpeg` on `PATH` (for compressed audio/video formats).

```bash
git clone https://github.com/Iam-Muslim/QuranReciteToText.git
cd QuranReciteToText
pip install -r requirements.txt
```

The first run downloads the speech model (~73 MB) into `data/onnx/`. No Hugging Face account or approval is needed. The file is checked after the download, an interrupted download continues where it stopped, and a model already downloaded by the desktop app is reused.

To install the model by hand (for example, on a computer without internet), download [`zipformer_p_arabic_v3.int8.onnx`](https://github.com/Recite-Quran/Natlu/releases/download/models-latest/zipformer_p_arabic_v3.int8.onnx) and place it in `data/onnx/`. To keep it in another folder, set the `QRT_MODEL_DIR` environment variable to that folder.

### CLI

```bash
# Single audio/video file -> ./output/output.json
python run.py --audio recitation.mp3

# Batch directory (recursive, mirrors folder structure; writes canonical + minimal JSON)
python run.py --dir ./recitations --fast

# Specify Qiraat tradition (default: hafs)
python run.py --audio warsh_recitation.mp3 --qiraat warsh --fast

# Stream JSON progress events for scripts/UIs
python run.py --audio recitation.mp3 --fast --progress

# Interactive prompt (drag & drop file or folder)
python run.py
```

| Flag | Description |
| :--- | :--- |
| `--audio <path>` | Input audio/video file (`.mp3`, `.wav`, `.m4a`, `.flac`, `.ogg`, `.opus`, `.mp4`, `.webm`, `.mkv`, etc.). |
| `--dir <folder>` | Recursive batch mode. Outputs `<stem>.json` + `<stem>_min.json` per file and `all_surahs.json` + `all_surahs_min.json` per folder. |
| `--fast` | Auto-scales parallel segment workers and ONNX threads for your CPU cores. |
| `--workers <n>` | Override parallel segment worker count. |
| `--threads <n>` | Override ONNX intra-op thread count. |
| `--qiraat <name>` | Recitation tradition (`hafs`, `warsh`, `qaloon`, `duri`, `susi`, `bazzi`, `qunbul`, `shubah`, `hisham`, `ibn_wardan`, etc.). |
| `--progress` | Emit newline-delimited JSON progress events to `stdout`. |

### Python API

```python
from src import AudioPipeline

pipeline = AudioPipeline()
pipeline.initialize()

result = pipeline.process_audio_file(
    audio_file_path="recitation.mp3",
    output_dir="./output",
    qiraat="hafs",
)

for segment in result.segments:
    print(f"Surah {segment.surah_number}, Ayah {segment.ayah} [{segment.start_time:.2f}s -> {segment.end_time:.2f}s]")
    for word in segment.words:
        print(f"  {word.word} [{word.start:.3f}s -> {word.end:.3f}s] ({word.location})")
        for ph in (word.phonemes or []):
            print(f"    {ph['phoneme']} [{ph['start']:.3f}s -> {ph['end']:.3f}s]")
```

Batch directory processing:

```python
summary = pipeline.process_directory(
    input_dir="./recitations",
    output_dir="./output",
    live_profile=True,
    qiraat="hafs",
)
```

---

## Output Schema

Single-file runs export `output.json`, `output_min.json`, `raw_transcription.json`, and `ctc_aligned_phonemes.json` to `./output/` (configurable in [`config.py`](config.py)). `output_min.json` is the compact production timing file described in [`app/src/data/TIMING_JSON_FORMAT.md`](app/src/data/TIMING_JSON_FORMAT.md); `output.json` remains the canonical, fully detailed artifact. Minimal export validates every word against the bundled Hafs aligner text (`data/ordered_quran_phonemes.json`) and rejects a mismatch instead of emitting incorrect letter indices. Batch runs export the same pair per audio (`<stem>.json`, `<stem>_min.json`) plus `<folder>/all_surahs.json` and `all_surahs_min.json`; the canonical files are unchanged by minimal encoding.

<details>
<summary>Sample <code>output.json</code> (word + letter/phoneme timings)</summary>

```json
{
  "total_surahs": 1,
  "surahs": [
    {
      "surah": 78,
      "intro": {
        "start": 0.905,
        "end": 5.785,
        "transcribed_text": "بِسمِ للَااهِ ررَحمَاانِ ررَحِۦۦۦۦم",
        "words": [
          {
            "word": "بِسْمِ",
            "location": "1:1:1",
            "ref": "بِسمِ",
            "start": 0.905,
            "end": 1.745,
            "score": 1.0,
            "phonemes": [
              { "phoneme": "بِ", "start": 0.905, "end": 1.105, "peak_timestamp": 0.945, "peak_frame": 30 },
              { "phoneme": "س", "start": 1.105, "end": 1.305, "peak_timestamp": 1.145, "peak_frame": 35 },
              { "phoneme": "مِ", "start": 1.305, "end": 1.745, "peak_timestamp": 1.305, "peak_frame": 39 }
            ]
          }
        ]
      },
      "ayahs": [ ... ]
    }
  ]
}
```

</details>

---

## License (لوجه الله تعالى)

### **مَا أَسْأَلُكُمْ عَلَيْهِ مِنْ أَجْرٍ ۖ إِنْ أَجْرِيَ إِلَّا عَلَىٰ رَبِّ الْعَالَمِينَ**

> **THIS PACKAGE AND SOURCE CODE ARE DEDICATED FOR THE SAKE OF ALLAH ALONE.**

Before viewing, using, distributing, or modifying any part of this repository, you explicitly agree to the following covenants:

1. **100% Free to End Users**: You may use, study, and redistribute this software or its logic **only** in applications and services that are completely free of charge to all end users forever.
2. **No Commercialization or Profit**: You are **strictly forbidden** from selling this software, placing it behind paywalls, subscriptions, or in-app purchases, charging download fees, monetizing it with ads, or extracting any financial revenue from this codebase, models, or outputs.
3. **Pass-Through**: These terms are immutable and apply to every fork, derivative work, and redistributed component.

---

**Alhamdulillah — guidance and success are from Allah alone.**

- [Qiraat Mapping](https://github.com/Iam-Muslim/ReciteQuran/pull/5)   
- Projects using this pipeline: [QuranCaption](https://github.com/zonetecde/QuranCaption) &bull; [Qalun-Timing](https://github.com/Jawad18750/qalun-timing)
- Acoustic Model: [zipformer_p-arabic-v3](https://huggingface.co/Quran-Lab/zipformer_p-arabic-v3) (`zipformer_p_arabic_v3.int8.onnx`) at [Quranlab.ai](https://quranlab.ai), under the Quran-Lab No-Profit License. This project downloads its copy from [this release page](https://github.com/Recite-Quran/Natlu/releases/tag/models-latest), so no Hugging Face account is needed.

- Editor App is built with mostly reference to codes of  [QuranCaption](https://github.com/zonetecde/QuranCaption) which is coded by Brother Rayane <3
