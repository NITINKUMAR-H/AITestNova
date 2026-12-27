// Checks for the three 0.4.6 features: generate tests from git
// diff, coverage gate in CI, shareable HTML report export.
// Run: npm test (compiles first, then runs this file).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const GD = require('./out/gitdiff.js');
const CI = require('./out/ci.js');
const RP = require('./out/report.js');
let pass = 0, fail = 0;
function check(name, cond, extra) { if (cond) { pass++; } else { fail++; console.log('FAIL:', name, extra ?? ''); } }

// ---------- (1) parseUnifiedDiff ----------
const diff = [
  'diff --git a/src/calc.js b/src/calc.js',
  'index 111..222 100644',
  '--- a/src/calc.js',
  '+++ b/src/calc.js',
  '@@ -2,0 +3 @@',
  '+  return a + b + 1;',
  '@@ -8,2 +9,0 @@',
  '-  const old = 1;',
  '-  return old;',
  'diff --git a/src/old.js b/src/new.js',
  'similarity index 90%',
  'rename from src/old.js',
  'rename to src/new.js',
  '--- a/src/old.js',
  '+++ b/src/new.js',
  '@@ -1 +1 @@',
  '-const x = 1;',
  '+const x = 2;',
  'diff --git a/gone.js b/gone.js',
  'deleted file mode 100644',
  '--- a/gone.js',
  '+++ /dev/null',
  '@@ -1 +0,0 @@',
  '-gone',
  'diff --git a/logo.png b/logo.png',
  'Binary files a/logo.png and b/logo.png differ',
].join('\n');
const files = GD.parseUnifiedDiff(diff);
check('diff: 4 files', files.length === 4, JSON.stringify(files));
check('diff: added line 0-based', JSON.stringify(files[0].changedLines) === '[2,8]', JSON.stringify(files[0]));
check('diff: rename path', files[1].path === 'src/new.js' && files[1].oldPath === 'src/old.js', JSON.stringify(files[1]));
check('diff: rename changed line', JSON.stringify(files[1].changedLines) === '[0]');
check('diff: deleted flagged', files[2].deleted === true);
check('diff: binary flagged', files[3].binary === true);
check('diff: empty input', GD.parseUnifiedDiff('').length === 0);

// ---------- (1b) changedFunctions ----------
const js = [
  'import fs from "fs";',          // 0
  '',                              // 1
  'export function add(a, b) {',   // 2
  '  return a + b;',               // 3
  '}',                             // 4
  '',                              // 5
  'export function outer(x) {',    // 6
  '  function inner(y) {',         // 7
  '    return y * 2;',             // 8
  '  }',                           // 9
  '  return inner(x) + 1;',        // 10
  '}',                             // 11
  'const VERSION = 2;',            // 12
].join('\n');
let changed = GD.changedFunctions(js, 'javascript', [3]);
check('js: only add selected', changed.length === 1 && changed[0].fn.name === 'add', JSON.stringify(changed.map(c => c.fn.name)));
changed = GD.changedFunctions(js, 'javascript', [8]);
check('js: innermost inner selected, not outer', changed.length === 1 && changed[0].fn.name === 'inner', JSON.stringify(changed.map(c => c.fn.name)));
changed = GD.changedFunctions(js, 'javascript', [10]);
check('js: outer body line selects outer', changed.length === 1 && changed[0].fn.name === 'outer');
changed = GD.changedFunctions(js, 'javascript', [0, 12]);
check('js: import/top-level selects nothing', changed.length === 0);
changed = GD.changedFunctions(js, 'javascript', [3, 8]);
check('js: two functions', changed.map(c => c.fn.name).join(',') === 'add,inner');

const py = [
  'import os',                     // 0
  '',                              // 1
  'def add(a, b):',                // 2
  '    return a + b',              // 3
  '',                              // 4
  'def sub(a, b):',                // 5
  '    return a - b',              // 6
].join('\n');
changed = GD.changedFunctions(py, 'python', [6]);
check('py: only sub selected', changed.length === 1 && changed[0].fn.name === 'sub', JSON.stringify(changed.map(c => c.fn.name)));
check('py: span end', GD.changedFunctions(py, 'python', [3])[0].endLine === 3);

