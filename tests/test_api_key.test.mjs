/**
 * A missing, malformed or refused API key: a JSON-RPC client gets -32000 ("authentication required") and a message that
 * says to fix the key, and nothing the adapter writes holds any part of it.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { apiKeyProblem, quotesApiKey } from '../dist/config.js';
import { runAdapter, sse, text } from './helpers/acp.mjs';

const HEAD = 'sk-4fJ8qLm2ZxQe';
const TAIL = 'Vb7RtKp9Wd3NhY';
const KEY = `${HEAD}${TAIL}`;

const MALFORMED = [
  ['a space', `${HEAD} ${TAIL}`],
  ['a tab', `${HEAD}\t${TAIL}`],
  ['a line break', `${HEAD}\n${TAIL}`],
  ['a carriage return', `${HEAD}\r${TAIL}`],
  ['a control character', `${HEAD}\x7f${TAIL}`],
  ['an accented letter', `${HEAD}é${TAIL}`],
  ['a character outside Latin-1', `${HEAD}\u2028${TAIL}`]
];

/** No four characters of the key in a row are in anything the adapter wrote to the client, its log or a span. */
function assertKeyHidden(run) {
  const written = `${run.stdout}\n${run.stderr}\n${JSON.stringify(run.spans)}`;
  for (const half of [HEAD, TAIL]) {
    for (let at = 0; at + 4 <= half.length; at++) {
      assert.ok(!written.includes(half.slice(at, at + 4)), `part of the key was written: ${half.slice(at, at + 4)}`);
    }
  }
}

/** A mock API that answers every call with `status` and an error saying `message`. */
const refuse = (status, message) => (res) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: { message, type: 'authentication_error' } }));
};

const answer = (res) => sse(res, text('hi'));

test('apiKeyProblem: a key is one run of visible ASCII', () => {
  for (const key of [KEY, 'sk-a_b.c-d+e/f=g', 'x']) {
    assert.equal(apiKeyProblem(key), null);
  }
  assert.match(apiKeyProblem(''), /DEEPSEEK_API_KEY is missing or empty/);
  for (const [what, key] of [...MALFORMED, ['a NUL', `${HEAD}\0${TAIL}`]]) {
    const problem = apiKeyProblem(key);
    assert.match(problem, /DEEPSEEK_API_KEY is malformed/, what);
    assert.ok(!problem.includes(HEAD) && !problem.includes(TAIL), what);
  }
});

test('quotesApiKey: any four characters of the key in a row', () => {
  assert.equal(quotesApiKey(`Your api key: ****${KEY.slice(-4)} is invalid`, KEY), true);
  assert.equal(quotesApiKey(`Received key ${KEY.slice(0, 6)}...`, KEY), true);
  assert.equal(quotesApiKey('Authentication Fails (governor)', KEY), false);
  assert.equal(quotesApiKey('bad key ab', 'ab'), true);
  assert.equal(quotesApiKey('anything', ''), false);
});

for (const [what, key] of MALFORMED) {
  test(`a key with ${what} inside is never sent: -32000, and no part of it is written`, async () => {
    const run = await runAdapter({ env: { DEEPSEEK_API_KEY: key }, protocolVersion: 1, trace: true, reply: answer });

    const [failed] = run.responses;
    assert.equal(failed.error.code, -32000);
    assert.match(failed.error.message, /^DEEPSEEK_API_KEY is malformed/);
    assert.equal(run.requests.length, 0);
    assert.match(run.stderr, /\[deepseek-acp:WARN\] DEEPSEEK_API_KEY is malformed/);
    assertKeyHidden(run);
  });
}

// The adapter falls back to this file when the environment has no key.
const hasSecretsFile = fs.existsSync('/run/agent-secrets/env');

test('a missing key answers -32000', { skip: hasSecretsFile }, async () => {
  const run = await runAdapter({ env: { DEEPSEEK_API_KEY: '' }, protocolVersion: 1, reply: answer });

  const [failed] = run.responses;
  assert.equal(failed.error.code, -32000);
  assert.match(failed.error.message, /^DEEPSEEK_API_KEY is missing or empty/);
  assert.equal(run.requests.length, 0);
});

test('white space around the key is not part of it', async () => {
  const run = await runAdapter({ env: { DEEPSEEK_API_KEY: ` ${KEY}\r\n` }, protocolVersion: 1, reply: answer });

  assert.equal(run.responses[0].result.stopReason, 'end_turn');
});

test('a refused key answers -32000 without the part of it that the API quotes back', async () => {
  const run = await runAdapter({
    env: { DEEPSEEK_API_KEY: KEY },
    protocolVersion: 1,
    trace: true,
    reply: refuse(401, `Authentication Fails, Your api key: ****${KEY.slice(-4)} is invalid`)
  });

  const [failed] = run.responses;
  assert.equal(failed.error.code, -32000);
  assert.equal(
    failed.error.message,
    'DeepSeek API error (HTTP 401): the API rejected DEEPSEEK_API_KEY. Set a valid key and restart the agent.'
  );
  assert.equal(run.requests.length, 1);
  assertKeyHidden(run);
});

test('a refusal that quotes nothing of the key keeps the API text', async () => {
  const run = await runAdapter({
    env: { DEEPSEEK_API_KEY: KEY },
    protocolVersion: 1,
    reply: refuse(401, 'Authentication Fails (governor)')
  });

  assert.equal(run.responses[0].error.code, -32000);
  assert.match(run.responses[0].error.message, /rejected DEEPSEEK_API_KEY\..* The API said: .*\(governor\)/);
});

for (const [what, env] of [
  ['refused', { DEEPSEEK_API_KEY: KEY }],
  ['malformed', { DEEPSEEK_API_KEY: `${HEAD}\n${TAIL}` }]
]) {
  test(`buzz-acp, which asks for protocolVersion 2, still gets stopReason error for a ${what} key`, async () => {
    const run = await runAdapter({ env, protocolVersion: 2, reply: refuse(401, `bad key ****${KEY.slice(-4)}`) });

    const [failed] = run.responses;
    assert.equal(failed.error, undefined);
    assert.equal(failed.result.stopReason, 'error');
    assert.match(failed.result.message.content, /DEEPSEEK_API_KEY/);
    assertKeyHidden(run);
  });
}

for (const status of [402, 403, 429, 500]) {
  test(`HTTP ${status} stays -32603, with a key the API quotes back redacted`, async () => {
    const run = await runAdapter({
      env: { DEEPSEEK_API_KEY: KEY, DEEPSEEK_MAX_RETRIES: '0' },
      protocolVersion: 1,
      reply: refuse(status, `request with key ${KEY} failed`)
    });

    const [failed] = run.responses;
    assert.equal(failed.error.code, -32603);
    assert.match(failed.error.message, new RegExp(`^DeepSeek API error \\(HTTP ${status}\\): .*\\[REDACTED\\]`));
    assertKeyHidden(run);
  });
}
