// The verifier has to fail on a real gap, not only pass on a clean log.
import { describe, expect, it } from "vitest";
import type { Hex } from "viem";
import { canonicalJson } from "../../web/lib/decisionLog";
import { analyze, type ArcEvent, type RevisionCheck } from "../src/analyze";
import { GENESIS, chainHash } from "../src/log";

const ORG = "0x40f9bE667B39229be3E0F251135B7C57896FAfed";

/** A clean three-decision log, built the way apps/web/lib/decisionLog.ts appends. */
function cleanLog() {
  const raws: string[] = [];
  const hashes: Hex[] = [];
  let prev = GENESIS;
  for (let seq = 1; seq <= 3; seq++) {
    const raw = canonicalJson({ v: 1, org: ORG, seq, runId: `r${seq}`, claimId: `0x0${seq}`, prevHash: prev, final: { action: seq === 2 ? "pay" : "escalate" }, claim: { amount: "300000" } });
    raws.push(raw);
    prev = chainHash(prev, raw);
    hashes.push(prev);
  }
  const revisions: RevisionCheck[] = raws.map((raw, i) => ({ revisionId: i, raw, seq: null, hash: null, linked: false, blobObjectId: `0xb${i}`, blobId: null, author: "0xagent", record: null }));
  const ev = (name: ArcEvent["name"], hash: Hex, anchorSeq: number | null = null): ArcEvent => ({
    name, org: ORG, tx: `0x${name.length}${hash.slice(2, 10)}` as Hex, block: "1", url: "", claimId: null, amount: name === "Settled" ? "300000" : null, payout: null, hash, anchorSeq,
  });
  // Two agent runs: anchor #1 after decision 1, anchor #2 after decisions 2 and 3 (anchor numbers are not decision seqs).
  const events = [ev("Anchored", hashes[0]!, 1), ev("Settled", hashes[1]!), ev("Anchored", hashes[2]!, 2)];
  return { revisions, hashes, events, ev, anchor: { seq: 2, head: hashes[2]! } };
}

describe("analyze", () => {
  it("verifies a clean log: chain intact, anchor on Walrus, the payment matched", () => {
    const { revisions, events, anchor } = cleanLog();
    const a = analyze(ORG, revisions, events, anchor);
    expect(a.problems).toEqual([]);
    expect(a.verified).toBe(true);
    expect(a.paymentsVerified).toBe(1);
    expect(a.anchor?.onWalrus).toBe(true);
    expect(a.anchor?.decision).toBe(3);
  });

  it("fails when one byte of a stored record changes", () => {
    const { revisions, events, anchor } = cleanLog();
    revisions[1] = { ...revisions[1]!, raw: revisions[1]!.raw!.replace("300000", "900000") };
    const a = analyze(ORG, revisions, events, anchor);
    expect(a.verified).toBe(false);
    expect(a.intact).toBe(false);
    expect(a.orphans.map((e) => e.name)).toContain("Settled"); // the payment's hash no longer matches anything
  });

  it("fails when two records are swapped", () => {
    const { revisions, events, anchor } = cleanLog();
    const swapped = [revisions[1]!, revisions[0]!, revisions[2]!].map((r, i) => ({ ...r, revisionId: i }));
    const a = analyze(ORG, swapped, events, anchor);
    expect(a.verified).toBe(false);
    expect(a.intact).toBe(false);
  });

  it("fails when the tail is missing, even though what is left links up", () => {
    const { revisions, events, anchor } = cleanLog();
    const a = analyze(ORG, revisions.slice(0, 2), events, anchor);
    expect(a.intact).toBe(true);
    expect(a.anchor?.onWalrus).toBe(false);
    expect(a.verified).toBe(false);
  });

  it("fails on a payment whose hash is on no record (an orphan)", () => {
    const { revisions, events, anchor, ev } = cleanLog();
    const orphan = ev("Settled", `0x${"ab".repeat(32)}`);
    const a = analyze(ORG, revisions, [...events, orphan], anchor);
    expect(a.orphans).toHaveLength(1);
    expect(a.payments).toBe(2);
    expect(a.paymentsVerified).toBe(1);
    expect(a.verified).toBe(false);
  });

  it("fails when a record from another business is slipped in", () => {
    const { revisions, events, anchor } = cleanLog();
    const a = analyze("0x0000000000000000000000000000000000000001", revisions, events, anchor);
    expect(a.verified).toBe(false);
  });
});
