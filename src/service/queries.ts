import { found, identifier, interval, requireRule, role, total } from "../domain/shared.js";
import type { Actor } from "../domain/shared.js";
import { orderAt } from "../intake/orders.js";
import type { Order } from "../intake/orders.js";
import { acceptedQuote, quoteHistory } from "../offer/quotes.js";
import { currentPrices, categoryPrices } from "../offer/catalog.js";
import { offerWindows } from "../dispatch/calendar.js";
import type { Window } from "../dispatch/calendar.js";
import { stockBalance } from "../dispatch/materials.js";
import { evidenceForVisit } from "../field/evidence.js";
import { invoiceBalance } from "../settlement/invoice.js";
import { claimsForOrder, claimChain, withheldTotal } from "../aftercare/claims.js";
import type { Ledger } from "../persistence/database.js";
import type { State } from "../persistence/state.js";

function readAllowed(state: State, order: Order, actor: Actor): void {
  if (actor.role === "customer") {
    requireRule(actor.id === order.customer, "OWNER", "不能读取其他客户工单", 403);
  }
  if (actor.role === "technician") {
    const visit = order.liveVisit ? state.calendar.visits[order.liveVisit] : undefined;
    requireRule(visit?.employee === actor.id, "ASSIGNMENT", "当前技师未获派该工单", 403);
  }
}

export function orderDetail(ledger: Ledger, id: string, actor: Actor) {
  const { revision, value: state } = ledger.read();
  const order = orderAt(state.orders, id);
  readAllowed(state, order, actor);
  const visits = Object.values(state.calendar.visits).filter(item => item.orderId === order.id)
    .sort((a, b) => a.scheduled.at - b.scheduled.at || a.id.localeCompare(b.id));
  if (actor.role === "technician") {
    const visit = found(visits.find(item => item.id === order.liveVisit), "当前预约");
    const quote = found(visit.quoteId ? state.quotes[visit.quoteId] : undefined, "当前报价");
    return {
      revision, order: { id: order.id, location: order.location, issue: order.issue, asset: order.asset },
      visits: [visit], workScope: quote.lines.map(item => ({ id: item.id, scope: item.scope, units: item.quantity })),
      evidence: evidenceForVisit(state.evidence, visit.id), records: state.field.actual[visit.id] ?? {},
    };
  }
  const invoice = order.invoice ? state.invoices[order.invoice] : undefined;
  const withheld = invoice ? withheldTotal(state.claims, invoice) : undefined;
  const orderRevisits = Object.values(state.revisits).filter(item => item.orderId === order.id)
    .sort((a, b) => a.scheduled.at - b.scheduled.at || a.id.localeCompare(b.id))
    .map(revisit => ({
      id: revisit.id,
      claimId: revisit.claimId,
      visitId: revisit.visitId,
      status: revisit.status,
      scheduled: revisit.scheduled,
      diagnosis: revisit.diagnosis,
      invoiceId: revisit.invoiceId,
      closed: revisit.closed,
    }));
  return {
    revision, order, quotes: quoteHistory(state.quotes, order.id), visits,
    fulfillment: visits.map(visit => ({
      visitId: visit.id, evidence: evidenceForVisit(state.evidence, visit.id),
      confirmations: state.field.completion[visit.id] ?? [],
    })),
    invoice, balance: invoice ? invoiceBalance(invoice, withheld) : undefined,
    claims: claimsForOrder(state.claims, order.id),
    revisits: orderRevisits,
    revisitInvoices: Object.values(state.revisitInvoices).filter(item => item.orderId === order.id),
  };
}

export function claimDetail(ledger: Ledger, id: string, actor: Actor) {
  const { revision, value: state } = ledger.read();
  const claim = found(state.claims[identifier(id, "售后单号")], "售后单");
  const order = orderAt(state.orders, claim.orderId);
  if (actor.role === "customer") {
    requireRule(actor.id === order.customer, "OWNER", "不能读取其他客户的售后单", 403);
  } else {
    role(actor, "desk", "reviewer", "finance", "technician");
  }
  const invoice = found(state.invoices[claim.invoiceId], "账单");
  const chain = claimChain(state.claims, claim).map(entry => ({
    id: entry.id,
    lineId: entry.lineId,
    kind: entry.kind,
    opened: entry.opened,
    coveredUntil: entry.coveredUntil,
    followOf: entry.followOf,
    resolved: entry.resolved,
  }));
  const chainIds = new Set(chain.map(entry => entry.id));
  const revisits = Object.values(state.revisits)
    .filter(item => chainIds.has(item.claimId))
    .sort((a, b) => a.scheduled.at - b.scheduled.at || a.id.localeCompare(b.id))
    .map(revisit => ({
      id: revisit.id,
      claimId: revisit.claimId,
      visitId: revisit.visitId,
      status: revisit.status,
      scheduled: revisit.scheduled,
      plannedParts: revisit.plannedParts,
      visit: state.calendar.visits[revisit.visitId],
      diagnosis: revisit.diagnosis,
      quote: revisit.quote ? {
        id: revisit.quote.id,
        totalCents: revisit.quote.totalCents,
        digest: revisit.quote.digest,
        accepted: revisit.quote.accepted,
        declined: revisit.quote.declined,
        lines: revisit.quote.lines,
      } : undefined,
      completion: revisit.completion,
      invoiceId: revisit.invoiceId,
      invoice: revisit.invoiceId ? state.revisitInvoices[revisit.invoiceId] : undefined,
      closed: revisit.closed,
    }));
  return {
    revision,
    claim,
    order: { id: order.id, customer: order.customer, location: order.location, asset: order.asset },
    invoiceLine: invoice.lines.find(line => line.id === claim.lineId),
    chain,
    revisits,
  };
}

