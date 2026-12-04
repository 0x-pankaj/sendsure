// Checks SendSure's payments against the decision records on Walrus, with no SendSure server or database:
//
//   1. Sui: find the business's entry in the Morse publication "sendsure", collection "decisions".
//   2. Walrus: download every revision (the record bytes).
//   3. Arc: every Mandate event of the business (from Arc's explorer, or block by block from the RPC), and the
//      log head the agent last anchored on the Mandate.
//   4. analyze.ts decides: the chain links back to genesis, Walrus holds everything Arc anchored, and every
//      payment carries the hash of a decision on Walrus.
//
// Runs the same in Node, a Worker and a browser: it only talks to Arc's public RPC and explorer, a Sui fullnode
// (gRPC) and a Walrus aggregator.
import { createPublicClient, http, parseEventLogs, type Address, type Hex, type Log } from "viem";
import { arcTestnet, explorerTx, mandateAbi } from "@sendsure/chain";
import type { Entry } from "@arcadiasystems/morse-sdk";
import { MORSE } from "./config";
import { analyze, linkRevisions, type Analysis, type ArcEvent, type EventName, type RevisionCheck } from "./analyze";
import { morseClients } from "./publish";

export const EVENTS = ["Settled", "Escalated", "Refused", "AlreadySettled", "Anchored"] as const;
export type { ArcEvent, EventName, RevisionCheck, Analysis };
export type Progress = (step: "arc-tx" | "sui" | "walrus" | "arc-events", detail: string) => void;

export interface OrgLog {
  org: string;
  entryId: number | null;
  revisions: RevisionCheck[];
  intact: boolean;
}

export interface OrgCheck extends Analysis {
  org: string;
  entryId: number | null;
  /** Where the Arc events came from: Arc's explorer (every log of the Mandate) plus the RPC for recent blocks,
   *  or the RPC alone when the explorer is down. */
  eventsFrom: "explorer+rpc" | "rpc";
  /** What analyze() was given, so a page can re-run it (the verifier's "change one byte" demo). */
  events: ArcEvent[];
  onchainAnchor: { seq: number; head: Hex } | null;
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
const EXPLORER = arcTestnet.blockExplorers.default.url;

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

/**
 * A Walrus Blob object's content id (from its BCS bytes) and when it was registered on Morse: the checkpoint time
 * of the object's last transaction. A later change to the object (say, extending storage) only moves that time
 * later, so "written before the payment" can never pass wrongly.
 */
async function blobInfo(client: ReturnType<typeof morseClients>["client"], objectId: string) {
  const o = await client.core.getObject({ objectId, include: { content: true, previousTransaction: true } });
  const b = o.object.content as Uint8Array | undefined;
  const prev = o.object.previousTransaction ?? null;
  const t = prev ? await client.core.getTransaction({ digest: prev }).catch(() => null) : null;
  const tx = t && "Transaction" in t ? (t as { Transaction: { timestampMs: number | null } }).Transaction : null;
  return { blobId: b && b.length >= 68 ? blobIdOf(b) : null, writtenTx: prev, writtenAtMs: tx?.timestampMs ?? null };
}

function blobIdOf(b: Uint8Array) {
  // struct Blob { id: UID(32), registered_epoch: u32, blob_id: u256, ... }. A Walrus blob id is the u256's
  // little-endian bytes in URL-safe base64 without padding, which is how BCS already lays them out.
  let s = "";
  for (const x of b.subarray(36, 68)) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Public endpoints rate-limit a burst of reads (Sui's fullnode answers "Too Many Requests"): retry those. */
async function retry<T>(fn: () => Promise<T>, attempts = 5): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= attempts - 1 || !/too many|429|rate|fetch failed|timeout|network|503|502|ECONNRESET/i.test(String(err))) throw err;
      await new Promise((r) => setTimeout(r, 800 * 2 ** i + Math.random() * 400));
    }
  }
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
  const raw = await mapLimit([...entry.revisions], 4, async (rev): Promise<RevisionCheck> => {
    const blobObjectId = rev.blobRef.kind === "blob" ? String(rev.blobRef.blobObjectId) : `quilt:${String(rev.blobRef.patchId)}`;
    const base = { revisionId: rev.id, blobObjectId, author: rev.author, linked: false, seq: null, hash: null, record: null };
    const objectId = rev.blobRef.kind === "blob" ? String(rev.blobRef.blobObjectId) : null;
    try {
      const [bytes, info] = await Promise.all([
        retry(() => c.blobs.readBlobRef(rev.blobRef)),
        objectId ? retry(() => blobInfo(c.client, objectId)).catch(() => null) : null,
      ]);
      onProgress?.("walrus", `Downloaded ${++done} of ${entry.revisions.length} records`);
      return { ...base, blobId: info?.blobId ?? null, writtenTx: info?.writtenTx ?? null, writtenAtMs: info?.writtenAtMs ?? null, raw: new TextDecoder().decode(bytes) };
    } catch (err) {
      onProgress?.("walrus", `Downloaded ${++done} of ${entry.revisions.length} records`);
      return { ...base, blobId: null, raw: null, error: `could not be downloaded: ${String(err).slice(0, 160)}` };
    }
  });
  const linked = linkRevisions(org, raw);
  onProgress?.("walrus", `Hashed ${raw.length} records: chain ${linked.intact ? "links back to genesis" : "is broken"}`);
  return { org, entryId: entry.id, ...linked };
}

