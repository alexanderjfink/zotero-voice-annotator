#!/usr/bin/env python3
"""
Zotero Zotero Voice Annotator Helper Script
Handles audio transcription and PDF text location.

Dependencies:
    pip install faster-whisper pymupdf

Usage:
    zaa-helper.py transcribe --audio <path> --model <size> --output <json_path>
    zaa-helper.py match --pdf <path> --quote <text> --output <json_path> [--page-hint N]
    zaa-helper.py locate --pdf <path> --text <text> --output <json_path> [--page-hint N]
"""

import argparse
import json
import math
import os
import re
import sys
import tempfile
import time


def normalize_word(word):
    """Lowercase and strip punctuation from a word."""
    return re.sub(r"[^\w\-]", "", word).lower()


def transcribe(args):
    try:
        from faster_whisper import WhisperModel
    except ImportError as e:
        write_output(args.output, {"error": f"faster-whisper not installed: {e}"})
        return

    try:
        model_size = args.model or "base"
        # Determine device
        try:
            import torch
            device = "cuda" if torch.cuda.is_available() else "cpu"
            compute_type = "float16" if device == "cuda" else "int8"
        except ImportError:
            device = "cpu"
            compute_type = "int8"

        model = WhisperModel(model_size, device=device, compute_type=compute_type)
        segments, info = model.transcribe(
            args.audio,
            beam_size=5,
            word_timestamps=True,
            language=(getattr(args, "language", None) or None),
        )

        texts = []
        words = []
        for segment in segments:
            texts.append(segment.text.strip())
            segment_words = getattr(segment, "words", None)
            if segment_words:
                for w in segment_words:
                    # Some versions return objects with .word, .start, .end
                    # Others return tuples
                    if isinstance(w, tuple):
                        word_text, start, end = w[0], w[1], w[2]
                    else:
                        word_text, start, end = w.word, w.start, w.end
                    word_text = word_text.strip()
                    clean = normalize_word(word_text)
                    if clean:
                        words.append({
                            "word": word_text,
                            "normalized": clean,
                            "start": round(float(start), 3),
                            "end": round(float(end), 3)
                        })

        # Join segment texts with single spaces and collapse any runs of whitespace
        transcript = re.sub(r"\s+", " ", " ".join(texts)).strip()
        write_output(args.output, {
            "text": transcript,
            "words": words,
            "language": info.language,
            "duration": info.duration,
            "success": True
        })
    except Exception as e:
        write_output(args.output, {"error": str(e), "success": False})


def normalize_word(word):
    """Lowercase and strip punctuation from a word."""
    return re.sub(r"[^\w\-]", "", word).lower()


# A sentence ends with . ! ? optionally followed by a closing quote/bracket
# and a footnote number glued to the word (PDF text extraction often yields
# "continue.26", which a plain endswith(".") check misses — that made the
# "sentence" run across several real sentences).
_SENTENCE_END = re.compile(r"([.!?])[\"'”’)\]]*(\d{1,4})?$")


def ends_sentence(word):
    w = (word or "").strip()
    m = _SENTENCE_END.search(w)
    if not m:
        return False
    # "solution.31" ends a sentence; "2.0" is a decimal number.
    if m.group(2) and m.start(1) > 0 and w[m.start(1) - 1].isdigit():
        return False
    return True


def words_match(spoken_word, pdf_word):
    """Check if spoken word matches PDF word, allowing hyphenation differences."""
    s = spoken_word.replace("-", "")
    p = pdf_word.replace("-", "")
    return s == p and len(s) > 0


