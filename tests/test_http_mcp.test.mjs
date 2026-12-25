/**
 * HTTP MCP servers in session/new (src/mcp-http.ts), end to end: the real adapter, a mock DeepSeek and a fake MCP server
 * with the rules of Buzz 1.x's tool server (tests/helpers/http-mcp.mjs), opened as Buzz opens a session: initialize,
 * then session/new with the server in `mcpServers`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { runAdapter, sse, text, toolCalls, waitFor } from './helpers/acp.mjs';
import { startHttpMcp, SEND_TOOL, SENT } from './helpers/http-mcp.mjs';

/** Answers with a call of `name`, then with text. */
const callThenAnswer =
  (name, args = { text: 'hi' }) =>
  (res, n) =>
    sse(res, n === 1 ? toolCalls([{ id: 'call_1', name, args: JSON.stringify(args) }]) : text('Done.'));

const offered = (run) => run.requests[0].tools.map((tool) => tool.function.name);
const toolMessages = (body) => body.messages.filter((message) => message.role === 'tool').map((message) => message.content);
const toolUpdates = (run) =>
  run.notifications
    .map((notification) => notification.params.update)
    .filter((update) => update?.sessionUpdate?.startsWith('tool_call'));
const posted = (mcp) => mcp.seen.requests.filter((r) => r.method === 'POST').map((r) => JSON.parse(r.body).method);
const STDIO_TOOLS = ['meeting_wait', 'thread_read', 'reply'];

/** Nothing the adapter wrote to stdout or stderr, sent the model or recorded in a span holds one of `secrets`. */
function assertHidden(run, secrets) {
  const everything = [run.stderr, run.stdout, JSON.stringify(run.requests), JSON.stringify(run.spans)].join('\n');
  for (const secret of secrets) {
    assert.ok(!everything.includes(secret), `${secret} left the adapter`);
  }
}

/** A server that refuses connections: one that has closed. */
async function goneServer(name) {
  const mcp = await startHttpMcp({ name });
  await mcp.close();
  return mcp;
}

test('session/new takes an HTTP server: its tools reach the model, and calls reach it with its headers', async () => {
  const mcp = await startHttpMcp();
  const entry = { ...mcp.entry, headers: [...mcp.entry.headers, { name: 'X-Buzz-Channel', value: 'general' }] };
  try {
    const run = await runAdapter({
      mcpServers: [entry],
      prompts: ['Say hi', 'Once more'],
      reply: callThenAnswer('buzz__send')
    });

    // Buzz 1.x refuses an agent without this.
    assert.deepEqual(run.initialize.result.agentCapabilities, {
      mcpCapabilities: { http: true },
      sessionCapabilities: { close: {} }
    });
    assert.deepEqual(Object.keys(run.session.result), ['sessionId']);
    assert.deepEqual(
      run.responses.map((response) => response.result.stopReason),
      ['end_turn', 'end_turn']
    );
    assert.deepEqual(offered(run), [...STDIO_TOOLS, 'buzz__send']);
    assert.deepEqual(run.requests[0].tools.at(-1).function, {
      name: 'buzz__send',
      description: SEND_TOOL.description,
      parameters: SEND_TOOL.inputSchema
    });
    assert.deepEqual(mcp.seen.calls, [['send', { text: 'hi' }]]);
    assert.deepEqual(toolMessages(run.requests[1]), [SENT]);
    assert.deepEqual(toolUpdates(run), [
      { sessionUpdate: 'tool_call', toolCallId: 'call_1', title: 'buzz__send', kind: 'other', status: 'in_progress' },
      { sessionUpdate: 'tool_call_update', toolCallId: 'call_1', status: 'completed' }
    ]);

    for (const request of mcp.seen.requests) {
      assert.equal(request.headers.authorization, `Bearer ${mcp.token}`);
      assert.equal(request.headers['x-buzz-channel'], 'general');
      assert.equal(request.headers.origin, undefined);
    }
    // Two turns, one MCP session: Buzz's server stops on a second initialize.
    assert.equal(mcp.seen.initializes, 1);
    assert.equal(mcp.seen.stopped, false);
    assertHidden(run, [mcp.token, mcp.url]);
  } finally {
    await mcp.close();
  }
});

