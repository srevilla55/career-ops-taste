import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { buildEvaluationPrompt, isEvaluationJd, saveBatchEvaluation, saveBatchSkip } from '../local/orchestration/batch-evaluation.mjs';

const source = fileURLToPath(new URL('../', import.meta.url));
const url = 'https://example.test/jobs/42';
const jd = Array.from({ length: 8 }, (_, i) =>
  `Requirement ${i}: deliver a tested TypeScript backend service in a team with a documented on-call rotation.`
).join('\n');
const report = {
  status: 'completed', id: '7', report_num: '001', company: 'Acme', role: 'Engineer', score: 4.1,
  notes: 'Backend services and testing.',
  markdown: [
    '# Evaluation: Acme — Engineer', '**Date:** 2026-12-14', `**URL:** ${url}`, '**Score:** 4.1/5', '**Decision:** Research first',
    '## Machine Summary\n\n```yaml\ncompany: Acme\nrole: Engineer\nscore: 4.1\nlegitimacy_tier: Proceed with Caution\nfinal_decision: Research first\n```',
    ...['A) Role', 'B) Match', 'C) Level', 'D) Pay', 'E) Personalization', 'F) Interview',
      'G) Legitimacy', 'Risk Summary'].map(section =>
      `## ${section}\n\nA specific observation from the exact job posting.`)
  ].join('\n\n')
};

