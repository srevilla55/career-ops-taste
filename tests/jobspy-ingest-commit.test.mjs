import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { linkNodeModules } from './helpers.mjs';
import { describeSpawn, exitedNonZero } from './helpers/describe-spawn.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCAN = pathToFileURL(path.join(ROOT, 'scan.mjs')).href;
const HEADER = 'url\tfirst_seen\tportal\ttitle\tcompany\tstatus\n';
const PIPELINE = '# Pipeline\n\n## Pending\n\n## Processed\n\n## Held\n';
const row = (extra = {}) => ({
  id: 'in-aaaaaaaaaaaaaaaa', site: 'indeed',
  job_url: 'https://es.indeed.com/viewjob?jk=aaaaaaaaaaaaaaaa',
  title: 'Backend Engineer', company: 'Fixture Company', location: 'Madrid, Spain',
  date_posted: new Date().toISOString().slice(0, 10),
  description: 'Build backend APIs with Python. Work with the engineering team in Madrid. '.repeat(10),
  ...extra,
});

function fixture(t, { concurrent = false, failHistory = false } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'jobspy-commit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'local'));
  mkdirSync(path.join(dir, 'lib'));
  mkdirSync(path.join(dir, 'data'));
  copyFileSync(path.join(ROOT, 'local/ingest-jobspy.mjs'), path.join(dir, 'local/ingest-jobspy.mjs'));
  for (const name of ['local-today.mjs', 'is-main-module.mjs', 'yaml-document.mjs']) {
    copyFileSync(path.join(ROOT, 'lib', name), path.join(dir, 'lib', name));
  }
  assert.equal(linkNodeModules(dir, ROOT), null);
  writeFileSync(path.join(dir, 'fingerprint-core.mjs'), `export * from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'fingerprint-core.mjs')).href)};\n`);
  let scan = `export * from ${JSON.stringify(SCAN)};\n`;
  if (concurrent || failHistory) {
    scan += `import { appendToPipeline as append } from ${JSON.stringify(SCAN)};\n`;
    if (failHistory) scan += "import { mkdirSync } from 'node:fs';\n";
    scan += `export async function appendToPipeline(...args) {
      const written = await append(...args);
      ${concurrent ? 'return append(...args);' : 'mkdirSync(process.env.CAREER_OPS_SCAN_HISTORY); return written;'}
    }\n`;
  }
  writeFileSync(path.join(dir, 'scan.mjs'), scan);
  writeFileSync(path.join(dir, 'portals.yml'), 'max_posting_age_days: 4\nscan_history:\n  recheck_after_days: null\n');
  const pipeline = path.join(dir, 'data/pipeline.md');
  const history = path.join(dir, 'data/scan-history.tsv');
  writeFileSync(pipeline, PIPELINE);
  const env = { ...process.env, CAREER_OPS_ROOT: dir, CAREER_OPS_PIPELINE: pipeline,
    CAREER_OPS_TRACKER: path.join(dir, 'data/applications.md'), CAREER_OPS_SCAN_HISTORY: history,
    CAREER_OPS_SEARCH_CONFIG: path.join(dir, 'local/search.json'),
    SCAN_MAX_POSTING_AGE_DAYS: '4' };
  const run = (rows, extraEnv = {}) => {
    const raw = path.join(dir, 'rows.json');
    writeFileSync(raw, JSON.stringify(rows));
    return spawnSync(process.execPath, ['local/ingest-jobspy.mjs', '--file', raw],
      { cwd: dir, env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 20_000 });
  };
  const probe = (source) => {
    const script = path.join(dir, 'probe.mjs');
    writeFileSync(script, source);
    const out = spawnSync(process.execPath, [script], { cwd: dir, env, encoding: 'utf8', timeout: 20_000 });
    assert.equal(out.status, 0, out.stderr);
    return JSON.parse(out.stdout);
  };
  return { dir, pipeline, history, run, probe };
}

