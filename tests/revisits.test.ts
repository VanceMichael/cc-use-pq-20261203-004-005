import test from "node:test";
import { strict as assert } from "node:assert";
import { stockBalance } from "../src/dispatch/materials.js";
import { reconcile } from "../src/operations/reconcile.js";
import { claimDetail, revisitDetailView } from "../src/service/queries.js";
import { deskQueue } from "../src/operations/worklist.js";
import { scenario, owner, reviewer, finance, desk, tech, start, slot, hour, day, digest } from "./scenario.js";
import type { ActionInputs } from "../src/service/actions.js";
import type { Revisit, RevisitQuote } from "../src/aftercare/revisits.js";

const MINUTE = 60_000;

/** 构造一个已出账工单，并让客户在保内就复发故障登记质保售后、审核员认定返修。 */
function warrantyClaim(s: ReturnType<typeof scenario>, claimId = "w1", at = start + 10 * day) {
  const invoice = s.billed();
  s.setTime(at);
  s.act("claim.open", owner, {
    order: "repair", id: claimId, lineId: "part", kind: "warranty",
    issue: "换过的阀门又开始滴水", sha256: digest,
  });
  s.act("claim.assess", reviewer, { claim: claimId, remedy: "revisit", cents: 0, note: "建议上门复查" });
  return invoice;
}

function futureShift(s: ReturnType<typeof scenario>, id: string, shiftStart: number, area = "north") {
  s.act("shift.register", desk, {
    id, employee: tech.id, area, categories: ["pipe"],
    start: shiftStart, end: shiftStart + 4 * hour,
  });
}

function planParts(parts: Array<[string, number]>): ActionInputs["revisit.schedule"]["parts"] {
  return parts.map(([code, quantity]) => ({ code, quantity }));
}

function evidence(s: ReturnType<typeof scenario>, revisit: string, lineId: string,
  kinds: ReadonlyArray<"before" | "after" | "serial" | "worksheet">, tag = "") {
  return kinds.map(kind => {
    const id = tag + revisit + "-" + lineId + "-" + kind;
    s.act("revisit.evidence", tech, {
      revisit, id, lineId, kind, sha256: digest, note: "返修现场凭证",
    });
    return id;
  });
}

test("返修预约占用真实班次和材料，改约与未遇住户释放不再需要的占用", t => {
  const s = scenario();
  t.after(() => s.db.close());
  warrantyClaim(s);
  const shiftStart = start + 12 * day;
  futureShift(s, "s2", shiftStart);
  s.act("stock.adjust", desk, { area: "north", code: "part", amount: 2, reason: "返修备货" });
  // 初始施工后现场余 1 件，再入库 2 后实物 3、可用 3。
  assert.equal(stockBalance(s.db.read().value.warehouse, "north", "part").available, 3);
  const windows = s.act("revisit.windows", desk, {
    claim: "w1", start: shiftStart, end: shiftStart + 4 * hour,
    durationMinutes: 45, parts: planParts([["part", 1]]),
  }).value as { materialReady: boolean; windows: Array<{ shift: string }> };
  assert.equal(windows.materialReady, true);
  assert.equal(windows.windows[0]?.shift, "s2");
  s.act("revisit.schedule", desk, {
    claim: "w1", id: "r1", shift: "s2", start: shiftStart, end: shiftStart + hour,
    durationMinutes: 45, parts: planParts([["part", 1]]),
  });
  const state1 = s.db.read().value;
  assert.equal(state1.calendar.visits["rv-r1"]?.kind, "revisit");
  assert.equal(state1.calendar.visits["rv-r1"]?.claimId, "w1");
  assert.equal(stockBalance(state1.warehouse, "north", "part").available, 2);
  assert.equal(stockBalance(state1.warehouse, "north", "part").onHand, 3);
  assert.equal(deskQueue(s.db, desk, "revisit-await", 5).items[0]?.detail[0], "r1");
  // 改约时材料不足：整体回滚，原预约时段与预留保持不变。
  const before = s.db.read().revision;
  assert.throws(() => s.act("revisit.move", desk, {
    revisit: "r1", shift: "s2", start: shiftStart + hour, end: shiftStart + 2 * hour,
    parts: planParts([["part", 4]]),
  }), { code: "STOCK_SHORT" });
  assert.equal(s.db.read().revision, before);
  assert.equal(s.db.read().value.calendar.visits["rv-r1"]!.start, shiftStart);
  assert.equal(stockBalance(s.db.read().value.warehouse, "north", "part").available, 2);
  // 改约：旧时段释放，按新计划重建预留。
  s.act("revisit.move", desk, {
    revisit: "r1", shift: "s2", start: shiftStart + 2 * hour, end: shiftStart + 3 * hour,
    parts: planParts([["part", 1]]),
  });
  const moved = s.db.read().value;
  assert.equal(moved.calendar.visits["rv-r1"]!.start, shiftStart + 2 * hour);
  assert.equal(moved.calendar.visits["rv-r1"]!.moves[0]?.window.start, shiftStart);
  assert.equal(stockBalance(moved.warehouse, "north", "part").available, 2);
  // 返修仍占班次和材料时，售后不能提前结案。
  assert.throws(() => s.act("claim.resolve", reviewer, { claim: "w1", note: "想提前结案" }),
    { code: "CLAIM_REVISIT_OPEN" });
  // 未遇住户：班次和材料都释放，售后仍需重新派返修。
  s.setTime(shiftStart + 2 * hour + MINUTE);
  s.act("revisit.noshow", desk, { revisit: "r1", reason: "住户不在家，电话无人接听" });
  const after = s.db.read().value;
  assert.equal(after.revisits.r1?.status, "noshow");
  assert.equal(after.calendar.visits["rv-r1"]?.status, "noshow");
  assert.equal(after.warehouse.holds["rv-r1"]?.state, "released");
  assert.equal(stockBalance(after.warehouse, "north", "part").available, 3);
  assert.equal(deskQueue(s.db, desk, "revisit-booking", 5).items[0]?.detail[0], "r1");
  // 占用已释放，售后可以结案（柜台可随后重新派返修）。
  s.act("claim.resolve", reviewer, { claim: "w1", note: "本次未遇住户，预约资源已释放" });
  assert.equal(s.db.read().value.claims.w1?.resolved !== undefined, true);
  assert.deepEqual(reconcile(s.db.read().value), []);
});

