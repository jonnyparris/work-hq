import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Agents, type CmuxDeps, triageFailedKey } from "../src/server/agents.ts";
import { jobDir } from "../src/server/cmux.ts";
import { Store } from "../src/server/db.ts";
import { Hub, sayFrom } from "../src/server/hub.ts";
import { explainOption } from "../src/shared/explain-option.ts";
import type { Job } from "../src/shared/types.ts";

// 10-15 09:50Z: a command-bar ask hit a pi crash. The reply said "kept your words in the journal",
// nothing retried, and the ask sat unseen for 35 hours. Crashes and quick network blips get one
// rerun; failures get a card.

const noCmux: CmuxDeps = { available: () => false, launch: () => ({ workspace: "", statusPath: "/dev/null" }) };
const ok = (text: string) => ({ ok: true, text });
const crash = { ok: false, text: "", error: "pi exited null" };
const GOOD = JSON.stringify({ reply: "Added.", items: [{ title: "Chase the vendor" }] });

function setup(runs: Array<{ ok: boolean; text: string; error?: string }>) {
  const hub = new Hub(new Store(":memory:"));
  const agents = new Agents(hub, noCmux);
  agents.triageBlipRetryMs = 1;
  const calls = { run: 0, apply: 0 };
  const a = agents as any;
  a.runHeadless = async () => runs[calls.run++] ?? crash;
  const apply = a.applyTriage.bind(agents);
  a.applyTriage = async (...args: unknown[]) => {
    calls.apply++;
    return apply(...args);
  };
  return { hub, agents, calls };
}

test("pi crashes once, then answers: rerun once, apply once, no card", async () => {
  const { hub, agents, calls } = setup([crash, ok(GOOD)]);
  const r = await agents.triage("remind me to chase the vendor");
  expect(calls.run).toBe(2);
  expect(calls.apply).toBe(1);
  expect(r.reply).toBe("Added.");
  expect(hub.store.job(r.jobId)!.status).toBe("done");
  expect(hub.store.items().map((i) => i.title)).toContain("Chase the vendor");
  expect(hub.store.questions("open")).toHaveLength(0);
});

test("crashes twice: no third run, words come back on a Retry / Drop card", async () => {
  const words = "x".repeat(100);
  const { hub, agents, calls } = setup([crash, crash]);
  const r = await agents.triage(words, "review");
  expect(calls.run).toBe(2);
  expect(calls.apply).toBe(0);
  expect(hub.store.job(r.jobId)!.status).toBe("failed");
  const [q] = hub.store.questions("open");
  expect(q?.kind).toBe("open");
  expect(q?.prompt).toContain(`"${"x".repeat(80)}…"`);
  expect(q?.options.map((o) => o.label)).toEqual(["Retry", "Drop"]);
  expect(q?.options[0]?.effect).toEqual({ type: "triage", text: words, mode: "review" });
});

// The in-app 🍍 listener is gone; a Retry card saved before that still says mode "pineapple".
test("a legacy 'pineapple' mode triages as chat", async () => {
  const { hub, agents } = setup([ok("not json at all")]);
  await agents.triage("book the room", "pineapple" as never);
  expect(hub.store.questions("open")[0]?.options[0]?.effect).toEqual({ type: "triage", text: "book the room", mode: "chat" });
});

test("bad JSON isn't rerun but still gets the card", async () => {
  const { hub, agents, calls } = setup([ok("not json at all")]);
  await agents.triage("book the room");
  expect(calls.run).toBe(1);
  expect(hub.store.questions("open")[0]?.options[0]?.effect).toEqual({ type: "triage", text: "book the room", mode: "chat" });
});

// 10-26, 10-27, 11-04: asks right after wake failed on "Connection error." / "Request timed out."
// and sat on a triage-failed card until a Retry tap. A blip gets one rerun after a short wait.
const blip = { ok: false, text: "", error: "Connection error." };

test("network blip, then answers: rerun once after the wait, job done, no card", async () => {
  const { hub, agents, calls } = setup([blip, ok(GOOD)]);
  const r = await agents.triage("remind me to chase the vendor");
  expect(calls.run).toBe(2);
  expect(calls.apply).toBe(1);
  expect(r.reply).toBe("Added.");
  expect(hub.store.job(r.jobId)!.status).toBe("done");
  expect(hub.store.questions("open").filter((q) => q.key?.startsWith("triage-failed:"))).toHaveLength(0);
  expect(hub.store.journal().some((j) => j.text.includes("network blip (Connection error.)"))).toBe(true);
});

