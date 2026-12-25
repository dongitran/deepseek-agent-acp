/**
 * mcp-http.ts — the HTTP MCP servers a client passes in session/new (ACP `mcpServers` of type `http`), such as the Buzz
 * tools server of Buzz 1.x. Each session has its own connections.
 *
 * - One `initialize` per server and session, never a second one: Buzz 1.x's server admits one MCP session per token and
 *   stops itself when another arrives (block/buzz-app, src-tauri/src/host_mcp.rs).
 * - A failure is described by its kind (HTTP status, network error code, timeout), and every header value and the URL
 *   are cut from error messages.
 * - In what a server sends the model, credentials and the URL quoted whole are redacted. Tool names, argument names and
 *   allowed values are never rewritten, since they go back to the server.
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ErrorCode, McpError, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { McpClient, toFunctionTool, type OpenAIFunctionTool } from './mcp-client.js';
import { PACKAGE_VERSION } from './package-info.js';

/** An entry of `mcpServers` with `type: "http"`, as received: `url` and `headers` are checked when it connects. */
export interface HttpMcpServer {
  name: string;
  url: unknown;
  headers: unknown;
}

export interface HttpMcpOptions {
  connectTimeoutMs: number;
  toolTimeoutMs: number;
}

/** A server that could not be connected, and why, in words that are safe to show. */
export interface McpFailure {
  name: string;
  reason: string;
}

/** A server's name as a log line shows it. */
function serverLabel(name: string): string {
  return name.replace(/\p{Cc}/gu, ' ').slice(0, 64);
}

export function describeFailures(failures: readonly McpFailure[]): string {
  return failures.map((failure) => `${serverLabel(failure.name)} (${failure.reason})`).join(', ');
}

/** Added to the system prompt of a session that opens without some of its servers, so the model can say so. */
export function mcpFailureNotice(failures: readonly McpFailure[]): string {
  if (failures.length === 0) {
    return '';
  }
  return (
    '\n\n[deepseek-agent-acp: some MCP servers could not be connected, so their tools are unavailable: ' +
    `${describeFailures(failures)}. Tell the person if they need them.]`
  );
}

/** The HTTP servers in session/new's `mcpServers`, and the rest (stdio, SSE), which the adapter leaves out. */
export function readMcpServers(value: unknown): { http: HttpMcpServer[]; skipped: string[] } {
  const http: HttpMcpServer[] = [];
  const skipped: string[] = [];
  for (const entry of Array.isArray(value) ? value : []) {
    const server = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
    const name = typeof server.name === 'string' && server.name ? server.name : 'unnamed';
    if (server.type === 'http') {
      http.push({ name, url: server.url, headers: server.headers });
    } else {
      // Only the name: a stdio server's command, arguments and environment can hold keys.
      skipped.push(`${serverLabel(name)} (${typeof server.type === 'string' ? serverLabel(server.type) : 'stdio'})`);
    }
  }
  return { http, skipped };
}

// ============================================================================
// Keeping credentials and the URL out of logs, traces and the model
// ============================================================================

/** Headers that say what is accepted or who is asking, not who may ask: their values are ordinary words. */
const PLAIN_HEADERS = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'cache-control',
  'connection',
  'content-type',
  'user-agent'
]);

/** A shorter value would cut pieces out of ordinary text. */
const MIN_SECRET_CHARS = 8;

/**
 * The last word of a header or query parameter name that holds a credential (`X-API-Key`, `access_token`, `authtoken`).
 * Other values are settings, such as GitHub's `X-MCP-Toolsets` or a region: a server's text may well quote them.
 */
const CREDENTIAL_WORD =
  /^(?:auth|authorization|bearer|jwt|key|pass|pat|pwd|sig|(?:access|api|app|auth|private|secret)key|\w*(?:cookie|credentials?|passwd|password|secret|signature|token))$/;

/** A value sent with an auth scheme is a credential whatever its header is called. */
const SCHEME_VALUE = /^\s*(?:apikey|basic|bearer|digest|token)\s+\S{8,}/i;

/** Long, with letters and digits: a generated key, not a word someone may also use as an allowed value. */
const TOKEN_SHAPE = /^(?=.*[a-z])(?=.*\d)\S{16,}$/i;

/** After a URL: what makes it the start of a longer link, which is another page, and not the URL itself. */
const URL_CONTINUES = String.raw`(?![\w~%-]|[./:][\w~%-])`;

function namesCredential(name: string): boolean {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    // A trailing version or hash size (`-v2`, `-256`) does not change what a header holds.
    .filter((word) => !/^v?\d*$/.test(word));
  return CREDENTIAL_WORD.test(words.at(-1) ?? '');
}

