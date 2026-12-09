// Server only. "No Walrus receipt, no payment", on Arc mainnet: before the agent pays (or hands the owner's
// browser a settle call), it asks the sendsure-walrus-mainnet Worker (apps/walrus on the main branch) to write this
// business's decisions up to the paying one to Walrus mainnet through Morse. Anyone can then check the payment on
// Arc against that record without us: https://sendsure-walrus.0xpankaj.workers.dev/?net=mainnet
//
// Off unless WALRUS_SECRET is set. On mainnet the Worker only ever publishes the businesses on its own allowlist
// (SendSure's own); it answers `skipped` for every other business, and those pay exactly as before.
import type { Address } from "viem";
import { IS_MAINNET } from "./network";

/** The publisher Worker (reached through the service binding on Cloudflare). */
export const WALRUS_URL = process.env.WALRUS_URL ?? (IS_MAINNET ? "https://sendsure-walrus-mainnet.0xpankaj.workers.dev" : "https://sendsure-walrus.0xpankaj.workers.dev");
/** The verifier page, which runs in the visitor's browser. */
export const walrusCheckUrl = (q: string) => `https://sendsure-walrus.0xpankaj.workers.dev/?${IS_MAINNET ? "net=mainnet&" : ""}q=${q}`;

export type WalrusReceipt =
  | { state: "off" }
  | { state: "skipped"; reason: string }
  | { state: "published"; seq: number; entryId: number | null; revisionId: number; blobId: string | null; checkUrl: string }
  | { state: "error"; error: string };

interface Fetcher {
  fetch(req: Request): Promise<Response>;
}

/** The service binding to the publisher Worker when running on Cloudflare; null under plain Node. */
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
    if (mine) return { state: "published", seq, entryId: mine.entryId, revisionId: mine.revisionId, blobId: mine.blobId || null, checkUrl: walrusCheckUrl(org) };
    if ((body.had ?? 0) >= seq) return { state: "published", seq, entryId: null, revisionId: seq - 1, blobId: null, checkUrl: walrusCheckUrl(org) };
    const reached = Math.max(body.had ?? 0, ...(body.published ?? []).map((p) => p.seq));
    return { state: "error", error: `earlier decisions are still being written to Walrus (${reached} of ${seq})` };
  } catch (err) {
    return { state: "error", error: String(err).slice(0, 200) };
  }
}
