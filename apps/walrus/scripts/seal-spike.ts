// SUPERSEDED by src/sealed.ts (recipient files). Kept as the record of the Dec 4 spike: it proved Seal encryption
// works for our records (and inside a Worker), but it gives the auditor a PublisherCap, which on Morse can also
// append to and delete other writers' entries (scripts/cap-scope-demo.ts). Don't use this design.
//
// Spike: a decision record that only an auditor can read, with Seal through Morse.
//   - a private publication ("sendsure-private"), separate from the public log
//   - the record is Seal-encrypted under the publication's publisher policy: any live PublisherCap holder can
//     decrypt, nobody else can
//   - an auditor's Sui key gets a PublisherCap, decrypts with the stock CLI, and checks the hash against Arc
//   OWNER_SUI_KEY_FILE=... AUDITOR_SUI_KEY_FILE=... tsx scripts/seal-spike.ts <record.json>
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { Transaction, coinWithBalance } from "@mysten/sui/transactions";
import {
  DefaultSealAdapter,
  HttpPublisherWriteAdapter,
  KeypairAdapter,
  addEncryptedEntry,
  buildPublisherSealId,
  createCollection,
  createPublication,
  issuePublisherCap,
  toSuiAddress,
  type OwnerCapId,
  type PublicationId,
  type PublisherCapId,
} from "@arcadiasystems/morse-sdk";
import { MORSE, hashRecord, links, morse, morseClients } from "../src";

const STATE = `${process.env.HOME}/.config/sendsure-walrus/private-publication.json`;
const { client } = morseClients();
const ownerKey = readFileSync(process.env.OWNER_SUI_KEY_FILE!, "utf8").trim();
const owner = Ed25519Keypair.fromSecretKey(ownerKey);
const ownerAdapter = KeypairAdapter.fromSecretKey(ownerKey, client);
const auditorFile = process.env.AUDITOR_SUI_KEY_FILE!;
if (!existsSync(auditorFile)) writeFileSync(auditorFile, `${new Ed25519Keypair().getSecretKey()}\n`, { mode: 0o600 });
const auditor = Ed25519Keypair.fromSecretKey(readFileSync(auditorFile, "utf8").trim());
const auditorAddress = toSuiAddress(auditor.getPublicKey().toSuiAddress());

type State = { publicationId: PublicationId; ownerCapId: OwnerCapId; publisherCapId: PublisherCapId; auditorCapId?: PublisherCapId };
let st: State | null = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : null;
if (!st) {
  const p = await createPublication(ownerAdapter, morse, { name: "SendSure private decision log (demo)", slug: "sendsure-private" });
  await createCollection(ownerAdapter, morse, { publicationId: p.publicationId, publisherCapId: p.publisherCapId, name: "decisions", storageMode: "blob" as never });
  st = { publicationId: p.publicationId, ownerCapId: p.ownerCapId, publisherCapId: p.publisherCapId };
  writeFileSync(STATE, JSON.stringify(st, null, 1), { mode: 0o600 });
  console.log("publication", p.publicationId, links.suiTx(p.digest));
}

// Encrypt a real record under the publisher policy.
const record = readFileSync(process.argv[2]!, "utf8");
const { parsed, hash } = hashRecord(record);
const seal = DefaultSealAdapter.fromMorseConfig(morse, {}, client as never);
const nonce = crypto.getRandomValues(new Uint8Array(16));
const sealId = buildPublisherSealId(st.publicationId, nonce);
const { ciphertext } = await seal.encrypt(new TextEncoder().encode(record), { sealId });
console.log("encrypted", record.length, "bytes ->", ciphertext.length, "bytes of ciphertext");

const up = await HttpPublisherWriteAdapter.fromConfig({
  publisherUrl: MORSE.publisherUrls[1]!,
  ownerAddress: toSuiAddress(owner.getPublicKey().toSuiAddress()),
  fetch: (...a) => fetch(...a),
}).uploadBlob(ciphertext, { epochs: MORSE.epochs, deletable: true });
const e = await addEncryptedEntry(ownerAdapter, morse, {
  publicationId: st.publicationId,
  publisherCapId: st.publisherCapId,
  collectionName: "decisions",
  name: `${parsed.org}#${parsed.seq}`,
  blobObjectId: up.blobObjectId,
  contentType: "application/json",
  sealId,
});
console.log("encrypted entry", e.entryId, "revision", e.revisionId, links.suiTx(e.digest), "blob", up.blobId);

// The auditor: a PublisherCap of the private publication, plus gas for a SessionKey-free CLI.
if (!st.auditorCapId) {
  const fund = new Transaction();
  fund.setSender(owner.getPublicKey().toSuiAddress());
  fund.transferObjects([coinWithBalance({ balance: 50_000_000n })], auditorAddress);
  await client.signAndExecuteTransaction({ transaction: fund, signer: owner });
  const cap = await issuePublisherCap(ownerAdapter, morse, { publicationId: st.publicationId, ownerCapId: st.ownerCapId, holder: auditorAddress });
  st.auditorCapId = cap.publisherCapId;
  writeFileSync(STATE, JSON.stringify(st, null, 1), { mode: 0o600 });
  console.log("auditor", auditorAddress, "cap", cap.publisherCapId);
}
console.log(`\nexpected hash ${hash}\nauditor reads it with:\n  MORSE_PRIVATE_KEY=$(cat ${auditorFile}) morse --network testnet entry decrypt ${e.entryId} -P ${st.publicationId} -C decisions --out rec.json --via-aggregator`);
