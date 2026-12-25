/**
 * config.ts — Pure, side-effect-free resolution of the adapter's non-secret settings from the environment.
 *
 * Every function takes the environment as an argument and returns the resolved value together with the
 * warnings the caller should log, so the rules are unit-testable without spawning the adapter.
 * Invalid input never throws: it falls back to the documented default and produces a warning that names
 * the offending variable (a silently ignored setting is how a "zero thinking" agent kept thinking).
 * DEEPSEEK_BASE_URL is the exception: an unusable value has no fallback, and model calls are refused (resolveBaseUrl).
 */

export type Env = Readonly<Record<string, string | undefined>>;

/**
 * DEEPSEEK_* variables that are settings, not secrets. loadSecretKey() purges every other DEEPSEEK_* variable
 * from process.env (default-deny, so an unknown variable is never exposed to child processes); a new setting
 * must be listed here to survive that purge.
 */
export const PRESERVED_DEEPSEEK_CONFIG: ReadonlySet<string> = new Set([
  'DEEPSEEK_BASE_URL',
  'DEEPSEEK_MODEL',
  'DEEPSEEK_TEMPERATURE',
  'DEEPSEEK_THINKING',
  'DEEPSEEK_REASONING_EFFORT',
  'DEEPSEEK_REQUEST_TIMEOUT_MS',
  'DEEPSEEK_FIRST_EVENT_TIMEOUT_MS',
  'DEEPSEEK_FALLBACK_MODEL',
  'DEEPSEEK_MAX_RETRIES'
]);

// ============================================================================
// API key
// ============================================================================

/**
 * What stops `key` from being used, or null. The key is sent in an HTTP header as it is, so it has to be one run of
 * visible ASCII: a space, a line break or any other character means something else got into it.
 */
export function apiKeyProblem(key: string): string | null {
  if (key === '') {
    return 'DEEPSEEK_API_KEY is missing or empty. Cannot authenticate with DeepSeek API.';
  }
  if (!/^[\x21-\x7e]+$/.test(key)) {
    return (
      'DEEPSEEK_API_KEY is malformed: it holds a space, a line break or another character that is not part of an ' +
      'API key. Set it to the key alone and restart the agent.'
    );
  }
  return null;
}

/** How many characters of the key in a row make a text unfit to quote. */
const KEY_FRAGMENT_LENGTH = 4;

/** Whether `text` repeats any part of `key`: the API may name the key it refused, mostly masked. */
export function quotesApiKey(text: string, key: string): boolean {
  const width = Math.min(KEY_FRAGMENT_LENGTH, key.length);
  for (let at = 0; width > 0 && at + width <= key.length; at++) {
    if (text.includes(key.slice(at, at + width))) {
      return true;
    }
  }
  return false;
}

// ============================================================================
// Model
// ============================================================================

/**
 * The model asked for when DEEPSEEK_MODEL is unset. DeepSeek turns thinking on for it unless the request says
 * otherwise (DEEPSEEK_THINKING=disabled).
 */
export const DEFAULT_MODEL = 'deepseek-flash';

// ============================================================================
// Endpoint
// ============================================================================

export const DEFAULT_BASE_URL = 'https://api.deepseek.com';

/** Where model calls go, or why every one of them is refused. */
export type BaseUrlResolution = { baseUrl: string; refusal: null } | { baseUrl: null; refusal: string };

/** This machine: the name localhost, or a loopback address (127.0.0.0/8 or ::1; the URL parser normalizes IPv4 forms). */
function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(hostname);
}

/**
 * DEEPSEEK_BASE_URL: where model calls go. Each call carries the API key as a bearer token, so the key goes only over
 * https, or over plain http to this machine itself (a local mock or proxy), where it never crosses a network. Unset or
 * blank, DeepSeek's API. Unlike the other settings, an unusable value has no fallback: sending the key to an endpoint
 * the operator did not choose would leak it as well. Every model call is refused instead, before it connects.
 */
