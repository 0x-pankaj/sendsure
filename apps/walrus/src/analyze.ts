// The verdict, as a pure function of what was read: the business's revisions from Walrus, every Mandate event
// Arc has for it, and the latest log head anchored on Arc. No I/O, so the tests can feed it tampered logs.
//
// A business verifies only if all of these hold:
//   - every revision decodes, is decision seq = revision+1, names this business, and points at the hash before it
//     (genesis for the first): an edited, reordered or foreign record breaks the chain from there on
//   - every log head the agent anchored on Arc is the hash of a linked revision, the latest one included: a missing
//     tail or a rewritten log can't hide behind a chain that only checks itself. (Anchored's `seq` counts anchors,
//     not decisions, so anchors are matched by head.)
//   - every payment (and every refusal or escalation the agent sent on Arc) carries the hash of a linked revision:
//     a payment with no decision on Walrus is reported, not skipped
import type { Address, Hex } from "viem";
import { GENESIS, hashRecord, type DecisionRecord } from "./log";

export type EventName = "Settled" | "Escalated" | "Refused" | "AlreadySettled" | "Anchored";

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
  /** For Anchored: the anchor's number on the Mandate (1, 2, 3, ...), not a decision seq. */
  anchorSeq: number | null;
  /** Block time, when known (filled in for payments). */
  timeMs?: number | null;
}

export interface RevisionCheck {
  revisionId: number;
  seq: number | null;
  hash: Hex | null;
  linked: boolean;
  blobObjectId: string;
  blobId: string | null;
  author: string;
  record: DecisionRecord | null;
  /** The record bytes as stored on Walrus. Everything else here is derived from them. */
  raw: string | null;
  /** When the revision was registered on Morse (the Sui checkpoint of the Blob object's last transaction). */
  writtenAtMs?: number | null;
  writtenTx?: string | null;
  error?: string;
}

export interface Analysis {
  revisions: RevisionCheck[];
  /** Every revision links to the one before it, back to genesis. */
  intact: boolean;
  /** Arc events matched to each revision by hash (or anchor head). */
  arc: Record<number, ArcEvent[]>;
  /** The latest anchor on Arc, and the decision on Walrus whose hash is its head (null: Walrus lacks it). */
  anchor: { number: number; head: Hex; tx: Hex | null; decision: number | null; onWalrus: boolean } | null;
  /** Payments, refusals and escalations on Arc whose hash matches no revision on Walrus. */
  orphans: ArcEvent[];
  /** Anchors whose head is the hash of no linked revision on Walrus. */
  badAnchors: ArcEvent[];
  payments: number;
  paymentsVerified: number;
  /** Matched payments whose decision was registered on Morse before the payment's Arc block. */
  paymentsReceiptedFirst: number;
  problems: string[];
  verified: boolean;
}

/** Re-derives every revision's hash and link from its raw bytes. */
export function linkRevisions(org: string, revisions: RevisionCheck[]): { revisions: RevisionCheck[]; intact: boolean } {
  let prev: Hex = GENESIS;
  let intact = true;
  const out = revisions.map((r) => {
    let next: RevisionCheck;
    try {
      if (r.raw === null) throw new Error(r.error ?? "unreadable");
      const { parsed, hash } = hashRecord(r.raw);
      const linked = parsed.seq === r.revisionId + 1 && parsed.prevHash === prev && String(parsed.org).toLowerCase() === org.toLowerCase();
      next = { ...r, seq: parsed.seq, hash, record: parsed, linked, error: undefined };
    } catch (err) {
      next = { ...r, seq: null, hash: null, record: null, linked: false, error: r.error ?? String(err).slice(0, 200) };
    }
    if (!next.linked) intact = false;
    prev = next.hash ?? ("0x" as Hex);
    return next;
  });
  return { revisions: out, intact };
}

