import * as fs from 'fs';
import { exec, execFile } from 'child_process';
import { promisify } from 'util';
const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);
import * as path from 'path';
import * as vscode from 'vscode';
import { buildMutantKillPrompt, buildUncoveredLinesPrompt, coverageDelta, detectTestFramework, findFunctionAtLine, formatUncoveredLines, generateCypressTests, generatePlaywrightTests, generatePropertyTests, generateTestFor, generateTestsForFile, generateTestsFromSpec, languageFromFile, parseCoberturaXml, parseCoveragePyJson, parseCoverageXml, parseExpressRoutes, parseFastifyRoutes, parseFunctions, parseGoCoverPerFile, parseGoCoverprofile, parseGoCoverUncovered, parseIstanbulCoverage, parseJacocoXml, parseJestCoverageJson, pickBestCandidate, propertyTestBlockers, testFileName } from './testgen';
import { ApiSuite, dedupRecorded, newId, recordedTestsToYaml, replayTest, sendRequest, stabilityCheck, RecordedTest, ReplayResult } from './record';
import { COVERAGE_BASELINE_PATH, coverageBaselineFile, detectStack, generateCIWorkflow } from './ci';
import { buildGitDiffPrompt, isTestFilePath, parseUnifiedDiff, planDiffFile, ChangedFile } from './gitdiff';
import { generateHtmlReport, reportFileName } from './report';
import { checkSnapshots, heuristicCheck, TestSnapshot } from './stale';
import { applyMutant, generateMutants, Mutant, mutationScore } from './mutation';
import { flakyTestIds, FlakyStat, formatFlakyExplanation, quarantineSuiteName, recordFlakyStats, trendLines } from './flaky';
import { buildFixTestPrompt, parseTestFailure, suggestTestFix } from './fixtest';
import { generateOpenApiTests, parseOpenApiSpec } from './openapi';
import { buildRegressionPrompt, generateRegressionTest, parseStackTrace } from './regress';
import { detectTestSmells, formatQualityReport, scoreTestQuality } from './quality';
import { generateSnapshotTest, snapshotTestBlockers } from './snapshot';
import { buildAffectedTestCommand, mapChangedToTests, parseGitChangedFiles } from './affected';
import { generateBoundaryTests, inferBounds } from './boundary';
import { findDeadTests, formatDeadTestReport, WorkspaceFile } from './deadtest';
import { compareDurations, formatSlowTestReport, parseTestDurations, updatedBaseline } from './slowtest';
import { escapeHtml } from './textutil';

interface State { recorded: RecordedTest[]; extraPrompt: string; baselineCoverage?: number; lastCoverage?: number; lastReplay?: { pass: number; total: number; at: string }; normalizeVolatile?: boolean; suites?: ApiSuite[]; replayHistory?: { at: string; pass: number; total: number }[]; coverageHistory?: { at: string; value: number; rel: string }[]; stabilityHistory?: { at: string; pass: number; total: number }[]; testSnapshots?: TestSnapshot[]; flakyStats?: Record<string, FlakyStat>; quarantinedIds?: string[]; mutationHistory?: { at: string; file: string; score: number | null; killed: number; survived: number; unknown: number }[]; survivedMutants?: { file: string; mutants: Mutant[]; at: string }[]; }
function nonce(): string { return Array.from({ length: 32 }, () => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'.charAt(Math.floor(Math.random() * 62))).join(''); }

async function tryAIMulti(context: vscode.ExtensionContext, fnCode: string, fileName: string, customPrompt?: string): Promise<{ content: string; model: string; tried: string[] } | { failed: true; errors: string[] } | null> {
  const cfg = vscode.workspace.getConfiguration('aitestnova');
  const provider = cfg.get<string>('aiProvider') || 'template';
  if (provider !== 'ollama' && provider !== 'openai') { return null; }
  const listed = (cfg.get<string>('aiModels') || '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 3);
  const fallback = provider === 'ollama' ? (cfg.get<string>('ollamaModel') || 'qwen2.5-coder:7b') : (cfg.get<string>('openaiModel') || 'gpt-4o-mini');
  const models = listed.length ? listed : [fallback];
  // Targeted generation (0.4.1) passes its own prompt, built from the
  // uncovered lines or the surviving mutant; the default prompt below
  // is for whole-function generation. Either way the same models, the
  // same configured settings, and the same best-wins scoring apply.
  const prompt = customPrompt ?? `Write only unit tests for this code from ${fileName}. Include normal, empty and error cases. Do not explain.\n\n${fnCode}`;
  const candidates: { model: string; text: string }[] = [];
  const errors: string[] = [];
  if (provider === 'ollama') {
    const url = (cfg.get<string>('ollamaUrl') || 'http://localhost:11434').replace(/\/$/, '');
    for (const model of models) {
      try {
        const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 30000);
        const res = await fetch(`${url}/api/generate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model, prompt, stream: false }), signal: controller.signal });
        clearTimeout(timer);
        if (!res.ok) { errors.push(`${model}: Ollama returned HTTP ${res.status}`); continue; }
        const data = await res.json() as { response?: string };
        if (data.response?.trim()) { candidates.push({ model, text: data.response }); }
        else { errors.push(`${model}: Ollama returned no text`); }
      } catch (e) { errors.push(`${model}: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`); }
    }
  } else {
    const key = await context.secrets.get('aitestnova.aiApiKey');
    if (!key) { return { failed: true, errors: ['No AI API key saved. Run "AITestNova: Set AI API Key" first — it is stored in the OS keychain, never in a file.'] }; }
    const baseUrl = (cfg.get<string>('openaiBaseUrl') || 'https://api.openai.com/v1').replace(/\/$/, '');
    for (const model of models) {
      try {
        const res = await fetch(`${baseUrl}/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }, body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }] }) });
        if (!res.ok) { errors.push(`${model}: API returned HTTP ${res.status}`); continue; }
        const data = await res.json() as { choices?: { message?: { content?: string } }[] };
        const text = data.choices?.[0]?.message?.content?.trim();
        if (text) { candidates.push({ model, text }); }
        else { errors.push(`${model}: API returned no text`); }
      } catch (e) { errors.push(`${model}: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`); }
    }
  }
  const best = pickBestCandidate(candidates);
  if (best) { return { content: best.text, model: best.model, tried: models }; }
  // No silent fallback: the caller tells the user the AI did not run
  // and why, then uses the template.
  return { failed: true, errors: errors.length ? errors : ['All models returned no text.'] };
}