test("blips twice (timeout): no third run, words come back on the card", async () => {
  const timeout = { ok: false, text: "", error: "Request timed out." };
  const { hub, agents, calls } = setup([timeout, timeout, ok(GOOD)]);
  const r = await agents.triage("book the room");
  expect(calls.run).toBe(2);
  expect(calls.apply).toBe(0);
  expect(hub.store.job(r.jobId)!.status).toBe("failed");
  expect(hub.store.questions("open")[0]?.key).toBe(triageFailedKey("book the room", "chat"));
});

// The usage digest counts network-error retries from job.nudges.transient. Only cmux jobs wrote it, so triage
// blips (the dark-wake failures) went uncounted.
test("an ENOTFOUND blip, then a failure: the retry is counted on the job (nudges.transient 1)", async () => {
  const dns = { ok: false, text: "", error: "Connection error.: getaddrinfo ENOTFOUND gateway.opencode.cloudflare.dev" };
  const { hub, agents, calls } = setup([dns, crash]);
  const r = await agents.triage("book the room");
  expect(calls.run).toBe(2);
  const job = hub.store.job(r.jobId)!;
  expect(job.status).toBe("failed");
  expect(job.nudges).toEqual({ transient: 1 });
});

test("a blip, then an answer: the retry is still counted; a crash rerun isn't a network retry", async () => {
  const a = setup([blip, ok(GOOD)]);
  expect(a.hub.store.job((await a.agents.triage("book the room")).jobId)!.nudges).toEqual({ transient: 1 });
  const b = setup([crash, ok(GOOD)]);
  expect(b.hub.store.job((await b.agents.triage("book the room")).jobId)!.nudges).toBeUndefined();
});

test("blip that took too long to surface isn't rerun: straight to the card", async () => {
  const { hub, agents, calls } = setup([blip, ok(GOOD)]);
  agents.triageBlipMaxFirstMs = 20;
  const a = agents as any;
  const stub = a.runHeadless;
  a.runHeadless = async () => (await Bun.sleep(40), stub());
  await agents.triage("book the room");
  expect(calls.run).toBe(1);
  expect(hub.store.questions("open")).toHaveLength(1);
});

test("machine sleep during the attempt doesn't count against the blip window", async () => {
  const { hub, agents, calls } = setup([]);
  agents.triageBlipMaxFirstMs = 20;
  const runs = [{ ...blip, slept: 1000 }, ok(GOOD)];
  (agents as any).runHeadless = async () => (calls.run === 0 && (await Bun.sleep(40)), runs[calls.run++]);
  const r = await agents.triage("book the room");
  expect(calls.run).toBe(2);
  expect(hub.store.job(r.jobId)!.status).toBe("done");
});

test("Stop during the blip wait: no rerun, no card, reply says cancelled", async () => {
  const { hub, agents, calls } = setup([blip, ok(GOOD)]);
  agents.triageBlipRetryMs = 500;
  const pending = agents.triage("book the room");
  const job = () => hub.store.jobs().find((j) => j.kind === "triage");
  for (let i = 0; i < 200 && !job()?.tail.some((l) => l.includes("retrying once in")); i++) await Bun.sleep(1);
  expect(job()!.tail.some((l) => l.includes("retrying once in"))).toBe(true);
  agents.cancel(job()!.id);
  const r = await pending;
  expect(calls.run).toBe(1);
  expect(r.reply).toBe("Triage cancelled.");
  expect(hub.store.job(r.jobId)!.error).toBe("cancelled");
  expect(hub.store.job(r.jobId)!.nudges).toBeUndefined(); // no rerun ran, so none is counted
  expect(hub.store.questions("open")).toHaveLength(0);
});

test("rate limit isn't a blip: no rerun, straight to the card", async () => {
  const { hub, agents, calls } = setup([{ ok: false, text: "", error: "429 Too Many Requests: rate limit exceeded" }, ok(GOOD)]);
  await agents.triage("book the room");
  expect(calls.run).toBe(1);
  expect(hub.store.questions("open")).toHaveLength(1);
});

