// Proves the owner can cut off a writer with one call, on a throwaway key (never the agent's):
//   1. the owner issues a PublisherCap to a fresh Sui key
//   2. that key writes an entry to the "cap-demo" collection (not "decisions", so no business log is touched)
//   3. the owner revokes the cap
//   4. the same key tries to write again, and Morse refuses (EPublisherCapRevoked)
// This is the switch the owner holds over the agent's cap too: `morse cap revoke <agent cap>`.
//
//   OWNER_SUI_KEY_FILE=~/.config/sendsure-walrus/testnet-sui.key tsx scripts/revoke-demo.ts
// Writes deployments/walrus-revoke-demo.json.
import { readFileSync, writeFileSync } from "node:fs";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { Transaction, coinWithBalance } from "@mysten/sui/transactions";
import {
  ContractAbortError,
  HttpPublisherWriteAdapter,
  KeypairAdapter,
  addEntry,
  createCollection,
  issuePublisherCap,
  publishDirect,
  revokePublisherCap,
  toOwnerCapId,
  toPublisherCapId,
  toSuiAddress,
} from "@arcadiasystems/morse-sdk";
import { MORSE, links, morse, morseClients } from "../src";

const OWNER_CAP = toOwnerCapId("0xf4d4ce627afe20302b2a046fcfc6b073ee39d4fdc031e3cb331660e456ddc3d3");
const OWNER_PUBLISHER_CAP = toPublisherCapId("0x53d0de9b4aaad096ed0313923927e3464f27eb65794df885a2d92596d24dff1f");
const COLLECTION = "cap-demo";

const { client, reader } = morseClients();
const ownerKey = readFileSync(process.env.OWNER_SUI_KEY_FILE!, "utf8").trim();
const owner = Ed25519Keypair.fromSecretKey(ownerKey);
const ownerAdapter = KeypairAdapter.fromSecretKey(ownerKey, client);
const temp = new Ed25519Keypair();
const tempAddress = toSuiAddress(temp.getPublicKey().toSuiAddress());
const tempAdapter = KeypairAdapter.fromSecretKey(temp.getSecretKey(), client);
const out: Record<string, unknown> = { publication: MORSE.publicationId, collection: COLLECTION, writer: tempAddress };
const step = (k: string, v: unknown) => {
  out[k] = v;
  console.log(k.padEnd(14), typeof v === "string" ? v : JSON.stringify(v));
};

// 0. The demo collection, once.
const pub = await reader.getPublication(MORSE.publicationId);
if (!pub.collections.some((c) => c.name === COLLECTION)) {
  const r = await createCollection(ownerAdapter, morse, { publicationId: MORSE.publicationId, publisherCapId: OWNER_PUBLISHER_CAP, name: COLLECTION, storageMode: "blob" as never });
  step("collection", links.suiTx(r.digest));
}

// Gas for the throwaway key.
const fund = new Transaction();
fund.setSender(owner.getPublicKey().toSuiAddress());
fund.transferObjects([coinWithBalance({ balance: 60_000_000n })], tempAddress);
await client.signAndExecuteTransaction({ transaction: fund, signer: owner });
await new Promise((r) => setTimeout(r, 2500));

// 1. Issue.
const issued = await issuePublisherCap(ownerAdapter, morse, { publicationId: MORSE.publicationId, ownerCapId: OWNER_CAP, holder: tempAddress });
step("1 issued", { cap: issued.publisherCapId, tx: links.suiTx(issued.digest) });

const upload = async (text: string) =>
  HttpPublisherWriteAdapter.fromConfig({ publisherUrl: MORSE.publisherUrls[1]!, ownerAddress: tempAddress, fetch: (...a) => fetch(...a) }).uploadBlob(
    new TextEncoder().encode(text),
    { epochs: 5, deletable: true },
  );

// 2. Write while the cap is live.
const b1 = await upload(JSON.stringify({ note: "written while the PublisherCap was live", at: new Date().toISOString() }));
const w1 = await addEntry(tempAdapter, morse, { publicationId: MORSE.publicationId, publisherCapId: issued.publisherCapId, collectionName: COLLECTION, name: `writer-${tempAddress.slice(2, 10)}`, blobObjectId: b1.blobObjectId, contentType: "application/json" });
step("2 wrote", { entry: w1.entryId, tx: links.suiTx(w1.digest) });

// 3. Revoke.
const rv = await revokePublisherCap(ownerAdapter, morse, { publicationId: MORSE.publicationId, ownerCapId: OWNER_CAP, publisherCapId: issued.publisherCapId });
step("3 revoked", links.suiTx(rv.digest));
step("revoked?", await reader.isPublisherCapRevoked(MORSE.publicationId, issued.publisherCapId));

// 4. Write again: refused.
const b2 = await upload(JSON.stringify({ note: "this write must be refused", at: new Date().toISOString() }));
try {
  const w2 = await publishDirect(tempAdapter, morse, { publicationId: MORSE.publicationId, publisherCapId: issued.publisherCapId, collectionName: COLLECTION, entryId: w1.entryId, blobObjectId: b2.blobObjectId, contentType: "application/json" });
  step("4 FAILED", `the revoked cap could still write: ${w2.digest}`);
  process.exitCode = 1;
} catch (err) {
  const reason = err instanceof ContractAbortError ? `${err.module}::${err.reason}` : String(err).slice(0, 200);
  step("4 refused", reason);
  if (!(err instanceof ContractAbortError) || !/Revoked/i.test(String(err.reason))) process.exitCode = 1;
}
writeFileSync(new URL("../../../deployments/walrus-revoke-demo.json", import.meta.url), `${JSON.stringify({ ranAt: new Date().toISOString(), ...out }, null, 2)}\n`);
