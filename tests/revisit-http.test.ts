import test from "node:test";
import { strict as assert } from "node:assert";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { repairServer } from "../src/http/server.js";
import { scenario, owner, reviewer, desk, tech, start, day, digest } from "./scenario.js";
import type { Actor } from "../src/domain/shared.js";

type Client = (method: string, path: string, user: Actor, body?: unknown) =>
  Promise<{ status: number; data: any }>;

test("返修流程经 HTTP 路由执行，角色与跨客户读取受限", async t => {
  const s = scenario();
  t.after(() => s.db.close());
  const server = repairServer(s.db);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { await new Promise<void>(r => server.close(() => r())); });
  const root = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const client: Client = (method, path, user, body) => new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      "X-Repair-Actor": user.id, "X-Repair-Role": user.role,
    };
    const raw = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    if (raw) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(raw.length);
    }
    fetch(root + path, { method, headers, body: raw })
      .then(async res => resolve({ status: res.status, data: await res.json() })).catch(reject);
  });
  let seq = 0;
  const post = (user: Actor, kind: string, input: unknown) =>
    client("POST", "/actions", user, { kind, token: "http-" + ++seq, input });
  // 已出账工单 + 在保售后 + 复查认定。
  s.billed();
  s.setTime(start + 10 * day);
  const opened = await post(owner, "claim.open", { order: "repair", id: "w1", lineId: "part",
    kind: "warranty", issue: "阀门又滴水", sha256: digest });
  assert.equal(opened.status, 201, JSON.stringify(opened.data));
  await post(reviewer, "claim.assess", { claim: "w1", remedy: "revisit", cents: 0, note: "复查" });
  const shiftStart = start + 12 * day;
  await post(desk, "shift.register", { id: "s2", employee: tech.id, area: "north",
    categories: ["pipe"], start: shiftStart, end: shiftStart + 4 * 60 * 60_000 });
  await post(desk, "stock.adjust", { area: "north", code: "part", amount: 1, reason: "备货" });
  const scheduled = await post(desk, "revisit.schedule", {
    claim: "w1", id: "r1", shift: "s2", start: shiftStart, end: shiftStart + 60 * 60_000,
    durationMinutes: 45, parts: [{ code: "part", quantity: 1 }],
  });
  assert.equal(scheduled.status, 201, JSON.stringify(scheduled.data));
  // 客户角色不能派返修。
  const forbidden = await post(owner, "revisit.schedule", {
    claim: "w1", id: "r2", shift: "s2", start: shiftStart + 60 * 60_000,
    end: shiftStart + 2 * 60 * 60_000, durationMinutes: 45, parts: [{ code: "part", quantity: 1 }],
  });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.data.code, "ROLE");
  // 诊断与免费完工。
  s.setTime(shiftStart + 60_000);
  await post(tech, "revisit.begin", { revisit: "r1" });
  await post(tech, "revisit.diagnose", { revisit: "r1", cause: "original",
    finding: "原件失效", lines: [{ lineId: "part", note: "原阀门" }], sha256: digest });
  for (const kind of ["before", "after", "serial"] as const) {
    await post(tech, "revisit.evidence", { revisit: "r1", id: "rv-" + kind, lineId: "part",
      kind, sha256: digest, note: "凭证" });
  }
  await post(tech, "revisit.work", { revisit: "r1", lineId: "part", branch: "free",
    quantity: 1, evidenceIds: ["rv-before", "rv-after", "rv-serial"], outcome: "免费更换" });
  const sent = await post(tech, "revisit.completion.send", { revisit: "r1" });
  assert.equal(sent.status, 201, JSON.stringify(sent.data));
  const confirmed = await post(owner, "revisit.completion.confirm",
    { revisit: "r1", digest: sent.data.value.digest });
  assert.equal(confirmed.status, 201, JSON.stringify(confirmed.data));
  // 查询视图。
  const claimView = await client("GET", "/claims/w1", owner);
  assert.equal(claimView.status, 200);
  assert.equal(claimView.data.revisits[0]?.id, "r1");
  const revisitView = await client("GET", "/revisits/r1", owner);
  assert.equal(revisitView.status, 200);
  assert.equal(revisitView.data.revisit.status, "completed");
  assert.equal(revisitView.data.chargeInvoice, undefined);
  // 其他客户不能读。
  const outsider: Actor = { id: "intruder", role: "customer" };
  const blocked = await client("GET", "/revisits/r1", outsider);
  assert.equal(blocked.status, 403);
  assert.equal(blocked.data.code, "OWNER");
  // 资源已释放后售后可结案。
  const resolved = await post(reviewer, "claim.resolve", { claim: "w1", note: "返修完成结案" });
  assert.equal(resolved.status, 201, JSON.stringify(resolved.data));
});
