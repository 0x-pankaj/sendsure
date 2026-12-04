// SUI and WAL left on SendSure's two Sui testnet keys (owner and agent). The agent pays Sui gas per decision.
import { SuiGrpcClient } from "@mysten/sui/grpc";
import { MORSE } from "../src";
const c = new SuiGrpcClient({ network: "testnet", baseUrl: MORSE.suiRpcUrl });
for (const [who, owner] of [["owner", MORSE.ownerAddress], ["agent", MORSE.agentAddress]] as const) {
  const b = await c.core.listBalances({ owner });
  console.log(who, owner, b.balances.map((x) => `${x.coinType.split("::").pop()} ${(Number(x.balance) / 1e9).toFixed(4)}`).join(", "));
}
