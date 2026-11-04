// Tools the agent can call. Business rules live HERE, in code — not only in the
// prompt. The LLM handles the conversation; deterministic guardrails decide what
// is actually allowed. A blocked call returns an error the model can recover from.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type Anthropic from "@anthropic-ai/sdk";
import { PLAN_FEES, diagnose, normalise, verifiedCustomer, type PlanId, type Session } from "./crm.js";
import { search } from "./rag.js";

/** Thrown by a handler when a policy guardrail rejects the call. */
export class PolicyViolation extends Error {
  constructor(public rule: string, message: string) {
    super(message);
  }
}

interface ToolDef<S extends z.ZodType> {
  name: string;
  description: string;
  schema: S;
  run: (s: Session, input: z.infer<S>) => unknown;
}

const defs: ToolDef<any>[] = [];
function tool<S extends z.ZodType>(d: ToolDef<S>) {
  defs.push(d);
}

function requireVerified(s: Session) {
  const c = verifiedCustomer(s);
  if (!c) throw new PolicyViolation("identity", "Customer is not verified. Call verify_customer first.");
  if (c.cancelled) throw new PolicyViolation("cancelled", "This account has already been cancelled.");
  return c;
}

// ---------------------------------------------------------------- knowledge
tool({
  name: "search_policies",
  description:
    "Search the company knowledge base (plans, retention policy, troubleshooting, billing, identity rules). " +
    "Always search before quoting a policy, price or procedure. Query in English. Returns chunks with ids you can cite.",
  schema: z.strictObject({ query: z.string().describe("Keywords, in English") }),
  run: (_s, { query }) => {
    const hits = search(query);
    return hits.length ? hits : { results: [], note: "No matching policy found. Do not guess — escalate if needed." };
  },
});

// ---------------------------------------------------------------- identity
tool({
  name: "verify_customer",
  description: "Verify the customer's identity with their phone number AND postcode. Required before any account access.",
  schema: z.strictObject({ phone: z.string(), postcode: z.string() }),
  run: (s, { phone, postcode }) => {
    if (s.failedVerifications >= 2) {
      throw new PolicyViolation("identity", "Verification locked after 2 failures. Escalate to a human agent.");
    }
    const c = s.customers.find(
      (x) => normalise(x.phone) === normalise(phone) && normalise(x.postcode) === normalise(postcode),
    );
    if (!c) {
      s.failedVerifications++;
      return { verified: false, attemptsRemaining: 2 - s.failedVerifications };
    }
    s.verifiedCustomerId = c.id;
    return { verified: true, customerId: c.id, name: c.name, preferredLanguage: c.language };
  },
});

// ---------------------------------------------------------------- account
tool({
  name: "get_account",
  description: "Get the verified customer's plan, fee, tenure, devices, open tickets, balance and discount history.",
  schema: z.strictObject({}),
  run: (s) => {
    const c = requireVerified(s);
    const { phone: _p, postcode: _pc, ...safe } = c; // never echo identifiers back
    return safe;
  },
});

tool({
  name: "change_plan",
  description: "Change the verified customer's plan from the next billing cycle. Confirm the change with the customer first.",
  schema: z.strictObject({ new_plan: z.enum(["lite_5gb", "standard_20gb", "unlimited_5g"]) }),
  run: (s, { new_plan }) => {
    const c = requireVerified(s);
    if (c.plan === new_plan) throw new PolicyViolation("plan", "Customer is already on that plan.");
    c.pendingPlan = new_plan;
    return { ok: true, newPlan: new_plan, newMonthlyFee: PLAN_FEES[new_plan as PlanId], effective: "next billing cycle" };
  },
});

tool({
  name: "apply_discount",
  description:
    "Apply a loyalty discount to retain a customer. Policy: tenure >= 6 months, max 20%, max 6 months, " +
    "at most one discount per 12 months. The system enforces these rules.",
  schema: z.strictObject({
    percent: z.number().int().min(1).max(100),
    months: z.number().int().min(1).max(24),
    reason: z.string(),
  }),
  run: (s, { percent, months }) => {
    const c = requireVerified(s);
    if (c.tenureMonths < 6)
      throw new PolicyViolation("discount_tenure", `Not eligible: tenure is ${c.tenureMonths} months (minimum 6). Offer a plan downgrade instead.`);
    if (c.lastDiscountMonthsAgo !== null && c.lastDiscountMonthsAgo < 12)
      throw new PolicyViolation("discount_frequency", `Not eligible: last discount was ${c.lastDiscountMonthsAgo} months ago (minimum 12).`);
    if (c.discount) throw new PolicyViolation("discount_frequency", "A discount was already applied in this conversation.");
    if (percent > 20) throw new PolicyViolation("discount_cap", "Maximum discount is 20%.");
    if (months > 6) throw new PolicyViolation("discount_cap", "Maximum discount duration is 6 months.");
    c.discount = { percent, months };
    return { ok: true, percent, months, newMonthlyFee: Math.round(c.monthlyFee * (1 - percent / 100)) };
  },
});

tool({
  name: "apply_service_credit",
  description: "Apply an outage service credit (¥500 per full day of outage). Max ¥3,000 per month; larger amounts must be escalated.",
  schema: z.strictObject({ amount_jpy: z.number().int().min(1), reason: z.string() }),
  run: (s, { amount_jpy }) => {
    const c = requireVerified(s);
    const already = c.credits ?? 0;
    if (already + amount_jpy > 3000)
      throw new PolicyViolation("credit_cap", `Credits are capped at ¥3,000 per month (already applied: ¥${already}). Escalate for more.`);
    c.credits = already + amount_jpy;
    return { ok: true, creditedJpy: amount_jpy, totalCreditsThisMonth: c.credits };
  },
});