export function analyze(org: string, input: RevisionCheck[], events: ArcEvent[], onchainAnchor: { seq: number; head: Hex } | null): Analysis {
  const { revisions, intact } = linkRevisions(org, input);
  // A revision only counts if it and everything before it link up.
  const firstBroken = revisions.findIndex((r) => !r.linked);
  const trusted = (i: number) => i >= 0 && i < revisions.length && (firstBroken === -1 || i < firstBroken);
  const byHash = new Map<string, number>();
  revisions.forEach((r, i) => r.hash && trusted(i) && byHash.set(r.hash.toLowerCase(), i));

  const arc: Record<number, ArcEvent[]> = {};
  for (const r of revisions) arc[r.revisionId] = [];
  const orphans: ArcEvent[] = [];
  const badAnchors: ArcEvent[] = [];
  for (const e of events) {
    const i = byHash.get(e.hash.toLowerCase());
    if (e.name === "Anchored") {
      if (i === undefined) badAnchors.push(e);
      else arc[revisions[i]!.revisionId]!.push(e);
      continue;
    }
    if (i === undefined) orphans.push(e);
    else arc[revisions[i]!.revisionId]!.push(e);
  }

  const lastAnchorEvent = events.filter((e) => e.name === "Anchored").sort((a, b) => (b.anchorSeq ?? 0) - (a.anchorSeq ?? 0))[0];
  const anchorSrc =
    onchainAnchor && onchainAnchor.seq > 0
      ? { number: onchainAnchor.seq, head: onchainAnchor.head, tx: lastAnchorEvent?.anchorSeq === onchainAnchor.seq ? lastAnchorEvent.tx : null }
      : lastAnchorEvent
        ? { number: lastAnchorEvent.anchorSeq ?? 0, head: lastAnchorEvent.hash, tx: lastAnchorEvent.tx }
        : null;
  const headAt = anchorSrc ? byHash.get(anchorSrc.head.toLowerCase()) : undefined;
  const anchor = anchorSrc ? { ...anchorSrc, decision: headAt === undefined ? null : headAt + 1, onWalrus: headAt !== undefined } : null;

  const settled = events.filter((e) => e.name === "Settled");
  const paymentsVerified = settled.filter((e) => byHash.has(e.hash.toLowerCase())).length;
  const paymentsReceiptedFirst = settled.filter((e) => {
    const i = byHash.get(e.hash.toLowerCase());
    const w = i === undefined ? null : revisions[i]!.writtenAtMs;
    return w != null && e.timeMs != null && w < e.timeMs;
  }).length;

  const problems: string[] = [];
  if (!intact) {
    const r = revisions[firstBroken]!;
    const unread = revisions.filter((x) => x.raw === null).length;
    problems.push(
      r.raw === null
        ? `Decision ${r.revisionId + 1}${unread > 1 ? ` (and ${unread - 1} more)` : ""} could not be downloaded, so the chain from there on is unchecked. That is a read failure, not proof of tampering: check again.`
        : `Decision ${r.revisionId + 1} on Walrus does not link to the one before it (edited, reordered or from another business), so it and everything after it are untrusted.`,
    );
  }
  if (anchor && !anchor.onWalrus)
    problems.push(`The log head the agent last anchored on Arc (anchor #${anchor.number}) is not the hash of any decision on Walrus: Walrus is missing decisions, or holds different ones.`);
  for (const e of orphans) problems.push(`${e.name === "Settled" ? "A payment" : `A ${e.name} event`} on Arc (tx ${e.tx.slice(0, 10)}…) carries a hash that matches no decision on Walrus.`);
  for (const e of badAnchors)
    if (!anchor || e.hash.toLowerCase() !== anchor.head.toLowerCase())
      problems.push(`Anchor #${e.anchorSeq} on Arc (tx ${e.tx.slice(0, 10)}…) is the hash of no decision on Walrus.`);

  return {
    revisions,
    intact,
    arc,
    anchor,
    orphans,
    badAnchors,
    payments: settled.length,
    paymentsVerified,
    paymentsReceiptedFirst,
    problems,
    verified: revisions.length > 0 && problems.length === 0,
  };
}
