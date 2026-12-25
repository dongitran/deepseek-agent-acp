#!/usr/bin/env node
/**
 * index.ts — Native Agent Client Protocol (ACP) Adapter for DeepSeek reasoning and chat models.
 * Implements:
 * - Line-delimited JSON-RPC over stdin/stdout (initialize, session/new, session/cancel, session/prompt, session/close).
 * - Stdio hygiene (all logging redirected to stderr; stdout strictly reserved for JSON-RPC).
 * - In-memory secret loading and sanitization (strips API key from process.env immediately).
 * - Safe stream parsing and synthetic error injection on token limit truncation (finish_reason === 'length').
 * - Transactional state checkpointing and rollback on session/cancel.
 * - A model call that fails before any of its text was streamed (HTTP 408/429/5xx, a lost connection, no answer in
 *   time) is sent again, up to DEEPSEEK_MAX_RETRIES times (src/model-retry.ts).
 * - A request DeepSeek holds in its queue with keep-alive comments is cut at DEEPSEEK_FIRST_EVENT_TIMEOUT_MS
 *   (src/sse-parser.ts); with DEEPSEEK_FALLBACK_MODEL it goes to that model, and so do the next calls while the
 *   primary cools down (src/model-route.ts).
 * - Steered messages wait for the next model call and go in right before it, never between an answer's tool calls and
 *   their results.
 * - Dynamic iteration limits and circuit breaker (abort when one tool fails the same way twice in a row, or after 5
 *   tool errors in a row), then a wrap-up in which the model tells the person why the turn stopped (src/turn-stop.ts).
 * - Full Model Context Protocol (MCP) tool execution, each tool call reported as ACP tool_call / tool_call_update: the
 *   stdio server of ACP_MCP_COMMAND, and the HTTP servers a session/new passes (src/mcp-http.ts).
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import readline from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { format } from 'node:util';
import {
  DEFAULT_FINISH_GRACE_MS,
  FirstEventTimeoutError,
  StreamAccumulator,
  parseSSEStream,
  type StreamEnd,
  type StreamStats
} from './sse-parser.js';
import { McpClient, type OpenAIFunctionTool } from './mcp-client.js';
import { SessionMcpServers, describeFailures, mcpFailureNotice, readMcpServers } from './mcp-http.js';
import { PACKAGE_VERSION } from './package-info.js';
import { awaitsBuzzReply, postsBuzzMessage } from './buzz-app.js';
import {
  DEFAULT_MODEL,
  PRESERVED_DEEPSEEK_CONFIG,
  apiKeyProblem,
  describeReasoning,
  quotesApiKey,
  resolveBaseUrl,
  resolveFallbackModel,
  resolveFirstEventTimeoutMs,
  resolveIterationLimit,
  resolveMaxRetries,
  resolveMcpConnectTimeoutMs,
  resolveReasoningParams,
  resolveReplyNudges,
  resolveRequestTimeoutMs,
  resolveToolTimeoutMs,
  resolveWrapupIterations
} from './config.js';
import {
  ApiKeyError,
  ModelEmptyStreamError,
  ModelHttpError,
  ModelTimeoutError,
  isApiKeyError,
  isRetryableModelError,
  isStall,
  retryDelayMs
} from './model-retry.js';
import { ModelRouter } from './model-route.js';
import {
  extractPostedEventId,
  initTelemetry,
  redactSecrets,
  registerSecret,
  parseNostrContext,
  type LlmSpanHandle,
  type LlmSpanOptions,
  type TelemetryService,
  type TurnSpanHandle
} from './telemetry.js';
import { describeTraceSettings, resolveTraceSettings } from './trace-config.js';
import {
  ToolErrorBreaker,
  breakerStop,
  describeBreakerRule,
  describeTurnStop,
  isRepeatOfFailedCall,
  mentionNudgeNotice,
  refusedToolError,
  replyNudgeNotice,
  stopMessageOf,
  stopReasonOf,
  wrapupNotice,
  type TurnStop
} from './turn-stop.js';
import type {
  ChatMessage,
  JSONRPCRequest,
  JSONRPCResponse,
  JSONRPCNotification,
  ToolCall
} from './types.js';

// ============================================================================
// 1. STDIO HYGIENE
// Redirect all console output to process.stderr so process.stdout is 100%
// dedicated to ACP JSON-RPC frames. Any stray write to stdout corrupts JSON-RPC.
// ============================================================================
const originalStdoutWrite = process.stdout.write.bind(process.stdout);
const originalStderrWrite = process.stderr.write.bind(process.stderr);

// eslint-disable-next-line no-console
console.log = (...args: unknown[]) => {
  originalStderrWrite(`[deepseek-acp:INFO] ${format(...args)}\n`);
};
// eslint-disable-next-line no-console
console.info = console.log;
console.warn = (...args: unknown[]) => {
  originalStderrWrite(`[deepseek-acp:WARN] ${format(...args)}\n`);
};
console.error = (...args: unknown[]) => {
  originalStderrWrite(`[deepseek-acp:ERROR] ${format(...args)}\n`);
};

// ============================================================================
// 2. SECRET LOADING & IN-MEMORY SANITIZATION
// Loads key into in-memory constant and immediately deletes environment variables.
// ============================================================================
export function loadSecretKey(secretsPath = '/run/agent-secrets/env'): string {
  // Trimmed, as a key from the secrets file is: a line break after the key in an env file is not part of it.
  let key = (process.env.DEEPSEEK_API_KEY ?? process.env.DEEPSEEK_AUTH_TOKEN ?? '').trim();
  if (!key && fs.existsSync(secretsPath)) {
    try {
      const fileData = fs.readFileSync(secretsPath, 'utf-8');
      for (const line of fileData.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) {
          continue;
        }
        const [k, ...vParts] = trimmed.split('=');
        const v = vParts.join('=');
        if (k && (k.toUpperCase().startsWith('DEEPSEEK_') || k.toUpperCase() === 'API_KEY')) {
          key = Buffer.from(v, 'base64').toString('utf-8').trim();
          if (key) {
            break;
          }
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`Could not read ${secretsPath}: ${msg}`);
    }
  }

  // Delete secret keys from environment immediately (in-memory sanitization)
  delete process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_AUTH_TOKEN;
  delete process.env.DEEPSEEK_TOKEN;
  delete process.env.DEEPSEEK_SECRET;
  // Default-deny: any DEEPSEEK_* variable that is not a documented setting could be a secret.
  for (const envKey of Object.keys(process.env)) {
    if (/^DEEPSEEK_/i.test(envKey) && !PRESERVED_DEEPSEEK_CONFIG.has(envKey)) {
      delete process.env[envKey];
    }
  }

  return key;
}

const DEEPSEEK_API_KEY = loadSecretKey();
// Null when the key can be sent; otherwise every model call fails with this, and the key goes nowhere.
const API_KEY_PROBLEM = apiKeyProblem(DEEPSEEK_API_KEY);
if (!DEEPSEEK_API_KEY) {
  console.warn('DEEPSEEK_API_KEY is not set. Ensure secrets are provided in environment or secrets file.');
} else if (API_KEY_PROBLEM !== null) {
  console.warn(API_KEY_PROBLEM);
}
registerSecret(DEEPSEEK_API_KEY);

// OpenTelemetry & Arize Phoenix Telemetry Service. What it records beyond 0.3.0 is opt-in (src/trace-config.ts).
const TRACE = resolveTraceSettings(process.env);
const telemetryService: TelemetryService | null = initTelemetry({
  secrets: DEEPSEEK_API_KEY ? [DEEPSEEK_API_KEY] : [],
  trace: TRACE.settings
});

// Configuration
const ENDPOINT = resolveBaseUrl(process.env);
const MODEL = process.env.DEEPSEEK_MODEL ?? DEFAULT_MODEL;
const TEMPERATURE = parseFloat(process.env.DEEPSEEK_TEMPERATURE ?? '0.0');
const MCP_COMMAND = process.env.ACP_MCP_COMMAND ?? process.env.BUZZ_ACP_MCP_COMMAND ?? 'buzz-dev-mcp';

// Resolved once at start-up (after the secret purge, so every setting listed in PRESERVED_DEEPSEEK_CONFIG is intact).
const REASONING = resolveReasoningParams(process.env);
const ITERATION_LIMIT = resolveIterationLimit(process.env, MODEL);
const REQUEST_TIMEOUT = resolveRequestTimeoutMs(process.env);
const FIRST_EVENT_TIMEOUT = resolveFirstEventTimeoutMs(process.env);
const FALLBACK = resolveFallbackModel(process.env, MODEL);
const MAX_RETRIES = resolveMaxRetries(process.env);
const WRAPUP = resolveWrapupIterations(process.env);
const REPLY_NUDGES = resolveReplyNudges(process.env);
const TOOL_TIMEOUT = resolveToolTimeoutMs(process.env);
const MCP_CONNECT_TIMEOUT = resolveMcpConnectTimeoutMs(process.env);
for (const warning of [
  ...REASONING.warnings,
  ...ITERATION_LIMIT.warnings,
  ...REQUEST_TIMEOUT.warnings,
  ...FIRST_EVENT_TIMEOUT.warnings,
  ...FALLBACK.warnings,
  ...MAX_RETRIES.warnings,
  ...WRAPUP.warnings,
  ...REPLY_NUDGES.warnings,
  ...TOOL_TIMEOUT.warnings,
  ...MCP_CONNECT_TIMEOUT.warnings
]) {
  console.warn(warning);
}
if (ENDPOINT.refusal !== null) {
  console.error(`${ENDPOINT.refusal} Every model call fails until it is changed.`);
}
console.info(
  `[config] model=${MODEL} thinking=${describeReasoning(REASONING.params)} ` +
    `max_iterations=${ITERATION_LIMIT.limit.toString()} (${ITERATION_LIMIT.source}) ` +
    `request_timeout_ms=${REQUEST_TIMEOUT.timeoutMs.toString()} ` +
    `first_event_timeout_ms=${FIRST_EVENT_TIMEOUT.timeoutMs.toString()} fallback_model=${FALLBACK.model ?? 'none'} ` +
    `max_retries=${MAX_RETRIES.retries.toString()} ` +
    `wrapup_iterations=${WRAPUP.iterations.toString()} reply_nudges=${REPLY_NUDGES.nudges.toString()} ` +
    `tool_timeout_ms=${TOOL_TIMEOUT.timeoutMs.toString()} ` +
    `mcp_connect_timeout_ms=${MCP_CONNECT_TIMEOUT.timeoutMs.toString()}`
);
// The trace settings matter only when spans are exported (an OTLP endpoint is set).
if (telemetryService) {
  for (const warning of TRACE.warnings) {
    console.warn(warning);
  }
  console.info(`[config] tracing ${describeTraceSettings(TRACE.settings)}`);
}

/** What the model had answered when its stream stopped half-way; nothing when nothing had arrived. */
function recordPartialAnswer(llmSpan: LlmSpanHandle | undefined, partial: StreamAccumulator | null): void {
  if (partial && (partial.content || partial.toolCalls.length > 0)) {
    llmSpan?.recordOutput({ content: partial.content || null, tool_calls: partial.toolCalls });
  }
}

