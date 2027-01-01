// Dead test detection (0.4.7). Pure functions, no vscode import,
// so they can be smoke-tested with plain Node.
//
// A dead test references a function that no longer exists — it was
// deleted or renamed, and the test either fails to import or, worse,
// was quietly skipped and nobody noticed. findDeadTests reads what
// each test file imports from the workspace's own modules and
// checks those names against the functions that actually exist in
// the source files. Imports from packages (react, pytest, stdlib)
// are never flagged: only relative JS imports and Python imports of
// a module that lives in the workspace are checked, because only
// those are the user's own code. A describe block named exactly
// like a function that no longer exists is reported separately as
// "possible" — naming is evidence, not proof. Names defined inside
// the test file itself (helpers) are never flagged.

import { parseFunctions } from './testgen';
import { parseTests } from './quality';

export interface WorkspaceFile { path: string; text: string; language: string; }

export interface DeadTestRef {
  testFile: string;
  name: string;
  kind: 'imported-missing' | 'module-missing' | 'describe-name';
  detail: string;
  tests: string[];
}

export interface DeadTestResult {
  dead: DeadTestRef[];
  possible: DeadTestRef[];
  testFilesChecked: number;
  sourceFilesChecked: number;
  referencesChecked: number;
}

// Every function/class/const name a source file defines, from the
// shared parser plus export/definition shapes it may not return.
export function definedNames(file: WorkspaceFile): Set<string> {
  const names = new Set<string>();
  try {
    for (const fn of parseFunctions(file.text, file.language)) { names.add(fn.name); }
  } catch { /* unparsable file — the regex pass below still runs */ }
  const patterns = [
    /(?:export\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/g,
    /(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/g,
    /(?:export\s+)?class\s+([A-Za-z_$][\w$]*)/g,
    /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/gm,
    /^\s*class\s+([A-Za-z_]\w*)/gm,
    /exports\.([A-Za-z_$][\w$]*)\s*=/g,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(file.text)) !== null) { names.add(m[1]); }
  }
  return names;
}

interface ImportRef { names: string[]; modulePath: string; }

// What a test file imports from the workspace's own modules.
// JS/TS: relative imports and requires only. Python: from-imports
// whose module matches a workspace source file (checked by caller
// via modulePath), plus plain imports of such modules.
export function importedNames(testFile: WorkspaceFile): ImportRef[] {
  const refs: ImportRef[] = [];
  const text = testFile.text;
  if (testFile.language === 'python') {
    const fromRe = /^\s*from\s+([\w.]+)\s+import\s+\(?([^)\n]+)\)?/gm;
    let m: RegExpExecArray | null;
    while ((m = fromRe.exec(text)) !== null) {
      const names = m[2].split(',').map((s) => s.trim().split(/\s+as\s+/)[0].trim()).filter((s) => /^[A-Za-z_]\w*$/.test(s) && s !== '*');
      if (names.length) { refs.push({ names, modulePath: m[1] }); }
    }
    return refs;
  }
  const namedRe = /import\s+(?:type\s+)?\{([^}]+)\}\s+from\s+['"](\.[^'"]+)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = namedRe.exec(text)) !== null) {
    const names = m[1].split(',').map((s) => s.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0].trim()).filter((s) => /^[A-Za-z_$][\w$]*$/.test(s));
    if (names.length) { refs.push({ names, modulePath: m[2] }); }
  }
  const reqRe = /(?:const|let|var)\s+\{([^}]+)\}\s*=\s*require\(\s*['"](\.[^'"]+)['"]\s*\)/g;
  while ((m = reqRe.exec(text)) !== null) {
    const names = m[1].split(',').map((s) => s.trim().split(/\s*:\s*/)[0].trim()).filter((s) => /^[A-Za-z_$][\w$]*$/.test(s));
    if (names.length) { refs.push({ names, modulePath: m[2] }); }
  }
  return refs;
}

function baseName(p: string): string {
  return (p.split('/').pop() ?? '').replace(/\.[^.]+$/, '');
}

// Resolve a relative JS import to a scanned source file, trying
// the usual extensions and index files. Returns undefined when the
// module is not among the scanned sources.
function resolveModule(testPath: string, modulePath: string, sources: WorkspaceFile[]): WorkspaceFile | undefined {
  const dir = testPath.split('/').slice(0, -1);
  const parts = [...dir];
  for (const seg of modulePath.split('/')) {
    if (seg === '.' || seg === '') { continue; }
    if (seg === '..') { parts.pop(); } else { parts.push(seg); }
  }
  const target = parts.join('/').replace(/\.[^.]+$/, '');
  return sources.find((s) => s.path.replace(/\.[^.]+$/, '') === target || s.path.replace(/\.[^.]+$/, '') === `${target}/index`);
}

