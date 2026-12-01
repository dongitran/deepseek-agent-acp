/**
 * The adapter reports its own version, the one in its package.json, wherever it names itself: initialize (agentInfo),
 * the MCP handshake (clientInfo) and the instrumentation scope of its spans. A release changes all three through
 * `npm version` alone. Until 0.8.0, initialize and the MCP handshake said 1.0.0 whatever the release.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-node';
import { PACKAGE_VERSION, UNKNOWN_VERSION, readPackageVersion } from '../dist/package-info.js';
import { initTelemetry } from '../dist/telemetry.js';
import { MOCK_MCP, waitFor } from './helpers/acp.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

/** A file URL to a package.json holding `content`; with no content, to one that does not exist. */
function packageJson(content) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'package-version-')), 'package.json');
  if (content !== undefined) {
    fs.writeFileSync(file, content);
  }
  return pathToFileURL(file);
}

test('readPackageVersion: the version a package.json holds, trimmed', () => {
  assert.equal(readPackageVersion(packageJson('{"name":"x","version":"1.2.3"}')), '1.2.3');
  assert.equal(readPackageVersion(packageJson('{"version":" 2.0.0-beta.1 "}')), '2.0.0-beta.1');
});

test('readPackageVersion: no file, no JSON or no usable version gives 0.0.0-unknown, never an exception', () => {
  assert.equal(UNKNOWN_VERSION, '0.0.0-unknown');
  for (const content of [undefined, '', 'not json', 'null', '[]', '{}', '{"version":""}', '{"version":"  "}', '{"version":7}']) {
    assert.equal(readPackageVersion(packageJson(content)), UNKNOWN_VERSION, String(content));
  }
});

test('PACKAGE_VERSION is found from dist/: the version in this package.json', () => {
  assert.equal(PACKAGE_VERSION, VERSION);
});

test('initialize and the MCP handshake report the version in package.json', async () => {
  const clientLog = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-client-')), 'client.log');
  const child = spawn(process.execPath, [path.join(ROOT, 'dist/index.js')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH,
      DEEPSEEK_API_KEY: 'sk-package-version-0123456789abcdef',
      ACP_MCP_COMMAND: MOCK_MCP,
      MOCK_MCP_CLIENT_LOG: clientLog
    }
  });
  let stdout = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  try {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } })}\n`);
    const answer = await waitFor(
      () =>
        stdout
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
          .find((message) => message.id === 1),
      10000,
      'the answer to initialize'
    );
    assert.deepEqual(answer.result.agentInfo, { name: 'deepseek-agent-acp', version: VERSION });

    const client = await waitFor(
      () => (fs.existsSync(clientLog) ? fs.readFileSync(clientLog, 'utf8').trim() : ''),
      10000,
      'the MCP server to see the client'
    );
    assert.equal(client, `deepseek-agent-acp-mcp ${VERSION}`);
  } finally {
    child.kill();
  }
});

test('the spans carry the version in package.json as their instrumentation scope version', () => {
  const exporter = new InMemorySpanExporter();
  const service = initTelemetry({ spanProcessor: new SimpleSpanProcessor(exporter) });
  service.startTurnSpan('sess-1', 'hello', 'deepseek-flash', {}).end('OK');
  const [span] = exporter.getFinishedSpans();
  assert.equal(span.instrumentationScope.name, 'deepseek-agent-acp');
  assert.equal(span.instrumentationScope.version, VERSION);
});
