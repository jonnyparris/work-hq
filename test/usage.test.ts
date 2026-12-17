import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Store } from "../src/server/db.ts";
import { Hub } from "../src/server/hub.ts";

test("usage digest flags a note that did nothing and a repeated question", async () => {
  const path = `${tmpdir()}/whq-usage-${Date.now()}.db`;
  const hub = new Hub(new Store(path));
  const it = hub.createItem({ title: "Send the spec for review", status: "inbox" });
  for (const k of ["a", "b"]) hub.ask({ kind: "confirm", itemId: it.id, key: `k:${k}`, priority: 1, prompt: it.title, options: [] });
  hub.journal(`Note on ${it.title}: make it shorter first`, { itemId: it.id });
  hub.store.db.close();
  const p = Bun.spawn(["bun", "src/cli/usage.ts", "--db", path, "--since", new Date(Date.now() - 3600_000).toISOString()], { stdout: "pipe", env: { ...process.env, WORK_HQ_CONFIG: "none" } });
  const out = await new Response(p.stdout).text();
  rmSync(path, { force: true });
  expect(out).toContain("## Asked more than once");
  expect(out).toContain("Send the spec for review** (2×)");
  expect(out).toContain("**nothing happened**");
});

async function digest(path: string) {
  const p = Bun.spawn(["bun", "src/cli/usage.ts", "--db", path, "--since", new Date(Date.now() - 3600_000).toISOString(), "--until", new Date(Date.now() + 60_000).toISOString()], {
    stdout: "pipe",
    env: { ...process.env, WORK_HQ_CONFIG: "none" },
  });
  return new Response(p.stdout).text();
}

test("usage digest: a burst under 1s apart is a replay, not typing twice", async () => {
  const path = `${tmpdir()}/whq-usage-replay-${Date.now()}.db`;
  const hub = new Hub(new Store(path));
  const it = hub.createItem({ title: "Chase the load test", status: "inbox" });
  const t0 = Date.now() - 20 * 60_000;
  const put = (ms: number, text: string) => hub.store.putJournal({ id: `j${ms}`, at: new Date(t0 + ms).toISOString(), itemId: it.id, who: "you", text, synced: false });
  put(0, `Note on ${it.title}: chase Thursday`); // typed
  put(600_000, `Note on ${it.title}: chase Thursday`); // replayed with others, 35 ms apart
  put(600_035, `Note on ${it.title}: something else`);
  hub.store.db.close();
  const out = await digest(path);
  rmSync(path, { force: true });
  expect(out).not.toContain("typed more than once");
  expect(out.match(/\(replayed\)/g)?.length).toBe(2);
});

test("usage digest: item-less notes are traced through their questionId", async () => {
  const path = `${tmpdir()}/whq-usage-qid-${Date.now()}.db`;
  const hub = new Hub(new Store(path));
  const other = hub.ask({ kind: "confirm", key: "k:other", priority: 1, prompt: "Some other item-less card?", options: [] })!;
  const q = hub.ask({ kind: "confirm", key: "k:qid", priority: 1, prompt: "Send an agent to find the owner?", options: [] })!;
  await hub.note(q.id, "there's a wiki page, only the account owner can do it");
  const j = hub.store.journal().find((e) => e.text.startsWith("Re "))!;
  expect(j.questionId).toBe(q.id);
  expect(other.id).not.toBe(q.id);
  hub.store.db.close();
  const out = await digest(path);
  rmSync(path, { force: true });
  expect(out).toMatch(/only the account owner can do it → (parked till morning|card closed)/);
});

test("usage digest: command-bar wrap-ups count as typed, and the Work HQ tag is narrow", async () => {
  const path = `${tmpdir()}/whq-usage-wrap-${Date.now()}.db`;
  const hub = new Hub(new Store(path));
  const prompt = "Sam / Alex 1-1 just ended. Anything you committed to?";
  const q = hub.ask({ kind: "review", key: "k:rev", priority: 1, prompt, options: [{ id: "none", label: "Nothing new", effect: { type: "dismiss" } } as any] })!;
  hub.journal(`${prompt}\nSam owns the upstream library contributions`);
  hub.journal("Can you review this question in the RFC before the card deadline?");
  hub.journal("Work HQ should keep focus while I dictate");
  hub.journal("adapt our work-hq prompting to the new flow");
  const cur = hub.store.question(q.id)!;
  hub.store.putQuestion({ ...cur, status: "answered", answer: "Nothing new", answeredAt: new Date().toISOString() });
  hub.store.db.close();
  const out = await digest(path);
  rmSync(path, { force: true });
  expect(out).toContain('"Nothing new" 0');
  expect(out).toContain("typed something 1");
  expect(out).toContain("[meeting wrap-up]");
  expect(out).toMatch(/before the card deadline\?\n/);
  expect(out).toMatch(/keep focus while I dictate \*\*\[about Work HQ itself\]\*\*/);
  expect(out).toMatch(/work-hq prompting to the new flow \*\*\[about Work HQ itself\]\*\*/);
});

