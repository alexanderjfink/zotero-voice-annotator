"use strict";

// Zotero Voice Annotator Preferences Pane Script
// Loaded via PreferencePanes.register({ scripts: [...] }).
// Public functions are exposed on window.ZVAPrefs for XUL oncommand handlers.

(function () {
  const PREF = "extensions.zotero-voice-annotator.";
  const P  = (k, fallback) => {
    try {
      if (typeof Zotero !== "undefined" && Zotero.Prefs && Zotero.Prefs.get) {
        const v = Zotero.Prefs.get(PREF + k, true);
        return v === undefined ? fallback : v;
      }
    } catch (e) {
      dump("[ZoteroVoiceAnnotatorPrefs] get failed: " + e + "\n");
    }
    return fallback;
  };
  const SP = (k, v) => {
    try {
      if (typeof Zotero !== "undefined" && Zotero.Prefs && Zotero.Prefs.set) {
        Zotero.Prefs.set(PREF + k, v, true);
      }
    } catch (e) {
      dump("[ZoteroVoiceAnnotatorPrefs] set failed: " + e + "\n");
    }
  };

  function mvLog(msg) {
    dump("[ZoteroVoiceAnnotatorPrefs] " + msg + "\n");
    try {
      if (typeof Zotero !== "undefined" && Zotero.debug) {
        Zotero.debug("[ZoteroVoiceAnnotatorPrefs] " + msg);
      }
    } catch (_) {}
  }

  const COLORS = [
    { name: "Yellow", value: "#ffd400" },
    { name: "Red", value: "#ff6666" },
    { name: "Green", value: "#5fb236" },
    { name: "Blue", value: "#2ea8e5" },
    { name: "Purple", value: "#a28ae5" },
    { name: "Orange", value: "#f19837" }
  ];

  const DEFAULT_TRIGGERS = [
    { phrase: "Highlight", color: "#ffd400" },
    { phrase: "Main Theory", color: "#2ea8e5" },
    { phrase: "Key Point", color: "#ff6666" },
    { phrase: "Definition", color: "#5fb236" }
  ];

  const MODELS = ["tiny", "base", "small", "medium", "large", "tiny.en", "base.en", "small.en", "medium.en"];

  function getTriggers() {
    try {
      const raw = P("triggers", "");
      if (!raw) return DEFAULT_TRIGGERS.map(t => ({ ...t }));
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      return DEFAULT_TRIGGERS.map(t => ({ ...t }));
    } catch (e) {
      mvLog("getTriggers error: " + e);
      return DEFAULT_TRIGGERS.map(t => ({ ...t }));
    }
  }

  function saveTriggers(triggers) {
    SP("triggers", JSON.stringify(triggers));
  }

  // XUL menulists silently blank if the value isn't one of the items; add it.
  function ensureMenulistValue(menulist, value, label) {
    if (!menulist || value === undefined || value === null || value === "") return;
    const popup = menulist.querySelector("menupopup");
    let found = false;
    if (popup) {
      for (const item of popup.children) {
        if (item.getAttribute("value") === String(value)) { found = true; break; }
      }
      if (!found) {
        const XUL = "http://www.mozilla.org/keymaster/gatekeeper/there.is.only.xul";
        const item = document.createElementNS(XUL, "menuitem");
        item.setAttribute("value", String(value));
        item.setAttribute("label", label || String(value));
        popup.appendChild(item);
      }
    }
    menulist.value = String(value);
  }

  function createColorMenulist(selectedValue, swatch) {
    const XUL = "http://www.mozilla.org/keymaster/gatekeeper/there.is.only.xul";
    const menulist = document.createElementNS(XUL, "menulist");
    const popup = document.createElementNS(XUL, "menupopup");
    for (const c of COLORS) {
      const item = document.createElementNS(XUL, "menuitem");
      item.setAttribute("value", c.value);
      item.setAttribute("label", c.name);
      popup.appendChild(item);
    }
    menulist.appendChild(popup);
    menulist.setAttribute("value", selectedValue || COLORS[0].value);
    if (swatch) swatch.style.background = selectedValue || COLORS[0].value;
    menulist.addEventListener("command", () => {
      if (swatch) swatch.style.background = menulist.value;
      saveAllPrefs();
    });
    return menulist;
  }

  function createTriggerRow(trigger) {
    trigger = trigger || { phrase: "", color: COLORS[0].value };
    const XUL = "http://www.mozilla.org/keymaster/gatekeeper/there.is.only.xul";
    const HTML = "http://www.w3.org/1999/xhtml";

    const row = document.createElementNS(XUL, "hbox");
    row.setAttribute("class", "mv-trigger-row");
    row.setAttribute("align", "center");

    const input = document.createElementNS(HTML, "input");
    input.setAttribute("type", "text");
    input.setAttribute("placeholder", "Trigger phrase");
    input.value = trigger.phrase || "";
    input.addEventListener("change", saveAllPrefs);
    input.setAttribute("style", "width: 180px;");
    row.appendChild(input);

    const swatch = document.createElementNS(HTML, "span");
    swatch.setAttribute("class", "mv-swatch");
    row.appendChild(swatch);

    const colorList = createColorMenulist(trigger.color, swatch);
    colorList.setAttribute("style", "width: 120px; margin-left: 8px;");
    row.appendChild(colorList);

    const removeBtn = document.createElementNS(XUL, "button");
    removeBtn.setAttribute("label", "−");
    removeBtn.setAttribute("style", "margin-left: 8px; min-width: 28px;");
    removeBtn.addEventListener("command", function () {
      if (row.parentNode) row.parentNode.removeChild(row);
      saveAllPrefs();
    });
    row.appendChild(removeBtn);

    return row;
  }

  function renderTriggers() {
    const container = document.getElementById("zva-triggers-list");
    if (!container) return;
    while (container.firstChild) container.removeChild(container.firstChild);
    for (const t of getTriggers()) container.appendChild(createTriggerRow(t));
  }

  function collectTriggers() {
    const container = document.getElementById("zva-triggers-list");
    const triggers = [];
    for (const row of container.children) {
      const input = row.querySelector("input");
      const colorList = row.querySelector("menulist");
      const phrase = (input ? input.value : "").trim();
      if (phrase) triggers.push({ phrase, color: colorList ? colorList.value : COLORS[0].value });
    }
    return triggers;
  }

  function addTriggerRow() {
    const container = document.getElementById("zva-triggers-list");
    if (!container) return;
    const row = createTriggerRow();
    container.appendChild(row);
    const input = row.querySelector("input");
    if (input) input.focus();
  }

  // Reset triggers + core numeric defaults (section-level reset).
  function resetDefaults() {
    const t = document.getElementById("zva-silenceTimeout");
    if (t) t.value = 5;
    const u = document.getElementById("zva-liveFlushInterval");
    if (u) u.value = 2;
    const p = document.getElementById("zva-liveSilenceTimeout");
    if (p) p.value = 3;
    saveTriggers(DEFAULT_TRIGGERS.map(t => ({ ...t })));
    renderTriggers();
    saveAllPrefs();
  }

  // Reset EVERYTHING to defaults.
  function resetAll() {
    const win = Zotero.getMainWindows ? Zotero.getMainWindows()[0] : null;
    const ok = !win || win.confirm("Reset ALL Voice Annotator settings to defaults?");
    if (!ok) return;
    try {
      const defaults = {
        enabled: true, transcriptionMode: "python", pythonPath: "", helperScriptPath: "",
        customCommandPath: "", customCommandArgs: "", whisperModel: "base", language: "auto",
        annotationTag: "", silenceTimeout: 5, skipDuplicates: true, logLevel: "info",
        liveMode: "toggle", livePartialModel: "base", liveMicBackend: "helper",
        liveShortcut: "CmdOrCtrl+Shift+V", liveFlushInterval: 2, liveSilenceTimeout: 3,
        liveShowOverlay: true, liveShowTranscript: true, liveOverlayCorner: "top-right"
      };
      for (const [k, v] of Object.entries(defaults)) SP(k, v);
      SP("liveOverlayPos", "");
      saveTriggers(DEFAULT_TRIGGERS.map(t => ({ ...t })));
      init();
    } catch (e) {
      mvLog("resetAll error: " + e);
    }
  }

  function captureShortcut(input) {
    if (!input) return;
    input.addEventListener("keydown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Control" || e.key === "Shift" || e.key === "Alt" || e.key === "Meta") return;
      const mods = [];
      if (e.metaKey || e.ctrlKey) mods.push("CmdOrCtrl");
      if (e.altKey) mods.push("Alt");
      if (e.shiftKey) mods.push("Shift");
      const key = e.key === " " ? "Space" : (e.key.length === 1 ? e.key.toUpperCase() : e.key);
      const combo = [...mods, key].join("+");
      input.value = combo;
      SP("liveShortcut", combo);
      saveAllPrefs();
    });
    input.addEventListener("click", () => input.select());
  }

  function setStatus(msg, kind) {
    const el = document.getElementById("zva-status");
    if (!el) return;
    el.textContent = msg || "";
    el.className = kind || "";
  }

  function validate() {
    const issues = [];
    const triggers = collectTriggers();
    if (triggers.length === 0) issues.push("no trigger phrases");
    const seen = new Set();
    for (const t of triggers) {
      const k = t.phrase.toLowerCase();
      if (seen.has(k)) issues.push(`duplicate trigger "${t.phrase}"`);
      seen.add(k);
    }
    const model = document.getElementById("zva-whisperModel")?.value || "";
    if (!MODELS.includes(model) && !model) issues.push("no Whisper model set");
    if (issues.length) setStatus("⚠ " + issues.join("; "), "warn");
    else setStatus("Settings look valid.", "ok");
  }

  function saveAllPrefs() {
    mvLog("saveAllPrefs called");
    try {
      const g = (id) => document.getElementById(id);
      SP("enabled", g("zva-enabled").checked);
      SP("transcriptionMode", g("zva-transcriptionMode").value);
      SP("whisperModel", g("zva-whisperModel").value.trim());
      SP("language", g("zva-language").value);
      SP("pythonPath", g("zva-pythonPath").value);
      SP("helperScriptPath", g("zva-helperScriptPath").value);
      SP("customCommandPath", g("zva-customCommandPath").value);
      SP("customCommandArgs", g("zva-customCommandArgs").value);
      SP("silenceTimeout", parseInt(g("zva-silenceTimeout").value, 10) || 5);
      SP("annotationTag", g("zva-annotationTag").value.trim());
      SP("skipDuplicates", g("zva-skipDuplicates").checked);
      SP("logLevel", g("zva-logLevel").value);
      SP("liveMode", g("zva-liveMode").value);
      SP("livePartialModel", g("zva-livePartialModel").value);
      SP("liveMicBackend", g("zva-liveMicBackend").value);
      SP("liveShortcut", g("zva-liveShortcut").value);
      SP("liveFlushInterval", parseInt(g("zva-liveFlushInterval").value, 10) || 2);
      SP("liveSilenceTimeout", parseFloat(g("zva-liveSilenceTimeout").value) || 3);
      SP("liveShowOverlay", g("zva-liveShowOverlay").checked);
      SP("liveShowTranscript", g("zva-liveShowTranscript").checked);
      SP("liveOverlayCorner", g("zva-liveOverlayCorner").value);
      saveTriggers(collectTriggers());
      validate();
      mvLog("saveAllPrefs done");
    } catch (e) {
      mvLog("saveAllPrefs error: " + e);
    }
  }

  function init() {
    mvLog("init called");
    try {
      const g = (id) => document.getElementById(id);
      // Which build is actually loaded: the module is only reloaded when
      // Zotero restarts, so this line is the reliable indicator.
      try {
        const b = g("zva-buildLine");
        if (b) {
          const stamp = (typeof Zotero !== "undefined" && Zotero.VoiceAnnotator && Zotero.VoiceAnnotator.buildStamp) || "unknown";
          b.textContent = "Loaded plugin build: " + stamp;
        }
      } catch (e2) {}
      g("zva-enabled").checked = P("enabled", true) !== false;
      g("zva-transcriptionMode").value = P("transcriptionMode", "python");
      g("zva-whisperModel").value = P("whisperModel", "base");
      ensureMenulistValue(g("zva-whisperModel"), P("whisperModel", "base"));
      ensureMenulistValue(g("zva-language"), P("language", "auto"));
      g("zva-pythonPath").value = P("pythonPath", "");
      g("zva-helperScriptPath").value = P("helperScriptPath", "");
      g("zva-customCommandPath").value = P("customCommandPath", "");
      g("zva-customCommandArgs").value = P("customCommandArgs", "");
      g("zva-silenceTimeout").value = P("silenceTimeout", 5);
      g("zva-annotationTag").value = P("annotationTag", "");
      g("zva-skipDuplicates").checked = P("skipDuplicates", true);
      g("zva-logLevel").value = P("logLevel", "info");
      g("zva-liveMode").value = P("liveMode", "toggle");
      ensureMenulistValue(g("zva-livePartialModel"), P("livePartialModel", "base"));
      g("zva-liveMicBackend").value = P("liveMicBackend", "helper");
      g("zva-liveShortcut").value = P("liveShortcut", "CmdOrCtrl+Shift+V");
      g("zva-liveFlushInterval").value = P("liveFlushInterval", 2);
      g("zva-liveSilenceTimeout").value = P("liveSilenceTimeout", 3);
      g("zva-liveShowOverlay").checked = P("liveShowOverlay", true) !== false;
      g("zva-liveShowTranscript").checked = P("liveShowTranscript", true) !== false;
      ensureMenulistValue(g("zva-liveOverlayCorner"), P("liveOverlayCorner", "top-right"));
      captureShortcut(g("zva-liveShortcut"));
      renderTriggers();
      validate();
      mvLog("init done");
    } catch (e) {
      mvLog("init error: " + e);
    }
  }

  function onPaneLoad(e) {
    if (e.target && e.target.id === "zva-preferences") {
      document.removeEventListener("load", onPaneLoad, true);
      init();
    }
  }

  // ---- file pickers for trigger import/export ----
  function pickFile(mode) {
    const fp = Components.classes["@mozilla.org/filepicker;1"].createInstance(Components.interfaces.nsIFilePicker);
    fp.init(window, mode === "save" ? "Export triggers" : "Import triggers",
      mode === "save" ? Components.interfaces.nsIFilePicker.modeSave : Components.interfaces.nsIFilePicker.modeOpen);
    fp.appendFilter("JSON", "*.json");
    fp.defaultString = "voice-annotator-triggers.json";
    return fp;
  }

  async function importTriggers() {
    try {
      const fp = pickFile("open");
      const res = await new Promise(r => fp.open(r));
      if (res !== Components.interfaces.nsIFilePicker.returnOK) return;
      const text = await Zotero.File.getContentsAsync(fp.file);
      const parsed = JSON.parse(text);
      if (!Array.isArray(parsed)) throw new Error("Expected a JSON array of triggers");
      const clean = parsed.filter(t => t && typeof t.phrase === "string" && t.phrase.trim())
        .map(t => ({ phrase: t.phrase.trim(), color: t.color || COLORS[0].value }));
      if (!clean.length) throw new Error("No valid triggers found");
      saveTriggers(clean);
      renderTriggers();
      validate();
    } catch (e) {
      const win = Zotero.getMainWindows ? Zotero.getMainWindows()[0] : null;
      if (win) win.alert("Import failed: " + (e.message || e));
    }
  }

  async function exportTriggers() {
    try {
      const fp = pickFile("save");
      const res = await new Promise(r => fp.open(r));
      if (res !== Components.interfaces.nsIFilePicker.returnOK && res !== Components.interfaces.nsIFilePicker.returnReplace) return;
      await Zotero.File.putContentsAsync(fp.file, JSON.stringify(collectTriggers(), null, 2));
    } catch (e) {
      const win = Zotero.getMainWindows ? Zotero.getMainWindows()[0] : null;
      if (win) win.alert("Export failed: " + (e.message || e));
    }
  }

  function callModule(fn, ...args) {
    try {
      const m = (typeof Zotero !== "undefined") && Zotero.VoiceAnnotator;
      if (m && typeof m[fn] === "function") return m[fn](...args);
      mvLog("module function not available: " + fn);
    } catch (e) {
      mvLog(fn + " failed: " + e);
    }
  }

  window.ZVAPrefs = {
    addTriggerRow,
    resetDefaults,
    resetAll,
    saveAllPrefs,
    importTriggers,
    exportTriggers,
    checkSetup: () => callModule("checkSetup"),
    testTranscription: () => callModule("testTranscription"),
    copyDiagnostics: () => callModule("copyDiagnostics"),
    testNotification: async () => {
      const result = await callModule("testNotification");
      const el = document.getElementById("zva-testResult");
      if (el) el.textContent = typeof result === "string" ? result : "Requested.";
    },
    clearModels: () => callModule("clearModels"),
    resetOverlayPosition: () => {
      SP("liveOverlayPos", "");
      callModule("refreshOverlays");
    }
  };

  document.addEventListener("load", onPaneLoad, true);
  mvLog("preferences.js loaded");
}());