function fixture(run) {
  const root = mkdtempSync(join(tmpdir(), 'batch-evaluation-'));
  try {
    for (const dir of ['config', 'data', 'modes', 'jds', 'reports', 'batch/tracker-additions']) {
      mkdirSync(join(root, dir), { recursive: true });
    }
    return run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('evaluation prompt includes approved facts and gates, with optional material excluded', () => fixture(root => {
  writeFileSync(join(root, 'cv.md'), 'Master candidate CV.');
  writeFileSync(join(root, 'article-digest.md'), '## Built a service\n\nDetailed proof.');
  writeFileSync(join(root, 'modes/_custom.md'), [
    'Keep the evidence gate.', '<!-- package-only:start -->', 'CV render directions.',
    '<!-- package-only:end -->', 'Keep this rule too.',
  ].join('\n'));
  const text = buildEvaluationPrompt(source, root, join(root, 'config/profile.yml'));
  assert.ok(Buffer.byteLength(text) <= 90_000);
  assert.match(text, /Master candidate CV/);
  assert.match(text, /Built a service/);
  assert.match(text, /Keep the evidence gate/);
  assert.match(text, /Keep this rule too/);
  assert.doesNotMatch(text, /CV render directions|Detailed proof\.|generate-pdf\.mjs/);
  assert.match(text, /requirement_importance:/);
  assert.match(text, /risk_summary:/);
}));

test('runner writes the report with the exact JD and a row under the batch ID', () => fixture(root => {
  const jdFile = join(root, 'jd.md');
  writeFileSync(jdFile, jd);
  saveBatchEvaluation(root, '001', '7', url, '2026-12-14', jdFile, 'posted: 2026-12-13', report);
  const text = readFileSync(join(root, 'reports/001-acme-2026-12-14.md'), 'utf8');
  assert.ok(text.endsWith(`${jd}\n`));
  assert.match(text, /final_decision: "Apply"/);
  assert.match(text, /## Extracted Keywords/);
  assert.match(text, /## Keyword Coverage/);
  assert.match(text, /typescript/i);
  const addition = readFileSync(join(root, 'batch/tracker-additions/7.tsv'), 'utf8');
  assert.match(addition, /posted: 2026-12-13/);
  assert.match(addition, /4\.1\/5/);
  assert.throws(() => saveBatchEvaluation(root, '001', '7', url, '2026-12-14', jdFile, '', report));
  assert.equal(readFileSync(join(root, 'reports/001-acme-2026-12-14.md'), 'utf8'), text);
}));

test('invalid report content or an unreadable JD writes neither artifact', () => fixture(root => {
  const jdFile = join(root, 'jd.md');
  for (const [description, result] of [
    ['_No description captured_', report],
    [jd, { ...report, score: 5 }],
    [jd, { ...report, id: '8' }],
    [jd, { ...report, markdown: report.markdown.replace('## F) Interview', '## Other') }],
  ]) {
    writeFileSync(jdFile, description);
    assert.throws(() => saveBatchEvaluation(root, '001', '7', url, '2026-12-14', jdFile, '', result));
  }
  assert.throws(() => readFileSync(join(root, 'reports/001-acme-2026-12-14.md')));
  assert.throws(() => readFileSync(join(root, 'batch/tracker-additions/7.tsv')));
}));

test('a cached shell cannot be scored and a skip needs a verbatim rule hit', () => fixture(root => {
  assert.equal(isEvaluationJd(`**Source completeness:** partial\n\n${jd}`), false);
  assert.equal(isEvaluationJd(`## Description\nJoin LinkedIn\n${'Menu and login fields '.repeat(30)}`), false);
  const path = join(root, 'jd.md');
  writeFileSync(path, jd);
  const result = { ...report, status: 'skipped', reason: 'dealbreaker', url,
    rule: 'No on-call', jd_line: jd.split('\n')[0] };
  assert.throws(() => saveBatchSkip(root, '001', '7', url, '2026-12-14', path,
    { ...result, jd_line: 'An invented JD line' }));
  saveBatchSkip(root, '001', '7', url, '2026-12-14', path, result);
  assert.match(readFileSync(join(root, 'batch/tracker-additions/7.tsv'), 'utf8'), /\tSKIP\tN\/A\t/);
  assert.throws(() => readFileSync(join(root, 'reports/001-acme-2026-12-14.md')));
}));

for (const [launcher, cli] of [['codex-runner.sh', 'codex'], ['batch-runner.sh', 'claude']]) {
  test(`${launcher} feeds one JD over stdin and persists a response from a stub worker`, () => fixture(root => {
    const batch = join(root, 'batch');
    const bin = join(root, 'bin');
    mkdirSync(bin);
    mkdirSync(join(root, 'local/orchestration'), { recursive: true });
    for (const path of ['batch/' + launcher, 'batch/batch-prompt.md',
      'local/orchestration/batch-evaluation.mjs', 'local/orchestration/evaluation-only.md',
      'validate-batch-artifacts.mjs']) {
      symlinkSync(join(source, path), join(root, path));
    }
    const posting = 'jds/exact.md';
    writeFileSync(join(root, posting), jd);
    writeFileSync(join(root, 'data/jd-index.tsv'), `${url}\t${posting}\n`);
    writeFileSync(join(batch, 'batch-input.tsv'), `id\turl\tsource\tnotes\n7\t${url}\tfixture\t-\n`);
    writeFileSync(join(root, 'reserve-report-num.mjs'), "if (!process.argv.includes('--release')) console.log('001');");
    for (const script of ['reconcile-pipeline', 'verify-pipeline']) {
      writeFileSync(join(root, script + '.mjs'), '');
    }
    writeFileSync(join(root, 'merge-tracker.mjs'), [
      "import fs from 'node:fs';",
      "const add = 'batch/tracker-additions/7.tsv';",
      "if (fs.existsSync(add)) {",
      "  const [header, row] = fs.readFileSync(add, 'utf8').trimEnd().split('\\n').map(l => l.split('\\t'));",
      "  const table = [header, header.map(() => '---'), row].map(cells => '| ' + cells.join(' | ') + ' |');",
      "  fs.writeFileSync('data/applications.md', '# Applications Tracker\\n\\n' + table.join('\\n') + '\\n');",
      "}",
    ].join('\n'));
    writeFileSync(join(bin, cli), [
      '#!/usr/bin/env bash',
      'set -eu',
      'result=/dev/stdout',
      'for arg in "$@"; do',
      '  if [[ "${previous:-}" == --output-last-message ]]; then result="$arg"; fi',
      '  previous="$arg"',
      'done',
      'cat > "$FIXTURE_ROOT/worker-input.txt"',
      "printf '%s\\n' '```json' \"$FIXTURE_REPORT\" '```' > \"$result\"",
    ].join('\n'), { mode: 0o700 });
    const date = execFileSync('bash', ['-c', 'date +%Y-%m-%d'], { encoding: 'utf8' }).trim();
    const result = { ...report, markdown: report.markdown.replace('2026-12-14', date) };
    execFileSync('bash', [join(batch, launcher), '--skip-pdf', '--model', 'fixture', '--limit', '1'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, PATH: bin + delimiter + process.env.PATH, FIXTURE_ROOT: root, FIXTURE_REPORT: JSON.stringify(result) },
    });
    assert.match(readFileSync(join(batch, 'batch-state.tsv'), 'utf8'), /\tcompleted\t/);
    const prompt = readFileSync(join(root, 'worker-input.txt'), 'utf8');
    assert.match(prompt, /documented on-call rotation/);
    assert.doesNotMatch(prompt, /generate-pdf\.mjs/);
    assert.ok(readFileSync(join(root, `reports/001-acme-${date}.md`), 'utf8').endsWith(`${jd}\n`));
  }));
}
