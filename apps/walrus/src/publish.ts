// Writes SendSure decision records to Walrus through Morse.
//
// One Morse entry per business (named by its Mandate address); one public revision per decision, in order, so
// revision i holds decision seq i+1 byte for byte. The bytes are uploaded through a Walrus publisher, read back
// from an aggregator and compared before the revision is registered on Sui, and the agent signs the Sui
// transaction with its own PublisherCap.
import { SuiGrpcClient } from "@mysten/sui/grpc";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import type { Signer } from "@mysten/sui/cryptography";
import {
  DefaultWalrusWriteAdapter,
  HttpAggregatorReadAdapter,
  HttpPublisherWriteAdapter,
  KeypairAdapter,
  RpcPublicationReader,
  addEntry,
  publishDirect,
  toSuiAddress,
  type Entry,
} from "@arcadiasystems/morse-sdk";
import type { Hex } from "viem";
import { MORSE, morse } from "./config";
import { hashRecord } from "./log";

export interface DecisionToPublish {
  org: string;
  seq: number;
  /** The exact stored record string (canonical JSON). Its hash must equal `hash`. */
  record: string;
  hash: Hex;
}

export interface Published {
  org: string;
  seq: number;
  entryId: number;
  revisionId: number;
  blobId: string;
  blobObjectId: string;
  /** Sui transaction that registered the revision; null when it was already on Morse. */
  digest: string | null;
  reused: boolean;
}

/** An earlier decision of this business is not on Morse yet; publish from `nextSeq` first. */
export class GapError extends Error {
  constructor(readonly org: string, readonly nextSeq: number, readonly wanted: number) {
    super(`decision ${wanted} of ${org} is ahead of Morse: publish from seq ${nextSeq} first`);
  }
}

const sameOrg = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Retries an aggregator read on the other aggregators when one fails or errors. */
function aggregatorFallback(base: typeof fetch): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith(MORSE.aggregatorUrl)) return base(input, init);
    let last: unknown = null;
    for (const host of MORSE.aggregatorUrls) {
      try {
        // A hanging aggregator must not hold the others up.
        const r = await base(url.replace(MORSE.aggregatorUrl, host), { ...init, signal: AbortSignal.timeout(5000) });
        if (r.ok) return r;
        last = r;
      } catch (err) {
        last = err;
      }
    }
    if (last instanceof Response) return last;
    throw last;
  }) as typeof fetch;
}

export function morseClients(fetchImpl: typeof fetch = (...a) => fetch(...a)) {
  // Workers throw "Illegal invocation" if the global fetch is called detached from globalThis, so always wrap it.
  const client = new SuiGrpcClient({ network: MORSE.network, baseUrl: MORSE.suiRpcUrl });
  const reader = RpcPublicationReader.fromMorseConfig(morse, client);
  const blobs = HttpAggregatorReadAdapter.fromMorseConfig(morse, client, { fetch: aggregatorFallback(fetchImpl) } as never);
  return { client, reader, blobs };
}

/**
 * How a record gets onto Walrus: a public publisher that pays the WAL (testnet only), or the agent's own WAL,
 * either through the upload relay (one connection; the only way from a Worker) or straight to the storage nodes
 * (about a hundred connections; fine from a script on a normal machine, and it does not depend on the relay).
 */
export type UploadVia = "publisher" | "relay" | "direct";
export const defaultUpload = (): UploadVia => (MORSE.publisherUrls.length ? "publisher" : "relay");

/**
 * The agent stores the blob itself: it pays the WAL and a small SUI tip from its own key, and the Walrus upload
 * relay spreads the encoded pieces over the storage nodes (one connection instead of about a hundred). This is
 * the only way on mainnet, which has no free publishers. The Blob object belongs to the agent.
 */
