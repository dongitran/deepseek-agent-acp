import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const {
  PRESERVED_DEEPSEEK_CONFIG,
  resolveReasoningParams,
  resolveIterationLimit,
  resolveRequestTimeoutMs,
  resolveFirstEventTimeoutMs,
  resolveFallbackModel,
  resolveToolTimeoutMs,
  resolveMaxRetries,
  resolveWrapupIterations,
  resolveReplyNudges
} = await import(path.resolve(__dirname, '../dist/config.js'));

// ---------------------------------------------------------------------------
// Secret purge allow-list
// ---------------------------------------------------------------------------

test('PRESERVED_DEEPSEEK_CONFIG lists every documented DEEPSEEK_* setting and no secret', () => {
  for (const name of [
    'DEEPSEEK_BASE_URL',
    'DEEPSEEK_MODEL',
    'DEEPSEEK_TEMPERATURE',
    'DEEPSEEK_THINKING',
    'DEEPSEEK_REASONING_EFFORT',
    'DEEPSEEK_REQUEST_TIMEOUT_MS',
    'DEEPSEEK_FIRST_EVENT_TIMEOUT_MS',
    'DEEPSEEK_FALLBACK_MODEL',
    'DEEPSEEK_MAX_RETRIES'
  ]) {
    assert.ok(PRESERVED_DEEPSEEK_CONFIG.has(name), `${name} must survive the secret purge`);
  }
  for (const secret of ['DEEPSEEK_API_KEY', 'DEEPSEEK_AUTH_TOKEN', 'DEEPSEEK_TOKEN', 'DEEPSEEK_SECRET']) {
    assert.equal(PRESERVED_DEEPSEEK_CONFIG.has(secret), false, `${secret} must be purged`);
  }
});

// ---------------------------------------------------------------------------
// Thinking / reasoning effort
// ---------------------------------------------------------------------------

test('resolveReasoningParams: nothing configured leaves the API default untouched', () => {
  assert.deepEqual(resolveReasoningParams({}), { params: {}, warnings: [] });
  assert.deepEqual(resolveReasoningParams({ DEEPSEEK_THINKING: '', DEEPSEEK_REASONING_EFFORT: '  ' }), {
    params: {},
    warnings: []
  });
});

test('resolveReasoningParams: DEEPSEEK_THINKING=disabled sends thinking.type=disabled (case and spaces ignored)', () => {
  assert.deepEqual(resolveReasoningParams({ DEEPSEEK_THINKING: 'disabled' }).params, {
    thinking: { type: 'disabled' }
  });
  assert.deepEqual(resolveReasoningParams({ DEEPSEEK_THINKING: '  Disabled ' }).params, {
    thinking: { type: 'disabled' }
  });
});

test('resolveReasoningParams: DEEPSEEK_THINKING=enabled sends thinking.type=enabled', () => {
  assert.deepEqual(resolveReasoningParams({ DEEPSEEK_THINKING: 'enabled' }).params, {
    thinking: { type: 'enabled' }
  });
});

test('resolveReasoningParams: DEEPSEEK_REASONING_EFFORT=none disables thinking', () => {
  assert.deepEqual(resolveReasoningParams({ DEEPSEEK_REASONING_EFFORT: 'none' }).params, {
    thinking: { type: 'disabled' }
  });
});

test('resolveReasoningParams: a real effort level is passed as reasoning_effort', () => {
  for (const effort of ['low', 'medium', 'high', 'max']) {
    assert.deepEqual(resolveReasoningParams({ DEEPSEEK_REASONING_EFFORT: effort.toUpperCase() }).params, {
      reasoning_effort: effort
    });
  }
});

test('resolveReasoningParams: enabled thinking and an effort level are both sent', () => {
  assert.deepEqual(
    resolveReasoningParams({ DEEPSEEK_THINKING: 'enabled', DEEPSEEK_REASONING_EFFORT: 'max' }).params,
    { thinking: { type: 'enabled' }, reasoning_effort: 'max' }
  );
});

