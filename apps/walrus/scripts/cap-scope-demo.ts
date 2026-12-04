// What can one PublisherCap do to another writer's entry? Two throwaway keys, A and B, each with a cap of the
// public publication, in the cap-demo collection (never "decisions"):
//   A adds an entry; B tries to append a revision to it, then to delete it. Both caps are revoked at the end.
//   OWNER_SUI_KEY_FILE=~/.config/sendsure-walrus/testnet-sui.key tsx scripts/cap-scope-demo.ts
import { readFileSync, writeFileSync } from "node:fs";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { Transaction, coinWithBalance } from "@mysten/sui/transactions";
import {
  ContractAbortError,
  HttpPublisherWriteAdapter,
  KeypairAdapter,
  addEntry,
  deleteEntry,
  issuePublisherCap,
  publishDirect,
  revokePublisherCap,
  toOwnerCapId,
  toSuiAddress,
  type PublisherCapId,
} from "@arcadiasystems/morse-sdk";
import { MORSE, links, morse, morseClients } from "../src";

const OWNER_CAP = toOwnerCapId("0xf4d4ce627afe20302b2a046fcfc6b073ee39d4fdc031e3cb331660e456ddc3d3");
const COLLECTION = "cap-demo";
const { client, reader } = morseClients();
const ownerKey = readFileSync(process.env.OWNER_SUI_KEY_FILE!, "utf8").trim();
const owner = Ed25519Keypair.fromSecretKey(ownerKey);
const ownerAdapter = KeypairAdapter.fromSecretKey(ownerKey, client);
const out: Record<string, unknown> = {};
const say = (k: string, v: unknown) => {
  out[k] = v;
  console.log(k.padEnd(18), typeof v === "string" ? v : JSON.stringify(v));
};
const outcome = async (fn: () => Promise<{ digest: string }>) => {
  try {
    return `ALLOWED (${links.suiTx((await fn()).digest)})`;
  } catch (err) {
    return err instanceof ContractAbortError ? `refused: ${err.module}::${err.reason}` : `failed: ${String(err).slice(0, 160)}`;
  }
};

const keys = [new Ed25519Keypair(), new Ed25519Keypair()];
const addr = keys.map((k) => toSuiAddress(k.getPublicKey().toSuiAddress()));
const fund = new Transaction();
fund.setSender(owner.getPublicKey().toSuiAddress());
fund.transferObjects([coinWithBalance({ balance: 60_000_000n })], addr[0]!);
fund.transferObjects([coinWithBalance({ balance: 60_000_000n })], addr[1]!);
await client.signAndExecuteTransaction({ transaction: fund, signer: owner });
await new Promise((r) => setTimeout(r, 2500));
const caps: PublisherCapId[] = [];
for (const a of addr) caps.push((await issuePublisherCap(ownerAdapter, morse, { publicationId: MORSE.publicationId, ownerCapId: OWNER_CAP, holder: a })).publisherCapId);
const adapters = keys.map((k) => KeypairAdapter.fromSecretKey(k.getSecretKey(), client));
const upload = (owner: string, text: string) =>
  HttpPublisherWriteAdapter.fromConfig({ publisherUrl: MORSE.publisherUrls[1]!, ownerAddress: toSuiAddress(owner), fetch: (...x) => fetch(...x) }).uploadBlob(new TextEncoder().encode(text), { epochs: 5, deletable: true });

const b1 = await upload(addr[0]!, '{"by":"A"}');
const a = await addEntry(adapters[0]!, morse, { publicationId: MORSE.publicationId, publisherCapId: caps[0]!, collectionName: COLLECTION, name: `A-${addr[0]!.slice(2, 8)}`, blobObjectId: b1.blobObjectId, contentType: "application/json" });
say("A adds entry", { entry: a.entryId, tx: links.suiTx(a.digest) });

const b2 = await upload(addr[1]!, '{"by":"B, on A\'s entry"}');
say("B appends to A's", await outcome(() => publishDirect(adapters[1]!, morse, { publicationId: MORSE.publicationId, publisherCapId: caps[1]!, collectionName: COLLECTION, entryId: a.entryId, blobObjectId: b2.blobObjectId, contentType: "application/json" })));
const e = await reader.getEntry(MORSE.publicationId, COLLECTION, a.entryId).catch(() => null);
say("A's entry now", e ? { revisions: e.revisions.map((r) => ({ id: r.id, author: r.author === addr[0] ? "A" : r.author === addr[1] ? "B" : r.author })) } : "gone");
say("B deletes A's", await outcome(() => deleteEntry(adapters[1]!, morse, { publicationId: MORSE.publicationId, publisherCapId: caps[1]!, collectionName: COLLECTION, entryId: a.entryId } as never)));
const after = await reader.getEntry(MORSE.publicationId, COLLECTION, a.entryId).catch(() => null);
say("A's entry after", after ? `still there, ${after.revisions.length} revision(s)` : "deleted");

for (const c of caps) await revokePublisherCap(ownerAdapter, morse, { publicationId: MORSE.publicationId, ownerCapId: OWNER_CAP, publisherCapId: c });
say("caps", "both revoked");
writeFileSync(new URL("../../../deployments/walrus-cap-scope.json", import.meta.url), `${JSON.stringify({ ranAt: new Date().toISOString(), ...out }, null, 2)}\n`);
