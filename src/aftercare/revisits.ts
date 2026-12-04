import {
  distinct, fingerprint, found, identifier, integer, requireRule, role, text, total, validDigest,
} from "../domain/shared.js";
import type { Actor, Stamp } from "../domain/shared.js";
import type { Order } from "../intake/orders.js";
import type { Invoice, InvoiceLine } from "../settlement/invoice.js";
import type { Claim, ClaimBook } from "./claims.js";
import type { Calendar, Visit } from "../dispatch/calendar.js";
import {
  cancelPlannedVisit, markNoShow, movePlannedVisit, offerShiftWindows,
} from "../dispatch/calendar.js";
import type { Window } from "../dispatch/calendar.js";
import {
  holdRevisitParts, releaseParts, replaceRevisitHold,
} from "../dispatch/materials.js";
import type { PlannedPart, Warehouse } from "../dispatch/materials.js";
import type { Catalog, Price } from "../offer/catalog.js";
import { currentPrices } from "../offer/catalog.js";

export type RevisitStatus =
  | "scheduled"
  | "diagnosis"
  | "awaiting-quote"
  | "quoted"
  | "repairing"
  | "completed"
  | "cancelled"
  | "noshow";

export type FaultCause = "original" | "new";
export type RepairBranch = "free" | "charge";

export interface RevisitPlanInput {
  claim: string;
  id: string;
  shift: string;
  start: number;
  end: number;
  durationMinutes: number;
  parts: PlannedPart[];
}
export interface DiagnosisLine {
  lineId: string;
  note: string;
}
export interface DiagnosisInput {
  finding: string;
  cause: FaultCause;
  lines: DiagnosisLine[];
  sha256: string;
}
export interface RevisitEvidenceInput {
  id: string;
  lineId: string;
  kind: "before" | "after" | "serial" | "worksheet";
  sha256: string;
  note: string;
}
export interface RevisitEvidence extends RevisitEvidenceInput {
  recorded: Stamp;
}
export interface RevisitWorkInput {
  lineId: string;
  branch: RepairBranch;
  quantity: number;
  evidenceIds: string[];
  outcome: string;
}
export interface ExecutedRevisitLine extends RevisitWorkInput {
  logged: Stamp;
}
export interface RevisitCompletion {
  digest: string;
  sent: Stamp;
  lines: ExecutedRevisitLine[];
  accepted?: Stamp;
  objections: Array<{ stamp: Stamp; reason: string }>;
}
export interface RevisitQuoteLine {
  id: string;
  price: Price;
  quantity: number;
  scope: string;
  totalCents: number;
  accepted: boolean;
}
export interface RevisitQuote {
  id: string;
  sheetId: string;
  lines: RevisitQuoteLine[];
  totalCents: number;
  durationMinutes: number;
  published: Stamp;
  validUntil: number;
  digest: string;
  accepted?: Stamp;
  declined?: { stamp: Stamp; reason: string };
}
export interface RevisitInvoice {
  id: string;
  revisitId: string;
  claimId: string;
  orderId: string;
  quoteId: string;
  lines: InvoiceLine[];
  billed: Stamp;
  originalCents: number;
  completionDigest: string;
  warrantyDays: number;
  payments: Array<{ id: string; cents: number; channel: "bank" | "counter"; stamp: Stamp }>;
}

export function revisitInvoiceBalance(invoice: RevisitInvoice) {
  const paid = total(invoice.payments.map(payment => payment.cents));
  const due = Math.max(invoice.originalCents - paid, 0);
  return { paid, due };
}

