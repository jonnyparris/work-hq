import { beforeEach, expect, test } from "bun:test";
import { Store } from "../src/server/db.ts";
import { Hub, effectFromLabel, quickNote } from "../src/server/hub.ts";
import { Prompter } from "../src/server/prompter.ts";
import { rejectedTranscriptTitles } from "../src/server/prompts.ts";
import { optionFor } from "../src/shared/batch.ts";
import { asksWords, explainOption } from "../src/shared/explain-option.ts";

// it_mwmunhyw01kkh: one "Not mine / not real" button dropped both kinds, and since e50b644 every dropped transcript
// item feeds the sweep as "Rejected, don't re-extract". A real task only handed off was taught as a false catch.
let hub: Hub;
beforeEach(() => { hub = new Hub(new Store(":memory:")); });

// Wednesday 2026-09-23, 15:00 local.
const at = new Date(2026, 8, 23, 15);
const inboxCard = (title: string) => {
  const it = hub.createItem({ title, status: "inbox", source: { type: "transcript", key: `transcript:doc:${title}` } });
  new Prompter(hub).tick(at);
  const q = hub.store.questions("open").find((x) => x.key === `inbox:${it.id}`)!;
  expect(q).toBeDefined();
  return { it, q };
};

test("the Captured card has two drop buttons, each with its reason", () => {
  const { q } = inboxCard("Renew the vendor contract");
  const drops = q.options.filter((o) => o.effect.type === "status" && o.effect.status === "dropped");
  expect(drops.map((o) => [o.id, o.label, o.effect.type === "status" && o.effect.reason])).toEqual([
    ["notmine", "Not mine (someone else's)", "notMine"],
    ["notreal", "Not real (didn't happen)", "notReal"],
  ]);
  // A bulk drop ("Not real — drop all", triage's drop op) never means Not mine: a plain drop always fed the sweep.
  expect(optionFor(q, "drop")?.id).toBe("notreal");
});

test("Not mine keeps whose it is and stays off the rejected list; Not real feeds it", async () => {
  const mine = inboxCard("Renew the vendor contract");
  const fake = inboxCard("Book the offsite in Lisbon");
  await hub.answer(mine.q.id, "notmine", "Priya's");
  await hub.answer(fake.q.id, "notreal");

  const m = hub.store.item(mine.it.id)!;
  expect(m.status).toBe("dropped");
  expect(m.dropReason).toBe("notMine");
  expect(m.notes?.at(-1)?.text).toBe("Not mine. Whose: Priya's");
  expect(hub.store.item(fake.it.id)!.dropReason).toBe("notReal");

  const journal = hub.store.journal().map((j) => j.text).join("\n");
  expect(journal).toContain("Dropped: Renew the vendor contract — not mine, whose: Priya's");
  expect(journal).toContain("Dropped: Book the offsite in Lisbon — not real");

  expect(rejectedTranscriptTitles(hub.store.items())).toEqual(["Book the offsite in Lisbon"]);
});

test("Not mine with no owner (Don't know, deck row) still drops without teaching the sweep", async () => {
  const { it, q } = inboxCard("Renew the vendor contract");
  await hub.answer(q.id, "notmine");
  const m = hub.store.item(it.id)!;
  expect([m.status, m.dropReason, m.notes]).toEqual(["dropped", "notMine", undefined]);
  expect(rejectedTranscriptTitles(hub.store.items())).toEqual([]);
});

test("a typed note that picks Not mine lands once, as the whose note", async () => {
  const { it, q } = inboxCard("Renew the vendor contract");
  hub.dispatcher = { readNote: async () => ({ pick: "notmine" }) } as any;
  await hub.note(q.id, "that's Kim's, not mine");
  await new Promise((r) => setTimeout(r, 20));
  const m = hub.store.item(it.id)!;
  expect(m.dropReason).toBe("notMine");
  expect(m.notes?.map((n) => n.text)).toEqual(["Not mine. Whose: that's Kim's, not mine"]);
});

test("a later status change or a reason-less drop clears the reason", async () => {
  const { it, q } = inboxCard("Renew the vendor contract");
  await hub.answer(q.id, "notmine", "Priya's");
  hub.setStatus(it.id, "proposed");
  expect(hub.store.item(it.id)!.dropReason).toBeNull();
  hub.setStatus(it.id, "dropped", undefined, "you", true, { dropReason: "notMine" });
  hub.setStatus(it.id, "dropped", "Drop it");
  expect(hub.store.item(it.id)!.dropReason).toBeNull();
  expect(rejectedTranscriptTitles(hub.store.items())).toEqual(["Renew the vendor contract"]);
});

