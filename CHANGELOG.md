# Changelog — AITestNova

## 0.4.6

- **Generate tests from git diff:** new command “AITestNova: Generate Tests from Git Diff (Changed Functions Only)” (plus a Unit Tests tab button). It compares the current branch with the merge-base of the default branch — committed branch changes, staged and unstaged edits, and untracked files — parses the unified diff, maps changed lines to the innermost function containing each one, and generates tests only for those changed functions, one review document per changed file. AI generation uses a diff-scoped prompt (changed functions + changed line numbers) through the existing multi-model path; the template generator is the fallback. Changed files with no changed function (imports/config only), test files, deleted/binary files and unsupported types are named in the output channel instead of being silently skipped. Caps: 50 changed files / 30 functions per run, with the remainder reported.
- **Coverage gate in CI:** the generated GitHub Actions workflow now includes an “AITestNova coverage gate” step that fails the check when coverage drops below the saved baseline. Setting a baseline in the Coverage tab also writes `.aitestnova/coverage-baseline.json` at the git root (commit it); creating the workflow with a baseline already known writes it too. The gate reads Jest coverage-summary, Istanbul coverage-final, coverage.py JSON, Cobertura/JaCoCo XML and Go coverprofile output. No baseline file or no readable coverage output produces a loud warning that the gate did not run — never an invented number or a silent pass. Regenerating an existing workflow now asks before replacing it, and the workflow/baseline are written at the git root.
- **Shareable HTML test report export:** new command “AITestNova: Export HTML Test Report” (plus a Dashboard tab button) saves one self-contained HTML file — inline CSS, no scripts, no external resources — with replay history and pass rate, coverage reads against the baseline, unit-stability runs, flaky and quarantined tests, mutation scores, suites and the recorded API test list (name, method, URL, expected status). Recorded headers and response bodies are never included, and all recorded text is HTML-escaped, so the file is safe to share for a submission or demo.
- **Changelog:** entries for 0.4.2–0.4.6 added; the published changelog previously stopped at 0.4.1.
- Tests: `test-046.js` (54 checks, run with `npm test`) covers unified-diff parsing (renames, deletions, binary, pure-deletion anchors), changed-function selection (nested/innermost, Python spans, outside-function lines), the coverage-gate script end to end (pass, fail, Go/Cobertura formats, missing baseline/coverage warnings), workflow generation for every stack, and HTML report escaping/self-containment/empty states.

## 0.4.5

- **Regression test from a bug:** “AITestNova: Generate Regression Test from a Bug” takes an error or stack trace (selected text, or pasted when asked) and writes a test that reproduces it — V8, Python traceback, Java and Go formats, with the input derived from the error itself (undefined for a null read, 0 for a division by zero, an empty list for an index error). The test passes while the bug is present and fails after the fix; the comment in the test says to flip the assertion after fixing. When the input cannot be worked out from the trace, the test is a skeleton with a TODO, never a guessed input. AI first (configured provider/models, best wins), template fallback.
- **Test quality check:** Health tab button and Command Palette command read the open test file and name the weak tests — empty, no assertion, asserting a constant against itself, only logging, duplicates, slow waits — with a score out of 100 and a grade. Nothing is changed or deleted.
- **Snapshot tests:** “AITestNova: Generate Snapshot Test” saves the function's result as a golden file on the first run and fails when output drifts. Jest/Vitest use `toMatchSnapshot()`; node:test, Mocha and Python compare against `__snapshots__/<test>.<fn>.snap.json`, updated with `UPDATE_SNAPSHOTS=1` (plus an “Update snapshots” command). Functions with side effects or no return value get no snapshot test, with the reason stated.
- **Run only the tests your change affects:** “AITestNova: Run Only Affected Tests” reads `git status`, maps each changed source file to its test file (naming convention first, then import scanning), and runs only those tests in the form the runner accepts. Changed files with no test are named; a runner that takes no file arguments runs the full suite and says so.

## 0.4.4

- **Fix a failing test:** “AITestNova: Fix a Failing Test” runs the test command once, parses the first failure (Jest, Vitest, node:test, pytest), and offers a fix — AI first, then the template. The template only rewrites a stale expectation (with a warning to check the actual value is right); a failure that looks like a source bug is reported, not papered over, and a missing module is named. The fixed test opens for review, never written over the test file by itself.
- **Generate API tests from an OpenAPI spec:** reads an OpenAPI 3 JSON or block-style YAML spec and writes one fetch test per operation — schema-based path/query samples, request bodies from the schema, expected status from the 2xx response, plus a missing-required-parameter test where applicable. Base URL from the spec's servers list.
- **Coverage per file for Python, Java and C#:** the Health tab coverage view also reads `coverage/coverage.json` (coverage.py), JaCoCo XML and Cobertura/coverlet XML, per-file % with uncovered lines, worst first; “Generate tests for uncovered lines” targets those files too.
- **Property-based tests:** fast-check (JS/TS) or Hypothesis (Python) tests for the function at the cursor, with properties inferred from the function's name and shape. Functions touching network, database, files, clock or env get no property test, with the reason stated.

## 0.4.3

- **Explain why a test is flaky, in plain words:** Health tab button and Command Palette command name the cause — server unreachable, timeout, intermittent server error, changing response value, first-run-only, or order-dependent — with the recorded evidence and what to do about it.
- **Failure detail recorded:** every replay keeps the last 5 failures per test (error text, duration, expected vs actual status, first body difference). Failures recorded before 0.4.3 honestly report that there is not enough detail to tell yet.
- **First body difference:** a body mismatch now names the first difference instead of just saying the body did not match.

## 0.4.2

- **Svelte, the 14th language:** `.svelte` files get a Vitest + @testing-library/svelte render test parsed from the `<script>` block.
- **Fastify routes:** Fastify files get `app.inject` tests instead of supertest ones.
- **Playwright + Cypress E2E:** two commands generate a smoke spec from the routes in the open file, one test per route asserting no 5xx; no routes still yields one spec against `http://localhost:3000` with a TODO.
- **Smarter sample values:** email/URL/password/phone/date parameters and typed parameters get type-appropriate samples.
- **Bug fixes:** async arrow callbacks are no longer parsed as a function called `async`; CommonJS test files no longer mix `require()` with `import`.

## 0.4.1

- **Targeted test generation:** two new commands. “AITestNova: Generate Tests for Uncovered Lines” reads the open file's uncovered lines from `coverage/coverage-final.json` (JS/TS) or `coverage/coverage.out` (Go) and generates tests that execute exactly those lines, with the surrounding code in the prompt. “AITestNova: Generate Tests to Kill Surviving Mutants” generates, for each mutant the last mutation run recorded as survived, a test that passes on the original code and fails on the mutant. Both use the configured provider/models (up to 3 models, best-scoring output wins) and the existing test-writing path, with the template generator as fallback. No coverage data, a fully covered file, or no survived mutants is reported as a plain message, not an error. Survived mutants are now stored per file after each mutation run.
- Tests: `test-041.js` (35 checks) covers uncovered-lines and mutant prompt construction, Go/Istanbul uncovered-line parsing, graceful empty states, template fallback targeting, and the existing write path.

## 0.4.0

- **JS/TS coverage per file (Health tab):** reads `coverage/coverage-final.json` and shows every file's coverage %, worst file first, with its uncovered lines and an overall %.
- **CI workflow generation, extended:** the generated workflow now uploads coverage as an artifact, can be run by hand (`workflow_dispatch`), and respects `aitestnova.testCommand` when set.
