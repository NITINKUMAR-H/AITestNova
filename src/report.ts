// Shareable HTML test report export (0.4.6). Pure functions, no
// vscode import, so they can be smoke-tested with plain Node.
//
// The report is ONE self-contained HTML file: inline CSS, no
// scripts, no external fonts or images, so it opens anywhere and
// prints cleanly for a project submission or demo. It only contains
// what AITestNova already recorded locally — replay history,
// coverage reads, stability runs, flaky/quarantined tests, mutation
// scores and the recorded API test list (name, method, URL,
// expected status). Recorded headers and bodies are NEVER included:
// they can carry Authorization tokens and real response data, and a
// shareable file must not leak them. Every user-controlled string is
// HTML-escaped before it goes in.
import { escapeHtml } from './textutil';

export interface ReportRecordedTest {
  name: string;
  method: string;
  url: string;
  expectedStatus: number;
  recordedAt: string;
}

export interface ReportData {
  generatedAt: string;
  workspaceName?: string;
  version?: string;
  recorded: ReportRecordedTest[];
  suites: { name: string; testCount: number }[];
  lastReplay?: { pass: number; total: number; at: string };
  replayHistory: { at: string; pass: number; total: number }[];
  lastCoverage?: number;
  baselineCoverage?: number;
  coverageHistory: { at: string; value: number; rel: string }[];
  stabilityHistory: { at: string; pass: number; total: number }[];
  flaky: { name: string; runs: number; fails: number; lastFail?: string }[];
  quarantined: string[];
  mutationHistory: { at: string; file: string; score: number | null; killed: number; survived: number; unknown: number }[];
}

function pct(pass: number, total: number): string {
  return total > 0 ? `${Math.round((pass / total) * 100)}%` : '—';
}

function when(iso: string): string {
  // Keep the recorded timestamp readable without locale surprises:
  // "2026-12-27 17:04" from the ISO string AITestNova stored.
  return escapeHtml(String(iso || '').slice(0, 16).replace('T', ' '));
}