class AITestNovaProvider implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  constructor(private context: vscode.ExtensionContext, private state: State) {}
  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true, localResourceRoots: [this.context.extensionUri] };
    view.webview.html = fs.readFileSync(path.join(this.context.extensionPath, 'media', 'webview.html'), 'utf8').replace(/__NONCE__/g, nonce());
    view.webview.onDidReceiveMessage((m) => { void this.handle(m); });
  }
  post(type: string, extra: Record<string, unknown> = {}): void { this.view?.webview.postMessage({ type, ...extra }); }
  private async postDownloads(): Promise<void> {
    try {
      const res = await fetch('https://open-vsx.org/api/aitestnova/aitestnova');
      if (!res.ok) { this.post('downloads', { text: 'Open VSX downloads: unavailable right now' }); return; }
      const data = await res.json() as { downloadCount?: number; version?: string };
      this.post('downloads', { text: typeof data.downloadCount === 'number' ? `Open VSX downloads: ${data.downloadCount.toLocaleString()}${data.version ? ` · latest ${data.version}` : ''}` : 'Open VSX downloads: unavailable right now' });
    } catch { this.post('downloads', { text: 'Open VSX downloads: unavailable right now (offline?)' }); }
  }
  postRecorded(): void { this.post('recorded', { tests: this.state.recorded, quarantinedIds: this.state.quarantinedIds ?? [], flakyIds: flakyTestIds(this.state.flakyStats ?? {}) }); }
  postSuites(): void { this.post('suites', { suites: this.state.suites ?? [] }); }
  private async recordFlaky(results: ReplayResult[]): Promise<void> {
    if (!results.length) { return; }
    this.state.flakyStats = recordFlakyStats(this.state.flakyStats ?? {}, results, new Date().toISOString());
    await this.save();
  }
  private healthText(text: string): void {
    this.post('healthResult', { text });
    const out = vscode.window.createOutputChannel('AITestNova Health');
    out.show(); out.appendLine(text);
  }
  private async checkStale(): Promise<void> {
    const snaps = this.state.testSnapshots ?? [];
    if (!snaps.length) {
      this.healthText('Stale-test check: no snapshots yet.\nAITestNova records a snapshot (function name + parameters) every time it generates a test, starting with version 0.3.4. Generate a test, save it, change the function signature, then run this check again.\n\nOlder tests generated before 0.3.4 have no snapshot, so they cannot be checked definitely — the check below would be a guess, and AITestNova does not guess.');
      return;
    }
    const results = checkSnapshots(snaps,
      (file) => fs.existsSync(file) ? { text: fs.readFileSync(file, 'utf8'), language: languageFromFile(file) } : null,
      (file) => fs.existsSync(file),
      (text, language) => parseFunctions(text, language));
    const lines: string[] = [];
    for (const r of results) {
      lines.push(`${r.status === 'ok' ? 'OK' : r.status === 'stale' ? 'STALE' : r.status.toUpperCase()}  ${r.functionName} — ${r.detail}`);
      // Heuristic second opinion for saved test files.
      if (fs.existsSync(r.testFile) && fs.existsSync(r.sourceFile)) {
        const src = parseFunctions(fs.readFileSync(r.sourceFile, 'utf8'), languageFromFile(r.sourceFile));
        for (const h of heuristicCheck(src, fs.readFileSync(r.testFile, 'utf8'))) {
          lines.push(`  POSSIBLE STALE (heuristic)  ${h.functionName} — ${h.detail}`);
        }
      }
    }
    const staleCount = results.filter((r) => r.status === 'stale').length;
    const okCount = results.filter((r) => r.status === 'ok').length;
    const text = `Stale-test check: ${okCount} up to date, ${staleCount} stale, ${results.length - okCount - staleCount} other (not saved / source missing).\n\n${lines.join('\n')}\n\nStale tests are definite: their recorded signature no longer matches the code. Regenerate those tests. "Possible stale" lines are only a heuristic — mocks and wrappers can differ legitimately, so check them by hand.`;
    this.healthText(text);
    vscode.window.showInformationMessage(`AITestNova stale check: ${staleCount} stale test(s) out of ${results.length} snapshot(s). See the Health tab / output channel.`);
  }
  private async runMutation(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) { this.healthText('Mutation score: open a code file first.'); return; }
    const doc = editor.document;
    if (doc.isDirty) { vscode.window.showWarningMessage('AITestNova: save the file first — mutation testing temporarily swaps the file on disk and must start from the saved version.'); return; }
    const folder = vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.fsPath ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!folder) { this.healthText('Mutation score: open a workspace folder first.'); return; }
    const original = doc.getText();
    const limit = vscode.workspace.getConfiguration('aitestnova').get<number>('mutationLimit') || 8;
    const mutants = generateMutants(original, limit);
    if (!mutants.length) { this.healthText('Mutation score: no mutable operators found in this file (no + - * / comparisons, boolean operators, or true/false constants on their own lines). Nothing to measure, so no score is reported.'); return; }
    const cmd = await detectTestCommand(folder);
    if (!cmd) {
      this.healthText('Mutation score: no test command detected and none is set.\nThis folder has no package.json, go.mod, pom.xml, requirements.txt or pyproject.toml. Set your test command in Settings → AITestNova: Test Command (e.g. "npm test" or "pytest"), then re-run. AITestNova will not guess a command for an unknown stack.');
      return;
    }
    const runOnce = async (timeoutMs: number): Promise<'pass' | 'fail' | 'unknown'> => {
      try { await execAsync(cmd, { cwd: folder, timeout: timeoutMs }); return 'pass'; }
      catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if ((e as { signal?: string }).signal || /timed out/i.test(msg)) { return 'unknown'; }
        return 'fail';
      }
    };
    this.healthText(`Mutation score: running baseline first (${cmd})…`);
    if (await runOnce(120000) !== 'pass') {
      this.healthText(`Mutation score: ABORTED — the baseline test run failed (${cmd}). A mutation score on a failing baseline would be invented, so no score is reported. Fix the baseline tests first, then re-run.`);
      return;
    }
    let killed = 0; let survived = 0; let unknown = 0;
    const lines: string[] = [];
    const survivedList: Mutant[] = [];
    for (const mutant of mutants) {
      try { fs.writeFileSync(doc.uri.fsPath, applyMutant(original, mutant)); } catch (e) { lines.push(`Mutant ${mutant.id}: SKIPPED — could not write file: ${e instanceof Error ? e.message : String(e)}`); unknown += 1; continue; }
      let outcome: 'pass' | 'fail' | 'unknown';
      try { outcome = await runOnce(60000); } finally { try { fs.writeFileSync(doc.uri.fsPath, original); } catch { /* restored below */ } }
      if (outcome === 'fail') { killed += 1; lines.push(`Mutant ${mutant.id}: KILLED — ${mutant.description}`); }
      else if (outcome === 'pass') { survived += 1; survivedList.push(mutant); lines.push(`Mutant ${mutant.id}: SURVIVED — ${mutant.description} (tests still passed — this bug would slip through)`); }
      else { unknown += 1; lines.push(`Mutant ${mutant.id}: UNKNOWN — run timed out, excluded from the score`); }
    }
    if (fs.readFileSync(doc.uri.fsPath, 'utf8') !== original) {
      fs.writeFileSync(doc.uri.fsPath, original);
      lines.push('WARNING: the file was restored after the run — check it before continuing.');
    }
    const { score } = mutationScore(killed, survived);
    this.state.mutationHistory = [...(this.state.mutationHistory ?? []), { at: new Date().toISOString(), file: doc.fileName, score, killed, survived, unknown }].slice(-20);
    // Keep the survived mutants themselves (0.4.1): "Generate tests to
    // kill surviving mutants" reads them back per file. A later run
    // replaces the entry for this file; a run with no survivors clears it.
    const prevSurvived = (this.state.survivedMutants ?? []).filter((s) => s.file !== doc.fileName);
    this.state.survivedMutants = survivedList.length
      ? [...prevSurvived, { file: doc.fileName, mutants: survivedList, at: new Date().toISOString() }].slice(-20)
      : prevSurvived;
    await this.save();
    const text = `Mutation score for ${path.basename(doc.fileName)} (${cmd}):\n${score === null ? 'No score — no mutant produced a clear killed/survived result.' : `Score: ${score}% (${killed} killed, ${survived} survived${unknown ? `, ${unknown} unknown excluded` : ''})`}\n\n${lines.join('\n')}\n\nScope, honestly: this score covers only the ${mutants.length} mutant(s) actually run in this file, not the whole codebase. A survived mutant means your tests did not catch that small change — add an assertion for it. The file was restored to its original content after every mutant.`;
    this.healthText(text);
    vscode.window.showInformationMessage(score === null ? 'AITestNova mutation: no score — no clear mutant results.' : `AITestNova mutation score: ${score}% (${killed} killed, ${survived} survived). See the Health tab / output channel.`);
  }
  private async quarantineFlaky(): Promise<void> {
    const ids = flakyTestIds(this.state.flakyStats ?? {});
    if (!ids.length) {
      this.healthText('Quarantine flaky tests: no flaky tests recorded yet.\nRun a Stability check (5×) or Replay all first — AITestNova only quarantines tests that have actually failed at least once, it does not guess which ones are flaky.');
      return;
    }
    const existing = new Set(this.state.quarantinedIds ?? []);
    ids.forEach((id) => existing.add(id));
    this.state.quarantinedIds = [...existing];
    const qName = quarantineSuiteName();
    const existingSuite = (this.state.suites ?? []).find((s) => s.name === qName);
    if (existingSuite) { existingSuite.testIds = [...new Set([...existingSuite.testIds, ...ids])]; }
    else { this.state.suites = [...(this.state.suites ?? []), { id: newId('suite'), name: qName, testIds: ids, stopOnFailure: false, createdAt: new Date().toISOString() }]; }
    await this.save(); this.postSuites(); this.postRecorded();
    const names = ids.map((id) => this.state.recorded.find((r) => r.id === id)?.name ?? id).join('\n- ');
    this.healthText(`Quarantined ${ids.length} flaky test(s) into the "${qName}" suite. They are now excluded from Replay all — run that suite on its own when you want to check them.\n\n- ${names}\n\nUse "Restore quarantined" to put them back into normal runs.`);
  }
  private async explainFlakyTest(): Promise<void> {
    const stats = this.state.flakyStats ?? {};
    const ids = flakyTestIds(stats);
    if (!ids.length) {
      this.healthText('Explain a flaky test: no flaky tests recorded yet.\nRun a Stability check (5×) or Replay all first — AITestNova only explains tests that have actually failed at least once, it does not guess which ones are flaky. A test that failed only once gets "not enough to tell yet" — run the stability check again to collect more runs.');
      return;
    }
    let id = ids[0];
    if (ids.length > 1) {
      const picked = await vscode.window.showQuickPick(
        ids.map((i) => ({ label: this.state.recorded.find((r) => r.id === i)?.name ?? i, description: `${stats[i].fails}/${stats[i].runs} failed`, id: i })),
        { placeHolder: 'Which flaky test should I explain?' },
      );
      if (!picked) { return; }
      id = picked.id;
    }
    const name = this.state.recorded.find((r) => r.id === id)?.name ?? id;
    this.healthText(formatFlakyExplanation(name, stats[id]));
  }
  private async restoreQuarantined(): Promise<void> {
    const count = (this.state.quarantinedIds ?? []).length;
    this.state.quarantinedIds = [];
    this.state.suites = (this.state.suites ?? []).filter((s) => s.name !== quarantineSuiteName());
    await this.save(); this.postSuites(); this.postRecorded();
    this.healthText(`Restored ${count} quarantined test(s) to normal runs and removed the "${quarantineSuiteName()}" suite.`);
  }
  private showTrends(): void {
    const hist = this.state.replayHistory ?? [];
    const trend = hist.length ? trendLines(hist).join('\n') : 'No replay runs yet — run Replay all to start a trend.';
    const cov = (this.state.coverageHistory ?? []).slice(-10).map((h) => `${h.at.slice(0, 16)}: ${h.value}% (${h.rel})`).join('\n') || 'No coverage reads yet.';
    const flaky = Object.entries(this.state.flakyStats ?? {})
      .filter(([, s]) => s.fails > 0)
      .map(([id, s]) => `- ${(this.state.recorded.find((r) => r.id === id)?.name ?? id)}: ${s.fails}/${s.runs} failed${s.lastFail ? `, last fail ${s.lastFail.slice(0, 16)}` : ''}`)
      .join('\n') || 'No flaky tests recorded yet.';
    const quarantined = (this.state.quarantinedIds ?? []).map((id) => `- ${this.state.recorded.find((r) => r.id === id)?.name ?? id}`).join('\n') || 'None quarantined.';
    const mut = (this.state.mutationHistory ?? []).slice(-5).map((m) => `${m.at.slice(0, 16)}: ${path.basename(m.file)} — ${m.score === null ? 'no score' : `${m.score}%`} (${m.killed} killed, ${m.survived} survived)`).join('\n') || 'No mutation runs yet.';
    this.healthText(`Trends (last ${hist.length} replay run(s), dashboard keeps 20):\n${trend}\n\nCoverage trend:\n${cov}\n\nFlaky tests (failed at least once):\n${flaky}\n\nQuarantined:\n${quarantined}\n\nRecent mutation scores:\n${mut}`);
  }
  private readCoverageValue(folder: string): { value: number; rel: string } | { error: string; rel: string } | null {
    // Overall % only — the per-file view lives in showPerFileCoverage.
    // XML is tried as JaCoCo, then Cobertura, then the generic
    // line-rate reader: the three formats are told apart by what they
    // contain (<sourcefile>, <class filename=>, line-rate=), so the
    // order is safe. A .json is tried as Jest summary, then coverage.py.
    const candidates = ['coverage/coverage.xml', 'coverage/cobertura-coverage.xml', 'coverage/coverage.cobertura.xml', 'coverage/coverage-final.json', 'coverage/coverage-summary.json', 'coverage/coverage.json', 'coverage/jacoco.xml', 'coverage/jacocoTestReport.xml', 'coverage/coverage.out'];
    for (const rel of candidates) {
      const p = path.join(folder, rel);
      if (!fs.existsSync(p)) { continue; }
      try {
        const text = fs.readFileSync(p, 'utf8');
        const perFile = this.parsePerFileCoverage(rel, text);
        if (perFile) { return { value: perFile.overallPct, rel }; }
        const xml = rel.endsWith('.xml') ? parseCoverageXml(text) : null;
        if (xml) { return { value: xml.lineRate, rel }; }
        const jest = rel.endsWith('.json') ? parseJestCoverageJson(text) : null;
        if (jest) { return { value: jest.pct, rel }; }
        const go = rel.endsWith('.out') ? parseGoCoverprofile(text) : null;
        if (go) { return { value: go.pct, rel }; }
        return { error: 'found but could not be read', rel };
      } catch (e) { return { error: e instanceof Error ? e.message.split('\n')[0] : String(e), rel }; }
    }
    return null;
  }
  // Per-file coverage from any reader that returns the shared
  // IstanbulCoverage shape. The filename decides which reader to try
  // first, but every reader is tried — a coverage.json could be a Jest
  // summary or a coverage.py report, and the content decides.
  private parsePerFileCoverage(rel: string, text: string): { files: { file: string; pct: number; covered: number; total: number; uncoveredLines: number[] }[]; overallPct: number } | null {
    if (rel.endsWith('.json')) {
      return parseIstanbulCoverage(text) ?? parseCoveragePyJson(text);
    }
    if (rel.endsWith('.xml')) {
      return parseJacocoXml(text) ?? parseCoberturaXml(text);
    }
    if (rel.endsWith('.out')) {
      return parseGoCoverPerFile(text);
    }
    return null;
  }
  // Per-file coverage (0.4.0 for JS/TS, 0.4.4 for Go, Python, Java,
  // C#): parse the coverage file the runner already wrote and show
  // each file's % plus its uncovered lines, worst file first — the
  // same read-only, never-invent-numbers rule as the overall reader,
  // reported through the Health tab like the stale check, mutation
  // score and trends. The old 'jsCoverage' message still calls this,
  // so the previous button keeps working.
  private async showPerFileCoverage(): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!folder) { this.healthText('Coverage per file: open a workspace folder first.'); return; }
    const candidates: { rel: string; label: string }[] = [
      { rel: 'coverage/coverage-final.json', label: 'JS/TS (jest --coverage / nyc)' },
      { rel: 'coverage/coverage.out', label: 'Go (go test -coverprofile=coverage/coverage.out)' },
      { rel: 'coverage/coverage.json', label: 'Python (pytest --cov --cov-report=json:coverage/coverage.json)' },
      { rel: 'coverage/jacoco.xml', label: 'Java (JaCoCo)' },
      { rel: 'coverage/jacocoTestReport.xml', label: 'Java (JaCoCo)' },
      { rel: 'coverage/coverage.cobertura.xml', label: 'C# (coverlet / dotnet test --collect:"XPlat Code Coverage")' },
      { rel: 'coverage/cobertura.xml', label: 'C# (coverlet)' },
    ];
    for (const { rel, label } of candidates) {
      const p = path.join(folder, rel);
      if (!fs.existsSync(p)) { continue; }
      let parsed;
      try { parsed = this.parsePerFileCoverage(rel, fs.readFileSync(p, 'utf8')); } catch (e) { this.healthText(`Coverage per file: ${rel} was found but could not be read (${e instanceof Error ? e.message.split('\n')[0] : String(e)}). Re-run your tests with coverage to regenerate it.`); return; }
      if (!parsed) {
        this.healthText(`Coverage per file: ${rel} was found but contained no usable per-file data. Re-run your tests with coverage to regenerate it — AITestNova will not invent a number from a broken file.`);
        return;
      }
      const lines = parsed.files.map((f) => `${f.pct}%  ${path.relative(folder, f.file) || f.file}  (${f.covered}/${f.total} statements)${f.uncoveredLines.length ? `\n    uncovered lines: ${formatUncoveredLines(f.uncoveredLines)}` : '\n    fully covered'}`);
      this.healthText(`Coverage per file — ${label} (${rel}), overall ${parsed.overallPct}%:\n\n${lines.join('\n')}\n\nWorst file first. Uncovered lines are the lines the runner recorded with 0 hits. Use "Generate tests for uncovered lines" on an open file to target them.`);
      return;
    }
    this.healthText('Coverage per file: no coverage file found.\nRun your tests with coverage first — e.g. jest --coverage, go test -coverprofile=coverage/coverage.out, pytest --cov --cov-report=json:coverage/coverage.json, a JaCoCo report, or dotnet test with XPlat Code Coverage — AITestNova reads the file your runner writes, it does not measure coverage itself.');
  }
  // Test quality check (0.4.5): the active file should be a test
  // file (its name looks like one, or it contains test markers).
  // The report goes to the Health tab like the other health checks —
  // a score, a grade, and each weak test named with its line and
  // what is wrong with it. Nothing is changed, nothing is deleted.
  private async checkTestQuality(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) { this.healthText('Test quality: open a test file first.'); return; }
    const doc = editor.document;
    const lang = languageFromFile(doc.fileName);
    const text = doc.getText();
    const looksLikeTest = /(^|\/)(test_|__tests__\/|.*\.(test|spec)\.)/.test(doc.fileName) || /Test\.(java|kt|cs|php)$/.test(doc.fileName) || /_test\.(go|rb|c|cpp|rs)$/.test(doc.fileName) || /Tests\.(cs|swift)$/.test(doc.fileName) || /\b(test|it)\s*\(/.test(text) || /def test_/.test(text);
    if (!looksLikeTest) { this.healthText('Test quality: open a test file first — this file does not look like one (no test_ / .test. / .spec. name, no test markers).'); return; }
    const { tests, smells } = detectTestSmells(text, lang);
    const score = scoreTestQuality(tests, smells);
    this.healthText(formatQualityReport(path.basename(doc.fileName), tests, smells, score));
  }
  // Dead test detection (0.4.7): scan the workspace's test files
  // and source files (bounded, node_modules excluded) and report
  // tests importing functions that no longer exist. Read-only —
  // nothing is deleted or edited.
  private async checkDeadTests(): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!folder) { this.healthText('Dead test check: open a workspace folder first.'); return; }
    const readBounded = (uris: vscode.Uri[]): WorkspaceFile[] => {
      const out: WorkspaceFile[] = [];
      for (const u of uris) {
        try {
          if (fs.statSync(u.fsPath).size > 512 * 1024) { continue; }
          out.push({ path: path.relative(folder, u.fsPath), text: fs.readFileSync(u.fsPath, 'utf8'), language: languageFromFile(u.fsPath) });
        } catch { /* unreadable file — skip it, do not fail the check */ }
      }
      return out;
    };
    const testUris = await findKnownTestFileUris();
    const sourceUris = await vscode.workspace.findFiles('**/*.{ts,tsx,js,jsx,mjs,cjs,py,java,kt,go,rb,php,cs,rs,swift,c,cpp}', '**/{node_modules,.git,coverage,out,dist}/**', 300);
    const testFiles = readBounded(testUris);
    const testPaths = new Set(testFiles.map((t) => t.path));
    const sourceFiles = readBounded(sourceUris).filter((s) => !testPaths.has(s.path) && !isTestFilePath(s.path));
    if (!testFiles.length) {
      this.healthText('Dead test check: no test files found in this workspace (looked for .test./.spec. files, test_*.py, *Test.java/kt/php, *_test.go/rb, *Tests.cs/swift). Nothing to check.');
      return;
    }
    const result = findDeadTests(testFiles, sourceFiles);
    this.healthText(formatDeadTestReport(result));
    vscode.window.showInformationMessage(result.dead.length
      ? `AITestNova dead test check: ${result.dead.length} dead reference(s) found. See the Health tab / output channel.`
      : 'AITestNova dead test check: no dead tests found.');
  }
  // Slow test check (0.4.7): run the test command once, read the
  // per-test durations the runner printed, and compare with the
  // baseline in globalState. First run sets the baseline. The
  // baseline only ratchets down, so a slowdown stays flagged until
  // the test is fast again.
  private async checkSlowTests(): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!folder) { this.healthText('Slow test check: open a workspace folder first.'); return; }
    const cmd = await detectTestCommand(folder);
    if (!cmd) { this.healthText('Slow test check: no test command detected for this folder and none is set. Set one in Settings → AITestNova: Test Command, then re-run.'); return; }
    // Plain pytest/jest/vitest print no per-test durations without
    // a flag; add it for those exact shapes and say so. A wrapped
    // command (npm test) is run exactly as configured.
    let runCmd = cmd;
    let note = '';
    if (/^pytest(\s|$)/.test(cmd) && !cmd.includes('--durations')) { runCmd = `${cmd} --durations=0`; note = ' (added --durations=0 so pytest prints per-test times)'; }
    else if (/^(npx\s+)?(jest|vitest)(\s|$)/.test(cmd) && !cmd.includes('--verbose')) { runCmd = `${cmd} --verbose`; note = ' (added --verbose so per-test times are printed)'; }
    this.healthText(`Slow test check: running ${runCmd}${note}…`);
    let output = '';
    let runFailed = false;
    try {
      const res = await execAsync(runCmd, { cwd: folder, timeout: 180000, maxBuffer: 10 * 1024 * 1024 });
      output = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
    } catch (e) {
      const err = e as { stdout?: string; stderr?: string; message?: string };
      output = `${err.stdout ?? ''}\n${err.stderr ?? ''}`;
      runFailed = true;
    }
    const durations = parseTestDurations(output);
    if (!durations.length) {
      this.healthText(`Slow test check: the run finished${runFailed ? ' with failures' : ''}, but no per-test durations could be read from its output, so no baseline was set and nothing was compared.\n\nAITestNova reads durations from node:test, Jest/Vitest verbose, Mocha spec and pytest --durations output. If your runner is wrapped (e.g. npm test), make sure it prints per-test times — for Jest that is --verbose, for pytest --durations=0.`);
      return;
    }
    const baseline = this.context.globalState.get<Record<string, number>>('aitestnova.durationBaseline');
    if (!baseline || !Object.keys(baseline).length) {
      await this.context.globalState.update('aitestnova.durationBaseline', updatedBaseline({}, durations));
      this.healthText(formatSlowTestReport(durations, null, true) + (runFailed ? '\n\nNote: the test run itself had failures — durations were still recorded for the tests that ran.' : ''));
      return;
    }
    const comparison = compareDurations(baseline, durations);
    await this.context.globalState.update('aitestnova.durationBaseline', updatedBaseline(baseline, durations));
    this.healthText(formatSlowTestReport(durations, comparison, false) + (runFailed ? '\n\nNote: the test run itself had failures — durations were still compared for the tests that ran.' : ''));
    vscode.window.showInformationMessage(comparison.slow.length
      ? `AITestNova slow test check: ${comparison.slow.length} test(s) got more than twice as slow. See the Health tab / output channel.`
      : 'AITestNova slow test check: no test got more than twice as slow.');
  }
  // The CI coverage gate reads the baseline from the repo, so setting
  // a baseline also writes .aitestnova/coverage-baseline.json at the
  // git root (or workspace root when there is no repo). Returns the
  // repo-relative path, or null when the file could not be written —
  // the baseline still lives in editor state either way.
  private async writeCoverageBaseline(folder: string, value: number): Promise<string | null> {
    try {
      let root = folder;
      try {
        const res = await execFileAsync('git', ['rev-parse', '--show-toplevel'], { cwd: folder, timeout: 15000 });
        root = String(res.stdout).trim() || folder;
      } catch { /* not a git repo — workspace root it is */ }
      const target = path.join(root, COVERAGE_BASELINE_PATH);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, coverageBaselineFile(value));
      return COVERAGE_BASELINE_PATH;
    } catch { return null; }
  }
  // Shareable HTML report (0.4.6): one self-contained file from the
  // locally recorded data. Headers and bodies never go in — see
  // report.ts. The user picks where it lands.
  private async exportHtmlReport(): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const picked = await vscode.window.showSaveDialog({
      defaultUri: folder ? vscode.Uri.file(path.join(folder, reportFileName())) : undefined,
      filters: { 'HTML report': ['html'] },
      saveLabel: 'Export report',
    });
    if (!picked) { return; }
    const html = generateHtmlReport({
      generatedAt: new Date().toISOString(),
      workspaceName: folder ? path.basename(folder) : undefined,
      version: String((this.context.extension.packageJSON as { version?: string }).version ?? ''),
      recorded: this.state.recorded.map((r) => ({ name: r.name, method: r.method, url: r.url, expectedStatus: r.expectedStatus, recordedAt: r.recordedAt })),
      suites: (this.state.suites ?? []).map((s) => ({ name: s.name, testCount: s.testIds.length })),
      lastReplay: this.state.lastReplay,
      replayHistory: this.state.replayHistory ?? [],
      lastCoverage: this.state.lastCoverage,
      baselineCoverage: this.state.baselineCoverage,
      coverageHistory: this.state.coverageHistory ?? [],
      stabilityHistory: this.state.stabilityHistory ?? [],
      flaky: Object.entries(this.state.flakyStats ?? {}).filter(([, s]) => s.fails > 0)
        .map(([id, s]) => ({ name: this.state.recorded.find((r) => r.id === id)?.name ?? id, runs: s.runs, fails: s.fails, lastFail: s.lastFail })),
      quarantined: (this.state.quarantinedIds ?? []).map((id) => this.state.recorded.find((r) => r.id === id)?.name ?? id),
      mutationHistory: this.state.mutationHistory ?? [],
    });
    try { fs.writeFileSync(picked.fsPath, html); }
    catch (e) { vscode.window.showErrorMessage(`AITestNova: could not write the report — ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`); return; }
    const choice = await vscode.window.showInformationMessage(`AITestNova: HTML report exported to ${picked.fsPath}. It is one self-contained file — share it as-is. Recorded headers and bodies are not in it.`, 'Open report');
    if (choice === 'Open report') { await vscode.env.openExternal(picked); }
  }
  private async save(): Promise<void> { await this.context.globalState.update('aitestnova.state', this.state); }
  private parseHeaders(text: string): { key: string; value: string }[] {
    return String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => { const i = l.indexOf(':'); return i > 0 ? { key: l.slice(0, i).trim(), value: l.slice(i + 1).trim() } : { key: l, value: '' }; });
  }
  private summary(results: ReplayResult[]): string {
    const pass = results.filter((r) => r.pass).length;
    return `Replay: ${pass}/${results.length} passed` + results.map((r) => `\n${r.pass ? 'PASS' : 'FAIL'} ${r.name} — expected ${r.expectedStatus}, got ${r.actualStatus ?? 'error'}${r.error ? ` (${r.error})` : ''}${r.mocked ? ' [mock]' : ''}`).join('');
  }
  async handle(m: { type: string; [k: string]: unknown }): Promise<void> {
    if (m.type === 'ready') { this.postRecorded(); this.postSuites(); return; }
    if (m.type === 'downloads') { void this.postDownloads(); return; }
    if (m.type === 'stale') { await this.checkStale(); return; }
    if (m.type === 'jsCoverage' || m.type === 'perFileCoverage') { await this.showPerFileCoverage(); return; }
    if (m.type === 'fixFailing') { await fixFailingTest(); return; }
    if (m.type === 'openApi') { await generateFromOpenApi(); return; }
    if (m.type === 'generateProperty') { await generatePropertyForFunctionAtCursor(); return; }
    if (m.type === 'generateRegression') { await generateRegressionTestFromBug(); return; }
    if (m.type === 'generateSnapshot') { await generateSnapshotForFunctionAtCursor(); return; }
    if (m.type === 'updateSnapshots') { await updateSnapshots(); return; }
    if (m.type === 'testQuality') { await this.checkTestQuality(); return; }
    if (m.type === 'generateBoundary') { await generateBoundaryForFunctionAtCursor(); return; }
    if (m.type === 'deadTests') { await this.checkDeadTests(); return; }
    if (m.type === 'slowTests') { await this.checkSlowTests(); return; }
    if (m.type === 'toggleWatch') { toggleWatchMode(); return; }
    if (m.type === 'runAffected') { await runAffectedTests(); return; }
    if (m.type === 'generateFromGitDiff') { await generateTestsFromGitDiff(); return; }
    if (m.type === 'exportHtmlReport') { await this.exportHtmlReport(); return; }
    if (m.type === 'addCI') { await addCIWorkflow(); return; }
    if (m.type === 'mutation') { await this.runMutation(); return; }
    if (m.type === 'trends') { this.showTrends(); return; }
    if (m.type === 'quarantineFlaky') { await this.quarantineFlaky(); return; }
    if (m.type === 'explainFlaky') { await this.explainFlakyTest(); return; }
    if (m.type === 'restoreQuarantined') { await this.restoreQuarantined(); return; }
    if (m.type === 'saveGenerated') { await saveGeneratedToTestFile(); return; }
    if (m.type === 'updateExpected') {
      const t = this.state.recorded.find((x) => x.id === m.id);
      if (!t) { this.post('apiResult', { text: 'Test not found.' }); return; }
      try {
        const res = await sendRequest(t.method, t.url, t.headers, t.body);
        t.expectedStatus = res.status;
        t.expectedBody = res.bodyText;
        await this.save(); this.postRecorded();
        this.post('apiResult', { text: `Updated "${t.name}": expected status is now ${res.status} and the expected body was replaced with the latest response (${res.bodyText.length} characters). Replays will compare against the new response from now on.` });
      } catch (e) { this.post('apiResult', { text: `Could not re-send "${t.name}": ${e instanceof Error ? e.message : String(e)} Expected values were not changed.` }); }
      return;
    }
    if (m.type === 'saveExtra') { this.state.extraPrompt = String(m.extra || ''); await this.save(); return; }
    if (m.type === 'generateFile') { await generateForFile(this.state.extraPrompt); return; }
    if (m.type === 'sendRecord') {
      const method = String(m.method || 'GET') as RecordedTest['method']; const url = String(m.url || '');
      if (!url) { this.post('apiResult', { text: 'Enter a URL first.' }); return; }
      try {
        const res = await sendRequest(method, url, this.parseHeaders(String(m.headers || '')), String(m.body || ''));
        if (m.record) {
          this.state.recorded.push({ id: newId('rec'), name: `${method} ${url}`, method, url, headers: this.parseHeaders(String(m.headers || '')), body: String(m.body || ''), expectedStatus: res.status, expectedBody: res.bodyText, recordedAt: new Date().toISOString() });
          await this.save(); this.postRecorded();
        }
        this.post('apiResult', { text: `Status ${res.status} in ${res.timeMs} ms\n${res.bodyText.slice(0, 2000)}` });
      } catch (e) { this.post('apiResult', { text: `Error: ${e instanceof Error ? e.message : String(e)}` }); }
      return;
    }
    if (m.type === 'replayAll' || m.type === 'stability') {
      const mock = Boolean(m.mock);
      if (m.type === 'replayAll') {
        const quarantined = new Set(this.state.quarantinedIds ?? []);
        const toRun = this.state.recorded.filter((t) => !quarantined.has(t.id));
        const skipped = this.state.recorded.length - toRun.length;
        const results: ReplayResult[] = [];
        for (const t of toRun) { results.push(await replayTest(t, mock, Boolean(m.normalize))); }
        await this.recordFlaky(results);
        this.state.lastReplay = { pass: results.filter((r) => r.pass).length, total: results.length, at: new Date().toISOString() };
        this.state.replayHistory = [...(this.state.replayHistory ?? []), this.state.lastReplay].slice(-20); await this.save();
        this.post('apiResult', { text: this.summary(results) + (skipped ? `\nSkipped ${skipped} quarantined (flaky) test(s) — run the "${quarantineSuiteName()}" suite to check them.` : '') });
      } else {
        const runs = Math.max(1, vscode.workspace.getConfiguration('aitestnova').get<number>('stabilityRuns') || 5);
        const lines: string[] = [];
        for (const t of this.state.recorded) { const s = await stabilityCheck(t, runs, mock, Boolean(m.normalize)); await this.recordFlaky(s.results); lines.push(`${s.stable ? 'STABLE' : 'FLAKY'} ${t.name} — ${s.results.filter((r) => r.pass).length}/${runs} passed`); }
        this.post('apiResult', { text: lines.join('\n') || 'No recorded tests.' });
      }
      return;
    }
    if (m.type === 'replayOne') {
      const t = this.state.recorded.find((x) => x.id === m.id);
      if (t) { const r = await replayTest(t, Boolean(m.mock), Boolean(m.normalize)); await this.recordFlaky([r]); this.post('apiResult', { text: this.summary([r]) }); }
      return;
    }
    if (m.type === 'deleteRecorded') { this.state.recorded = this.state.recorded.filter((x) => x.id !== m.id); await this.save(); this.postRecorded(); return; }
    if (m.type === 'dedup') {
      const { deduped, removed } = dedupRecorded(this.state.recorded);
      this.state.recorded = deduped; await this.save(); this.postRecorded();
      this.post('apiResult', { text: `Removed ${removed} duplicate recorded test(s). ${deduped.length} remain.` });
      return;
    }
    if (m.type === 'coverage' || m.type === 'coverageBaseline' || m.type === 'coverageDelta') {
      const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!folder) { this.post('covResult', { text: 'Open a workspace folder first.' }); return; }
      const found = this.readCoverageValue(folder);
      if (!found) { this.post('covResult', { text: 'No coverage file found in coverage/. Run your tests with coverage first, e.g. jest --coverage or pytest --cov.' }); return; }
      if ('error' in found) { this.post('covResult', { text: `Coverage file ${found.rel} was found but could not be read (${found.error}). Re-run your tests with coverage to regenerate it — AITestNova will not invent a number from a broken file.` }); return; }
      this.state.lastCoverage = found.value;
      this.state.coverageHistory = [...(this.state.coverageHistory ?? []), { at: new Date().toISOString(), value: found.value, rel: found.rel }].slice(-20); await this.save();
      if (m.type === 'coverageBaseline') { this.state.baselineCoverage = found.value; await this.save(); const saved = await this.writeCoverageBaseline(folder, found.value); this.post('covResult', { text: `Baseline set: ${found.value}% from ${found.rel}.${saved ? ` Saved to ${saved} — commit that file so the CI coverage gate can read it.` : ' (Could not write the baseline file for CI; the baseline is still saved in the editor.)'} Generate or change tests, re-run with coverage, then check the delta.` }); return; }
      if (m.type === 'coverageDelta') {
        if (this.state.baselineCoverage === undefined) { this.state.baselineCoverage = found.value; await this.save(); const saved = await this.writeCoverageBaseline(folder, found.value); this.post('covResult', { text: `No baseline yet — set this ${found.value}% as baseline.${saved ? ` Saved to ${saved} for the CI coverage gate.` : ''} Re-run with coverage after your new tests and check again.` }); return; }
        const d = coverageDelta(this.state.baselineCoverage, found.value);
        this.post('covResult', { text: `Baseline ${this.state.baselineCoverage}% → now ${found.value}% (delta ${d.delta >= 0 ? '+' : ''}${d.delta}%). ${d.improved ? 'Coverage improved — keep the new tests.' : 'No coverage improvement — review whether to keep the new tests; AITestNova does not delete them automatically.'}` });
        return;
      }
      this.post('covResult', { text: `${found.rel}: lines ${found.value}%${this.state.baselineCoverage !== undefined ? ` (baseline ${this.state.baselineCoverage}%)` : ''}` });
      return;
    }
    if (m.type === 'createSuite') {
      const name = String(m.name || '').trim() || `Suite ${((this.state.suites ?? []).length + 1)}`;
      const suite: ApiSuite = { id: newId('suite'), name, testIds: this.state.recorded.map((r) => r.id), stopOnFailure: true, createdAt: new Date().toISOString() };
      this.state.suites = [...(this.state.suites ?? []), suite]; await this.save(); this.postSuites();
      this.post('apiResult', { text: `Suite "${name}" created with ${suite.testIds.length} recorded test(s). Run it from the suite list.` });
      return;
    }
    if (m.type === 'deleteSuite') { this.state.suites = (this.state.suites ?? []).filter((s) => s.id !== m.id); await this.save(); this.postSuites(); return; }
    if (m.type === 'runSuite') {
      const suite = (this.state.suites ?? []).find((s) => s.id === m.id);
      if (!suite) { this.post('apiResult', { text: 'Suite not found.' }); return; }
      const results: ReplayResult[] = [];
      for (const id of suite.testIds) {
        const test = this.state.recorded.find((r) => r.id === id);
        if (!test) { continue; }
        const r = await replayTest(test, Boolean(m.mock), Boolean(m.normalize));
        results.push(r);
        if (!r.pass && suite.stopOnFailure) { break; }
      }
      await this.recordFlaky(results);
      this.post('apiResult', { text: `Suite "${suite.name}": ${this.summary(results)}` });
      return;
    }
    if (m.type === 'exportTests') {
      const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!folder) { this.post('apiResult', { text: 'Open a workspace folder first.' }); return; }
      try {
        fs.writeFileSync(path.join(folder, 'aitestnova-tests.json'), JSON.stringify(this.state.recorded, null, 2));
        fs.writeFileSync(path.join(folder, 'aitestnova-tests.yml'), recordedTestsToYaml(this.state.recorded));
      } catch (e) { this.post('apiResult', { text: `Could not export tests: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}` }); return; }
      this.post('apiResult', { text: `Exported ${this.state.recorded.length} recorded test(s) to aitestnova-tests.json and aitestnova-tests.yml in the workspace. Edit them, then use Command Palette → AITestNova: Import API Tests to load the JSON back.` });
      return;
    }
    if (m.type === 'generateFromSelection') { await generateFromSelection(); return; }
    if (m.type === 'dashboard') {
      const hist = (this.state.replayHistory ?? []).slice(-5).map((h) => `${h.at.slice(0, 16)}: ${h.pass}/${h.total}`).join('<br>') || 'no replays yet';
      const cov = (this.state.coverageHistory ?? []).slice(-5).map((h) => `${h.at.slice(0, 16)}: ${h.value}% (${escapeHtml(h.rel)})`).join('<br>') || 'no coverage reads yet';
      const stab = (this.state.stabilityHistory ?? []).slice(-5).map((h) => `${h.at.slice(0, 16)}: ${h.pass}/${h.total}`).join('<br>') || 'no unit stability runs yet';
      const trends = trendLines(this.state.replayHistory ?? []).slice(-10).join('<br>') || 'no replays yet — run Replay all to start a trend';
      const flaky = Object.entries(this.state.flakyStats ?? {}).filter(([, s]) => s.fails > 0).map(([id, s]) => `${escapeHtml(this.state.recorded.find((r) => r.id === id)?.name ?? id)}: ${s.fails}/${s.runs} failed`).join('<br>') || 'no flaky tests recorded yet';
      const quarantined = (this.state.quarantinedIds ?? []).map((id) => escapeHtml(this.state.recorded.find((r) => r.id === id)?.name ?? id)).join('<br>') || 'none';
      const totalReplays = (this.state.replayHistory ?? []).reduce((a, h) => a + h.total, 0);
      const totalPass = (this.state.replayHistory ?? []).reduce((a, h) => a + h.pass, 0);
      this.post('dashboard', { html: `<p>Recorded API tests: <b>${this.state.recorded.length}</b> · Suites: <b>${(this.state.suites ?? []).length}</b><br>All replays: <b>${totalPass}/${totalReplays} passed</b><br>Last replay: <b>${this.state.lastReplay ? `${this.state.lastReplay.pass}/${this.state.lastReplay.total}` : 'none'}</b> · Last coverage: <b>${this.state.lastCoverage !== undefined ? `${this.state.lastCoverage}%` : 'none'}</b></p><p><b>Recent replays</b><br>${hist}</p><p><b>Trend (pass rate per run)</b><br>${trends}</p><p><b>Flaky tests</b><br>${flaky}</p><p><b>Quarantined</b><br>${quarantined}</p><p><b>Recent coverage</b><br>${cov}</p><p><b>Recent unit stability</b><br>${stab}</p><p><small>Local dashboard only — no cloud, no telemetry. Use the Health tab to check stale tests, run a mutation score, or quarantine flaky tests.</small></p>` });
      return;
    }
    if (m.type === 'summary') {
      const total = this.state.recorded.length;
      const last = this.state.lastReplay ? `${this.state.lastReplay.pass}/${this.state.lastReplay.total} passed at ${this.state.lastReplay.at}` : 'no replay yet';
      const cov = this.state.lastCoverage !== undefined ? `${this.state.lastCoverage}%` : 'no coverage read yet';
      const base = this.state.baselineCoverage !== undefined ? `${this.state.baselineCoverage}%` : 'not set';
      this.post('summary', { html: `<p>Recorded API tests: <b>${total}</b><br>Last replay: <b>${last}</b><br>Last coverage: <b>${cov}</b> (baseline ${base})</p><p><small>Summary is local only. AITestNova has no dashboard or cloud reporting.</small></p>` });
      return;
    }
  }
}

