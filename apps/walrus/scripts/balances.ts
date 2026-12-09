// What the owner and agent Sui keys hold on the current network (read-only).
//   tsx scripts/balances.ts                              # testnet
//   SENDSURE_NETWORK=mainnet tsx scripts/balances.ts     # mainnet
import { SuiGrpcClient } from "@mysten/sui/grpc";
import { MORSE } from "../src";

const c = new SuiGrpcClient({ network: MORSE.network, baseUrl: MORSE.suiRpcUrl });
console.log(`Sui ${MORSE.network}`);
for (const [who, address] of [["owner", MORSE.ownerAddress], ["agent", MORSE.agentAddress]] as const) {
  const b = await c.core.listBalances({ owner: address });
  const held = b.balances.map((x) => `${Number(x.balance) / 1e9} ${x.coinType.split("::").pop()}`).join(", ") || "nothing";
  console.log(`  ${who}  ${address}  ${held}`);
}
