"""TajweedFormer V4 C-Engine Acoustic Transcriber.

Embeds the portable C TajweedFormer inference engine via zf_tajweed.dll.
Provides bit-exact acoustic transcription and pure CTC letter timing derived
solely from the authoritative ``log_probs`` head, with streaming inference and
zero external runtime dependencies.
"""

from __future__ import annotations

import os
import time
import math
import queue
import ctypes
import logging
from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import Optional, List, Dict, Tuple, Callable, Any, Union
from pathlib import Path
import numpy as np

import config
from config import (
    SAMPLE_RATE,
    BLANK_ID,
    FRAME_RATE,
    LOGPROB_FRAME_STEP,
)
from src.models import (
    PhonemeToken,
    RawTranscriptionResult,
    PauseInterval,
    RecoveryEvent,
    RecoverySummary,
    SpeechRecoveryResult,
)
from src.vad import QuranSilenceVAD

logger = logging.getLogger(__name__)

# Head mask from zf_tajweed.h (no other head is ever requested).
HEAD_LOG_PROBS = 1 << 0
HEAD_TIMING = 1 << 4

_TIMING_HEAD_MODE = str(os.environ.get("TIMING_HEAD_MODE", getattr(config, "TIMING_HEAD_MODE", "off"))).lower()

# Only the authoritative CTC log-probability head is requested from the engine,
# plus the H-time chain when a timing mode is selected for measurement.
ACTIVE_HEADS_MASK = HEAD_LOG_PROBS
if _TIMING_HEAD_MODE != "off":
    ACTIVE_HEADS_MASK |= HEAD_TIMING

# Structural CTC symbols that are not recitation phonemes and must never be
# emitted as timed letters (blank, word bar, foreign/epsilon markers).
_STRUCTURAL_TOKENS = frozenset({"", "<blk>", "<blank>", "<eps>", "eps", "|", "<foreign>"})


TIMING_FRAME_STEP = 0.020  # timing_log_probs is the 50 Hz H-time chain (zf_tajweed.h)


def _htime_chain_spans(tlp: np.ndarray, tok_ids: List[int]) -> Optional[List[Tuple[int, int]]]:
    """Viterbi assignment of every 20 ms H-time frame to the CTC letter chain.

    ``timing_log_probs`` is a log-softmax over 38 chain states at 50 Hz where
    state 0 is the pause state (zf_tajweed.h). Given the observed letter
    sequence, each frame is assigned to one letter (or to pause) so the
    assignment is monotone along the chain, every letter owns at least one
    frame, and the summed chain log-probability is maximal. A held madd/ghunna
    therefore keeps its own state across the sustain instead of collapsing to
    pause. Returns ``[(first_frame, end_frame_exclusive)]`` per letter.
    """
    n = int(tlp.shape[0])
    k = len(tok_ids)
    if n <= 0 or k <= 0:
        return None

    neg = -1e18
    tok_arr = np.asarray(tok_ids, dtype=np.int64)
    dp = np.full(k + 1, neg)      # letter j owns the current frame (j = 1..k)
    pause = np.full(k + 1, neg)   # currently in pause after j letters
    pause[0] = 0.0
    bt_letter = np.zeros((n, k + 1), dtype=np.int8)
    bt_pause = np.zeros((n, k + 1), dtype=np.int8)
    cols = np.arange(k)

    for f in range(n):
        row = tlp[f]
        prev = np.stack((dp[1:], dp[:-1], pause[:-1]))
        pick = np.argmax(prev, axis=0)
        ndp = np.full(k + 1, neg)
        ndp[1:] = row[tok_arr] + prev[pick, cols]
        bt_letter[f, 1:] = pick

        take_dp = dp > pause
        npause = row[0] + np.maximum(dp, pause)
        bt_pause[f] = take_dp.astype(np.int8)

        dp, pause = ndp, npause

    if max(dp[k], pause[k]) < neg / 2:
        return None
    state = 0 if dp[k] >= pause[k] else 1
    j = k

    first = np.full(k + 1, -1, dtype=np.int64)
    last = np.full(k + 1, -1, dtype=np.int64)
    for f in range(n - 1, -1, -1):
        if state == 0:
            if last[j] < 0:
                last[j] = f
            first[j] = f
            c = int(bt_letter[f, j])
            if c == 1:
                j -= 1
            elif c == 2:
                state = 1
        elif int(bt_pause[f, j]) == 1:
            state = 0

    if any(int(first[j]) < 0 for j in range(1, k + 1)):
        return None
    return [(int(first[j]), int(last[j]) + 1) for j in range(1, k + 1)]


# -----------------------------------------------------------------------------
# C-Types Structure Definitions for zf_tajweed.h
# -----------------------------------------------------------------------------

class _ZfTajweedOpenOptions(ctypes.Structure):
    _fields_ = [
        ("struct_size", ctypes.c_size_t),
        ("context", ctypes.c_char_p),
        ("load_engine", ctypes.c_int),
        ("threads", ctypes.c_int),
        ("sample_rate", ctypes.c_int),
        ("batch", ctypes.c_int),
        ("no_pin", ctypes.c_int),
    ]