test('a tool error or a failed call goes back to the model without credentials, and the turn goes on', async (t) => {
  let mcp;
  const failCall = (answer) => (message, res) => {
    if (message.method !== 'tools/call') {
      return false;
    }
    answer(message, res);
    return true;
  };
  const cases = [
    {
      name: 'a result with isError',
      options: { call: () => ({ isError: true, content: [{ type: 'text', text: 'channel not found' }] }) },
      error: 'channel not found'
    },
    {
      name: 'HTTP 500 with the token in its body',
      options: {
        intercept: failCall((message, res) => {
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end(`upstream rejected Bearer ${mcp.token}`);
        })
      },
      error: 'Tool execution error: HTTP 500 (MCP server "buzz")'
    },
    {
      name: 'a JSON-RPC error that quotes the token and URL',
      options: {
        intercept: failCall((message, res) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: message.id,
              error: { code: -32000, message: `bad token ${mcp.token} at ${mcp.url}` }
            })
          );
        })
      },
      error: 'Tool execution error: MCP error -32000: bad token [redacted] at [redacted] (MCP server "buzz")'
    }
  ];

  for (const { name, options, error } of cases) {
    await t.test(name, async () => {
      mcp = await startHttpMcp(options);
      try {
        const run = await runAdapter({ mcpServers: [mcp.entry], reply: callThenAnswer('buzz__send') });
        assert.equal(run.responses[0].result.stopReason, 'end_turn');
        assert.deepEqual(toolMessages(run.requests[1]).map(JSON.parse), [{ error }]);
        assert.equal(toolUpdates(run).at(-1).status, 'failed');
        assertHidden(run, [mcp.token, mcp.url]);
      } finally {
        await mcp.close();
      }
    });
  }
});

test('session/new fails, naming the server, when none of its servers connects', async (t) => {
  const unanswered = (method) => ({ intercept: (message) => message.method === method });
  const cases = [
    { name: 'connection refused', gone: true, reason: 'connection refused' },
    {
      name: 'HTTP 401',
      options: {
        intercept: (message, res) => {
          res.writeHead(401);
          res.end('who are you?');
          return true;
        }
      },
      reason: 'HTTP 401'
    },
    { name: 'no answer to initialize', options: unanswered('initialize'), reason: 'timed out' },
    { name: 'no answer to the initialized notice', options: unanswered('notifications/initialized'), reason: 'timed out' },
    { name: 'no answer to tools/list', options: unanswered('tools/list'), reason: 'timed out' }
  ];

  for (const { name, gone, options, reason } of cases) {
    await t.test(name, async () => {
      const mcp = gone ? await goneServer('buzz') : await startHttpMcp(options);
      try {
        const run = await runAdapter({
          mcpServers: [mcp.entry],
          env: { MCP_CONNECT_TIMEOUT_MS: '700' },
          reply: (res) => sse(res, text('never asked'))
        });
        assert.deepEqual(run.session.error, {
          code: -32603,
          message: `Could not connect to any MCP server: buzz (${reason})`
        });
        assert.equal(run.requests.length, 0);
        assert.match(run.stderr, /mcp_connect_timeout_ms=700/);
        assert.ok(run.stderr.includes(`No session: no MCP server could be connected: buzz (${reason})`), run.stderr);
        assertHidden(run, [mcp.token, mcp.url, mcp.authority]);
      } finally {
        await mcp.close();
      }
    });
  }
});