test("Retry on the card runs triage again with the same words", async () => {
  const { hub, agents, calls } = setup([crash, crash, ok(GOOD)]);
  await agents.triage("remind me to chase the vendor");
  const [q] = hub.store.questions("open");
  await hub.applyEffect(q!.options[0]!.effect, q, q!.options[0]);
  for (let i = 0; i < 50 && !calls.apply; i++) await Bun.sleep(5);
  expect(calls.run).toBe(3);
  expect(calls.apply).toBe(1);
});

test("restart caught a triage mid-run: its words come back on a card", () => {
  const store = new Store(":memory:");
  const job: Job = { id: "job_tri_restart", kind: "triage", name: "chat", title: "do the thing", surface: "headless", status: "running", tail: [], createdAt: new Date().toISOString() };
  store.putJob(job);
  writeFileSync(resolve(jobDir(job.id), "triage.json"), JSON.stringify({ text: "do the thing after lunch", mode: "chat" }));
  const hub = new Hub(store);
  new Agents(hub, noCmux);
  expect(hub.store.job(job.id)!.status).toBe("failed");
  const [q] = hub.store.questions("open");
  expect(q?.key).toBe(triageFailedKey("do the thing after lunch", "chat"));
  expect(q?.context).toContain("server restarted mid-run");
  expect(q?.options[0]?.effect).toEqual({ type: "triage", text: "do the thing after lunch", mode: "chat" });
});

// 10-13, 10-14, 10-17: triage asked a follow-up ("Send an agent?"), the owner tapped "Yes", and
// nothing happened: every option was a noop. A tap now re-runs triage with the words + the answer.
test("follow-up question from triage: tapping an option re-runs triage with the answer", async () => {
  const ASK = JSON.stringify({ reply: "Want me to?", question: { prompt: "Send an agent?", options: ["Yes", "No"] } });
  const { hub, agents, calls } = setup([ok(ASK), ok(GOOD)]);
  const seen: Array<[string, string]> = [];
  const a = agents as any;
  const triage = a.triage.bind(agents);
  a.triage = (text: string, mode: string) => (seen.push([text, mode]), triage(text, mode));
  await triage("pull last quarter's usage report", "chat");
  const [q] = hub.store.questions("open");
  expect(q?.options.map((o) => o.label)).toEqual(["Yes", "No"]);
  await hub.answer(q!.id, "o0", "only Q3");
  for (let i = 0; i < 50 && calls.apply < 2; i++) await Bun.sleep(5);
  expect(seen).toHaveLength(1);
  expect(seen[0]![1]).toBe("chat");
  expect(seen[0]![0]).toBe("pull last quarter's usage report\n\nYou asked: Send an agent?\nThey answered: Yes\nThey added: only Q3");
  expect(calls.apply).toBe(2);
  expect(hub.store.items().map((i) => i.title)).toContain("Chase the vendor");
  expect(hub.store.journal().some((j) => j.text === "Send an agent? → Yes — only Q3")).toBe(true);
});

// 11-27..12-08: eight "Couldn't triage: Dodo model watch failed…" cards, same words, one per failed job. The card is
// keyed on the words, so a repeat failure refreshes the open card instead of stacking another.
test("same words fail twice: one open card, latest error, count; other mode or words get their own", async () => {
  const words = "Dodo model watch failed: git fetch main (5 tries).";
  const { hub, agents } = setup([
    { ok: false, text: "", error: "429 rate limit" },
    { ok: false, text: "", error: "401 Unauthorized" },
    { ok: false, text: "", error: "quota exceeded:\n\nline two" },
    { ok: false, text: "", error: "quota exceeded" },
    { ok: false, text: "", error: "quota exceeded" },
    { ok: false, text: "", error: "quota exceeded" },
  ]);
  const a = await agents.triage(words);
  const b = await agents.triage(`  ${words} `);
  expect(a.jobId).not.toBe(b.jobId);
  const open = hub.store.questions("open");
  expect(open).toHaveLength(1);
  expect(open[0]?.key).toBe(triageFailedKey(words, "chat"));
  expect(open[0]?.context).toContain("401 Unauthorized");
  expect(open[0]?.context).not.toContain("429");
  expect(open[0]?.context).toContain("Failed 2 times");
  const [first] = open;
  if (!first) throw new Error("no card");
  first.context += "\n\n**You asked:** why?\n**HQ:** the gateway was down.";
  hub.store.putQuestion(first);
  await agents.triage(words);
  const [third] = hub.store.questions("open");
  expect(third?.context).toContain("**HQ:** the gateway was down.");
  expect(third?.context).toContain("quota exceeded: line two. Failed 3 times.");
  expect(third?.context?.split("\n\n")).toHaveLength(2);
  await agents.triage(words);
  const [fourth] = hub.store.questions("open");
  expect(fourth?.context).toContain("Failed 4 times");
  expect(fourth?.context).not.toContain("line two");
  expect(fourth?.context?.split("\n\n")).toHaveLength(2);
  await agents.triage(words, "review");
  await agents.triage("something else");
  expect(hub.store.questions("open")).toHaveLength(3);
});

