// Sealed mode: a business's decisions go to Walrus encrypted, readable only by auditors it chooses.
//
// Opt-in, per business, by the owner key (scripts/sealed-business.ts). Where everything lives:
//   public publication "sendsure", collection "sealed-config": one entry per business (named by its Mandate);
//     its latest revision is { auditors: [Sui addresses] }. Its existence is the opt-in switch.
//   Morse recipient files: one per decision, Seal-encrypted for the auditors (and the agent, which creates it).
//     Members can decrypt; they cannot write or delete (only the file's owner, the agent, can change it), and
//     removing a member is enforced by Seal's key servers at decrypt time.
//   public collection "sealed": one entry per business, revision i = a public pointer to decision i+1's file
//     (file id, Walrus blob, Seal prefix and nonce, the decision hash). No contents.
// Why not hand auditors a PublisherCap? On Morse a PublisherCap can also append to and delete other writers'
// entries (scripts/cap-scope-demo.ts showed both), so it is a write key, not a read key.
//
// What the public can check: every payment on Arc has a pointer with its decision hash, whose file the agent
// created before the payment. What only an auditor can check: the contents, the hash chain, and that the hashes
// match (scripts/audit.ts decrypts and runs the same analyze() as the public log).
import { SessionKey } from "@mysten/seal";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import {
  DefaultSealAdapter,
  KeypairAdapter,
  RpcRecipientFilesReader,
  addEntry,
  addRecipient,
  buildRecipientFileSealId,
  createEncryptedRecipientFile,
  publishDirect,
  randomSealNonce,
  randomSealPrefix,
  removeRecipient,
  toRecipientFileId,
  toSuiAddress,
  toWalrusBlobId,
  type Entry,
  type PublisherCapId,
  type RecipientFile,
} from "@arcadiasystems/morse-sdk";
import type { Hex } from "viem";
import { MORSE, morse } from "./config";
import { hashRecord } from "./log";
import { GapError, morseClients, uploadToWalrus, type DecisionToPublish, type Published } from "./publish";

export const SEALED = { config: "sealed-config", index: "sealed" } as const;

export interface SealedConfig {
  v: 1;
  org: string;
  auditors: string[];
  updatedAt: string;
}

export interface SealedPointer {
  v: 1;
  org: string;
  seq: number;
  decisionHash: Hex;
  fileId: string;
  blobId: string;
  sealPrefix: string;
  nonce: string;
  size: number;
}

const hex = (b: Uint8Array) => `0x${Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")}`;
const unhex = (h: string) => new Uint8Array((h.startsWith("0x") ? h.slice(2) : h).match(/../g)!.map((x) => parseInt(x, 16)));
const sameOrg = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

async function findEntry(collection: string, org: string, c = morseClients()): Promise<Entry | null> {
  const pub = await c.reader.getPublication(MORSE.publicationId);
  if (!pub.collections.some((x) => x.name === collection)) return null;
  for await (const e of c.reader.scanEntries(MORSE.publicationId, collection)) if (sameOrg(e.name, org)) return e;
  return null;
}

async function readJson<T>(entry: Entry, revision: number, c = morseClients()): Promise<T> {
  const rev = entry.revisions[revision];
  if (!rev) throw new Error(`no revision ${revision}`);
  return JSON.parse(new TextDecoder().decode(await c.blobs.readBlobRef(rev.blobRef))) as T;
}

/** The business's sealed-mode config, or null if it never opted in. Read errors throw: callers fail closed. */
export async function readSealedConfig(org: string, c = morseClients()): Promise<SealedConfig | null> {
  const e = await findEntry(SEALED.config, org, c);
  if (!e || e.publicHead === null) return null;
  const cfg = await readJson<SealedConfig>(e, e.publicHead, c);
  if (!sameOrg(cfg.org, org) || !Array.isArray(cfg.auditors)) throw new Error(`bad sealed config for ${org}`);
  return cfg;
}

