import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Agents, type CmuxDeps } from "../src/server/agents.ts";
import { jobDir } from "../src/server/cmux.ts";
import { Store } from "../src/server/db.ts";
import { Hub } from "../src/server/hub.ts";
import { blockedKey, Prompter } from "../src/server/prompter.ts";
import type { Item, ItemStatus, Job } from "../src/shared/types.ts";

// An agent blocked in cmux (pi waiting on the owner) for 4 work hours gets one "Agent waiting on you" card.
// 12-09..12-11 two jobs sat blocked 30+ hours with no card: blocked counts as busy, so nothing asked.

let hub: Hub;
let p: Prompter;
beforeEach(() => {
  hub = new Hub(new Store(":memory:"));
  p = new Prompter(hub);
});
afterEach(() => setSystemTime());

// Wednesday 2026-09-23. Work hours come from config (default 8–19).
const at = (h: number, m = 0) => new Date(2026, 8, 23, h, m);

let n = 0;
function blocked(blockedAt: Date | undefined, o: { status?: ItemStatus; job?: Partial<Job> } = {}) {
  const it = hub.createItem({ title: `thing ${++n}`, status: o.status ?? "doing" });
  const job: Job = {
    id: `job_b${n}`, kind: "action", name: "work", title: `Work · thing ${n}`, surface: "cmux", status: "blocked",
    itemId: it.id, workspace: `ws-${n}`, tail: [], createdAt: at(8).toISOString(), startedAt: at(8).toISOString(),
    ...(blockedAt ? { blockedAt: blockedAt.toISOString() } : {}), ...o.job,
  };
  hub.putJob(job);
  return { it, job };
}
const cards = () => hub.store.questions("open").filter((q) => q.key.startsWith("blocked:"));

test("blocked 5 work hours on a doing item: exactly one card, not again on the next ticks", () => {
  const { job } = blocked(new Date(at(15).getTime() - 5 * 3600_000));
  p.tick(at(15));
  p.tick(at(15, 5));
  p.tick(at(16));
  const qs = cards();
  expect(qs).toHaveLength(1);
  expect(qs[0]!.kind).toBe("state");
  expect(qs[0]!.key).toBe(blockedKey(job));
  expect(qs[0]!.itemId).toBe(job.itemId);
  expect(qs[0]!.prompt).toBe(`Agent waiting on you: ${job.title}`);
  expect(qs[0]!.options.map((o) => [o.label, o.effect])).toEqual([
    ["Open its tab", { type: "focusSession", keep: true, jobId: job.id }],
    ["Stop it", { type: "stopJob", jobId: job.id }],
    ["Later", { type: "snooze", minutes: 240 }],
  ]);
});

test("blocked 10 minutes, or 16 wall hours that hold only 3 work hours: no card", () => {
  blocked(at(14, 50));
  p.tick(at(15));
  expect(cards()).toHaveLength(0);
  // Yesterday 1 h before close → today 2 h after open: 3 work hours.
  blocked(new Date(2026, 8, 22, 18), { job: { createdAt: new Date(2026, 8, 22, 17).toISOString(), startedAt: new Date(2026, 8, 22, 17).toISOString() } });
  p.tick(at(10));
  expect(cards()).toHaveLength(0);
});

test("a job blocked before blockedAt existed counts from its start", () => {
  blocked(undefined, { job: { startedAt: new Date(2026, 8, 21, 15).toISOString() } });
  p.tick(at(10));
  expect(cards()).toHaveLength(1);
});

test("running, headless, or on a closed item: no card", () => {
  const old = new Date(2026, 8, 21, 10);
  blocked(old, { job: { status: "running" } });
  blocked(old, { job: { surface: "headless" } });
  blocked(old, { status: "done" });
  p.tick(at(15));
  expect(cards()).toHaveLength(0);
});

const fill = (k: number) => {
  for (let i = 0; i < k; i++) hub.ask({ kind: "state", key: `filler:${i}`, priority: 50, prompt: `filler ${i}`, options: [] });
};

test("a full board (no budget left) still asks it, still capped at two", () => {
  fill(16);
  for (let i = 0; i < 3; i++) blocked(new Date(2026, 8, 21, 10 + i));
  p.tick(at(15));
  expect(cards()).toHaveLength(2);
});

test("an open Agent waiting card doesn't count against the budget on later ticks", () => {
  fill(13);
  blocked(new Date(2026, 8, 21, 10));
  p.tick(at(15));
  expect(cards()).toHaveLength(1);
  const kill = hub.createItem({ title: "old thing", status: "proposed", signals: { killDate: "2026-09-20" } });
  p.tick(at(15, 5));
  expect(hub.store.questions("open").some((q) => q.key.startsWith(`kill:${kill.id}`))).toBe(true);
});

