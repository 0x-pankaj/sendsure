// Server only. Gasless payer onboarding: the payer signs, SendSure submits and pays the gas.
//   create org  -> the relayer calls MandateFactory.createMandate (anyone may; the signature is the payer's consent)
//   budget      -> the relayer submits the treasury's USDC permit (EIP-2612)
//   invites     -> SendSure's server agent, an agent of the org, calls Mandate.openSlots
import {
  createWalletClient,
  nonceManager,
  parseEventLogs,
  parseSignature,
  recoverTypedDataAddress,
  verifyMessage,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  IS_MAINNET,
  MAINNET_BETA_MAX_CAPS,
  MAINNET_BETA_MIN_PERIOD,
  ORG_TIER,
  SENDSURE_AGENTS,
  SENDSURE_AGENT_LIST,
  arc,
  createOrgMessage,
  deployment,
  formatUsdc,
  initParams,
  inviteBatchHash,
  mandateAbi,
  mandateFactoryAbi,
  openInvitesMessage,
  payeeRegistryAbi,
  permitTypedData,
  readPayee,
  usdcPermitAbi,
  type CapsInput,
  type OrgRules,
  type PermitMessage,
} from "@sendsure/chain";
import {
  RelayError,
  isBytes32,
  isSignature,
  relayer,
  sendAndWait,
  sendContract,
  serverClient,
  toAddress,
  toObject,
  toRelayError,
  toUint,
  toValidUntil,
  type NothingToSend,
  type RelayKind,
  type RelayResult,
} from "./relayer";
import { getDb } from "./db";
import { indexerTick } from "./indexer";
import { chainLookup, fillCreators, isOwnersOrg, recordRelayedOrg, type TxLookup } from "./orgTrust";
import { claimSignature, releaseSignature } from "./signatures";
import { arcTransport } from "./rpc";

const factory = deployment.mandateFactory as Address;

/** Only contracts SendSure's MandateFactory made. Any other contract could make our keys pay for its calls. */
export const isSendSureOrg = (org: Address): Promise<boolean> =>
  serverClient.readContract({ address: factory, abi: mandateFactoryAbi, functionName: "isMandate", args: [org] }).catch(() => false);
const errorsOnly = <T extends readonly { type: string }[]>(abi: T) => abi.filter((x) => x.type === "error");
/** The factory ABI plus the errors its calls can bubble up, so reverts decode to names. */
const factoryAbiWithErrors = [...mandateFactoryAbi, ...errorsOnly(mandateAbi), ...errorsOnly(payeeRegistryAbi)];
const mandateAbiWithErrors = [...mandateAbi, ...errorsOnly(payeeRegistryAbi)];
const DAY = 86_400n;

// ------------------------------------------------------------------ create org

export interface CreateOrgRequest {
  rules: OrgRules;
  validUntil: bigint;
  signature: Hex;
}

function toCaps(v: unknown): CapsInput {
  const c = toObject(v);
  const caps = {
    orgPeriodCap: toUint(c.orgPeriodCap, 128, "orgPeriodCap"),
    payeePeriodCap: toUint(c.payeePeriodCap, 128, "payeePeriodCap"),
    claimMax: toUint(c.claimMax, 128, "claimMax"),
    coSignThreshold: toUint(c.coSignThreshold, 128, "coSignThreshold"),
  };
  if (caps.orgPeriodCap === 0n || caps.payeePeriodCap === 0n || caps.claimMax === 0n) {
    throw new RelayError(400, "Set a budget above zero.", "BAD_INPUT");
  }
  if (caps.payeePeriodCap > caps.orgPeriodCap || caps.claimMax > caps.payeePeriodCap || caps.coSignThreshold > caps.claimMax) {
    throw new RelayError(
      400,
      "Keep claim max ≤ per-payee budget ≤ total budget, and the co-sign amount ≤ claim max.",
      "BAD_INPUT",
    );
  }
  return caps;
}

