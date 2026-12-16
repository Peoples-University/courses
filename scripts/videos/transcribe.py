"""Transcribe one audio file with faster-whisper and print JSON lines.

Used by fetch.mjs for videos with no YouTube captions. Prints
[[seconds, "text"], ...] on stdout, one entry per spoken segment.

    python3 transcribe.py audio.wav [model]      # model default small.en

Needs: pip install faster-whisper   (models download from Hugging Face on first use)
"""
import json
import sys

from faster_whisper import WhisperModel


def main():
    audio = sys.argv[1]
    name = sys.argv[2] if len(sys.argv) > 2 else "small.en"
    model = WhisperModel(name, device="auto", compute_type="int8")
    segments, info = model.transcribe(audio, beam_size=5, vad_filter=True, condition_on_previous_text=True)
    out = []
    for s in segments:
        t = s.text.strip()
        if t:
            out.append([round(s.start, 1), t])
            print(f"  {s.start:7.1f}  {t[:70]}", file=sys.stderr, flush=True)
    json.dump(out, sys.stdout, ensure_ascii=False)


if __name__ == "__main__":
    main()