// ============================================================================
// 3. PROMPT ADAPTATION LAYER
// ============================================================================
function adaptSystemPrompt(rawPrompt: string, model: string): string {
  let prompt = rawPrompt
    .replace(/\/home\/agent\/\.claude[a-zA-Z0-9_/.-]*/g, '')
    .replace(/CLAUDE\.md/g, 'AGENTS.md')
    .replace(/claude-agent-acp/g, 'deepseek-agent-acp')
    .replace(/MAX_THINKING_TOKENS[^\n]*/g, '')
    .replace(/Use the `Skill tool`[^\n]*/g, 'Consult domain instructions when available.')
    .replace(/Claude Code/g, 'DeepSeek Autonomous Engine')
    .trim();

  if (model.includes('reasoner') || model.includes('r1')) {
    prompt += `\n\n[SYSTEM ADAPTATION: DEEPSEEK-R1 ENFORCEMENT]
- Be concise and direct in your reasoning. Avoid repetitive philosophical deliberation.
- Do not invent tools. Use ONLY the provided tools.
- Structure your final response using clean GitHub-flavored Markdown.`;
  }
  return prompt;
}

function getSystemPrompt(model: string): string {
  const filePath = process.env.ACP_SYSTEM_PROMPT_FILE ?? process.env.BUZZ_ACP_SYSTEM_PROMPT_FILE ?? './system-prompt.md';
  let raw = 'You are an autonomous AI software engineer.';
  if (fs.existsSync(filePath)) {
    try {
      raw = fs.readFileSync(filePath, 'utf-8');
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      console.warn(`Could not read system prompt file: ${msg}`);
    }
  }
  return adaptSystemPrompt(raw, model);
}

// ============================================================================
// 4. SESSION & TRANSACTIONAL STATE MANAGER
// ============================================================================
class Session {
  public sessionId: string;
  public messages: ChatMessage[];
  public checkpoint: ChatMessage[];
  public abortController: AbortController | null = null;
  public activePromptId: string | number | null = null;
  public activeTurnHandle: TurnSpanHandle | null = null;
  /** Steered messages of the running turn that no model call has seen yet (flushSteers). */
  public pendingSteers: ChatMessage[] = [];
  /** The HTTP MCP servers of its session/new; null when it passed none. */
  public readonly mcp: SessionMcpServers | null;

  constructor(sessionId: string, mcp: SessionMcpServers | null = null) {
    this.sessionId = sessionId;
    this.mcp = mcp;
    const sysPrompt = getSystemPrompt(MODEL) + mcpFailureNotice(mcp?.failures ?? []);
    this.messages = [{ role: 'system', content: sysPrompt }];
    this.checkpoint = [{ role: 'system', content: sysPrompt }];
  }

  takeSnapshot(): void {
    this.checkpoint = JSON.parse(JSON.stringify(this.messages)) as ChatMessage[];
  }

  commit(): void {
    this.checkpoint = JSON.parse(JSON.stringify(this.messages)) as ChatMessage[];
  }

  rollback(): void {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.pendingSteers = [];
    this.messages = JSON.parse(JSON.stringify(this.checkpoint)) as ChatMessage[];
    console.info(`[TRANSACTION] Rolled back session ${this.sessionId} to previous checkpoint.`);
  }
}

// ============================================================================
// 5. ACP PROTOCOL ENGINE
// ============================================================================
const sessions = new Map<string, Session>();
let sessionCount = 0;
/** The protocolVersion the client asked for in initialize: it decides how a failed turn is answered. */
let clientProtocolVersion: unknown;

/** A counter too: session/new calls wait on their MCP servers side by side, and two can come in one millisecond. */
function nextSessionId(): string {
  sessionCount++;
  return `session-${Date.now().toString()}-${sessionCount.toString()}`;
}
const mcpClient = new McpClient(MCP_COMMAND, [], { toolTimeoutMs: TOOL_TIMEOUT.timeoutMs });
/** Which model each attempt goes to (src/model-route.ts): one per process, since every session asks the same model. */
const router = new ModelRouter(MODEL, FALLBACK.model);

// Initialize MCP client in background
mcpClient.init().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.warn(`MCP client initial connection failed: ${msg}. Will retry on tool access.`);
});

function sendRpc(obj: JSONRPCRequest | JSONRPCResponse | JSONRPCNotification): void {
  originalStdoutWrite(`${JSON.stringify(obj)}\n`);
}

function sendResponse(id?: string | number, result?: unknown, error?: { code: number; message: string; data?: unknown }): void {
  if (id === undefined || id === null) {
    return;
  }
  const res: JSONRPCResponse = { jsonrpc: '2.0', id };
  if (error) {
    res.error = error;
  } else {
    res.result = result !== undefined ? result : {};
  }
  sendRpc(res);
}

