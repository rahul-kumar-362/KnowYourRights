import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { LawChunk, LawChunkPayload, RetrievedChunk } from "@/types";

/**
 * Zero-infrastructure vector store: embeddings persisted to a JSON file,
 * brute-force cosine search in memory. Fine for the MVP corpus (~1.5k chunks).
 * Production swaps to Qdrant via VECTOR_STORE=qdrant (see store.ts).
 */
const FILE = join(process.cwd(), "data", "index", "vectors.json");

export interface Rec {
  id: string;
  vector: number[];
  payload: LawChunkPayload;
}

let cache: OptimizedIndex | null = null;

interface OptimizedIndex {
  n: number;
  d: number;
  mat: Float32Array;
  ids: string[];
  payloads: LawChunkPayload[];
}

function buildOptimizedIndex(recs: Rec[]): OptimizedIndex {
  const n = recs.length;
  const d = n > 0 ? recs[0].vector.length : 0;
  const mat = new Float32Array(n * d);
  const ids = new Array<string>(n);
  const payloads = new Array<LawChunkPayload>(n);

  for (let i = 0; i < n; i++) {
    const v = recs[i].vector;
    let norm = 0;
    for (let j = 0; j < d; j++) norm += v[j] * v[j];
    const inv = norm > 0 ? 1 / Math.sqrt(norm) : 0;
    const off = i * d;
    for (let j = 0; j < d; j++) mat[off + j] = v[j] * inv;
    ids[i] = recs[i].id;
    payloads[i] = recs[i].payload;
  }

  return { n, d, mat, ids, payloads };
}

/** Load the current index (empty if none) — used by resumable ingestion. */
export function loadIndexRaw(): Rec[] {
  if (!existsSync(FILE)) return [];
  return JSON.parse(readFileSync(FILE, "utf8")) as Rec[];
}

/** Persist the index — used to checkpoint after each ingest batch. */
export function saveIndexRaw(recs: Rec[]): void {
  mkdirSync(join(process.cwd(), "data", "index"), { recursive: true });
  writeFileSync(FILE, JSON.stringify(recs), "utf8");
  cache = null;
}

export async function ensureLocalStore(): Promise<void> {
  // Nothing to provision; the index file is created on upsert.
}

export async function upsertLocal(chunks: LawChunk[], vectors: number[][]): Promise<void> {
  const recs: Rec[] = chunks.map((c, i) => ({ id: c.id, vector: vectors[i], payload: c.payload }));
  mkdirSync(join(process.cwd(), "data", "index"), { recursive: true });
  writeFileSync(FILE, JSON.stringify(recs), "utf8");
  cache = buildOptimizedIndex(recs);
}

function load(): OptimizedIndex {
  if (cache) return cache;
  if (!existsSync(FILE)) {
    throw new Error("Local vector index not found. Run `npm run ingest` first.");
  }
  let recs: Rec[] | null = JSON.parse(readFileSync(FILE, "utf8")) as Rec[];
  cache = buildOptimizedIndex(recs);
  // Release parsed JS number[] vector arrays so only the compact Float32Array stays in RAM.
  recs = null;
  return cache;
}

function normalizeQuery(qv: number[]): Float32Array {
  const d = qv.length;
  const out = new Float32Array(d);
  let norm = 0;
  for (let j = 0; j < d; j++) norm += qv[j] * qv[j];
  const inv = norm > 0 ? 1 / Math.sqrt(norm) : 0;
  for (let j = 0; j < d; j++) out[j] = qv[j] * inv;
  return out;
}

export async function searchLocal(
  queryVector: number[],
  rawQuery: string,
  k: number,
): Promise<RetrievedChunk[]> {
  const { n, d, mat, ids, payloads } = load();
  if (n === 0 || k <= 0) return [];

  const qNorm = normalizeQuery(queryVector);
  const topCap = Math.min(k, n);
  const heapIdx = new Int32Array(topCap);
  const heapScore = new Float32Array(topCap);
  let heapSize = 0;

  // O(N * D) dot product over pre-normalized Float32Array + O(N log K) min-heap Top-K.
  for (let i = 0; i < n; i++) {
    const off = i * d;
    let s0 = 0, s1 = 0, s2 = 0, s3 = 0;
    let j = 0;
    for (; j + 3 < d; j += 4) {
      s0 += qNorm[j] * mat[off + j];
      s1 += qNorm[j + 1] * mat[off + j + 1];
      s2 += qNorm[j + 2] * mat[off + j + 2];
      s3 += qNorm[j + 3] * mat[off + j + 3];
    }
    let dot = s0 + s1 + s2 + s3;
    for (; j < d; j++) dot += qNorm[j] * mat[off + j];

    if (heapSize < topCap) {
      let cur = heapSize++;
      heapIdx[cur] = i;
      heapScore[cur] = dot;
      while (cur > 0) {
        const p = (cur - 1) >> 1;
        if (heapScore[p] <= heapScore[cur]) break;
        const ti = heapIdx[p], ts = heapScore[p];
        heapIdx[p] = heapIdx[cur]; heapScore[p] = heapScore[cur];
        heapIdx[cur] = ti; heapScore[cur] = ts;
        cur = p;
      }
    } else if (dot > heapScore[0]) {
      heapIdx[0] = i;
      heapScore[0] = dot;
      let cur = 0;
      while (true) {
        const l = cur * 2 + 1;
        if (l >= topCap) break;
        const r = l + 1;
        const smallest = r < topCap && heapScore[r] < heapScore[l] ? r : l;
        if (heapScore[cur] <= heapScore[smallest]) break;
        const ti = heapIdx[cur], ts = heapScore[cur];
        heapIdx[cur] = heapIdx[smallest]; heapScore[cur] = heapScore[smallest];
        heapIdx[smallest] = ti; heapScore[smallest] = ts;
        cur = smallest;
      }
    }
  }

  const dense: RetrievedChunk[] = new Array(heapSize);
  for (let i = 0; i < heapSize; i++) {
    const idx = heapIdx[i];
    dense[i] = { ...payloads[idx], id: ids[idx], score: heapScore[i], matchType: "dense" };
  }
  dense.sort((a, b) => b.score - a.score);

  // Keyword leg: exact section-number tokens parsed from the query.
  const numbers = Array.from(
    rawQuery.matchAll(/\b(?:section|sec|article|art)\.?\s*([0-9]+[A-Za-z]?)\b/gi),
  ).map((m) => m[1].toLowerCase());
  const keyword: RetrievedChunk[] = [];
  if (numbers.length) {
    for (let i = 0; i < n; i++) {
      if (numbers.includes(payloads[i].sectionNumber.toLowerCase())) {
        keyword.push({ ...payloads[i], id: ids[i], score: 0.95, matchType: "keyword" });
      }
    }
  }

  const merged = new Map<string, RetrievedChunk>();
  for (const h of dense) merged.set(h.id, h);
  for (const h of keyword) {
    const prev = merged.get(h.id);
    if (!prev || h.score > prev.score) merged.set(h.id, h);
  }
  return [...merged.values()].sort((a, b) => b.score - a.score).slice(0, k);
}
