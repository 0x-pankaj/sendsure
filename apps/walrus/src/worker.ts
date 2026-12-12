// sendsure-walrus: the Worker that puts SendSure's decision log on Walrus through Morse, and serves the verifier.
//
//   POST /api/publish {org, seq}   called by the SendSure agent before it pays (service binding + secret):
//                                  publishes the decisions of that business up to `seq` that Morse lacks, at most
//                                  4 per call (longer calls were cut off after about a minute; scripts/backfill.ts
//                                  does long histories)
//   GET  /api/receipt?org=&seq=    where one decision lives on Morse and Walrus
//   GET  /                         the verifier page (public/): runs in the visitor's browser
//   cron, every minute             catches up businesses whose newest decisions are not on Morse yet
//
// One Durable Object serializes every write (see `stub`), so revision i is always decision seq i+1 and the
// agent's Sui key never signs two transactions at once.
// Only sandbox and first-party test businesses are published: Walrus is public.
//
// The same code runs for Arc mainnet as a second Worker (wrangler env "mainnet": sendsure-walrus-mainnet, the
// mainnet database, SENDSURE_NETWORK=mainnet). There the agent pays for the storage itself (real WAL, through the
// upload relay), only the businesses named in ALLOW_ORGS are ever published, sealed mode is off (Seal has no open
// key servers on mainnet) and there is no cron: a record is written when the agent asks, before it pays.
import { DurableObject } from "cloudflare:workers";
import { createPublicClient, http, type Address } from "viem";
import { mandateAbi } from "@sendsure/chain";
// The Walrus client's WebAssembly (it computes a blob's id before the agent registers it). Workers only run wasm
// that is imported as a module, so it is copied next to the code by scripts/copy-wasm.mjs before a deploy.
import walrusWasm from "./vendor/walrus_wasm_bg.wasm";
import { DecisionPublisher, type Published } from "./publish";
import { SEALED, SealedPublisher, readPointers, readSealedConfig } from "./sealed";
import { MORSE, links, setNetwork } from "./config";
import { morseClients } from "./publish";

interface D1 {
  prepare(sql: string): { bind(...v: unknown[]): { all<T>(): Promise<{ results: T[] }>; first<T>(): Promise<T | null> } };
}

interface Env {
  DB: D1;
  ASSETS: { fetch(req: Request): Promise<Response> };
  ORG_PUBLISHER: DurableObjectNamespace<OrgPublisher>;
  AGENT_SUI_KEY: string;
  WALRUS_SECRET: string;
  /** Extra first-party owner addresses, as on the SendSure Worker. */
  FIRST_PARTY_ADDRESSES?: string;
  /** Unix seconds: the cron only catches up decisions made after this (older history is backfilled by hand). */
  PUBLISH_SINCE?: string;
  /** "mainnet" for the mainnet Worker; anything else is testnet. */
  SENDSURE_NETWORK?: string;
  /** Mainnet: the only businesses whose decisions may be published (comma-separated Mandate addresses). */
  ALLOW_ORGS?: string;
  /** "relay" makes the agent pay for uploads itself even where free publishers exist (to rehearse the mainnet path). */
  WALRUS_UPLOAD?: string;
}

/** Each Worker serves one network; this sets it before anything reads the config. */
const useNetwork = (env: Env) => {
  const want = env.SENDSURE_NETWORK === "mainnet" ? "mainnet" : "testnet";
  setNetwork(want);
  // The mainnet Worker must never fall back to writing mainnet records on testnet with testnet rules.
  if (MORSE.network !== want) throw new Error(`the ${want} publication is not set up yet`);
};

// The same built-in first-party keys as apps/web/lib/stats.ts.
const BUILT_IN_FIRST_PARTY = [
  "0x38B01c787BFbA932d4601f0f761C950930700809",
  "0x2c623fd23e9cEfE6EE655859a40a93ea9B7A80AC",
  "0x3460E7c7aA9439db630eAf9468653920e9900Dad",
  "0x1B66e68D3F61D84B5498013b0981537DBef28b73",
  "0xfB7e93f580d95c86973ae428b470368c355848b4",
  "0x9f977c4efff254a9284e69a0ae2b03e4ab851c07",
  "0x1222c4c16376961881cdcfffd6d737137f425dc3",
  "0xdE71581E008DD869241C550182A8B2FFa8063E30",
];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body, (_, v) => (typeof v === "bigint" ? v.toString() : v)), {
    status,
    headers: { "content-type": "application/json", "access-control-allow-origin": "*" },
  });

