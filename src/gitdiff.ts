// Generate tests from a git diff (0.4.6). Pure functions, no vscode
// import, so they can be smoke-tested with plain Node.
//
// The extension runs `git diff --unified=0 <merge-base>` plus
// `git ls-files --others` for untracked files. parseUnifiedDiff pulls
// out, per changed file, the 0-based line numbers that are new or
// changed in the current version. changedFunctions then maps those
// lines to the functions that contain them — innermost first, so a
// change inside a nested function generates a test for that function,
// not for every function around it. A changed line outside every
// function (imports, top-level config) selects nothing: AITestNova
// generates function tests, and it does not invent a function to test.
import { languageFromFile, parseFunctions, ParsedFunction } from './testgen';
import { maskStringsAndComments } from './textutil';

export interface ChangedFile {
  path: string;
  oldPath?: string;
  /** 0-based line numbers in the current file that the diff added/changed. */
  changedLines: number[];
  deleted: boolean;
  binary: boolean;
}

function cleanDiffPath(raw: string): string {
  let p = raw.trim().replace(/^"(.*)"$/, '$1');
  if (p === '/dev/null') { return p; }
  // Strip the a/ b/ prefix git puts on diff paths.
  if (/^[ab]\//.test(p)) { p = p.slice(2); }
  return p;
}

// Parse `git diff --unified=0` output. Only the new side matters:
// added lines and the anchor line of a pure deletion (so deleting
// lines inside a function still selects that function).
export function parseUnifiedDiff(diffText: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  let current: ChangedFile | null = null;
  let newLine = -1; // 0-based line in the new file for the next +/context line
  let inHunk = false;
  for (const rawLine of String(diffText || '').split(/\r?\n/)) {
    const line = rawLine.replace(/\r$/, '');
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      current = { path: m ? m[2] : '', oldPath: m && m[1] !== m[2] ? m[1] : undefined, changedLines: [], deleted: false, binary: false };
      files.push(current);
      inHunk = false;
      continue;
    }
    if (!current) { continue; }
    if (line.startsWith('rename from ')) { current.oldPath = line.slice('rename from '.length).trim(); continue; }
    if (line.startsWith('rename to ')) { current.path = line.slice('rename to '.length).trim(); continue; }
    if (line.startsWith('deleted file')) { current.deleted = true; continue; }
    if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) { current.binary = true; continue; }
    if (line.startsWith('--- ')) {
      const p = cleanDiffPath(line.slice(4));
      if (p !== '/dev/null' && !current.oldPath) { current.oldPath = p; }
      continue;
    }
    if (line.startsWith('+++ ')) {
      const p = cleanDiffPath(line.slice(4));
      if (p === '/dev/null') { current.deleted = true; }
      else { current.path = p; }
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      const start = parseInt(hunk[1], 10);
      const count = hunk[2] === undefined ? 1 : parseInt(hunk[2], 10);
      newLine = start - 1;
      inHunk = true;
      if (count === 0) {
        // Pure deletion: anchor on the line the deletion sits after,
        // so the function that lost lines is still selected.
        current.changedLines.push(Math.max(0, start - 1));
      }
      continue;
    }
    if (!inHunk) { continue; }
    if (line.startsWith('+')) {
      if (newLine >= 0) { current.changedLines.push(newLine); }
      newLine += 1;
    } else if (line.startsWith('-')) {
      // Deleted line: the new-file position does not advance. The
      // hunk header already anchored pure deletions; mixed hunks
      // select through their added lines.
    } else if (line.startsWith('\\')) {
      // "\ No newline at end of file" — not a content line.
    } else {
      newLine += 1; // context line
    }
  }
  for (const f of files) {
    f.changedLines = [...new Set(f.changedLines)].sort((a, b) => a - b);
    if (f.oldPath === f.path) { delete f.oldPath; }
  }
  return files.filter((f) => f.path);
}

// Is this path a test file? Changed test files are not source to
// generate tests for. Same conventions as run-affected-tests.
export function isTestFilePath(p: string): boolean {
  return /(^|\/)(test_|__tests__\/|.*\.(test|spec)\.)/.test(p)
    || /Test\.(java|kt|php)$/.test(p)
    || /_test\.(go|rb|c|cpp|rs)$/.test(p)
    || /Tests\.(cs|swift)$/.test(p);
}

