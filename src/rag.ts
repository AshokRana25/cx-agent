// Minimal, dependency-free RAG: section-level chunking + BM25 keyword ranking.
// Swap `search` for an embedding / hybrid retriever later without touching the agent.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

export interface Chunk {
  id: string; // e.g. "retention-policy#retention-offers" — used for citations
  title: string;
  text: string;
  tokens: string[];
}

const KB_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "data", "kb");

const tokenize = (s: string) =>
  s.toLowerCase().normalize("NFKC").split(/[^\p{L}\p{N}]+/u).filter((t) => t.length > 1);

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");

function loadChunks(): Chunk[] {
  const chunks: Chunk[] = [];
  for (const file of readdirSync(KB_DIR).filter((f) => f.endsWith(".md")).sort()) {
    const doc = file.replace(/\.md$/, "");
    const raw = readFileSync(path.join(KB_DIR, file), "utf8");
    const docTitle = raw.match(/^# (.+)$/m)?.[1] ?? doc;
    // Split on "## " headings; content before the first heading becomes its own chunk.
    const parts = raw.split(/^## /m);
    parts.forEach((part, i) => {
      const body = i === 0 ? part.replace(/^# .+$/m, "").trim() : part.trim();
      if (!body) return;
      const heading = i === 0 ? docTitle : body.split("\n")[0].trim();
      const text = i === 0 ? body : body.split("\n").slice(1).join("\n").trim();
      const title = i === 0 ? docTitle : `${docTitle} — ${heading}`;
      chunks.push({ id: `${doc}#${slug(heading)}`, title, text, tokens: tokenize(`${title} ${text}`) });
    });
  }
  return chunks;
}

const CHUNKS = loadChunks();
const N = CHUNKS.length;
const avgLen = CHUNKS.reduce((a, c) => a + c.tokens.length, 0) / Math.max(N, 1);
const df = new Map<string, number>();
for (const c of CHUNKS) for (const t of new Set(c.tokens)) df.set(t, (df.get(t) ?? 0) + 1);

export function search(query: string, k = 3): { id: string; title: string; text: string; score: number }[] {
  const q = tokenize(query);
  const k1 = 1.2;
  const b = 0.75;
  return CHUNKS.map((c) => {
    let score = 0;
    for (const term of q) {
      const n = df.get(term);
      if (!n) continue;
      const tf = c.tokens.filter((t) => t === term).length;
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
      score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * c.tokens.length) / avgLen)));
    }
    return { id: c.id, title: c.title, text: c.text, score: Number(score.toFixed(3)) };
  })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, k);
}

export const allChunkIds = () => CHUNKS.map((c) => c.id);