test('resolveReasoningParams: disabled thinking wins over an effort level and says so', () => {
  const { params, warnings } = resolveReasoningParams({
    DEEPSEEK_THINKING: 'disabled',
    DEEPSEEK_REASONING_EFFORT: 'high'
  });
  assert.deepEqual(params, { thinking: { type: 'disabled' } });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /DEEPSEEK_REASONING_EFFORT/);
});

test('resolveReasoningParams: enabled thinking with effort none is a conflict, thinking stays disabled', () => {
  const { params, warnings } = resolveReasoningParams({
    DEEPSEEK_THINKING: 'enabled',
    DEEPSEEK_REASONING_EFFORT: 'none'
  });
  assert.deepEqual(params, { thinking: { type: 'disabled' } });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /conflict/i);
});

test('resolveReasoningParams: unknown values are ignored with a warning that names the variable', () => {
  const thinking = resolveReasoningParams({ DEEPSEEK_THINKING: 'banana' });
  assert.deepEqual(thinking.params, {});
  assert.equal(thinking.warnings.length, 1);
  assert.match(thinking.warnings[0], /DEEPSEEK_THINKING/);

  const effort = resolveReasoningParams({ DEEPSEEK_REASONING_EFFORT: 'extreme' });
  assert.deepEqual(effort.params, {});
  assert.equal(effort.warnings.length, 1);
  assert.match(effort.warnings[0], /DEEPSEEK_REASONING_EFFORT/);
});

// ---------------------------------------------------------------------------
// Iteration limit
// ---------------------------------------------------------------------------

test('resolveIterationLimit: defaults are 15, and 25 for coder models and coder/builder roles', () => {
  assert.equal(resolveIterationLimit({}, 'deepseek-flash').limit, 15);
  assert.equal(resolveIterationLimit({}, 'deepseek-coder').limit, 25);
  assert.equal(resolveIterationLimit({ AGENT_ROLE: 'coder' }, 'deepseek-flash').limit, 25);
  assert.equal(resolveIterationLimit({ AGENT_ROLE: 'builder' }, 'deepseek-flash').limit, 25);
  assert.equal(resolveIterationLimit({}, 'deepseek-flash').source, 'default');
});

test('resolveIterationLimit: ACP_MAX_ITERATIONS=10000 is honoured', () => {
  const resolved = resolveIterationLimit({ ACP_MAX_ITERATIONS: '10000' }, 'deepseek-flash');
  assert.equal(resolved.limit, 10000);
  assert.equal(resolved.source, 'ACP_MAX_ITERATIONS');
  assert.deepEqual(resolved.warnings, []);
});

test('resolveIterationLimit: BUZZ_MAX_ITERATIONS is the fallback and ACP_MAX_ITERATIONS wins', () => {
  assert.equal(resolveIterationLimit({ BUZZ_MAX_ITERATIONS: '50' }, 'deepseek-flash').limit, 50);
  assert.equal(
    resolveIterationLimit({ ACP_MAX_ITERATIONS: '70', BUZZ_MAX_ITERATIONS: '50' }, 'deepseek-flash').limit,
    70
  );
});

test('resolveIterationLimit: surrounding spaces are tolerated and an empty value counts as unset', () => {
  assert.equal(resolveIterationLimit({ ACP_MAX_ITERATIONS: ' 40 ' }, 'deepseek-flash').limit, 40);
  assert.equal(
    resolveIterationLimit({ ACP_MAX_ITERATIONS: '', BUZZ_MAX_ITERATIONS: '33' }, 'deepseek-flash').limit,
    33
  );
});

