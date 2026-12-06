// "No Walrus receipt, no payment" is a rule in SendSure's agent (apps/web/lib/agent.ts), not in the Mandate on Arc:
// any key the business authorized can still call settle() directly. This run does exactly that, on a fresh
// SANDBOX business with throwaway keys, to show the verifier catches it:
//   1. a normal agent decision (escalate), written to Walrus through Morse as usual
//   2. the owner co-signs the claim
//   3. the server agent key calls Mandate.settle() itself, bypassing SendSure, with a decision hash that is in no log
//   4. apps/walrus verifyOrg(): the payment on Arc is an orphan (no decision on Walrus), so the business is NOT verified
// First-party test. Not traction.
//   pnpm tsx scripts/walrus-orphan-demo.ts --base https://sendsure.0xpankaj.workers.dev
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createPublicClient, createWalletClient, http, keccak256, parseEther, parseEventLogs, toHex, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  DEFAULT_CAPS,
  DEFAULT_CHANGE_COOLDOWN_SECONDS,
  DEFAULT_PERIOD_SECONDS,
  arcTestnet,
  bindTypedData,
  claimTypes,
  createOrgMessage,
  deployment,
  explorerTx,
  inviteBatchHash,
  mandateAbi,
  mandateDomain,
  openInvitesMessage,
  permitTypedData,
  randomBytes32,
  usdc,
  usdcPermitAbi,
  type Claim,
  type OrgRules,
} from "@sendsure/chain";
import { verifyOrg } from "@sendsure/walrus";
import { arg, loadEnv, need } from "./lib/env";
import { api, bindMessage, check, failed, postRelay, signInAs, withChecks } from "./lib/relay";

loadEnv();
const base = arg("base", "http://localhost:3000")!;
const client = createPublicClient({ chain: arcTestnet, transport: http() });
const now = () => BigInt(Math.floor(Date.now() / 1000));
const USDC = deployment.usdc as Address;

// 1. Org, funded treasury, budget, bound payee (as in e2e-agent.ts).
const owner = privateKeyToAccount(generatePrivateKey());
const rules: OrgRules = { owner: owner.address, approvers: [owner.address], caps: DEFAULT_CAPS, periodLength: DEFAULT_PERIOD_SECONDS, changeCooldown: DEFAULT_CHANGE_COOLDOWN_SECONDS, sandbox: true };
const vu = now() + 1800n;
const created = await api(base, "/api/org/create", { body: { ...rules, validUntil: vu, signature: await owner.signMessage({ message: createOrgMessage(rules, vu) }) } });
const org = created.body.org as Address;
const funder = createWalletClient({ account: privateKeyToAccount(need("DEPLOYER_PRIVATE_KEY") as Hex), chain: arcTestnet, transport: http() });
await client.waitForTransactionReceipt({ hash: await funder.sendTransaction({ to: owner.address, value: parseEther("0.5") }) });
const pn = await client.readContract({ address: USDC, abi: usdcPermitAbi, functionName: "nonces", args: [owner.address] });
const permit = { owner: owner.address, spender: org, value: usdc(10), nonce: pn, deadline: now() + 1800n };
await api(base, "/api/org/budget", { body: { ...permit, signature: await owner.signTypedData(permitTypedData(permit)) } });
const payeeRef = randomBytes32();
const ivu = now() + 600n;
await api(base, "/api/org/invites", { body: { org, payeeRefs: [payeeRef], validUntil: ivu, signature: await owner.signMessage({ message: openInvitesMessage(org, inviteBatchHash([payeeRef]), 1, ivu) }) } });
const payee = privateKeyToAccount(generatePrivateKey());
const bm = bindMessage(org, payeeRef, payee.address);
const bound = await postRelay(base, "bind", { ...bm, signature: await payee.signTypedData(bindTypedData(bm)) });
check(created.status === 200 && bound.status === 200, `sandbox business ${org} created, funded, budgeted; payee bound`);

