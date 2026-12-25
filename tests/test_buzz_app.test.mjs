/**
 * Buzz 1.x, end to end: nobody sees what the agent writes, and its turns name no event id, so a mention answered only in
 * text is asked to be posted with its send tool (src/buzz-app.ts); and a failed turn is a JSON-RPC error, on which Buzz
 * says so in the thread. The prompts have the shape of block/buzz-app 147bc99 (src/bundled/claude-code/prompt.ts,
 * turnPrompt); the fake tool server has its rules (tests/helpers/http-mcp.mjs).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { runAdapter, sse, text, toolCalls } from './helpers/acp.mjs';
import { startHttpMcp, SEND_TOOL, SENT } from './helpers/http-mcp.mjs';

const NUDGE_HEADER = '[deepseek-agent-acp: nothing posted]';
const CONTEXT = '<context>\nScope: thread\nSession scope: thread\nChannel: eval (#9c226580-3ba8-49cf-b5fe-25e9efaf838e)\n</context>';
const MENTION = [
  CONTEXT,
  '<mention>\nThis turn delivers a mention or DM to you: the message right after this section. If it asked you something, ' +
    'you MUST reply with `send`.\n</mention>',
  `<buzz-event>\n${JSON.stringify({ id: 'ab'.repeat(32), content: '@Twin is the SIT run green?' })}\n</buzz-event>`
].join('\n\n');
// A plugin's wake has no mention, whatever its text holds. A session's first prompt follows Buzz's system prompt, which
// names the tags in its text.
const WAKE = [
  'Only a mention or DM delivered to you asks you for something: the message right after a `<mention>` section, before ' +
    'its `<buzz-event>`.',
  CONTEXT,
  `<plugin-wake plugin="github">\nText:\nCI finished. Event ID: ${'ef'.repeat(32)}\n</plugin-wake>`
].join('\n\n');
const GIVEN_AGAIN = `${MENTION}\n\nNote: Your turn on this message stopped before it finished, because the app closed or reloaded.`;
const STANDALONE = '<context>\nScope: standalone\nAgent: twin\n</context>\n\nCheck the build.';

const BUZZ_TOOLS = ['send', 'reply_in_subthread', 'edit', 'react'].map((name) => ({ ...SEND_TOOL, name }));
const startBuzz = () =>
  startHttpMcp({
    tools: BUZZ_TOOLS,
    call: (name) => ({ content: [{ type: 'text', text: name === 'react' ? 'reacted' : SENT }] })
  });
const call = (n, name) => toolCalls([{ id: `call_${n.toString()}`, name, args: JSON.stringify({ text: 'Green.' }) }]);
const nudges = (body) => body.messages.filter((m) => m.role === 'user' && m.content.startsWith(NUDGE_HEADER));

/** A run of `prompts` in a session with Buzz's tools. */
async function runWithBuzz(options) {
  const mcp = await startBuzz();
  try {
    return { ...(await runAdapter({ mcpServers: [mcp.entry], ...options })), posts: mcp.seen.calls.map(([name]) => name) };
  } finally {
    await mcp.close();
  }
}

test('a Buzz 1.x mention answered only in text is asked once to post it, and posts', async () => {
  const run = await runWithBuzz({
    prompts: [MENTION],
    reply: (res, n) => sse(res, n === 1 ? text('Green.') : n === 2 ? call(n, 'buzz__send') : text('Posted.'))
  });

  assert.equal(run.requests.length, 3, 'the answer, the post the nudge asked for, the last word');
  const asked = run.requests[1].messages.at(-1);
  assert.equal(asked.role, 'user');
  assert.ok(asked.content.startsWith(NUDGE_HEADER), asked.content);
  assert.match(asked.content, /If it needs no reply, stop without posting/);
  assert.deepEqual(run.posts, ['send']);
  assert.equal(run.responses[0].result.stopReason, 'end_turn');
});