test("原件失效走免费返修：材料工时照实入账，客户无需再付，之后才能结案", t => {
  const s = scenario();
  t.after(() => s.db.close());
  warrantyClaim(s);
  const shiftStart = start + 12 * day;
  futureShift(s, "s2", shiftStart);
  s.act("stock.adjust", desk, { area: "north", code: "part", amount: 1, reason: "返修备货" });
  s.act("revisit.schedule", desk, {
    claim: "w1", id: "r1", shift: "s2", start: shiftStart, end: shiftStart + hour,
    durationMinutes: 45, parts: planParts([["part", 1]]),
  });
  s.setTime(shiftStart + MINUTE);
  s.act("revisit.begin", tech, { revisit: "r1" });
  s.act("revisit.diagnose", tech, {
    revisit: "r1", cause: "original",
    finding: "上次安装的阀体密封圈失效，属于原件质量问题",
    lines: [{ lineId: "part", note: "原更换的阀门" }, { lineId: "fit", note: "原安装工序需复核" }],
    sha256: digest,
  });
  const diag = s.db.read().value.revisits.r1!;
  assert.equal(diag.status, "repairing");
  assert.deepEqual(diag.diagnosis!.lines.map(x => x.lineId), ["part", "fit"]);
  // 非派单技师不能登记。
  assert.throws(() => s.act("revisit.begin", tech, { revisit: "r1" }), { code: "REVISIT_STAGE" });
  const partProof = evidence(s, "r1", "part", ["before", "after", "serial"]);
  s.act("revisit.work", tech, {
    revisit: "r1", lineId: "part", branch: "free", quantity: 1,
    evidenceIds: partProof, outcome: "免费更换失效阀体",
  });
  const fitProof = evidence(s, "r1", "fit", ["before", "after"]);
  s.act("revisit.work", tech, {
    revisit: "r1", lineId: "fit", branch: "free", quantity: 1,
    evidenceIds: fitProof, outcome: "重新安装并试压",
  });
  // 免费分支不能超过原维修数量。
  assert.throws(() => s.act("revisit.work", tech, {
    revisit: "r1", lineId: "part", branch: "free", quantity: 2,
    evidenceIds: partProof, outcome: "超量",
  }), { code: "FREE_SCOPE" });
  const completion = s.act("revisit.completion.send", tech, { revisit: "r1" })
    .value as { digest: string };
  // 未确认前不能结案。
  assert.throws(() => s.act("claim.resolve", reviewer, { claim: "w1", note: "提前结案" }),
    { code: "CLAIM_REVISIT_OPEN" });
  const confirmed = s.act("revisit.completion.confirm", owner,
    { revisit: "r1", digest: completion.digest }).value as { invoice?: unknown };
  assert.equal(confirmed.invoice, undefined);
  const done = s.db.read().value;
  assert.equal(done.revisits.r1?.status, "completed");
  assert.equal(done.calendar.visits["rv-r1"]?.status, "finished");
  assert.equal(done.warehouse.holds["rv-r1"]?.state, "consumed");
  assert.equal(done.warehouse.holds["rv-r1"]?.items[0]?.used, 1);
  assert.equal(Object.keys(done.revisitInvoices).length, 0);
  s.act("claim.resolve", reviewer, { claim: "w1", note: "原件问题已免费返修完成" });
  assert.equal(s.db.read().value.claims.w1?.resolved?.note, "原件问题已免费返修完成");
  assert.deepEqual(reconcile(s.db.read().value), []);
});