test("typed 'not mine' / 'not real' pick the matching button; other drop words take the first", () => {
  const { q } = inboxCard("Renew the vendor contract");
  expect(quickNote("not mine", q)?.pick).toBe("notmine");
  expect(quickNote("Not real.", q)?.pick).toBe("notreal");
  expect(quickNote("drop it", q)?.pick).toBe("notreal");
  // A card with one plain drop: the reason words still find it.
  const plain = { options: [{ id: "drop", label: "Drop it", effect: { type: "status" as const, status: "dropped" as const } }] };
  expect(quickNote("not real", plain)?.pick).toBe("drop");
  // Only the other reason's button: never that one; a plain drop (no pick) instead.
  const onlyReal = { options: [{ id: "notreal", label: "Not real", effect: { type: "status" as const, status: "dropped" as const, reason: "notReal" as const } }] };
  expect(quickNote("not mine", onlyReal)).toEqual({ pick: null, status: "dropped" });
  expect(quickNote("drop it", onlyReal)?.pick).toBe("notreal");
  const onlyMine = { key: "x", kind: "confirm" as const, options: [{ id: "notmine", label: "Not mine", effect: { type: "status" as const, status: "dropped" as const, reason: "notMine" as const } }] };
  expect(quickNote("drop it", onlyMine)).toEqual({ pick: null, status: "dropped" });
  expect(optionFor(onlyMine, "drop")).toBeUndefined();
  expect(effectFromLabel("Not mine")).toEqual({ type: "status", status: "dropped", reason: "notMine" });
  expect(effectFromLabel("Not real, drop it")).toEqual({ type: "status", status: "dropped", reason: "notReal" });
  expect(effectFromLabel("Drop it")).toEqual({ type: "status", status: "dropped" });
  // The old combined wording says neither.
  expect(effectFromLabel("Not mine / not real")).toEqual({ type: "status", status: "dropped" });
});

test("the focus card asks whose for Not mine only; the buttons say what each teaches", () => {
  const { q } = inboxCard("Renew the vendor contract");
  const by = (id: string) => q.options.find((o) => o.id === id)!;
  expect(asksWords(by("notmine").effect)).toBe("whose");
  expect(asksWords(by("notreal").effect)).toBeUndefined();
  expect(asksWords({ type: "when" })).toBe("when");
  expect(explainOption(by("notmine"), q)).toContain("asks whose it is");
  expect(explainOption(by("notreal"), q)).toContain("learns not to pull it out again");
});

test("typed 'not mine' / 'not real' alone are the pick, not whose it is", async () => {
  const a = inboxCard("Renew the vendor contract");
  const b = inboxCard("Book the offsite in Lisbon");
  hub.dispatcher = { readNote: async () => { throw new Error("quickNote should handle it"); } } as any;
  await hub.note(a.q.id, "not mine");
  await hub.note(b.q.id, "Not real.");
  await new Promise((r) => setTimeout(r, 20));
  const m = hub.store.item(a.it.id)!;
  expect([m.status, m.dropReason]).toEqual(["dropped", "notMine"]);
  expect(m.notes?.map((n) => n.text).some((t) => t.startsWith("Not mine. Whose"))).toBe(false);
  expect(hub.store.item(b.it.id)!.dropReason).toBe("notReal");
  const journal = hub.store.journal().map((j) => j.text).join("\n");
  expect(journal).not.toContain("whose: not mine");
  expect(journal).not.toContain("not real: Not real");
});

test("every status write clears a stale reason, not just setStatus; a quiet re-import keeps it", async () => {
  const { it, q } = inboxCard("Renew the vendor contract");
  await hub.answer(q.id, "notmine", "Priya's");
  hub.updateItem(it.id, { status: "dropped" }, { quiet: true });
  expect(hub.store.item(it.id)!.dropReason).toBe("notMine");
  // An agent report reopens it, then a dedupe-style drop with no reason.
  hub.updateItem(it.id, { status: "doing" });
  expect(hub.store.item(it.id)!.dropReason).toBeNull();
  hub.setStatus(it.id, "dropped", undefined, "you", true, { dropReason: "notMine" });
  hub.updateItem(it.id, { status: "dropped", confirmedAt: new Date().toISOString() });
  expect(hub.store.item(it.id)!.dropReason).toBeNull();
  expect(rejectedTranscriptTitles(hub.store.items())).toEqual(["Renew the vendor contract"]);
});
