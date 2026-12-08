// Regression coverage for root scaffold negations matching user data at deeper
// paths (and for updater-managed installs that retain their old patterns).
import { execFileSync, spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { fail, pass, ROOT } from './helpers.mjs';
import { reconcileGitignore } from '../update-system.mjs';

const userDirectories = ['jds', 'output', 'documents', 'interview-prep'];
const canonicalIgnore = readFileSync(join(ROOT, '.gitignore'), 'utf8');
const legacyIgnore = canonicalIgnore.replace(
  /^!\/(data|output|jds|interview-prep|documents)\/$/gm,
  '!$1/',
);

function checkIgnored(root, file) {
  const result = spawnSync('git', ['-C', root, 'check-ignore', '--quiet', file], { encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(`git check-ignore failed for ${file}: ${result.stderr || result.status}`);
  }
  return result.status === 0;
}

function verifyIgnoreRules(label, contents) {
  const root = mkdtempSync(join(tmpdir(), 'career-ops-gitignore-'));
  try {
    writeFileSync(join(root, '.gitignore'), contents);
    execFileSync('git', ['init', '--quiet', root]);

    for (const name of userDirectories) {
      const userFile = `data/${name}/private.md`;
      const userFilePath = join(root, userFile);
      mkdirSync(join(root, 'data', name), { recursive: true });
      writeFileSync(userFilePath, 'synthetic user data');
      if (checkIgnored(root, userFile)) pass(`${label}: ${userFile} stays ignored`);
      else fail(`${label}: ${userFile} is visible to git`);

      const scaffold = `${name}/.gitkeep`;
      const scaffoldPath = join(root, scaffold);
      mkdirSync(join(root, name), { recursive: true });
      writeFileSync(scaffoldPath, '');
      if (!checkIgnored(root, scaffold)) pass(`${label}: ${scaffold} remains available to track`);
      else fail(`${label}: ${scaffold} is ignored`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

try {
  verifyIgnoreRules('fresh checkout', canonicalIgnore);
  verifyIgnoreRules('legacy updater install', legacyIgnore);

  // An older update may have appended scaffold negations after the privacy guards.
  const legacyUpdated = `${legacyIgnore}\n${userDirectories.map((name) => `!${name}/`).join('\n')}\n`;
  const updated = reconcileGitignore(legacyUpdated, canonicalIgnore);
  if (updated.text.startsWith(legacyUpdated)) pass('updating preserves the legacy file byte for byte');
  else fail('updating changed existing legacy rules');
  verifyIgnoreRules('reconciled legacy install', updated.text);

  const nextCanonical = `new-runtime-cache/\n${canonicalIgnore}`;
  const updatedAgain = reconcileGitignore(updated.text, nextCanonical);
  if (updatedAgain.text.startsWith(updated.text)) pass('another update preserves all existing rules');
  else fail('another update changed existing rules');
  verifyIgnoreRules('repeated update', updatedAgain.text);

  const noOp = reconcileGitignore(updatedAgain.text, nextCanonical);
  if (noOp.text === updatedAgain.text && noOp.added.length === 0) pass('repeating the same update is byte-identical');
  else fail('repeating the same update rewrote the ignore file');
} catch (error) {
  fail(`nested user-data ignore checks crashed: ${error.stack || error.message}`);
}
