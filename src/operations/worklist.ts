import { epoch, integer, requireRule, role } from "../domain/shared.js";
import type { Actor } from "../domain/shared.js";
import type { Ledger } from "../persistence/database.js";
import type { State } from "../persistence/state.js";
import type { Order } from "../intake/orders.js";
import { claimsForOrder, withheldTotal } from "../aftercare/claims.js";
import { revisitsForClaim } from "../aftercare/revisits.js";
import { invoiceBalance } from "../settlement/invoice.js";
import { currentCompletion } from "../field/work.js";
import { quoteHistory } from "../offer/quotes.js";
import { stockBalance } from "../dispatch/materials.js";

const stages = [
  "prepare-quote", "await-confirmation", "await-stock", "await-booking",
  "await-visit", "visit-late", "onsite", "await-signoff", "signoff-objected",
  "payment-due", "refund-due", "review-claim",
  "revisit-booking", "revisit-await", "revisit-onsite", "revisit-quote",
  "revisit-charge-due", "revisit-late",
  "resolved", "cancelled",
] as const;
export type Stage = (typeof stages)[number];

export interface DeskRow {
  order: string;
  area: string;
  stage: Stage;
  since: number;
  detail: string[];
}

function mainStage(state: State, order: Order, at: number): DeskRow {
  const item = (stage: Stage, since: number, detail: string[] = []): DeskRow =>
    ({ order: order.id, area: order.location.area, stage, since, detail });
  if (order.outcome === "cancelled") {
    return item("cancelled", order.resolution?.stamp.at ?? order.opened.at);
  }
  const claim = claimsForOrder(state.claims, order.id).find(x => !x.resolved);
  if (claim) {
    const revisitStage = revisitStageFor(state, claim.id, at);
    if (revisitStage) {
      return item(revisitStage.stage, revisitStage.since, revisitStage.detail);
    }
    return item("review-claim", claim.opened.at, [claim.id, claim.lineId]);
  }
  const invoice = order.invoice ? state.invoices[order.invoice] : undefined;
  if (invoice) {
    const balance = invoiceBalance(invoice, withheldTotal(state.claims, invoice));
    if (balance.refundable) {
      return item("refund-due", invoice.credits.at(-1)?.stamp.at ?? invoice.billed.at, [String(balance.refundable)]);
    }
    if (balance.collectible) {
      return item("payment-due", invoice.billed.at, [String(balance.collectible)]);
    }
    return item("resolved", invoice.billed.at);
  }
  const visit = order.liveVisit ? state.calendar.visits[order.liveVisit] : undefined;
  if (visit?.status === "onsite") {
    const completion = currentCompletion(state.field, visit.id);
    const objection = completion?.objections.at(-1);
    if (objection) {
      return item("signoff-objected", objection.stamp.at, [objection.reason]);
    }
    return completion ? item("await-signoff", completion.sent.at, [visit.id])
      : item("onsite", visit.started?.at ?? visit.start, [visit.id]);
  }
  if (visit?.status === "scheduled") {
    return at >= visit.end ? item("visit-late", visit.end, [visit.id])
      : item("await-visit", visit.scheduled.at, [visit.id]);
  }
  const accepted = order.acceptedQuote ? state.quotes[order.acceptedQuote] : undefined;
  if (accepted?.accepted) {
    const missing = accepted.lines.filter(line => line.price.kind === "part" &&
      stockBalance(state.warehouse, order.location.area, line.id).available < line.quantity);
    return missing.length ? item("await-stock", accepted.accepted.at, missing.map(line => line.id))
      : item("await-booking", accepted.accepted.at);
  }
  const active = quoteHistory(state.quotes, order.id)
    .find(quote => !quote.declined && quote.supersededAt === undefined && at < quote.validUntil);
  return active ? item("await-confirmation", active.published.at, [active.id]) : item("prepare-quote", order.opened.at);
}

function revisitStageFor(
  state: State, claimId: string, at: number,
): { stage: Stage; since: number; detail: string[] } | undefined {
  const latest = revisitsForClaim(state.revisits, claimId).at(-1);
  if (!latest) {
    const claim = state.claims[claimId];
    return claim?.assessment?.remedy === "revisit"
      ? { stage: "revisit-booking", since: claim.assessment.stamp.at, detail: [claimId] }
      : undefined;
  }
  const visit = state.calendar.visits[latest.visitId];
  const detail = [latest.id, latest.visitId];
  switch (latest.status) {
    case "scheduled":
      return visit && at >= visit.end
        ? { stage: "revisit-late", since: visit.end, detail }
        : { stage: "revisit-await", since: latest.scheduled.at, detail };
    case "diagnosis":
    case "repairing":
      return { stage: "revisit-onsite", since: visit?.started?.at ?? latest.scheduled.at, detail };
    case "awaiting-quote":
    case "quoted":
      return { stage: "revisit-quote", since: latest.diagnosis?.recorded.at ?? latest.scheduled.at, detail };
    case "completed": {
      if (latest.invoiceId) {
        const invoice = state.revisitInvoices[latest.invoiceId];
        return { stage: "revisit-charge-due", since: invoice?.billed.at ?? latest.scheduled.at, detail };
      }
      return undefined;
    }
    case "cancelled":
    case "noshow":
      return { stage: "revisit-booking", since: latest.closed?.stamp.at ?? latest.scheduled.at, detail };
    default:
      return undefined;
  }
}

export function deskQueue(ledger: Ledger, actor: Actor, stage: string | null, limit: number) {
  role(actor, "desk");
  integer(limit, "最大列表项数", 1, 200);
  requireRule(stage === null || stages.includes(stage as Stage), "STAGE", "未知的工作台状态", 400);
  const { revision, at, value } = ledger.read();
  const viewedAt = epoch(Math.max(at, ledger.now()));
  const rows = Object.values(value.orders).map(order => mainStage(value, order, viewedAt))
    .filter(row => !stage || row.stage === stage)
    .sort((a, b) => a.since - b.since || a.order.localeCompare(b.order));
  return { revision, viewedAt, total: rows.length, items: rows.slice(0, limit) };
}
