// Bootstrap entry point for Zotero Voice Annotator plugin

var chromeHandle = null;

async function startup({ id, version, resourceURI, rootURI }) {
  try {
    await startupInner({ id, version, resourceURI, rootURI });
  } catch (e) {
    // A failure here leaves chrome registered (so the preferences pane appears)
    // but Zotero.VoiceAnnotator undefined, which is otherwise invisible.
    try {
      Zotero.debug("[ZoteroVoiceAnnotator] STARTUP FAILED: " + (e && e.stack ? e.stack : e));
      Services.prompt.alert(null, "Voice Annotator failed to start",
        "Version " + version + " could not start:\n\n" + (e && (e.message || e)) + "\n\n" + (e && e.stack ? e.stack : ""));
    } catch (e2) {}
  }
}

async function startupInner({ id, version, resourceURI, rootURI }) {
  await Zotero.initializationPromise;

  // Register chrome:// URLs for bundled resources
  try {
    const aomStartup = Components.classes["@mozilla.org/addons/addon-manager-startup;1"]
      .getService(Components.interfaces.amIAddonManagerStartup);
    const manifestURI = Services.io.newURI(rootURI + "manifest.json");
    chromeHandle = aomStartup.registerChrome(manifestURI, [
      ["content", "zva", "chrome/content/"]
    ]);
  } catch (e) {
    Zotero.debug("[ZoteroVoiceAnnotator] Chrome registration failed: " + e.message);
  }

  // Load main module into a scope with required globals. The filename includes
  // the version: Gecko's startup cache compiles scripts by URL, so a fixed path
  // would keep running a stale module after the XPI was replaced.
  const scriptURI = rootURI + "modules/zotero-voice-annotator-" + version + ".js";
  Services.scriptloader.loadSubScript(scriptURI, {
    Zotero,
    Components,
    Services,
    window: undefined
  });

  // Diagnostic: which module object did we actually get, and what does the
  // file at that URI contain?
  try {
    const VA = Zotero.VoiceAnnotator;
    Zotero.debug("[ZoteroVoiceAnnotator] module check: hasInit=" + !!(VA && VA.init)
      + " hasDbg=" + !!(VA && VA.dbg)
      + " build=" + (VA && VA.buildStamp)
      + " initLen=" + (VA && VA.init ? VA.init.toString().length : -1)
      + " initHasLoadedBuild=" + (VA && VA.init ? VA.init.toString().includes("loadedBuild") : "n/a")
      + " keys=" + (VA ? Object.keys(VA).length : -1));
  } catch (e) {
    Zotero.debug("[ZoteroVoiceAnnotator] module check failed: " + e);
  }
  try {
    let text = "";
    if (Zotero.File.getContentsFromURLAsync) {
      text = await Zotero.File.getContentsFromURLAsync(scriptURI);
    } else {
      text = await Zotero.File.getContentsAsync(scriptURI);
    }
    Zotero.debug("[ZoteroVoiceAnnotator] module text at " + scriptURI + ": chars=" + text.length
      + " hasBuildStamp=" + text.includes("buildStamp")
      + " hasLoadedBuild=" + text.includes("loadedBuild"));
  } catch (e) {
    Zotero.debug("[ZoteroVoiceAnnotator] module text read failed: " + e);
  }

  // Initialize plugin
  if (typeof Zotero.VoiceAnnotator !== "undefined") {
    await Zotero.VoiceAnnotator.init({ id, version, rootURI });
    Zotero.debug("[ZoteroVoiceAnnotator] started version " + version + " from " + rootURI
      + " build " + Zotero.VoiceAnnotator.buildStamp);
  } else {
    try {
      Services.prompt.alert(null, "Voice Annotator",
        "The plugin module did not load (Zotero.VoiceAnnotator is undefined).\n\nrootURI: " + rootURI);
    } catch (e) {}
  }

  // Register window hooks for existing windows
  Zotero.getMainWindows().forEach((win) => {
    if (typeof Zotero.VoiceAnnotator !== "undefined") {
      Zotero.VoiceAnnotator.onMainWindowLoad({ window: win });
    }
  });

  // Watch for new windows
  Services.wm.addListener({
    onOpenWindow: (xulWin) => {
      const domWin = xulWin.docShell.domWindow;
      domWin.addEventListener("load", () => {
        if (typeof Zotero.VoiceAnnotator !== "undefined" && domWin.location?.href?.includes("zoteroPane.xhtml")) {
          Zotero.VoiceAnnotator.onMainWindowLoad({ window: domWin });
        }
      }, { once: true });
    },
    onCloseWindow: (xulWin) => {
      const domWin = xulWin.docShell.domWindow;
      if (typeof Zotero.VoiceAnnotator !== "undefined" && domWin.location?.href?.includes("zoteroPane.xhtml")) {
        Zotero.VoiceAnnotator.onMainWindowUnload({ window: domWin });
      }
    },
    onWindowTitleChange: () => {}
  });
}

function shutdown({ id, version, resourceURI, rootURI }) {
  if (typeof Zotero.VoiceAnnotator !== "undefined") {
    Zotero.VoiceAnnotator.shutdown();
  }
  if (chromeHandle) {
    chromeHandle.destruct();
    chromeHandle = null;
  }
}

function install() {}
function uninstall() {}
