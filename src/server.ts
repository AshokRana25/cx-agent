import "./env.js";
// HTTP API: create a session, chat with Server-Sent Events, inspect state/traces.
import express from "express";
import { createSession, type Session } from "./crm.js";
import { runTurn } from "./agent.js";


const app = express();
app.use(express.json({ limit: "32kb" }));

const sessions = new Map<string, Session>();
const busy = new Set<string>();

app.post("/api/sessions", (_req, res) => {
  const s = createSession();
  sessions.set(s.id, s);
  res.json({ sessionId: s.id });
});

app.get("/api/sessions/:id", (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ error: "session not found" });
  const customer = s.customers.find((c) => c.id === s.verifiedCustomerId) ?? null;
  res.json({
    verifiedCustomerId: s.verifiedCustomerId,
    customer,
    escalated: s.escalated,
    actions: s.actions,
    traces: s.traces,
  });
});

// Demo helper: the mock customers' verification details, so you can role-play.
app.get("/api/demo-customers", (_req, res) => {
  const s = createSession();
  res.json(
    s.customers.map(({ id, name, phone, postcode, plan, tenureMonths, devices, language }) => ({
      id, name, phone, postcode, plan, tenureMonths, language, devices,
    })),
  );
});

app.post("/api/chat", async (req, res) => {
  const { sessionId, message } = req.body ?? {};
  const s = sessions.get(sessionId);
  if (!s) return res.status(404).json({ error: "session not found" });
  if (typeof message !== "string" || !message.trim() || message.length > 4000)
    return res.status(400).json({ error: "message must be a non-empty string (max 4000 chars)" });
  if (busy.has(s.id)) return res.status(409).json({ error: "a turn is already running for this session" });

  busy.add(s.id);
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  try {
    await runTurn(s, message.trim(), (e) => res.write(`data: ${JSON.stringify(e)}\n\n`));
  } finally {
    busy.delete(s.id);
    res.end();
  }
});

const port = Number(process.env.PORT ?? 3001);
app.listen(port, () => {
  console.log(`cx-agent API on http://localhost:${port}`);
  if (!process.env.ANTHROPIC_API_KEY) console.warn("⚠  ANTHROPIC_API_KEY is not set — copy .env.example to .env");
});
