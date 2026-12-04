// The verifier page. Everything below runs in the visitor's browser against public endpoints only:
// Arc's RPC and explorer, a Sui fullnode (gRPC) and a Walrus aggregator. Bundled to public/app.js.
import type { Hex } from "viem";
import { MORSE, links } from "./config";
import { listBusinesses, verifyArcTx, verifyOrg, type ArcEvent, type OrgCheck, type Progress, type RevisionCheck } from "./verify";

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const short = (s: string, n = 6) => (s.length > 2 * n + 2 ? `${s.slice(0, n + 2)}…${s.slice(-n)}` : s);
const usdc = (raw: string | null) => (raw ? `${(Number(raw) / 1e6).toLocaleString(undefined, { maximumFractionDigits: 6 })} USDC` : "");
const NAMES: Record<string, string> = { "0x40f9be667b39229be3e0f251135b7c57896fafed": "Northwind Studio (walkthrough business)" };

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
    if (j < i && !el.classList.contains("skip")) el.classList.replace("active", "done") || el.classList.add("done");
    if (j === i) el.classList.add("active");
  });
  $(`.step[data-step="${step}"] .s`).textContent = detail;
};
const finishSteps = () => STEPS.forEach((s) => $(`.step[data-step="${s}"]`).classList.replace("active", "done"));

function eventLine(e: ArcEvent) {
  const what =
    e.name === "Settled"
      ? `<b>Settled</b> ${esc(usdc(e.amount))} to <span class="mono">${esc(short(e.payout ?? ""))}</span>`
      : e.name === "Anchored"
        ? `<b>Anchored</b> log head covering decisions 1–${e.anchorSeq}`
        : `<b>${esc(e.name)}</b>`;
  return `<div>${what} · <a href="${esc(e.url)}" target="_blank" rel="noopener">tx ${esc(short(e.tx))}</a> <span class="muted">block ${esc(e.block)}</span></div>`;
}

function card(r: RevisionCheck, evs: ArcEvent[], entryId: number | null, hitTx?: string) {
  const rec = (r.record ?? {}) as Record<string, any>;
  const final = rec.final ?? {};
  const action = String(final.action ?? (r.error ? "unreadable" : "?"));
  const settled = evs.find((e) => e.name === "Settled");
  const hit = hitTx && evs.some((e) => e.tx.toLowerCase() === hitTx.toLowerCase());
  const model = rec.model as { reason?: string; concerns?: string[] } | null;
  const rules = rec.rules as { reason?: string } | undefined;
  const claim = rec.claim ?? {};
  return `<article class="card${hit ? " hit" : ""}">
    <div class="head">
      <span class="seq">#${esc(r.seq ?? r.revisionId + 1)}</span>
      <span class="badge ${esc(action)}">${esc(action)}</span>
      ${settled ? `<span class="badge paid">paid ${esc(usdc(settled.amount))}</span>` : ""}
      <span class="badge ${r.linked ? "link" : "bad"}">${r.linked ? "chain linked" : "not linked"}</span>
      ${claim.amount ? `<span class="muted">claim ${esc(usdc(String(claim.amount)))} to <span class="mono">${esc(short(String(claim.payout ?? "")))}</span></span>` : ""}
    </div>
    <p class="reason">${esc(final.reason ?? r.error)}</p>
    ${
      rules || model
        ? `<div class="voices">
            ${rules ? `<div class="voice"><b>Contract rules</b>${esc(rules.reason)}</div>` : ""}
            ${model ? `<div class="voice"><b>Claude</b>${esc(model.reason)}${model.concerns?.length ? `<ul>${model.concerns.map((c) => `<li>${esc(c)}</li>`).join("")}</ul>` : ""}</div>` : `<div class="voice"><b>Claude</b>Not asked: the rules decided this one.</div>`}
          </div>`
        : ""
    }
    <div class="rows">
      <div class="k">On Arc</div><div class="v">${evs.length ? evs.map(eventLine).join("") : `<span class="muted">no payment: ${esc(action === "pay" ? "not sent yet" : "the agent did not pay")}</span>`}</div>
      <div class="k">Hash on Arc</div><div class="v">${evs.length ? esc(evs[0]!.hash) : `<span class="muted">none (nothing was sent on Arc for this decision)</span>`}</div>
      <div class="k">Recomputed here</div><div class="v">${esc(r.hash ?? "—")} ${evs.length ? (evs.every((e) => e.hash.toLowerCase() === r.hash?.toLowerCase()) ? `<span class="ok">✓ match</span>` : `<span class="bad">✗ differs</span>`) : ""}</div>
      <div class="k">Previous hash</div><div class="v">${esc(rec.prevHash ?? "—")}</div>
      <div class="k">Walrus blob</div><div class="v">${r.blobId ? `<a href="${esc(links.walrusBlob(r.blobId))}" target="_blank" rel="noopener">${esc(r.blobId)}</a>` : "—"}</div>
      <div class="k">Morse revision</div><div class="v">entry ${esc(entryId)} · revision ${esc(r.revisionId)} · <a href="${esc(links.suiObject(r.blobObjectId))}" target="_blank" rel="noopener">blob object ${esc(short(r.blobObjectId))}</a> · written by ${esc(r.author === MORSE.agentAddress ? "the agent's PublisherCap" : short(r.author))}</div>
    </div>
    <details><summary>Record bytes as stored on Walrus</summary><pre>${esc(r.raw ? JSON.stringify(JSON.parse(r.raw), null, 2) : r.error)}</pre></details>
  </article>`;
}