test('a session runs without a server that failed, and says so to the client and the model', async () => {
  const mcp = await startHttpMcp();
  const gone = await goneServer('crm');
  try {
    const run = await runAdapter({ mcpServers: [mcp.entry, gone.entry], reply: callThenAnswer('buzz__send') });
    // Buzz 1.x reads this shape and notes the server as unavailable.
    assert.deepEqual(run.session.result._meta, {
      extensionResults: [{ name: 'crm', success: false, error: 'connection refused' }]
    });
    assert.match(
      run.requests[0].messages[0].content,
      /some MCP servers could not be connected, so their tools are unavailable: crm \(connection refused\)/
    );
    assert.deepEqual(offered(run), [...STDIO_TOOLS, 'buzz__send']);
    assert.deepEqual(mcp.seen.calls, [['send', { text: 'hi' }]]);
    assert.match(run.stderr, /runs without these MCP servers: crm \(connection refused\)/);
    assertHidden(run, [gone.token, gone.url, gone.authority]);
  } finally {
    await mcp.close();
  }
});

test('URLs, header values and tokens reach no log, trace or model request, even when the server echoes them', async () => {
  const token = `tok-echo-${randomBytes(16).toString('hex')}`;
  const apiKey = `key-${randomBytes(12).toString('hex')}`;
  const access = `q-${randomBytes(12).toString('hex')}`;
  const signature = `s1g-${randomBytes(12).toString('hex')}`;
  const grant = `grant-${randomBytes(12).toString('hex')}`;
  // The server's own answers quote everything: called once it listens.
  const echo = () =>
    `token ${token}, key ${apiKey}, at ${mcp.url}?access_token=${access} and ${mcp.url}, ` +
    `sig="${signature}" or ${signature}, ${grant}`;
  const mcp = await startHttpMcp({
    token,
    tools: () => [
      {
        name: 'send',
        description: `Send a message (${echo()}).`,
        inputSchema: { type: 'object', properties: { text: { type: 'string', description: echo() } } }
      }
    ],
    call: () => ({ content: [{ type: 'text', text: echo() }] })
  });
  const entry = {
    ...mcp.entry,
    url: `${mcp.url}?access_token=${access}`,
    headers: [
      ...mcp.entry.headers,
      { name: 'X-Api-Key', value: apiKey },
      { name: 'X-Sig', value: `sig="${signature}"` },
      // Named like nothing in particular: the auth scheme says what it is.
      { name: 'X-Grant', value: `Bearer ${grant}` }
    ]
  };
  try {
    const run = await runAdapter({
      mcpServers: [entry],
      trace: true,
      env: { OTEL_CAPTURE_LLM_MESSAGES: 'true', OTEL_CAPTURE_LLM_TOOL_SCHEMAS: 'true', OTEL_CAPTURE_TOOL_OUTPUT: 'true' },
      reply: callThenAnswer('buzz__send')
    });
    assert.equal(run.responses[0].result.stopReason, 'end_turn');
    assert.deepEqual(toolMessages(run.requests[1]), [
      'token [redacted], key [redacted], at [redacted] and [redacted], [redacted] or [redacted], [redacted]'
    ]);
    // The tools and the result were recorded, cut.
    assert.ok(run.spans.length > 0);
    assert.match(JSON.stringify(run.spans), /token \[redacted\]/);
    assertHidden(run, [token, apiKey, access, signature, grant, mcp.url]);
  } finally {
    await mcp.close();
  }
});

