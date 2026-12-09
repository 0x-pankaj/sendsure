// Daily check until judging: is everything a judge might touch still green?
//   tsx scripts/health.ts        (exit 1 if anything needs attention)
// - both sites answer, the testnet indexer is near the chain head
// - every business on Morse verifies, except the deliberate orphan demo (which must stay NOT verified)
// - the agent's Sui key has gas for receipts (~0.0026 SUI per decision)
import { SuiGrpcClient } from "@mysten/sui/grpc";
import { createPublicClient, erc20Abi, http, type Address } from "viem";
import { arcTestnet, deployment, mandateAbi } from "@sendsure/chain";
import { MORSE, checkSealedPublic, listBusinesses, verifyOrg } from "../src";

const ORPHAN_DEMO = "0xb2c01e3bd1ec92d7067b41b448759f00cba59dd8";
const TRY_DEMO = "0xf5320255eEB4f02cd7Cb2966aCe2a76ED4b0E339" as Address; // the business /try pays from
const SEALED_DEMO = "0x1e06090b67C51C51E6A8E498300F4FC9fE80d498";
const problems: string[] = [];
const ok = (m: string) => console.log(`ok    ${m}`);
const bad = (m: string) => (problems.push(m), console.log(`FAIL  ${m}`));

const status = (await fetch("https://sendsure.0xpankaj.workers.dev/api/status").then((r) => r.json()).catch(() => null)) as {
  commit?: string;
  indexer?: { behindBlocks?: number };
} | null;
if (!status) bad("sendsure.0xpankaj.workers.dev/api/status does not answer");
else if ((status.indexer?.behindBlocks ?? 1e9) > 2000) bad(`testnet indexer is ${status.indexer?.behindBlocks} blocks behind`);
else ok(`testnet app ${status.commit}, indexer ${status.indexer?.behindBlocks} blocks behind`);

const page = await fetch("https://sendsure-walrus.0xpankaj.workers.dev/").then((r) => r.status).catch(() => 0);
page === 200 ? ok("verifier page answers") : bad(`verifier page answered ${page}`);

const sui = new SuiGrpcClient({ network: "testnet", baseUrl: MORSE.suiRpcUrl });
const bal = await sui.core.listBalances({ owner: MORSE.agentAddress });
const gas = Number(bal.balances.find((b) => b.coinType.endsWith("::sui::SUI"))?.balance ?? 0) / 1e9;
gas >= 0.3 ? ok(`agent Sui key: ${gas.toFixed(3)} SUI (~${Math.floor(gas / 0.0026)} more decisions)`) : bad(`agent Sui key low: ${gas.toFixed(3)} SUI (top up with the faucet solver)`);

// /try pays 0.05 USDC a time from the demo treasury, inside the allowance it gave the Mandate.
const arc = createPublicClient({ chain: arcTestnet, transport: http("https://rpc.blockdaemon.testnet.arc.io") });
const treasury = await arc.readContract({ address: TRY_DEMO, abi: mandateAbi, functionName: "treasury" });
const usdcToken = { address: deployment.usdc as Address, abi: erc20Abi } as const;
const [tBal, tAllow] = await Promise.all([
  arc.readContract({ ...usdcToken, functionName: "balanceOf", args: [treasury] }),
  arc.readContract({ ...usdcToken, functionName: "allowance", args: [treasury, TRY_DEMO] }),
]);
const runway = Math.floor(Number(tBal < tAllow ? tBal : tAllow) / 50_000);
runway >= 20 ? ok(`/try treasury: ${runway} more demo payments (balance ${Number(tBal) / 1e6}, allowance ${Number(tAllow) / 1e6} USDC)`) : bad(`/try treasury low: ${runway} demo payments left (scripts/_topup-demo.ts)`);

const sealed = await checkSealedPublic(SEALED_DEMO).catch((e: unknown) => ({ sealedOk: false, problems: [String(e).slice(0, 120)], pointers: [] }) as never);
sealed.sealedOk ? ok(`sealed business ${SEALED_DEMO.slice(0, 10)}…: ${sealed.pointers.length} sealed records, public check holds`) : bad(`sealed business: ${sealed.problems.join(" ")}`);

for (const b of await listBusinesses()) {
  const r = await verifyOrg(b.org).catch((e: unknown) => ({ verified: false, problems: [String(e).slice(0, 120)], revisions: [], payments: 0 }) as never);
  const isDemo = b.org.toLowerCase() === ORPHAN_DEMO;
  const line = `${b.org.slice(0, 10)}… entry ${b.entryId}: ${r.revisions.length} decisions, ${r.payments} payments`;
  if (isDemo) (!r.verified ? ok(`${line}: orphan demo still caught`) : bad(`${line}: the orphan demo verifies?`));
  else r.verified ? ok(`${line}: verified`) : bad(`${line}: ${r.problems.join(" ")}`);
}
console.log(problems.length ? `\n${problems.length} problem(s)` : "\nall green");
process.exit(problems.length ? 1 : 0);