export function resolveBaseUrl(env: Env): BaseUrlResolution {
  const raw = (env.DEEPSEEK_BASE_URL ?? '').trim();
  if (raw === '') {
    return { baseUrl: DEFAULT_BASE_URL, refusal: null };
  }
  const baseUrl = raw.replace(/\/+$/, '');
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return { baseUrl: null, refusal: `Refusing DEEPSEEK_BASE_URL: it is not an absolute URL such as ${DEFAULT_BASE_URL}.` };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { baseUrl: null, refusal: `Refusing DEEPSEEK_BASE_URL: it is not an http(s) URL such as ${DEFAULT_BASE_URL}.` };
  }
  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) {
    // Scheme and host only: the value may also hold credentials, or a path and query that do not belong in a log.
    return {
      baseUrl: null,
      refusal:
        `Refusing DEEPSEEK_BASE_URL=${url.protocol}//${url.host}: the API key goes only over https, ` +
        'or over http to this machine (localhost, 127.0.0.0/8, [::1]).'
    };
  }
  return { baseUrl, refusal: null };
}

// ============================================================================
// Thinking / reasoning effort
// ============================================================================

const REASONING_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

/** Fields merged into the chat-completions request body. Empty means "leave the API default". */
export interface ReasoningRequestParams {
  thinking?: { type: 'enabled' | 'disabled' };
  reasoning_effort?: ReasoningEffort;
}

export interface ReasoningResolution {
  params: ReasoningRequestParams;
  warnings: string[];
}

