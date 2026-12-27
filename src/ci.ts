// Pure CI workflow generation for AITestNova. No vscode import.
export type Stack = 'node' | 'python' | 'go' | 'java' | 'unknown';
export function detectStack(files: string[]): Stack {
  if (files.includes('package.json')) { return 'node'; }
  if (files.includes('go.mod')) { return 'go'; }
  if (files.includes('pom.xml') || files.includes('build.gradle')) { return 'java'; }
  if (files.includes('requirements.txt') || files.includes('pyproject.toml')) { return 'python'; }
  return 'unknown';
}

// The saved coverage baseline lives in the repo so CI can read it:
// .aitestnova/coverage-baseline.json with {"coverage": 82.5}. The
// editor writes it when the user sets a baseline (and when the CI
// workflow is created with a baseline already known). Commit it —
// the gate compares every CI run against this number.
export const COVERAGE_BASELINE_PATH = '.aitestnova/coverage-baseline.json';

export function coverageBaselineFile(baseline: number): string {
  const value = Math.round(baseline * 10) / 10;
  return `${JSON.stringify({ coverage: value, savedBy: 'AITestNova' }, null, 2)}\n`;
}

export function parseCoverageBaseline(text: string): number | null {
  try {
    const data = JSON.parse(text) as { coverage?: unknown; baseline?: unknown };
    const value = typeof data.coverage === 'number' ? data.coverage
      : typeof data.baseline === 'number' ? data.baseline : null;
    return value !== null && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
  } catch { return null; }
}

export function evaluateCoverageGate(current: number, baseline: number): { pass: boolean; delta: number } {
  const delta = Math.round((current - baseline) * 10) / 10;
  return { pass: current + 1e-9 >= baseline, delta };
}

// The gate itself runs in CI as a small Python step (python3 is on
// every GitHub-hosted runner). It reads the baseline file and the
// coverage output the test step just wrote — Jest summary/final
// JSON, coverage.py JSON/XML, Cobertura XML, JaCoCo XML, or a Go
// coverprofile — and exits 1 when coverage dropped below the
// baseline. No baseline file, or no coverage output to read, is a
// loud warning, not a silent pass dressed up as a gate: the step
// says the gate did not run. It never invents a coverage number.
export function coverageGatePython(): string {
  return [
    'import json, os, re, sys',
    'baseline_path = ".aitestnova/coverage-baseline.json"',
    'if not os.path.exists(baseline_path):',
    '    print("::warning::AITestNova coverage gate did not run: no saved baseline at " + baseline_path + ". Set a baseline in AITestNova (Coverage tab) and commit that file.")',
    '    sys.exit(0)',
    'try:',
    '    baseline = float(json.load(open(baseline_path)).get("coverage"))',
    'except Exception as e:',
    '    print("::error::AITestNova coverage gate: baseline file is unreadable: " + str(e))',
    '    sys.exit(1)',
    'def from_jest_summary(p):',
    '    d = json.load(open(p)); return float(d["total"]["lines"]["pct"])',
    'def from_istanbul(p):',
    '    d = json.load(open(p)); covered = total = 0',
    '    for f in d.values():',
    '        for hits in (f.get("s") or {}).values():',
    '            total += 1; covered += 1 if hits else 0',
    '    return 100.0 * covered / total if total else None',
    'def from_coverage_py(p):',
    '    d = json.load(open(p)); return float(d["totals"]["percent_covered"])',
    'def from_xml(p):',
    '    t = open(p, encoding="utf-8", errors="ignore").read()',
    '    m = re.search(r\'<counter[^>]*type="LINE"[^>]*missed="(\\d+)"[^>]*covered="(\\d+)"\', t)',
    '    if not m:',
    '        m = re.search(r\'<counter[^>]*type="LINE"[^>]*covered="(\\d+)"[^>]*missed="(\\d+)"\', t)',
    '        if m: missed, covered = int(m.group(2)), int(m.group(1))',
    '        else: missed = covered = None',
    '    else:',
    '        missed, covered = int(m.group(1)), int(m.group(2))',
    '    if covered is not None and (covered + missed) > 0:',
    '        return 100.0 * covered / (covered + missed)',
    '    m = re.search(r\'line-rate="([0-9.]+)"\', t)',
    '    return float(m.group(1)) * 100.0 if m else None',
    'def from_go(p):',
    '    covered = total = 0',
    '    for line in open(p, encoding="utf-8", errors="ignore"):',
    '        parts = line.strip().split()',
    '        if len(parts) < 3 or parts[0] == "mode:": continue',
    '        try: stmts, hits = int(parts[-2]), int(parts[-1])',
    '        except ValueError: continue',
    '        total += stmts; covered += stmts if hits else 0',
    '    return 100.0 * covered / total if total else None',
    'readers = [',
    '    ("coverage/coverage-summary.json", from_jest_summary),',
    '    ("coverage/coverage-final.json", from_istanbul),',
    '    ("coverage/coverage.json", from_coverage_py),',
    '    ("coverage/coverage.xml", from_xml),',
    '    ("coverage.xml", from_xml),',
    '    ("coverage/cobertura-coverage.xml", from_xml),',
    '    ("coverage/coverage.cobertura.xml", from_xml),',
    '    ("coverage/jacoco.xml", from_xml),',
    '    ("coverage/jacocoTestReport.xml", from_xml),',
    '    ("target/site/jacoco/jacoco.xml", from_xml),',
    '    ("coverage/coverage.out", from_go),',
    '    ("coverage.out", from_go),',
    ']',
    'current = None; source = None',
    'for path, reader in readers:',
    '    if os.path.exists(path):',
    '        try: current = reader(path)',
    '        except Exception: current = None',
    '        if current is not None:',
    '            source = path; break',
    'if current is None:',
    '    print("::warning::AITestNova coverage gate did not run: no readable coverage output found. Run the tests with coverage so the gate has a number to compare.")',
    '    sys.exit(0)',
    'print(f"AITestNova coverage gate: {current:.1f}% from {source}, baseline {baseline:.1f}%")',
    'if current + 1e-9 < baseline:',
    '    print(f"::error::Coverage dropped below the saved baseline: {current:.1f}% < {baseline:.1f}% ({current - baseline:+.1f}%). Add tests, or deliberately lower the baseline in " + baseline_path + ".")',
    '    sys.exit(1)',
    'print("Coverage gate passed.")',
  ].join('\n');
}

