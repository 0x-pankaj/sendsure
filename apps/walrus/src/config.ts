// Where SendSure's decision log lives on Morse, per network:
//   testnet  Arc testnet payments, Sui testnet, Walrus testnet (the default; everything was built and tested here)
//   mainnet  Arc mainnet payments, Sui mainnet, Walrus mainnet (real SUI and WAL; see scripts/mainnet-setup.ts)
// One process uses one network at a time: SENDSURE_NETWORK=mainnet for scripts, a var for the Worker, and
// setNetwork() in the browser, where the verifier page can switch.
//
//   publication "sendsure"   owned by SendSure's cold Sui key (holds the OwnerCap)
//   collection  "decisions"  one entry per business, named by its Mandate address on Arc
//   entry revisions          one per agent decision, in order: revision i is decision seq i+1
//
// The agent writes with its own PublisherCap, so the owner can revoke it with one call
// (`morse cap revoke <id>`) without touching anything already written.
import { morseConfig, toPublicationId, toPublisherCapId } from "@arcadiasystems/morse-sdk";
import { defineChain } from "viem";
import { arcTestnet } from "@sendsure/chain";

export type Net = "testnet" | "mainnet";

const TESTNET = {
  network: "testnet" as Net,
  /** False until the publication exists on this network (mainnet, before scripts/mainnet-setup.ts has run). */
  ready: true,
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
  /** Uploads signed and paid by the agent itself go through this relay (one connection instead of ~100 nodes). */
  uploadRelay: "https://upload-relay.testnet.walrus.space",
  /** The most the agent will tip the relay for one upload, in MIST. */
  maxRelayTip: 10_000_000,
  arc: {
    name: "Arc testnet",
    chain: arcTestnet,
    // Arc's public RPC rate-limits bursts (HTTP 429), so reads fall back to the provider RPCs Arc's docs list. All
    // four answer browsers (CORS) and were at the chain head on Dec 8. An answer is only ever compared with Walrus,
    // so a wrong one can turn a check red, never green.
    rpcs: ["https://rpc.testnet.arc.io", "https://rpc.blockdaemon.testnet.arc.io", "https://rpc.quicknode.testnet.arc.io", "https://rpc.drpc.testnet.arc.io"],
    explorer: "https://explorer.testnet.arc.io",
  },
};
export type MorseSettings = typeof TESTNET;

/** Arc mainnet (chain 5042, live Sep 16, 2026). Same Mandate ABI and USDC address as testnet. Real money. */
const arcMainnet = defineChain({
  id: 5042,
  name: "Arc",
  nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.mainnet.arc.io"] } },
  blockExplorers: { default: { name: "Arc Explorer", url: "https://explorer.arc.io" } },
});

const MAINNET: MorseSettings = {
  network: "mainnet",
  // Created on Dec 13, 2026 by scripts/setup-publication.ts (Sui mainnet txs 56mj4yVT…, 594nBiJp…, H3vgtxRW…).
  // The owner key holds the OwnerCap 0x31031c3a…5964 and its own PublisherCap 0x9a8943c4…eb16.
  ready: true,
  publicationId: toPublicationId("0x11fa4f43bcf60c4f55a6cc597cdadcc315ed57cfb19efeeadd56e02d4df158e7"),
  slug: "sendsure",
  collection: "decisions",
  /** The agent's own PublisherCap on mainnet (holder 0xd67b…a93f); the owner can revoke it. */
  agentPublisherCapId: toPublisherCapId("0x3b4e1d9a7b3568a3cad1598512b69d973a3f57830dff49381a6e17411fa5f50d"),
  /** New keys, made on Dec 10 for mainnet only (never the testnet keys). */
  agentAddress: "0xd67bd157b7df799f300aa4e36fc3de0684c61cbe83d1b118233b5b3d14b7a93f",
  ownerAddress: "0x41f2b50a9bc79c9602753d79f8467fc184ec46d2473303c4a3bbddcf8c577c87",
  /** 53 epochs is the most Walrus sells; a mainnet epoch is two weeks, so a record is paid for about two years. */
  epochs: 53,
  // Mainnet has no free public publishers: the agent pays its own WAL and uploads through the relay.
  publisherUrl: "",
  publisherUrls: [],
  aggregatorUrl: "https://aggregator.walrus-mainnet.walrus.space",
  // All six answered browsers (CORS) on Dec 10. Mysten's is last, as on testnet.
  aggregatorUrls: [
    "https://walrus-aggregator.stakely.io",
    "https://aggregator.walrus.banansen.dev",
    "https://aggregator.mainnet.walrus.mirai.cloud",
    "https://mainnet-aggregator.walrus.graphyte.dev",
    "https://walrus-agg.mainnet.obelisk.sh",
    "https://aggregator.walrus-mainnet.walrus.space",
  ],
  suiRpcUrl: "https://fullnode.mainnet.sui.io:443",
  uploadRelay: "https://upload-relay.mainnet.walrus.space",
  // The mainnet relay asks 40 MIST per KiB of encoded size, about 0.003 SUI for one small record. Cap: 0.02 SUI.
  maxRelayTip: 20_000_000,
  arc: {
    name: "Arc mainnet",
    chain: arcMainnet as unknown as typeof arcTestnet,
    // The public RPC and the three provider RPCs all answered on Dec 10; the public one allows browsers (CORS).
    rpcs: ["https://rpc.mainnet.arc.io", "https://rpc.blockdaemon.mainnet.arc.io", "https://rpc.quicknode.mainnet.arc.io", "https://rpc.drpc.mainnet.arc.io"],
    explorer: "https://explorer.arc.io",
  },
};