test("one slot left: the blocked card asks and the kill card still gets that slot", () => {
  fill(13);
  const kill = hub.createItem({ title: "old thing", status: "proposed", signals: { killDate: "2026-09-20" } });
  blocked(new Date(2026, 8, 21, 10));
  p.tick(at(15));
  expect(hub.store.questions("open").some((q) => q.key.startsWith(`kill:${kill.id}`))).toBe(true);
  expect(cards()).toHaveLength(1);
});

test("an old Agent waiting card never goes on the stale card", () => {
  setSystemTime(new Date(2026, 8, 18, 10)); // Fri: the card is asked then
  hub.ask({ kind: "state", key: "filler:old", priority: 50, prompt: "old filler", options: [] });
  blocked(new Date(2026, 8, 16, 10));
  p.tick(new Date(2026, 8, 18, 10));
  expect(cards()).toHaveLength(1);
  setSystemTime(at(15)); // Wed after: 3 workdays on
  p.tick(at(15));
  expect(cards()).toHaveLength(1);
  const stale = hub.store.questions("open").find((q) => q.key === "stale");
  expect(stale?.picks?.map((pk) => pk.id)).toEqual([hub.store.questions("open").find((q) => q.key === "filler:old")!.id]);
});

test("one slot left: a 🍍 capture asks first, the blocked card still asks", () => {
  fill(13);
  const pine = hub.createItem({ title: "pineapple thing", status: "inbox", signals: { pineapple: true } });
  blocked(new Date(2026, 8, 21, 10));
  p.tick(at(15));
  expect(hub.store.questions("open").some((q) => q.key === `inbox:${pine.id}`)).toBe(true);
  expect(cards()).toHaveLength(1);
});

test("held while out of office", () => {
  hub.setAway([{ title: "OOO", start: "2026-09-23", end: "2026-09-24" }]);
  blocked(new Date(2026, 8, 21, 10));
  p.tick(at(15));
  expect(cards()).toHaveLength(0);
});

test("capped at two open cards", () => {
  for (let i = 0; i < 3; i++) blocked(new Date(2026, 8, 21, 10 + i));
  p.tick(at(15));
  expect(cards()).toHaveLength(2);
});

test("the card closes once the agent runs again; a later wait gets its own card", () => {
  const { job } = blocked(new Date(2026, 8, 22, 10));
  p.tick(at(10));
  expect(cards()).toHaveLength(1);
  hub.putJob({ ...hub.store.job(job.id)!, status: "running", blockedAt: undefined });
  p.tick(at(10, 5));
  expect(cards()).toHaveLength(0);
  hub.putJob({ ...hub.store.job(job.id)!, status: "blocked", blockedAt: at(10, 10).toISOString() });
  p.tick(at(15, 30));
  const qs = cards();
  expect(qs).toHaveLength(1);
  expect(qs[0]!.key).toBe(`blocked:${job.id}:${at(10, 10).toISOString()}`);
});

test("Stop it cancels that job; Open its tab focuses that job and keeps the card", async () => {
  const stopped: string[] = [];
  const focused: string[] = [];
  hub.dispatcher = { dispatch: async () => undefined, scheduleFromWords: async () => {}, cancel: (id) => stopped.push(id), focus: (id) => focused.push(id) };
  const a = blocked(new Date(2026, 8, 22, 10));
  // A newer job on the same item with a workspace: "Open its tab" still means the blocked one.
  hub.putJob({ ...a.job, id: "job_newer", status: "done", workspace: "ws-x", createdAt: at(9).toISOString() });
  p.tick(at(10));
  const q = cards()[0]!;
  await hub.answer(q.id, "open");
  expect(focused).toEqual([a.job.id]);
  expect(cards()).toHaveLength(1);
  await hub.answer(cards()[0]!.id, "stop");
  expect(stopped).toEqual([a.job.id]);
  // The button's result, not typed words: the digest's "Typed" section skips hq lines.
  expect(hub.store.journal().find((j) => j.text === `Stopped agent: ${a.job.title}`)?.who).toBe("hq");
});