export function settleRevisitPayment(
  mainInvoices: Record<string, Invoice>,
  book: RevisitInvoiceBook,
  invoiceId: string,
  receiptId: string,
  cents: number,
  channel: "bank" | "counter",
  stamp: Stamp,
) {
  role(stamp.by, "finance");
  const invoice = found(book[identifier(invoiceId, "返修账单")], "返修账单");
  const id = identifier(receiptId, "收款凭单");
  for (const other of Object.values(book)) {
    requireRule(!other.payments.some(payment => payment.id === id),
      "RECEIPT_EXISTS", "该收款凭单已登记");
  }
  for (const other of Object.values(mainInvoices)) {
    requireRule(!other.payments.some(payment => payment.id === id) &&
      !other.refunds.some(refund => refund.id === id),
      "RECEIPT_EXISTS", "该收款凭单已登记");
  }
  integer(cents, "收款金额", 1, Number.MAX_SAFE_INTEGER);
  requireRule(channel === "bank" || channel === "counter", "CHANNEL", "收款渠道无效", 400);
  requireRule(cents <= revisitInvoiceBalance(invoice).due, "PAYMENT_LIMIT", "收款超过返修账单可收金额");
  const entry = { id, cents, channel, stamp };
  invoice.payments.push(entry);
  return entry;
}
export interface Revisit {
  id: string;
  claimId: string;
  orderId: string;
  visitId: string;
  plannedParts: PlannedPart[];
  durationMinutes: number;
  scheduled: Stamp;
  status: RevisitStatus;
  diagnosis?: {
    finding: string;
    cause: FaultCause;
    lines: DiagnosisLine[];
    sha256: string;
    recorded: Stamp;
    causeHistory: Array<{ cause: FaultCause; stamp: Stamp; by: Actor }>;
  };
  evidence: Record<string, RevisitEvidence>;
  work: Record<string, ExecutedRevisitLine>;
  quote?: RevisitQuote;
  invoiceId?: string;
  completion?: RevisitCompletion;
  objections: Array<{ digest: string; stamp: Stamp; reason: string }>;
  closed?: { stamp: Stamp; reason: string };
}
export type RevisitBook = Record<string, Revisit>;
export type RevisitInvoiceBook = Record<string, RevisitInvoice>;

const MINUTE = 60_000;

export function revisitsForClaim(book: RevisitBook, claimId: string): Revisit[] {
  return Object.values(book).filter(item => item.claimId === claimId)
    .sort((a, b) => a.scheduled.at - b.scheduled.at || a.id.localeCompare(b.id));
}

function openRevisit(
  book: RevisitBook, visits: Calendar["visits"], claim: Claim, order: Order,
  input: RevisitPlanInput, stamp: Stamp,
): { revisit: Revisit; visit: Visit } {
  role(stamp.by, "desk");
  requireRule(claim.assessment?.remedy === "revisit",
    "REVISIT_ASSESSMENT", "只有认定为上门复查的售后可以派返修");
  requireRule(claim.orderId === order.id, "REVISIT_ORDER", "售后与工单不一致");
  const id = identifier(input.id, "返修单号");
  requireRule(!book[id], "REVISIT_EXISTS", "返修单号已使用");
  requireRule(!revisitsForClaim(book, claim.id).some(item =>
    item.status === "scheduled" || item.status === "diagnosis" ||
    item.status === "awaiting-quote" || item.status === "quoted" || item.status === "repairing"),
  "REVISIT_ACTIVE", "该售后已有在途返修，先改约、取消或完结当前返修");
  integer(input.durationMinutes, "返修工时", 15, 720);
  const parts = input.parts.map(part => ({
    code: identifier(part.code, "材料编号"),
    quantity: integer(part.quantity, "携带数量", 1, 1000),
  }));
  requireRule(parts.length > 0, "REVISIT_PARTS", "返修预约要登记携带材料", 400);
  distinct(parts.map(part => part.code), "返修携带材料");
  const visit: Visit = {
    id: "rv-" + id,
    orderId: order.id,
    claimId: claim.id,
    kind: "revisit",
    employee: "",
    shift: identifier(input.shift, "班次"),
    start: input.start,
    end: input.end,
    status: "scheduled",
    scheduled: stamp,
    moves: [],
  };
  const revisit: Revisit = {
    id,
    claimId: claim.id,
    orderId: order.id,
    visitId: visit.id,
    plannedParts: parts,
    durationMinutes: input.durationMinutes,
    scheduled: stamp,
    status: "scheduled",
    evidence: {},
    work: {},
    objections: [],
  };
  visits[visit.id] = visit;
  book[id] = revisit;
  return { revisit, visit };
}