// The last line (0-based, inclusive) of a function's span. Brace
// languages use balanced braces on masked text (strings/comments
// cannot fake a brace); Python uses indentation; Ruby counts
// def/class/module/if/for/while/case/begin against `end`.
export function functionEndLine(text: string, fn: ParsedFunction, language: string): number {
  const lines = text.split('\n');
  const start = Math.min(fn.line, lines.length - 1);
  if (language === 'python') {
    const defIndent = (lines[start].match(/^\s*/) ?? [''])[0].length;
    let end = start;
    for (let i = start + 1; i < lines.length; i++) {
      if (lines[i].trim() === '') { continue; }
      const indent = (lines[i].match(/^\s*/) ?? [''])[0].length;
      if (indent <= defIndent) { break; }
      end = i;
    }
    return end;
  }
  if (language === 'ruby') {
    let depth = 0;
    for (let i = start; i < lines.length; i++) {
      const masked = maskStringsAndComments(lines[i], 'ruby');
      const opens = (masked.match(/\b(def|class|module|if|unless|for|while|until|case|begin)\b/g) ?? []).length;
      const closes = (masked.match(/\bend\b/g) ?? []).length;
      depth += opens - closes;
      if (i > start && depth <= 0) { return i; }
      if (i === start && depth <= 0) { depth = 1; }
    }
    return lines.length - 1;
  }
  const masked = maskStringsAndComments(text, language);
  const lineStart = lines.slice(0, start).join('\n').length + (start > 0 ? 1 : 0);
  const brace = masked.indexOf('{', lineStart);
  const semi = masked.indexOf(';', lineStart);
  const arrow = masked.indexOf('=>', lineStart);
  if (brace === -1 || (semi !== -1 && semi < brace && (arrow === -1 || semi < arrow))) {
    // Expression-bodied arrow or a declaration with no body block:
    // the span runs to the terminating semicolon (or the signature
    // line itself when there is none).
    const stop = semi === -1 ? lineStart + lines[start].length : semi;
    return text.slice(0, stop).split('\n').length - 1;
  }
  let depth = 0;
  for (let i = brace; i < masked.length; i++) {
    if (masked[i] === '{') { depth += 1; }
    else if (masked[i] === '}') {
      depth -= 1;
      if (depth === 0) { return text.slice(0, i).split('\n').length - 1; }
    }
  }
  return lines.length - 1;
}

export interface ChangedFunction {
  fn: ParsedFunction;
  startLine: number;
  endLine: number;
  changedLines: number[];
}

// The functions a set of changed lines touches. Each changed line
// selects the innermost function containing it; a line outside every
// function selects nothing.
export function changedFunctions(text: string, language: string, changedLines: number[]): ChangedFunction[] {
  if (!changedLines.length) { return []; }
  const fns = parseFunctions(text, language)
    .map((fn) => ({ fn, startLine: fn.line, endLine: functionEndLine(text, fn, language), changedLines: [] as number[] }))
    .sort((a, b) => a.startLine - b.startLine || b.endLine - a.endLine);
  for (const line of changedLines) {
    const containing = fns.filter((f) => line >= f.startLine && line <= f.endLine);
    if (!containing.length) { continue; }
    // Innermost = smallest span; ties go to the later start (the
    // nested one), then to the first parsed.
    containing.sort((a, b) => (a.endLine - a.startLine) - (b.endLine - b.startLine) || b.startLine - a.startLine);
    containing[0].changedLines.push(line);
  }
  return fns.filter((f) => f.changedLines.length > 0);
}

export interface DiffFilePlan {
  path: string;
  language: string;
  changed: ChangedFunction[];
  /** Changed lines that fell outside every function. */
  outsideLines: number[];
}

// Plan one changed file: which of its functions get tests. Returns
// null for files AITestNova does not generate for (deleted, binary,
// test files, unsupported types) — the caller reports them as
// skipped instead of guessing.
export function planDiffFile(file: ChangedFile, text: string): DiffFilePlan | null {
  if (file.deleted || file.binary || isTestFilePath(file.path)) { return null; }
  const language = languageFromFile(file.path);
  if (language === 'unknown') { return null; }
  const changed = changedFunctions(text, language, file.changedLines);
  const covered = new Set(changed.flatMap((c) => c.changedLines));
  return {
    path: file.path,
    language,
    changed,
    outsideLines: file.changedLines.filter((l) => !covered.has(l)),
  };
}

// The prompt for AI generation from a diff: only the changed
// functions, with their current code and the changed line numbers,
// so the model tests the change instead of the whole file.
export function buildGitDiffPrompt(filePath: string, text: string, changed: ChangedFunction[]): string {
  const lines = text.split('\n');
  const blocks = changed.map((c) => {
    const code = lines.slice(c.startLine, c.endLine + 1).join('\n');
    const changedAt = c.changedLines.map((l) => l + 1).join(', ');
    return `Function ${c.fn.name} (changed line(s): ${changedAt}):\n${code}`;
  });
  return `Write only unit tests for the changed function(s) below from ${filePath}. These are the only functions that changed in the current branch — do not write tests for any other function. Include normal, empty and error cases, and cover the changed lines. Do not explain.\n\n${blocks.join('\n\n')}`;
}