test("the cmux beacon stamps blockedAt when the agent blocks and clears it when it works again", () => {
  const h = new Hub(new Store(":memory:"));
  const item: Item = { id: "it_beacon", kind: "idea", status: "doing", title: "x", source: { type: "manual" }, createdAt: "", updatedAt: "" };
  h.store.putItem(item);
  const now = new Date().toISOString();
  const job: Job = { id: "job_blocked_beacon", kind: "action", name: "work", title: "Work · x", surface: "cmux", status: "running", itemId: item.id, workspace: "ws-1", tail: [], createdAt: now, startedAt: now };
  h.store.putJob(job);
  const fake: CmuxDeps = { available: () => true, launch: () => ({ workspace: "ws", statusPath: "/dev/null" }) };
  const agents = new Agents(h, fake);
  const beacon = (b: object) => writeFileSync(resolve(jobDir(job.id), "status.json"), JSON.stringify(b));
  beacon({ state: "blocked", seq: 1 });
  agents.pollCmux();
  expect(h.store.job(job.id)!.status).toBe("blocked");
  expect(h.store.job(job.id)!.blockedAt).toBeString();
  beacon({ state: "working", seq: 2 });
  agents.pollCmux();
  expect(h.store.job(job.id)!.status).toBe("running");
  expect(h.store.job(job.id)!.blockedAt).toBeUndefined();
});

test("a non-action cmux job: no card; the item closing closes the card", () => {
  const old = new Date(2026, 8, 21, 10);
  blocked(old, { job: { kind: "triage" } });
  const { it } = blocked(old);
  p.tick(at(15));
  expect(cards()).toHaveLength(1);
  hub.setStatus(it.id, "done");
  p.tick(at(15, 5));
  expect(cards()).toHaveLength(0);
});

test("Stop it on a job that already ended: nothing cancelled, says so", async () => {
  const stopped: string[] = [];
  hub.dispatcher = { dispatch: async () => undefined, scheduleFromWords: async () => {}, cancel: (id) => stopped.push(id) };
  const { job } = blocked(new Date(2026, 8, 22, 10));
  p.tick(at(10));
  const q = cards()[0]!;
  hub.putJob({ ...hub.store.job(job.id)!, status: "done" });
  const toasts: string[] = [];
  hub.subscribe((e: any) => e.type === "toast" && toasts.push(e.data.text));
  await hub.answer(q.id, "stop");
  expect(stopped).toEqual([]);
  expect(toasts.join(" ")).toContain("already stopped");
});

test("blockedAt comes from the beacon's time: a block written while the server was down counts from then", () => {
  const h = new Hub(new Store(":memory:"));
  const item: Item = { id: "it_beacon_at", kind: "idea", status: "doing", title: "x", source: { type: "manual" }, createdAt: "", updatedAt: "" };
  h.store.putItem(item);
  const now = new Date(Date.now() - 8 * 3600_000).toISOString(); // started before the block
  const job: Job = { id: "job_blocked_beacon_at", kind: "action", name: "work", title: "Work · x", surface: "cmux", status: "running", itemId: item.id, workspace: "ws-1", tail: [], createdAt: now, startedAt: now };
  h.store.putJob(job);
  const agents = new Agents(h, { available: () => true, launch: () => ({ workspace: "ws", statusPath: "/dev/null" }) });
  const then = new Date(Date.now() - 6 * 3600_000).toISOString();
  writeFileSync(resolve(jobDir(job.id), "status.json"), JSON.stringify({ state: "blocked", seq: 1, at: then }));
  agents.pollCmux();
  expect(h.store.job(job.id)!.blockedAt).toBe(then);
});

test("Stop it with no way to cancel from here: says so, job untouched, card back", async () => {
  hub.dispatcher = { dispatch: async () => undefined, scheduleFromWords: async () => {} };
  const { job } = blocked(new Date(2026, 8, 22, 10));
  p.tick(at(10));
  const toasts: string[] = [];
  hub.subscribe((e: any) => e.type === "toast" && toasts.push(e.data.text));
  await hub.answer(cards()[0]!.id, "stop");
  expect(hub.store.job(job.id)!.status).toBe("blocked");
  expect(toasts.join(" ")).toContain("Couldn't stop it");
  expect(cards()).toHaveLength(1);
});

test("a beacon time in the future, unparseable, or before the run started: clamped", () => {
  const h = new Hub(new Store(":memory:"));
  h.store.putItem({ id: "it_clamp", kind: "idea", status: "doing", title: "x", source: { type: "manual" }, createdAt: "", updatedAt: "" });
  const start = new Date(Date.now() - 3600_000).toISOString();
  const agents = new Agents(h, { available: () => true, launch: () => ({ workspace: "ws", statusPath: "/dev/null" }) });
  const run = (id: string, at: string) => {
    const job: Job = { id, kind: "action", name: "work", title: "Work · x", surface: "cmux", status: "running", itemId: "it_clamp", workspace: "ws-1", tail: [], createdAt: start, startedAt: start };
    h.store.putJob(job);
    (agents as any).running.set(id, { statusPath: resolve(jobDir(id), "status.json"), seenWork: true });
    writeFileSync(resolve(jobDir(id), "status.json"), JSON.stringify({ state: "blocked", seq: 1, at }));
    const before = Date.now();
    agents.pollCmux();
    return { blockedAt: Date.parse(h.store.job(id)!.blockedAt!), before };
  };
  const future = run("job_clamp_future", new Date(Date.now() + 3600_000).toISOString());
  expect(future.blockedAt).toBeGreaterThanOrEqual(future.before - 1000);
  expect(future.blockedAt).toBeLessThanOrEqual(Date.now());
  const junk = run("job_clamp_junk", "garbage");
  expect(Number.isFinite(junk.blockedAt)).toBe(true);
  // Older than the run: a leftover beacon can't date this wait, so it counts from when it was seen.
  const stale = run("job_clamp_stale", new Date(Date.now() - 48 * 3600_000).toISOString());
  expect(stale.blockedAt).toBeGreaterThanOrEqual(stale.before - 1000);
});