test("answered card: the next failure on the same words opens a fresh card", async () => {
  const { hub, agents } = setup([{ ok: false, text: "", error: "quota exceeded" }, { ok: false, text: "", error: "quota exceeded" }]);
  await agents.triage("book the room");
  const [q] = hub.store.questions("open");
  if (!q) throw new Error("no card");
  await hub.answer(q.id, "drop");
  expect(hub.store.questions("open")).toHaveLength(0);
  await agents.triage("book the room");
  const open = hub.store.questions("open");
  expect(open).toHaveLength(1);
  expect(open[0]?.id).not.toBe(q.id);
  expect(open[0]?.context).not.toContain("Failed");
});

// 12-10: `whq say --from dodo-model-watch` words that failed triage read "Command bar · … Your words are in the
// journal": they were the script's, and the command bar never saw them. The card names the script.
test("a script's words fail: the card names the script, Retry keeps it, a second failure still does", async () => {
  const words = "Dodo model watch failed: git fetch main (5 tries).";
  const { hub, agents, calls } = setup([
    { ok: false, text: "", error: "429 rate limit" },
    { ok: false, text: "", error: "401 Unauthorized" },
  ]);
  const r = await agents.triage(words, "chat", { from: "dodo-model-watch" });
  expect(r.reply).toBe("Triage failed — the words are on a card to retry.");
  const [q] = hub.store.questions("open");
  expect(q?.context).toBe("From dodo-model-watch · 429 rate limit. Nothing was acted on.");
  expect(q?.options[0]?.effect).toEqual({ type: "triage", text: words, mode: "chat", from: "dodo-model-watch" });
  const retry = q?.options[0];
  if (!q || !retry) throw new Error("no card");
  await hub.applyEffect(retry.effect, q, retry);
  for (let i = 0; i < 100 && !hub.store.questions("open")[0]?.context?.includes("401"); i++) await Bun.sleep(5);
  expect(calls.run).toBe(2);
  const open = hub.store.questions("open");
  expect(open).toHaveLength(1);
  expect(open[0]?.context).toBe("From dodo-model-watch · 401 Unauthorized. Failed 2 times. Nothing was acted on.");
});

test("a script's words: the count keeps climbing on the refreshed card", async () => {
  const err = { ok: false, text: "", error: "quota exceeded" };
  const { hub, agents } = setup([err, err, err]);
  for (let i = 0; i < 3; i++) await agents.triage("book the room", "chat", { from: "x.sh" });
  expect(hub.store.questions("open")[0]?.context).toBe("From x.sh · quota exceeded. Failed 3 times. Nothing was acted on.");
});

test("the owner's words still say command bar and the journal", async () => {
  const { hub, agents } = setup([{ ok: false, text: "", error: "quota exceeded" }]);
  const r = await agents.triage("book the room", "chat", {});
  expect(r.reply).toBe("Triage failed — your words are on a card to retry.");
  expect(hub.store.questions("open")[0]?.context).toBe("Command bar · quota exceeded. Your words are in the journal; nothing was acted on.");
  expect(hub.store.questions("open")[0]?.options[0]?.effect).toEqual({ type: "triage", text: "book the room", mode: "chat" });
});

