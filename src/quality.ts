// Test quality check (0.4.5). Pure functions, no vscode import, so
// they can be smoke-tested with plain Node.
//
// detectTestSmells reads one test file and names the tests that are
// weak — empty, no assertion, asserting a constant against itself,
// only logging, or waiting on a sleep — and the duplicates across the
// file. It never guesses about the code under test: a test is only
// flagged for what is visible in its own body. scoreTestQuality turns
// the smells into a 0–100 score and a grade; the caller shows the
// report in the Health tab. Slow tests are flagged on what the body
// does (sleeps and long explicit timeouts), not on timing, because
// the check does not run the tests.

export type SmellKind = 'empty' | 'no-assertion' | 'tautology' | 'only-logs' | 'slow-risk' | 'duplicate';

export interface TestSmell {
  kind: SmellKind;
  testName: string;
  line: number;
  detail: string;
}

export interface ParsedTest { name: string; line: number; body: string; }

export interface QualityScore { score: number; grade: string; testCount: number; smellCount: number; byKind: Record<string, number>; }

// Split a test file into its tests. JS/TS: test()/it() with a string
// name. Python: def test_*(). Java: @Test methods. Anything else:
// the whole file is one unnamed test, so at least the no-assertion
// and empty checks still apply.
export function parseTests(testText: string, language: string): ParsedTest[] {
  const text = String(testText || '');
  const out: ParsedTest[] = [];
  if (language === 'python') {
    const re = /def (test_[A-Za-z0-9_]*)\s*\([^)]*\)\s*:/g;
    let m: RegExpExecArray | null;
    const starts: { name: string; line: number; index: number }[] = [];
    while ((m = re.exec(text)) !== null) { starts.push({ name: m[1], line: text.slice(0, m.index).split('\n').length - 1, index: m.index }); }
    starts.forEach((s, i) => {
      const end = i + 1 < starts.length ? starts[i + 1].index : text.length;
      out.push({ name: s.name, line: s.line, body: text.slice(s.index, end) });
    });
    return out;
  }
  if (language === 'java' || language === 'csharp' || language === 'kotlin') {
    const re = /(?:@Test\b[\s\S]{0,200}?)?(?:public\s+|private\s+|protected\s+)?(?:void|fun)\s+(test[A-Za-z0-9_]*)\s*\([^)]*\)\s*\{/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const brace = text.indexOf('{', m.index + m[0].length - 1);
      if (brace === -1) { continue; }
      let depth = 0; let end = -1;
      for (let i = brace; i < text.length; i++) {
        if (text[i] === '{') { depth += 1; }
        else if (text[i] === '}') { depth -= 1; if (depth === 0) { end = i; break; } }
      }
      out.push({ name: m[1], line: text.slice(0, m.index).split('\n').length - 1, body: end === -1 ? text.slice(brace) : text.slice(brace, end + 1) });
    }
    return out;
  }
  // JS/TS and everything with test()/it(): find each call, then take
  // the callback body by brace matching so nested blocks do not end
  // the test early.
  const re = /(?:test|it)\s*\(\s*['"`]([^'"`]+)['"`]\s*,/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const brace = text.indexOf('{', m.index);
    if (brace === -1) { out.push({ name: m[1], line: text.slice(0, m.index).split('\n').length - 1, body: '' }); continue; }
    let depth = 0; let end = -1;
    for (let i = brace; i < text.length; i++) {
      if (text[i] === '{') { depth += 1; }
      else if (text[i] === '}') { depth -= 1; if (depth === 0) { end = i; break; } }
    }
    out.push({ name: m[1], line: text.slice(0, m.index).split('\n').length - 1, body: end === -1 ? text.slice(brace) : text.slice(brace, end + 1) });
  }
  if (!out.length && text.trim()) { out.push({ name: '(whole file)', line: 0, body: text }); }
  return out;
}

const ASSERT_WORDS: Record<string, RegExp> = {
  javascript: /\b(expect|assert|should|verify)\b/,
  python: /\b(assert|assertEqual|assertTrue|assertFalse|assertRaises|assertIn|assertIs)\b/,
  java: /\b(assert\w*|Assertions\.|verify\()\b/,
  csharp: /\b(Assert\.|Should\(\)|Verify)\b/,
  go: /\b(Assert|require\.|assert\.)\b/,
  default: /\b(expect|assert)\b/,
};

function bodyWithoutStringsAndComments(body: string): string {
  return body
    .replace(/\/\/[^\n]*/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/#[^\n]*/g, '')
    .replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`/g, "''");
}

