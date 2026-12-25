/**
 * What the client reads of a turn: text and reasoning as ACP `agent_message_chunk` / `agent_thought_chunk` in
 * `params.update`, the only place Buzz 1.x looks, end to end through the real adapter.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { runAdapter, sse, text, toolCalls } from './helpers/acp.mjs';

const piece = (delta) => ({ choices: [{ delta }] });

/** Every session/update of the run, in order; each holds its `update` and nothing else of its own. */
function updates(run) {
  return run.notifications
    .filter((notification) => notification.method === 'session/update')
    .map((notification) => {
      assert.deepEqual(Object.keys(notification.params), ['sessionId', 'update']);
      return notification.params.update;
    });
}

test('text and reasoning stream as ACP chunks, each model answer a message of its own', async () => {
  const run = await runAdapter({
    reply: (res, n) =>
      sse(
        res,
        n === 1
          ? [
              piece({ reasoning_content: 'Look first.' }),
              piece({ content: 'Reading.' }),
              ...toolCalls([{ id: 'call_1', name: 'thread_read', args: '{}' }])
            ]
          : [piece({ reasoning_content: 'Now answer.' }), piece({ content: 'Do' }), ...text('ne.')]
      )
  });

  assert.equal(run.responses[0].result.stopReason, 'end_turn');
  const all = updates(run);
  const [first, second] = [all[0].messageId, all.at(-1).messageId];
  assert.ok(typeof first === 'string' && first && typeof second === 'string' && second);
  assert.notEqual(first, second);
  const chunk = (sessionUpdate, messageId, value) => ({ sessionUpdate, messageId, content: { type: 'text', text: value } });
  assert.deepEqual(
    all.filter((update) => update.sessionUpdate.endsWith('_chunk')),
    [
      chunk('agent_thought_chunk', first, 'Look first.'),
      chunk('agent_message_chunk', first, 'Reading.'),
      chunk('agent_thought_chunk', second, 'Now answer.'),
      chunk('agent_message_chunk', second, 'Do'),
      chunk('agent_message_chunk', second, 'ne.')
    ]
  );
  assert.deepEqual(
    all.map((update) => update.sessionUpdate),
    [
      'agent_thought_chunk',
      'agent_message_chunk',
      'tool_call',
      'tool_call_update',
      'agent_thought_chunk',
      'agent_message_chunk',
      'agent_message_chunk'
    ]
  );
});

test('each notice of the adapter is an agent_message_chunk, a message apart from the text next to it', async () => {
  const call = (args, finishReason) => toolCalls([{ id: 'call_1', name: 'thread_read', args }], finishReason);
  const replies = [
    // Prompt 1: an answer cut at the token limit inside a tool call.
    call('{"a":', 'length'),
    text('Recovered.'),
    // Prompt 2: the same failing call twice trips the breaker; then the wrap-up.
    call('NOT_JSON'),
    call('NOT_JSON'),
    text('The tool keeps failing.'),
    // Prompt 3: both iterations go to tool calls; then the wrap-up.
    call('{}'),
    call('{}'),
    text('Out of steps.')
  ];
  // Prompt 4: the API refuses the model call.
  const run = await runAdapter({
    env: { ACP_MAX_ITERATIONS: '2', ACP_WRAPUP_ITERATIONS: '1' },
    prompts: ['Cut', 'Loop', 'Steps', 'Refused'],
    reply: (res, n) => {
      if (n <= replies.length) {
        sse(res, replies[n - 1]);
      } else {
        res.writeHead(400);
        res.end('{"error":{"message":"bad request"}}');
      }
    }
  });

  assert.deepEqual(
    run.responses.map((response) => response.result.stopReason),
    ['end_turn', 'end_turn', 'max_turn_requests', 'error']
  );
  const chunks = updates(run).filter((update) => update.sessionUpdate.endsWith('_chunk'));
  assert.ok(chunks.every((update) => update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text'));
  const expected = [
    /max token length/,
    /^Recovered\.$/,
    /Tool execution loop aborted/,
    /^The tool keeps failing\.$/,
    /iteration limit of 2 reached/,
    /^Out of steps\.$/,
    /Encountered an error during processing: DeepSeek API error \(HTTP 400\)/
  ];
  assert.equal(chunks.length, expected.length);
  expected.forEach((pattern, index) => assert.match(chunks[index].content.text, pattern));
  assert.equal(new Set(chunks.map((update) => update.messageId)).size, expected.length, 'no two share a message');
});
