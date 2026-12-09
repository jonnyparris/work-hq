// it_mwc4qa79kigb9: no "today's three" card on a day off. The calendar sweep reports out-of-office blocks as
// `away`; the plan card waits while one covers now. Shapes are from the live calendar: a multi-day OOO is a
// dateTime block (00:00 → 00:00 days later), and a recurring "creche pickup" OOO is 45 min in the afternoon.
import { beforeEach, describe, expect, test } from "bun:test";
import { Store } from "../src/server/db.ts";
import { awayMs, Hub, isHolidayBlock } from "../src/server/hub.ts";
import { config } from "../src/server/config.ts";
import { cardDue, DUE_HOLD_KEY, OOO_EXPIRY, Prompter } from "../src/server/prompter.ts";
import { calendarSweepPrompt } from "../src/server/prompts.ts";

let hub: Hub;
let p: Prompter;
beforeEach(() => {
  hub = new Hub(new Store(":memory:"));
  p = new Prompter(hub);
});

// Wednesday 2026-09-23, local time.
const at = (h: number, m = 0, day = 23) => new Date(2026, 8, day, h, m);
const plans = () => hub.store.questions("open").filter((q) => q.kind === "plan");
const sweep = (away: unknown) => hub.ingestReport({ summary: "1 event", events: [], away } as any, "calendar");

