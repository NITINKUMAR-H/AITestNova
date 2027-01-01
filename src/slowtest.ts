// Slow test check (0.4.7). Pure functions, no vscode import, so
// they can be smoke-tested with plain Node.
//
// parseTestDurations reads per-test durations out of runner output
// the user already produces — node:test (spec "✔ name (1.2ms)" and
// TAP "ok 1 - name" + duration_ms), Jest/Vitest verbose
// ("✓ name (5 ms)"), Mocha spec ("✔ name (123ms)") and pytest
// --durations ("0.53s call tests/test_x.py::test_y"). It only
// reports durations the runner actually printed; a format with no
// per-test timing yields an empty list and the caller says so
// instead of inventing numbers. compareDurations flags a test
// only when it is both more than twice its baseline AND over
// 500 ms — a 1 ms test becoming 3 ms is noise, not a slowdown.

export interface TestDuration { name: string; ms: number; }

export interface SlowTest { name: string; baselineMs: number; nowMs: number; ratio: number; }

export interface SlowComparison {
  slow: SlowTest[];
  newTests: string[];
  missingTests: string[];
  checked: number;
}

export const SLOW_RATIO = 2;
export const SLOW_FLOOR_MS = 500;

function toMs(value: string, unit: string): number {
  const n = parseFloat(value);
  if (!Number.isFinite(n)) { return NaN; }
  if (unit === 's') { return n * 1000; }
  if (unit === 'µs' || unit === 'us') { return n / 1000; }
  return n;
}

export function parseTestDurations(output: string): TestDuration[] {
  const text = String(output || '');
  const byName = new Map<string, number>();
  const add = (name: string, ms: number): void => {
    const clean = name.trim().replace(/\s+/g, ' ');
    if (!clean || !Number.isFinite(ms)) { return; }
    // Keep the slowest reading when a name repeats (retries, or a
    // suite line plus a test line with the same name).
    if (!byName.has(clean) || ms > (byName.get(clean) ?? 0)) { byName.set(clean, Math.round(ms * 100) / 100); }
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\x1b\[[0-9;]*m/g, '');
    // pytest --durations: "0.53s call     tests/test_x.py::test_y"
    // (also setup/teardown phases — only the call phase is the test).
    let m = /^\s*(\d+(?:\.\d+)?)s\s+call\s+(\S+)\s*$/.exec(line);
    if (m) { add(m[2], toMs(m[1], 's')); continue; }
    // Jest / Vitest verbose and Mocha / node:test spec:
    // "✓ name (5 ms)", "✔ name (123ms)", "√ name (1.2s)".
    // Suite/file lines (PASS ..., ❯ file) have no ✓/✔ marker.
    m = /^\s*[✓✔√]\s+(.+?)\s*\((\d+(?:\.\d+)?)\s*(ms|s|µs|us)\)\s*$/.exec(line);
    if (m) { add(m[1], toMs(m[2], m[3])); continue; }
    // Vitest verbose: "✓ adds numbers 3ms" (no parentheses). File
    // summary lines look like "✓ src/foo.test.ts (3 tests) 12ms"
    // and are skipped — their time is the sum of their tests.
    m = /^\s*[✓✔√]\s+(.+?)\s+(\d+(?:\.\d+)?)(ms|s)\s*$/.exec(line);
    if (m && !/\(\d+ tests?\)/.test(m[1])) { add(m[1], toMs(m[2], m[3])); continue; }
    // node:test spec without the check mark in some terminals:
    // "ℹ name (1.2ms)" is a summary line, not a test — skipped.
  }

  // node:test TAP: "ok 1 - name" then a YAML block with
  // "duration_ms: 1.234". Suite entries carry "type: 'suite'" and
  // are skipped — their duration is the sum of their tests.
  const tapRe = /^ok \d+ - (.+)$/gm;
  let tm: RegExpExecArray | null;
  while ((tm = tapRe.exec(text)) !== null) {
    const rest = text.slice(tm.index + tm[0].length, tm.index + 600);
    const nextEntry = rest.search(/^(?:ok|not ok) \d+ - /m);
    const block = nextEntry === -1 ? rest : rest.slice(0, nextEntry);
    if (/type:\s*'suite'/.test(block)) { continue; }
    const dm = /duration_ms:\s*(\d+(?:\.\d+)?)/.exec(block);
    if (dm) { add(tm[1], parseFloat(dm[1])); }
  }

  return [...byName.entries()].map(([name, ms]) => ({ name, ms }));
}