function isTautology(code: string, language: string): string | null {
  // A constant asserted against itself: expect(true).toBe(true),
  // assert 1 == 1, assertTrue(True). Strings were blanked above, so
  // a quoted literal is '' on both sides.
  if (language === 'python') {
    const m = /\bassert\s+([A-Za-z0-9_'.]+)\s*(==|!=|is)\s*\1\b/.exec(code);
    if (m) { return `asserts ${m[1]} ${m[2]} ${m[1]} — the same value on both sides, so it can never fail`; }
    if (/\bassert\s+(True|False)\b/.test(code)) { return 'asserts a bare True/False — it can never fail'; }
    return null;
  }
  const m = /expect\s*\(\s*([^,)]+?)\s*\)\s*\.\s*(?:toBe|toEqual|toStrictEqual|toBeTruthy|toBeFalsy)\s*\(\s*([^)]*?)\s*\)/.exec(code);
  if (m && m[1].trim() === m[2].trim() && /^(true|false|\d+|''|null|undefined)$/.test(m[1].trim())) {
    return `asserts ${m[1].trim()} against itself — it can never fail`;
  }
  if (/expect\s*\(\s*(true|false)\s*\)\s*\.\s*toBe\s*\(\s*(true|false)\s*\)/.test(code)) { return 'asserts true against true — it can never fail'; }
  // node:test assert style: assert.equal(true, true), assert(1).
  const am = /assert\s*\.\s*(?:equal|strictEqual|deepEqual|deepStrictEqual)\s*\(\s*([^,]+?)\s*,\s*([^)]+?)\s*\)/.exec(code);
  if (am && am[1].trim() === am[2].trim() && /^(true|false|\d+|''|null|undefined)$/.test(am[1].trim())) {
    return `asserts ${am[1].trim()} against itself — it can never fail`;
  }
  if (/assert\s*\(\s*(true|false|\d+)\s*\)/.test(code)) { return 'asserts a bare constant — it can never fail'; }
  return null;
}

