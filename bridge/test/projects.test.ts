import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeVault } from "./helpers.ts";
import { Vault } from "../src/vault/vault.ts";
import { tolaria } from "../src/vault/profile.ts";
import { createHandlers } from "../src/ops.ts";
import type { Config } from "../src/config.ts";

function setup(files: Record<string, string>) {
  const root = makeVault(files);
  const cfg = { vault: root, gitCommit: false, webFolder: "web", sessionFolder: "sessions", profile: "tolaria", stateDir: mkdtempSync(join(tmpdir(), "tb-")) } as Config;
  return { root, h: createHandlers(new Vault(root, tolaria), cfg) };
}

const projectNote = "---\ntype: Project\ntabbold_color: blue\n---\n# Japan Trip\n\nTwo weeks in May.\n\n## Sessions\n\n<!-- tabbold:sessions -->\n- [[2026-05-01-0930-japan-trip]] · 1 May · 3 pages\n<!-- /tabbold:sessions -->\n";

test("projects: details show the description without Tabbold's Sessions list; editing keeps that list", async () => {
  const { root, h } = setup({ "Japan Trip.md": projectNote });
  const d = await h.projectDetails({ project: "Japan Trip" });
  assert.equal(d.name, "Japan Trip");
  assert.equal(d.color, "blue");
  assert.equal(d.description, "Two weeks in May.");
  const r = await h.updateProject({ project: "Japan Trip", description: "Two weeks in May.\n\nBook the ryokan first.", color: "red", baseMtime: d.mtimeMs });
  assert.equal(r.renamed, false);
  const text = readFileSync(join(root, "Japan Trip.md"), "utf8");
  assert.match(text, /tabbold_color: red/);
  assert.match(text, /^# Japan Trip\n\nTwo weeks in May\.\n\nBook the ryokan first\.\n/m);
  assert.match(text, /## Sessions\n\n<!-- tabbold:sessions -->\n- \[\[2026-05-01-0930-japan-trip\]\]/);
  assert.equal((text.match(/## Sessions/g) ?? []).length, 1);
});

test("projects: renaming moves the note and updates every link to it", async () => {
  const { root, h } = setup({
    "Japan Trip.md": projectNote,
    "web/ryokan.md": "---\ntype: Web Resource\nurl: https://r.example/\nbelongs_to: \"[[Japan Trip]]\"\nrelated_to:\n  - \"[[Japan Trip]]\"\n---\n# Ryokan\n\nFor [[Japan Trip|the trip]] and [[Japan Trip#Hotels]].\n",
    "sessions/2026/05/2026-05-01-0930-japan-trip.md": "---\ntype: Session\nbelongs_to: \"[[Japan Trip]]\"\nstatus: done\n---\n# Session: Japan Trip — 2026-05-01 09:30\n",
    "config/browser-rules.md": "---\ntype: Config\nrules:\n  - host: r.example\n    project: \"[[Japan Trip]]\"\n---\n# Rules\n",
    "Japan Trip Ideas.md": "---\ntype: Note\n---\n# Ideas\n\n[[Japan Trip Ideas]] is not the project; [[Japan Tripping]] neither.\n",
  });
  const r = await h.updateProject({ project: "Japan Trip", name: "Japan 2027" });
  assert.equal(r.renamed, true);
  assert.equal(r.path, "Japan 2027.md");
  assert.ok(!existsSync(join(root, "Japan Trip.md")));
  assert.match(readFileSync(join(root, "Japan 2027.md"), "utf8"), /^# Japan 2027$/m);
  const page = readFileSync(join(root, "web/ryokan.md"), "utf8");
  assert.doesNotMatch(page, /Japan Trip/);
  assert.match(page, /\[\[Japan 2027\|the trip\]\] and \[\[Japan 2027#Hotels\]\]/);
  assert.match(readFileSync(join(root, "sessions/2026/05/2026-05-01-0930-japan-trip.md"), "utf8"), /belongs_to: '?"?\[\[Japan 2027\]\]/);
  assert.match(readFileSync(join(root, "config/browser-rules.md"), "utf8"), /\[\[Japan 2027\]\]/);
  assert.match(readFileSync(join(root, "Japan Trip Ideas.md"), "utf8"), /\[\[Japan Trip Ideas\]\].*\[\[Japan Tripping\]\]/, "similar names are left alone");
  assert.equal(r.relinked.sort().join(","), ["config/browser-rules.md", "sessions/2026/05/2026-05-01-0930-japan-trip.md", "web/ryokan.md"].join(","));
  // The project list knows the new name
  assert.ok((await h.projects({})).some((p) => p.name === "Japan 2027"));
});

test("projects: a taken name or an edit made elsewhere is refused", async () => {
  const { root, h } = setup({ "Japan Trip.md": projectNote, "Korea.md": "---\ntype: Project\n---\n# Korea\n" });
  await assert.rejects(h.updateProject({ project: "Japan Trip", name: "Korea" }), /already a note called/);
  await assert.rejects(h.updateProject({ project: "Japan Trip", name: "   " }), /needs a name/);
  const d = await h.projectDetails({ project: "Japan Trip" });
  writeFileSync(join(root, "Japan Trip.md"), projectNote.replace("Two weeks", "Three weeks"));
  const later = new Date(statSync(join(root, "Japan Trip.md")).mtimeMs + 5000);
  const { utimesSync } = await import("node:fs");
  utimesSync(join(root, "Japan Trip.md"), later, later);
  await assert.rejects(h.updateProject({ project: "Japan Trip", description: "mine", baseMtime: d.mtimeMs }), (e: Error & { name?: string }) => /changed|Conflict/i.test(e.message + e.name));
  await assert.rejects(h.updateProject({ project: "Nope", description: "x" }), /No Project note/);
});