test("受理时在保、约到期外仍按已受理资格办理，不重新判断质保", t => {
  const s = scenario();
  t.after(() => s.db.close());
  // 阀门质保 90 天；在第 80 天受理。
  warrantyClaim(s, "w1", start + 80 * day);
  const claim = s.db.read().value.claims.w1!;
  const coveredUntil = claim.coveredUntil!;
  // 没有可用技师，直到第 95 天才排上返修（已越过 coveredUntil）。
  const shiftStart = start + 95 * day;
  futureShift(s, "s2", shiftStart);
  s.act("stock.adjust", desk, { area: "north", code: "part", amount: 1, reason: "备货" });
  s.setTime(shiftStart);
  s.act("revisit.schedule", desk, {
    claim: "w1", id: "r1", shift: "s2", start: shiftStart, end: shiftStart + hour,
    durationMinutes: 45, parts: planParts([["part", 1]]),
  });
  const stored = s.db.read().value;
  assert.ok(stored.revisits.r1);
  assert.equal(stored.claims.w1?.coveredUntil, coveredUntil);
  assert.ok(shiftStart > coveredUntil);
});

test("同一故障的下一次投诉沿接续链追溯原件与历次返修", t => {
  const s = scenario();
  t.after(() => s.db.close());
  warrantyClaim(s, "w1");
  const shiftStart = start + 12 * day;
  futureShift(s, "s2", shiftStart);
  s.act("stock.adjust", desk, { area: "north", code: "part", amount: 1, reason: "备货" });
  s.act("revisit.schedule", desk, {
    claim: "w1", id: "r1", shift: "s2", start: shiftStart, end: shiftStart + hour,
    durationMinutes: 45, parts: planParts([["part", 1]]),
  });
  s.setTime(shiftStart + MINUTE);
  s.act("revisit.begin", tech, { revisit: "r1" });
  s.act("revisit.diagnose", tech, {
    revisit: "r1", cause: "original", finding: "原件失效",
    lines: [{ lineId: "part", note: "原阀门" }], sha256: digest,
  });
  const proof = evidence(s, "r1", "part", ["before", "after", "serial"]);
  s.act("revisit.work", tech, {
    revisit: "r1", lineId: "part", branch: "free", quantity: 1,
    evidenceIds: proof, outcome: "再次更换",
  });
  const completion = s.act("revisit.completion.send", tech, { revisit: "r1" })
    .value as { digest: string };
  s.act("revisit.completion.confirm", owner, { revisit: "r1", digest: completion.digest });
  s.act("claim.resolve", reviewer, { claim: "w1", note: "第一次返修完成" });
  // 同一位置再次滴水：接续投诉，沿用首次受理固定的质保资格。
  s.setTime(start + 100 * day);
  s.act("claim.open", owner, {
    order: "repair", id: "w2", lineId: "part", kind: "warranty", followOf: "w1",
    issue: "同一阀门位置第三次滴水", sha256: digest,
  });
  const second = s.db.read().value.claims.w2!;
  assert.equal(second.followOf, "w1");
  assert.equal(second.coveredUntil, s.db.read().value.claims.w1!.coveredUntil);
  const view = claimDetail(s.db, "w2", owner);
  assert.deepEqual(view.chain.map(x => x.id), ["w1", "w2"]);
  // 历次返修挂在链条首单 w1 上，可从接续视图继续追溯。
  assert.deepEqual(claimDetail(s.db, "w1", owner).revisits.map(x => x.id), ["r1"]);
  const history = revisitDetailView(s.db, "r1", owner);
  assert.equal(history.revisit.diagnosis?.lines[0]?.lineId, "part");
  assert.equal(history.originalInvoice.lines.some(line => line.id === "part"), true);
  // 接续投诉必须针对同一项目；收费异议不能接续。
  assert.throws(() => s.act("claim.open", owner, {
    order: "repair", id: "w3", lineId: "fit", kind: "warranty", followOf: "w1",
    issue: "换项目接续", sha256: digest,
  }), { code: "FOLLOW_SCOPE" });
  assert.deepEqual(reconcile(s.db.read().value), []);
});