/** A business created minutes ago may not be indexed yet: then ask its Mandate on Arc. */
async function orgInfo(env: Env, org: string): Promise<{ owner: string; tier: number } | null> {
  const row = await env.DB.prepare("SELECT owner, tier FROM chain_orgs WHERE lower(org) = lower(?)").bind(org).first<{ owner: string; tier: number }>();
  if (row) return row;
  const arc = createPublicClient({ chain: MORSE.arc.chain, transport: http(MORSE.arc.rpcs[0]) });
  try {
    const [owner, tier] = await Promise.all([
      arc.readContract({ address: org as Address, abi: mandateAbi, functionName: "owner" }),
      arc.readContract({ address: org as Address, abi: mandateAbi, functionName: "tier" }),
    ]);
    return { owner, tier: Number(tier) };
  } catch {
    return null;
  }
}

async function eligible(env: Env, org: string): Promise<boolean> {
  // Mainnet: real businesses. Nothing is published unless the business is named, whatever its tier or owner.
  if (MORSE.network === "mainnet")
    return (env.ALLOW_ORGS ?? "").split(",").map((a) => a.trim().toLowerCase()).filter(Boolean).includes(org.toLowerCase());
  const row = await orgInfo(env, org);
  if (!row) return false;
  if (row.tier === 2) return true;
  const ours = new Set(
    [...BUILT_IN_FIRST_PARTY, ...(env.FIRST_PARTY_ADDRESSES ?? "").split(",")].map((a) => a.trim().toLowerCase()).filter(Boolean),
  );
  return ours.has(row.owner.toLowerCase());
}

export class OrgPublisher extends DurableObject<Env> {
  private queue: Promise<unknown> = Promise.resolve();