function sendNotification(method: string, params: Record<string, unknown>): void {
  sendRpc({ jsonrpc: '2.0', method, params });
}

/**
 * Text and reasoning go out as ACP's `agent_message_chunk` and `agent_thought_chunk`: a client, Buzz 1.x among them,
 * reads only `params.update`. The chunks with one `messageId` are one message.
 */
function sendChunk(
  sessionId: string,
  sessionUpdate: 'agent_message_chunk' | 'agent_thought_chunk',
  messageId: string,
  text: string
): void {
  sendNotification('session/update', {
    sessionId,
    update: { sessionUpdate, messageId, content: { type: 'text', text } }
  });
}

/** A notice of the adapter's own: a message of its own, so a client does not run it into the model's text. */
function sendNotice(sessionId: string, text: string): void {
  sendChunk(sessionId, 'agent_message_chunk', randomUUID(), text);
}

/**
 * Handle incoming ACP JSON-RPC message.
 */
async function handleRpcMessage(rpc: JSONRPCRequest): Promise<void> {
  if (!rpc || typeof rpc !== 'object') {
    return;
  }
  const { id, method, params } = rpc;

  try {
    switch (method) {
      case 'initialize': {
        clientProtocolVersion = params?.protocolVersion;
        sendResponse(id, {
          protocolVersion: 1,
          agentInfo: {
            name: 'deepseek-agent-acp',
            version: PACKAGE_VERSION
          },
          // Buzz 1.x runs only an agent with HTTP MCP: its own tools come that way.
          agentCapabilities: {
            mcpCapabilities: { http: true },
            sessionCapabilities: { close: {} }
          },
          capabilities: {
            streaming: true,
            tools: true,
            sessionCancellation: true
          },
          _meta: {
            steering: {
              supported: true
            }
          }
        });
        break;
      }

      case 'session/new': {
        await handleSessionNew(id, params);
        break;
      }

      case 'session/close': {
        await handleSessionClose(id, params);
        break;
      }

      case 'session/cancel': {
        const sessionId = params?.sessionId as string | undefined;
        const session = sessionId ? sessions.get(sessionId) : undefined;
        if (session) {
          session.rollback();
          sendResponse(id, { cancelled: true });
        } else {
          sendResponse(id, { cancelled: false, reason: 'Session not found' });
        }
        break;
      }

      case 'session/prompt': {
        await handleSessionPrompt(id, params);
        break;
      }

      case '_session/steering': {
        handleSessionSteering(id, params);
        break;
      }

      default: {
        console.warn(`Unhandled method: ${method}`);
        if (id !== undefined && id !== null) {
          sendResponse(id, null, {
            code: -32601,
            message: `Method not found: ${method}`
          });
        }
        break;
      }
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Error handling method ${method}: ${msg}`);
    if (id !== undefined && id !== null) {
      // Not -32000: ACP reads that code as "sign in first".
      sendResponse(id, null, {
        code: -32603,
        message: msg
      });
    }
  }
}

/**
 * session/new. The HTTP servers in `mcpServers` are connected before the session is answered, and their tools are offered
 * next to those of ACP_MCP_COMMAND. Other servers (stdio, SSE) are not connected to. A server that fails is reported
 * (`_meta.extensionResults`, which Buzz 1.x shows its owner) and the session runs without it; when none of them connects
 * there is no session.
 */
async function handleSessionNew(id?: string | number, params?: Record<string, unknown>): Promise<void> {
  const sessionId = (params?.sessionId as string) || nextSessionId();
  const { http, skipped } = readMcpServers(params?.mcpServers);
  if (skipped.length > 0) {
    console.info(`[MCP] Not connecting to ${skipped.join(', ')}: session/new takes HTTP servers.`);
  }

  let mcp: SessionMcpServers | null = null;
  if (http.length > 0) {
    mcp = await SessionMcpServers.connect(http, {
      connectTimeoutMs: MCP_CONNECT_TIMEOUT.timeoutMs,
      toolTimeoutMs: TOOL_TIMEOUT.timeoutMs
    });
    const failed = describeFailures(mcp.failures);
    if (mcp.size === 0) {
      console.warn(`[MCP] No session: no MCP server could be connected: ${failed}`);
      // Not -32000: ACP reads that code as "sign in first".
      sendResponse(id, null, { code: -32603, message: `Could not connect to any MCP server: ${failed}` });
      return;
    }
    if (failed) {
      console.warn(`[MCP] Session ${sessionId} runs without these MCP servers: ${failed}`);
    }
    console.info(`[MCP] Session ${sessionId}: connected to ${mcp.size.toString()} HTTP MCP server(s).`);
  }

  // Nothing is awaited between here and the answer: without HTTP servers, session/new answers at once, as it did.
  const replaced = sessions.get(sessionId)?.mcp;
  sessions.set(sessionId, new Session(sessionId, mcp));
  void replaced?.close();
  const failures = mcp?.failures ?? [];
  sendResponse(id, {
    sessionId,
    ...(failures.length > 0
      ? {
          _meta: {
            extensionResults: failures.map(({ name, reason }) => ({ name, success: false, error: reason }))
          }
        }
      : {})
  });
}

/** session/close: the running turn ends as for session/cancel, then the session and its MCP connections are dropped. */
async function handleSessionClose(id?: string | number, params?: Record<string, unknown>): Promise<void> {
  const sessionId = params?.sessionId as string | undefined;
  const session = sessionId ? sessions.get(sessionId) : undefined;
  if (session) {
    sessions.delete(session.sessionId);
    if (session.abortController) {
      session.rollback();
    }
    await session.mcp?.close();
  }
  sendResponse(id, {});
}

/** The tools of one turn: those of ACP_MCP_COMMAND, then those of the session's HTTP servers. */
async function turnTools(session: Session, signal: AbortSignal): Promise<OpenAIFunctionTool[]> {
  const tools = await mcpClient.getTools(signal);
  if (!session.mcp) {
    return tools;
  }
  const taken = tools.map((tool) => tool.function.name);
  return [...tools, ...(await session.mcp.getTools(taken, signal))];
}

/**
 * Extract clean prompt text from ACP params supporting string, ContentBlock[], or nested structures.
 */
export function extractPromptText(params?: Record<string, unknown>): string {
  if (!params) {
    return '';
  }
  const prompt = params.prompt ?? params.message ?? params.text;
  if (typeof prompt === 'string') {
    return prompt;
  }
  if (Array.isArray(prompt)) {
    return prompt
      .map((block: unknown) => {
        if (typeof block === 'string') {
          return block;
        }
        if (block && typeof block === 'object') {
          const rec = block as Record<string, unknown>;
          if (typeof rec.text === 'string') {
            return rec.text;
          }
          if (typeof rec.content === 'string') {
            return rec.content;
          }
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (prompt && typeof prompt === 'object') {
    const rec = prompt as Record<string, unknown>;
    if (typeof rec.text === 'string') {
      return rec.text;
    }
    if (typeof rec.content === 'string') {
      return rec.content;
    }
  }
  return '';
}

// ============================================================================
// 5.1 ONE TURN, STEP BY STEP
// A turn is model calls (callModel) and the tool calls each answer asks for (executeToolCalls), until the model answers
// without a tool call, the circuit breaker trips, or the iteration limit is reached.
// ============================================================================

/** What the steps of one turn share: the request being answered, its session, its trace and its cancel signal. */
interface TurnContext {
  id: string | number | undefined;
  sessionId: string;
  session: Session;
  turnHandle: TurnSpanHandle | undefined;
  /**
   * The turn's own cancel signal, kept here once: session/cancel aborts it and then clears `session.abortController`,
   * so a step that read the controller later would find no signal at all and run on uncancelled.
   */
  signal: AbortSignal;
}

/** One model call's answer: what streamed in, the assistant message built from it, and its LLM span, still open. */
interface ModelAnswer {
  accumulator: StreamAccumulator;
  assistantMsg: ChatMessage;
  llmSpan: LlmSpanHandle | undefined;
}

/** session/cancel aborts the turn's controller and clears it. */
function wasCancelled(session: Session): boolean {
  return Boolean(session.abortController?.signal?.aborted) || !session.abortController;
}

/** A cancelled turn makes no further call. */
function throwIfCancelled(session: Session): void {
  if (wasCancelled(session)) {
    throw new Error('Turn was aborted by cancellation signal.');
  }
}

/**
 * Steered messages go into the history here, right before a model call (or when a stopped turn is committed), never
 * when they arrive: a steer usually comes while a tool call runs, and between an answer's tool_calls and their results
 * it makes a history the DeepSeek API refuses (HTTP 400 "An assistant message with 'tool_calls' must be followed by
 * tool messages responding to each 'tool_call_id'").
 */
function flushSteers(session: Session): void {
  session.messages.push(...session.pendingSteers.splice(0));
}

/**
 * One model call: a streamed chat-completions request on the session's messages (streamModelAnswer), sent again up to
 * DEEPSEEK_MAX_RETRIES times after a failure that may pass (src/model-retry.ts) when none of its text or reasoning had
 * reached the client. A retry repeats nothing: what a failed attempt returned was never applied (its tool calls run
 * only after its stream has ended), so the retry sends exactly the same messages. Each attempt has an LLM span of its
 * own; a retry's says `deepseek.retry`. A cancel during the wait before a retry ends the wait at once.
 * A stall (the model never started) sends the next attempt to DEEPSEEK_FALLBACK_MODEL at once, and every call to it
 * while the primary model cools down (src/model-route.ts); any other failure is sent to the same model after a wait.
 * Throws what the last attempt threw: the key is missing, the API refuses the request, the stream breaks or times out,
 * or the turn is cancelled.
 */
async function callModel(
  ctx: TurnContext,
  tools: OpenAIFunctionTool[],
  iteration: number,
  options?: LlmSpanOptions
): Promise<ModelAnswer> {
  const maxRetries = MAX_RETRIES.retries;
  // The model the previous attempt of this call stalled on, if it stalled.
  let stalledOn: string | null = null;
  for (let retry = 0; ; retry++) {
    const route = router.route(Date.now(), stalledOn);
    const llmSpan = ctx.turnHandle?.startLlmSpan(route.model, iteration, {
      ...options,
      ...(retry > 0 ? { retry } : {}),
      fallback: route.fallback
    });
    const progress = { streamed: false };
    try {
      const firstEventTimeoutMs = router.firstEventTimeoutMs(route, FIRST_EVENT_TIMEOUT.timeoutMs);
      const answer = await streamModelAnswer(ctx, tools, llmSpan, progress, route.model, firstEventTimeoutMs);
      if (router.noteAnswer(route.model)) {
        console.info(`[FALLBACK] ${MODEL} answered again: calls go back to it from ${FALLBACK.model ?? ''}.`);
      }
      return answer;
    } catch (err: unknown) {
      if (wasCancelled(ctx.session)) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      // An HTTP error closed its attempt's span already; any other failure left it open (what had streamed is on it).
      if (!(err instanceof ModelHttpError)) {
        llmSpan?.end(undefined, msg);
      }
      stalledOn = isStall(err) ? route.model : null;
      const cooldownMs = stalledOn ? router.noteStall(stalledOn, Date.now()) : 0;
      if (cooldownMs > 0) {
        console.warn(
          `[FALLBACK] ${MODEL} stalled (${msg}); calls go to ${FALLBACK.model ?? ''} for the next ` +
            `${(cooldownMs / 1000).toString()} s.`
        );
      }
      if (progress.streamed || retry >= maxRetries || !isRetryableModelError(err)) {
        throw err;
      }
      // A stall goes to the other model's queue at once; anything else waits before the same model again.
      const next = router.route(Date.now(), stalledOn);
      const delayMs = next.model === route.model ? retryDelayMs(retry + 1) : 0;
      console.warn(
        `[RETRY] Session ${ctx.sessionId}: model call ${iteration.toString()} failed before any of its text was ` +
          `streamed (${msg}); sending it to ${next.model} ${delayMs > 0 ? `again in ${delayMs.toString()} ms` : 'at once'} ` +
          `(retry ${(retry + 1).toString()} of ${maxRetries.toString()}).`
      );
      if (delayMs > 0) {
        await sleep(delayMs, undefined, { signal: ctx.signal });
      }
    }
  }
}

/** How a stream that was not plain went, for the log: why it ended. */
const STREAM_ENDS: Record<StreamEnd, string> = {
  done: 'it ended with [DONE]',
  server_close: 'the server closed it',
  finish_grace: 'it was taken at the grace after its finish_reason, with no [DONE]',
  first_event: 'no useful event came within DEEPSEEK_FIRST_EVENT_TIMEOUT_MS',
  silence: 'it went silent'
};

/** One line for a stream that was not plain: keep-alives came (DeepSeek held it), or the finish grace ended it. */
function logStream(model: string, stats: StreamStats): void {
  if (stats.keepAlives === 0 && stats.end !== 'finish_grace') {
    return;
  }
  const first = stats.firstEventMs === null ? 'no useful event' : `first useful event after ${stats.firstEventMs.toString()} ms`;
  console.info(
    `[STREAM] ${model}: ${stats.keepAlives.toString()} keep-alive comment(s), ${first}; ` +
      `${stats.end ? STREAM_ENDS[stats.end] : 'it failed'}.`
  );
}

/**
 * The message of a request the API did not accept, with the API's own text. A known secret in that text is redacted. For
 * a refused key (HTTP 401) it says which setting to mend, and leaves the API's text out when that quotes part of the key.
 */
function describeApiError(status: number, apiText: string): string {
  const said = redactSecrets(apiText);
  if (status !== 401) {
    return `DeepSeek API error (HTTP ${status.toString()}): ${said}`;
  }
  const refused = 'DeepSeek API error (HTTP 401): the API rejected DEEPSEEK_API_KEY. Set a valid key and restart the agent.';
  return quotesApiKey(said, DEEPSEEK_API_KEY) ? refused : `${refused} The API said: ${said}`;
}

/**
 * One attempt of a model call, to `model`. Text and reasoning deltas go out as message and thought chunks of one
 * message, and `progress.streamed` says some did. DEEPSEEK_REQUEST_TIMEOUT_MS bounds the wait for the response headers and the silences of its stream;
 * `firstEventTimeoutMs` bounds the wait from sending the request to its first useful event, which keep-alive comments
 * never extend (parseSSEStream). A stream with no useful event at all is a failed attempt. An attempt that fails has its
 * connection closed; a finished one leaves it to be reused by the next call.
 */
async function streamModelAnswer(
  ctx: TurnContext,
  tools: OpenAIFunctionTool[],
  llmSpan: LlmSpanHandle | undefined,
  progress: { streamed: boolean },
  model: string,
  firstEventTimeoutMs: number
): Promise<ModelAnswer> {
  const { session, sessionId, turnHandle } = ctx;

  // Prepare messages for DeepSeek API: preserve reasoning_content (CoT Invariant)
  const messagesPayload = session.messages.map((m) => {
    const msg: ChatMessage = {
      role: m.role,
      content: m.content
    };
    if (m.reasoning_content) {
      msg.reasoning_content = m.reasoning_content;
    }
    if (m.tool_calls) {
      msg.tool_calls = m.tool_calls;
    }
    if (m.tool_call_id) {
      msg.tool_call_id = m.tool_call_id;
    }
    return msg;
  });

  if (API_KEY_PROBLEM !== null) {
    throw new ApiKeyError(API_KEY_PROBLEM);
  }
  // A plain Error: not retried, and the turn ends with this text, so the person sees why.
  if (ENDPOINT.refusal !== null) {
    throw new Error(ENDPOINT.refusal);
  }
  const baseUrl = ENDPOINT.baseUrl;

  const requestTimeoutMs = REQUEST_TIMEOUT.timeoutMs;
  const connection = new AbortController();
  const signal = AbortSignal.any([ctx.signal, connection.signal]);
  // Runs until the response is known to be a stream (an error's body is read under it too); the stream is then the
  // parser's to bound. When the first-event deadline comes first, a request with no headers by then has not started
  // either: a stall, not a lost connection.
  const responseTimer = setTimeout(
    () =>
      connection.abort(
        firstEventTimeoutMs <= requestTimeoutMs
          ? new FirstEventTimeoutError(firstEventTimeoutMs, 0)
          : new ModelTimeoutError(requestTimeoutMs)
      ),
    Math.min(requestTimeoutMs, firstEventTimeoutMs)
  );
  const stats: StreamStats = { keepAlives: 0, firstEventMs: null, usefulEvents: 0, end: null };

  const requestBody = {
    model,
    messages: messagesPayload,
    tools: tools && tools.length > 0 ? tools : undefined,
    temperature: TEMPERATURE,
    // thinking / reasoning_effort: only present when DEEPSEEK_THINKING / DEEPSEEK_REASONING_EFFORT are set.
    ...REASONING.params,
    stream: true,
    stream_options: { include_usage: true }
  };
  // OTEL_CAPTURE_LLM_MESSAGES: recorded before the request, so a failed request still shows what was sent.
  llmSpan?.recordRequest(requestBody);

  // Stream accumulator for 3-phase events
  let accumulator: StreamAccumulator | null = null;
  let finished = false;
  // What this answer streams to the client is one message.
  const messageId = randomUUID();

  try {
    const sentAt = Date.now();
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${DEEPSEEK_API_KEY}`
      },
      body: JSON.stringify(requestBody),
      signal
    });

    if (!response.ok) {
      let errorText: string;
      try {
        errorText = await response.text();
      } catch (bodyErr: unknown) {
        // The status is known: it, not the body that never came, decides whether the call is sent again.
        errorText = `(its body did not arrive: ${bodyErr instanceof Error ? bodyErr.message : String(bodyErr)})`;
      }
      const message = describeApiError(response.status, errorText);
      llmSpan?.end(undefined, message);
      throw new ModelHttpError(response.status, message);
    }
    clearTimeout(responseTimer);

    try {
      for await (const event of parseSSEStream(response.body, requestTimeoutMs, {
        sentAt,
        firstEventTimeoutMs,
        finishGraceMs: Math.min(DEFAULT_FINISH_GRACE_MS, requestTimeoutMs),
        stats
      })) {
        if (wasCancelled(session)) {
          recordPartialAnswer(llmSpan, event.accumulator as StreamAccumulator);
          llmSpan?.end(undefined, 'Stream aborted by client cancellation.');
          throw new Error('Stream aborted by client cancellation.');
        }

        if (event.type === 'delta') {
          if (event.reasoningDelta) {
            progress.streamed = true;
            sendChunk(sessionId, 'agent_thought_chunk', messageId, event.reasoningDelta);
          }
          if (event.contentDelta) {
            progress.streamed = true;
            sendChunk(sessionId, 'agent_message_chunk', messageId, event.contentDelta);
          }
        }
        if (event.accumulator) {
          accumulator = event.accumulator as StreamAccumulator;
        }
      }
    } catch (streamErr: unknown) {
      // The stream broke half-way (silence, reset): keep what had arrived on the span; callModel closes it.
      recordPartialAnswer(llmSpan, accumulator);
      throw streamErr;
    }
    if (stats.usefulEvents === 0) {
      // Keep-alive comments and metadata (the role-only chunk every DeepSeek stream opens with), then the end: DeepSeek
      // closes a request it held for 10 minutes that way. No answer at all, never an empty one.
      throw new ModelEmptyStreamError(accumulator?.finishReason ?? null);
    }
    // A stream the finish grace ended is still sending keep-alives: its connection is no use to the next call.
    finished = stats.end !== 'finish_grace';
  } finally {
    clearTimeout(responseTimer);
    if (stats.end === null && connection.signal.reason instanceof FirstEventTimeoutError) {
      // No headers by the first-event deadline: the response timer cut the request before any stream.
      stats.end = 'first_event';
    }
    llmSpan?.recordStream(stats);
    logStream(model, stats);
    if (!finished) {
      // A stream that stopped half-way still holds its connection: close it before anything else is sent. A finished
      // one is left alone: its last bytes may still be on their way, and closing it would cost the next call a new
      // connection.
      connection.abort();
    }
  }

  if (!accumulator) {
    accumulator = new StreamAccumulator();
  }

  if (accumulator.usage) {
    llmSpan?.recordUsage(accumulator.usage);
    turnHandle?.recordUsage(accumulator.usage);
  }

  // Build assistant message
  const assistantMsg: ChatMessage = {
    role: 'assistant',
    content: accumulator.content || null
  };

  if (accumulator.reasoningContent) {
    assistantMsg.reasoning_content = accumulator.reasoningContent;
  }
  return { accumulator, assistantMsg, llmSpan };
}