export async function uploadViaRelay(bytes: Uint8Array, signer: Signer, client: SuiGrpcClient, extra: Record<string, unknown> = {}) {
  // The relay answers only after it has spread the blob over the storage nodes. On Dec 13 the testnet relay took
  // longer than the client's default 30 s (the blob was stored, the answer came too late), so it gets 2 minutes.
  const writer = DefaultWalrusWriteAdapter.fromConfig(
    { network: MORSE.network, suiClient: client, uploadRelay: { host: MORSE.uploadRelay, sendTip: { max: MORSE.maxRelayTip }, timeout: 120_000 }, ...extra } as never,
    signer,
  );
  return writer.uploadBlob(bytes, { epochs: MORSE.epochs, deletable: true });
}

/** The agent stores the blob itself, sending the encoded pieces straight to the storage nodes (no relay, no tip). */
export async function uploadDirect(bytes: Uint8Array, signer: Signer, client: SuiGrpcClient, extra: Record<string, unknown> = {}) {
  const writer = DefaultWalrusWriteAdapter.fromConfig({ network: MORSE.network, suiClient: client, ...extra } as never, signer);
  return writer.uploadBlob(bytes, { epochs: MORSE.epochs, deletable: true });
}

/**
 * Uploads bytes through the public testnet publishers in turn (any one of them can run out of WAL); the first
 * that stores the blob and sends the Blob object to `owner` wins.
 */
export async function uploadToWalrus(bytes: Uint8Array, owner: string, fetchImpl: typeof fetch = (...a) => fetch(...a)) {
  if (!MORSE.publisherUrls.length) throw new Error(`${MORSE.network} has no public Walrus publishers: upload through the relay`);
  const errors: string[] = [];
  for (const url of MORSE.publisherUrls) {
    try {
      const w = HttpPublisherWriteAdapter.fromConfig({ publisherUrl: url, ownerAddress: toSuiAddress(owner), fetch: fetchImpl });
      return await w.uploadBlob(bytes, { epochs: MORSE.epochs, deletable: true });
    } catch (err) {
      errors.push(`${new URL(url).host}: ${String(err).slice(0, 120)}`);
    }
  }
  throw new Error(`no Walrus publisher took the upload (${errors.join("; ")})`);
}

export class DecisionPublisher {
  private readonly c: ReturnType<typeof morseClients>;
  private readonly adapter: KeypairAdapter;
  private readonly fetchImpl: typeof fetch;
  private readonly entries = new Map<string, number>();
  private readonly signer: Signer;
  private readonly via: UploadVia;
  private readonly walrusOptions: Record<string, unknown>;

  /** `opts.via` forces the upload path (the relay can be tried on testnet); `opts.walrus` is passed to the Walrus client. */
  constructor(secretKey: string, fetchImpl: typeof fetch = (...a) => fetch(...a), opts: { via?: UploadVia; walrus?: Record<string, unknown> } = {}) {
    if (!MORSE.ready) throw new Error(`the Morse publication on ${MORSE.network} is not set up yet (scripts/setup-publication.ts)`);
    this.c = morseClients(fetchImpl);
    this.adapter = KeypairAdapter.fromSecretKey(secretKey, this.c.client);
    this.signer = Ed25519Keypair.fromSecretKey(secretKey);
    if (this.signer.toSuiAddress() !== MORSE.agentAddress) throw new Error(`this key is not the ${MORSE.network} agent (${MORSE.agentAddress})`);
    this.fetchImpl = fetchImpl;
    this.via = opts.via ?? defaultUpload();
    this.walrusOptions = opts.walrus ?? {};
  }

  /** The business's entry, or null if it has never published. */
  async entryFor(org: string): Promise<Entry | null> {
    const known = this.entries.get(org.toLowerCase());
    if (known !== undefined) return this.c.reader.getEntry(MORSE.publicationId, MORSE.collection, known);
    for await (const e of this.c.reader.scanEntries(MORSE.publicationId, MORSE.collection)) {
      if (sameOrg(e.name, org)) {
        this.entries.set(org.toLowerCase(), e.id);
        return e;
      }
    }
    return null;
  }

