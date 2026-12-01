/**
 * What `npm publish` may upload and how `npm run verify:package` judges it (scripts/verify-package.mjs): only dist/,
 * README.md, LICENSE and package.json go out, the entry points exist, and the tarball stays small. Also pins the shape of
 * `npm test`: a glob over tests/*.test.mjs, so a new test file can never be left out of CI by forgetting to add it to a
 * hand-kept list, and how CI and `npm publish` run it: one file at a time, after the build.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALLOWED_PATHS, LIMITS, REQUIRED_PATHS, findPackProblems } from '../scripts/verify-package.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// What `npm pack --json` listed for 0.7.0: 23 files, 69,645 bytes packed, 247,050 bytes unpacked.
const FILES_0_7_0 = [
  ['LICENSE', 1066],
  ['README.md', 32846],
  ['dist/config.d.ts', 7490],
  ['dist/config.js', 12758],
  ['dist/index.d.ts', 1840],
  ['dist/index.js', 56440],
  ['dist/mcp-client.d.ts', 2778],
  ['dist/mcp-client.js', 11855],
  ['dist/model-retry.d.ts', 3253],
  ['dist/model-retry.js', 4421],
  ['dist/model-route.d.ts', 2588],
  ['dist/model-route.js', 3288],
  ['dist/sse-parser.d.ts', 4205],
  ['dist/sse-parser.js', 13007],
  ['dist/telemetry.d.ts', 7658],
  ['dist/telemetry.js', 45362],
  ['dist/trace-config.d.ts', 3994],
  ['dist/trace-config.js', 9757],
  ['dist/turn-stop.d.ts', 6021],
  ['dist/turn-stop.js', 10967],
  ['dist/types.d.ts', 2835],
  ['dist/types.js', 108],
  ['package.json', 2513]
].map(([file, size]) => ({ path: file, size }));
const PACK = { files: FILES_0_7_0, size: 69645, unpackedSize: 247050 };

test('the 0.7.0 package passes with room to spare', () => {
  assert.equal(PACK.files.length, 23);
  assert.deepEqual(findPackProblems(PACK), []);
  assert.ok(PACK.size < LIMITS.packedBytes / 2 && PACK.unpackedSize < LIMITS.unpackedBytes / 2);
});

for (const stray of ['src/index.ts', 'tests/x.test.mjs', 'dist/index.js.map', '.github/workflows/ci.yml', '.env']) {
  test(`a stray ${stray} is reported by name`, () => {
    const problems = findPackProblems({ ...PACK, files: [...PACK.files, { path: stray, size: 10 }] });
    assert.equal(problems.length, 1);
    assert.match(problems[0], /unexpected/);
    assert.ok(problems[0].includes(stray), problems[0]);
  });
}

for (const required of REQUIRED_PATHS) {
  test(`a package without ${required} is reported as missing`, () => {
    const problems = findPackProblems({ ...PACK, files: PACK.files.filter((file) => file.path !== required) });
    assert.equal(problems.length, 1);
    assert.match(problems[0], /missing/);
    assert.ok(problems[0].includes(required), problems[0]);
  });
}

test('the packed and the unpacked budgets are inclusive limits, each reported on its own', () => {
  assert.deepEqual(findPackProblems({ ...PACK, size: LIMITS.packedBytes, unpackedSize: LIMITS.unpackedBytes }), []);
  const packed = findPackProblems({ ...PACK, size: LIMITS.packedBytes + 1 });
  assert.equal(packed.length, 1);
  assert.match(packed[0], /packed/);
  const unpacked = findPackProblems({ ...PACK, unpackedSize: LIMITS.unpackedBytes + 1 });
  assert.equal(unpacked.length, 1);
  assert.match(unpacked[0], /unpacked/);
});

test('limits can be passed in', () => {
  assert.equal(findPackProblems(PACK, { packedBytes: 100, unpackedBytes: 100 }).length, 2);
});

test('compiled files in nested dist folders are accepted, source maps are not', () => {
  const nested = ['dist/lib/x.js', 'dist/lib/x.d.ts'].map((file) => ({ path: file, size: 10 }));
  assert.deepEqual(findPackProblems({ ...PACK, files: [...PACK.files, ...nested] }), []);
  assert.ok(ALLOWED_PATHS.every((pattern) => !pattern.test('dist/lib/x.js.map')));
});

test('npm test is a glob that reaches every tests/*.test.mjs, never a hand-kept list', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.test, 'node --test tests/*.test.mjs');
  const found = fs.readdirSync(path.join(ROOT, 'tests')).filter((name) => name.endsWith('.test.mjs'));
  assert.ok(found.length >= 16, `only ${found.length} test files found`);
});

// Several tests race a 300-400 ms deadline against a 50 ms timer in a process they spawn. Run side by side on a 4-vCPU
// runner they miss it now and then (one Node 26 leg did on 2026-12-01, and 5 of 12 runs of one file did under 3x CPU
// load), which would block a release at the gate. CI therefore runs the files one at a time.
test('CI runs the test files one at a time, through the same glob', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['test:ci'], 'node --test --test-concurrency=1 tests/*.test.mjs');
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8');
  assert.match(workflow, /^\s+run: npm run test:ci$/m, 'the test job must run npm run test:ci');
  assert.doesNotMatch(workflow, /^\s+run: npm test$/m, 'no CI job may run the files side by side');
});

// `npm publish` runs prepublishOnly, so the publish job runs the suite once more before anything is uploaded: side by
// side unless told otherwise, and against whatever dist/ holds, since the tests load the build.
test('npm publish builds first, then runs the test files one at a time', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.prepublishOnly, 'npm run typecheck && npm run lint && npm run build && npm run test:ci');
});