def extract_pdf_words(doc):
    """Extract all words from PDF with page index and bounding boxes.

    PyMuPDF returns rects with top-left origin. Zotero's PDF reader expects
    bottom-left origin (PDF user space), so we convert y coordinates.
    """
    words = []
    for page_num in range(doc.page_count):
        page = doc.load_page(page_num)
        page_height = page.rect.height
        page_words = page.get_text("words")
        for w in page_words:
            # w = (x0, y0, x1, y1, word, block_no, line_no, word_no)
            # PyMuPDF: y increases downward from top-left
            # Convert to bottom-left origin: y' = page_height - y
            x0, y0, x1, y1 = w[0], w[1], w[2], w[3]
            rect = [round(x0, 2), round(page_height - y1, 2), round(x1, 2), round(page_height - y0, 2)]
            words.append({
                "text": w[4],
                "normalized": normalize_word(w[4]),
                "page": page_num,
                "rect": rect
            })
    return words


def find_quote_in_words(words, quote_text, page_hint=None):
    """
    Find the quote in the PDF words.
    Returns dict with sentence, pageIndex, pageLabel, rects, matched_words or None.
    """
    quote_words = [normalize_word(w) for w in quote_text.split() if normalize_word(w)]
    if not quote_words:
        return None

    max_words = min(6, len(quote_words))

    # Search order: the page the reader is on first, then the rest of the
    # document. Keep each word's ORIGINAL index alongside it: the expansion
    # helpers take indices into `words`, so using positions in this reordered
    # list would point at the wrong sentence (and produce wrong rects).
    if page_hint is not None:
        order = [i for i, w in enumerate(words) if w["page"] == page_hint]
        order += [i for i, w in enumerate(words) if w["page"] != page_hint]
    else:
        order = list(range(len(words)))

    # Index the first word of a candidate run so a probe doesn't scan the whole
    # document for every length (which made whole-PDF fallback noticeably slow).
    positions_by_word = {}
    for pos, wi in enumerate(order):
        norm = words[wi]["normalized"]
        if not norm:
            continue
        for key in {norm, norm.replace("-", "")}:
            positions_by_word.setdefault(key, []).append(pos)

    best_match = None
    best_key = None

    # Live transcription often garbles the FIRST word of the phrase while the
    # rest is clean, so try dropping up to two leading words as well.
    max_lead = min(2, max(0, len(quote_words) - 2))
    for lead in range(max_lead + 1):
        probe_words = quote_words[lead:lead + max_words]
        if not probe_words:
            continue
        for count in range(len(probe_words), 0, -1):
            # Dropping leading words is only a rescue for a garbled start; a
            # short remainder would let a wrong-page fragment match.
            if lead > 0 and count < 4:
                break
            probe = probe_words[:count]
            expanded = None
            first_key = probe[0].replace("-", "")
            for pos in positions_by_word.get(probe[0], []) + positions_by_word.get(first_key, []):
                if pos + count > len(order):
                    continue
                idxs = order[pos:pos + count]
                # A quote must be contiguous in reading order on one page.
                if any(idxs[j] + 1 != idxs[j + 1] for j in range(count - 1)):
                    continue
                if not all(words_match(probe[j], words[idxs[j]]["normalized"]) for j in range(1, count)):
                    continue
                start = idxs[0]
                # Short matches (titles, single terms) should not expand into the
                # following sentence when the title lacks ending punctuation.
                if count <= 3:
                    expanded = match_from_words(words, start, count)
                else:
                    expanded = expand_to_sentence(words, start, count)
                if expanded:
                    break
            if expanded:
                key = (count, -lead)
                if best_key is None or key > best_key:
                    best_key = key
                    best_match = expanded
                break

    if not best_match:
        return None
    lead = -best_key[1]
    best_matched_count = best_key[0]

    # Commentary is everything after matched words in the original quote
    commentary_words = quote_text.split()[lead + best_matched_count:]
    best_match["commentary"] = " ".join(commentary_words).strip()
    return best_match


def rects_on_same_line(r1, r2, tolerance=3.0):
    """Check if two rects are on the same line (similar y coordinates)."""
    return abs(r1[1] - r2[1]) <= tolerance and abs(r1[3] - r2[3]) <= tolerance