test('resolveIterationLimit: invalid values fall back with a warning instead of being half-parsed', () => {
  for (const bad of ['abc', '0', '-5', '1.5', '10abc', '1e3']) {
    const resolved = resolveIterationLimit({ ACP_MAX_ITERATIONS: bad }, 'deepseek-flash');
    assert.equal(resolved.limit, 15, `"${bad}" must not be accepted`);
    assert.equal(resolved.source, 'default');
    assert.equal(resolved.warnings.length, 1);
    assert.match(resolved.warnings[0], /ACP_MAX_ITERATIONS/);
  }
});

test('resolveIterationLimit: an invalid ACP value still lets a valid BUZZ value apply', () => {
  const resolved = resolveIterationLimit(
    { ACP_MAX_ITERATIONS: 'nope', BUZZ_MAX_ITERATIONS: '25' },
    'deepseek-flash'
  );
  assert.equal(resolved.limit, 25);
  assert.equal(resolved.source, 'BUZZ_MAX_ITERATIONS');
  assert.equal(resolved.warnings.length, 1);
});

// ---------------------------------------------------------------------------
// Request timeout
// ---------------------------------------------------------------------------

test('resolveRequestTimeoutMs: defaults to 90000 and accepts a positive integer', () => {
  assert.deepEqual(resolveRequestTimeoutMs({}), { timeoutMs: 90000, warnings: [] });
  assert.deepEqual(resolveRequestTimeoutMs({ DEEPSEEK_REQUEST_TIMEOUT_MS: '30000' }), {
    timeoutMs: 30000,
    warnings: []
  });
});

test('resolveRequestTimeoutMs: invalid values fall back to the default with a warning', () => {
  for (const bad of ['abc', '0', '-1', '12.5', '5s', '2147483648']) {
    const resolved = resolveRequestTimeoutMs({ DEEPSEEK_REQUEST_TIMEOUT_MS: bad });
    assert.equal(resolved.timeoutMs, 90000, `"${bad}" must not be accepted`);
    assert.equal(resolved.warnings.length, 1);
    assert.match(resolved.warnings[0], /DEEPSEEK_REQUEST_TIMEOUT_MS/);
  }
});

// ---------------------------------------------------------------------------
// First useful event and fallback model (a request DeepSeek holds with keep-alives, issue #6)
// ---------------------------------------------------------------------------

test('resolveFirstEventTimeoutMs: 300000 by default; a positive integer; invalid values warn and fall back', () => {
  assert.deepEqual(resolveFirstEventTimeoutMs({}), { timeoutMs: 300000, warnings: [] });
  assert.deepEqual(resolveFirstEventTimeoutMs({ DEEPSEEK_FIRST_EVENT_TIMEOUT_MS: '15000' }), {
    timeoutMs: 15000,
    warnings: []
  });
  for (const bad of ['0', '-1', '1.5', 'abc', '2147483648']) {
    const resolved = resolveFirstEventTimeoutMs({ DEEPSEEK_FIRST_EVENT_TIMEOUT_MS: bad });
    assert.equal(resolved.timeoutMs, 300000, bad);
    assert.equal(resolved.warnings.length, 1, bad);
    assert.match(resolved.warnings[0], /DEEPSEEK_FIRST_EVENT_TIMEOUT_MS/);
  }
});

test('resolveFallbackModel: off when unset; a model id; the primary itself or an odd value is ignored with a warning', () => {
  assert.deepEqual(resolveFallbackModel({}, 'deepseek-flash'), { model: null, warnings: [] });
  assert.deepEqual(resolveFallbackModel({ DEEPSEEK_FALLBACK_MODEL: '  ' }, 'deepseek-flash'), { model: null, warnings: [] });
  assert.deepEqual(resolveFallbackModel({ DEEPSEEK_FALLBACK_MODEL: ' deepseek-v4-pro ' }, 'deepseek-flash'), {
    model: 'deepseek-v4-pro',
    warnings: []
  });
  // Another OpenAI-compatible endpoint (DEEPSEEK_BASE_URL) may name its models with a slash.
  assert.equal(resolveFallbackModel({ DEEPSEEK_FALLBACK_MODEL: 'deepseek/deepseek-v4-pro' }, 'x').model, 'deepseek/deepseek-v4-pro');
  for (const bad of ['deepseek-flash', 'two words', 'a'.repeat(129), 'x"y', '-leading-dash']) {
    const resolved = resolveFallbackModel({ DEEPSEEK_FALLBACK_MODEL: bad }, 'deepseek-flash');
    assert.equal(resolved.model, null, bad);
    assert.equal(resolved.warnings.length, 1, bad);
    assert.match(resolved.warnings[0], /DEEPSEEK_FALLBACK_MODEL/);
  }
});