let providerRef: AITestNovaProvider | undefined;
let extContext: vscode.ExtensionContext | undefined;

async function detectTestCommand(folder: string): Promise<string | null> {
  const cfg = vscode.workspace.getConfiguration('aitestnova').get<string>('testCommand');
  if (cfg) { return cfg; }
  if (fs.existsSync(path.join(folder, 'package.json'))) { return 'npm test'; }
  if (fs.existsSync(path.join(folder, 'go.mod'))) { return 'go test ./...'; }
  if (fs.existsSync(path.join(folder, 'pom.xml'))) { return 'mvn -B test'; }
  if (fs.existsSync(path.join(folder, 'requirements.txt')) || fs.existsSync(path.join(folder, 'pyproject.toml'))) { return 'pytest'; }
  return null;
}

async function runUnitStability(): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!folder) { vscode.window.showWarningMessage('AITestNova: open a workspace folder first.'); return; }
  const cmd = await detectTestCommand(folder);
  if (!cmd) { vscode.window.showWarningMessage('AITestNova: no test command detected for this folder and none is set. Set one in Settings → AITestNova: Test Command, then re-run.'); return; }
  const runs = Math.max(1, vscode.workspace.getConfiguration('aitestnova').get<number>('stabilityRuns') || 5);
  const out = vscode.window.createOutputChannel('AITestNova Unit Stability');
  out.show(); out.appendLine(`Running: ${cmd} (${runs} times)`);
  let passed = 0;
  for (let i = 1; i <= runs; i++) {
    try { await execAsync(cmd, { cwd: folder, timeout: 120000 }); passed += 1; out.appendLine(`Run ${i}: PASS`); }
    catch (e) { out.appendLine(`Run ${i}: FAIL — ${(e as Error).message.split('\n')[0]}`); }
  }
  const stable = passed === runs;
  if (stateCache) { stateCache.stabilityHistory = [...(stateCache.stabilityHistory ?? []), { at: new Date().toISOString(), pass: passed, total: runs }].slice(-20); if (extContext) { await extContext.globalState.update('aitestnova.state', stateCache); } }
  vscode.window.showInformationMessage(`AITestNova unit stability: ${passed}/${runs} passed — ${stable ? 'STABLE' : 'FLAKY'}. See the AITestNova output channel for details.`);
}