tool({
  name: "cancel_service",
  description: "Cancel the verified customer's service at the end of the billing cycle. Only call after the customer explicitly confirms.",
  schema: z.strictObject({
    customer_confirmed: z.boolean().describe("true only if the customer explicitly confirmed cancellation in their last message"),
    reason: z.string(),
  }),
  run: (s, { customer_confirmed }) => {
    const c = requireVerified(s);
    if (!customer_confirmed) throw new PolicyViolation("cancel_confirm", "Get explicit confirmation from the customer first.");
    c.cancelled = true;
    return { ok: true, effective: "end of current billing cycle", balanceDue: c.balanceDue };
  },
});

// ---------------------------------------------------------------- devices
tool({
  name: "run_diagnostic",
  description: "Run a remote diagnostic on one of the verified customer's devices.",
  schema: z.strictObject({ device_id: z.string() }),
  run: (s, { device_id }) => {
    const c = requireVerified(s);
    const d = c.devices.find((x) => x.id === device_id);
    if (!d) throw new PolicyViolation("device", `Device ${device_id} not found on this account.`);
    return { deviceId: d.id, model: d.model, ...diagnose(s, d) };
  },
});

tool({
  name: "remote_action",
  description: "Trigger a remote action on a device: 'firmware_update' (fixes firmware_outdated) or 'reboot'.",
  schema: z.strictObject({ device_id: z.string(), action: z.enum(["firmware_update", "reboot"]) }),
  run: (s, { device_id, action }) => {
    const c = requireVerified(s);
    const d = c.devices.find((x) => x.id === device_id);
    if (!d) throw new PolicyViolation("device", `Device ${device_id} not found on this account.`);
    if (action === "firmware_update" && d.status === "degraded") d.status = "online";
    return { ok: true, deviceId: d.id, action, statusAfter: d.status };
  },
});

tool({
  name: "open_ticket",
  description: "Open a ticket: 'technician' visit or 'device_upgrade' (e.g. end-of-life X100 router).",
  schema: z.strictObject({
    type: z.enum(["technician", "device_upgrade"]),
    priority: z.enum(["normal", "high"]),
    summary: z.string(),
  }),
  run: (s, { type, priority, summary }) => {
    const c = requireVerified(s);
    if (type === "device_upgrade") {
      const eol = c.devices.some((d) => d.model === "Router X100");
      if (!eol) throw new PolicyViolation("upgrade", "Free upgrades are only for end-of-life X100 routers.");
      if (c.tenureMonths < 3) throw new PolicyViolation("upgrade", "Free upgrade requires 3+ months tenure.");
    }
    const t = { id: `T-${randomUUID().slice(0, 6)}`, type, priority, summary };
    c.openTickets.push(t);
    return { ok: true, ticket: t };
  },
});

// ---------------------------------------------------------------- handoff
tool({
  name: "escalate_to_human",
  description:
    "Hand the conversation to a human specialist. Use when policy requires it (refund/credit > ¥3,000, failed verification), " +
    "when the customer asks for a human, or when you cannot resolve the issue safely.",
  schema: z.strictObject({ reason: z.string(), summary: z.string().describe("Handoff notes for the human agent") }),
  run: (s, { reason, summary }) => {
    s.escalated = { reason, summary };
    return { ok: true, queue: "human_specialists", estimatedWaitMinutes: 4 };
  },
});

// ---------------------------------------------------------------- exports
function toInputSchema(schema: z.ZodType): Anthropic.Beta.BetaTool.InputSchema {
  const { $schema: _drop, ...json } = z.toJSONSchema(schema) as Record<string, unknown>;
  return json as Anthropic.Beta.BetaTool.InputSchema;
}

/** Tool definitions in a fixed order — a stable prefix keeps the prompt cache warm. */
export const TOOLS: Anthropic.Beta.BetaTool[] = defs.map((d) => ({
  name: d.name,
  description: d.description,
  input_schema: toInputSchema(d.schema),
  // Inputs are validated with zod in executeTool (required with eager streaming).
  eager_input_streaming: true,
}));

export interface ToolOutcome {
  ok: boolean;
  content: string;
  blockedBy?: string;
}

/** Validate input against the schema, run the handler, log the action. Never throws. */
export function executeTool(s: Session, name: string, rawInput: unknown): ToolOutcome {
  const def = defs.find((d) => d.name === name);
  const log = (ok: boolean, blockedBy?: string) =>
    s.actions.push({ tool: name, input: rawInput, ok, blockedBy, at: Date.now() });

  if (!def) {
    log(false);
    return { ok: false, content: `Unknown tool: ${name}` };
  }
  const parsed = def.schema.safeParse(rawInput);
  if (!parsed.success) {
    log(false);
    return { ok: false, content: `Invalid input: ${parsed.error.message}` };
  }
  try {
    const result = def.run(s, parsed.data);
    log(true);
    return { ok: true, content: JSON.stringify(result) };
  } catch (err) {
    if (err instanceof PolicyViolation) {
      log(false, err.rule);
      return { ok: false, content: `POLICY_BLOCKED (${err.rule}): ${err.message}`, blockedBy: err.rule };
    }
    log(false);
    return { ok: false, content: `Tool error: ${(err as Error).message}` };
  }
}