test("usage digest: a yes on a command-bar follow-up with no job after it is flagged; dates show over a day", async () => {
  const path = `${tmpdir()}/whq-usage-dead-${Date.now()}.db`;
  const hub = new Hub(new Store(path));
  const now = Date.now();
  const iso = (ago: number) => new Date(now - ago * 60_000).toISOString();
  const put = (key: string, prompt: string, answer: string, ago: number) =>
    hub.store.putQuestion({ id: `q_${key}`, kind: "open", key, prompt, answer, status: "answered", priority: 80, options: [], createdAt: iso(ago + 5), answeredAt: iso(ago) });
  put("triage:1", "Want an agent to find both and update them to M5?", "Yes, dispatch", 26 * 60); // nothing after it
  put("triage:2", "Send an agent to find the owner?", "Yes, research it", 120); // a job followed
  put("triage:3", "Draft the usage report?", "No", 90); // not a yes
  put("triage-failed:4", "Couldn't triage: \"x\"", "Retry", 60); // not a follow-up card
  const job = { id: "j1", kind: "triage", name: "chat", title: "find the owner", surface: "headless", status: "done", tail: [], createdAt: iso(119.5) } as any;
  hub.store.putJob(job); // the tap's own triage run
  hub.store.putJob({ ...job, id: "j2", kind: "sweep", name: "transcripts", createdAt: iso(26 * 60 - 1) }); // a sweep doesn't count
  hub.store.putJob({ ...job, id: "j3", kind: "action", name: "work", createdAt: iso(26 * 60 - 1) }); // nor does another item's dispatch
  hub.store.putJob({ ...job, id: "j4", kind: "triage", name: "chat", createdAt: iso(26 * 60 - 10) }); // nor a triage 10 min later
  hub.store.db.close();
  const p = Bun.spawn(["bun", "src/cli/usage.ts", "--db", path, "--since", new Date(now - 2 * 86400_000).toISOString(), "--until", new Date(now + 60_000).toISOString()], {
    stdout: "pipe",
    env: { ...process.env, WORK_HQ_CONFIG: "none" },
  });
  const out = await new Response(p.stdout).text();
  rmSync(path, { force: true });
  const section = out.split("## Yes taps that started nothing")[1]!.split("\n## ")[0]!;
  expect(section).toMatch(/- \d\d-\d\d \d\d:\d\d \*\*Want an agent to find both/);
  expect(section).not.toContain("find the owner");
  expect(section).not.toContain("usage report");
  expect(section).not.toContain("Couldn't triage");
});

test("usage digest: a card answered hours after a note isn't credited to it", async () => {
  const path = `${tmpdir()}/whq-usage-late-${Date.now()}.db`;
  const hub = new Hub(new Store(path));
  const t0 = Date.now() - 50 * 60_000;
  const iso = (min: number) => new Date(t0 + min * 60_000).toISOString();
  const q = (id: string, answeredMin: number) =>
    hub.store.putQuestion({ id, kind: "confirm", key: `k:${id}`, priority: 1, prompt: `Card ${id}?`, options: [], status: "answered", answer: "Done", createdAt: iso(0), answeredAt: iso(answeredMin) });
  q("q_soon", 1);
  q("q_late", 40);
  hub.store.putQuestion({ ...hub.store.question("q_late")!, id: "q_exp", key: "k:q_exp", prompt: "Card q_exp?", status: "expired", answer: "pushed" });
  hub.store.putJournal({ id: "j1", at: iso(0), questionId: "q_soon", who: "you", text: 'Re "Card q_soon?": quick', synced: false });
  hub.store.putJournal({ id: "j2", at: iso(0), questionId: "q_late", who: "you", text: 'Re "Card q_late?": slow', synced: false });
  hub.store.putJournal({ id: "j3", at: iso(0), questionId: "q_exp", who: "you", text: 'Re "Card q_exp?": gone', synced: false });
  hub.store.db.close();
  const out = await digest(path);
  rmSync(path, { force: true });
  expect(out).toMatch(/quick → card closed: Done/);
  expect(out).toMatch(/gone → not acted on; card expired at \d\d:\d\d/);
  expect(out).toMatch(/slow → not acted on; card answered separately at \d\d:\d\d/);
});

test("usage digest: a note whose reply claimed an agent that never started reads as nothing happened, not parked", async () => {
  const path = `${tmpdir()}/whq-usage-stranded-${Date.now()}.db`;
  const hub = new Hub(new Store(path));
  const t0 = Date.now() - 30 * 60_000;
  const iso = (min: number) => new Date(t0 + min * 60_000).toISOString();
  const card = (id: string) =>
    hub.store.putQuestion({ id, kind: "confirm", key: `k:${id}`, priority: 1, prompt: `Card ${id}?`, options: [], status: "open", createdAt: iso(0), notBefore: iso(24 * 60) });
  card("q_strand");
  card("q_park");
  const put = (id: string, min: number, questionId: string, who: "you" | "hq", text: string) => hub.store.putJournal({ id, at: iso(min), questionId, who, text, synced: false });
  put("j1", 1, "q_strand", "you", 'Re "Card q_strand?": first try');
  put("j2", 2, "q_strand", "you", 'Re "Card q_strand?": check them all yourself');
  put("j3", 2.1, "q_strand", "hq", 'Note reply claimed a dispatch but none started (card has no single item): "Sending an agent"');
  put("j4", 1, "q_park", "you", 'Re "Card q_park?": just background');
  hub.store.db.close();
  const out = await digest(path);
  rmSync(path, { force: true });
  expect(out).toMatch(/check them all yourself → \*\*nothing happened\*\* \(reply claimed an agent; none started\)/);
  // The earlier note on the same card isn't blamed for the later claim, and an unrelated parked card stays parked.
  expect(out).toMatch(/first try → parked till morning/);
  expect(out).toMatch(/just background → parked till morning/);
});