const payeeToken = await signInAs(base, payee);
const ownerToken = await signInAs(base, owner);
const prep = await api(base, "/api/claims/prepare", { token: payeeToken, body: { org, payeeRef, invoiceRef: "INV-ORPHAN" } });
const claim: Claim = { payeeRef, token: prep.body.token, amount: usdc("0.1"), refHash: prep.body.refHash, periodStart: now() - 7n * 86_400n, periodEnd: now(), nonce: BigInt(prep.body.nonce), validUntil: BigInt(prep.body.validUntil) };
const payeeSig = await payee.signTypedData({ domain: mandateDomain(org), types: claimTypes, primaryType: "Claim", message: claim });
const sent = (await api(base, "/api/claims", { body: { org, claim, invoiceRef: "INV-ORPHAN", description: "Design work, week 49", signature: payeeSig } })).body as { claimId: Hex };

// 1b. A normal run: the agent escalates (first payment to a new address) and writes that decision to Walrus.
const run1 = (await api(base, "/api/agent/run", { token: ownerToken, body: { org } })).body as Record<string, any>;
const d1 = (run1.decisions as any[]).find((d) => d.claimId === sent.claimId);
check(d1?.action === "escalate", `agent run: ${d1?.action} (${String(d1?.reason).slice(0, 80)}), decision ${d1?.seq} logged`);

// 2. The owner co-signs on-chain.
const claimHex = ((await api(base, `/api/claims?org=${org}`, { token: ownerToken })).body.claims as any[]).find((c) => c.claim_id === sent.claimId)?.claim_hex as Hex;
const ownerWallet = createWalletClient({ account: owner, chain: arcTestnet, transport: http() });
await client.waitForTransactionReceipt({ hash: await ownerWallet.writeContract({ address: org, abi: mandateAbi, functionName: "cosign", args: [claimHex] }) });

// Before the bypass, the business verifies on Walrus.
const before = await verifyOrg(org);
check(before.verified, `before the bypass: verified on Walrus (${before.revisions.length} decision(s), anchor #${before.anchor?.number} = decision ${before.anchor?.decision})`);

// 3. The bypass: the server agent key calls settle() itself, with a hash that is in no decision log.
const fakeHash = keccak256(toHex(`settled outside SendSure ${Date.now()}`));
const agentWallet = createWalletClient({ account: privateKeyToAccount(need("AGENT_PRIVATE_KEY") as Hex), chain: arcTestnet, transport: http() });
const { request } = await client.simulateContract({ account: agentWallet.account, address: org, abi: mandateAbi, functionName: "settle", args: [claimHex, payeeSig, fakeHash] });
const tx = await agentWallet.writeContract(request);
const receipt = await client.waitForTransactionReceipt({ hash: tx });
const settled = parseEventLogs({ abi: mandateAbi, logs: receipt.logs, eventName: "Settled" })[0];
check(!!settled && settled.args.decisionHash === fakeHash, `bypass payment on Arc: Settled ${Number(settled?.args.amount ?? 0n) / 1e6} USDC with a decision hash in no log (${explorerTx(tx)})`);

// 4. The verifier catches it.
const after = await verifyOrg(org);
const orphan = after.orphans.find((e) => e.tx.toLowerCase() === tx.toLowerCase());
check(!after.verified && !!orphan, `after the bypass: NOT verified, the payment is an orphan: ${after.problems.join(" ")}`);

writeFileSync(
  resolve(import.meta.dirname, "../deployments/walrus-orphan-demo.json"),
  `${JSON.stringify(withChecks({ note: "A payment sent around SendSure (settle() called directly by an authorized key, no decision on Walrus) is caught by the Walrus verifier. SANDBOX business, throwaway keys. Not traction.", ranAtUnix: Number(now()), base, org, bypassTx: explorerTx(tx), verifier: `https://sendsure-walrus.0xpankaj.workers.dev/?q=${org}`, problems: after.problems }), null, 2)}\n`,
);
console.log(failed() ? `${failed()} check(s) FAILED` : "all checks passed; written deployments/walrus-orphan-demo.json");
process.exitCode = failed() ? 1 : 0;
