import { found, identifier, requireRule, text } from "../domain/shared.js";
import type { Stamp } from "../domain/shared.js";
import type { State } from "../persistence/state.js";
import type { Mutation } from "../persistence/database.js";
import { cancelOrder, completeOrder, openOrder, orderAt } from "../intake/orders.js";
import type { RequestInput } from "../intake/orders.js";
import { publishPrices } from "../offer/catalog.js";
import type { PriceInput } from "../offer/catalog.js";
import { acceptedQuote, confirmQuote, declineQuote, issueQuote } from "../offer/quotes.js";
import type { Selection } from "../offer/quotes.js";
import { beginVisit, cancelVisit, finishVisit, moveVisit, registerShift, scheduleVisit } from "../dispatch/calendar.js";
import type { Shift, Window } from "../dispatch/calendar.js";
import { consumeParts, holdParts, postMovement, releaseParts, stockBalance } from "../dispatch/materials.js";
import { recordEvidence } from "../field/evidence.js";
import type { EvidenceInput } from "../field/evidence.js";
import { acceptCompletion, confirmable, disputeCompletion, logWork, sendCompletion } from "../field/work.js";
import type { WorkInput } from "../field/work.js";
import { issueInvoice, settlePayment, settleRefund } from "../settlement/invoice.js";
import type { Payment } from "../settlement/invoice.js";
import { addClaimNote, assessClaim, openClaim, resolveClaim, withheldTotal } from "../aftercare/claims.js";
import type { ClaimInput } from "../aftercare/claims.js";
import {
  acceptRevisitCompletion, beginRevisit, cancelRevisit, confirmRevisitQuote,
  declineRevisitQuote, issueRevisitQuote, logRevisitWork, moveRevisit, objectRevisitCompletion,
  recordRevisitDiagnosis, recordRevisitEvidence, revisitNoShow, revisitWindows, scheduleRevisit,
  sendRevisitCompletion, reviewFaultCause, settleRevisitPayment,
} from "../aftercare/revisits.js";
import type {
  DiagnosisInput, RevisitEvidenceInput, RevisitPlanInput, RevisitWorkInput,
} from "../aftercare/revisits.js";
import type { PlannedPart } from "../dispatch/materials.js";

interface OrderKey { order: string }
interface VisitKey { visit: string }
interface ClaimKey { claim: string }
interface InvoiceKey { invoice: string }
interface Why { reason: string }
interface Digest { digest: string }

export interface ActionInputs {
  "price.publish": { id: string; effectiveAt: number; entries: PriceInput[] };
  "order.open": RequestInput;
  "order.cancel": OrderKey & Why;
  "quote.issue": OrderKey & { id: string; validUntil: number; selections: Selection[] };
  "quote.confirm": OrderKey & Digest & { quote: string };
  "quote.decline": OrderKey & Why & { quote: string };
  "shift.register": Shift;
  "stock.adjust": { area: string; code: string; amount: number; reason: string };
  "visit.schedule": OrderKey & Window & { id: string; shift: string };
  "visit.move": VisitKey & Window & { shift: string };
  "visit.cancel": VisitKey & Why;
  "visit.begin": VisitKey;
  "evidence.record": VisitKey & EvidenceInput;
  "work.log": VisitKey & WorkInput;
  "work.send": VisitKey;
  "work.object": VisitKey & Digest & Why;
  "work.confirm": VisitKey & Digest;
  "payment.record": InvoiceKey & { id: string; cents: number; channel: Payment["channel"] };
  "refund.record": InvoiceKey & { id: string; cents: number };
  "claim.open": OrderKey & ClaimInput;
  "claim.note": ClaimKey & { note: string; sha256?: string };
  "claim.assess": ClaimKey & { remedy: "none" | "refund" | "revisit"; cents: number; note: string };
  "claim.resolve": ClaimKey & { note: string };
  "revisit.windows": ClaimKey & Window & { durationMinutes: number; parts: PlannedPart[] };
  "revisit.schedule": RevisitPlanInput;
  "revisit.move": { revisit: string } & Window & { shift: string; parts: PlannedPart[] };
  "revisit.cancel": { revisit: string; reason: string };
  "revisit.noshow": { revisit: string; reason: string };
  "revisit.begin": { revisit: string };
  "revisit.diagnose": { revisit: string } & DiagnosisInput;
  "revisit.cause": { revisit: string; cause: "original" | "new"; note: string };
  "revisit.evidence": { revisit: string } & RevisitEvidenceInput;
  "revisit.work": { revisit: string } & RevisitWorkInput;
  "revisit.quote": {
    revisit: string; id: string; validUntil: number;
    selections: Array<{ code: string; quantity: number; scope: string }>;
  };
  "revisit.quote.confirm": { revisit: string; digest: string; acceptedLines: string[] };
  "revisit.quote.decline": { revisit: string; reason: string };
  "revisit.completion.send": { revisit: string };
  "revisit.completion.object": { revisit: string; digest: string; reason: string };
  "revisit.completion.confirm": { revisit: string; digest: string };
  "revisit.payment": { invoice: string; id: string; cents: number; channel: Payment["channel"] };
}