/** Mainnet beta (contracts not audited): no sandbox orgs, no caps above the beta ceiling, budgets per 30 days or more. */
export function checkBetaLimits(caps: CapsInput, sandbox: boolean, periodLength: bigint): void {
  if (sandbox) {
    throw new RelayError(400, "The mainnet beta has no test orgs. To try SendSure with test money, use the testnet site.", "BETA_LIMIT");
  }
  if (periodLength < MAINNET_BETA_MIN_PERIOD) {
    throw new RelayError(400, "On the mainnet beta, a budget period is at least 30 days.", "BETA_LIMIT");
  }
  const max = MAINNET_BETA_MAX_CAPS;
  if (
    caps.claimMax > max.claimMax ||
    caps.payeePeriodCap > max.payeePeriodCap ||
    caps.orgPeriodCap > max.orgPeriodCap ||
    caps.coSignThreshold > max.coSignThreshold
  ) {
    throw new RelayError(
      400,
      `The mainnet beta allows at most ${formatUsdc(max.claimMax)} USDC a bill, ${formatUsdc(max.payeePeriodCap)} per payee and ` +
        `${formatUsdc(max.orgPeriodCap)} in all per period, with a person co-signing above ${formatUsdc(max.coSignThreshold)}.`,
      "BETA_LIMIT",
    );
  }
}

/**
 * Mainnet beta: the most an org can let its contract spend, through SendSure. If the unaudited contracts had a
 * bug, this allowance is what could be lost, so it stays at the beta's period budget.
 */
export function checkBetaBudget(value: bigint): void {
  const max = MAINNET_BETA_MAX_CAPS.orgPeriodCap;
  if (value > max) {
    throw new RelayError(400, `The mainnet beta allows a budget of at most ${formatUsdc(max)} USDC.`, "BETA_LIMIT");
  }
}

export function parseCreateOrg(body: unknown, nowSec = Math.floor(Date.now() / 1000)): CreateOrgRequest {
  const b = toObject(body);
  if (!isSignature(b.signature)) throw new RelayError(400, "signature must be 65 bytes of hex.", "BAD_INPUT");
  const owner = toAddress(b.owner, "owner");
  const approvers = Array.isArray(b.approvers) ? b.approvers.map((a, i) => toAddress(a, `approvers[${i}]`)) : [];
  if (approvers.length < 1 || approvers.length > 3) throw new RelayError(400, "Name one to three approvers.", "BAD_INPUT");
  const agents = SENDSURE_AGENT_LIST.map((a) => a.toLowerCase());
  if ([owner, ...approvers].some((a) => agents.includes(a.toLowerCase()))) {
    throw new RelayError(400, "The owner and approvers must be your own addresses, not SendSure's agents.", "BAD_INPUT");
  }
  const periodLength = toUint(b.periodLength, 64, "periodLength");
  const changeCooldown = toUint(b.changeCooldown, 64, "changeCooldown");
  if (periodLength % DAY !== 0n || periodLength < DAY || periodLength > 365n * DAY) {
    throw new RelayError(400, "The budget period must be whole days (1 to 365).", "BAD_INPUT");
  }
  if (changeCooldown % DAY !== 0n || changeCooldown < DAY || changeCooldown > 30n * DAY) {
    throw new RelayError(400, "The address-change wait must be whole days (1 to 30).", "BAD_INPUT");
  }
  if (typeof b.sandbox !== "boolean") throw new RelayError(400, "sandbox must be true or false.", "BAD_INPUT");
  const caps = toCaps(b.caps);
  if (IS_MAINNET) checkBetaLimits(caps, b.sandbox, periodLength);
  return {
    rules: { owner, approvers, caps, periodLength, changeCooldown, sandbox: b.sandbox },
    validUntil: toValidUntil(b.validUntil, nowSec),
    signature: b.signature,
  };
}

export async function verifyCreateOrg(req: CreateOrgRequest): Promise<void> {
  const ok = await verifyMessage({
    address: req.rules.owner,
    message: createOrgMessage(req.rules, req.validUntil),
    signature: req.signature,
  }).catch(() => false);
  if (!ok) throw new RelayError(400, "The owner did not sign these settings.", "BadSignature");
}

