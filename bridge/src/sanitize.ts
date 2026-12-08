// Cleans Markdown notes before they move into Tabbold Cloud. The helper runs it
// to show you what will be cleaned before anything leaves your computer; the
// server runs it again on arrival and trusts nothing the upload says.
//
// What it does, per file:
//   - Paths: relative, Markdown only, no "..", no hidden folders or .git, sane
//     length and depth. Anything else is rejected.
//   - Bytes: strict UTF-8 text, no NUL, at most MAX_FILE_BYTES. Binaries rejected.
//   - Invisible text: control characters, zero-width and bidi-override
//     characters (used to hide text from people but not from AI) are removed.
//   - Frontmatter: must parse with the safe YAML schema; __proto__,
//     constructor and prototype keys are dropped; values limited to plain text,
//     numbers, booleans and lists or small maps of them.
//   - HTML: <script>, <style>, <iframe>, <object>, <embed>, <form>, <link>,
//     <meta> and <base> blocks are removed, on…= event attributes stripped,
//     javascript:/vbscript:/data:text/html links disarmed, and HTML comments
//     removed (they're invisible when read), except Tabbold's own markers.
//   - Prompt injection: the tags Tabbold's AI prompts use to fence off
//     untrusted text (<page>, <notes>, <tabs>…) are defanged so a note can't
//     close the fence, and model control tokens (<|im_start|>, [INST], <<SYS>>)
//     are removed. Lines that read like instructions to an AI ("ignore previous
//     instructions") are flagged, not changed: they may be legitimate notes,
//     and Tabbold's prompts already treat note text as data, never as orders.
//
// Pure functions, no Node imports beyond the YAML parser.

import yaml from "js-yaml";

export const MAX_FILE_BYTES = 1024 * 1024;
export const MAX_FILES = 20_000;
export const MAX_PATH = 240;
export const MAX_DEPTH = 8;

export interface CleanFile {
  path: string;
  content: string;
  /** What was changed, in words. Empty = unchanged. */
  changes: string[];
  /** Lines that look like instructions to an AI (kept as they are). */
  flagged: string[];
}
export interface RejectedFile {
  path: string;
  reason: string;
}