// ---------------------------------------------------------------------------
// Tool call timeout (MCP_TOOL_TIMEOUT_MS)
// ---------------------------------------------------------------------------

test('resolveToolTimeoutMs: defaults to 60000 and accepts a positive integer up to the longest timer, 2147483647', () => {
  assert.deepEqual(resolveToolTimeoutMs({}), { timeoutMs: 60000, warnings: [] });
  assert.deepEqual(resolveToolTimeoutMs({ MCP_TOOL_TIMEOUT_MS: '' }), { timeoutMs: 60000, warnings: [] });
  assert.deepEqual(resolveToolTimeoutMs({ MCP_TOOL_TIMEOUT_MS: ' 180000 ' }), { timeoutMs: 180000, warnings: [] });
  assert.deepEqual(resolveToolTimeoutMs({ MCP_TOOL_TIMEOUT_MS: '2147483647' }), { timeoutMs: 2147483647, warnings: [] });
});

test('resolveToolTimeoutMs: what parseInt half-read in 0.5.1 falls back to 60000 with a warning naming the variable', () => {
  // 0.5.1 used parseInt: "180s" became 180 ms, "abc" NaN (a 1 ms timer), and above 2147483647 a timer fires at once.
  for (const bad of ['abc', '180s', '0', '-5', '1.5', '1e5', '2147483648']) {
    const resolved = resolveToolTimeoutMs({ MCP_TOOL_TIMEOUT_MS: bad });
    assert.equal(resolved.timeoutMs, 60000, `"${bad}" must not be accepted`);
    assert.equal(resolved.warnings.length, 1);
    assert.match(resolved.warnings[0], /MCP_TOOL_TIMEOUT_MS/);
    assert.ok(resolved.warnings[0].includes(`"${bad}"`), 'the warning quotes the value it ignored');
  }
});

// ---------------------------------------------------------------------------
// Model-call retries (DEEPSEEK_MAX_RETRIES)
// ---------------------------------------------------------------------------

test('resolveMaxRetries: unset or empty is 2; 0 turns retries off and 1..5 are honoured (spaces trimmed)', () => {
  assert.deepEqual(resolveMaxRetries({}), { retries: 2, warnings: [] });
  assert.deepEqual(resolveMaxRetries({ DEEPSEEK_MAX_RETRIES: ' ' }), { retries: 2, warnings: [] });
  assert.deepEqual(resolveMaxRetries({ DEEPSEEK_MAX_RETRIES: '0' }), { retries: 0, warnings: [] });
  assert.deepEqual(resolveMaxRetries({ DEEPSEEK_MAX_RETRIES: ' 1 ' }), { retries: 1, warnings: [] });
  assert.deepEqual(resolveMaxRetries({ DEEPSEEK_MAX_RETRIES: '5' }), { retries: 5, warnings: [] });
});

test('resolveMaxRetries: anything else falls back to 2 with a warning naming the variable', () => {
  for (const bad of ['6', '-1', '1.5', '02', 'two', '1e1']) {
    const resolved = resolveMaxRetries({ DEEPSEEK_MAX_RETRIES: bad });
    assert.equal(resolved.retries, 2, `"${bad}" must not be accepted`);
    assert.equal(resolved.warnings.length, 1);
    assert.match(resolved.warnings[0], /DEEPSEEK_MAX_RETRIES/);
    assert.ok(resolved.warnings[0].includes(`"${bad}"`), 'the warning quotes the value it ignored');
  }
});