test("a newer blocked beacon while already blocked is a new wait; the same one changes nothing; an undated job gets dated", () => {
  const h = new Hub(new Store(":memory:"));
  h.store.putItem({ id: "it_reblock", kind: "idea", status: "doing", title: "x", source: { type: "manual" }, createdAt: "", updatedAt: "" });
  const start = new Date(Date.now() - 8 * 3600_000).toISOString();
  const first = new Date(Date.now() - 6 * 3600_000).toISOString();
  const second = new Date(Date.now() - 3600_000).toISOString();
  const job: Job = { id: "job_reblock", kind: "action", name: "work", title: "Work · x", surface: "cmux", status: "blocked", itemId: "it_reblock", workspace: "ws-1", tail: [], createdAt: start, startedAt: start };
  h.store.putJob(job); // blocked before blockedAt existed: no blockedAt
  const agents = new Agents(h, { available: () => true, launch: () => ({ workspace: "ws", statusPath: "/dev/null" }) });
  const beacon = (at: string, seq: number) => writeFileSync(resolve(jobDir(job.id), "status.json"), JSON.stringify({ state: "blocked", seq, at }));
  const notes: string[] = [];
  h.subscribe((e: any) => e.type === "notify" && notes.push(e.data.title));
  beacon(first, 1);
  agents.pollCmux();
  expect(h.store.job(job.id)!.blockedAt).toBe(first);
  agents.pollCmux();
  expect(h.store.job(job.id)!.blockedAt).toBe(first);
  expect(notes).toEqual([]); // dating an already-announced wait is quiet
  beacon(second, 2);
  agents.pollCmux();
  agents.pollCmux();
  expect(h.store.job(job.id)!.blockedAt).toBe(second);
  expect(h.store.job(job.id)!.status).toBe("blocked");
  expect(notes).toEqual(["Agent needs you"]); // the new prompt is announced, once
  expect(h.store.job(job.id)!.tail.filter((l) => l.includes("waiting for you"))).toHaveLength(1);
});

test("an undated blocked job with an unusable beacon time is dated now; a future beacon time never reads as a new prompt", () => {
  const h = new Hub(new Store(":memory:"));
  h.store.putItem({ id: "it_skew", kind: "idea", status: "doing", title: "x", source: { type: "manual" }, createdAt: "", updatedAt: "" });
  const start = new Date(Date.now() - 8 * 3600_000).toISOString();
  const agents = new Agents(h, { available: () => true, launch: () => ({ workspace: "ws", statusPath: "/dev/null" }) });
  const mk = (id: string, status: Job["status"]) => {
    h.store.putJob({ id, kind: "action", name: "work", title: "Work · x", surface: "cmux", status, itemId: "it_skew", workspace: "ws-1", tail: [], createdAt: start, startedAt: start });
    (agents as any).running.set(id, { statusPath: resolve(jobDir(id), "status.json"), seenWork: true });
  };
  mk("job_undated_junk", "blocked");
  writeFileSync(resolve(jobDir("job_undated_junk"), "status.json"), JSON.stringify({ state: "blocked", seq: 1, at: "garbage" }));
  const before = Date.now();
  agents.pollCmux();
  expect(Date.parse(h.store.job("job_undated_junk")!.blockedAt!)).toBeGreaterThanOrEqual(before - 1000);

  mk("job_skew", "running");
  const ahead = new Date(Date.now() + 3600_000).toISOString();
  writeFileSync(resolve(jobDir("job_skew"), "status.json"), JSON.stringify({ state: "blocked", seq: 1, at: ahead }));
  agents.pollCmux();
  const dated = h.store.job("job_skew")!.blockedAt;
  setSystemTime(new Date(Date.now() + 2 * 3600_000));
  agents.pollCmux();
  expect(h.store.job("job_skew")!.blockedAt).toBe(dated);
});
