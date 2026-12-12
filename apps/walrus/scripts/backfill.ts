// Publishes a business's existing decision log to Walrus through Morse, oldest first. Safe to re-run: decisions
// already on Morse are checked and skipped.
//
//   tsx scripts/backfill.ts <org>                                   # testnet (the default)
//   SENDSURE_NETWORK=mainnet tsx scripts/backfill.ts <org>          # mainnet: shows the plan and the cost only
//   SENDSURE_NETWORK=mainnet tsx scripts/backfill.ts <org> --yes    # mainnet: publishes, paying real WAL and SUI
//
// The agent key signs (default ~/.config/sendsure-walrus/<network>-agent-sui.key, or AGENT_SUI_KEY_FILE). On
// testnet a public publisher pays for the storage; on mainnet the agent pays itself, so the script first prints
// what each record costs and what the key holds, and does nothing without --yes.
//
// Only for sandbox and first-party test businesses: Walrus is public, and a record carries payout addresses,
// amounts and the model's reasoning.
//
// Run it only while the sendsure-walrus Worker is not writing the same business (its Durable Object keeps going
// after a dropped /api/publish call): two writers can race. publish() re-checks the entry before it registers a
// revision, and Sui rejects two transactions built on the same PublisherCap version, but don't lean on that.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { WalrusClient } from "@mysten/walrus";
import { DecisionPublisher, MORSE, currentNetwork, defaultUpload, hashRecord, links, morseClients } from "../src";
import type { Hex } from "viem";

const org = process.argv[2];
if (!org || !/^0x[0-9a-fA-F]{40}$/.test(org)) throw new Error("usage: tsx scripts/backfill.ts <org> [--yes]");
const yes = process.argv.includes("--yes");
// The business is on currentNetwork() (Arc testnet or mainnet); its records go to MORSE.network, and only Walrus
// mainnet costs real WAL.
const mainnet = MORSE.network === "mainnet";
const db = currentNetwork() === "mainnet" ? "sendsure-mainnet" : "sendsure";

const out = execFileSync(
  "npx",
  ["wrangler", "d1", "execute", db, "--remote", "--json", "--command", `SELECT seq, record, hash FROM decisions WHERE lower(org) = lower('${org}') ORDER BY seq`],
  { cwd: new URL("../../web", import.meta.url).pathname, encoding: "utf8", env: { ...process.env } },
);
const rows = (JSON.parse(out.slice(out.indexOf("["))) as { results: { seq: number; record: string; hash: Hex }[] }[])[0]!.results;
console.log(`${org}: ${rows.length} decisions in D1 "${db}" (${MORSE.arc.name})`);
for (const r of rows) if (hashRecord(r.record).hash !== r.hash) throw new Error(`D1 row seq ${r.seq} does not hash to its stored hash`);

const key = readFileSync(process.env.AGENT_SUI_KEY_FILE ?? `${homedir()}/.config/sendsure-walrus/${MORSE.network}-agent-sui.key`, "utf8").trim();
const agent = Ed25519Keypair.fromSecretKey(key).toSuiAddress();
const publisher = new DecisionPublisher(key);
const entry = await publisher.entryFor(org);
const have = entry?.revisions.length ?? 0;
const todo = rows.filter((r) => r.seq > have);
console.log(`on Morse ${MORSE.network}, collection "${MORSE.collection}": ${have} of them${entry ? ` (entry ${entry.id})` : ""}; to publish: ${todo.length}`);

if (defaultUpload() === "relay" && todo.length) {
  // The agent pays: say what it costs and what it holds before anything is sent.
  const { client } = morseClients();
  const walrus = new WalrusClient({ network: MORSE.network, suiClient: client as never });
  let wal = 0;
  for (const r of todo) wal += Number((await walrus.storageCost(new TextEncoder().encode(r.record).length, MORSE.epochs)).totalCost) / 1e9;
  const bal = await client.core.listBalances({ owner: agent });
  const held = (suffix: string) => Number(bal.balances.find((b) => b.coinType.endsWith(suffix))?.balance ?? 0) / 1e9;
  const sui = todo.length * 0.02; // relay tip (about 0.003) plus gas and object storage for three transactions, rounded up
  console.log(`\nagent ${agent}`);
  console.log(`  holds   ${held("::wal::WAL")} WAL, ${held("::sui::SUI")} SUI`);
  console.log(`  cost    about ${wal.toFixed(3)} WAL (storage for ${MORSE.epochs} epochs) and up to ${sui.toFixed(2)} SUI (relay tip and gas) for ${todo.length} record(s)`);
  if (mainnet && !yes) {
    console.log("\nNothing was sent. Run again with --yes to publish them (real WAL and SUI).");
    process.exit(0);
  }
  if (held("::wal::WAL") < wal || held("::sui::SUI") < sui) throw new Error("the agent key does not hold enough for this; fund it first");
}

for (const r of todo.length ? rows : []) {
  const p = await publisher.publish({ org, seq: r.seq, record: r.record, hash: r.hash });
  console.log(
    `seq ${p.seq} -> entry ${p.entryId} rev ${p.revisionId}`,
    p.reused ? "(already on Morse)" : `blob ${p.blobId} ${links.suiTx(p.digest!)}`,
  );
}
if (!todo.length) console.log("Nothing to publish.");