let lastGenerated: { content: string; fileName: string } | undefined;
async function openGenerated(content: string, fileName: string): Promise<void> {
  lastGenerated = { content, fileName };
  const doc = await vscode.workspace.openTextDocument({ language: fileName.endsWith('.py') ? 'python' : fileName.endsWith('.go') ? 'go' : fileName.endsWith('.java') ? 'java' : 'typescript', content });
  await vscode.window.showTextDocument(doc);
  providerRef?.post('preview', { text: content });
}

async function saveGeneratedToTestFile(): Promise<void> {
  if (!lastGenerated) { vscode.window.showWarningMessage('AITestNova: nothing generated yet in this session. Generate a test first, then save it.'); return; }
  const target = lastGenerated.fileName;
  if (fs.existsSync(target)) {
    const choice = await vscode.window.showWarningMessage(`AITestNova: ${path.basename(target)} already exists. Replace it with the newly generated test?`, 'Replace', 'Cancel');
    if (choice !== 'Replace') { return; }
  }
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, lastGenerated.content);
    vscode.window.showInformationMessage(`AITestNova: test saved to ${target}. The stale check will find it there.`);
  } catch (e) { vscode.window.showErrorMessage(`AITestNova: could not save the test file — ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`); }
}

async function recordSnapshots(doc: vscode.TextDocument, fns: { name: string; params: string[] }[]): Promise<void> {
  await recordSnapshotsForFile(doc.fileName, fns);
}

async function recordSnapshotsForFile(fileName: string, fns: { name: string; params: string[] }[]): Promise<void> {
  if (!extContext) { return; }
  const state = await currentState();
  const existing = state.testSnapshots ?? [];
  for (const fn of fns) {
    const snap: TestSnapshot = { sourceFile: fileName, functionName: fn.name, params: fn.params, testFile: testFileName(fileName, languageFromFile(fileName)), at: new Date().toISOString() };
    const idx = existing.findIndex((s) => s.sourceFile === snap.sourceFile && s.functionName === snap.functionName);
    if (idx >= 0) { existing[idx] = snap; } else { existing.push(snap); }
  }
  state.testSnapshots = existing;
  await extContext.globalState.update('aitestnova.state', state);
}

function resolveTestFramework(): 'jest' | 'vitest' | 'mocha' | 'node' | 'jasmine' {
  const configured = vscode.workspace.getConfiguration('aitestnova').get<string>('testFramework') || 'auto';
  if (configured !== 'auto') { return configured as 'jest' | 'vitest' | 'mocha' | 'node' | 'jasmine'; }
  // Auto: read the project's package.json and config files, if any.
  try {
    const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
    if (!folder) { return 'jest'; }
    const root = folder.uri.fsPath;
    let pkg = '';
    try { pkg = fs.readFileSync(path.join(root, 'package.json'), 'utf8'); } catch { pkg = ''; }
    const configs: string[] = [];
    for (const name of ['vitest.config.ts', 'vitest.config.js', 'jest.config.js', 'jest.config.ts', '.mocharc.json', '.mocharc.yml', 'jasmine.json']) {
      try { if (fs.existsSync(path.join(root, name))) { configs.push(name); } } catch { /* ignore */ }
    }
    return detectTestFramework(pkg, configs);
  } catch { return 'jest'; }
}

async function generateForFunctionAtCursor(): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) { vscode.window.showWarningMessage('AITestNova: open a code file first.'); return; }
  const doc = editor.document; const lang = languageFromFile(doc.fileName);
  if (lang === 'unknown') { vscode.window.showWarningMessage('AITestNova: this file type is not supported yet. Supported: JavaScript/TypeScript, Python, Java, Go, C, C++, C#, Rust, Ruby, PHP, Kotlin, Swift, Svelte.'); return; }
  const fns = parseFunctions(doc.getText(), lang);
  if (!fns.length) { vscode.window.showWarningMessage('AITestNova: no functions found in this file.'); return; }
  const line = editor.selection.active.line;
  const fn = [...fns].sort((a, b) => Math.abs(a.line - line) - Math.abs(b.line - line))[0];
  const state = await currentState();
  const ai = extContext ? await tryAIMulti(extContext, doc.getText().split('\n').slice(fn.line, fn.line + 40).join('\n'), doc.fileName) : null;
  if (ai && 'failed' in ai) { vscode.window.showWarningMessage(`AITestNova: AI generation failed — ${ai.errors[0]}${ai.errors.length > 1 ? ` (+${ai.errors.length - 1} more)` : ''} Used the template instead.`); }
  const javaFramework = vscode.workspace.getConfiguration('aitestnova').get<string>('javaFramework') || 'junit';
  const content = ai && 'content' in ai ? ai.content : generateTestFor(fn, doc.fileName, state.extraPrompt, javaFramework, resolveTestFramework(), doc.getText());
  await openGenerated(content, testFileName(doc.fileName, lang));
  await recordSnapshots(doc, [fn]);
  vscode.window.showInformationMessage(ai && 'content' in ai ? `AITestNova: test for ${fn.name} ready — best of ${ai.tried.length} model(s): ${ai.model}. Review it, then save it.` : `AITestNova: test for ${fn.name} ready — review it, then save it where you want it.`);
}