const plan = GD.planDiffFile({ path: 'src/calc.js', changedLines: [0, 3], deleted: false, binary: false }, js);
check('plan: changed + outside lines', plan && plan.changed.length === 1 && JSON.stringify(plan.outsideLines) === '[0]', JSON.stringify(plan));
check('plan: test file skipped', GD.planDiffFile({ path: 'src/calc.test.js', changedLines: [0], deleted: false, binary: false }, js) === null);
check('plan: deleted skipped', GD.planDiffFile({ path: 'src/calc.js', changedLines: [], deleted: true, binary: false }, js) === null);
check('plan: unknown type skipped', GD.planDiffFile({ path: 'notes.md', changedLines: [0], deleted: false, binary: false }, '# hi') === null);
const prompt = GD.buildGitDiffPrompt('src/calc.js', js, GD.changedFunctions(js, 'javascript', [3]));
check('prompt: names changed fn + line', prompt.includes('Function add') && prompt.includes('changed line(s): 4') && prompt.includes('only functions that changed'), prompt.slice(0, 200));
check('prompt: excludes unchanged fn code', !prompt.includes('function outer'));

// ---------- (2) coverage gate ----------
check('baseline file round-trip', CI.parseCoverageBaseline(CI.coverageBaselineFile(82.54)) === 82.5);
check('baseline parse garbage', CI.parseCoverageBaseline('nope') === null && CI.parseCoverageBaseline('{"coverage": 140}') === null);
check('gate pass at baseline', CI.evaluateCoverageGate(80, 80).pass === true);
check('gate fail below', CI.evaluateCoverageGate(79.9, 80).pass === false && CI.evaluateCoverageGate(79.9, 80).delta === -0.1);
for (const stack of ['node', 'python', 'go', 'java', 'unknown']) {
  const wf = CI.generateCIWorkflow(stack);
  check(`workflow ${stack}: gate step`, wf.includes('AITestNova coverage gate') && wf.includes('.aitestnova/coverage-baseline.json'));
  check(`workflow ${stack}: artifact kept`, wf.includes('actions/upload-artifact@v4'));
}
check('workflow custom command kept', CI.generateCIWorkflow('node', 'npm run check').includes('- run: npm run check'));
check('workflow python coverage paths', CI.generateCIWorkflow('python').includes('coverage/coverage.json'));
check('workflow go coverage path', CI.generateCIWorkflow('go').includes('-coverprofile=coverage/coverage.out'));

