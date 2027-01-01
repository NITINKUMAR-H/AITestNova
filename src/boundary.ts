// Boundary value tests (0.4.7). Pure functions, no vscode import,
// so they can be smoke-tested with plain Node.
//
// inferBounds reads the function body for comparisons between a
// parameter and a numeric literal (age < 0, score > 100,
// percent >= 1 && percent <= 10) — those literals are the
// boundaries, and the tests probe edge-1, edge and edge+1, where
// off-by-one bugs live. A comparison inside a guard that throws
// (if (age < 0) throw ...) is evidence about which side is invalid,
// so values on the invalid side assert a throw. A plain branch
// comparison (if (age >= 18) return 'adult') is only evidence that
// behaviour changes at the edge, so those tests assert a defined
// result and say to check the expected value — AITestNova does not
// invent what the function should return. Name-based defaults
// (percent is 0–100, age/count/size start at 0) are added only when
// the body already bounds that parameter, and are labelled as
// assumed in the generated test. When no bound can be read from the
// body at all, generateBoundaryTests returns null and the caller
// says so instead of inventing numbers.

import { ParsedFunction, functionBody, sampleArgForParam } from './testgen';

export interface ParamBound {
  param: string;
  paramIndex: number;
  edge: number;
  // Which side of the edge the guard rejects, when the comparison
  // is a throwing guard. null for a plain branch comparison.
  invalidWhen: 'below' | 'belowOrEqual' | 'above' | 'aboveOrEqual' | null;
  source: 'guard' | 'branch' | 'name-default';
  evidence: string;
}

export interface BoundaryCase {
  param: string;
  paramIndex: number;
  value: number;
  expectation: 'throws' | 'defined';
  note: string;
}

const NAME_DEFAULTS: { pattern: RegExp; edges: { edge: number; invalidWhen: ParamBound['invalidWhen'] }[]; label: string }[] = [
  { pattern: /percent|percentage/i, edges: [{ edge: 0, invalidWhen: 'below' }, { edge: 100, invalidWhen: 'above' }], label: 'a percentage is normally 0–100' },
  { pattern: /^(age|count|quantity|size|length|index|limit|total|amount|price|score|year|day|month|hour|minute|second|weight|height|radius)$/i, edges: [{ edge: 0, invalidWhen: 'below' }], label: 'this value normally starts at 0' },
];

function isNumericParam(raw: string, name: string): boolean {
  if (/:\s*(number|int|float|double|long)\b/.test(raw) || /^\s*(int|long|double|float|number|uint|short|byte)\s+\w/.test(raw)) { return true; }
  if (/:\s*(string|boolean|bool)\b/.test(raw)) { return false; }
  return NAME_DEFAULTS.some((d) => d.pattern.test(name)) || /^(x|y|n|value|num|rate|ratio|temp|temperature|width|depth|level|rank|grade|marks|salary|balance|distance|speed|volume|area)$/i.test(name);
}