/** Every pointer the agent published for this business, in order (revision i = decision i+1). */
export async function readPointers(org: string, c = morseClients()): Promise<{ entryId: number | null; pointers: (SealedPointer & { author: string })[] }> {
  const e = await findEntry(SEALED.index, org, c);
  if (!e) return { entryId: null, pointers: [] };
  const pointers = [];
  for (const r of e.revisions) pointers.push({ ...(await readJson<SealedPointer>(e, r.id, c)), author: r.author as string });
  return { entryId: e.id, pointers };
}

/** Publishes one public JSON record to a collection entry named `org` (creating it), with the given cap. */
async function appendPublic(adapter: KeypairAdapter, cap: PublisherCapId, writer: string, collection: string, org: string, body: unknown, expectRevision: number | null, c = morseClients()) {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  const up = await uploadToWalrus(bytes, writer);
  const common = { publicationId: MORSE.publicationId, publisherCapId: cap, collectionName: collection, blobObjectId: up.blobObjectId, contentType: "application/json" };
  const e = await findEntry(collection, org, c);
  if (expectRevision !== null && (e?.revisions.length ?? 0) !== expectRevision) throw new Error(`another writer moved ${collection}/${org}; retry`);
  if (!e) return { ...(await addEntry(adapter, morse, { ...common, name: org })), blobId: up.blobId };
  return { ...(await publishDirect(adapter, morse, { ...common, entryId: e.id })), entryId: e.id, blobId: up.blobId };
}

/** Owner key: the two public collections sealed mode uses, created once. */
export async function ensureSealedCollections(ownerSecretKey: string, ownerPublisherCap: PublisherCapId) {
  const { createCollection } = await import("@arcadiasystems/morse-sdk");
  const c = morseClients();
  const pub = await c.reader.getPublication(MORSE.publicationId);
  const made: string[] = [];
  for (const name of [SEALED.config, SEALED.index]) {
    if (pub.collections.some((x) => x.name === name)) continue;
    const r = await createCollection(KeypairAdapter.fromSecretKey(ownerSecretKey, c.client), morse, { publicationId: MORSE.publicationId, publisherCapId: ownerPublisherCap, name, storageMode: "blob" as never });
    made.push(`${name} ${r.digest}`);
  }
  return made;
}

/** Owner key: turn sealed mode on (or change the auditors) for a business. */
export async function writeSealedConfig(ownerSecretKey: string, ownerPublisherCap: PublisherCapId, org: string, auditors: string[]) {
  const c = morseClients();
  const owner = Ed25519Keypair.fromSecretKey(ownerSecretKey);
  const adapter = KeypairAdapter.fromSecretKey(ownerSecretKey, c.client);
  const cfg: SealedConfig = { v: 1, org, auditors: auditors.map((a) => toSuiAddress(a)), updatedAt: new Date().toISOString() };
  return appendPublic(adapter, ownerPublisherCap, owner.getPublicKey().toSuiAddress(), SEALED.config, org, cfg, null, c);
}

/** Agent key: write one decision as an encrypted recipient file plus its public pointer. */
export class SealedPublisher {
  private readonly c = morseClients();
  private readonly adapter: KeypairAdapter;
  private readonly seal: DefaultSealAdapter;

  constructor(agentSecretKey: string) {
    this.adapter = KeypairAdapter.fromSecretKey(agentSecretKey, this.c.client);
    this.seal = DefaultSealAdapter.fromMorseConfig(morse, {}, this.c.client as never);
  }

