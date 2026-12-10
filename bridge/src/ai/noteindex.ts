// The search-by-meaning index for Ask your notes: each note's passages as
// vectors, kept in the state folder (never in the vault), updated only for notes
// that changed. Vectors are stored as base64 Float32 to keep the file small.

import { mkdir, readFile, rename, writeFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Embedder } from "./providers.ts";

interface Stored {
  version: 1;
  model: string;
  notes: Record<string, { mtime: number; vecs: string[] }>;
}

const enc = (v: number[]) => Buffer.from(new Float32Array(v).buffer).toString("base64");
const dec = (s: string) => Array.from(new Float32Array(Buffer.from(s, "base64").buffer.slice(0)));

export interface IndexInput {
  path: string;
  mtime: number;
  passages: string[];
}

export class NoteIndex {
  private data: Stored | null = null;
  private cache = new Map<string, number[][]>();
  /** Total passages the index will hold (bounds time and disk). */
  static readonly MAX_PASSAGES = 8000;

  constructor(
    readonly dir: string,
    readonly model: string,
  ) {}

  private get file() {
    return join(this.dir, "note-index.json");
  }

  private async load(): Promise<Stored> {
    if (this.data) return this.data;
    try {
      const d = JSON.parse(await readFile(this.file, "utf8")) as Stored;
      this.data = d.version === 1 && d.model === this.model ? d : { version: 1, model: this.model, notes: {} };
    } catch {
      this.data = { version: 1, model: this.model, notes: {} };
    }
    return this.data;
  }

  private async save() {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    await writeFile(tmp, JSON.stringify(this.data), { mode: 0o600 });
    await rename(tmp, this.file);
  }

  /** Whether an index was ever built here (only after the person allowed Ask your notes). */
  async exists(): Promise<boolean> {
    try {
      await stat(this.file);
      return true;
    } catch {
      return false;
    }
  }

  /** Bring the index up to date: embed new or changed notes, forget removed ones. */
  async update(notes: IndexInput[], embedder: Embedder, opts: { signal?: AbortSignal; progress?: (s: string) => void; prefix?: (passage: string, path: string) => string; deadline?: number; batchSize?: number } = {}): Promise<{ embedded: number; partial: boolean; unfinished: boolean }> {
    const d = await this.load();
    const want = new Set(notes.map((n) => n.path));
    let changed = false;
    for (const p of Object.keys(d.notes)) {
      if (!want.has(p)) {
        delete d.notes[p];
        this.cache.delete(p);
        changed = true;
      }
    }
    let total = Object.values(d.notes).reduce((n, x) => n + x.vecs.length, 0);
    const todo = notes.filter((n) => d.notes[n.path]?.mtime !== n.mtime);
    let embedded = 0;
    let partial = false;
    let unfinished = false;
    const batch: { path: string; mtime: number; text: string; i: number; of: number }[] = [];
    const flush = async () => {
      if (!batch.length) return;
      const vecs = await embedder.embed(batch.map((b) => b.text), opts.signal);
      for (let k = 0; k < batch.length; k++) {
        const b = batch[k];
        const entry = (d.notes[b.path] ??= { mtime: b.mtime, vecs: [] });
        if (b.i === 0) entry.vecs = [];
        entry.mtime = b.mtime;
        entry.vecs[b.i] = enc(vecs[k]);
        this.cache.delete(b.path);
      }
      embedded += batch.length;
      batch.length = 0;
      changed = true;
      await this.save(); // progress survives an interrupted first build
    };
    for (const n of todo) {
      // Out of time (a question is waiting): stop at a note boundary; the next call carries on.
      if (opts.deadline && Date.now() > opts.deadline) {
        unfinished = true;
        break;
      }
      const old = d.notes[n.path]?.vecs.length ?? 0;
      if (total - old + n.passages.length > NoteIndex.MAX_PASSAGES) {
        partial = true;
        continue;
      }
      total += n.passages.length - old;
      n.passages.forEach((text, i) => batch.push({ path: n.path, mtime: n.mtime, text: opts.prefix ? opts.prefix(text, n.path) : text, i, of: n.passages.length }));
      if (batch.length >= (opts.batchSize ?? 16)) {
        opts.progress?.(`indexing your notes (${embedded + batch.length} passages)`);
        await flush();
      }
    }
    await flush();
    // Saved even when nothing was embedded yet: the file is what lets background indexing start.
    if (changed || !(await this.exists())) await this.save();
    return { embedded, partial, unfinished };
  }

  /** The passages closest in meaning to the query vector. */
  async nearest(q: number[], k = 30, only?: Set<string>): Promise<{ path: string; passage: number; score: number }[]> {
    const d = await this.load();
    const out: { path: string; passage: number; score: number }[] = [];
    for (const [path, e] of Object.entries(d.notes)) {
      if (only && !only.has(path)) continue;
      let vecs = this.cache.get(path);
      if (!vecs) {
        vecs = e.vecs.map(dec);
        this.cache.set(path, vecs);
      }
      vecs.forEach((v, i) => {
        let s = 0;
        for (let j = 0; j < Math.min(v.length, q.length); j++) s += v[j] * q[j];
        out.push({ path, passage: i, score: s });
      });
    }
    return out.sort((a, b) => b.score - a.score).slice(0, k);
  }
}
