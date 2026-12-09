import { limitIp } from "../../../lib/http";
import { RelayError, arcRpcUrls, arcWriteRpcUrl } from "../../../lib/relayer";

export const dynamic = "force-dynamic";

// Reads, and signed test-wallet co-signs: the browser's view of Arc goes through our RPC, so the pages keep working when Arc's public RPC is down.
const ALLOWED = new Set([
  "eth_blockNumber",
  "eth_call",
  "eth_chainId",
  "eth_estimateGas",
  "eth_feeHistory",
  "eth_gasPrice",
  "eth_getBalance",
  "eth_getBlockByNumber",
  "eth_getCode",
  "eth_getLogs",
  "eth_getTransactionByHash",
  "eth_getTransactionCount",
  "eth_getTransactionReceipt",
  "eth_maxPriorityFeePerGas",
  "eth_sendRawTransaction",
  "net_version",
]);

/** Arc testnet JSON-RPC for the browser: reads, and already-signed transactions. */
export async function POST(req: Request) {
  try {
    limitIp(req, "rpc", 1200);
    const body = (await req.json().catch(() => null)) as unknown;
    const calls = Array.isArray(body) ? body : [body];
    if (calls.length < 1 || calls.length > 20 || !calls.every((c) => ALLOWED.has((c as { method?: string } | null)?.method ?? ""))) {
      return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32601, message: "Method not allowed." } }, { status: 400 });
    }
    const send = (url: string) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    // Arc's public RPC rate-limits Cloudflare's IPs (HTTP 429 or JSON-RPC -32005): try the provider RPCs in turn.
    let res: Response | null = null;
    let text = "";
    // Nonce reads and sends stay on the one write RPC: providers don't share pending transactions.
    const sticky = calls.some((c) => ["eth_sendRawTransaction", "eth_getTransactionCount"].includes((c as { method?: string }).method ?? ""));
    for (const url of sticky ? [arcWriteRpcUrl()] : arcRpcUrls()) {
      res = await send(url).catch(() => null);
      if (!res) continue;
      text = await res.text();
      if (res.status !== 429 && !text.includes("-32005")) break;
    }
    if (!res) throw new RelayError(502, "Arc testnet is not reachable.", "UNAVAILABLE");
    return new Response(text, { status: res.status, headers: { "content-type": "application/json" } });
  } catch (err) {
    const status = err instanceof RelayError ? err.status : 502;
    return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "Arc testnet is not reachable." } }, { status });
  }
}
