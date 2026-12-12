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
import { createPublicClient, fallback, http, parseEventLogs, type Address, type Hex, type Log } from "viem";
import { mandateAbi } from "@sendsure/chain";
import type { Entry } from "@arcadiasystems/morse-sdk";
import { MORSE, links, onNetworkChange } from "./config";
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

// Arc reads go through the network's RPC list (see config: the public RPC first, then the provider RPCs).
const arcClient = (url?: string) =>
  createPublicClient({ chain: MORSE.arc.chain, transport: url ? http(url) : fallback(MORSE.arc.rpcs.map((u) => http(u, { retryCount: 1 }))) });
const explorerTx = (hash: string) => links.arcTx(hash);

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
 * The Walrus Blob objects behind a business's revisions, 50 per Sui call: each one's content id (from its BCS
 * bytes) and the digest of its last transaction.
 */
async function blobMeta(client: ReturnType<typeof morseClients>["client"], objectIds: string[]) {
  const out = new Map<string, { blobId: string | null; writtenTx: string | null }>();
  const chunks: string[][] = [];
  for (let i = 0; i < objectIds.length; i += 50) chunks.push(objectIds.slice(i, i + 50));
  await Promise.all(
    chunks.map(async (chunk) => {
      const res = await retry(() => client.core.getObjects({ objectIds: chunk, include: { content: true, previousTransaction: true } }));
      for (const o of res.objects) {
        if (o instanceof Error) continue;
        const b = o.content as Uint8Array | undefined;
        out.set(o.objectId, { blobId: b && b.length >= 68 ? blobIdOf(b) : null, writtenTx: o.previousTransaction ?? null });
      }
    }),
  );
  return out;
}

/**
 * A blob's bytes from the public aggregators: the fast ones first, starting at a different one each time to
 * spread the load, and the slow last one (see config) only if all of those fail. 6 s each.
 */
async function fetchBlob(blobId: string, start: number): Promise<Uint8Array> {
  let last: unknown = new Error("no aggregator");
  const fast = MORSE.aggregatorUrls.slice(0, -1);
  const order = [...fast.map((_, k) => fast[(start + k) % fast.length]!), MORSE.aggregatorUrls[MORSE.aggregatorUrls.length - 1]!];
  for (const host of order) {
    try {
      const r = await fetch(`${host}/v1/blobs/${blobId}`, { signal: AbortSignal.timeout(6000) });
      if (r.ok) return new Uint8Array(await r.arrayBuffer());
      last = new Error(`${new URL(host).host} answered ${r.status}`);
    } catch (err) {
      last = err;
    }
  }
  throw last;
}

/**
 * When revisions were registered on Morse: the checkpoint time of each Blob object's last transaction. A later
 * change to the object (say, extending storage) only moves that time later, so "written before the payment" can
 * never pass wrongly. One Sui read each, so it is asked only for the revisions that have a payment.
 */