class _ZfTajweedHeads(ctypes.Structure):
    _fields_ = [
        ("n40", ctypes.c_int),
        ("n20", ctypes.c_int),
        ("vocab", ctypes.c_int),
        ("log_probs", ctypes.POINTER(ctypes.c_float)),
        ("inter1_log_probs", ctypes.POINTER(ctypes.c_float)),
        ("inter4_log_probs", ctypes.POINTER(ctypes.c_float)),
        ("id_log_probs", ctypes.POINTER(ctypes.c_float)),
        ("timing_log_probs", ctypes.POINTER(ctypes.c_float)),
        ("gem", ctypes.POINTER(ctypes.c_float)),
        ("attr_tafkheem", ctypes.POINTER(ctypes.c_float)),
        ("attr_ghunna", ctypes.POINTER(ctypes.c_float)),
        ("attr_qalqalah", ctypes.POINTER(ctypes.c_float)),
        ("attr_face", ctypes.POINTER(ctypes.c_float)),
        ("boundary", ctypes.POINTER(ctypes.c_float)),
        ("conf", ctypes.POINTER(ctypes.c_float)),
    ]


class TajweedFormerEngine:
    """Singleton C-Engine acoustic phoneme transcriber for TajweedFormer V4."""
    _instance: Optional[TajweedFormerEngine] = None

    def __init__(
        self,
        model_dir: Optional[str] = None,
        dll_path: Optional[str] = None,
        context: Optional[str] = None,
        threads: int = 0,
    ):
        self.model_dir = str(Path(model_dir or getattr(config, "DEFAULT_MODEL_DIR", "data/model")).resolve())
        self.dll_path = str(Path(dll_path or getattr(config, "DEFAULT_DLL_PATH", "data/bin/zf_tajweed.dll")).resolve())
        self.context = (context or getattr(config, "TAJWEEDFORMER_CONTEXT", "c24_l256")).encode("utf-8")
        self.threads = threads

        self.dll: Optional[ctypes.CDLL] = None
        self.model: Optional[ctypes.c_void_p] = None
        self.vocab: List[str] = []
        self.id2token: Dict[int, str] = {}
        self.token2id: Dict[str, int] = {}

        self._init_dll()
        self._load_model()

    @classmethod
    def get_instance(cls, **kwargs) -> TajweedFormerEngine:
        if cls._instance is None:
            cls._instance = TajweedFormerEngine(**kwargs)
        return cls._instance

    def _init_dll(self) -> None:
        """Loads and binds the zf_tajweed shared library."""
        cand_paths = [
            self.dll_path,
            str(Path(config.PROJECT_ROOT) / "data" / "bin" / "zf_tajweed.dll"),
            "zf_tajweed.dll",
        ]
        loaded_dll = next((ctypes.CDLL(p) for p in cand_paths if os.path.isfile(p)), None)
        if loaded_dll is None:
            raise FileNotFoundError(f"Could not load zf_tajweed.dll. Looked in: {cand_paths}.")
        self.dll = loaded_dll

        # Declarative C-function signature registration
        sigs = [
            ("zf_tajweed_version", None, ctypes.c_char_p),
            ("zf_tajweed_api_version", None, ctypes.c_int),
            ("zf_tajweed_open_default_options", None, _ZfTajweedOpenOptions),
            ("zf_tajweed_model_open", [ctypes.c_char_p, ctypes.POINTER(_ZfTajweedOpenOptions), ctypes.POINTER(ctypes.c_char_p)], ctypes.c_void_p),
            ("zf_tajweed_model_close", [ctypes.c_void_p], None),
            ("zf_tajweed_model_chunk_ms", [ctypes.c_void_p], ctypes.c_int),
            ("zf_tajweed_token_name", [ctypes.c_void_p, ctypes.c_int], ctypes.c_char_p),
            ("zf_tajweed_stream_create", [ctypes.c_void_p, ctypes.POINTER(ctypes.c_char_p)], ctypes.c_void_p),
            ("zf_tajweed_stream_destroy", [ctypes.c_void_p], None),
            ("zf_tajweed_stream_reset", [ctypes.c_void_p], None),
            ("zf_tajweed_stream_set_heads", [ctypes.c_void_p, ctypes.c_uint], ctypes.c_int),
            ("zf_tajweed_stream_push_audio", [ctypes.c_void_p, ctypes.POINTER(ctypes.c_float), ctypes.c_int], ctypes.c_int),
            ("zf_tajweed_stream_finish", [ctypes.c_void_p], ctypes.c_int),
            ("zf_tajweed_stream_heads", [ctypes.c_void_p, ctypes.POINTER(_ZfTajweedHeads)], ctypes.c_int),
            ("zf_tajweed_stream_greedy", [ctypes.c_void_p, ctypes.POINTER(ctypes.c_int), ctypes.c_int], ctypes.c_int),
            ("zf_tajweed_stream_last_error", [ctypes.c_void_p], ctypes.c_char_p),
        ]
        for name, args, res in sigs:
            fn = getattr(self.dll, name, None)
            if fn:
                if args: fn.argtypes = args
                if res: fn.restype = res

    def _load_model(self) -> None:
        """Opens the TajweedFormer V4 model directory."""
        if not os.path.isdir(self.model_dir):
            raise FileNotFoundError(f"Model directory not found: {self.model_dir}")

        opts = self.dll.zf_tajweed_open_default_options()
        opts.context = self.context
        opts.threads = self.threads
        opts.sample_rate = SAMPLE_RATE
        opts.batch = 1
        opts.no_pin = 1  # Unpinned so concurrent worker streams do not collide on pinned CPU cores

        err = ctypes.c_char_p()
        model_ptr = self.dll.zf_tajweed_model_open(self.model_dir.encode("utf-8"), ctypes.byref(opts), ctypes.byref(err))
        if not model_ptr:
            err_msg = err.value.decode("utf-8") if err.value else "unknown error"
            raise RuntimeError(f"Failed to open TajweedFormer model at {self.model_dir}: {err_msg}")
        self.model = model_ptr

        # Read 38-token vocabulary
        self.vocab, self.id2token, self.token2id = [], {}, {}
        for i in range(config.VOCAB_SIZE):
            name_p = self.dll.zf_tajweed_token_name(self.model, i)
            tok_name = name_p.decode("utf-8") if name_p else f"<unk_{i}>"
            self.vocab.append(tok_name)
            self.id2token[i] = tok_name
            self.token2id[tok_name] = i

    def create_stream(self) -> ctypes.c_void_p:
        """Creates an independent inference stream handle."""
        err = ctypes.c_char_p()
        s = self.dll.zf_tajweed_stream_create(self.model, ctypes.byref(err))
        if not s:
            err_msg = err.value.decode("utf-8") if err.value else "unknown error"
            raise RuntimeError(f"Failed to create TajweedFormer stream: {err_msg}")
        return s

    def destroy_stream(self, stream: ctypes.c_void_p) -> None:
        """Destroys an inference stream handle."""
        if stream and self.dll:
            self.dll.zf_tajweed_stream_destroy(stream)

    def __del__(self):
        if getattr(self, "model", None) and getattr(self, "dll", None):
            try:
                self.dll.zf_tajweed_model_close(self.model)
                self.model = None
            except Exception:
                pass

    def _decode_heads_to_phonemes(
        self,
        heads: _ZfTajweedHeads,
        time_offset_s: float = 0.0,
        frame_offset: int = 0,
        is_recovered: bool = False,
        audio_start_s: Optional[float] = None,
    ) -> List[PhonemeToken]:
        """Pure CTC decoding & timing from the ``log_probs`` head alone.

        No auxiliary head (timing/conf/qalqalah/ghunna/...) is consulted.
        Each frame is argmaxed directly on the authoritative log-probability
        matrix at its native 40ms resolution:

        * A letter **starts** on the first frame where it is emitted. The first
          letter of a VAD-chunked region instead starts on the VAD speech onset
          (``audio_start_s``) when the model emitted it later, so a silence cut
          is never left inside the first letter.
        * A letter's end is its own last emitted frame. The blank run after it
          is the transition into the following letter, so it is given to that
          following letter, whose start is the previous letter's last frame.
          Consecutive letters are therefore contiguous and no letter is
          stretched over audio it never emitted.
        * Word bounds follow directly: a word starts at the previous letter's
          last frame and ends at its own last frame - no constant, no cap.
        """
        n_frames = int(heads.n40)
        vocab = int(heads.vocab) or len(self.vocab)
        if n_frames <= 0 or not heads.log_probs or vocab <= 0:
            return []

        lp = np.ctypeslib.as_array(heads.log_probs, shape=(n_frames, vocab))
        frame_ids = np.argmax(lp, axis=1)

        # 1. Collapse consecutive identical frames into CTC runs.
        runs: List[Tuple[int, int, int]] = []  # (token_id, start_frame, end_frame_exclusive)
        t = 0
        while t < n_frames:
            tok_id = int(frame_ids[t])
            e = t
            while e + 1 < n_frames and int(frame_ids[e + 1]) == tok_id:
                e += 1
            runs.append((tok_id, t, e + 1))
            t = e + 1

        # 2. Keep only real phonemes (blank / word bar / foreign are structural).
        emitted = [
            (tok_id, sf, ef)
            for tok_id, sf, ef in runs
            if tok_id in self.id2token
            and tok_id != BLANK_ID
            and self.id2token[tok_id] not in _STRUCTURAL_TOKENS
        ]
        if not emitted:
            return []

        step = float(getattr(config, "LOGPROB_FRAME_STEP", LOGPROB_FRAME_STEP))

        mode = _TIMING_HEAD_MODE
        tlp = None
        chain_spans = None
        if mode != "off" and int(getattr(heads, "n20", 0) or 0) > 0 and heads.timing_log_probs:
            tlp = np.ctypeslib.as_array(heads.timing_log_probs, shape=(int(heads.n20), vocab))
            if mode in ("chain", "chain_end"):
                chain_spans = _htime_chain_spans(tlp, [tok for tok, _, _ in emitted])

        seg_phonemes: List[PhonemeToken] = []
        for i, (tok_id, sf, ef) in enumerate(emitted):
            raw_start = time_offset_s + sf * step
            raw_end = time_offset_s + ef * step

            # A letter starts at the end of the previous letter's emission: the
            # blank run between two letters is their transition and belongs to
            # the letter that follows it. The first letter of the chunk is the
            # only exception - the VAD speech onset is a real cut in the audio,
            # so it may pull that start earlier, never later.
            if i == 0:
                start = min(raw_start, float(audio_start_s)) if audio_start_s is not None else raw_start
            else:
                start = time_offset_s + emitted[i - 1][2] * step

            # A letter ends on its own last emitted frame - nothing is extended
            # over blanks, over a pause, or to a VAD offset.
            end = raw_end

            if tlp is not None:
                if mode == "naive":
                    # Old behaviour: follow the raw chain argmax forward while it
                    # still names this letter (stops on the first pause/blip).
                    f = int(round((raw_end - time_offset_s) / TIMING_FRAME_STEP))
                    while f < tlp.shape[0] and int(np.argmax(tlp[f])) == tok_id:
                        f += 1
                    end = time_offset_s + f * TIMING_FRAME_STEP
                elif chain_spans is not None:
                    cs, ce = chain_spans[i]
                    e2 = time_offset_s + ce * TIMING_FRAME_STEP
                    if mode == "chain":
                        s2 = time_offset_s + cs * TIMING_FRAME_STEP
                        if i == 0 and audio_start_s is not None:
                            s2 = min(s2, float(audio_start_s))
                        start, end = s2, e2
                    else:  # chain_end: keep the CTC start, extend the end only
                        end = max(end, e2)

            # Peak frame = most confident frame inside the emitted run.
            pk = sf + int(np.argmax(lp[sf:ef, tok_id]))
            peak_row = lp[pk]
            log_prob = float(peak_row[tok_id])
            runner_up = -1
            runner_up_lp = log_prob
            if vocab > 1:
                runner_row = peak_row.copy()
                runner_row[tok_id] = -np.inf
                runner_up = int(np.argmax(runner_row))
                runner_up_lp = float(runner_row[runner_up])
            margin = log_prob - runner_up_lp
            # Softmax probability of the chosen letter at its peak frame.
            confidence = float(math.exp(log_prob)) if log_prob > -700.0 else 0.0

            seg_phonemes.append(
                PhonemeToken(
                    phoneme=self.id2token[tok_id],
                    start=round(start, 4),
                    end=round(end, 4),
                    confidence=round(min(1.0, max(0.0, confidence)), 4),
                    is_recovered=is_recovered,
                    start_frame=frame_offset + sf,
                    end_frame=frame_offset + int(round((end - time_offset_s) / step)),
                    peak_frame=frame_offset + pk,
                    peak_timestamp=round(time_offset_s + pk * step, 4),
                    raw_start=round(raw_start, 4),
                    raw_end=round(raw_end, 4),
                    token_id=tok_id,
                    log_prob=round(log_prob, 4),
                    runner_up=runner_up,
                    runner_up_log_prob=round(runner_up_lp, 4),
                    margin=round(margin, 4),
                )
            )

        return seg_phonemes

    def _infer_stream(
        self,
        st: ctypes.c_void_p,
        pcm: np.ndarray,
        time_offset_s: float = 0.0,
        frame_offset: int = 0,
        is_recovered: bool = False,
        reset_stream: bool = True,
        return_heads: bool = False,
        audio_start_s: Optional[float] = None,
    ) -> Union[List[PhonemeToken], Tuple[List[PhonemeToken], Optional[np.ndarray]]]:
        """Core inference worker: pushes PCM and decodes pure CTC timing from ``log_probs``."""
        if len(pcm) == 0:
            return ([], None) if return_heads else []

        if not pcm.flags.c_contiguous:
            pcm = np.ascontiguousarray(pcm)

        if reset_stream:
            self.dll.zf_tajweed_stream_reset(st)
        self.dll.zf_tajweed_stream_set_heads(st, ACTIVE_HEADS_MASK)

        ptr = pcm.ctypes.data_as(ctypes.POINTER(ctypes.c_float))
        self.dll.zf_tajweed_stream_push_audio(st, ptr, len(pcm))
        self.dll.zf_tajweed_stream_finish(st)

        heads = _ZfTajweedHeads()
        self.dll.zf_tajweed_stream_heads(st, ctypes.byref(heads))

        seg_phonemes = self._decode_heads_to_phonemes(
            heads=heads,
            time_offset_s=time_offset_s,
            frame_offset=frame_offset,
            is_recovered=is_recovered,
            audio_start_s=audio_start_s,
        )

        if return_heads:
            lp = np.ctypeslib.as_array(heads.log_probs, shape=(heads.n40, heads.vocab)).copy() if heads.n40 > 0 and heads.log_probs else None
            return seg_phonemes, lp

        return seg_phonemes

    def transcribe_segment(
        self,
        segment_pcm: np.ndarray,
        sample_rate: int = SAMPLE_RATE,
        stream_handle: Optional[Any] = None,
    ) -> List[PhonemeToken]:
        """Transcribes a standalone audio slice (used directly by SpeechRecoveryEngine)."""
        if self.model is None or len(segment_pcm) == 0:
            return []
        own = stream_handle is None
        st = self.create_stream() if own else stream_handle
        try:
            return self._infer_stream(st, segment_pcm, is_recovered=True)
        finally:
            if own:
                self.destroy_stream(st)

    def transcribe_continuous(
        self,
        audio: np.ndarray,
        sample_rate: int = SAMPLE_RATE,
        on_progress: Optional[Callable[[float, float, float], None]] = None,
        return_matrices: Optional[bool] = None,
    ) -> RawTranscriptionResult:
        """Continuous whole-audio transcription matching author SDK / CLI tf_session_push exactly."""
        if self.model is None or len(audio) == 0:
            return RawTranscriptionResult(vocab_size=len(self.vocab))

        audio_pcm = np.ascontiguousarray(audio.astype(np.float32, copy=False))
        need_matrices = getattr(config, "COLLECT_ACOUSTIC_MATRICES", False) if return_matrices is None else return_matrices

        t0 = time.time()
        st = self.create_stream()
        try:
            self.dll.zf_tajweed_stream_reset(st)
            self.dll.zf_tajweed_stream_set_heads(st, ACTIVE_HEADS_MASK)

            step = max(1, int(round(sample_rate / FRAME_RATE)))  # audio push granularity
            n = len(audio_pcm)
            last_rep = 0.0
            for at in range(0, n, step):
                chunk = audio_pcm[at:min(n, at + step)]
                ptr = chunk.ctypes.data_as(ctypes.POINTER(ctypes.c_float))
                self.dll.zf_tajweed_stream_push_audio(st, ptr, len(chunk))
                if on_progress:
                    now = time.time()
                    if now - last_rep >= 0.25 or (at + step >= n):
                        last_rep = now
                        pct = min(100.0, (at / n) * 100.0)
                        elp = max(0.001, now - t0)
                        spd = (at / sample_rate) / elp
                        on_progress(pct, spd, elp)
            self.dll.zf_tajweed_stream_finish(st)

            heads = _ZfTajweedHeads()
            self.dll.zf_tajweed_stream_heads(st, ctypes.byref(heads))

            n40 = int(heads.n40)

            phonemes = self._decode_heads_to_phonemes(
                heads=heads,
                time_offset_s=0.0,
                frame_offset=0,
                is_recovered=False,
            )

            lp_mat = None
            if need_matrices:
                if n40 > 0 and heads.log_probs:
                    lp_mat = np.ctypeslib.as_array(heads.log_probs, shape=(n40, heads.vocab)).copy()

            # Trailing CTC blanks belong to the held letter that precedes them;
            # by construction there are no gaps between consecutive tokens. Pauses
            # are a VAD concept (see transcode_audio); continuous mode carries none.
            pause_intervals: List[PauseInterval] = []
            pause_timestamps: List[float] = []

            return RawTranscriptionResult(
                phonemes=phonemes,
                raw_tokens=[p.phoneme for p in phonemes],
                raw_timestamps=[p.start for p in phonemes],
                logprobs_matrix=lp_mat,
                num_frames=n40,
                vocab_size=len(self.vocab),
                pause_timestamps=pause_timestamps,
                pause_intervals=pause_intervals,
                vad_time=0.0,
            )
        finally:
            self.destroy_stream(st)

    def transcribe_audio(
        self,
        audio: np.ndarray,
        sample_rate: int = SAMPLE_RATE,
        on_progress: Optional[Callable[[float, float, float], None]] = None,
        on_vad_done: Optional[Callable[[float], None]] = None,
        reset_on_silence: Optional[bool] = None,
        return_matrices: Optional[bool] = None,
        stream_mode: bool = False,
    ) -> RawTranscriptionResult:
        """Phase 1: Direct C-Engine TajweedFormer Streaming (or VAD segmented if configured)."""
        if self.model is None or len(audio) == 0:
            return RawTranscriptionResult(vocab_size=len(self.vocab))

        audio_pcm = np.ascontiguousarray(audio.astype(np.float32, copy=False))
        audio_duration = len(audio_pcm) / sample_rate

        # When stream_mode is requested, stream whole audio continuously matching author SDK/CLI
        if stream_mode:
            if on_vad_done:
                on_vad_done(0.0)
            return self.transcribe_continuous(
                audio=audio_pcm,
                sample_rate=sample_rate,
                on_progress=on_progress,
                return_matrices=return_matrices,
            )

        # Phase 1: Unified Tajweed VAD Segmentation (Parallel / Segmented path)
        vad_start = time.time()
        vad = QuranSilenceVAD(sample_rate=sample_rate)
        segments, pause_intervals, pause_timestamps = vad.detect_speech_and_pauses(audio_pcm)
        vad_time = max(0.0, time.time() - vad_start)
        if on_vad_done: on_vad_done(vad_time)

        # Phase 2: TajweedFormer Streaming Transcription
        asr_start = time.time()
        vocab_size = len(self.vocab)
        total_frames = max(1, int(math.ceil(audio_duration / LOGPROB_FRAME_STEP)))
        num_segments = len(segments)
        do_reset = getattr(config, "RESET_ENCODER_ON_SILENCE", True) if reset_on_silence is None else reset_on_silence
        need_matrices = getattr(config, "COLLECT_ACOUSTIC_MATRICES", False) if return_matrices is None else return_matrices

        def _worker_task(st, s_idx: int) -> Tuple[int, List[PhonemeToken], Optional[np.ndarray]]:
            seg = segments[s_idx]
            s_sm = max(0, int(round(seg.padded_start_sec * sample_rate)))
            e_sm = min(len(audio_pcm), int(round(seg.padded_end_sec * sample_rate)))
            if need_matrices:
                ph, lp = self._infer_stream(
                    st,
                    audio_pcm[s_sm:e_sm],
                    time_offset_s=seg.padded_start_sec,
                    frame_offset=int(round(seg.padded_start_sec / LOGPROB_FRAME_STEP)),
                    reset_stream=do_reset,
                    return_heads=True,
                    audio_start_s=seg.raw_start_sec,
                )
            else:
                ph = self._infer_stream(
                    st,
                    audio_pcm[s_sm:e_sm],
                    time_offset_s=seg.padded_start_sec,
                    frame_offset=int(round(seg.padded_start_sec / LOGPROB_FRAME_STEP)),
                    reset_stream=do_reset,
                    return_heads=False,
                    audio_start_s=seg.raw_start_sec,
                )
                lp = None

            # Letters are timed by the model. The only VAD value used is the
            # chunk's speech onset, for the first letter's start (it may only
            # pull earlier - it is a real cut in the audio).
            return s_idx, ph, lp

        results_by_idx = [None] * num_segments

        env_workers = os.environ.get("SEGMENT_WORKERS")
        num_workers = int(env_workers) if env_workers is not None else getattr(config, "NUM_SEGMENT_WORKERS", 1)
        use_parallel = (num_workers > 1) and (num_segments > 2) and do_reset

        if use_parallel:
            pool_size = min(num_workers, num_segments)
            stream_pool: queue.Queue = queue.Queue()
            created_streams = []
            try:
                for _ in range(pool_size):
                    st = self.create_stream()
                    created_streams.append(st)
                    stream_pool.put(st)

                # LPT (Longest Processing Time first) scheduling for optimal worker utilization
                sorted_indices = sorted(range(num_segments), key=lambda idx: segments[idx].duration_sec, reverse=True)

                def _parallel_worker(s_idx: int):
                    st = stream_pool.get()
                    try:
                        return _worker_task(st, s_idx)
                    finally:
                        stream_pool.put(st)

                comp_dur = 0.0
                completed_count = 0
                with ThreadPoolExecutor(max_workers=pool_size) as executor:
                    futures = {executor.submit(_parallel_worker, i): i for i in sorted_indices}
                    for fut in as_completed(futures):
                        res = fut.result()
                        s_idx = res[0]
                        results_by_idx[s_idx] = res
                        completed_count += 1
                        if on_progress:
                            comp_dur += segments[s_idx].duration_sec
                            elp = max(0.001, time.time() - asr_start)
                            on_progress(min(100.0, (completed_count / max(1, num_segments)) * 100.0), comp_dur / elp, elp)
            finally:
                for st in created_streams:
                    try:
                        self.destroy_stream(st)
                    except Exception:
                        pass
        else:
            single_st = self.create_stream()
            try:
                comp_dur = 0.0
                for s_idx in range(num_segments):
                    res = _worker_task(single_st, s_idx)
                    results_by_idx[s_idx] = res
                    if on_progress:
                        comp_dur += segments[s_idx].duration_sec
                        elp = max(0.001, time.time() - asr_start)
                        on_progress(min(100.0, ((s_idx + 1) / max(1, num_segments)) * 100.0), comp_dur / elp, elp)
            finally:
                self.destroy_stream(single_st)

        # 3. Chronological Reassembly
        phonemes: List[PhonemeToken] = []
        assembled_lp = None
        if need_matrices:
            assembled_lp = np.full((total_frames, vocab_size), -20.0, dtype=np.float32)

        for s_idx in range(num_segments):
            if not results_by_idx[s_idx]: continue
            _, seg_ph, lp = results_by_idx[s_idx]
            phonemes.extend(seg_ph)
            if need_matrices and lp is not None:
                seg = segments[s_idx]
                f_start = max(0, int(round(seg.padded_start_sec / LOGPROB_FRAME_STEP)))
                f_end = min(len(assembled_lp), f_start + len(lp))
                assembled_lp[f_start:f_end] = lp[:f_end - f_start]

        phonemes.sort(key=lambda p: p.start)

        # A detected pause is a real cut in the audio, so no letter may bridge
        # it: the letter that resumes after a pause starts on the VAD speech
        # onset (the measured end of that pause), not on the blank run left by
        # the previous letter. The interval comes from the VAD, never from a
        # constant, and only ever moves a start later, never earlier.
        if pause_intervals and phonemes:
            k = 0
            for iv in pause_intervals:
                ps, pe = float(iv.start_sec), float(iv.end_sec)
                while k < len(phonemes):
                    rs = phonemes[k].raw_start if phonemes[k].raw_start is not None else phonemes[k].start
                    if rs >= pe - 1e-6:
                        break
                    k += 1
                if k == 0 or k >= len(phonemes):
                    continue
                prev_tok = phonemes[k - 1]
                prev_end = prev_tok.raw_end if prev_tok.raw_end is not None else prev_tok.end
                if prev_end > ps + 1e-6:
                    continue  # the previous letter is still sounding: not a cut
                tok = phonemes[k]
                if tok.start < pe:
                    tok.start = round(pe, 4)
                    tok.start_frame = int(round(pe / LOGPROB_FRAME_STEP))


        return RawTranscriptionResult(
            phonemes=phonemes,
            raw_tokens=[p.phoneme for p in phonemes],
            raw_timestamps=[p.start for p in phonemes],
            logprobs_matrix=assembled_lp,
            num_frames=total_frames,
            vocab_size=vocab_size,
            pause_timestamps=pause_timestamps,
            pause_intervals=pause_intervals,
            vad_time=vad_time,
        )