/** Every Mandate event of a business, from Arc's explorer (all logs of the address, newest first, paged). */
async function explorerEvents(org: string): Promise<ArcEvent[]> {
  const logs: Log[] = [];
  let params = "";
  for (let page = 0; page < 60; page++) {
    const r = await fetch(`${EXPLORER}/api/v2/addresses/${org}/logs${params}`);
    if (!r.ok) throw new Error(`explorer ${r.status}`);
    const d = (await r.json()) as {
      items: { topics: (string | null)[]; data: string; block_number: number; transaction_hash: string; index: number; block_hash: string }[];
      next_page_params: Record<string, string | number> | null;
    };
    for (const it of d.items) {
      logs.push({
        address: org as Address,
        topics: it.topics.filter((t): t is string => !!t) as [Hex, ...Hex[]],
        data: it.data as Hex,
        blockNumber: BigInt(it.block_number),
        blockHash: it.block_hash as Hex,
        transactionHash: it.transaction_hash as Hex,
        logIndex: it.index,
        transactionIndex: 0,
        removed: false,
      });
    }
    if (!d.next_page_params) return toArcEvents(logs);
    params = `?${new URLSearchParams(Object.entries(d.next_page_params).map(([k, v]) => [k, String(v)])).toString()}`;
  }
  throw new Error("explorer: too many pages");
}

/**
 * From the RPC: the blocks right after each decision's block (records name the block they were decided at), and
 * the newest blocks up to the chain head, which Arc's explorer may not have indexed yet.
 */
async function blockEvents(org: string, revisions: RevisionCheck[], arc: ReturnType<typeof arcClient>, tailFrom: bigint | null, tailOnly: boolean, span = 3000n): Promise<ArcEvent[]> {
  const latest = await arc.getBlockNumber();
  const tail = (() => {
    const floor = latest > 50_000n ? latest - 50_000n : 0n;
    const from = tailFrom !== null && tailFrom > floor ? tailFrom : floor;
    return [from, latest] as [bigint, bigint];
  })();
  // When the explorer answered, only the newest blocks (which it may not have indexed yet) are read here.
  const blocks = (tailOnly ? [] : revisions)
    .map((r) => (r.record?.check as { block?: string } | undefined)?.block)
    .filter((b): b is string => !!b)
    .map(BigInt)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const ranges: [bigint, bigint][] = [...blocks.map((b): [bigint, bigint] => [b, b + span > latest ? latest : b + span]), tail].sort((a, b) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
  );
  const windows: [bigint, bigint][] = [];
  for (const [from, end] of ranges) {
    const last = windows[windows.length - 1];
    if (last && from <= last[1]) last[1] = end > last[1] ? end : last[1];
    else windows.push([from, end]);
  }
  const out: ArcEvent[] = [];
  for (const [from, to] of windows) {
    for (let a = from; a <= to; a += 9_999n) {
      const b = a + 9_998n > to ? to : a + 9_998n;
      out.push(...toArcEvents(await arc.getLogs({ address: org as Address, fromBlock: a, toBlock: b })));
    }
  }
  return out;
}

