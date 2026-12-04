// Testnet only: sends SUI (and optionally WAL) from one key to an address. Usage: tsx scripts/fund.ts <to> <sui> [wal]
import { readFileSync } from "node:fs";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { SuiGrpcClient } from "@mysten/sui/grpc";
import { Transaction, coinWithBalance } from "@mysten/sui/transactions";
const WAL = "0x8270feb7375eee355e64fdb69c50abb6b5f9393a722883c1cf45f8e26048810a::wal::WAL";
const keypair = Ed25519Keypair.fromSecretKey(readFileSync(process.env.SUI_KEY_FILE!, "utf8").trim());
const client = new SuiGrpcClient({ network: "testnet", baseUrl: "https://fullnode.testnet.sui.io:443" });
const [to, sui, wal] = process.argv.slice(2);
const tx = new Transaction();
tx.setSender(keypair.getPublicKey().toSuiAddress());
const coins = [coinWithBalance({ balance: BigInt(Math.round(Number(sui) * 1e9)) })];
if (wal) coins.push(coinWithBalance({ type: process.env.WAL_TYPE ?? WAL, balance: BigInt(Math.round(Number(wal) * 1e9)) }));
tx.transferObjects(coins, to!);
const res = await client.signAndExecuteTransaction({ transaction: tx, signer: keypair });
console.log(res.$kind, (res as { Transaction?: { digest: string } }).Transaction?.digest);
