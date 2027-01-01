// Regression test from a bug (0.4.5). Pure functions, no vscode
// import, so they can be smoke-tested with plain Node.
//
// The flow: the user pastes an error or a stack trace, parseStackTrace
// pulls the error type, message and the frame where it happened out of
// a V8 (JS/TS), Python traceback, Java or Go stack trace, and
// generateRegressionTest writes a test that reproduces it — it calls
// the function with the input the error points at and asserts the
// function throws that same error. The test PASSES while the bug is
// present (it proves the bug is real and reproducible) and FAILS once
// the bug is fixed — the comment in the generated test says so, and
// tells the user to change the assertion to the correct behaviour
// after the fix. The AI path (buildRegressionPrompt) can propose the
// fixed-behaviour assertion instead; when neither can say what the
// input was, the generator writes a skeleton with a TODO and the
// recorded error, never a guessed input.

import { ParsedFunction, sampleArgForParam } from './testgen';

export interface StackFrame { file: string | null; line: number | null; fn: string | null; }

export interface StackTraceInfo {
  errorType: string | null;
  message: string | null;
  file: string | null;
  line: number | null;
  functionName: string | null;
  frames: StackFrame[];
  format: 'v8' | 'python' | 'java' | 'go' | 'plain';
}

// Pull the error and the frames out of a stack trace. Each format is
// tried on its own markers; a lone error line with no frames is a
// 'plain' error and still counts — the caller then has the error type
// and message even without a location. Returns null when the text has
// no recognisable error at all.
export function parseStackTrace(text: string): StackTraceInfo | null {
  const input = String(text || '');
  if (!input.trim()) { return null; }
  const lines = input.split(/\r?\n/);
  const info: StackTraceInfo = { errorType: null, message: null, file: null, line: null, functionName: null, frames: [], format: 'plain' };
  // The error line: the first line shaped like "TypeError: ..." —
  // not the first non-empty line. Node prints the source context
  // before the error (the file path, the source line, a caret line),
  // and a bare file path like "file:///app.js:2" would otherwise be
  // misread as an error of type "file". The type name is checked in
  // code (it must end in Error/Exception) because a regex that
  // splits the name from its suffix cannot match the bare word
  // "Error" itself.
  const errorLine = (): string | null => {
    for (const l of lines) {
      const t = l.trim();
      const m = /^([\w.]+)\s*:\s*(.*)$/.exec(t);
      if (m && /(?:Error|Exception)$/.test(m[1])) { return t; }
    }
    return null;
  };

  // Python: "Traceback (most recent call last):" then
  // '  File "app.py", line 10, in get_user' frames and a final
  // 'ValueError: bad id' line.
  if (/Traceback \(most recent call last\)/.test(input)) {
    info.format = 'python';
    const frameRe = /^\s*File "([^"]+)", line (\d+), in (\S+)/;
    for (const l of lines) {
      const m = frameRe.exec(l);
      if (m) { info.frames.push({ file: m[1], line: parseInt(m[2], 10), fn: m[3] }); }
    }
    const last = [...lines].reverse().find((l) => l.trim() && !/^\s*File /.test(l) && !/^\s*\^/.test(l) && !/^Traceback/.test(l) && !/^\s+\S.*=/.test(l));
    if (last) {
      const m = /^([A-Za-z_][\w.]*Error|[A-Za-z_][\w.]*Exception|[A-Za-z_][\w.]*):\s*(.*)$/.exec(last.trim());
      if (m) { info.errorType = m[1]; info.message = m[2] || null; }
      else { info.message = last.trim(); }
    }
  } else if (/^\s*at [\w$.<>\[\]]+\s*\(.+:\d+:\d+\)/m.test(input) || /^\s*at .+:\d+:\d+$/m.test(input)) {
    // V8 (JS/TS, node:test, Jest): first line is the error, then
    // '    at name (file.js:10:15)' frames.
    info.format = 'v8';
    const first = errorLine() ?? '';
    const em = /^([\w.]+)\s*:\s*(.*)$/.exec(first);
    if (em) { info.errorType = em[1]; info.message = em[2] || null; }
    else { info.message = first || null; }
    const frameRe = /^\s*at (?:(.+?) \((.*?):(\d+):\d+\)|(.*?):(\d+):\d+)\s*$/;
    for (const l of lines) {
      const m = frameRe.exec(l);
      if (m) {
        if (m[1] !== undefined) { info.frames.push({ file: m[2], line: parseInt(m[3], 10), fn: m[1].trim() }); }
        else { info.frames.push({ file: m[4], line: parseInt(m[5], 10), fn: null }); }
      }
    }
  } else if (/^[\w.]+(?:Exception|Error)\b/m.test(input) && /^\s*at [\w.$]+\([^)]+\.java:\d+\)/m.test(input)) {
    // Java: 'java.lang.NullPointerException' then
    // '	at com.example.Foo.bar(Foo.java:10)' frames.
    info.format = 'java';
    const first = lines.find((l) => l.trim()) ?? '';
    const em = /^([\w.]+(?:Exception|Error))(?::\s*(.*))?$/.exec(first.trim());
    if (em) { info.errorType = em[1]; info.message = em[2] || null; }
    const frameRe = /^\s*at ([\w.$]+)\(([^)]+)\.java:(\d+)\)/;
    for (const l of lines) {
      const m = frameRe.exec(l);
      if (m) { info.frames.push({ file: `${m[2]}.java`, line: parseInt(m[3], 10), fn: m[1] }); }
    }
  } else if (/^panic:/m.test(input)) {
    // Go: 'panic: ...' then 'main.fn()\n\t/file.go:10 +0x...' frames.
    info.format = 'go';
    const first = lines.find((l) => l.trim()) ?? '';
    const em = /^panic:\s*(.*)$/.exec(first.trim());
    info.errorType = 'panic';
    info.message = em ? em[1] : first.trim();
    const frameRe = /^\s+(.+?\.go):(\d+)/;
    for (const l of lines) {
      const m = frameRe.exec(l);
      if (m && !info.frames.some((f) => f.file === m[1] && f.line === parseInt(m[2], 10))) {
        info.frames.push({ file: m[1], line: parseInt(m[2], 10), fn: null });
      }
    }
  } else {
    // Plain error line: 'TypeError: ...' or 'Error: ...' with no frames.
    const first = errorLine();
    if (!first) { return null; }
    const em = /^([\w.]+)\s*:\s*(.*)$/.exec(first);
    if (!em) { return null; }
    info.errorType = em[1];
    info.message = em[2] || null;
  }

  // A trace with frames but no error line still carries a location;
  // only a text with nothing recognisable at all is null.
  if (!info.errorType && !info.message && !info.frames.length) { return null; }
  const top = info.frames[0];
  if (top) { info.file = top.file; info.line = top.line; info.functionName = top.fn; }
  return info;
}

