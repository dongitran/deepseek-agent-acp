/**
 * Buzz 1.x (block/buzz-app), where the adapter has to tell it apart from buzz-acp: its tools come over HTTP MCP as the
 * `buzz` server, its turn prompts are tagged sections that name no `Event ID:`, and it posts none of the text an agent
 * writes. Only what the agent sends with a tool reaches the thread.
 */

/** The tools of its `buzz` server that post a message; a reaction or a read posts none. */
const POSTING_TOOLS: ReadonlySet<string> = new Set(['send', 'reply_in_subthread', 'edit']);

/** Whether a successful call of this tool of an HTTP MCP server posts a message in Buzz 1.x. */
export function postsBuzzMessage(route: { server: string; tool: string } | undefined): boolean {
  return route !== undefined && route.server === 'buzz' && POSTING_TOOLS.has(route.tool);
}

/**
 * A mention or DM as Buzz 1.x delivers one: the `<mention>` section, then the message's record (`<buzz-event>`, one line
 * of JSON). Buzz escapes these tags in what others wrote, so a message or a wake's text cannot fake them.
 */
const MENTION = /\n<\/mention>\n\n<buzz-event>\n\{[^\n]*\}\n<\/buzz-event>(?:\n|$)/;

/** What it adds to a turn it gives again after an interruption: that turn may have posted its answer already. */
const GIVEN_AGAIN = '\n\nNote: Your turn on this message stopped before it finished';

/**
 * Whether the prompt of a Buzz 1.x turn waits for an answer. The turn of a wake, a watch or a timer has no mention, and
 * one given again is not sure to still wait.
 */
export function awaitsBuzzReply(prompt: string): boolean {
  return MENTION.test(prompt) && !prompt.includes(GIVEN_AGAIN);
}