describe("morning plan on out-of-office days", () => {
  test("a normal day still gets the plan card", () => {
    sweep([]);
    p.tick(at(10));
    expect(plans()).toHaveLength(1);
  });

  test("a multi-day OOO block that began earlier: no plan card all morning", () => {
    sweep([{ title: "Out of office", start: at(0, 0, 21).toISOString(), end: at(0, 0, 26).toISOString() }]);
    p.tick(at(9));
    p.tick(at(11, 55));
    expect(plans()).toHaveLength(0);
  });

  test("an all-day date-only block (end exclusive) is read in local time", () => {
    sweep([{ title: "PTO", start: "2026-09-23", end: "2026-09-24" }]);
    p.tick(at(10));
    expect(plans()).toHaveLength(0);
    // The next day is a workday again.
    p.tick(at(10, 0, 24));
    expect(plans()).toHaveLength(1);
  });

  test("a short afternoon OOO doesn't suppress the morning card", () => {
    sweep([{ title: "Out of office - creche pickup", start: at(16, 30).toISOString(), end: at(17, 15).toISOString() }]);
    p.tick(at(10));
    expect(plans()).toHaveLength(1);
  });

  test("a morning off: asked once you're back, before noon", () => {
    sweep([{ title: "Out of office", start: at(0).toISOString(), end: at(10, 30).toISOString() }]);
    p.tick(at(10));
    expect(plans()).toHaveLength(0);
    p.tick(at(10, 30));
    expect(plans()).toHaveLength(1);
  });

  // Back-off (cardDue): a card the OOO block expired isn't an ignored day. Ignored on the 21st, OOO-expired on the
  // 22nd: the 23rd still gets its card (counted as ignored, the 22nd would make two in a row and skip it).
  test("a plan card expired by an OOO block doesn't count towards the back-off", () => {
    sweep([]);
    p.tick(at(10, 0, 21));
    p.tick(at(14, 0, 21)); // ignored: "day moved on"
    p.tick(at(9, 0, 22));
    expect(plans()).toHaveLength(1);
    sweep([{ title: "Out of office", start: at(10, 0, 22).toISOString(), end: at(17, 0, 22).toISOString() }]);
    p.tick(at(10, 30, 22));
    expect(hub.store.questions().find((q) => q.key === "plan:2026-09-22")!.answer).toBe("out of office: Out of office");
    sweep([]);
    p.tick(at(10, 0, 23));
    expect(plans().map((q) => q.key)).toEqual(["plan:2026-09-23"]);
  });

  test("a sweep without `away`, or with only junk, keeps the last list; one with [] clears it", () => {
    sweep([{ title: "Out of office", start: at(0).toISOString(), end: at(0, 0, 24).toISOString() }]);
    hub.ingestReport({ summary: "other report", events: [] }, "calendar");
    expect(hub.awayAt(at(10))).toBeTruthy();
    sweep([{ title: "bad", start: "soon", end: "later" }, { title: "backwards", start: at(12).toISOString(), end: at(9).toISOString() }]);
    expect(hub.awayAt(at(10))).toBeTruthy();
    sweep([]);
    expect(hub.away()).toHaveLength(0);
    p.tick(at(10));
    expect(plans()).toHaveLength(1);
  });

  test("only the calendar sweep sets away blocks", () => {
    hub.ingestReport({ summary: "x", away: [{ title: "OOO", start: at(0).toISOString(), end: at(0, 0, 24).toISOString() }] } as any, "agent");
    expect(hub.away()).toHaveLength(0);
  });

  test("a plan card asked before the sweep reported the day off is expired", () => {
    p.tick(at(9));
    expect(plans()).toHaveLength(1);
    sweep([{ title: "Out of office", start: at(0).toISOString(), end: at(0, 0, 24).toISOString() }]);
    p.tick(at(9, 5));
    expect(plans()).toHaveLength(0);
  });

  test("a morning off that the sweep reports after the card was asked: the card stays for when you're back", () => {
    p.tick(at(9));
    sweep([{ title: "Out of office", start: at(0).toISOString(), end: at(10).toISOString() }]);
    p.tick(at(9, 5));
    expect(plans()[0]!.notBefore).toBe(at(10).toISOString());
    p.tick(at(10, 30));
    expect(plans()).toHaveLength(1);
  });

  test("a snooze that ends inside the block, or back-to-back blocks: the hold moves to the block's end", async () => {
    p.tick(at(8, 0));
    const card = plans()[0]!;
    hub.park(card, at(9, 30).toISOString());
    sweep([
      { title: "Out of office", start: at(8).toISOString(), end: at(10).toISOString() },
      { title: "Out of office", start: at(10).toISOString(), end: at(11).toISOString() },
    ]);
    p.tick(at(9, 31));
    expect(hub.store.question(card.id)!.notBefore).toBe(at(10).toISOString());
    p.tick(at(10, 1));
    expect(hub.store.question(card.id)!.notBefore).toBe(at(11).toISOString());
  });

  test("a hold that already runs past the block's end is left alone", () => {
    p.tick(at(8, 0));
    const card = plans()[0]!;
    hub.park(card, at(11).toISOString());
    sweep([{ title: "Out of office", start: at(8).toISOString(), end: at(10).toISOString() }]);
    p.tick(at(9));
    expect(hub.store.question(card.id)!.notBefore).toBe(at(11).toISOString());
  });

  test("overlapping blocks: the day off wins whichever comes first", () => {
    const short = { title: "Out of office - school run", start: at(8).toISOString(), end: at(9, 30).toISOString() };
    const day = { title: "PTO", start: "2026-09-23", end: "2026-09-24" };
    for (const list of [[short, day], [day, short]]) {
      const h = new Hub(new Store(":memory:"));
      const pr = new Prompter(h);
      pr.tick(at(8, 30));
      h.ingestReport({ summary: "x", events: [], away: list } as any, "calendar");
      pr.tick(at(8, 35));
      expect(h.store.questions("open").filter((q) => q.kind === "plan")).toHaveLength(0);
    }
  });

  test("an afternoon block leaves the morning's open card alone", () => {
    p.tick(at(9));
    sweep([{ title: "Out of office - creche pickup", start: at(12, 30).toISOString(), end: at(13).toISOString() }]);
    p.tick(at(12, 35));
    expect(plans()).toHaveLength(1);
  });

  test("awayMs: date-only is local midnight; rolled-over dates are not dates", () => {
    expect(awayMs("2026-09-23")).toBe(new Date(2026, 8, 23).getTime());
    expect(awayMs("2026-02-31")).toBeNaN();
    expect(awayMs("2026-09-23T10:00:00+01:00")).toBe(Date.parse("2026-09-23T09:00:00Z"));
  });

  test("the calendar sweep asks for away blocks, not to skip them", () => {
    const prompt = calendarSweepPrompt("job_x", "2026-09-23", "2026-09-30").replace(/\s+/g, " ");
    expect(prompt).toContain('"away"');
    expect(prompt).toContain("outOfOffice");
    expect(prompt).toContain("began before 2026-09-23");
    expect(prompt).toContain("on every day in the range");
    expect(prompt).not.toContain("Skip all-day OOO");
  });
});