export function scheduleRevisit(
  book: RevisitBook,
  calendar: Calendar,
  stock: Warehouse,
  claim: Claim,
  order: Order,
  input: RevisitPlanInput,
  stamp: Stamp,
): Revisit {
  const { revisit, visit } = openRevisit(book, calendar.visits, claim, order, input, stamp);
  try {
    const shift = movePlannedVisit(calendar, order, visit, input.shift,
      { start: input.start, end: input.end }, input.durationMinutes * MINUTE, stamp);
    visit.employee = shift.employee;
    holdRevisitParts(stock, order.location.area, visit, claim.id, input.parts, stamp);
  } catch (error) {
    delete calendar.visits[visit.id];
    delete book[revisit.id];
    throw error;
  }
  return revisit;
}

export function revisitWindows(
  calendar: Calendar,
  claim: Claim,
  order: Order,
  input: Pick<RevisitPlanInput, "durationMinutes" | "parts"> & Window,
  at: number,
  actor: Actor,
) {
  role(actor, "desk");
  integer(input.durationMinutes, "返修工时", 15, 720);
  requireRule(claim.assessment?.remedy === "revisit",
    "REVISIT_ASSESSMENT", "只有认定为上门复查的售后可以派返修");
  return offerShiftWindows(calendar, order, input.durationMinutes * MINUTE,
    { start: input.start, end: input.end }, at);
}

function plannedContext(book: RevisitBook, calendar: Calendar, id: string, allowed: RevisitStatus[]) {
  const revisit = found(book[identifier(id, "返修单号")], "返修单");
  const visit = found(calendar.visits[revisit.visitId], "返修预约");
  requireRule(allowed.includes(revisit.status), "REVISIT_STAGE", "返修单当前阶段不允许该操作");
  requireRule(visit.status === "scheduled", "VISIT_STAGE", "返修预约已开始或关闭");
  return { revisit, visit };
}

export function moveRevisit(
  book: RevisitBook, calendar: Calendar, stock: Warehouse, order: Order,
  id: string, shift: string, window: Window, parts: PlannedPart[], stamp: Stamp,
): Revisit {
  const { revisit, visit } = plannedContext(book, calendar, id, ["scheduled"]);
  movePlannedVisit(calendar, order, visit, shift, window, revisit.durationMinutes * MINUTE, stamp);
  replaceRevisitHold(stock, order.location.area, visit, revisit.claimId, parts, stamp);
  revisit.plannedParts = stock.holds[visit.id]!.items.map(item => ({ code: item.code, quantity: item.quantity }));
  return revisit;
}

export function cancelRevisit(
  book: RevisitBook, calendar: Calendar, stock: Warehouse, id: string, reason: string, stamp: Stamp,
): Revisit {
  const { revisit, visit } = plannedContext(book, calendar, id, ["scheduled"]);
  cancelPlannedVisit(visit, reason, stamp);
  releaseParts(stock, visit, stamp);
  revisit.status = "cancelled";
  revisit.closed = { stamp, reason: visit.cancelled!.reason };
  return revisit;
}

export function revisitNoShow(
  book: RevisitBook, calendar: Calendar, stock: Warehouse, id: string, reason: string, stamp: Stamp,
): Revisit {
  const { revisit, visit } = plannedContext(book, calendar, id, ["scheduled"]);
  markNoShow(visit, reason, stamp);
  releaseParts(stock, visit, stamp);
  revisit.status = "noshow";
  revisit.closed = { stamp, reason: visit.cancelled!.reason };
  return revisit;
}

