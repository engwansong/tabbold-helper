// Keyword search that ranks instead of filtering: BM25 over a handful of fields,
// light stemming ("tickets" finds "ticket", "booking" finds "booked"), stop words
// ignored, and the last word matched as a prefix so results follow your typing.
// A note no longer has to contain every word; notes containing more of them rank
// higher. Used by the panel's search box and by Ask your notes.

const STOP = new Set(
  "a an and are as at be but by for from has have how i in is it its me my of on or our so that the their them then there these this to was we were what when where which who why will with you your about did do does".split(" "),
);

export function stem(w: string): string {
  if (w.length <= 4 || /\d/.test(w)) return w;
  for (const [suf, min] of [["ingly", 5], ["edly", 5], ["ing", 4], ["ies", 3], ["ied", 3], ["ed", 4], ["es", 4], ["ly", 4], ["s", 4]] as const) {
    if (w.endsWith(suf) && w.length - suf.length >= min) {
      const base = w.slice(0, -suf.length);
      return suf === "ies" || suf === "ied" ? `${base}y` : base;
    }
  }
  return w;
}

export function tokens(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((t) => t.length > 1 && !STOP.has(t)).map(stem);
}

export interface SearchDoc {
  id: string;
  /** Weighted fields: a title word counts more than a body word. */
  fields: { text: string; weight: number }[];
}

export interface Ranked {
  id: string;
  score: number;
  /** How many of the query's words it contains. */
  matched: number;
}

/** BM25 (k1 1.2, b 0.75) with field weights. Last query word also matches as a prefix. */
export function rank(docs: SearchDoc[], query: string, limit = 20): Ranked[] {
  const q = [...new Set(tokens(query))];
  if (!q.length) return [];
  const rawLast = (query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).at(-1) ?? "";
  const prefix = /[\p{L}\p{N}]$/u.test(query) && rawLast.length >= 3 ? rawLast : "";
  const tf: Map<string, number>[] = [];
  const lens: number[] = [];
  for (const d of docs) {
    const m = new Map<string, number>();
    let len = 0;
    for (const f of d.fields) {
      for (const t of tokens(f.text)) {
        m.set(t, (m.get(t) ?? 0) + f.weight);
        len++;
      }
    }
    tf.push(m);
    lens.push(len);
  }
  const avg = lens.reduce((a, b) => a + b, 0) / Math.max(1, docs.length) || 1;
  const termFreq = (m: Map<string, number>, term: string, isLast: boolean) => {
    let f = m.get(term) ?? 0;
    if (isLast && prefix && f === 0) for (const [k, v] of m) if (k.startsWith(prefix)) f += v * 0.8;
    return f;
  };
  const df = q.map((term, i) => tf.reduce((n, m) => n + (termFreq(m, term, i === q.length - 1) > 0 ? 1 : 0), 0));
  const out: Ranked[] = [];
  docs.forEach((d, i) => {
    let score = 0;
    let matched = 0;
    q.forEach((term, k) => {
      const f = termFreq(tf[i], term, k === q.length - 1);
      if (!f) return;
      matched++;
      const idf = Math.log(1 + (docs.length - df[k] + 0.5) / (df[k] + 0.5));
      score += (idf * (f * 2.2)) / (f + 1.2 * (1 - 0.75 + (0.75 * lens[i]) / avg));
    });
    if (matched) out.push({ id: d.id, score: score * (1 + matched / q.length), matched });
  });
  return out.sort((a, b) => b.score - a.score).slice(0, limit);
}

/** Split a note body into passages of about `size` characters, on paragraph breaks where possible. */
export function chunks(body: string, size = 700): string[] {
  const paras = body.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const out: string[] = [];
  let cur = "";
  for (const p of paras) {
    if (cur && cur.length + p.length + 2 > size) {
      out.push(cur);
      cur = "";
    }
    if (p.length > size * 1.5) {
      for (let i = 0; i < p.length; i += size) out.push(p.slice(i, i + size));
      continue;
    }
    cur = cur ? `${cur}\n\n${p}` : p;
  }
  if (cur) out.push(cur);
  return out.length ? out : [""];
}
