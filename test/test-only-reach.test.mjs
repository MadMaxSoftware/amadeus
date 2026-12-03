import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { checkTestOnlyReach, isTestFile, newPathsFromPatch, relatedClaims } from '../src/test-only-reach.ts';
import { testOnlyReachAudit } from '../plugins/amadeus/scripts/completion-report.mjs';

function project(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'amadeus-reach-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

test('test files are recognised by the common conventions of each language', () => {
  for (const path of ['tests/test_rules.py', 'pkg/rules_test.py', 'src/a.test.ts', 'src/a.spec.js', '__tests__/a.js', 'spec/a_spec.rb',
    'cmd/x_test.go', 'App.Tests/RulesTests.cs', 'src/RuleTest.java', 'test/unit/helper.mjs', 'conftest.py']) {
    assert.equal(isTestFile(path), true, path);
  }
  for (const path of ['src/rules.py', 'src/latest.ts', 'src/contest.js', 'cmd/main.go', 'App/Rules.cs', 'docs/testing.md']) {
    assert.equal(isTestFile(path), false, path);
  }
});

test('new files are read from the patch', () => {
  const patch = [
    'diff --git a/src/old.ts b/src/old.ts', 'index 1..2 100644', '--- a/src/old.ts', '+++ b/src/old.ts',
    'diff --git a/src/rules.py b/src/rules.py', 'new file mode 100644', 'index 0..1', '--- /dev/null', '+++ b/src/rules.py',
    'diff --git a/tests/test_rules.py b/tests/test_rules.py', 'new file mode 100644', '--- /dev/null', '+++ b/tests/test_rules.py',
  ].join('\n');
  assert.deepEqual(newPathsFromPatch(patch), ['src/rules.py', 'tests/test_rules.py']);
});

test('a new Python module imported only by its own test file is flagged', (t) => {
  const root = project(t, {
    'pkg/__init__.py': '', 'pkg/app.py': 'import os\nfrom pkg import util\n',
    'pkg/coverage_cases.py': 'def case_one():\n    return {"requirement": "text"}\n',
    'tests/test_coverage_cases.py': 'from pkg.coverage_cases import case_one\n',
  });
  const result = checkTestOnlyReach(root, ['pkg/coverage_cases.py', 'tests/test_coverage_cases.py']);
  assert.deepEqual(result.reachedOnlyByTests, [{ path: 'pkg/coverage_cases.py', importers: ['tests/test_coverage_cases.py'] }]);
  assert.deepEqual(result.notChecked, []);
});

test('a new module that real code imports is not flagged, in Python and in TypeScript', (t) => {
  const root = project(t, {
    'pkg/__init__.py': '', 'pkg/app.py': 'from .rules import check\n', 'pkg/rules.py': 'def check():\n    return True\n',
    'tests/test_rules.py': 'from pkg.rules import check\n',
    'src/limits.ts': 'export const x = 1;\n', 'src/main.ts': 'import { x } from "./limits.js";\n',
    'src/limits.test.ts': 'import { x } from "./limits.ts";\n',
    'src/only-tested.ts': 'export const y = 2;\n', 'test/only-tested.test.mjs': "import { y } from '../src/only-tested.ts';\n",
  });
  const result = checkTestOnlyReach(root, ['pkg/rules.py', 'src/limits.ts', 'src/only-tested.ts', 'tests/test_rules.py']);
  assert.deepEqual(result.reached.map((entry) => entry.path).sort(), ['pkg/rules.py', 'src/limits.ts']);
  assert.deepEqual(result.reached.find((entry) => entry.path === 'pkg/rules.py').importers, ['pkg/app.py', 'tests/test_rules.py']);
  assert.deepEqual(result.reachedOnlyByTests, [{ path: 'src/only-tested.ts', importers: ['test/only-tested.test.mjs'] }]);
});

test('a language the scan does not support is reported as not checked, never as passing', (t) => {
  const root = project(t, { 'App/Rules.cs': 'class Rules {}\n', 'App.Tests/RulesTests.cs': 'class RulesTests {}\n', 'docs/notes.md': '# notes\n' });
  const result = checkTestOnlyReach(root, ['App/Rules.cs', 'docs/notes.md']);
  assert.deepEqual(result.notChecked, [{ path: 'App/Rules.cs', reason: 'not checked: C# imports are not scanned' }]);
  assert.deepEqual(result.reached, []);
  assert.deepEqual(result.reachedOnlyByTests, []);
  const audit = testOnlyReachAudit([{ kind: 'test_only_reach', detail: JSON.stringify({ detail: JSON.stringify({ schemaVersion: 1, ...result, relatedClaims: [] }) }) }]);
  assert.equal(audit.status, 'not_exercised');
  assert.match(audit.summary, /not checked: App\/Rules\.cs/i);
});

test('the completion audit names code reached only by its tests and marks the related claims unverified', () => {
  const note = { schemaVersion: 1, reachedOnlyByTests: [{ path: 'pkg/coverage_cases.py', importers: ['tests/test_coverage_cases.py'] }],
    reached: [], notChecked: [], relatedClaims: relatedClaims({ summary: 'Each fixed case has a code path in coverage_cases.py. Docs updated.',
      evidence: ['tests/test_coverage_cases.py passes', 'README reviewed'] }, ['pkg/coverage_cases.py']) };
  assert.deepEqual(note.relatedClaims, ['Each fixed case has a code path in coverage_cases.py.', 'tests/test_coverage_cases.py passes']);
  const audit = testOnlyReachAudit([{ kind: 'test_only_reach', detail: JSON.stringify({ detail: JSON.stringify(note) }) }]);
  assert.equal(audit.status, 'partial');
  assert.match(audit.summary, /new code reached only by its own tests: pkg\/coverage_cases\.py/);
  assert.deepEqual(audit.evidence.unverifiedClaims, note.relatedClaims);
  assert.equal(testOnlyReachAudit([]), null);
});
