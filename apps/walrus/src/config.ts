// Where SendSure's decision log lives on Morse (Sui testnet + Walrus testnet).
//
//   publication "sendsure"   owned by SendSure's cold Sui key (holds the OwnerCap)
//   collection  "decisions"  one entry per business, named by its Mandate address on Arc
//   entry revisions          one per agent decision, in order: revision i is decision seq i+1
//
// The agent writes with its own PublisherCap, so the owner can revoke it with one call
// (`morse cap revoke <id>`) without touching anything already written.
import { morseConfig, toPublicationId, toPublisherCapId } from "@arcadiasystems/morse-sdk";

export const MORSE = {
  network: "testnet" as const,
  publicationId: toPublicationId("0x46c010e936864202b3c1b698e2c7be6830c0e0a851941f6dbea59142806d7c2c"),
  slug: "sendsure",
  collection: "decisions",
  /** The agent's PublisherCap (holder 0xc29f…efa3). The owner's own cap is 0x53d0…ff1f. */
  agentPublisherCapId: toPublisherCapId("0x7dbcafe6c605738c4d73f8b42ece56bc434c5a69be952a9609de2097ba4382ce"),
  agentAddress: "0xc29fef22d577907d817e4e8e6aacbbe7425e6344263606c296206c78286defa3",
  ownerAddress: "0x7761f6490cd06fcfb33f534a7a8c0c762e2b1f6d126f73b66b6ae05c68b1e67d",
  /** Walrus testnet allows at most 53 epochs ahead (one epoch is a day on testnet). */
  epochs: 53,
  publisherUrl: "https://publisher.walrus-testnet.walrus.space",
  /**
   * Public testnet publishers pay the WAL for an upload, and any one of them can run dry: Mysten's answered
   * "could not find WAL coins with sufficient balance" on Dec 4, and the agent rightly refused to pay. So
   * uploads try these in order. All of them were checked with a real upload on Dec 4.
   */
  publisherUrls: [
    "https://publisher.walrus-testnet.walrus.space",
    "https://walrus-testnet-publisher.nami.cloud",
    "https://walrus-testnet-publisher.stakely.io",
    "https://walrus-testnet-publisher.nodes.guru",
    "https://walrus-testnet-publisher.chainbase.online",
    "https://walrus-testnet-publisher.redundex.com",
    "https://walrus-testnet-publisher.rpc101.org",
    "https://publisher.walrus.banansen.dev",
    "https://testnet-publisher.walrus.graphyte.dev",
  ],
  aggregatorUrl: "https://aggregator.walrus-testnet.walrus.space",
  /**
   * Reads go through these, in this order, 5 s each. A record is re-hashed against Arc, so an aggregator that
   * returns the wrong bytes can only turn a check red, never green.
   * Mysten's own aggregator is LAST on purpose: measured on Dec 8, it hangs for about 40 s on a blob uploaded
   * seconds ago, while the other six serve it at once. Asking it first made a fresh payment's check fail for half
   * a minute, and stalled the publisher's read-back long enough for the agent to refuse a payment.
   */
  aggregatorUrls: [
    "https://walrus-testnet-aggregator.nodes.guru",
    "https://walrus-testnet-aggregator.stakely.io",
    "https://walrus-testnet-aggregator.chainbase.online",
    "https://walrus-testnet-aggregator.rpc101.org",
    "https://aggregator.walrus.banansen.dev",
    "https://testnet-aggregator.walrus.graphyte.dev",
    "https://aggregator.walrus-testnet.walrus.space",
  ],
  suiRpcUrl: "https://fullnode.testnet.sui.io:443",
};

export const morse = morseConfig({
  network: MORSE.network,
  rpcUrl: MORSE.suiRpcUrl,
  walrusEndpoints: { aggregator: MORSE.aggregatorUrl, publisher: MORSE.publisherUrl },
});

export const links = {
  suiObject: (id: string) => `https://suiscan.xyz/testnet/object/${id}`,
  suiTx: (digest: string) => `https://suiscan.xyz/testnet/tx/${digest}`,
  walrusBlob: (blobId: string) => `${MORSE.aggregatorUrls[0]}/v1/blobs/${blobId}`,
  walruscan: (blobId: string) => `https://walruscan.com/testnet/blob/${blobId}`,
};