async function stampRevisions(client: ReturnType<typeof morseClients>["client"], revisions: RevisionCheck[]) {
  const all = mapLimit(revisions, 6, async (r) => {
    if (!r.writtenTx || r.writtenAtMs != null) return;
    const t = await retry(() => client.core.getTransaction({ digest: r.writtenTx! }), 2).catch(() => null);
    const tx = t && "Transaction" in t ? (t as { Transaction: { timestampMs: number | null } }).Transaction : null;
    r.writtenAtMs = tx?.timestampMs ?? null;
  });
  // The timing line is extra detail, never part of the verdict: don't let a rate-limited fullnode hold the check up.
  await Promise.race([all, new Promise((r) => setTimeout(r, 8000))]);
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

let entriesCache: { at: number; entries: Promise<Entry[]> } | null = null;
onNetworkChange(() => (entriesCache = null)); // one network's entries must never answer for the other
/**
 * Every entry of the decisions collection (one Sui table scan). `maxAgeMs` lets the page reuse the scan it made
 * for its list of businesses; everything else reads fresh.
 */
function allEntries(c: ReturnType<typeof morseClients>, maxAgeMs = 0): Promise<Entry[]> {
  if (entriesCache && Date.now() - entriesCache.at <= maxAgeMs) return entriesCache.entries;
  const entries = (async () => {
    const out: Entry[] = [];
    for await (const e of c.reader.scanEntries(MORSE.publicationId, MORSE.collection)) out.push(e);
    return out;
  })();
  entries.catch(() => (entriesCache = null));
  entriesCache = { at: Date.now(), entries };
  return entries;
}

/** Every business that has published to Morse: entry id, name (its Mandate address) and revision count. */
export async function listBusinesses(c = morseClients()) {
  return (await allEntries(c)).map((e) => ({ entryId: e.id, org: e.name, decisions: e.revisions.length }));
}

export async function loadOrgLog(org: string, c = morseClients(), onProgress?: Progress, entriesMaxAgeMs = 0): Promise<OrgLog> {
  onProgress?.("sui", `Looking up ${org} in Morse publication "${MORSE.slug}" on Sui`);
  const entry = (await allEntries(c, entriesMaxAgeMs)).find((e) => e.name.toLowerCase() === org.toLowerCase()) ?? null;
  if (!entry) {
    onProgress?.("sui", "This business has no entry on Morse");
    return { org, entryId: null, revisions: [], intact: false };
  }
  onProgress?.("sui", `Entry #${entry.id}: ${entry.revisions.length} revisions`);
  const objectIds = entry.revisions.flatMap((r) => (r.blobRef.kind === "blob" ? [String(r.blobRef.blobObjectId)] : []));
  const meta = await blobMeta(c.client, objectIds).catch(() => new Map<string, { blobId: string | null; writtenTx: string | null }>());
  let done = 0;
  const raw = await mapLimit([...entry.revisions], 12, async (rev): Promise<RevisionCheck> => {
    const objectId = rev.blobRef.kind === "blob" ? String(rev.blobRef.blobObjectId) : null;
    const m = objectId ? meta.get(objectId) : undefined;
    const base = { revisionId: rev.id, blobObjectId: objectId ?? `quilt:${String((rev.blobRef as { patchId?: unknown }).patchId)}`, author: rev.author, linked: false, seq: null, hash: null, record: null, blobId: m?.blobId ?? null, writtenTx: m?.writtenTx ?? null, writtenAtMs: null };
    try {
      // By blob id straight from an aggregator when the batch read gave one; otherwise through the SDK (one Sui read).
      const bytes = m?.blobId ? await retry(() => fetchBlob(m.blobId!, rev.id)) : await retry(() => c.blobs.readBlobRef(rev.blobRef));
      onProgress?.("walrus", `Downloaded ${++done} of ${entry.revisions.length} records`);
      return { ...base, raw: new TextDecoder().decode(bytes) };
    } catch (err) {
      onProgress?.("walrus", `Downloaded ${++done} of ${entry.revisions.length} records`);
      return { ...base, raw: null, error: `could not be downloaded: ${String(err).slice(0, 160)}` };
    }
  });
  const linked = linkRevisions(org, raw);
  onProgress?.("walrus", `Hashed ${raw.length} records: chain ${linked.intact ? "links back to genesis" : "is broken"}`);
  return { org, entryId: entry.id, ...linked };
}

/** Every Mandate event of a business, from Arc's explorer (all logs of the address, newest first, paged). */
async function explorerEvents(org: string): Promise<ArcEvent[]> {
  const logs: Log[] = [];
  const times = new Map<string, number>();
  const done = () =>
    toArcEvents(logs).map((e) => {
      const t = times.get(e.block);
      return t ? { ...e, timeMs: t } : e;
    });
  let params = "";
  for (let page = 0; page < 60; page++) {
    const r = await fetch(`${MORSE.arc.explorer}/api/v2/addresses/${org}/logs${params}`, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(`explorer ${r.status}`);
    const d = (await r.json()) as {
      items: { topics: (string | null)[]; data: string; block_number: number; transaction_hash: string; index: number; block_hash: string; block_timestamp?: string }[];
      next_page_params: Record<string, string | number> | null;
    };
    for (const it of d.items) {
      const t = it.block_timestamp ? Date.parse(it.block_timestamp) : NaN;
      if (Number.isFinite(t)) times.set(String(it.block_number), t);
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
    if (!d.next_page_params) return done();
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
    const floor = latest > 30_000n ? latest - 30_000n : 0n; // about 3.5 hours of Arc blocks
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
  const chunks: [bigint, bigint][] = [];
  for (const [from, to] of windows) for (let a = from; a <= to; a += 9_999n) chunks.push([a, a + 9_998n > to ? to : a + 9_998n]);
  const got = await mapLimit(chunks, 4, ([a, b]) => arc.getLogs({ address: org as Address, fromBlock: a, toBlock: b }).then(toArcEvents));
  return got.flat();
}

/** Everything Arc has for a business: its Mandate events and the log head last anchored on it. */
export async function readArcEvidence(org: string, revisions: RevisionCheck[] | Promise<RevisionCheck[]>, opts: { arcRpcUrl?: string; onProgress?: Progress } = {}) {
  const arc = arcClient(opts.arcRpcUrl);
  let fromExplorer: ArcEvent[] | null = null;
  try {
    fromExplorer = await explorerEvents(org);
  } catch {
    fromExplorer = null;
  }
  const lastIndexed = fromExplorer?.length ? fromExplorer.reduce((m, e) => (BigInt(e.block) > m ? BigInt(e.block) : m), 0n) : null;
  // The decisions' own blocks are needed only when the explorer is down.
  const fromRpc = await blockEvents(org, fromExplorer ? [] : await revisions, arc, lastIndexed, fromExplorer !== null);
  const seen = new Set<string>();
  const events = [...(fromExplorer ?? []), ...fromRpc].filter((e) => {
    const k = `${e.tx.toLowerCase()}:${e.name}:${e.hash.toLowerCase()}`;
    return seen.has(k) ? false : (seen.add(k), true);
  });
  const eventsFrom: OrgCheck["eventsFrom"] = fromExplorer ? "explorer+rpc" : "rpc";
  // Block times for payments, to tell a decision written before the money moved from a backfilled one.
  // (The explorer gives them; only events read from the RPC need a block lookup.)
  await mapLimit(events.filter((x) => x.name === "Settled" && x.timeMs == null), 4, async (e) => {
    e.timeMs = await arc.getBlock({ blockNumber: BigInt(e.block) }).then((b) => Number(b.timestamp) * 1000).catch(() => null);
  });
  const [seq, head] = await Promise.all([
    arc.readContract({ address: org as Address, abi: mandateAbi, functionName: "anchorSeq" }).catch(() => 0n),
    arc.readContract({ address: org as Address, abi: mandateAbi, functionName: "anchorHead" }).catch(() => null),
  ]);
  const onchainAnchor = head ? { seq: Number(seq), head } : null;
  return { events, eventsFrom, onchainAnchor };
}

/** A whole business: its chain on Walrus against everything Arc has for it. The two are read side by side. */
export async function verifyOrg(org: string, opts: { arcRpcUrl?: string; onProgress?: Progress; entriesMaxAgeMs?: number } = {}): Promise<OrgCheck> {
  const c = morseClients();
  const logP = loadOrgLog(org, c, opts.onProgress, opts.entriesMaxAgeMs);
  const [log, { events, eventsFrom, onchainAnchor }] = await Promise.all([logP, readArcEvidence(org, logP.then((l) => l.revisions), opts)]);
  opts.onProgress?.("arc-events", `Matching ${events.length} Arc event(s) against ${log.revisions.length} record(s)`);
  let a = analyze(org, log.revisions, events, onchainAnchor);
  // When was each paid decision registered on Morse? Before the payment's Arc block, or backfilled after?
  const paid = log.revisions.filter((r) => (a.arc[r.revisionId] ?? []).some((e) => e.name === "Settled"));
  if (paid.length) {
    await stampRevisions(c.client, paid);
    a = analyze(org, log.revisions, events, onchainAnchor);
  }
  opts.onProgress?.("arc-events", `${a.paymentsVerified} of ${a.payments} payment(s) carry the hash of a decision on Walrus${a.anchor ? `; anchor #${a.anchor.number} ${a.anchor.onWalrus ? `= decision ${a.anchor.decision}` : "is not on Walrus"}` : ""}`);
  return { org, entryId: log.entryId, eventsFrom, events, onchainAnchor, ...a };
}

/** One Arc transaction's Mandate events. Falls back to the explorer for its block when the RPC has pruned it. */
async function arcTxEvents(tx: Hex, arcRpcUrl?: string) {
  const arc = arcClient(arcRpcUrl);
  // Some provider RPCs have pruned old receipts and answer "not found", which the fallback transport takes as an
  // answer. So an old transaction is asked of each RPC in turn before giving up on the RPCs.
  let receipt = await arc.getTransactionReceipt({ hash: tx }).catch(() => null);
  for (const url of arcRpcUrl || receipt ? [] : MORSE.arc.rpcs) {
    receipt = await arcClient(url).getTransactionReceipt({ hash: tx }).catch(() => null);
    if (receipt) break;
  }
  if (receipt) return { block: receipt.blockNumber, events: toArcEvents(receipt.logs) };
  const r = await fetch(`${MORSE.arc.explorer}/api/v2/transactions/${tx}`);
  if (!r.ok) throw new Error(`Arc has no transaction ${tx}`);
  const t = (await r.json()) as { block_number?: number; block?: number; to?: { hash?: string } | string };
  const block = BigInt(t.block_number ?? t.block ?? 0);
  const to = (typeof t.to === "string" ? t.to : t.to?.hash) as Address | undefined;
  if (!block || !to) throw new Error(`Arc's explorer does not know transaction ${tx}`);
  const logs = await arc.getLogs({ address: to, fromBlock: block, toBlock: block });
  return { block, events: toArcEvents(logs.filter((l) => l.transactionHash?.toLowerCase() === tx.toLowerCase())) };
}

export async function verifyArcTx(tx: Hex, opts: { arcRpcUrl?: string; onProgress?: Progress; entriesMaxAgeMs?: number } = {}): Promise<TxCheck> {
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