export function revisitDetailView(ledger: Ledger, id: string, actor: Actor) {
  const { revision, value: state } = ledger.read();
  const revisit = found(state.revisits[identifier(id, "返修单号")], "返修单");
  const order = orderAt(state.orders, revisit.orderId);
  const visit = found(state.calendar.visits[revisit.visitId], "返修预约");
  if (actor.role === "customer") {
    requireRule(actor.id === order.customer, "OWNER", "不能读取其他客户的返修单", 403);
  } else if (actor.role === "technician") {
    requireRule(visit.employee === actor.id, "ASSIGNMENT", "当前技师未获派该返修", 403);
  } else {
    role(actor, "desk", "reviewer", "finance");
  }
  const claim = found(state.claims[revisit.claimId], "售后单");
  const invoice = found(state.invoices[claim.invoiceId], "原账单");
  const hold = state.warehouse.holds[visit.id];
  return {
    revision,
    revisit,
    visit,
    claim: {
      id: claim.id, lineId: claim.lineId, kind: claim.kind,
      coveredUntil: claim.coveredUntil, followOf: claim.followOf,
    },
    originalInvoice: { id: invoice.id, lines: invoice.lines, billed: invoice.billed },
    stockHold: hold ? {
      state: hold.state, items: hold.items, opened: hold.opened, closed: hold.closed,
    } : undefined,
    evidence: Object.values(revisit.evidence).sort((a, b) =>
      a.recorded.at - b.recorded.at || a.id.localeCompare(b.id)),
    work: Object.values(revisit.work),
    chargeInvoice: revisit.invoiceId ? state.revisitInvoices[revisit.invoiceId] : undefined,
  };
}

export function publicPrices(ledger: Ledger, category: string) {
  const { revision, at, value: { catalog } } = ledger.read();
  const sheet = currentPrices(catalog, Math.max(at, ledger.now()));
  return { revision, sheet: sheet.id, effectiveAt: sheet.effectiveAt, prices: categoryPrices(sheet, identifier(category)) };
}

export function offeredVisits(ledger: Ledger, id: string, horizon: Window, actor: Actor) {
  role(actor, "desk", "customer");
  const { revision, at, value: state } = ledger.read();
  const order = orderAt(state.orders, id);
  readAllowed(state, order, actor);
  requireRule(order.outcome === "open" && !order.liveVisit, "VISIT_STAGE", "该工单暂不可预约");
  const quote = acceptedQuote(state.quotes, order);
  const materialReady = quote.lines.filter(line => line.price.kind === "part").every(line =>
    stockBalance(state.warehouse, order.location.area, line.price.code).available >= line.quantity);
  return {
    revision, quoteId: quote.id, materialReady,
    windows: materialReady ? offerWindows(state.calendar, order, quote, horizon, Math.max(at, ledger.now())) : [],
  };
}

export function orderJournal(ledger: Ledger, id: string, after: number, limit: number, actor: Actor) {
  role(actor, "desk", "reviewer", "finance", "customer");
  const { value: state } = ledger.read();
  const order = orderAt(state.orders, id);
  readAllowed(state, order, actor);
  return ledger.history(after, limit, order.id);
}

export function warehouseView(ledger: Ledger, area: string, code: string, actor: Actor) {
  role(actor, "desk");
  const { value: { warehouse }, revision } = ledger.read();
  identifier(area, "仓库区域");
  identifier(code, "材料编号");
  return {
    revision, ...stockBalance(warehouse, area, code),
    movements: warehouse.movements.filter(item => item.area === area && item.code === code),
    reservations: Object.values(warehouse.holds)
      .filter(hold => hold.area === area && hold.items.some(item => item.code === code))
      .map(hold => ({
        visit: hold.visitId, state: hold.state, opened: hold.opened, closed: hold.closed,
        items: hold.items.filter(item => item.code === code),
      })),
  };
}

export function cashStatement(ledger: Ledger, start: number, end: number, actor: Actor) {
  role(actor, "finance", "reviewer");
  interval(start, end);
  const { revision, value: { invoices, revisitInvoices } } = ledger.read();
  const inside = (time: number) => start <= time && time < end;
  const rows = Object.values(invoices).flatMap(invoice => {
    const billed = inside(invoice.billed.at) ? invoice.originalCents : 0;
    const paid = total(invoice.payments.filter(x => inside(x.stamp.at)).map(x => x.cents));
    const refunded = total(invoice.refunds.filter(x => inside(x.stamp.at)).map(x => x.cents));
    const credits = total(invoice.credits.filter(x => inside(x.stamp.at)).map(x => x.cents));
    if (!inside(invoice.billed.at) && !paid && !refunded && !credits) {
      return [];
    }
    return [{ invoice: invoice.id, billed, paid, refunded, credits, cash: paid - refunded }];
  });
  for (const invoice of Object.values(revisitInvoices)) {
    const billed = inside(invoice.billed.at) ? invoice.originalCents : 0;
    const paid = total(invoice.payments.filter(x => inside(x.stamp.at)).map(x => x.cents));
    if (!billed && !paid) {
      continue;
    }
    rows.push({ invoice: invoice.id, billed, paid, refunded: 0, credits: 0, cash: paid });
  }
  rows.sort((a, b) => a.invoice.localeCompare(b.invoice));
  return {
    revision, start, end, rows,
    totals: {
      billed: total(rows.map(x => x.billed)),
      paid: total(rows.map(x => x.paid)),
      refunded: total(rows.map(x => x.refunded)),
      credits: total(rows.map(x => x.credits)),
      cash: total(rows.map(x => x.cash)),
    },
  };
}