async function generateForFile(extra = ''): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) { vscode.window.showWarningMessage('AITestNova: open a code file first.'); return; }
  const doc = editor.document; const lang = languageFromFile(doc.fileName);
  const javaFramework = vscode.workspace.getConfiguration('aitestnova').get<string>('javaFramework') || 'junit';
  const content = generateTestsForFile(doc.getText(), doc.fileName, extra || (await currentState()).extraPrompt, javaFramework, resolveTestFramework());
  await openGenerated(content, testFileName(doc.fileName, lang));
  await recordSnapshots(doc, parseFunctions(doc.getText(), lang));
}

// ---- E2E smoke tests (new things, in source) ----
// One Playwright spec or one Cypress spec from the routes in the open
// file (Express or Fastify). With no routes, the generators still
// produce one test against the base URL with a TODO to fill in, so
// the command never refuses — it just says what is missing.
async function generateE2ETests(kind: 'playwright' | 'cypress'): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) { vscode.window.showWarningMessage('AITestNova: open a code file first.'); return; }
  const doc = editor.document; const lang = languageFromFile(doc.fileName);
  if (lang !== 'javascript' && lang !== 'vue') { vscode.window.showWarningMessage('AITestNova: E2E tests come from the routes in a JavaScript/TypeScript file. Open an Express or Fastify server file first.'); return; }
  const sourceText = doc.getText();
  const routes = sourceText.includes('fastify') ? parseFastifyRoutes(sourceText) : parseExpressRoutes(sourceText);
  const base = doc.fileName.replace(/\.[^.]+$/, '').split('/').pop();
  const content = kind === 'playwright'
    ? generatePlaywrightTests(routes, doc.fileName)
    : generateCypressTests(routes, doc.fileName);
  const fileName = kind === 'playwright' ? `${base}.spec.ts` : `${base}.cy.ts`;
  await openGenerated(content, fileName);
  vscode.window.showInformationMessage(routes.length > 0
    ? `AITestNova: ${kind === 'playwright' ? 'Playwright' : 'Cypress'} smoke test for ${routes.length} route(s) ready — start your app first, then run it. Review it, then save it.`
    : `AITestNova: no routes found in this file, so the ${kind === 'playwright' ? 'Playwright' : 'Cypress'} spec has one test against http://localhost:3000 — set the URL to your running app and add one test per route.`);
}

// ---- Fix a failing test (0.4.4) ----
// Runs the configured test command once, parses the first failure out
// of the output, and offers a fix the same way generation works:
// AI first (the configured provider/models, best wins), then the
// template fix, then — when neither can fix it — the failure in plain
// words and no change at all. The fixed test opens for review, never
// written over the test file by itself.
async function fixFailingTest(): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!folder) { vscode.window.showWarningMessage('AITestNova: open a workspace folder first.'); return; }
  const cmd = await detectTestCommand(folder);
  if (!cmd) { vscode.window.showWarningMessage('AITestNova: no test command detected for this folder and none is set. Set one in Settings → AITestNova: Test Command, then re-run.'); return; }
  const out = vscode.window.createOutputChannel('AITestNova Fix Failing Test');
  out.show();
  out.appendLine(`Running: ${cmd}`);
  let output = '';
  try {
    await execAsync(cmd, { cwd: folder, timeout: 120000 });
    vscode.window.showInformationMessage('AITestNova: tests passed — nothing to fix.');
    return;
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; message?: string };
    output = `${err.stdout ?? ''}\n${err.stderr ?? ''}\n${err.message ?? ''}`;
  }
  const failure = parseTestFailure(output);
  if (!failure) {
    out.appendLine('Could not find a recognisable failure in the test output — the output is below, unchanged.\n\n' + output.slice(0, 4000));
    vscode.window.showWarningMessage('AITestNova: the tests failed, but I could not work out which test or why from the output. The full output is in the "AITestNova Fix Failing Test" channel.');
    return;
  }
  const editor = vscode.window.activeTextEditor;
  const testFile = failure.file ? path.resolve(folder, failure.file) : editor?.document.fileName ?? '';
  const testText = testFile && fs.existsSync(testFile) ? fs.readFileSync(testFile, 'utf8') : editor?.document.getText() ?? '';
  const sourceText = editor && editor.document.fileName !== testFile ? editor.document.getText() : '';
  const ai = extContext && testText ? await tryAIMulti(extContext, sourceText || testText, testFile || 'test', buildFixTestPrompt(testText, sourceText, failure)) : null;
  if (ai && 'content' in ai) {
    await openGenerated(ai.content, testFile || testFileName(editor?.document.fileName ?? 'test.js', languageFromFile(editor?.document.fileName ?? 'test.js')));
    vscode.window.showInformationMessage(`AITestNova: fix ready for ${failure.testName ?? 'the failing test'} — best of ${ai.tried.length} model(s): ${ai.model}. Review it, then save it over the test file.`);
    return;
  }
  if (ai && 'failed' in ai) { vscode.window.showWarningMessage(`AITestNova: AI fix failed — ${ai.errors[0]}${ai.errors.length > 1 ? ` (+${ai.errors.length - 1} more)` : ''} Tried the template fix instead.`); }
  const fix = suggestTestFix(testText, failure);
  if (fix.fixedTest && testFile) {
    await openGenerated(fix.fixedTest, testFile);
    out.appendLine(fix.explanation);
    vscode.window.showInformationMessage(`AITestNova: ${fix.explanation} Review the fixed test, then save it over the test file.`);
    return;
  }
  out.appendLine(fix.explanation);
  vscode.window.showInformationMessage(`AITestNova: ${fix.explanation} See the "AITestNova Fix Failing Test" channel for the full detail.`);
}

// ---- Generate API tests from an OpenAPI spec (0.4.4) ----
async function generateFromOpenApi(): Promise<void> {
  const picked = await vscode.window.showOpenDialog({ canSelectMany: false, filters: { 'OpenAPI spec': ['json', 'yaml', 'yml'] } });
  if (!picked?.length) { return; }
  let text: string;
  try { text = fs.readFileSync(picked[0].fsPath, 'utf8'); } catch (e) { vscode.window.showErrorMessage(`AITestNova: could not read that file — ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`); return; }
  const spec = parseOpenApiSpec(text);
  if (!spec) {
    vscode.window.showWarningMessage('AITestNova: that file is not an OpenAPI 3 spec I can read. It needs openapi: 3.x and a paths section with at least one operation — JSON, or block-style YAML (anchors and flow style are not supported).');
    return;
  }
  const framework = resolveTestFramework();
  const content = generateOpenApiTests(spec, picked[0].fsPath, framework === 'mocha' || framework === 'jasmine' ? 'jest' : framework);
  const base = picked[0].fsPath.replace(/\.[^.]+$/, '').split('/').pop() ?? 'api';
  await openGenerated(content, `${base}.api.test.ts`);
  vscode.window.showInformationMessage(`AITestNova: API tests for ${spec.operations.length} operation(s) from ${spec.title} ready — start your API first, then run. Review them, then save.`);
}

// ---- Property-based tests (0.4.4) ----
async function generatePropertyForFunctionAtCursor(): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) { vscode.window.showWarningMessage('AITestNova: open a code file first.'); return; }
  const doc = editor.document; const lang = languageFromFile(doc.fileName);
  if (lang === 'unknown') { vscode.window.showWarningMessage('AITestNova: this file type is not supported yet. Supported: JavaScript/TypeScript, Python, Java, Go, C, C++, C#, Rust, Ruby, PHP, Kotlin, Swift, Svelte.'); return; }
  const fns = parseFunctions(doc.getText(), lang);
  if (!fns.length) { vscode.window.showWarningMessage('AITestNova: no functions found in this file.'); return; }
  const line = editor.selection.active.line;
  const fn = [...fns].sort((a, b) => Math.abs(a.line - line) - Math.abs(b.line - line))[0];
  const blockers = propertyTestBlockers(fn, doc.getText(), lang);
  if (blockers.length) {
    vscode.window.showInformationMessage(`AITestNova: no property test for ${fn.name} — ${blockers.join(' ')}`);
    return;
  }
  const content = generatePropertyTests(fn, doc.fileName, lang, doc.getText(), resolveTestFramework());
  if (!content) { vscode.window.showInformationMessage(`AITestNova: no property test for ${fn.name} — the function could not be used as-is.`); return; }
  await openGenerated(content, testFileName(doc.fileName, lang));
  await recordSnapshots(doc, [fn]);
  vscode.window.showInformationMessage(`AITestNova: property-based tests for ${fn.name} ready — review them, then save. ${lang === 'python' ? 'They need hypothesis (pip install hypothesis).' : 'They need fast-check (npm install -D fast-check).'}`);
}

// ---- Regression test from a bug (0.4.5) ----
// The error comes from the selected text when the user selected
// it, otherwise from an input box. AI first (the configured
// provider/models, best wins) with the regression prompt, then the
// template reproduction test. The test opens for review, never
// written over the test file by itself.
async function generateRegressionTestFromBug(): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) { vscode.window.showWarningMessage('AITestNova: open the code file with the buggy function first, and put the cursor on that function.'); return; }
  const doc = editor.document; const lang = languageFromFile(doc.fileName);
  if (lang === 'unknown') { vscode.window.showWarningMessage('AITestNova: this file type is not supported yet. Supported: JavaScript/TypeScript, Python, Java, Go, C, C++, C#, Rust, Ruby, PHP, Kotlin, Swift, Svelte.'); return; }
  const selected = editor.selection.isEmpty ? '' : doc.getText(editor.selection);
  const traceText = selected || await vscode.window.showInputBox({ prompt: 'Paste the error or stack trace', placeHolder: 'TypeError: Cannot read properties of undefined (reading \'name\')', ignoreFocusOut: true });
  if (!traceText) { return; }
  const info = parseStackTrace(traceText);
  if (!info) {
    vscode.window.showWarningMessage('AITestNova: I could not recognise an error in that text. Paste the error line (e.g. "TypeError: ...") or the full stack trace.');
    return;
  }
  const fns = parseFunctions(doc.getText(), lang);
  if (!fns.length) { vscode.window.showWarningMessage('AITestNova: no functions found in this file.'); return; }
  const line = editor.selection.active.line;
  const fn = [...fns].sort((a, b) => Math.abs(a.line - line) - Math.abs(b.line - line))[0];
  const fnCode = doc.getText().split('\n').slice(fn.line, fn.line + 40).join('\n');
  const ai = extContext ? await tryAIMulti(extContext, fnCode, doc.fileName, buildRegressionPrompt(fnCode, info)) : null;
  if (ai && 'failed' in ai) { vscode.window.showWarningMessage(`AITestNova: AI generation failed — ${ai.errors[0]}${ai.errors.length > 1 ? ` (+${ai.errors.length - 1} more)` : ''} Used the template instead.`); }
  const content = ai && 'content' in ai ? ai.content : generateRegressionTest(fn, info, doc.fileName, lang, resolveTestFramework());
  await openGenerated(content, testFileName(doc.fileName, lang));
  await recordSnapshots(doc, [fn]);
  vscode.window.showInformationMessage(ai && 'content' in ai ? `AITestNova: regression test for ${fn.name} ready — best of ${ai.tried.length} model(s): ${ai.model}. It reproduces ${info.errorType ?? 'the error'}; review it, then save it.` : `AITestNova: regression test for ${fn.name} ready — it reproduces ${info.errorType ?? 'the error'} while the bug is present. Review it, then save it.`);
}

// ---- Snapshot tests (0.4.5) ----
async function generateSnapshotForFunctionAtCursor(): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) { vscode.window.showWarningMessage('AITestNova: open a code file first.'); return; }
  const doc = editor.document; const lang = languageFromFile(doc.fileName);
  if (lang === 'unknown') { vscode.window.showWarningMessage('AITestNova: this file type is not supported yet. Supported: JavaScript/TypeScript, Python, Java, Go, C, C++, C#, Rust, Ruby, PHP, Kotlin, Swift, Svelte.'); return; }
  const fns = parseFunctions(doc.getText(), lang);
  if (!fns.length) { vscode.window.showWarningMessage('AITestNova: no functions found in this file.'); return; }
  const line = editor.selection.active.line;
  const fn = [...fns].sort((a, b) => Math.abs(a.line - line) - Math.abs(b.line - line))[0];
  const blockers = snapshotTestBlockers(fn, doc.getText(), lang);
  if (blockers.length) {
    vscode.window.showInformationMessage(`AITestNova: no snapshot test for ${fn.name} — ${blockers.join(' ')}`);
    return;
  }
  const content = generateSnapshotTest(fn, doc.fileName, lang, resolveTestFramework());
  await openGenerated(content, testFileName(doc.fileName, lang));
  await recordSnapshots(doc, [fn]);
  const fw = resolveTestFramework();
  vscode.window.showInformationMessage(`AITestNova: snapshot test for ${fn.name} ready — the first run saves the golden snapshot. ${fw === 'jest' ? 'Update it with jest -u.' : fw === 'vitest' ? 'Update it with vitest run -u.' : 'Update it by re-running with UPDATE_SNAPSHOTS=1.'} Review it, then save it.`);
}

