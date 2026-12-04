// Checks an Arc testnet transaction against SendSure's decision log on Walrus. Needs no key, no SendSure server
// and no database: only Arc's public RPC, a Sui fullnode and a Walrus aggregator.
//
//   tsx scripts/verify.ts <arc tx hash>      (ARC_RPC_URL=... to use another Arc RPC)
import type { Hex } from "viem";
import { links, verifyArcTx } from "../src";

const tx = process.argv[2] as Hex | undefined;
if (!tx || !/^0x[0-9a-fA-F]{64}$/.test(tx)) throw new Error("usage: tsx scripts/verify.ts <arc tx hash>");

const r = await verifyArcTx(tx, { arcRpcUrl: process.env.ARC_RPC_URL });
console.log(`Arc tx ${tx} (block ${r.block})\n  ${r.arcUrl}`);
for (const o of r.orgs) {
  console.log(`\nBusiness ${o.org}: Morse entry ${o.entryId ?? "none"} in "${r.morse.collection}", ${o.revisions.length} revisions, chain ${o.intact ? "intact" : "BROKEN"}`);
}
for (const e of r.events) {
  const m = e.match;
  console.log(`\n${e.verified ? "VERIFIED" : "NOT VERIFIED"}  ${e.name}${e.amount ? ` ${Number(e.amount) / 1e6} USDC to ${e.payout}` : ""}`);
  console.log(`  decision hash on Arc   ${e.decisionHash}`);
  if (!m) {
    console.log("  no Walrus revision hashes to it");
    continue;
  }
  console.log(`  Morse revision         entry ${r.orgs.find((o) => o.org.toLowerCase() === e.org.toLowerCase())?.entryId} rev ${m.revisionId} (decision seq ${m.seq}), written by ${m.author}`);
  console.log(`  recomputed from Walrus ${m.hash}`);
  if (m.blobId) console.log(`  Walrus blob            ${links.walrusBlob(m.blobId)}`);
  const rec = m.record as Record<string, unknown> | null;
  const final = rec?.final as { action?: string; reason?: string } | undefined;
  if (final) console.log(`  agent said             ${final.action}: ${String(final.reason).slice(0, 160)}`);
}
console.log(`\n${r.verified ? "Every event in this transaction matches a decision on Walrus." : "Some events could not be matched."}`);
process.exit(r.verified ? 0 : 1);
