/**
 * A fake HTTP MCP server for tests, with the rules of Buzz 1.x's tool server (block/buzz-app 147bc99,
 * src-tauri/src/host_mcp.rs): POST only (GET and DELETE answer 405), JSON answers over connections that close, a bearer
 * token, the bound Host, no Origin header, one `initialize` per token (a second one stops the server) and the
 * Mcp-Session-Id it answered with on every later request. A refused request gets 404.
 */
import http from 'node:http';
import { randomBytes } from 'node:crypto';

export const SEND_TOOL = {
  name: 'send',
  description: 'Send a message.',
  inputSchema: { type: 'object', properties: { text: { type: 'string' } } }
};

export const SENT = `sent ${'ab'.repeat(32)} · buzz://message`;

const textResult = (text) => ({ content: [{ type: 'text', text }] });

/**
 * Options:
 * - `tools`: what tools/list answers, or a function that returns it.
 * - `call(name, args, server)`: the result of tools/call; `undefined` leaves the request unanswered.
 * - `intercept(message, res, server)`: true when it answered (or dropped) the message itself, for failures.
 * - `eventStream`: answer requests as server-sent events and keep a GET stream open, as many servers do.
 * - `token`: the bearer token it asks for.
 * Returns the server as session/new takes it (`entry`), what it saw, and close().
 */
export async function startHttpMcp({
  name = 'buzz',
  tools = [SEND_TOOL],
  call = () => textResult(SENT),
  intercept,
  eventStream = false,
  token = `tok-${randomBytes(24).toString('base64url')}`
} = {}) {
  const sessionId = randomBytes(16).toString('hex');
  const seen = { requests: [], calls: [], initializes: 0, stopped: false, streams: 0, closedStreams: 0 };
  let authority = '';

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      seen.requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      void answer(req, res, body);
    });
  });

  const status = (res, code) => {
    res.shouldKeepAlive = false;
    res.writeHead(code);
    res.end();
  };

  async function answer(req, res, body) {
    if (
      req.headers.host !== authority ||
      req.headers.origin !== undefined ||
      !req.url.startsWith('/mcp') ||
      req.headers.authorization !== `Bearer ${token}`
    ) {
      return status(res, 404);
    }
    if (req.method === 'GET' && eventStream) {
      seen.streams++;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.flushHeaders();
      res.on('close', () => seen.closedStreams++);
      return undefined;
    }
    if (req.method !== 'POST') {
      return status(res, 405);
    }
    if (!String(req.headers['content-type']).startsWith('application/json')) {
      return status(res, 415);
    }
    const message = JSON.parse(body);
    if (intercept?.(message, res, seen)) {
      return undefined;
    }
    if (req.headers['mcp-session-id'] === undefined) {
      if (message.method !== 'initialize') {
        return status(res, 404);
      }
      seen.initializes++;
      if (seen.initializes > 1) {
        // Two clients hold the token: the server stops.
        seen.stopped = true;
        status(res, 404);
        server.close();
        return undefined;
      }
    } else if (req.headers['mcp-session-id'] !== sessionId || seen.stopped) {
      return status(res, 404);
    }
    if (message.id === undefined) {
      return status(res, 202);
    }

    let result;
    if (message.method === 'initialize') {
      result = {
        protocolVersion: message.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name, version: '1' }
      };
    } else if (message.method === 'tools/list') {
      result = { tools: typeof tools === 'function' ? tools() : tools };
    } else if (message.method === 'tools/call') {
      seen.calls.push([message.params.name, message.params.arguments]);
      result = await call(message.params.name, message.params.arguments, { res, message });
      if (result === undefined) {
        return undefined;
      }
    } else if (message.method === 'ping') {
      result = {};
    }
    const reply =
      result === undefined
        ? { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `No method ${message.method}` } }
        : { jsonrpc: '2.0', id: message.id, result };
    res.shouldKeepAlive = false;
    res.writeHead(200, {
      'Content-Type': eventStream ? 'text/event-stream' : 'application/json',
      ...(message.method === 'initialize' ? { 'Mcp-Session-Id': sessionId } : {})
    });
    res.end(eventStream ? `event: message\ndata: ${JSON.stringify(reply)}\n\n` : JSON.stringify(reply));
    return undefined;
  }

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  authority = `127.0.0.1:${server.address().port}`;
  const url = `http://${authority}/mcp`;
  const close = () =>
    new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return {
    url,
    token,
    authority,
    entry: { type: 'http', name, url, headers: [{ name: 'Authorization', value: `Bearer ${token}` }] },
    seen,
    close
  };
}
