import { fingerprint, requireRule, total } from "../domain/shared.js";
import type { State } from "../persistence/state.js";
import type { Order } from "../intake/orders.js";
import type { Visit } from "../dispatch/calendar.js";
import { intersects } from "../domain/shared.js";
import { stockBalance } from "../dispatch/materials.js";
import type { Invoice } from "../settlement/invoice.js";
import type { Revisit } from "../aftercare/revisits.js";
import { activeRevisit } from "../aftercare/claims.js";

export interface Finding {
  code: string;
  subject: string;
  message: string;
}

function finding(out: Finding[], ok: unknown, code: string, subject: string, message: string): void {
  if (!ok) {
    out.push({ code, subject, message });
  }
}

function checkOrder(state: State, order: Order, out: Finding[]): void {
  const quote = order.acceptedQuote ? state.quotes[order.acceptedQuote] : undefined;
  const visit = order.liveVisit ? state.calendar.visits[order.liveVisit] : undefined;
  if (order.acceptedQuote) {
    finding(out, quote?.accepted && quote.orderId === order.id,
      "ORDER_QUOTE", order.id, "工单确认报价缺失或属于另一工单");
  }
  if (order.liveVisit) {
    finding(out, visit && visit.orderId === order.id && visit.status !== "cancelled",
      "ORDER_VISIT", order.id, "工单预约缺失或已取消");
    finding(out, visit?.quoteId === quote?.id, "ORDER_TERMS", order.id, "预约引用的报价不同");
  }
  if (order.outcome === "completed") {
    finding(out, order.invoice && state.invoices[order.invoice]?.orderId === order.id
      && visit?.status === "finished", "COMPLETION", order.id, "完结工单缺少已完工预约或账单");
  }
  if (order.outcome === "cancelled") {
    finding(out, !order.liveVisit && !order.invoice, "CANCELLATION", order.id, "已取消工单仍有预约或账单");
  }
}

function checkVisit(state: State, visit: Visit, out: Finding[]): void {
  const { id } = visit;
  const order = state.orders[visit.orderId];
  const shift = state.calendar.shifts[visit.shift];
  if (visit.kind === "revisit") {
    checkRevisitVisit(state, visit, out);
    finding(out, shift?.employee === visit.employee && visit.start >= shift.start && visit.end <= shift.end
      && shift.area === order?.location.area && shift.categories.includes(order.category),
      "VISIT_SHIFT", id, "返修预约超出了技师班次承诺");
    return;
  }
  const quote = state.quotes[visit.quoteId!];
  const hold = state.warehouse.holds[id];
  finding(out, order && quote?.orderId === order.id, "VISIT_SOURCE", id, "预约未关联到本工单的报价");
  finding(out, shift?.employee === visit.employee && visit.start >= shift.start && visit.end <= shift.end
    && shift.area === order?.location.area && shift.categories.includes(order.category),
    "VISIT_SHIFT", id, "预约超出了技师班次承诺");
  const wanted = visit.status === "finished" ? "consumed"
    : visit.status === "cancelled" || visit.status === "noshow" ? "released" : "held";
  finding(out, hold?.state === wanted && hold.quoteId === visit.quoteId, "VISIT_STOCK", id, "预约与库存预留状态不同步");
  if (hold && quote) {
    const requested = quote.lines.filter(x => x.price.kind === "part");
    finding(out, hold.items.length === requested.length && hold.items.every(item =>
      requested.some(q => q.price.code === item.code && q.quantity === item.quantity)),
    "HOLD_TERMS", id, "库存预留未覆盖报价材料与数量");
  }
  const versions = state.field.completion[id] ?? [];
  for (const [index, version] of versions.entries()) {
    const { visitId, quoteId, lines, sent } = version;
    finding(out, version.digest === fingerprint({ visitId, quoteId, lines, sent }),
      "COMPLETION_DIGEST", id, "完工确认单摘要与历史明细不一致");
    finding(out, visitId === id && quoteId === visit.quoteId,
      "COMPLETION_SCOPE", id, "完工单引用错了报价或预约");
    if (index < versions.length - 1) {
      finding(out, !version.accepted && version.objections.length > 0,
        "COMPLETION_HISTORY", id, "上一份完工确认单未被提出异议就已被替换");
    }
    for (const line of lines) {
      finding(out, line.evidenceIds.every(key => state.evidence[key]?.visitId === id &&
        state.evidence[key]?.lineId === line.lineId), "COMPLETION_EVIDENCE", id, "完工明细引用了其他工作凭证");
    }
  }
  if (visit.status === "finished") {
    const latest = versions.at(-1);
    finding(out, latest?.accepted, "FINISHED_CONSENT", id, "完工预约没有客户确认记录");
    finding(out, hold && latest && hold.items.every(item =>
      latest.lines.find(line => line.lineId === item.code)?.quantity === item.used),
    "HOLD_ACTUAL", id, "扣减材料的数量与客户确认的施工数量不同");
  }
}

