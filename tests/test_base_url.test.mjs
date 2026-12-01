/**
 * Every model call sends the API key to DEEPSEEK_BASE_URL as a bearer token, so the key may only travel over https, or
 * over plain http to this machine itself (a local mock or proxy), where it never crosses a network. Any other value
 * refuses each model call before a connection is made, and says why, instead of sending the key in the clear.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { DEFAULT_BASE_URL, resolveBaseUrl } from '../dist/config.js';
import { runAdapter, sse, text } from './helpers/acp.mjs';

const resolve = (value) => resolveBaseUrl({ DEEPSEEK_BASE_URL: value });

test('unset, empty or blank is DeepSeek API', () => {
  assert.equal(DEFAULT_BASE_URL, 'https://api.deepseek.com');
  for (const env of [{}, { DEEPSEEK_BASE_URL: '' }, { DEEPSEEK_BASE_URL: '  ' }]) {
    assert.deepEqual(resolveBaseUrl(env), { baseUrl: 'https://api.deepseek.com', refusal: null });
  }
});

test('an https URL is used as given, trimmed and without trailing slashes', () => {
  assert.deepEqual(resolve(' https://proxy.example.com/v1// '), { baseUrl: 'https://proxy.example.com/v1', refusal: null });
  assert.deepEqual(resolve('https://10.0.0.5:8443'), { baseUrl: 'https://10.0.0.5:8443', refusal: null });
});

test('http is allowed to this machine: localhost, 127.0.0.0/8 in any notation, [::1]', () => {
  for (const value of [
    'http://localhost:8080',
    'http://LOCALHOST:3000/v1',
    'http://127.0.0.1:4000',
    'http://127.9.8.7',
    'http://127.1:8080',
    'http://2130706433/v1',
    'http://[::1]:8080',
    'http://[0:0:0:0:0:0:0:1]/v1'
  ]) {
    assert.deepEqual(resolve(value), { baseUrl: value, refusal: null }, value);
  }
});

test('http anywhere else is refused, however much the host looks like this machine', () => {
  for (const value of [
    'http://api.deepseek.com',
    'http://10.0.0.5:4000/v1',
    'http://192.168.1.10',
    'http://localhost.example.com',
    'http://127.0.0.1.nip.io',
    'http://0.0.0.0:8080',
    'http://[::ffff:127.0.0.1]',
    'http://[fe80::1]'
  ]) {
    const { baseUrl, refusal } = resolve(value);
    assert.equal(baseUrl, null, value);
    assert.match(refusal, /^Refusing DEEPSEEK_BASE_URL=http:\/\/\S+: the API key goes only over https, or over http to/, value);
  }
});

test('another scheme, or no absolute URL at all, is refused', () => {
  for (const value of ['ftp://api.deepseek.com', 'file:///etc/passwd', 'ws://localhost:8080', 'localhost:8080']) {
    assert.deepEqual(resolve(value), {
      baseUrl: null,
      refusal: 'Refusing DEEPSEEK_BASE_URL: it is not an http(s) URL such as https://api.deepseek.com.'
    }, value);
  }
  for (const value of ['api.deepseek.com', '//api.deepseek.com', 'https://', 'http://exa mple.com']) {
    assert.deepEqual(resolve(value), {
      baseUrl: null,
      refusal: 'Refusing DEEPSEEK_BASE_URL: it is not an absolute URL such as https://api.deepseek.com.'
    }, value);
  }
});

test('a refusal shows the scheme and host only, never credentials, path, query or fragment', () => {
  const { refusal } = resolve('http://alice:s3cret@10.0.0.5:4000/private-path?key=abc#frag');
  assert.match(refusal, /^Refusing DEEPSEEK_BASE_URL=http:\/\/10\.0\.0\.5:4000: /);
  for (const part of ['alice', 's3cret', 'private-path', 'key=abc', 'frag']) {
    assert.ok(!refusal.includes(part), `the refusal shows ${part}`);
  }
});

/** An IPv4 address of this machine that is not loopback: http to it leaves loopback, yet a server here can listen on it. */
function nonLoopbackAddress() {
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === 'IPv4' && !address.internal) {
        return address.address;
      }
    }
  }
  return null;
}

test('a model call to http on another host is refused before it connects, and the turn says why', async (t) => {
  const host = nonLoopbackAddress();
  if (!host) {
    t.skip('this machine has no IPv4 address besides loopback');
    return;
  }
  const result = await runAdapter({ host, reply: (res) => sse(res, [text('the key reached the server')]) });

  assert.equal(result.connections, 0, 'the adapter connected to the plain-http endpoint');
  assert.equal(result.requests.length, 0);
  const { result: answer } = result.responses[0];
  assert.equal(answer.stopReason, 'error');
  assert.match(answer.message.content, new RegExp(`Refusing DEEPSEEK_BASE_URL=http://${host.replaceAll('.', '\\.')}:\\d+: `));
  assert.match(result.stderr, /Refusing DEEPSEEK_BASE_URL=http:\/\//, 'the start-up log names the refused setting');
});
