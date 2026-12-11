// it_mwpmvgq7onbd4: 11-20 three agents asked one repo question on three cards (different keys) and got three
// contradictory answers within 13 s. ask() only dedupes on the exact key (or the prompt hash). A report question now
// folds into an open agent card from the last 24 h whose prompt passes sameWork.
import { beforeEach, expect, test } from "bun:test";
import { Store } from "../src/server/db.ts";
import { Hub } from "../src/server/hub.ts";

let hub: Hub;

beforeEach(() => {
  hub = new Hub(new Store(":memory:"));
});

const job = (id: string, itemId?: string) =>
  hub.store.putJob({ id, kind: "action", name: "work", title: `Work · ${id}`, surface: "cmux", status: "running", ...(itemId ? { itemId } : {}), tail: [], createdAt: new Date().toISOString() });
const open = () => hub.store.questions("open");

const A = "Dodo PR #161 (OAuth tools after hub wake) is ready with CI green. Run the live check before you merge?";
const B = "Dodo PR #161 (OAuth MCP tools after hub wake): merge now, or run the live check first?";

test("two reports, different keys, same question: one card", () => {
  const it = hub.createItem({ title: "Dodo OAuth tools", status: "doing" });
  job("job_a", it.id);
  job("job_b", it.id);
  hub.ingestReport({ jobId: "job_a", status: "progress", questions: [{ prompt: A, key: "dodo-161-live-check" }] });
  const res = hub.ingestReport({ jobId: "job_b", status: "progress", questions: [{ prompt: B, key: "dodo-pr-161-merge" }] });
  expect(open().map((q) => q.prompt)).toEqual([A]);
  expect(res.questions?.[0]).toMatchObject({ asked: false });
  // The agent sees the buttons the owner will tap.
  const opts = res.questions?.[0].options ?? [];
  expect(opts).toHaveLength(2);
  expect(opts[0]).toStartWith("Yes → ");
  expect(opts[1]).toStartWith("No → ");
  expect(res.questions?.[0].folded).toContain(A.slice(0, 40));
  expect(hub.store.journal(50).some((j) => j.text.startsWith("Folded card"))).toBe(true);
});

test("duplicate items keep a card each: a card's buttons act only on its own item", () => {
  const a = hub.createItem({ title: "Review and push the unpushed notes-repo commits from other sessions", status: "doing" });
  // A check item: findTwin skips checks, so createItem keeps two duplicate items, as on 11-20.
  const b = hub.createItem({ title: "Review and push unpushed notes-repo commits from other sessions", status: "doing", source: { type: "check", label: "x", key: "c" } });
  expect(b.id).not.toBe(a.id);
  job("job_a", a.id);
  job("job_b", b.id);
  hub.ingestReport({ jobId: "job_a", status: "progress", questions: [{ prompt: A, key: "k1" }] });
  hub.ingestReport({ jobId: "job_b", status: "progress", questions: [{ prompt: B, key: "k2" }] });
  expect(open().map((q) => q.itemId).sort()).toEqual([a.id, b.id].sort());
});

test("unrelated items keep their own cards: a tap acts on the card's item", () => {
  const a = hub.createItem({ title: "Dodo OAuth tools", status: "doing" });
  const b = hub.createItem({ title: "Kitesurf usage dashboard", status: "doing" });
  job("job_a", a.id);
  job("job_b", b.id);
  hub.ingestReport({ jobId: "job_a", status: "progress", questions: [{ prompt: A, key: "k1" }] });
  hub.ingestReport({ jobId: "job_b", status: "progress", questions: [{ prompt: B, key: "k2" }] });
  expect(open().map((q) => q.itemId).sort()).toEqual([a.id, b.id].sort());
});

test("an item-less ask doesn't fold into a card on an item, nor the other way", () => {
  const a = hub.createItem({ title: "Dodo OAuth tools", status: "doing" });
  job("job_a", a.id);
  job("job_b");
  hub.ingestReport({ jobId: "job_a", status: "progress", questions: [{ prompt: A, key: "k1" }] });
  hub.ingestReport({ jobId: "job_b", status: "progress", questions: [{ prompt: B, key: "k2" }] });
  expect(open()).toHaveLength(2);
  // And the other way: an item-less card open, then an ask on an item.
  const c = hub.createItem({ title: "Kitesurf usage dashboard", status: "doing" });
  job("job_c", c.id);
  hub.ingestReport({ jobId: "job_c", status: "progress", questions: [{ prompt: A, key: "k3" }] });
  expect(open()).toHaveLength(3);
});

