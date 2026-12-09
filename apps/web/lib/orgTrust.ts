// Server only. Which orgs SendSure treats as their owner's own (Olympix BugPoCer finding 5.2.3).
//
// MandateFactory.createMandate is open to anyone and takes the owner and the treasury as plain arguments. A
// stranger can therefore create an org that names someone else's wallet. It passes factory.isMandate and
// Mandate.treasury(), but its agents, approvers and caps are the stranger's: if that wallet then set a budget
// for it, the stranger's agent and approver could spend the budget.
//
// So SendSure lists an org for a wallet, and relays a budget for it, only when the transaction that created
// the org went straight to the factory from SendSure's relayer (which first checks the owner's signature over
// the rules) or from the owner's own wallet.
import type { Address, Hex } from "viem";
import { SENDSURE_RELAYER, deployment } from "@sendsure/chain";
import type { Db } from "./db";
import { serverClient } from "./relayer";

/** Stored as the creator of an org whose creating transaction did not go straight to the factory. */
export const INDIRECT = "indirect";

export interface TxEnds {
  from: Address;
  to: Address | null;
}
export type TxLookup = (hash: Hex) => Promise<TxEnds | null>;

const same = (a: string | null | undefined, b: string) => !!a && a.toLowerCase() === b.toLowerCase();

/** What goes in chain_orgs.creator: the sender, or INDIRECT when another contract called the factory. */
export function creatorOf(tx: TxEnds): string {
  return same(tx.to, deployment.mandateFactory) ? tx.from.toLowerCase() : INDIRECT;
}

/** True when `creator` (from chain_orgs) is SendSure's relayer or the org's own owner. */
export function isOwnersOrg(creator: string | null | undefined, owner: string): boolean {
  return same(creator, SENDSURE_RELAYER) || same(creator, owner);
}

export interface OwnedOrg {
  org: Address;
  tier: number;
  block: number;
  tx: Hex;
}

/** The newest orgs this owner asked for (the same rule as isOwnersOrg, in SQL). */
export function ownersOrgs(db: Db, owner: Address, limit = 20): Promise<OwnedOrg[]> {
  return db.all<OwnedOrg>(
    `SELECT org, tier, block, tx FROM chain_orgs
     WHERE lower(owner) = lower(?) AND lower(creator) IN (lower(?), lower(owner))
     ORDER BY block DESC LIMIT ?`,
    owner,
    SENDSURE_RELAYER,
    limit,
  );
}

/** The sender and target of a transaction. Arc's public RPC drops old transactions but keeps their receipts. */
export const chainLookup: TxLookup = async (hash) => {
  const r = await serverClient.getTransactionReceipt({ hash }).catch(() => null);
  return r ? { from: r.from, to: r.to } : null;
};

/**
 * Looks up the creator of orgs that have none yet: one org, one owner's orgs, or the newest `limit` of all.
 * A transaction the node does not return is left for the next call. Returns how many it filled.
 */
export async function fillCreators(
  db: Db,
  opts: { lookup?: TxLookup; limit?: number; org?: Address; owner?: Address } = {},
): Promise<number> {
  const { lookup = chainLookup, limit = 20 } = opts;
  const where = opts.org ? "AND lower(org) = lower(?)" : opts.owner ? "AND lower(owner) = lower(?)" : "";
  const params = opts.org ? [opts.org] : opts.owner ? [opts.owner] : [];
  const rows = await db.all<{ org: Address; tx: Hex }>(
    `SELECT org, tx FROM chain_orgs WHERE creator IS NULL ${where} ORDER BY block DESC LIMIT ?`,
    ...params,
    limit,
  );
  let filled = 0;
  for (const row of rows) {
    const ends = await lookup(row.tx);
    if (!ends) continue;
    await db.run("UPDATE chain_orgs SET creator = ? WHERE org = ? AND creator IS NULL", creatorOf(ends), row.org);
    filled++;
  }
  return filled;
}

/** Records an org the relayer just created, so its owner can use it before the indexer reaches that block. */
export async function recordRelayedOrg(
  db: Db,
  o: { org: Address; owner: Address; treasury: Address; tier: number; block: number; tx: Hex; sender: Address },
): Promise<void> {
  await db.run(
    "INSERT OR IGNORE INTO chain_orgs (org, owner, treasury, tier, block, tx, creator) VALUES (?, ?, ?, ?, ?, ?, ?)",
    o.org,
    o.owner,
    o.treasury,
    o.tier,
    o.block,
    o.tx,
    o.sender.toLowerCase(),
  );
}