function coverageGateStep(): string {
  const script = coverageGatePython().split('\n').map((l) => `          ${l}`).join('\n');
  return [
    '      - name: AITestNova coverage gate',
    '        if: always()',
    '        run: |',
    "          python3 - <<'PY'",
    script,
    '          PY',
  ].join('\n');
}

// testCommand overrides the stack's default test step when the user set
// aitestnova.testCommand — the same setting mutation and unit stability
// already respect, so CI runs exactly the command the user runs locally.
// Every workflow also uploads the coverage output as an artifact, so the
// per-file coverage the Health tab reads is available from a CI run too,
// and runs the coverage gate against the saved baseline (0.4.6): the
// check fails when coverage drops below .aitestnova/coverage-baseline.json.
export function generateCIWorkflow(stack: Stack, testCommand?: string): string {
  const steps: Record<Stack, string> = {
    node: '      - uses: actions/setup-node@v4\n        with:\n          node-version: 20\n      - run: npm ci\n      - run: npm test -- --coverage',
    python: '      - uses: actions/setup-python@v5\n        with:\n          python-version: "3.12"\n      - run: pip install -r requirements.txt\n      - run: mkdir -p coverage && pytest --cov=. --cov-report=xml:coverage/coverage.xml --cov-report=json:coverage/coverage.json',
    go: '      - uses: actions/setup-go@v5\n        with:\n          go-version: "1.22"\n      - run: mkdir -p coverage && go test ./... -coverprofile=coverage/coverage.out',
    java: '      - uses: actions/setup-java@v4\n        with:\n          java-version: 17\n          distribution: temurin\n      - run: mvn -B test',
    unknown: '      # AITestNova could not detect your stack. Replace this step\n      # with your own test command, e.g. npm test or pytest.\n      - run: echo "Add your test command here"',
  };
  const testStep = testCommand?.trim()
    ? `      - run: ${testCommand.trim()}`
    : steps[stack];
  // With an explicit test command there is no stack to set up — the
  // command is the user's own, and guessing a runtime for it would be
  // wrong as often as right. With a detected stack, the setup step from
  // the stack table runs first.
  const stepsText = testCommand?.trim()
    ? `      - uses: actions/checkout@v4\n${testStep}`
    : `      - uses: actions/checkout@v4\n${steps[stack]}`;
  return `# Generated by AITestNova — review before committing.
# Runs your tests (with coverage where the stack supports it) on every push/PR.
# The coverage gate fails the check when coverage drops below the saved
# baseline in .aitestnova/coverage-baseline.json (set it in the Coverage
# tab, then commit that file).
name: AITestNova Tests
on: [push, pull_request, workflow_dispatch]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
${stepsText}
${coverageGateStep()}
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: coverage
          path: |
            coverage/
            coverage.out
          if-no-files-found: ignore
`;
}
