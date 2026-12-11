// Sends SUI from the agent key to the owner key of the current network, so the owner can pay the gas of
// scripts/setup-publication.ts when only one address was funded.
//
//   SENDSURE_NETWORK=mainnet tsx scripts/send-sui.ts                 # shows balances and the plan; sends nothing
//   SENDSURE_NETWORK=mainnet tsx scripts/send-sui.ts --yes           # sends 0.15 SUI, agent -> owner
//   --amount <SUI>     default 0.15
//   --from-key <file>  default ~/.config/sendsure-walrus/<network>-agent-sui.key
//   --to <address>     default the network's owner address in src/config.ts
// On mainnet this moves real SUI and never runs without --yes.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { Transaction } from "@mysten/sui/transactions";
import { MORSE, links, morseClients } from "../src";

const arg = (name: string) => (process.argv.includes(`--${name}`) ? process.argv[process.argv.indexOf(`--${name}`) + 1] : undefined);
const yes = process.argv.includes("--yes");
const amount = Number(arg("amount") ?? "0.15");
if (!(amount > 0 && amount <= 5)) throw new Error("--amount must be between 0 and 5 SUI");
const kp = Ed25519Keypair.fromSecretKey(readFileSync(arg("from-key") ?? `${homedir()}/.config/sendsure-walrus/${MORSE.network}-agent-sui.key`, "utf8").trim());
const from = kp.toSuiAddress();
const to = arg("to") ?? MORSE.ownerAddress;
if (!/^0x[0-9a-f]{64}$/.test(to)) throw new Error("--to must be a Sui address");

const { client } = morseClients();
const sui = async (who: string) => Number((await client.core.listBalances({ owner: who })).balances.find((b) => b.coinType.endsWith("::sui::SUI"))?.balance ?? 0) / 1e9;
const [a, b] = [await sui(from), await sui(to)];
console.log(`network  ${MORSE.network}${MORSE.network === "mainnet" ? "  (REAL SUI)" : ""}`);
console.log(`from     ${from}   ${a} SUI`);
console.log(`to       ${to}   ${b} SUI`);
console.log(`send     ${amount} SUI (plus a little gas)`);
if (!yes) {
  console.log("\nNothing was sent. Run again with --yes to send it.");
  process.exit(0);
}
if (a < amount + 0.01) throw new Error(`the sender holds ${a} SUI; not enough to send ${amount}`);

const tx = new Transaction();
const [coin] = tx.splitCoins(tx.gas, [BigInt(Math.round(amount * 1e9))]);
tx.transferObjects([coin!], to);
const res = (await client.signAndExecuteTransaction({ transaction: tx, signer: kp })) as unknown as Record<string, { digest?: string } | string | undefined>;
const digest = typeof res.digest === "string" ? res.digest : ((res.Transaction ?? res.transaction) as { digest?: string } | undefined)?.digest;
if (digest) await client.waitForTransaction({ digest }).catch(() => undefined);
console.log(`\nsent: ${digest ? links.suiTx(digest) : JSON.stringify(res).slice(0, 200)}`);
console.log(`now      from ${await sui(from)} SUI, to ${await sui(to)} SUI`);
