// 12-10: approvals, escalation-triage and jira-mentions failed at 10:46 on the model gateway token. The gateway was back
// at 11:17 and the checks waited for the hourly retry (11:47). Recovery now reruns checks whose last failure was auth.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agents } from "../src/server/agents.ts";
import { Checks, type CheckConfig } from "../src/server/checks.ts";
import { config } from "../src/server/config.ts";
import { Store } from "../src/server/db.ts";
import { Hub } from "../src/server/hub.ts";
import { Scheduler } from "../src/server/scheduler.ts";

const SLOW = 30_000;
// The 12-10 error's shape, as the check's stderr carried it (provider, env var and host anonymised).
const AUTH =
  `Failed to resolve API key for provider "acme-gw" from shell command: if [ -n "\${ACME_GW_TOKEN:-}" ]; ` +
  `then printf %s "$ACME_GW_TOKEN"; else exec 'cloudflared' access token -app='https://gw.example.com'; fi`;

let dir: string;
let saved: { checks: CheckConfig[]; enabled: boolean; disabled: string[] };
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "whq-gw-recheck-"));
  saved = { checks: config.checks, enabled: config.sweeps.enabled, disabled: config.sweeps.disabled };
  config.sweeps.enabled = true;
  config.sweeps.disabled = [];
});
afterEach(() => {
  config.checks = saved.checks;
  config.sweeps.enabled = saved.enabled;
  config.sweeps.disabled = saved.disabled;
  rmSync(dir, { recursive: true, force: true });
});

/** A check that fails with `err` on stderr until `<dir>/<name>.ok` exists, then reports no items. */
function check(name: string, err: string, extra: Partial<CheckConfig> = {}): CheckConfig {
  const errFile = join(dir, `${name}.err`);
  writeFileSync(errFile, err);
  const ok = join(dir, `${name}.ok`);
  return { name, command: `if [ -f '${ok}' ]; then echo '{"items":[]}'; else cat '${errFile}' >&2; exit 1; fi`, ...extra };
}
const heal = (name: string) => writeFileSync(join(dir, `${name}.ok`), "");

function wire() {
  const hub = new Hub(new Store(":memory:"));
  const agents = new Agents(hub);
  const checks = new Checks(hub);
  const scheduler = new Scheduler(hub, {} as never, agents, {} as never, checks);
  Object.assign(scheduler, { inWorkHours: () => true });
  Object.assign(agents, { sweep: async () => {} }); // gatewayLogin kicks a transcripts sweep; nothing to sweep here
  return { hub, agents, checks, scheduler };
}

async function settle(hub: Hub, names: string[]) {
  for (let i = 0; i < 400; i++) {
    if (names.every((n) => hub.store.syncState(`check:${n}`).lastOkAt)) return;
    await Bun.sleep(10);
  }
}

test("rerunAuthFailed runs only due checks whose last failure was auth", async () => {
  const cfgs = [
    check("approvals", AUTH),
    check("jira-mentions", "fatal: no JIRA Access token; run: cloudflared access login"),
    check("broken", "boom"),
    check("evening", AUTH, { after: "23:59" }),
    // An outage, not a login: its "login" hint used to class it auth.
    check("offline", "getaddrinfo ENOTFOUND gw.example.com; run: cloudflared access login"),
  ];
  config.checks = cfgs;
  const { hub, checks } = wire();
  for (const c of cfgs.filter((c) => c.name !== "evening")) await checks.run(c);
  // "evening" failed earlier today on auth but isn't due before its `after` time.
  hub.putSync({ name: "check:evening", lastRunAt: new Date().toISOString(), error: "exit 1, no JSON report: x", errorClass: "auth" });
  expect(hub.store.syncState("check:approvals").errorClass).toBe("auth");
  expect(hub.store.syncState("check:broken").errorClass).toBe("exit 1");
  for (const c of cfgs) heal(c.name);
  const noon = new Date();
  noon.setHours(12, 0, 0, 0);
  await checks.rerunAuthFailed(noon);
  const a = hub.store.syncState("check:approvals");
  expect([Boolean(a.lastOkAt), a.error, a.errorClass]).toEqual([true, undefined, undefined]);
  expect(hub.store.syncState("check:jira-mentions").lastOkAt).toBeTruthy();
  const b = hub.store.syncState("check:broken");
  expect([b.lastOkAt, b.errorClass]).toEqual([undefined, "exit 1"]);
  expect(hub.store.syncState("check:evening").lastOkAt).toBeUndefined();
  const o = hub.store.syncState("check:offline");
  expect([o.lastOkAt, o.errorClass]).toEqual([undefined, "network"]);
}, SLOW);

test("state from before errorClass: the class recorded for that same message, even when the tail lost the auth text", async () => {
  const pad = "x".repeat(400);
  config.checks = [check("old", `${AUTH}\n${pad}`), check("plain", "boom")];
  const { hub, checks } = wire();
  for (const c of config.checks) await checks.run(c);
  for (const n of ["old", "plain"]) {
    const { errorClass: _, ...legacy } = hub.store.syncState(`check:${n}`);
    hub.store.putSync(legacy);
    expect(hub.store.syncState(`check:${n}`).errorClass).toBeUndefined();
  }
  expect(hub.store.syncState("check:old").error).not.toContain("acme-gw");
  heal("old");
  heal("plain");
  await checks.rerunAuthFailed();
  expect(hub.store.syncState("check:old").lastOkAt).toBeTruthy();
  expect(hub.store.syncState("check:plain").lastOkAt).toBeUndefined();
}, SLOW);

