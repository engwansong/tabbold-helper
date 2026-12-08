// Moving to Tabbold Cloud: pick out Tabbold's own notes from the local vault,
// clean them (sanitize.ts), and upload them to the user's new account in
// batches. Only Tabbold's notes go (Projects, Sessions, page notes, Pages
// digests, Closed tabs and Tabbold's config/browser-*.md files); the rest of
// your vault stays on your computer. Local files are never changed or deleted.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DIGEST_TYPE } from "./digest.ts";
import { decodeText, isRejected, MAX_FILE_BYTES, MAX_FILES, sanitizeNote, type CleanFile, type RejectedFile } from "./sanitize.ts";
import type { Vault } from "./vault/vault.ts";
import { networkError } from "./ai/providers.ts";

export const CLOSED_TYPE = "Closed Tabs";
/** Upload batches stay under the server's 2 MB request limit. */
const BATCH_BYTES = 900 * 1024;

export interface CloudPlan {
  files: CleanFile[];
  rejected: RejectedFile[];
  counts: { projects: number; sessions: number; pages: number; other: number };
  bytes: number;
}

/** Tabbold's notes in this vault, cleaned, ready to upload (nothing is sent). */
export async function planCloudMove(vault: Vault): Promise<CloudPlan> {
  await vault.refresh(true);
  const { types } = vault.profile;
  const kinds = new Map<string, keyof CloudPlan["counts"]>([
    [types.project.toLowerCase(), "projects"],
    [types.session.toLowerCase(), "sessions"],
    [types.webResource.toLowerCase(), "pages"],
    [DIGEST_TYPE.toLowerCase(), "pages"],
    [CLOSED_TYPE.toLowerCase(), "other"],
  ]);
  const picked = vault
    .all()
    .filter((n) => (n.type && kinds.has(n.type.toLowerCase())) || /^config\/browser-[a-z0-9-]+\.md$/.test(n.path))
    .slice(0, MAX_FILES);
  const plan: CloudPlan = { files: [], rejected: [], counts: { projects: 0, sessions: 0, pages: 0, other: 0 }, bytes: 0 };
  for (const n of picked) {
    let bytes: Buffer;
    try {
      bytes = await readFile(join(vault.root, n.path));
    } catch {
      plan.rejected.push({ path: n.path, reason: "couldn't be read" });
      continue;
    }
    if (bytes.length > MAX_FILE_BYTES) {
      plan.rejected.push({ path: n.path, reason: "larger than 1 MB" });
      continue;
    }
    const text = decodeText(bytes);
    if (text === null) {
      plan.rejected.push({ path: n.path, reason: "not text" });
      continue;
    }
    const r = sanitizeNote(n.path, text);
    if (isRejected(r)) {
      plan.rejected.push(r);
      continue;
    }
    plan.files.push(r);
    plan.bytes += Buffer.byteLength(r.content);
    plan.counts[(n.type && kinds.get(n.type.toLowerCase())) || "other"]++;
  }
  return plan;
}

export interface UploadResult {
  written: number;
  unchanged: number;
  /** Already in the cloud with different content: the cloud copy was kept. */
  kept: string[];
  rejected: RejectedFile[];
}

/** Upload a plan to the server in batches, then ask it to commit. */
export async function uploadPlan(
  plan: CloudPlan,
  url: string,
  token: string,
  progress: (stage: string) => void,
  signal?: AbortSignal,
): Promise<UploadResult> {
  const base = url.replace(/\/+$/, "");
  if (!/^https:\/\//.test(base) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(base)) throw new Error("Tabbold Cloud must use https");
  const out: UploadResult = { written: 0, unchanged: 0, kept: [], rejected: [] };
  const batches: CleanFile[][] = [[]];
  let size = 0;
  for (const f of plan.files) {
    const n = Buffer.byteLength(f.content) + f.path.length + 64;
    if (size + n > BATCH_BYTES && batches[batches.length - 1].length) {
      batches.push([]);
      size = 0;
    }
    batches[batches.length - 1].push(f);
    size += n;
  }
  const post = async (body: unknown) => {
    let res: Response;
    try {
      res = await fetch(`${base}/v1/import`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000),
      });
    } catch (err) {
      throw networkError(err, base, 60_000);
    }
    const reply = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string } & Partial<UploadResult>;
    if (!res.ok || !reply.ok) throw new Error(reply.error || `Tabbold Cloud refused the upload (HTTP ${res.status})`);
    return reply;
  };
  for (let i = 0; i < batches.length; i++) {
    progress(`Uploading ${i + 1} of ${batches.length}`);
    const r = await post({ files: batches[i].map((f) => ({ path: f.path, content: f.content })) });
    out.written += r.written ?? 0;
    out.unchanged += r.unchanged ?? 0;
    out.kept.push(...(r.kept ?? []));
    out.rejected.push(...(r.rejected ?? []));
  }
  progress("Saving in the cloud");
  await post({ files: [], done: true });
  return out;
}
