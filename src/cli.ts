import "./env.js";
// Terminal chat: npm run chat  (shows tool calls inline)
import readline from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { createSession } from "./crm.js";
import { runTurn } from "./agent.js";


const s = createSession();
const rl = readline.createInterface({ input: stdin, output: stdout });
console.log("Sakura Mobile support — type 'exit' to quit.");
console.log("Demo customer: Aiko Tanaka, phone 090-1111-2222, postcode 150-0001\n");

while (true) {
  const q = (await rl.question("you › ")).trim();
  if (!q || q === "exit") break;
  stdout.write("agent › ");
  const t = await runTurn(s, q, (e) => {
    if (e.type === "text") stdout.write(e.delta);
    if (e.type === "tool_call") stdout.write(`\n  ⚙ ${e.name}(${JSON.stringify(e.input)})`);
    if (e.type === "tool_result") stdout.write(` → ${e.ok ? "ok" : "BLOCKED/ERROR"}\n`);
    if (e.type === "error") stdout.write(`\n[error] ${e.message}`);
  });
  console.log(`\n  [${t.latencyMs} ms · in ${t.usage.input} · cache-read ${t.usage.cacheRead} · out ${t.usage.output}]\n`);
}
rl.close();
