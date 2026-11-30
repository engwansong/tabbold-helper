// Page digests: one note per project ("Pages — Backstage IDP") holding the
// summaries Tabbold made of pages you visited, instead of one Web Resource
// note per page. A page gets its own note only when you write something about
// it (then its summary moves into that note).
import { normalizeUrl } from "./vault/paths.ts";

export const DIGEST_TYPE = "Web Pages";
const START = (url: string) => `<!-- tabbold:page ${url} -->`;
const END = "<!-- /tabbold:page -->";
const BLOCK = /<!-- tabbold:page (\S+) -->\n([\s\S]*?)\n?<!-- \/tabbold:page -->\n?/g;

export interface DigestEntry {
  url: string;
  title: string;
  /** The summary as shown: first paragraph, then key points and the stamp line. */
  md: string;
}

/** Each page in a digest note's body, in order. */
export function parseDigest(body: string): (DigestEntry & { summary: string; norm: string })[] {
  const out: (DigestEntry & { summary: string; norm: string })[] = [];
  for (const m of body.matchAll(BLOCK)) {
    const url = m[1].replace(/^<|>$/g, "");
    const inner = m[2];
    const head = /^## \[([^\]]*)\]\(<?[^)>]*>?\)\s*\n?/.exec(inner);
    const title = head ? head[1] : url;
    const md = (head ? inner.slice(head[0].length) : inner).trim();
    const summary = md.split(/\n\s*\n|\n- /)[0].replace(/\s+/g, " ").trim();
    out.push({ url, title, md, summary, norm: normalizeUrl(url) });
  }
  return out;
}

const esc = (s: string) => s.replace(/[[\]]/g, "").replace(/[\r\n]+/g, " ").trim();
const safeUrl = (u: string) => u.replace(/[<>\s]/g, encodeURIComponent);

export function renderEntry(e: DigestEntry): string {
  const url = safeUrl(e.url);
  return `${START(url)}\n## [${esc(e.title) || url}](<${url}>)\n\n${e.md.trim()}\n${END}\n`;
}

/** Add or replace a page's entry (newest first under the intro). */
export function upsertEntry(body: string, e: DigestEntry): string {
  const norm = normalizeUrl(e.url);
  const without = removeEntry(body, norm);
  const firstBlock = without.search(/<!-- tabbold:page /);
  const block = renderEntry(e);
  if (firstBlock === -1) return `${without.replace(/\s*$/, "")}\n\n${block}`;
  return `${without.slice(0, firstBlock)}${block}\n${without.slice(firstBlock)}`;
}

/** Remove a page's entry (by normalized URL). */
export function removeEntry(body: string, norm: string): string {
  return body
    .replace(BLOCK, (all, url: string) => (normalizeUrl(url.replace(/^<|>$/g, "")) === norm ? "" : all))
    .replace(/\n{3,}/g, "\n\n");
}

export function newDigestBody(project: string): string {
  return `# Pages — ${project || "Unsorted"}\n\nSummaries Tabbold made of pages you visited${project ? ` for ${project}` : ""}. Write a note about a page in Tabbold and it gets its own note.\n`;
}