export function beginRevisit(book: RevisitBook, calendar: Calendar, id: string, stamp: Stamp): Revisit {
  const revisit = found(book[identifier(id, "返修单号")], "返修单");
  const visit = found(calendar.visits[revisit.visitId], "返修预约");
  requireRule(visit.employee === stamp.by.id && stamp.by.role === "technician",
    "ASSIGNMENT", "该返修没有指派给当前技师", 403);
  requireRule(revisit.status === "scheduled" && visit.status === "scheduled",
    "REVISIT_STAGE", "返修不在待到场状态");
  requireRule(stamp.at >= visit.start && stamp.at < visit.end,
    "VISIT_TIME", "到场记录必须在预约时段内");
  visit.status = "onsite";
  visit.started = stamp;
  revisit.status = "diagnosis";
  return revisit;
}

export function recordRevisitDiagnosis(
  book: RevisitBook,
  calendar: Calendar,
  invoices: Record<string, Invoice>,
  claim: Claim,
  id: string,
  input: DiagnosisInput,
  stamp: Stamp,
): Revisit {
  const revisit = found(book[identifier(id, "返修单号")], "返修单");
  const visit = found(calendar.visits[revisit.visitId], "返修预约");
  requireRule(visit.employee === stamp.by.id && stamp.by.role === "technician",
    "ASSIGNMENT", "该返修没有指派给当前技师", 403);
  requireRule(revisit.status === "diagnosis" && visit.status === "onsite",
    "REVISIT_STAGE", "到场诊断后才能登记原因，且只能登记一次");
  requireRule(input.cause === "original" || input.cause === "new",
    "REVISIT_CAUSE", "故障归属无效", 400);
  requireRule(validDigest(input.sha256), "CLAIM_DIGEST", "诊断凭证摘要应为 SHA-256 十六进制", 400);
  const invoice = found(invoices[claim.invoiceId], "原完工账单");
  requireRule(input.lines.length > 0 && input.lines.length <= invoice.lines.length,
    "DIAGNOSIS_LINES", "诊断必须指向原维修项目", 400);
  distinct(input.lines.map(line => line.lineId), "诊断项目");
  const lines = input.lines.map(line => {
    const lineId = identifier(line.lineId, "原维修项目");
    found(invoice.lines.find(item => item.id === lineId), "原账单维修项目");
    return { lineId, note: text(line.note, "诊断说明", 800) };
  });
  revisit.diagnosis = {
    finding: text(input.finding, "诊断结论", 800),
    cause: input.cause,
    lines,
    sha256: input.sha256,
    recorded: stamp,
    causeHistory: [{ cause: input.cause, stamp, by: stamp.by }],
  };
  revisit.status = input.cause === "original" ? "repairing" : "awaiting-quote";
  return revisit;
}

/** 审核员在诊断后改判故障归属；每次改判都保留历史。 */
export function reviewFaultCause(
  book: RevisitBook, id: string, cause: FaultCause, note: string, stamp: Stamp,
): Revisit {
  role(stamp.by, "reviewer");
  const revisit = found(book[identifier(id, "返修单号")], "返修单");
  requireRule(revisit.diagnosis, "REVISIT_STAGE", "返修尚未完成现场诊断");
  requireRule(cause === "original" || cause === "new", "REVISIT_CAUSE", "故障归属无效", 400);
  requireRule(["awaiting-quote", "quoted", "repairing"].includes(revisit.status),
    "REVISIT_STAGE", "当前阶段不能改判故障归属");
  requireRule(!revisit.completion, "REVISIT_STAGE", "已提交完工单后不能改判，应先异议或结案");
  text(note, "改判说明", 800);
  revisit.diagnosis.cause = cause;
  revisit.diagnosis.causeHistory.push({ cause, stamp, by: stamp.by });
  revisit.status = cause === "original" ? "repairing" : "awaiting-quote";
  // 改判会作废尚未结算的旧归属施工与报价，避免无同意依据的收费行残留。
  revisit.quote = undefined;
  revisit.work = {};
  revisit.completion = undefined;
  return revisit;
}