export function compareDurations(baseline: Record<string, number>, current: TestDuration[]): SlowComparison {
  const slow: SlowTest[] = [];
  const newTests: string[] = [];
  const seen = new Set<string>();
  for (const c of current) {
    seen.add(c.name);
    const base = baseline[c.name];
    if (base === undefined) { newTests.push(c.name); continue; }
    if (c.ms > SLOW_FLOOR_MS && base > 0 && c.ms > base * SLOW_RATIO) {
      slow.push({ name: c.name, baselineMs: base, nowMs: c.ms, ratio: Math.round((c.ms / base) * 10) / 10 });
    }
  }
  const missingTests = Object.keys(baseline).filter((n) => !seen.has(n));
  slow.sort((a, b) => b.ratio - a.ratio);
  return { slow, newTests, missingTests, checked: current.length };
}

// The baseline only ever ratchets down: a test that got faster
// lowers its baseline, a test that got slower keeps the old one so
// it stays flagged until it is fixed. New tests join the baseline.
export function updatedBaseline(baseline: Record<string, number>, current: TestDuration[]): Record<string, number> {
  const next = { ...baseline };
  for (const c of current) {
    if (next[c.name] === undefined || c.ms < next[c.name]) { next[c.name] = c.ms; }
  }
  return next;
}

export function formatSlowTestReport(current: TestDuration[], comparison: SlowComparison | null, baselineSet: boolean): string {
  const lines: string[] = [];
  if (baselineSet) {
    lines.push(`Slow test check: baseline set from this run (${current.length} test(s) timed).`);
    const slowest = [...current].sort((a, b) => b.ms - a.ms).slice(0, 5);
    if (slowest.length) {
      lines.push('\nSlowest tests right now:');
      for (const s of slowest) { lines.push(`  - "${s.name}": ${s.ms} ms`); }
    }
    lines.push('\nRun the check again later — a test is flagged when it takes more than twice its baseline and over 500 ms.');
    return lines.join('\n');
  }
  if (!comparison) { return 'Slow test check: no comparison was made.'; }
  lines.push(`Slow test check: ${comparison.checked} test(s) timed against the saved baseline.`);
  if (!comparison.slow.length) {
    lines.push('\nNo test got more than twice as slow (and over 500 ms) since the baseline. Nothing to chase.');
  } else {
    lines.push(`\nGot slower (${comparison.slow.length}):`);
    for (const s of comparison.slow) {
      lines.push(`  - "${s.name}": ${s.baselineMs} ms → ${s.nowMs} ms (${s.ratio}× slower)`);
    }
    lines.push('\nThese stay flagged until they are fast again — the baseline only moves down, so a slowdown cannot quietly become the new normal.');
  }
  if (comparison.newTests.length) {
    lines.push(`\nNew tests added to the baseline (${comparison.newTests.length}): ${comparison.newTests.slice(0, 10).join(', ')}${comparison.newTests.length > 10 ? ', …' : ''}`);
  }
  if (comparison.missingTests.length) {
    lines.push(`\nIn the baseline but not in this run (${comparison.missingTests.length}): ${comparison.missingTests.slice(0, 10).join(', ')}${comparison.missingTests.length > 10 ? ', …' : ''} — renamed, deleted, or not run this time.`);
  }
  return lines.join('\n');
}