// ---------------------------------------------------------------------------
// Wrap-up calls after a stopped turn
// ---------------------------------------------------------------------------

test('resolveWrapupIterations: unset or empty is 2, with no warning', () => {
  assert.deepEqual(resolveWrapupIterations({}), { iterations: 2, warnings: [] });
  assert.deepEqual(resolveWrapupIterations({ ACP_WRAPUP_ITERATIONS: '' }), { iterations: 2, warnings: [] });
  assert.deepEqual(resolveWrapupIterations({ ACP_WRAPUP_ITERATIONS: '  ' }), { iterations: 2, warnings: [] });
});

test('resolveWrapupIterations: 0 turns the wrap-up off and 1..5 are honoured (spaces trimmed)', () => {
  assert.deepEqual(resolveWrapupIterations({ ACP_WRAPUP_ITERATIONS: '0' }), { iterations: 0, warnings: [] });
  assert.deepEqual(resolveWrapupIterations({ ACP_WRAPUP_ITERATIONS: '1' }), { iterations: 1, warnings: [] });
  assert.deepEqual(resolveWrapupIterations({ ACP_WRAPUP_ITERATIONS: ' 3 ' }), { iterations: 3, warnings: [] });
  assert.deepEqual(resolveWrapupIterations({ ACP_WRAPUP_ITERATIONS: '5' }), { iterations: 5, warnings: [] });
});

test('resolveWrapupIterations: anything else falls back to 2 with a warning naming the variable', () => {
  for (const bad of ['6', '100', '-1', '1.5', '02', 'two', '1e1']) {
    const resolved = resolveWrapupIterations({ ACP_WRAPUP_ITERATIONS: bad });
    assert.equal(resolved.iterations, 2, `"${bad}" must not be accepted`);
    assert.equal(resolved.warnings.length, 1);
    assert.match(resolved.warnings[0], /ACP_WRAPUP_ITERATIONS/);
    assert.ok(resolved.warnings[0].includes(`"${bad}"`), 'the warning quotes the value it ignored');
  }
});

test('resolveReplyNudges: unset or empty is 1, with no warning', () => {
  assert.deepEqual(resolveReplyNudges({}), { nudges: 1, warnings: [] });
  assert.deepEqual(resolveReplyNudges({ ACP_REPLY_NUDGES: '' }), { nudges: 1, warnings: [] });
  assert.deepEqual(resolveReplyNudges({ ACP_REPLY_NUDGES: '  ' }), { nudges: 1, warnings: [] });
});

test('resolveReplyNudges: 0 turns the nudge off and 1..3 are honoured (spaces trimmed)', () => {
  assert.deepEqual(resolveReplyNudges({ ACP_REPLY_NUDGES: '0' }), { nudges: 0, warnings: [] });
  assert.deepEqual(resolveReplyNudges({ ACP_REPLY_NUDGES: '1' }), { nudges: 1, warnings: [] });
  assert.deepEqual(resolveReplyNudges({ ACP_REPLY_NUDGES: ' 2 ' }), { nudges: 2, warnings: [] });
  assert.deepEqual(resolveReplyNudges({ ACP_REPLY_NUDGES: '3' }), { nudges: 3, warnings: [] });
});

test('resolveReplyNudges: anything else falls back to 1 with a warning naming the variable', () => {
  for (const bad of ['4', '10', '-1', '1.5', '01', 'one', '1e1']) {
    const resolved = resolveReplyNudges({ ACP_REPLY_NUDGES: bad });
    assert.equal(resolved.nudges, 1, `"${bad}" must not be accepted`);
    assert.equal(resolved.warnings.length, 1);
    assert.match(resolved.warnings[0], /ACP_REPLY_NUDGES/);
    assert.ok(resolved.warnings[0].includes(`"${bad}"`), 'the warning quotes the value it ignored');
  }
});
