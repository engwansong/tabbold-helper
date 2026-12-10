import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { NoteIndex } from "../src/ai/noteindex.ts";
import type { Embedder } from "../src/ai/providers.ts";

const slow = (msPerBatch: number): Embedder & { calls: number } => {
  const e = {
    name: "fake",
    calls: 0,
    async embed(texts: string[]) {
      e.calls++;
      await new Promise((r) => setTimeout(r, msPerBatch));
      return texts.map(() => [1, 0, 0]);
    },
  };
  return e;
};

const notes = (n: number, passages = 4) => Array.from({ length: n }, (_, i) => ({ path: `n${i}.md`, mtime: 1, passages: Array.from({ length: passages }, (_, k) => `note ${i} part ${k}`) }));

test("a deadline stops a first build early, and the next call carries on", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tb-idx-"));
  const idx = new NoteIndex(dir, "m");
  const all = notes(40); // 160 passages = 10 batches of 16
  const first = await idx.update(all, slow(30), { deadline: Date.now() + 70 });
  assert.equal(first.unfinished, true);
  assert.ok(first.embedded > 0 && first.embedded < 160, `embedded ${first.embedded}`);

  // A fresh instance (as after a restart) resumes from what was saved.
  const again = new NoteIndex(dir, "m");
  const rest = await again.update(all, slow(1));
  assert.equal(rest.unfinished, false);
  assert.equal(first.embedded + rest.embedded, 160);
  assert.equal((await again.update(all, slow(1))).embedded, 0);
});

test("a build that fails part-way resumes with only the notes it didn't finish", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tb-idx-"));
  const all = notes(3, 10); // whole notes go into a batch: the first holds notes 1-2 (20 passages)
  let calls = 0;
  const failing: Embedder = {
    name: "fake",
    async embed(texts) {
      if (++calls === 2) throw new Error("connection lost");
      return texts.map(() => [1, 0, 0]);
    },
  };
  await assert.rejects(new NoteIndex(dir, "m").update(all, failing), /connection lost/);
  // Notes 1-2 were saved; only note 3 is embedded now.
  const rest = await new NoteIndex(dir, "m").update(all, slow(1));
  assert.equal(rest.embedded, 10);
});
