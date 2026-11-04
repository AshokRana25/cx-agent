import { useEffect, useRef, useState } from "react";

type ToolEvent = { id: string; name: string; input: unknown; ok?: boolean; content?: string; blockedBy?: string };
type Msg =
  | { kind: "customer"; text: string }
  | { kind: "agent"; text: string; tools: ToolEvent[] }
  | { kind: "error"; text: string };

interface Trace {
  id: string;
  latencyMs: number;
  firstTokenMs: number | null;
  iterations: number;
  model: string;
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number };
  toolCalls: { name: string; ok: boolean; blockedBy?: string }[];
}
interface SessionState {
  customer: null | { name: string; plan: string; tenureMonths: number; discount?: { percent: number; months: number }; credits?: number; cancelled?: boolean; pendingPlan?: string; openTickets: { id: string; type: string }[]; devices: { id: string; model: string; status: string }[] };
  escalated: null | { reason: string };
  traces: Trace[];
}
interface DemoCustomer { id: string; name: string; phone: string; postcode: string; plan: string; tenureMonths: number; language: string }

const SUGGESTIONS = [
  "解約したいです。料金が高すぎます。",
  "My home internet is down since this morning.",
  "My internet was dead for a week. I want a ¥10,000 refund.",
  "What plans do you have for light users?",
];