  /** Publishes this business's decisions up to `seq` (or all of them). Calls are run one at a time. */
  publishThrough(org: string, seq: number | null): Promise<{ had: number; published: Published[]; sealed?: boolean; skipped?: string }> {
    const run = this.queue.then(() => this.run(org, seq));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async run(org: string, seq: number | null) {
    useNetwork(this.env);
    // Sealed mode first: a business that opted in must never be published in the clear, so a failure to read
    // its config throws here (nothing is published, and the agent pays nothing). (Testnet only.)
    const cfg = MORSE.network === "testnet" ? await readSealedConfig(org) : null;
    if (!cfg && !(await eligible(this.env, org)))
      return { had: 0, published: [], skipped: "not a sandbox or first-party business, and not in sealed mode: its decisions stay off Walrus" };
    const sealedPublisher = cfg ? new SealedPublisher(this.env.AGENT_SUI_KEY) : null;
    const publicPublisher = cfg ? null : new DecisionPublisher(this.env.AGENT_SUI_KEY, undefined, { walrus: { wasmUrl: walrusWasm }, ...(this.env.WALRUS_UPLOAD === "relay" ? { via: "relay" as const } : {}) });
    const had = cfg ? (await readPointers(org)).pointers.length : ((await publicPublisher!.entryFor(org))?.revisions.length ?? 0);
    const rows = (
      await this.env.DB.prepare(
        "SELECT seq, record, hash FROM decisions WHERE org = ? AND seq > ? AND (? IS NULL OR seq <= ?) ORDER BY seq LIMIT 4",
      )
        .bind(org, had, seq, seq)
        .all<{ seq: number; record: string; hash: `0x${string}` }>()
    ).results;
    const published: Published[] = [];
    for (const r of rows) {
      const d = { org, seq: r.seq, record: r.record, hash: r.hash };
      const t0 = Date.now();
      const p = sealedPublisher ? await sealedPublisher.publish(d, cfg!) : await publicPublisher!.publish(d);
      published.push({ ...p, ms: Date.now() - t0 } as Published);
    }
    return { had, published, sealed: !!cfg };
  }
}

// ONE queue for every business. The agent signs all Morse writes with one Sui key, and its PublisherCap and gas
// coin are owned objects: two transactions built on the same version at the same moment conflict, and a true
// equivocation can lock an owned object until the epoch ends (a day on testnet), which would stop every payment.
// So all writes go through a single Durable Object, one at a time, whatever the business.
const stub = (env: Env, _org: string) => env.ORG_PUBLISHER.get(env.ORG_PUBLISHER.idFromName("agent-sui-key"));

async function receipt(org: string, seq: number) {
  const c = morseClients();
  for await (const e of c.reader.scanEntries(MORSE.publicationId, MORSE.collection)) {
    if (e.name.toLowerCase() !== org.toLowerCase()) continue;
    const rev = e.revisions[seq - 1];
    if (!rev) return null;
    const blobObjectId = rev.blobRef.kind === "blob" ? String(rev.blobRef.blobObjectId) : null;
    return { publicationId: MORSE.publicationId, collection: MORSE.collection, entryId: e.id, revisionId: rev.id, blobObjectId, author: rev.author, suiObject: blobObjectId ? links.suiObject(blobObjectId) : null };
  }
  return null;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    useNetwork(env);
    const url = new URL(req.url);
    try {
      if (url.pathname === "/api/publish" && req.method === "POST") {
        if (!env.WALRUS_SECRET || req.headers.get("x-walrus-secret") !== env.WALRUS_SECRET) return json({ error: "not allowed" }, 403);
        const body = (await req.json()) as { org?: string; seq?: number };
        if (!body.org || !/^0x[0-9a-fA-F]{40}$/.test(body.org)) return json({ error: "org required" }, 400);
        return json(await stub(env, body.org).publishThrough(body.org, body.seq ?? null));
      }
      if (url.pathname === "/api/receipt") {
        const org = url.searchParams.get("org") ?? "";
        const seq = Number(url.searchParams.get("seq"));
        if (!/^0x[0-9a-fA-F]{40}$/.test(org) || !(seq > 0)) return json({ error: "org and seq required" }, 400);
        return json((await receipt(org, seq)) ?? { error: "not on Morse yet" }, 200);
      }
      if (url.pathname === "/api/config") return json({ ...MORSE, publicationUrl: links.suiObject(MORSE.publicationId) });
      return env.ASSETS.fetch(req);
    } catch (err) {
      return json({ error: String(err).slice(0, 300) }, 500);
    }
  },

  async scheduled(_c: unknown, env: Env, ctx: { waitUntil(p: Promise<unknown>): void }) {
    useNetwork(env);
    if (MORSE.network === "mainnet") return; // mainnet writes cost real WAL: only when the agent asks, never on a timer
    const since = Number(env.PUBLISH_SINCE ?? "0");
    const latest = (
      await env.DB.prepare("SELECT org, MAX(seq) AS seq FROM decisions WHERE created_at > ? GROUP BY org").bind(since).all<{ org: string; seq: number }>()
    ).results;
    if (!latest.length) return;
    const c = morseClients();
    const scan = async (collection: string) => {
      const m = new Map<string, number>();
      const pub = await c.reader.getPublication(MORSE.publicationId);
      if (!pub.collections.some((x) => x.name === collection)) return m;
      for await (const e of c.reader.scanEntries(MORSE.publicationId, collection)) m.set(e.name.toLowerCase(), e.revisions.length);
      return m;
    };
    const [onMorse, sealedOrgs, pointers] = [await scan(MORSE.collection), await scan(SEALED.config), await scan(SEALED.index)];
    let started = 0;
    for (const { org, seq } of latest) {
      const key = org.toLowerCase();
      const have = sealedOrgs.has(key) ? (pointers.get(key) ?? 0) : (onMorse.get(key) ?? 0);
      if (have >= seq || started >= 3) continue;
      if (!sealedOrgs.has(key) && !(await eligible(env, org))) continue;
      started++;
      ctx.waitUntil(stub(env, org).publishThrough(org, seq).catch((err: unknown) => console.log("walrus catch-up", org, String(err))));
    }
  },
};
