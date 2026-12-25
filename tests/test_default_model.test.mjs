/**
 * The model asked for when DEEPSEEK_MODEL is unset. DeepSeek retired the name this default replaces on 24 July 2026
 * (https://api-docs.deepseek.com/news/news260424), so an adapter with no DEEPSEEK_MODEL could not get an answer.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-node';
import { initTelemetry } from '../dist/telemetry.js';
import { runAdapter, sse, text } from './helpers/acp.mjs';

/** One prompt through the real adapter with DEEPSEEK_MODEL as given; `undefined` leaves it unset. */
async function ask(model) {
  const run = await runAdapter({
    env: { DEEPSEEK_MODEL: model, DEEPSEEK_THINKING: undefined },
    reply: (res) => sse(res, text('ok'))
  });
  return { request: run.requests[0], stderr: run.stderr };
}

test('without DEEPSEEK_MODEL the adapter asks for deepseek-flash and leaves thinking to the API', async () => {
  const { request, stderr } = await ask(undefined);
  assert.equal(request.model, 'deepseek-flash');
  assert.match(stderr, /\[config\] model=deepseek-flash thinking=api-default /);
  assert.equal('thinking' in request, false);
});

test('DEEPSEEK_MODEL overrides the default', async () => {
  const { request } = await ask('deepseek-v4-pro');
  assert.equal(request.model, 'deepseek-v4-pro');
});

test('an LLM span with no model named carries the default model', () => {
  const previous = process.env.DEEPSEEK_MODEL;
  delete process.env.DEEPSEEK_MODEL;
  try {
    const exporter = new InMemorySpanExporter();
    const service = initTelemetry({ spanProcessor: new SimpleSpanProcessor(exporter) });
    const turn = service.startTurnSpan('sess-1', 'hello');
    turn.startLlmSpan('').end('ok');
    turn.end('OK');
    const [llm] = exporter.getFinishedSpans();
    assert.equal(llm.name, 'llm:deepseek-flash');
    assert.equal(llm.attributes['llm.model_name'], 'deepseek-flash');
  } finally {
    if (previous !== undefined) {
      process.env.DEEPSEEK_MODEL = previous;
    }
  }
});
