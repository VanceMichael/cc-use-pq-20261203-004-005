import test from "node:test";
import { strict as assert } from "node:assert";
import { reconcile } from "../src/operations/reconcile.js";
import { cashStatement } from "../src/service/queries.js";
import { scenario, owner, reviewer, desk, tech, start, day, digest } from "./scenario.js";

const MINUTE = 60_000, HOUR = 3_600_000;

function setup(s: ReturnType<typeof scenario>) {
  s.billed();
  s.setTime(start + 10 * day);
  s.act("claim.open", owner, { order: "repair", id: "w1", lineId: "part",
    kind: "warranty", issue: "复发", sha256: digest });
  s.act("claim.assess", reviewer, { claim: "w1", remedy: "revisit", cents: 0, note: "复查" });
  const shiftStart = start + 12 * day;
  s.act("shift.register", desk, { id: "s2", employee: tech.id, area: "north",
    categories: ["pipe"], start: shiftStart, end: shiftStart + 4 * HOUR });
  s.act("stock.adjust", desk, { area: "north", code: "part", amount: 2, reason: "备货" });
  s.act("revisit.schedule", desk, { claim: "w1", id: "r1", shift: "s2",
    start: shiftStart, end: shiftStart + HOUR, durationMinutes: 45,
    parts: [{ code: "part", quantity: 2 }] });
  s.setTime(shiftStart + MINUTE);
  s.act("revisit.begin", tech, { revisit: "r1" });
  return shiftStart;
}

test("改判原件后作废未结算收费施工，免费返修与接续链对账自洽", t => {
  const s = scenario();
  t.after(() => s.db.close());
  setup(s);
  s.act("revisit.diagnose", tech, { revisit: "r1", cause: "new",
    finding: "初步判断隔壁软管", lines: [{ lineId: "part", note: "相邻部位" }], sha256: digest });
  const quote = s.act("revisit.quote", desk, { revisit: "r1", id: "rq1",
    validUntil: start + 13 * day,
    selections: [{ code: "fit", quantity: 1, scope: "软管检修" }] }).value as { digest: string };
  s.act("revisit.quote.confirm", owner, { revisit: "r1", digest: quote.digest, acceptedLines: ["fit"] });
  const fitProof = ["fit-before", "fit-after"].map((kind, i) => {
    const id = "rv-" + kind;
    s.act("revisit.evidence", tech, { revisit: "r1", id, lineId: "fit",
      kind: (["before", "after"] as const)[i]!, sha256: digest, note: "凭证" });
    return id;
  });
  s.act("revisit.work", tech, { revisit: "r1", lineId: "fit", branch: "charge",
    quantity: 1, evidenceIds: fitProof, outcome: "软管检修" });
  // 审核改判原件：未结算的报价与收费施工作废，回到免费路径。
  s.act("revisit.cause", reviewer, { revisit: "r1", cause: "original", note: "复检确认阀体本身开裂" });
  const reopened = s.db.read().value.revisits.r1!;
  assert.equal(reopened.quote, undefined);
  assert.deepEqual(Object.keys(reopened.work), []);
  const partProof = ["p-before", "p-after", "p-serial"].map((kind, i) => {
    const id = "rv-" + kind;
    s.act("revisit.evidence", tech, { revisit: "r1", id, lineId: "part",
      kind: (["before", "after", "serial"] as const)[i]!, sha256: digest, note: "凭证" });
    return id;
  });
  s.act("revisit.work", tech, { revisit: "r1", lineId: "part", branch: "free",
    quantity: 1, evidenceIds: partProof, outcome: "免费更换原件" });
  const completion = s.act("revisit.completion.send", tech, { revisit: "r1" })
    .value as { digest: string };
  s.act("revisit.completion.confirm", owner, { revisit: "r1", digest: completion.digest });
  s.act("claim.resolve", reviewer, { claim: "w1", note: "返修完成" });
  s.setTime(start + 100 * day);
  s.act("claim.open", owner, { order: "repair", id: "w2", lineId: "part",
    kind: "warranty", followOf: "w1", issue: "同位置再滴水", sha256: digest });
  const state = s.db.read().value;
  assert.deepEqual(reconcile(state), []);
  assert.equal(Object.keys(state.revisitInvoices).length, 0);
  const cash = cashStatement(s.db, start, start + 200 * day, { id: "cashier", role: "finance" });
  assert.equal(cash.totals.cash, 0);
});

test("新故障有偿返修出账并收款，对账与现金报表一致", t => {
  const s = scenario();
  t.after(() => s.db.close());
  setup(s);
  s.act("revisit.diagnose", tech, { revisit: "r1", cause: "new",
    finding: "隔壁软管新故障", lines: [{ lineId: "part", note: "相邻软管" }], sha256: digest });
  const quote = s.act("revisit.quote", desk, { revisit: "r1", id: "rq1",
    validUntil: start + 13 * day,
    selections: [{ code: "fit", quantity: 1, scope: "软管检修" }] }).value as { digest: string };
  s.act("revisit.quote.confirm", owner, { revisit: "r1", digest: quote.digest, acceptedLines: ["fit"] });
  const fitProof = ["fit-before", "fit-after"].map((kind, i) => {
    const id: string = "rv-" + kind;
    s.act("revisit.evidence", tech, { revisit: "r1", id, lineId: "fit",
      kind: (["before", "after"] as const)[i]!, sha256: digest, note: "凭证" });
    return id;
  });
  s.act("revisit.work", tech, { revisit: "r1", lineId: "fit", branch: "charge",
    quantity: 1, evidenceIds: fitProof, outcome: "软管检修完成" });
  const completion = s.act("revisit.completion.send", tech, { revisit: "r1" })
    .value as { digest: string };
  const out = s.act("revisit.completion.confirm", owner,
    { revisit: "r1", digest: completion.digest }).value as { invoice: { id: string; originalCents: number } };
  assert.equal(out.invoice.originalCents, 7700);
  s.act("revisit.payment", { id: "cashier", role: "finance" }, {
    invoice: out.invoice.id, cents: 7700, channel: "counter", id: "rp1",
  });
  s.act("claim.resolve", reviewer, { claim: "w1", note: "有偿返修完成" });
  assert.deepEqual(reconcile(s.db.read().value), []);
  const cash = cashStatement(s.db, start, start + 200 * day, { id: "cashier", role: "finance" });
  assert.equal(cash.totals.cash, 7700);
  // 出账合计 = 原账单 11700 + 返修账单 7700；原账单本场景未收款。
  assert.equal(cash.totals.billed, 11700 + 7700);
  assert.deepEqual(cash.rows.map((r: { invoice: string }) => r.invoice).sort(), ["repair", "rv-r1"]);
});