// Blank strings and comments so a comparison inside a message
// ("age < 0 is invalid") is not read as code.
function codeOnly(body: string): string {
  return body
    .replace(/\/\*[\s\S]*?\*\//g, (s) => s.replace(/[^\n]/g, ' '))
    .replace(/\/\/[^\n]*/g, '')
    .replace(/#[^\n]*/g, '')
    .replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`/g, "''");
}

const FLIP: Record<string, string> = { '<': '>', '<=': '>=', '>': '<', '>=': '<=' };

function invalidWhenFor(op: string): ParamBound['invalidWhen'] {
  // The guard condition itself describes the invalid values:
  // if (age < 0) throw → values below 0 are invalid.
  if (op === '<') { return 'below'; }
  if (op === '<=') { return 'belowOrEqual'; }
  if (op === '>') { return 'above'; }
  return 'aboveOrEqual';
}

export function inferBounds(fn: ParsedFunction, sourceText: string, language: string): ParamBound[] {
  const body = codeOnly(functionBody(sourceText, fn, language));
  const rawParams = fn.rawParams ?? fn.params;
  const bounds: ParamBound[] = [];
  fn.params.forEach((param, paramIndex) => {
    if (!param || !/^[A-Za-z_$][\w$]*$/.test(param)) { return; }
    const esc = param.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // param <op> number, and number <op> param (operator flipped).
    const patterns: { re: RegExp; flipped: boolean }[] = [
      { re: new RegExp(`\\b${esc}\\s*(<=|>=|<|>)\\s*(-?\\d+(?:\\.\\d+)?)`, 'g'), flipped: false },
      { re: new RegExp(`(-?\\d+(?:\\.\\d+)?)\\s*(<=|>=|<|>)\\s*${esc}\\b`, 'g'), flipped: true },
    ];
    for (const { re, flipped } of patterns) {
      let m: RegExpExecArray | null;
      while ((m = re.exec(body)) !== null) {
        const op = flipped ? FLIP[m[2]] : m[1];
        const edge = parseFloat(flipped ? m[1] : m[2]);
        if (!Number.isFinite(edge)) { continue; }
        // Guard evidence: a throw/raise shortly after the
        // comparison, inside the same if. The window covers
        // "if (age < 0) throw ..." and a braced block whose first
        // statement throws; a throw much later is not evidence
        // about this comparison.
        const after = body.slice(m.index, m.index + 200);
        const isGuard = /\b(throw|raise)\b/.test(after.split(/\belse\b/)[0]);
        const bound: ParamBound = {
          param, paramIndex, edge,
          invalidWhen: isGuard ? invalidWhenFor(op) : null,
          source: isGuard ? 'guard' : 'branch',
          evidence: `${param} ${op} ${edge}${isGuard ? ' (guard that throws)' : ''}`,
        };
        const dup = bounds.findIndex((b) => b.paramIndex === paramIndex && b.edge === edge);
        if (dup === -1) { bounds.push(bound); }
        else if (bound.source === 'guard' && bounds[dup].source !== 'guard') { bounds[dup] = bound; }
      }
    }
    // Name-based defaults only when the body already bounds this
    // parameter — the body is the evidence, the name just fills in
    // the other end of a range the code clearly cares about.
    const hasBodyBound = bounds.some((b) => b.paramIndex === paramIndex);
    if (hasBodyBound && isNumericParam(rawParams[paramIndex] ?? '', param)) {
      for (const d of NAME_DEFAULTS) {
        if (!d.pattern.test(param)) { continue; }
        for (const e of d.edges) {
          if (bounds.some((b) => b.paramIndex === paramIndex && b.edge === e.edge)) { continue; }
          bounds.push({ param, paramIndex, edge: e.edge, invalidWhen: null, source: 'name-default', evidence: `assumed: ${d.label}` });
        }
      }
    }
  });
  return bounds.slice(0, 8);
}

function stepFor(edge: number): number {
  return Number.isInteger(edge) ? 1 : 0.1;
}

function fmt(n: number): string {
  return String(Math.round(n * 1000) / 1000);
}

// The probe values for every bound: edge-step, edge, edge+step,
// deduplicated per parameter. A value is expected to throw only
// when a guard bound rejects it; every other value must produce a
// defined result.
export function boundaryCases(bounds: ParamBound[]): BoundaryCase[] {
  const cases: BoundaryCase[] = [];
  const seen = new Set<string>();
  for (const b of bounds) {
    const step = stepFor(b.edge);
    for (const value of [b.edge - step, b.edge, b.edge + step]) {
      const key = `${b.paramIndex}:${fmt(value)}`;
      const invalid = b.invalidWhen !== null && (
        (b.invalidWhen === 'below' && value < b.edge) ||
        (b.invalidWhen === 'belowOrEqual' && value <= b.edge) ||
        (b.invalidWhen === 'above' && value > b.edge) ||
        (b.invalidWhen === 'aboveOrEqual' && value >= b.edge));
      const existing = cases.find((c) => `${c.paramIndex}:${fmt(c.value)}` === key);
      if (existing) {
        if (invalid && existing.expectation !== 'throws') {
          existing.expectation = 'throws';
          existing.note = `${b.evidence} — outside the valid range`;
        }
        continue;
      }
      if (seen.has(key)) { continue; }
      seen.add(key);
      cases.push({
        param: b.param, paramIndex: b.paramIndex, value: Math.round(value * 1000) / 1000,
        expectation: invalid ? 'throws' : 'defined',
        note: invalid
          ? `${b.evidence} — outside the valid range`
          : value === b.edge
            ? `exactly on the boundary (${b.evidence})`
            : `just ${value < b.edge ? 'below' : 'above'} the boundary (${b.evidence})`,
      });
    }
  }
  return cases.sort((a, b2) => a.paramIndex - b2.paramIndex || a.value - b2.value);
}

// One boundary test file for the function at the cursor, or null
// when no bound can be read from the body (the caller says so
// honestly) or the language has no settled shape yet.
export function generateBoundaryTests(fn: ParsedFunction, sourceText: string, sourceFile: string, language: string, testFramework: 'jest' | 'vitest' | 'mocha' | 'node' | 'jasmine' = 'jest'): string | null {
  if (language !== 'javascript' && language !== 'python') { return null; }
  const bounds = inferBounds(fn, sourceText, language);
  if (!bounds.length) { return null; }
  const cases = boundaryCases(bounds);
  if (!cases.length) { return null; }
  const isAsync = /\basync\b/.test(sourceText.split('\n')[fn.line] ?? '');
  const base = (sourceFile.split('/').pop() ?? '').replace(/\.[^.]+$/, '');
  const rawParams = fn.rawParams ?? fn.params;
  const argsFor = (c: BoundaryCase): string => fn.params.map((_, i) => (i === c.paramIndex ? fmt(c.value) : sampleArgForParam(rawParams[i] ?? '', language))).join(', ');
  const boundLines = bounds.map((b) => `${b.param}: boundary at ${fmt(b.edge)} — ${b.evidence}`).join('\n');
  const c = language === 'python' ? '#' : '//';
  const header = `${c} Generated by AITestNova — boundary value tests for ${fn.name} in ${sourceFile}\n${c} Boundaries read from the function body:\n${boundLines.split('\n').map((l) => `${c}   ${l}`).join('\n')}\n${c} Values on the invalid side of a throwing guard assert a throw; every\n${c} other value asserts a defined result — tighten those to the exact\n${c} expected value once you have checked them.\n${c} Review and edit before committing.\n`;
  if (language === 'python') {
    const tests = cases.map((c) => {
      const name = `test_${fn.name}_${c.param}_${fmt(c.value).replace(/-/g, 'neg_').replace(/\./g, '_')}`;
      const call = isAsync ? `asyncio.run(${fn.name}(${argsFor(c)}))` : `${fn.name}(${argsFor(c)})`;
      const body = c.expectation === 'throws'
        ? `    with pytest.raises(Exception):\n        ${call}`
        : `    result = ${call}\n    assert result is not None  # TODO: assert the exact expected value`;
      return `def ${name}():\n    # ${c.note}\n${body}`;
    }).join('\n\n');
    return `${header}${isAsync ? 'import asyncio\n' : ''}import pytest\nfrom ${base} import ${fn.name}\n\n${tests}\n`;
  }
  const esc = (s: string): string => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const useAssert = testFramework === 'node';
  const importLine = useAssert
    ? `import { test, describe } from 'node:test';\nimport assert from 'node:assert/strict';\n`
    : testFramework === 'vitest'
      ? `import { describe, it, expect } from 'vitest';\n`
      : `import { describe, it, expect } from '@jest/globals';\n`;
  const testKw = useAssert ? 'test' : 'it';
  const tests = cases.map((c) => {
    const call = `${fn.name}(${argsFor(c)})`;
    const assertion = c.expectation === 'throws'
      ? (isAsync
        ? (useAssert ? `    await assert.rejects(${call});` : `    await expect(${call}).rejects.toThrow();`)
        : (useAssert ? `    assert.throws(() => ${call});` : `    expect(() => ${call}).toThrow();`))
      : (useAssert
        ? `    const result = ${isAsync ? 'await ' : ''}${call};\n    assert.notEqual(result, undefined); // TODO: assert the exact expected value`
        : `    const result = ${isAsync ? 'await ' : ''}${call};\n    expect(result).toBeDefined(); // TODO: assert the exact expected value`);
    return `  ${testKw}('${esc(`${c.param} = ${fmt(c.value)} (${c.note})`)}', ${isAsync ? 'async ' : ''}() => {\n${assertion}\n  });`;
  }).join('\n');
  return `${header}${importLine}import { ${fn.name} } from './${base}';\n\ndescribe('${fn.name} boundary values', () => {\n${tests}\n});\n`;
}
