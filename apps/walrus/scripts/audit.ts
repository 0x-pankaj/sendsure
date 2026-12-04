// The auditor's check of a sealed business: decrypt every record with the auditor's own Sui key, then run the
// same analyze() as for a public log (hash chain, anchors, every payment carries a decision's hash), and check
// each decrypted record against its public pointer.
//   AUDITOR_SUI_KEY_FILE=... tsx scripts/audit.ts <org>
import { readFileSync } from "node:fs";
import { auditSealed } from "../src";

const org = process.argv[2];
if (!org) throw new Error("usage: tsx scripts/audit.ts <org>");
const r = await auditSealed(org, readFileSync(process.env.AUDITOR_SUI_KEY_FILE!, "utf8").trim());
console.log(`${r.verified ? "VERIFIED (auditor)" : "NOT VERIFIED"}  ${org}: ${r.revisions.length} decrypted decisions, chain ${r.intact ? "intact" : "broken"}, ${r.paymentsVerified}/${r.payments} payments matched, anchor ${r.anchor ? `#${r.anchor.number} = decision ${r.anchor.decision}` : "none"}`);
for (const p of r.problems) console.log(`  ! ${p}`);
for (const rev of r.revisions) {
  const f = (rev.record?.final ?? {}) as { action?: string; reason?: string };
  console.log(`  #${rev.seq} ${rev.linked ? "linked" : "NOT LINKED"} ${f.action}: ${String(f.reason ?? "").slice(0, 100)}`);
}
process.exit(r.verified ? 0 : 1);
