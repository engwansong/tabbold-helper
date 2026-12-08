import assert from "node:assert/strict";
import { test } from "node:test";
import { chunks, rank, stem, tokens } from "../src/notesearch.ts";

const doc = (id: string, title: string, body: string) => ({ id, fields: [{ text: title, weight: 3 }, { text: body, weight: 1 }] });

test("stemming and stop words", () => {
  assert.deepEqual(tokens("The flights to Tokyo were booked"), ["flight", "tokyo", "book"]);
  assert.equal(stem("tickets"), "ticket");
  assert.equal(stem("cities"), "city");
  assert.equal(stem("2024s"), "2024s");
  assert.equal(stem("bus"), "bus");
});

test("ranks instead of requiring every word; more words and title words rank higher", () => {
  const docs = [
    doc("a", "Japan trip", "Plane tickets for Tokyo, hotel near Shinjuku station."),
    doc("b", "Budget", "Quarterly budget. Mentions a ticket once."),
    doc("c", "Tokyo hotels", "Comparing three hotels in Tokyo."),
    doc("d", "Recipes", "Nothing relevant here."),
  ];
  const r = rank(docs, "tokyo flight tickets");
  assert.deepEqual(r.map((x) => x.id).slice(0, 2), ["a", "c"]); // "a" has tokyo+ticket; old search needed all three words
  assert.ok(!r.some((x) => x.id === "d"));
  assert.equal(r.find((x) => x.id === "a")!.matched, 2);
  // Prefix: results follow typing.
  assert.equal(rank(docs, "shinj")[0].id, "a");
  assert.deepEqual(rank(docs, "the of and"), []);
});

test("chunks: paragraphs grouped to about the size, long paragraphs split", () => {
  const body = ["one ".repeat(50), "two ".repeat(50), "three ".repeat(300)].join("\n\n");
  const c = chunks(body, 300);
  assert.ok(c.length >= 4);
  assert.ok(c.every((x) => x.length <= 450));
  assert.deepEqual(chunks(""), [""]);
});