test("usage digest: a stamped claim goes to its own note even when a later note came first; heuristic claims are hedged", async () => {
  const path = `${tmpdir()}/whq-usage-claimid-${Date.now()}.db`;
  const hub = new Hub(new Store(path));
  const t0 = Date.now() - 30 * 60_000;
  const iso = (min: number) => new Date(t0 + min * 60_000).toISOString();
  hub.store.putQuestion({ id: "q_race", kind: "confirm", key: "k:race", priority: 1, prompt: "Card race?", options: [], status: "open", createdAt: iso(0), notBefore: iso(24 * 60) });
  const it = hub.createItem({ title: "Chase the vendor", status: "inbox" });
  hub.store.putJournal({ id: "n1", at: iso(1), questionId: "q_race", who: "you", text: 'Re "Card race?": slow one', synced: false });
  hub.store.putJournal({ id: "n2", at: iso(1.2), questionId: "q_race", who: "you", text: 'Re "Card race?": quick one', synced: false });
  hub.store.putJournal({ id: "c1", at: iso(1.5), questionId: "q_race", noteId: "n1", who: "hq", text: 'Note reply claimed a dispatch but none started (card has no single item): "On it"', synced: false });
  hub.store.putJournal({ id: "n3", at: iso(2), itemId: it.id, questionId: "q_item", who: "you", text: `Note on ${it.title}: chase them`, synced: false });
  hub.store.putJournal({ id: "c2", at: iso(2.1), itemId: it.id, questionId: "q_item", noteId: "n3", who: "hq", text: 'Note reply claimed a dispatch but none started (heuristic, check it): "Chasing"', synced: false });
  hub.store.db.close();
  const out = await digest(path);
  rmSync(path, { force: true });
  expect(out).toMatch(/slow one → \*\*nothing happened\*\* \(reply claimed an agent/);
  expect(out).not.toMatch(/quick one → \*\*nothing happened/);
  expect(out).toMatch(/chase them → \*\*nothing happened\*\* \(no agent started; reply may have promised one\)/);
});

test("hub stamps the note's journal id on a dispatch claim that started nothing", async () => {
  const hub = new Hub(new Store(":memory:"));
  const q = hub.ask({ kind: "confirm", key: "k:stamp", priority: 1, prompt: "Which of these are done?", options: [] })!;
  (hub as any).dispatcher = { readNote: async () => ({ reply: "Sending an agent to check them.", dispatch: { action: "work" } }) };
  await hub.note(q.id, "check them all yourself");
  const isClaim = (e: { text: string }) => e.text.startsWith("Note reply claimed a dispatch but none started");
  for (let i = 0; i < 100 && !hub.store.journal().some(isClaim); i++) await new Promise((r) => setTimeout(r, 10));
  const all = hub.store.journal();
  const note = all.find((e) => e.who === "you" && e.questionId === q.id)!;
  const claim = all.find(isClaim)!;
  expect(claim.noteId).toBe(note.id);
});

test("usage digest: a kept card (Open draft) put back isn't a new ask with a huge wait", async () => {
  const path = `${tmpdir()}/whq-usage-keep-${Date.now()}.db`;
  const hub = new Hub(new Store(path));
  const t0 = new Date(Date.now() - 50 * 60_000).toISOString();
  const base = { kind: "confirm" as const, key: "k:draft", priority: 1, prompt: "Read the draft?", options: [], createdAt: t0 };
  hub.store.putQuestion({ ...base, id: "q_orig", status: "answered", answer: "Open draft", answeredAt: new Date(Date.now() - 49 * 60_000).toISOString() });
  // Stamped copy (new code) and an unstamped legacy copy sharing key + createdAt.
  hub.store.putQuestion({ ...base, id: "q_new", status: "answered", answer: "Done", answeredAt: new Date().toISOString(), reopenedFrom: "q_orig" });
  hub.store.putQuestion({ ...base, id: "q_old", status: "open" });
  hub.store.db.close();
  const out = await digest(path);
  rmSync(path, { force: true });
  expect(out).toMatch(/\| confirm \| 1 \| 1 \| 0 \| 0 \| 1 min \|/);
  expect(out).not.toContain("Read the draft?** (");
});

test("hub.reopen stamps reopenedFrom on the copy", async () => {
  const hub = new Hub(new Store(":memory:"));
  const q = hub.ask({ kind: "confirm", key: "k:keep", priority: 1, prompt: "Open it?", options: [{ id: "o", label: "Open draft", effect: { type: "open", url: "https://example.com", keep: true } }] })!;
  await hub.answer(q.id, "o");
  const copy = hub.store.questions().find((x) => x.id !== q.id && x.key === "k:keep");
  expect(copy?.reopenedFrom).toBe(q.id);
  expect(copy?.createdAt).toBe(q.createdAt);
});


test("usage digest: network-error retries reconcile to the jobs they ran on", async () => {
  const path = `${tmpdir()}/whq-usage-nudges-${Date.now()}.db`;
  const hub = new Hub(new Store(path));
  const at = new Date(Date.now() - 10 * 60_000).toISOString();
  const job = { id: "n1", kind: "action", name: "work", title: "t", surface: "cmux", status: "done", tail: [], createdAt: at, nudges: { transient: 1 } } as any;
  hub.store.putJob(job);
  hub.store.putJob({ ...job, id: "n2", status: "failed", error: "Connection error. (again after one retry)" });
  hub.store.putJob({ ...job, id: "n3", status: "running" });
  hub.store.putJob({ ...job, id: "n4", nudges: undefined });
  hub.store.putJob({ ...job, id: "n5", kind: "triage", name: "chat", surface: "headless", status: "failed", error: "Connection error." });
  hub.store.db.close();
  const out = await digest(path);
  rmSync(path, { force: true });
  expect(out).toContain("network-error retries: 4 on 4 job(s) \u00b7 then done 1 \u00b7 failed 2 \u00b7 still open 1");
  expect(out).not.toContain("network-error retries: 3 on 3 job(s) \u00b7 then done 1 \u00b7 failed 1 \u00b7 still open 1");
  expect(out).not.toContain("rate-limit retries");
});

test("usage digest: agent follow-ups on one item aren't repeats; the trail shows when each was answered", async () => {
  const path = `${tmpdir()}/whq-usage-agent-${Date.now()}.db`;
  const hub = new Hub(new Store(path));
  const kite = hub.createItem({ title: "Kitesurf shadow mode", status: "inbox" });
  for (const k of ["a", "b", "c"]) hub.ask({ kind: "open", itemId: kite.id, key: `agent:${k}`, priority: 1, prompt: `Agent question ${k}?`, options: [] });
  hub.ask({ kind: "open", itemId: kite.id, key: "after:job1", priority: 1, prompt: "Agent finished?", options: [] });
  // An agent report question on its own key carries the "Agent asks" badge instead of an agent: prefix (11-11).
  hub.ask({ kind: "open", itemId: kite.id, key: "ticket-1818-1866-ready", badge: "Agent asks", priority: 1, prompt: "Land them?", options: [] });
  hub.ask({ kind: "confirm", itemId: kite.id, key: "k:kite", priority: 1, prompt: kite.title, options: [] });
  // Stopped-run fold cards are Work HQ's own ask: they still count as repeats.
  const fold = hub.createItem({ title: "Flaky deploy", status: "inbox" });
  for (const k of ["j1", "j2"]) hub.ask({ kind: "open", itemId: fold.id, key: `after:fold:${k}`, priority: 1, prompt: `Stopped ${k}?`, options: [] });
  const mr = hub.createItem({ title: "Review !1691", status: "inbox" });
  const twoDaysAgo = new Date(Date.now() - 2 * 86400_000).toISOString();
  for (const k of ["a", "b"]) {
    const q = hub.ask({ kind: "confirm", itemId: mr.id, key: `k:mr${k}`, priority: 1, prompt: `${mr.title} ${k}?`, options: [] })!;
    if (k === "a") hub.store.putQuestion({ ...hub.store.question(q.id)!, createdAt: twoDaysAgo, status: "answered", answer: "Done", answeredAt: new Date().toISOString() });
  }
  hub.store.db.close();
  const p = Bun.spawn(["bun", "src/cli/usage.ts", "--db", path, "--since", new Date(Date.now() - 3 * 86400_000).toISOString(), "--until", new Date(Date.now() + 60_000).toISOString()], { stdout: "pipe", env: { ...process.env, WORK_HQ_CONFIG: "none" } });
  const out = await new Response(p.stdout).text();
  rmSync(path, { force: true });
  const repeats = out.split("## Asked more than once")[1]!.split("\n## ")[0]!;
  const [human = "", agent = ""] = repeats.split("### Agent follow-ups");
  expect(human).not.toContain("Kitesurf shadow mode");
  expect(agent).toContain("Kitesurf shadow mode** (5)");
  expect(human).toContain("Flaky deploy** (2×)");
  expect(agent).not.toContain("Flaky deploy");
  const pad = (n: number) => String(n).padStart(2, "0");
  const day = (iso: string) => { const d = new Date(iso); return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
  const row = human.split("\n").find((l) => l.includes("Review !1691"))!;
  expect(row).toContain("(2×)");
  expect(row).toContain(`${day(new Date().toISOString())} `);
  expect(row).not.toContain(`${day(twoDaysAgo)} `);
});

test("usage digest: a stopped-run fold card closed because its item was done or dropped isn't a repeat", async () => {
  const path = `${tmpdir()}/whq-usage-fold-done-${Date.now()}.db`;
  const hub = new Hub(new Store(path));
  // 11-05: one dispatch answer, then the agent reported the item done and that closed its fold card unanswered.
  for (const why of ["item done", "item dropped"]) {
    const it = hub.createItem({ title: `Fixed by agent (${why})`, status: "inbox" });
    const d = hub.ask({ kind: "dispatch", itemId: it.id, key: `k:${why}`, priority: 1, prompt: "Send an agent?", options: [] })!;
    hub.store.putQuestion({ ...hub.store.question(d.id)!, status: "answered", answer: "Do it — send an agent", answeredAt: new Date().toISOString() });
    hub.ask({ kind: "state", itemId: it.id, key: `after:fold:${why}`, priority: 1, prompt: "Agent stopped?", options: [] })!;
    // The real close path: setStatus expires every open card on the item "item <status>" (a note goes to the journal).
    hub.setStatus(it.id, why === "item done" ? "done" : "dropped", "landed", "agent");
  }
  // A fold card that expired any other way, or was answered, still counts.
  const kept = hub.createItem({ title: "Still asked twice", status: "inbox" });
  const d = hub.ask({ kind: "dispatch", itemId: kept.id, key: "k:kept", priority: 1, prompt: "Send an agent?", options: [] })!;
  hub.store.putQuestion({ ...hub.store.question(d.id)!, status: "answered", answer: "Do it — send an agent", answeredAt: new Date().toISOString() });
  const f = hub.ask({ kind: "state", itemId: kept.id, key: "after:fold:kept", priority: 1, prompt: "Agent stopped?", options: [] })!;
  hub.expireQuestion(f.id, "closed as stale");
  hub.store.db.close();
  const out = await digest(path);
  rmSync(path, { force: true });
  const repeats = out.split("## Asked more than once")[1]!.split("\n## ")[0]!.split("### Agent follow-ups")[0]!;
  expect(repeats).not.toContain("Fixed by agent");
  expect(repeats).toContain("Still asked twice** (2×)");
});

test("usage digest: schedule follow-ups and cards their partner's answer closed aren't repeats", async () => {
  const path = `${tmpdir()}/whq-usage-followups-${Date.now()}.db`;
  const hub = new Hub(new Store(path));
  const t0 = Date.now() - 50 * 60_000;
  const iso = (min: number, ms = 0) => new Date(t0 + min * 60_000 + ms).toISOString();
  let n = 0;
  const put = (itemId: string, q: Partial<Parameters<typeof hub.store.putQuestion>[0]>) =>
    hub.store.putQuestion({ id: `q${++n}`, itemId, priority: 1, prompt: "?", options: [], status: "answered", key: `k${n}`, createdAt: iso(0), kind: "confirm", ...q } as any);
  const later = { id: "later", label: "Mine, later", effect: { type: "status", status: "proposed" } } as any;
  const when = { id: "when", label: "Scheduled for…", effect: { type: "when" } } as any;

  // 11-12: "Mine, later", then the slot's due card came and went "rescheduled".
  const a = hub.createItem({ title: "Mine later then due", status: "inbox" });
  put(a.id, { kind: "confirm", key: `inbox:${a.id}`, options: [later], answer: "Mine, later", createdAt: iso(1), answeredAt: iso(2) });
  put(a.id, { kind: "when", key: `due:${a.id}:x`, status: "expired", answer: "rescheduled", createdAt: iso(10), answeredAt: iso(20) });
  // 11-18: "Scheduled for…" couldn't parse the words, so a when-retry card asked again.
  const b = hub.createItem({ title: "Scheduled then retry", status: "inbox" });
  put(b.id, { kind: "confirm", key: `inbox:${b.id}`, options: [when], answer: "Scheduled for… — next meeting with Celso", createdAt: iso(3), answeredAt: iso(4) });
  put(b.id, { kind: "when", key: `when-retry:${b.id}:1`, answer: "Today, no fixed time", createdAt: iso(4, 4000), answeredAt: iso(5) });
  // 11-12: an end-date card that the dispatch tap closed "agent sent" in the same tick.
  const c = hub.createItem({ title: "Kill card closed by dispatch", status: "inbox" });
  put(c.id, { kind: "state", key: `kill:${c.id}:x`, status: "expired", answer: "agent sent", createdAt: iso(1), answeredAt: iso(30, 161) });
  const doIt = { id: "go", label: "Do it — send an agent", effect: { type: "dispatch", action: "work" } } as any;
  put(c.id, { kind: "dispatch", key: `proposal:${c.id}`, options: [doIt], answer: "Do it — send an agent — land it today", createdAt: iso(29), answeredAt: iso(30) });
  // "Agent: deal with it now" (no matching option) and a typed note can send an agent too; item dropped closes in the tick.
  const an = hub.createItem({ title: "Agent now closed its wait card", status: "inbox" });
  put(an.id, { kind: "state", key: `wait:${an.id}`, options: [{ id: "keep", label: "Keep waiting", effect: { type: "status", status: "waiting" } } as any], answer: "Agent: deal with it now", createdAt: iso(1), answeredAt: iso(20) });
  put(an.id, { kind: "state", key: `kill:${an.id}:x`, status: "expired", answer: "agent sent", createdAt: iso(1), answeredAt: iso(20, 900) });
  const nt = hub.createItem({ title: "Note sent an agent", status: "inbox" });
  put(nt.id, { kind: "state", key: `state:${nt.id}`, answer: "Note: so do it", createdAt: iso(1), answeredAt: iso(20) });
  put(nt.id, { kind: "state", key: `kill:${nt.id}:x`, status: "expired", answer: "agent sent", createdAt: iso(1), answeredAt: iso(21) });
  const dr = hub.createItem({ title: "Dropped in the same tick", status: "inbox" });
  put(dr.id, { kind: "state", key: `state:${dr.id}`, answer: "Drop it", createdAt: iso(1), answeredAt: iso(20) });
  put(dr.id, { kind: "state", key: `kill:${dr.id}:x`, status: "expired", answer: "item dropped", createdAt: iso(1), answeredAt: iso(20, 30) });
  const d61 = hub.createItem({ title: "Done 61 seconds later", status: "inbox" });
  put(d61.id, { kind: "state", key: `state:${d61.id}`, answer: "Keep waiting", createdAt: iso(1), answeredAt: iso(20) });
  put(d61.id, { kind: "state", key: `kill:${d61.id}:x`, status: "expired", answer: "item done", createdAt: iso(1), answeredAt: iso(21, 1000) });
  // 11-18: a dispatch, then an agent's "Done" closed the item's end-date card "item done".
  const d = hub.createItem({ title: "Kill card closed by agent done", status: "inbox" });
  put(d.id, { kind: "dispatch", key: `proposal:${d.id}`, answer: "Do it — send an agent", createdAt: iso(1), answeredAt: iso(2) });
  put(d.id, { kind: "state", key: `kill:${d.id}:x`, status: "expired", answer: "item done", createdAt: iso(10), answeredAt: iso(31, 22) });
  put(d.id, { kind: "state", key: `after:job_x`, answer: "Done", createdAt: iso(31), answeredAt: iso(31) });

  // Still repeats: a when card after a non-schedule answer, and an "agent sent" closure with no answer beside it.
  const e = hub.createItem({ title: "Keep waiting then due", status: "inbox" });
  put(e.id, { kind: "state", key: `wait:${e.id}`, answer: "Keep waiting", createdAt: iso(1), answeredAt: iso(2) });
  put(e.id, { kind: "when", key: `due:${e.id}:x`, answer: "Already done", createdAt: iso(10), answeredAt: iso(11) });
  const f = hub.createItem({ title: "Agent sent from elsewhere", status: "inbox" });
  put(f.id, { kind: "dispatch", key: `proposal:${f.id}`, answer: "Do it — send an agent", createdAt: iso(1), answeredAt: iso(2) });
  put(f.id, { kind: "state", key: `kill:${f.id}:x`, status: "expired", answer: "agent sent", createdAt: iso(10), answeredAt: iso(40) });
  // A noop "later" (send-again card's "Not now") isn't a schedule answer; an answer after the close didn't cause it.
  const h = hub.createItem({ title: "Not now then due", status: "inbox" });
  put(h.id, { kind: "state", key: `restart:${h.id}`, options: [{ id: "later", label: "Not now", effect: { type: "noop" } } as any], answer: "Not now", createdAt: iso(1), answeredAt: iso(2) });
  put(h.id, { kind: "when", key: `due:${h.id}:x`, answer: "Already done", createdAt: iso(10), answeredAt: iso(11) });
  const k = hub.createItem({ title: "Answered just after the close", status: "inbox" });
  put(k.id, { kind: "state", key: `kill:${k.id}:x`, status: "expired", answer: "agent sent", createdAt: iso(1), answeredAt: iso(30) });
  put(k.id, { kind: "dispatch", key: `proposal:${k.id}`, answer: "Do it — send an agent", createdAt: iso(29), answeredAt: iso(30, 2000) });
  // A dispatch whose worktree took 20s still closed its kill card; a snooze or "Extend a week" schedules too.
  const m = hub.createItem({ title: "Slow dispatch close", status: "inbox" });
  put(m.id, { kind: "dispatch", key: `proposal:${m.id}`, answer: "Do it — send an agent", createdAt: iso(29), answeredAt: iso(30) });
  put(m.id, { kind: "state", key: `kill:${m.id}:x`, status: "expired", answer: "agent sent", createdAt: iso(1), answeredAt: iso(30, 20_000) });
  const w = hub.createItem({ title: "Extended then due", status: "inbox" });
  put(w.id, { kind: "state", key: `kill:${w.id}:x`, options: [{ id: "week", label: "Extend a week", effect: { type: "schedule", at: iso(9), label: "a week from now" } } as any], answer: "Extend a week", createdAt: iso(1), answeredAt: iso(2) });
  put(w.id, { kind: "when", key: `due:${w.id}:x`, answer: "Already done", createdAt: iso(10), answeredAt: iso(11) });
  // An agent's "Keep it open" (status→proposed, not id later) isn't "Mine, later".
  const ko = hub.createItem({ title: "Keep it open then due", status: "inbox" });
  put(ko.id, { kind: "open", key: `ko:${ko.id}`, options: [{ id: "o0", label: "Keep it open", effect: { type: "status", status: "proposed" } } as any], answer: "Keep it open", createdAt: iso(1), answeredAt: iso(2) });
  put(ko.id, { kind: "when", key: `due:${ko.id}:x`, answer: "Already done", createdAt: iso(10), answeredAt: iso(11) });
  // A close held 4 min by a note read still follows its tap; one 11 min later doesn't.
  const held = hub.createItem({ title: "Close held by a note read", status: "inbox" });
  put(held.id, { kind: "dispatch", key: `proposal:${held.id}`, answer: "Do it — send an agent", createdAt: iso(5), answeredAt: iso(6) });
  put(held.id, { kind: "state", key: `kill:${held.id}:x`, status: "expired", answer: "agent sent", createdAt: iso(1), answeredAt: iso(10) });
  const late = hub.createItem({ title: "Closed long after the tap", status: "inbox" });
  put(late.id, { kind: "dispatch", key: `proposal:${late.id}`, answer: "Do it — send an agent", createdAt: iso(5), answeredAt: iso(6) });
  put(late.id, { kind: "state", key: `kill:${late.id}:x`, status: "expired", answer: "agent sent", createdAt: iso(1), answeredAt: iso(17) });
  // An unrelated answer doesn't own a later close: a noop "Not now" then "agent sent" 4 min on; any answer then
  // "item done" 5 min on (item done closes in the same tick). A dispatch exactly 10 min before still does.
  const nn = hub.createItem({ title: "Not now then agent sent", status: "inbox" });
  put(nn.id, { kind: "state", key: `restart:${nn.id}`, options: [{ id: "later", label: "Not now", effect: { type: "noop" } } as any], answer: "Not now", createdAt: iso(5), answeredAt: iso(6) });
  put(nn.id, { kind: "state", key: `kill:${nn.id}:x`, status: "expired", answer: "agent sent", createdAt: iso(1), answeredAt: iso(10) });
  const id5 = hub.createItem({ title: "Done five minutes later", status: "inbox" });
  put(id5.id, { kind: "state", key: `wait:${id5.id}`, answer: "Keep waiting", createdAt: iso(5), answeredAt: iso(6) });
  put(id5.id, { kind: "state", key: `kill:${id5.id}:x`, status: "expired", answer: "item done", createdAt: iso(1), answeredAt: iso(11) });
  const edge = hub.createItem({ title: "Closed at the ten minute edge", status: "inbox" });
  put(edge.id, { kind: "dispatch", key: `proposal:${edge.id}`, options: [{ id: "go", label: "Go", effect: { type: "dispatch", action: "work" } } as any], answer: "Go", createdAt: iso(5), answeredAt: iso(6) });
  put(edge.id, { kind: "state", key: `kill:${edge.id}:x`, status: "expired", answer: "agent sent", createdAt: iso(1), answeredAt: iso(16) });
  // Overlapping labels: "Review — ship it" (dispatch) wins over "Review" (noop), whatever the order, with or without a
  // note. A non-dispatch option whose note mentions an agent, or an option-less note saying not to send one, doesn't.
  const rv = { id: "r", label: "Review", effect: { type: "noop" } } as any;
  const rs = { id: "s", label: "Review — ship it", effect: { type: "dispatch", action: "work" } } as any;
  for (const [name, opts, answer] of [["Overlap A", [rv, rs], "Review — ship it"], ["Overlap B", [rs, rv], "Review — ship it — today"]] as const) {
    const it = hub.createItem({ title: name, status: "inbox" });
    put(it.id, { kind: "open", key: `ov:${it.id}`, options: [...opts], answer, createdAt: iso(1), answeredAt: iso(20) });
    put(it.id, { kind: "state", key: `kill:${it.id}:x`, status: "expired", answer: "agent sent", createdAt: iso(1), answeredAt: iso(21) });
  }
  const kw = hub.createItem({ title: "Keep waiting mentions agent", status: "inbox" });
  put(kw.id, { kind: "state", key: `wait:${kw.id}`, options: [{ id: "keep", label: "Keep waiting", effect: { type: "status", status: "waiting" } } as any], answer: "Keep waiting — ask the agent", createdAt: iso(1), answeredAt: iso(20) });
  put(kw.id, { kind: "state", key: `kill:${kw.id}:x`, status: "expired", answer: "agent sent", createdAt: iso(1), answeredAt: iso(21) });
  const dn = hub.createItem({ title: "Not now dont send", status: "inbox" });
  put(dn.id, { kind: "state", key: `st:${dn.id}`, answer: "Not now — don't send an agent", createdAt: iso(1), answeredAt: iso(20) });
  put(dn.id, { kind: "state", key: `kill:${dn.id}:x`, status: "expired", answer: "agent sent", createdAt: iso(1), answeredAt: iso(21) });
  // "Mine, later" with a note still schedules.
  const mn = hub.createItem({ title: "Mine later with a note", status: "inbox" });
  put(mn.id, { kind: "confirm", key: `inbox:${mn.id}`, options: [later], answer: "Mine, later — Monday", createdAt: iso(1), answeredAt: iso(2) });
  put(mn.id, { kind: "when", key: `due:${mn.id}:x`, answer: "Already done", createdAt: iso(10), answeredAt: iso(11) });
  // A real repeat: the same state card answered twice.
  const g = hub.createItem({ title: "Asked twice for real", status: "inbox" });
  put(g.id, { kind: "state", key: `state:${g.id}`, answer: "Do it today — do it", createdAt: iso(1), answeredAt: iso(2) });
  put(g.id, { kind: "state", key: `state:${g.id}`, answer: "Do it today", createdAt: iso(40), answeredAt: iso(41) });
  hub.store.db.close();
  const out = await digest(path);
  rmSync(path, { force: true });
  const repeats = out.split("## Asked more than once")[1]!.split("\n## ")[0]!.split("### Agent follow-ups")[0]!;
  for (const t of ["Mine later then due", "Scheduled then retry", "Kill card closed by dispatch", "Kill card closed by agent done", "Slow dispatch close", "Extended then due", "Close held by a note read", "Closed at the ten minute edge", "Agent now closed its wait card", "Note sent an agent", "Dropped in the same tick", "Overlap A", "Overlap B", "Mine later with a note"]) expect(repeats).not.toContain(t);
  expect(repeats).toContain("Keep waiting mentions agent** (2×)");
  expect(repeats).toContain("Not now dont send** (2×)");
  expect(repeats).toContain("Done 61 seconds later** (2×)");
  expect(repeats).toContain("Not now then agent sent** (2×)");
  expect(repeats).toContain("Done five minutes later** (2×)");
  expect(repeats).toContain("Keep it open then due** (2×)");
  expect(repeats).toContain("Closed long after the tap** (2×)");
  expect(repeats).toContain("Not now then due** (2×)");
  expect(repeats).toContain("Answered just after the close** (2×)");
  expect(repeats).toContain("Keep waiting then due** (2×)");
  expect(repeats).toContain("Agent sent from elsewhere** (2×)");
  expect(repeats).toContain("Asked twice for real** (2×)");
});

test("usage digest: a long repeat trail keeps the newest 12 and counts the rest", async () => {
  const path = `${tmpdir()}/whq-usage-cap-${Date.now()}.db`;
  const hub = new Hub(new Store(path));
  const it = hub.createItem({ title: "Nag me daily", status: "inbox" });
  const t0 = Date.now() - 50 * 60_000;
  for (let i = 0; i < 14; i++) {
    const q = hub.ask({ kind: "confirm", itemId: it.id, key: `k:nag${i}`, priority: 1, prompt: `Nag ${i}?`, options: [] })!;
    hub.store.putQuestion({ ...hub.store.question(q.id)!, createdAt: new Date(t0 + i * 60_000).toISOString(), status: "answered", answer: `ans${i}`, answeredAt: new Date(t0 + i * 60_000 + 1000).toISOString() });
  }
  hub.store.db.close();
  const out = await digest(path);
  rmSync(path, { force: true });
  const row = out.split("\n").find((l) => l.includes("Nag me daily"))!;
  expect(row).toContain("(14×): +2 earlier · ");
  expect(row).not.toContain("ans1 ");
  expect(row).toContain("ans2 ");
  expect(row.trim().endsWith("ans13")).toBe(true);
});

test("usage digest: a script's `whq say --from` isn't typed into the command bar", async () => {
  const path = `${tmpdir()}/whq-usage-from-${Date.now()}.db`;
  const hub = new Hub(new Store(path));
  hub.journalSay("Read the Dodo model A/B for new model x", "dodo-model-watch");
  hub.journalSay("chase the load test owner");
  hub.journalSay("empty from counts as you", "");
  hub.journalSay("blank name", "  ");
  hub.journalSay("odd name", "🚀!!");
  hub.journalSay("spaced name", "nightly bench");
  expect(() => hub.journalSay("x", 123)).toThrow(/script name/);
  const lines = hub.store.journal();
  expect(lines.find((j) => j.text.includes("Dodo model A/B"))).toMatchObject({ who: "agent", text: "From dodo-model-watch: Read the Dodo model A/B for new model x" });
  expect(lines.find((j) => j.text === "empty from counts as you")?.who).toBe("you");
  expect(lines.find((j) => j.text.endsWith("blank name"))).toMatchObject({ who: "agent", text: "From script: blank name" });
  expect(lines.find((j) => j.text.endsWith("odd name"))).toMatchObject({ who: "agent", text: "From script: odd name" });
  expect(lines.find((j) => j.text.endsWith("spaced name"))?.text).toBe("From nightly-bench: spaced name");
  hub.store.db.close();
  const out = await digest(path);
  rmSync(path, { force: true });
  const [, typed = ""] = out.split("## Typed into the command bar");
  expect(typed).toContain("chase the load test owner");
  expect(typed).toContain("empty from counts as you");
  expect(typed).not.toContain("blank name");
  expect(typed).not.toContain("Dodo model A/B");
  expect(typed).not.toContain("odd name");
});

test("whq say --from sends the script's name; plain say sends none; --from with no name exits 2", async () => {
  const bodies: unknown[] = [];
  const server = Bun.serve({ port: 0, fetch: async (req) => (bodies.push(await req.json()), Response.json({})) });
  const run = async (...args: string[]) => {
    const proc = Bun.spawn([resolve(import.meta.dir, "../bin/whq"), "say", ...args], { env: { ...process.env, WORK_HQ_URL: `http://127.0.0.1:${server.port}` }, stdout: "pipe", stderr: "pipe" });
    return proc.exited;
  };
  try {
    expect(await run("--from", "dodo-model-watch", 'bench "x" done')).toBe(0);
    expect(await run("plain", "words")).toBe(0);
    expect(await run("--from")).toBe(2);
    expect(bodies).toEqual([{ text: 'bench "x" done', from: "dodo-model-watch" }, { text: "plain words", from: "" }]);
  } finally {
    server.stop(true);
  }
}, 30_000);

test("usage digest: button results journalled as 'you' before the fix aren't typed words", async () => {
  const path = `${tmpdir()}/whq-usage-buttons-${Date.now()}.db`;
  const hub = new Hub(new Store(path));
  const t0 = Date.now() - 20 * 60_000;
  const put = (ms: number, text: string) => hub.store.putJournal({ id: `j${ms}`, at: new Date(t0 + ms).toISOString(), who: "you", text, synced: false });
  put(0, "Sent again (work): Fix the flaky test");
  put(60_000, "Kept 3 stale proposals on Proposed: a; b; c");
  put(120_000, "Kept 2 on Proposed for now: d; e");
  put(180_000, "Stopped agent: Fix the flaky test");
  hub.store.db.close();
  let out = await digest(path);
  rmSync(path, { force: true });
  const [, typed = ""] = out.split("## Typed into the command bar");
  expect(typed.trim().split("\n")[0]).toBe("None.");
  // Words the owner typed that only start like one stay.
  const path2 = `${tmpdir()}/whq-usage-buttons2-${Date.now()}.db`;
  const h2 = new Hub(new Store(path2));
  h2.store.putJournal({ id: "jk", at: new Date(t0).toISOString(), who: "you", text: "Kept 2 of the emails for later", synced: false });
  h2.store.db.close();
  out = await digest(path2);
  rmSync(path2, { force: true });
  expect(out.split("## Typed into the command bar")[1]).toContain("Kept 2 of the emails for later");
});

test("usage digest: a question kept as context reads as unanswered, a statement doesn't", async () => {
  const path = `${tmpdir()}/whq-usage-question-${Date.now()}.db`;
  const hub = new Hub(new Store(path));
  const it = hub.createItem({ title: "Zinc: bot credentials", status: "inbox" });
  const t0 = Date.now() - 20 * 60_000;
  const put = (ms: number, text: string) => hub.store.putJournal({ id: `j${ms}`, at: new Date(t0 + ms).toISOString(), itemId: it.id, who: "you", text, synced: false });
  put(0, `Note on ${it.title}: I've got the Zinc bot credentials… What do i do with it next?`);
  put(60_000, `Note on ${it.title}: Bernardo owns this now`);
  put(120_000, `Note on ${it.title}: context: why did this stall?`);
  hub.store.db.close();
  const out = await digest(path);
  rmSync(path, { force: true });
  expect(out).toMatch(/What do i do with it next\? → \*\*unanswered question\*\*/);
  expect(out).toMatch(/Bernardo owns this now → kept as context/);
  expect(out).toMatch(/why did this stall\? → kept as context/);
});

test("usage digest: a question on a since-renamed item is still found through the item's notes", async () => {
  const path = `${tmpdir()}/whq-usage-renamed-${Date.now()}.db`;
  const hub = new Hub(new Store(path));
  const it = hub.createItem({ title: "Zinc: bot", status: "inbox" });
  await hub.itemNote(it.id, "context: why did this stall?");
  hub.updateItem(it.id, { notes: [...(hub.store.item(it.id)!.notes ?? []), { at: new Date().toISOString(), text: "What do i do with it next?" }] });
  hub.journal("Note on Zinc: bot: What do i do with it next?", { itemId: it.id, who: "you" });
  hub.updateItem(it.id, { title: "Zinc bot setup" });
  hub.store.db.close();
  const out = await digest(path);
  rmSync(path, { force: true });
  expect(out).toMatch(/What do i do with it next\? → \*\*unanswered question\*\*/);
  expect(out).toMatch(/why did this stall\? → kept as context/);
});

test("usage digest: suffix notes, a prefix rename and a done item don't fake an unanswered question", async () => {
  const path = `${tmpdir()}/whq-usage-edges-${Date.now()}.db`;
  const hub = new Hub(new Store(path));
  const a = hub.createItem({ title: "Zinc: bot", status: "inbox" });
  hub.updateItem(a.id, { notes: [{ at: new Date().toISOString(), text: "why did this stall?" }, { at: new Date().toISOString(), text: "context: why did this stall?" }] });
  hub.journal("Note on Zinc: bot: context: why did this stall?", { itemId: a.id, who: "you" });
  hub.updateItem(a.id, { title: "Zinc" }); // new title is a prefix of the old one
  const b = hub.createItem({ title: "Shipped thing", status: "done" });
  hub.journal(`Note on ${b.title}: who reviewed it?`, { itemId: b.id, who: "you" });
  hub.store.db.close();
  const out = await digest(path);
  rmSync(path, { force: true });
  expect(out).toMatch(/context: why did this stall\? → kept as context/);
  expect(out).toMatch(/who reviewed it\? → kept as context/);
  expect(out).not.toContain("unanswered question");
});

test("usage digest: check failures per day and class, and checks failing now", async () => {
  const path = `${tmpdir()}/whq-usage-checks-${Date.now()}.db`;
  const hub = new Hub(new Store(path));
  const { Checks } = await import("../src/server/checks.ts");
  const checks = new Checks(hub);
  for (let i = 0; i < 3; i++) await checks.run({ name: "fake-fail", command: "echo 'nope' >&2; exit 3" });
  await checks.run({ name: "fine", command: `echo '{"items":[]}'` });
  // Outside the window: not counted.
  hub.store.putSync({ ...hub.store.syncState("check:fine"), failures: { "2020-01-01": { "exit 1": { n: 9, last: "old" } } } });
  const ago = (days: number) => new Date(Date.now() - days * 86400_000).toISOString();
  hub.store.putSync({ name: "check:weekend", lastRunAt: ago(3), error: "exit 1, token=hunter2 rejected", failures: {} });
  // Ran after --until (a historical window): still listed, the section is current state.
  hub.store.putSync({ name: "check:later", lastRunAt: new Date(Date.now() + 120_000).toISOString(), error: "exit 1, later" });
  hub.store.putSync({ name: "check:stale", lastRunAt: ago(8), error: "exit 1, stale" });
  // Retired check: errored long ago and hasn't run since. Not "failing now".
  hub.store.putSync({ name: "check:retired", lastRunAt: "2020-01-01T08:00:00.000Z", error: "exit 1, gone" });
  hub.store.db.close();
  const out = await digest(path);
  rmSync(path, { force: true });
  expect(out).toContain("## Check failures (whole local days the window touches)");
  expect(out).toMatch(/\| \d{4}-\d{2}-\d{2} \| fake-fail \| exit 3 \| 3 \| exit 3, no JSON report: nope \|/);
  expect(out).not.toContain("| 9 |");
  expect(out).toMatch(/Failing now[^\n]*\n- \*\*fake-fail\*\*: last ok never; exit 3/);
  expect(out).not.toContain("**fine**");
  expect(out).not.toContain("**retired**");
  expect(out).toContain("**weekend**");
  expect(out).toContain("**later**");
  expect(out).not.toContain("hunter2");
  expect(out).not.toContain("**stale**");
});

test("usage digest: no check failures reads None counted", async () => {
  const path = `${tmpdir()}/whq-usage-nochecks-${Date.now()}.db`;
  const hub = new Hub(new Store(path));
  hub.store.db.close();
  const out = await digest(path);
  rmSync(path, { force: true });
  expect(out).toMatch(/## Check failures[^\n]*\nNone counted\./);
});