export async function submitCreateOrg(req: CreateOrgRequest): Promise<RelayResult> {
  const { rules } = req;
  const wallet = relayer();
  // One org per signature, on every Worker instance: a replayed signature never creates a second org.
  if (!(await claimSignature(req.signature, "create-org", req.validUntil)))
    throw new RelayError(409, "This org was already created with this signature.", "NonceUsed");
  try {
    const params = initParams({
      ...rules,
      treasury: rules.owner,
      firstBindCooldown: 0n,
      tier: rules.sandbox ? ORG_TIER.SANDBOX : ORG_TIER.PRODUCTION,
    });
    const { request } = await serverClient.simulateContract({
      account: wallet.account,
      address: factory,
      abi: factoryAbiWithErrors,
      functionName: "createMandate",
      args: [params],
    });
    const result = await sendAndWait(() => sendContract(wallet, request), wallet.account.address);
    if (result.status === "success") {
      const receipt = await serverClient.getTransactionReceipt({ hash: result.txHash });
      const [created] = parseEventLogs({ abi: mandateFactoryAbi, logs: receipt.logs, eventName: "MandateCreated" });
      result.org = created?.args.org;
      // Index it now, with who sent it, so the owner can set a budget before the indexer reaches this block.
      if (created) {
        await recordRelayedOrg(await getDb(), {
          org: created.args.org,
          owner: created.args.owner,
          treasury: created.args.treasury,
          tier: Number(created.args.tier),
          block: Number(receipt.blockNumber),
          tx: result.txHash,
          sender: receipt.from,
        }).catch(() => undefined);
      }
    }
    if (result.status !== "success") await releaseSignature(req.signature);
    return result;
  } catch (err) {
    await releaseSignature(req.signature);
    throw toRelayError(err);
  }
}

export const CREATE_ORG: RelayKind<CreateOrgRequest> = {
  name: "create-org",
  perDay: 50,
  parse: (body) => parseCreateOrg(body),
  verify: verifyCreateOrg,
  // Its own bucket (not shared with the budget), and room for a few retries: a new payer on a call who hits a
  // wallet hiccup must not be locked out for an hour. The daily limit above still caps the gas spent.
  payoutOf: (r) => `create-org:${r.rules.owner}`,
  perKey: { max: 10, windowMs: 60 * 60_000 },
  submit: submitCreateOrg,
};

// ------------------------------------------------------------------ budget (USDC permit)

export interface PermitRequest {
  message: PermitMessage;
  signature: Hex;
}

export function parsePermit(body: unknown, nowSec = Math.floor(Date.now() / 1000)): PermitRequest {
  const b = toObject(body);
  if (!isSignature(b.signature)) throw new RelayError(400, "signature must be 65 bytes of hex.", "BAD_INPUT");
  const value = toUint(b.value, 256, "value");
  if (IS_MAINNET) checkBetaBudget(value);
  return {
    message: {
      owner: toAddress(b.owner, "owner"),
      spender: toAddress(b.spender, "spender"),
      value,
      nonce: toUint(b.nonce, 256, "nonce"),
      deadline: toValidUntil(b.deadline, nowSec),
    },
    signature: b.signature,
  };
}

export async function verifyPermit(req: PermitRequest): Promise<void> {
  const signer = await recoverTypedDataAddress({ ...permitTypedData(req.message), signature: req.signature }).catch(() => null);
  if (signer !== req.message.owner) throw new RelayError(400, "The treasury did not sign this budget.", "BadSignature");
}

/**
 * Refuses an org that `signer` did not ask for. Anyone can call the factory and name any wallet as owner or as
 * treasury (Olympix finding 5.2.3), so `isMandate` and `treasury()` do not show whose agents and approvers
 * the org has. The signer must be the owner the org was created with, and the org must have been created
 * through SendSure's relayer or from that owner's own wallet. See orgTrust.ts.
 */
