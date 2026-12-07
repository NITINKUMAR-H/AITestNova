// Run only the tests your change affects (0.4.5). Pure functions,
// no vscode import, so they can be smoke-tested with plain Node.
//
// The flow: the extension runs `git status --porcelain` in the
// workspace, parseGitChangedFiles pulls the changed source files out
// of it, mapChangedToTests matches each one to its test file — by the
// naming convention first (foo.ts → foo.test.ts, foo.py →
// test_foo.py, Foo.java → FooTest.java, foo.go → foo_test.go), then
// by scanning test files for an import of the changed module — and
// buildAffectedTestCommand appends those test files to the
// configured test command in the form that runner accepts. A changed
// file with no test is reported, not hidden: the result says which
// files had no test to run. When the folder is not a git repo, or
// nothing changed, the caller says so instead of running the whole
// suite and calling it "affected".

export interface AffectedMapping { testFiles: string[]; unmatched: string[]; }

// Parse `git status --porcelain` output: each line is "XY <path>"
// (or "XY <old> -> <new>" for renames — the new path is the one
// that exists). Untracked files (??) count too: a new source file's
// test, if it exists, should run. Returns paths relative to the repo
// root, as git prints them.
export function parseGitChangedFiles(gitStatusOutput: string): string[] {
  const out: string[] = [];
  for (const raw of String(gitStatusOutput || '').split(/\r?\n/)) {
    // Do NOT trim: the XY field is fixed-width (" M path", "M  path",
    // "?? path") and trimming eats the space that marks the field.
    const line = raw.replace(/\r$/, '');
    if (!line) { continue; }
    const m = /^[MADRCU?! ]{2}\s+(.+)$/.exec(line);
    if (!m) { continue; }
    let p = m[1].trim();
    const arrow = p.indexOf(' -> ');
    if (arrow !== -1) { p = p.slice(arrow + 4).trim(); }
    p = p.replace(/^"(.*)"$/, '$1');
    if (p && !out.includes(p)) { out.push(p); }
  }
  return out;
}

// The test file(s) a source file conventionally maps to. Returns
// candidates in order — the caller keeps the first one that exists.
export function testFileCandidates(sourceFile: string, language: string): string[] {
  const dir = sourceFile.split('/').slice(0, -1).join('/');
  const base = (sourceFile.split('/').pop() ?? '').replace(/\.[^.]+$/, '');
  const prefix = dir ? `${dir}/` : '';
  switch (language) {
    case 'python':
      return [`${prefix}test_${base}.py`, `${prefix}tests/test_${base}.py`, `${prefix}test/test_${base}.py`];
    case 'java':
    case 'kotlin':
      return [`${prefix}${base}Test.java`, `${prefix}${base}Test.kt`, `${prefix}${base}Tests.java`];
    case 'go':
      return [`${prefix}${base}_test.go`];
    case 'csharp':
      return [`${prefix}${base}Tests.cs`, `${prefix}${base}Test.cs`];
    case 'ruby':
      return [`${prefix}${base}_test.rb`, `${prefix}${base}_spec.rb`];
    case 'php':
      return [`${prefix}${base}Test.php`];
    case 'rust':
      return [`${prefix}${base}_test.rs`];
    case 'c':
    case 'cpp':
      return [`${prefix}${base}_test.c`, `${prefix}${base}_test.cpp`];
    case 'swift':
      return [`${prefix}${base}Tests.swift`];
    default:
      // JS/TS/Svelte: .test. and .spec. next to the source, plus
      // the __tests__ folder convention. .mjs/.cjs test files count
      // too — ESM projects use them.
      return [
        `${prefix}${base}.test.ts`, `${prefix}${base}.test.js`, `${prefix}${base}.test.mjs`, `${prefix}${base}.test.cjs`, `${prefix}${base}.spec.ts`, `${prefix}${base}.spec.js`,
        `${prefix}__tests__/${base}.test.ts`, `${prefix}__tests__/${base}.test.js`,
      ];
  }
}

// Does a test file import the changed module? Checks the import
// lines for the module's base name — './foo', 'foo', 'from foo
// import', 'require("./foo")'. A match on a short generic name
// (utils, index) is weak, so those only count when the import path
// also matches the changed file's directory.
export function testImportsModule(testText: string, sourceFile: string): boolean {
  const base = (sourceFile.split('/').pop() ?? '').replace(/\.[^.]+$/, '');
  if (!base) { return false; }
  const dir = sourceFile.split('/').slice(0, -1).join('/');
  const esc = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:from\\s+['"\`][^'"\`]*${esc}['"\`]|import\\s+(?:[^'"]*?from\\s+)?['"\`][^'"\`]*${esc}['"\`]|require\\s*\\(\\s*['"\`][^'"\`]*${esc}['"\`]\\)|from\\s+${esc}\\s+import|import\\s+${esc}\\b)`);
  if (!re.test(testText)) { return false; }
  if (['index', 'utils', 'helpers', 'main'].includes(base)) {
    // Generic name: only trust it when the import path carries the
    // directory too.
    const dirEsc = dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`${dirEsc}.*${esc}|${esc}.*${dirEsc}`).test(testText);
  }
  return true;
}