test("restart caught a script's triage mid-run: the card names the script from triage.json", () => {
  const store = new Store(":memory:");
  const job: Job = { id: "job_tri_restart_from", kind: "triage", name: "chat", title: "watch failed", surface: "headless", status: "running", tail: [], createdAt: new Date().toISOString() };
  store.putJob(job);
  writeFileSync(resolve(jobDir(job.id), "triage.json"), JSON.stringify({ text: "watch failed", mode: "chat", from: "dodo-model-watch" }));
  const hub = new Hub(store);
  new Agents(hub, noCmux);
  const [q] = hub.store.questions("open");
  expect(q?.context).toStartWith("From dodo-model-watch · ");
  expect(q?.context).toEndWith(". Nothing was acted on.");
  expect(q?.options[0]?.effect).toEqual({ type: "triage", text: "watch failed", mode: "chat", from: "dodo-model-watch" });
});

test("restart reads a garbled from out of triage.json: the card says From script, never the command bar", () => {
  const store = new Store(":memory:");
  const job: Job = { id: "job_tri_restart_badfrom", kind: "triage", name: "chat", title: "x", surface: "headless", status: "running", tail: [], createdAt: new Date().toISOString() };
  store.putJob(job);
  writeFileSync(resolve(jobDir(job.id), "triage.json"), JSON.stringify({ text: "watch failed", mode: "chat", from: 42 }));
  const hub = new Hub(store);
  new Agents(hub, noCmux);
  const [q] = hub.store.questions("open");
  expect(q?.key).toBe(triageFailedKey("watch failed", "chat", "script"));
  expect(q?.context).toStartWith("From script · ");
  expect(triageFailedKey("watch failed\nfrom:script", "chat")).not.toBe(q?.key);
});

test("same words from the owner and a script: two cards, each labelled and retried as its own source", async () => {
  const err = { ok: false, text: "", error: "quota exceeded" };
  const words = "Dodo model watch failed";
  const { hub, agents } = setup([err, err, err, err]);
  await agents.triage(words);
  await agents.triage(words, "chat", { from: "dodo-model-watch" });
  await agents.triage(words, "chat", { from: "dodo-model-watch" });
  await agents.triage(words);
  const byKey = new Map(hub.store.questions("open").map((q) => [q.key, q]));
  expect(byKey.size).toBe(2);
  const mine = byKey.get(triageFailedKey(words, "chat"));
  const script = byKey.get(triageFailedKey(words, "chat", "dodo-model-watch"));
  expect(mine?.context).toBe("Command bar · quota exceeded. Failed 2 times. Your words are in the journal; nothing was acted on.");
  expect(mine?.options[0]?.effect).toEqual({ type: "triage", text: words, mode: "chat" });
  expect(script?.context).toBe("From dodo-model-watch · quota exceeded. Failed 2 times. Nothing was acted on.");
  expect(script?.options[0]?.effect).toEqual({ type: "triage", text: words, mode: "chat", from: "dodo-model-watch" });
});

test("a script's triage asks a follow-up: the tap re-runs triage still from the script", async () => {
  const ASK = JSON.stringify({ reply: "Want me to?", question: { prompt: "Send an agent?", options: ["Yes", "No"] } });
  const { hub, agents } = setup([ok(ASK), { ok: false, text: "", error: "quota exceeded" }]);
  await agents.triage("Dodo watch failed", "chat", { from: "dodo-model-watch" });
  const [q] = hub.store.questions("open");
  if (!q) throw new Error("no card");
  await hub.answer(q.id, "o0");
  for (let i = 0; i < 100 && !hub.store.questions("open").some((x) => x.key?.startsWith("triage-failed:")); i++) await Bun.sleep(5);
  const failed = hub.store.questions("open").find((x) => x.key?.startsWith("triage-failed:"));
  expect(failed?.context).toBe("From dodo-model-watch · quota exceeded. Nothing was acted on.");
});

test("a script's Retry explains itself as the script's words", () => {
  expect(explainOption({ label: "Retry", effect: { type: "triage", text: "x", mode: "chat", from: "x.sh" } })).toContain("Reads the words x.sh sent again");
  expect(explainOption({ label: "Retry", effect: { type: "triage", text: "x", mode: "chat" } })).toContain("as if typed in the command bar");
});

test("sayFrom: none is the owner; a blank or odd name is still a script; non-strings throw", () => {
  expect(sayFrom(undefined)).toBeUndefined();
  expect(sayFrom(null)).toBeUndefined();
  expect(sayFrom("")).toBeUndefined();
  expect(sayFrom("  ")).toBe("script");
  expect(sayFrom("dodo model watch!")).toBe("dodo-model-watch");
  expect(() => sayFrom(3)).toThrow("from must be a script name");
});