test("a once ask never folds: it gets its own card, and once answered it isn't asked again", () => {
  const it = hub.createItem({ title: "Dodo OAuth tools", status: "doing" });
  job("job_a", it.id);
  job("job_b", it.id);
  hub.ingestReport({ jobId: "job_a", status: "progress", questions: [{ prompt: A, key: "k1" }] });
  const res = hub.ingestReport({ jobId: "job_b", status: "progress", questions: [{ prompt: B, key: "k2", once: true }] });
  expect(res.questions?.[0]).toMatchObject({ asked: true });
  const k2 = open().find((q) => q.key === "k2")!;
  hub.store.putQuestion({ ...k2, status: "answered", answer: "No", answeredAt: new Date().toISOString() });
  const again = hub.ingestReport({ jobId: "job_b", status: "progress", questions: [{ prompt: B, key: "k2", once: true }] });
  expect(again.questions?.[0]).toMatchObject({ asked: false });
  expect(again.questions?.[0].folded).toBeUndefined();
  expect(open().map((q) => q.key)).toEqual(["k1"]);
});

test("the folded echo flags a button that approves work but starts no agent", () => {
  const it = hub.createItem({ title: "Dodo OAuth tools", status: "doing" });
  job("job_a", it.id);
  job("job_b", it.id);
  hub.ingestReport({ jobId: "job_a", status: "progress", questions: [{ prompt: A, key: "k1", options: [{ label: "Approve all 11", status: "today" }, { label: "Drop", status: "dropped" }] }] });
  const made = hub.ingestReport({ jobId: "job_a", status: "progress", questions: [{ prompt: A, key: "k1x", options: [{ label: "Approve all 11", status: "today" }] }] });
  const res = hub.ingestReport({ jobId: "job_b", status: "progress", questions: [{ prompt: B, key: "k2" }] });
  expect(made.questions?.[0].folded).toBeDefined();
  expect(res.questions?.[0].options[0]).toEndWith("(no agent starts)");
});

test("a non-string prompt doesn't break the report", () => {
  job("job_a");
  job("job_b");
  hub.ingestReport({ jobId: "job_a", status: "progress", questions: [{ prompt: A, key: "k1" }] });
  expect(() => hub.ingestReport({ jobId: "job_b", status: "progress", questions: [{ prompt: 42 as unknown as string, key: "k2" }] })).not.toThrow();
});

test("different questions still get their own cards", () => {
  job("job_a");
  job("job_b");
  hub.ingestReport({ jobId: "job_a", status: "progress", questions: [{ prompt: A, key: "k1" }] });
  hub.ingestReport({ jobId: "job_b", status: "progress", questions: [{ prompt: "Dodo PR #162 (OAuth MCP tools after hub wake): merge now, or run the live check first?", key: "k2" }] });
  expect(open()).toHaveLength(2);
});

test("a card older than 24 h doesn't absorb a new ask", () => {
  job("job_a");
  job("job_b");
  hub.ingestReport({ jobId: "job_a", status: "progress", questions: [{ prompt: A, key: "k1" }] });
  const old = open()[0];
  hub.store.putQuestion({ ...old, createdAt: new Date(Date.now() - 25 * 3600_000).toISOString() });
  hub.ingestReport({ jobId: "job_b", status: "progress", questions: [{ prompt: B, key: "k2" }] });
  expect(open()).toHaveLength(2);
});

test("only agent cards absorb: the owner's own card with the same wording doesn't", () => {
  job("job_b");
  hub.ask({ kind: "open", prompt: A, key: "owner:thing", priority: 50, options: [] });
  hub.ingestReport({ jobId: "job_b", status: "progress", questions: [{ prompt: B, key: "k2" }] });
  expect(open()).toHaveLength(2);
});

test("one report asking the same thing twice under two keys gets one card", () => {
  job("job_a");
  hub.ingestReport({ jobId: "job_a", status: "progress", questions: [{ prompt: A, key: "k1" }, { prompt: B, key: "k2" }] });
  expect(open()).toHaveLength(1);
});

test("an ask about a closed item doesn't fold: the open twin would go moot on the next tick", () => {
  const it = hub.createItem({ title: "Dodo OAuth tools", status: "doing" });
  job("job_a", it.id);
  job("job_b", it.id);
  hub.ingestReport({ jobId: "job_a", status: "progress", questions: [{ prompt: A, key: "k1" }] });
  hub.updateItem(it.id, { status: "done" }, { quiet: true });
  // updateItem doesn't close agent cards; setStatus would. The k1 card is still open, untagged.
  const res = hub.ingestReport({ jobId: "job_b", status: "progress", questions: [{ prompt: B, key: "k2" }] });
  expect(res.questions?.[0].folded).toBeUndefined();
  expect(open().find((q) => q.key === "k2")?.askedClosed).toBe(true);
});