export function recordRevisitEvidence(
  book: RevisitBook, calendar: Calendar, id: string, input: RevisitEvidenceInput, stamp: Stamp,
): RevisitEvidence {
  const revisit = found(book[identifier(id, "返修单号")], "返修单");
  const visit = found(calendar.visits[revisit.visitId], "返修预约");
  requireRule(visit.employee === stamp.by.id && stamp.by.role === "technician",
    "ASSIGNMENT", "该返修没有指派给当前技师", 403);
  requireRule(visit.status === "onsite", "EVIDENCE_STAGE", "现场凭证只能在施工阶段上传");
  requireRule(["before", "after", "serial", "worksheet"].includes(input.kind),
    "EVIDENCE_KIND", "不支持的凭证类型", 400);
  requireRule(validDigest(input.sha256), "EVIDENCE_DIGEST", "凭证摘要应为 SHA-256 十六进制", 400);
  const evidenceId = identifier(input.id, "凭证号");
  const lineId = identifier(input.lineId, "凭证项目");
  requireRule(!revisit.evidence[evidenceId], "EVIDENCE_EXISTS", "凭证号已使用");
  const scopeLines = new Set(revisit.diagnosis?.lines.map(line => line.lineId));
  if (revisit.quote) {
    for (const line of revisit.quote.lines) {
      scopeLines.add(line.id);
    }
  }
  requireRule(scopeLines.has(lineId), "EVIDENCE_SCOPE", "凭证项目不在本次诊断或新报价范围内");
  const existing = Object.values(revisit.evidence).filter(item => item.lineId === lineId);
  requireRule(existing.length < 30, "EVIDENCE_LIMIT", "该项目的凭证数量已达上限");
  if (input.kind === "after") {
    requireRule(existing.some(item => item.kind === "before"),
      "BEFORE_REQUIRED", "提交完工凭证前应先记录施工前凭证");
  }
  const saved: RevisitEvidence = {
    id: evidenceId, lineId, kind: input.kind, sha256: input.sha256,
    note: text(input.note, "凭证说明"), recorded: stamp,
  };
  revisit.evidence[evidenceId] = saved;
  return saved;
}

function currentCause(revisit: Revisit): FaultCause {
  return found(revisit.diagnosis, "现场诊断").cause;
}

function checkEvidence(revisit: Revisit, lineId: string, ids: string[], needParts: boolean): void {
  distinct(ids, "凭证编号");
  const evidence = ids.map(eid => found(revisit.evidence[identifier(eid, "凭证号")], "返修现场凭证"));
  requireRule(evidence.every(item => item.lineId === lineId),
    "EVIDENCE_SCOPE", "凭证来自其他返修项目");
  const required = needParts ? ["before", "after", "serial"] : ["before", "after"];
  for (const kind of required) {
    requireRule(evidence.some(item => item.kind === kind), "EVIDENCE_REQUIRED", "缺少必要凭证：" + kind);
  }
}