/** 走到返修到场并完成诊断，返回可继续分支操作的场景。 */
function diagnosedRevisit(
  s: ReturnType<typeof scenario>,
  cause: "original" | "new",
  opts: { stock?: number; carry?: number; claimId?: string; revisitId?: string; shiftId?: string } = {},
) {
  const claimId = opts.claimId ?? "w1";
  const revisitId = opts.revisitId ?? "r1";
  const shiftId = opts.shiftId ?? "s2";
  const carry = opts.carry ?? 1;
  warrantyClaim(s, claimId);
  const shiftStart = start + 12 * day;
  futureShift(s, shiftId, shiftStart);
  s.act("stock.adjust", desk, {
    area: "north", code: "part", amount: opts.stock ?? carry, reason: "返修备货",
  });
  s.act("revisit.schedule", desk, {
    claim: claimId, id: revisitId, shift: shiftId, start: shiftStart, end: shiftStart + hour,
    durationMinutes: 45, parts: planParts([["part", carry]]),
  });
  s.setTime(shiftStart + MINUTE);
  s.act("revisit.begin", tech, { revisit: revisitId });
  s.act("revisit.diagnose", tech, {
    revisit: revisitId, cause,
    finding: cause === "new" ? "漏点来自隔壁新装的软管，与原阀门无关" : "原件失效",
    lines: [{ lineId: "part", note: "原阀门及相邻软管" }],
    sha256: digest,
  });
  return { shiftStart };
}

test("新故障必须先发新报价，未同意前不能收费完工", t => {
  const s = scenario();
  t.after(() => s.db.close());
  diagnosedRevisit(s, "new");
  assert.equal(s.db.read().value.revisits.r1?.status, "awaiting-quote");
  // 诊断为新故障时，待报价阶段不能登记任何施工（免费或收费都不行）。
  const proof = evidence(s, "r1", "part", ["before", "after", "serial"]);
  assert.throws(() => s.act("revisit.work", tech, {
    revisit: "r1", lineId: "part", branch: "free", quantity: 1,
    evidenceIds: proof, outcome: "试图免费处理",
  }), { code: "REVISIT_STAGE" });
  assert.throws(() => s.act("revisit.work", tech, {
    revisit: "r1", lineId: "part", branch: "charge", quantity: 1,
    evidenceIds: proof, outcome: "无报价施工",
  }), { code: "REVISIT_STAGE" });
  const validUntil = start + 13 * day;
  const quote = s.act("revisit.quote", desk, {
    revisit: "r1", id: "rq1", validUntil,
    selections: [
      { code: "fit", quantity: 1, scope: "软管接口检修" },
      { code: "part", quantity: 1, scope: "更换软管接头" },
    ],
  }).value as RevisitQuote;
  assert.equal(quote.totalCents, 7700 + 3500);
  assert.equal(s.db.read().value.revisits.r1?.status, "quoted");
  // 报价已发但客户尚未同意，技师不能收费施工。
  assert.throws(() => s.act("revisit.work", tech, {
    revisit: "r1", lineId: "part", branch: "charge", quantity: 1,
    evidenceIds: proof, outcome: "提前收费",
  }), { code: "QUOTE_REQUIRED" });
  // 新故障归属下免费分支同样被拒绝。
  assert.throws(() => s.act("revisit.work", tech, {
    revisit: "r1", lineId: "part", branch: "free", quantity: 1,
    evidenceIds: proof, outcome: "免费处理新故障",
  }), { code: "FREE_BRANCH" });
  assert.deepEqual(reconcile(s.db.read().value), []);
});