export function App() {
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [state, setState] = useState<SessionState | null>(null);
  const [demo, setDemo] = useState<DemoCustomer[]>([]);
  const bottom = useRef<HTMLDivElement>(null);

  async function newSession() {
    setMsgs([]);
    setState(null);
    try {
      const r = await fetch("/api/sessions", { method: "POST" });
      if (!r.ok) throw new Error(`API returned ${r.status}`);
      setSessionId((await r.json()).sessionId);
    } catch (err) {
      setSessionId(null);
      setMsgs([{ kind: "error", text: `Cannot reach the agent API (${(err as Error).message}). Is "npm run dev" running?` }]);
    }
  }

  useEffect(() => {
    void newSession();
    fetch("/api/demo-customers")
      .then((r) => r.json())
      .then(setDemo)
      .catch(() => {});
  }, []);
  useEffect(() => {
    bottom.current?.scrollIntoView({ behavior: "smooth" });
  }, [msgs]);

  async function refreshState(id: string) {
    const r = await fetch(`/api/sessions/${id}`);
    if (r.ok) setState(await r.json());
  }

  // Append-only updates to the last agent message while streaming.
  const patchAgent = (fn: (m: Extract<Msg, { kind: "agent" }>) => Extract<Msg, { kind: "agent" }>) =>
    setMsgs((prev) => {
      const last = prev.at(-1);
      if (!last || last.kind !== "agent") return prev;
      return [...prev.slice(0, -1), fn(last)];
    });

  async function send(text: string) {
    if (!sessionId || !text.trim() || busy) return;
    setBusy(true);
    setInput("");
    setMsgs((m) => [...m, { kind: "customer", text }, { kind: "agent", text: "", tools: [] }]);
    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId, message: text }),
      });
      if (!res.ok || !res.body) throw new Error((await res.json().catch(() => ({}))).error ?? res.statusText);
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += value;
        const events = buf.split("\n\n");
        buf = events.pop() ?? "";
        for (const raw of events) {
          if (!raw.startsWith("data: ")) continue;
          const e = JSON.parse(raw.slice(6));
          if (e.type === "text") patchAgent((m) => ({ ...m, text: m.text + e.delta }));
          if (e.type === "tool_call")
            patchAgent((m) => ({ ...m, tools: [...m.tools, { id: e.id, name: e.name, input: e.input }] }));
          if (e.type === "tool_result")
            patchAgent((m) => ({
              ...m,
              tools: m.tools.map((t) => (t.id === e.id ? { ...t, ok: e.ok, content: e.content, blockedBy: e.blockedBy } : t)),
            }));
          if (e.type === "error") setMsgs((m) => [...m, { kind: "error", text: e.message }]);
        }
      }
    } catch (err) {
      setMsgs((m) => [...m, { kind: "error", text: (err as Error).message }]);
    } finally {
      setBusy(false);
      refreshState(sessionId);
    }
  }

  const totals = (state?.traces ?? []).reduce(
    (a, t) => ({ in: a.in + t.usage.input, out: a.out + t.usage.output, cr: a.cr + t.usage.cacheRead, cw: a.cw + t.usage.cacheWrite }),
    { in: 0, out: 0, cr: 0, cw: 0 },
  );

  return (
    <div className="layout">
      <aside className="panel left">
        <h1>🌸 Sakura Mobile</h1>
        <p className="muted">AI support agent demo · Claude</p>
        <button onClick={newSession} disabled={busy}>New conversation</button>
        <h3>Demo customers</h3>
        <p className="muted small">Use these details when the agent asks you to verify.</p>
        {demo.map((c) => (
          <div key={c.id} className="card">
            <b>{c.name}</b> <span className="tag">{c.language}</span>
            <div className="small">📞 {c.phone} · 〒 {c.postcode}</div>
            <div className="small muted">{c.plan} · {c.tenureMonths} months</div>
          </div>
        ))}
      </aside>

      <main className="chat">
        <div className="messages">
          {msgs.length === 0 && (
            <div className="empty">
              <p>Try one of these:</p>
              {SUGGESTIONS.map((s) => (
                <button key={s} className="suggestion" onClick={() => send(s)}>{s}</button>
              ))}
            </div>
          )}
          {msgs.map((m, i) =>
            m.kind === "customer" ? (
              <div key={i} className="bubble customer">{m.text}</div>
            ) : m.kind === "error" ? (
              <div key={i} className="bubble error">⚠ {m.text}</div>
            ) : (
              <div key={i} className="agent-turn">
                {m.tools.map((t) => (
                  <details key={t.id} className={`tool ${t.ok === undefined ? "running" : t.ok ? "ok" : "fail"}`}>
                    <summary>
                      ⚙ {t.name}
                      {t.blockedBy && <span className="tag danger">guardrail: {t.blockedBy}</span>}
                      {t.ok === undefined && <span className="muted"> …</span>}
                    </summary>
                    <pre>{JSON.stringify(t.input, null, 2)}</pre>
                    {t.content && <pre className="result">{t.content}</pre>}
                  </details>
                ))}
                {(m.text || busy) && <div className="bubble agent">{m.text || <span className="typing">●●●</span>}</div>}
              </div>
            ),
          )}
          <div ref={bottom} />
        </div>
        <form className="composer" onSubmit={(e) => { e.preventDefault(); send(input); }}>
          <input value={input} onChange={(e) => setInput(e.target.value)} placeholder="Type as the customer… (English or 日本語)" disabled={busy} />
          <button disabled={busy || !input.trim()}>Send</button>
        </form>
      </main>

      <aside className="panel right">
        <h3>Account state</h3>
        {state?.customer ? (
          <div className="card small">
            <b>{state.customer.name}</b> — {state.customer.plan}
            {state.customer.pendingPlan && <div>➡ plan change: {state.customer.pendingPlan}</div>}
            {state.customer.discount && <div>🏷 discount {state.customer.discount.percent}% × {state.customer.discount.months} mo</div>}
            {!!state.customer.credits && <div>💴 credits ¥{state.customer.credits}</div>}
            {state.customer.cancelled && <div className="danger-text">✖ cancelled</div>}
            {state.customer.devices.map((d) => <div key={d.id}>📶 {d.model}: {d.status}</div>)}
            {state.customer.openTickets.map((t) => <div key={t.id}>🎫 {t.id} ({t.type})</div>)}
          </div>
        ) : (
          <p className="muted small">Not verified yet.</p>
        )}
        {state?.escalated && <div className="card small warn">👤 Escalated: {state.escalated.reason}</div>}

        <h3>Observability</h3>
        <div className="card small">
          <div>tokens in {totals.in} · out {totals.out}</div>
          <div>cache read {totals.cr} · write {totals.cw}</div>
        </div>
        {[...(state?.traces ?? [])].reverse().map((t, i) => (
          <div key={t.id} className="card small trace">
            <b>Turn {(state?.traces.length ?? 0) - i}</b> · {t.latencyMs} ms
            {t.firstTokenMs != null && <span className="muted"> (first token {t.firstTokenMs} ms)</span>}
            <div className="muted">{t.iterations} model call(s) · {t.model}</div>
            {t.toolCalls.map((c, j) => (
              <div key={j}>{c.ok ? "✓" : "✗"} {c.name}{c.blockedBy ? ` [${c.blockedBy}]` : ""}</div>
            ))}
          </div>
        ))}
      </aside>
    </div>
  );
}