function checkRevisitVisit(state: State, visit: Visit, out: Finding[]): void {
  const { id } = visit;
  const claim = visit.claimId ? state.claims[visit.claimId] : undefined;
  const revisit = Object.values(state.revisits).find(item => item.visitId === id);
  finding(out, claim && revisit?.claimId === claim.id && revisit.orderId === visit.orderId,
    "REVISIT_SOURCE", id, "返修预约没有关联到有效售后单");
  finding(out, claim?.assessment?.remedy === "revisit",
    "REVISIT_ASSESS", id, "返修预约缺少复查认定");
  const hold = state.warehouse.holds[id];
  const terminal = visit.status === "cancelled" || visit.status === "noshow";
  const wanted = visit.status === "finished" ? "consumed" : terminal ? "released" : "held";
  finding(out, hold?.state === wanted && hold?.claimId === claim?.id,
    "REVISIT_STOCK", id, "返修预约与库存预留状态不同步");
  if (hold && revisit) {
    finding(out, hold.items.length === revisit.plannedParts.length && hold.items.every(item =>
      revisit.plannedParts.some(plan => plan.code === item.code && plan.quantity === item.quantity)),
    "REVISIT_HOLD_TERMS", id, "返修预留未覆盖登记的携带材料");
  }
  if (revisit) {
    finding(out, revisit.visitId === id, "REVISIT_VISIT", id, "返修单与预约引用不一致");
    if (revisit.diagnosis) {
      finding(out, revisit.diagnosis.lines.length > 0 && revisit.diagnosis.lines.every(line =>
        claim && state.invoices[claim.invoiceId]?.lines.some(entry => entry.id === line.lineId)),
      "REVISIT_DIAGNOSIS", id, "诊断没有指向原维修项目");
    }
    if (revisit.completion) {
      const snapshot = {
        revisitId: revisit.id, lines: revisit.completion.lines, sent: revisit.completion.sent,
      };
      finding(out, revisit.completion.digest === fingerprint(snapshot),
        "REVISIT_COMPLETION_DIGEST", id, "返修完工单摘要与明细不一致");
      for (const line of revisit.completion.lines) {
        finding(out, line.evidenceIds.every(key =>
          revisit.evidence[key]?.lineId === line.lineId),
        "REVISIT_EVIDENCE", id, "返修完工明细引用了其他项目凭证");
      }
      if (revisit.status === "completed") {
        finding(out, revisit.completion.accepted, "REVISIT_CONSENT", id, "返修完工缺少客户确认");
      }
    }
    if (revisit.quote?.accepted) {
      const accepted = revisit.quote.lines.filter(line => line.accepted);
      const charged = revisit.completion?.lines.filter(line =>
        line.branch === "charge") ?? [];
      for (const line of charged) {
        const quoted = accepted.find(entry => entry.id === line.lineId);
        finding(out, quoted && line.quantity <= quoted.quantity,
          "REVISIT_CHARGE_SCOPE", id, "收费施工超出客户同意的报价范围");
      }
    } else if (revisit.completion) {
      finding(out, revisit.completion.lines.every(line => line.branch === "free"),
        "REVISIT_FREE_ONLY", id, "新报价未同意时不能包含收费完工");
    }
    if (revisit.completion?.lines.some(line => line.branch === "charge" && line.quantity > 0)) {
      finding(out, revisit.quote?.accepted !== undefined,
        "REVISIT_CHARGE_CONSENT", id, "收费完工缺少客户已同意的新报价");
    }
    if (revisit.invoiceId) {
      const invoice = state.revisitInvoices[revisit.invoiceId];
      finding(out, invoice?.revisitId === revisit.id &&
        invoice.completionDigest === revisit.completion?.digest,
      "REVISIT_BILL_SOURCE", id, "返修账单无法回溯到已确认完工单");
    }
  }
}

function checkRevisitInvoices(state: State, out: Finding[]): void {
  const seen = new Set<string>();
  for (const invoice of Object.values(state.revisitInvoices)) {
    const revisit = state.revisits[invoice.revisitId];
    finding(out, revisit?.invoiceId === invoice.id && revisit.status === "completed",
      "REVISIT_BILL", invoice.id, "返修账单没有对应的已完结返修");
    finding(out, invoice.originalCents === total(invoice.lines.map(line => line.cents)),
      "REVISIT_BILL_TOTAL", invoice.id, "返修账单合计不符");
    for (const line of invoice.lines) {
      const quoteLine = revisit?.quote?.lines.find(entry => entry.id === line.id);
      finding(out, quoteLine?.accepted && quoteLine.price.cents === line.centsPerUnit &&
        line.cents === line.centsPerUnit * line.units,
      "REVISIT_BILL_TERMS", invoice.id, "返修账单偏离客户同意的单价");
    }
    finding(out, !seen.has(invoice.id), "REVISIT_BILL_DUPLICATE", invoice.id, "返修账单重复");
    seen.add(invoice.id);
  }
}