export function detectTestSmells(testText: string, language: string): { tests: ParsedTest[]; smells: TestSmell[] } {
  const tests = parseTests(testText, language);
  const smells: TestSmell[] = [];
  const assertRe = ASSERT_WORDS[language] ?? ASSERT_WORDS.default;
  const seen = new Map<string, ParsedTest>();
  for (const t of tests) {
    const code = bodyWithoutStringsAndComments(t.body);
    const stripped = code.replace(/[{}();,\s]/g, '');
    if (!stripped) {
      smells.push({ kind: 'empty', testName: t.name, line: t.line, detail: 'the test body is empty' });
      continue;
    }
    const tautology = isTautology(code, language);
    if (tautology) {
      smells.push({ kind: 'tautology', testName: t.name, line: t.line, detail: tautology });
      continue;
    }
    if (/console\.log|print\s*\(|System\.out\.print/.test(code) && !assertRe.test(code)) {
      smells.push({ kind: 'only-logs', testName: t.name, line: t.line, detail: 'the test only logs — it never checks anything' });
      continue;
    }
    if (!assertRe.test(code)) {
      smells.push({ kind: 'no-assertion', testName: t.name, line: t.line, detail: 'the test has no assertion (no expect/assert)' });
    }
    // Slow risk: an explicit sleep/wait, or a timeout over 10 seconds.
    // The delay in setTimeout(fn, ms) is the second argument, and the
    // callback can contain its own parens, so the number is read as
    // the largest number in the wait statement, not the first number
    // after the open paren. time.sleep is seconds, not milliseconds.
    const waitStmt = /(setTimeout|setInterval|waitForTimeout|Thread\.sleep|sleep)\s*\([^;]{0,200}/.exec(code);
    if (waitStmt) {
      const nums = waitStmt[0].match(/\d+/g)?.map((n) => parseInt(n, 10)) ?? [];
      const delay = nums.length ? Math.max(...nums) : 0;
      if (delay >= 1000) {
        smells.push({ kind: 'slow-risk', testName: t.name, line: t.line, detail: `waits ${delay} ms (${waitStmt[1]}) — the suite waits on it every run` });
      }
    }
    const pySleep = /time\.sleep\s*\(\s*(\d+(?:\.\d+)?)/.exec(code);
    if (pySleep && parseFloat(pySleep[1]) >= 2) {
      smells.push({ kind: 'slow-risk', testName: t.name, line: t.line, detail: `sleeps ${pySleep[1]} s (time.sleep) — the suite waits on it every run` });
    }
    const timeout = /(?:timeout|test\.timeout|jest\.setTimeout)\s*\(\s*(\d+)/.exec(code);
    if (timeout && parseInt(timeout[1], 10) > 10000) {
      smells.push({ kind: 'slow-risk', testName: t.name, line: t.line, detail: `allows a ${timeout[1]} ms timeout — a slow test hides here` });
    }
    // Duplicate: the same body (whitespace and comments stripped)
    // under a different name.
    const norm = code.replace(/\s+/g, '');
    const prev = seen.get(norm);
    if (prev && prev.name !== t.name) {
      smells.push({ kind: 'duplicate', testName: t.name, line: t.line, detail: `identical body to "${prev.name}" — one of them adds nothing` });
    } else if (!prev) { seen.set(norm, t); }
  }
  return { tests, smells };
}

export function scoreTestQuality(tests: ParsedTest[], smells: TestSmell[]): QualityScore {
  const byKind: Record<string, number> = {};
  for (const s of smells) { byKind[s.kind] = (byKind[s.kind] ?? 0) + 1; }
  let score = 100;
  score -= (byKind['empty'] ?? 0) * 20;
  score -= (byKind['tautology'] ?? 0) * 20;
  score -= (byKind['no-assertion'] ?? 0) * 15;
  score -= (byKind['only-logs'] ?? 0) * 15;
  score -= (byKind['duplicate'] ?? 0) * 10;
  score -= (byKind['slow-risk'] ?? 0) * 5;
  score = Math.max(0, score);
  const grade = score >= 90 ? 'A' : score >= 75 ? 'B' : score >= 60 ? 'C' : 'D';
  return { score, grade, testCount: tests.length, smellCount: smells.length, byKind };
}

export function formatQualityReport(fileName: string, tests: ParsedTest[], smells: TestSmell[], score: QualityScore): string {
  const lines: string[] = [];
  lines.push(`Test quality — ${fileName}: ${score.score}/100 (grade ${score.grade}), ${score.testCount} test(s), ${score.smellCount} smell(s).`);
  if (!smells.length) {
    lines.push('\nNo weak tests found — every test has an assertion that can fail.');
    return lines.join('\n');
  }
  const order: SmellKind[] = ['empty', 'tautology', 'no-assertion', 'only-logs', 'duplicate', 'slow-risk'];
  const labels: Record<SmellKind, string> = { 'empty': 'Empty test', 'tautology': 'Can never fail', 'no-assertion': 'No assertion', 'only-logs': 'Only logs', 'duplicate': 'Duplicate', 'slow-risk': 'Slow risk' };
  for (const kind of order) {
    const group = smells.filter((s) => s.kind === kind);
    if (!group.length) { continue; }
    lines.push(`\n${labels[kind]} (${group.length}):`);
    for (const s of group) { lines.push(`  - "${s.testName}" (line ${s.line + 1}): ${s.detail}`); }
  }
  lines.push('\nFix the empty and can-never-fail tests first — they pass no matter what the code does, so they hide real breakage.');
  return lines.join('\n');
}
