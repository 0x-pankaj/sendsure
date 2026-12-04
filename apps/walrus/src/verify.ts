// Checks an Arc payment against the decision record on Walrus, with no SendSure server or database:
//
//   1. Arc: read the transaction's Mandate events (Settled / Escalated / Refused / AlreadySettled / Anchored).
//      Each carries the business (the Mandate address) and a decision hash.
//   2. Sui: find that business's entry in the Morse publication "sendsure", collection "decisions".
//   3. Walrus: download every revision, recompute each record's hash and the links between them.
//   4. Match: the event's decision hash must be the hash of one revision, and every revision must point at the
//      one before it, back to the genesis hash. An anchor's head must be the hash of revision seq-1.
import { createPublicClient, http, parseEventLogs, type Address, type Hex } from "viem";
import { arcTestnet, explorerTx, mandateAbi } from "@sendsure/chain";
import type { Entry } from "@arcadiasystems/morse-sdk";
import { MORSE, links } from "./config";
import { GENESIS, hashRecord, type DecisionRecord } from "./log";
import { morseClients } from "./publish";

const EVENTS = ["Settled", "Escalated", "Refused", "AlreadySettled", "Anchored"] as const;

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

export interface EventCheck {
  name: (typeof EVENTS)[number];
  org: Address;
  logIndex: number;
  claimId: Hex | null;
  amount: string | null;
  payout: Address | null;
  decisionHash: Hex;
  /** For Anchored: the seq the head covers. */
  anchorSeq: number | null;
  match: RevisionCheck | null;
  verified: boolean;
}

export interface TxCheck {
  tx: Hex;
  arcUrl: string;
  block: string;
  events: EventCheck[];
  orgs: OrgLog[];
  verified: boolean;
  morse: { publicationId: string; collection: string; publicationUrl: string };
}

/** Reads a Walrus Blob object's content id and expiry epoch from its BCS bytes. */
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

export async function loadOrgLog(org: string, c = morseClients()): Promise<OrgLog> {
  let entry: Entry | null = null;
  for await (const e of c.reader.scanEntries(MORSE.publicationId, MORSE.collection)) {
    if (e.name.toLowerCase() === org.toLowerCase()) {
      entry = e;
      break;
    }
  }
  if (!entry) return { org, entryId: null, revisions: [], intact: false };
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
      return { ...base, seq: parsed.seq, hash, blobId, record: parsed, raw };
    } catch (err) {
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

export async function verifyArcTx(tx: Hex, opts: { arcRpcUrl?: string } = {}): Promise<TxCheck> {
  const arc = createPublicClient({ chain: arcTestnet, transport: http(opts.arcRpcUrl ?? arcTestnet.rpcUrls.default.http[0]) });
  const receipt = await arc.getTransactionReceipt({ hash: tx });
  const logs = parseEventLogs({ abi: mandateAbi, logs: receipt.logs, eventName: [...EVENTS] });
  const c = morseClients();
  const orgs = new Map<string, OrgLog>();
  for (const l of logs) {
    const key = l.address.toLowerCase();
    if (!orgs.has(key)) orgs.set(key, await loadOrgLog(l.address, c));
  }
  const events: EventCheck[] = logs.map((l) => {
    const a = l.args as Record<string, unknown>;
    const log = orgs.get(l.address.toLowerCase())!;
    const anchorSeq = l.eventName === "Anchored" ? Number(a.seq) : null;
    const decisionHash = (l.eventName === "Anchored" ? a.head : a.decisionHash) as Hex;
    const match =
      anchorSeq !== null
        ? (log.revisions[anchorSeq - 1] ?? null)
        : (log.revisions.find((r) => r.hash === decisionHash) ?? null);
    const verified = !!match && match.hash === decisionHash && match.linked && log.revisions.slice(0, match.revisionId + 1).every((r) => r.linked);
    return {
      name: l.eventName as EventCheck["name"],
      org: l.address,
      logIndex: l.logIndex,
      claimId: (a.claimId as Hex | undefined) ?? null,
      amount: a.amount === undefined ? null : String(a.amount),
      payout: (a.payout as Address | undefined) ?? null,
      decisionHash,
      anchorSeq,
      match,
      verified,
    };
  });
  return {
    tx,
    arcUrl: explorerTx(tx),
    block: receipt.blockNumber.toString(),
    events,
    orgs: [...orgs.values()],
    verified: events.length > 0 && events.every((e) => e.verified),
    morse: { publicationId: MORSE.publicationId, collection: MORSE.collection, publicationUrl: links.suiObject(MORSE.publicationId) },
  };
}