// it_mwcrrhj3ipnt6: the same rule for the prep and wrap-up cards. 11-11's all-day OOO still got `wrap:` at 17:30.
describe("prep and wrap-up on out-of-office days", () => {
  const dayEnd = config.sweeps.workHours[1];
  // An hour before the end of the day: inside the wrap-up window.
  const wrapAt = (m = 0) => new Date(new Date(2026, 8, 23).getTime() + ((dayEnd - 1) * 60 + m) * 60_000);
  const wraps = () => hub.store.questions("open").filter((q) => q.kind === "wrap");
  const preps = () => hub.store.questions("open").filter((q) => q.kind === "prep");
  const oneOnOne = () =>
    hub.setEvents([{ id: "k", title: "1-1 Kevin", start: at(15).toISOString(), end: at(15, 30).toISOString(), attendees: ["Kevin"], oneOnOne: true }]);
  const dayOff = { title: "Out of office", start: at(0).toISOString(), end: at(0, 0, 24).toISOString() };

  test("a day off: no wrap-up card", () => {
    sweep([dayOff]);
    p.tick(wrapAt());
    p.tick(wrapAt(60));
    expect(wraps()).toHaveLength(0);
  });

  test("a short block in the wrap-up window delays it; one earlier in the afternoon changes nothing", () => {
    sweep([{ title: "Out of office - creche pickup", start: wrapAt(-10).toISOString(), end: wrapAt(20).toISOString() }]);
    p.tick(wrapAt());
    expect(wraps()).toHaveLength(0);
    p.tick(wrapAt(20));
    expect(wraps()).toHaveLength(1);
    const h = new Hub(new Store(":memory:"));
    const pr = new Prompter(h);
    h.ingestReport({ summary: "x", events: [], away: [{ title: "Out of office - creche pickup", start: at(13).toISOString(), end: at(13, 45).toISOString() }] } as any, "calendar");
    pr.tick(wrapAt());
    expect(h.store.questions("open").filter((q) => q.kind === "wrap")).toHaveLength(1);
  });

  test("a wrap-up card asked before the sweep reported the day off is expired, and that day isn't 'ignored'", () => {
    p.tick(wrapAt());
    expect(wraps()).toHaveLength(1);
    sweep([dayOff]);
    p.tick(wrapAt(5));
    expect(wraps()).toHaveLength(0);
    const off = hub.store.closedByPrefix("wrap:", 10)[0]!;
    expect(off.answer).toStartWith(OOO_EXPIRY);
    // One really-ignored day plus the day off: still asked. Two ignored days back off.
    const ignored = { ...off, key: "wrap:2026-09-22", status: "expired" as const, answer: "day moved on" };
    expect(cardDue("wrap:", [ignored, off], "2026-09-24")).toBe(true);
    expect(cardDue("wrap:", [ignored, { ...off, answer: "day moved on" }], "2026-09-24")).toBe(false);
    // A bare snooze earlier that day, then the follow-up expired for the block: still not an ignored day.
    const snooze = { ...off, status: "answered" as const, answer: "Ask me in an hour" };
    expect(cardDue("wrap:", [ignored, snooze, off], "2026-09-24")).toBe(true);
    // A real answer that day keeps it as an answered day: an ignored day before it is still forgiven.
    const real = { ...off, status: "answered" as const, answer: "That's the truth — save it" };
    const older = [{ ...ignored, key: "wrap:2026-09-20" }, { ...ignored, key: "wrap:2026-09-21" }, ignored];
    expect(cardDue("wrap:", [...older, real, off], "2026-09-24")).toBe(true);
    // Without it, 09-23 drops out: three ignored days, 4-day back-off from 09-22.
    expect(cardDue("wrap:", [...older, off], "2026-09-24")).toBe(false);
  });

  test("an open wrap-up card during a short block is held until it ends", () => {
    p.tick(wrapAt());
    sweep([{ title: "Out of office - school run", start: wrapAt(5).toISOString(), end: wrapAt(50).toISOString() }]);
    p.tick(wrapAt(10));
    expect(wraps()[0]!.notBefore).toBe(wrapAt(50).toISOString());
    p.tick(wrapAt(51));
    expect(wraps()).toHaveLength(1);
  });

  test("a day off: no prep card", () => {
    oneOnOne();
    sweep([dayOff]);
    p.tick(at(9));
    p.tick(at(11));
    expect(preps()).toHaveLength(0);
  });

  test("a morning off: prep asked once you're back", () => {
    oneOnOne();
    sweep([{ title: "Out of office", start: at(0).toISOString(), end: at(10).toISOString() }]);
    p.tick(at(9));
    expect(preps()).toHaveLength(0);
    p.tick(at(10));
    expect(preps()).toHaveLength(1);
  });

  test("a prep card asked before the sweep reported the day off is expired", () => {
    oneOnOne();
    p.tick(at(9));
    expect(preps()).toHaveLength(1);
    sweep([dayOff]);
    p.tick(at(9, 5));
    expect(preps()).toHaveLength(0);
  });

  test("a block over lunch holds an open prep card for the afternoon 1-1, it doesn't kill it", () => {
    oneOnOne();
    p.tick(at(9));
    sweep([{ title: "Out of office", start: at(11, 30).toISOString(), end: at(13).toISOString() }]);
    p.tick(at(11, 35));
    expect(preps()[0]!.notBefore).toBe(at(13).toISOString());
    p.tick(at(13, 5));
    expect(preps()).toHaveLength(1);
    expect(preps()[0]!.picks!.map((x) => x.id)).toEqual(["k"]);
  });

  test("a short afternoon block holds the open prep card until it ends", () => {
    oneOnOne();
    p.tick(at(9));
    sweep([{ title: "Out of office - creche pickup", start: at(13).toISOString(), end: at(13, 45).toISOString() }]);
    p.tick(at(13, 5));
    expect(preps()[0]!.notBefore).toBe(at(13, 45).toISOString());
  });

  test("an afternoon block to the end of the day expires the open prep card", () => {
    oneOnOne();
    p.tick(at(9));
    sweep([{ title: "Out of office", start: at(14).toISOString(), end: at(0, 0, 24).toISOString() }]);
    p.tick(at(14, 5));
    expect(preps()).toHaveLength(0);
  });
});

