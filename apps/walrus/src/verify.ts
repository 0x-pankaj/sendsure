// Checks SendSure's payments against the decision records on Walrus, with no SendSure server or database:
//
//   1. Sui: find the business's entry in the Morse publication "sendsure", collection "decisions".
//   2. Walrus: download every revision and recompute each record's hash. Every record must name the hash of the
//      one before it, back to the genesis hash, and revision i must be decision seq i+1.
//   3. Arc: find the Mandate events (Settled / Escalated / Refused / AlreadySettled / Anchored) that carry those
//      hashes. A payment is verified when its Settled event's decisionHash is the hash of a linked revision.
//
// Runs the same in Node, a Worker and a browser: it only talks to Arc's public RPC and explorer, a Sui fullnode
// (gRPC) and a Walrus aggregator.
import { createPublicClient, http, parseEventLogs, type Address, type Hex, type Log } from "viem";
import { arcTestnet, explorerTx, mandateAbi } from "@sendsure/chain";
import type { Entry } from "@arcadiasystems/morse-sdk";
import { MORSE } from "./config";
import { GENESIS, hashRecord, type DecisionRecord } from "./log";
import { morseClients } from "./publish";

export const EVENTS = ["Settled", "Escalated", "Refused", "AlreadySettled", "Anchored"] as const;
export type EventName = (typeof EVENTS)[number];
export type Progress = (step: "arc-tx" | "sui" | "walrus" | "arc-events", detail: string) => void;

export interface RevisionCheck {
  revisionId: number;
  seq: number | null;
  hash: Hex | null;
  linked: boolean;
  blobObjectId: string;
  blobId: string | null;
  author: string;
  record: DecisionRecord | null;
  raw: string | null;
  error?: string;
}

export interface OrgLog {
  org: string;
  entryId: number | null;
  revisions: RevisionCheck[];
  /** Every revision decodes, has the right seq and points at the previous one. */
  intact: boolean;
}

export interface ArcEvent {
  name: EventName;
  /** The Mandate (business) that emitted it. */
  org: Address;
  tx: Hex;
  block: string;
  url: string;
  claimId: Hex | null;
  amount: string | null;
  payout: Address | null;
  /** The decision hash, or for Anchored the head. */
  hash: Hex;
  /** For Anchored: the decision seq the head covers. */
  anchorSeq: number | null;
}

export interface OrgCheck extends OrgLog {
  /** Arc events found for each revision, matched by decision hash (or anchor head). */
  arc: Record<number, ArcEvent[]>;
  /** Settled events whose decision hash is the hash of a linked revision. */
  paymentsVerified: number;
}

export interface TxCheck {
  tx: Hex;
  arcUrl: string;
  block: string;
  org: Address | null;
  events: (ArcEvent & { match: RevisionCheck | null; verified: boolean })[];
  log: OrgCheck | null;
  verified: boolean;
}

const arcClient = (url?: string) => createPublicClient({ chain: arcTestnet, transport: http(url ?? arcTestnet.rpcUrls.default.http[0]) });

function toArcEvents(logs: Log[]): ArcEvent[] {
  return parseEventLogs({ abi: mandateAbi, logs, eventName: [...EVENTS] }).map((l) => {
    const x = l.args as Record<string, unknown>;
    return {
      name: l.eventName as EventName,
      org: l.address,
      tx: l.transactionHash,
      block: l.blockNumber.toString(),
      url: explorerTx(l.transactionHash),
      claimId: (x.claimId as Hex | undefined) ?? null,
      amount: x.amount === undefined ? null : String(x.amount),
      payout: (x.payout as Address | undefined) ?? null,
      hash: (l.eventName === "Anchored" ? x.head : x.decisionHash) as Hex,
      anchorSeq: l.eventName === "Anchored" ? Number(x.seq) : null,
    };
  });
}