export function logRevisitWork(
  book: RevisitBook,
  calendar: Calendar,
  stock: Warehouse,
  claim: Claim,
  invoices: Record<string, Invoice>,
  id: string,
  input: RevisitWorkInput,
  stamp: Stamp,
): ExecutedRevisitLine {
  const revisit = found(book[identifier(id, "返修单号")], "返修单");
  const visit = found(calendar.visits[revisit.visitId], "返修预约");
  requireRule(visit.employee === stamp.by.id && stamp.by.role === "technician",
    "ASSIGNMENT", "该返修没有指派给当前技师", 403);
  requireRule(visit.status === "onsite",
    "REVISIT_STAGE", "只有现场施工阶段可以登记返修施工");
  requireRule(["repairing", "quoted"].includes(revisit.status),
    "REVISIT_STAGE", "诊断为新故障的返修要先发出新报价才能登记施工");
  const lineId = identifier(input.lineId, "施工明细");
  const quantity = integer(input.quantity, "实际数量", 0, 1000);
  const outcome = text(input.outcome, "施工情况", 800);
  requireRule(input.branch === "free" || input.branch === "charge", "REVISIT_BRANCH", "施工归属无效", 400);
  const hold = found(stock.holds[visit.id], "返修库存预留");
  if (input.branch === "free") {
    requireRule(currentCause(revisit) === "original",
      "FREE_BRANCH", "只有认定为原件失效的故障才能免费返修");
    const invoice = found(invoices[claim.invoiceId], "原完工账单");
    const original = found(invoice.lines.find(line => line.id === lineId), "原账单维修项目");
    requireRule(quantity <= original.units, "FREE_SCOPE", "免费返修不能超过原维修数量");
  } else {
    const quote = found(revisit.quote, "新故障报价");
    requireRule(quote.accepted, "QUOTE_REQUIRED", "新报价经客户同意前不能收费施工");
    const quoted = found(quote.lines.find(line => line.id === lineId), "报价明细");
    requireRule(quoted.accepted, "LINE_DECLINED", "客户未同意该收费项目");
    requireRule(quantity <= quoted.quantity, "CHARGE_SCOPE", "收费施工不能超过报价数量");
  }
  // 只有材料行受携带预留约束；人工工序不占库存。
  const planned = hold.items.find(item => item.code === lineId);
  if (planned) {
    const usedElse = Object.values(revisit.work)
      .filter(line => line.lineId === lineId)
      .reduce((sum, line) => sum + line.quantity, 0);
    requireRule(usedElse + quantity <= planned.quantity,
      "HOLD_LINE", "施工用量超过返修携带的材料预留");
  }
  checkEvidence(revisit, lineId, input.evidenceIds, quantity > 0 && planned !== undefined);
  const executed: ExecutedRevisitLine = {
    lineId, branch: input.branch, quantity, evidenceIds: [...input.evidenceIds], outcome, logged: stamp,
  };
  revisit.work[lineId + ":" + input.branch] = executed;
  return executed;
}

export function issueRevisitQuote(
  book: RevisitBook,
  catalog: Catalog,
  order: Order,
  id: string,
  quoteIdInput: string,
  validUntil: number,
  selections: Array<{ code: string; quantity: number; scope: string }>,
  stamp: Stamp,
): RevisitQuote {
  role(stamp.by, "desk");
  const revisit = found(book[identifier(id, "返修单号")], "返修单");
  requireRule(revisit.status === "awaiting-quote" && currentCause(revisit) === "new",
    "REVISIT_STAGE", "只有诊断为新故障且待报价的返修可以发新报价");
  requireRule(!revisit.quote, "QUOTE_EXISTS", "返修报价已存在");
  const quoteId = identifier(quoteIdInput, "报价号");
  integer(validUntil, "报价有效期", stamp.at + 1, stamp.at + 30 * 86_400_000);
  const sheet = currentPrices(catalog, stamp.at);
  requireRule(selections.length > 0 && selections.length <= 80, "QUOTE_LINES", "报价明细数量不正确", 400);
  distinct(selections.map(s => s.code), "报价价目");
  const lines: RevisitQuoteLine[] = selections.map(selection => {
    const price = found(sheet.prices[identifier(selection.code, "价目编号")], "价目");
    requireRule(price.category === order.category, "WRONG_CATEGORY", "报价项目不属于当前维修类别", 400);
    const quantity = integer(selection.quantity, "报价数量", price.minQuantity, price.maxQuantity);
    return {
      id: price.code,
      price: { ...price },
      quantity,
      scope: text(selection.scope, "施工范围"),
      totalCents: total([price.cents * quantity]),
      accepted: false,
    };
  });
  requireRule(lines.some(line => line.price.kind === "labor"),
    "LABOR_REQUIRED", "报价必须包含维修工序", 400);
  const durationMinutes = total(lines.map(line => line.quantity * line.price.minutes), "预计工时");
  requireRule(durationMinutes <= 720, "QUOTE_DURATION", "工序预计超过单次上门时长", 400);
  const terms = {
    id: quoteId,
    sheetId: sheet.id,
    lines,
    totalCents: total(lines.map(line => line.totalCents)),
    durationMinutes,
    published: stamp,
    validUntil,
  };
  const quote: RevisitQuote = { ...terms, digest: fingerprint(terms) };
  revisit.quote = quote;
  revisit.status = "quoted";
  return quote;
}

