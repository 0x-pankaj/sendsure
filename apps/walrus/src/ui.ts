// The verifier page. Everything below runs in the visitor's browser against public endpoints only:
// Arc's RPC and explorer, a Sui fullnode (gRPC) and a Walrus aggregator. Bundled to public/app.js.
import type { Hex } from "viem";
import { MORSE, currentNetwork, links, setNetwork, type Net } from "./config";
import { analyze, type ArcEvent, type RevisionCheck } from "./analyze";
import { listBusinesses, verifyArcTx, verifyOrg, type OrgCheck, type Progress } from "./verify";
import { checkSealedPublic, readPointers, type SealedCheck } from "./sealed";

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const short = (s: string, n = 6) => (s.length > 2 * n + 2 ? `${s.slice(0, n + 2)}…${s.slice(-n)}` : s);
const usdc = (raw: string | null) => (raw ? `${(Number(raw) / 1e6).toLocaleString(undefined, { maximumFractionDigits: 6 })} USDC` : "");
const NAMES: Record<string, string> = {
  "0x4e025415985fdaf31becb31c4cf866e9a22f25a3": "Dec 6 test business (Claude caught a scam bill)",
  "0x40f9be667b39229be3e0f251135b7c57896fafed": "Northwind Studio (Oct, backfilled)",
  "0xf5320255eeb4f02cd7cb2966ace2a76ed4b0e339": "The /try demo business (every visitor's payment)",
};
const FRESH_TX = "0xbb100ab0b037060124562aad48ab17aef0d8c1a844db677db3455183aca676df";
/** Sealed-mode test business from the Dec 4 run of e2e:agent with SEALED=1 (one auditor). */
const SEALED_ORG = "0x1e06090b67C51C51E6A8E498300F4FC9fE80d498";
/** scripts/walrus-orphan-demo.ts: an authorized key called settle() directly, with a hash in no log. */
const ORPHAN_ORG = "0xB2C01E3BD1Ec92D7067b41b448759f00CBA59Dd8";
/** Arc mainnet: SendSure's own business and its first payment there (Oct 17, 1 USDC, first-party test wallets). */
const MAINNET_ORG = "0x279Da879611C0C6448FA755F3c337663f2c37B56";
const MAINNET_FIRST_TX = "0x6122b62e987efe480740cba5d8ebfafd0e231a95ea8c03cf1770a875459c5bae";
const MAINNET_NAMES: Record<string, string> = { [MAINNET_ORG.toLowerCase()]: "SendSure's own business on Arc mainnet" };

// The page checks one network at a time: Arc testnet (the default) or Arc mainnet (?net=mainnet).
if (new URLSearchParams(location.search).get("net") === "mainnet") setNetwork("mainnet");
const netQuery = (net: Net, q?: string) => `?${net === "mainnet" ? "net=mainnet" : ""}${q ? `${net === "mainnet" ? "&" : ""}q=${encodeURIComponent(q)}` : ""}`;
const isSealedNetwork = () => currentNetwork() === "testnet"; // sealed mode exists for Arc testnet businesses only

function ago(ms: number) {
  const s = Math.round(Math.abs(ms) / 1000);
  if (s < 90) return `${s} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  if (s < 172800) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86400)} days`;
}

const STEPS = ["arc-tx", "sui", "walrus", "arc-events"] as const;
function resetSteps() {
  for (const s of STEPS) {
    const el = $(`.step[data-step="${s}"]`);
    el.classList.remove("active", "done", "skip");
    el.querySelector(".s")!.textContent = "";
  }
}
const progress: Progress = (step, detail) => {
  const i = STEPS.indexOf(step);
  STEPS.forEach((s, j) => {
    const el = $(`.step[data-step="${s}"]`);
    if (j < i && !el.classList.contains("skip")) {
      el.classList.remove("active");
      el.classList.add("done");
    }
    if (j === i) el.classList.add("active");
  });
  $(`.step[data-step="${step}"] .s`).textContent = detail;
};
const finishSteps = () => STEPS.forEach((s) => $(`.step[data-step="${s}"]`).classList.replace("active", "done"));

