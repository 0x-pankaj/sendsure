// The decision-log hash, copied from apps/web/lib/decisionLog.ts so a verifier can run with no SendSure code
// or server. `test/log.test.ts` keeps the two in step.
//
// Each decision record is canonical JSON (sorted keys) that already carries its own `prevHash` and `seq`.
// Its hash is keccak256(abi.encode(prevHash, keccak256(record))). That hash is the `decisionHash` the agent
// passes to Mandate.settle() on Arc, so the Arc event and the Walrus copy of the record can be matched with
// nothing but this function.
import { encodeAbiParameters, keccak256, toBytes, type Hex } from "viem";

export const GENESIS: Hex = `0x${"00".repeat(32)}`;

export const chainHash = (prevHash: Hex, record: string): Hex =>
  keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }], [prevHash, keccak256(toBytes(record))]));

export interface DecisionRecord {
  v: number;
  org: string;
  seq: number;
  runId: string;
  claimId: Hex;
  prevHash: Hex;
  [key: string]: unknown;
}

/** Parses a stored record and returns its decision hash. Throws if the bytes are not a decision record. */
export function hashRecord(record: string): { parsed: DecisionRecord; hash: Hex } {
  const parsed = JSON.parse(record) as DecisionRecord;
  if (typeof parsed.prevHash !== "string" || typeof parsed.seq !== "number") throw new Error("not a SendSure decision record");
  return { parsed, hash: chainHash(parsed.prevHash, record) };
}
