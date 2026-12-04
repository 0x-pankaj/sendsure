// Checks every decision of one business on Walrus and finds the Arc events that carry each decision's hash.
//   tsx scripts/verify-org.ts <org>
import { links, verifyOrg } from "../src";

const org = process.argv[2];
if (!org) throw new Error("usage: tsx scripts/verify-org.ts <org>");
const r = await verifyOrg(org, { onProgress: (step, d) => console.log(`  [${step}] ${d}`) });
console.log(`Business ${org}: Morse entry ${r.entryId}, ${r.revisions.length} decisions on Walrus, chain ${r.intact ? "intact" : "BROKEN"}`);
for (const rev of r.revisions) {
  const final = (rev.record?.final ?? {}) as { action?: string; reason?: string };
  console.log(`\n#${rev.seq} ${rev.linked ? "linked" : "NOT LINKED"}  ${final.action}: ${String(final.reason ?? rev.error).slice(0, 120)}`);
  if (rev.blobId) console.log(`   walrus ${links.walrusBlob(rev.blobId)}`);
  for (const e of r.arc[rev.revisionId] ?? []) console.log(`   arc    ${e.name}${e.amount ? ` ${Number(e.amount) / 1e6} USDC` : ""}  ${e.url}`);
}
console.log(`\n${r.paymentsVerified} payment(s) on Arc match a decision on Walrus.`);