function eventLine(e: ArcEvent, r: RevisionCheck) {
  let when = "";
  if (e.name === "Settled" && r.writtenAtMs && e.timeMs) {
    // Two chains' clocks: Sui checkpoint time against Arc block time. Up to 5 s "late" is still the same moment.
    const d = e.timeMs - r.writtenAtMs;
    when =
      d > 0
        ? ` <span class="ok">· decision on Walrus ${ago(d)} before this payment</span>`
        : d > -5000
          ? ` <span class="ok">· decision on Walrus at the same moment as this payment (the two chains' clocks differ by seconds)</span>`
          : ` <span class="muted">· decision written to Walrus ${ago(d)} after (backfilled)</span>`;
  }
  const what =
    e.name === "Settled"
      ? `<b>Settled</b> ${esc(usdc(e.amount))} to <span class="mono">${esc(short(e.payout ?? ""))}</span>`
      : e.name === "Anchored"
        ? `<b>Anchored</b> log head #${e.anchorSeq} = this decision`
        : `<b>${esc(e.name)}</b>`;
  return `<div>${what} · <a href="${esc(e.url)}" target="_blank" rel="noopener">tx ${esc(short(e.tx))}</a> <span class="muted">block ${esc(e.block)}</span>${when}</div>`;
}

function card(r: RevisionCheck, evs: ArcEvent[], entryId: number | null, opts: { hitTx?: string; tampered?: boolean }) {
  const rec = (r.record ?? {}) as Record<string, any>;
  const final = rec.final ?? {};
  const action = String(final.action ?? (r.error ? "unreadable" : "?"));
  const settled = evs.find((e) => e.name === "Settled");
  const hit = opts.hitTx && evs.some((e) => e.tx.toLowerCase() === opts.hitTx!.toLowerCase());
  const model = rec.model as { reason?: string; concerns?: string[] } | null;
  const rules = rec.rules as { reason?: string } | undefined;
  const claim = rec.claim ?? {};
  const decisionEvents = evs.filter((e) => e.name !== "Anchored");
  const hashOnArc = (decisionEvents[0] ?? evs[0])?.hash;
  return `<article class="card${hit ? " hit" : ""}${r.linked && !opts.tampered ? "" : " broken"}" id="rev-${r.revisionId}">
    <div class="head">
      <span class="seq">#${esc(r.revisionId + 1)}</span>
      <span class="badge ${esc(action)}">${esc(action)}</span>
      ${settled ? `<span class="badge paid">paid ${esc(usdc(settled.amount))}</span>` : ""}
      <span class="badge ${r.linked ? "link" : "bad"}">${r.linked ? "chain linked" : "chain broken here"}</span>
      ${opts.tampered ? `<span class="badge bad">changed in your browser</span>` : ""}
      ${claim.amount ? `<span class="muted">claim ${esc(usdc(String(claim.amount)))} to <span class="mono">${esc(short(String(claim.payout ?? "")))}</span></span>` : ""}
      <button class="tamper" type="button" data-rev="${r.revisionId}" title="Change one byte of this record here, in your browser, and re-check">change one byte</button>
    </div>
    <p class="reason">${esc(final.reason ?? r.error)}</p>
    ${
      rules || model !== undefined
        ? `<div class="voices">
            ${rules ? `<div class="voice"><b>Contract rules</b>${esc(rules.reason)}</div>` : ""}
            ${
              model
                ? `<div class="voice"><b>Claude</b>${esc(model.reason)}${model.concerns?.length ? `<ul>${model.concerns.map((c) => `<li>${esc(c)}</li>`).join("")}</ul>` : ""}</div>`
                : `<div class="voice"><b>Model</b>No model review in this run (planner: ${esc(rec.planner ?? "rules")}).</div>`
            }
          </div>`
        : ""
    }
    <div class="rows">
      <div class="k">On Arc</div><div class="v">${evs.length ? evs.map((e) => eventLine(e, r)).join("") : `<span class="muted">nothing sent on Arc for this decision${action === "pay" ? " (not paid)" : ""}</span>`}</div>
      <div class="k">Hash on Arc</div><div class="v">${hashOnArc ? esc(hashOnArc) : `<span class="muted">none</span>`}</div>
      <div class="k">Recomputed here</div><div class="v">${esc(r.hash ?? "—")} ${hashOnArc ? (hashOnArc.toLowerCase() === r.hash?.toLowerCase() ? `<span class="ok">✓ match</span>` : `<span class="bad">✗ differs</span>`) : ""}</div>
      <div class="k">Previous hash</div><div class="v">${esc(rec.prevHash ?? "—")}</div>
      <div class="k">Walrus blob</div><div class="v">${r.blobId ? `<a href="${esc(links.walrusBlob(r.blobId))}" target="_blank" rel="noopener">${esc(r.blobId)}</a>` : "—"}</div>
      <div class="k">Morse revision</div><div class="v">entry ${esc(entryId)} · revision ${esc(r.revisionId)} · <a href="${esc(links.suiObject(r.blobObjectId))}" target="_blank" rel="noopener">blob object ${esc(short(r.blobObjectId))}</a> · written by ${esc(r.author === MORSE.agentAddress ? "the agent's PublisherCap" : r.author === MORSE.ownerAddress ? "SendSure's owner key (added after the payment)" : short(r.author))}${r.writtenTx ? ` · <a href="${esc(links.suiTx(r.writtenTx))}" target="_blank" rel="noopener">Sui tx</a>` : ""}</div>
    </div>
    <details><summary>Record bytes as stored on Walrus</summary><pre>${esc(r.raw ? (() => { try { return JSON.stringify(JSON.parse(r.raw), null, 2); } catch { return r.raw; } })() : r.error)}</pre></details>
  </article>`;
}

