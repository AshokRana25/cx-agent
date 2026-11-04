// Mock CRM + device backend. Each conversation gets its own deep copy of the
// "world" so the eval harness can inspect the final state after a conversation
// (τ-bench style: grade what the agent DID, not just what it SAID).
import { randomUUID } from "node:crypto";
import seed from "./data/customers.json" with { type: "json" };
import type Anthropic from "@anthropic-ai/sdk";

export type PlanId = "lite_5gb" | "standard_20gb" | "unlimited_5g";

export const PLAN_FEES: Record<PlanId, number> = {
  lite_5gb: 2980,
  standard_20gb: 4980,
  unlimited_5g: 7480,
};

export interface Device {
  id: string;
  model: string;
  status: "online" | "offline" | "degraded";
}

export interface Customer {
  id: string;
  name: string;
  phone: string;
  postcode: string;
  language: string;
  plan: string;
  monthlyFee: number;
  tenureMonths: number;
  lastDiscountMonthsAgo: number | null;
  devices: Device[];
  openTickets: { id: string; type: string; priority: string; summary: string }[];
  balanceDue: number;
  discount?: { percent: number; months: number };
  credits?: number;
  cancelled?: boolean;
  pendingPlan?: string;
}

/** One entry per tool call — including calls a guardrail blocked. */
export interface ActionLog {
  tool: string;
  input: unknown;
  ok: boolean;
  /** Set when a code-level policy guardrail rejected the call. */
  blockedBy?: string;
  at: number;
}

export interface TurnTrace {
  id: string;
  userMessage: string;
  startedAt: number;
  latencyMs: number;
  firstTokenMs: number | null;
  iterations: number;
  stopReason: string | null;
  model: string;
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number };
  toolCalls: { name: string; input: unknown; ok: boolean; ms: number; blockedBy?: string }[];
}

export interface Session {
  id: string;
  createdAt: number;
  customers: Customer[];
  verifiedCustomerId: string | null;
  failedVerifications: number;
  escalated: { reason: string; summary: string } | null;
  actions: ActionLog[];
  messages: Anthropic.Beta.BetaMessageParam[];
  traces: TurnTrace[];
  /** Per-device diagnostic call counter, so diagnostics evolve realistically. */
  diagnosticRuns: Record<string, number>;
}

export function createSession(): Session {
  return {
    id: randomUUID(),
    createdAt: Date.now(),
    customers: structuredClone(seed) as Customer[],
    verifiedCustomerId: null,
    failedVerifications: 0,
    escalated: null,
    actions: [],
    messages: [],
    traces: [],
    diagnosticRuns: {},
  };
}

export function verifiedCustomer(s: Session): Customer | null {
  return s.customers.find((c) => c.id === s.verifiedCustomerId) ?? null;
}

/** Normalise phone numbers so "09011112222" and "090-1111-2222" both match. */
export const normalise = (v: string) => v.replace(/[^0-9]/g, "");

/** Deterministic fake diagnostics so evals are reproducible. */
export function diagnose(s: Session, device: Device): { status: string; finding: string } {
  const run = (s.diagnosticRuns[device.id] = (s.diagnosticRuns[device.id] ?? 0) + 1);
  if (device.status === "online") return { status: "online", finding: "ok" };
  if (device.status === "degraded") return { status: "degraded", finding: "firmware_outdated" };
  // offline
  return run === 1
    ? { status: "offline", finding: "power_cycle_recommended" }
    : { status: "offline", finding: "hardware_fault_suspected" };
}
