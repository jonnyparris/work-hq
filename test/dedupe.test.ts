import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { gatewayAuthError, scannedFrom } from "../src/server/agents.ts";
import { Store } from "../src/server/db.ts";
import { sameWork } from "../src/server/dedupe.ts";
import { Hub, meetingMatches } from "../src/server/hub.ts";
import { Prompter } from "../src/server/prompter.ts";

let hub: Hub;
beforeEach(() => {
  hub = new Hub(new Store(":memory:"));
});

describe("sameWork", () => {
  // Pairs seen in real use, anonymised.
  const same: Array<[string, string]> = [
    ["Q3/Q4 planning with Dana and Lee", "Q4 planning with Dana and Lee"],
    ["Get access to flows.example.org (CI account) domains", "Get domain access on the CI account for flows.example.org"],
    ["Send Mo a wish list of product-support asks (Delta, Pre-render, others)", "Send Mo the product-support wish list"],
    ["Check that new reviewer notes follow the template (spot-check about 5)", "Spot-check ~5 new reviewer notes against the e14a7fa1 template"],
    ["Write up Acme product bets on the wiki (from recent meeting transcripts)", "Acme product bets → wiki"],
    // Memory rewords the date/time suffix; bare numbers must not split one item into two.
    ['Blog "Give your agents their own chat room": re-committed by you 10-27 09:58', 'Blog "Give your agents their own chat room": final kill 2026-11-11'],
    ["Apéro sign-up for the Acme team", "Apero sign-up for the Acme team 11-20"],
    ["PAY-1899 (fed entitlements): Action Needed on you, day 8", "PAY-1899 (fed entitlements): Action Needed on you since 10-28 (day 11), 10th file"],
    // Same MR named, one title also names the ticket: still the same work.
    ["Review !1234: Acme dashboard empty state fix", "PAY-1899 review !1234: Acme dashboard empty state fix"],
    // Full dates that overlap, or written with and without zero padding, are the same date.
    ["Review and publish BR Weekly Metrics for week 2026-10-19", "Review and publish BR Weekly Metrics for week 2026-10-19 (re-filed 2026-10-27)"],
    ["Review and publish BR Weekly Metrics for week 2026-1-5", "Review and publish BR Weekly Metrics for week 2026-01-05"],
    // A moved kill or due date is the same work; so is a full date on one side only.
    ['Blog "Give your agents their own chat room": final kill 2026-11-11', 'Blog "Give your agents their own chat room": final kill 2026-11-20'],
    ["Approvals check: review noise and keep or kill (kill date 2026-10-25)", "Approvals check: review noise and keep or kill (kill date 2026-11-08)"],
    ["Confirm a merge reached the target branch (carryover 09-24, due 2026-10-02)", "Confirm a merge reached the target branch (carryover 09-24, due 2026-10-09)"],
    ["Review and publish BR Weekly Metrics for week 2026-10-19", "Review and publish BR Weekly Metrics for this week"],
    ["Confirm a merge reached the target branch (carryover 09-24, due by 2026-10-02)", "Confirm a merge reached the target branch (carryover 09-24, by 2026-10-09)"],
    ['Blog "Give your agents their own chat room": kill on 2026-11-11', 'Blog "Give your agents their own chat room": kill on 2026-11-20'],
    ["Confirm a merge reached the target branch due date 2026-10-19", "Confirm a merge reached the target branch due date 2026-10-26"],
    ["Confirm a merge reached the target branch (deadline date: 2026-10-19)", "Confirm a merge reached the target branch (deadline date: 2026-10-26)"],
    // An arrow after a cue date isn't a range unless a full date follows it.
    ["Send the Acme launch deck, due 2026-10-19 → Mo", "Send the Acme launch deck, due 2026-10-26 → Mo"],
  ];
  const different: Array<[string, string]> = [
    ["Sam mentioned you on PAY-1741: answer, hand to the owner, or ignore", "Kai mentioned you on SEC-130437: answer, hand to the owner, or ignore"],
    ["Prep: Sofia / Alex 1-1", "Prep: Beatriz / Alex 1-1"],
    ["CDFZG 09-24 (notes-only, lower confidence)", "Apéro 09-18 items (notes-only, lower confidence)"],
    ["Escalate GTG engineering resourcing to Dane", "GTG escalations still route to you as Eng Owner"],
    // Shared date and time only: not the same meeting.
    ["Mon 11-09 09:30", "Robin (Acme): scheduled by you Mon 11-16 09:30"],
    // 3+ digit numbers (ids, amounts, years, rooms) still tell work apart; so do MR numbers (refs()).
    ["Check room 101 Acme", "Check room 102 Acme"],
    ["Pay invoice 1042 for Acme", "Pay invoice 2231 for Acme"],
    ["Renew Acme license 2025", "Renew Acme license 2026"],
    ["Pay invoice 1042 for Acme dashboard hosting", "Pay invoice 2231 for Acme dashboard hosting"],
    ["Port 8080 for Acme service restart", "Port 8081 for Acme service restart"],
    // Small numbers don't count as words, but on short titles they still tell work apart.
    ["Check room 4 Acme", "Check room 12 Acme"],
    ["Deploy Acme on port 80", "Deploy Acme on port 81"],
    ["Review !1234: Acme dashboard empty state", "Review !1235: Acme dashboard empty state"],
    // One ticket can have many MRs: different MR/PR numbers win over a shared ticket key.
    ["ETI-1110: draft MR cdnjs-bot-dashboard!18", "ETI-1110: draft MR cdnjs-bot!286"],
    ["ETI-1110 review #18 Acme billing export", "ETI-1110 review #286 Acme billing export"],
    ["PAY-1899: review !18 and #7 Acme dashboard empty state", "PAY-1899: review !19 and #7 Acme dashboard empty state"],
    // A shared `#NN` (step number) doesn't join different tickets.
    ["PAY-1899: Step #2 Acme billing export retry", "PAY-1900: Step #2 Acme billing export retry"],
    ["PAY-1899: Step #2 Acme billing export retry", "PAY-1899: Step #3 Acme billing export retry"],
    // Partial overlap or a superset still differs: the extra MR or ticket may be separate work.
    ["ETI-1110 review !286 Acme billing export", "ETI-1110 review !290 and !286 Acme billing export"],
    ["PAY-1899 / PAY-1900 Acme billing export retry", "PAY-1899 / PAY-1901 Acme billing export retry"],
    // Ticket keys still separate otherwise-identical titles.
    ["PAY-1899 (fed entitlements): Action Needed on you, day 8", "PAY-1900 (fed entitlements): Action Needed on you, day 8"],
    // Different full dates on both sides are different work (12-09: three BR Weekly Metrics weeks merged into one).
    ["Review and publish BR Weekly Metrics for week 2026-10-19", "Review and publish BR Weekly Metrics for week 2026-10-26"],
    ["Review and publish BR Weekly Metrics for week 2026-11-16", "Review and publish BR Weekly Metrics for week 2026-10-26"],
    // Ranges that share only an end are different weeks.
    ["Review and publish BR Weekly Metrics for 2026-10-19→2026-10-26", "Review and publish BR Weekly Metrics for 2026-10-26→2026-11-02"],
    // After a cue, a range counts in full: it names the period, not a movable deadline. So a moved kill range splits.
    ["Review and publish BR Weekly Metrics due 2026-10-19→2026-10-26", "Review and publish BR Weekly Metrics due 2026-10-26→2026-11-02"],
    ["Review and publish BR Weekly Metrics due 2026-10-12→2026-10-26", "Review and publish BR Weekly Metrics due 2026-10-19→2026-10-26"],
    ["Review and publish BR Weekly Metrics due 2026-10-12 - 2026-10-26", "Review and publish BR Weekly Metrics due 2026-10-19 to 2026-10-26"],
    ['Blog "Give your agents their own chat room": final kill 2026-11-11→2026-11-20', 'Blog "Give your agents their own chat room": final kill 2026-11-12→2026-11-20'],
  ];
  for (const [a, b] of same) test(`same: ${a}`, () => expect(sameWork(a, b)).toBe(true));
  for (const [a, b] of different) test(`different: ${a}`, () => expect(sameWork(a, b)).toBe(false));
});