// it_mwfmcy4ohnz4u: "It's time" cards wait out the block too. 11-13's all-day OOO still got three due cards.
describe("scheduled items on out-of-office days", () => {
  const dues = () => hub.store.questions("open").filter((q) => q.key.startsWith("due:"));
  const shown = (now: Date) => dues().filter((q) => !q.notBefore || Date.parse(q.notBefore) <= now.getTime());
  const item = (h = 9, m = 30, day = 23) => hub.createItem({ title: "ping Kevin", status: "scheduled", scheduledFor: at(h, m, day).toISOString() });

  test("a normal day still asks at the slot", () => {
    sweep([]);
    item();
    p.tick(at(9, 30));
    expect(dues()).toHaveLength(1);
  });

  test("an all-day OOO: no card that day, one at the slot's time the next workday", () => {
    sweep([{ title: "Out of office", start: at(0).toISOString(), end: at(0, 0, 24).toISOString() }]);
    item();
    for (const [h, m] of [[9, 30], [12, 0], [17, 0], [23, 55]] as const) p.tick(at(h, m));
    p.tick(at(0, 1, 24));
    p.tick(at(9, 29, 24));
    expect(dues()).toHaveLength(0);
    p.tick(at(9, 30, 24));
    expect(dues()).toHaveLength(1);
    expect(hub.store.kv(DUE_HOLD_KEY)).toBe("{}");
  });

  test("a date-only all-day block reads the same way", () => {
    sweep([{ title: "PTO", start: "2026-09-23", end: "2026-09-24" }]);
    item();
    p.tick(at(10));
    p.tick(at(8, 0, 24));
    expect(dues()).toHaveLength(0);
    p.tick(at(9, 30, 24));
    expect(dues()).toHaveLength(1);
  });

  test("Friday off: the card waits for Monday at the slot's time", () => {
    sweep([{ title: "Out of office", start: at(0, 0, 25).toISOString(), end: at(0, 0, 26).toISOString() }]);
    item(9, 30, 25);
    p.tick(at(9, 30, 25));
    p.tick(at(9, 30, 26));
    p.tick(at(9, 30, 27));
    expect(dues()).toHaveLength(0);
    p.tick(at(9, 30, 28));
    expect(dues()).toHaveLength(1);
  });

  test("a short block (creche pickup) only delays the card to its end", () => {
    sweep([{ title: "Out of office - creche pickup", start: at(16, 30).toISOString(), end: at(17, 15).toISOString() }]);
    item(16, 45);
    p.tick(at(16, 45));
    p.tick(at(17, 10));
    expect(dues()).toHaveLength(0);
    p.tick(at(17, 15));
    expect(dues()).toHaveLength(1);
  });

  test("a block that ends late in the next morning: asked when it ends", () => {
    sweep([{ title: "Out of office", start: at(0).toISOString(), end: at(11, 0, 24).toISOString() }]);
    item();
    p.tick(at(10));
    p.tick(at(10, 59, 24));
    expect(dues()).toHaveLength(0);
    p.tick(at(11, 0, 24));
    expect(dues()).toHaveLength(1);
  });

  test("a card asked before the sweep reported the block is parked until the hold ends", () => {
    sweep([]);
    item();
    p.tick(at(9, 30));
    expect(shown(at(9, 30))).toHaveLength(1);
    sweep([{ title: "Out of office", start: at(0).toISOString(), end: at(0, 0, 24).toISOString() }]);
    p.tick(at(9, 45));
    expect(dues()).toHaveLength(1);
    expect(shown(at(9, 45))).toHaveLength(0);
    expect(dues().map((q) => q.notBefore)).toEqual([at(9, 30, 24).toISOString()]);
    p.tick(at(9, 30, 24));
    expect(shown(at(9, 30, 24))).toHaveLength(1);
  });

  test("the hold survives the sweep dropping the past block", () => {
    sweep([{ title: "Out of office", start: at(0).toISOString(), end: at(0, 0, 24).toISOString() }]);
    item();
    p.tick(at(10));
    sweep([]);
    p.tick(at(8, 0, 24));
    expect(dues()).toHaveLength(0);
    p.tick(at(9, 30, 24));
    expect(dues()).toHaveLength(1);
  });

  test("a day the app slept through still waits for the next workday's slot", () => {
    sweep([{ title: "Out of office", start: at(0).toISOString(), end: at(0, 0, 24).toISOString() }]);
    item();
    p.tick(at(0, 5, 24));
    expect(dues()).toHaveLength(0);
    p.tick(at(9, 30, 24));
    expect(dues()).toHaveLength(1);
  });

  test("a block cancelled before it ends drops the hold, and a parked card shows again", () => {
    sweep([]);
    item();
    p.tick(at(9, 30));
    sweep([{ title: "Out of office", start: at(9, 40).toISOString(), end: at(0, 0, 24).toISOString() }]);
    p.tick(at(10));
    expect(shown(at(10))).toHaveLength(0);
    sweep([]);
    p.tick(at(11));
    expect(shown(at(11))).toHaveLength(1);
  });

  test("a block shortened to a half day: asked at the new end", () => {
    sweep([{ title: "Out of office", start: at(0).toISOString(), end: at(0, 0, 24).toISOString() }]);
    item();
    p.tick(at(10));
    sweep([{ title: "Out of office", start: at(0).toISOString(), end: at(13).toISOString() }]);
    p.tick(at(12));
    expect(dues()).toHaveLength(0);
    p.tick(at(13));
    expect(dues()).toHaveLength(1);
  });

  test("a block that ends in the evening waits for the next workday's slot", () => {
    const dayEnd = config.sweeps.workHours[1];
    sweep([{ title: "Out of office", start: at(12).toISOString(), end: at(dayEnd, 30).toISOString() }]);
    item(13, 0);
    p.tick(at(13));
    p.tick(at(dayEnd, 45));
    expect(dues()).toHaveLength(0);
    p.tick(at(13, 0, 24));
    expect(dues()).toHaveLength(1);
  });

  test("a due kill date waits with the held card: one card, carrying Kill it", () => {
    sweep([{ title: "Out of office", start: at(0).toISOString(), end: at(0, 0, 24).toISOString() }]);
    hub.createItem({ title: "ping Kevin", status: "scheduled", scheduledFor: at(9, 30).toISOString(), signals: { killDate: "2026-09-23" } });
    p.tick(at(10));
    expect(hub.store.questions("open")).toHaveLength(0);
    p.tick(at(9, 30, 24));
    const open = hub.store.questions("open").filter((q) => q.itemId);
    expect(open.map((q) => q.key.split(":")[0])).toEqual(["due"]);
    expect(open.flatMap((q) => q.options.map((o) => o.id))).toContain("kill");
  });

  // it_mwe701wv3fshv: the due card stands in for the kill card only once it shows. Parked, it would hide the decision.
  test("an open kill card stays while the due card is parked for a block; it closes once the due card is back", () => {
    const it = hub.createItem({ title: "ping Kevin", status: "scheduled", scheduledFor: at(9, 30).toISOString(), signals: { killDate: "2026-09-23" } });
    const due = hub.ask({ kind: "when", itemId: it.id, key: `due:${it.id}:${it.scheduledFor}`, priority: 90, prompt: it.title, options: [] })!;
    const kill = hub.ask({ kind: "state", itemId: it.id, key: `kill:${it.id}:2026-09-23`, priority: 72, prompt: it.title, options: [] })!;
    sweep([{ title: "Out of office", start: at(9).toISOString(), end: at(0, 0, 24).toISOString() }]);
    p.tick(at(10));
    expect(Date.parse(hub.store.question(due.id)!.notBefore ?? "")).toBeGreaterThan(at(10).getTime()); // parked
    expect(hub.store.question(kill.id)?.status).toBe("open");
    p.tick(at(9, 30, 24));
    expect(hub.store.question(due.id)!.options.map((o) => o.id)).toContain("kill");
    expect(hub.store.question(kill.id)).toMatchObject({ status: "expired", answer: "on It's time" });
  });

  test("an unreadable slot during a block doesn't throw; it waits for the block's end", () => {
    sweep([{ title: "Out of office - creche pickup", start: at(16, 30).toISOString(), end: at(17, 15).toISOString() }]);
    hub.createItem({ title: "odd", status: "scheduled", scheduledFor: "soon" });
    expect(() => p.tick(at(16, 45))).not.toThrow();
    expect(dues()).toHaveLength(0);
    p.tick(at(17, 15));
    expect(dues()).toHaveLength(1);
  });

  test("a hold for a slot that moved is dropped", () => {
    sweep([{ title: "Out of office", start: at(0).toISOString(), end: at(0, 0, 24).toISOString() }]);
    const it = item();
    p.tick(at(10));
    expect(Object.keys(JSON.parse(hub.store.kv(DUE_HOLD_KEY) ?? "{}"))).toHaveLength(1);
    hub.updateItem(it.id, { scheduledFor: at(9, 30, 29).toISOString() });
    p.tick(at(10, 5));
    expect(hub.store.kv(DUE_HOLD_KEY)).toBe("{}");
  });
});

