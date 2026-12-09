import { getDb } from "../../../../lib/db";
import { limitIp, respond } from "../../../../lib/http";
import { indexerTick } from "../../../../lib/indexer";
import { fillCreators, ownersOrgs } from "../../../../lib/orgTrust";
import { toAddress } from "../../../../lib/relayer";

export const dynamic = "force-dynamic";

/**
 * ?owner=0x… Orgs this owner asked for: created through SendSure's relayer or by the owner's own wallet
 * (public chain facts). An org a stranger created in the owner's name is left out (see lib/orgTrust.ts).
 */
export function GET(req: Request) {
  return respond(async () => {
    limitIp(req, "org-mine", 60);
    const owner = toAddress(new URL(req.url).searchParams.get("owner"), "owner");
    await indexerTick({ maxWindows: 3, minIntervalSec: 5 }).catch(() => null);
    const db = await getDb();
    await fillCreators(db, { owner }).catch(() => 0);
    return { owner, orgs: await ownersOrgs(db, owner) };
  });
}