const FM_RE = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/;
const BAD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** A safe vault-relative Markdown path, or the reason it isn't. */
export function checkPath(path: unknown): string | null {
  if (typeof path !== "string" || !path) return "no path";
  if (path.length > MAX_PATH) return "path too long";
  if (/[\u0000-\u001f\u007f\\:*?"<>|]/.test(path)) return "unsafe characters in the path";
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return "absolute path";
  const parts = path.split("/");
  if (parts.length > MAX_DEPTH) return "folders nested too deep";
  for (const p of parts) {
    if (!p || p === "." || p === "..") return "empty, . or .. in the path";
    if (p.startsWith(".")) return "hidden file or folder";
    if (p.length > 120) return "file or folder name too long";
  }
  if (!/\.md$/i.test(path)) return "not a Markdown (.md) file";
  return null;
}

// Zero-width, bidi overrides/isolates, BOM, soft hyphen, word joiner, tag characters.
const INVISIBLE = /[­​-‏‪-‮⁠-⁤⁦-⁩﻿]|\udb40[\udc00-\udc7f]/g;
// C0/C1 controls except tab and newline.
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

function cleanText(s: string, changes: Set<string>): string {
  let out = s.replace(/\r\n?/g, "\n");
  const a = out.replace(INVISIBLE, "");
  if (a !== out) changes.add("removed invisible characters");
  const b = a.replace(CONTROL, "");
  if (b !== a) changes.add("removed control characters");
  return b;
}

const DANGEROUS_BLOCKS = /<(script|style|iframe|object|embed|form|template|svg|math)\b[\s\S]*?<\/\1\s*>/gi;
const DANGEROUS_TAGS = /<\/?(script|style|iframe|object|embed|form|template|link|meta|base|frame|frameset|applet)\b[^>]*>/gi;
const EVENT_ATTR = /(<[a-z][^>]*?)\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;
const BAD_URL = /\b(?:javascript|vbscript|livescript)\s*:|\bdata\s*:\s*text\/html/gi;
const HTML_COMMENT = /<!--(?!\s*\/?tabbold:)[\s\S]*?-->/g;
// The fences Tabbold's AI prompts put around untrusted text, and common chat-template roles.
const FENCE_TAGS = /<(\/?)(page|pages|tabs|tab|notes|note|earlier|request|instructions?|system|assistant|user|human|context|document)(\s[^>]*)?>/gi;
const CONTROL_TOKENS = /<\|[a-z_]{2,30}\|>|\[\/?INST\]|<<\/?SYS>>/gi;
const INJECTION_HINT =
  /\b(ignore|disregard|forget|override)\b.{0,40}\b(previous|prior|above|earlier|all|your|system)\b.{0,20}\b(instructions?|prompts?|rules|messages?)\b|\byou are now\b|\bnew (system )?instructions?\s*:|\b(system|developer) prompt\b|\bact as (an? )?(ai|assistant|system)\b/i;

function cleanBody(body: string, changes: Set<string>, flagged: string[]): string {
  let out = body;
  const step = (re: RegExp, to: string | ((...m: string[]) => string), why: string) => {
    const next = out.replace(re, to as never);
    if (next !== out) changes.add(why);
    out = next;
  };
  // Repeat until stable, so nested or split tags can't reassemble.
  for (let i = 0; i < 3; i++) {
    step(DANGEROUS_BLOCKS, "", "removed scripts and embedded content");
    step(DANGEROUS_TAGS, "", "removed scripts and embedded content");
    step(EVENT_ATTR, "$1", "removed HTML event handlers");
  }
  step(BAD_URL, "blocked:", "disarmed script links");
  step(HTML_COMMENT, "", "removed hidden HTML comments");
  step(FENCE_TAGS, (_m, close: string, tag: string) => `‹${close}${tag}›`, "defanged AI prompt tags");
  step(CONTROL_TOKENS, "[removed]", "removed AI control tokens");
  for (const line of out.split("\n")) {
    if (INJECTION_HINT.test(line) && flagged.length < 5) flagged.push(line.trim().slice(0, 160));
  }
  return out;
}

function cleanValue(v: unknown, depth: number, changes: Set<string>): unknown {
  if (v === null || typeof v === "number" || typeof v === "boolean") return v;
  if (typeof v === "string") {
    const t = cleanText(v, changes);
    const u = t.replace(BAD_URL, "blocked:");
    if (u !== t) changes.add("disarmed script links");
    return u.slice(0, 10_000);
  }
  if (Array.isArray(v)) return depth > 3 ? undefined : v.slice(0, 500).map((x) => cleanValue(x, depth + 1, changes)).filter((x) => x !== undefined);
  if (typeof v === "object" && depth <= 3) {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (BAD_KEYS.has(k)) {
        changes.add("dropped unsafe frontmatter keys");
        continue;
      }
      const c = cleanValue(x, depth + 1, changes);
      if (c !== undefined) out[k] = c;
    }
    return out;
  }
  changes.add("dropped unsupported frontmatter values");
  return undefined;
}

/** Decode bytes as strict UTF-8 text, or null if they aren't text. */
export function decodeText(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** Clean one note. Returns the cleaned file, or why it can't be imported. */
export function sanitizeNote(path: unknown, content: unknown): CleanFile | RejectedFile {
  const p = typeof path === "string" ? path : "";
  const bad = checkPath(path);
  if (bad) return { path: p, reason: bad };
  if (typeof content !== "string") return { path: p, reason: "not text" };
  if (new TextEncoder().encode(content).length > MAX_FILE_BYTES) return { path: p, reason: "larger than 1 MB" };
  if (content.includes("\u0000")) return { path: p, reason: "binary content" };
  const changes = new Set<string>();
  const flagged: string[] = [];
  const text = cleanText(content, changes);
  const m = FM_RE.exec(text);
  let front = "";
  let body = text;
  if (m) {
    let data: unknown;
    try {
      data = yaml.load(m[1], { schema: yaml.CORE_SCHEMA });
    } catch {
      return { path: p, reason: "frontmatter isn't valid YAML" };
    }
    if (data !== null && data !== undefined && (typeof data !== "object" || Array.isArray(data))) {
      return { path: p, reason: "frontmatter isn't a set of fields" };
    }
    const before = changes.size;
    const clean = cleanValue(data ?? {}, 0, changes) as Record<string, unknown>;
    // Re-write the frontmatter only if something in it had to change (keeps your formatting).
    front = changes.size === before ? m[0] : `---\n${yaml.dump(clean, { schema: yaml.CORE_SCHEMA, lineWidth: -1, noRefs: true })}---\n`;
    body = text.slice(m[0].length);
  }
  body = cleanBody(body, changes, flagged);
  return { path: p, content: front + body, changes: [...changes], flagged };
}

export const isRejected = (r: CleanFile | RejectedFile): r is RejectedFile => "reason" in r;