class SpeechRecoveryEngine:
    """Scans untranscribed acoustic gaps inside speech regions and recovers deleted phonemes.

    Guarantees:
      1. Boundary phoneme deduplication (prevents duplicating adjacent word edge tokens).
      2. Edge phoneme preservation (pre-roll padding + soft peak inclusion).
      3. Anti-glitch filtering (rejects single-token noise spikes).
      4. Trellis integrity (direct emission logprobs patching inside the gap).
    """

    @classmethod
    def recover_speech(
        cls,
        audio_pcm: np.ndarray,
        initial_phonemes: List[PhonemeToken],
        audio_duration: float,
        transcriber: TajweedFormerEngine,
        min_hole_duration_s: Optional[float] = None,
        sample_rate: int = SAMPLE_RATE,
        on_progress: Optional[Callable[[float, float], None]] = None,
        noise_floor_db: Optional[float] = None,
    ) -> SpeechRecoveryResult:
        start_time = time.time()
        min_hole_dur = min_hole_duration_s if min_hole_duration_s is not None else getattr(config, "SPEECH_RECOVERY_MIN_HOLE_DURATION_S", 1.40)
        pad_pre_s = getattr(config, "SPEECH_RECOVERY_PADDING_PRE_S", 0.16)
        pad_post_s = getattr(config, "SPEECH_RECOVERY_PADDING_POST_S", 0.24)
        min_tokens = getattr(config, "SPEECH_RECOVERY_MIN_PHONEMES_IN_GAP", 2)

        rec_mode = str(getattr(config, "SPEECH_RECOVERY_MODE", "legacy")).strip().lower()
        if not getattr(config, "ENABLE_SPEECH_RECOVERY", True) or rec_mode == "off":
            return SpeechRecoveryResult(
                recovered_phonemes=list(initial_phonemes),
                recovery_events=[],
                recovery_summary=RecoverySummary(0.0, 0, 0, 0, 0, 0.0, min_hole_dur),
            )

        energy_th = -55.0 if rec_mode == "legacy" else (float(noise_floor_db + 4.0) if noise_floor_db is not None else -38.0)
        candidate_gaps: List[Tuple[Optional[PhonemeToken], Optional[PhonemeToken], float, float]] = []

        # Null-safe gap extraction (head, interior, tail)
        if not initial_phonemes:
            if audio_duration >= min_hole_dur:
                candidate_gaps.append((None, None, 0.0, audio_duration))
        else:
            if initial_phonemes[0].start >= min_hole_dur:
                candidate_gaps.append((None, initial_phonemes[0], 0.0, initial_phonemes[0].start))
            for i in range(len(initial_phonemes) - 1):
                p_prev, p_next = initial_phonemes[i], initial_phonemes[i + 1]
                if (p_next.start - p_prev.end) >= min_hole_dur:
                    candidate_gaps.append((p_prev, p_next, p_prev.end, p_next.start))
            if (audio_duration - initial_phonemes[-1].end) >= min_hole_dur:
                candidate_gaps.append((initial_phonemes[-1], None, initial_phonemes[-1].end, audio_duration))

        num_gaps = len(candidate_gaps)
        results_by_idx: List[Optional[Tuple[List[PhonemeToken], float, float, float]]] = [None] * num_gaps

        def _transcribe_single_gap(g_idx: int, st=None):
            prev_tok, next_tok, g_s, g_e = candidate_gaps[g_idx]
            gap_pcm = audio_pcm[max(0, int(round(g_s * sample_rate))):min(len(audio_pcm), int(round(g_e * sample_rate)))]
            if len(gap_pcm) == 0:
                return g_idx, None

            # Skip digital silence / ambient room noise buffers
            rms = np.sqrt(np.mean(gap_pcm**2) + 1e-12)
            edb = float(20.0 * np.log10(max(rms, 1e-5)))
            if edb < energy_th:
                return g_idx, None

            p_start, p_end = max(0.0, g_s - pad_pre_s), min(audio_duration, g_e + pad_post_s)
            slice_pcm = audio_pcm[int(round(p_start * sample_rate)):int(round(p_end * sample_rate))]
            if len(slice_pcm) == 0:
                return g_idx, None

            raw_ph = transcriber.transcribe_segment(slice_pcm, stream_handle=st)
            if not raw_ph:
                return g_idx, None
            return g_idx, (raw_ph, edb, p_start, p_end)

        env_workers = os.environ.get("SEGMENT_WORKERS")
        num_workers = int(env_workers) if env_workers is not None else getattr(config, "NUM_SEGMENT_WORKERS", 1)
        use_parallel = (num_workers > 1) and (num_gaps > 2)

        if use_parallel:
            pool_size = min(num_workers, num_gaps)
            stream_pool: queue.Queue = queue.Queue()
            created_streams = []
            try:
                for _ in range(pool_size):
                    st = transcriber.create_stream()
                    created_streams.append(st)
                    stream_pool.put(st)

                def _parallel_gap_worker(g_idx: int):
                    st = stream_pool.get()
                    try:
                        return _transcribe_single_gap(g_idx, st)
                    finally:
                        stream_pool.put(st)

                completed_gaps = 0
                with ThreadPoolExecutor(max_workers=pool_size) as executor:
                    futures = {executor.submit(_parallel_gap_worker, g): g for g in range(num_gaps)}
                    for fut in as_completed(futures):
                        g_idx, res = fut.result()
                        results_by_idx[g_idx] = res
                        completed_gaps += 1
                        if on_progress:
                            on_progress(min(100.0, (completed_gaps / max(1, num_gaps)) * 100.0), max(0.001, time.time() - start_time))
            finally:
                for st in created_streams:
                    try:
                        transcriber.destroy_stream(st)
                    except Exception:
                        pass
        else:
            single_st = transcriber.create_stream()
            try:
                for g_idx in range(num_gaps):
                    _, res = _transcribe_single_gap(g_idx, single_st)
                    results_by_idx[g_idx] = res
                    if on_progress:
                        on_progress(min(100.0, ((g_idx + 1) / max(1, num_gaps)) * 100.0), max(0.001, time.time() - start_time))
            finally:
                transcriber.destroy_stream(single_st)

        recovery_events: List[RecoveryEvent] = []
        new_phonemes: List[PhonemeToken] = []
        speech_holes_detected = 0

        # Assembly and Monotonic Clamping
        for g_idx in range(num_gaps):
            gap_data = results_by_idx[g_idx]
            if not gap_data: continue

            prev_tok, next_tok, g_s, g_e = candidate_gaps[g_idx]
            raw_ph, edb, p_start, p_end = gap_data

            # Soft peak-based timestamp inclusion
            slice_tokens: List[PhonemeToken] = []
            for sp in raw_ph:
                r_pk = round(p_start + (sp.peak_timestamp or (sp.start + sp.end) / 2), 3)
                if (g_s - 0.08) <= r_pk <= (g_e + 0.08):
                    slice_tokens.append(
                        PhonemeToken(
                            phoneme=sp.phoneme,
                            start=round(p_start + sp.start, 3),
                            end=round(p_start + sp.end, 3),
                            confidence=sp.confidence,
                            is_recovered=True,
                            start_frame=int(round((p_start + sp.start) / LOGPROB_FRAME_STEP)),
                            end_frame=int(round((p_start + sp.end) / LOGPROB_FRAME_STEP)),
                            peak_frame=int(round(r_pk / LOGPROB_FRAME_STEP)),
                            peak_timestamp=r_pk,
                        )
                    )

            if not slice_tokens: continue

            # Strict 1-token seam deduplication
            if prev_tok and slice_tokens and slice_tokens[0].phoneme == prev_tok.phoneme and abs(slice_tokens[0].start - prev_tok.start) < 0.20:
                slice_tokens.pop(0)
            if next_tok and slice_tokens and slice_tokens[-1].phoneme == next_tok.phoneme and abs(slice_tokens[-1].end - next_tok.end) < 0.20:
                slice_tokens.pop(-1)

            if len(slice_tokens) < min_tokens: continue

            speech_holes_detected += 1
            clamped: List[PhonemeToken] = []
            prev_t = prev_tok.end if prev_tok else 0.0

            for k, tok in enumerate(slice_tokens):
                c_start = max(tok.start, prev_t)
                c_end = max(c_start + LOGPROB_FRAME_STEP, tok.end)
                if next_tok and k == len(slice_tokens) - 1:
                    c_end = min(c_end, next_tok.start)
                    c_start = min(c_start, c_end - LOGPROB_FRAME_STEP)
                tok.start, tok.end = round(c_start, 3), round(c_end, 3)
                prev_t = tok.end
                clamped.append(tok)

            recovery_events.append(
                RecoveryEvent(
                    event_id=len(recovery_events) + 1,
                    gap_start=g_s,
                    gap_end=g_e,
                    gap_duration=g_e - g_s,
                    padded_start=p_start,
                    padded_end=p_end,
                    energy_db=edb,
                    recovered_text="".join(p.phoneme for p in clamped),
                    recovered_phonemes=clamped,
                )
            )
            new_phonemes.extend(clamped)

        all_phonemes = sorted(list(initial_phonemes) + new_phonemes, key=lambda p: p.start)
        summary = RecoverySummary(
            recovery_time_seconds=time.time() - start_time,
            scanned_gaps_count=len(candidate_gaps),
            speech_holes_detected=speech_holes_detected,
            recovered_events_count=len(recovery_events),
            recovered_phonemes_count=len(new_phonemes),
            energy_threshold_db=round(energy_th, 1),
            min_hole_duration_s=min_hole_dur,
        )

        return SpeechRecoveryResult(
            recovered_phonemes=all_phonemes,
            recovery_events=recovery_events,
            recovery_summary=summary,
        )