export function declineRevisitQuote(
  book: RevisitBook, id: string, reason: string, stamp: Stamp,
): Revisit {
  role(stamp.by, "customer");
  const revisit = found(book[identifier(id, "返修单号")], "返修单");
  const quote = found(revisit.quote, "返修报价");
  requireRule(revisit.status === "quoted" && !quote.accepted && !quote.declined,
    "REVISIT_STAGE", "该报价已经处理");
  requireRule(stamp.at < quote.validUntil, "QUOTE_EXPIRED", "报价已过期");
  quote.declined = { stamp, reason: text(reason, "拒绝原因") };
  return revisit;
}

export function confirmRevisitQuote(
  book: RevisitBook,
  id: string,
  digest: string,
  acceptedLines: string[],
  stamp: Stamp,
): RevisitQuote {
  role(stamp.by, "customer");
  const revisit = found(book[identifier(id, "返修单号")], "返修单");
  const quote = found(revisit.quote, "返修报价");
  requireRule(revisit.status === "quoted" && !quote.accepted && !quote.declined,
    "REVISIT_STAGE", "该报价已经处理");
  requireRule(stamp.at < quote.validUntil, "QUOTE_EXPIRED", "报价已过期");
  requireRule(digest === quote.digest, "QUOTE_DIGEST", "确认的报价摘要与已展示报价不一致");
  distinct(acceptedLines, "同意的报价项目");
  requireRule(acceptedLines.length > 0, "QUOTE_ACCEPT", "至少需要同意一个收费项目；全部拒绝请走拒绝报价", 400);
  for (const lineId of acceptedLines) {
    const line = found(quote.lines.find(item => item.id === identifier(lineId, "报价项目")), "报价明细");
    line.accepted = true;
  }
  quote.accepted = stamp;
  revisit.status = "repairing";
  return quote;
}

function workLinesOf(revisit: Revisit): ExecutedRevisitLine[] {
  return Object.values(revisit.work).sort((a, b) =>
    a.logged.at - b.logged.at || a.lineId.localeCompare(b.lineId));
}

export function sendRevisitCompletion(
  book: RevisitBook, calendar: Calendar, id: string, stamp: Stamp,
): RevisitCompletion {
  const revisit = found(book[identifier(id, "返修单号")], "返修单");
  const visit = found(calendar.visits[revisit.visitId], "返修预约");
  requireRule(visit.employee === stamp.by.id && stamp.by.role === "technician",
    "ASSIGNMENT", "该返修没有指派给当前技师", 403);
  requireRule(visit.status === "onsite" && ["repairing", "quoted"].includes(revisit.status),
    "REVISIT_STAGE", "只有施工阶段可以提交返修完工");
  const prior = revisit.completion;
  requireRule(!prior || prior.objections.length > 0 || revisit.objections.some(x => x.digest === prior.digest),
    "WORK_CONFIRMATION", "已有待确认的返修完工单");
  const lines = workLinesOf(revisit);
  requireRule(lines.length > 0, "NO_WORK", "至少应登记一项返修施工");
  requireRule(lines.some(line => line.quantity > 0), "NO_WORK", "至少应完成一项数量大于零的施工");
  const cause = found(revisit.diagnosis, "现场诊断").cause;
  if (cause === "original") {
    requireRule(lines.some(line => line.branch === "free" && line.quantity > 0),
      "NO_WORK", "原件故障的返修至少应完成一项免费修复");
  } else {
    const accepted = new Set(revisit.quote?.lines.filter(line => line.accepted).map(line => line.id));
    requireRule(lines.some(line => line.branch === "charge" && line.quantity > 0 && accepted.has(line.lineId)),
      "NO_WORK", "新故障至少应完成一项客户已同意的收费施工");
  }
  const snapshot = { revisitId: revisit.id, lines: structuredClone(lines), sent: stamp };
  const completion: RevisitCompletion = {
    digest: fingerprint(snapshot), sent: stamp, lines: snapshot.lines, objections: [],
  };
  revisit.completion = completion;
  return completion;
}

