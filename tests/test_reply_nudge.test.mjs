/**
 * End-to-end: a turn that answers a Buzz event and ends with its answer as text, having posted nothing. A client such as
 * buzz-acp relays no text the agent writes, so the person who asked got nothing at all. On 2026-11-30 a text eval of a
 * meeting twin on deepseek-flash ended two turns of three so: the whole answer written as the turn's text and never posted
 * with the reply tool (replays of the recorded calls: about one answer in twelve at temperature 0). The adapter now asks
 * the model, in one user message, to post what it wrote. A turn that posted, a prompt that is no Buzz event (a client that
 * shows the text) and an empty answer (silence) are never asked.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { runAdapter, sse, text, toolCalls } from './helpers/acp.mjs';

const EVENT_ID = 'ab'.repeat(32);
const CHANNEL = '9c226580-3ba8-49cf-b5fe-25e9efaf838e';
// What buzz-acp sends for a mention, as far as the adapter reads it: the event's id names the message to answer.
const BUZZ_PROMPT = [
  '[Context]',
  'Scope: channel',
  `Channel: eval-canary (#${CHANNEL})`,
  '[Buzz event: @mention]',
  `Event ID: ${EVENT_ID}`,
  `Channel: eval-canary (#${CHANNEL})`,
  'Kind: 9',
  `From: Elio (npub: npub1test, hex: ${'cd'.repeat(32)})`,
  'Content: @Twin please triage two findings from the SIT run'
].join('\n');
const NUDGE_HEADER = '[deepseek-agent-acp: nothing posted]';
const ANSWER = '**Verdict:** finding 1 is not a bug; finding 2 is a bug of the priority Highest.';
const POSTED_ID = '40738780fa35899d341c45daeda99e609aff92c6d3cb44c54e06e7290e7bb38b';

const reply = (n) =>
  toolCalls([{ id: `call_${n.toString()}`, name: 'reply', args: JSON.stringify({ reply_to: EVENT_ID, text: ANSWER }) }]);
const nudges = (run) => run.requests.flatMap((body) => body.messages).filter((m) => m.role === 'user' && m.content.startsWith(NUDGE_HEADER));
const lastMessage = (body) => body.messages.at(-1);

test('a Buzz turn that ends with its answer as text, having posted nothing, is asked once to post it, and posts', async () => {
  const run = await runAdapter({
    prompts: [BUZZ_PROMPT],
    reply: (res, n) => sse(res, n === 1 ? text(ANSWER) : n === 2 ? reply(n) : text('Posted.'))
  });
  assert.equal(run.requests.length, 3, 'the answer, the post the nudge asked for, the last word');
  const asked = run.requests[1];
  assert.equal(lastMessage(asked).role, 'user');
  assert.ok(lastMessage(asked).content.startsWith(NUDGE_HEADER), lastMessage(asked).content);
  assert.match(lastMessage(asked).content, /nobody sees/);
  assert.deepEqual(asked.messages.at(-2), { role: 'assistant', content: ANSWER }, 'the unposted answer stays, for the model to post');
  assert.deepEqual(run.calls, ['reply'], 'the answer reached the thread');
  assert.equal(run.responses[0].result.stopReason, 'end_turn');
  assert.match(run.stderr, /\[REPLY NUDGE\] Session e2e-wrapup: the turn ended without posting anything; asking the model to post \(1\/1\)/);
});

test('a turn that posted is not asked, whatever it writes after the post', async () => {
  const run = await runAdapter({
    prompts: [BUZZ_PROMPT],
    reply: (res, n) => sse(res, n === 1 ? reply(n) : text('Posted the triage in the thread.'))
  });
  assert.equal(run.requests.length, 2);
  assert.deepEqual(nudges(run), []);
  assert.deepEqual(run.calls, ['reply']);
});

test('a prompt that is no Buzz event ends as before: its text is the answer, which such a client shows', async () => {
  const run = await runAdapter({ prompts: ['Hello, what can you do?'], reply: (res) => sse(res, text('I answer questions.')) });
  assert.equal(run.requests.length, 1);
  assert.equal(run.responses[0].result.message.content, 'I answer questions.');
});

test('an empty answer is silence, not an unposted answer: it is not asked to post', async () => {
  const run = await runAdapter({ prompts: [BUZZ_PROMPT], reply: (res) => sse(res, text('')) });
  assert.equal(run.requests.length, 1);
  assert.deepEqual(nudges(run), []);
});

test('ACP_REPLY_NUDGES=0 turns the nudge off', async () => {
  const run = await runAdapter({ env: { ACP_REPLY_NUDGES: '0' }, prompts: [BUZZ_PROMPT], reply: (res) => sse(res, text(ANSWER)) });
  assert.equal(run.requests.length, 1);
  assert.equal(run.responses[0].result.stopReason, 'end_turn');
});

test('a model that still posts nothing after its nudges ends the turn as before, and says so on stderr', async () => {
  const run = await runAdapter({ env: { ACP_REPLY_NUDGES: '2' }, prompts: [BUZZ_PROMPT], reply: (res) => sse(res, text(ANSWER)) });
  assert.equal(run.requests.length, 3, 'the answer, then one call for each of the two nudges');
  const isNudge = (m) => m.role === 'user' && m.content.startsWith(NUDGE_HEADER);
  assert.deepEqual(run.requests.map((body) => body.messages.filter(isNudge).length), [0, 1, 2]);
  assert.equal(run.responses[0].result.stopReason, 'end_turn');
  assert.match(run.stderr, /\[REPLY NUDGE\] Session e2e-wrapup: still nothing posted after 2 nudge\(s\)/);
});

test('a nudge never takes a turn past its iteration limit', async () => {
  const run = await runAdapter({ env: { ACP_MAX_ITERATIONS: '1' }, prompts: [BUZZ_PROMPT], reply: (res) => sse(res, text(ANSWER)) });
  assert.equal(run.requests.length, 1);
  assert.deepEqual(nudges(run), []);
});

test("the turn's span counts the nudges, and the post they brought is linked to the turn", async () => {
  const run = await runAdapter({
    prompts: [BUZZ_PROMPT],
    trace: true,
    reply: (res, n) => sse(res, n === 1 ? text(ANSWER) : n === 2 ? reply(n) : text('Posted.'))
  });
  const turn = run.spans.find((span) => span.name === 'agent_turn');
  assert.ok(turn, `no agent_turn among ${run.spans.map((span) => span.name).join(', ')}`);
  assert.equal(turn.attributes['deepseek.reply_nudges'], 1);
  assert.equal(turn.attributes['nostr.posted_event_id'], POSTED_ID);
});