export async function assertOwnersOrg(
  org: Address,
  signer: Address,
  lookup: TxLookup = chainLookup,
  catchUp: () => Promise<unknown> = () => indexerTick({ maxWindows: 3 }),
): Promise<void> {
  const db = await getDb();
  const read = () =>
    db.first<{ owner: string; creator: string | null }>("SELECT owner, creator FROM chain_orgs WHERE lower(org) = lower(?)", org);
  let row = await read();
  if (!row) {
    await catchUp().catch(() => null);
    row = await read();
  }
  if (row && row.creator === null) {
    await fillCreators(db, { lookup, org }).catch(() => 0);
    row = await read();
  }
  if (!row || row.creator === null) {
    throw new RelayError(503, "SendSure could not yet check how this org was created. Try again in a minute.", "OrgNotIndexed");
  }
  if (row.owner.toLowerCase() !== signer.toLowerCase() || !isOwnersOrg(row.creator, row.owner)) {
    throw new RelayError(
      400,
      "This wallet did not create this org, on SendSure or from the wallet itself, so SendSure will not set a budget for it. Create your org on this page instead.",
      "NotOwnersOrg",
    );
  }
}

export async function submitPermit(req: PermitRequest): Promise<RelayResult> {
  const { message: m, signature } = req;
  const wallet = relayer();
  try {
    // Only budgets for SendSure orgs, and only from a wallet that is both the org's treasury and its owner.
    const [isMandate, treasury, owner] = await Promise.all([
      serverClient.readContract({ address: factory, abi: mandateFactoryAbi, functionName: "isMandate", args: [m.spender] }),
      serverClient.readContract({ address: m.spender, abi: mandateAbi, functionName: "treasury" }).catch(() => null),
      serverClient.readContract({ address: m.spender, abi: mandateAbi, functionName: "owner" }).catch(() => null),
    ]);
    if (!isMandate) throw new RelayError(400, "That is not a SendSure org.", "NotOrg");
    if (treasury !== m.owner) throw new RelayError(400, "Only the org's treasury can set its budget.", "NotTreasury");
    // A stranger can own an org that names someone else's wallet as its treasury: its agents and approvers
    // would be the stranger's. So the wallet must also be the owner, now and when the org was created.
    if (owner !== m.owner) throw new RelayError(400, "Only the wallet that owns this org can set its budget here.", "NotOwner");
    await assertOwnersOrg(m.spender, m.owner);
    const { r, s, v, yParity } = parseSignature(signature);
    const { request } = await serverClient.simulateContract({
      account: wallet.account,
      address: deployment.usdc as Address,
      abi: usdcPermitAbi,
      functionName: "permit",
      args: [m.owner, m.spender, m.value, m.deadline, Number(v ?? BigInt(yParity + 27)), r, s],
    });
    return await sendAndWait(() => sendContract(wallet, request), wallet.account.address);
  } catch (err) {
    throw toRelayError(err);
  }
}

export const PERMIT: RelayKind<PermitRequest> = {
  name: "budget",
  perDay: 100,
  parse: (body) => parsePermit(body),
  verify: verifyPermit,
  payoutOf: (r) => `budget:${r.message.owner}`,
  perKey: { max: 10, windowMs: 60 * 60_000 },
  submit: submitPermit,
};

// ------------------------------------------------------------------ invites (openSlots by the server agent)

let agentClient: ReturnType<typeof makeAgent> | undefined;
function makeAgent() {
  const key = process.env.AGENT_PRIVATE_KEY;
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key))
    throw new RelayError(503, "The SendSure agent is not set up on this server.", "NOT_CONFIGURED");
  const account = privateKeyToAccount(key as Hex, { nonceManager });
  if (account.address !== SENDSURE_AGENTS.serverAgent)
    throw new RelayError(503, "AGENT_PRIVATE_KEY is not the SendSure server agent.", "NOT_CONFIGURED");
  return createWalletClient({ account, chain: arc, transport: arcTransport() });
}
/** SendSure's server agent (an agent of every UI-created org): opens invites, settles, anchors. */
export const agentWallet = () => (agentClient ??= makeAgent());
const agent = agentWallet;

export const MAX_INVITES_PER_BATCH = 50;
const INVITE_TTL_SECONDS = 15 * 60;