/**
 * Arc MAINNET payments with their records on Walrus TESTNET: what the "Arc mainnet" side uses until the mainnet
 * Sui key is funded and the mainnet publication exists (MAINNET.ready). The check is the same one (the hash the
 * payment carries on Arc mainnet must equal the record's hash); only where the record is stored differs, and the
 * page says so. The records sit in their own collection of the testnet publication, so they never mix with the
 * Arc testnet businesses.
 */
const ARC_MAINNET_ON_TESTNET: MorseSettings = {
  ...TESTNET,
  ready: false, // true once the mainnet business's records are in the collection (scripts/backfill.ts)
  collection: "arc-mainnet",
  arc: MAINNET.arc,
};
/**
 * `net` names the Arc side. Its records live on MORSE.network. For Arc mainnet that is Walrus mainnet, except in
 * the verifier page (a browser) and under SENDSURE_NETWORK=mainnet-on-testnet, which use the testnet copy while the
 * mainnet publication is not ready. Scripts and the Worker with SENDSURE_NETWORK=mainnet always mean real mainnet:
 * a command that spends real SUI must never be pointed at testnet by a fallback, or the other way round.
 */
const env = typeof process !== "undefined" ? process.env?.SENDSURE_NETWORK : undefined;
const fallbackAllowed = typeof document !== "undefined" || env === "mainnet-on-testnet";
const settingsFor = (n: Net): MorseSettings => (n === "testnet" ? TESTNET : MAINNET.ready || !fallbackAllowed ? MAINNET : ARC_MAINNET_ON_TESTNET);
// Scripts only: SENDSURE_WRITER="<publicationId>,<publisherCapId>,<writer address>[,<collection>]" makes this run
// write with another key and cap (a rehearsal in a throwaway publication, or the owner key adding old records).
if (typeof process !== "undefined" && process.env?.SENDSURE_WRITER) {
  const [pub, cap, agent, collection] = process.env.SENDSURE_WRITER.split(",");
  const which = settingsFor(env === "mainnet" || env === "mainnet-on-testnet" ? "mainnet" : "testnet");
  Object.assign(which, { ready: true, publicationId: toPublicationId(pub!), agentPublisherCapId: toPublisherCapId(cap!), agentAddress: agent!, ...(collection ? { collection } : {}) });
}
const config = (m: MorseSettings) =>
  morseConfig({
    network: m.network,
    rpcUrl: m.suiRpcUrl,
    walrusEndpoints: m.publisherUrl ? { aggregator: m.aggregatorUrl, publisher: m.publisherUrl } : { aggregator: m.aggregatorUrl },
  });
const CONFIGS = { testnet: config(TESTNET), mainnet: config(MAINNET) };

const fromEnv = (): Net => (env === "mainnet" || env === "mainnet-on-testnet" ? "mainnet" : "testnet");

// `MORSE` and `morse` are live bindings: every module reads them when it runs, so setNetwork() switches them all.
let net: Net = fromEnv();
export let MORSE: MorseSettings = settingsFor(net);
export let morse = CONFIGS[MORSE.network];
const listeners: (() => void)[] = [];

/** The Arc side in use. (Where its records are stored is MORSE.network.) */
export const currentNetwork = (): Net => net;
/** Runs `f` whenever the network changes: for caches that hold one network's data. */
export const onNetworkChange = (f: () => void) => void listeners.push(f);
export function setNetwork(next: Net) {
  if (next === net) return;
  net = next;
  MORSE = settingsFor(next);
  morse = CONFIGS[MORSE.network];
  for (const f of listeners) f();
}

export const links = {
  suiObject: (id: string) => `https://suiscan.xyz/${MORSE.network}/object/${id}`,
  suiTx: (digest: string) => `https://suiscan.xyz/${MORSE.network}/tx/${digest}`,
  walrusBlob: (blobId: string) => `${MORSE.aggregatorUrls[0]}/v1/blobs/${blobId}`,
  walruscan: (blobId: string) => `https://walruscan.com/${MORSE.network}/blob/${blobId}`,
  arcTx: (hash: string) => `${MORSE.arc.explorer}/tx/${hash}`,
};