// Match changed source files to test files. `exists` answers
// whether a path exists on disk; `listTestFiles` gives the test
// files to scan for imports; `readFile` reads one. Only files that
// look like source code are mapped — config, docs and the test
// files themselves are skipped, and a changed test file runs itself.
export function mapChangedToTests(
  changedFiles: string[],
  listTestFiles: () => string[],
  exists: (p: string) => boolean,
  readFile: (p: string) => string,
  languageFor: (p: string) => string,
): AffectedMapping {
  const testFiles: string[] = [];
  const unmatched: string[] = [];
  const add = (p: string): void => { if (!testFiles.includes(p)) { testFiles.push(p); } };
  const knownTests = listTestFiles();
  const isTestFile = (p: string): boolean => /(^|\/)(test_|__tests__\/|.*\.(test|spec)\.)/.test(p) || /Test\.(java|kt|cs|php)$/.test(p) || /_test\.(go|rb|c|cpp|rs)$/.test(p) || /Tests\.(cs|swift)$/.test(p);
  for (const changed of changedFiles) {
    if (isTestFile(changed)) { add(changed); continue; }
    const lang = languageFor(changed);
    if (lang === 'unknown') { continue; }
    let found = false;
    for (const cand of testFileCandidates(changed, lang)) {
      if (exists(cand)) { add(cand); found = true; break; }
    }
    if (found) { continue; }
    // No conventional test file: scan the known test files for an
    // import of this module.
    for (const t of knownTests) {
      try {
        if (testImportsModule(readFile(t), changed)) { add(t); found = true; }
      } catch { /* unreadable test file — skip it, do not fail the run */ }
    }
    if (!found) { unmatched.push(changed); }
  }
  return { testFiles, unmatched };
}

// Append the affected test files to the test command in the form
// the runner accepts. Returns null when the runner takes no file
// arguments that AITestNova knows — the caller then runs the plain
// command and says so, instead of pretending the run was scoped.
export function buildAffectedTestCommand(baseCommand: string, testFiles: string[]): { command: string; note: string } | null {
  if (!testFiles.length) { return null; }
  const cmd = baseCommand.trim();
  const files = testFiles.map((f) => `"${f}"`).join(' ');
  if (/^(npm|yarn|pnpm)\s+(test|run test)\b/.test(cmd)) {
    return { command: `${cmd} -- ${files}`, note: 'ran with -- so the runner filters to these files' };
  }
  if (/\b(jest|vitest|mocha|pytest|node\s+--test|npx\s+jest|npx\s+vitest)\b/.test(cmd)) {
    return { command: `${cmd} ${files}`, note: 'ran with the affected files as arguments' };
  }
  if (/^go test\b/.test(cmd)) {
    // go test takes package paths, not files: run each test file's
    // directory, deduplicated.
    const dirs = [...new Set(testFiles.map((f) => { const d = f.split('/').slice(0, -1).join('/'); return d ? `./${d}` : '.'; }))];
    return { command: `go test ${dirs.join(' ')}`, note: 'go test takes package paths, so each affected file\'s package ran' };
  }
  if (/^mvn\b/.test(cmd)) {
    const classes = testFiles.map((f) => (f.split('/').pop() ?? '').replace(/\.[^.]+$/, '')).join(',');
    return { command: `${cmd} -Dtest=${classes}`, note: 'ran with -Dtest for the affected test classes' };
  }
  if (/^dotnet test\b/.test(cmd)) {
    const classes = testFiles.map((f) => (f.split('/').pop() ?? '').replace(/\.[^.]+$/, '')).join('|');
    return { command: `${cmd} --filter "FullyQualifiedName~${classes}"`, note: 'ran with --filter for the affected test classes' };
  }
  if (/gradle\w*\s+test\b/.test(cmd)) {
    const classes = testFiles.map((f) => `--tests ${(f.split('/').pop() ?? '').replace(/\.[^.]+$/, '')}`).join(' ');
    return { command: `${cmd} ${classes}`, note: 'ran with --tests for the affected test classes' };
  }
  return null;
}
