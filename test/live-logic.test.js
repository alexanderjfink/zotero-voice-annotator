// Tests the utterance-based live resolution logic (trigger detection ->
// resolve at utterance boundary -> exact/fuzzy match -> commentary).
// Mirrors modules/zotero-voice-annotator.js. Run: node test/live-logic.test.js
const { execFileSync } = require("child_process");
const path = require("path");

const PDF = path.join(__dirname, "fixture.pdf");
const HELPER = path.join(__dirname, "..", "scripts", "zaa-helper.py");
const PY = process.env.ZVA_PYTHON || "/usr/bin/python3";
let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log("  ok  ", name);
  else { failures++; console.log("  FAIL", name, extra ? "-> " + extra : ""); }
}
const normalizeWord = (w) => String(w || "").replace(/[^\w\-]/g, "").toLowerCase();

function matchQuote(quote, pageHint, strict) {
  const args = [HELPER, "match", "--pdf", PDF, "--quote", quote];
  if (pageHint !== undefined && pageHint !== null) { args.push("--page-hint", String(pageHint)); if (strict) args.push("--strict-page"); }
  const j = JSON.parse(execFileSync(PY, args, { encoding: "utf8" }));
  if (!j.found) return null;
  return { sentence: j.sentence, pageIndex: j.pageIndex, rects: j.rects, matchedWords: j.matched_words || 0, fuzzy: !!j.fuzzy, commentary: j.commentary || "" };
}

const TRIGGERS = [
  { phrase: "Highlight", color: "#ffd400" },
  { phrase: "Main Theory", color: "#2ea8e5" },
  { phrase: "Key Point", color: "#ff6666" },
  { phrase: "Definition", color: "#5fb236" },
  { phrase: "Title", color: "#a28ae5" }
];

function findTriggerOccurrences(list) {
  const sorted = TRIGGERS.map(t => ({ ...t, words: t.phrase.split(/\s+/).filter(Boolean) })).sort((a, b) => b.words.length - a.words.length);
  const occ = []; const used = new Array(list.length).fill(false);
  for (let i = 0; i < list.length; i++) {
    if (used[i]) continue;
    for (const t of sorted) {
      const tw = t.words;
      if (i + tw.length > list.length) continue;
      let m = true;
      for (let k = 0; k < tw.length; k++) if (normalizeWord(tw[k]) !== list[i + k].normalized) { m = false; break; }
      if (m) { const end = i + tw.length; for (let k = i; k < end; k++) used[k] = true; occ.push({ start: i, end, phrase: t.phrase, color: t.color }); i = end - 1; break; }
    }
  }
  return occ.sort((a, b) => a.start - b.start);
}

function extractLiveCommentary(contentWords, sentence) {
  const sw = (sentence || "").split(/\s+/).map(normalizeWord).filter(Boolean);
  let matched = 0, si = 0;
  for (let i = 0; i < contentWords.length && si < sw.length; i++) {
    let found = -1;
    for (let j = si; j < sw.length; j++) if (sw[j] === contentWords[i].normalized) { found = j; break; }
    if (found === -1) break;
    si = found + 1; matched = i + 1;
  }
  return contentWords.slice(matched).map(w => w.word).join(" ");
}

// Simulate the live pipeline: words arrive in utterances (accurate, complete)
function runUtterances(utterances, pageHint) {
  let words = [], scanned = 0, detected = new Set(), pending = [];
  const annotations = [];
  function scanAndResolve() {
    const maxLen = Math.max(...TRIGGERS.map(t => t.phrase.split(/\s+/).filter(Boolean).length));
    const scanFrom = Math.max(0, scanned - maxLen + 1);
    if (scanFrom < words.length) {
      for (const o of findTriggerOccurrences(words.slice(scanFrom))) {
        const start = scanFrom + o.start;
        if (detected.has(start)) continue;
        detected.add(start);
        pending.push({ startWordIndex: start, endWordIndex: scanFrom + o.end, phrase: o.phrase, color: o.color, resolved: false });
      }
      scanned = words.length;
    }
    const boundaryLimit = words.length;
    const ordered = pending.filter(t => !t.resolved).sort((a, b) => a.startWordIndex - b.startWordIndex);
    for (const occ of ordered) {
      const nextTrigger = ordered.find(t => t.startWordIndex > occ.startWordIndex);
      let boundary = boundaryLimit;
      if (nextTrigger) boundary = Math.min(boundary, nextTrigger.startWordIndex);
      if (boundary - occ.endWordIndex <= 0) continue;
      occ.resolved = true;
      const contentWords = words.slice(occ.endWordIndex, boundary);
      const probe = contentWords.slice(0, Math.min(6, contentWords.length)).map(w => w.word).join(" ");
      const m = matchQuote(probe, pageHint, true) || matchQuote(probe, undefined, false);
      if (!m) continue;
      if (m.fuzzy) {
        annotations.push({ sentence: m.sentence, commentary: extractLiveCommentary(contentWords, m.sentence), color: occ.color });
        continue;
      }
      const matchedCount = Math.min(m.matchedWords, contentWords.length);
      const minMatch = /title/i.test(occ.phrase) ? 1 : 2;
      if (matchedCount < minMatch) continue;
      annotations.push({ sentence: m.sentence, commentary: contentWords.slice(matchedCount).map(w => w.word).join(" "), color: occ.color });
    }
  }
  for (const u of utterances) {
    words = words.concat(u.split(/\s+/).filter(Boolean).map((w, i) => ({ word: w, normalized: normalizeWord(w), start: i, end: i })));
    scanAndResolve();
  }
  return annotations;
}

// --- scenario 1: exact quote + commentary on page 0 ---
let a = runUtterances(["Highlight Our analysis was set to extract technical types and I think this matters"], 0);
check("s1: one annotation", a.length === 1, JSON.stringify(a));
check("s1: full sentence", a[0] && /Our analysis was set to extract/.test(a[0].sentence), a[0] && a[0].sentence);
check("s1: commentary captured", a[0] && /think this matters/.test(a[0].commentary), a[0] && a[0].commentary);

// --- scenario 2: trigger and quote split across utterances ---
a = runUtterances(["Definition", "The definition of policy goals varies across domains"], 1);
check("s2: annotation across utterances", a.length === 1, JSON.stringify(a));
check("s2: correct page", a[0] && a[0].sentence && /definition of policy goals/.test(a[0].sentence), a[0] && a[0].sentence);

// --- scenario 3: one-word title ---
a = runUtterances(["Title Introduction"], 1);
check("s3: title annotation", a.length === 1 && a[0].sentence === "Introduction", JSON.stringify(a));

console.log(failures ? `\n${failures} failure(s)` : "\nall live-logic tests passed");
process.exit(failures ? 1 : 0);