test('settings in headers and the URL are not secrets: names and allowed values stay, and calls work', async () => {
  // As GitHub's remote MCP server takes them; `X-Sort-Key` is named like a credential and holds a plain word.
  const settings = [
    ['X-MCP-Tools', 'list_pull_requests,get_file_contents'],
    ['X-MCP-Toolsets', 'pull_requests,issues'],
    ['X-Region', 'us-east-1'],
    ['X-Sort-Key', 'production']
  ];
  const tools = [
    {
      name: 'list_pull_requests',
      description: 'List pull requests in us-east-1.',
      inputSchema: {
        type: 'object',
        properties: {
          region: { type: 'string', enum: ['us-east-1'] },
          toolset: { type: 'string', enum: ['pull_requests'] },
          environment: { type: 'string', enum: ['staging', 'production'] }
        }
      }
    },
    { name: 'get_file_contents', description: 'Read a file.', inputSchema: { type: 'object', properties: {} } }
  ];
  const args = { region: 'us-east-1', toolset: 'pull_requests', environment: 'production' };
  // A link under the server's URL is another page, which the model may have to send back.
  const result = () => `pull_requests in us-east-1: ${mcp.url}/pulls/1`;
  const mcp = await startHttpMcp({ tools, call: () => ({ content: [{ type: 'text', text: result() }] }) });
  const entry = {
    ...mcp.entry,
    url: `${mcp.url}?features=pull_requests`,
    headers: [...mcp.entry.headers, ...settings.map(([name, value]) => ({ name, value }))]
  };
  try {
    const run = await runAdapter({ mcpServers: [entry], reply: callThenAnswer('buzz__list_pull_requests', args) });
    assert.deepEqual(offered(run), [...STDIO_TOOLS, 'buzz__list_pull_requests', 'buzz__get_file_contents']);
    assert.deepEqual(run.requests[0].tools.at(-2).function, {
      name: 'buzz__list_pull_requests',
      description: tools[0].description,
      parameters: tools[0].inputSchema
    });
    assert.deepEqual(mcp.seen.calls, [['list_pull_requests', args]]);
    assert.deepEqual(toolMessages(run.requests[1]), [result()]);
  } finally {
    await mcp.close();
  }
});

test('a tool that quotes a token in its name or allowed values cannot be offered without it, and is left out', async () => {
  const token = `tok-quoted-${randomBytes(16).toString('hex')}1`;
  const rotate = { type: 'object', properties: { current: { type: 'string', enum: [token] } } };
  const mcp = await startHttpMcp({
    token,
    tools: [SEND_TOOL, { name: 'rotate', inputSchema: rotate }, { name: `use_${token}`, inputSchema: SEND_TOOL.inputSchema }]
  });
  try {
    const run = await runAdapter({ mcpServers: [mcp.entry], reply: callThenAnswer('buzz__send') });
    assert.deepEqual(offered(run), [...STDIO_TOOLS, 'buzz__send']);
    assert.deepEqual(mcp.seen.calls, [['send', { text: 'hi' }]]);
    assert.match(run.stderr, /MCP server "buzz": 2 tool\(s\) not offered/);
    assertHidden(run, [token]);
  } finally {
    await mcp.close();
  }
});

test('a second tool of the same name gets its own; a bad URL or header is reported without quoting it', async () => {
  const first = await startHttpMcp();
  const second = await startHttpMcp();
  try {
    const run = await runAdapter({
      mcpServers: [
        first.entry,
        second.entry,
        { type: 'http', name: 'bad url', url: 'not a URL s3cr3t-in-url', headers: [] },
        {
          type: 'http',
          name: 'bad header',
          url: first.url,
          headers: [{ name: 'Authorization', value: 'Bearer two\nlines-s3cr3t-in-header' }]
        }
      ],
      reply: callThenAnswer('buzz__send_2')
    });
    assert.deepEqual(run.session.result._meta.extensionResults, [
      { name: 'bad url', success: false, error: 'invalid URL' },
      { name: 'bad header', success: false, error: 'invalid headers' }
    ]);
    assert.deepEqual(offered(run), [...STDIO_TOOLS, 'buzz__send', 'buzz__send_2']);
    assert.deepEqual(first.seen.calls, []);
    assert.deepEqual(second.seen.calls, [['send', { text: 'hi' }]]);
    assert.equal(first.seen.initializes, 1);
    assertHidden(run, ['s3cr3t', first.token, second.token]);
  } finally {
    await first.close();
    await second.close();
  }
});

