// "Tidy vault": consolidate the notes Tabbold made, so a vault doesn't fill up
// with one small file per page, per session and per day.
//   1. Page notes that only hold a Tabbold summary (no text of yours, no fields
//      of yours, nothing but Session notes linking to them) fold into their
//      project's page digest.
//   2. Finished Session notes for the same project on the same day merge into
//      the day's first one.
//   3. Daily Closed tabs notes merge into one per month.
// Nothing is deleted: replaced files move to .tabbold/tidy/<id>/ with a
// manifest, and Undo puts every file back exactly as it was.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Config } from "./config.ts";
import { DIGEST_TYPE, newDigestBody, upsertEntry } from "./digest.ts";
import { link, wikilinks } from "./vault/markdown.ts";
import { safe, slugify } from "./vault/paths.ts";
import type { Note, Vault } from "./vault/vault.ts";
import {
  localStamp,
  NOTES_END,
  NOTES_START,
  PAGE_SUMMARY_END,
  PAGE_SUMMARY_START,
  parseTabs,
  readBlock,
  renderTabs,
  replaceBlock,
  SUMMARY_END,
  SUMMARY_START,
  TABS_END,
  TABS_START,
} from "./session.ts";

export interface TidyPlan {
  /** Page notes folding into digests, by digest (project; "" = Unsorted). */
  pages: { path: string; project: string }[];
  /** Same-day session sets: the note kept, and the ones merged into it. */
  sessions: { keep: string; merge: string[]; project: string; day: string }[];
  /** Daily Closed tabs notes going into monthly ones. */
  closed: { into: string; from: string[] }[];
  /** Files Tabbold made now, and after tidying. */
  before: number;
  after: number;
}

export interface TidyManifest {
  id: string;
  at: string;
  /** Files moved out (originals kept under files/). */
  moved: string[];
  /** Files changed in place: their text before. */
  changed: { path: string; before: string }[];
  /** Files the tidy created (removed again on Undo). */
  created: string[];
  /** Hash of each changed/created file right after the tidy. */
  after?: Record<string, string>;
}

/** Record a file's text before something outside the tidy writes it (for Undo). */
export async function remember(cfg: Config, m: TidyManifest, path: string): Promise<void> {
  if (m.changed.some((c) => c.path === path) || m.created.includes(path)) return;
  const abs = safe(cfg.vault, path);
  if (existsSync(abs)) m.changed.push({ path, before: await readFile(abs, "utf8") });
}

function hash(s: string): string {
  return createHash("sha256").update(s).digest("hex").slice(0, 16);
}

const PAGE_KEYS = new Set(["type", "url", "belongs_to", "summary", "summary_source", "summarised_at", "title", "related_to"]);
const str = (v: unknown) => (typeof v === "string" ? v : v instanceof Date ? v.toISOString().slice(0, 16) : undefined);

