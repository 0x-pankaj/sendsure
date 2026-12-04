// The verifier's hash must be the agent's hash, or a real payment would never verify.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { canonicalJson, chainHash as agentChainHash, GENESIS as AGENT_GENESIS } from "../../web/lib/decisionLog";
import { GENESIS, chainHash, hashRecord } from "../src/log";

describe("decision hash", () => {
  it("matches apps/web/lib/decisionLog.ts", () => {
    expect(GENESIS).toBe(AGENT_GENESIS);
    const record = canonicalJson({ v: 1, org: "0x40f9bE667B39229be3E0F251135B7C57896FAfed", seq: 1, runId: "r", claimId: "0x01", prevHash: GENESIS, final: { action: "pay", reason: "ok" } });
    expect(chainHash(GENESIS, record)).toBe(agentChainHash(GENESIS, record));
    expect(hashRecord(record).hash).toBe(agentChainHash(GENESIS, record));
  });

  it("changes when one byte of the record changes", () => {
    const a = canonicalJson({ v: 1, org: "0x1", seq: 1, runId: "r", claimId: "0x01", prevHash: GENESIS, amount: "800000" });
    const b = a.replace("800000", "900000");
    expect(hashRecord(a).hash).not.toBe(hashRecord(b).hash);
  });

  it("refuses bytes that are not a decision record", () => {
    expect(() => hashRecord(JSON.stringify({ hello: "world" }))).toThrow();
  });

  it("recomputes Northwind's decision 4 from its Walrus bytes to the decisionHash in Arc tx 0x9b5de3ac…", () => {
    // test/fixtures/northwind-decision-4.json is blob vaiKA1CMn_KiLNH1Ebk4QBoHxnBWC5RPndTZ4RE9_K0, byte for byte.
    const bytes = readFileSync(new URL("./fixtures/northwind-decision-4.json", import.meta.url), "utf8");
    const { parsed, hash } = hashRecord(bytes);
    expect(parsed.seq).toBe(4);
    expect(parsed.prevHash).toBe("0xf53d2af007b968eac09de4fe9a268d89a601e7a2532a431e0d6b56bf0ce7a5a7");
    expect(hash).toBe("0x12b73cd67b4f240de3e86984c036358e0ce28bc42e8f6c2e88916b94ea737b86");
  });
});
