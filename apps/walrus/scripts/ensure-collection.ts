// Creates a collection in the current network's publication if it does not exist yet (signed by the owner key).
//   tsx scripts/ensure-collection.ts arc-mainnet --owner-cap <the owner's PublisherCap id>
// Used once for "arc-mainnet": the records behind Arc mainnet payments, kept on Walrus testnet until the mainnet
// Sui key is funded (see src/config.ts).
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { KeypairAdapter, createCollection } from "@arcadiasystems/morse-sdk";
import { MORSE, links, morse, morseClients } from "../src";

const name = process.argv[2];
const cap = process.argv.includes("--owner-cap") ? process.argv[process.argv.indexOf("--owner-cap") + 1] : undefined;
if (!name || !cap) throw new Error("usage: tsx scripts/ensure-collection.ts <name> --owner-cap <publisherCapId>");
if (MORSE.network === "mainnet" && !process.argv.includes("--yes")) throw new Error("mainnet spends real SUI: add --yes");

const c = morseClients();
const pub = await c.reader.getPublication(MORSE.publicationId);
if (pub.collections.some((x) => x.name === name)) {
  console.log(`collection "${name}" already exists in ${MORSE.publicationId.slice(0, 12)}… on ${MORSE.network}`);
} else {
  const key = readFileSync(`${homedir()}/.config/sendsure-walrus/${MORSE.network}-sui.key`, "utf8").trim();
  const r = await createCollection(KeypairAdapter.fromSecretKey(key, c.client), morse, { publicationId: MORSE.publicationId, publisherCapId: cap as never, name, storageMode: "blob" as never });
  console.log(`created collection "${name}" on ${MORSE.network}: ${links.suiTx(r.digest)}`);
}