// Work out the input the error points at, from the error message
// alone. Each rule names the input it derives, so the generated test
// can say where the value came from; when no rule matches, the
// caller writes a skeleton with a TODO instead of inventing one.
export function deriveRegressionInput(info: StackTraceInfo, fn: ParsedFunction, language: string): { args: string[]; reason: string } | null {
  const msg = `${info.errorType ?? ''} ${info.message ?? ''}`;
  const rawParams = fn.rawParams ?? fn.params;
  const sample = (i: number): string => sampleArgForParam(rawParams[i] ?? fn.params[i] ?? '', language);
  const undefinedFor = (lang: string): string => (lang === 'python' ? 'None' : lang === 'java' || lang === 'csharp' || lang === 'go' ? 'null' : 'undefined');
  if (!fn.params.length) { return null; }
  // "Cannot read properties of undefined", "NoneType has no
  // attribute", NullPointerException: the first argument was null.
  if (/Cannot read propert|undefined|NoneType|NullPointer|null/i.test(msg) && !/is not a function/i.test(msg)) {
    return { args: [undefinedFor(language), ...fn.params.slice(1).map((_, i) => sample(i + 1))], reason: `the error says a value was ${language === 'python' ? 'None' : 'null/undefined'}, so the first argument is ${undefinedFor(language)}` };
  }
  // "X is not a function": a callback/parameter that should have
  // been a function was something else.
  if (/is not a function/i.test(msg)) {
    return { args: ['"not-a-function"', ...fn.params.slice(1).map((_, i) => sample(i + 1))], reason: 'the error says a value was not a function, so the first argument is a plain string' };
  }
  // Division by zero: the divisor (last numeric-looking parameter)
  // was zero.
  if (/division by zero|ZeroDivision|divide by zero/i.test(msg)) {
    const args = fn.params.map((_, i) => sample(i));
    args[args.length - 1] = '0';
    return { args, reason: 'the error is a division by zero, so the last argument is 0' };
  }
  // Index out of range: an empty collection, or an index past the end.
  if (/index .* out of (range|bounds)|IndexError|ArrayIndexOutOfBounds|list index/i.test(msg)) {
    return { args: ['[]', ...fn.params.slice(1).map((_, i) => sample(i + 1))], reason: 'the error is an index out of range, so the first argument is an empty list' };
  }
  // KeyError / "key not found": a missing key in a mapping.
  if (/KeyError|key .* not found|NoSuchElement/i.test(msg)) {
    return { args: ['{}', ...fn.params.slice(1).map((_, i) => sample(i + 1))], reason: 'the error is a missing key, so the first argument is an empty object' };
  }
  // Type mismatch: pass the wrong kind for the first parameter —
  // a string where a number belongs, or the other way round.
  if (/unsupported operand|TypeError|type .* mismatch|ClassCast/i.test(msg)) {
    const first = rawParams[0] ?? '';
    const isNumber = /number|int|float|double|long/i.test(first);
    return { args: [isNumber ? '"not-a-number"' : '0', ...fn.params.slice(1).map((_, i) => sample(i + 1))], reason: `the error is a type mismatch, so the first argument is ${isNumber ? 'a string instead of a number' : 'a number instead of the expected type'}` };
  }
  return null;
}