test('a Buzz 1.x turn that posted a message is not asked, whatever it writes after', async () => {
  const posting = ['buzz__send', 'buzz__reply_in_subthread', 'buzz__edit'];
  const run = await runWithBuzz({
    prompts: posting.map(() => MENTION),
    reply: (res, n) => sse(res, n % 2 === 1 ? call(n, posting[(n - 1) / 2]) : text('Posted in the thread.'))
  });

  assert.equal(run.requests.length, 2 * posting.length);
  assert.deepEqual(run.posts, ['send', 'reply_in_subthread', 'edit']);
  assert.deepEqual(nudges(run.requests.at(-1)), []);
});

test('a reaction posts no message: the turn is asked, once, and may end without posting', async () => {
  const run = await runWithBuzz({
    // Said once, however many times buzz-acp's turns may be asked.
    env: { ACP_REPLY_NUDGES: '3' },
    prompts: [MENTION],
    reply: (res, n) => sse(res, n === 1 ? call(n, 'buzz__react') : text(n === 2 ? 'Thanks noted.' : 'No reply needed.'))
  });

  assert.equal(run.requests.length, 3);
  assert.equal(nudges(run.requests[2]).length, 1);
  assert.deepEqual(run.posts, ['react']);
  assert.equal(run.responses[0].result.stopReason, 'end_turn');
});

test('only a Buzz 1.x turn that waits for an answer is asked', async () => {
  const run = await runWithBuzz({
    prompts: [WAKE, GIVEN_AGAIN, STANDALONE, 'Hello, what can you do?'],
    reply: (res) => sse(res, text('All good.'))
  });

  assert.equal(run.requests.length, 4, 'one model call a turn');
  assert.deepEqual(nudges(run.requests.at(-1)), []);
});

test("a mention without Buzz's own send tool is not asked", async () => {
  const mcp = await startHttpMcp({ name: 'tasks' });
  try {
    const run = await runAdapter({ mcpServers: [mcp.entry], prompts: [MENTION], reply: (res) => sse(res, text('Green.')) });
    assert.equal(run.requests.length, 1);
  } finally {
    await mcp.close();
  }
});

test("Buzz 1.x's post ends the wrap-up of a stopped turn, so it is not posted twice", async () => {
  const run = await runWithBuzz({
    env: { ACP_MAX_ITERATIONS: '1' },
    prompts: [MENTION],
    reply: (res, n) => sse(res, n === 1 ? call(n, 'thread_read') : n === 2 ? call(n, 'buzz__send') : text('Sent.'))
  });

  assert.equal(run.responses[0].result.stopReason, 'max_turn_requests');
  assert.equal(run.requests.length, 2);
  assert.deepEqual(run.posts, ['send']);
});

/** The model refuses the first prompt and answers the second. */
const refuseThenAnswer = (res, n) => {
  if (n === 1) {
    res.writeHead(400);
    res.end('{"error":{"message":"bad request"}}');
  } else {
    sse(res, text('Fine.'));
  }
};

test('a failed turn is a JSON-RPC error for a client that asked for protocolVersion 1, and the session goes on', async () => {
  const run = await runAdapter({ protocolVersion: 1, prompts: ['First', 'Second'], reply: refuseThenAnswer });

  const [failed, next] = run.responses;
  assert.equal(failed.result, undefined);
  assert.equal(failed.error.code, -32603);
  assert.match(failed.error.message, /^DeepSeek API error \(HTTP 400\)/);
  const notice = run.notifications.find((n) => n.params.update?.content?.text.includes('Encountered an error'));
  assert.ok(notice, 'the notice still streams');
  assert.equal(next.result.stopReason, 'end_turn');
  assert.ok(!run.requests[1].messages.some((m) => m.content === 'First'), 'the failed turn was rolled back');
});

test('buzz-acp, which asks for protocolVersion 2, keeps stopReason error', async () => {
  const run = await runAdapter({ protocolVersion: 2, prompts: ['First'], reply: refuseThenAnswer });

  assert.equal(run.responses[0].error, undefined);
  assert.equal(run.responses[0].result.stopReason, 'error');
});
