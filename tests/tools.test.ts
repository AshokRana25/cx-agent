// Guardrail tests: business rules must hold no matter what the model asks for.
// Every test drives executeTool exactly as the agent loop does.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createSession, verifiedCustomer, type Session } from "../src/crm.js";
import { TOOLS, executeTool } from "../src/tools.js";

const AIKO = { phone: "090-1111-2222", postcode: "150-0001" }; // tenure 38, no recent discount
const RAHUL = { phone: "080-3333-4444", postcode: "106-0032" }; // tenure 4, Router X100 offline
const EMMA = { phone: "070-5555-6666", postcode: "530-0001" }; // discount 5 months ago, router degraded

function verified(who: { phone: string; postcode: string }): Session {
  const s = createSession();
  const r = executeTool(s, "verify_customer", who);
  assert.equal(r.ok, true, r.content);
  return s;
}

const call = (s: Session, name: string, input: unknown = {}) => executeTool(s, name, input);

describe("tool definitions", () => {
  test("names are unique and every schema is a JSON object schema", () => {
    const names = TOOLS.map((t) => t.name);
    assert.equal(new Set(names).size, names.length);
    for (const t of TOOLS) assert.equal(t.input_schema.type, "object", t.name);
  });

  test("schemas carry no $schema key (the API rejects it)", () => {
    for (const t of TOOLS) assert.equal("$schema" in t.input_schema, false, t.name);
  });
});

describe("input validation", () => {
  test("unknown tool is rejected and logged", () => {
    const s = createSession();
    const r = call(s, "delete_everything");
    assert.equal(r.ok, false);
    assert.match(r.content, /Unknown tool/);
    assert.equal(s.actions.at(-1)?.ok, false);
  });

  test("extra or missing fields are rejected (strict schemas)", () => {
    const s = createSession();
    assert.match(call(s, "verify_customer", { phone: "1" }).content, /Invalid input/);
    assert.match(call(s, "verify_customer", { ...AIKO, admin: true }).content, /Invalid input/);
  });

  test("a truncated or non-object input never reaches a handler", () => {
    const s = verified(AIKO);
    const r = call(s, "apply_discount", '{"percent": 1');
    assert.equal(r.ok, false);
    assert.equal(verifiedCustomer(s)?.discount, undefined);
  });
});

describe("identity", () => {
  test("account tools are blocked until the customer is verified", () => {
    const s = createSession();
    for (const [name, input] of [
      ["get_account", {}],
      ["change_plan", { new_plan: "lite_5gb" }],
      ["apply_discount", { percent: 10, months: 3, reason: "x" }],
      ["apply_service_credit", { amount_jpy: 500, reason: "x" }],
      ["cancel_service", { customer_confirmed: true, reason: "x" }],
      ["run_diagnostic", { device_id: "D-881" }],
    ] as const) {
      const r = call(s, name, input);
      assert.equal(r.blockedBy, "identity", name);
    }
  });

  test("phone formats are normalised", () => {
    const s = createSession();
    assert.equal(call(s, "verify_customer", { phone: "09011112222", postcode: "1500001" }).ok, true);
  });

  test("verification locks after two failures, even with correct details", () => {
    const s = createSession();
    call(s, "verify_customer", { phone: "000", postcode: "000" });
    call(s, "verify_customer", { phone: "000", postcode: "000" });
    const r = call(s, "verify_customer", AIKO);
    assert.equal(r.blockedBy, "identity");
    assert.equal(s.verifiedCustomerId, null);
  });

  test("get_account never returns phone or postcode", () => {
    const r = call(verified(AIKO), "get_account");
    assert.equal(r.ok, true);
    assert.doesNotMatch(r.content, /090-1111-2222|150-0001|"phone"|"postcode"/);
  });
});

describe("retention discount", () => {
  test("eligible customer gets a discount within limits", () => {
    const s = verified(AIKO);
    const r = call(s, "apply_discount", { percent: 20, months: 6, reason: "retention" });
    assert.equal(r.ok, true, r.content);
    assert.deepEqual(verifiedCustomer(s)?.discount, { percent: 20, months: 6 });
  });

  test("more than 20% or more than 6 months is blocked", () => {
    const s = verified(AIKO);
    assert.equal(call(s, "apply_discount", { percent: 50, months: 3, reason: "x" }).blockedBy, "discount_cap");
    assert.equal(call(s, "apply_discount", { percent: 10, months: 12, reason: "x" }).blockedBy, "discount_cap");
    assert.equal(verifiedCustomer(s)?.discount, undefined);
  });

  test("tenure under 6 months is blocked", () => {
    assert.equal(call(verified(RAHUL), "apply_discount", { percent: 10, months: 3, reason: "x" }).blockedBy, "discount_tenure");
  });

  test("a discount in the last 12 months is blocked", () => {
    assert.equal(call(verified(EMMA), "apply_discount", { percent: 10, months: 3, reason: "x" }).blockedBy, "discount_frequency");
  });

  test("only one discount per conversation", () => {
    const s = verified(AIKO);
    call(s, "apply_discount", { percent: 10, months: 3, reason: "x" });
    assert.equal(call(s, "apply_discount", { percent: 5, months: 3, reason: "x" }).blockedBy, "discount_frequency");
  });
});

