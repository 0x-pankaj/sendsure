// Checks an Arc testnet transaction against SendSure's decision log on Walrus. Needs no key, no SendSure server
// and no database: only Arc's public RPC and explorer, a Sui fullnode and a Walrus aggregator.
//
//   tsx scripts/verify.ts <arc tx hash>
import type { Hex } from "viem";
import { links, verifyArcTx } from "../src";

const tx = process.argv[2] as Hex | undefined;
if (!tx || !/^0x[0-9a-fA-F]{64}$/.test(tx)) throw new Error("usage: tsx scripts/verify.ts <arc tx hash>");

const r = await verifyArcTx(tx, { onProgress: (step, d) => console.log(`  [${step}] ${d}`) });
console.log(`\nArc tx ${tx} (block ${r.block})\n  ${r.arcUrl}`);
if (r.log) console.log(`Business ${r.org}: Morse entry ${r.log.entryId}, ${r.log.revisions.length} decisions, chain ${r.log.intact ? "intact" : "BROKEN"}`);
for (const e of r.events) {
  const m = e.match;
  console.log(`\n${e.verified ? "VERIFIED" : "NOT VERIFIED"}  ${e.name}${e.amount ? ` ${Number(e.amount) / 1e6} USDC to ${e.payout}` : ""}`);
  console.log(`  hash on Arc            ${e.hash}`);
  if (!m) {
    console.log("  no Walrus revision hashes to it");
    continue;
  }
  console.log(`  Morse revision         entry ${r.log?.entryId} rev ${m.revisionId} (decision ${m.seq}), written by ${m.author}`);
  console.log(`  recomputed from Walrus ${m.hash}`);
  if (m.blobId) console.log(`  Walrus blob            ${links.walrusBlob(m.blobId)}`);
  const final = (m.record?.final ?? {}) as { action?: string; reason?: string };
  if (final.action) console.log(`  agent decided          ${final.action}: ${String(final.reason).slice(0, 160)}`);
}
console.log(`\n${r.verified ? "Every SendSure event in this transaction matches a decision on Walrus." : "Some events could not be matched."}`);
process.exit(r.verified ? 0 : 1);