export function findDeadTests(testFiles: WorkspaceFile[], sourceFiles: WorkspaceFile[]): DeadTestResult {
  const dead: DeadTestRef[] = [];
  const possible: DeadTestRef[] = [];
  let referencesChecked = 0;
  const namesByFile = new Map<string, Set<string>>();
  const allNames = new Set<string>();
  for (const s of sourceFiles) {
    const names = definedNames(s);
    namesByFile.set(s.path, names);
    names.forEach((n) => allNames.add(n));
  }
  const sourceBases = new Set(sourceFiles.map((s) => baseName(s.path)));

  for (const t of testFiles) {
    const localNames = definedNames(t);
    const tests = parseTests(t.text, t.language);
    const testsMentioning = (name: string): string[] =>
      tests.filter((x) => x.name.includes(name) || new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\(`).test(x.body)).map((x) => x.name);
    const importedHere = new Set<string>();

    for (const ref of importedNames(t)) {
      if (t.language === 'python') {
        // Only workspace modules: a from-import of a module with no
        // matching source file is a package/stdlib import, and
        // flagging those would bury the real findings.
        const modBase = ref.modulePath.split('.').pop() ?? '';
        if (!sourceBases.has(modBase)) { continue; }
        const target = sourceFiles.find((s) => baseName(s.path) === modBase);
        const targetNames = target ? namesByFile.get(target.path) ?? new Set<string>() : allNames;
        for (const name of ref.names) {
          importedHere.add(name);
          referencesChecked += 1;
          if (localNames.has(name)) { continue; }
          if (!targetNames.has(name) && !allNames.has(name)) {
            dead.push({ testFile: t.path, name, kind: 'imported-missing', detail: `imports ${name} from ${ref.modulePath}, but no function or class named ${name} exists in the workspace source files`, tests: testsMentioning(name) });
          }
        }
        continue;
      }
      const target = resolveModule(t.path, ref.modulePath, sourceFiles);
      for (const name of ref.names) {
        importedHere.add(name);
        referencesChecked += 1;
        if (localNames.has(name)) { continue; }
        if (!target) {
          // The module itself is gone (or outside the scanned
          // sources). Only call it dead when the name exists
          // nowhere in the workspace either.
          if (!allNames.has(name)) {
            dead.push({ testFile: t.path, name, kind: 'module-missing', detail: `imports ${name} from '${ref.modulePath}', but that module was not found among the workspace source files and ${name} exists nowhere in them`, tests: testsMentioning(name) });
          }
          continue;
        }
        const targetNames = namesByFile.get(target.path) ?? new Set<string>();
        if (!targetNames.has(name) && !allNames.has(name)) {
          dead.push({ testFile: t.path, name, kind: 'imported-missing', detail: `imports ${name} from '${ref.modulePath}' (${target.path}), but ${name} no longer exists there or anywhere in the workspace`, tests: testsMentioning(name) });
        }
      }
    }

    // Describe blocks named exactly like a function: when that
    // function no longer exists and the name is not imported or
    // defined locally, the suite is probably testing deleted code.
    // Reported as possible, not definite — a describe name is
    // naming, not a reference.
    if (t.language !== 'python') {
      const describeRe = /describe\s*\(\s*['"`]([A-Za-z_$][\w$]*)['"`]/g;
      let m: RegExpExecArray | null;
      const seen = new Set<string>();
      while ((m = describeRe.exec(t.text)) !== null) {
        const name = m[1];
        if (seen.has(name)) { continue; }
        seen.add(name);
        if (allNames.has(name) || localNames.has(name) || importedHere.has(name)) { continue; }
        // Only identifier-shaped names that look like functions
        // (camelCase or snake_case), not plain words like "login".
        if (!/[A-Z_]/.test(name.slice(1))) { continue; }
        possible.push({ testFile: t.path, name, kind: 'describe-name', detail: `describe('${name}') names a function that does not exist in the workspace source files`, tests: tests.filter((x) => x.body.includes(name)).map((x) => x.name) });
      }
    }
  }

  return { dead, possible, testFilesChecked: testFiles.length, sourceFilesChecked: sourceFiles.length, referencesChecked };
}

export function formatDeadTestReport(result: DeadTestResult): string {
  const lines: string[] = [];
  lines.push(`Dead test check: ${result.testFilesChecked} test file(s) against ${result.sourceFilesChecked} source file(s), ${result.referencesChecked} imported reference(s) checked.`);
  if (!result.dead.length && !result.possible.length) {
    lines.push('\nNo dead tests found — every function your tests import still exists.');
    return lines.join('\n');
  }
  if (result.dead.length) {
    lines.push(`\nDead references (${result.dead.length}) — these functions no longer exist:`);
    for (const d of result.dead) {
      lines.push(`  - ${d.testFile}: ${d.detail}${d.tests.length ? `\n      tests using it: ${d.tests.map((x) => `"${x}"`).join(', ')}` : ''}`);
    }
  }
  if (result.possible.length) {
    lines.push(`\nPossible dead suites (${result.possible.length}) — describe blocks naming a missing function:`);
    for (const d of result.possible) {
      lines.push(`  - ${d.testFile}: ${d.detail}`);
    }
  }
  lines.push('\nNothing was deleted. A dead reference usually means the function was deleted or renamed — update the test to the new name, or delete the test if the feature is gone. Imports from packages were not checked, only your own modules.');
  return lines.join('\n');
}
