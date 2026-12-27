#!/usr/bin/env python3
"""Persistent local MLX Whisper worker for Clone AI voice input.

The macOS shell keeps one worker process alive after the first dictation so the
model is loaded once. Requests and responses are JSON lines on stdin/stdout.
Audio stays local and is deleted by the native shell after transcription.
"""

from __future__ import annotations

import argparse
import json
import math
import re
import sys
import time
from pathlib import Path
from typing import Any


def emit(payload: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def locale_language(locale: str) -> str | None:
    lower = locale.strip().lower().replace("_", "-")
    if lower.startswith("zh"):
        return "zh"
    if lower.startswith("en"):
        return "en"
    if lower.startswith("ja"):
        return "ja"
    if lower.startswith("ko"):
        return "ko"
    return None


_CJK = r"\u3400-\u9fff"
_LATIN_TOKEN = r"[A-Za-z][A-Za-z0-9]*(?:[._-][A-Za-z0-9]+)*"
_ASCII_WORD = r"A-Za-z0-9_"

BUILTIN_GLOSSARY: tuple[str, ...] = (
    "doc_translate",
    "Clone AI",
    "GitHub",
    "MCP",
    "DeepSeek",
    "PDF",
    "API",
    "knowledge_base",
    "Codex",
    "Claude Code",
    "workbuddy",
)


def _glossary_terms(glossary: list[str] | None = None) -> list[str]:
    extra: list[str] = []
    if isinstance(glossary, str):
        extra = [glossary]
    elif glossary:
        extra = [term for term in glossary if isinstance(term, str)]
    terms: list[str] = []
    seen: set[str] = set()
    for term in [*BUILTIN_GLOSSARY, *extra]:
        cleaned = term.strip()
        if not cleaned:
            continue
        key = cleaned.casefold()
        if key in seen:
            continue
        seen.add(key)
        terms.append(cleaned)
    return terms


def _restore_glossary_terms(text: str, glossary: list[str] | None = None) -> str:
    entries: list[tuple[int, str, str]] = []
    for term in _glossary_terms(glossary):
        tokens = [token for token in re.split(r"[\s._-]+", term) if token]
        if not tokens:
            continue
        body = r"[ \t._-]*".join(re.escape(token) for token in tokens)
        pattern = rf"(?<![{_ASCII_WORD}]){body}(?![{_ASCII_WORD}])"
        entries.append((len(term), pattern, term))
    if not entries:
        return text
    entries.sort(key=lambda entry: entry[0], reverse=True)
    parts: list[str] = []
    canonical_by_group: dict[str, str] = {}
    for index, (_, pattern, term) in enumerate(entries):
        group = f"g{index}"
        parts.append(f"(?P<{group}>{pattern})")
        canonical_by_group[group] = term
    combined = re.compile("|".join(parts), re.IGNORECASE)

    def replace(match: re.Match[str]) -> str:
        return canonical_by_group.get(match.lastgroup or "", match.group(0))

    return combined.sub(replace, text)


def _normalize_zh_punctuation(text: str) -> str:
    text = re.sub(rf"(?<=[{_CJK}])\s*,|,\s*(?=[{_CJK}])", "，", text)
    text = re.sub(rf"(?<=[{_CJK}])\s*\?|\?\s*(?=[{_CJK}])", "？", text)
    text = re.sub(rf"(?<=[{_CJK}])\s*!|!\s*(?=[{_CJK}])", "！", text)
    text = re.sub(rf"(?<=[{_CJK}])\s*;|;\s*(?=[{_CJK}])", "；", text)
    text = re.sub(rf"(?<=[{_CJK}])\s*:|:\s*(?=[{_CJK}])", "：", text)
    text = re.sub(
        rf"(?<=[{_CJK}])\s*\.|(?<![A-Za-z]\.[A-Za-z])\.\s*(?=[{_CJK}])",
        "。",
        text,
    )
    text = re.sub(r"\s*([，。！？；：、])\s*", r"\1", text)
    return text


def _space_latin_and_cjk(text: str) -> str:
    text = re.sub(rf"({_LATIN_TOKEN})(?=[{_CJK}])", r"\1 ", text)
    text = re.sub(rf"(?<=[{_CJK}])({_LATIN_TOKEN})", r" \1", text)
    return text


def normalize_transcript(text: str, locale: str, glossary: list[str] | None = None) -> str:
    text = text.replace("\ufffd", "").strip()
    if not text:
        return ""
    lower = locale.strip().lower().replace("_", "-")
    if lower.startswith("zh") and "tw" not in lower and "hk" not in lower and "hant" not in lower:
        try:
            from opencc import OpenCC

            global _T2S
            if _T2S is None:
                _T2S = OpenCC("t2s")
            text = _T2S.convert(text)
        except Exception:
            pass
        text = re.sub(r"\s+", " ", text).strip()
        text = _normalize_zh_punctuation(text)
        text = re.sub(rf"(?<=[{_CJK}])\s+(?=[{_CJK}])", "", text)
        text = _restore_glossary_terms(text, glossary)
        text = _space_latin_and_cjk(text)
    else:
        text = _restore_glossary_terms(text, glossary)
    return text.strip()


_T2S: Any = None


def load_audio(audio_path: str) -> Any:
    import numpy as np
    import soundfile as sf
    from scipy.signal import resample_poly

    audio, sample_rate = sf.read(audio_path, dtype="float32", always_2d=False)
    if getattr(audio, "ndim", 1) > 1:
        audio = audio.mean(axis=1)
    if sample_rate != 16000:
        divisor = math.gcd(int(sample_rate), 16000)
        audio = resample_poly(audio, 16000 // divisor, int(sample_rate) // divisor).astype(np.float32)
    return audio


def transcribe(
    model_path: str,
    audio_path: str,
    locale: str,
    initial_prompt: str | None = None,
    glossary: list[str] | None = None,
) -> str:
    import mlx_whisper

    language = locale_language(locale)
    kwargs: dict[str, Any] = {
        "path_or_hf_repo": model_path,
        "task": "transcribe",
        "temperature": 0.0,
        "condition_on_previous_text": False,
        "verbose": None,
    }
    if language is not None:
        kwargs["language"] = language
    if initial_prompt and initial_prompt.strip():
        kwargs["initial_prompt"] = initial_prompt.strip()
    audio = load_audio(audio_path)
    if len(audio) == 0:
        return ""
    result = mlx_whisper.transcribe(audio, **kwargs)
    return normalize_transcript(str(result.get("text", "")), locale, glossary)


def warm_up(model_path: str) -> None:
    import mlx_whisper
    import numpy as np

    # Tiny silent warm-up loads model weights once; it emits no transcript.
    mlx_whisper.transcribe(
        np.zeros(1600, dtype=np.float32),
        path_or_hf_repo=model_path,
        language="zh",
        task="transcribe",
        temperature=0.0,
        condition_on_previous_text=False,
        verbose=None,
    )


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True)
    args = parser.parse_args()
    model_path = str(Path(args.model).expanduser().resolve())
    try:
        warm_up(model_path)
        emit({"type": "ready"})
    except Exception as error:
        emit({"type": "fatal", "error": f"{type(error).__name__}: {error}"})
        return 1
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        request_id: Any = None
        try:
            request = json.loads(line)
            request_id = request.get("id")
            if request.get("action") == "shutdown":
                break
            audio_path = str(request["audio"])
            locale = str(request.get("locale") or "zh-CN")
            initial_prompt_raw = request.get("initial_prompt")
            initial_prompt = (
                initial_prompt_raw.strip()
                if isinstance(initial_prompt_raw, str) and initial_prompt_raw.strip()
                else None
            )
            glossary_raw = request.get("glossary")
            glossary = (
                [term.strip() for term in glossary_raw if isinstance(term, str) and term.strip()]
                if isinstance(glossary_raw, list)
                else None
            )
            started = time.perf_counter()
            text = transcribe(
                model_path,
                audio_path,
                locale,
                initial_prompt=initial_prompt,
                glossary=glossary,
            )
            emit({
                "id": request_id,
                "ok": True,
                "text": text,
                "elapsedMs": round((time.perf_counter() - started) * 1000),
            })
        except Exception as error:
            emit({
                "id": request_id,
                "ok": False,
                "error": f"{type(error).__name__}: {error}",
            })
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