def merge_word_rects(word_rects):
    """Merge adjacent word rects on the same line into line rects."""
    if not word_rects:
        return []
    merged = []
    current = list(word_rects[0])
    for r in word_rects[1:]:
        if rects_on_same_line(current, r):
            # Extend current rect to include this word
            current[0] = min(current[0], r[0])
            current[1] = min(current[1], r[1])
            current[2] = max(current[2], r[2])
            current[3] = max(current[3], r[3])
        else:
            merged.append([round(x, 2) for x in current])
            current = list(r)
    merged.append([round(x, 2) for x in current])
    return merged


def match_from_words(words, match_start, match_count):
    """Return a result dict for exactly the matched words without expanding."""
    matched = words[match_start:match_start + match_count]
    if not matched:
        return None
    word_rects = [w["rect"] for w in matched]
    merged_rects = merge_word_rects(word_rects)
    page = matched[0]["page"]
    return {
        "sentence": " ".join(w["text"] for w in matched),
        "pageIndex": page,
        "pageLabel": str(page + 1),
        "rects": merged_rects,
        "matched_words": match_count
    }


def expand_to_sentence(words, match_start, match_count):
    """Expand match to sentence boundaries using punctuation.

    Expansion never crosses a page boundary: a highlight's rects are relative
    to one page, so words from another page would be drawn in the wrong place.
    """
    page = words[match_start]["page"]
    max_sentence_words = 60

    # Find sentence start: go back until a sentence ender or the page start
    start = match_start
    while start > 0 and match_start - start < max_sentence_words:
        if words[start - 1]["page"] != page:
            break
        if ends_sentence(words[start - 1]["text"]):
            break
        start -= 1

    # Find sentence end
    end = match_start + match_count
    while end < len(words) and end - start < max_sentence_words:
        if words[end]["page"] != page:
            break
        if ends_sentence(words[end - 1]["text"]):
            break
        end += 1

    sentence_words = words[start:end]
    if not sentence_words:
        return None

    sentence_text = " ".join(w["text"] for w in sentence_words)
    word_rects = [w["rect"] for w in sentence_words]
    merged_rects = merge_word_rects(word_rects)
    page = sentence_words[0]["page"]

    return {
        "sentence": sentence_text,
        "pageIndex": page,
        "pageLabel": str(page + 1),
        "rects": merged_rects,
        "matched_words": match_count
    }


def match_quote(args):
    try:
        import fitz  # PyMuPDF
    except ImportError as e:
        write_output(args.output, {"error": f"PyMuPDF not installed: {e}", "found": False})
        return

    try:
        doc = fitz.open(args.pdf)
        words = extract_pdf_words(doc)
        doc.close()

        # In live mode we know which page the user is reading; restrict the
        # search to that page so a short/fuzzy match can't land on a wrong
        # section elsewhere in the document.
        if args.strict_page and args.page_hint is not None:
            words = [w for w in words if w["page"] == args.page_hint]

        result = find_quote_in_words(words, args.quote, args.page_hint)
        spoken_len = len([w for w in args.quote.split() if normalize_word(w)])
        matched = result.get("matched_words", 0) if result else 0

        # A strong exact match: at least 3 words AND it covers most of the
        # spoken phrase. If only a small fragment matches exactly (e.g.
        # "means that we" out of an 11-word phrase), prefer a full-sentence
        # fuzzy match so the whole sentence gets highlighted.
        if result and matched >= 3 and matched >= 0.8 * spoken_len:
            write_output(args.output, {**result, "found": True})
            return

        # A near-complete fuzzy sentence explains more of what was said than a
        # short exact fragment, so it produces the more useful highlight.
        fuzzy = fuzzy_sentence_match(words, args.quote, args.page_hint) if spoken_len >= 3 else None
        if fuzzy and (not result or fuzzy.get("matched_words", 0) > matched):
            write_output(args.output, {**fuzzy, "found": True, "fuzzy": True})
            return

        if result:
            write_output(args.output, {**result, "found": True})
        elif fuzzy:
            write_output(args.output, {**fuzzy, "found": True, "fuzzy": True})
        else:
            write_output(args.output, {"found": False, "error": "Quote not found in PDF"})
    except Exception as e:
        write_output(args.output, {"found": False, "error": str(e)})