describe("cross-source duplicates", () => {
  test("a retitled memory todo merges into the open item instead of becoming a second one", () => {
    const a = hub.createItem({ title: "Send Mo a wish list of product-support asks (Delta, Pre-render, others)", status: "doing", source: { type: "voice" } });
    const b = hub.createItem({ title: "Send Mo the product-support wish list", status: "proposed", source: { type: "memory", key: "memory:active-todos:send-mo" } });
    expect(b.id).toBe(a.id);
    expect(hub.store.items()).toHaveLength(1);
    // The next import finds it by the merged key, not as a new item.
    expect(hub.store.itemBySourceKey("memory:active-todos:send-mo")?.id).toBe(a.id);
  });

  test("something the owner dropped doesn't come back under a new wording", () => {
    const a = hub.createItem({ title: "Q3/Q4 planning with Dana and Lee", status: "proposed", source: { type: "memory", key: "memory:a" } });
    hub.setStatus(a.id, "dropped");
    const b = hub.createItem({ title: "Q4 planning with Dana and Lee", status: "proposed", source: { type: "memory", key: "memory:b" } });
    expect(b.id).toBe(a.id);
    expect(hub.store.item(a.id)!.status).toBe("dropped");
    expect(hub.store.journal().some((j) => j.text.startsWith("Not re-adding"))).toBe(true);
  });

  test("but saying it again brings it back", () => {
    const a = hub.createItem({ title: "Q3/Q4 planning with Dana and Lee", status: "proposed", source: { type: "memory", key: "memory:a" } });
    hub.setStatus(a.id, "dropped");
    const b = hub.createItem({ title: "Q4 planning with Dana and Lee", status: "inbox", source: { type: "voice" } });
    expect(b.id).not.toBe(a.id);
  });

  test("a weekly report for another week is a new item, not merged into the open one (12-09: three weeks merged into one)", () => {
    const open = hub.createItem({ title: "Review and publish BR Weekly Metrics for week 2026-10-26", status: "today", source: { type: "voice" } });
    const other = hub.createItem({ title: "Review and publish BR Weekly Metrics for week 2026-10-19", status: "proposed", source: { type: "agent", key: "agent:brwm-10-19" } });
    expect(other.id).not.toBe(open.id);
    expect(hub.store.itemBySourceKey("agent:brwm-10-19")?.id).toBe(other.id);
  });

  test("a week the owner closed doesn't swallow another week, but still blocks its own", () => {
    const closed = hub.createItem({ title: "Review and publish BR Weekly Metrics for week 2026-10-19", status: "proposed", source: { type: "memory", key: "memory:brwm-10-19" } });
    hub.setStatus(closed.id, "done");
    const open = hub.createItem({ title: "Review and publish BR Weekly Metrics for week 2026-10-26", status: "today", source: { type: "voice" } });
    const next = hub.createItem({ title: "Review and publish BR Weekly Metrics for week 2026-11-16", status: "proposed", source: { type: "memory", key: "memory:brwm-11-16" } });
    expect([closed.id, open.id]).not.toContain(next.id);
    expect(hub.store.journal().some((j) => j.text.startsWith("Not re-adding"))).toBe(false);
    // Same week again under another key: the closed one still wins, so the rule didn't just turn dedupe off.
    const again = hub.createItem({ title: "Review and publish BR Weekly Metrics for week 2026-10-19", status: "proposed", source: { type: "agent", key: "agent:brwm-10-19" } });
    expect(again.id).toBe(closed.id);
    expect(hub.store.journal().some((j) => j.text.startsWith("Not re-adding"))).toBe(true);
  });

  test("checks and manual adds are never merged", () => {
    const a = hub.createItem({ title: "Q4 planning with Dana and Lee", status: "proposed", source: { type: "memory", key: "memory:a" } });
    const b = hub.createItem({ title: "Q4 planning with Dana and Lee", status: "today", source: { type: "manual" } });
    expect(b.id).not.toBe(a.id);
  });

  test("dedupeExisting drops the unconfirmed copy and closes its questions", () => {
    const keep = hub.createItem({ title: "Reply to Sofia's Credential Vaults ping with RM-31582", status: "proposed", source: { type: "agent", key: "agent:x" } });
    // Simulate a copy created before this check existed.
    const now = new Date(Date.now() + 1000).toISOString();
    hub.store.putItem({ ...keep, id: "it_dup", source: { type: "memory", key: "memory:y" }, createdAt: now, updatedAt: now });
    hub.ask({ kind: "state", itemId: "it_dup", key: "state:it_dup", priority: 1, prompt: "x", options: [] });
    expect(hub.dedupeExisting()).toBe(1);
    expect(hub.store.item("it_dup")!.status).toBe("dropped");
    expect(hub.store.item(keep.id)!.status).toBe("proposed");
    expect(hub.store.openQuestionByKey("state:it_dup")).toBeUndefined();
    expect(hub.store.itemBySourceKey("memory:y")?.id).toBe(keep.id);
  });
});