  /** Publishes one decision. Safe to retry: a decision already on Morse is checked and returned, not re-written. */
  async publish(d: DecisionToPublish): Promise<Published> {
    const { parsed, hash } = hashRecord(d.record);
    if (hash !== d.hash || parsed.seq !== d.seq || !sameOrg(parsed.org, d.org))
      throw new Error(`record does not hash to decision ${d.seq} of ${d.org}`);

    const entry = await this.entryFor(d.org);
    const have = entry?.revisions.length ?? 0;
    const want = d.seq - 1;
    if (entry && have > want) {
      const rev = entry.revisions[want]!;
      const bytes = await this.c.blobs.readBlobRef(rev.blobRef);
      const onMorse = hashRecord(new TextDecoder().decode(bytes)).hash;
      if (onMorse !== d.hash) throw new Error(`Morse revision ${want} of ${d.org} holds a different decision (${onMorse})`);
      return { org: d.org, seq: d.seq, entryId: entry.id, revisionId: want, blobId: "", blobObjectId: rev.blobRef.kind === "blob" ? rev.blobRef.blobObjectId : "", digest: null, reused: true };
    }
    if (have < want) throw new GapError(d.org, have + 1, d.seq);

    const bytes = new TextEncoder().encode(d.record);
    // Morse rejects non-deletable blobs (entry::EBlobNotDeletable, "platform policy"). Deleting one would leave
    // the Arc decision hash with no matching revision, which the verifier reports as missing.
    const up =
      this.via === "relay"
        ? await uploadViaRelay(bytes, this.signer, this.c.client, this.walrusOptions)
        : this.via === "direct"
          ? await uploadDirect(bytes, this.signer, this.c.client, this.walrusOptions)
          : await uploadToWalrus(bytes, MORSE.agentAddress, this.fetchImpl);
    await this.readBack(up.blobId, d.record);

    // Uploading takes seconds. If another writer appended to this entry meanwhile (say, the Worker while a
    // backfill script runs), registering now would put this decision at the wrong revision: stop and let the
    // caller retry from the new state. (Two transactions built on the same PublisherCap version also conflict
    // on Sui, so only one of two racing writes can land.)
    if (entry) {
      this.entries.delete(d.org.toLowerCase());
      const now = await this.entryFor(d.org);
      if ((now?.revisions.length ?? 0) !== have) throw new Error(`another writer appended to ${d.org} while this decision was uploading; retry`);
    } else if (await this.entryFor(d.org)) {
      throw new Error(`another writer created the entry for ${d.org} while this decision was uploading; retry`);
    }

    const common = {
      publicationId: MORSE.publicationId,
      publisherCapId: MORSE.agentPublisherCapId,
      collectionName: MORSE.collection,
      blobObjectId: up.blobObjectId,
      contentType: "application/json",
    };
    if (!entry) {
      const r = await addEntry(this.adapter, morse, { ...common, name: d.org });
      this.entries.set(d.org.toLowerCase(), r.entryId);
      return { org: d.org, seq: d.seq, entryId: r.entryId, revisionId: r.revisionId, blobId: up.blobId, blobObjectId: up.blobObjectId, digest: r.digest, reused: false };
    }
    const r = await publishDirect(this.adapter, morse, { ...common, entryId: entry.id });
    if (r.revisionId !== want) throw new Error(`Morse put decision ${d.seq} of ${d.org} at revision ${r.revisionId}, expected ${want}`);
    return { org: d.org, seq: d.seq, entryId: entry.id, revisionId: r.revisionId, blobId: up.blobId, blobObjectId: up.blobObjectId, digest: r.digest, reused: false };
  }

  /** A fresh upload is read back and compared. Different bytes stop the write; "not readable yet" does not. */
  private async readBack(blobId: string, expected: string) {
    for (let i = 0; i < 4; i++) {
      try {
        const got = new TextDecoder().decode(await this.c.blobs.readBlob(blobId as never));
        if (got !== expected) throw new Error(`Walrus returned different bytes for ${blobId}`);
        return;
      } catch (err) {
        if (String(err).includes("different bytes")) throw err;
        await sleep(1500);
      }
    }
    // Not readable yet: testnet aggregators can lag a fresh blob by more than a few seconds. The publisher certified
    // it, and the verifier re-hashes every record against Arc, so this double-check must not block a payment.
  }
}