def fuzzy_sentence_match(words, quote_text, page_hint=None, min_overlap=2):
    """Find the PDF sentence with the highest normalized word overlap with
    the spoken quote. Used for live mode where transcription is imperfect."""
    spoken = [normalize_word(w) for w in quote_text.split() if normalize_word(w)]
    if len(spoken) < min_overlap:
        return None

    # Split the PDF words into sentences at . ! ? (footnote numbers included),
    # never crossing a page boundary.
    sentence_ranges = []
    cur_start = 0
    for i, w in enumerate(words):
        if i > cur_start and w["page"] != words[cur_start]["page"]:
            sentence_ranges.append((cur_start, i))
            cur_start = i
        if ends_sentence(w["text"]):
            sentence_ranges.append((cur_start, i + 1))
            cur_start = i + 1
    if cur_start < len(words):
        sentence_ranges.append((cur_start, len(words)))

    # A fuzzy match must explain a decent share of what was said, otherwise a
    # couple of common words ("this", "must") pick a completely unrelated
    # sentence and highlight it.
    required = min_overlap
    if len(spoken) >= 3:
        required = max(3, int(math.ceil(len(spoken) * 0.4)))
    required = min(required, len(spoken))

    best = None
    best_score = 0
    for start, end in sentence_ranges:
        sentence_words = words[start:end]
        if not sentence_words:
            continue
        norm_list = [sw["normalized"] for sw in sentence_words if sw["normalized"]]
        if not norm_list:
            continue
        norm_set = set(norm_list)
        # Anchor: the sentence must contain the first spoken word. Without this,
        # a sentence that merely shares common words ("of policy goals") can be
        # matched on the wrong page.
        if spoken and spoken[0] not in norm_set:
            continue
        # Count distinct spoken words present in this sentence
        present = sum(1 for wn in spoken if wn in norm_set)
        if present < required:
            continue
        # Strongly prefer sentences whose beginning matches the beginning of
        # the spoken phrase (the user reads from the sentence start). This
        # disambiguates sentences that merely share a few common words.
        start_bonus = 0
        for k in range(min(4, len(spoken), len(norm_list))):
            if norm_list[k] == spoken[k]:
                start_bonus += 3
            else:
                break
        if spoken and spoken[0] in norm_list[:4]:
            start_bonus += 1
        score = present * 2 + start_bonus
        if score > best_score:
            best_score = score
            best = (start, end, present)

    if not best:
        return None

    start, end, present = best
    sentence_words = words[start:end]
    word_rects = [w["rect"] for w in sentence_words]
    merged_rects = merge_word_rects(word_rects)
    page = sentence_words[0]["page"]
    return {
        "sentence": " ".join(w["text"] for w in sentence_words),
        "pageIndex": page,
        "pageLabel": str(page + 1),
        "rects": merged_rects,
        "matched_words": present,
    }