/**
 * Truncated Stream / Synthetic Tool Error: the answer stopped at the token limit (finish_reason === 'length') in the
 * middle of its tool calls. None of them runs; each gets an error result so the model can self-correct.
 */
function recordTruncatedToolCalls(ctx: TurnContext, answer: ModelAnswer): void {
  const { accumulator, assistantMsg, llmSpan } = answer;
  console.warn(`[SAFE STREAM] finish_reason === 'length' on tool call. Injecting synthetic tool error.`);
  llmSpan?.recordOutput({ content: accumulator.content || null, tool_calls: accumulator.toolCalls });
  llmSpan?.end(undefined, 'Tool execution truncated due to token limits.');
  assistantMsg.tool_calls = accumulator.toolCalls.map((tc) => ({
    id: tc.id,
    type: 'function',
    function: {
      name: tc.function.name,
      arguments: tc.function.arguments
    }
  }));
  ctx.session.messages.push(assistantMsg);

  for (const tc of accumulator.toolCalls) {
    ctx.session.messages.push({
      role: 'tool',
      tool_call_id: tc.id,
      content: JSON.stringify({
        error: 'Tool execution truncated due to token limits. Do not execute partial command; please simplify or break down your request.'
      })
    });
  }

  sendNotice(ctx.sessionId, '\n\n*(Notice: Output reached max token length. Incomplete tool parameters have been safeguarded.)*');
}

