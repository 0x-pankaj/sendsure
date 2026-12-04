// Publishes a business's existing decision log to Walrus through Morse, oldest first. Safe to re-run: decisions
// already on Morse are checked and skipped.
//
//   AGENT_SUI_KEY_FILE=~/.config/sendsure-walrus/testnet-agent-sui.key \
//     tsx scripts/backfill.ts <org> [--remote]      # reads the log from D1 with wrangler
//
// Only for sandbox and first-party test businesses: Walrus is public, and a record carries payout addresses,
// amounts and the model's reasoning.
//
// Run it only while the sendsure-walrus Worker is not writing the same business (its Durable Object keeps going
// after a dropped /api/publish call): two writers can race. publish() re-checks the entry before it registers a
// revision, and Sui rejects two transactions built on the same PublisherCap version, but don't lean on that.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { DecisionPublisher, hashRecord } from "../src";
import type { Hex } from "viem";

const org = process.argv[2];
if (!org || !/^0x[0-9a-fA-F]{40}$/.test(org)) throw new Error("usage: tsx scripts/backfill.ts <org>");

const out = execFileSync(
  "npx",
  ["wrangler", "d1", "execute", "sendsure", "--remote", "--json", "--command", `SELECT seq, record, hash FROM decisions WHERE org = '${org}' ORDER BY seq`],
  { cwd: new URL("../../web", import.meta.url).pathname, encoding: "utf8", env: { ...process.env } },
);
const rows = (JSON.parse(out.slice(out.indexOf("["))) as { results: { seq: number; record: string; hash: Hex }[] }[])[0]!.results;
console.log(`${org}: ${rows.length} decisions in D1`);

const publisher = new DecisionPublisher(readFileSync(process.env.AGENT_SUI_KEY_FILE!, "utf8").trim());
for (const r of rows) {
  if (hashRecord(r.record).hash !== r.hash) throw new Error(`D1 row seq ${r.seq} does not hash to its stored hash`);
  const p = await publisher.publish({ org, seq: r.seq, record: r.record, hash: r.hash });
  console.log(
    `seq ${p.seq} -> entry ${p.entryId} rev ${p.revisionId}`,
    p.reused ? "(already on Morse)" : `blob ${p.blobId} tx ${p.digest}`,
  );
}