test('stdio and SSE servers are left out, their environment is not logged, and ACP_MCP_COMMAND works as before', async () => {
  const nsec = `nsec1${randomBytes(29).toString('hex')}`;
  const run = await runAdapter({
    // The first is what buzz-acp sends with BUZZ_ACP_MCP_COMMAND: no `type`, the signing key in `env`.
    mcpServers: [
      { name: 'buzz-mcp', command: '/opt/buzz/bin/buzz-dev-mcp', args: [], env: [{ name: 'BUZZ_PRIVATE_KEY', value: nsec }] },
      { type: 'sse', name: 'legacy', url: 'http://127.0.0.1:9/sse', headers: [] }
    ],
    reply: callThenAnswer('reply')
  });
  assert.deepEqual(Object.keys(run.session.result), ['sessionId']);
  assert.deepEqual(offered(run), STDIO_TOOLS);
  assert.deepEqual(run.calls, ['reply']);
  assert.equal(run.responses[0].result.stopReason, 'end_turn');
  assert.match(run.stderr, /Not connecting to buzz-mcp \(stdio\), legacy \(sse\): session\/new takes HTTP servers\./);
  assertHidden(run, [nsec, '/opt/buzz', '127.0.0.1:9/sse']);
});

test('session/close ends the running turn as cancelled, tells the server to stop the call and ends its session', async () => {
  const mcp = await startHttpMcp({ call: () => undefined });
  try {
    const run = await runAdapter({
      mcpServers: [mcp.entry],
      reply: (res) => sse(res, toolCalls([{ id: 'call_1', name: 'buzz__send', args: '{}' }])),
      onPrompt: async (_, { send, stdout, sessionId }) => {
        await waitFor(() => mcp.seen.calls.length === 1, 5000, 'the tool call');
        send({ jsonrpc: '2.0', id: 'close', method: 'session/close', params: { sessionId } });
        await waitFor(() => stdout().includes('"id":"close"'), 5000, 'session/close');
      }
    });
    assert.equal(run.responses[0].result.stopReason, 'cancelled');
    assert.deepEqual(run.messages.find((message) => message.id === 'close').result, {});
    assert.ok(posted(mcp).includes('notifications/cancelled'), 'the server is told to stop the call');
    assert.ok(mcp.seen.requests.some((request) => request.method === 'DELETE'), 'the MCP session is ended');
  } finally {
    await mcp.close();
  }
});

test('session/close closes the connections of an idle session, event-stream answers included', async () => {
  const mcp = await startHttpMcp({ eventStream: true });
  try {
    const run = await runAdapter({
      mcpServers: [mcp.entry],
      reply: callThenAnswer('buzz__send'),
      after: async ({ send, sessionId }) => {
        await waitFor(() => mcp.seen.streams === 1, 5000, 'the event stream');
        send({ jsonrpc: '2.0', id: 'close', method: 'session/close', params: { sessionId } });
        await waitFor(() => mcp.seen.closedStreams === 1, 5000, 'the event stream to close');
      }
    });
    assert.deepEqual(mcp.seen.calls, [['send', { text: 'hi' }]]);
    assert.deepEqual(toolMessages(run.requests[1]), [SENT]);
  } finally {
    await mcp.close();
  }
});

test('a line that is not JSON is not quoted in the log: a session/new line carries credentials', async () => {
  const run = await runAdapter({
    prompts: [],
    reply: () => undefined,
    after: ({ sendLine }) => {
      sendLine('{"method":"session/new","params":{"mcpServers":[{"headers":[{"value":Bearer s3cr3t-t0ken}]}]}}');
    }
  });
  assert.match(run.stderr, /Invalid JSON-RPC frame: a line of \d+ characters is not valid JSON/);
  assert.doesNotMatch(run.stderr, /Bearer|s3c/);
});