function orphanCard(e: ArcEvent) {
  return `<article class="card broken"><div class="head"><span class="badge bad">no decision on Walrus</span><span class="badge paid">${esc(e.name)} ${esc(usdc(e.amount))}</span></div>
    <p class="reason">This ${e.name === "Settled" ? "payment" : "event"} on Arc carries a decision hash that no record on Walrus has.</p>
    <div class="rows"><div class="k">On Arc</div><div class="v"><a href="${esc(e.url)}" target="_blank" rel="noopener">tx ${esc(e.tx)}</a></div><div class="k">Hash on Arc</div><div class="v">${esc(e.hash)}</div></div></article>`;
}

let current: OrgCheck | null = null;
/** The real check, before any "change one byte": the tampered card keeps showing what Arc has for it. */
let original: OrgCheck | null = null;
let currentTx: string | undefined;
let tamperedRev: number | null = null;

function render(log: OrgCheck, opts: { hitTx?: string } = {}) {
  current = log;
  if (tamperedRev === null) original = log;
  currentTx = opts.hitTx;
  const ok = log.verified;
  const settled = log.events.filter((e) => e.name === "Settled");
  const txPaid = opts.hitTx ? settled.find((e) => e.tx.toLowerCase() === opts.hitTx!.toLowerCase()) : undefined;
  const title = tamperedRev !== null
    ? ok ? "Still verified (that byte didn't matter?)" : `Not verified: you changed one byte of decision #${tamperedRev + 1}, and the check fails`
    : ok
      ? txPaid
        ? `Verified: this ${usdc(txPaid.amount)} payment matches the agent's decision on Walrus`
        : `Verified: ${log.revisions.length} decisions on Walrus, ${log.payments} payment(s) on Arc, all matching`
      : "Not verified";
  const text = tamperedRev !== null
    ? "Only your browser's copy changed. Its hash no longer matches Arc, and every later record now points at a hash that doesn't exist. Reload to check the real records again."
    : ok
      ? `Every record links to the one before it, back to genesis; the log head the agent last anchored on Arc is decision ${log.anchor?.decision ?? "—"}; every payment carries the hash of a decision on Walrus.`
      : "See what failed below.";
  $("#result").innerHTML = `
    <div class="verdict ${ok ? "ok" : "bad"}"><div class="big">${ok ? "✓" : "✗"}</div><div><h2>${esc(title)}</h2><p>${esc(text)}</p></div></div>
    ${log.problems.length ? `<ul class="problems">${log.problems.map((p) => `<li>${esc(p)}</li>`).join("")}</ul>` : ""}
    <div class="summary">
      <div class="kv"><div class="k">Business</div><div class="v"><a href="${esc(MORSE.arc.explorer)}/address/${esc(log.org)}" target="_blank" rel="noopener">${esc(short(log.org))}</a></div></div>
      <div class="kv"><div class="k">Morse entry</div><div class="v">#${esc(log.entryId)} · ${log.revisions.length} decisions</div></div>
      <div class="kv"><div class="k">Hash chain</div><div class="v ${log.intact ? "ok" : "bad"}">${log.intact ? "intact from genesis" : "broken"}</div></div>
      <div class="kv"><div class="k">Last anchor on Arc</div><div class="v ${log.anchor?.onWalrus ? "ok" : "bad"}">${log.anchor ? (log.anchor.onWalrus ? `#${log.anchor.number} = decision ${log.anchor.decision}` : `#${log.anchor.number}: not on Walrus`) : "none yet"}</div></div>
      <div class="kv"><div class="k">Payments verified</div><div class="v">${log.paymentsVerified} of ${log.payments}${log.payments ? ` <span class="muted">(${log.paymentsReceiptedFirst} on Walrus first)</span>` : ""}</div></div>
    </div>
    <div class="timeline">
      ${log.orphans.map(orphanCard).join("")}
      ${[...log.revisions]
        .reverse()
        .map((r) => {
          const tampered = r.revisionId === tamperedRev;
          const evs = tampered ? (original?.arc[r.revisionId] ?? []) : (log.arc[r.revisionId] ?? []);
          return card(r, evs, log.entryId, { hitTx: opts.hitTx, tampered });
        })
        .join("")}
    </div>`;
  document.querySelectorAll<HTMLButtonElement>("button.tamper").forEach((b) => (b.onclick = () => tamper(Number(b.dataset.rev))));
}

function renderSealed(s: SealedCheck, hitTx?: string) {
  const paid = s.payments.filter((p) => p.event.name === "Settled");
  const withRecord = paid.filter((p) => p.pointer && p.before !== false).length;
  $("#result").innerHTML = `
    <div class="verdict ${s.sealedOk ? "sealed" : "bad"}"><div class="big">${s.sealedOk ? "🔒" : "✗"}</div><div>
      <h2>${s.sealedOk ? `Sealed: every payment of this business has an encrypted record on Walrus, written by the agent before the money moved` : "Sealed records incomplete"}</h2>
      <p>This business keeps its decisions private. The public can check what is below; only the auditors it chose can decrypt the records and check the hash chain and every hash (one command, shown under the cards).</p></div></div>
    ${s.problems.length ? `<ul class="problems">${s.problems.map((p) => `<li>${esc(p)}</li>`).join("")}</ul>` : ""}
    <div class="summary">
      <div class="kv"><div class="k">Business</div><div class="v"><a href="${esc(MORSE.arc.explorer)}/address/${esc(s.org)}" target="_blank" rel="noopener">${esc(short(s.org))}</a></div></div>
      <div class="kv"><div class="k">Sealed records</div><div class="v">${s.pointers.length}</div></div>
      <div class="kv"><div class="k">Auditors</div><div class="v">${s.config ? s.config.auditors.length : "—"}</div></div>
      <div class="kv"><div class="k">Payments with a record</div><div class="v">${withRecord} of ${paid.length}</div></div>
      <div class="kv"><div class="k">Contents</div><div class="v">auditors only</div></div>
    </div>
    <div class="timeline">${[...s.pointers]
      .map((p, i) => ({ p, i }))
      .reverse()
      .map(({ p, i }) => {
        const f = s.files[i];
        const evs = s.payments.filter((x) => x.pointer?.seq === p.seq);
        const hit = hitTx && evs.some((x) => x.event.tx.toLowerCase() === hitTx.toLowerCase());
        return `<article class="card${hit ? " hit" : ""}">
          <div class="head"><span class="seq">#${p.seq}</span><span class="badge sealed">sealed</span>${evs.filter((x) => x.event.name === "Settled").map((x) => `<span class="badge paid">paid ${esc(usdc(x.event.amount))}</span>`).join("")}<span class="muted">${f ? `${f.members.length} member(s) can decrypt` : "file missing"}</span></div>
          <div class="rows">
            <div class="k">On Arc</div><div class="v">${evs.length ? evs.map((x) => `<div><b>${esc(x.event.name)}</b> ${esc(usdc(x.event.amount))} · <a href="${esc(x.event.url)}" target="_blank" rel="noopener">tx ${esc(short(x.event.tx))}</a>${x.before && f && x.event.timeMs ? ` <span class="ok">· sealed record created ${ago(x.event.timeMs - f.createdAtMs)} before</span>` : ""}</div>`).join("") : `<span class="muted">nothing sent on Arc for this decision</span>`}</div>
            <div class="k">Decision hash</div><div class="v">${esc(p.decisionHash)}${evs.length ? ` <span class="ok">✓ same hash on Arc</span>` : ""}</div>
            <div class="k">Encrypted file</div><div class="v"><a href="${esc(links.suiObject(p.fileId))}" target="_blank" rel="noopener">${esc(short(p.fileId))}</a> · owner ${esc(f && f.owner === MORSE.agentAddress ? "the agent" : short(f?.owner ?? "?"))} · ${p.size} bytes of JSON${f ? ` · created ${new Date(f.createdAtMs).toISOString().replace("T", " ").slice(0, 19)} UTC` : ""}</div>
            <div class="k">Walrus blob</div><div class="v"><a href="${esc(links.walrusBlob(p.blobId))}" target="_blank" rel="noopener">${esc(p.blobId)}</a> <span class="muted">(Seal ciphertext)</span></div>
          </div></article>`;
      })
      .join("")}</div>
    <div class="howaudit"><b>An auditor checks it:</b> <code>AUDITOR_SUI_KEY_FILE=… pnpm --filter @sendsure/walrus audit ${esc(s.org)}</code> decrypts every record with their own Sui key (Seal refuses anyone not on the file), recomputes the hash chain and matches it against Arc.</div>`;
}

/** The demo: change one byte of a record in this browser only, and run the same analysis again. */
function tamper(revisionId: number) {
  if (!original) return;
  current = original;
  const revs = original.revisions.map((r) => {
    if (r.revisionId !== revisionId || !r.raw) return r;
    const m = /"amount":"(\d)/.exec(r.raw);
    const raw = m ? r.raw.replace(/"amount":"(\d)/, `"amount":"${m[1] === "9" ? "8" : String(Number(m[1]) + 1)}`) : `${r.raw} `;
    return { ...r, raw };
  });
  tamperedRev = revisionId;
  const a = analyze(original.org, revs, original.events, original.onchainAnchor);
  render({ ...original, ...a }, { hitTx: currentTx });
  document.getElementById(`rev-${revisionId}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
}

async function check(q: string) {
  q = q.trim();
  tamperedRev = null;
  const btn = $<HTMLButtonElement>("#go");
  btn.disabled = true;
  $("#result").innerHTML = "";
  resetSteps();
  history.replaceState(null, "", netQuery(currentNetwork(), q));
  try {
    if (!MORSE.ready) throw new Error(`SendSure's records for ${MORSE.arc.name} are not on Walrus yet. Arc testnet is live: switch above.`);
    if (/^0x[0-9a-fA-F]{64}$/.test(q)) {
      const r = await verifyArcTx(q as Hex, { onProgress: progress, entriesMaxAgeMs: 10_000 }).catch(async (err: unknown) => {
        // Not on this network? If the other one has the transaction, go there.
        const other: Net = currentNetwork() === "mainnet" ? "testnet" : "mainnet";
        if (await hasTx(other, q)) location.assign(netQuery(other, q));
        throw err;
      });
      if (!r.log || !r.org) throw new Error("This transaction has no SendSure (Mandate) events.");
      if (isSealedNetwork() && r.log.entryId === null && (await readPointers(r.org)).pointers.length) {
        const s = await checkSealedPublic(r.org, { onProgress: progress });
        finishSteps();
        renderSealed(s, q);
        return;
      }
      finishSteps();
      render(r.log, { hitTx: q });
      document.querySelector(".card.hit")?.scrollIntoView({ behavior: "smooth", block: "start" });
    } else if (/^0x[0-9a-fA-F]{40}$/.test(q)) {
      $(`.step[data-step="arc-tx"]`).classList.add("skip");
      if (isSealedNetwork() && (await readPointers(q)).pointers.length) {
        const s = await checkSealedPublic(q, { onProgress: progress });
        finishSteps();
        renderSealed(s);
        return;
      }
      const log = await verifyOrg(q, { onProgress: progress, entriesMaxAgeMs: 10_000 });
      finishSteps();
      if (log.entryId === null) throw new Error("This business has not published decisions to Morse.");
      render(log);
    } else throw new Error("Paste an Arc transaction hash (0x + 64 hex) or a business address (0x + 40 hex).");
  } catch (err) {
    $("#result").innerHTML = `<div class="err">${esc(err instanceof Error ? err.message : err)}</div>`;
  } finally {
    btn.disabled = false;
  }
}