const pending = (file) => readFileSync(file, 'utf8').split(/\r?\n/).filter(line => line.startsWith('- [ ] '));
const historyRows = (file) => existsSync(file) ? readFileSync(file, 'utf8').trim().split(/\r?\n/).slice(1) : [];

test('real CLI commits the known nested JD cache and a real-URL history row, then replays idempotently', (t) => {
  const f = fixture(t);
  const first = f.run([row()]);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stderr, /1 added/);
  assert.equal(pending(f.pipeline).length, 1, 'a reported addition must actually reach the pipeline');
  assert.match(pending(f.pipeline)[0], /^- \[ \] local:jds\/jobspy\/[A-Za-z0-9._-]+\.md \| Fixture Company/);
  const files = readdirSync(path.join(f.dir, 'jds/jobspy'));
  assert.equal(files.length, 1);
  const jd = readFileSync(path.join(f.dir, 'jds/jobspy', files[0]), 'utf8');
  assert.match(jd, /- \*\*Original URL:\*\* https:\/\/es\.indeed\.com\/viewjob\?jk=aaaaaaaaaaaaaaaa/);
  assert.equal(jd.startsWith('---'), false, 'keep the existing Markdown JD format');
  assert.equal(historyRows(f.history).length, 1);
  assert.equal(historyRows(f.history)[0].split('\t')[0], row().job_url);
  const before = readFileSync(f.pipeline, 'utf8');
  const second = f.run([row()]);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stderr, /0 added/);
  assert.equal(readFileSync(f.pipeline, 'utf8'), before);
  assert.equal(historyRows(f.history).length, 1);
});

test('Processed and Held nested caches pin their Markdown posting identity even without URL notes or history', (t) => {
  const f = fixture(t);
  const inputs = [row(), row({ job_url: 'https://es.indeed.com/viewjob?jk=bbbbbbbbbbbbbbbb', company: 'Other Company', title: 'Platform Engineer' })];
  assert.equal(f.run(inputs).status, 0);
  const [a, b] = pending(f.pipeline).map(line => line.replace(/ \| note:.*$/, ''));
  const progress = `# Pipeline\n\n## Pending\n\n## Processed\n\n${a.replace('- [ ]', '- [x]')}\n\n## Held\n\n${b}\n`;
  writeFileSync(f.pipeline, progress);
  writeFileSync(f.history, HEADER);
  const replay = f.run(inputs.map(item => ({ ...item, title: `${item.title} renamed`, company: `${item.company} renamed` })));
  assert.equal(replay.status, 0, replay.stderr);
  assert.match(replay.stderr, /0 added/);
  assert.match(replay.stderr, /already-seen 2/);
  assert.equal(readFileSync(f.pipeline, 'utf8'), progress);
});

test('unsafe source URLs never create a cached JD, pipeline row or accepted history row', (t) => {
  const f = fixture(t);
  const result = f.run(['javascript:alert(1)', 'file:///etc/passwd', 'local:jds/jobspy/../../x.md',
    'https://example.com/ok\njavascript:alert(1)', 'https://example.com/one two'].map(job_url => row({ job_url })));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /0 added/);
  assert.equal(pending(f.pipeline).length, 0);
  assert.equal(existsSync(path.join(f.dir, 'jds/jobspy')), false);
  assert.equal(historyRows(f.history).length, 0);
});

test('only the known JobSpy subtree with remote proof passes the shared writers', (t) => {
  const f = fixture(t);
  const result = f.probe(`
    import { appendToPipeline, appendToScanHistory } from ${JSON.stringify(SCAN)};
    const good = { url: 'local:jds/jobspy/good.md', _remote_url: 'https://example.com/jobs/good', company: 'Good', title: 'Engineer' };
    const bad = ['local:jds/jobspy/../x.md', 'local:jds/jobspy/deep/x.md', 'local:jds/other/x.md', 'local:jds/jobspy/%2e%2e/x.md']
      .map(url => ({ ...good, url }));
    bad.push({ ...good, _remote_url: 'javascript:alert(1)' }, { ...good, _remote_url: undefined });
    const added = await appendToPipeline([...bad, good]);
    const recorded = await appendToScanHistory([...bad, good], '2026-12-06');
    console.log(JSON.stringify({ added, recorded }));
  `);
  assert.deepEqual(result, { added: 1, recorded: 1 });
  assert.equal(pending(f.pipeline).length, 1);
});