// One reproduction test for the function at the cursor. The test
// asserts the function throws the recorded error — it passes while
// the bug is present and fails after the fix, and the comment says
// exactly that. When the input could not be derived, the test is a
// skeleton with a TODO and the recorded error in the comment.
export function generateRegressionTest(fn: ParsedFunction, info: StackTraceInfo, sourceFile: string, language: string, testFramework: 'jest' | 'vitest' | 'mocha' | 'node' | 'jasmine' = 'jest'): string {
  const base = (sourceFile.split('/').pop() ?? '').replace(/\.[^.]+$/, '');
  const derived = deriveRegressionInput(info, fn, language);
  const errLabel = info.errorType ?? 'Error';
  const errMsg = info.message ? ` — ${info.message}` : '';
  // The error message goes into a single-quoted test name, so quotes
  // in it must be escaped — a message like "reading 'name'" would
  // otherwise terminate the string and the file would not parse.
  const esc = (s: string): string => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const testName = esc(`reproduces ${errLabel}${info.message ? `: ${info.message}` : ''}`);
  const c = language === 'python' ? '#' : '//';
  const header = `${c} Generated by AITestNova — regression test for ${fn.name} in ${sourceFile}\n${c} Reproduces: ${errLabel}${errMsg}\n${c} This test PASSES while the bug is present (it proves the bug is real) and FAILS once you fix the bug.\n${c} After the fix, change the assertion below to the correct behaviour instead of the throw.\n${c} Review and edit before committing.\n`;
  const call = `${fn.name}(${derived ? derived.args.join(', ') : fn.params.map((_, i) => `/* TODO: the input that caused ${errLabel} */`).join(', ')})`;
  if (language === 'python') {
    const pyCall = `${fn.name}(${derived ? derived.args.join(', ') : fn.params.map(() => 'None').join(', ')})`;
    const errType = info.errorType && /^[A-Za-z_]\w*$/.test(info.errorType) ? info.errorType : 'Exception';
    const assertion = derived
      ? `    with pytest.raises(${errType}):\n        ${pyCall}`
      : `    # TODO: fill in the input that caused ${errLabel}${errMsg}\n    with pytest.raises(${errType}):\n        ${pyCall}`;
    return `${header}import pytest\nfrom ${base} import ${fn.name}\n\ndef test_${fn.name}_regression_${errLabel.replace(/[^A-Za-z0-9_]/g, '_').toLowerCase() || 'error'}():\n    # Regression: ${errLabel}${errMsg}${derived ? `\n    # Input derived from the error: ${derived.reason}.` : '\n    # The input that caused this error could not be worked out from the trace — fill it in above.'}\n${assertion}\n`;
  }
  const useAssert = testFramework === 'node';
  const importLine = useAssert
    ? `import { test, describe } from 'node:test';\nimport assert from 'node:assert/strict';\n`
    : testFramework === 'vitest'
      ? `import { describe, it, expect } from 'vitest';\n`
      : testFramework === 'mocha' || testFramework === 'jasmine'
        ? `import { describe, it, expect } from '@jest/globals';\n`
        : `import { describe, it, expect } from '@jest/globals';\n`;
  const throwAssert = useAssert
    ? `    assert.throws(() => ${call}, ${info.errorType && /^[A-Za-z_]\w*$/.test(info.errorType) ? info.errorType : 'Error'});`
    : `    expect(() => ${call}).toThrow(${info.errorType && /^[A-Za-z_]\w*$/.test(info.errorType) ? info.errorType : 'Error'});`;
  const todoLine = derived ? '' : `    // TODO: fill in the input that caused ${errLabel}${errMsg}\n`;
  const testKw = useAssert ? 'test' : 'it';
  return `${header}${importLine}import { ${fn.name} } from './${base}';\n\ndescribe('${fn.name} regression', () => {\n  ${testKw}('${testName}', () => {\n${derived ? `    // Input derived from the error: ${derived.reason}.` : ''}\n${todoLine}${throwAssert}\n  });\n});\n`;
}

// Prompt for the AI path: the model gets the error, the trace and
// the function, and is asked for a reproduction test plus — when it
// can tell — the assertion the fixed behaviour should have.
export function buildRegressionPrompt(fnCode: string, info: StackTraceInfo): string {
  return `Write one regression test that reproduces this bug. The test must fail on the current code and pass after the bug is fixed — assert the correct behaviour, not the buggy one. If the correct behaviour cannot be told from the error alone, assert that the function throws the recorded error and say so in a comment.\n\nError: ${info.errorType ?? 'Error'}${info.message ? `: ${info.message}` : ''}\n${info.file ? `At: ${info.file}${info.line ? `:${info.line}` : ''}` : ''}\n\nFunction under test:\n${fnCode}`;
}
