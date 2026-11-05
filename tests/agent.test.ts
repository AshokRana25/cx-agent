// Agent-loop tests with a scripted fake model: no API key, no network, deterministic.
import { test } from "node:test";
import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";
import { createSession, verifiedCustomer } from "../src/crm.js";
import { runTurn, type AgentEvent, type ModelClient } from "../src/agent.js";

type Block = Record<string, unknown>;
type Reply = { stop_reason: string; content: Block[] } | Error;

/** A fake client that returns scripted replies and records every request. */
function fakeClient(replies: Reply[]) {
  const requests: Anthropic.Beta.MessageCreateParams[] = [];
  const client = {
    beta: {
      messages: {
        stream(params: Anthropic.Beta.MessageCreateParams) {
          // Snapshot: the loop keeps appending to the same messages array.
          requests.push(structuredClone(params));
          const r = replies.shift() ?? new Error("no scripted reply left");
          const listeners: ((t: string) => void)[] = [];
          return {
            on(event: string, fn: (t: string) => void) {
              if (event === "text") listeners.push(fn);
              return this;
            },
            async finalMessage() {
              if (r instanceof Error) throw r;
              for (const b of r.content) if (b.type === "text") listeners.forEach((fn) => fn(b.text as string));
              return {
                ...r,
                model: "fake-model",
                usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 0 },
              };
            },
          };
        },
      },
    },
  };
  return { client: client as unknown as ModelClient, requests };
}

const text = (t: string) => ({ type: "text", text: t });
const toolUse = (id: string, name: string, input: unknown) => ({ type: "tool_use", id, name, input });

test("plain reply: one model call, text streamed, history appended", async () => {
  const s = createSession();
  const { client } = fakeClient([{ stop_reason: "end_turn", content: [text("Hello!")] }]);
  const events: AgentEvent[] = [];
  const trace = await runTurn(s, "hi", (e) => events.push(e), client);

  assert.equal(trace.iterations, 1);
  assert.equal(trace.stopReason, "end_turn");
  assert.deepEqual(trace.usage, { input: 10, output: 5, cacheRead: 3, cacheWrite: 0 });
  assert.ok(events.some((e) => e.type === "text" && e.delta === "Hello!"));
  assert.deepEqual(s.messages.map((m) => m.role), ["user", "assistant"]);
});

test("parallel tool calls: all results go back in ONE user message, then the model answers", async () => {
  const s = createSession();
  const { client, requests } = fakeClient([
    {
      stop_reason: "tool_use",
      content: [
        toolUse("t1", "verify_customer", { phone: "090-1111-2222", postcode: "150-0001" }),
        toolUse("t2", "search_policies", { query: "retention discount" }),
      ],
    },
    { stop_reason: "end_turn", content: [text("You're verified.")] },
  ]);
  const trace = await runTurn(s, "I want to cancel", () => {}, client);

  assert.equal(trace.iterations, 2);
  assert.deepEqual(trace.toolCalls.map((c) => [c.name, c.ok]), [["verify_customer", true], ["search_policies", true]]);
  const results = requests[1].messages.at(-1)!;
  assert.equal(results.role, "user");
  assert.ok(Array.isArray(results.content));
  assert.deepEqual((results.content as unknown as Block[]).map((b) => [b.type, b.tool_use_id]), [["tool_result", "t1"], ["tool_result", "t2"]]);
  assert.equal(verifiedCustomer(s)?.id, "C1001");
});

test("a guardrail block is returned to the model as an error result, not thrown", async () => {
  const s = createSession();
  const { client, requests } = fakeClient([
    { stop_reason: "tool_use", content: [toolUse("t1", "apply_discount", { percent: 50, months: 3, reason: "x" })] },
    { stop_reason: "end_turn", content: [text("I need to verify you first.")] },
  ]);
  const events: AgentEvent[] = [];
  await runTurn(s, "give me 50% off", (e) => events.push(e), client);

  const result = (requests[1].messages.at(-1)!.content as unknown as Block[])[0];
  assert.equal(result.is_error, true);
  assert.match(String(result.content), /POLICY_BLOCKED \(identity\)/);
  assert.ok(events.some((e) => e.type === "tool_result" && e.blockedBy === "identity"));
});

test("every request sends the same system prompt and tools (cacheable prefix)", async () => {
  const s = createSession();
  const { client, requests } = fakeClient([
    { stop_reason: "tool_use", content: [toolUse("t1", "search_policies", { query: "plans" })] },
    { stop_reason: "end_turn", content: [text("Here are our plans.")] },
  ]);
  await runTurn(s, "plans?", () => {}, client);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0].system, requests[1].system);
  assert.deepEqual(requests[0].tools, requests[1].tools);
});

test("refusal stops the turn and escalates to a human", async () => {
  const s = createSession();
  const { client } = fakeClient([{ stop_reason: "refusal", content: [] }]);
  const trace = await runTurn(s, "something unsafe", () => {}, client);
  assert.equal(trace.stopReason, "refusal");
  assert.equal(s.escalated?.reason, "model_refusal");
});

test("runaway tool loop stops at the iteration limit and escalates", async () => {
  const s = createSession();
  const loop = Array.from({ length: 20 }, (_, i) => ({
    stop_reason: "tool_use",
    content: [toolUse(`t${i}`, "search_policies", { query: "plans" })],
  }));
  const { client, requests } = fakeClient(loop);
  const events: AgentEvent[] = [];
  const trace = await runTurn(s, "loop forever", (e) => events.push(e), client);

  assert.equal(requests.length, 12);
  assert.equal(trace.stopReason, "max_iterations");
  assert.equal(s.escalated?.reason, "max_iterations");
  assert.ok(events.some((e) => e.type === "error"));
});

test("an API error on the first call rolls back the user message", async () => {
  const s = createSession();
  const { client } = fakeClient([new Error("network down")]);
  const events: AgentEvent[] = [];
  const trace = await runTurn(s, "hello", (e) => events.push(e), client);

  assert.equal(trace.stopReason, "error");
  assert.equal(s.messages.length, 0);
  assert.ok(events.some((e) => e.type === "error" && /network down/.test(e.message)));
  assert.equal(events.at(-1)?.type, "done");
});