/** Everything Arc has for a business: its Mandate events and the log head last anchored on it. */
export async function readArcEvidence(org: string, revisions: RevisionCheck[], opts: { arcRpcUrl?: string; onProgress?: Progress } = {}) {
  const arc = arcClient(opts.arcRpcUrl);
  opts.onProgress?.("arc-events", "Reading every SendSure event of this business on Arc");
  let fromExplorer: ArcEvent[] | null = null;
  try {
    fromExplorer = await explorerEvents(org);
  } catch {
    fromExplorer = null;
  }
  const lastIndexed = fromExplorer?.length ? fromExplorer.reduce((m, e) => (BigInt(e.block) > m ? BigInt(e.block) : m), 0n) : null;
  const fromRpc = await blockEvents(org, revisions, arc, lastIndexed, fromExplorer !== null);
  const seen = new Set<string>();
  const events = [...(fromExplorer ?? []), ...fromRpc].filter((e) => {
    const k = `${e.tx.toLowerCase()}:${e.name}:${e.hash.toLowerCase()}`;
    return seen.has(k) ? false : (seen.add(k), true);
  });
  const eventsFrom: OrgCheck["eventsFrom"] = fromExplorer ? "explorer+rpc" : "rpc";
  // Block times for payments, to tell a decision written before the money moved from a backfilled one.
  const times = new Map<string, number | null>();
  for (const e of events.filter((x) => x.name === "Settled")) {
    if (!times.has(e.block)) times.set(e.block, await arc.getBlock({ blockNumber: BigInt(e.block) }).then((b) => Number(b.timestamp) * 1000).catch(() => null));
    e.timeMs = times.get(e.block) ?? null;
  }
  const [seq, head] = await Promise.all([
    arc.readContract({ address: org as Address, abi: mandateAbi, functionName: "anchorSeq" }).catch(() => 0n),
    arc.readContract({ address: org as Address, abi: mandateAbi, functionName: "anchorHead" }).catch(() => null),
  ]);
  const onchainAnchor = head ? { seq: Number(seq), head } : null;
  return { events, eventsFrom, onchainAnchor };
}

/** A whole business: its chain on Walrus against everything Arc has for it. */
export async function verifyOrg(org: string, opts: { arcRpcUrl?: string; onProgress?: Progress } = {}): Promise<OrgCheck> {
  const log = await loadOrgLog(org, morseClients(), opts.onProgress);
  const { events, eventsFrom, onchainAnchor } = await readArcEvidence(org, log.revisions, opts);
  const a = analyze(org, log.revisions, events, onchainAnchor);
  opts.onProgress?.("arc-events", `${a.paymentsVerified} of ${a.payments} payment(s) carry the hash of a decision on Walrus${a.anchor ? `; anchor #${a.anchor.number} ${a.anchor.onWalrus ? `= decision ${a.anchor.decision}` : "is not on Walrus"}` : ""}`);
  return { org, entryId: log.entryId, eventsFrom, events, onchainAnchor, ...a };
}

/** One Arc transaction's Mandate events. Falls back to the explorer for its block when the RPC has pruned it. */
async function arcTxEvents(tx: Hex, arcRpcUrl?: string) {
  const arc = arcClient(arcRpcUrl);
  const receipt = await arc.getTransactionReceipt({ hash: tx }).catch(() => null);
  if (receipt) return { block: receipt.blockNumber, events: toArcEvents(receipt.logs) };
  const r = await fetch(`${EXPLORER}/api/v2/transactions/${tx}`);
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
    const match = log?.revisions.find((r) => (log.arc[r.revisionId] ?? []).some((x) => x.tx.toLowerCase() === e.tx.toLowerCase() && x.name === e.name)) ?? null;
    return { ...e, match, verified: !!match };
  });
  return { tx, arcUrl: explorerTx(tx), block: block.toString(), org, events: checked, log, verified: checked.length > 0 && checked.every((e) => e.verified) };
}