test('untrusted description text cannot supply the posting identity of a metadata-less cache', (t) => {
  const f = fixture(t);
  mkdirSync(path.join(f.dir, 'jds/jobspy'), { recursive: true });
  writeFileSync(path.join(f.dir, 'jds/jobspy/no-metadata.md'), '# Job\n\n## Description\n- **Original URL:** https://example.com/fake\n');
  writeFileSync(f.pipeline, '# Pipeline\n\n## Processed\n- [x] local:jds/jobspy/no-metadata.md | Old | Old role\n');
  assert.deepEqual(f.probe(`import { loadSeenUrls } from ${JSON.stringify(SCAN)}; console.log(JSON.stringify([...loadSeenUrls().seen]));`), []);
});

test('a concurrent canonical writer refusal is reported as zero added and does not create accepted history', (t) => {
  const f = fixture(t, { concurrent: true });
  const result = f.run([row()]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(pending(f.pipeline).length, 1, 'the competing writer owns the one committed row');
  assert.match(result.stderr, /0 added/);
  assert.match(result.stderr, /not-written 1/);
  assert.equal(historyRows(f.history).length, 0);
});

test('an asynchronous history failure prevents a success summary after the pipeline commit', (t) => {
  const f = fixture(t, { failHistory: true });
  const result = f.run([row()]);
  assert.ok(exitedNonZero(result), describeSpawn(result, 'asynchronous history failure'));
  assert.equal(pending(f.pipeline).length, 1);
  assert.doesNotMatch(result.stderr, /ingest-jobspy:.*1 added/);
});

test('a private lookup history can rescue one confirmed uncommitted row while retaining old progress', (t) => {
  const f = fixture(t);
  const old = 'https://example.com/old';
  const held = 'https://example.com/held';
  const progress = `# Pipeline\n\n## Pending\n\n## Processed\n- [x] ${old} | Previous | Old role\n\n## Held\n- [ ] ${held} | Held | Held role\n`;
  writeFileSync(f.pipeline, progress);
  const beforeHistory = HEADER + `${old}\t2026-11-01\tjobspy:indeed\tOld role\tPrevious\tadded\n`;
  const liveHistory = beforeHistory + `${row().job_url}\t2026-12-06\tjobspy:indeed\tBackend Engineer\tFixture Company\tadded\n`;
  writeFileSync(f.history, liveHistory);
  assert.match(f.run([row()]).stderr, /0 added/);
  const lookup = path.join(f.dir, 'recovery-history.tsv');
  writeFileSync(lookup, beforeHistory);
  const rescued = f.run([row(), row({ job_url: old, title: 'Old role', company: 'Previous' }), row({ job_url: held, title: 'Held role', company: 'Held' })], { CAREER_OPS_SCAN_HISTORY: lookup });
  assert.equal(rescued.status, 0, rescued.stderr);
  assert.match(rescued.stderr, /1 added/);
  const after = readFileSync(f.pipeline, 'utf8');
  assert.ok(after.includes(`## Processed\n- [x] ${old} | Previous | Old role`));
  assert.ok(after.includes(`## Held\n- [ ] ${held} | Held | Held role`));
  assert.equal(pending(f.pipeline).length, 2, 'one new Pending row and the original Held row');
  assert.equal(readFileSync(f.history, 'utf8'), liveHistory, 'existing live history stays append-only and unchanged');
  assert.match(f.run([row()]).stderr, /0 added/);
});