/** Reads a Walrus Blob object's content id from its BCS bytes. */
async function blobInfo(client: ReturnType<typeof morseClients>["client"], objectId: string) {
  const o = await client.core.getObject({ objectId, include: { content: true } });
  const b = o.object.content as Uint8Array | undefined;
  if (!b || b.length < 68) return null;
  // struct Blob { id: UID(32), registered_epoch: u32, blob_id: u256, ... }. A Walrus blob id is the u256's
  // little-endian bytes in URL-safe base64 without padding, which is how BCS already lays them out.
  let s = "";
  for (const x of b.subarray(36, 68)) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}

/** Every business that has published to Morse: entry id, name (its Mandate address) and revision count. */
export async function listBusinesses(c = morseClients()) {
  const out: { entryId: number; org: string; decisions: number }[] = [];
  for await (const e of c.reader.scanEntries(MORSE.publicationId, MORSE.collection)) out.push({ entryId: e.id, org: e.name, decisions: e.revisions.length });
  return out;
}

export async function loadOrgLog(org: string, c = morseClients(), onProgress?: Progress): Promise<OrgLog> {
  onProgress?.("sui", `Looking up ${org} in Morse publication "${MORSE.slug}" on Sui`);
  let entry: Entry | null = null;
  for await (const e of c.reader.scanEntries(MORSE.publicationId, MORSE.collection)) {
    if (e.name.toLowerCase() === org.toLowerCase()) {
      entry = e;
      break;
    }
  }
  if (!entry) {
    onProgress?.("sui", "This business has no entry on Morse");
    return { org, entryId: null, revisions: [], intact: false };
  }
  onProgress?.("sui", `Entry #${entry.id}: ${entry.revisions.length} revisions`);
  let done = 0;
  const revisions = await mapLimit([...entry.revisions], 6, async (rev): Promise<RevisionCheck> => {
    const blobObjectId = rev.blobRef.kind === "blob" ? String(rev.blobRef.blobObjectId) : `quilt:${String(rev.blobRef.patchId)}`;
    const base = { revisionId: rev.id, blobObjectId, author: rev.author, linked: false };
    try {
      const [bytes, blobId] = await Promise.all([
        c.blobs.readBlobRef(rev.blobRef),
        rev.blobRef.kind === "blob" ? blobInfo(c.client, rev.blobRef.blobObjectId).catch(() => null) : null,
      ]);
      const raw = new TextDecoder().decode(bytes);
      const { parsed, hash } = hashRecord(raw);
      onProgress?.("walrus", `Downloaded and hashed ${++done} of ${entry.revisions.length} records`);
      return { ...base, seq: parsed.seq, hash, blobId, record: parsed, raw };
    } catch (err) {
      onProgress?.("walrus", `Downloaded ${++done} of ${entry.revisions.length} records`);
      return { ...base, seq: null, hash: null, blobId: null, record: null, raw: null, error: String(err).slice(0, 200) };
    }
  });
  let prev: Hex = GENESIS;
  let intact = true;
  for (const r of revisions) {
    r.linked = r.record !== null && r.seq === r.revisionId + 1 && r.record.prevHash === prev && r.record.org.toLowerCase() === org.toLowerCase();
    if (!r.linked) intact = false;
    prev = r.hash ?? ("0x" as Hex);
  }
  return { org, entryId: entry.id, revisions, intact };
}

/**
 * A whole business: its chain on Walrus, then the Arc events carrying each decision's hash. Arc's public RPC no
 * longer finds old transactions by hash but still serves logs by block, and each record names the block it was
 * decided at, so every decision is looked up in the blocks right after it.
 */