// ---- Boundary value tests (0.4.7) ----
// Bounds are read from comparisons in the function body. When none
// can be read, the command says so instead of inventing numbers.
async function generateBoundaryForFunctionAtCursor(): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) { vscode.window.showWarningMessage('AITestNova: open a code file first.'); return; }
  const doc = editor.document; const lang = languageFromFile(doc.fileName);
  if (lang !== 'javascript' && lang !== 'python') {
    vscode.window.showInformationMessage(`AITestNova: boundary value tests are supported for JavaScript/TypeScript and Python for now — this file is ${lang === 'unknown' ? 'an unsupported type' : lang}.`);
    return;
  }
  const fns = parseFunctions(doc.getText(), lang);
  if (!fns.length) { vscode.window.showWarningMessage('AITestNova: no functions found in this file.'); return; }
  const line = editor.selection.active.line;
  const fn = [...fns].sort((a, b) => Math.abs(a.line - line) - Math.abs(b.line - line))[0];
  const bounds = inferBounds(fn, doc.getText(), lang);
  if (!bounds.length) {
    vscode.window.showInformationMessage(`AITestNova: no boundary found in ${fn.name} — its body has no comparison between a parameter and a number (like age < 0 or score > 100), so there is no boundary to probe and AITestNova will not invent one.`);
    return;
  }
  const content = generateBoundaryTests(fn, doc.getText(), doc.fileName, lang, resolveTestFramework());
  if (!content) { vscode.window.showInformationMessage(`AITestNova: no boundary tests for ${fn.name} — the boundaries could not be turned into tests.`); return; }
  await openGenerated(content, testFileName(doc.fileName, lang));
  await recordSnapshots(doc, [fn]);
  vscode.window.showInformationMessage(`AITestNova: boundary value tests for ${fn.name} ready — ${bounds.length} boundar${bounds.length === 1 ? 'y' : 'ies'} read from the function body. Review them, then save.`);
}

// Re-run the test command with UPDATE_SNAPSHOTS=1 so the snapshot
// tests rewrite their golden files instead of comparing. Only the
// snapshot tests act on the variable — every other test runs
// exactly as before.
async function updateSnapshots(): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!folder) { vscode.window.showWarningMessage('AITestNova: open a workspace folder first.'); return; }
  const cmd = await detectTestCommand(folder);
  if (!cmd) { vscode.window.showWarningMessage('AITestNova: no test command detected for this folder and none is set. Set one in Settings → AITestNova: Test Command, then re-run.'); return; }
  const out = vscode.window.createOutputChannel('AITestNova Update Snapshots');
  out.show();
  out.appendLine(`Running: ${cmd} (with UPDATE_SNAPSHOTS=1)`);
  try {
    await execAsync(cmd, { cwd: folder, timeout: 120000, env: { ...process.env, UPDATE_SNAPSHOTS: '1' } });
    out.appendLine('Done — snapshots updated. Re-run your tests normally to check the new snapshots pass.');
    vscode.window.showInformationMessage('AITestNova: snapshots updated. Re-run your tests normally to check them.');
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; message?: string };
    out.appendLine(`The test run failed while updating snapshots:\n${err.stdout ?? ''}\n${err.stderr ?? ''}\n${err.message ?? ''}`.slice(0, 4000));
    vscode.window.showWarningMessage('AITestNova: the test run failed while updating snapshots — see the "AITestNova Update Snapshots" channel. The golden files may be partly updated.');
  }
}


// ---- Generate tests from git diff (0.4.6) ----
// Only the functions changed in the current branch: committed branch
// changes (against the merge-base with the default branch), staged
// and unstaged edits, and untracked files. Each changed file gets
// one generated test document covering only its changed functions —
// AI first with a diff-scoped prompt, template fallback — through
// the same review-then-save flow as every other generation. Files
// with no changed function (imports/config only, test files,
// unsupported types) are named in the output channel, not silently
// skipped and never dressed up as generated.
async function gitText(cwd: string, args: string[]): Promise<string> {
  const res = await execFileAsync('git', args, { cwd, timeout: 30000, maxBuffer: 10 * 1024 * 1024 });
  return String(res.stdout);
}

async function generateTestsFromGitDiff(): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!folder) { vscode.window.showWarningMessage('AITestNova: open a workspace folder first.'); return; }
  const out = vscode.window.createOutputChannel('AITestNova Git Diff Tests');
  out.show();
  let root: string;
  try { root = (await gitText(folder, ['rev-parse', '--show-toplevel'])).trim(); }
  catch (e) {
    vscode.window.showWarningMessage(`AITestNova: could not read git in this folder — ${e instanceof Error ? e.message.split('\n')[0] : String(e)} (is this a git repo?)`);
    return;
  }
  const head = (await gitText(root, ['rev-parse', 'HEAD']).catch(() => '')).trim();
  const branch = (await gitText(root, ['branch', '--show-current']).catch(() => '')).trim();
  // Base = merge-base with the default branch, so committed branch
  // work counts, not just uncommitted edits. No separate base (on
  // the default branch, or no remote) means compare with HEAD.
  let base = 'HEAD';
  let baseLabel = 'HEAD (uncommitted changes only — no separate base branch found)';
  const candidates: string[] = [];
  const originHead = (await gitText(root, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']).catch(() => '')).trim();
  for (const c of [originHead, 'origin/main', 'origin/master', 'main', 'master']) {
    if (c && !candidates.includes(c)) { candidates.push(c); }
  }
  for (const candidate of candidates) {
    const mergeBase = (await gitText(root, ['merge-base', 'HEAD', candidate]).catch(() => '')).trim();
    if (mergeBase && head && mergeBase !== head) {
      base = mergeBase;
      baseLabel = `merge-base with ${candidate} (${mergeBase.slice(0, 7)})`;
      break;
    }
  }
  let diff = '';
  try { diff = await gitText(root, ['diff', '--unified=0', '--no-color', '--find-renames', base, '--']); }
  catch (e) {
    vscode.window.showWarningMessage(`AITestNova: git diff failed — ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`);
    return;
  }
  const byPath = new Map<string, ChangedFile>();
  for (const f of parseUnifiedDiff(diff)) { byPath.set(f.path, f); }
  // Untracked files are new code on this branch too: every line is a
  // changed line.
  const untracked = (await gitText(root, ['ls-files', '--others', '--exclude-standard', '-z']).catch(() => ''))
    .split('\0').map((s) => s.trim()).filter(Boolean);
  for (const rel of untracked) {
    if (byPath.has(rel) || isTestFilePath(rel) || languageFromFile(rel) === 'unknown') { continue; }
    try {
      const text = fs.readFileSync(path.join(root, rel), 'utf8');
      byPath.set(rel, { path: rel, changedLines: text.split('\n').map((_, i) => i), deleted: false, binary: false });
    } catch { /* unreadable untracked file — skip it */ }
  }
  const changedFiles = [...byPath.values()];
  if (!changedFiles.length) {
    vscode.window.showInformationMessage(`AITestNova: no changes against ${baseLabel} — nothing to generate tests for.`);
    return;
  }
  const plans: { plan: NonNullable<ReturnType<typeof planDiffFile>>; text: string; absPath: string }[] = [];
  const skipped: string[] = [];
  for (const file of changedFiles.slice(0, 50)) {
    const absPath = path.join(root, file.path);
    if (file.deleted) { skipped.push(`${file.path} (deleted)`); continue; }
    if (file.binary) { skipped.push(`${file.path} (binary)`); continue; }
    let text: string;
    try { text = fs.readFileSync(absPath, 'utf8'); } catch { skipped.push(`${file.path} (could not be read)`); continue; }
    const plan = planDiffFile(file, text);
    if (!plan) { skipped.push(`${file.path} (${isTestFilePath(file.path) ? 'test file' : 'unsupported type'})`); continue; }
    if (!plan.changed.length) { skipped.push(`${file.path} (changed lines are outside every function — imports/config only)`); continue; }
    plans.push({ plan, text, absPath });
  }
  if (changedFiles.length > 50) { skipped.push(`…and ${changedFiles.length - 50} more changed file(s) beyond the 50-file limit`); }
  if (!plans.length) {
    out.appendLine(`Compared against ${baseLabel}${branch ? ` on branch ${branch}` : ''}. ${changedFiles.length} file(s) changed, but no changed function to test:\n- ${skipped.join('\n- ')}`);
    vscode.window.showInformationMessage('AITestNova: files changed, but no changed function was found to generate tests for. See the "AITestNova Git Diff Tests" channel.');
    return;
  }
  const javaFramework = vscode.workspace.getConfiguration('aitestnova').get<string>('javaFramework') || 'junit';
  const framework = resolveTestFramework();
  const maxFunctions = 30;
  let generatedFunctions = 0;
  let aiFailed = false;
  const generatedFor: string[] = [];
  for (const { plan, text, absPath } of plans) {
    if (generatedFunctions >= maxFunctions) { skipped.push(`${plan.path} (beyond the ${maxFunctions}-function limit for one run)`); continue; }
    const changed = plan.changed.slice(0, maxFunctions - generatedFunctions);
    if (changed.length < plan.changed.length) {
      skipped.push(`${plan.path}: ${plan.changed.length - changed.length} changed function(s) beyond the ${maxFunctions}-function limit`);
    }
    const ai = extContext ? await tryAIMulti(extContext, text, absPath, buildGitDiffPrompt(plan.path, text, changed)) : null;
    if (ai && 'failed' in ai) { aiFailed = true; }
    const content = ai && 'content' in ai
      ? ai.content
      : changed.map((c) => generateTestFor(
        c.fn, absPath,
        `Changed in the current branch at line(s) ${c.changedLines.map((l) => l + 1).join(', ')}. Cover the changed behaviour.`,
        javaFramework, framework, text,
      )).join('\n');
    await openGenerated(content, testFileName(absPath, plan.language));
    await recordSnapshotsForFile(absPath, changed.map((c) => c.fn));
    generatedFunctions += changed.length;
    generatedFor.push(`${plan.path}: ${changed.map((c) => c.fn.name).join(', ')}`);
  }
  out.appendLine(`Compared against ${baseLabel}${branch ? ` on branch ${branch}` : ''}.`);
  out.appendLine(`Generated tests for ${generatedFunctions} changed function(s):\n- ${generatedFor.join('\n- ')}`);
  if (skipped.length) { out.appendLine(`\nNot generated:\n- ${skipped.join('\n- ')}`); }
  out.appendLine('\nEach generated test opened for review — save it to its test file when you are happy with it. Nothing was written to your test files automatically.');
  if (aiFailed) { vscode.window.showWarningMessage('AITestNova: AI generation failed for at least one file — used the template for those.'); }
  vscode.window.showInformationMessage(`AITestNova: tests for ${generatedFunctions} changed function(s) in ${generatedFor.length} file(s) ready — review each one, then save.`);
}

// ---- Run only the tests your change affects (0.4.5) ----
// git status gives the changed files, mapChangedToTests finds
// their tests, and the command runs in the form that runner
// accepts. Everything is reported in the output channel: which
// tests ran, which changed files had no test, and — when the
// runner takes no file arguments AITestNova knows — that the full
// suite ran instead, so the result is never dressed up as scoped
// when it was not.
// The test files AITestNova knows how to find, bounded so a huge
// workspace cannot hang a check. Shared by run-affected, dead-test
// detection and watch mode.
async function findKnownTestFileUris(): Promise<vscode.Uri[]> {
  const found = await Promise.all([
    vscode.workspace.findFiles('**/*.{test,spec}.{ts,tsx,js,jsx,mjs,cjs}', '**/node_modules/**', 200),
    vscode.workspace.findFiles('**/test_*.py', '**/node_modules/**', 200),
    vscode.workspace.findFiles('**/*Test.{java,kt,php}', '**/node_modules/**', 200),
    vscode.workspace.findFiles('**/*_test.{go,rb}', '**/node_modules/**', 200),
    vscode.workspace.findFiles('**/*Tests.{cs,swift}', '**/node_modules/**', 200),
  ]);
  const seen = new Set<string>();
  return found.flat().filter((u) => (seen.has(u.fsPath) ? false : (seen.add(u.fsPath), true)));
}

async function runAffectedTests(): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!folder) { vscode.window.showWarningMessage('AITestNova: open a workspace folder first.'); return; }
  const out = vscode.window.createOutputChannel('AITestNova Affected Tests');
  out.show();
  let status: string;
  try {
    const res = await execAsync('git status --porcelain', { cwd: folder, timeout: 30000 });
    status = res.stdout as string;
  } catch (e) {
    vscode.window.showWarningMessage(`AITestNova: could not read git status in this folder — ${e instanceof Error ? e.message.split('\n')[0] : String(e)} (is this a git repo?)`);
    return;
  }
  const changed = parseGitChangedFiles(status);
  if (!changed.length) {
    vscode.window.showInformationMessage('AITestNova: nothing changed in git — no affected tests to run.');
    return;
  }
  const knownTests = (await findKnownTestFileUris()).map((u) => path.relative(folder, u.fsPath));
  const mapping = mapChangedToTests(
    changed,
    () => knownTests,
    (p) => fs.existsSync(path.join(folder, p)),
    (p) => fs.readFileSync(path.join(folder, p), 'utf8'),
    (p) => languageFromFile(p),
  );
  if (!mapping.testFiles.length) {
    out.appendLine(`Changed files (${changed.length}):\n- ${changed.join('\n- ')}\n\nNo test files found for any of them.${mapping.unmatched.length ? `\n\nFiles with no test: ${mapping.unmatched.join(', ')}` : ''}`);
    vscode.window.showInformationMessage(`AITestNova: ${changed.length} file(s) changed, but no test file was found for any of them. See the "AITestNova Affected Tests" channel.`);
    return;
  }
  const cmd = await detectTestCommand(folder);
  if (!cmd) { vscode.window.showWarningMessage('AITestNova: no test command detected for this folder and none is set. Set one in Settings → AITestNova: Test Command, then re-run.'); return; }
  const scoped = buildAffectedTestCommand(cmd, mapping.testFiles);
  const runCmd = scoped ? scoped.command : cmd;
  out.appendLine(`Changed files (${changed.length}): ${changed.join(', ')}`);
  out.appendLine(`Affected tests (${mapping.testFiles.length}): ${mapping.testFiles.join(', ')}`);
  if (mapping.unmatched.length) { out.appendLine(`No test found for: ${mapping.unmatched.join(', ')} — add a test for these files, or they will never be covered by this command.`); }
  out.appendLine(`\nRunning: ${runCmd}${scoped ? ` (${scoped.note})` : ' — the test command takes no file arguments AITestNova knows, so the full suite ran instead.'}`);
  try {
    await execAsync(runCmd, { cwd: folder, timeout: 120000 });
    out.appendLine('\nAffected tests: PASS');
    vscode.window.showInformationMessage(`AITestNova: affected tests passed (${mapping.testFiles.length} file(s)).${mapping.unmatched.length ? ` ${mapping.unmatched.length} changed file(s) had no test.` : ''}`);
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; message?: string };
    out.appendLine(`\nAffected tests: FAIL\n${err.stdout ?? ''}\n${err.stderr ?? ''}`.slice(0, 4000));
    vscode.window.showWarningMessage('AITestNova: affected tests failed — see the "AITestNova Affected Tests" channel.');
  }
}