interface Redaction {
  /** Cut from descriptions and results: the credentials, and the URL where it stands whole. */
  content: Array<string | RegExp>;
  /** A tool that quotes one of these in a name or value is not offered: there it cannot be cut. */
  tokens: string[];
  /** Cut from error messages: every header value and part of the URL. */
  errors: string[];
}

function longestFirst(values: Iterable<string>): string[] {
  // Each also as JSON writes it: tool definitions and error results are searched as JSON text.
  const forms = [...values].flatMap((value) => [value, JSON.stringify(value).slice(1, -1)]);
  return [...new Set(forms)].filter((value) => value.length >= MIN_SECRET_CHARS).sort((a, b) => b.length - a.length);
}

function wholeUrl(url: string): RegExp {
  return new RegExp(url.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`) + URL_CONTINUES);
}

function redactionOf(server: HttpMcpServer): Redaction {
  const credentials: string[] = [];
  const settings: string[] = [];
  const urls: string[] = [];
  const addresses: string[] = [];
  for (const header of Array.isArray(server.headers) ? (server.headers as unknown[]) : []) {
    const { name, value } = (header ?? {}) as { name?: unknown; value?: unknown };
    if (typeof value !== 'string' || PLAIN_HEADERS.has(String(name).toLowerCase())) {
      continue;
    }
    const list = namesCredential(String(name)) || SCHEME_VALUE.test(value) ? credentials : settings;
    // The whole value and its pieces: a server may echo the token without its `Bearer `, or what follows `=` alone.
    for (const piece of [value, ...value.split(/[\s;,]+/)]) {
      list.push(piece, piece.slice(piece.indexOf('=') + 1).replace(/^"|"$/g, ''));
    }
  }
  if (typeof server.url === 'string') {
    addresses.push(server.url);
    try {
      const url = new URL(server.url);
      addresses.push(url.href, url.host, ...url.pathname.split('/').filter((s) => s.length >= 16));
      credentials.push(url.password);
      for (const [name, value] of url.searchParams) {
        (namesCredential(name) ? credentials : settings).push(value);
      }
      // A bare origin would also match every other page of it that a tool mentions.
      if (url.pathname !== '/' || url.search) {
        urls.push(server.url, url.href);
      }
      if (url.pathname !== '/') {
        urls.push(url.origin + url.pathname);
      }
    } catch {
      // Not a URL: the string itself is all there is to redact.
    }
  }
  return {
    content: [...longestFirst(urls).map(wholeUrl), ...longestFirst(credentials)],
    tokens: longestFirst(credentials).filter((value) => TOKEN_SHAPE.test(value)),
    errors: longestFirst([...credentials, ...settings, ...urls, ...addresses])
  };
}

function redact(text: string, secrets: ReadonlyArray<string | RegExp>): string {
  return secrets.reduce<string>((rest, secret) => rest.split(secret).join('[redacted]'), text);
}

/**
 * A tool as the model may see it. Only its prose (descriptions and titles) is cut: its name, argument names and allowed
 * values go back to the server as they are, so a tool that quotes a token in one of them is not offered (null).
 */
function withoutSecrets({ name, description, inputSchema }: Tool, redaction: Redaction): Tool | null {
  const text = JSON.stringify({ name, description, inputSchema }, (key, value: unknown) =>
    (key === 'description' || key === 'title') && typeof value === 'string' ? redact(value, redaction.content) : value
  );
  return redaction.tokens.some((token) => text.includes(token)) ? null : (JSON.parse(text) as Tool);
}

/** The code of a network failure (`fetch failed` carries it on its cause), such as ECONNREFUSED. */
function networkCode(err: unknown): string | undefined {
  const { code, cause } = (err ?? {}) as { code?: unknown; cause?: { code?: unknown } };
  const found = cause?.code ?? code;
  return typeof found === 'string' && /^[A-Z][A-Z0-9_]+$/.test(found) ? found : undefined;
}

const REQUEST_TIMEOUT_CODE: number = ErrorCode.RequestTimeout;

/**
 * A failed request by its kind. The SDK's and fetch's own messages quote URLs, headers and response bodies, so only a
 * server's JSON-RPC error message is passed on (and redacted by the caller).
 */
function describeFailure(err: unknown): string {
  if (err instanceof StreamableHTTPError) {
    return typeof err.code === 'number' && err.code > 0 ? `HTTP ${err.code.toString()}` : 'unexpected response';
  }
  if (err instanceof McpError) {
    return err.code === REQUEST_TIMEOUT_CODE ? 'timed out' : err.message;
  }
  const code = networkCode(err);
  if (code) {
    return code === 'ECONNREFUSED' ? 'connection refused' : `network error ${code}`;
  }
  const name = err instanceof Error ? err.name : '';
  return name === 'SyntaxError' || name.endsWith('ZodError') ? 'invalid response' : 'request failed';
}

function endpointOf(server: HttpMcpServer): { url: URL; headers: Headers } {
  let url: URL;
  try {
    url = new URL(String(server.url));
  } catch {
    throw new Error('invalid URL');
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) {
    throw new Error('invalid URL');
  }
  const headers = new Headers();
  try {
    for (const header of (server.headers ?? []) as Array<{ name: unknown; value: unknown }>) {
      if (typeof header.name !== 'string' || typeof header.value !== 'string') {
        throw new TypeError('not a string');
      }
      headers.append(header.name, header.value);
    }
  } catch {
    // Not the error fetch throws: it quotes the value.
    throw new Error('invalid headers');
  }
  return { url, headers };
}

async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new McpError(ErrorCode.RequestTimeout, 'timed out')), ms);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

// ============================================================================
// One server
// ============================================================================

/** More pages than any server has: a cursor that never ends must not hold a turn. */
const MAX_TOOL_PAGES = 50;

/** How long close() waits for a cancellation on its way, and for the server to end the MCP session. */
const CLOSE_TIMEOUT_MS = 2_000;

/** The SDK's transport, which also knows which cancellations it is still sending. */
class SessionTransport extends StreamableHTTPClientTransport {
  private readonly cancelling = new Set<Promise<unknown>>();

  override send(...args: Parameters<StreamableHTTPClientTransport['send']>): Promise<void> {
    const sent = super.send(...args);
    const [message] = args;
    if ('method' in message && message.method === 'notifications/cancelled') {
      const settled: Promise<unknown> = sent.catch(() => undefined).finally(() => this.cancelling.delete(settled));
      this.cancelling.add(settled);
    }
    return sent;
  }

  /**
   * Ends the MCP session: the cancellations first, since close() aborts whatever is still in flight and session/close
   * comes right after a cancel, then DELETE (405 from a server that keeps no session).
   */
  async end(): Promise<void> {
    await Promise.all(this.cancelling);
    await this.terminateSession();
  }
}

export class HttpMcpClient extends McpClient {
  private readonly redaction: Redaction;
  private readonly connectTimeoutMs: number;
  private session: SessionTransport | null = null;

  constructor(
    public readonly server: HttpMcpServer,
    options: HttpMcpOptions
  ) {
    super(serverLabel(server.name), [], { toolTimeoutMs: options.toolTimeoutMs });
    this.connectTimeoutMs = options.connectTimeoutMs;
    this.redaction = redactionOf(server);
  }

  /** Connects, initializes and lists the tools, all within the connect timeout. Throws an error that is safe to show. */
  async open(): Promise<void> {
    const { url, headers } = endpointOf(this.server);
    const transport = new SessionTransport(url, { requestInit: { headers } });
    const client = new Client({ name: 'deepseek-agent-acp-mcp', version: PACKAGE_VERSION }, { capabilities: {} });
    try {
      // The request timeout covers `initialize` alone; the deadline covers its notification and the tool list too.
      const tools = await within(
        this.connectTimeoutMs,
        client
          .connect(transport, { timeout: this.connectTimeoutMs })
          .then(() => this.fetchTools(client, AbortSignal.timeout(this.connectTimeoutMs)))
      );
      this.client = client;
      this.transport = transport;
      this.session = transport;
      this.isConnected = true;
      this.cachedTools = tools.map(toFunctionTool);
    } catch (err: unknown) {
      await client.close().catch(() => undefined);
      throw new Error(this.reasonOf(err));
    }
  }

  /** Nothing to do: the one connection is open()'s, and there is no second `initialize`. */
  override init(): Promise<void> {
    return Promise.resolve();
  }

  override async close(): Promise<void> {
    const session = this.session;
    this.session = null;
    if (session) {
      await within(CLOSE_TIMEOUT_MS, session.end()).catch(() => undefined);
    }
    await super.close();
  }

  protected override async fetchTools(client: Client, signal: AbortSignal): Promise<Tool[]> {
    if (!client.getServerCapabilities()?.tools) {
      return [];
    }
    const tools: Tool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page++) {
      const response = await client.listTools(cursor ? { cursor } : undefined, {
        signal,
        timeout: this.connectTimeoutMs
      });
      tools.push(...response.tools);
      cursor = response.nextCursor;
      if (!cursor) {
        break;
      }
    }
    // A description or schema is the server's text too, and reaches the model and the traces.
    const offered = tools.flatMap((tool) => withoutSecrets(tool, this.redaction) ?? []);
    if (offered.length < tools.length) {
      process.stderr.write(
        `[deepseek-acp:WARN] MCP server "${this.mcpCommand}": ${(tools.length - offered.length).toString()} tool(s) ` +
          'not offered, as they quote a token in a name or value.\n'
      );
    }
    return offered;
  }

  private reasonOf(err: unknown): string {
    return redact(describeFailure(err), this.redaction.errors).slice(0, 300);
  }

  protected override describeError(err: unknown): string {
    return `${this.reasonOf(err)} (MCP server "${this.mcpCommand}")`;
  }

  override async callTool(name: string, args: Record<string, unknown> = {}, signal?: AbortSignal): Promise<string> {
    return redact(await super.callTool(name, args, signal), this.redaction.content);
  }
}

// ============================================================================
// The servers of one session
// ============================================================================

/** What the model's API takes as a function name. */
const MAX_TOOL_NAME_CHARS = 64;

/** `<server>__<tool>`, as Buzz names its tools (`buzz__send`), with a number when two would be the same. */
function toolNameFor(server: string, tool: string, used: ReadonlySet<string>): string {
  const clean = (part: string): string => part.replace(/[^A-Za-z0-9_-]/g, '_');
  const base = `${clean(server).slice(0, 32)}__${clean(tool)}`.slice(0, MAX_TOOL_NAME_CHARS);
  let name = base;
  for (let n = 2; used.has(name); n++) {
    const suffix = `_${n.toString()}`;
    name = `${base.slice(0, MAX_TOOL_NAME_CHARS - suffix.length)}${suffix}`;
  }
  return name;
}

export class SessionMcpServers {
  /** Which server and tool each name of the last getTools() stands for. */
  private routes = new Map<string, { client: HttpMcpClient; tool: string }>();

  private constructor(
    private readonly clients: HttpMcpClient[],
    public readonly failures: McpFailure[]
  ) {}

  /** Connects to every server side by side; a server that fails is listed in `failures`. */
  static async connect(servers: HttpMcpServer[], options: HttpMcpOptions): Promise<SessionMcpServers> {
    const outcomes = await Promise.all(
      servers.map(async (server): Promise<HttpMcpClient | McpFailure> => {
        const client = new HttpMcpClient(server, options);
        try {
          await client.open();
          return client;
        } catch (err: unknown) {
          return { name: server.name, reason: err instanceof Error ? err.message : 'request failed' };
        }
      })
    );
    return new SessionMcpServers(
      outcomes.filter((outcome) => outcome instanceof HttpMcpClient),
      outcomes.filter((outcome): outcome is McpFailure => !(outcome instanceof HttpMcpClient))
    );
  }

  /** How many servers are connected. */
  get size(): number {
    return this.clients.length;
  }

  /**
   * Every server's tools, listed again (the last list of a server that does not answer), each under a name that no other
   * tool has, `taken` included. callTool() takes those names.
   */
  async getTools(taken: Iterable<string>, signal?: AbortSignal): Promise<OpenAIFunctionTool[]> {
    const lists = await Promise.all(this.clients.map((client) => client.getTools(signal)));
    const used = new Set(taken);
    const routes = new Map<string, { client: HttpMcpClient; tool: string }>();
    const tools = this.clients.flatMap((client, i) =>
      (lists[i] ?? []).map((tool) => {
        const name = toolNameFor(client.server.name, tool.function.name, used);
        used.add(name);
        routes.set(name, { client, tool: tool.function.name });
        return { ...tool, function: { ...tool.function, name } };
      })
    );
    this.routes = routes;
    return tools;
  }

  has(name: string): boolean {
    return this.routes.has(name);
  }

  /** The server and the server's own tool that `name` of the last getTools() stands for. */
  route(name: string): { server: string; tool: string } | undefined {
    const route = this.routes.get(name);
    return route && { server: route.client.server.name, tool: route.tool };
  }

  callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
    const route = this.routes.get(name);
    if (!route) {
      return Promise.resolve(JSON.stringify({ error: `MCP tool ${name} unavailable.` }));
    }
    return route.client.callTool(route.tool, args, signal);
  }

  async close(): Promise<void> {
    await Promise.allSettled(this.clients.map((client) => client.close()));
  }
}