export function planTidy(vault: Vault, cfg: Config): TidyPlan {
  const { fields, types } = vault.profile;
  const notes = vault.all().map((r) => vault.get(r.path)!).filter(Boolean);
  const isSession = (n: Note) => n.type === types.session;
  const isDigest = (n: Note) => n.type === DIGEST_TYPE;

  // Who links to whom (frontmatter and body), by lower-case target name.
  const linkedFrom = new Map<string, Set<string>>();
  for (const n of notes) {
    for (const t of [...wikilinks(Object.values(n.data)), ...wikilinks(n.body)]) {
      const k = t.toLowerCase();
      if (!linkedFrom.has(k)) linkedFrom.set(k, new Set());
      linkedFrom.get(k)!.add(n.path);
    }
  }
  const byPath = new Map(notes.map((n) => [n.path, n]));

  // 1. Summary-only page notes.
  const pages: TidyPlan["pages"] = [];
  for (const n of notes) {
    if (n.type !== types.webResource || !n.url || typeof n.data.summary !== "string") continue;
    if (Object.keys(n.data).some((k) => !PAGE_KEYS.has(k) && k !== fields.type && k !== fields.url && k !== fields.belongsTo)) continue;
    if (n.relatedTo.length || n.belongsTo.length > 1) continue;
    const rest = n.body
      .replace(/^\s*#\s+.*\n?/, "")
      .replace(/\n*(?:## Summary\n+)?<!-- tabbold:page-summary -->[\s\S]*?<!-- \/tabbold:page-summary -->\n?/, "")
      .trim();
    if (rest) continue; // your own text: it keeps its note
    const sources = [...(linkedFrom.get(n.name.toLowerCase()) ?? [])].filter((p) => p !== n.path);
    if (sources.some((p) => !isSession(byPath.get(p)!) && !isDigest(byPath.get(p)!))) continue; // linked from your notes
    pages.push({ path: n.path, project: n.belongsTo[0] ?? "" });
  }

  // 2. Finished sessions, same project, same day.
  const sets = new Map<string, Note[]>();
  for (const n of notes) {
    if (!isSession(n) || n.data.status !== "done") continue;
    const day = str(n.data.start_date)?.slice(0, 10);
    if (!day) continue;
    if (readBlock(n.body, TABS_START, TABS_END) === undefined) continue; // not in Tabbold's format: leave it
    // Sessions with their own names stay separate: only same project, same day, same name merge.
    const name = (typeof n.data[fields.title] === "string" ? (n.data[fields.title] as string) : "").trim().toLowerCase();
    const key = `${(n.belongsTo[0] ?? "").toLowerCase()}|${day}|${name}`;
    sets.set(key, [...(sets.get(key) ?? []), n]);
  }
  const sessions: TidyPlan["sessions"] = [];
  for (const [key, list] of sets) {
    if (list.length < 2) continue;
    const sorted = list.sort((a, b) => String(str(a.data.start_date)).localeCompare(String(str(b.data.start_date))));
    sessions.push({ keep: sorted[0].path, merge: sorted.slice(1).map((n) => n.path), project: sorted[0].belongsTo[0] ?? "", day: key.split("|")[1] });
  }

  // 3. Daily Closed tabs notes.
  const months = new Map<string, string[]>();
  for (const n of notes) {
    const m = /(^|\/)closed-(\d{4}-\d{2})-\d{2}\.md$/.exec(n.path);
    if (!m || n.type !== "Closed Tabs") continue;
    months.set(m[2], [...(months.get(m[2]) ?? []), n.path]);
  }
  const closed: TidyPlan["closed"] = [];
  for (const [month, from] of months) {
    from.sort();
    const into = `${cfg.sessionFolder}/${month.slice(0, 4)}/${month.slice(5, 7)}/closed-${month}.md`;
    closed.push({ into, from });
  }

  const tabboldFiles = notes.filter(
    (n) => isSession(n) || isDigest(n) || n.type === "Closed Tabs" || (n.type === types.webResource && typeof n.data.summary === "string"),
  ).length;
  const newDigests = new Set(pages.map((p) => p.project.toLowerCase()).filter((p) => !vault.digestFor(p)));
  const newMonths = closed.filter((c) => !vault.get(c.into)).length;
  const after =
    tabboldFiles -
    pages.length +
    newDigests.size -
    sessions.reduce((n, s) => n + s.merge.length, 0) -
    closed.reduce((n, c) => n + c.from.length, 0) +
    newMonths;
  return { pages, sessions, closed, before: tabboldFiles, after };
}

/** Carry out a plan. Call under the vault write lock. */
export async function applyTidy(
  vault: Vault,
  cfg: Config,
  plan: TidyPlan,
  /** Runs after the merges, e.g. to refresh Sessions lists in Project notes; call `before(path)` before writing a file. */
  afterWrites?: (projects: string[], before: (path: string) => Promise<void>) => Promise<void>,
): Promise<TidyManifest & { touched: string[] }> {
  const { fields } = vault.profile;
  const id = `${localStamp(Date.now()).replace(/[^0-9]/g, "").slice(0, 14)}-${Math.random().toString(36).slice(2, 6)}`;
  const dir = join(cfg.vault, ".tabbold", "tidy", id);
  await mkdir(join(dir, "files"), { recursive: true });
  await writeFile(join(cfg.vault, ".tabbold", ".gitignore"), "*\n").catch(() => {});
  const m: TidyManifest = { id, at: new Date().toISOString(), moved: [], changed: [], created: [] };
  const changedSet = new Set<string>();

  /** Write a note, remembering its text before (once) or that we created it. */
  const put = async (path: string, data: Record<string, unknown>, body: string) => {
    const abs = safe(cfg.vault, path);
    if (!changedSet.has(path) && !m.created.includes(path)) {
      if (existsSync(abs)) {
        m.changed.push({ path, before: await readFile(abs, "utf8") });
        changedSet.add(path);
      } else m.created.push(path);
    }
    return vault.write(path, data, body);
  };
  const moveOut = async (path: string) => {
    const dest = join(dir, "files", path);
    await mkdir(dirname(dest), { recursive: true });
    await rename(safe(cfg.vault, path), dest);
    m.moved.push(path);
  };
  const renames = new Map<string, string>(); // old note name (lower) → new name
  const rename_ = (from: Note, to: string) => renames.set(from.name.toLowerCase(), to);

  // 1. Pages into digests.
  const byProject = new Map<string, string[]>();
  for (const p of plan.pages) byProject.set(p.project, [...(byProject.get(p.project) ?? []), p.path]);
  for (const [project, paths] of byProject) {
    let digest = vault.digestFor(project);
    let body = digest?.body ?? newDigestBody(project);
    const data: Record<string, unknown> = digest ? { ...digest.data } : { [fields.type]: DIGEST_TYPE, ...(project ? { [fields.belongsTo]: link(project) } : {}) };
    const path = digest?.path ?? (await vault.freePath(cfg.webFolder, slugify(`${project || "unsorted"} pages`)));
    const pageNotes = paths.map((p) => vault.get(p)!).filter(Boolean);
    // Oldest first, so the newest ends up on top.
    pageNotes.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const n of pageNotes) {
      const md = readBlock(n.body, PAGE_SUMMARY_START, PAGE_SUMMARY_END) ?? String(n.data.summary);
      body = upsertEntry(body, { url: n.url!, title: n.title, md });
    }
    data.pages = (body.match(/<!-- tabbold:page /g) ?? []).length;
    digest = await put(path, data, body);
    for (const n of pageNotes) {
      await moveOut(n.path);
      rename_(n, digest.name);
    }
  }

  // 2. Sessions.
  for (const s of plan.sessions) {
    const keep = vault.get(s.keep);
    const others = s.merge.map((p) => vault.get(p)!).filter(Boolean);
    if (!keep || others.length === 0) continue;
    const all = [keep, ...others];
    const tabs: { url: string; title: string }[] = [];
    const seen = new Set<string>();
    for (const n of all) for (const t of parseTabs(readBlock(n.body, TABS_START, TABS_END))) if (!seen.has(t.url)) (seen.add(t.url), tabs.push(t));
    const part = (n: Note, start: string, end: string) => {
      const text = readBlock(n.body, start, end)?.trim();
      return text ? (all.length > 1 ? `**${String(str(n.data.start_date)).slice(11, 16)}**\n\n${text}` : text) : "";
    };
    const notesMd = all.map((n) => part(n, NOTES_START, NOTES_END)).filter(Boolean).join("\n\n");
    const summaryMd = all.map((n) => part(n, SUMMARY_START, SUMMARY_END)).filter(Boolean).join("\n\n");
    let body = replaceBlock(keep.body, TABS_START, TABS_END, renderTabs(tabs, () => undefined), "Pages");
    body = replaceBlock(body, NOTES_START, NOTES_END, notesMd, "Notes");
    if (summaryMd) body = replaceBlock(body, SUMMARY_START, SUMMARY_END, summaryMd, "Summary");
    const data = { ...keep.data };
    const ends = all.map((n) => str(n.data.end_date)).filter((x): x is string => !!x).sort();
    if (ends.length) data.end_date = ends[ends.length - 1];
    const has = [...new Set(all.flatMap((n) => wikilinks(n.data.has)))];
    if (has.length) data.has = has.map(link);
    const kept = await put(keep.path, data, body);
    for (const n of others) {
      await moveOut(n.path);
      rename_(n, kept.name);
    }
  }

  // 3. Closed tabs.
  for (const c of plan.closed) {
    const target = vault.get(c.into);
    let body = target?.body ?? `# Closed tabs — ${c.into.match(/closed-(\d{4}-\d{2})/)![1]}\n\nTabs you closed with Tabbold. Open a link to bring a page back.\n`;
    const data: Record<string, unknown> = target ? { ...target.data } : { [fields.type]: "Closed Tabs", date: c.into.match(/closed-(\d{4}-\d{2})/)![1] };
    let total = typeof data.closed === "number" ? data.closed : 0;
    for (const p of c.from) {
      const n = vault.get(p);
      if (!n) continue;
      const day = p.match(/closed-(\d{4}-\d{2}-\d{2})\.md$/)![1];
      const sections = n.body.replace(/^[\s\S]*?(?=^## )/m, "").replace(/^## (\d{2}:\d{2})/gm, `## ${day} $1`).trim();
      if (sections) body = `${body.replace(/\s*$/, "")}\n\n${sections}\n`;
      total += typeof n.data.closed === "number" ? n.data.closed : 0;
      await moveOut(p);
    }
    data.closed = total;
    await put(c.into, data, body);
  }

  // Links to notes that were folded or merged now point at where they went.
  if (renames.size) {
    await vault.refresh(true); // the files moved out are gone from the index
    const gone = new Set(m.moved);
    for (const r of vault.all()) {
      const n = vault.get(r.path);
      if (!n || gone.has(n.path)) continue;
      const fix = (s: string) =>
        s.replace(/\[\[([^\]|#]+)((?:[#|][^\]]*)?)\]\]/g, (all, name: string, rest: string) => {
          const to = renames.get(name.trim().toLowerCase());
          return to ? `[[${to}${rest}]]` : all;
        });
      const body = fix(n.body);
      // Only text fields change (dates and numbers stay exactly as they are); lists lose repeats.
      let dataChanged = false;
      const data: Record<string, unknown> = { ...n.data };
      for (const [k, v] of Object.entries(n.data)) {
        if (typeof v === "string" && fix(v) !== v) {
          data[k] = fix(v);
          dataChanged = true;
        } else if (Array.isArray(v) && v.some((x) => typeof x === "string" && fix(x) !== x)) {
          data[k] = [...new Set(v.map((x) => (typeof x === "string" ? fix(x) : x)))];
          dataChanged = true;
        }
      }
      if (body !== n.body || dataChanged) await put(n.path, data, body);
    }
  }

  // e.g. the Sessions list in Project notes (files it changes are recorded first).
  if (afterWrites) {
    const projects = [...new Set(plan.sessions.map((s) => s.project).filter(Boolean))];
    await afterWrites(projects, (path) => remember(cfg, m, path));
  }
  // What each file looks like now, so Undo won't overwrite your later edits.
  m.after = {};
  for (const p of [...m.changed.map((c) => c.path), ...m.created]) m.after[p] = hash(await readFile(safe(cfg.vault, p), "utf8").catch(() => ""));
  await writeFile(join(dir, "manifest.json"), JSON.stringify(m, null, 2));
  await vault.refresh(true);
  return { ...m, touched: [...m.moved, ...m.changed.map((c) => c.path), ...m.created] };
}

export async function undoTidy(vault: Vault, cfg: Config, id: string): Promise<{ restored: string[] }> {
  if (!/^[0-9]{8,14}-[a-z0-9]{4}$/.test(id)) throw new Error("Unknown tidy-up");
  const dir = join(cfg.vault, ".tabbold", "tidy", id);
  const m = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8").catch(() => {
    throw new Error("That tidy-up can't be undone any more");
  })) as TidyManifest;
  // Edited since? Then don't overwrite it: say which.
  const edited: string[] = [];
  for (const [p, h] of Object.entries(m.after ?? {})) {
    const now = await readFile(safe(cfg.vault, p), "utf8").catch(() => null);
    if (now !== null && hash(now) !== h) edited.push(p);
  }
  if (edited.length) throw new Error(`Changed since the tidy-up, so Undo would lose your edits: ${edited.slice(0, 3).join(", ")}${edited.length > 3 ? ` and ${edited.length - 3} more` : ""}`);
  const restored: string[] = [];
  for (const p of m.created) {
    await unlink(safe(cfg.vault, p)).catch(() => {});
    restored.push(p);
  }
  for (const c of m.changed) {
    await writeFile(safe(cfg.vault, c.path), c.before);
    restored.push(c.path);
  }
  for (const p of m.moved) {
    const abs = safe(cfg.vault, p);
    if (existsSync(abs)) throw new Error(`${p} exists again: move it aside first, then undo`);
    await mkdir(dirname(abs), { recursive: true });
    await rename(join(dir, "files", p), abs);
    restored.push(p);
  }
  await rm(dir, { recursive: true, force: true });
  await vault.refresh(true);
  return { restored };
}