describe("meeting cards vs transcript scans", () => {
  // Mid-afternoon, always: "an hour ago" just after midnight is yesterday, and these tests read today's
  // calendar (bun test runs in UTC, so they failed 00:00–01:00 UTC, 10-23).
  beforeEach(() => { const d = new Date(); d.setHours(16, 0, 0, 0); setSystemTime(d); });
  afterEach(() => setSystemTime());
  const today = (h: number, m = 0) => { const d = new Date(); d.setHours(h, m, 0, 0); return d; };

  test("matching: same title near the start, or read after it began", () => {
    const ev = { title: "Robin / Alex 1-1", start: today(14).toISOString() };
    expect(meetingMatches({ title: "Robin / Alex 1-1", start: today(14, 3).toISOString(), at: today(15).toISOString() }, ev)).toBe(true);
    expect(meetingMatches({ title: "Robin / Alex 1-1", start: today(9).toISOString(), at: today(15).toISOString() }, ev)).toBe(false);
    expect(meetingMatches({ title: "Robin / Alex 1-1", at: today(15).toISOString() }, ev)).toBe(true);
    expect(meetingMatches({ title: "Delta Weekly", at: today(15).toISOString() }, ev)).toBe(false);
  });

  // The end-of-day card (prompter askUnrecorded) is asked from 90 min before the end of the day: pin a weekday evening.
  const eve = (h: number, m = 0) => new Date(2026, 8, 23, h, m); // Wed
  const card = () => hub.store.questions("open").find((q) => q.key === "reviews:eod:2026-09-23");

  test("a scan closes the unrecorded-meetings card and keeps the meeting off it", () => {
    const start = eve(17), end = eve(17, 30);
    hub.setEvents([{ id: "e1", title: "Delta Weekly", start: start.toISOString(), end: end.toISOString(), attendees: ["a@x", "b@x", "c@x"], response: "accepted" }]);
    const p = new Prompter(hub);
    p.tick(eve(17, 40));
    const q = card();
    expect(q?.context).toBe("- Delta Weekly");
    expect(hub.markScanned([{ title: "Delta Weekly", start: start.toISOString() }], eve(17, 45))).toBe(1);
    expect(hub.store.question(q!.id)!.status).toBe("expired");
    p.tick(eve(17, 50));
    expect(hub.store.questions("open").filter((q) => q.kind === "review")).toHaveLength(0);
    // A later meeting with no notes asks again: the scan closed the card, nobody answered it.
    hub.setEvents([
      { id: "e1", title: "Delta Weekly", start: start.toISOString(), end: end.toISOString(), attendees: ["a@x", "b@x", "c@x"], response: "accepted" },
      { id: "e2", title: "Echo sync", start: eve(18).toISOString(), end: eve(18, 20).toISOString(), attendees: ["a@x", "b@x"], response: "accepted" },
    ]);
    p.tick(eve(18, 30));
    expect(card()?.context).toBe("- Echo sync");
  });

  test("a meeting joins the card after the notes hold, only when the transcript sweep runs", async () => {
    const { REVIEW_HOLD_MIN } = await import("../src/shared/meetings.ts");
    const { config } = await import("../src/server/config.ts");
    const prev = { ...config.sweeps, disabled: [...config.sweeps.disabled] };
    try {
      hub.setEvents([{ id: "e2", title: "Echo Weekly", start: eve(17).toISOString(), end: eve(17, 30).toISOString(), attendees: ["a@x", "b@x", "c@x"], response: "accepted" }]);
      config.sweeps.enabled = true;
      config.sweeps.disabled = [];
      new Prompter(hub).tick(eve(17, 29 + REVIEW_HOLD_MIN));
      expect(card()).toBeUndefined();
      // A scan inside the hold finds its notes: it never goes on the card.
      hub.markScanned([{ title: "Echo Weekly", start: eve(17).toISOString() }], eve(18, 15));
      new Prompter(hub).tick(eve(17, 31 + REVIEW_HOLD_MIN));
      expect(card()).toBeUndefined();
      // No transcript sweep: nothing to wait for, so no hold.
      hub.setEvents([{ id: "e3", title: "Foxtrot sync", start: eve(18).toISOString(), end: eve(18, 30).toISOString(), attendees: ["a@x", "b@x", "c@x"], response: "accepted" }]);
      config.sweeps.disabled = ["transcripts"];
      new Prompter(hub).tick(eve(18, 31));
      expect(card()?.context).toBe("- Foxtrot sync");
    } finally {
      Object.assign(config.sweeps, prev);
    }
  });

  test("a meeting answered on its row, or by its own pre-upgrade card, stays off the card", () => {
    const evs = ["Row talk", "Old card", "Plain"].map((title, i) => ({ id: `r${i}`, title, start: eve(9 + i).toISOString(), end: eve(9 + i, 30).toISOString(), attendees: ["a@x", "b@x"], response: "accepted" as const }));
    hub.setEvents(evs);
    hub.markReviewed("r0", eve(10));
    hub.store.putQuestion({ id: "q-old", kind: "review", eventId: "r1", key: "review:r1", prompt: "Old card just ended.", options: [], priority: 70, status: "answered", answer: "Nothing new", answeredAt: eve(11).toISOString(), createdAt: eve(10, 40).toISOString() });
    const p = new Prompter(hub);
    p.tick(eve(17, 40));
    expect(card()?.context).toBe("- Plain");
    // Words sent from the row after it joined the card (a draft outlives the row's hour): it comes off, the card closes.
    const q = card()!;
    expect(hub.markReviewed("r2", eve(17, 45))).toBe(1);
    expect(hub.store.question(q.id)).toMatchObject({ status: "expired", answer: "answered on its row" });
    p.tick(eve(17, 50));
    expect(card()).toBeUndefined();
    p.tick(new Date(2026, 8, 24, 7)); // and it isn't handed to the morning card
    expect(hub.store.questions("open").filter((q) => q.kind === "review")).toHaveLength(0);
  });

  test("words from a row take only that meeting off a card", () => {
    hub.setEvents(["Alpha sync", "Bravo sync"].map((title, i) => ({ id: `w${i}`, title, start: eve(15 + i).toISOString(), end: eve(15 + i, 30).toISOString(), attendees: ["a@x", "b@x"], response: "accepted" as const })));
    const p = new Prompter(hub);
    p.tick(eve(17, 40));
    const q = card()!;
    expect(hub.markReviewed("w0", eve(17, 45))).toBe(0);
    expect(hub.store.question(q.id)).toMatchObject({ status: "open", context: "- Bravo sync" });
    p.tick(eve(17, 50));
    expect(card()?.context).toBe("- Bravo sync");
  });

  test("row answers match the event, not a lookalike: same-title neighbours, twins, start-less rows, a vanished event", () => {
    const e = (id: string, title: string, h: number, m = 0) => ({ id, title, start: eve(h, m).toISOString(), end: eve(h, m + 20).toISOString(), attendees: ["a@x", "b@x"], response: "accepted" as const });
    // Back-to-back same title, a longer title that contains it, and a twin instance of the first (re-created series).
    hub.setEvents([e("s1", "Sync", 14), e("s2", "Sync", 14, 30), e("s3", "Sync planning", 15), e("s1b", "Sync", 14)]);
    // A morning card from yesterday with a start-less row of the same title.
    hub.store.setKv("reviews:2026-09-23", JSON.stringify([{ title: "Sync", day: "2026-09-22" }, { title: "Other", day: "2026-09-22" }]));
    hub.store.putQuestion({ id: "morning", kind: "review", key: "reviews:2026-09-23", prompt: "Yesterday's meetings (2)", context: "- Sync\n- Other", options: [], priority: 70, status: "open", createdAt: eve(7).toISOString() });
    const p = new Prompter(hub);
    p.tick(eve(17, 40));
    expect(card()?.context).toBe("- Sync\n- Sync\n- Sync planning"); // s1 and s1b are one meeting
    hub.markReviewed("s1", eve(17, 45));
    expect(card()?.context).toBe("- Sync\n- Sync planning");
    expect(JSON.parse(hub.store.kv("reviews:2026-09-23")!).map((m: any) => m.title)).toEqual(["Sync", "Other"]);
    p.tick(eve(17, 50)); // the twin isn't re-added
    expect(card()?.context).toBe("- Sync\n- Sync planning");
    // Answering a twin takes the row stored under the other id off too.
    const twin = new Hub(new Store(":memory:"));
    twin.setEvents([e("t1", "Sync", 14), e("t1b", "Sync", 14)]);
    const tp = new Prompter(twin);
    tp.tick(eve(17, 40));
    expect(JSON.parse(twin.store.kv("unrecordedMeetings")!).meetings.map((m: any) => m.eventId)).toEqual(["t1"]);
    expect(twin.store.questions("open").filter((q) => q.kind === "review").map((q) => q.context)).toEqual(["- Sync"]);
    twin.markReviewed("t1b", eve(17, 45));
    expect(twin.store.questions("open").filter((q) => q.kind === "review")).toHaveLength(0);
    tp.tick(eve(17, 50));
    expect(twin.store.questions("open").filter((q) => q.kind === "review")).toHaveLength(0);
    expect(JSON.parse(twin.store.kv("unrecordedMeetings")!).meetings).toEqual([]);
    // The event left the calendar before the words were sent: its row still comes off, by id.
    hub.store.replaceEvents("2026-09-23", "2026-09-23", [e("s3", "Sync planning", 15)]);
    hub.markReviewed("s2", eve(17, 55));
    expect(card()?.context).toBe("- Sync planning");
    p.tick(new Date(2026, 8, 24, 7));
    // Yesterday's morning card, still open, folds in with it (it_mwxeltvtw9l30): one card, not one per day.
    expect(hub.store.questions("open").filter((q) => q.kind === "review").map((q) => [q.key, q.context])).toEqual([
      ["reviews:2026-09-24", "- 09-22 · Sync\n- 09-22 · Other\n- 09-23 · Sync planning"],
    ]);
    expect(hub.store.question("morning")).toMatchObject({ status: "expired", answer: "folded into today's card" });
  });

  test("items' meeting labels count as scanned", () => {
    const past = new Date(Date.now() - 30 * 60_000);
    const hhmm = past.toTimeString().slice(0, 5);
    const it = hub.createItem({ title: "x", source: { type: "transcript", label: `Delta Weekly ${hhmm}` } });
    expect(scannedFrom({}, [it]).map((m) => m.title)).toEqual(["Delta Weekly"]);
  });
});