  async publish(d: DecisionToPublish, cfg: SealedConfig): Promise<Published & { sealed: true; fileId: string }> {
    const { parsed, hash } = hashRecord(d.record);
    if (hash !== d.hash || parsed.seq !== d.seq || !sameOrg(parsed.org, d.org)) throw new Error(`record does not hash to decision ${d.seq} of ${d.org}`);
    const { entryId, pointers } = await readPointers(d.org, this.c);
    const want = d.seq - 1;
    if (pointers.length > want) {
      const p = pointers[want]!;
      if (p.decisionHash !== d.hash) throw new Error(`sealed pointer ${want} of ${d.org} holds a different decision`);
      return { org: d.org, seq: d.seq, entryId: entryId!, revisionId: want, blobId: p.blobId, blobObjectId: "", digest: null, reused: true, sealed: true, fileId: p.fileId };
    }
    if (pointers.length < want) throw new GapError(d.org, pointers.length + 1, d.seq);

    const prefix = randomSealPrefix();
    const nonce = randomSealNonce();
    const plaintext = new TextEncoder().encode(d.record);
    const { ciphertext } = await this.seal.encrypt(plaintext, { sealId: buildRecipientFileSealId(prefix, nonce) });
    const up = await uploadToWalrus(ciphertext, MORSE.agentAddress);
    const file = await createEncryptedRecipientFile(this.adapter, morse, {
      blobId: up.blobId,
      blobObjectId: up.blobObjectId,
      name: `sendsure:${d.org.toLowerCase()}:${d.seq}`,
      contentType: "application/json",
      size: plaintext.length,
      recipients: cfg.auditors.map((a) => toSuiAddress(a)),
      sealIdPrefix: prefix,
    });
    const pointer: SealedPointer = { v: 1, org: d.org, seq: d.seq, decisionHash: d.hash, fileId: file.fileId, blobId: up.blobId, sealPrefix: hex(prefix), nonce: hex(nonce), size: plaintext.length };
    const r = await appendPublic(this.adapter, MORSE.agentPublisherCapId, MORSE.agentAddress, SEALED.index, d.org, pointer, want, this.c);
    return { org: d.org, seq: d.seq, entryId: r.entryId, revisionId: want, blobId: up.blobId, blobObjectId: up.blobObjectId, digest: r.digest, reused: false, sealed: true, fileId: file.fileId };
  }

  /** Grant or revoke an auditor on every sealed file of a business (the files' owner is the agent). */
  async setMember(org: string, auditor: string, member: boolean) {
    const { pointers } = await readPointers(org, this.c);
    const files = RpcRecipientFilesReader.fromConfig(this.c.client as never, { packageId: morse.packageId });
    const out: string[] = [];
    for (const p of pointers) {
      const f = await files.getRecipientFile(toRecipientFileId(p.fileId));
      const has = f.members.some((m) => sameOrg(m, auditor));
      if (has === member) continue;
      const args = { fileId: toRecipientFileId(p.fileId), recipient: toSuiAddress(auditor) };
      out.push((member ? await addRecipient(this.adapter, morse, args) : await removeRecipient(this.adapter, morse, args)).digest);
    }
    return out;
  }
}

/** The files behind a business's pointers: owner, members and when each was created. */
export async function sealedFiles(org: string, c = morseClients()) {
  const { entryId, pointers } = await readPointers(org, c);
  const reader = RpcRecipientFilesReader.fromConfig(c.client as never, { packageId: morse.packageId });
  const files: (RecipientFile | null)[] = [];
  for (const p of pointers) files.push(await reader.getRecipientFile(toRecipientFileId(p.fileId)).catch(() => null));
  return { entryId, pointers, files };
}

/** Auditor key: decrypt every sealed record of a business, in order. A record it may not read throws. */
export async function decryptSealed(org: string, auditorSecretKey: string, c = morseClients()) {
  const auditor = Ed25519Keypair.fromSecretKey(auditorSecretKey);
  const seal = DefaultSealAdapter.fromMorseConfig(morse, {}, c.client as never);
  const sessionKey = await SessionKey.create({
    address: auditor.getPublicKey().toSuiAddress(),
    packageId: morse.originalPackageId ?? morse.packageId,
    ttlMin: 10,
    signer: auditor,
    suiClient: c.client as never,
  });
  const { entryId, pointers } = await readPointers(org, c);
  const records = [];
  for (const p of pointers) {
    const ciphertext = await c.blobs.readBlob(toWalrusBlobId(p.blobId));
    const plain = await seal.decryptUnderRecipientFile(ciphertext, { sessionKey, sealId: buildRecipientFileSealId(unhex(p.sealPrefix), unhex(p.nonce)), fileId: toRecipientFileId(p.fileId) });
    records.push({ pointer: p, raw: new TextDecoder().decode(plain) });
  }
  return { entryId, records };
}

