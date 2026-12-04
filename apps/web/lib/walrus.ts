// Server only. "No Walrus receipt, no payment": before the agent pays (or hands the owner's browser a settle
// call), it asks the sendsure-walrus Worker (apps/walrus) to write this business's decisions up to the paying
// one to Walrus through Morse. Anyone can then check the payment on Arc against that record without us:
// https://sendsure-walrus.0xpankaj.workers.dev
//
// Off unless WALRUS_SECRET is set (local dev, tests, mainnet). Sandbox and first-party businesses are published in
// the clear; a business in sealed mode (opt-in) gets encrypted records only its auditors can read; the Worker
// answers `skipped` for the rest, and those pay as before.
import type { Address } from "viem";

export const WALRUS_URL = process.env.WALRUS_URL ?? "https://sendsure-walrus.0xpankaj.workers.dev";
export const walrusCheckUrl = (q: string) => `${WALRUS_URL}/?q=${q}`;

export type WalrusReceipt =
  | { state: "off" }
  | { state: "skipped"; reason: string }
  | { state: "published"; seq: number; entryId: number | null; revisionId: number; blobId: string | null; checkUrl: string; sealed?: boolean }
  | { state: "error"; error: string };

interface Fetcher {
  fetch(req: Request): Promise<Response>;
}

/** The service binding to sendsure-walrus when running on Cloudflare; null under plain Node. */
async function walrusBinding(): Promise<Fetcher | null> {
  try {
    const { getCloudflareContext } = await import("@opennextjs/cloudflare");
    const { env } = await getCloudflareContext({ async: true });
    return (env as { WALRUS?: Fetcher }).WALRUS ?? null;
  } catch {
    return null;
  }
}

interface PublishResponse {
  had?: number;
  published?: { seq: number; entryId: number; revisionId: number; blobId: string }[];
  /** Sealed mode (the business opted in): records are encrypted for its auditors. */
  sealed?: boolean;
  skipped?: string;
  error?: string;
}

/** Publishes the business's decisions through `seq`. Never throws: the caller decides what an error means. */
export async function publishDecisions(org: Address, seq: number): Promise<WalrusReceipt> {
  const secret = process.env.WALRUS_SECRET;
  if (!secret) return { state: "off" };
  try {
    const req = new Request(`${WALRUS_URL}/api/publish`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-walrus-secret": secret },
      body: JSON.stringify({ org, seq }),
      signal: AbortSignal.timeout(90_000),
    });
    const binding = await walrusBinding();
    const res = binding ? await binding.fetch(req) : await fetch(req);
    const body = (await res.json().catch(() => ({ error: `HTTP ${res.status}` }))) as PublishResponse;
    if (body.skipped) return { state: "skipped", reason: body.skipped };
    if (!res.ok || body.error) return { state: "error", error: String(body.error ?? `HTTP ${res.status}`).slice(0, 200) };
    const mine = body.published?.find((p) => p.seq === seq);
    const sealed = body.sealed === true;
    if (mine) return { state: "published", seq, entryId: mine.entryId, revisionId: mine.revisionId, blobId: mine.blobId || null, checkUrl: walrusCheckUrl(org), sealed };
    if ((body.had ?? 0) >= seq) return { state: "published", seq, entryId: null, revisionId: seq - 1, blobId: null, checkUrl: walrusCheckUrl(org), sealed };
    const reached = Math.max(body.had ?? 0, ...(body.published ?? []).map((p) => p.seq));
    return { state: "error", error: `earlier decisions are still being written to Walrus (${reached} of ${seq})` };
  } catch (err) {
    return { state: "error", error: String(err).slice(0, 200) };
  }
}