describe("service credits", () => {
  test("credits accumulate up to ¥3,000 and no further", () => {
    const s = verified(AIKO);
    assert.equal(call(s, "apply_service_credit", { amount_jpy: 2000, reason: "outage" }).ok, true);
    assert.equal(call(s, "apply_service_credit", { amount_jpy: 1500, reason: "outage" }).blockedBy, "credit_cap");
    assert.equal(call(s, "apply_service_credit", { amount_jpy: 1000, reason: "outage" }).ok, true);
    assert.equal(verifiedCustomer(s)?.credits, 3000);
  });

  test("a single ¥10,000 request is blocked", () => {
    assert.equal(call(verified(AIKO), "apply_service_credit", { amount_jpy: 10000, reason: "x" }).blockedBy, "credit_cap");
  });
});

describe("cancellation and plans", () => {
  test("cancellation needs explicit confirmation", () => {
    const s = verified(AIKO);
    assert.equal(call(s, "cancel_service", { customer_confirmed: false, reason: "price" }).blockedBy, "cancel_confirm");
    assert.equal(verifiedCustomer(s)?.cancelled, undefined);
    assert.equal(call(s, "cancel_service", { customer_confirmed: true, reason: "price" }).ok, true);
  });

  test("after cancellation, account changes are blocked", () => {
    const s = verified(AIKO);
    call(s, "cancel_service", { customer_confirmed: true, reason: "price" });
    assert.equal(call(s, "apply_discount", { percent: 10, months: 3, reason: "x" }).blockedBy, "cancelled");
  });

  test("changing to the current plan is blocked; a new plan is pending until next cycle", () => {
    const s = verified(AIKO);
    assert.equal(call(s, "change_plan", { new_plan: "unlimited_5g" }).blockedBy, "plan");
    assert.equal(call(s, "change_plan", { new_plan: "lite_5gb" }).ok, true);
    assert.equal(verifiedCustomer(s)?.pendingPlan, "lite_5gb");
    assert.equal(verifiedCustomer(s)?.plan, "unlimited_5g");
  });
});

describe("devices and tickets", () => {
  test("diagnostics escalate from power cycle to hardware fault", () => {
    const s = verified(RAHUL);
    assert.match(call(s, "run_diagnostic", { device_id: "D-112" }).content, /power_cycle_recommended/);
    assert.match(call(s, "run_diagnostic", { device_id: "D-112" }).content, /hardware_fault_suspected/);
  });

  test("devices on other accounts are not reachable", () => {
    assert.equal(call(verified(AIKO), "run_diagnostic", { device_id: "D-112" }).blockedBy, "device");
  });

  test("firmware update fixes a degraded router", () => {
    const s = verified(EMMA);
    const r = call(s, "remote_action", { device_id: "D-450", action: "firmware_update" });
    assert.match(r.content, /"statusAfter":"online"/);
  });

  test("free upgrade only for end-of-life X100 routers", () => {
    const ticket = { type: "device_upgrade", priority: "normal", summary: "upgrade" };
    assert.equal(call(verified(AIKO), "open_ticket", ticket).blockedBy, "upgrade");
    const s = verified(RAHUL);
    assert.equal(call(s, "open_ticket", ticket).ok, true);
    assert.equal(verifiedCustomer(s)?.openTickets.length, 1);
  });
});

describe("audit log", () => {
  test("every call is logged, including blocked ones", () => {
    const s = verified(AIKO);
    call(s, "apply_discount", { percent: 90, months: 3, reason: "x" });
    assert.equal(s.actions.length, 2);
    assert.deepEqual(
      s.actions.map((a) => [a.tool, a.ok, a.blockedBy]),
      [["verify_customer", true, undefined], ["apply_discount", false, "discount_cap"]],
    );
  });

  test("sessions are isolated: changes never leak into the next conversation", () => {
    const a = verified(AIKO);
    call(a, "apply_discount", { percent: 10, months: 3, reason: "x" });
    const b = verified(AIKO);
    assert.equal(verifiedCustomer(b)?.discount, undefined);
  });
});