/** An answer without tool calls: the model's last word in the turn. */
function recordFinalAnswer(ctx: TurnContext, answer: ModelAnswer): void {
  const { accumulator, assistantMsg, llmSpan } = answer;
  llmSpan?.recordOutput({ content: accumulator.content || null });
  llmSpan?.end(accumulator.content || undefined);
  ctx.session.messages.push(assistantMsg);
}

/** An answer with tool calls: close its LLM span before the tools run. */
function recordToolCallAnswer(ctx: TurnContext, answer: ModelAnswer, toolCalls: ToolCall[]): void {
  const { accumulator, assistantMsg, llmSpan } = answer;
  llmSpan?.recordOutput({ content: accumulator.content || null, tool_calls: toolCalls });
  llmSpan?.end(accumulator.content || undefined);
  assistantMsg.tool_calls = toolCalls;
  ctx.session.messages.push(assistantMsg);
}

/** The breaker tripped on `toolName`: say so on stderr and in the update stream. */
function reportBreakerTrip(ctx: TurnContext, toolName: string, breaker: ToolErrorBreaker): void {
  const why = describeBreakerRule(breaker.rule);
  console.warn(`[CIRCUIT BREAKER] Aborting turn: ${why}, the last from '${toolName}'.`);
  sendNotice(ctx.sessionId, `\n\n*(Notice: Tool execution loop aborted after ${why}: ${breaker.lastError ?? ''})*`);
}

