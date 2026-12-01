/**
 * `CI gate` in .github/workflows/ci.yml is the one status check the ruleset on main requires, and publish waits for it.
 * It stands for "every CI job passed" only while it keeps that name, runs whatever happened before it, waits for every
 * other job and fails unless each of them succeeded. GitHub reports a skipped job as Success, even a required one, so a
 * change that breaks any of this lets a pull request merge with a failing job, and nothing says so.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** The check name that the ruleset "main protection" requires (Settings > Rules > Rulesets). */
const GATE_NAME = 'CI gate';

const { jobs } = parse(fs.readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8'));

const needsOf = (job) => [job.needs ?? []].flat();

function findGate() {
  const entry = Object.entries(jobs).find(([, job]) => job.name === GATE_NAME);
  assert.ok(entry, `no job in ci.yml is named "${GATE_NAME}", the check the ruleset on main requires`);
  const [id, job] = entry;
  return { id, job };
}

/** The ids of the jobs that wait for job `id`, directly or through another job. */
function jobsAfter(id) {
  const after = new Set();
  for (let grew = true; grew; ) {
    grew = false;
    for (const [jobId, job] of Object.entries(jobs)) {
      if (!after.has(jobId) && needsOf(job).some((need) => need === id || after.has(need))) {
        after.add(jobId);
        grew = true;
      }
    }
  }
  return after;
}

test(`a job is named "${GATE_NAME}", the check the ruleset on main requires`, () => {
  findGate();
});

test('the gate runs even when a job before it failed: skipped, it would report Success', () => {
  const { job } = findGate();
  assert.match(String(job.if ?? ''), /^\$\{\{\s*always\(\)\s*\}\}$|^always\(\)$/, 'the gate needs if: always()');
});

test('the gate waits for every job that does not wait for it', () => {
  const { id, job } = findGate();
  const after = jobsAfter(id);
  const unguarded = Object.keys(jobs).filter((other) => other !== id && !after.has(other) && !needsOf(job).includes(other));
  assert.deepEqual(unguarded, [], `${GATE_NAME} does not wait for ${unguarded.join(', ')}: a failure there would not block a merge`);
});

test('the gate passes only when every job it waits for succeeded', () => {
  const { job } = findGate();
  const steps = (job.steps ?? []).filter((step) => typeof step.run === 'string');
  const readsResults = (value) => /needs\.\*\.result/.test(String(value));
  const source = steps.flatMap((step) => Object.values(step.env ?? {})).find(readsResults);
  assert.ok(source, 'the gate must read needs.*.result');
  // join() separates with a comma unless the expression names a separator.
  const separator = /join\(\s*needs\.\*\.result\s*,\s*'([^']*)'\s*\)/.exec(String(source))?.[1] ?? ',';
  // GitHub runs a step that names no shell as `bash -e {0}`; the variable gets what the expression would give it.
  const passes = (results) =>
    steps.every((step) => {
      const env = { ...process.env };
      for (const [name, value] of Object.entries(step.env ?? {})) {
        env[name] = readsResults(value) ? results.join(separator) : String(value);
      }
      const run = spawnSync('bash', ['-e', '-c', step.run], { env, encoding: 'utf8' });
      if (run.error) {
        throw run.error;
      }
      return run.status === 0;
    });
  assert.equal(passes(['success', 'success', 'success']), true, 'every job succeeded, yet the gate failed');
  for (const result of ['failure', 'cancelled', 'skipped']) {
    assert.equal(passes(['success', result, 'success']), false, `a job that ended as ${result} let the gate pass`);
  }
});

test('publish waits for the gate, and runs only when the gate passed', () => {
  const { id } = findGate();
  const after = jobsAfter(id);
  const publishers = Object.entries(jobs).filter(([, job]) =>
    (job.steps ?? []).some((step) => /\bnpm publish\b/.test(String(step.run ?? '')))
  );
  assert.ok(publishers.length > 0, 'no job in ci.yml runs npm publish');
  for (const [jobId, job] of publishers) {
    assert.ok(after.has(jobId), `${jobId} runs npm publish without waiting for ${GATE_NAME}`);
    // An `if` with no status function gets success(): it runs only when every job it waits for succeeded. always(),
    // failure() or cancelled() in it would let the job run after a failed gate.
    assert.doesNotMatch(String(job.if ?? ''), /\b(?:always|failure|cancelled)\(\)/, `${jobId} would run after a failed gate`);
  }
});