// ---- Watch mode (0.4.7) ----
// Off by default. When on, saving a source file runs only the
// tests that file affects (the same mapping as Run Only Affected
// Tests), debounced so a burst of saves is one run. Saves inside
// node_modules/.git are ignored, and a save during a run is queued
// — never two watch runs at once. When the runner takes no file
// arguments AITestNova knows, watch mode says so and does not run
// the full suite on every save.
let watchOn = false;
let watchRunning = false;
let watchQueued: string[] = [];
let watchTimer: ReturnType<typeof setTimeout> | undefined;
let watchChannel: vscode.OutputChannel | undefined;

function watchOut(): vscode.OutputChannel {
  if (!watchChannel) { watchChannel = vscode.window.createOutputChannel('AITestNova Watch'); }
  return watchChannel;
}

function toggleWatchMode(): void {
  watchOn = !watchOn;
  if (!watchOn && watchTimer) { clearTimeout(watchTimer); watchTimer = undefined; watchQueued = []; }
  providerRef?.post('watchState', { on: watchOn });
  watchOut().appendLine(watchOn
    ? 'Watch mode ON — saving a source file runs only its affected tests.'
    : 'Watch mode OFF.');
  vscode.window.showInformationMessage(watchOn
    ? 'AITestNova: watch mode on — saving a source file runs only its affected tests. See the "AITestNova Watch" channel.'
    : 'AITestNova: watch mode off.');
}

function onWatchSave(doc: vscode.TextDocument): void {
  if (!watchOn) { return; }
  const file = doc.uri.fsPath;
  if (/(^|\/)(node_modules|\.git)(\/|$)/.test(file.replace(/\\/g, '/'))) { return; }
  if (languageFromFile(file) === 'unknown' && !isTestFilePath(file)) { return; }
  if (!watchQueued.includes(file)) { watchQueued.push(file); }
  if (watchTimer) { clearTimeout(watchTimer); }
  watchTimer = setTimeout(() => { watchTimer = undefined; void runWatchQueue(); }, 1000);
}

async function runWatchQueue(): Promise<void> {
  if (!watchOn || !watchQueued.length) { return; }
  if (watchRunning) {
    watchOut().appendLine('Watch: a run is already going — queued saves will run right after it.');
    return;
  }
  const saved = watchQueued;
  watchQueued = [];
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!folder) { return; }
  watchRunning = true;
  try {
    const changed = saved.map((f) => path.relative(folder, f)).filter((p) => !p.startsWith('..'));
    if (!changed.length) { return; }
    const knownTests = (await findKnownTestFileUris()).map((u) => path.relative(folder, u.fsPath));
    const mapping = mapChangedToTests(
      changed,
      () => knownTests,
      (p) => fs.existsSync(path.join(folder, p)),
      (p) => fs.readFileSync(path.join(folder, p), 'utf8'),
      (p) => languageFromFile(p),
    );
    const out = watchOut();
    if (!mapping.testFiles.length) {
      out.appendLine(`Watch: saved ${changed.join(', ')} — no affected test found, nothing ran.${mapping.unmatched.length ? ` No test for: ${mapping.unmatched.join(', ')}.` : ''}`);
      return;
    }
    const cmd = await detectTestCommand(folder);
    if (!cmd) {
      out.appendLine('Watch: no test command detected and none is set — set one in Settings → AITestNova: Test Command. Nothing ran.');
      return;
    }
    const scoped = buildAffectedTestCommand(cmd, mapping.testFiles);
    if (!scoped) {
      out.appendLine(`Watch: saved ${changed.join(', ')} — the test command (${cmd}) takes no file arguments AITestNova knows, so watch mode did not run the full suite. Use "Run Only Affected Tests" for a manual run.`);
      return;
    }
    out.appendLine(`\nWatch: saved ${changed.join(', ')} → running ${mapping.testFiles.join(', ')}`);
    out.appendLine(`Running: ${scoped.command} (${scoped.note})`);
    try {
      await execAsync(scoped.command, { cwd: folder, timeout: 120000 });
      out.appendLine('Watch: PASS');
    } catch (e) {
      const err = e as { stdout?: string; stderr?: string };
      out.appendLine(`Watch: FAIL\n${err.stdout ?? ''}\n${err.stderr ?? ''}`.slice(0, 4000));
      out.show();
    }
  } finally {
    watchRunning = false;
    if (watchOn && watchQueued.length) { void runWatchQueue(); }
  }
}

// ---- Targeted test generation (0.4.1) ----
// Both commands use the same write path as the existing generation:
// openGenerated() previews the test and saveGeneratedToTestFile()
// writes it to testFileName() (same file, same "review then save"
// flow, same snapshots for the stale check). Both use the configured
// provider/model settings through tryAIMulti (up to 3 models, the
// best-scoring output wins) and fall back to the template generator
// when the provider is 'template' or the AI fails. Empty states are
// plain information messages, never error popups and never silent.
async function generateForUncoveredLines(): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) { vscode.window.showWarningMessage('AITestNova: open a code file first.'); return; }
  const doc = editor.document; const lang = languageFromFile(doc.fileName);
  if (lang === 'unknown') { vscode.window.showWarningMessage('AITestNova: this file type is not supported yet. Supported: JavaScript/TypeScript, Python, Java, Go, C, C++, C#, Rust, Ruby, PHP, Kotlin, Swift, Svelte.'); return; }
  const folder = vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.fsPath ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!folder) { vscode.window.showInformationMessage('AITestNova: open a workspace folder first — coverage data is read from the workspace coverage folder.'); return; }
  const sourceText = doc.getText();
  let uncovered: number[] | null = null;
  let source = '';
  // Istanbul first (JS/TS), then the Go coverprofile.
  const istanbulPath = path.join(folder, 'coverage', 'coverage-final.json');
  if (fs.existsSync(istanbulPath)) {
    try {
      const parsed = parseIstanbulCoverage(fs.readFileSync(istanbulPath, 'utf8'));
      const rel = path.relative(folder, doc.fileName);
      const entry = parsed?.files.find((f) => f.file === doc.fileName || f.file.endsWith(rel) || doc.fileName.endsWith(f.file));
      if (entry) { uncovered = entry.uncoveredLines; source = 'coverage/coverage-final.json'; }
    } catch { /* fall through to Go */ }
  }
  if (uncovered === null) {
    const goPath = path.join(folder, 'coverage', 'coverage.out');
    if (fs.existsSync(goPath)) {
      try {
        const files = parseGoCoverUncovered(fs.readFileSync(goPath, 'utf8'));
        const rel = path.relative(folder, doc.fileName);
        const entry = files?.find((f) => f.file === doc.fileName || f.file.endsWith(rel) || doc.fileName.endsWith(f.file));
        if (entry) { uncovered = entry.uncoveredLines; source = 'coverage/coverage.out'; }
      } catch { /* fall through to the next source */ }
    }
  }
  // Python (coverage.py), Java (JaCoCo) and C# (Cobertura/coverlet)
  // in 0.4.4: the same per-file shape, matched by relative path or
  // by suffix, so a report that stores absolute paths still matches.
  if (uncovered === null) {
    const rel = path.relative(folder, doc.fileName);
    const match = (files: { file: string; uncoveredLines: number[] }[] | null | undefined) =>
      files?.find((f) => f.file === doc.fileName || f.file.endsWith(rel) || doc.fileName.endsWith(f.file) || rel.endsWith(f.file));
    const extra: { rel: string; parse: (text: string) => { files: { file: string; uncoveredLines: number[] }[] } | null }[] = [
      { rel: 'coverage/coverage.json', parse: (t) => parseCoveragePyJson(t) },
      { rel: 'coverage/jacoco.xml', parse: (t) => parseJacocoXml(t) },
      { rel: 'coverage/jacocoTestReport.xml', parse: (t) => parseJacocoXml(t) },
      { rel: 'coverage/coverage.cobertura.xml', parse: (t) => parseCoberturaXml(t) },
      { rel: 'coverage/cobertura.xml', parse: (t) => parseCoberturaXml(t) },
    ];
    for (const { rel: covRel, parse } of extra) {
      const p = path.join(folder, covRel);
      if (!fs.existsSync(p)) { continue; }
      try {
        const entry = match(parse(fs.readFileSync(p, 'utf8'))?.files);
        if (entry) { uncovered = entry.uncoveredLines; source = covRel; break; }
      } catch { /* try the next source */ }
    }
  }
  if (uncovered === null) {
    vscode.window.showInformationMessage('AITestNova: no coverage data for this file. Run your tests with coverage first (e.g. jest --coverage, go test -coverprofile=coverage/coverage.out, pytest --cov --cov-report=json:coverage/coverage.json, a JaCoCo report, or dotnet test with XPlat Code Coverage), then run this command again.');
    return;
  }
  if (!uncovered.length) {
    vscode.window.showInformationMessage(`AITestNova: ${path.basename(doc.fileName)} is fully covered — no uncovered lines to target.`);
    return;
  }
  const prompt = buildUncoveredLinesPrompt(doc.fileName, sourceText, uncovered);
  if (!prompt) { vscode.window.showInformationMessage('AITestNova: no uncovered lines to target for this file.'); return; }
  const state = await currentState();
  const javaFramework = vscode.workspace.getConfiguration('aitestnova').get<string>('javaFramework') || 'junit';
  const extra = `Cover exactly these uncovered lines from ${source}: ${formatUncoveredLines(uncovered)}.`;
  const ai = extContext ? await tryAIMulti(extContext, sourceText, doc.fileName, prompt) : null;
  if (ai && 'failed' in ai) { vscode.window.showWarningMessage(`AITestNova: AI generation failed — ${ai.errors[0]}${ai.errors.length > 1 ? ` (+${ai.errors.length - 1} more)` : ''} Used the template instead.`); }
  const content = ai && 'content' in ai ? ai.content : generateTestsForFile(sourceText, doc.fileName, extra, javaFramework, resolveTestFramework());
  await openGenerated(content, testFileName(doc.fileName, lang));
  await recordSnapshots(doc, parseFunctions(sourceText, lang));
  vscode.window.showInformationMessage(ai && 'content' in ai ? `AITestNova: tests for uncovered lines ${formatUncoveredLines(uncovered)} ready — best of ${ai.tried.length} model(s): ${ai.model}. Review them, then save.` : `AITestNova: tests for uncovered lines ${formatUncoveredLines(uncovered)} ready — review them, then save.`);
}

async function generateForSurvivingMutants(): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) { vscode.window.showWarningMessage('AITestNova: open a code file first.'); return; }
  const doc = editor.document; const lang = languageFromFile(doc.fileName);
  if (lang === 'unknown') { vscode.window.showWarningMessage('AITestNova: this file type is not supported yet. Supported: JavaScript/TypeScript, Python, Java, Go, C, C++, C#, Rust, Ruby, PHP, Kotlin, Swift, Svelte.'); return; }
  const state = await currentState();
  const entry = (state.survivedMutants ?? []).find((s) => s.file === doc.fileName);
  if (!entry || !entry.mutants.length) {
    vscode.window.showInformationMessage('AITestNova: no survived mutants recorded for this file yet. Run "AITestNova: Run Mutation Score" first — it records the mutants your tests did not catch, and this command generates tests to kill them.');
    return;
  }
  const sourceText = doc.getText();
  const javaFramework = vscode.workspace.getConfiguration('aitestnova').get<string>('javaFramework') || 'junit';
  const parts: string[] = [];
  let aiFailed = false;
  for (const mutant of entry.mutants) {
    const prompt = buildMutantKillPrompt(mutant, sourceText, doc.fileName);
    const ai = extContext ? await tryAIMulti(extContext, sourceText, doc.fileName, prompt) : null;
    if (ai && 'content' in ai) { parts.push(ai.content); continue; }
    if (ai && 'failed' in ai) { aiFailed = true; }
    // Template fallback: test the function holding the mutant, with
    // the mutant named in the test so the user can fill in the exact
    // assertion that fails on the mutant.
    const extra = `This test must kill this surviving mutant: ${mutant.description}. Original line ${mutant.line}: ${mutant.originalLine.trim()} → mutated: ${mutant.mutatedLine.trim()}. Assert the exact behaviour the mutant changes.`;
    const fn = findFunctionAtLine(sourceText, lang, mutant.line);
    parts.push(fn ? generateTestFor(fn, doc.fileName, extra, javaFramework, resolveTestFramework(), sourceText) : generateTestsForFile(sourceText, doc.fileName, extra, javaFramework, resolveTestFramework()));
  }
  if (aiFailed) { vscode.window.showWarningMessage('AITestNova: AI generation failed for at least one mutant — used the template for those. The template tests name the mutant; fill in the expected value so the test fails on the mutant.'); }
  await openGenerated(parts.join('\n'), testFileName(doc.fileName, lang));
  await recordSnapshots(doc, parseFunctions(sourceText, lang));
  vscode.window.showInformationMessage(`AITestNova: tests to kill ${entry.mutants.length} surviving mutant(s) ready — review them, then save.`);
}

async function generateFromSelection(): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.selection.isEmpty) { vscode.window.showWarningMessage('AITestNova: select a comment or spec in a code file first.'); return; }
  const doc = editor.document; const lang = languageFromFile(doc.fileName);
  const content = generateTestsFromSpec(editor.document.getText(editor.selection), lang);
  await openGenerated(content, testFileName(doc.fileName, lang));
  vscode.window.showInformationMessage('AITestNova: tests from your selection are ready — replace "target" with your real function and fill in the assertions.');
}

