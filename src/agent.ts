// The agent loop. We own the loop (instead of the SDK tool runner) so every
// iteration can be traced, every tool call validated + guarded, and events
// streamed to the UI. This is the core of the "Agent Development Lifecycle".
import Anthropic from "@anthropic-ai/sdk";
import { randomUUID } from "node:crypto";
import type { Session, TurnTrace } from "./crm.js";
import { SYSTEM_PROMPT } from "./prompts.js";
import { TOOLS, executeTool } from "./tools.js";

export const MODEL = "claude-opus-5-5";
const MAX_ITERATIONS = 12; // hard stop against runaway tool loops

export type AgentEvent =
  | { type: "text"; delta: string }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; name: string; ok: boolean; content: string; blockedBy?: string }
  | { type: "done"; trace: TurnTrace }
  | { type: "error"; message: string };

/** The slice of the SDK the loop uses. Tests inject a scripted fake here. */
export type ModelClient = Pick<Anthropic, "beta">;

let defaultClient: Anthropic | null = null;
const getDefaultClient = () => (defaultClient ??= new Anthropic()); // reads ANTHROPIC_API_KEY

export async function runTurn(
  session: Session,
  userText: string,
  emit: (e: AgentEvent) => void = () => {},
  injectedClient?: ModelClient,
): Promise<TurnTrace> {
  const trace: TurnTrace = {
    id: randomUUID(),
    userMessage: userText,
    startedAt: Date.now(),
    latencyMs: 0,
    firstTokenMs: null,
    iterations: 0,
    stopReason: null,
    model: MODEL,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    toolCalls: [],
  };
  if (!injectedClient && !process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
    emit({ type: "error", message: "No API key: copy .env.example to .env and set ANTHROPIC_API_KEY, then restart." });
    trace.stopReason = "error";
    emit({ type: "done", trace });
    return trace;
  }
  session.messages.push({ role: "user", content: userText });
  const client = injectedClient ?? getDefaultClient();

  try {
    while (trace.iterations < MAX_ITERATIONS) {
      trace.iterations++;

      const stream = client.beta.messages.stream({
        model: MODEL,
        max_tokens: 16000,
        // Effort is the main quality/latency/cost dial. Chat-style support works well at "medium".
        output_config: { effort: "medium" },
        // Automatic prompt caching: tools + system + history prefix is reused every iteration.
        cache_control: { type: "ephemeral" },
        // If a safety classifier declines, the API retries on a fallback model in the same call.
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        system: SYSTEM_PROMPT,
        tools: TOOLS,
        messages: session.messages,
      });

      stream.on("text", (delta) => {
        trace.firstTokenMs ??= Date.now() - trace.startedAt;
        emit({ type: "text", delta });
      });

      const message = await stream.finalMessage();
      const u = message.usage;
      trace.usage.input += u.input_tokens;
      trace.usage.output += u.output_tokens;
      trace.usage.cacheRead += u.cache_read_input_tokens ?? 0;
      trace.usage.cacheWrite += u.cache_creation_input_tokens ?? 0;
      trace.stopReason = message.stop_reason;
      trace.model = message.model;

      // Always append the full content (incl. thinking blocks) — never just the text.
      session.messages.push({ role: "assistant", content: message.content });

      if (message.stop_reason === "refusal") {
        const msg = "I'm sorry, I can't help with that here. Let me connect you with a human specialist.";
        emit({ type: "text", delta: msg });
        session.escalated ??= { reason: "model_refusal", summary: "Conversation stopped by a safety refusal." };
        break;
      }
      if (message.stop_reason === "pause_turn") continue;
      if (message.stop_reason === "max_tokens") throw new Error("Response hit max_tokens; tool input may be truncated.");

      const toolUses = message.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
      if (toolUses.length === 0) break; // end_turn — the agent replied to the customer

      // Execute every tool call, then return ALL results in ONE user message.
      const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
      for (const call of toolUses) {
        emit({ type: "tool_call", id: call.id, name: call.name, input: call.input });
        const t0 = Date.now();
        const out = executeTool(session, call.name, call.input);
        trace.toolCalls.push({ name: call.name, input: call.input, ok: out.ok, ms: Date.now() - t0, blockedBy: out.blockedBy });
        emit({ type: "tool_result", id: call.id, name: call.name, ok: out.ok, content: out.content, blockedBy: out.blockedBy });
        results.push({ type: "tool_result", tool_use_id: call.id, content: out.content, is_error: !out.ok });
      }
      session.messages.push({ role: "user", content: results });
    }
    if (trace.iterations >= MAX_ITERATIONS && trace.stopReason === "tool_use") {
      // Runaway loop: stop spending tokens and hand over instead of failing silently.
      trace.stopReason = "max_iterations";
      session.escalated ??= { reason: "max_iterations", summary: `Agent stopped after ${MAX_ITERATIONS} model calls in one turn.` };
      emit({ type: "error", message: `Stopped after ${MAX_ITERATIONS} model calls; a human specialist will follow up.` });
    }
  } catch (err) {
    const message =
      err instanceof Anthropic.AuthenticationError
        ? "Missing or invalid ANTHROPIC_API_KEY."
        : err instanceof Anthropic.RateLimitError
          ? "Rate limited by the API — please retry in a moment."
          : err instanceof Anthropic.APIError
            ? `API error ${err.status}: ${err.message}`
            : (err as Error).message;
    emit({ type: "error", message });
    // Roll back a dangling user message so the next turn starts from a valid history.
    if (session.messages.at(-1)?.role === "user" && typeof session.messages.at(-1)?.content === "string") {
      session.messages.pop();
    }
    trace.stopReason = "error";
  }

  trace.latencyMs = Date.now() - trace.startedAt;
  session.traces.push(trace);
  emit({ type: "done", trace });
  return trace;
}

/** Concatenate the text of the last assistant message (used by the CLI and evals). */
export function lastAssistantText(session: Session): string {
  for (let i = session.messages.length - 1; i >= 0; i--) {
    const m = session.messages[i];
    if (m.role !== "assistant" || typeof m.content === "string") continue;
    const text = m.content
      .map((b) => (b.type === "text" ? b.text : ""))
      .join("")
      .trim();
    if (text) return text;
  }
  return "";
}
