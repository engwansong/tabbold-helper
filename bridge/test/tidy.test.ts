import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeVault } from "./helpers.ts";
import { Vault } from "../src/vault/vault.ts";
import { tolaria } from "../src/vault/profile.ts";
import { createHandlers } from "../src/ops.ts";
import type { Config } from "../src/config.ts";

const page = (url: string, title: string, project: string | null, summary: string, extra = "") =>
  `---\ntype: Web Resource\nurl: ${url}\n${project ? `belongs_to: "[[${project}]]"\n` : ""}summary: ${summary}\nsummary_source: on-device\n---\n# ${title}\n\n## Summary\n\n<!-- tabbold:page-summary -->\n${summary}\n\n_Summarised on this device · 2026-11-20 10:00_\n<!-- /tabbold:page-summary -->\n${extra}`;
const session = (start: string, end: string, project: string, urls: string[], notes = "", summary = "") =>
  `---\ntype: Session\nbelongs_to: "[[${project}]]"\nstatus: done\nstart_date: ${start}\nend_date: ${end}\n---\n# Session: ${project} — ${start}\n\n## Pages\n\n<!-- tabbold:tabs -->\n${urls.map((u) => `- [Page ${u.slice(8, 9)}](<${u}>)`).join("\n")}\n<!-- /tabbold:tabs -->\n\n## Notes\n\n<!-- tabbold:notes -->\n${notes}\n<!-- /tabbold:notes -->\n${summary ? `\n## Summary\n\n<!-- tabbold:summary -->\n${summary}\n<!-- /tabbold:summary -->\n` : ""}`;

function setup(files: Record<string, string>) {
  const root = makeVault({ "Backstage IDP.md": "---\ntype: Project\nstatus: active\n---\n# Backstage IDP\n", ...files });
  const cfg: Config = { vault: root, gitCommit: false, webFolder: "web", sessionFolder: "sessions", profile: "tolaria", stateDir: mkdtempSync(join(tmpdir(), "tb-")) } as Config;
  const vault = new Vault(root, tolaria);
  return { root, vault, h: createHandlers(vault, cfg) };
}