export function objectRevisitCompletion(
  book: RevisitBook, id: string, digest: string, reason: string, stamp: Stamp,
): RevisitCompletion {
  role(stamp.by, "customer");
  const revisit = found(book[identifier(id, "返修单号")], "返修单");
  const completion = found(revisit.completion, "返修完工单");
  requireRule(completion.digest === digest && !completion.accepted && !completion.objections.length,
    "WORK_DIGEST", "返修完工单已过时或摘要不一致");
  const entry = { digest, stamp, reason: text(reason, "完工异议", 800) };
  completion.objections.push({ stamp, reason: entry.reason });
  revisit.objections.push(entry);
  return completion;
}

function invoiceFromCompletion(revisit: Revisit, stamp: Stamp): RevisitInvoice | undefined {
  const quote = revisit.quote;
  const completion = revisit.completion;
  if (!quote?.accepted || !completion) {
    return undefined;
  }
  const charged = completion.lines.filter(line =>
    line.branch === "charge" && line.quantity > 0);
  if (!charged.length) {
    return undefined;
  }
  const lines: InvoiceLine[] = charged.map(performed => {
    const quoted = found(quote.lines.find(line => line.id === performed.lineId), "结算明细");
    return {
      id: performed.lineId,
      label: quoted.price.label,
      scope: quoted.scope,
      centsPerUnit: quoted.price.cents,
      units: performed.quantity,
      cents: total([quoted.price.cents * performed.quantity]),
      warrantyDays: quoted.price.warrantyDays,
    };
  });
  return {
    id: "rv-" + revisit.id,
    revisitId: revisit.id,
    claimId: revisit.claimId,
    orderId: revisit.orderId,
    quoteId: quote.id,
    lines,
    billed: stamp,
    originalCents: total(lines.map(line => line.cents)),
    completionDigest: completion.digest,
    warrantyDays: Math.max(...lines.map(line => line.warrantyDays), 0),
    payments: [],
  };
}

/** 客户确认返修完工：免费部分不收费；已同意的收费项目按实作数量另开返修账单。 */
export function acceptRevisitCompletion(
  book: RevisitBook,
  invoiceBook: RevisitInvoiceBook,
  stock: Warehouse,
  calendar: Calendar,
  id: string,
  digest: string,
  stamp: Stamp,
): { revisit: Revisit; invoice?: RevisitInvoice } {
  role(stamp.by, "customer");
  const revisit = found(book[identifier(id, "返修单号")], "返修单");
  const visit = found(calendar.visits[revisit.visitId], "返修预约");
  const completion = found(revisit.completion, "返修完工单");
  requireRule(completion.digest === digest && !completion.accepted && !completion.objections.length,
    "WORK_DIGEST", "返修完工单已过时或摘要不一致");
  completion.accepted = stamp;
  const used = new Map<string, number>();
  for (const line of workLinesOf(revisit)) {
    used.set(line.lineId, (used.get(line.lineId) ?? 0) + line.quantity);
  }
  // 只扣减实际预留的材料；人工工序不占库存。先扣减再出账，任一失败整体回滚。
  const hold = found(stock.holds[visit.id], "返修库存预留");
  for (const item of hold.items) {
    item.used = used.get(item.code) ?? 0;
  }
  hold.state = "consumed";
  hold.closed = stamp;
  const invoice = invoiceFromCompletion(revisit, stamp);
  if (invoice) {
    requireRule(!invoiceBook[invoice.id], "INVOICE_EXISTS", "返修账单已存在");
    invoiceBook[invoice.id] = invoice;
    revisit.invoiceId = invoice.id;
  }
  visit.status = "finished";
  visit.finished = stamp;
  revisit.status = "completed";
  revisit.closed = { stamp, reason: "返修已完工并由客户确认" };
  return { revisit, invoice };
}

export function revisitDetail(book: RevisitBook, id: string): Revisit {
  return found(book[identifier(id, "返修单号")], "返修单");
}