export async function verifyOrg(org: string, opts: { arcRpcUrl?: string; span?: number; onProgress?: Progress } = {}): Promise<OrgCheck> {
  const log = await loadOrgLog(org, morseClients(), opts.onProgress);
  const arc = arcClient(opts.arcRpcUrl);
  const span = BigInt(opts.span ?? 3000);
  const latest = await arc.getBlockNumber();
  const blocks = log.revisions
    .map((r) => (r.record?.check as { block?: string } | undefined)?.block)
    .filter((b): b is string => !!b)
    .map(BigInt)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const windows: [bigint, bigint][] = [];
  for (const b of blocks) {
    const last = windows[windows.length - 1];
    const end = b + span > latest ? latest : b + span;
    if (last && b <= last[1]) last[1] = end > last[1] ? end : last[1];
    else windows.push([b, end]);
  }
  const byHash = new Map<string, ArcEvent[]>();
  let w = 0;
  for (const [from, to] of windows) {
    opts.onProgress?.("arc-events", `Reading Arc blocks ${from}–${to} (${++w} of ${windows.length})`);
    for (let a = from; a <= to; a += 9_999n) {
      const b = a + 9_998n > to ? to : a + 9_998n;
      for (const ev of toArcEvents(await arc.getLogs({ address: org as Address, fromBlock: a, toBlock: b }))) {
        const key = ev.hash.toLowerCase();
        byHash.set(key, [...(byHash.get(key) ?? []), ev]);
      }
    }
  }
  const arcByRev: Record<number, ArcEvent[]> = {};
  let paymentsVerified = 0;
  for (const r of log.revisions) {
    const evs = r.hash ? (byHash.get(r.hash.toLowerCase()) ?? []) : [];
    arcByRev[r.revisionId] = evs;
    if (r.linked && evs.some((e) => e.name === "Settled")) paymentsVerified++;
  }
  opts.onProgress?.("arc-events", `${paymentsVerified} payment(s) on Arc carry the hash of a decision on Walrus`);
  return { ...log, arc: arcByRev, paymentsVerified };
}

/** One Arc transaction's Mandate events. Falls back to the explorer for its block when the RPC has pruned it. */
async function arcTxEvents(tx: Hex, arcRpcUrl?: string) {
  const arc = arcClient(arcRpcUrl);
  const receipt = await arc.getTransactionReceipt({ hash: tx }).catch(() => null);
  if (receipt) return { block: receipt.blockNumber, events: toArcEvents(receipt.logs) };
  const r = await fetch(`${arcTestnet.blockExplorers.default.url}/api/v2/transactions/${tx}`);
  if (!r.ok) throw new Error(`Arc has no transaction ${tx}`);
  const t = (await r.json()) as { block_number?: number; block?: number; to?: { hash?: string } | string };
  const block = BigInt(t.block_number ?? t.block ?? 0);
  const to = (typeof t.to === "string" ? t.to : t.to?.hash) as Address | undefined;
  if (!block || !to) throw new Error(`Arc's explorer does not know transaction ${tx}`);
  const logs = await arc.getLogs({ address: to, fromBlock: block, toBlock: block });
  return { block, events: toArcEvents(logs.filter((l) => l.transactionHash?.toLowerCase() === tx.toLowerCase())) };
}

export async function verifyArcTx(tx: Hex, opts: { arcRpcUrl?: string; onProgress?: Progress } = {}): Promise<TxCheck> {
  opts.onProgress?.("arc-tx", `Reading transaction ${tx.slice(0, 10)}… on Arc`);
  const { block, events } = await arcTxEvents(tx, opts.arcRpcUrl);
  const org = events[0]?.org ?? null;
  opts.onProgress?.("arc-tx", events.length ? `${events.length} SendSure event(s) in block ${block}` : "No SendSure events in this transaction");
  const log = org ? await verifyOrg(org, opts) : null;
  const checked = events.map((e) => {
    const match =
      e.anchorSeq !== null ? (log?.revisions[e.anchorSeq - 1] ?? null) : (log?.revisions.find((r) => r.hash === e.hash) ?? null);
    const verified = !!match && match.hash === e.hash && !!log && log.revisions.slice(0, match.revisionId + 1).every((r) => r.linked);
    return { ...e, match, verified };
  });
  return { tx, arcUrl: explorerTx(tx), block: block.toString(), org, events: checked, log, verified: checked.length > 0 && checked.every((e) => e.verified) };
}
