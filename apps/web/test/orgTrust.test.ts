import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { Address, Hex } from "viem";
import { SENDSURE_RELAYER, deployment } from "@sendsure/chain";
import { setDb, type Db } from "../lib/db";
import { sqliteDb } from "../lib/dbLocal";
import { assertOwnersOrg } from "../lib/orgRelay";
import { INDIRECT, creatorOf, fillCreators, isOwnersOrg, ownersOrgs, recordRelayedOrg, type TxEnds, type TxLookup } from "../lib/orgTrust";

const FACTORY = deployment.mandateFactory as Address;
const VICTIM = "0x00000000000000000000000000000000000A11cE" as Address;
const STRANGER = "0x0000000000000000000000000000000000000Bad" as Address;
const SOME_CONTRACT = "0x00000000000000000000000000000000000C0de0" as Address;
const org = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;
const tx = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;

const RELAYED: TxEnds = { from: SENDSURE_RELAYER, to: FACTORY }; // made on SendSure, with the owner's signature
const OWN_WALLET: TxEnds = { from: VICTIM, to: FACTORY }; // the owner called the factory from their own wallet
const SPOOFED: TxEnds = { from: STRANGER, to: FACTORY }; // a stranger named the victim as owner
const VIA_CONTRACT: TxEnds = { from: VICTIM, to: SOME_CONTRACT }; // another contract called the factory
/** Who sent each creating transaction, and to what. tx(5) is one the node does not return. */
const sent: Record<Hex, TxEnds> = { [tx(1)]: RELAYED, [tx(2)]: OWN_WALLET, [tx(3)]: SPOOFED, [tx(4)]: VIA_CONTRACT };
const lookup: TxLookup = async (hash) => sent[hash] ?? null;
const neverAsked: TxLookup = async () => {
  throw new Error("the chain was asked, but the answer should already be stored");
};
const noCatchUp = async () => undefined;

let db: Db;
const addOrg = (n: number, block: number) =>
  db.run("INSERT INTO chain_orgs (org, owner, treasury, tier, block, tx) VALUES (?, ?, ?, 1, ?, ?)", org(n), VICTIM, VICTIM, block, tx(n));

beforeEach(async () => {
  db = await sqliteDb(":memory:", path.join(import.meta.dirname, "../migrations"));
  setDb(db);
  for (const n of [1, 2, 3, 4, 5]) await addOrg(n, 10 + n);
});

describe("whose org is it (Olympix finding 5.2.3)", () => {
  it("counts only the relayer's and the owner's own transactions sent straight to the factory", () => {
    expect(creatorOf(RELAYED)).toBe(SENDSURE_RELAYER.toLowerCase());
    expect(creatorOf(SPOOFED)).toBe(STRANGER.toLowerCase());
    expect(creatorOf(VIA_CONTRACT)).toBe(INDIRECT);
    expect(creatorOf({ from: VICTIM, to: null })).toBe(INDIRECT);

    expect(isOwnersOrg(SENDSURE_RELAYER.toLowerCase(), VICTIM)).toBe(true);
    expect(isOwnersOrg(VICTIM.toLowerCase(), VICTIM)).toBe(true); // case does not matter
    expect(isOwnersOrg(STRANGER.toLowerCase(), VICTIM)).toBe(false);
    expect(isOwnersOrg(INDIRECT, VICTIM)).toBe(false);
    expect(isOwnersOrg(null, VICTIM)).toBe(false);
  });

  it("lists an owner's own orgs and leaves out one a stranger made in their name", async () => {
    expect(await ownersOrgs(db, VICTIM)).toEqual([]); // nothing is listed before its creator is known
    expect(await fillCreators(db, { lookup })).toBe(4);
    expect((await ownersOrgs(db, VICTIM)).map((o) => o.org)).toEqual([org(2), org(1)]);
  });

  it("asks again later for a transaction the node did not return", async () => {
    await fillCreators(db, { lookup });
    expect(await fillCreators(db, { lookup })).toBe(0);
    const later: TxLookup = async (hash) => (hash === tx(5) ? { from: VICTIM, to: FACTORY } : null);
    expect(await fillCreators(db, { lookup: later })).toBe(1);
    expect((await ownersOrgs(db, VICTIM)).map((o) => o.org)).toEqual([org(5), org(2), org(1)]);
  });

  it("keeps the owner's org listed when a stranger floods their name with newer orgs", async () => {
    for (let n = 100; n < 130; n++) await addOrg(n, 1000 + n);
    await fillCreators(db, { lookup: async (hash) => sent[hash] ?? SPOOFED, owner: VICTIM, limit: 100 });
    expect((await ownersOrgs(db, VICTIM)).map((o) => o.org)).toEqual([org(2), org(1)]);
  });
});