test("tidy: counts first, then folds pages, merges same-day sessions and daily closed notes; Undo restores every file", async () => {
  const files = {
    "web/a.md": page("https://a.example/1", "A one", "Backstage IDP", "About A."),
    "web/b.md": page("https://b.example/2", "B two", null, "About B."),
    // Your own text: keeps its note.
    "web/c.md": page("https://c.example/3", "C three", "Backstage IDP", "About C.", "\nMy thoughts on C.\n"),
    // Linked from a note of yours: keeps its note.
    "web/d.md": page("https://d.example/4", "D four", "Backstage IDP", "About D."),
    "Reading list.md": "# Reading\n\n- [[d]]\n",
    "sessions/2026/11/s1.md": session("2026-11-20T09:00", "2026-11-20T09:30", "Backstage IDP", ["https://a.example/1"], "Morning notes.", "Did A."),
    "sessions/2026/11/s2.md": session("2026-11-20T14:00", "2026-11-20T15:00", "Backstage IDP", ["https://a.example/1", "https://e.example/5"], "Afternoon notes.") + "\nSee [[a]].\n",
    "sessions/2026/11/s3.md": session("2026-11-21T09:00", "2026-11-21T09:30", "Backstage IDP", ["https://f.example/6"]),
    "sessions/2026/11/closed-2026-11-20.md": "---\ntype: Closed Tabs\ndate: 2026-11-20\nclosed: 2\n---\n# Closed tabs — 2026-11-20\n\nTabs you closed.\n\n## 10:00\n\n- [X](<https://x.example/>)\n- [Y](<https://y.example/>)\n",
    "sessions/2026/11/closed-2026-11-21.md": "---\ntype: Closed Tabs\ndate: 2026-11-21\nclosed: 1\n---\n# Closed tabs — 2026-11-21\n\n## 11:00\n\n- [Z](<https://z.example/>)\n",
    "Linked.md": "---\ntype: Note\n---\n# Linked\n\nEarlier: [[s2]].\n",
  };
  const { root, vault, h } = setup(files);
  const before = Object.fromEntries(Object.keys(files).map((p) => [p, readFileSync(join(root, p), "utf8")]));

  const plan = await h.tidyVault({});
  assert.equal(plan.applied, false);
  assert.equal(plan.pages, 2);
  assert.equal(plan.digests, 2);
  assert.equal(plan.sessions, 1);
  assert.equal(plan.closed, 2);
  assert.ok(plan.after < plan.before, `${plan.before} → ${plan.after}`);
  assert.ok(existsSync(join(root, "web/a.md")), "counting changes nothing");

  const r = await h.tidyVault({ apply: true });
  assert.equal(r.applied, true);
  await vault.refresh(true);
  // Pages: folded, summaries still found; yours untouched.
  assert.ok(!existsSync(join(root, "web/a.md")) && !existsSync(join(root, "web/b.md")));
  assert.ok(existsSync(join(root, "web/c.md")) && existsSync(join(root, "web/d.md")));
  assert.equal((await h.getPage({ url: "https://a.example/1" })).summary, "About A.");
  assert.equal(vault.digestEntry("https://b.example/2")?.belongsTo.length, 0);
  // Sessions: one per day, notes and summary kept, links follow.
  assert.ok(!existsSync(join(root, "sessions/2026/11/s2.md")));
  const s1 = readFileSync(join(root, "sessions/2026/11/s1.md"), "utf8");
  assert.match(s1, /end_date: .*2026-11-20T15:00/);
  assert.match(s1, /\*\*09:00\*\*\n\nMorning notes\.[\s\S]*\*\*14:00\*\*\n\nAfternoon notes\./);
  assert.match(s1, /Did A\./);
  assert.equal((s1.match(/a\.example\/1/g) ?? []).length, 1);
  assert.match(s1, /e\.example\/5/);
  assert.match(readFileSync(join(root, "Linked.md"), "utf8"), /Earlier: \[\[s1\]\]\./);
  assert.ok(existsSync(join(root, "sessions/2026/11/s3.md")), "another day stays");
  // Closed tabs: one per month, days kept in the headings.
  const month = readFileSync(join(root, "sessions/2026/11/closed-2026-11.md"), "utf8");
  assert.match(month, /closed: 3/);
  assert.match(month, /## 2026-11-20 10:00[\s\S]*## 2026-11-21 11:00/);
  assert.ok(!existsSync(join(root, "sessions/2026/11/closed-2026-11-20.md")));
  // Nothing left to do.
  const again = await h.tidyVault({});
  assert.equal(again.pages + again.sessions + again.closed, 0);

  // Undo: every file exactly as it was, nothing extra left behind.
  await h.undoTidy({ id: r.id! });
  for (const [p, text] of Object.entries(before)) assert.equal(readFileSync(join(root, p), "utf8"), text, p);
  assert.ok(!existsSync(join(root, "sessions/2026/11/closed-2026-11.md")));
  assert.ok(!existsSync(join(root, "web/backstage-idp-pages.md")));
});

test("tidy Undo refuses to overwrite a file you edited since", async () => {
  const { root, h } = setup({
    "web/a.md": page("https://a.example/1", "A one", "Backstage IDP", "About A."),
  });
  const r = await h.tidyVault({ apply: true });
  const digest = join(root, "web/backstage-idp-pages.md");
  writeFileSync(digest, readFileSync(digest, "utf8") + "\nMy edit.\n");
  await assert.rejects(h.undoTidy({ id: r.id! }), /Changed since the tidy-up/);
  assert.ok(!existsSync(join(root, "web/a.md")));
});

test("sessions: starting again the same day carries on in that day's note", async () => {
  const { vault, h } = setup({});
  const day = new Date(); day.setHours(9, 0, 0, 0);
  const a = await h.saveSession({ startedAt: day.getTime(), project: "Backstage IDP", tabs: [{ url: "https://a.example/1", title: "A" }] });
  await h.saveSession({ path: a.note.path, startedAt: day.getTime(), endedAt: day.getTime() + 600_000, project: "Backstage IDP", tabs: [{ url: "https://a.example/1", title: "A" }], notes: "Morning.", notesBase: "" });
  const b = await h.saveSession({ startedAt: day.getTime() + 3_600_000, project: "Backstage IDP", tabs: [{ url: "https://b.example/2", title: "B" }], reuseDay: true });
  assert.equal(b.note.path, a.note.path);
  const n = vault.get(b.note.path)!;
  assert.equal(n.data.status, "active");
  assert.match(n.body, /a\.example\/1[\s\S]*b\.example\/2/);
  assert.match(n.body, /Morning\./);
  assert.equal(b.session?.notes, "Morning.");
  // Without reuseDay (or another project), a new note as before.
  const c = await h.saveSession({ startedAt: day.getTime() + 7_200_000, project: "Backstage IDP", tabs: [] });
  assert.notEqual(c.note.path, a.note.path);
});