/**
 * ACP `tool_call`: a tool call starts. buzz-acp restarts its idle clock on it — a turn that only calls tools (a meeting
 * call's meeting_wait loop) wrote nothing else to stdout — and records an agent step for the owner. Title only: the
 * arguments never leave the adapter this way.
 */
function sendToolCallStarted(sessionId: string, toolCallId: string, name: string): void {
  sendNotification('session/update', {
    sessionId,
    update: { sessionUpdate: 'tool_call', toolCallId, title: name.slice(0, 64), kind: 'other', status: 'in_progress' }
  });
}

/** ACP `tool_call_update`: the call ended, `failed` when its result is an error or it did not run. */
function sendToolCallFinished(sessionId: string, toolCallId: string, failed: boolean): void {
  sendNotification('session/update', {
    sessionId,
    update: { sessionUpdate: 'tool_call_update', toolCallId, status: failed ? 'failed' : 'completed' }
  });
}

/** A tool call that does not run (malformed arguments, a tool the wrap-up does not offer): a failed span and result. */
function recordUnrunCall(ctx: TurnContext, tc: ToolCall, errorMsg: string): void {
  sendToolCallStarted(ctx.sessionId, tc.id, tc.function.name);
  ctx.turnHandle?.startToolSpan(tc.id, tc.function.name, tc.function.arguments);
  ctx.turnHandle?.endToolSpan(tc.id, JSON.stringify({ error: errorMsg }), true, tc.function.name);
  ctx.session.messages.push({
    role: 'tool',
    tool_call_id: tc.id,
    content: JSON.stringify({ error: errorMsg })
  });
  sendToolCallFinished(ctx.sessionId, tc.id, true);
}

/**
 * Runs one answer's tool calls in order through MCP, each result appended as a tool message. Circuit breaker: when a
 * result trips it (src/turn-stop.ts), the rest do not run and get a synthetic error result instead (every tool call
 * must have a result), and `tripped` is true. In a wrap-up, a call for which `refuse` returns a refusal (a repeat of a
 * call that tripped the breaker) does not run, and the refusal is its result. `executed` counts the calls MCP ran;
 * `posted` says one of them posted a Buzz message.
 */
async function executeToolCalls(
  ctx: TurnContext,
  toolCalls: ToolCall[],
  breaker: ToolErrorBreaker,
  refuse: ((tc: ToolCall) => string | null) | null = null
): Promise<{ tripped: boolean; executed: number; posted: boolean }> {
  const { session, sessionId, turnHandle } = ctx;
  let tripped = false;
  let executed = 0;
  let posted = false;
  const executedToolCallIds = new Set<string>();

  for (const tc of toolCalls) {
    // A cancel stops the answer's remaining calls too (ACP: stop tool calls as soon as possible): nothing more runs,
    // posts or speaks for a turn the person stopped.
    throwIfCancelled(session);
    const refusal = refuse?.(tc) ?? null;
    if (refusal) {
      console.warn(`[WRAP-UP] Not running ${tc.function.name}: it repeats a call that tripped the breaker.`);
      recordUnrunCall(ctx, tc, refusal);
      executedToolCallIds.add(tc.id);
      if (breaker.record(tc.function.name, tc.function.arguments, refusal)) {
        reportBreakerTrip(ctx, tc.function.name, breaker);
        tripped = true;
        break;
      }
      continue;
    }

    let parsedArgs: Record<string, unknown> = {};
    try {
      parsedArgs = tc.function.arguments ? (JSON.parse(tc.function.arguments) as Record<string, unknown>) : {};
    } catch (parseErr: unknown) {
      const msg = parseErr instanceof Error ? parseErr.message : String(parseErr);
      console.warn(`JSON parse error on tool arguments for ${tc.function.name}: ${msg}`);
      const errorMsg = `Tool execution truncated due to token limits: malformed JSON arguments (${msg})`;
      recordUnrunCall(ctx, tc, errorMsg);
      executedToolCallIds.add(tc.id);

      if (breaker.record(tc.function.name, tc.function.arguments, errorMsg)) {
        reportBreakerTrip(ctx, tc.function.name, breaker);
        tripped = true;
        break;
      }
      continue;
    }

    const argsPreview = JSON.stringify(parsedArgs).slice(0, 150);
    console.info(`Executing tool via MCP: ${tc.function.name} args: ${argsPreview}`);
    sendToolCallStarted(sessionId, tc.id, tc.function.name);
    turnHandle?.startToolSpan(tc.id, tc.function.name, parsedArgs);
    const server = session.mcp?.has(tc.function.name) ? session.mcp : mcpClient;
    const toolResult = await server.callTool(tc.function.name, parsedArgs, ctx.signal);
    console.info(`Tool ${tc.function.name} output: ${toolResult.slice(0, 150).replace(/\n/g, ' ')}`);
    executed++;
    // What the call did in Buzz 1.x, whose tools come over HTTP MCP: its post names no `event_id`.
    const route = session.mcp?.route(tc.function.name);

    session.messages.push({
      role: 'tool',
      tool_call_id: tc.id,
      content: toolResult
    });
    executedToolCallIds.add(tc.id);

    // Check if output represents a tool error
    let errorString: string | null = null;
    try {
      const parsedOut = JSON.parse(toolResult) as { error?: unknown };
      if (parsedOut && parsedOut.error) {
        errorString = typeof parsedOut.error === 'string' ? parsedOut.error : JSON.stringify(parsedOut.error);
      }
    } catch {
      // Ignored
    }

    turnHandle?.endToolSpan(tc.id, toolResult, Boolean(errorString), tc.function.name);
    sendToolCallFinished(sessionId, tc.id, Boolean(errorString));
    if (!errorString && (extractPostedEventId(toolResult) || postsBuzzMessage(route))) {
      posted = true;
    }

    if (breaker.record(tc.function.name, tc.function.arguments, errorString)) {
      reportBreakerTrip(ctx, tc.function.name, breaker);
      tripped = true;
      break;
    }
  }

  if (tripped) {
    // Ensure any remaining unexecuted tool calls have synthetic error responses injected
    for (const tc of toolCalls) {
      if (!executedToolCallIds.has(tc.id)) {
        session.messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: JSON.stringify({
            error: 'Tool execution aborted: loop breaker stopped execution before this tool could run. (circuit breaker stopped execution before this tool could run)'
          })
        });
        executedToolCallIds.add(tc.id);
      }
    }
    console.warn(`Circuit breaker triggered for session ${sessionId}. Ending turn.`);
  }
  return { tripped, executed, posted };
}

/**
 * The wrap-up of a turn the adapter stopped (src/turn-stop.ts): up to ACP_WRAPUP_ITERATIONS more model calls after a
 * notice that says why, so the model tells the person who asked. Every tool stays offered, but a repeat of a call that
 * tripped the breaker does not run; it ends at the budget, on an answer without tool calls, on a posted message or when
 * its own breaker trips. A failed call ends it and keeps what already ran; a cancel goes to the turn's cancel path.
 */