function render(log: OrgCheck, verdict: { ok: boolean; title: string; text: string }, hitTx?: string) {
  const payments = Object.values(log.arc).flat().filter((e) => e.name === "Settled").length;
  $("#result").innerHTML = `
    <div class="verdict ${verdict.ok ? "ok" : "bad"}"><div class="big">${verdict.ok ? "✓" : "✗"}</div><div><h2>${esc(verdict.title)}</h2><p>${esc(verdict.text)}</p></div></div>
    <div class="summary">
      <div class="kv"><div class="k">Business</div><div class="v"><a href="https://explorer.testnet.arc.io/address/${esc(log.org)}" target="_blank" rel="noopener">${esc(short(log.org))}</a></div></div>
      <div class="kv"><div class="k">Morse entry</div><div class="v">#${esc(log.entryId)} in "${esc(MORSE.collection)}"</div></div>
      <div class="kv"><div class="k">Decisions on Walrus</div><div class="v">${log.revisions.length}</div></div>
      <div class="kv"><div class="k">Hash chain</div><div class="v ${log.intact ? "ok" : "bad"}">${log.intact ? "intact from genesis" : "broken"}</div></div>
      <div class="kv"><div class="k">Payments verified</div><div class="v">${log.paymentsVerified} of ${payments}</div></div>
    </div>
    <div class="timeline">${[...log.revisions].reverse().map((r) => card(r, log.arc[r.revisionId] ?? [], log.entryId, hitTx)).join("")}</div>`;
}

async function check(q: string) {
  q = q.trim();
  const btn = $<HTMLButtonElement>("#go");
  btn.disabled = true;
  $("#result").innerHTML = "";
  resetSteps();
  history.replaceState(null, "", `?q=${encodeURIComponent(q)}`);
  try {
    if (/^0x[0-9a-fA-F]{64}$/.test(q)) {
      const r = await verifyArcTx(q as Hex, { onProgress: progress });
      finishSteps();
      if (!r.log || !r.org) throw new Error("This transaction has no SendSure (Mandate) events.");
      const paid = r.events.filter((e) => e.name === "Settled");
      render(
        r.log,
        r.verified
          ? { ok: true, title: paid.length ? `Verified: this ${usdc(paid[0]!.amount)} payment matches the agent's decision on Walrus` : "Verified: every SendSure event in this transaction matches a decision on Walrus", text: `Arc tx ${short(q)} carries the hash of decision #${r.events[0]?.match?.seq}, and the chain behind it is intact back to genesis.` }
          : { ok: false, title: "Not verified", text: "At least one SendSure event in this transaction has no matching, linked decision on Walrus." },
        q,
      );
    } else if (/^0x[0-9a-fA-F]{40}$/.test(q)) {
      $(`.step[data-step="arc-tx"]`).classList.add("skip");
      const log = await verifyOrg(q, { onProgress: progress });
      finishSteps();
      if (log.entryId === null) throw new Error("This business has not published decisions to Morse.");
      const payments = Object.values(log.arc).flat().filter((e) => e.name === "Settled").length;
      const ok = log.intact && log.paymentsVerified === payments;
      render(log, ok
        ? { ok: true, title: `Verified: ${log.revisions.length} decisions on Walrus, ${payments} payment(s) on Arc, all matching`, text: "Every record links to the one before it, and every payment on Arc carries the hash of one of them." }
        : { ok: false, title: "Not verified", text: log.intact ? "Some payments on Arc have no matching decision on Walrus." : "The decision chain on Walrus is broken." });
    } else throw new Error("Paste an Arc transaction hash (0x + 64 hex) or a business address (0x + 40 hex).");
  } catch (err) {
    $("#result").innerHTML = `<div class="err">${esc(err instanceof Error ? err.message : err)}</div>`;
  } finally {
    btn.disabled = false;
  }
}

async function init() {
  $("#cli").textContent = [
    `# every business that published, with its revision count`,
    `morse --network testnet entry list -P ${MORSE.publicationId} -C ${MORSE.collection}`,
    ``,
    `# decision 4 of Northwind Studio (entry 0, revision 3), straight from Walrus`,
    `morse --network testnet entry read 0 3 -P ${MORSE.publicationId} -C ${MORSE.collection} --via-aggregator`,
  ].join("\n");
  $("#pub").innerHTML = `Morse publication <a href="${links.suiObject(MORSE.publicationId)}" target="_blank" rel="noopener">${short(MORSE.publicationId)}</a> ("${MORSE.slug}")`;
  $("#form").addEventListener("submit", (e) => {
    e.preventDefault();
    void check($<HTMLInputElement>("#q").value);
  });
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
  add("A 0.8 USDC payment", "0x9b5de3ac5b78ee9b43e3c37ffb1f1f368cf7d5cd5606c4b11b23813270b36e36");
  const q = new URLSearchParams(location.search).get("q");
  if (q) {
    $<HTMLInputElement>("#q").value = q;
    void check(q);
  }
  for (const b of await listBusinesses().catch(() => [])) add(`${NAMES[b.org.toLowerCase()] ?? `Business ${short(b.org, 4)}`} · ${b.decisions} decisions`, b.org);
}

void init();
