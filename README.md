<div align="right" dir="rtl">

<sub>ربنا تقبل منا انك انت السميع العليم &bull; الحمد لله رب العالمين &bull; بفضل الله وبرحمته</sub>

</div>

<p align="center">
  <img src="assets/banner.svg" alt="QuranReciteToText" width="100%" />
</p>

<div align="center">

[![Web Editor](https://img.shields.io/badge/Web%20App-quranrecite.pages.dev-10b981?style=flat-square)](https://quranrecite.pages.dev)
[![Releases](https://img.shields.io/badge/Desktop%20App-GitHub%20Releases-0f172a?style=flat-square&logo=github)](https://github.com/Iam-Muslim/QuranReciteToText/releases)
[![Python](https://img.shields.io/badge/Python-3.11+-3776AB?style=flat-square&logo=python&logoColor=white)](https://python.org)
[![Runtime](https://img.shields.io/badge/ONNX-Zipformer2%20INT8-005CED?style=flat-square)](https://onnxruntime.ai)

<p>
  <a href="#studio-app-web--desktop">Studio App</a> &bull;
  <a href="#what-it-produces">What It Produces</a> &bull;
  <a href="#building-the-app">Build App</a> &bull;
  <a href="#cli--python-pipeline">CLI &amp; Python</a> &bull;
  <a href="#output-schema">Output Schema</a> &bull;
  <a href="#benchmarks">Benchmarks</a> &bull;
  <a href="#license-لوجه-الله-تعالى">License</a>
</p>

</div>

---

Offline Quranic recitation transcription and forced alignment powered by **Zipformer2 INT8 ONNX** (`zipformer_p_arabic_v3.int8.onnx`) and **Silero VAD**, paired with a visual **Aligner Editor** for verifying, editing, and publishing word- and letter-level datasets.

## Studio App (Web & Desktop)

Instead of editing raw JSON or running everything from the terminal, use the **Quran Recite2Text Studio**:

- **Web Editor (Desktop & Mobile)**: [**quranrecite.pages.dev**](https://quranrecite.pages.dev)
  Inspect and verify aligned recitations directly in your browser on desktop or mobile. Import audio + timing JSON, review flagged boundaries, nudge timestamps on the waveform, and export clean datasets.
- **Desktop App (`.exe` / Linux)**: [**GitHub Releases**](https://github.com/Iam-Muslim/QuranReciteToText/releases)
  Download the Tauri desktop release (`QuranRecite2Text.Windows` / `QuranRecite2Text.Linux`) to run the local alignment engine directly from the GUI with real-time progress—no terminal commands required.

### App Capabilities

- **Waveform & Mushaf Editor**: Interactive `wavesurfer.js` timeline synced to the Mushaf view. Play/pause, zoom, nudge word boundaries (`[` / `]` for ±10 ms, `Shift+[` / `Shift+]` for ±50 ms), split, merge, edit, or delete words with full Undo/Redo.
- **Confidence Auditor**: Automatically flags low-confidence words, gaps, or overlaps in an Issues Drawer (`Tab` to jump to the next issue).
- **Hugging Face Sync**: Fetch existing reciter projects from Hugging Face or upload aligned surah JSONs and audio directly from the app (`@huggingface/hub`, targeting `TheGreatQuran/Quran-recite2text` or your own dataset repo).
- **Dataset Export**: Export canonical per-surah JSON (`001.json`), merged project JSON, or full dataset ZIP archives.

---

## What It Produces

- **Word & Letter/Phoneme Datasets**: Millisecond-accurate start/end boundaries (and peak frames) for every word and its underlying Arabic phonemes—ready for **word-by-word Mushaf highlighting** in Quran apps or **training acoustic/Tajweed models**.
- **Automatic Surah & Ayah Detection**: Identifies recited verses from audio alone using Myers bit-parallel matching and DTW sequence alignment—no text prompt required.
- **Handles Real Recitations**: Tracks reciter pauses (*Waqf*), restarts (*Ibtida'*), repeated verses (*Takrar*), Isti'adha, Basmalah, and prayer Takbeers.
- **Tajweed-Aware VAD**: Silero VAD + autocorrelation Madd guard protects held vowels (*Madd*) and stop closures (*Qalqalah*) from premature cuts.
- **Cross-Qiraat Mapping**: Translates coordinates and verse splits/merges across Hafs, Warsh, Qalun, Al-Duri, Al-Susi, Al-Bazzi, Qunbul, Shu'bah, Hisham, and Ibn Wardan (`data/mappings/`).
- **100% Offline CPU Inference**: All ONNX weights (`zipformer_p_arabic_v3.int8.onnx`, `silero_vad_half.onnx`) and `tokens.txt` are included in `data/onnx/`. No GPU or external model downloads needed.

---

## Building the App

Prerequisites: **Node.js 20+**. For the Tauri desktop build, also install **Rust** (`rustup`) and place `ffmpeg` / `ffprobe` binaries in `app/src-tauri/binaries/` (see [`.github/workflows/release.yml`](.github/workflows/release.yml)).

```bash
cd app
npm install

# Run web editor locally (mobile-compatible)
npm run dev

# Build static web bundle (app/dist)
npm run build

# Run or build Tauri desktop app (.exe / AppImage / .deb)
npm run tauri dev
npm run tauri build
```

---

## CLI & Python Pipeline

### Setup

Requires **Python 3.11+** and `ffmpeg` on `PATH` (for non-WAV media formats).

```bash
git clone https://github.com/Iam-Muslim/QuranReciteToText.git
cd QuranReciteToText
pip install -r requirements.txt
```

### CLI Usage

```bash
# Single audio or video file (outputs to ./output/)
python run.py --audio recitation.mp3

# Batch process a directory recursively (mirrors folder tree + generates all_surahs.json)
python run.py --dir ./recitations --fast

# Specify a Qiraat tradition (default: hafs)
python run.py --audio warsh_recitation.mp3 --qiraat warsh --fast

# Stream JSON progress lines for frontends/automation
python run.py --audio recitation.mp3 --fast --progress

# Interactive mode (prompts for file or folder path)
python run.py
```

| Flag | Description |
| :--- | :--- |
| `--audio <path>` | Single input file (`.mp3`, `.wav`, `.m4a`, `.flac`, `.ogg`, `.opus`, `.mp4`, `.webm`, `.mkv`, etc.). |
| `--dir <folder>` | Recursive batch directory processing. Outputs `<stem>.json` per file and `all_surahs.json` per folder. |
| `--fast` | Auto-configures parallel segment workers and intra-op ONNX threads for your CPU. |
| `--workers <n>` | Override parallel segment worker count. |
| `--threads <n>` | Override ONNX intra-op thread count. |
| `--qiraat <name>` | Target tradition (`hafs`, `warsh`, `qaloon`, `duri`, `susi`, `bazzi`, `qunbul`, `shubah`, `hisham`, `ibn_wardan`, etc.). |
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

Single-file runs write `output.json`, `raw_transcription.json`, and `ctc_aligned_phonemes.json` to `./output/` (configurable in [`config.py`](config.py)). Batch runs write `<stem>.json` and `all_surahs.json`.

<details>
<summary>Sample <code>output.json</code> structure</summary>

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

## Benchmarks

Evaluated against ground-truth word timestamps across 9 Surahs (4,492 words) in [`benchmark/model_bench/report.txt`](benchmark/model_bench/report.txt):

| Metric | Result |
| :--- | :--- |
| **Word Start MAE** | **24.91 ms** (`81.4%` within `<= 40.5 ms`) |
| **Word End MAE** | **44.08 ms** (`73.4%` within `<= 40.5 ms`) |

The Zipformer2 encoder runs at 25 Hz (40 ms frame step, 10 ms fbank hop) with CTC blank-penalty tuning (`CTC_BLANK_PENALTY = 4.0`) and held-blank attribution in [`config.py`](config.py).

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
