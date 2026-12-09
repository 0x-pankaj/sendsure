// Creates the Morse publication for a network, once: the publication, its "decisions" collection, and a
// PublisherCap for the agent. Signed by the OWNER key, which then holds the OwnerCap (and can revoke the agent).
//
//   SENDSURE_NETWORK=mainnet tsx scripts/setup-publication.ts          # shows the plan and balances; spends nothing
//   SENDSURE_NETWORK=mainnet tsx scripts/setup-publication.ts --yes    # sends the three transactions
//
// On mainnet this spends real SUI from the owner key (gas and object storage, well under 0.1 SUI). It never runs
// without --yes. A run that stopped half-way picks up from its state file.
//   --slug <slug>     default: the slug in src/config.ts ("sendsure")
//   --agent <addr>    default: the network's agent address in src/config.ts
//   --owner-key <f>   default: ~/.config/sendsure-walrus/<network>-sui.key (testnet: testnet-sui.key)
// Rehearsal on testnet: --slug sendsure-rehearsal --agent <any address>
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { KeypairAdapter, createCollection, createPublication, issuePublisherCap, toSuiAddress } from "@arcadiasystems/morse-sdk";
import { MORSE, links, morse, morseClients } from "../src";

const arg = (name: string) => (process.argv.includes(`--${name}`) ? process.argv[process.argv.indexOf(`--${name}`) + 1] : undefined);
const yes = process.argv.includes("--yes");
const slug = arg("slug") ?? MORSE.slug;
const agent = arg("agent") ?? MORSE.agentAddress;
const keyFile = arg("owner-key") ?? `${homedir()}/.config/sendsure-walrus/${MORSE.network}-sui.key`;
const stateFile = `${homedir()}/.config/sendsure-walrus/publication-${MORSE.network}-${slug}.json`;

const ownerKey = readFileSync(keyFile, "utf8").trim();
const owner = Ed25519Keypair.fromSecretKey(ownerKey).toSuiAddress();
const { client } = morseClients();
const sui = async (who: string) => {
  const b = await client.core.listBalances({ owner: who });
  return Number(b.balances.find((x) => x.coinType.endsWith("::sui::SUI"))?.balance ?? 0) / 1e9;
};

type State = { publicationId?: string; ownerCapId?: string; ownerPublisherCapId?: string; collection?: boolean; agentPublisherCapId?: string; agent?: string; txs: string[] };
const st: State = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : { txs: [] };
const save = () => (mkdirSync(`${homedir()}/.config/sendsure-walrus`, { recursive: true }), writeFileSync(stateFile, JSON.stringify(st, null, 1), { mode: 0o600 }));

const before = await sui(owner);
console.log(`network      ${MORSE.network}${MORSE.network === "mainnet" ? "  (REAL SUI)" : ""}`);
console.log(`owner        ${owner}   ${before} SUI`);
console.log(`agent        ${agent}`);
console.log(`publication  "${slug}", collection "${MORSE.collection}"`);
const steps = [
  [!st.publicationId, `create the publication "${slug}" (the owner gets the OwnerCap and its own PublisherCap)`],
  [!st.collection, `create the collection "${MORSE.collection}"`],
  [!st.agentPublisherCapId, `issue a PublisherCap to the agent ${agent.slice(0, 10)}…`],
] as const;
const todo = steps.filter(([need]) => need);
if (!todo.length) console.log("\nNothing to do: the publication is set up.");
else {
  console.log(`\n${todo.length} transaction(s) to send from the owner key:`);
  for (const [, what] of todo) console.log(`  - ${what}`);
  console.log("Cost: gas and object storage only, well under 0.1 SUI in total. No WAL.");
}
if (todo.length && !yes) {
  console.log("\nNothing was sent. Run again with --yes to send them.");
  process.exit(0);
}
if (todo.length && before < 0.1) throw new Error(`the owner has ${before} SUI; send it at least 0.1 SUI first`);

const adapter = KeypairAdapter.fromSecretKey(ownerKey, client);
if (!st.publicationId) {
  const p = await createPublication(adapter, morse, { name: "SendSure decision log", slug });
  Object.assign(st, { publicationId: p.publicationId, ownerCapId: p.ownerCapId, ownerPublisherCapId: p.publisherCapId });
  st.txs.push(p.digest);
  save();
  console.log(`publication ${p.publicationId}  ${links.suiTx(p.digest)}`);
}
if (!st.collection) {
  const c = await createCollection(adapter, morse, { publicationId: st.publicationId as never, publisherCapId: st.ownerPublisherCapId as never, name: MORSE.collection, storageMode: "blob" as never });
  st.collection = true;
  st.txs.push(c.digest);
  save();
  console.log(`collection "${MORSE.collection}"  ${links.suiTx(c.digest)}`);
}
if (!st.agentPublisherCapId) {
  const i = await issuePublisherCap(adapter, morse, { publicationId: st.publicationId as never, ownerCapId: st.ownerCapId as never, holder: toSuiAddress(agent) });
  Object.assign(st, { agentPublisherCapId: i.publisherCapId, agent });
  st.txs.push(i.digest);
  save();
  console.log(`agent PublisherCap ${i.publisherCapId}  ${links.suiTx(i.digest)}`);
}
const after = await sui(owner);
console.log(`\nDone. Spent ${(before - after).toFixed(6)} SUI. State: ${stateFile}`);
console.log(`For src/config.ts (${MORSE.network}):`);
console.log(`  publicationId        ${st.publicationId}`);
console.log(`  agentPublisherCapId  ${st.agentPublisherCapId}`);
console.log(`  (owner: OwnerCap ${st.ownerCapId}, PublisherCap ${st.ownerPublisherCapId})`);