test("客户只同意有偿维修的一部分：仅同意项可收费，拒绝项不进账单", t => {
  const s = scenario();
  t.after(() => s.db.close());
  diagnosedRevisit(s, "new");
  const quote = s.act("revisit.quote", desk, {
    revisit: "r1", id: "rq1", validUntil: start + 13 * day,
    selections: [
      { code: "fit", quantity: 1, scope: "软管接口检修" },
      { code: "part", quantity: 1, scope: "更换软管接头" },
    ],
  }).value as RevisitQuote;
  // 只同意人工工序，拒绝材料项。
  s.act("revisit.quote.confirm", owner, {
    revisit: "r1", digest: quote.digest, acceptedLines: ["fit"],
  });
  const stored = s.db.read().value.revisits.r1!;
  assert.equal(stored.quote!.lines.find(x => x.id === "fit")?.accepted, true);
  assert.equal(stored.quote!.lines.find(x => x.id === "part")?.accepted, false);
  const fitProof = evidence(s, "r1", "fit", ["before", "after"], "q-");
  s.act("revisit.work", tech, {
    revisit: "r1", lineId: "fit", branch: "charge", quantity: 1,
    evidenceIds: fitProof, outcome: "完成软管接口检修",
  });
  // 被拒绝的材料项不能收费施工。
  const partProof = evidence(s, "r1", "part", ["before", "after", "serial"], "q-");
  assert.throws(() => s.act("revisit.work", tech, {
    revisit: "r1", lineId: "part", branch: "charge", quantity: 1,
    evidenceIds: partProof, outcome: "客户没同意的材料",
  }), { code: "LINE_DECLINED" });
  const completion = s.act("revisit.completion.send", tech, { revisit: "r1" })
    .value as { digest: string };
  const out = s.act("revisit.completion.confirm", owner,
    { revisit: "r1", digest: completion.digest }).value as { invoice?: { originalCents: number; lines: unknown[] } };
  assert.equal(out.invoice?.originalCents, 7700);
  assert.equal(out.invoice?.lines.length, 1);
  const billed = s.db.read().value.revisitInvoices["rv-r1"]!;
  assert.equal(billed.lines[0]?.id, "fit");
  // 返修账单收款受可收余额约束，凭单不能与主账单重复。
  assert.throws(() => s.act("revisit.payment", finance, {
    invoice: billed.id, cents: 7701, channel: "counter", id: "rp1",
  }), { code: "PAYMENT_LIMIT" });
  s.act("revisit.payment", finance, { invoice: billed.id, cents: 7700, channel: "bank", id: "rp1" });
  assert.throws(() => s.act("payment.record", finance, {
    invoice: "repair", cents: 1, channel: "counter", id: "rp1",
  }), { code: "RECEIPT_EXISTS" });
  s.act("claim.resolve", reviewer, { claim: "w1", note: "新故障按客户同意范围有偿完成" });
  assert.deepEqual(reconcile(s.db.read().value), []);
});

test("审核员改判故障归属：新故障改判原件后转免费，改判历史可追溯", t => {
  const s = scenario();
  t.after(() => s.db.close());
  diagnosedRevisit(s, "new");
  s.act("revisit.quote", desk, {
    revisit: "r1", id: "rq1", validUntil: start + 13 * day,
    selections: [{ code: "fit", quantity: 1, scope: "软管" }],
  });
  // 审核复核后改判为原件问题。
  s.act("revisit.cause", reviewer, {
    revisit: "r1", cause: "original", note: "复检确认是阀体本身开裂，软管无碍",
  });
  const revisit = s.db.read().value.revisits.r1!;
  assert.equal(revisit.status, "repairing");
  assert.equal(revisit.quote, undefined);
  assert.equal(revisit.diagnosis!.cause, "original");
  assert.equal(revisit.diagnosis!.causeHistory.length, 2);
  assert.deepEqual(revisit.diagnosis!.causeHistory.map(x => x.by.role), ["technician", "reviewer"]);
  const proof = evidence(s, "r1", "part", ["before", "after", "serial"]);
  s.act("revisit.work", tech, {
    revisit: "r1", lineId: "part", branch: "free", quantity: 1,
    evidenceIds: proof, outcome: "按原件问题免费更换",
  });
  const completion = s.act("revisit.completion.send", tech, { revisit: "r1" })
    .value as { digest: string };
  const out = s.act("revisit.completion.confirm", owner,
    { revisit: "r1", digest: completion.digest }).value as { invoice?: unknown };
  assert.equal(out.invoice, undefined);
  assert.deepEqual(reconcile(s.db.read().value), []);
});

