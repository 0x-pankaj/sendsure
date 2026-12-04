// Testnet only: swaps SUI for WAL at Walrus's testnet exchange (what `walrus get-wal` does), so the Morse CLI can pay
// for storage. Usage: SUI_KEY_FILE=~/.config/sendsure-walrus/testnet-sui.key tsx scripts/get-wal.ts [sui=1]
import { readFileSync } from "node:fs";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { SuiGrpcClient } from "@mysten/sui/grpc";
import { Transaction, coinWithBalance } from "@mysten/sui/transactions";

const EXCHANGE = "0xf4d164ea2def5fe07dc573992a029e010dba09b1a8dcbc44c5c2e79567f39073";
const PKG = "0x82593828ed3fcb8c6a235eac9abd0adbe9c5f9bbffa9b1e7a45cdd884481ef9f";
const keypair = Ed25519Keypair.fromSecretKey(readFileSync(process.env.SUI_KEY_FILE!, "utf8").trim());
const me = keypair.getPublicKey().toSuiAddress();
const client = new SuiGrpcClient({ network: "testnet", baseUrl: "https://fullnode.testnet.sui.io:443" });
const mist = BigInt(Math.round(Number(process.argv[2] ?? "1") * 1e9));

const tx = new Transaction();
tx.setSender(me);
const sui = coinWithBalance({ balance: mist });
const wal = tx.moveCall({ target: `${PKG}::wal_exchange::exchange_all_for_wal`, arguments: [tx.object(EXCHANGE), sui] });
tx.transferObjects([wal], me);
const res = await client.signAndExecuteTransaction({ transaction: tx, signer: keypair, include: { effects: true } });
console.log(JSON.stringify(res, (_, v) => (typeof v === "bigint" ? v.toString() : v)).slice(0, 400));
await new Promise((r) => setTimeout(r, 3000));
const b = await client.core.listBalances({ owner: me });
for (const x of b.balances) console.log(x.coinType.split("::").pop(), x.balance);
