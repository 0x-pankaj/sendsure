// Turns sealed mode on for a business, or changes its auditors. From then on the agent writes that business's
// decisions to Walrus encrypted (one Morse recipient file each), readable only by the auditors listed here.
//   OWNER_SUI_KEY_FILE=~/.config/sendsure-walrus/testnet-sui.key AGENT_SUI_KEY_FILE=~/.config/sendsure-walrus/testnet-agent-sui.key \
//     tsx scripts/sealed-business.ts <org> [--auditor <sui address>]...
// The config is written with the owner key (a public entry in "sealed-config"); access to files already written
// is added or removed with the agent key, which owns them. Removing an auditor stops their next decrypt.
// Testnet only, and only for test businesses: Seal and Walrus here are testnet services.
import { readFileSync } from "node:fs";
import { toPublisherCapId } from "@arcadiasystems/morse-sdk";
import { SealedPublisher, ensureSealedCollections, links, readSealedConfig, writeSealedConfig } from "../src";

const OWNER_PUBLISHER_CAP = toPublisherCapId("0x53d0de9b4aaad096ed0313923927e3464f27eb65794df885a2d92596d24dff1f");
const [org, ...rest] = process.argv.slice(2);
if (!org || !/^0x[0-9a-fA-F]{40}$/.test(org)) throw new Error("usage: tsx scripts/sealed-business.ts <org> [--auditor <sui address>]...");
const auditors = rest.flatMap((a, i) => (rest[i - 1] === "--auditor" ? [a] : []));
const ownerKey = readFileSync(process.env.OWNER_SUI_KEY_FILE!, "utf8").trim();

for (const m of await ensureSealedCollections(ownerKey, OWNER_PUBLISHER_CAP)) console.log("created collection", m);
const before = await readSealedConfig(org);
const w = await writeSealedConfig(ownerKey, OWNER_PUBLISHER_CAP, org, auditors);
console.log(`sealed mode ${before ? "updated" : "on"} for ${org}: auditors [${auditors.join(", ")}] (${links.suiTx(w.digest)})`);
const agent = new SealedPublisher(readFileSync(process.env.AGENT_SUI_KEY_FILE!, "utf8").trim());
for (const a of auditors) {
  const txs = await agent.setMember(org, a, true);
  if (txs.length) console.log(`  ${a}: added to ${txs.length} existing file(s)`);
}
for (const a of before?.auditors ?? []) {
  if (auditors.some((x) => x.toLowerCase() === a.toLowerCase())) continue;
  const txs = await agent.setMember(org, a, false);
  console.log(`  ${a}: removed from ${txs.length} file(s); their next decrypt is refused`);
}