describe("gateway auth", () => {
  test("recognises pi's provider key failure and the Access app", () => {
    const err = `API key auth failed for provider corp-llm: Failed to resolve API key for provider "corp-llm" from shell command: if [ -n "\${CORP_LLM_TOKEN:-}" ]; then printf %s "$CORP_LLM_TOKEN"; else exec 'cloudflared' access token -app='https://llm.example.com'; fi`;
    expect(gatewayAuthError(err)).toEqual({ provider: "corp-llm", app: "https://llm.example.com" });
    expect(gatewayAuthError("Request timed out.")).toBeUndefined();
  });
});

test("a run we killed on timeout says so, not pi's last stderr line", async () => {
  const { runError } = await import("../src/server/agents.ts");
  const stderr = "Warning: Extension package builtin:mcp is slow\n";
  expect(runError({ code: 143, timedOut: true, timeoutMin: 12, stderr })).toBe("timed out after 12 min");
  expect(runError({ code: 143, timedOut: true, timeoutMin: 12, lastError: "Request timed out.", stderr })).toBe("timed out after 12 min");
  expect(runError({ code: 1, timedOut: false, timeoutMin: 12, stderr })).toBe("pi exited 1: Warning: Extension package builtin:mcp is slow");
  expect(runError({ code: 1, timedOut: false, timeoutMin: 12, lastError: "Request timed out.", stderr })).toBe("Request timed out.");
  expect(runError({ code: null, signal: "SIGKILL", timedOut: false, timeoutMin: 12, stderr: "" })).toStartWith("pi killed by SIGKILL");
  expect(runError({ code: null, signal: "SIGTERM", timedOut: false, timeoutMin: 12, stderr: "" })).toBe("pi killed by SIGTERM");
});