def doctor(args):
    """Report whether dependencies and a microphone are available."""
    report = {"dependencies": {}, "versions": {}, "microphone": {}, "cache": {}, "ok": True}
    for mod in ["numpy", "faster_whisper", "fitz", "sounddevice"]:
        try:
            __import__(mod)
            report["dependencies"][mod] = True
        except Exception:
            report["dependencies"][mod] = False
            report["ok"] = False
    try:
        from importlib.metadata import version as _v
        for pkg in ["faster-whisper", "pymupdf", "sounddevice", "numpy"]:
            try:
                report["versions"][pkg] = _v(pkg)
            except Exception:
                pass
    except Exception:
        pass
    try:
        import sounddevice as sd
        devices = []
        for d in sd.query_devices():
            if d.get("max_input_channels", 0) > 0:
                devices.append(d.get("name", "?"))
        report["microphone"] = {"available": len(devices) > 0, "input_devices": devices}
    except Exception as e:
        report["microphone"] = {"available": False, "error": str(e)}
    try:
        base = os.path.expanduser("~/.cache/huggingface/hub")
        total = 0
        if os.path.isdir(base):
            for d in os.listdir(base):
                if d.startswith("models--Systran--faster-whisper-"):
                    p = os.path.join(base, d)
                    for root, _dirs, files in os.walk(p):
                        for f in files:
                            try:
                                total += os.path.getsize(os.path.join(root, f))
                            except OSError:
                                pass
        report["cache"] = {"path": base, "size_mb": round(total / (1024 * 1024), 1)}
    except Exception:
        pass
    write_output(args.output, report)


def locate(args):
    try:
        import fitz  # PyMuPDF
    except ImportError as e:
        write_output(args.output, {"error": f"PyMuPDF not installed: {e}", "found": False})
        return

    try:
        doc = fitz.open(args.pdf)
        search_text = args.text.strip()
        page_hint = args.page_hint

        best_result = None
        best_score = 0.0

        start_page = max(0, page_hint) if page_hint is not None else 0
        end_page = min(doc.page_count, page_hint + 1) if page_hint is not None else doc.page_count

        # If page hint didn't work, search all pages
        for attempt in range(2):
            for page_num in range(start_page, end_page):
                page = doc.load_page(page_num)
                page_height = page.rect.height

                # Search for text
                text_instances = page.search_for(search_text)
                if text_instances:
                    # Exact match found
                    rects = [[round(r.x0, 2), round(r.y0, 2), round(r.x1, 2), round(r.y1, 2)] for r in text_instances]
                    write_output(args.output, {
                        "found": True,
                        "pageIndex": page_num,
                        "pageLabel": str(page_num + 1),
                        "rects": rects,
                        "method": "exact"
                    })
                    doc.close()
                    return

                # Try partial match: first sentence or first N words
                words = search_text.split()
                for n in range(len(words), max(2, len(words) - 10), -1):
                    partial = " ".join(words[:n])
                    text_instances = page.search_for(partial)
                    if text_instances:
                        score = n / len(words)
                        if score > best_score:
                            best_score = score
                            best_result = {
                                "found": True,
                                "pageIndex": page_num,
                                "pageLabel": str(page_num + 1),
                                "rects": [[round(r.x0, 2), round(r.y0, 2), round(r.x1, 2), round(r.y1, 2)] for r in text_instances],
                                "method": "partial",
                                "matched_words": n
                            }

            if best_result and best_score >= 0.6:
                break

            # Second attempt: search all pages if page_hint was used and nothing found
            if page_hint is not None and attempt == 0 and not best_result:
                start_page = 0
                end_page = doc.page_count
            else:
                break

        doc.close()

        if best_result:
            write_output(args.output, best_result)
        else:
            write_output(args.output, {"found": False, "error": "Text not found in PDF"})

    except Exception as e:
        write_output(args.output, {"found": False, "error": str(e)})


