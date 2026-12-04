import { found, identifier, integer, millis, requireRule, role, text, total, validDigest } from "../domain/shared.js";
import type { Stamp } from "../domain/shared.js";
import { authorizeCustomer } from "../intake/orders.js";
import type { Order } from "../intake/orders.js";
import { applyCredit, lineNet } from "../settlement/invoice.js";
import type { Invoice } from "../settlement/invoice.js";
import type { Revisit, RevisitBook } from "./revisits.js";

export type { Revisit, RevisitBook, RevisitInvoice, RevisitInvoiceBook } from "./revisits.js";

export interface ClaimInput {
  id: string;
  lineId: string;
  kind: "warranty" | "charge";
  issue: string;
  sha256: string;
  followOf?: string;
}
export interface Claim extends ClaimInput {
  orderId: string;
  invoiceId: string;
  opened: Stamp;
  coveredUntil?: number;
  heldCents: number;
  messages: Array<{ note: string; sha256?: string; stamp: Stamp }>;
  assessment?: { note: string; remedy: "none" | "refund" | "revisit"; cents: number; stamp: Stamp };
  resolved?: { note: string; stamp: Stamp };
}
export type ClaimBook = Record<string, Claim>;

/** 返修生命周期仍在占用班次或材料的状态。 */
const ACTIVE_REVISIT_STATUSES: ReadonlySet<Revisit["status"]> = new Set([
  "scheduled", "diagnosis", "awaiting-quote", "quoted", "repairing",
]);

export function activeRevisit(book: RevisitBook, claimId: string): Revisit | undefined {
  const revisit = Object.values(book).find(item => item.claimId === claimId);
  return revisit && ACTIVE_REVISIT_STATUSES.has(revisit.status) ? revisit : undefined;
}

function warrantyAncestor(book: ClaimBook, followOf: string): Claim {
  const ancestor = found(book[followOf], "同源售后单");
  requireRule(ancestor.kind === "warranty" && ancestor.coveredUntil !== undefined,
    "FOLLOW_WARRANTY", "只有在保受理过的质保售后可以接续投诉");
  requireRule(ancestor.resolved, "FOLLOW_OPEN", "应等前次售后结案后再登记同一故障的投诉");
  return ancestor;
}

export function openClaim(
  book: ClaimBook, order: Order, invoice: Invoice, input: ClaimInput, stamp: Stamp,
): Claim {
  authorizeCustomer(order, stamp.by);
  requireRule(order.outcome === "completed" && order.invoice === invoice.id,
    "CLAIM_ORDER", "只有已结算的本人工单可发起售后");
  const id = identifier(input.id, "售后单号");
  const lineId = identifier(input.lineId, "账单明细");
  const line = found(invoice.lines.find(item => item.id === lineId), "账单明细");
  requireRule(!book[id], "CLAIM_EXISTS", "售后单号已使用");
  requireRule(input.kind === "warranty" || input.kind === "charge", "CLAIM_KIND", "售后类型不正确", 400);
  requireRule(validDigest(input.sha256), "CLAIM_DIGEST", "凭证摘要应为 SHA-256 十六进制", 400);
  requireRule(!Object.values(book).some(claim =>
    claim.orderId === order.id && claim.lineId === lineId && !claim.resolved),
    "CLAIM_ACTIVE", "该项目仍有未办结的售后");
  const heldCents = input.kind === "charge" ? lineNet(invoice, lineId) : 0;
  const claim: Claim = {
    id, lineId, kind: input.kind, orderId: order.id, invoiceId: invoice.id, heldCents,
    issue: text(input.issue, "售后问题", 800), sha256: input.sha256, opened: stamp, messages: [],
  };
  if (input.kind === "warranty") {
    const until = invoice.billed.at + millis(line.warrantyDays);
    if (input.followOf) {
      const ancestorId = identifier(input.followOf, "同源售后单号");
      const ancestor = warrantyAncestor(book, ancestorId);
      requireRule(ancestor.orderId === order.id && ancestor.lineId === lineId,
        "FOLLOW_SCOPE", "接续投诉必须针对同一工单的同一故障项目", 400);
      // 受理时仍在质保内的同一故障，其资格沿首次受理固定的期限延续；
      // 即使后续因排不上技师越过期限，也按已受理资格办理。
      claim.coveredUntil = ancestor.coveredUntil;
      claim.followOf = ancestorId;
    } else {
      requireRule(line.warrantyDays > 0 && stamp.at < until, "WARRANTY_ENDED", "该项目没有适用的在保期限");
      claim.coveredUntil = until;
    }
  } else {
    requireRule(input.followOf === undefined, "FOLLOW_KIND", "接续投诉仅适用于质保售后", 400);
  }
  book[id] = claim;
  return claim;
}