type Handlers = {
  [K in keyof ActionInputs]: (s: State, x: ActionInputs[K], at: Stamp) => Mutation<unknown>;
};

function visitContext(state: State, visitId: string) {
  const visit = found(state.calendar.visits[identifier(visitId, "预约号")], "预约");
  const order = orderAt(state.orders, visit.orderId);
  const quote = found(visit.quoteId ? state.quotes[visit.quoteId] : undefined, "确认报价");
  return { order, visit, quote };
}

function claimContext(state: State, id: string) {
  const claim = found(state.claims[identifier(id, "售后单号")], "售后");
  const order = orderAt(state.orders, claim.orderId);
  const invoice = found(state.invoices[claim.invoiceId], "账单");
  return { claim, order, invoice };
}

function result<T>(subject: string, value: T) {
  return { subject, value };
}

export const handlers: Handlers = {
  "price.publish"(s, x, stamp) {
    return result(x.id, publishPrices(s.catalog, x.id, x.effectiveAt, x.entries, stamp));
  },
  "order.open"(s, x, stamp) {
    return result(x.id, openOrder(s.orders, x, stamp));
  },
  "order.cancel"(s, x, stamp) {
    const order = orderAt(s.orders, x.order);
    cancelOrder(order, x.reason, stamp);
    return result(order.id, order);
  },
  "quote.issue"(s, x, stamp) {
    const order = orderAt(s.orders, x.order);
    return result(order.id, issueQuote(s.quotes, s.catalog, order, x.id, x.validUntil, x.selections, stamp));
  },
  "quote.confirm"(s, x, stamp) {
    const order = orderAt(s.orders, x.order);
    return result(order.id, confirmQuote(found(s.quotes[identifier(x.quote)], "报价"), order, x.digest, stamp));
  },
  "quote.decline"(s, x, stamp) {
    const order = orderAt(s.orders, x.order);
    return result(order.id, declineQuote(found(s.quotes[identifier(x.quote)], "报价"), order, x.reason, stamp));
  },
  "shift.register"(s, x, stamp) {
    return result(x.id, registerShift(s.calendar, x, stamp));
  },
  "stock.adjust"(s, x, stamp) {
    return result(x.area, postMovement(s.warehouse, x.area, x.code, x.amount, x.reason, stamp));
  },
  "visit.schedule"(s, x, stamp) {
    const order = orderAt(s.orders, x.order);
    const quote = acceptedQuote(s.quotes, order);
    const visit = scheduleVisit(s.calendar, order, quote, x.id, x.shift, x, stamp);
    holdParts(s.warehouse, order.location.area, visit, quote, stamp);
    return result(order.id, visit);
  },
  "visit.move"(s, x, stamp) {
    const { order, quote, visit } = visitContext(s, x.visit);
    return result(order.id, moveVisit(s.calendar, order, quote, visit, x.shift, x, stamp));
  },
  "visit.cancel"(s, x, stamp) {
    const { order, visit } = visitContext(s, x.visit);
    cancelVisit(order, visit, text(x.reason, "取消原因"), stamp);
    releaseParts(s.warehouse, visit, stamp);
    return result(order.id, visit);
  },
  "visit.begin"(s, x, stamp) {
    const { order, visit } = visitContext(s, x.visit);
    return result(order.id, beginVisit(visit, stamp));
  },
  "evidence.record"(s, x, stamp) {
    const { order, visit, quote } = visitContext(s, x.visit);
    return result(order.id, recordEvidence(s.evidence, visit, quote, x, stamp));
  },
  "work.log"(s, x, stamp) {
    const { order, visit, quote } = visitContext(s, x.visit);
    return result(order.id, logWork(s.field, s.evidence, visit, quote, x, stamp));
  },
  "work.send"(s, x, stamp) {
    const { order, visit, quote } = visitContext(s, x.visit);
    return result(order.id, sendCompletion(s.field, visit, quote, stamp));
  },
  "work.object"(s, x, stamp) {
    const { order, visit } = visitContext(s, x.visit);
    return result(order.id, disputeCompletion(s.field, order, visit, x.digest, x.reason, stamp));
  },
  "work.confirm"(s, x, stamp) {
    const { order, visit, quote } = visitContext(s, x.visit);
    const completion = confirmable(s.field, order, visit, x.digest, stamp);
    acceptCompletion(completion, stamp);
    const invoice = issueInvoice(s.invoices, order, quote, completion, stamp);
    const used = new Map<string, number>();
    for (const line of quote.lines.filter(item => item.price.kind === "part")) {
      const actual = found(completion.lines.find(item => item.lineId === line.id), "材料施工记录");
      used.set(line.price.code, actual.quantity);
    }
    finishVisit(visit, stamp);
    consumeParts(s.warehouse, visit, used, stamp);
    completeOrder(order, invoice.id, stamp);
    return result(order.id, invoice);
  },
  "payment.record"(s, x, stamp) {
    const invoice = found(s.invoices[identifier(x.invoice)], "账单");
    const withheld = withheldTotal(s.claims, invoice);
    const revisitReceipts = new Set(
      Object.values(s.revisitInvoices).flatMap(entry => entry.payments.map(payment => payment.id)),
    );
    return result(invoice.orderId, settlePayment(s.invoices, invoice, x.id, x.cents,
      x.channel, withheld, stamp, revisitReceipts));
  },
  "refund.record"(s, x, stamp) {
    const invoice = found(s.invoices[identifier(x.invoice)], "账单");
    const revisitReceipts = new Set(
      Object.values(s.revisitInvoices).flatMap(entry => entry.payments.map(payment => payment.id)),
    );
    return result(invoice.orderId, settleRefund(s.invoices, invoice, x.id, x.cents, stamp, revisitReceipts));
  },
  "claim.open"(s, x, stamp) {
    const order = orderAt(s.orders, x.order);
    requireRule(order.invoice, "CLAIM_ORDER", "工单尚未出账");
    const invoice = found(s.invoices[order.invoice], "账单");
    return result(order.id, openClaim(s.claims, order, invoice, x, stamp));
  },
  "claim.note"(s, x, stamp) {
    const { order, claim } = claimContext(s, x.claim);
    return result(order.id, addClaimNote(claim, order, x.note, x.sha256, stamp));
  },
  "claim.assess"(s, x, stamp) {
    const { order, invoice, claim } = claimContext(s, x.claim);
    return result(order.id, assessClaim(claim, invoice, x.remedy, x.cents, x.note, stamp));
  },
  "claim.resolve"(s, x, stamp) {
    const { order, invoice, claim } = claimContext(s, x.claim);
    return result(order.id, resolveClaim(claim, invoice, s.revisits, x.note, stamp));
  },
  "revisit.windows"(s, x, stamp) {
    const { order, claim } = claimContext(s, x.claim);
    const windows = revisitWindows(s.calendar, claim, order, x, stamp.at, stamp.by);
    const materialReady = x.parts.every(part =>
      stockBalance(s.warehouse, order.location.area, part.code).available >= part.quantity);
    return result(claim.id, {
      claim: claim.id, materialReady,
      windows: materialReady ? windows : [],
    });
  },
  "revisit.schedule"(s, x, stamp) {
    const claim = found(s.claims[identifier(x.claim, "售后单号")], "售后");
    const order = orderAt(s.orders, claim.orderId);
    const revisit = scheduleRevisit(s.revisits, s.calendar, s.warehouse, claim, order, x, stamp);
    return result(order.id, revisit);
  },
  "revisit.move"(s, x, stamp) {
    const revisit = found(s.revisits[identifier(x.revisit, "返修单号")], "返修");
    const order = orderAt(s.orders, revisit.orderId);
    return result(order.id, moveRevisit(s.revisits, s.calendar, s.warehouse, order,
      x.revisit, x.shift, x, x.parts, stamp));
  },
  "revisit.cancel"(s, x, stamp) {
    const revisit = cancelRevisit(s.revisits, s.calendar, s.warehouse, x.revisit, x.reason, stamp);
    return result(revisit.orderId, revisit);
  },
  "revisit.noshow"(s, x, stamp) {
    const revisit = revisitNoShow(s.revisits, s.calendar, s.warehouse, x.revisit, x.reason, stamp);
    return result(revisit.orderId, revisit);
  },
  "revisit.begin"(s, x, stamp) {
    const revisit = beginRevisit(s.revisits, s.calendar, x.revisit, stamp);
    return result(revisit.orderId, revisit);
  },
  "revisit.diagnose"(s, x, stamp) {
    const revisit = found(s.revisits[identifier(x.revisit, "返修单号")], "返修");
    const claim = found(s.claims[revisit.claimId], "售后");
    return result(revisit.orderId, recordRevisitDiagnosis(
      s.revisits, s.calendar, s.invoices, claim, x.revisit, x, stamp));
  },
  "revisit.cause"(s, x, stamp) {
    const revisit = reviewFaultCause(s.revisits, x.revisit, x.cause, x.note, stamp);
    return result(revisit.orderId, revisit);
  },
  "revisit.evidence"(s, x, stamp) {
    const revisit = recordRevisitEvidence(s.revisits, s.calendar, x.revisit, x, stamp);
    return result(s.revisits[x.revisit]!.orderId, revisit);
  },
  "revisit.work"(s, x, stamp) {
    const revisit = found(s.revisits[identifier(x.revisit, "返修单号")], "返修");
    const claim = found(s.claims[revisit.claimId], "售后");
    const executed = logRevisitWork(s.revisits, s.calendar, s.warehouse,
      claim, s.invoices, x.revisit, x, stamp);
    return result(revisit.orderId, executed);
  },
  "revisit.quote"(s, x, stamp) {
    const revisit = found(s.revisits[identifier(x.revisit, "返修单号")], "返修");
    const order = orderAt(s.orders, revisit.orderId);
    const quote = issueRevisitQuote(s.revisits, s.catalog, order, x.revisit,
      x.id, x.validUntil, x.selections, stamp);
    return result(order.id, quote);
  },
  "revisit.quote.confirm"(s, x, stamp) {
    const quote = confirmRevisitQuote(s.revisits, x.revisit, x.digest, x.acceptedLines, stamp);
    return result(s.revisits[x.revisit]!.orderId, quote);
  },
  "revisit.quote.decline"(s, x, stamp) {
    const revisit = declineRevisitQuote(s.revisits, x.revisit, x.reason, stamp);
    return result(revisit.orderId, revisit);
  },
  "revisit.completion.send"(s, x, stamp) {
    const completion = sendRevisitCompletion(s.revisits, s.calendar, x.revisit, stamp);
    return result(s.revisits[x.revisit]!.orderId, completion);
  },
  "revisit.completion.object"(s, x, stamp) {
    const completion = objectRevisitCompletion(s.revisits, x.revisit, x.digest, x.reason, stamp);
    return result(s.revisits[x.revisit]!.orderId, completion);
  },
  "revisit.completion.confirm"(s, x, stamp) {
    const result2 = acceptRevisitCompletion(s.revisits, s.revisitInvoices, s.warehouse,
      s.calendar, x.revisit, x.digest, stamp);
    return result(result2.revisit.orderId, result2);
  },
  "revisit.payment"(s, x, stamp) {
    const entry = settleRevisitPayment(s.invoices, s.revisitInvoices, x.invoice,
      x.id, x.cents, x.channel, stamp);
    const invoice = found(s.revisitInvoices[x.invoice], "返修账单");
    return result(invoice.orderId, entry);
  },
};
