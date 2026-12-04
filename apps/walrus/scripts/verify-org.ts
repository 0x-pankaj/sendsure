// Checks every decision of one business on Walrus against everything Arc has for it.
//   tsx scripts/verify-org.ts <org>      (or --all: every business on Morse)
import { links, listBusinesses, verifyOrg } from "../src";

const arg = process.argv[2];
if (!arg) throw new Error("usage: tsx scripts/verify-org.ts <org> | --all");
const orgs = arg === "--all" ? (await listBusinesses()).map((b) => b.org) : [arg];
let bad = 0;
for (const org of orgs) {
  const r = await verifyOrg(org, { onProgress: orgs.length > 1 ? undefined : (step, d) => console.log(`  [${step}] ${d}`) });
  console.log(`\n${r.verified ? "VERIFIED" : "NOT VERIFIED"}  ${org}: Morse entry ${r.entryId}, ${r.revisions.length} decisions on Walrus, ${r.paymentsVerified}/${r.payments} payments matched (${r.paymentsReceiptedFirst} written to Walrus before paying), anchor ${r.anchor ? `#${r.anchor.number} ${r.anchor.onWalrus ? `= decision ${r.anchor.decision}` : "NOT on Walrus"}` : "none"} (events from ${r.eventsFrom})`);
  for (const p of r.problems) console.log(`  ! ${p}`);
  if (!r.verified) bad++;
  if (orgs.length > 1) continue;
  for (const rev of r.revisions) {
    const final = (rev.record?.final ?? {}) as { action?: string; reason?: string };
    console.log(`\n#${rev.seq ?? rev.revisionId + 1} ${rev.linked ? "linked" : "NOT LINKED"}  ${final.action}: ${String(final.reason ?? rev.error).slice(0, 120)}`);
    if (rev.blobId) console.log(`   walrus ${links.walrusBlob(rev.blobId)}`);
    for (const e of r.arc[rev.revisionId] ?? []) console.log(`   arc    ${e.name}${e.amount ? ` ${Number(e.amount) / 1e6} USDC` : ""}  ${e.url}`);
  }
}
process.exit(bad ? 1 : 0);