function normalized(value: string | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

function isReasoningEffort(value: string): value is ReasoningEffort {
  return (REASONING_EFFORTS as readonly string[]).includes(value);
}

/**
 * DEEPSEEK_THINKING        `enabled` | `disabled`          → thinking: { type }
 * DEEPSEEK_REASONING_EFFORT `none` | minimal … max | ultra  → `none` disables thinking, any other level is
 *                                                            sent as reasoning_effort
 *
 * Nothing is sent unless it is configured, so endpoints that reject unknown fields keep working. Disabling
 * thinking always wins over an effort level (a disabled model has no effort to set).
 */
export function resolveReasoningParams(env: Env): ReasoningResolution {
  const warnings: string[] = [];
  const thinkingRaw = normalized(env.DEEPSEEK_THINKING);
  const effortRaw = normalized(env.DEEPSEEK_REASONING_EFFORT);

  let thinking: 'enabled' | 'disabled' | undefined;
  if (thinkingRaw === 'enabled' || thinkingRaw === 'disabled') {
    thinking = thinkingRaw;
  } else if (thinkingRaw !== '') {
    warnings.push(
      `Ignoring DEEPSEEK_THINKING="${thinkingRaw}": expected "enabled" or "disabled"; the API default applies.`
    );
  }

  let effort: ReasoningEffort | 'none' | undefined;
  if (effortRaw === 'none' || isReasoningEffort(effortRaw)) {
    effort = effortRaw;
  } else if (effortRaw !== '') {
    warnings.push(
      `Ignoring DEEPSEEK_REASONING_EFFORT="${effortRaw}": expected "none" or one of ${REASONING_EFFORTS.join(', ')}; the API default applies.`
    );
  }

  if (thinking === 'disabled' || effort === 'none') {
    if (thinking === 'enabled' && effort === 'none') {
      warnings.push('DEEPSEEK_THINKING=enabled conflicts with DEEPSEEK_REASONING_EFFORT=none; thinking stays disabled.');
    }
    if (thinking === 'disabled' && effort !== undefined && effort !== 'none') {
      warnings.push(`DEEPSEEK_REASONING_EFFORT=${effort} is ignored because DEEPSEEK_THINKING=disabled.`);
    }
    return { params: { thinking: { type: 'disabled' } }, warnings };
  }

  const params: ReasoningRequestParams = {};
  if (thinking === 'enabled') {
    params.thinking = { type: 'enabled' };
  }
  if (effort !== undefined) {
    params.reasoning_effort = effort;
  }
  return { params, warnings };
}

/** Short, log-friendly summary of what the request will say about thinking, e.g. `disabled` or `api-default`. */
export function describeReasoning(params: ReasoningRequestParams): string {
  const parts: string[] = [];
  if (params.thinking) {
    parts.push(params.thinking.type);
  }
  if (params.reasoning_effort) {
    parts.push(`effort:${params.reasoning_effort}`);
  }
  return parts.length > 0 ? parts.join('+') : 'api-default';
}

// ============================================================================
// Positive-integer settings
// ============================================================================

/** Strict positive decimal integer; rejects "10abc", "1.5", "1e3", "0" and "-5" that parseInt would half-accept. */
export function parsePositiveInt(raw: string): number | null {
  if (!/^[1-9]\d*$/.test(raw)) {
    return null;
  }
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

export const DEFAULT_ITERATION_LIMIT = 15;
export const CODER_ITERATION_LIMIT = 25;

export interface IterationLimitResolution {
  limit: number;
  source: 'ACP_MAX_ITERATIONS' | 'BUZZ_MAX_ITERATIONS' | 'default';
  warnings: string[];
}

/**
 * Maximum model calls (tool-loop iterations) in one session/prompt turn.
 * ACP_MAX_ITERATIONS wins over BUZZ_MAX_ITERATIONS; without either the default is 25 for coder/builder
 * agents and 15 otherwise. A long-lived loop such as a meeting call spends one iteration per tool call, so
 * agents that stay in one turn for minutes must raise it.
 */
export function resolveIterationLimit(env: Env, model: string): IterationLimitResolution {
  const warnings: string[] = [];
  for (const name of ['ACP_MAX_ITERATIONS', 'BUZZ_MAX_ITERATIONS'] as const) {
    const raw = (env[name] ?? '').trim();
    if (raw === '') {
      continue;
    }
    const value = parsePositiveInt(raw);
    if (value !== null) {
      return { limit: value, source: name, warnings };
    }
    warnings.push(`Ignoring ${name}="${raw}": expected a positive integer.`);
  }
  const isCoder = model.includes('coder') || env.AGENT_ROLE === 'coder' || env.AGENT_ROLE === 'builder';
  return { limit: isCoder ? CODER_ITERATION_LIMIT : DEFAULT_ITERATION_LIMIT, source: 'default', warnings };
}

/** The longest delay a Node.js timer takes: a longer one fires after 1 ms instead (TimeoutOverflowWarning). */
export const MAX_TIMER_MS = 2_147_483_647;

export interface TimeoutResolution {
  timeoutMs: number;
  warnings: string[];
}

/** A timeout setting in ms: a positive integer a timer can hold, else `fallback` and a warning naming `name`. */
function resolveTimeoutMs(env: Env, name: string, fallback: number): TimeoutResolution {
  const raw = (env[name] ?? '').trim();
  if (raw === '') {
    return { timeoutMs: fallback, warnings: [] };
  }
  const value = parsePositiveInt(raw);
  if (value === null || value > MAX_TIMER_MS) {
    return {
      timeoutMs: fallback,
      warnings: [
        `Ignoring ${name}="${raw}": expected a positive integer up to ${MAX_TIMER_MS.toString()}; ` +
          `using ${fallback.toString()} ms.`
      ]
    };
  }
  return { timeoutMs: value, warnings: [] };
}

export const DEFAULT_REQUEST_TIMEOUT_MS = 90_000;

/**
 * DEEPSEEK_REQUEST_TIMEOUT_MS: how long one chat-completions call may wait for its response headers (ms), then go
 * without a single byte before its first useful event (a keep-alive proves the connection alive), then go without a
 * useful event once the answer has started. It bounds silence, not the whole answer. Keep-alives never extend a
 * started answer, nor DEEPSEEK_FIRST_EVENT_TIMEOUT_MS (src/sse-parser.ts).
 */
export function resolveRequestTimeoutMs(env: Env): TimeoutResolution {
  return resolveTimeoutMs(env, 'DEEPSEEK_REQUEST_TIMEOUT_MS', DEFAULT_REQUEST_TIMEOUT_MS);
}

export const DEFAULT_FIRST_EVENT_TIMEOUT_MS = 300_000;

/**
 * DEEPSEEK_FIRST_EVENT_TIMEOUT_MS: from sending a request to its first useful event (text, reasoning, a tool call or a
 * finish), whatever comes before it. DeepSeek admits a request it cannot serve yet with HTTP 200 and keeps it open with
 * `: keep-alive` comments for up to 10 minutes (about 15 were seen on 14 Sep 2026); those comments are not progress.
 * The default stays under that close and long enough not to give up on a slow but moving queue when nothing else can
 * answer: a caller with DEEPSEEK_FALLBACK_MODEL and a person waiting sets it much lower.
 */
export function resolveFirstEventTimeoutMs(env: Env): TimeoutResolution {
  return resolveTimeoutMs(env, 'DEEPSEEK_FIRST_EVENT_TIMEOUT_MS', DEFAULT_FIRST_EVENT_TIMEOUT_MS);
}

export interface FallbackModelResolution {
  /** The model a stalled call goes to; null when there is none. */
  model: string | null;
  warnings: string[];
}

/** A model id: letters, digits and `._:/-`, starting with a letter or digit (another endpoint may use `vendor/model`). */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

/**
 * DEEPSEEK_FALLBACK_MODEL: the model a call goes to when DEEPSEEK_MODEL stalls (no useful event in time, or a stream
 * that ends without one), and every call while that model cools down (src/model-route.ts). Unset, nothing changes
 * models. The model itself, or a value that is no model id, is ignored with a warning.
 */
export function resolveFallbackModel(env: Env, model: string): FallbackModelResolution {
  const raw = (env.DEEPSEEK_FALLBACK_MODEL ?? '').trim();
  if (raw === '') {
    return { model: null, warnings: [] };
  }
  if (!MODEL_ID.test(raw)) {
    return { model: null, warnings: [`Ignoring DEEPSEEK_FALLBACK_MODEL="${raw}": expected a model id; no fallback model.`] };
  }
  if (raw === model) {
    return {
      model: null,
      warnings: [`Ignoring DEEPSEEK_FALLBACK_MODEL="${raw}": it is DEEPSEEK_MODEL itself; no fallback model.`]
    };
  }
  return { model: raw, warnings: [] };
}

export const DEFAULT_TOOL_TIMEOUT_MS = 60_000;

/**
 * MCP_TOOL_TIMEOUT_MS: how long one MCP tool call may run (ms). At that bound the call ends with an error and the MCP
 * server is told to stop it (notifications/cancelled). It is the MCP request's own timeout: the SDK ends a request it
 * is given without one at its default of 60 s, which used to cut every longer setting to 60 s.
 */
export function resolveToolTimeoutMs(env: Env): TimeoutResolution {
  return resolveTimeoutMs(env, 'MCP_TOOL_TIMEOUT_MS', DEFAULT_TOOL_TIMEOUT_MS);
}

/** Buzz 1.x gives session/new 60 s (block/buzz-app, acp/process.ts), so a server that hangs must be given up on first. */
export const DEFAULT_MCP_CONNECT_TIMEOUT_MS = 30_000;

/**
 * MCP_CONNECT_TIMEOUT_MS: how long an HTTP server of session/new may take to connect and list its tools, and how long
 * each later tool list may take (ms). The servers of one session connect side by side (src/mcp-http.ts).
 */
export function resolveMcpConnectTimeoutMs(env: Env): TimeoutResolution {
  return resolveTimeoutMs(env, 'MCP_CONNECT_TIMEOUT_MS', DEFAULT_MCP_CONNECT_TIMEOUT_MS);
}

export const DEFAULT_MAX_RETRIES = 2;
export const MAX_MAX_RETRIES = 5;

export interface MaxRetriesResolution {
  retries: number;
  warnings: string[];
}

/**
 * DEEPSEEK_MAX_RETRIES: how many more times one model call is sent after a failure that may pass (src/model-retry.ts)
 * and that came before any of its text reached the client. 0 turns retries off, as in 0.5.1; at most 5.
 */
export function resolveMaxRetries(env: Env): MaxRetriesResolution {
  const raw = (env.DEEPSEEK_MAX_RETRIES ?? '').trim();
  if (raw === '') {
    return { retries: DEFAULT_MAX_RETRIES, warnings: [] };
  }
  const value = raw === '0' ? 0 : parsePositiveInt(raw);
  if (value === null || value > MAX_MAX_RETRIES) {
    return {
      retries: DEFAULT_MAX_RETRIES,
      warnings: [
        `Ignoring DEEPSEEK_MAX_RETRIES="${raw}": expected an integer from 0 to ${MAX_MAX_RETRIES.toString()}; ` +
          `using ${DEFAULT_MAX_RETRIES.toString()}.`
      ]
    };
  }
  return { retries: value, warnings: [] };
}

export const DEFAULT_REPLY_NUDGES = 1;
export const MAX_REPLY_NUDGES = 3;

export interface ReplyNudgesResolution {
  nudges: number;
  warnings: string[];
}

/**
 * ACP_REPLY_NUDGES: how many times a turn that answers a Buzz event (its prompt names an `Event ID:`) and ends with an
 * answer in its own text, having posted nothing, is asked to post it (src/turn-stop.ts replyNudgeNotice). A client such
 * as buzz-acp relays no text the agent writes, so that answer reached nobody. 0 turns the nudge off; at most 3, since a
 * model that still does not post after that will not.
 */
export function resolveReplyNudges(env: Env): ReplyNudgesResolution {
  const raw = (env.ACP_REPLY_NUDGES ?? '').trim();
  if (raw === '') {
    return { nudges: DEFAULT_REPLY_NUDGES, warnings: [] };
  }
  const value = raw === '0' ? 0 : parsePositiveInt(raw);
  if (value === null || value > MAX_REPLY_NUDGES) {
    return {
      nudges: DEFAULT_REPLY_NUDGES,
      warnings: [
        `Ignoring ACP_REPLY_NUDGES="${raw}": expected an integer from 0 to ${MAX_REPLY_NUDGES.toString()}; ` +
          `using ${DEFAULT_REPLY_NUDGES.toString()}.`
      ]
    };
  }
  return { nudges: value, warnings: [] };
}

export const DEFAULT_WRAPUP_ITERATIONS = 2;
export const MAX_WRAPUP_ITERATIONS = 5;

export interface WrapupIterationsResolution {
  iterations: number;
  warnings: string[];
}

/**
 * ACP_WRAPUP_ITERATIONS: the model calls a turn still gets after the adapter stopped it (circuit breaker, iteration
 * limit), so the model can tell the person why (src/turn-stop.ts). 0 turns the wrap-up off; at most 5, since the
 * wrap-up is a last word, not more work. Two leave room for reading the thread, then replying.
 */
export function resolveWrapupIterations(env: Env): WrapupIterationsResolution {
  const raw = (env.ACP_WRAPUP_ITERATIONS ?? '').trim();
  if (raw === '') {
    return { iterations: DEFAULT_WRAPUP_ITERATIONS, warnings: [] };
  }
  const value = raw === '0' ? 0 : parsePositiveInt(raw);
  if (value === null || value > MAX_WRAPUP_ITERATIONS) {
    return {
      iterations: DEFAULT_WRAPUP_ITERATIONS,
      warnings: [
        `Ignoring ACP_WRAPUP_ITERATIONS="${raw}": expected an integer from 0 to ${MAX_WRAPUP_ITERATIONS.toString()}; ` +
          `using ${DEFAULT_WRAPUP_ITERATIONS.toString()}.`
      ]
    };
  }
  return { iterations: value, warnings: [] };
}