export interface InvitesRequest {
  org: Address;
  payeeRefs: Hex[];
  validUntil: bigint;
  signature: Hex;
}

export function parseInvites(body: unknown, nowSec = Math.floor(Date.now() / 1000)): InvitesRequest {
  const b = toObject(body);
  if (!isSignature(b.signature)) throw new RelayError(400, "signature must be 65 bytes of hex.", "BAD_INPUT");
  const refs = Array.isArray(b.payeeRefs) ? b.payeeRefs : [];
  if (refs.length < 1 || refs.length > MAX_INVITES_PER_BATCH || !refs.every(isBytes32)) {
    throw new RelayError(400, `Send 1 to ${MAX_INVITES_PER_BATCH} invite ids (32 bytes of hex each).`, "BAD_INPUT");
  }
  if (new Set(refs.map((r) => r.toLowerCase())).size !== refs.length)
    throw new RelayError(400, "Duplicate invite ids.", "BAD_INPUT");
  const validUntil = toValidUntil(b.validUntil, nowSec);
  if (validUntil > BigInt(nowSec + INVITE_TTL_SECONDS))
    throw new RelayError(400, "Invite signatures last at most 15 minutes.", "BAD_INPUT");
  return { org: toAddress(b.org, "org"), payeeRefs: refs, validUntil, signature: b.signature };
}

export async function verifyInvites(req: InvitesRequest): Promise<void> {
  if (!(await isSendSureOrg(req.org))) throw new RelayError(400, "That is not a SendSure org.", "NotOrg");
  const owner = await serverClient.readContract({ address: req.org, abi: mandateAbi, functionName: "owner" }).catch(() => null);
  if (!owner) throw new RelayError(400, "That is not a SendSure org.", "NotOrg");
  const message = openInvitesMessage(req.org, inviteBatchHash(req.payeeRefs), req.payeeRefs.length, req.validUntil);
  const ok = await verifyMessage({ address: owner, message, signature: req.signature }).catch(() => false);
  if (!ok) throw new RelayError(400, "Only the org owner can open invites.", "BadSignature");
}

/**
 * Opens the invites that are not open yet. Idempotent: an invite already open, confirmed or frozen is
 * left alone, so a retry after a lost response succeeds instead of failing. But a signature that was already
 * used can never open anything again: replaying it within its 15 minutes cannot re-open an invite the owner
 * has since revoked.
 */
export async function submitInvites(req: InvitesRequest): Promise<RelayResult | NothingToSend> {
  const wallet = agent();
  try {
    const states = await Promise.all(req.payeeRefs.map((ref) => readPayee(serverClient, req.org, ref)));
    const toOpen = req.payeeRefs.filter((_, i) => states[i]!.state === "NONE" || states[i]!.state === "REVOKED");
    if (!toOpen.length) {
      await claimSignature(req.signature, "invites", req.validUntil);
      return { status: "success", opened: 0, alreadyOpen: req.payeeRefs.length };
    }
    if (!(await claimSignature(req.signature, "invites", req.validUntil)))
      throw new RelayError(409, "These invites were already sent. Sign again to open them again.", "NonceUsed");
    let sent: RelayResult;
    try {
      const { request } = await serverClient.simulateContract({
        account: wallet.account,
        address: req.org,
        abi: mandateAbiWithErrors,
        functionName: "openSlots",
        args: [toOpen],
      });
      sent = await sendAndWait(() => sendContract(wallet, request), wallet.account.address);
    } catch (err) {
      await releaseSignature(req.signature); // nothing was opened: the owner can retry with the same signature
      throw err;
    }
    return { ...sent, opened: toOpen.length, alreadyOpen: req.payeeRefs.length - toOpen.length };
  } catch (err) {
    throw toRelayError(err);
  }
}

export const INVITES: RelayKind<InvitesRequest> = {
  name: "invites",
  perDay: 200,
  parse: (body) => parseInvites(body),
  verify: verifyInvites,
  payoutOf: (r) => `org:${r.org}`,
  submit: submitInvites,
  perKey: { max: 30, windowMs: 60 * 60_000 },
};