export interface SealedPayment {
  event: import("./analyze").ArcEvent;
  pointer: (SealedPointer & { author: string }) | null;
  file: RecipientFile | null;
  /** The agent created the file before the payment's Arc block (Sui clock vs Arc clock; a few seconds is a tie). */
  before: boolean | null;
}

export interface SealedCheck {
  org: string;
  entryId: number | null;
  config: SealedConfig | null;
  pointers: (SealedPointer & { author: string })[];
  files: (RecipientFile | null)[];
  payments: SealedPayment[];
  problems: string[];
  /** What the public can check holds. This is not "verified": only an auditor can check the contents. */
  sealedOk: boolean;
}

/**
 * The public check of a sealed business: every payment on Arc has a pointer with its decision hash, the pointer
 * was written by the agent, the file exists, the agent owns it, and it was created before the payment. The
 * contents (and so the hash chain) are for auditors: scripts/audit.ts.
 */
export async function checkSealedPublic(org: string, opts: { onProgress?: import("./verify").Progress } = {}): Promise<SealedCheck> {
  const { readArcEvidence } = await import("./verify");
  const c = morseClients();
  opts.onProgress?.("sui", `Looking up ${org}'s sealed records on Morse`);
  const config = await readSealedConfig(org, c);
  const { entryId, pointers, files } = await sealedFiles(org, c);
  opts.onProgress?.("walrus", `${pointers.length} sealed decision(s): ${files.filter(Boolean).length} encrypted files found`);
  const { events } = await readArcEvidence(org, [], opts);
  const problems: string[] = [];
  pointers.forEach((p, i) => {
    if (p.seq !== i + 1) problems.push(`Sealed pointer ${i} names decision ${p.seq}, not ${i + 1}.`);
    if (!sameOrg(p.author, MORSE.agentAddress)) problems.push(`Sealed pointer ${i} was not written by the agent.`);
    const f = files[i];
    if (!f) problems.push(`The encrypted file for decision ${p.seq} is missing.`);
    else if (!sameOrg(f.owner, MORSE.agentAddress)) problems.push(`The encrypted file for decision ${p.seq} is not owned by the agent.`);
  });
  const byHash = new Map(pointers.map((p, i) => [p.decisionHash.toLowerCase(), i]));
  const payments: SealedPayment[] = [];
  for (const e of events.filter((x) => x.name !== "Anchored")) {
    const i = byHash.get(e.hash.toLowerCase());
    const pointer = i === undefined ? null : pointers[i]!;
    const file = i === undefined ? null : (files[i] ?? null);
    const before = file && e.timeMs ? file.createdAtMs < e.timeMs + 5000 : null;
    if (!pointer) problems.push(`${e.name === "Settled" ? "A payment" : `A ${e.name} event`} on Arc (tx ${e.tx.slice(0, 10)}…) has no sealed record on Walrus.`);
    else if (e.name === "Settled" && before === false) problems.push(`The sealed record for the payment in tx ${e.tx.slice(0, 10)}… was created after it.`);
    payments.push({ event: e, pointer, file, before });
  }
  return { org, entryId, config, pointers, files, payments, problems, sealedOk: pointers.length > 0 && problems.length === 0 };
}

/** The auditor's check: decrypt every record, then the same analyze() as a public log. */
export async function auditSealed(org: string, auditorSecretKey: string) {
  const { readArcEvidence } = await import("./verify");
  const { analyze } = await import("./analyze");
  const { records } = await decryptSealed(org, auditorSecretKey);
  const revisions = records.map((r, i) => ({ revisionId: i, raw: r.raw, seq: null, hash: null, linked: false, blobObjectId: r.pointer.fileId, blobId: r.pointer.blobId, author: r.pointer.author, record: null }));
  const { events, onchainAnchor } = await readArcEvidence(org, []);
  const a = analyze(org, revisions, events, onchainAnchor);
  // The pointers' public hashes must be the hashes of what decrypts.
  const mismatched = a.revisions.filter((r, i) => r.hash?.toLowerCase() !== records[i]!.pointer.decisionHash.toLowerCase());
  if (mismatched.length) a.problems.push(`${mismatched.length} decrypted record(s) do not hash to their public pointer.`);
  return { ...a, verified: a.verified && mismatched.length === 0 };
}