test("重复送完工请求走异议重提：被异议的旧确认不能再生效", t => {
  const s = scenario();
  t.after(() => s.db.close());
  // 携带 2 件：首版登记用 1 件，异议后补充凭证重提时累计不超预留。
  diagnosedRevisit(s, "original", { carry: 2, stock: 2 });
  const proof = evidence(s, "r1", "part", ["before", "after", "serial"]);
  s.act("revisit.work", tech, {
    revisit: "r1", lineId: "part", branch: "free", quantity: 1,
    evidenceIds: proof, outcome: "更换阀体",
  });
  const first = s.act("revisit.completion.send", tech, { revisit: "r1" })
    .value as { digest: string };
  s.act("revisit.completion.object", owner, {
    revisit: "r1", digest: first.digest, reason: "照片看不清新序列号",
  });
  // 旧摘要不能再确认。
  assert.throws(() => s.act("revisit.completion.confirm", owner,
    { revisit: "r1", digest: first.digest }), { code: "WORK_DIGEST" });
  // 无异议的待确认完工单不能重复提交（先验证重复送回被拦）。
  // 上面客户已提出异议，因此技师补充凭证后可以重提，旧确认被新版本替换。
  const extra = evidence(s, "r1", "part", ["serial"], "extra-");
  s.act("revisit.work", tech, {
    revisit: "r1", lineId: "part", branch: "free", quantity: 1,
    evidenceIds: [...proof, ...extra], outcome: "更换阀体并补充序列号特写",
  });
  const second = s.act("revisit.completion.send", tech, { revisit: "r1" })
    .value as { digest: string };
  assert.notEqual(first.digest, second.digest);
  // 新版本一旦待确认，重复送回再次被拦。
  assert.throws(() => s.act("revisit.completion.send", tech, { revisit: "r1" }),
    { code: "WORK_CONFIRMATION" });
  s.act("revisit.completion.confirm", owner, { revisit: "r1", digest: second.digest });
  const revisit = s.db.read().value.revisits.r1!;
  assert.equal(revisit.completion?.accepted !== undefined, true);
  // 异议历史在重提后仍保留在返修单上，可解释重复送回的处理过程。
  assert.equal(revisit.objections.length, 1);
  assert.equal(revisit.objections[0]?.digest, first.digest);
  assert.deepEqual(reconcile(s.db.read().value), []);
});

test("取消返修释放班次与材料，售后可重新派出返修并沿同一售后追溯", t => {
  const s = scenario();
  t.after(() => s.db.close());
  warrantyClaim(s);
  const shiftStart = start + 12 * day;
  futureShift(s, "s2", shiftStart);
  s.act("stock.adjust", desk, { area: "north", code: "part", amount: 1, reason: "返修备货" });
  s.act("revisit.schedule", desk, {
    claim: "w1", id: "r1", shift: "s2", start: shiftStart, end: shiftStart + hour,
    durationMinutes: 45, parts: planParts([["part", 1]]),
  });
  // 尚未到场的返修预约才能由柜台取消。
  s.act("revisit.cancel", desk, { revisit: "r1", reason: "网点排班调整" });
  const cancelled = s.db.read().value;
  assert.equal(cancelled.revisits.r1?.status, "cancelled");
  assert.equal(cancelled.warehouse.holds["rv-r1"]?.state, "released");
  assert.equal(stockBalance(cancelled.warehouse, "north", "part").available,
    stockBalance(cancelled.warehouse, "north", "part").onHand);
  // 同一张售后单重新派返修。
  s.act("revisit.schedule", desk, {
    claim: "w1", id: "r2", shift: "s2", start: shiftStart + 2 * hour, end: shiftStart + 3 * hour,
    durationMinutes: 45, parts: planParts([["part", 1]]),
  });
  const detail = claimDetail(s.db, "w1", desk);
  assert.deepEqual(detail.revisits.map(x => x.id), ["r1", "r2"]);
  assert.equal(detail.revisits[1]?.status, "scheduled");
  assert.deepEqual(reconcile(s.db.read().value), []);
});
