/**
 * Zotero Voice Annotator for Zotero
 * Transcribes audio files and creates PDF highlight annotations from spoken quotes.
 */

const VoiceAnnotator = {
  id: "zotero-voice-annotator@alexanderjfink.github.io",
  rootURI: null,
  menuItems: [],
  // Bump on every build: written to the profile's zva-live.log at startup so
  // it is possible to tell which build is actually running.
  buildStamp: "2026-11-15T10:38Z",
  dbgLines: [],
  dbgPath: null,
  lastAlertAt: 0,

  // Live voice annotation state
  live: {
    active: false,           // live mode engaged
    capturing: false,        // mic stream process running
    reader: null,            // Zotero reader instance
    pdfItem: null,
    pdfPath: null,
    processPromise: null,
    streamOutPath: null,
    stopFilePath: null,
    words: [],               // accumulated streamed words
    pendingTriggers: [],     // detected but not yet resolved triggers
    detectedStarts: new Set(), // word indices already detected as triggers
    scannedWords: 0,
    queue: null,             // serializes annotation work
    pollTimer: null,
    partialLine: "",
    lastRead: 0,
    streamDone: false,
    polling: false,          // guards against overlapping poll invocations
    lastAnnotationID: null,  // id of the most recent annotation (for undo)
    stickyUntil: 0,          // keep a result/failure stage on screen until then
    lastMatchError: "",      // error text reported by the matcher helper
    continuation: null,      // {annotationID, pageLabel, fromWordIndex, until}
    lastReportedIndex: 0,    // words already reported as "no trigger heard"
    lastStageText: "",       // last stage shown in the overlay
    prefObservers: [],       // Symbols to unregister on shutdown
    toolbarButtons: [],      // [{ reader, button }]
    overlayDocs: []          // iframe documents that received an overlay
  },

  // Zotero's standard annotation highlight colors
  colors: {
    yellow: "#ffd400",
    red: "#ff6666",
    green: "#5fb236",
    blue: "#2ea8e5",
    purple: "#a28ae5",
    orange: "#f19837"
  },

  defaultTriggers: [
    { phrase: "Highlight", color: "#ffd400" },
    { phrase: "Main Theory", color: "#2ea8e5" },
    { phrase: "Key Point", color: "#ff6666" },
    { phrase: "Definition", color: "#5fb236" }
  ],

  getTriggers() {
    try {
      const raw = Zotero.Prefs.get("extensions.zotero-voice-annotator.triggers", true);
      if (!raw) {
        this.log("debug", "No triggers pref set; using defaults");
        return this.defaultTriggers;
      }
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        this.log("debug", "Loaded triggers:", JSON.stringify(parsed));
        return parsed;
      }
      this.log("debug", "Triggers pref empty or invalid; using defaults");
      return this.defaultTriggers;
    } catch (e) {
      this.log("error", "Failed to parse triggers preference, using defaults:", e);
      return this.defaultTriggers;
    }
  },

  getSilenceTimeout() {
    try {
      const val = Zotero.Prefs.get("extensions.zotero-voice-annotator.silenceTimeout", true);
      const num = Number(val);
      return Number.isFinite(num) && num > 0 ? num : 5;
    } catch (e) {
      return 5;
    }
  },

  getLiveSilenceTimeout() {
    try {
      const val = Zotero.Prefs.get("extensions.zotero-voice-annotator.liveSilenceTimeout", true);
      const num = Number(val);
      return Number.isFinite(num) && num > 0 ? num : 3;
    } catch (e) {
      return 3;
    }
  },

  isEnabled() {
    try {
      return Zotero.Prefs.get("extensions.zotero-voice-annotator.enabled", true) !== false;
    } catch (e) {
      return true;
    }
  },

  getLanguage() {
    try {
      const lang = Zotero.Prefs.get("extensions.zotero-voice-annotator.language", true);
      return (lang && lang !== "auto") ? lang : null;
    } catch (e) {
      return null;
    }
  },

  getAnnotationTag() {
    try {
      return (Zotero.Prefs.get("extensions.zotero-voice-annotator.annotationTag", true) || "").trim();
    } catch (e) {
      return "";
    }
  },

  formatLogArg(a) {
    if (a && (a.message || a.stack)) {
      const parts = [];
      if (a.message) parts.push(a.message);
      if (a.stack) parts.push(a.stack);
      return parts.length > 0 ? parts.join("\n") : String(a);
    }
    if (typeof a === "string") return a;
    try {
      return JSON.stringify(a);
    } catch {
      return String(a);
    }
  },

  log(level, ...args) {
    const logLevel = Zotero.Prefs.get("extensions.zotero-voice-annotator.logLevel", true) || "info";
    const levels = { debug: 0, info: 1, warn: 2, error: 3 };
    if (levels[level] >= levels[logLevel]) {
      Zotero.debug(`[ZoteroVoiceAnnotator] ${level.toUpperCase()}: ${args.map(a => this.formatLogArg(a)).join(" ")}`);
    }
  },

  // Always-on diagnostic log for the live pipeline. Written to a file in
  // Zotero's temp directory (zva_live.log) because the debug console is not
  // available while the user is talking to the PDF reader.
  // Synchronous UTF-8 file write with the plain XPCOM stream API. Zotero's
  // putContentsAsync (OS.File) and child processes both failed silently on the
  // plugin path here, but this API is what Zotero itself uses for chrome code.
  writeTextFile(path, text) {
    const file = Components.classes["@mozilla.org/file/local;1"]
      .createInstance(Components.interfaces.nsIFile);
    file.initWithPath(path);
    const out = Components.classes["@mozilla.org/network/file-output-stream;1"]
      .createInstance(Components.interfaces.nsIFileOutputStream);
    // PR_WRONLY | PR_CREATE_FILE | PR_TRUNCATE
    out.init(file, 0x02 | 0x08 | 0x20, 0o644, 0);
    const conv = Components.classes["@mozilla.org/intl/converter-output-stream;1"]
      .createInstance(Components.interfaces.nsIConverterOutputStream);
    conv.init(out, "UTF-8", 0, 0);
    conv.writeString(text);
    conv.close();
  },

  dbg(...args) {
    const msg = args.map(a => this.formatLogArg(a)).join(" ");
    this.log("info", msg);
    try {
      this.dbgLines.push(`${new Date().toISOString()} ${msg}`);
      if (this.dbgLines.length > 500) this.dbgLines.splice(0, 100);
      this.flushDbg();
    } catch (e) {
      Zotero.debug("[ZoteroVoiceAnnotator] dbg threw: " + e);
    }
  },

  flushDbg() {
    try {
      if (!this.dbgPath) {
        const dir = Zotero.File.pathToFile(Zotero.Profile.dir);
        dir.append("zva-helper");
        if (!dir.exists()) dir.create(Components.interfaces.nsIFile.DIRECTORY_TYPE, 0o755);
        const file = dir.clone();
        file.append("zva-live.log");
        this.dbgPath = file.path;
      }
      this.writeTextFile(this.dbgPath, this.dbgLines.join("\n") + "\n");
    } catch (e) {
      Zotero.debug("[ZoteroVoiceAnnotator] live log write failed: " + e);
    }
  },

  // Show a macOS/Zotero notification card. Used to report live-mode failures
  // that would otherwise be invisible (the overlay may be hidden or reset).
  // The window the user is actually looking at. Zotero.ProgressWindow without
  // a window attaches to the library window, so its popup appeared BEHIND the
  // preferences window and behind a reader opened in its own window.
  focusedWindow() {
    try {
      const active = Services.focus && Services.focus.activeWindow;
      if (active && active.document) return active;
    } catch (e) {}
    for (const type of ["zotero:reader", "zotero:pref", "navigator:browser"]) {
      try {
        const win = Services.wm.getMostRecentWindow(type);
        if (win && win.document) return win;
      } catch (e) {}
    }
    try {
      const wins = Zotero.getMainWindows();
      return wins.length ? wins[0] : null;
    } catch (e) {
      return null;
    }
  },

  // Report a live-mode failure in Zotero's corner notification popup (the same
  // one Zotero uses for save errors), attached to the window in use. Errors get
  // the standard red cross line; a modal dialog is only the last resort if the
  // popup cannot be created at all.
  notifyLive(title, body, tone) {
    this.dbg(`NOTIFY[${tone || "info"}] ${title}${body ? " :: " + body : ""}`);
    const text = String(body || "");
    const clipped = text.length > 220 ? text.slice(0, 217) + "…" : text;
    const win = this.focusedWindow();
    // Don't stack a pile of popups when several failures happen at once.
    const now = Date.now();
    if (this.lastAlertAt && now - this.lastAlertAt < 2500) {
      this.dbg("NOTIFY suppressed (a popup was shown moments ago)");
      return false;
    }
    try {
      const pw = new Zotero.ProgressWindow({ window: win || undefined, closeOnClick: true });
      pw.changeHeadline(title || "Voice Annotator");
      pw.show();
      if (tone === "error") {
        const item = new pw.ItemProgress(null, clipped || "Failed");
        item.setError();
      } else if (clipped) {
        pw.addDescription(clipped);
      }
      pw.startCloseTimer(tone === "error" ? 12000 : 6000);
      this.lastAlertAt = now;
      this.lastNotifyOpened = true;
      this.dbg("NOTIFY popup shown");
      return true;
    } catch (e) {
      this.dbg(`NOTIFY popup failed: ${e && e.message ? e.message : e}`);
      this.log("error", "notifyLive:", e);
      try {
        Zotero.alert(win || null, title || "Voice Annotator", text || "");
        this.lastNotifyOpened = true;
        return true;
      } catch (e2) {
        return false;
      }
    }
  },

  async init({ id, version, rootURI }) {
    this.rootURI = rootURI;
    this.log("info", "Initializing Zotero Voice Annotator plugin");
    this.dbg(`INIT build=${this.buildStamp} version=${version}`);
    // Out-of-band proof of which build actually initialized (prefs.js is on
    // disk, unlike the module code in memory).
    try {
      Zotero.Prefs.set("extensions.zotero-voice-annotator.loadedBuild", `${this.buildStamp} (v${version})`, true);
    } catch (e) {}
    // After an update, confirm in the corner notification popup that this build
    // is running (and that notifications work) — once per build.
    try {
      if (Zotero.Prefs.get("extensions.zotero-voice-annotator.notifiedBuild", true) !== this.buildStamp) {
        Zotero.Prefs.set("extensions.zotero-voice-annotator.notifiedBuild", this.buildStamp, true);
        setTimeout(() => {
          try {
            this.notifyLive(`Voice Annotator ${version} loaded`, "Notifications appear here, in the corner.", "info");
          } catch (e) {}
        }, 2500);
      }
    } catch (e) {}

    // Migrate preferences saved under the old extensions.marginalvoice prefix
    await this.migrateLegacyPrefs();
    this.clearLegacyAnnotationTag();

    // Extract bundled helper script to a temp file so Python can execute it
    await this.extractHelperScript();

    // Clean up any stream orphaned by a previous crash/quit (macOS helper).
    this.killLingeringStreams().catch(() => {});

    // Register preference pane
    if (Zotero.PreferencePanes) {
      try {
        Zotero.PreferencePanes.register({
          pluginID: this.id,
          label: "Voice Annotator",
          src: this.rootURI + "chrome/content/preferences.xhtml",
          scripts: [this.rootURI + "chrome/content/preferences.js"],
          image: this.rootURI + "skin/icon-48.png"
        });
        this.log("info", "Preference pane registered");
      } catch (e) {
        this.log("error", "Failed to register preference pane:", e);
      }
    } else {
      this.log("warn", "Zotero.PreferencePanes not available");
    }

    // PDF reader integration (live voice annotation)
    this.live.queue = Promise.resolve();
    this.registerReaderIntegration();
    this.registerPrefObservers();
    this.maybeFirstRun();
  },

  // Keep overlay/reader UI in sync when relevant prefs change.
  registerPrefObservers() {
    if (!Zotero.Prefs || typeof Zotero.Prefs.registerObserver !== "function") return;
    this.live.prefObservers = this.live.prefObservers || [];
    const keys = [
      "liveShortcut", "liveShowOverlay", "liveShowTranscript", "liveOverlayCorner",
      "triggers", "livePartialModel", "liveMicBackend", "enabled"
    ];
    for (const key of keys) {
      try {
        const sym = Zotero.Prefs.registerObserver(
          "extensions.zotero-voice-annotator." + key,
          () => { try { this.refreshOverlays(); } catch (e) {} },
          true
        );
        if (sym) this.live.prefObservers.push(sym);
      } catch (e) {
        this.log("debug", "registerPrefObservers:", e.message);
      }
    }
  },

  maybeFirstRun() {
    try {
      if (Zotero.Prefs.get("extensions.zotero-voice-annotator.setupDone", true)) return;
      Zotero.Prefs.set("extensions.zotero-voice-annotator.setupDone", true, true);
      setTimeout(() => {
        try {
          const win = Zotero.getMainWindows()[0];
          if (!win) return;
          Zotero.alert(win, "Voice Annotator — Welcome",
            "Welcome! To get started:\n\n" +
            "1. Install Python packages:  pip install faster-whisper pymupdf sounddevice\n" +
            "2. Preferences → Voice Annotator → Check Setup (verifies packages + microphone)\n" +
            "3. On macOS, allow microphone access when prompted\n\n" +
            "Batch: right-click an audio attachment → Transcribe and Annotate.\n" +
            "Live: open a PDF, press the mic button or your shortcut.");
        } catch (e) {}
      }, 3000);
    } catch (e) {
      this.log("debug", "maybeFirstRun:", e.message);
    }
  },

  // One-time migration of preferences saved under the old
  // "extensions.marginalvoice." prefix when the plugin was renamed.
  legacyDefault(key) {
    const defaults = {
      transcriptionMode: "python",
      pythonPath: "",
      helperScriptPath: "",
      customCommandPath: "",
      customCommandArgs: "",
      whisperModel: "base",
      fuzzyThreshold: "0.6",
      silenceTimeout: 5,
      skipDuplicates: true,
      logLevel: "info",
      liveMode: "toggle",
      liveShortcut: "CmdOrCtrl+Shift+V",
      liveShowOverlay: true,
      liveShowTranscript: true,
      liveOverlayCorner: "top-right",
      liveFlushInterval: 2,
      livePartialModel: "base",
      liveSilenceTimeout: 3,
      liveMicBackend: "helper",
      liveOverlayPos: "",
      triggers: JSON.stringify(this.defaultTriggers)
    };
    return defaults[key];
  },

  // The plugin used to tag every annotation "voice-annotator" by default. That
  // is no longer wanted, so clear a stored value that is still the old default
  // (once; a tag the user types later is left alone).
  clearLegacyAnnotationTag() {
    const NEW = "extensions.zotero-voice-annotator.";
    try {
      if (Zotero.Prefs.get(NEW + "tagDefaultCleared", true)) return;
      const tag = String(Zotero.Prefs.get(NEW + "annotationTag", true) || "").trim().toLowerCase();
      if (tag === "voice-annotator" || tag === "voice annotator" || tag === "zotero-voice-annotator") {
        Zotero.Prefs.set(NEW + "annotationTag", "", true);
        this.log("info", "Cleared the old default annotation tag");
      }
      Zotero.Prefs.set(NEW + "tagDefaultCleared", true, true);
    } catch (e) {}
  },

  async migrateLegacyPrefs() {
    const NEW = "extensions.zotero-voice-annotator.";
    const OLD = "extensions.marginalvoice.";
    const flag = NEW + "legacyMigrated";
    try {
      if (Zotero.Prefs.get(flag, true)) return;
    } catch (e) {
      return;
    }
    const keys = [
      "transcriptionMode", "pythonPath", "helperScriptPath", "customCommandPath",
      "customCommandArgs", "whisperModel", "fuzzyThreshold", "silenceTimeout",
      "skipDuplicates", "logLevel", "liveMode", "liveShortcut", "liveShowOverlay",
      "liveFlushInterval", "liveOverlayPos", "triggers"
    ];
    let migrated = 0;
    for (const key of keys) {
      let oldVal;
      try {
        oldVal = Zotero.Prefs.get(OLD + key, true);
      } catch (e) {
        continue;
      }
      if (oldVal === undefined || oldVal === null || oldVal === "") continue;
      let newVal;
      try {
        newVal = Zotero.Prefs.get(NEW + key, true);
      } catch (e) {
        newVal = undefined;
      }
      // Only copy if the new pref is still at its default (user hasn't
      // customized it yet).
      if (newVal === this.legacyDefault(key)) {
        try {
          Zotero.Prefs.set(NEW + key, oldVal, true);
          migrated++;
        } catch (e) {
          this.log("debug", "migrateLegacyPrefs set failed for", key, e.message);
        }
      }
    }
    try {
      Zotero.Prefs.set(flag, true, true);
    } catch (e) {}
    if (migrated > 0) {
      this.log("info", `Migrated ${migrated} preference(s) from extensions.marginalvoice`);
    }
  },

  async extractHelperScript() {
    try {
      const helperURI = this.rootURI + "scripts/zaa-helper.py";
      this.log("debug", "Extracting helper script from", helperURI);
      const content = await this.readURI(helperURI);

      // Write to a persistent location (the profile's zva-helper dir), not
      // Zotero's temp directory, which gets cleaned up periodically and
      // would delete the script mid-session.
      const profileFile = Zotero.File.pathToFile(Zotero.Profile.dir);
      const helperDir = profileFile.clone();
      helperDir.append("zva-helper");
      if (!helperDir.exists()) {
        helperDir.create(Components.interfaces.nsIFile.DIRECTORY_TYPE, 0o755);
      }
      const tmpFile = helperDir.clone();
      tmpFile.append("zaa-helper.py");
      await Zotero.File.putContentsAsync(tmpFile, content);
      this.helperScriptTempPath = tmpFile.path;
      this.log("info", "Helper script extracted to", this.helperScriptTempPath);
    } catch (e) {
      this.log("error", "Failed to extract helper script:", e);
      throw e;
    }
  },

  async readURI(uri) {
    // Try modern Fetch API first
    if (typeof fetch !== "undefined") {
      try {
        const response = await fetch(uri);
        if (response.ok) return await response.text();
      } catch (e) {
        this.log("debug", "fetch failed, falling back to NetUtil:", e.message);
      }
    }

    // Fallback to NetUtil for resource:// / jar:// URIs
    const { NetUtil } = ChromeUtils.import("resource://gre/modules/NetUtil.jsm");
    return new Promise((resolve, reject) => {
      NetUtil.asyncFetch(
        {
          uri: Services.io.newURI(uri),
          loadUsingSystemPrincipal: true
        },
        (inputStream, status) => {
          if (Components.isSuccessCode(status)) {
            const data = NetUtil.readInputStreamToString(inputStream, inputStream.available());
            resolve(data);
          } else {
            reject(new Error(`Failed to read URI ${uri}: ${status}`));
          }
        }
      );
    });
  },

  shutdown() {
    this.log("info", "Shutting down Zotero Voice Annotator plugin");
    this.unregisterMenus();
    for (const sym of this.live.prefObservers || []) {
      try { Zotero.Prefs.unregisterObserver(sym); } catch (e) {}
    }
    this.live.prefObservers = [];
    // Stop any active live capture and remove reader UI
    if (this.live.active || this.live.capturing) {
      this.stopCapture(true).catch(e => this.log("warn", "Live shutdown:", e));
    }
    for (const doc of this.live.overlayDocs) {
      try {
        const el = doc.getElementById("zva-overlay");
        if (el && el.parentNode) el.parentNode.removeChild(el);
      } catch (e) {}
    }
    this.live.overlayDocs = [];
    this.live.toolbarButtons = [];
  },

  onMainWindowLoad({ window }) {
    this.registerMenus(window);
  },

  onMainWindowUnload({ window }) {
    // Cleanup handled by Zotero.MenuManager or manual removal
  },

  registerMenus(window) {
    const doc = window.document;
    const itemMenu = doc.getElementById("zotero-itemmenu");
    if (!itemMenu) return;

    // Idempotent: remove any existing Zotero Voice Annotator menu items first
    const existingIds = ["zva-separator", "zva-annotate-one", "zva-annotate-all"];
    for (const id of existingIds) {
      const existing = doc.getElementById(id);
      if (existing && existing.parentNode) {
        existing.parentNode.removeChild(existing);
      }
    }

    // Separator
    const sep = doc.createXULElement("menuseparator");
    sep.id = "zva-separator";
    itemMenu.appendChild(sep);
    this.menuItems.push(sep);

    // Single-item action: right-click on an audio attachment
    const annotateOne = doc.createXULElement("menuitem");
    annotateOne.id = "zva-annotate-one";
    annotateOne.setAttribute("label", "Voice Annotator: Transcribe and Annotate");
    annotateOne.addEventListener("command", () => this.handleTranscribeCommand(window, false));
    itemMenu.appendChild(annotateOne);
    this.menuItems.push(annotateOne);

    // Bulk action: right-click on a source (or selection with multiple audio attachments)
    const annotateAll = doc.createXULElement("menuitem");
    annotateAll.id = "zva-annotate-all";
    annotateAll.setAttribute("label", "Voice Annotator: Transcribe and Annotate All");
    annotateAll.addEventListener("command", () => this.handleTranscribeCommand(window, true));
    itemMenu.appendChild(annotateAll);
    this.menuItems.push(annotateAll);

    // Show/hide based on selection
    const onPopupShowing = () => {
      const items = window.ZoteroPane.getSelectedItems();
      const directAudio = items.filter(item => this.isAudioAttachment(item));
      const allAudio = this.getAudioAttachmentsFromItems(items);
      const sourceAudioCount = allAudio.length - directAudio.length;
      const hasSourceWithAudio = sourceAudioCount > 0;

      annotateOne.hidden = directAudio.length === 0;
      annotateAll.hidden = !hasSourceWithAudio && directAudio.length <= 1;
      const anyVisible = !annotateOne.hidden || !annotateAll.hidden;
      sep.hidden = !anyVisible;
    };

    // Remove any previously attached listener to avoid duplicates on reload
    if (itemMenu._mvPopupShowingHandler) {
      itemMenu.removeEventListener("popupshowing", itemMenu._mvPopupShowingHandler);
    }
    itemMenu._mvPopupShowingHandler = onPopupShowing;
    itemMenu.addEventListener("popupshowing", onPopupShowing);
  },

  unregisterMenus() {
    // Remove menu elements from all windows by ID
    const ids = ["zva-separator", "zva-annotate-one", "zva-annotate-all"];
    for (const win of Zotero.getMainWindows()) {
      const doc = win.document;
      for (const id of ids) {
        const elem = doc.getElementById(id);
        if (elem && elem.parentNode) {
          elem.parentNode.removeChild(elem);
        }
      }
    }
    this.menuItems = [];
  },

  // ---------------------------------------------------------------
  // Live Voice Annotation
  // ---------------------------------------------------------------

  registerReaderIntegration() {
    if (!Zotero.Reader || typeof Zotero.Reader.registerEventListener !== "function") {
      this.log("warn", "Zotero.Reader.registerEventListener unavailable; live annotation disabled");
      return;
    }
    this.log("info", "Registering PDF reader integration (live voice annotation)");
    Zotero.Reader.registerEventListener("renderToolbar", (event) => {
      if (!event.reader || event.reader.type !== "pdf") return;
      try {
        // Toolbar button (documented append() path)
        const button = this.createToolbarButton(event.reader, event.doc);
        if (button && typeof event.append === "function") {
          event.append(button);
        }
        // Shortcut handler lives in the reader iframe document so it is
        // available even before live mode starts. The overlay is created
        // on demand in enterLive().
        this.attachShortcutHandler(event.reader, event.doc);
      } catch (e) {
        this.log("error", "renderToolbar injection failed:", e);
      }
    }, this.id);
  },

  createToolbarButton(reader, doc) {
    if (doc.getElementById("zva-toggle-button")) return null;
    const button = doc.createElement("button");
    button.id = "zva-toggle-button";
    button.className = "toolbar-button";
    button.title = "Voice Annotator: Live Voice Annotation";
    button.textContent = "🎙";
    button.style.fontSize = "13px";
    button.style.cursor = "pointer";
    button.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      this.toggleLive(reader);
    });
    this.live.toolbarButtons.push({ reader, button });
    return button;
  },

  createLiveOverlay(reader, doc) {
    if (!doc || !doc.body) return null;
    if (Zotero.Prefs.get("extensions.zotero-voice-annotator.liveShowOverlay", true) === false) return null;
    const existing = doc.getElementById("zva-overlay");
    if (existing) {
      existing.style.display = "";
      this.renderOverlayTriggers(existing, doc);
      this.updateLiveOverlayStatus(doc, "listening");
      return existing;
    }

    const overlay = doc.createElement("div");
    overlay.id = "zva-overlay";
    overlay.style.cssText =
      "position: fixed; z-index: 99999; width: 220px; background: rgba(255,255,255,0.96);" +
      "border: 1px solid #bbb; border-radius: 6px; box-shadow: 0 2px 10px rgba(0,0,0,0.25);" +
      "font-family: -apple-system, 'Segoe UI', sans-serif; font-size: 12px; color: #333;" +
      "user-select: none; -moz-window-dragging: no-drag;";

    const header = doc.createElement("div");
    header.id = "zva-overlay-header";
    header.style.cssText =
      "display: flex; align-items: center; justify-content: space-between; padding: 5px 8px;" +
      "background: #2c3e50; color: #fff; border-radius: 5px 5px 0 0; cursor: move; font-weight: 600;" +
      "-moz-window-dragging: no-drag;";
    const title = doc.createElement("span");
    title.textContent = "Voice Annotator";
    const minimize = doc.createElement("button");
    minimize.textContent = "–";
    minimize.title = "Minimize";
    minimize.style.cssText =
      "background: transparent; color: #fff; border: none; cursor: pointer; font-size: 14px; line-height: 1;";
    const undo = doc.createElement("button");
    undo.textContent = "↶";
    undo.title = "Undo last annotation";
    undo.style.cssText =
      "background: transparent; color: #fff; border: none; cursor: pointer; font-size: 13px; line-height: 1; margin-right: 6px;";
    undo.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      this.undoLastAnnotation();
    });
    const btns = doc.createElement("span");
    btns.style.cssText = "display: flex; align-items: center;";
    btns.appendChild(undo);
    btns.appendChild(minimize);
    header.appendChild(title);
    header.appendChild(btns);

    const status = doc.createElement("div");
    status.id = "zva-overlay-status";
    status.style.cssText = "padding: 4px 8px; font-weight: 600; border-bottom: 1px solid #eee;";
    status.textContent = "Listening…";

    const transcript = doc.createElement("div");
    transcript.id = "zva-overlay-transcript";
    transcript.style.cssText =
      "padding: 4px 8px; font-style: italic; color: #555; border-bottom: 1px solid #eee; max-height: 54px; overflow: hidden; display: none;";

    const searchLine = doc.createElement("div");
    searchLine.id = "zva-overlay-search";
    searchLine.style.cssText =
      "padding: 3px 8px; font-size: 11px; color: #2c3e50; border-bottom: 1px solid #eee; display: none; word-break: break-word;";
    const commentLine = doc.createElement("div");
    commentLine.id = "zva-overlay-comment";
    commentLine.style.cssText =
      "padding: 3px 8px; font-size: 11px; color: #444; border-bottom: 1px solid #eee; display: none; word-break: break-word; font-style: italic;";
    const matchLine = doc.createElement("div");
    matchLine.id = "zva-overlay-match";
    matchLine.style.cssText =
      "padding: 3px 8px; font-size: 11px; color: #23663a; border-bottom: 1px solid #eee; display: none; word-break: break-word;";

    const list = doc.createElement("div");
    list.id = "zva-overlay-triggers";
    list.style.cssText = "padding: 6px 8px; max-height: 180px; overflow-y: auto;";

    overlay.appendChild(header);
    overlay.appendChild(status);
    overlay.appendChild(transcript);
    overlay.appendChild(searchLine);
    overlay.appendChild(commentLine);
    overlay.appendChild(matchLine);
    overlay.appendChild(list);
    doc.body.appendChild(overlay);
    if (!this.live.overlayDocs.includes(doc)) this.live.overlayDocs.push(doc);

    this.positionOverlay(overlay, doc);
    this.renderOverlayTriggers(overlay, doc);
    this.updateLiveOverlayStatus(doc, "listening");

    minimize.addEventListener("click", () => {
      const collapsed = overlay.dataset.collapsed === "true";
      overlay.dataset.collapsed = String(!collapsed);
      list.style.display = collapsed ? "" : "none";
      status.style.display = collapsed ? "" : "none";
      minimize.textContent = collapsed ? "–" : "+";
      overlay.style.width = collapsed ? "220px" : "130px";
    });

    this.makeDraggable(header, overlay, doc);
    return overlay;
  },

  positionOverlay(overlay, doc) {
    const pos = this.getOverlayPos();
    if (pos && typeof pos.x === "number") {
      overlay.style.right = "auto";
      overlay.style.bottom = "auto";
      overlay.style.left = pos.x + "px";
      overlay.style.top = pos.y + "px";
      return;
    }
    // Default to the configured corner of the PDF view.
    let toolbarH = 41;
    try {
      const toolbar = doc && doc.querySelector(".toolbar");
      if (toolbar) {
        const h = toolbar.getBoundingClientRect().height;
        if (h > 0) toolbarH = h;
      }
    } catch (e) {}
    let corner = "top-right";
    try {
      corner = Zotero.Prefs.get("extensions.zotero-voice-annotator.liveOverlayCorner", true) || "top-right";
    } catch (e) {}
    const top = (toolbarH + 5) + "px";
    overlay.style.top = corner.startsWith("top") ? top : "auto";
    overlay.style.bottom = corner.startsWith("bottom") ? "16px" : "auto";
    overlay.style.left = corner.endsWith("left") ? "16px" : "auto";
    overlay.style.right = corner.endsWith("right") ? "16px" : "auto";
  },

  // Show the most recent recognized words in the overlay (if enabled).
  updateOverlayTranscript(text) {
    const doc = this.getReaderDoc(this.live.reader);
    if (!doc) return;
    try {
      const el = doc.getElementById("zva-overlay-transcript");
      if (!el) return;
      const show = Zotero.Prefs.get("extensions.zotero-voice-annotator.liveShowTranscript", true) !== false;
      if (!show || !text) {
        el.style.display = "none";
        return;
      }
      el.style.display = "";
      el.textContent = text;
    } catch (e) {}
  },

  // Set the overlay status to a specific processing stage. Passing stickyMs
  // keeps the message on screen (a result or failure) instead of letting the
  // next idle update replace it immediately with "Listening…".
  setOverlayStage(doc, text, color, stickyMs) {
    try {
      const el = doc && doc.getElementById("zva-overlay-status");
      if (!el) return;
      el.textContent = text;
      el.style.color = color || "#e67e22";
      el.style.fontWeight = stickyMs ? "700" : "600";
      this.live.lastStageText = text;
      this.live.stickyUntil = stickyMs ? Date.now() + stickyMs : 0;
    } catch (e) {}
  },

  // Set one of the detail lines ("search" or "comment") to a label + text.
  updateOverlayField(doc, field, label, text, color) {
    try {
      const el = doc && doc.getElementById("zva-overlay-" + field);
      if (!el) return;
      if (!text) {
        el.style.display = "none";
        el.textContent = "";
        return;
      }
      el.style.display = "";
      el.textContent = label + ": " + text;
      if (color) el.style.color = color;
    } catch (e) {}
  },

  // Re-apply overlay preferences (triggers, position, visibility, transcript)
  // to all open readers without reopening them.
  refreshOverlays() {
    for (const tb of this.live.toolbarButtons) {
      try {
        const doc = this.getReaderDoc(tb.reader);
        if (!doc) continue;
        const show = Zotero.Prefs.get("extensions.zotero-voice-annotator.liveShowOverlay", true) !== false;
        const overlay = doc.getElementById("zva-overlay");
        if (!show) {
          if (overlay && overlay.parentNode) overlay.parentNode.removeChild(overlay);
          continue;
        }
        const ov = overlay || this.createLiveOverlay(tb.reader, doc);
        if (ov) {
          this.renderOverlayTriggers(ov, doc);
          this.positionOverlay(ov, doc);
        }
      } catch (e) {
        this.log("debug", "refreshOverlays:", e.message);
      }
    }
  },

  async undoLastAnnotation() {
    const id = this.live.lastAnnotationID;
    if (!id) {
      this.log("info", "Undo: no recent annotation");
      return;
    }
    try {
      const item = Zotero.Items.get(id);
      if (item) {
        await item.eraseTx();
        this.log("info", "Undo: removed annotation", id);
      }
      this.live.lastAnnotationID = null;
    } catch (e) {
      this.log("error", "Undo failed:", e);
    }
  },

  getOverlayPos() {
    try {
      const raw = Zotero.Prefs.get("extensions.zotero-voice-annotator.liveOverlayPos", true);
      if (!raw) return null;
      const pos = JSON.parse(raw);
      return (pos && typeof pos.x === "number" && typeof pos.y === "number") ? pos : null;
    } catch (e) {
      return null;
    }
  },

  setOverlayPos(pos) {
    try {
      Zotero.Prefs.set("extensions.zotero-voice-annotator.liveOverlayPos", JSON.stringify(pos), true);
    } catch (e) {
      this.log("debug", "setOverlayPos:", e.message);
    }
  },

  makeDraggable(header, overlay, doc) {
    let dragging = false;
    let startX = 0, startY = 0, origX = 0, origY = 0;

    header.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      dragging = true;
      startX = e.clientX;
      startY = e.clientY;
      const rect = overlay.getBoundingClientRect();
      origX = rect.left;
      origY = rect.top;
      e.preventDefault();
      e.stopPropagation();
    });

    const onMove = (e) => {
      if (!dragging) return;
      const win = doc.defaultView;
      let dx = e.clientX - startX;
      let dy = e.clientY - startY;
      // Keep the overlay fully inside the iframe viewport
      const rect = overlay.getBoundingClientRect();
      let left = origX + dx;
      let top = origY + dy;
      if (win) {
        left = Math.min(Math.max(0, left), Math.max(0, win.innerWidth - rect.width));
        top = Math.min(Math.max(0, top), Math.max(0, win.innerHeight - rect.height));
      }
      overlay.style.right = "auto";
      overlay.style.left = left + "px";
      overlay.style.top = top + "px";
    };

    const onUp = () => {
      if (!dragging) return;
      dragging = false;
      const rect = overlay.getBoundingClientRect();
      this.setOverlayPos({ x: Math.round(rect.left), y: Math.round(rect.top) });
    };

    doc.defaultView.addEventListener("mousemove", onMove);
    doc.defaultView.addEventListener("mouseup", onUp);
  },

  renderOverlayTriggers(overlay, doc) {
    const list = overlay.querySelector("#zva-overlay-triggers");
    if (!list) return;
    list.textContent = "";
    const triggers = this.getTriggers();
    for (const t of triggers) {
      const row = doc.createElement("div");
      row.style.cssText = "display: flex; align-items: center; margin: 2px 0;";
      const swatch = doc.createElement("span");
      swatch.style.cssText = `display: inline-block; width: 12px; height: 12px; border-radius: 2px; margin-right: 6px; flex: none; background: ${t.color || "#ffd400"};`;
      const label = doc.createElement("span");
      label.textContent = t.phrase;
      row.appendChild(swatch);
      row.appendChild(label);
      list.appendChild(row);
    }
  },

  updateLiveOverlayStatus(doc, status) {
    try {
      const overlay = doc && doc.getElementById("zva-overlay");
      const el = overlay && overlay.querySelector("#zva-overlay-status");
      if (!el) return;
      // A sticky result/failure message wins until it expires, so the user can
      // read what happened after the utterance finished.
      if (this.live.stickyUntil && Date.now() < this.live.stickyUntil
          && (status === "listening" || status === "idle")) {
        return;
      }
      this.live.stickyUntil = 0;
      const map = {
        idle: ["Idle", "#888"],
        loading: ["Loading model…", "#3498db"],
        listening: ["Listening…", "#2ecc71"],
        processing: ["Processing…", "#e67e22"],
        error: ["Error", "#e74c3c"]
      };
      const [text, color] = map[status] || map.idle;
      el.textContent = text;
      el.style.color = color;
      el.style.fontWeight = "600";
    } catch (e) {
      // Dead object: ignore.
    }
  },

  updateLiveOverlayForReader(reader, status) {
    const doc = this.getReaderDoc(reader);
    if (doc) this.updateLiveOverlayStatus(doc, status);
  },

  getReaderDoc(reader) {
    if (!reader) return null;
    try {
      const win = reader._iframeWindow;
      return (win && win.document) || null;
    } catch (e) {
      return null; // dead object (reader closed)
    }
  },

  // Current PDF page the user is viewing (0-based), so matches anchor to the
  // page they're actually reading instead of anywhere in the document.
  getCurrentReaderPage(reader) {
    try {
      // The pdf.js viewer lives on the internal reader's primary view iframe.
      const views = [
        reader && reader._internalReader && reader._internalReader._primaryView && reader._internalReader._primaryView._iframeWindow,
        reader && reader._primaryView && reader._primaryView._iframeWindow,
        reader && reader._iframeWindow
      ];
      for (const win of views) {
        if (win && win.PDFViewerApplication && win.PDFViewerApplication.pdfViewer) {
          const n = win.PDFViewerApplication.pdfViewer.currentPageNumber;
          if (typeof n === "number" && n > 0) return n - 1;
        }
      }
    } catch (e) {}
    return undefined;
  },

  attachShortcutHandler(reader, doc) {
    if (!doc || doc._mvShortcutAttached) return;
    doc._mvShortcutAttached = true;

    doc.addEventListener("keydown", (e) => {
      if (e.repeat) return;
      // Re-read the pref each time so shortcut changes apply without reopening.
      const shortcut = this.parseShortcut(this.getLiveShortcut());
      if (!shortcut) return;
      const t = e.target;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      if (!this.matchesShortcut(e, shortcut)) return;
      e.preventDefault();
      e.stopPropagation();
      const mode = this.getLiveMode();
      if (mode === "push") {
        this.startCaptureForReader(reader);
      } else {
        this.toggleLive(reader);
      }
    }, true);

    doc.addEventListener("keyup", (e) => {
      const shortcut = this.parseShortcut(this.getLiveShortcut());
      if (!shortcut) return;
      const t = e.target;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      if (!this.matchesShortcut(e, shortcut)) return;
      if (this.getLiveMode() === "push") {
        this.stopCaptureForReader(reader, false);
      }
    }, true);
  },

  getLiveMode() {
    return Zotero.Prefs.get("extensions.zotero-voice-annotator.liveMode", true) || "toggle";
  },

  getLiveShortcut() {
    return Zotero.Prefs.get("extensions.zotero-voice-annotator.liveShortcut", true) || "CmdOrCtrl+Shift+V";
  },

  parseShortcut(str) {
    if (!str) return null;
    const parts = str.split("+").map(s => s.trim()).filter(Boolean);
    if (parts.length === 0) return null;
    const key = parts.pop();
    return { key: this.canonicalKey(key), mods: parts };
  },

  canonicalKey(k) {
    if (!k) return null;
    if (k === " " || k.toLowerCase() === "space") return "SPACE";
    return k.toUpperCase();
  },

  matchesShortcut(e, parsed) {
    if (!parsed) return false;
    const modsOK = parsed.mods.every(m => {
      if (m === "CmdOrCtrl" || m === "CmdCtrl") return e.metaKey || e.ctrlKey;
      if (m === "Ctrl" || m === "Control") return e.ctrlKey;
      if (m === "Cmd" || m === "Meta") return e.metaKey;
      if (m === "Alt" || m === "Option") return e.altKey;
      if (m === "Shift") return e.shiftKey;
      return false;
    });
    if (!modsOK) return false;
    const key = this.canonicalKey(e.key);
    return key !== null && key === parsed.key;
  },

  async toggleLive(reader) {
    try {
      if (this.live.active) {
        if (this.live.reader !== reader) {
          // Live is running in another reader; stop it there first
          await this.exitLive();
          await this.enterLive(reader);
        } else {
          await this.exitLive();
        }
      } else {
        await this.enterLive(reader);
      }
    } catch (err) {
      this.log("error", "toggleLive error:", err);
      this.updateLiveOverlayForReader(reader, "error");
    }
  },

  async enterLive(reader) {
    if (!this.isEnabled()) {
      const win = Zotero.getMainWindows()[0];
      Zotero.alert(win, "Voice Annotator", "The plugin is disabled. Enable it in Preferences → Voice Annotator.");
      return;
    }
    if (!reader || !reader.itemID) {
      const win = Zotero.getMainWindows()[0];
      Zotero.alert(win, "Voice Annotator", "Open a PDF in the reader to start live annotation.");
      return;
    }
    if (this.live.active) return;
    this.live.reader = reader;
    this.live.pdfItem = Zotero.Items.get(reader.itemID);
    if (!this.live.pdfItem) throw new Error("Cannot resolve PDF item.");
    this.live.pdfPath = await this.live.pdfItem.getFilePathAsync();
    if (!this.live.pdfPath) throw new Error("Cannot access PDF file path.");
    this.live.active = true;
    this.log("info", "Live voice annotation started for item", reader.itemID);
    this.setToolbarState(true);
    // Show the trigger/status overlay only while live mode is active
    const doc = this.getReaderDoc(reader);
    if (doc) this.createLiveOverlay(reader, doc);
    this.updateLiveOverlayForReader(reader, "listening");
    await this.startCapture();
  },

  async exitLive() {
    if (!this.live.active && !this.live.capturing) return;
    await this.stopCapture(true);
  },

  async startCaptureForReader(reader) {
    try {
      if (this.live.active && this.live.reader !== reader) {
        await this.exitLive();
      }
      if (this.live.active) {
        await this.startCapture();
      } else {
        await this.enterLive(reader);
      }
    } catch (e) {
      this.log("error", "startCaptureForReader:", e);
    }
  },

  async stopCaptureForReader(reader, final) {
    try {
      await this.stopCapture(final);
    } catch (e) {
      this.log("error", "stopCaptureForReader:", e);
    }
  },

  async killLingeringStreams() {
    if (!Zotero.isMac) return;
    try {
      // pkill exits 1 when nothing matches (no throw via runCommandAsync).
      await this.runCommandAsync("/usr/bin/pkill", ["-f", "zaa-helper.py stream"]).catch(() => {});
    } catch (e) {}
    await Zotero.Promise.delay(200);
  },

  async startCapture() {
    if (this.live.capturing) return;
    const backend = this.getLiveMicBackend();
    const model = Zotero.Prefs.get("extensions.zotero-voice-annotator.whisperModel", true) || "base";
    const flushInterval = Number(Zotero.Prefs.get("extensions.zotero-voice-annotator.liveFlushInterval", true)) || 2;

    const tmpDir = Zotero.getTempDirectory();
    const outFile = tmpDir.clone();
    outFile.append("zva_stream_" + Zotero.Utilities.randomString(8) + ".jsonl");
    const stopFile = tmpDir.clone();
    stopFile.append("zva_stop_" + Zotero.Utilities.randomString(8) + ".txt");

    this.live.streamOutPath = outFile.path;
    this.live.stopFilePath = stopFile.path;
    this.live.partialLine = "";
    this.live.lastRead = 0;
    this.live.streamDone = false;
    this.live.streamReady = false;
    this.live.readyAlerted = false;
    this.live.lastWordTime = Date.now();

    this.log("info", "Live stream output file:", outFile.path);
    // A previous stream may still be running (after a crash, or if it never
    // received its stop file). The helper (LaunchServices) backend won't
    // relaunch an app that is already running, so a lingering stream would
    // make every new session silently fail to start. Kill any orphans first.
    await this.killLingeringStreams();
    this.live.capturing = true;
    // Live diagnostic log: zva-helper/zva-live.log in the Zotero profile.
    // Keep earlier lines (e.g. the INIT build line) at the top.
    this.dbgLines.push(`=== live session ${new Date().toISOString()} ===`);
    this.dbg(`START pdf="${this.live.pdfPath}" model=${model} flush=${flushInterval}`);
    this.flushDbg();

    try {
      if (backend === "helper") {
        await this.spawnStreamViaHelper(model, flushInterval);
      } else if (backend === "terminal") {
        await this.spawnStreamViaTerminal(model, flushInterval);
      } else {
        await this.spawnStreamDirect(model, flushInterval);
      }
    } catch (err) {
      this.live.capturing = false;
      this.alertLiveError("Could not start the microphone stream:\n\n" + (err.message || String(err)) + "\n\nSee Tools → Developer → Debug Output Logging for details.");
      return;
    }

    if (this.live.pollTimer) clearInterval(this.live.pollTimer);
    this.live.pollTimer = setInterval(() => {
      this.pollStreamOutput().catch(e => this.log("debug", "poll error:", e.message));
    }, 300);

    // If "ready" never arrives (slow model load, missing mic permission, or
    // automation not approved), surface guidance so the user isn't left staring
    // at a silent overlay.
    if (this.live.readyTimer) clearTimeout(this.live.readyTimer);
    this.live.readyTimer = setTimeout(() => {
      if (!this.live.streamReady && this.live.capturing && !this.live.readyAlerted) {
        this.live.readyAlerted = true;
        this.alertLiveError(
          "Live capture is still starting...\n\n" +
          "If this is the first run, Whisper may be downloading/loading the model (this can take a minute).\n\n" +
          "If nothing happens after that, a permission may be missing:\n\n" +
          this.permissionHelpText(backend)
        );
      }
    }, 60000);
  },

  buildStreamArgv(model, flushInterval) {
    const helperPath = this.getHelperScriptPath();
    const partial = Zotero.Prefs.get("extensions.zotero-voice-annotator.livePartialModel", true) || "base";
    const args = [
      helperPath, "stream",
      "--model", partial,
      "--final-model", model,
      "--flush-interval", String(flushInterval),
      "--pause", String(this.getLiveSilenceTimeout()),
      "--stop-file", this.live.stopFilePath,
      "--output-file", this.live.streamOutPath
    ];
    const lang = this.getLanguage();
    if (lang) args.push("--language", lang);
    return args;
  },

  async spawnStreamDirect(model, flushInterval) {
    const pythonPath = this.getPythonPath();
    const args = this.buildStreamArgv(model, flushInterval);
    this.log("info", "Starting live capture (direct):", pythonPath, args.join(" "));
    this.live.processPromise = this.runCommandAsync(pythonPath, args);
    this.live.processPromise.catch(e => this.log("warn", "Live stream process error:", e.message));
  },

  async spawnStreamViaTerminal(model, flushInterval) {
    const pythonPath = this.getPythonPath();
    const sq = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
    const argv = [pythonPath, ...this.buildStreamArgv(model, flushInterval)];
    const cmd = argv.map(sq).join(" ") + " >/dev/null 2>&1; exit";

    // Escape for the AppleScript double-quoted string
    const asEsc = cmd.replace(/\\/g, "\\\\").replace(/"/g, "\\\"");
    const script = [
      'tell application "Terminal"',
      '  set w to do script "' + asEsc + '"',
      '  delay 1',
      '  try',
      '    set visible of w to false',
      '  end try',
      'end tell'
    ].join("\n");

    this.log("info", "Starting live capture (Terminal backend)");
    this.live.processPromise = this.runCommandAsync("/usr/bin/osascript", ["-e", script]);
    this.live.processPromise.catch(e => this.log("warn", "osascript error:", e.message));
    // osascript returns quickly (the Python stream keeps running in Terminal).
    // If it failed, the most likely cause is Automation permission.
    this.live.processPromise.then(exitCode => {
      if (!this.live.streamReady && exitCode !== 0 && this.live.capturing && !this.live.readyAlerted) {
        this.live.readyAlerted = true;
        this.alertLiveError(
          "Could not launch the microphone in Terminal.\n\n" + this.permissionHelpText("terminal")
        );
      }
    });
  },

  getLiveMicBackend() {
    const backend = Zotero.Prefs.get("extensions.zotero-voice-annotator.liveMicBackend", true) || "helper";
    // The helper/.app and Terminal backends are macOS-only; elsewhere record
    // directly by spawning the Python stream.
    if (!Zotero.isMac && (backend === "helper" || backend === "terminal")) {
      return "direct";
    }
    return backend;
  },

  // Runs the Python helper's "doctor" command and shows a setup report.
  async checkSetup() {
    try {
      const pythonPath = this.getPythonPath();
      const helperPath = this.getHelperScriptPath();
      const tmpFile = Zotero.getTempDirectory();
      tmpFile.append("zva_doctor.json");
      tmpFile.createUnique(Components.interfaces.nsIFile.NORMAL_FILE_TYPE, 0o666);
      await this.runCommand(pythonPath, [helperPath, "doctor", "--output", tmpFile.path]);
      const output = await Zotero.File.getContentsAsync(tmpFile);
      tmpFile.remove(false);
      const report = JSON.parse(output);
      const lines = ["Dependencies:"];
      for (const [name, ok] of Object.entries(report.dependencies || {})) {
        lines.push(`  ${ok ? "✓" : "✗"} ${name}`);
      }
      const mic = report.microphone || {};
      lines.push("");
      if (mic.available) {
        lines.push(`Microphone: ✓ (${(mic.input_devices || []).length} input device(s))`);
      } else {
        lines.push("Microphone: ✗ " + (mic.error || "no input device found"));
      }
      if (report.versions && Object.keys(report.versions).length) {
        lines.push("");
        lines.push("Versions: " + Object.entries(report.versions).map(([k, v]) => `${k} ${v}`).join(", "));
      }
      if (report.cache && report.cache.size_mb !== undefined) {
        lines.push(`Model cache: ${report.cache.size_mb} MB`);
      }
      lines.push("");
      lines.push(report.ok ? "Looks good." : "Install missing Python packages: pip install faster-whisper pymupdf sounddevice");
      const win = Zotero.getMainWindows()[0];
      if (win) Zotero.alert(win, "Voice Annotator — Setup Check", lines.join("\n"));
      this.log("info", "Setup check:", JSON.stringify(report));
    } catch (e) {
      this.log("error", "Setup check failed:", e);
      const win = Zotero.getMainWindows()[0];
      if (win) Zotero.alert(win, "Voice Annotator — Setup Check", "Setup check failed:\n\n" + (e.message || String(e)));
    }
  },

  async testTranscription() {
    const win = Zotero.getMainWindows()[0];
    const info = (m) => { if (win) Zotero.alert(win, "Voice Annotator — Transcription Test", m); };
    try {
      if (this.live.capturing) { info("Stop live annotation first."); return; }
      const pythonPath = this.getPythonPath();
      const model = Zotero.Prefs.get("extensions.zotero-voice-annotator.whisperModel", true) || "base";
      const tmp = Zotero.getTempDirectory();
      const outFile = tmp.clone(); outFile.append("zva_test_" + Zotero.Utilities.randomString(6) + ".jsonl");
      const stopFile = tmp.clone(); stopFile.append("zva_test_stop_" + Zotero.Utilities.randomString(6) + ".txt");
      const savedOut = this.live.streamOutPath, savedStop = this.live.stopFilePath;
      this.live.streamOutPath = outFile.path; this.live.stopFilePath = stopFile.path;
      const args = this.buildStreamArgv(model, 2);
      this.live.streamOutPath = savedOut; this.live.stopFilePath = savedStop;

      const backend = this.getLiveMicBackend();
      let processPromise;
      if (backend === "helper") {
        const appPath = await this.ensureMicHelper();
        await Zotero.File.putContentsAsync(Zotero.File.pathToFile(this.getMicHelperCommandPath()), [pythonPath, ...args].join("\n"));
        processPromise = this.runCommandAsync("/bin/sh", ["-c", "/usr/bin/open " + this.escapeShellArg(appPath) + " >/dev/null 2>&1"]);
      } else {
        processPromise = this.runCommandAsync(pythonPath, args);
      }
      processPromise.catch(() => {});
      await Zotero.Promise.delay(4500);
      await Zotero.File.putContentsAsync(Zotero.File.pathToFile(stopFile.path), "stop");
      await Zotero.Promise.delay(4500);
      let transcript = "";
      try {
        const text = await Zotero.File.getContentsAsync(outFile.path);
        for (const line of text.split("\n")) {
          if (!line.trim()) continue;
          const o = JSON.parse(line);
          if (o.type === "utterance" && Array.isArray(o.words)) {
            transcript += (transcript ? " " : "") + o.words.map(w => w.word).join(" ");
          } else if (o.type === "error") {
            transcript += "\nERROR: " + o.error;
          }
        }
      } catch (e) { /* no output */ }
      try { outFile.remove(false); } catch (e) {}
      try { stopFile.remove(false); } catch (e) {}
      info(transcript ? "Heard: " + transcript : "No speech detected in ~4 seconds. Check the microphone via Check Setup.");
    } catch (e) {
      info("Test failed: " + (e.message || String(e)));
    }
  },

  // Preference-pane button: proves this Zotero shows the standard error
  // notification, and reports into the live log whether it did.
  testNotification() {
    let win = null;
    let winType = "none";
    let opened = null;
    try {
      win = this.focusedWindow();
      if (win && win.document && win.document.documentElement) {
        winType = win.document.documentElement.getAttribute("windowtype") || win.location?.href || "?";
      }
      this.notifyLive(
        "Voice Annotator: test notification",
        "This is what a missed quote looks like. If you can see this, notifications work.",
        "error"
      );
      opened = this.lastNotifyOpened;
    } catch (e) {
      return "Notification failed: " + (e && e.message ? e.message : e);
    }
    return `Notification requested in "${winType}" (${opened ? "shown" : "failed"}) at ${new Date().toLocaleTimeString()}.`;
  },

  async copyDiagnostics() {
    try {
      const pythonPath = this.getPythonPath();
      const helperPath = this.getHelperScriptPath();
      const tmpFile = Zotero.getTempDirectory();
      tmpFile.append("zva_diag.json");
      tmpFile.createUnique(Components.interfaces.nsIFile.NORMAL_FILE_TYPE, 0o666);
      await this.runCommand(pythonPath, [helperPath, "doctor", "--output", tmpFile.path]);
      const output = await Zotero.File.getContentsAsync(tmpFile);
      tmpFile.remove(false);
      const logTail = (this.dbgLines || []).slice(-40).join("\n");
      const header = `Voice Annotator diagnostics\nPython: ${pythonPath}\nHelper: ${helperPath}\nPlatform: ${Zotero.isMac ? "macOS" : Zotero.isWin ? "Windows" : "Linux"}\nLive log: ${this.dbgPath || "(none yet)"}\n\n`;
      const text = header + output + (logTail ? `\n\n--- recent live log ---\n${logTail}` : "");
      const clipboard = Components.classes["@mozilla.org/widget/clipboardhelper;1"]
        .getService(Components.interfaces.nsIClipboardHelper);
      clipboard.copyString(text);
      const win = Zotero.getMainWindows()[0];
      if (win) Zotero.alert(win, "Voice Annotator", "Diagnostics copied to the clipboard.");
    } catch (e) {
      const win = Zotero.getMainWindows()[0];
      if (win) Zotero.alert(win, "Voice Annotator", "Could not gather diagnostics: " + (e.message || String(e)));
    }
  },

  async clearModels() {
    const win = Zotero.getMainWindows()[0];
    if (win && !win.confirm("Delete all downloaded Whisper models? They will be re-downloaded on next use.")) return;
    try {
      const dirs = Components.classes["@mozilla.org/file/directory_service;1"]
        .getService(Components.interfaces.nsIProperties).get("Home", Components.interfaces.nsIFile);
      dirs.append(".cache");
      dirs.append("huggingface");
      dirs.append("hub");
      if (!dirs.exists()) return;
      const entries = dirs.directoryEntries;
      const toRemove = [];
      while (entries.hasMoreElements()) {
        const entry = entries.getNext().QueryInterface(Components.interfaces.nsIFile);
        if (entry.leafName.startsWith("models--Systran--faster-whisper-")) toRemove.push(entry);
      }
      for (const e of toRemove) { try { e.remove(true); } catch (err) { this.log("warn", "clearModels:", err.message); } }
      this.log("info", `Cleared ${toRemove.length} model(s)`);
      if (win) Zotero.alert(win, "Voice Annotator", `Removed ${toRemove.length} downloaded model(s).`);
    } catch (e) {
      const win2 = Zotero.getMainWindows()[0];
      if (win2) Zotero.alert(win2, "Voice Annotator", "Could not clear models: " + (e.message || String(e)));
    }
  },

  permissionHelpText(backend) {
    if (backend === "helper") {
      return [
        "Microphone: if macOS asked to allow \"Zotero Voice Annotator Helper\", click Allow.",
        "You can also check System Settings → Privacy & Security → Microphone.",
        "",
        "Then restart live mode."
      ].join("\n");
    }
    if (backend === "terminal") {
      return [
        "1. Microphone: System Settings → Privacy & Security → Microphone →",
        "   enable Terminal (the recording runs through Terminal).",
        "2. Automation: if Zotero asked to control Terminal, click Allow.",
        "",
        "Then restart live mode."
      ].join("\n");
    }
    return [
      "Zotero does not declare microphone access on this macOS build.",
      "Switch the Microphone Backend to \"Helper\" in Preferences → Voice Annotator",
      "(the recommended option on macOS)."
    ].join("\n");
  },

  getMicHelperPath() {
    const profileFile = Zotero.File.pathToFile(Zotero.Profile.dir);
    const helperDir = profileFile.clone();
    helperDir.append("zva-helper");
    if (!helperDir.exists()) {
      helperDir.create(Components.interfaces.nsIFile.DIRECTORY_TYPE, 0o755);
    }
    const app = helperDir.clone();
    app.append("Zotero Voice Annotator Helper.app");
    return app.path;
  },

  getMicHelperCommandPath() {
    const profileFile = Zotero.File.pathToFile(Zotero.Profile.dir);
    const helperDir = profileFile.clone();
    helperDir.append("zva-helper");
    const cmd = helperDir.clone();
    cmd.append("command.txt");
    return cmd.path;
  },

  // Builds a jar/resource URI for a bundled file, URL-encoding each path
  // segment (the helper bundle name contains spaces).
  resourceURI(relPath) {
    return this.rootURI + relPath.split("/").map(encodeURIComponent).join("/");
  },

  // Installs a tiny, invisible macOS helper .app that owns the microphone
  // permission. Zotero itself cannot be granted mic access on macOS (no usage
  // description, hardened runtime blocks audio input), but a small ad-hoc
  // signed helper without hardened runtime + with NSMicrophoneUsageDescription
  // can be. The helper reads its command from command.txt next to it and
  // exec()s python3, so the recording runs under the helper's TCC identity —
  // no Terminal, no windows.
  //
  // The helper is prebuilt and pre-signed (see /helper in the repo) so the
  // plugin never needs to invoke cc/codesign at runtime — spawning Apple's
  // system binaries through nsIProcess is unreliable (open and codesign both
  // fail to start). We only copy the bundled files byte-for-byte.
  async ensureMicHelper() {
    const appPath = this.getMicHelperPath();
    const markerFile = Zotero.File.pathToFile(this.getMicHelperCommandPath().replace(/command\.txt$/, "helper-version.txt"));
    let marker = "";
    try {
      marker = (await Zotero.File.getContentsAsync(markerFile)).trim();
    } catch (e) {}

    if (marker === "3") {
      this.log("debug", "Mic helper already installed:", appPath);
      return appPath;
    }

    const appFile = Zotero.File.pathToFile(appPath);
    if (appFile.exists()) {
      try {
        appFile.remove(true);
      } catch (e) {
        this.log("warn", "Could not remove old mic helper:", e.message);
      }
    }
    const contentsDir = appFile.clone();
    contentsDir.append("Contents");
    contentsDir.create(Components.interfaces.nsIFile.DIRECTORY_TYPE, 0o755);
    const macosDir = contentsDir.clone();
    macosDir.append("MacOS");
    macosDir.create(Components.interfaces.nsIFile.DIRECTORY_TYPE, 0o755);
    const codeSigDir = contentsDir.clone();
    codeSigDir.append("_CodeSignature");
    codeSigDir.create(Components.interfaces.nsIFile.DIRECTORY_TYPE, 0o755);

    const base = "helper/Zotero Voice Annotator Helper.app/Contents/";
    await this.copyResourceToFile(this.resourceURI(base + "Info.plist"), contentsDir.path + "/Info.plist");
    await this.copyResourceToFile(this.resourceURI(base + "MacOS/zva-helper"), macosDir.path + "/zva-helper", 0o755);
    await this.copyResourceToFile(this.resourceURI(base + "_CodeSignature/CodeResources"), codeSigDir.path + "/CodeResources");

    await Zotero.File.putContentsAsync(markerFile, "3");
    this.log("info", "Installed mic helper app:", appPath);
    return appPath;
  },

  // Copies a bundled (possibly binary) resource from the plugin xpi to a
  // local file, byte-for-byte, so signatures and executability are preserved.
  // Uses only NetUtil (already used by readURI) — ChromeUtils.importESModule
  // cannot load IOUtils.sys.mjs in this Zotero build.
  async copyResourceToFile(uri, destPath, permissions) {
    const { NetUtil } = ChromeUtils.import("resource://gre/modules/NetUtil.jsm");
    await new Promise((resolve, reject) => {
      const outFile = Zotero.File.pathToFile(destPath);
      const fos = Components.classes["@mozilla.org/network/file-output-stream;1"]
        .createInstance(Components.interfaces.nsIFileOutputStream);
      fos.init(outFile, 0x02 | 0x08 | 0x20, permissions || 0o644, 0);
      NetUtil.asyncFetch(
        { uri: Services.io.newURI(uri), loadUsingSystemPrincipal: true },
        (inputStream, status) => {
          if (Components.isSuccessCode(status)) {
            NetUtil.asyncCopy(inputStream, fos, (copyStatus) => {
              try {
                fos.close();
              } catch (e) {}
              if (Components.isSuccessCode(copyStatus)) {
                resolve();
              } else {
                reject(new Error("Copy failed: " + copyStatus));
              }
            });
          } else {
            try {
              fos.close();
            } catch (e) {}
            reject(new Error("Failed to read resource " + uri + ": " + status));
          }
        }
      );
    });
  },

  async spawnStreamViaHelper(model, flushInterval) {
    const appPath = await this.ensureMicHelper();
    const pythonPath = this.getPythonPath();
    const argv = [pythonPath, ...this.buildStreamArgv(model, flushInterval)];

    // Write the command file the helper reads on launch (nsIFile.launch()
    // can't pass command-line arguments).
    await Zotero.File.putContentsAsync(Zotero.File.pathToFile(this.getMicHelperCommandPath()), argv.join("\n"));
    this.log("info", "Starting live capture (helper app):", argv.join(" "));

    // Launch the helper bundle via LaunchServices. Spawning /usr/bin/open
    // directly through nsIProcess fails ("Process failed to start"), but
    // running it through /bin/sh works and is asynchronous, so Zotero's UI
    // never blocks while the helper starts up.
    const cmd = "/usr/bin/open " + this.escapeShellArg(appPath) + " >/dev/null 2>&1";
    this.log("info", "Launching mic helper:", cmd);
    this.live.processPromise = this.runCommandAsync("/bin/sh", ["-c", cmd]);
    this.live.processPromise.catch(e => this.log("warn", "helper launch:", e.message));
  },

  alertLiveError(msg) {
    this.log("error", msg);
    this.updateLiveOverlayForReader(this.live.reader, "error");
    try {
      const win = Zotero.getMainWindows()[0];
      if (win) {
        Zotero.alert(win, "Voice Annotator", msg);
      }
    } catch (e) {
      this.log("debug", "alertLiveError:", e.message);
    }
  },

  async stopCapture(final) {
    if (!this.live.capturing) {
      if (final) this.cleanupLive();
      return;
    }
    this.live.capturing = false;
    if (this.live.pollTimer) {
      clearInterval(this.live.pollTimer);
      this.live.pollTimer = null;
    }
    if (this.live.readyTimer) {
      clearTimeout(this.live.readyTimer);
      this.live.readyTimer = null;
    }

    // Signal the Python process to stop (it flushes remaining audio, then exits)
    if (this.live.stopFilePath) {
      try {
        await Zotero.File.putContentsAsync(this.live.stopFilePath, "stop");
      } catch (e) {
        this.log("debug", "stop signal:", e.message);
      }
    }

    if (this.live.processPromise) {
      try {
        await Promise.race([this.live.processPromise, Zotero.Promise.delay(15000)]);
      } catch (e) {
        this.log("warn", "Stream process did not exit cleanly:", e.message);
      }
    }

    // With the helper/Terminal backends the launcher returns before Python has
    // finished: wait for its final "done" line (it flushes the last utterance
    // first) instead of guessing with a fixed delay. Otherwise the final
    // utterance is lost and the output file is deleted while the helper is
    // still writing to it.
    if (this.getLiveMicBackend() !== "direct") {
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline && !this.live.streamDone) {
        await Zotero.Promise.delay(200);
        try { await this.pollStreamOutput(); } catch (e) {}
      }
    }

    // Pick up any remaining output and force-resolve pending triggers
    for (let i = 0; i < 30 && this.live.polling; i++) {
      await Zotero.Promise.delay(100);
    }
    try { await this.pollStreamOutput(); } catch (e) {}
    try { await this.processStreamWords(true); } catch (e) {}

    if (final) {
      this.cleanupLive();
    } else {
      this.updateLiveOverlayForReader(this.live.reader, "idle");
    }
  },

  cleanupLive() {
    const doc = this.getReaderDoc(this.live.reader);
    // Remove the overlay when live mode ends
    if (doc) {
      try {
        const overlay = doc.getElementById("zva-overlay");
        if (overlay && overlay.parentNode) overlay.parentNode.removeChild(overlay);
      } catch (e) {}
      const idx = this.live.overlayDocs.indexOf(doc);
      if (idx !== -1) this.live.overlayDocs.splice(idx, 1);
    }
    this.live.active = false;
    this.live.polling = false;
    this.live.capturing = false;
    this.live.reader = null;
    this.live.pdfItem = null;
    this.live.pdfPath = null;
    this.live.processPromise = null;
    if (this.live.readyTimer) {
      clearTimeout(this.live.readyTimer);
      this.live.readyTimer = null;
    }
    this.live.words = [];
    this.live.pendingTriggers = [];
    this.live.detectedStarts = new Set();
    this.live.scannedWords = 0;
    this.live.streamDone = false;
    this.live.lastWordTime = 0;
    this.live.continuation = null;
    this.live.lastReportedIndex = 0;
    this.live.stickyUntil = 0;
    this.live.queue = Promise.resolve();
    if (this.live.streamOutPath) { try { this.removeFile(this.live.streamOutPath); } catch (e) {} }
    if (this.live.stopFilePath) { try { this.removeFile(this.live.stopFilePath); } catch (e) {} }
    this.live.streamOutPath = null;
    this.live.stopFilePath = null;
    this.setToolbarState(false);
    if (doc) this.updateLiveOverlayStatus(doc, "idle");
  },

  async pollStreamOutput() {
    // Guard: setInterval can fire while a previous poll is still running
    // (e.g. during a slow match). Only one poll may read/advance the stream
    // file at a time.
    if (this.live.polling) return;
    this.live.polling = true;
    try {
      if (!this.live.active && !this.live.capturing) return;

      // Stop if the reader/document that owns this session is gone
      if (this.live.capturing && this.live.reader) {
        let alive = false;
        try {
          const doc = this.getReaderDoc(this.live.reader);
          alive = !!(doc && doc.body && doc.defaultView);
        } catch (e) {
          alive = false;
        }
        if (!alive) {
          this.log("warn", "Reader no longer available; stopping live annotation");
          await this.exitLive();
          return;
        }
      }

      if (!this.live.streamOutPath) return;
      let text;
      try {
        text = await Zotero.File.getContentsAsync(this.live.streamOutPath);
      } catch (e) {
        return; // output file not created yet
      }

      if (text.length > this.live.lastRead) {
        this.live.partialLine += text.slice(this.live.lastRead);
        this.live.lastRead = text.length;
        const lines = this.live.partialLine.split("\n");
        this.live.partialLine = lines.pop(); // may be an incomplete line
        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed) this.handleStreamLine(trimmed);
        }
      }
      // Resolution is driven by "utterance" events (and stopCapture), not by
      // polling/timing heuristics.
    } finally {
      this.live.polling = false;
    }
  },

  handleStreamLine(line) {
    let obj;
    try {
      obj = JSON.parse(line);
    } catch (e) {
      return;
    }
    if (obj.type === "loading") {
      this.log("info", `Live: loading model '${obj.model || ""}'${obj.download ? " (downloading)" : ""}…`);
      const doc = this.getReaderDoc(this.live.reader);
      if (doc) {
        this.setOverlayStage(doc, obj.download ? `Downloading model (${obj.model})…` : `Loading model (${obj.model})…`, "#3498db");
        this.updateOverlayField(doc, "search", "Search", "");
        this.updateOverlayField(doc, "comment", "Comment", "");
        this.updateOverlayField(doc, "match", "Found", "");
      }
    } else if (obj.type === "ready") {
      this.log("info", "Live capture ready");
      this.live.streamReady = true;
      if (this.live.readyTimer) {
        clearTimeout(this.live.readyTimer);
        this.live.readyTimer = null;
      }
      this.updateLiveOverlayForReader(this.live.reader, "listening");
    } else if (obj.type === "words") {
      // Interim partials from the fast model: for feedback only. Annotation
      // logic uses the accurate "utterance" events.
      if (Array.isArray(obj.words) && obj.words.length > 0) {
        this.log("debug", `Live: partial +${obj.words.length} words`);
        const text = obj.words.map(w => w.word).join(" ");
        this.updateOverlayTranscript(text);
        const doc = this.getReaderDoc(this.live.reader);
        if (doc) this.setOverlayStage(doc, "Hearing you…", "#3498db");
      }
    } else if (obj.type === "utterance") {
      // An accurately transcribed, complete utterance -> use it for annotation.
      if (Array.isArray(obj.words) && obj.words.length > 0) {
        for (const w of obj.words) {
          this.live.words.push({
            word: (w.word || "").trim(),
            normalized: w.normalized || this.normalizeWord(w.word || ""),
            start: typeof w.start === "number" ? w.start : null,
            end: typeof w.end === "number" ? w.end : null
          });
        }
        this.live.lastWordTime = Date.now();
        this.dbg(`UTTERANCE +${obj.words.length} words (total ${this.live.words.length}): "${obj.words.map(w => w.word).join(" ")}"`);
        this.updateOverlayTranscript(obj.words.map(w => w.word).join(" "));
        const doc = this.getReaderDoc(this.live.reader);
        if (doc) this.setOverlayStage(doc, "Analyzing utterance…", "#e67e22");
        // A complete utterance is the natural boundary: resolve pending
        // triggers deterministically (no wall-clock timing heuristics).
        this.processStreamWords(true);
      }
    } else if (obj.type === "done") {
      this.live.streamDone = true;
    } else if (obj.type === "error") {
      if (this.live.readyTimer) {
        clearTimeout(this.live.readyTimer);
        this.live.readyTimer = null;
      }
      this.log("error", "Live capture error:", obj.error);
      this.alertLiveError(
        "Live capture failed:\n\n" + (obj.error || "Unknown error") + "\n\n" +
        this.permissionHelpText(this.getLiveMicBackend())
      );
      // The stream is unusable; tear down.
      this.exitLive().catch(e => this.log("warn", "exitLive after error:", e));
    }
  },

  processStreamWords(force) {
    if (!this.live.active && !force) return;
    if (!this.live.queue) this.live.queue = Promise.resolve();
    this.live.queue = this.live.queue
      .then(() => this.doProcessStreamWords(force))
      .catch(e => this.log("error", "processStreamWords:", e));
    return this.live.queue;
  },

  async doProcessStreamWords(force) {
    try {
      if (!this.live.active && !force) return;
      this.scanForStreamTriggers();
      const pending = this.live.pendingTriggers.filter(t => !t.resolved);
      if (pending.length === 0) {
        // No new quote: speech right after an annotation extends its comment,
        // so a pause in the middle of dictating a comment doesn't lose the rest.
        const continued = await this.continueLastCommentary();
        // Nothing was annotated and nothing continued a comment: the user
        // spoke but no trigger was recognised, so tell them rather than sit
        // silently in "Listening…".
        if (!continued) this.reportUnusedUtterance();
        this.updateLiveOverlayForReader(this.live.reader, "listening");
        return;
      }
      // A new trigger starts a new annotation: stop extending the old comment.
      this.live.continuation = null;

      // Utterance-based: every resolved utterance is a complete unit, so the
      // boundary limit is the end of the words received so far. A trigger's
      // segment is capped by the next trigger (so several real triggers in one
      // utterance each get their own annotation), and a trigger whose content
      // doesn't match is skipped (which naturally drops a trigger word that
      // merely appears again inside the following quote).
      const boundaryLimit = this.live.words.length;
      const ordered = pending.slice().sort((a, b) => a.startWordIndex - b.startWordIndex);
      let resolvedAny = false;

      for (const occ of ordered) {
        const nextTrigger = ordered.find(t => t.startWordIndex > occ.startWordIndex);
        let boundary = boundaryLimit;
        if (nextTrigger) boundary = Math.min(boundary, nextTrigger.startWordIndex);
        if (boundary - occ.endWordIndex <= 0) continue; // no content yet
        occ.resolved = true;
        resolvedAny = true;
        await this.resolveLiveTrigger(occ, boundary);
      }

      const stillPending = this.live.pendingTriggers.filter(t => !t.resolved);
      const doc = this.getReaderDoc(this.live.reader);
      if (stillPending.length > 0) {
        const now = Date.now();
        if (!this.live.lastWaitLog || now - this.live.lastWaitLog > 2000) {
          this.live.lastWaitLog = now;
          this.log("info", `Live: ${stillPending.length} trigger(s) pending; waiting for content (${boundaryLimit} words)`);
        }
        // A trigger with no quote after it would otherwise wait silently
        // forever: say so once, so the user knows to repeat the sentence.
        for (const t of stillPending) {
          if (!t.warned && t.detectedAt && now - t.detectedAt > 12000) {
            t.warned = true;
            this.dbg(`TRIGGER "${t.phrase}" still has no quote after 12s`);
            this.notifyLive(
              "Voice Annotator: no quote heard",
              `Heard the trigger "${t.phrase}" but no quote after it. Say the trigger again followed by the sentence.`,
              "error"
            );
          }
        }
        if (doc) this.setOverlayStage(doc, `${stillPending.length} trigger(s) waiting for quote words…`, "#e67e22");
        // These words belong to a trigger whose quote hasn't arrived, so they
        // must not be reported as "no trigger heard".
        this.live.lastReportedIndex = this.live.words.length;
      } else if (!resolvedAny) {
        // Nothing to resolve in this pass; return to the idle state.
        if (doc) this.updateLiveOverlayStatus(doc, "listening");
      }
      // When something was resolved, keep its final stage (e.g. "Added annotation").
      if (resolvedAny) this.live.lastReportedIndex = this.live.words.length;
    } catch (e) {
      this.log("error", "doProcessStreamWords:", e);
      this.dbg(`PROCESS EXCEPTION: ${e && e.message ? e.message : e}`);
      const doc = this.getReaderDoc(this.live.reader);
      if (doc) this.setOverlayStage(doc, `Live processing failed — ${e.message || e}`, "#c0392b", 12000);
      this.notifyLive("Voice Annotator: processing failed", (e && e.message) || String(e), "error");
    }
  },

  scanForStreamTriggers() {
    const triggers = this.getTriggers();
    const maxLen = triggers.reduce((m, t) => Math.max(m, t.phrase.split(/\s+/).filter(Boolean).length), 1);
    const scanFrom = Math.max(0, this.live.scannedWords - maxLen + 1);
    if (scanFrom >= this.live.words.length) return;

    const slice = this.live.words.slice(scanFrom);
    const occs = this.findTriggerOccurrences(slice, triggers, true);
    for (const o of occs) {
      const start = scanFrom + o.startWordIndex;
      const end = scanFrom + o.endWordIndex;
      if (this.live.detectedStarts.has(start)) continue;
      this.live.detectedStarts.add(start);
      this.live.pendingTriggers.push({
        startWordIndex: start,
        endWordIndex: end,
        phrase: o.phrase,
        color: o.color,
        resolved: false,
        detectedAt: Date.now(),
        warned: false
      });
      this.dbg(`TRIGGER "${o.phrase}" at word ${start}; content: "${this.live.words.slice(end, end + 8).map(w => w.word).join(" ")}"`);
    }
    this.live.scannedWords = this.live.words.length;
  },

  async resolveLiveTrigger(occ, boundary) {
    try {
      if (!this.live.pdfPath) return;
      const contentWords = this.live.words.slice(occ.endWordIndex, boundary);
      if (contentWords.length === 0) return;

      const doc = this.getReaderDoc(this.live.reader);
      const fullPhrase = contentWords.map(w => w.word).join(" ");
      const pageHint = this.getCurrentReaderPage(this.live.reader);
      this.dbg(`RESOLVE trigger="${occ.phrase}" words=${contentWords.length} page=${pageHint === undefined ? "?" : pageHint} phrase="${fullPhrase}"`);
      if (doc) {
        this.setOverlayStage(doc, `Matching quote in PDF… (trigger: ${occ.phrase})`);
        this.updateOverlayField(doc, "search", "Search", fullPhrase);
        this.updateOverlayField(doc, "comment", "Comment", "");
        this.updateOverlayField(doc, "match", "Found", "");
      }

      // The Python matcher tries progressively (6..1 words) in one call and
      // returns the best match; if the exact match is weak (< 3 words) it
      // falls back to a sentence-level fuzzy match for imperfect live
      // transcriptions.
      const probe = contentWords.slice(0, Math.min(6, contentWords.length)).map(w => w.word).join(" ");
      let m = await this.matchQuoteInPDF(this.live.pdfPath, probe, pageHint, true);
      // If the strict page restriction failed (stale/wrong page, or the
      // transcription spilled past a page turn), retry across the whole PDF
      // so a page miscue can't block all annotations.
      if (!m && pageHint !== undefined) {
        if (doc) this.setOverlayStage(doc, "No match on this page — searching whole PDF…");
        this.dbg("RESOLVE no match on current page; retrying across the whole PDF");
        m = await this.matchQuoteInPDF(this.live.pdfPath, probe, undefined, false);
      }
      // Still nothing: a short window can be unlucky when the first words were
      // mis-heard. Retry once with a longer window (the matcher still tries
      // progressively shorter prefixes, so this can only add matches).
      if (!m && contentWords.length > 6) {
        const longProbe = contentWords.slice(0, Math.min(12, contentWords.length)).map(w => w.word).join(" ");
        if (doc) this.setOverlayStage(doc, "Retrying with the longer phrase…");
        this.dbg(`RESOLVE retrying with longer phrase: "${longProbe}"`);
        m = await this.matchQuoteInPDF(this.live.pdfPath, longProbe, pageHint, true);
        if (!m && pageHint !== undefined) {
          m = await this.matchQuoteInPDF(this.live.pdfPath, longProbe, undefined, false);
        }
      }

      // Fuzzy fallback: highlight the best-overlap sentence directly.
      if (m && m.fuzzy) {
        this.dbg(`RESOLVE fuzzy (${m.matchedWords} words overlap) p.${m.pageIndex}: ${m.sentence}`);
        // Commentary = the spoken words that aren't part of the matched
        // sentence (i.e., everything said after the quote), matching the
        // batch behavior of attaching only the extra commentary as a note.
        const commentary = this.extractLiveCommentary(contentWords, m.sentence);
        if (doc) {
          this.updateOverlayField(doc, "match", "Found", m.sentence, "#23663a");
          this.updateOverlayField(doc, "comment", "Comment", commentary || "(none)");
          this.setOverlayStage(doc, `Matched (fuzzy, p.${this.pageText(m)}) — creating highlight…`);
        }
        const appendToExisting = Zotero.Prefs.get("extensions.zotero-voice-annotator.skipDuplicates", true) !== false;
        const existingAnnotation = appendToExisting ? await this.findExistingAnnotation(this.live.pdfItem, m.sentence, m) : null;
        if (existingAnnotation) {
          await this.appendCommentaryToAnnotation(existingAnnotation, commentary);
          this.dbg("RESOLVE appended commentary (fuzzy)");
          if (doc) this.setOverlayStage(doc, `Appended comment (p.${this.pageText(m)}) — already highlighted`, "#2ecc71", 8000);
          this.startCommentaryContinuation(existingAnnotation.id, this.pageText(m));
        } else {
          const ann = await this.createHighlightAnnotation(this.live.pdfItem, m.sentence, commentary, m, occ.color);
          this.dbg(`RESOLVE created annotation (fuzzy) p.${m.pageIndex} comment="${commentary}"`);
          if (doc) this.setOverlayStage(doc, `Added annotation (p.${this.pageText(m)})`, "#2ecc71", 8000);
          this.startCommentaryContinuation(ann && ann.id, this.pageText(m));
        }
        return;
      }

      const matchedCount = (m && m.matchedWords) ? Math.min(m.matchedWords, contentWords.length) : 0;
      // Section headings are often a single word, so the "Title" trigger
      // accepts 1-word matches; other triggers need at least 2 words to avoid
      // arbitrary single-word highlights.
      const minMatch = /title/i.test(occ.phrase) ? 1 : 2;
      if (matchedCount < minMatch) {
        const reason = this.live.lastMatchError
          ? `matcher error: ${this.live.lastMatchError}`
          : (m ? `only ${matchedCount} word(s) matched` : "phrase not found in the PDF");
        this.dbg(`RESOLVE FAILED trigger="${occ.phrase}" matched=${matchedCount} reason="${reason}" page=${pageHint === undefined ? "?" : pageHint}`);
        if (doc) {
          this.setOverlayStage(doc, `Not highlighted — ${reason}`, "#c0392b", 15000);
          this.updateOverlayField(doc, "match", "Result", `Not found — ${reason}`, "#c0392b");
        }
        this.notifyLive(
          "Voice Annotator: quote not found",
          `Could not find “${this.shorten(fullPhrase, 110)}” — ${reason}.`,
          "error"
        );
        return;
      }
      this.dbg(`RESOLVE matched ${matchedCount} words p.${m.pageIndex}: ${m.sentence}`);
      if (doc) this.updateOverlayField(doc, "match", "Found", m.sentence || "", "#23663a");

      const segment = {
        trigger: occ.phrase,
        color: occ.color,
        quoteCandidate: contentWords.slice(0, matchedCount).map(w => w.word).join(" "),
        commentary: contentWords.slice(matchedCount).map(w => w.word).join(" "),
        words: contentWords,
        matchedCount
      };
      await this.annotateLiveSegment(segment);
    } catch (e) {
      this.log("error", "resolveLiveTrigger:", e);
      this.dbg(`RESOLVE EXCEPTION: ${e && e.message ? e.message : e}\n${e && e.stack ? e.stack : ""}`);
      const doc = this.getReaderDoc(this.live.reader);
      if (doc) this.setOverlayStage(doc, `Voice annotation failed — ${e.message || e}`, "#c0392b", 15000);
      this.notifyLive("Voice Annotator: annotation failed", (e && e.message) || String(e), "error");
    }
  },

  // Page label for display ("p.13").
  pageText(m) {
    if (!m) return "?";
    if (m.pageLabel && String(m.pageLabel).trim()) return String(m.pageLabel);
    return String(((m.pageIndex ?? 0) + 1));
  },

  shorten(text, max) {
    const s = String(text || "").replace(/\s+/g, " ").trim();
    return s.length > max ? s.slice(0, max - 1) + "…" : s;
  },

  // Open a short window in which further speech (with no new trigger) is
  // appended to the comment of the annotation just made. Dictating a comment
  // naturally contains pauses; without this, the utterance that ends at the
  // first pause keeps only part of what was said.
  startCommentaryContinuation(annotationID, pageLabel) {
    if (!annotationID) return;
    this.live.continuation = {
      annotationID,
      pageLabel: pageLabel || "",
      fromWordIndex: this.live.words.length,
      until: Date.now() + 15000
    };
    this.dbg(`CONTINUATION open for annotation ${annotationID} from word ${this.live.words.length}`);
  },

  // Called when an utterance produced no annotation: say what was heard and
  // that no trigger word was in it. Otherwise the user speaks a quote and the
  // plugin appears to do nothing at all.
  reportUnusedUtterance() {
    const start = this.live.lastReportedIndex || 0;
    if (this.live.words.length - start < 2) return;
    const text = this.live.words.slice(start).map(w => w.word).join(" ").trim();
    this.live.lastReportedIndex = this.live.words.length;
    if (!text) return;
    const triggers = this.getTriggers().map(t => t.phrase).filter(Boolean).slice(0, 4).join(", ");
    this.dbg(`NO TRIGGER heard in: "${text}"`);
    const doc = this.getReaderDoc(this.live.reader);
    if (doc) {
      this.updateOverlayField(doc, "search", "Heard", text, "#c0392b");
      this.setOverlayStage(doc, "No trigger word heard — nothing to search", "#c0392b", 12000);
    }
    this.notifyLive(
      "Voice Annotator: no trigger word",
      `Heard “${this.shorten(text, 110)}” but no trigger. Say ${triggers || "a trigger"} and then the quote.`,
      "error"
    );
  },

  async continueLastCommentary() {
    const c = this.live.continuation;
    if (!c) return false;
    if (Date.now() > c.until) {
      this.live.continuation = null;
      return false;
    }
    const from = c.fromWordIndex || 0;
    if (from >= this.live.words.length) return false;
    const text = this.live.words.slice(from).map(w => w.word).join(" ").trim();
    if (!text) return false;

    let item = null;
    try {
      item = Zotero.Items.get(c.annotationID);
    } catch (e) {
      item = null;
    }
    if (!item || item.deleted) {
      this.live.continuation = null;
      return false;
    }
    try {
      const spoken = this.live.words.slice(from)
        .map(w => w.normalized || this.normalizeWord(w.word))
        .filter(Boolean);
      // If these words are mostly the quote itself (the tail of a sentence that
      // was already highlighted), it is not commentary — drop them instead of
      // duplicating the quote in the note.
      const quoteWords = new Set(String(item.annotationText || "")
        .split(/\s+/).map(w => this.normalizeWord(w)).filter(Boolean));
      if (spoken.length && quoteWords.size) {
        const overlap = spoken.filter(w => quoteWords.has(w)).length / spoken.length;
        if (overlap > 0.7) {
          c.fromWordIndex = this.live.words.length;
          this.dbg(`CONTINUATION ignored quote tail (${Math.round(overlap * 100)}% in quote)`);
          return true;
        }
      }
      const existing = String(item.annotationComment || "").trim();
      // Never append something that is already in the comment.
      if (existing && this.normalizeText(existing).includes(this.normalizeText(text))) {
        c.fromWordIndex = this.live.words.length;
        return true;
      }
      item.annotationComment = existing ? existing + " " + text : text;
      await item.saveTx();
      c.fromWordIndex = this.live.words.length;
      c.until = Date.now() + 15000;
      const doc = this.getReaderDoc(this.live.reader);
      if (doc) {
        this.updateOverlayField(doc, "comment", "Comment", item.annotationComment, "#23663a");
        this.setOverlayStage(doc, `Comment continued (p.${c.pageLabel || "?"})`, "#2ecc71", 5000);
      }
      this.dbg(`CONTINUATION appended "${text}" to annotation ${c.annotationID}`);
      return true;
    } catch (e) {
      this.dbg(`CONTINUATION failed: ${e && e.message ? e.message : e}`);
      this.live.continuation = null;
      return false;
    }
  },

  // Given the spoken content words after a trigger and the PDF sentence that
  // was matched, return the words spoken *after* the quote (the commentary),
  // i.e. the leading spoken words that align (in order, allowing gaps) with
  // the sentence are treated as the quote; the rest is commentary.
  extractLiveCommentary(contentWords, sentence) {
    if (!contentWords || contentWords.length === 0) return "";
    const sentenceWords = (sentence || "").split(/\s+/)
      .map(w => this.normalizeWord(w))
      .filter(w => w.length > 0);
    let matched = 0;
    let si = 0;
    for (let i = 0; i < contentWords.length && si < sentenceWords.length; i++) {
      const wn = contentWords[i].normalized || this.normalizeWord(contentWords[i].word);
      let found = -1;
      for (let j = si; j < sentenceWords.length; j++) {
        if (sentenceWords[j] === wn) {
          found = j;
          break;
        }
      }
      if (found === -1) break;
      si = found + 1;
      matched = i + 1;
    }
    return contentWords.slice(matched).map(w => w.word).join(" ");
  },

  async annotateLiveSegment(segment) {
    const pdfPath = this.live.pdfPath;
    const pdfItem = this.live.pdfItem;
    const pageHint = this.getCurrentReaderPage(this.live.reader);
    const doc = this.getReaderDoc(this.live.reader);
    this.dbg(`SEGMENT trigger="${segment.trigger}" matched=${segment.matchedCount} quote="${segment.quoteCandidate}" comment="${segment.commentary || ""}"`);
    if (doc) {
      this.setOverlayStage(doc, `Matching quote in PDF… (trigger: ${segment.trigger})`);
      this.updateOverlayField(doc, "search", "Search", segment.quoteCandidate);
      this.updateOverlayField(doc, "comment", "Comment", segment.commentary || "");
    }

    let match = await this.matchQuoteInPDF(pdfPath, segment.quoteCandidate, pageHint, true);
    if (!match && pageHint !== undefined) {
      match = await this.matchQuoteInPDF(pdfPath, segment.quoteCandidate, undefined, false);
    }
    if (!match) {
      const reason = this.live.lastMatchError || "phrase not found in the PDF";
      this.dbg(`SEGMENT no match: ${reason}`);
      if (doc) {
        this.setOverlayStage(doc, `Not highlighted — ${reason}`, "#c0392b", 15000);
        this.updateOverlayField(doc, "match", "Result", `Not found — ${reason}`, "#c0392b");
      }
      this.notifyLive(
        "Voice Annotator: quote not found",
        `Could not find “${this.shorten(segment.quoteCandidate, 110)}” — ${reason}.`,
        "error"
      );
      return;
    }
    if (doc) {
      this.updateOverlayField(doc, "match", "Found", match.sentence || "", "#23663a");
      this.setOverlayStage(doc, `Matched (p.${this.pageText(match)}, ${match.matchedWords || 0} words) — building highlight…`);
    }

    const expanded = this.expandQuoteToSpokenWords(segment, match);
    const quoteCandidate = expanded.quoteCandidate;
    const commentary = expanded.commentary || match.commentary || "";

    let finalMatch = match;
    if (quoteCandidate !== segment.quoteCandidate) {
      finalMatch = await this.matchQuoteInPDF(pdfPath, quoteCandidate, pageHint, true);
      if (!finalMatch && pageHint !== undefined) {
        finalMatch = await this.matchQuoteInPDF(pdfPath, quoteCandidate, undefined, false);
      }
      finalMatch = finalMatch || match;
    }
    if (doc) {
      this.updateOverlayField(doc, "search", "Search", quoteCandidate || segment.quoteCandidate);
      this.updateOverlayField(doc, "comment", "Comment", commentary || "(none)");
      this.updateOverlayField(doc, "match", "Found", finalMatch.sentence || match.sentence || "", "#23663a");
      this.setOverlayStage(doc, `Creating highlight (p.${this.pageText(finalMatch)})…`);
    }

    try {
      const appendToExisting = Zotero.Prefs.get("extensions.zotero-voice-annotator.skipDuplicates", true) !== false;
      const existingAnnotation = appendToExisting ? await this.findExistingAnnotation(pdfItem, finalMatch.sentence, finalMatch) : null;
      if (existingAnnotation) {
        await this.appendCommentaryToAnnotation(existingAnnotation, commentary);
        this.dbg(`SEGMENT appended commentary p.${finalMatch.pageIndex}`);
        if (doc) this.setOverlayStage(doc, `Appended comment (p.${this.pageText(finalMatch)}) — already highlighted`, "#2ecc71", 8000);
        this.startCommentaryContinuation(existingAnnotation.id, this.pageText(finalMatch));
      } else {
        const ann = await this.createHighlightAnnotation(pdfItem, finalMatch.sentence, commentary, finalMatch, segment.color);
        this.dbg(`SEGMENT created annotation key=${ann?.key || "?"} p.${finalMatch.pageIndex} rects=${JSON.stringify(finalMatch.rects)}`);
        if (doc) this.setOverlayStage(doc, `Added annotation (p.${this.pageText(finalMatch)})`, "#2ecc71", 8000);
        this.startCommentaryContinuation(ann && ann.id, this.pageText(finalMatch));
      }
    } catch (e) {
      this.dbg(`SEGMENT ANNOTATION ERROR: ${e && e.message ? e.message : e}`);
      if (doc) this.setOverlayStage(doc, `Could not save highlight — ${e.message || e}`, "#c0392b", 15000);
      this.notifyLive("Voice Annotator: could not save", (e && e.message) || String(e), "error");
    }
  },

  setToolbarState(active) {
    const alive = [];
    for (const tb of this.live.toolbarButtons) {
      try {
        // Touching a dead DOM object (reader closed/re-rendered) throws.
        const button = tb.button;
        if (!button || !button.ownerDocument || !button.ownerDocument.defaultView) continue;
        const isThisReader = this.live.reader && tb.reader && tb.reader.itemID === this.live.reader.itemID;
        if (active && !isThisReader) { alive.push(tb); continue; }
        button.title = active
          ? "Voice Annotator: Stop Live Annotation"
          : "Voice Annotator: Live Voice Annotation";
        button.style.background = active ? "#2ecc71" : "";
        alive.push(tb);
      } catch (e) {
        // Dead object: drop this entry.
      }
    }
    this.live.toolbarButtons = alive;
  },

  async runCommandAsync(cmdPath, args) {
    const cmdFile = Components.classes["@mozilla.org/file/local;1"]
      .createInstance(Components.interfaces.nsIFile);
    cmdFile.initWithPath(cmdPath);
    if (!cmdFile.exists()) {
      throw new Error(`Command not found: ${cmdPath}`);
    }
    const process = Components.classes["@mozilla.org/process/util;1"]
      .createInstance(Components.interfaces.nsIProcess);
    process.init(cmdFile);
    process.startHidden = true;

    return new Promise((resolve, reject) => {
      const observer = {
        observe(subject, topic) {
          if (topic === "process-finished") {
            resolve(subject.exitValue);
          } else if (topic === "process-failed") {
            reject(new Error("Process failed to start"));
          }
        }
      };
      try {
        // Prefer runwAsync (Unicode-aware) on all platforms — runAsync mangles
        // non-ASCII characters in args on macOS (e.g. "Zgurić" -> "Zguri\u0007").
        if (process.runwAsync) {
          process.runwAsync(args, args.length, observer);
        } else {
          process.runAsync(args, args.length, observer);
        }
      } catch (e) {
        reject(e);
      }
    });
  },

  removeFile(path) {
    const f = Components.classes["@mozilla.org/file/local;1"]
      .createInstance(Components.interfaces.nsIFile);
    f.initWithPath(path);
    if (f.exists()) f.remove(false);
  },

  isAudioAttachment(item) {
    if (!item || !item.isAttachment()) return false;
    const contentType = item.attachmentContentType || "";
    const filename = item.attachmentFilename || "";
    const audioTypes = ["audio/mpeg", "audio/mp4", "audio/x-m4a", "audio/wav", "audio/x-wav", "audio/ogg", "audio/flac"];
    const audioExts = [".mp3", ".m4a", ".wav", ".ogg", ".flac"];
    return audioTypes.includes(contentType) || audioExts.some(ext => filename.toLowerCase().endsWith(ext));
  },

  getParentPDFAttachments(audioItem) {
    const parentID = audioItem.parentID;
    if (!parentID) return [];
    const parent = Zotero.Items.get(parentID);
    if (!parent) return [];
    const attachments = parent.getAttachments();
    return Zotero.Items.get(attachments).filter(att => att.isPDFAttachment());
  },

  getAudioAttachmentsFromItems(items) {
    const audioItems = [];
    const seen = new Set();
    for (const item of items) {
      if (this.isAudioAttachment(item)) {
        if (!seen.has(item.id)) {
          audioItems.push(item);
          seen.add(item.id);
        }
        continue;
      }
      // If a regular item is selected, include its audio attachments
      if (item.isRegularItem && item.isRegularItem()) {
        const attachments = Zotero.Items.get(item.getAttachments());
        for (const att of attachments) {
          if (this.isAudioAttachment(att) && !seen.has(att.id)) {
            audioItems.push(att);
            seen.add(att.id);
          }
        }
      }
    }
    return audioItems;
  },

  async handleTranscribeCommand(window, processAll) {
    if (!this.isEnabled()) {
      window.alert("Voice Annotator is disabled. Enable it in Preferences → Voice Annotator.");
      return;
    }
    const items = window.ZoteroPane.getSelectedItems();
    const audioItems = this.getAudioAttachmentsFromItems(items);
    if (audioItems.length === 0) {
      window.alert("No audio file selected.");
      return;
    }

    const toProcess = processAll ? audioItems : [audioItems[0]];
    this.log("info", `Processing ${toProcess.length} audio file(s) (processAll=${processAll})`);

    const progress = new Zotero.ProgressWindow({ window });
    progress.changeHeadline("Voice Annotator");
    progress.show();

    let processed = 0;
    let succeeded = 0;
    let failed = 0;

    for (const audioItem of toProcess) {
      processed++;
      const title = audioItem.getField("title") || "audio file";
      this.log("info", `Starting audio ${processed}/${toProcess.length}: ${title}`);
      const itemProgress = new progress.ItemProgress("audio", `Processing ${title}...`);
      try {
        await this.transcribeAndAnnotate(audioItem);
        itemProgress.setProgress(100);
        itemProgress.setText("Done");
        succeeded++;
        this.log("info", `Finished audio ${processed}/${toProcess.length}: ${title}`);
      } catch (err) {
        this.log("error", "Failed to process audio:", err);
        itemProgress.setError();
        const msg = err && (err.message || err.stack || String(err)) || "Unknown error";
        itemProgress.setText(`Error: ${msg}`);
        failed++;
      }
    }

    this.log("info", `Completed batch: ${succeeded} succeeded, ${failed} failed out of ${processed}`);
    progress.startCloseTimer(5000);
  },

  async transcribeAndAnnotate(audioItem) {
    // Get audio file path
    const audioPath = await audioItem.getFilePathAsync();
    if (!audioPath) throw new Error("Cannot access audio file path.");

    // Get parent PDF attachments
    const pdfAttachments = this.getParentPDFAttachments(audioItem);
    if (pdfAttachments.length === 0) {
      throw new Error("No PDF attachment found on parent item.");
    }
    const pdfItem = pdfAttachments[0];
    const pdfPath = await pdfItem.getFilePathAsync();

    // Transcribe audio
    this.log("info", "Transcribing:", audioPath);
    const transcription = await this.transcribeAudio(audioPath);
    const transcriptText = typeof transcription === "object" && transcription.text ? transcription.text : String(transcription);
    const transcriptWords = (typeof transcription === "object" && Array.isArray(transcription.words)) ? transcription.words : null;
    this.log("info", "Transcript:", transcriptText);
    if (transcriptWords) {
      this.log("debug", "Word timestamps:", transcriptWords.length, "words");
    }

    // Find quote segments. Only treat a trigger phrase as a keyword when the
    // words immediately following it actually match text in the PDF.
    const triggers = this.getTriggers();
    const silenceTimeout = this.getSilenceTimeout();
    const segments = await this.findQuoteSegments(transcriptText, triggers, pdfPath, transcriptWords, silenceTimeout);
    this.log("info", `Found ${segments.length} valid quote segments`);

    // Process each segment
    const appendToExisting = Zotero.Prefs.get("extensions.zotero-voice-annotator.skipDuplicates", true) !== false;

    let createdCount = 0;
    let appendedCount = 0;
    const warnings = [];

    for (const segment of segments) {
      try {
        this.log("info", `Segment for trigger '${segment.trigger}': initial quote='${segment.quoteCandidate}', commentary='${segment.commentary}'`);

        // Match quote in PDF and get exact position
        const match = await this.matchQuoteInPDF(pdfPath, segment.quoteCandidate);
        if (!match) {
          warnings.push(`Could not match quote: "${segment.quoteCandidate.substring(0, 50)}..."`);
          this.log("warn", "No match for quote:", segment.quoteCandidate);
          continue;
        }
        this.log("info", `PDF match: sentence='${match.sentence}', matched_words=${match.matched_words}, page=${match.pageIndex}`);

        // Expand the quote if the user continued reading the matched sentence.
        const expanded = this.expandQuoteToSpokenWords(segment, match);
        const quoteCandidate = expanded.quoteCandidate;
        const commentary = expanded.commentary || match.commentary || "";
        this.log("info", `After expansion: quote='${quoteCandidate}', commentary='${commentary}'`);

        // Re-match with the expanded quote to get the full sentence/rects
        const finalMatch = quoteCandidate !== segment.quoteCandidate
          ? (await this.matchQuoteInPDF(pdfPath, quoteCandidate)) || match
          : match;

        // Check for an existing highlight of the same sentence
        const existingAnnotation = appendToExisting ? await this.findExistingAnnotation(pdfItem, finalMatch.sentence, finalMatch) : null;
        if (existingAnnotation) {
          await this.appendCommentaryToAnnotation(existingAnnotation, commentary);
          appendedCount++;
          this.log("info", "Appended commentary to existing annotation:", finalMatch.sentence);
          continue;
        }

        // Create annotation with the color associated with the matched trigger
        await this.createHighlightAnnotation(pdfItem, finalMatch.sentence, commentary, finalMatch, segment.color);
        createdCount++;
      } catch (err) {
        this.log("error", "Error processing segment:", err);
        warnings.push(`Error: ${err.message}`);
      }
    }

    this.log("info", `Created ${createdCount} annotations, appended to ${appendedCount} existing annotations`);
    if (warnings.length > 0) {
      this.log("warn", "Warnings:", warnings);
    }

    return { created: createdCount, appended: appendedCount, warnings };
  },

  async transcribeAudio(audioPath) {
    const mode = Zotero.Prefs.get("extensions.zotero-voice-annotator.transcriptionMode", true) || "python";

    if (mode === "custom") {
      return this.transcribeWithCustomCommand(audioPath);
    }
    return this.transcribeWithPython(audioPath);
  },

  async transcribeWithPython(audioPath) {
    const pythonPath = this.getPythonPath();
    const helperPath = this.getHelperScriptPath();
    const model = Zotero.Prefs.get("extensions.zotero-voice-annotator.whisperModel", true) || "base";

    const tmpFile = Zotero.getTempDirectory();
    tmpFile.append("zva_transcript.json");
    tmpFile.createUnique(Components.interfaces.nsIFile.NORMAL_FILE_TYPE, 0o666);

    const args = [helperPath, "transcribe", "--audio", audioPath, "--model", model, "--output", tmpFile.path];
    const lang = this.getLanguage();
    if (lang) args.push("--language", lang);
    this.log("debug", "Running:", pythonPath, args.join(" "));

    await this.runCommand(pythonPath, args);

    const output = await Zotero.File.getContentsAsync(tmpFile);
    tmpFile.remove(false);

    this.log("debug", "Helper output:", output);
    const json = JSON.parse(output);
    if (json.error) {
      this.log("error", "Transcription helper reported error:", json.error);
      throw new Error(json.error);
    }
    return {
      text: json.text || "",
      words: json.words || null,
      language: json.language,
      duration: json.duration
    };
  },

  async transcribeWithCustomCommand(audioPath) {
    const cmdPath = Zotero.Prefs.get("extensions.zotero-voice-annotator.customCommandPath", true);
    if (!cmdPath) throw new Error("Custom command path not configured.");

    const tmpFile = Zotero.getTempDirectory();
    tmpFile.append("zva_transcript.json");
    tmpFile.createUnique(Components.interfaces.nsIFile.NORMAL_FILE_TYPE, 0o666);

    const argsStr = Zotero.Prefs.get("extensions.zotero-voice-annotator.customCommandArgs", true) || "";
    const args = argsStr.split(/\s+/).filter(Boolean).map(arg => arg.replace(/\{audio\}/g, audioPath));
    // If custom command doesn't support --output, we wrap it
    // For now, assume custom commands write to stdout and we capture via temp file
    await this.runCommandWithShellRedirect(cmdPath, args, tmpFile.path);

    const output = await Zotero.File.getContentsAsync(tmpFile);
    tmpFile.remove(false);

    try {
      const json = JSON.parse(output);
      if (json.text !== undefined) {
        return { text: json.text, words: json.words || null };
      }
      if (json.transcript !== undefined) {
        return { text: json.transcript, words: json.words || null };
      }
      return { text: output.trim(), words: null };
    } catch {
      return { text: output.trim(), words: null };
    }
  },

  async runCommand(cmdPath, args) {
    const cmdFile = Components.classes["@mozilla.org/file/local;1"]
      .createInstance(Components.interfaces.nsIFile);
    cmdFile.initWithPath(cmdPath);

    if (!cmdFile.exists()) {
      throw new Error(`Command not found: ${cmdPath}`);
    }

    const process = Components.classes["@mozilla.org/process/util;1"]
      .createInstance(Components.interfaces.nsIProcess);
    process.init(cmdFile);
    process.startHidden = true;

    // Use runwAsync (Unicode-aware) when available — runAsync mangles
    // non-ASCII characters in args on macOS (e.g. "Zgurić" -> "Zguri\u0007")
    const exitCode = await new Promise((resolve, reject) => {
      const observer = {
        observe(subject, topic) {
          if (topic === "process-finished") {
            resolve(subject.exitValue);
          } else if (topic === "process-failed") {
            reject(new Error("Process failed to start"));
          }
        }
      };
      try {
        if (process.runwAsync) {
          process.runwAsync(args, args.length, observer);
        } else {
          process.runAsync(args, args.length, observer);
        }
      } catch (e) {
        reject(e);
      }
    });

    if (exitCode !== 0) {
      throw new Error(`Command failed with exit code ${exitCode}: ${cmdPath} ${args.join(" ")}`);
    }
  },

  async runCommandWithShellRedirect(cmdPath, args, outputPath) {
    // Cross-platform shell redirect
    const isWin = Zotero.isWin;
    const shell = isWin ? "cmd.exe" : "/bin/sh";
    const shellFile = Components.classes["@mozilla.org/file/local;1"]
      .createInstance(Components.interfaces.nsIFile);
    shellFile.initWithPath(shell);

    const process = Components.classes["@mozilla.org/process/util;1"]
      .createInstance(Components.interfaces.nsIProcess);
    process.init(shellFile);
    process.startHidden = true;

    const quotedCmd = this.escapeShellArg(cmdPath);
    const quotedArgs = args.map(a => this.escapeShellArg(a)).join(" ");
    const redirectCmd = isWin
      ? `${quotedCmd} ${quotedArgs} > "${outputPath}" 2>&1`
      : `${quotedCmd} ${quotedArgs} > ${this.escapeShellArg(outputPath)} 2>&1`;

    const shellArgs = isWin ? ["/c", redirectCmd] : ["-c", redirectCmd];

    const exitCode = await new Promise((resolve, reject) => {
      const observer = {
        observe(subject, topic) {
          if (topic === "process-finished") {
            resolve(subject.exitValue);
          } else if (topic === "process-failed") {
            reject(new Error("Shell process failed to start"));
          }
        }
      };
      try {
        if (process.runwAsync) {
          process.runwAsync(shellArgs, shellArgs.length, observer);
        } else {
          process.runAsync(shellArgs, shellArgs.length, observer);
        }
      } catch (e) {
        reject(e);
      }
    });

    if (exitCode !== 0) {
      throw new Error(`Shell command failed with exit code ${exitCode}`);
    }
  },

  escapeShellArg(arg) {
    if (Zotero.isWin) {
      // Simple Windows quoting
      if (!/\s/.test(arg)) return arg;
      return `"${arg.replace(/"/g, "\"\"")}"`;
    }
    return "'" + arg.replace(/'/g, "'\"'\"'") + "'";
  },

  getPythonPath() {
    const configured = Zotero.Prefs.get("extensions.zotero-voice-annotator.pythonPath", true);
    if (configured) return configured;
    // Try common paths
    const candidates = ["/usr/bin/python3", "/usr/local/bin/python3", "python3", "python"];
    return candidates[0];
  },

  getHelperScriptPath() {
    const configured = Zotero.Prefs.get("extensions.zotero-voice-annotator.helperScriptPath", true);
    if (configured) return configured;
    if (!this.helperScriptTempPath) {
      throw new Error("Helper script has not been extracted. Please restart Zotero.");
    }
    return this.helperScriptTempPath;
  },

  async findQuoteSegments(transcript, triggers, pdfPath, words, silenceTimeout) {
    // Build word list from transcript if timestamps weren't provided
    const wordList = this.buildWordList(transcript, words);
    if (wordList.length === 0) return [];

    // Find all trigger occurrences. Prefer longer triggers and earlier positions.
    const occurrences = this.findTriggerOccurrences(wordList, triggers);

    // First pass: test each trigger occurrence against the PDF to find valid ones.
    const candidateSegments = [];
    for (const occ of occurrences) {
      const contentWords = wordList.slice(occ.endWordIndex);
      const maxWords = Math.min(6, contentWords.length);
      const minWords = Math.min(1, contentWords.length);

      if (maxWords < minWords || minWords < 1) continue;

      this.log("info", `Trigger '${occ.phrase}' at word ${occ.startWordIndex}: trying ${minWords}-${maxWords} words`);

      let matchedCount = 0;
      for (let count = maxWords; count >= minWords; count--) {
        const probeWords = contentWords.slice(0, count);
        const probe = probeWords.map(w => w.word).join(" ");
        const match = await this.matchQuoteInPDF(pdfPath, probe);
        if (match) {
          matchedCount = count;
          this.log("info", `Matched ${count} words: '${probe}'`);
          break;
        }
      }

      candidateSegments.push({
        startWordIndex: occ.startWordIndex,
        endWordIndex: occ.endWordIndex,
        phrase: occ.phrase,
        color: occ.color,
        contentWords,
        matchedCount,
        valid: matchedCount > 0
      });
    }

    const validSegments = candidateSegments.filter(s => s.valid);

    // Second pass: determine segment boundaries considering next trigger and silence gaps.
    const finalSegments = [];
    for (let i = 0; i < validSegments.length; i++) {
      const current = validSegments[i];
      const nextTrigger = (i + 1 < validSegments.length) ? validSegments[i + 1] : null;
      const nextTriggerStart = nextTrigger ? nextTrigger.startWordIndex : wordList.length;

      // Find boundary due to silence gap
      let silenceBoundary = nextTriggerStart;
      if (silenceTimeout && silenceTimeout > 0 && current.endWordIndex < nextTriggerStart) {
        for (let j = current.endWordIndex; j < nextTriggerStart - 1; j++) {
          const gap = wordList[j + 1].start - wordList[j].end;
          if (gap >= silenceTimeout) {
            silenceBoundary = j + 1;
            this.log("debug", `Silence gap ${gap.toFixed(2)}s at word ${j + 1}; ending segment`);
            break;
          }
        }
      }

      const segmentEnd = Math.min(nextTriggerStart, silenceBoundary);
      const segmentWords = wordList.slice(current.endWordIndex, segmentEnd);
      const quoteCandidate = segmentWords.slice(0, current.matchedCount).map(w => w.word).join(" ");
      const commentary = segmentWords.slice(current.matchedCount).map(w => w.word).join(" ");

      finalSegments.push({
        trigger: current.phrase,
        color: current.color,
        quoteCandidate,
        commentary,
        words: segmentWords,
        matchedCount: current.matchedCount
      });
    }

    // Log skipped triggers
    for (const s of candidateSegments) {
      if (!s.valid) {
        this.log("info", `Trigger '${s.phrase}' at word ${s.startWordIndex} did not match; skipping`);
      }
    }

    return finalSegments;
  },

  buildWordList(transcript, words) {
    if (words && Array.isArray(words) && words.length > 0) {
      return words.map(w => {
        const raw = (w.word || "").trim();
        return {
          word: raw,
          normalized: w.normalized || this.normalizeWord(raw),
          start: typeof w.start === "number" ? w.start : null,
          end: typeof w.end === "number" ? w.end : null
        };
      }).filter(w => w.word.length > 0);
    }

    // Fallback: split transcript into words without timestamps
    const parts = transcript.split(/\s+/).filter(w => w.length > 0);
    let time = 0;
    return parts.map((word, i) => ({
      word,
      normalized: this.normalizeWord(word),
      start: time + i * 0.1,
      end: time + (i + 1) * 0.1
    }));
  },

  normalizeWord(word) {
    return word.replace(/[^\w\-]/g, "").toLowerCase();
  },

  findTriggerOccurrences(wordList, triggers, quiet) {
    const occurrences = [];

    // Sort triggers by word count descending so longer phrases are checked first
    const sortedTriggers = triggers
      .map(t => ({ ...t, words: t.phrase.split(/\s+/).filter(w => w.length > 0) }))
      .filter(t => t.words.length > 0)
      .sort((a, b) => b.words.length - a.words.length);

    if (!quiet) {
      this.log("debug", "Looking for triggers:", sortedTriggers.map(t => t.phrase).join(", "));
    }

    const used = new Array(wordList.length).fill(false);

    for (let i = 0; i < wordList.length; i++) {
      if (used[i]) continue;

      for (const trigger of sortedTriggers) {
        const tw = trigger.words;
        if (i + tw.length > wordList.length) continue;

        let match = true;
        for (let k = 0; k < tw.length; k++) {
          if (this.normalizeWord(tw[k]) !== wordList[i + k].normalized) {
            match = false;
            break;
          }
        }

        if (match) {
          const endIndex = i + tw.length;
          for (let k = i; k < endIndex; k++) used[k] = true;
          occurrences.push({
            startWordIndex: i,
            endWordIndex: endIndex,
            phrase: trigger.phrase,
            color: trigger.color || this.colors.yellow
          });
          if (!quiet) {
            this.log("debug", `Found trigger '${trigger.phrase}' at word ${i}`);
          }
          // Skip past this trigger; do not check other triggers at same start position
          i = endIndex - 1;
          break;
        }
      }
    }

    if (!quiet) {
      this.log("info", `Found ${occurrences.length} trigger occurrence(s)`);
    }
    return occurrences.sort((a, b) => a.startWordIndex - b.startWordIndex);
  },

  findQuoteInPDF(fullText, quoteCandidate, threshold) {
    // Normalize whitespace and lowercase
    const normalize = (s) => s.replace(/\s+/g, " ").trim().toLowerCase();
    const nCandidate = normalize(quoteCandidate);
    const candidateWords = nCandidate.split(/\s+/).filter(w => w.length > 0);

    if (candidateWords.length === 0) return null;

    // Try to match first 4-6 words progressively
    const maxWords = Math.min(6, candidateWords.length);
    const minWords = Math.min(4, candidateWords.length);

    for (let wordCount = maxWords; wordCount >= minWords; wordCount--) {
      const probeWords = candidateWords.slice(0, wordCount);
      const match = this.findRegexMatchInText(fullText, probeWords);
      if (match) {
        const commentaryWords = candidateWords.slice(wordCount);
        return {
          sentence: match.sentence,
          pageIndex: match.pageIndex,
          matchedWords: wordCount,
          commentary: commentaryWords.join(" ").trim()
        };
      }
    }

    // Fallback: fuzzy sentence-level matching
    if (candidateWords.length >= 3) {
      const sentences = this.extractSentences(fullText);
      let bestMatch = null;
      let bestScore = 0;

      for (const sentence of sentences) {
        const score = this.similarity(nCandidate, normalize(sentence.text));
        if (score > bestScore && score >= threshold) {
          bestScore = score;
          bestMatch = sentence;
        }
      }

      if (bestMatch) {
        return {
          sentence: bestMatch.text,
          pageIndex: bestMatch.pageIndex,
          matchedWords: 0,
          commentary: ""
        };
      }
    }

    return null;
  },

  // Build a regex that allows optional hyphens within words, then search original text
  findRegexMatchInText(fullText, words) {
    // Replace page separators with spaces for regex search, but keep original for position mapping
    const searchText = fullText.replace(/\f/g, " ");
    const patterns = words.map(w => w.replace(/-/g, "[-]?"));
    const regex = new RegExp(patterns.map(p => `(?:${p})`).join("\\s+"), "i");
    const match = searchText.match(regex);
    if (!match) return null;

    const matchStart = match.index;
    const matchEnd = matchStart + match[0].length;
    const expanded = this.expandToSentence(fullText, matchStart, matchEnd - matchStart);
    return expanded;
  },

  extractSentences(text) {
    const sentences = [];
    const sentenceEnders = /[.!?]/;
    let current = "";
    let pageIndex = 0;

    for (let i = 0; i < text.length; i++) {
      if (text[i] === "\f") {
        pageIndex++;
        continue;
      }
      current += text[i];
      if (sentenceEnders.test(text[i])) {
        const trimmed = current.trim();
        if (trimmed.length > 10) {
          sentences.push({ text: trimmed, pageIndex });
        }
        current = "";
      }
    }

    if (current.trim().length > 10) {
      sentences.push({ text: current.trim(), pageIndex });
    }

    return sentences;
  },

  expandToSentence(text, start, length) {
    const sentenceEnders = /[.!?]/;
    let sentenceStart = start;
    while (sentenceStart > 0 && !sentenceEnders.test(text[sentenceStart - 1])) {
      sentenceStart--;
    }
    while (sentenceStart < text.length && /\s/.test(text[sentenceStart])) {
      sentenceStart++;
    }

    let sentenceEnd = start + length;
    while (sentenceEnd < text.length && !sentenceEnders.test(text[sentenceEnd])) {
      sentenceEnd++;
    }
    sentenceEnd++;

    const sentence = text.substring(sentenceStart, sentenceEnd).trim();
    const textBefore = text.substring(0, start);
    const pageIndex = (textBefore.match(/\f/g) || []).length;

    return { sentence, pageIndex };
  },

  similarity(s1, s2) {
    // Character-level similarity using longest common substring ratio
    const lcs = this.longestCommonSubstring(s1, s2);
    return (2 * lcs.length) / (s1.length + s2.length);
  },

  longestCommonSubstring(s1, s2) {
    if (!s1 || !s2) return "";
    let maxLen = 0;
    let endIndex = 0;
    const matrix = Array(s1.length + 1).fill(null).map(() => Array(s2.length + 1).fill(0));

    for (let i = 1; i <= s1.length; i++) {
      for (let j = 1; j <= s2.length; j++) {
        if (s1[i - 1] === s2[j - 1]) {
          matrix[i][j] = matrix[i - 1][j - 1] + 1;
          if (matrix[i][j] > maxLen) {
            maxLen = matrix[i][j];
            endIndex = i;
          }
        }
      }
    }

    return s1.substring(endIndex - maxLen, endIndex);
  },

  async matchQuoteInPDF(pdfPath, quoteCandidate, pageHint, strictPage) {
    this.live.lastMatchError = "";
    const pythonPath = this.getPythonPath();
    const helperPath = this.getHelperScriptPath();

    const tmpFile = Zotero.getTempDirectory();
    tmpFile.append("zva_match.json");
    tmpFile.createUnique(Components.interfaces.nsIFile.NORMAL_FILE_TYPE, 0o666);

    const args = [helperPath, "match", "--pdf", pdfPath, "--quote", quoteCandidate, "--output", tmpFile.path];
    if (pageHint !== undefined && pageHint !== null) {
      args.push("--page-hint", String(pageHint));
      if (strictPage) args.push("--strict-page");
    }

    this.dbg(`MATCH quote="${quoteCandidate}" page=${pageHint ?? "any"}${strictPage ? " (strict)" : ""} pdf=${pdfPath}`);

    let output = "";
    try {
      await this.runCommand(pythonPath, args);
      output = await Zotero.File.getContentsAsync(tmpFile);
    } catch (e) {
      this.live.lastMatchError = e && e.message ? e.message : String(e);
      this.dbg(`MATCH ERROR: ${this.live.lastMatchError}`);
      try { tmpFile.remove(false); } catch (e2) {}
      return null;
    }
    try { tmpFile.remove(false); } catch (e) {}

    try {
      const json = JSON.parse(output);
      if (json.found) {
        this.dbg(`MATCH OK fuzzy=${!!json.fuzzy} words=${json.matched_words || 0} page=${json.pageIndex} sentence="${String(json.sentence || "").slice(0, 120)}"`);
        return {
          sentence: json.sentence,
          pageIndex: json.pageIndex,
          pageLabel: json.pageLabel || String(json.pageIndex + 1),
          rects: json.rects,
          commentary: json.commentary || "",
          matchedWords: json.matched_words || 0,
          fuzzy: !!json.fuzzy
        };
      }
      this.live.lastMatchError = json.error || "Quote not found in PDF";
      this.dbg(`MATCH NONE: ${output.trim().slice(0, 300)}`);
      return null;
    } catch (e) {
      this.live.lastMatchError = `Unreadable matcher output: ${output.trim().slice(0, 200) || "(empty)"}`;
      this.dbg(`MATCH PARSE ERROR: ${this.live.lastMatchError}`);
      return null;
    }
  },

  async locateTextInPDF(pdfPath, text, pageHint) {
    const pythonPath = this.getPythonPath();
    const helperPath = this.getHelperScriptPath();

    const tmpFile = Zotero.getTempDirectory();
    tmpFile.append("zva_locate.json");
    tmpFile.createUnique(Components.interfaces.nsIFile.NORMAL_FILE_TYPE, 0o666);

    const args = [helperPath, "locate", "--pdf", pdfPath, "--text", text, "--output", tmpFile.path];
    if (pageHint !== undefined && pageHint !== null) {
      args.push("--page-hint", String(pageHint));
    }

    await this.runCommand(pythonPath, args);

    const output = await Zotero.File.getContentsAsync(tmpFile);
    tmpFile.remove(false);

    try {
      const json = JSON.parse(output);
      if (json.found) {
        return {
          pageIndex: json.pageIndex,
          rects: json.rects,
          pageLabel: json.pageLabel || String(json.pageIndex + 1)
        };
      }
      return null;
    } catch {
      return null;
    }
  },

  async findExistingAnnotation(pdfItem, text, position) {
    const annotations = pdfItem.getAnnotations();
    for (const ann of annotations) {
      if (ann.annotationType !== "highlight") continue;
      const annText = ann.annotationText || "";
      // Normalize for comparison
      if (this.normalizeText(annText) === this.normalizeText(text)) {
        // Also check position similarity
        try {
          const annPos = JSON.parse(ann.annotationPosition || "{}");
          if (annPos.pageIndex === position.pageIndex) {
            return ann;
          }
        } catch {
          // If position parsing fails, fall back to text-only
          return ann;
        }
      }
    }
    return null;
  },

  async appendCommentaryToAnnotation(annotation, commentary) {
    if (!commentary) return;
    try {
      const existingComment = annotation.annotationComment || "";
      const normalizedExisting = this.normalizeText(existingComment);
      const normalizedNew = this.normalizeText(commentary);

      // Avoid appending identical or already-present commentary
      if (normalizedExisting === normalizedNew || normalizedExisting.endsWith(normalizedNew)) {
        this.log("info", "Commentary already present on annotation; skipping append");
        return;
      }

      const separator = existingComment ? "\n\n" : "";
      annotation.annotationComment = existingComment + separator + commentary;
      await annotation.saveTx();
    } catch (err) {
      this.log("error", "Failed to append commentary to annotation:", err);
      throw err;
    }
  },

  normalizeText(text) {
    return text.replace(/\s+/g, " ").trim().toLowerCase();
  },

  expandQuoteToSpokenWords(segment, match) {
    // If we don't have the original spoken words, nothing to expand
    if (!segment.words || segment.words.length === 0 || !segment.matchedCount) {
      return { quoteCandidate: segment.quoteCandidate, commentary: segment.commentary };
    }

    // Only expand longer initial matches. Short matches (e.g., 1-3 word titles)
    // are likely complete quotes on their own; expanding them often pulls in
    // the next sentence when the title lacks ending punctuation.
    if (segment.matchedCount < 4) {
      return { quoteCandidate: segment.quoteCandidate, commentary: segment.commentary };
    }

    const sentence = match.sentence || "";
    if (!sentence) return { quoteCandidate: segment.quoteCandidate, commentary: segment.commentary };

    // Build normalized sentence word list
    const sentenceWords = sentence.split(/\s+/)
      .map(w => this.normalizeWord(w))
      .filter(w => w.length > 0);

    // Starting from the initial match, keep expanding while the next spoken word
    // is also the next expected word in the sentence.
    let expandedCount = segment.matchedCount;
    let sentenceIndex = 0;

    // Find where the initial matched quote starts in the sentence
    const initialQuoteWords = segment.words.slice(0, segment.matchedCount).map(w => w.normalized || this.normalizeWord(w.word));
    for (let i = 0; i <= sentenceWords.length - initialQuoteWords.length; i++) {
      let found = true;
      for (let j = 0; j < initialQuoteWords.length; j++) {
        if (sentenceWords[i + j] !== initialQuoteWords[j]) {
          found = false;
          break;
        }
      }
      if (found) {
        sentenceIndex = i + initialQuoteWords.length;
        break;
      }
    }

    // Expand as long as the next spoken word matches the next sentence word
    while (expandedCount < segment.words.length && sentenceIndex < sentenceWords.length) {
      const nextSpoken = segment.words[expandedCount].normalized || this.normalizeWord(segment.words[expandedCount].word);
      if (nextSpoken === sentenceWords[sentenceIndex]) {
        expandedCount++;
        sentenceIndex++;
      } else {
        break;
      }
    }

    const quoteWords = segment.words.slice(0, expandedCount);
    const commentaryWords = segment.words.slice(expandedCount);

    return {
      quoteCandidate: quoteWords.map(w => w.word).join(" "),
      commentary: commentaryWords.map(w => w.word).join(" ")
    };
  },

  async createHighlightAnnotation(pdfItem, text, comment, position, color) {
    // Build sortIndex: pageIndex | textOffset | yFromTop
    const pageIndex = position.pageIndex;
    const yFromTop = Math.max(0, Math.floor(position.rects[0][3] || 0));
    const sortIndex = `${String(pageIndex).padStart(5, "0")}|${String(0).padStart(6, "0")}|${String(yFromTop).padStart(5, "0")}`;

    let key;
    try {
      key = Zotero.DataObjectUtilities.generateKey();
    } catch (e) {
      this.log("error", "Failed to generate annotation key:", e);
      throw new Error("Could not generate annotation key: " + e.message);
    }

    const json = {
      type: "highlight",
      key: key,
      text: text,
      comment: comment || "",
      color: color,
      pageLabel: position.pageLabel || String(pageIndex + 1),
      sortIndex: sortIndex,
      position: {
        pageIndex: pageIndex,
        rects: position.rects
      }
    };
    const tag = this.getAnnotationTag();
    if (tag) json.tags = [{ name: tag }];

    this.log("debug", "Creating annotation:", JSON.stringify(json));

    try {
      let annotation;
      if (Zotero.Notifier && Zotero.Notifier.Queue) {
        const queue = new Zotero.Notifier.Queue();
        annotation = await Zotero.Annotations.saveFromJSON(pdfItem, json, { notifierQueue: queue });
        await Zotero.Notifier.commit(queue);
      } else {
        annotation = await Zotero.Annotations.saveFromJSON(pdfItem, json);
      }
      // Remember the last annotation so the overlay's Undo button can remove it.
      if (annotation && annotation.id) this.live.lastAnnotationID = annotation.id;
      this.log("info", "Created annotation:", annotation?.key || annotation?.id || "unknown");
      return annotation;
    } catch (err) {
      this.log("error", "Failed to create annotation:", err);
      throw err;
    }
  }
};

Zotero.VoiceAnnotator = VoiceAnnotator;