// it_mx7isf80ep4jo: 12-01 and 12-08 (Portuguese holidays) still got plan, prep and wrap cards. The calendar has a
// timed "Portugal Office Closed (...)" event 08:00–20:00, not an OOO, so the sweep reported it as a meeting.
describe("office-closed and public-holiday blocks", () => {
  const dayEnd = config.sweeps.workHours[1];
  const kinds = () => hub.store.questions("open").map((q) => q.kind);
  const closed = { id: "pt", title: "Portugal Office Closed (Restoration of Independence)", start: at(8).toISOString(), end: at(20).toISOString(), attendees: [], oneOnOne: false, response: "needsAction" };
  const oneOnOne = { id: "k", title: "1-1 Kevin", start: at(15).toISOString(), end: at(15, 30).toISOString(), attendees: ["Kevin"], oneOnOne: true };
  const ingest = (events: unknown[], away?: unknown) => hub.ingestReport({ summary: "x", events, ...(away ? { away } : {}) } as any, "calendar");

  test("a timed Office Closed block over the working day is away: no plan, prep or wrap card", () => {
    ingest([closed, oneOnOne], []);
    expect(hub.awayAt(at(10))?.title).toBe(closed.title);
    expect(hub.offDays()(at(12))).toBe(true);
    p.tick(at(10));
    p.tick(at(11, 30));
    p.tick(new Date(new Date(2026, 8, 23).getTime() + (dayEnd - 1) * 3_600_000));
    expect(kinds().filter((k) => k === "plan" || k === "prep" || k === "wrap")).toEqual([]);
  });

  test("it leaves the events list; real meetings stay", () => {
    ingest([closed, oneOnOne], []);
    const ids = hub.store.events().map((e) => e.id);
    expect(ids).not.toContain("pt");
    expect(ids).toContain("k");
  });

  test("all-day bank holidays count, kept apart from the OOO list; a sweep without `away` keeps that list", () => {
    const pickup = { title: "Out of office - creche pickup", start: at(16, 30, 24).toISOString(), end: at(17, 15, 24).toISOString() };
    ingest([], [pickup]);
    const bank = { id: "h", title: "Bank Holidays", start: "2026-09-23", end: "2026-09-24", attendees: [], oneOnOne: false };
    ingest([bank]);
    expect(hub.away().map((b) => b.title)).toEqual([pickup.title, "Bank Holidays"]);
    expect(hub.awayAt(at(10))?.title).toBe("Bank Holidays");
    // The same sweep again doesn't add it twice; junk-only `away` keeps the OOO list and still takes the holiday.
    ingest([bank], [{ title: "junk", start: 5 }]);
    expect(hub.away().map((b) => b.title)).toEqual([pickup.title, "Bank Holidays"]);
    // A sweep with `away` replaces the OOO list only.
    ingest([bank], [{ title: "PTO", start: "2026-09-25", end: "2026-09-26" }]);
    expect(hub.away().map((b) => b.title)).toEqual(["PTO", "Bank Holidays"]);
  });

  test("a holiday deleted from the calendar leaves with the next sweep", () => {
    ingest([closed], []);
    expect(hub.awayAt(at(10))).toBeTruthy();
    ingest([oneOnOne]);
    expect(hub.awayAt(at(10))).toBeUndefined();
  });

  test("only the calendar sweep moves holidays out of events", () => {
    hub.ingestReport({ summary: "x", events: [closed] } as any, "agent");
    expect(hub.away()).toEqual([]);
    expect(hub.store.events().map((e) => e.id)).toEqual(["pt"]);
  });

  test("other titles: public and national holidays, office closures, feriados", () => {
    const day = (title: string) => isHolidayBlock({ title, start: "2026-09-23", end: "2026-09-24" });
    for (const t of ["Public Holiday", "National holiday (Portugal)", "Office closure", "Offices closed", "Feriado"]) expect(day(t)).toBe(true);
    for (const t of ["Company Holiday Party", "Public Holiday planning", "Bank holiday drinks", "Holiday", "Out of office"]) expect(day(t)).toBe(false);
    // An explicit closure wins over the meeting words.
    for (const t of ["Office closed - summer party", "Office closed for planning day"]) expect(day(t)).toBe(true);
  });

  test("a declined closure stays an event", () => {
    ingest([{ ...closed, response: "declined" }], []);
    expect(hub.away()).toEqual([]);
    expect(hub.store.events().map((e) => e.id)).toEqual(["pt"]);
  });

  test("short or unrelated blocks stay meetings: a holiday party, a half-day closure, holiday planning", () => {
    ingest([
      { id: "a", title: "Holiday party", start: at(17).toISOString(), end: at(20).toISOString(), attendees: [], oneOnOne: false },
      { id: "b", title: "Office closed (afternoon)", start: at(13).toISOString(), end: at(20).toISOString(), attendees: [], oneOnOne: false },
      { id: "c", title: "Public holiday planning", start: at(0).toISOString(), end: at(0, 0, 24).toISOString(), attendees: ["Sam", "Kim"], oneOnOne: false },
      { id: "d", title: "Company Holiday Party", start: "2026-09-23", end: "2026-09-24", attendees: [], oneOnOne: false },
    ], []);
    expect(hub.away()).toEqual([]);
    expect(hub.store.events()).toHaveLength(4);
    p.tick(at(10));
    expect(kinds()).toContain("plan");
  });

  test("the sweep prompt lists office closures and public holidays as events, for the server to move", () => {
    const prompt = calendarSweepPrompt("job_x", "2026-09-23").replace(/\s+/g, " ");
    expect(prompt).toContain("Office closed / office closure, public, bank or national holiday (feriado) blocks");
    expect(prompt).toContain('all-day or timed: list them as events, with "response"; Work HQ moves them to away itself.');
  });
});