/** 同一故障的受理链条：从最早一次质保受理到当前售后。 */
export function claimChain(book: ClaimBook, claim: Claim): Claim[] {
  const chain: Claim[] = [];
  let current: Claim | undefined = claim;
  const guard = new Set<string>();
  while (current && !guard.has(current.id)) {
    guard.add(current.id);
    chain.unshift(current);
    current = current.followOf ? book[current.followOf] : undefined;
  }
  return chain;
}

export function claimsForOrder(book: ClaimBook, orderId: string): Claim[] {
  return Object.values(book).filter(item => item.orderId === orderId)
    .sort((a, b) => a.opened.at - b.opened.at || a.id.localeCompare(b.id));
}

export function withheldTotal(book: ClaimBook, invoice: Invoice): number {
  const pending = claimsForOrder(book, invoice.orderId).filter(claim => !claim.resolved);
  return total(pending.map(item => item.heldCents), "暂缓收款");
}

export function addClaimNote(
  claim: Claim, order: Order, note: string, sha256: string | undefined, stamp: Stamp,
): Claim {
  role(stamp.by, "customer", "reviewer");
  if (stamp.by.role === "customer") {
    authorizeCustomer(order, stamp.by);
  }
  requireRule(!claim.resolved, "CLAIM_CLOSED", "售后已结案");
  requireRule(claim.orderId === order.id, "CLAIM_ORDER", "售后不属于此工单", 400);
  requireRule(claim.messages.length < 60, "CLAIM_LIMIT", "售后补充记录过多");
  requireRule(sha256 === undefined || validDigest(sha256), "CLAIM_DIGEST", "凭证摘要应为 SHA-256 十六进制", 400);
  claim.messages.push({ note: text(note, "补充说明", 800), sha256, stamp });
  return claim;
}

export function assessClaim(
  claim: Claim, invoice: Invoice, remedy: "none" | "refund" | "revisit",
  cents: number, note: string, stamp: Stamp,
): Claim {
  role(stamp.by, "reviewer");
  requireRule(!claim.resolved && !claim.assessment, "CLAIM_STAGE", "只能对待认定售后作出处理决定");
  requireRule(claim.invoiceId === invoice.id, "CLAIM_INVOICE", "售后与账单不一致");
  requireRule(["none", "refund", "revisit"].includes(remedy), "CLAIM_REMEDY", "处理方式无效", 400);
  requireRule(remedy !== "revisit" || claim.kind === "warranty",
    "CLAIM_REVISIT", "收费异议不能直接签发返修");
  integer(cents, "处理金额", 0, lineNet(invoice, claim.lineId));
  requireRule(remedy === "refund" ? cents > 0 : cents === 0, "CLAIM_CREDIT", "处理方式与金额不匹配");
  claim.assessment = { remedy, cents, note: text(note, "认定说明", 800), stamp };
  return claim;
}

export function resolveClaim(
  claim: Claim, invoice: Invoice, revisits: RevisitBook, noteValue: string, stamp: Stamp,
): Claim {
  role(stamp.by, "reviewer");
  requireRule(!claim.resolved && claim.assessment, "CLAIM_STAGE", "售后尚未认定或已结案");
  requireRule(claim.invoiceId === invoice.id, "CLAIM_INVOICE", "售后与账单不一致");
  const blocking = activeRevisit(revisits, claim.id);
  requireRule(!blocking, "CLAIM_REVISIT_OPEN",
    "返修预约 " + (blocking?.id ?? "") + " 仍占用班次或材料，不能提前结案");
  const note = text(noteValue, "结案说明", 800);
  if (claim.assessment.remedy === "refund") {
    applyCredit(invoice, claim.id, claim.lineId, claim.assessment.cents, note, stamp);
  }
  claim.resolved = { note, stamp };
  return claim;
}