/** Whether `net`'s Arc RPC knows this transaction (one plain JSON-RPC call to its public RPC). */
async function hasTx(net: Net, tx: string) {
  const rpc = net === "mainnet" ? "https://rpc.mainnet.arc.io" : "https://rpc.testnet.arc.io";
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getTransactionByHash", params: [tx] });
  const r = await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(6000) }).catch(() => null);
  return !!r && !!((await r.json().catch(() => null)) as { result?: unknown } | null)?.result;
}

async function init() {
  const mainnet = currentNetwork() === "mainnet";
  document.body.dataset.net = currentNetwork();
  for (const a of document.querySelectorAll<HTMLAnchorElement>("#nets a")) {
    const on = a.dataset.net === currentNetwork();
    a.classList.toggle("on", on);
    a.href = a.dataset.net === "mainnet" ? "?net=mainnet" : location.pathname;
    if (on) a.setAttribute("aria-current", "true");
  }
  // Arc mainnet payments are real USDC; until the mainnet Sui key is funded their records are kept on Walrus testnet.
  const recordsOnTestnet = mainnet && MORSE.network === "testnet";
  $("#netline").textContent = !mainnet
    ? "Arc testnet, Sui testnet, Walrus testnet (records kept 53 epochs)."
    : recordsOnTestnet
      ? "Arc mainnet (real USDC). The records are on Walrus testnet through Morse for now, and move to Walrus mainnet when its key is funded."
      : "Arc mainnet, Sui mainnet, Walrus mainnet: real USDC, and each record is paid for 53 epochs (about two years).";
  if (recordsOnTestnet)
    $("#nets").insertAdjacentHTML("afterend", `<p class="netnote">Real USDC payments on <b>Arc mainnet</b>. Their decision records are stored on <b>Walrus testnet</b> for now (same check: the hash on Arc must match the record), and move to Walrus mainnet when its key is funded.</p>`);
  $("#form").addEventListener("submit", (e) => {
    e.preventDefault();
    void check($<HTMLInputElement>("#q").value);
  });
  if (!MORSE.ready) {
    $("#cli").textContent = `# SendSure's records for ${MORSE.arc.name} are not on Walrus yet`;
    $("#examples").insertAdjacentHTML("beforeend", `<span class="muted">Records for ${esc(MORSE.arc.name)} are not on Walrus yet. Arc testnet is live.</span>`);
    return;
  }
  $("#cli").textContent = [
    `# every business that published, with its revision count`,
    `morse --network ${MORSE.network} entry list -P ${MORSE.publicationId} -C ${MORSE.collection}`,
    ``,
    mainnet
      ? `# a decision straight from Walrus: entry 0 (SendSure's own business), revision 1 = the decision behind its first mainnet payment`
      : `# a decision straight from Walrus: entry 9 (a test business), revision 1 = the decision behind its Dec 6 payment`,
    `morse --network ${MORSE.network} entry read ${mainnet ? 0 : 9} 1 -P ${MORSE.publicationId} -C ${MORSE.collection} --via-aggregator`,
  ].join("\n");
  $("#pub").innerHTML = `Morse publication <a href="${links.suiObject(MORSE.publicationId)}" target="_blank" rel="noopener">${short(MORSE.publicationId)}</a> ("${MORSE.slug}")`;
  const ex = $("#examples");
  const add = (label: string, q: string) => {
    const b = document.createElement("button");
    b.className = "chip";
    b.type = "button";
    b.textContent = label;
    b.onclick = () => {
      $<HTMLInputElement>("#q").value = q;
      void check(q);
    };
    ex.appendChild(b);
  };
  if (mainnet) add("The first Arc mainnet payment (Oct 17, 1 USDC)", MAINNET_FIRST_TX);
  else {
    add("A payment Claude reviewed (Dec 6)", FRESH_TX);
    add("A payment sent around SendSure: caught", ORPHAN_ORG);
    add("A sealed business (private records)", SEALED_ORG);
  }
  const names = mainnet ? MAINNET_NAMES : NAMES;
  const q = new URLSearchParams(location.search).get("q");
  if (q) {
    $<HTMLInputElement>("#q").value = q;
    void check(q);
  }
  const all = await listBusinesses().catch(() => []);
  // A few whole businesses: the named ones first, then the longest logs. (The orphan demo already has its own chip.)
  const rest = all
    .filter((b) => b.org.toLowerCase() !== ORPHAN_ORG.toLowerCase())
    .sort((x, y) => (names[y.org.toLowerCase()] ? 1 : 0) - (names[x.org.toLowerCase()] ? 1 : 0) || y.decisions - x.decisions)
    .slice(0, 4);
  for (const b of rest) add(`${names[b.org.toLowerCase()] ?? `Business ${short(b.org, 4)}`} · ${b.decisions} decisions`, b.org);
}

void init();