async function importTests(): Promise<void> {
  const picked = await vscode.window.showOpenDialog({ canSelectMany: false, filters: { 'AITestNova JSON': ['json'] } });
  if (!picked?.length) { return; }
  try {
    const parsed = JSON.parse(fs.readFileSync(picked[0].fsPath, 'utf8')) as RecordedTest[];
    if (!Array.isArray(parsed)) { throw new Error('Not a list of tests'); }
    const methods = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
    const valid = parsed.filter((r) => r && methods.has(r.method) && typeof r.url === 'string' && r.url && typeof r.expectedStatus === 'number');
    const skipped = parsed.length - valid.length;
    const state = await currentState();
    const { deduped } = dedupRecorded([...state.recorded, ...valid]);
    state.recorded = deduped;
    if (extContext) { await extContext.globalState.update('aitestnova.state', state); }
    providerRef?.postRecorded();
    vscode.window.showInformationMessage(`AITestNova: imported tests — ${state.recorded.length} recorded test(s) now.${skipped ? ` ${skipped} invalid entr${skipped === 1 ? 'y' : 'ies'} skipped (bad method, missing URL, or non-numeric status).` : ''}`);
  } catch (e) { vscode.window.showErrorMessage(`AITestNova: could not import that file — ${e instanceof Error ? e.message : String(e)}`); }
}

async function commitGeneratedTests(): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) { vscode.window.showWarningMessage('AITestNova: open a saved test file first.'); return; }
  const doc = editor.document;
  if (doc.isUntitled) { vscode.window.showWarningMessage('AITestNova: save the generated test file first, then commit it.'); return; }
  const folder = vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.fsPath;
  if (!folder) { vscode.window.showWarningMessage('AITestNova: that file is not in a workspace folder.'); return; }
  try {
    await execAsync('git rev-parse --is-inside-work-tree', { cwd: folder });
    await execAsync(`git add ${JSON.stringify(path.relative(folder, doc.uri.fsPath))}`, { cwd: folder });
    await execAsync(`git commit -m ${JSON.stringify(`AITestNova: add tests for ${path.basename(doc.uri.fsPath)}`)}`, { cwd: folder });
    vscode.window.showInformationMessage('AITestNova: test file committed locally. Push is NOT done automatically — push from your Git client when you are ready.');
  } catch (e) { vscode.window.showErrorMessage(`AITestNova: could not commit — ${e instanceof Error ? e.message.split('\n')[0] : String(e)} (is this a git repo, and is there anything to commit?)`); }
}

async function addCIWorkflow(): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!folder) { vscode.window.showWarningMessage('AITestNova: open a workspace folder first.'); return; }
  // The workflow and the baseline file belong at the repo root —
  // that is where CI checks out and runs.
  let root = folder;
  try { root = (await gitText(folder, ['rev-parse', '--show-toplevel'])).trim() || folder; } catch { /* not a git repo */ }
  const target = path.join(root, '.github', 'workflows', 'aitestnova.yml');
  if (fs.existsSync(target)) {
    const choice = await vscode.window.showWarningMessage('AITestNova: .github/workflows/aitestnova.yml already exists. Replace it with the current generated workflow (including the coverage gate)? Your edits to it will be lost.', 'Replace', 'Cancel');
    if (choice !== 'Replace') { return; }
  }
  const files = fs.readdirSync(root);
  const testCommand = vscode.workspace.getConfiguration('aitestnova').get<string>('testCommand') || undefined;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, generateCIWorkflow(detectStack(files), testCommand));
  // Coverage gate (0.4.6): write the saved baseline into the repo so
  // CI can compare against it. No baseline yet is fine — the gate
  // step warns until one is set and committed.
  const baseline = stateCache?.baselineCoverage;
  let baselineNote = 'No coverage baseline is saved yet, so the gate will warn instead of failing — set one in the Coverage tab and commit .aitestnova/coverage-baseline.json to turn it on.';
  if (baseline !== undefined) {
    try {
      const baselineTarget = path.join(root, COVERAGE_BASELINE_PATH);
      fs.mkdirSync(path.dirname(baselineTarget), { recursive: true });
      fs.writeFileSync(baselineTarget, coverageBaselineFile(baseline));
      baselineNote = `Coverage gate baseline ${baseline}% written to ${COVERAGE_BASELINE_PATH} — commit it with the workflow.`;
    } catch (e) {
      baselineNote = `Could not write the baseline file (${e instanceof Error ? e.message.split('\n')[0] : String(e)}) — the gate will warn until ${COVERAGE_BASELINE_PATH} exists in the repo.`;
    }
  }
  vscode.window.showInformationMessage(`AITestNova: CI workflow written to .github/workflows/aitestnova.yml — review it before committing. ${baselineNote}`);
}

async function createPRDescription(): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!folder) { vscode.window.showWarningMessage('AITestNova: open a workspace folder first.'); return; }
  const state = await currentState();
  const last = state.lastReplay ? `${state.lastReplay.pass}/${state.lastReplay.total} passed` : 'no replay yet';
  const cov = state.lastCoverage !== undefined ? `${state.lastCoverage}%` : 'not measured';
  const body = `# AITestNova test PR\n\n- Recorded API tests: ${state.recorded.length}\n- Suites: ${(state.suites ?? []).length}\n- Last replay: ${last}\n- Last coverage: ${cov} (baseline: ${state.baselineCoverage !== undefined ? `${state.baselineCoverage}%` : 'not set'})\n\nGenerated with AITestNova. Review the tests before merging — template tests are starting points, not proof.\n`;
  fs.writeFileSync(path.join(folder, 'aitestnova-pr.md'), body);
  vscode.window.showInformationMessage('AITestNova: PR description written to aitestnova-pr.md — paste it into your pull request.');
}

let stateCache: State | undefined;
async function currentState(): Promise<State> { return stateCache ?? { recorded: [], extraPrompt: '' }; }

class LensProvider implements vscode.CodeLensProvider {
  provideCodeLenses(doc: vscode.TextDocument): vscode.CodeLens[] {
    const lang = languageFromFile(doc.fileName);
    if (!['javascript', 'python', 'java', 'go'].includes(lang)) { return []; }
    return parseFunctions(doc.getText(), lang).map((f) => new vscode.CodeLens(new vscode.Range(f.line, 0, f.line, 0), { title: 'AITestNova: Generate test', command: 'aitestnova.generateFunction', tooltip: `Generate a unit test for ${f.name}` }));
  }
}

export function activate(context: vscode.ExtensionContext): void {
  extContext = context;
  const stored = context.globalState.get<State>('aitestnova.state');
  stateCache = stored && Array.isArray(stored.recorded) ? stored : { recorded: [], extraPrompt: '' };
  stateCache.suites = stateCache.suites ?? [];
  stateCache.replayHistory = stateCache.replayHistory ?? [];
  stateCache.coverageHistory = stateCache.coverageHistory ?? [];
  stateCache.stabilityHistory = stateCache.stabilityHistory ?? [];
  stateCache.testSnapshots = stateCache.testSnapshots ?? [];
  stateCache.flakyStats = stateCache.flakyStats ?? {};
  stateCache.quarantinedIds = stateCache.quarantinedIds ?? [];
  stateCache.mutationHistory = stateCache.mutationHistory ?? [];
  providerRef = new AITestNovaProvider(context, stateCache);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('aitestnova.main', providerRef),
    vscode.languages.registerCodeLensProvider([{ language: 'javascript' }, { language: 'typescript' }, { language: 'python' }, { language: 'java' }, { language: 'go' }, { language: 'c' }, { language: 'cpp' }, { language: 'csharp' }, { language: 'rust' }, { language: 'ruby' }, { language: 'php' }, { language: 'kotlin' }, { language: 'swift' }, { language: 'vue' }], new LensProvider()),
    vscode.commands.registerCommand('aitestnova.open', async () => { await vscode.commands.executeCommand('aitestnova.main.focus'); }),
    vscode.commands.registerCommand('aitestnova.generateFunction', generateForFunctionAtCursor),
    vscode.commands.registerCommand('aitestnova.generateFile', () => generateForFile()),
    vscode.commands.registerCommand('aitestnova.saveGeneratedTest', saveGeneratedToTestFile),
    vscode.commands.registerCommand('aitestnova.recordApi', async () => { await vscode.commands.executeCommand('aitestnova.main.focus'); vscode.window.showInformationMessage('AITestNova: use the Record & Replay tab — enter a URL and click Send & Record.'); }),
    vscode.commands.registerCommand('aitestnova.replayAll', async () => { await vscode.commands.executeCommand('aitestnova.main.focus'); }),
    vscode.commands.registerCommand('aitestnova.runStableCheck', async () => { await vscode.commands.executeCommand('aitestnova.main.focus'); }),
    vscode.commands.registerCommand('aitestnova.runUnitStability', runUnitStability),
    vscode.commands.registerCommand('aitestnova.checkStaleTests', async () => { await vscode.commands.executeCommand('aitestnova.main.focus'); await providerRef?.handle({ type: 'stale' }); }),
    vscode.commands.registerCommand('aitestnova.runMutationScore', async () => { await vscode.commands.executeCommand('aitestnova.main.focus'); await providerRef?.handle({ type: 'mutation' }); }),
    vscode.commands.registerCommand('aitestnova.quarantineFlakyTests', async () => { await vscode.commands.executeCommand('aitestnova.main.focus'); await providerRef?.handle({ type: 'quarantineFlaky' }); }),
    vscode.commands.registerCommand('aitestnova.explainFlakyTest', async () => { await vscode.commands.executeCommand('aitestnova.main.focus'); await providerRef?.handle({ type: 'explainFlaky' }); }),
    vscode.commands.registerCommand('aitestnova.showTrends', async () => { await vscode.commands.executeCommand('aitestnova.main.focus'); await providerRef?.handle({ type: 'trends' }); }),
    vscode.commands.registerCommand('aitestnova.generateFromSelection', generateFromSelection),
    vscode.commands.registerCommand('aitestnova.generateForUncoveredLines', generateForUncoveredLines),
    vscode.commands.registerCommand('aitestnova.generateForSurvivingMutants', generateForSurvivingMutants),
    vscode.commands.registerCommand('aitestnova.generatePlaywrightTests', () => generateE2ETests('playwright')),
    vscode.commands.registerCommand('aitestnova.generateCypressTests', () => generateE2ETests('cypress')),
    vscode.commands.registerCommand('aitestnova.fixFailingTest', fixFailingTest),
    vscode.commands.registerCommand('aitestnova.generateFromOpenApi', generateFromOpenApi),
    vscode.commands.registerCommand('aitestnova.generatePropertyTests', generatePropertyForFunctionAtCursor),
    vscode.commands.registerCommand('aitestnova.generateRegressionTest', generateRegressionTestFromBug),
    vscode.commands.registerCommand('aitestnova.generateSnapshotTest', generateSnapshotForFunctionAtCursor),
    vscode.commands.registerCommand('aitestnova.updateSnapshots', updateSnapshots),
    vscode.commands.registerCommand('aitestnova.runAffectedTests', runAffectedTests),
    vscode.commands.registerCommand('aitestnova.generateFromGitDiff', generateTestsFromGitDiff),
    vscode.commands.registerCommand('aitestnova.exportHtmlReport', async () => { await vscode.commands.executeCommand('aitestnova.main.focus'); await providerRef?.handle({ type: 'exportHtmlReport' }); }),
    vscode.commands.registerCommand('aitestnova.checkTestQuality', async () => { await vscode.commands.executeCommand('aitestnova.main.focus'); await providerRef?.handle({ type: 'testQuality' }); }),
    vscode.commands.registerCommand('aitestnova.generateBoundaryTests', generateBoundaryForFunctionAtCursor),
    vscode.commands.registerCommand('aitestnova.checkDeadTests', async () => { await vscode.commands.executeCommand('aitestnova.main.focus'); await providerRef?.handle({ type: 'deadTests' }); }),
    vscode.commands.registerCommand('aitestnova.checkSlowTests', async () => { await vscode.commands.executeCommand('aitestnova.main.focus'); await providerRef?.handle({ type: 'slowTests' }); }),
    vscode.commands.registerCommand('aitestnova.toggleWatchMode', toggleWatchMode),
    vscode.workspace.onDidSaveTextDocument(onWatchSave),
    vscode.commands.registerCommand('aitestnova.showPerFileCoverage', async () => { await vscode.commands.executeCommand('aitestnova.main.focus'); await providerRef?.handle({ type: 'perFileCoverage' }); }),
    vscode.commands.registerCommand('aitestnova.importTests', importTests),
    vscode.commands.registerCommand('aitestnova.exportTests', async () => { await vscode.commands.executeCommand('aitestnova.main.focus'); }),
    vscode.commands.registerCommand('aitestnova.commitTests', commitGeneratedTests),
    vscode.commands.registerCommand('aitestnova.createPRDescription', createPRDescription),
    vscode.commands.registerCommand('aitestnova.setAiApiKey', async () => {
      const key = await vscode.window.showInputBox({ prompt: 'AITestNova AI API key (OpenAI-compatible)', password: true, ignoreFocusOut: true });
      if (key) { await context.secrets.store('aitestnova.aiApiKey', key); vscode.window.showInformationMessage('AITestNova: API key saved to the OS keychain. It is never written to a file.'); }
    }),
    vscode.commands.registerCommand('aitestnova.clearAiApiKey', async () => { await context.secrets.delete('aitestnova.aiApiKey'); vscode.window.showInformationMessage('AITestNova: API key removed from the keychain.'); }),
    vscode.commands.registerCommand('aitestnova.setCoverageBaseline', async () => { await vscode.commands.executeCommand('aitestnova.main.focus'); }),
    vscode.commands.registerCommand('aitestnova.addCIWorkflow', addCIWorkflow),
  );
}
export function deactivate(): void {
  watchOn = false;
  if (watchTimer) { clearTimeout(watchTimer); watchTimer = undefined; }
}