test("state from before failures existed: classes the stored error text", async () => {
  config.checks = [check("jira", "x"), check("plain", "x")];
  const { hub, checks } = wire();
  const at = new Date().toISOString();
  hub.putSync({ name: "check:jira", lastRunAt: at, error: "exit 1, no JSON report: fatal: no JIRA Access token; run: cloudflared access login" });
  hub.putSync({ name: "check:plain", lastRunAt: at, error: "exit 1, no JSON report: boom" });
  heal("jira");
  heal("plain");
  await checks.rerunAuthFailed();
  expect(hub.store.syncState("check:jira").lastOkAt).toBeTruthy();
  expect(hub.store.syncState("check:plain").lastOkAt).toBeUndefined();
}, SLOW);

test("one check throwing doesn't stop the rest", async () => {
  config.checks = [check("a", AUTH), check("b", AUTH)];
  const { hub, checks } = wire();
  for (const c of config.checks) await checks.run(c);
  heal("a");
  heal("b");
  const ingest = hub.ingestReport.bind(hub);
  let first = true;
  hub.ingestReport = ((r: Parameters<Hub["ingestReport"]>[0]) => {
    if (first) {
      first = false;
      throw new Error("bad report");
    }
    return ingest(r);
  }) as Hub["ingestReport"];
  await checks.rerunAuthFailed();
  expect(hub.store.syncState("check:a").errorClass).toBe("threw");
  expect(hub.store.syncState("check:b").lastOkAt).toBeTruthy();
}, SLOW);

test("a renewed gateway login reruns the auth-failed check in the same tick", async () => {
  const prev = process.env.WORK_HQ_CLOUDFLARED_BIN;
  process.env.WORK_HQ_CLOUDFLARED_BIN = "/usr/bin/true";
  try {
    config.checks = [check("approvals", AUTH), check("broken", "boom")];
    const { hub, agents, checks } = wire();
    for (const c of config.checks) await checks.run(c);
    const ran = hub.store.syncState("check:approvals").lastRunAt;
    heal("approvals");
    heal("broken");
    await Bun.sleep(5);
    await agents.gatewayLogin("https://gw.example.com");
    // Started before gatewayLogin returned: no waiting for the next cadence tick, let alone the hourly retry.
    expect(hub.store.syncState("check:approvals").lastRunAt).not.toBe(ran);
    await settle(hub, ["approvals"]);
    const a = hub.store.syncState("check:approvals");
    expect([Boolean(a.lastOkAt), a.error]).toEqual([true, undefined]);
    expect(hub.store.syncState("check:broken").lastOkAt).toBeUndefined();
  } finally {
    if (prev === undefined) delete process.env.WORK_HQ_CLOUDFLARED_BIN;
    else process.env.WORK_HQ_CLOUDFLARED_BIN = prev;
  }
}, SLOW);

test("the gateway coming back on its own (a run succeeds while down) reruns them too, once", async () => {
  const esc = check("escalation-triage", AUTH, { everyMin: 120 });
  config.checks = [esc];
  const { hub, agents, checks } = wire();
  await checks.run(esc);
  const note = (r: { ok: boolean; text: string; error?: string }) => (agents as unknown as { noteGateway(r: object): void }).noteGateway(r);
  note({ ok: false, text: "", error: `API key auth failed for provider acme-gw: ${AUTH}` });
  expect(agents.gatewayBlocked()).toBe(true);
  heal("escalation-triage");
  note({ ok: true, text: "fine" });
  await settle(hub, ["escalation-triage"]);
  const s = hub.store.syncState("check:escalation-triage");
  expect(s.lastOkAt).toBeTruthy();
  // Gateway already up: a later ok run doesn't rerun anything.
  note({ ok: true, text: "fine" });
  expect(hub.store.syncState("check:escalation-triage").lastRunAt).toBe(s.lastRunAt);
}, SLOW);

test("recovery respects the cadence's gates: sweeps off, checks disabled, outside work hours, or a restart pending → nothing runs", async () => {
  const approvals = check("approvals", AUTH);
  config.checks = [approvals];
  const { hub, checks, scheduler } = wire();
  await checks.run(approvals);
  heal("approvals");
  config.sweeps.enabled = false;
  scheduler.gatewayBack();
  config.sweeps.enabled = true;
  config.sweeps.disabled = ["checks"];
  scheduler.gatewayBack();
  config.sweeps.disabled = [];
  Object.assign(scheduler, { inWorkHours: () => false });
  scheduler.gatewayBack();
  Object.assign(scheduler, { inWorkHours: () => true, held: () => true });
  scheduler.gatewayBack();
  await Bun.sleep(50);
  expect(hub.store.syncState("check:approvals").lastOkAt).toBeUndefined();
  Object.assign(scheduler, { held: () => false });
  scheduler.gatewayBack();
  await settle(hub, ["approvals"]);
  expect(hub.store.syncState("check:approvals").lastOkAt).toBeTruthy();
}, SLOW);
