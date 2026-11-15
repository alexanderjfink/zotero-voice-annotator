// Tests for the Python matcher: exact, fuzzy, coverage rule, strict page,
// first-word anchoring. Run: node test/match.test.js
const { execFileSync } = require("child_process");
const path = require("path");

const PDF = path.join(__dirname, "fixture.pdf");
const HELPER = path.join(__dirname, "..", "scripts", "zaa-helper.py");
const PY = process.env.ZVA_PYTHON || "/usr/bin/python3";

let failures = 0;
function check(name, cond, extra) {
  if (cond) { console.log("  ok  ", name); }
  else { failures++; console.log("  FAIL", name, extra ? "-> " + extra : ""); }
}

function match(quote, pageHint, strict) {
  const args = [HELPER, "match", "--pdf", PDF, "--quote", quote];
  if (pageHint !== undefined) {
    args.push("--page-hint", String(pageHint));
    if (strict) args.push("--strict-page");
  }
  return JSON.parse(execFileSync(PY, args, { encoding: "utf8" }));
}

// --- exact match ---
let r = match("Our analysis was set to extract technical");
check("exact: found", r.found === true, JSON.stringify(r));
check("exact: page 0", r.pageIndex === 0, JSON.stringify(r));
check("exact: correct sentence", /Our analysis was set to extract/.test(r.sentence || ""), r.sentence);

// --- fuzzy with dropped words ---
r = match("our set to extract technical policy goals");
check("fuzzy: found", r.found === true, JSON.stringify(r));
check("fuzzy: flagged fuzzy", r.fuzzy === true, JSON.stringify(r));
check("fuzzy: full sentence", /^Our analysis/.test((r.sentence || "").trim()), r.sentence);

// --- coverage: a weak 3-word fragment must not beat the full sentence ---
r = match("means that we search for policy goals and this is important");
check("coverage: full sentence (not 3-word fragment)", r.fuzzy === true && (r.matched_words || 0) >= 5, JSON.stringify(r));

// --- strict page hint: right page finds it ---
r = match("definition of policy goals", 1, true);
check("strict page 1: found", r.found === true && r.pageIndex === 1, JSON.stringify(r));

// --- strict page hint: wrong page does not ---
r = match("definition of policy goals", 0, true);
check("strict page 0: not found", r.found === false, JSON.stringify(r));

// --- a garbled FIRST word is rescued by dropping leading words ---
r = match("the analysis was set to extract technical", 0, true);
check("garbled first word: rescued", r.found === true && (r.matched_words || 0) >= 5, JSON.stringify(r));

// --- an unrelated phrase must not fuzzy-match a sentence on shared stopwords ---
r = match("this murder must continue", 0, true);
check("unrelated phrase: no full-sentence fuzzy", !(r.fuzzy && (r.matched_words || 0) >= 3), JSON.stringify(r));

// --- one-word heading (Title trigger) ---
r = match("Introduction", 1, true);
check("1-word heading: found", r.found === true && r.matched_words === 1, JSON.stringify(r));

console.log(failures ? `\n${failures} failure(s)` : "\nall match tests passed");
process.exit(failures ? 1 : 0);