describe("the budget relay refuses an org its owner did not ask for", () => {
  it("accepts an org made on SendSure or by the owner's own wallet", async () => {
    await expect(assertOwnersOrg(org(1), VICTIM, lookup, noCatchUp)).resolves.toBeUndefined();
    await expect(assertOwnersOrg(org(2), VICTIM, lookup, noCatchUp)).resolves.toBeUndefined();
  });

  it("refuses an org a stranger created, or one made through another contract", async () => {
    await expect(assertOwnersOrg(org(3), VICTIM, lookup, noCatchUp)).rejects.toMatchObject({ status: 400, code: "NotOwnersOrg" });
    await expect(assertOwnersOrg(org(4), VICTIM, lookup, noCatchUp)).rejects.toMatchObject({ status: 400, code: "NotOwnersOrg" });
  });

  it("refuses a stranger's own org that only names the wallet as its treasury", async () => {
    // The stranger is the owner and sent the creating transaction: a real org, but not the victim's.
    await db.run(
      "INSERT INTO chain_orgs (org, owner, treasury, tier, block, tx) VALUES (?, ?, ?, 1, 70, ?)",
      org(8),
      STRANGER,
      VICTIM,
      tx(3),
    );
    await expect(assertOwnersOrg(org(8), VICTIM, lookup, noCatchUp)).rejects.toMatchObject({ status: 400, code: "NotOwnersOrg" });
    await expect(assertOwnersOrg(org(8), STRANGER, lookup, noCatchUp)).resolves.toBeUndefined(); // it is the stranger's
    expect((await ownersOrgs(db, VICTIM)).map((o) => o.org)).not.toContain(org(8));
  });

  it("refuses for now when it cannot tell, and never guesses", async () => {
    await expect(assertOwnersOrg(org(5), VICTIM, lookup, noCatchUp)).rejects.toMatchObject({ status: 503, code: "OrgNotIndexed" });
    await expect(assertOwnersOrg(org(99), VICTIM, lookup, noCatchUp)).rejects.toMatchObject({ status: 503, code: "OrgNotIndexed" });
  });

  it("catches the index up once for an org it has not seen", async () => {
    const indexerFindsIt = async () => {
      await db.run("INSERT INTO chain_orgs (org, owner, treasury, tier, block, tx) VALUES (?, ?, ?, 1, 50, ?)", org(6), VICTIM, VICTIM, tx(2));
    };
    await expect(assertOwnersOrg(org(6), VICTIM, lookup, indexerFindsIt)).resolves.toBeUndefined();
  });

  it("knows an org the relayer just created without asking the chain", async () => {
    await recordRelayedOrg(db, { org: org(7), owner: VICTIM, treasury: VICTIM, tier: 1, block: 60, tx: tx(7), sender: SENDSURE_RELAYER });
    await expect(assertOwnersOrg(org(7), VICTIM, neverAsked, noCatchUp)).resolves.toBeUndefined();
    // If the indexer had stored the row first, the relayer's record does not overwrite it.
    await recordRelayedOrg(db, { org: org(3), owner: VICTIM, treasury: VICTIM, tier: 1, block: 13, tx: tx(3), sender: SENDSURE_RELAYER });
    await expect(assertOwnersOrg(org(3), VICTIM, lookup, noCatchUp)).rejects.toMatchObject({ code: "NotOwnersOrg" });
  });
});