// Run the actual gate script the workflow embeds.
function runGate(setup) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aitestnova-gate-'));
  try {
    setup(dir);
    const script = path.join(dir, 'gate.py');
    fs.writeFileSync(script, CI.coverageGatePython());
    try {
      const stdout = execFileSync('python3', [script], { cwd: dir, encoding: 'utf8' });
      return { code: 0, stdout };
    } catch (e) {
      return { code: e.status, stdout: String(e.stdout ?? '') };
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
function writeBaseline(dir, v) {
  fs.mkdirSync(path.join(dir, '.aitestnova'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.aitestnova', 'coverage-baseline.json'), CI.coverageBaselineFile(v));
}
let gate = runGate((dir) => {
  writeBaseline(dir, 80);
  fs.mkdirSync(path.join(dir, 'coverage'));
  fs.writeFileSync(path.join(dir, 'coverage', 'coverage-summary.json'), JSON.stringify({ total: { lines: { pct: 75 } } }));
});
check('gate script: fails below baseline', gate.code === 1 && /dropped below/.test(gate.stdout), JSON.stringify(gate));
gate = runGate((dir) => {
  writeBaseline(dir, 80);
  fs.mkdirSync(path.join(dir, 'coverage'));
  fs.writeFileSync(path.join(dir, 'coverage', 'coverage-summary.json'), JSON.stringify({ total: { lines: { pct: 85 } } }));
});
check('gate script: passes above baseline', gate.code === 0 && /passed/.test(gate.stdout), JSON.stringify(gate));
gate = runGate((dir) => {
  writeBaseline(dir, 50);
  fs.writeFileSync(path.join(dir, 'coverage.out'), 'mode: set\nexample.com/a.go:3.1,5.2 2 1\nexample.com/a.go:7.1,9.2 2 0\n');
});
check('gate script: go coverprofile 50%', gate.code === 0 && /50\.0%/.test(gate.stdout), JSON.stringify(gate));
gate = runGate((dir) => {
  writeBaseline(dir, 90);
  fs.writeFileSync(path.join(dir, 'coverage.xml'), '<coverage line-rate="0.5"></coverage>');
});
check('gate script: cobertura xml fails', gate.code === 1, JSON.stringify(gate));
gate = runGate(() => {});
check('gate script: no baseline warns, does not fail', gate.code === 0 && /did not run/.test(gate.stdout), JSON.stringify(gate));
gate = runGate((dir) => writeBaseline(dir, 80));
check('gate script: no coverage warns, does not invent', gate.code === 0 && /did not run/.test(gate.stdout), JSON.stringify(gate));

// ---------- (3) HTML report ----------
const html = RP.generateHtmlReport({
  generatedAt: '2026-12-27T17:04:00.000Z',
  workspaceName: 'shop<script>alert(1)</script>',
  version: '0.4.6',
  recorded: [{ name: 'GET <b>users</b>', method: 'GET', url: 'https://example.com/users?x="1"', expectedStatus: 200, recordedAt: '2026-12-27T10:00:00.000Z' }],
  suites: [{ name: 'Checkout & flow', testCount: 3 }],
  lastReplay: { pass: 4, total: 5, at: '2026-12-27T11:00:00.000Z' },
  replayHistory: [{ at: '2026-12-27T11:00:00.000Z', pass: 4, total: 5 }],
  lastCoverage: 82.5,
  baselineCoverage: 80,
  coverageHistory: [{ at: '2026-12-27T11:05:00.000Z', value: 82.5, rel: 'coverage/coverage-summary.json' }],
  stabilityHistory: [{ at: '2026-12-27T11:10:00.000Z', pass: 5, total: 5 }],
  flaky: [{ name: 'flaky "one"', runs: 10, fails: 2, lastFail: '2026-12-27T11:00:00.000Z' }],
  quarantined: ['flaky "one"'],
  mutationHistory: [{ at: '2026-12-27T11:15:00.000Z', file: '/home/user/shop/src/calc.js', score: 75, killed: 6, survived: 2, unknown: 0 }],
});
check('report: standalone html', html.startsWith('<!DOCTYPE html>') && html.includes('</html>'));
check('report: no scripts', !/<script/i.test(html));
check('report: no external resources', !/(src|href)\s*=\s*"https?:/i.test(html));
check('report: workspace escaped', html.includes('shop&lt;script&gt;') && !html.includes('<script>alert'));
check('report: test name escaped', html.includes('GET &lt;b&gt;users&lt;/b&gt;'));
check('report: url escaped', html.includes('x=&quot;1&quot;'));
check('report: pass rate + coverage', html.includes('80%') && html.includes('82.5%') && html.includes('baseline 80%'));
check('report: mutation file basename only', html.includes('calc.js') && !html.includes('/home/user/shop'));
check('report: secrets note', /headers and response bodies are not included/.test(html));
const empty = RP.generateHtmlReport({
  generatedAt: '2026-12-27T17:04:00.000Z', recorded: [], suites: [],
  replayHistory: [], coverageHistory: [], stabilityHistory: [], flaky: [], quarantined: [], mutationHistory: [],
});
check('report: empty state honest', empty.includes('Nothing recorded yet.') && empty.includes('not measured'));
check('report filename', RP.reportFileName(new Date(2026, 11, 27)) === 'aitestnova-report-2026-12-27.html');

console.log(`\ntest-046: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