function checkOpenClaims(state: State, out: Finding[]): void {
  for (const claim of Object.values(state.claims)) {
    if (claim.resolved) {
      finding(out, !activeRevisit(state.revisits, claim.id),
        "CLAIM_OPEN_REVISIT", claim.id, "售后已结案但返修仍占用资源");
    }
    if (claim.followOf) {
      const ancestor = state.claims[claim.followOf];
      finding(out, ancestor?.kind === "warranty" && ancestor.orderId === claim.orderId &&
        ancestor.lineId === claim.lineId && ancestor.coveredUntil === claim.coveredUntil,
      "CLAIM_CHAIN", claim.id, "接续投诉链条不完整或质保资格未延续");
    }
  }
}

function checkOverlap(visits: Visit[], out: Finding[]): void {
  const byEmployee = new Map<string, Visit[]>();
  for (const visit of visits) {
    if (visit.status === "cancelled" || visit.status === "noshow") {
      continue;
    }
    const rows = byEmployee.get(visit.employee) ?? [];
    rows.push(visit);
    byEmployee.set(visit.employee, rows);
  }
  for (const rows of byEmployee.values()) {
    rows.sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
    let prior: Visit | undefined;
    for (const next of rows) {
      if (prior) {
        finding(out, !intersects(prior.start, prior.end, next.start, next.end),
          "VISIT_OVERLAP", next.id, "技师预约与 " + prior.id + " 冲突");
      }
      if (!prior || next.end > prior.end) {
        prior = next;
      }
    }
  }
}

function checkWarehouse(state: State, out: Finding[]): void {
  const prefix = new Map<string, number>();
  const make = (area: string, code: string) => area + ":" + code;
  for (const movement of state.warehouse.movements) {
    const key = make(movement.area, movement.code);
    const after = (prefix.get(key) ?? 0) + movement.amount;
    finding(out, after === movement.after && after >= 0,
      "STOCK_MOVEMENT", movement.code, "库存流水的余额无法复算");
    prefix.set(key, after);
  }
  for (const row of Object.values(state.warehouse.counts)) {
    const current = stockBalance(state.warehouse, row.area, row.code);
    finding(out, current.onHand === prefix.get(make(row.area, row.code)),
      "STOCK_BALANCE", row.code, "库存当前余额与流水末项不同");
    finding(out, current.available >= 0, "STOCK_OVERSOLD", row.code, "有效预留超过实物库存");
  }
}

function checkInvoice(state: State, invoice: Invoice, seen: Set<string>, out: Finding[]): void {
  const { id, lines, credits, refunds, payments, originalCents } = invoice;
  const order = state.orders[invoice.orderId];
  const versions = order?.liveVisit ? state.field.completion[order.liveVisit] ?? [] : [];
  const completed = versions.find(x => x.digest === invoice.completionDigest);
  finding(out, completed?.accepted && completed.quoteId === invoice.quoteId,
    "BILL_SOURCE", id, "账单无法回溯到同一报价的已确认完工记录");
  finding(out, originalCents === total(lines.map(line => line.cents)), "BILL_TOTAL", id, "账单原始合计不符");
  for (const line of lines) {
    const quoteLine = state.quotes[invoice.quoteId]?.lines.find(x => x.id === line.id);
    const actual = completed?.lines.find(x => x.lineId === line.id);
    finding(out, quoteLine?.price.cents === line.centsPerUnit && actual?.quantity === line.units &&
      line.cents === line.centsPerUnit * line.units, "BILL_TERMS", id, "账单明细偏离确认单价或数量");
    finding(out, total(credits.filter(c => c.lineId === line.id).map(c => c.cents)) <= line.cents,
      "BILL_CREDIT", id, "项目冲减超过原始金额");
  }
  for (const credit of credits) {
    const resolution = state.claims[credit.disputeId];
    finding(out, resolution?.resolved && resolution.assessment?.cents === credit.cents &&
      resolution.invoiceId === id && resolution.lineId === credit.lineId,
    "CREDIT_CAUSE", id, "冲减未对应同一账单项目的已结案认定");
  }
  for (const item of [...payments, ...refunds]) {
    finding(out, !seen.has(item.id), "RECEIPT_DUPLICATE", id, "收退款凭单被多次使用");
    seen.add(item.id);
  }
  finding(out, total(refunds.map(x => x.cents)) <= total(payments.map(x => x.cents)),
    "REFUND_CASH", id, "累计实退超过实际收款");
}

export function reconcile(state: State): Finding[] {
  const findings: Finding[] = [];
  const orders = Object.values(state.orders);
  const visits = Object.values(state.calendar.visits);
  const receiptIds = new Set<string>();
  for (const order of orders) {
    checkOrder(state, order, findings);
  }
  for (const visit of visits) {
    checkVisit(state, visit, findings);
  }
  checkOverlap(visits, findings);
  checkWarehouse(state, findings);
  for (const invoice of Object.values(state.invoices)) {
    checkInvoice(state, invoice, receiptIds, findings);
  }
  checkRevisitInvoices(state, findings);
  checkOpenClaims(state, findings);
  return findings;
}

export function enforceReconciled(state: State): void {
  const [first] = reconcile(state);
  requireRule(!first, "DATA_INTEGRITY", first ? first.subject + "：" + first.message : "", 500);
}