function table(headers: string[], rows: string[][]): string {
  if (!rows.length) { return '<p class="empty">Nothing recorded yet.</p>'; }
  const head = headers.map((h) => `<th>${escapeHtml(h)}</th>`).join('');
  const body = rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('\n');
  return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

export function generateHtmlReport(data: ReportData): string {
  const totalPass = data.replayHistory.reduce((a, h) => a + h.pass, 0);
  const totalRuns = data.replayHistory.reduce((a, h) => a + h.total, 0);
  const title = data.workspaceName ? `AITestNova test report — ${data.workspaceName}` : 'AITestNova test report';
  const coverageCard = data.lastCoverage !== undefined
    ? `${data.lastCoverage}%${data.baselineCoverage !== undefined ? ` <small>(baseline ${data.baselineCoverage}%)</small>` : ''}`
    : 'not measured';
  const replayRows = [...data.replayHistory].slice(-20).reverse().map((h) => [
    when(h.at), `${h.pass}/${h.total}`, pct(h.pass, h.total),
  ]);
  const coverageRows = [...data.coverageHistory].slice(-20).reverse().map((h) => [
    when(h.at), `${h.value}%`, escapeHtml(h.rel),
  ]);
  const stabilityRows = [...data.stabilityHistory].slice(-20).reverse().map((h) => [
    when(h.at), `${h.pass}/${h.total}`, h.total > 0 && h.pass === h.total ? 'STABLE' : 'FLAKY',
  ]);
  const flakyRows = data.flaky.map((f) => [
    escapeHtml(f.name), `${f.fails}/${f.runs} failed`, f.lastFail ? when(f.lastFail) : '—',
  ]);
  const mutationRows = [...data.mutationHistory].slice(-20).reverse().map((m) => [
    when(m.at), escapeHtml(m.file.split(/[\\/]/).pop() ?? m.file),
    m.score === null ? 'no score' : `${m.score}%`,
    `${m.killed} killed, ${m.survived} survived${m.unknown ? `, ${m.unknown} unknown` : ''}`,
  ]);
  const recordedRows = data.recorded.map((t) => [
    escapeHtml(t.name), escapeHtml(t.method), escapeHtml(t.url), String(t.expectedStatus), when(t.recordedAt),
  ]);
  const suiteRows = data.suites.map((s) => [escapeHtml(s.name), String(s.testCount)]);
  const quarantined = data.quarantined.length
    ? `<ul>${data.quarantined.map((q) => `<li>${escapeHtml(q)}</li>`).join('')}</ul>`
    : '<p class="empty">None quarantined.</p>';
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; margin: 0; padding: 32px 20px; color: #17202a; background: #f7f9fa; }
  main { max-width: 920px; margin: 0 auto; background: #fff; border: 1px solid #dfe6ea; border-radius: 12px; padding: 32px; }
  h1 { font-size: 24px; margin: 0 0 4px; }
  h2 { font-size: 17px; margin: 30px 0 10px; border-bottom: 2px solid #0e7c86; padding-bottom: 5px; }
  .meta { color: #5b6b76; margin: 0 0 8px; }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; margin-top: 18px; }
  .card { border: 1px solid #dfe6ea; border-radius: 10px; padding: 14px; background: #fbfcfd; }
  .card b { display: block; font-size: 22px; margin-top: 3px; }
  .card span { color: #5b6b76; font-size: 13px; text-transform: uppercase; letter-spacing: .04em; }
  .card small { font-size: 13px; color: #5b6b76; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; }
  th, td { text-align: left; padding: 7px 9px; border-bottom: 1px solid #e6ecef; vertical-align: top; word-break: break-word; }
  th { color: #43545f; background: #f2f6f7; }
  .empty { color: #5b6b76; }
  footer { margin-top: 34px; color: #5b6b76; font-size: 13px; border-top: 1px solid #e6ecef; padding-top: 12px; }
  @media print { body { background: #fff; padding: 0; } main { border: 0; } }
</style>
</head>
<body>
<main>
<h1>${escapeHtml(title)}</h1>
<p class="meta">Generated ${when(data.generatedAt)}${data.version ? ` · AITestNova ${escapeHtml(data.version)}` : ''} · Local data only — recorded headers and response bodies are not included in this report.</p>
<div class="cards">
  <div class="card"><span>Recorded API tests</span><b>${data.recorded.length}</b></div>
  <div class="card"><span>Suites</span><b>${data.suites.length}</b></div>
  <div class="card"><span>Replay pass rate</span><b>${pct(totalPass, totalRuns)}</b><small>${totalPass}/${totalRuns} across ${data.replayHistory.length} run(s)</small></div>
  <div class="card"><span>Last replay</span><b>${data.lastReplay ? `${data.lastReplay.pass}/${data.lastReplay.total}` : 'none'}</b>${data.lastReplay ? `<small>${when(data.lastReplay.at)}</small>` : ''}</div>
  <div class="card"><span>Coverage</span><b>${coverageCard}</b></div>
  <div class="card"><span>Flaky tests</span><b>${data.flaky.length}</b><small>${data.quarantined.length} quarantined</small></div>
</div>

<h2>Replay history</h2>
${table(['When', 'Passed', 'Pass rate'], replayRows)}

<h2>Coverage reads</h2>
${table(['When', 'Coverage', 'Source file'], coverageRows)}

<h2>Unit-test stability runs</h2>
${table(['When', 'Passed', 'Verdict'], stabilityRows)}

<h2>Flaky tests</h2>
${table(['Test', 'Failures', 'Last failure'], flakyRows)}

<h2>Quarantined tests</h2>
${quarantined}

<h2>Mutation scores</h2>
${table(['When', 'File', 'Score', 'Mutants'], mutationRows)}

<h2>Suites</h2>
${table(['Suite', 'Tests'], suiteRows)}

<h2>Recorded API tests</h2>
${table(['Name', 'Method', 'URL', 'Expected status', 'Recorded'], recordedRows)}

<footer>Generated by AITestNova from data recorded locally in the editor. Coverage values come from the coverage files your test runner wrote; AITestNova does not measure coverage itself. Template-generated tests are starting points — review them before relying on this report.</footer>
</main>
</body>
</html>
`;
}

export function reportFileName(date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `aitestnova-report-${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}.html`;
}
