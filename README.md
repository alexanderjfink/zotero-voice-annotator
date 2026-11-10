# Zotero Voice Annotator

Turn spoken words into PDF highlights — from pre-recorded audio files or straight from your microphone while you read.

## What it does

Zotero Voice Annotator gives you two equally powerful ways to annotate your PDFs with your voice. Both run entirely on your machine, use the same underlying pipeline, and produce the same result: colored highlight annotations on the exact sentence you read aloud, with your spoken commentary attached as a note.

- **Audio recordings** — transcribe audio attachments (`.mp3`, `.m4a`, `.wav`, `.ogg`, `.flac`) and turn every spoken quote into highlights.
- **Live voice annotation** — dictate directly inside the PDF reader and watch highlights appear as you talk.

In both modes you define trigger phrases, each mapped to a highlight color. For example:

- `Highlight` → yellow
- `Main Theory` → blue
- `Key Point` → red
- `Definition` → green

## Installation

1. Install the Python dependencies:
   ```bash
   pip install faster-whisper pymupdf sounddevice
   ```

2. Download the latest `zotero-voice-annotator.xpi` from the [releases page](https://github.com/alexanderjfink/zotero-voice-annotator/releases).

3. In Zotero, go to **Tools → Plugins**.

4. Click the gear icon and choose **Install Plugin From File...**.

5. Select `zotero-voice-annotator.xpi`.

6. Restart Zotero when prompted.

## Usage

### Annotating audio recordings

The classic workflow: record or collect audio of yourself (or anyone) reading, attach it to a Zotero item, and let the plugin do the rest.

1. Attach an audio file (`.mp3`, `.m4a`, `.wav`, `.ogg`, `.flac`) to a Zotero item that also has a PDF attachment.

2. In the Zotero items pane, right-click the audio attachment.

3. Choose **Zotero Voice Annotator → Transcribe and Annotate** to process the selected audio, or **Transcribe and Annotate All Audio** to process every audio attachment on the parent item.

4. The plugin will:
   - Transcribe the audio locally, capturing word-level timestamps.
   - Detect each time you say a configured trigger phrase.
   - Try to match the next 4-6 words against the PDF text, with tolerance for hyphenation differences.
   - Expand the match to the full sentence in the PDF.
   - Create a highlight annotation on that sentence using the trigger's color.
   - Attach everything you said after the matched words as a note on the annotation.
   - End the current annotation if a long silence (longer than the configured timeout) is detected.

### Annotating live in the PDF reader

The live workflow: read your PDF and speak, with no pre-recorded file needed. Highlights are created as you go.

1. Open a PDF in Zotero's built-in reader.

2. Press the configured shortcut (**⌘/Ctrl+Shift+V** by default) or click the 🎙 button in the reader toolbar.

3. Speak a trigger phrase, pause briefly, and continue with the quote and commentary — highlights appear as you talk.

**Recording modes** (set in Preferences → Voice Annotator):

- **Toggle**: press the shortcut once to start, again to stop.
- **Push-to-talk**: hold the shortcut while speaking, release to stop.
- **Voice-activated**: press to start; annotations are created automatically on silence gaps.

While live annotation is active, a trigger word overlay appears in the top-right corner of the PDF (just below the reader toolbar). It shows the configured trigger phrases with their colors and the current status (Listening / Processing). It can be dragged, minimized, or disabled in preferences; it is hidden whenever live annotation is not running.

**Microphone backend** (macOS): live mode records through a tiny, invisible **helper app** by default. Zotero itself cannot be granted microphone access on macOS (its bundle doesn't declare it), so the plugin builds a small background helper that owns the mic permission and records without opening any windows. On first live use, macOS asks you to allow "Zotero Voice Annotator Helper" microphone access — click **Allow** (you can also check System Settings → Privacy & Security → Microphone).

The **Terminal** and **Direct** backends are available in Preferences if you prefer (Terminal routes recording through Terminal.app; Direct only works if Zotero itself has mic access).

### How trigger phrases work

Both modes share the same trigger logic. A trigger phrase is only treated as a keyword when the words immediately after it match text in the PDF. If you say a trigger phrase in passing and the following words don't match anything, it is ignored. This lets you talk naturally without every casual use of the word creating an annotation.

Multi-word triggers such as "Main Theory" or "Key Point" are supported.

### Example

The same interaction works identically in both modes. If you say:

> "Main Theory the EU has adopted a comprehensive regulatory framework and I'm thinking about how this will affect member states."

And the PDF contains the sentence:

> "The EU has adopted a comprehensive regulatory framework."

Zotero Voice Annotator will:
- Highlight that full sentence in **blue**.
- Attach a note reading: "and I'm thinking about how this will affect member states."

## Configuration

Open **Zotero Preferences → Voice Annotator** to change:

- **Trigger Words &amp; Colors**: add, remove, or edit trigger phrases and assign each a highlight color. Defaults are `Highlight` (yellow), `Main Theory` (blue), `Key Point` (red), and `Definition` (green). These apply to both audio and live modes.
- **Whisper Model**: transcription model size (`tiny`, `base`, `small`, `medium`, `large`); larger is more accurate but slower. Used by both modes. For English-only reading, the `.en` variants (e.g. `small.en`) are noticeably more accurate at the same speed.
- **Silence Timeout**: maximum silence gap (in seconds) before a spoken annotation commentary is cut off. Used by both modes.
- **Recording Mode**: how live annotation captures your voice (`Toggle`, `Push-to-talk`, `Voice-activated`).
- **Microphone Backend**: `Helper app` (recommended on macOS — a tiny invisible helper records the mic and asks for its own permission), `Terminal` (routes through Terminal.app), or `Direct` (only if Zotero itself has mic access).
- **Keyboard Shortcut**: the key combination that starts/stops live annotation (click the field, then press the keys you want).
- **Live Transcription Interval**: how often (in seconds) live audio is transcribed in the reader.
- **Live Utterance Pause**: how long you must pause (in seconds) before live mode finalizes the current annotation. Default 3s; lower it for snappier annotations, raise it if commentary after a quote is being cut off.

### Performance tips

- **Two-tier transcription**: live mode uses a fast model for interim feedback and an accurate model (your Whisper Model) to finalize each utterance, so words are responsive while the final annotation uses the best transcript.
- Silent audio is skipped automatically, so live mode doesn't burn CPU between annotations — Zotero stays responsive.
- **Accuracy vs speed**: `small` is the sweet spot on CPU. `base` is roughly 2–3× faster but noticeably less accurate; `small.en` (English only) is the best accuracy/speed trade for English reading; `medium` is too slow for live on CPU.
- **Model download**: the first use of a model downloads it; the overlay shows "Downloading …" while that happens.

### Setup & diagnostics

Preferences → Voice Annotator offers:

- **Check Setup** — verifies the Python packages (with versions), the microphone, and model cache size.
- **Test Transcription (3s)** — records ~4 seconds and shows what was transcribed.
- **Copy Diagnostics** — copies an environment report to the clipboard for support.
- **Clear Downloaded Models** — frees disk used by Whisper models (they re-download on next use).

### More settings

- **Enable/Disable** — a master switch; disables the menus and live mode.
- **Language** — auto-detect or a fixed language (improves speed and accuracy; use `.en` models for English only).
- **Annotation Tag** — tag created annotations (default `voice-annotator`).
- **Trigger import/export** — share trigger sets as JSON.
- **Overlay corner / show transcript / reset position** — customize the reader overlay; a ↶ button undoes the last annotation.
- **Live Partial Model** — the fast model used for interim words.

Note: the preferences UI is currently English-only; the Whisper `.en` models are the main localization lever. GPU acceleration uses CUDA if available; Apple Silicon runs on CPU (Metal is not yet supported).

## Building from source

```bash
cd zotero-voice-annotator
./build.sh
```

The output is `zotero-voice-annotator-1.1.0.xpi` in the project root.

## Testing

```bash
./test/run.sh
```

This generates a fixture PDF and checks the matcher (exact, fuzzy, page anchoring, the coverage rule) and the live resolution logic (trigger detection, utterance boundaries, commentary capture). Use `/usr/bin/python3` (the interpreter with `faster-whisper`/`pymupdf`).

## License

MIT