def write_output(path, data):
    if path:
        with open(path, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
    else:
        print(json.dumps(data, ensure_ascii=False, indent=2))


def _stream_write(path, obj):
    """Append a JSON line to the stream output file (or stdout)."""
    line = json.dumps(obj, ensure_ascii=False)
    if path:
        with open(path, "a", encoding="utf-8") as f:
            f.write(line + "\n")
            f.flush()
    else:
        print(line, flush=True)


def stream(args):
    """Live microphone transcription (two-tier), appending JSON lines to a file.

    Protocol:
      {"type": "loading", "model": "<size>"}   emitted before loading each model
      {"type": "ready"}
      {"type": "words", "words": [...]}         interim partials (fast model, for feedback)
      {"type": "utterance", "start": <sec>, "words": [...]}  accurate utterance words
      {"type": "done"}
      {"type": "error", "error": "..."}

    A fast model produces interim partials for responsiveness; when the speaker
    pauses, the utterance is re-transcribed accurately (larger model, beam 5)
    and emitted as a complete unit. The process exits (after a final utterance)
    when --stop-file exists.
    """
    try:
        import numpy as np
        import sounddevice as sd
        from faster_whisper import WhisperModel
    except ImportError as e:
        _stream_write(args.output_file, {"type": "error", "error": f"Missing dependency for live mode (pip install sounddevice): {e}"})
        return

    def emit(obj):
        _stream_write(args.output_file, obj)

    try:
        import torch
        device = "cuda" if torch.cuda.is_available() else "cpu"
        compute_type = "float16" if device == "cuda" else "int8"
    except ImportError:
        device = "cpu"
        compute_type = "int8"

    partial_size = args.model or "base"
    final_size = (getattr(args, "final_model", None) or "").strip() or partial_size

    def model_cached(size):
        """Best-effort check whether a faster-whisper model is already downloaded."""
        try:
            base = os.path.expanduser("~/.cache/huggingface/hub")
            return os.path.isdir(os.path.join(base, "models--Systran--faster-whisper-" + size))
        except Exception:
            return True

    try:
        emit({"type": "loading", "model": partial_size, "download": not model_cached(partial_size)})
        partial_model = WhisperModel(partial_size, device=device, compute_type=compute_type, cpu_threads=4)
        if final_size != partial_size:
            emit({"type": "loading", "model": final_size, "download": not model_cached(final_size)})
            final_model = WhisperModel(final_size, device=device, compute_type=compute_type, cpu_threads=4)
        else:
            final_model = partial_model
    except Exception as e:
        emit({"type": "error", "error": f"Failed to load Whisper model: {e}"})
        return

    sample_rate = 16000
    flush_interval = max(0.5, float(args.flush_interval or 2))
    min_chunk = max(0.25, float(args.min_chunk or 0.5))
    window_seconds = 20.0
    pause_seconds = max(0.4, float(getattr(args, "pause", None) or 3.0))
    max_seconds = float(getattr(args, "max_seconds", None) or 7200)  # safety cap
    silence_rms = 0.001  # low: only gates true silence; speech is confirmed by words

    if args.stop_file and os.path.exists(args.stop_file):
        try:
            os.remove(args.stop_file)
        except OSError:
            pass

    buffer = np.zeros(0, dtype=np.float32)  # rolling raw mic audio
    buffer_start = 0                          # absolute sample index of buffer[0]
    abs_total = 0                             # samples recorded (monotonic)
    abs_partial = 0                           # samples emitted as interim partials
    utterance_end = 0                         # absolute sample where last utterance ended
    last_speech = time.monotonic()            # wall clock of last confirmed speech
    speech_since_utterance = False
    energy_since_flush = True                 # any frame above the silence gate

    def trim_buffer():
        nonlocal buffer, buffer_start
        keep_from = max(buffer_start, abs_total - int(window_seconds * sample_rate))
        if keep_from > buffer_start:
            buffer = buffer[keep_from - buffer_start:]
            buffer_start = keep_from

    def transcribe_words(model, audio, offset, beam, vad=True):
        try:
            segments, _info = model.transcribe(
                audio, beam_size=beam, word_timestamps=True,
                condition_on_previous_text=False, vad_filter=vad,
                language=(getattr(args, "language", None) or None),
            )
        except Exception as e:
            emit({"type": "error", "error": f"Transcription error: {e}"})
            return []
        out = []
        for segment in segments:
            sw = getattr(segment, "words", None)
            if not sw:
                continue
            for w in sw:
                if isinstance(w, tuple):
                    word_text, start, end = w[0], w[1], w[2]
                else:
                    word_text, start, end = w.word, w.start, w.end
                word_text = (word_text or "").strip()
                norm = normalize_word(word_text)
                if not norm:
                    continue
                out.append({
                    "word": word_text,
                    "normalized": norm,
                    "start": round(float(start) + offset, 3),
                    "end": round(float(end) + offset, 3),
                })
        return out

    def advance_idle_utterance_end():
        """Keep the next utterance's audio start near the present while nothing
        is pending.

        Without this, `utterance_end` stays at the last utterance's end, so the
        next utterance (possibly minutes later) transcribes ALL the audio in
        between — slow, and its transcript repeats old speech, which wrecks the
        quote matching.
        """
        nonlocal utterance_end
        if not speech_since_utterance:
            utterance_end = max(utterance_end, abs_total - int(0.5 * sample_rate))

    def do_partial():
        nonlocal abs_partial, last_speech, speech_since_utterance, energy_since_flush
        if abs_total - abs_partial < min_chunk * sample_rate:
            return
        if not energy_since_flush:
            # Pure silence since the last flush: skip the transcription work.
            abs_partial = abs_total
            advance_idle_utterance_end()
            trim_buffer()
            return
        energy_since_flush = False
        t_start = max(buffer_start, abs_total - int(window_seconds * sample_rate))
        audio = buffer[t_start - buffer_start:]
        if audio.size == 0:
            return
        offset = t_start / sample_rate
        words = transcribe_words(partial_model, audio, offset, beam=1)
        emit_from = abs_partial / sample_rate
        new_words = [w for w in words if w["start"] >= emit_from]
        if new_words:
            emit({"type": "words", "words": new_words})
        # Speech is still going if the model heard words right up to the end of
        # the window — even when those words were already emitted as a partial.
        # Tracking only NEW words let the pause timer go stale during a short
        # pause, which ended the utterance in the middle of a dictated comment.
        audio_end = abs_total / sample_rate
        if any(w["end"] >= audio_end - 1.2 for w in words):
            last_speech = time.monotonic()
            speech_since_utterance = True
        else:
            advance_idle_utterance_end()
        abs_partial = abs_total
        trim_buffer()

    def do_utterance(force=False):
        nonlocal utterance_end, speech_since_utterance
        if not force and not speech_since_utterance:
            return
        if abs_total - utterance_end < int(min_chunk * sample_rate) and not force:
            return
        # Never transcribe more than the rolling window, even if utterance_end
        # is stale: a minutes-long slice is slow and repeats old speech.
        t_start = max(buffer_start, utterance_end, abs_total - int(window_seconds * sample_rate))
        audio = buffer[t_start - buffer_start:]
        if audio.size == 0:
            utterance_end = abs_total
            speech_since_utterance = False
            return
        offset = t_start / sample_rate
        words = transcribe_words(final_model, audio, offset, beam=5)
        # Fallback: if the accurate model produced nothing, use the fast model
        # (the same audio it already transcribed as partials) so an utterance is
        # never silently dropped.
        if not words and final_model is not partial_model:
            words = transcribe_words(partial_model, audio, offset, beam=1)
        if not words:
            words = transcribe_words(final_model, audio, offset, beam=5, vad=False)
        if words:
            emit({"type": "utterance", "start": round(offset, 3), "words": words})
        utterance_end = abs_total
        speech_since_utterance = False
        trim_buffer()

    def callback(indata, frames, time_info, status):
        nonlocal buffer, abs_total, energy_since_flush
        buffer = np.concatenate([buffer, indata.reshape(-1)])
        abs_total += len(indata)
        try:
            if float(np.sqrt(np.mean(np.square(indata)))) > silence_rms:
                energy_since_flush = True
        except Exception:
            energy_since_flush = True

    emit({"type": "ready"})

    try:
        with sd.InputStream(samplerate=sample_rate, channels=1, dtype="float32", callback=callback) as audio_stream:
            start_time = time.monotonic()
            last_flush = time.monotonic()
            while True:
                now = time.monotonic()
                if now - start_time > max_seconds:
                    break  # safety cap: never linger forever
                if now - last_flush >= flush_interval:
                    last_flush = now
                    do_partial()
                # Utterance ended after a pause with confirmed speech pending
                if (now - last_speech) > pause_seconds and speech_since_utterance and (abs_total - utterance_end) >= int(min_chunk * sample_rate):
                    do_utterance()
                if args.stop_file and os.path.exists(args.stop_file):
                    break
                time.sleep(0.1)
    except Exception as e:
        emit({"type": "error", "error": f"Microphone error: {e}"})
        return

    # Final utterance flush, then signal completion.
    try:
        do_utterance(force=True)
    except Exception:
        pass
    emit({"type": "done"})


def main():
    parser = argparse.ArgumentParser(description="Zotero Zotero Voice Annotator Helper")
    subparsers = parser.add_subparsers(dest="command")

    # Transcribe subcommand
    transcribe_parser = subparsers.add_parser("transcribe", help="Transcribe audio file")
    transcribe_parser.add_argument("--audio", required=True, help="Path to audio file")
    transcribe_parser.add_argument("--model", default="base", help="Whisper model size")
    transcribe_parser.add_argument("--language", default=None, help="Language code (omit for auto)")
    transcribe_parser.add_argument("--output", help="Output JSON file path")

    # Match subcommand
    match_parser = subparsers.add_parser("match", help="Match quote in PDF and return position")
    match_parser.add_argument("--pdf", required=True, help="Path to PDF file")
    match_parser.add_argument("--quote", required=True, help="Quote text to match")
    match_parser.add_argument("--page-hint", type=int, default=None, help="Preferred page index (0-based)")
    match_parser.add_argument("--strict-page", action="store_true", help="Only search the page given by --page-hint (live mode)")
    match_parser.add_argument("--output", help="Output JSON file path")

    # Locate subcommand
    locate_parser = subparsers.add_parser("locate", help="Locate text in PDF")
    locate_parser.add_argument("--pdf", required=True, help="Path to PDF file")
    locate_parser.add_argument("--text", required=True, help="Text to locate")
    locate_parser.add_argument("--page-hint", type=int, default=None, help="Preferred page index (0-based)")
    locate_parser.add_argument("--output", help="Output JSON file path")

    # Stream subcommand (live microphone transcription)
    stream_parser = subparsers.add_parser("stream", help="Live microphone transcription (JSONL output)")
    stream_parser.add_argument("--model", default="base", help="Fast model for interim partials")
    stream_parser.add_argument("--language", default=None, help="Language code (omit for auto)")
    stream_parser.add_argument("--final-model", default=None, help="Accurate model for finalized utterances")
    stream_parser.add_argument("--flush-interval", type=float, default=2.0, help="Seconds between transcription flushes")
    stream_parser.add_argument("--min-chunk", type=float, default=0.5, help="Minimum seconds of new audio before flushing")
    stream_parser.add_argument("--pause", type=float, default=3.0, help="Silence seconds that end an utterance")
    stream_parser.add_argument("--max-seconds", type=float, default=7200, help="Safety cap on stream lifetime")
    stream_parser.add_argument("--stop-file", default=None, help="Stop (after final flush) when this file exists")
    stream_parser.add_argument("--output-file", default=None, help="JSONL file to append output to (default: stdout)")

    # Doctor subcommand (setup check)
    doctor_parser = subparsers.add_parser("doctor", help="Check dependencies and microphone")
    doctor_parser.add_argument("--output", help="Output JSON file path")

    args = parser.parse_args()

    if args.command == "transcribe":
        transcribe(args)
    elif args.command == "match":
        match_quote(args)
    elif args.command == "locate":
        locate(args)
    elif args.command == "stream":
        stream(args)
    elif args.command == "doctor":
        doctor(args)
    else:
        parser.print_help()
        sys.exit(1)


if __name__ == "__main__":
    main()