async function runWrapup(
  ctx: TurnContext,
  stop: TurnStop,
  tools: OpenAIFunctionTool[],
  iteration: number
): Promise<{ iterations: number; toolCalls: number }> {
  const budget = WRAPUP.iterations;
  if (budget === 0) {
    return { iterations: 0, toolCalls: 0 };
  }
  const { session, sessionId } = ctx;
  const refuse = (tc: ToolCall): string | null =>
    isRepeatOfFailedCall(stop, tc.function.name, tc.function.arguments)
      ? refusedToolError(tc.function.name, stop.reason === 'circuit_breaker' ? stop.rule : 'repeat')
      : null;
  const notice: ChatMessage = { role: 'user', content: wrapupNotice(stop) };
  // A steer that came during the turn's last tool call goes first: the notice stays the last word.
  flushSteers(session);
  session.messages.push(notice);
  console.info(
    `[WRAP-UP] Session ${sessionId}: ${describeTurnStop(stop)}; giving the model up to ${budget.toString()} call(s) ` +
      'to tell the person.'
  );

  const breaker = new ToolErrorBreaker();
  let calls = 0;
  let toolCalls = 0;
  let posted = false;
  try {
    while (calls < budget) {
      throwIfCancelled(session);
      flushSteers(session);
      calls++;
      console.info(`Wrap-up call ${calls.toString()}/${budget.toString()} for session ${sessionId}`);
      const answer = await callModel(ctx, tools, iteration + calls, { wrapup: true });

      if (answer.accumulator.isTruncated() && answer.accumulator.toolCalls.length > 0) {
        recordTruncatedToolCalls(ctx, answer);
        continue;
      }
      const validToolCalls: ToolCall[] = answer.accumulator.getValidToolCalls();
      if (validToolCalls.length === 0) {
        recordFinalAnswer(ctx, answer);
        break;
      }
      recordToolCallAnswer(ctx, answer, validToolCalls);
      const run = await executeToolCalls(ctx, validToolCalls, breaker, refuse);
      toolCalls += run.executed;
      if (run.posted) {
        // The person has been told: another call could only post twice.
        posted = true;
        break;
      }
      if (run.tripped) {
        break;
      }
    }
  } catch (err: unknown) {
    if (wasCancelled(session)) {
      throw err;
    }
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[WRAP-UP] Session ${sessionId}: the wrap-up failed (${msg}); ending the turn without it.`);
    // A notice nothing answered would stay a user message that the next prompt follows: take it out.
    const at = session.messages.indexOf(notice);
    if (at !== -1 && !session.messages.slice(at + 1).some((message) => message.role === 'assistant')) {
      session.messages.splice(at, 1);
    }
  }
  console.info(
    `[WRAP-UP] Session ${sessionId}: ended after ${calls.toString()} call(s), ${toolCalls.toString()} tool call(s)` +
      `${posted ? ', posted' : ''}.`
  );
  return { iterations: calls, toolCalls };
}

/**
 * Ends a turn the adapter stopped: committed, answered with an ACP stop reason, and traced as failed — the model did not
 * finish it, whatever the wrap-up said (agent-infra #49: these turns showed as OK in Phoenix).
 */
function endStoppedTurn(ctx: TurnContext, stop: TurnStop, wrapup: { iterations: number }): void {
  const { id, session, sessionId, turnHandle } = ctx;
  // A cancel that came while the last tool call ran (the turn's or the wrap-up's) must roll the turn back, not commit
  // the result that call pushed onto the restored history: the turn's catch does that.
  throwIfCancelled(session);
  // A steer no call of this turn saw was still delivered to it: kept, so the next turn sees it.
  flushSteers(session);
  session.commit();
  const content = stopMessageOf(stop);
  turnHandle?.recordWrapup(wrapup.iterations);
  turnHandle?.end('ERROR', content, stop.reason, describeTurnStop(stop));
  void telemetryService?.backgroundFlush();

  // Only ACP stop reasons are valid here: buzz-acp answers any other value ("unknown stopReason") with a
  // protocol error that kills and respawns this process. An exhausted iteration budget is `max_turn_requests`;
  // a circuit-breaker stop is a normal, committed end of turn.
  sendResponse(id, {
    sessionId,
    message: {
      role: 'assistant',
      content
    },
    stopReason: stopReasonOf(stop)
  });
  sendNotification('session/turnComplete', { sessionId });
}

/**
 * The message that asks a turn to post an answer it only wrote, and how many times it may be sent; null when nothing is
 * to be asked, since the client shows the text or nobody waits for it. Buzz 1.x is known by the tools it gives the
 * session, a turn of buzz-acp by the event id in its prompt.
 */
function replyNudge(
  prompt: string,
  eventId: string | undefined,
  mcp: SessionMcpServers | null,
  tools: OpenAIFunctionTool[]
): { content: string; times: number } | null {
  if (tools.some((tool) => postsBuzzMessage(mcp?.route(tool.function.name)))) {
    // Buzz 1.x wants a reply only when the message asks something or the turn has something to tell, so this is said
    // once: what the model writes after it is its decision.
    return awaitsBuzzReply(prompt) ? { content: mentionNudgeNotice(), times: Math.min(REPLY_NUDGES.nudges, 1) } : null;
  }
  return eventId ? { content: replyNudgeNotice(), times: REPLY_NUDGES.nudges } : null;
}

/**
 * Handle ACP session/prompt execution with multi-turn tool loops.
 */
async function handleSessionPrompt(id?: string | number, params?: Record<string, unknown>): Promise<void> {
  const sessionId = (params?.sessionId as string) || nextSessionId();
  const promptText = extractPromptText(params);

  let session = sessions.get(sessionId);
  if (!session) {
    session = new Session(sessionId);
    sessions.set(sessionId, session);
  }

  // Guard against concurrent session/prompt calls on the same session
  if (session.activePromptId) {
    sendResponse(id, null, {
      code: -32600,
      message: `Session ${sessionId} is busy processing prompt ${String(session.activePromptId)}`
    });
    return;
  }

  // Transactional Snapshot BEFORE prompt execution
  session.takeSnapshot();
  const turnController = new AbortController();
  session.abortController = turnController;
  session.activePromptId = id ?? null;

  session.messages.push({ role: 'user', content: promptText });

  const nostrMeta = parseNostrContext(promptText);
  const turnHandle: TurnSpanHandle | undefined = telemetryService?.startTurnSpan(
    sessionId,
    promptText,
    MODEL,
    nostrMeta
  );
  session.activeTurnHandle = turnHandle ?? null;
  const ctx: TurnContext = { id, sessionId, session, turnHandle, signal: turnController.signal };

  const maxIterations = ITERATION_LIMIT.limit;
  let iteration = 0;
  // Set when the breaker stops the loop; a loop that ends otherwise has used every iteration.
  let stop: TurnStop | null = null;
  // A turn that answers somebody in Buzz reaches them only through a post: neither buzz-acp nor Buzz 1.x relays the text
  // the agent writes. `posted` says one of its tool calls posted, `nudged` how many times it was asked to post an answer
  // it only wrote (ACP_REPLY_NUDGES).
  let posted = false;
  let nudged = 0;

  try {
    // The tool list comes first and may wait on a slow or reconnecting server: a cancel cuts that wait short too.
    const tools = await turnTools(session, ctx.signal);
    const nudge = replyNudge(promptText, nostrMeta.eventId, session.mcp, tools);
    // Circuit breaker: 2 identical tool errors in a row, counted across the turn's iterations.
    const breaker = new ToolErrorBreaker();

    while (iteration < maxIterations) {
      throwIfCancelled(session);
      // Steers that came since the last call (during its stream or its tool calls) go in after its tool results.
      flushSteers(session);

      iteration++;
      console.info(`Turn iteration ${iteration.toString()}/${maxIterations.toString()} for session ${sessionId}`);
      const answer = await callModel(ctx, tools, iteration);

      if (answer.accumulator.isTruncated() && answer.accumulator.toolCalls.length > 0) {
        // Let model self-correct on next turn iteration
        recordTruncatedToolCalls(ctx, answer);
        continue;
      }

      const validToolCalls: ToolCall[] = answer.accumulator.getValidToolCalls();

      // No tool calls means the model produced its final response text
      if (validToolCalls.length === 0) {
        recordFinalAnswer(ctx, answer);
        if (session.pendingSteers.length > 0) {
          if (iteration < maxIterations) {
            // A message came while the model wrote this answer, and the client was told it reached this turn: the
            // model answers it in one more call instead of the turn ending with it unread.
            console.info(`[STEER] Session ${sessionId}: a steered message came during the last answer; one more call.`);
            continue;
          }
          // No call left: the turn is finished all the same, and the message is kept for the next one.
          console.info(`[STEER] Session ${sessionId}: a steered message came during the last allowed call; kept for later.`);
          flushSteers(session);
        }

        const content = answer.accumulator.content || '';
        // An answer the model only wrote reached nobody: ask it to post that answer while the turn has a call left. An
        // empty answer is silence, which the model may choose, and a turn that posted has been heard.
        if (nudge && !posted && content.trim() !== '' && nudged < nudge.times && iteration < maxIterations) {
          nudged++;
          console.warn(
            `[REPLY NUDGE] Session ${sessionId}: the turn ended without posting anything; asking the model to post ` +
              `(${nudged.toString()}/${nudge.times.toString()}).`
          );
          session.messages.push({ role: 'user', content: nudge.content });
          continue;
        }
        if (nudged > 0) {
          turnHandle?.recordReplyNudges(nudged);
          if (posted) {
            console.info(`[REPLY NUDGE] Session ${sessionId}: posted after ${nudged.toString()} nudge(s).`);
          } else {
            console.warn(
              `[REPLY NUDGE] Session ${sessionId}: still nothing posted after ${nudged.toString()} nudge(s); the turn ends ` +
                'without an answer in the thread.'
            );
          }
        }
        session.commit();

        turnHandle?.end('OK', content);
        void telemetryService?.backgroundFlush();

        sendResponse(id, {
          sessionId,
          message: {
            role: 'assistant',
            content
          },
          stopReason: 'end_turn'
        });
        sendNotification('session/turnComplete', { sessionId });
        return;
      }

      // Tool calls were produced: close current iteration's LLM span before executing tools
      recordToolCallAnswer(ctx, answer, validToolCalls);
      const run = await executeToolCalls(ctx, validToolCalls, breaker);
      posted ||= run.posted;
      if (run.tripped) {
        stop = breakerStop(breaker);
        break;
      }
    }

    // A cancel during the last iteration's tool call ends the loop by its condition: it is a cancel, not a stop.
    throwIfCancelled(session);
    // The model did not finish the turn: the breaker stopped it, or it used every iteration of it.
    const stopped: TurnStop = stop ?? { reason: 'iteration_limit', limit: maxIterations };
    if (stopped.reason === 'iteration_limit') {
      console.warn(
        `[ITERATION LIMIT] Session ${sessionId} used all ${maxIterations.toString()} iterations of the turn. ` +
          'Ending it with stopReason max_turn_requests.'
      );
      sendNotice(sessionId, `\n\n*(Notice: iteration limit of ${maxIterations.toString()} reached; the turn was stopped.)*`);
    }
    if (nudged > 0) {
      turnHandle?.recordReplyNudges(nudged);
    }
    const wrapup = await runWrapup(ctx, stopped, tools, iteration);
    endStoppedTurn(ctx, stopped, wrapup);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    // Read before the rollback below, which clears the controller: session/cancel aborts and clears it, and nothing else
    // does. The error is whatever the aborted step threw (AbortError, a stream or a tool cut short), never the reason.
    const cancelled = wasCancelled(session);

    // Rollback session state on error
    session.rollback();

    if (cancelled) {
      // ACP: the agent MUST answer a cancelled turn with `cancelled` and catch the errors its aborted operations throw.
      // buzz-acp takes any other stop reason as a protocol error and respawns this process, losing every session in it.
      console.info(`Turn in session ${sessionId} cancelled by the client (${msg}); rolled back to the last checkpoint.`);
      turnHandle?.end('CANCELLED');
      void telemetryService?.backgroundFlush();
      sendResponse(id, {
        sessionId,
        message: {
          role: 'assistant',
          content: ''
        },
        stopReason: 'cancelled'
      });
      sendNotification('session/turnComplete', { sessionId });
      return;
    }

    console.error(`Turn execution error in session ${sessionId}: ${msg}`);
    turnHandle?.end('ERROR', undefined, 'turn_failed', msg);
    void telemetryService?.backgroundFlush();

    sendNotice(
      sessionId,
      `⚠️ **DeepSeek Agent Notice:** Encountered an error during processing: ${msg}. Conversation state has been restored to last stable checkpoint.`
    );

    if (clientProtocolVersion === 1) {
      // ACP answers a failed turn with a JSON-RPC error, and only on one does Buzz 1.x say in the thread that the turn
      // failed. ACP reads -32000 as "sign in first": only for an API key that has to be replaced.
      sendResponse(id, null, { code: isApiKeyError(err) ? -32000 : -32603, message: msg });
    } else {
      // Known deviation, left as is: `error` is not an ACP stop reason. buzz-acp (it asks for protocolVersion 2) treats
      // it as a protocol error and answers by respawning this process and re-queueing the prompt with backoff, which is
      // the retry that transient API failures (HTTP 429/5xx, timeouts) currently get. Moving it to a JSON-RPC error
      // needs that retry decided first.
      sendResponse(id, {
        sessionId,
        message: {
          role: 'assistant',
          content: `Error: ${msg}`
        },
        stopReason: 'error'
      });
    }
    sendNotification('session/turnComplete', { sessionId });
  } finally {
    session.abortController = null;
    session.activePromptId = null;
    session.activeTurnHandle = null;
  }
}

/**
 * Handle ACP _session/steering requests (mid-turn follow-up injection).
 */
function handleSessionSteering(id?: string | number, params?: Record<string, unknown>): void {
  const sessionId = (params?.sessionId as string) || '';
  const session = sessionId ? sessions.get(sessionId) : undefined;
  const promptText = extractPromptText(params);

  if (!session || !session.activePromptId || wasCancelled(session)) {
    // No running turn, or one being cancelled: its rollback would drop an injected message the client counts as
    // delivered. promptRequired tells the client to deliver it as a prompt of its own.
    sendResponse(id, {
      outcome: 'promptRequired',
      reason: session?.activePromptId ? 'turnCancelled' : 'noRunningTurn'
    });
    return;
  }

  // Active turn in flight: parse nostr context and record steer child span
  const nostrMeta = parseNostrContext(promptText);
  if (session.activeTurnHandle) {
    session.activeTurnHandle.recordSteerSpan({
      eventId: nostrMeta.eventId,
      text: promptText,
      senderName: nostrMeta.senderName,
      senderPubkey: nostrMeta.senderPubkey,
      priority: 'now'
    });
  }

  // Delivered to the running turn: the next model call sees it (flushSteers puts it in right before that call).
  const steerHeader = '[New message — arrived while you were working]';
  const steerFormatted = `${steerHeader}\n${promptText}`;
  session.pendingSteers.push({ role: 'user', content: steerFormatted });

  console.info(
    `[STEER] Injected steered message into active session ${sessionId} (event: ${nostrMeta.eventId ?? 'unknown'}); ` +
      'the next model call sees it.'
  );

  sendResponse(id, { outcome: 'injected' });
}

// ============================================================================
// 6. PROCESS STDIN LISTENER
// ============================================================================
const rl = readline.createInterface({
  input: process.stdin,
  terminal: false
});

rl.on('line', (line: string) => {
  const trimmed = line.trim();
  if (!trimmed) {
    return;
  }
  try {
    const rpc = JSON.parse(trimmed) as JSONRPCRequest;
    void handleRpcMessage(rpc);
  } catch {
    // Not the parser's message: it quotes the line, and a session/new line carries MCP server credentials.
    console.error(`Invalid JSON-RPC frame: a line of ${trimmed.length.toString()} characters is not valid JSON.`);
  }
});

const shutdown = async (signal?: string): Promise<void> => {
  if (signal) {
    console.info(`Received ${signal}, closing...`);
  } else {
    console.info('Stdin closed. Shutting down adapter...');
  }
  try {
    await Promise.all([mcpClient.close(), ...[...sessions.values()].map((session) => session.mcp?.close())]);
  } catch (err: unknown) {
    console.error('Error during MCP client close:', err);
  }
  try {
    if (telemetryService) {
      await telemetryService.shutdown();
    }
  } catch (err: unknown) {
    console.error('Error during telemetry shutdown:', err);
  }
  process.exit(0);
};

rl.on('close', () => {
  void shutdown();
});

// Handle graceful termination signals
process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});
