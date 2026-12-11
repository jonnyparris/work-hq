// The proactive part. Every tick, look at items + calendar + clock and decide
// what to ask. Rules are deliberately boring and deterministic — the AI does
// extraction and verification; *when to interrupt* stays predictable.

import type { ActionKind, AwayBlock, CalendarEvent, Coaching, Item, Job, Question, QuestionOption, QuestionPick } from "../shared/types.ts";
import { config, sweepOn } from "./config.ts";
import { isAgentCard } from "../shared/boss.ts";
import { setsStatus } from "../shared/batch.ts";
import { isWorkday, nextMonday, nextWorkMorningSlot, workStart } from "../shared/workday.ts";
import { REVIEW_HOLD_MIN, reviewable } from "../shared/meetings.ts";
import { isOpen } from "./dedupe.ts";
import { awayMs, CLOSED_STALE, type Hub } from "./hub.ts";
import { localDate } from "./memory-sync.ts";
import { type JiraDone, JiraStates } from "./jira-state.ts";
import { type MrRef, MrStates, mrRefs } from "./mr-state.ts";
import { armed, holdsDone, nextStepKey, nextStepProbe } from "./next-step.ts";
import { plain } from "./parse.ts";
import { type PrRef, PrStates, prRefs } from "./pr-state.ts";
import { openUrl } from "./prompts.ts";
import { cardItemIds, isFoldCard, pruneFold } from "./stopped-fold.ts";
import { readMeetings, redrawReviews, REVIEWS_PREFIX, reviewDigest, type StaleMeeting, UNRECORDED_KEY } from "./review-fold.ts";
import { isStaleProposedCard, sweepStaleProposals } from "./stale-proposals.ts";

const MIN = 60_000;
const DAY = 86_400_000;
export { REVIEW_HOLD_MIN };
/** Why an out-of-office block expired a plan / prep / wrap card (holdForAway). cardDue skips those days: not ignored, just away. */
export const OOO_EXPIRY = "out of office";
/** kv: "It's time" cards an out-of-office block holds back: due key → { until (ISO time to ask), start, end (the block) }. */
export const DUE_HOLD_KEY = "dueAwayHold";

/**
 * When a due card held by `away` asks. A block that ends during the slot's day (creche pickup) only delays it to the
 * block's end. One that runs past the day (a day off, a holiday) or into the evening moves it to the slot's time of
 * day on the first workday that's not over by the block's end, or the block's end if that's later: an 09:30 item on an
 * all-day OOO asks at 09:30 the next workday, not at midnight.
 */
export function dueHoldUntil(away: AwayBlock, slot: string): number {
  const end = awayMs(away.end);
  const s = new Date(slot);
  if (Number.isNaN(s.getTime())) return end;
  const e = new Date(end);
  const evening = e.getHours() + e.getMinutes() / 60 >= config.sweeps.workHours[1];
  if (e.toDateString() === s.toDateString() && !evening) return end;
  const d = new Date(end);
  d.setHours(s.getHours(), s.getMinutes(), 0, 0);
  if (evening && d.getTime() < end) d.setDate(d.getDate() + 1);
  while (!isWorkday(d)) d.setDate(d.getDate() + 1);
  return Math.max(d.getTime(), end);
}

type DueHold = { until: string; start: string; end: string };

/**
 * The hold on a due card from the away list: the latest dueHoldUntil over blocks that have begun and run past the
 * slot, still ahead of now. A block overlapping any time since the slot counts, so a day the app slept through
 * still waits for the next workday.
 */
export function dueHoldFor(blocks: AwayBlock[], slot: string, now: Date): { until: number; block: AwayBlock } | undefined {
  const t = now.getTime();
  const from = Date.parse(slot);
  let best: { until: number; block: AwayBlock } | undefined;
  for (const b of blocks) {
    if (!(awayMs(b.start) <= t && awayMs(b.end) > (Number.isNaN(from) ? t : from))) continue;
    const until = dueHoldUntil(b, slot);
    if (until > t && (!best || until > best.until)) best = { until, block: b };
  }
  return best;
}
/** Minutes after a meeting ends when the scheduler scans for its notes, once per window, if it's still unscanned. */
export const NOTES_WINDOWS_MIN: ReadonlyArray<readonly [number, number]> = [[10, 25], [45, REVIEW_HOLD_MIN]];

/** Caps so the app asks, rather than nags. */
const CAP = { state: 3, doing: 3, blocked: 2, kill: 3, proposal: 2, post: 2, inbox: 6, waiting: 2, total: 14 };

const nameTokens = (s: string) => s.toLowerCase().split("@")[0]!.split(/[\s._-]+/).filter(Boolean);

/** True if an attendee ("alex@x.com", "alex.owner@gmail.com", "Alex Owner") is the owner (config.owner.aliases). */
export function isOwner(attendee: string, aliases: string[] = config.owner.aliases) {
  const who = nameTokens(attendee);
  return aliases.some((a) => {
    const t = nameTokens(a);
    return t.length > 0 && t.every((w, i) => who[i] === w);
  });
}


/**
 * Milliseconds of work time between `from` and `to`: weekdays, inside `hours` ([start, end) local, may be fractional).
 * "4 work hours" set at 17:00 Friday means 13:00 Monday, not 21:00 Friday.
 */
export function workMsBetween(from: Date, to: Date, hours: [number, number] = config.sweeps.workHours) {
  let total = 0;
  const day = new Date(from);
  day.setHours(0, 0, 0, 0);
  for (; day < to; day.setDate(day.getDate() + 1)) {
    if (!isWorkday(day)) continue;
    const start = day.getTime() + hours[0] * 3600_000;
    const end = day.getTime() + hours[1] * 3600_000;
    total += Math.max(0, Math.min(end, to.getTime()) - Math.max(start, from.getTime()));
  }
  return total;
}

/** A `doing` item with no live job and nothing asked gets "Still on it?" after this much work time. */
export const DOING_IDLE_MS = 4 * 3600_000;

/** A cmux agent `blocked` (waiting on the owner) this much work time gets "Agent waiting on you". */
export const BLOCKED_IDLE_MS = 4 * 3600_000;
/** When the job's current wait began. No blockedAt yet (blocked before it existed, until the next poll dates it from the
 *  beacon): from its start, since it can't have blocked earlier. */
const blockedSince = (j: Job) => j.blockedAt ?? j.startedAt ?? j.createdAt;
/** One card per wait: a job that runs and blocks again is a new wait, with its own card and cooldown. */
export const blockedKey = (j: Job) => `blocked:${j.id}:${blockedSince(j)}`;

export function atLocal(hours: number, minutes = 0, dayOffset = 0, from = new Date()) {
  const d = new Date(from);
  d.setDate(d.getDate() + dayOffset);
  d.setHours(hours, minutes, 0, 0);
  return d;
}

/** "Tomorrow 9:00" style scheduling choices relative to now. */
export function whenOptions(now = new Date()): QuestionOption[] {
  const opts: Array<[string, Date]> = [];
  const inHour = new Date(now.getTime() + 60 * MIN);
  inHour.setMinutes(inHour.getMinutes() < 30 ? 30 : 60, 0, 0);
  opts.push([`${fmt(inHour)} today`, inHour]);
  if (now.getHours() < 14) opts.push(["This afternoon · 14:00", atLocal(14, 0, 0, now)]);
  // Next work morning: "Tomorrow" Sun–Thu, "Mon" on Friday and Saturday. From Friday to Sunday it is next Monday too.
  const { at: morning, label } = nextWorkMorningSlot(now);
  opts.push([label.replace(" ", " · "), morning]);
  const mon = nextMonday(now);
  if (mon.getTime() !== morning.getTime()) opts.push(["Next week · Mon 09:30", mon]);
  return opts.map(([label, at], i) => ({
    id: `w${i}`,
    label,
    tone: i === 0 ? "primary" : "quiet",
    effect: { type: "schedule", at: at.toISOString(), label },
  }));
}

export function fmt(d: Date) {
  return d.toTimeString().slice(0, 5);
}

const ACTION_FOR: Partial<Record<Item["kind"], { action: ActionKind; label: string }>> = {
  ticket: { action: "ticket", label: "File the ticket" },
  message: { action: "reply", label: "Draft + send reply" },
  email: { action: "email", label: "Draft the email" },
  followup: { action: "reply", label: "Chase them for me" },
  meeting: { action: "prep", label: "Prep a brief" },
  review: { action: "work", label: "Review it for me" },
  idea: { action: "work", label: "Send an agent" },
  task: { action: "work", label: "Send an agent" },
  decision: { action: "verify", label: "Gather the facts" },
  post: { action: "draft", label: "Draft it" },
};

/** Is there someone to chase? 10-22..10-24 three "Chase them" taps sent reply jobs with nobody to message. */
export const hasPeople = (it: Pick<Item, "people">) => Boolean(it.people?.some((p) => p.trim()));

/** The card's agent button for this item. A followup with no people has nobody to chase: send an agent instead. */
export function actionFor(it: Item, kind: Item["kind"] = it.kind) {
  return kind === "followup" && !hasPeople(it) ? ACTION_FOR.task : ACTION_FOR[kind];
}

/** "Scheduled for…" — the owner says or types when (booked it already, or wants it booked/reminded). */
export const WHEN_OPT: QuestionOption = {
  id: "when",
  label: "Scheduled for…",
  hint: "say when — “booked Thu 2pm”, “put it in Friday morning”",
  effect: { type: "when" },
};

export class Prompter {
  constructor(
    private hub: Hub,
    /** MR state for items whose ref is an MR. Tests pass a stubbed fetch. */
    readonly mrs = new MrStates(),
    /** JIRA state for items whose ref is a ticket. Tests pass a stubbed fetch. */
    readonly jira = new JiraStates(),
    /** GitHub PR state for items that link a PR. Tests pass a stubbed fetch. */
    readonly prs = new PrStates(),
  ) {}

  /**
   * cardDue's answer per `<prefix><today>` (dueToday), one entry per prefix. Safe for the day because expireMoot, at the
   * top of tick(), closes earlier days' plan/prep/wrap cards before step 3 reads their history.
   */
  private dueCache = new Map<string, boolean>();

  /**
   * Has everything the item links to landed? Every MR and GitHub PR merged and every JIRA ticket done → Landed.
   * "pending" while a lookup is in flight. undefined when it has none, or any is open — or unknown: a stale Access
   * token or a glab / gh failure never counts as landed.
   */
  landed(it: Item): "pending" | Landed | undefined {
    const hasMr = mrRefs(it).length > 0;
    const hasJira = this.jira.refs(it).length > 0;
    const hasPr = prRefs(it).length > 0;
    if (!hasMr && !hasJira && !hasPr) return undefined;
    const mr = this.mrs.verdict(it);
    const jr = this.jira.verdict(it);
    const pr = this.prs.verdict(it);
    if ((hasMr && mr === undefined) || (hasJira && jr === undefined) || (hasPr && pr === undefined)) return undefined; // something's open: no need to wait
    if (mr === "pending" || jr === "pending" || pr === "pending") return "pending";
    const tickets = jr?.done ?? [];
    // Latest by time, not by string: GitHub drops milliseconds, so "…55Z" sorts after "…55.100Z".
    const at = [mr?.mergedAt, pr?.mergedAt, ...tickets.map((t) => t.doneAt)].filter((x): x is string => Boolean(x) && !Number.isNaN(Date.parse(x!))).sort((a, b) => Date.parse(a) - Date.parse(b)).pop();
    return { mrs: mr?.refs ?? [], mergedAt: mr?.mergedAt, prs: pr?.refs ?? [], prMergedAt: pr?.mergedAt, tickets, at };
  }

  /**
   * "Recheck": look up every open item's MRs, PRs and tickets again now, whatever the cache says, and put every
   * item whose links have all landed on one card, any lane (the merged card only reads `waiting`, once a day).
   * Tick the done ones: some ask for what comes after the merge ("Merge + deploy", "Verify after deploy").
   * Items an agent is on are left out: it will report. Replaces an open recheck card and folds in the merged card.
   */
  recheck(): Promise<RecheckResult> {
    // A second click while one runs gets the same answer, not a second round of lookups.
    this.rechecking ??= this.runRecheck()
      .catch((e) => {
        // Not a success, so no lastOkAt: the error alone stops the chip's "running" dots.
        const msg = e instanceof Error ? e.message : String(e);
        this.hub.putSync({ ...this.hub.store.syncState("recheck"), error: `Recheck failed: ${msg}` });
        this.hub.toast(`Recheck failed: ${msg}`, "warn");
        throw e;
      })
      .finally(() => (this.rechecking = undefined));
    return this.rechecking;
  }
  private rechecking?: Promise<RecheckResult>;

  private async runRecheck(): Promise<RecheckResult> {
    const store = this.hub.store;
    const hasRefs = (it: Item) => mrRefs(it).length > 0 || prRefs(it).length > 0 || this.jira.refs(it).length > 0;
    const before = store.items().filter((it) => isOpen(it) && hasRefs(it));
    // Armed next steps' refs too (often not in the item's links): the tick after this fires the ones that landed.
    const probes = store.items().flatMap((it) => (isOpen(it) && it.next && armed(it) ? [nextStepProbe(it, it.next)] : []));
    this.hub.putSync({ ...store.syncState("recheck"), lastRunAt: new Date().toISOString(), error: undefined });
    // A lookup the 30-s tick started before the click may predate the merge, and get() won't start another while
    // it runs: let those land, then forget them too.
    await Promise.all([this.mrs.settled(), this.prs.settled(), this.jira.settled()]);
    this.mrs.forget([...before, ...probes]);
    this.prs.forget([...before, ...probes]);
    this.jira.forget([...before, ...probes]);
    for (const it of [...before, ...probes]) this.landed(it);
    await Promise.all([this.mrs.settled(), this.prs.settled(), this.jira.settled()]);
    // Re-read: lookups take a while, and items close in the meantime.
    const busy = new Set(store.liveJobs().map((j) => j.itemId).filter(Boolean));
    const items = store.items().filter((it) => isOpen(it) && hasRefs(it));
    const failed = items.reduce((n, it) => n + this.mrs.failed(it) + this.prs.failed(it) + this.jira.failed(it), 0);
    const found: Array<{ it: Item; l: Landed }> = [];
    const openKeys = new Set(store.questions("open").map((q) => q.key));
    for (const it of items) {
      // An armed next step: Done on the recheck card would close the item before the step runs.
      if (busy.has(it.id) || holdsDone(it, openKeys)) continue;
      const l = this.landed(it);
      if (l && l !== "pending") found.push({ it, l });
    }
    found.sort((a, b) => (a.l.at ?? "").localeCompare(b.l.at ?? "") || a.it.createdAt.localeCompare(b.it.createdAt));
    // GitLab says Merged but the code isn't on the target (a no-op ff merge): never "landed", listed apart.
    const notLanded = items.flatMap((it) => {
      const refs = this.mrs.notLanded(it);
      return refs.length ? [{ id: it.id, title: it.title, status: it.status, line: notLandedLine(refs) }] : [];
    });
    const summary =
      `${items.length} checked · ${found.length} landed` +
      (notLanded.length ? ` · ${notLanded.length} merged, not on target` : "") +
      (failed ? ` · ${failed} lookup${failed === 1 ? "" : "s"} failed` : "");
    const prev = store.openQuestionByKey(RECHECK_KEY);
    if (prev) this.hub.expireQuestion(prev.id, "rechecked");
    let question: Question | undefined;
    if (found.length) {
      const merged = store.openQuestionByKey(MERGED_KEY);
      if (merged) this.hub.expireQuestion(merged.id, "folded into recheck");
      question = this.ask(recheckCard(found, notLanded));
    }
    this.hub.putSync({
      ...store.syncState("recheck"),
      lastOkAt: new Date().toISOString(),
      cursor: summary,
      // A failed lookup never counts as landed: say so, it's usually a stale glab / Access login.
      error: failed ? `${failed} lookup${failed === 1 ? "" : "s"} failed (glab / gh / cloudflared access login?). Those items weren't counted.` : undefined,
    });
    this.hub.toast(found.length ? `Rechecked: ${summary}. One card to tick the done ones.` : `Rechecked: ${summary}. Nothing new landed.`, failed ? "warn" : "info");
    this.hub.journal(`Recheck: ${summary}`, { who: "hq" });
    return { checked: items.length, landed: found.map((f) => ({ id: f.it.id, title: f.it.title, status: f.it.status, line: mergedLine(f.l) })), notLanded, failed, question: question?.id };
  }

  tick(now = new Date()) {
    const store = this.hub.store;
    let items = store.items();
    let open = (this.open = store.questions("open"));
    const openCount = (kind: Question["kind"], pred: (q: Question) => boolean = () => true) =>
      open.filter((q) => q.kind === kind && pred(q)).length;
    const stale = this.expireMoot(open, items, now);
    // It moves items to `waiting`: re-read them so the merged card below picks them up this tick.
    if (this.expireLanded(store.questions("open"), items)) items = store.items();
    // Both passes close cards: the caps and checks below count only what's still open.
    open = this.open = store.questions("open");
    // Deferred questions (notBefore later) don't count against the total: they aren't nagging anyone.
    // Per-kind caps still count them, so "skip all posts till Thu" also stops new post questions.
    // Proposal cards have their own slots (CAP.proposal), and cards older than STALE_WORKDAYS sit on the one
    // stale card (foldStale) instead: neither counts. 10-24..11-01: 8 of 15 open cards were over 3 workdays old,
    // the budget sat at 0, and no proposal was asked for a week.
    const old = staleBefore(now);
    const hour = now.getHours() + now.getMinutes() / 60;
    const [dayStart, dayEnd] = config.sweeps.workHours;
    const workday = isWorkday(now);
    const today = localDate(now);
    const away = this.hub.awayAt(now);
    // Before the fold: a day rollover hands yesterday's unanswered meetings to the morning card.
    const pending = this.unrecordedMeetings(now, stale);
    this.foldReviews(stale, now);
    // Both close review cards (yesterday's end-of-day card, earlier morning cards): the stale card and the budget
    // count only what's still open.
    open = this.open = store.questions("open");
    // "Agent waiting" cards (5c) have their own slots too (CAP.blocked): they neither need nor spend the budget.
    let budget = CAP.total - open.filter((q) => !deferred(q, now) && !isProposalCard(q) && !isStale(q, old) && !q.key.startsWith("blocked:")).length;
    if (this.foldStale(open, old, now, workday && hour >= dayStart && hour < dayEnd && !away)) budget--;
    // Proposed items nobody touched in two weeks: one card to retire or keep them (stale-proposals.ts). 11-06: 122 on
    // Proposed, 87 over two weeks old, and no rule ever aged one out. Its own slot, like the stale card.
    if (sweepStaleProposals(this.hub, items, this.open, now)) budget--;

    // Items an agent is already working on (verify leaves them in inbox): don't re-ask and re-dispatch.
    const busy = new Set(store.liveJobs().map((j) => j.itemId).filter(Boolean));

    // 0. Next steps whose refs have all landed: one "Send an agent" card each. Promises, like scheduled items: no budget.
    // It spends steps (firedAt): re-read so the merged card below stops holding them back this tick.
    if (this.nextStepCards(items, busy)) items = store.items();

    // 1. Scheduled items that are due. Always ask — these are promises — unless you closed the slot's card as stale. Not while you're out of office: the card waits
    // (dueHoldUntil). 11-13: three "It's time" cards on an all-day OOO.
    const holds = this.dueHolds(now);
    const held = new Set<string>();
    const closedSlots = new Set<string>();
    const dueKeys = new Set<string>();
    for (const it of items) {
      if (it.status !== "scheduled" || !it.scheduledFor || Date.parse(it.scheduledFor) > now.getTime()) continue;
      const dueKey = `due:${it.id}:${it.scheduledFor}`;
      // You closed this slot's card from the stale card: the slot is over. No "It's time" again, and no separate kill
      // card if the card you closed carried "Kill it". A different slot is a new key and asks. 11-20: the 15-min cooldown
      // brought the Korinne card back on the same key a quarter of an hour after you closed it.
      // Not added to dueKeys, so its away-hold goes too.
      const last = store.lastAnswered(dueKey);
      if (last?.answer === CLOSED_STALE) {
        // Only a card that carried "Kill it" for the item's current kill date answered it: one closed before the kill
        // window, or a kill date moved since, lets the kill card ask.
        if (it.signals?.killDate && dueKills(last) && carriedKill(last) === it.signals.killDate) closedSlots.add(it.id);
        continue;
      }
      dueKeys.add(dueKey);
      const hold = dueHoldFor(holds.blocks, it.scheduledFor, now);
      const saved = holds.list[dueKey];
      if (hold && (!saved || Date.parse(saved.until) < hold.until)) {
        holds.list[dueKey] = { until: new Date(hold.until).toISOString(), start: hold.block.start, end: hold.block.end };
        holds.dirty = true;
      }
      const until = Math.max(hold?.until ?? 0, saved ? Date.parse(saved.until) : 0);
      if (until > now.getTime()) {
        held.add(it.id);
        // Asked before the sweep reported the block: park it until then (holdForAway).
        const card = store.openQuestionByKey(dueKey);
        if (card && !(card.notBefore && Date.parse(card.notBefore) >= until)) this.hub.park(card, new Date(until).toISOString());
        continue;
      }
      // An agent is on it, or one already asked you something about it: wait for that, don't say "It's time" again.
      // 10-19: a verify job's question landed at 15:31, the 15-min due cooldown re-asked at 15:45.
      // An open kill card doesn't count: keep-or-kill is asked beside "It's time", not instead of it. Counting it let a
      // kill card that opened while this card was held back (agent busy) block "It's time" until it was answered.
      if (busy.has(it.id) || open.some((q) => q.itemId === it.id && !q.key.startsWith("due:") && !q.key.startsWith("kill:"))) continue;
      // You just answered another card about it (a noop, typed context): give it 15 min too. The due card's own
      // cooldown is per slot (key), so a reschedule to a new slot still asks.
      const since = new Date(now.getTime() - 15 * MIN).toISOString();
      if (store.answeredForItem(it.id, since).some((q) => !q.key.startsWith("due:"))) continue;
      const act = actionFor(it);
      this.ask(
        {
          kind: "when",
          itemId: it.id,
          key: `due:${it.id}:${it.scheduledFor}`,
          priority: 90,
          prompt: `It's time: ${it.title}`,
          context: it.when ? `You said ${it.when}.` : undefined,
          // A kill date that's due rides on this card ("Kill it"): one card at the slot, not two (askKill skips it).
          options: [...dueOptions(act, this.pushesToday(it.id, now), now), ...(killDays(it, now) !== undefined ? [killOpt(it.signals?.killDate)] : [])],
          // "Scheduled for…" resolves async; don't re-ask this slot while the new time is landing.
          cooldownMin: 15,
        },
        true,
      );
    }
    // A hold for a slot that isn't due any more (rescheduled, done) goes too.
    for (const k of Object.keys(holds.list)) if (!dueKeys.has(k)) (delete holds.list[k], (holds.dirty = true));
    if (holds.dirty) store.setKv(DUE_HOLD_KEY, JSON.stringify(holds.list));

    // 1b. Before any budget check: changing a card in place asks nothing new.
    if (this.syncDueKills(items, busy, now)) open = this.open = store.questions("open");

    // 2. Meetings: prep is one morning card (askPrep, below); capture is one end-of-day card (unrecordedMeetings above,
    // asked with the wrap-up below). The meeting row takes dictation for REVIEW_HOLD_MIN after it ends (web Timeline).

    // 3. Morning plan, once per workday. Not while an out-of-office block covers now: a day off never gets it, and a
    // morning off gets it once you're back (still before noon). Prep (3b) and wrap-up (4) do the same, each over its
    // own window (the workday; the wrap-up window).
    // A card asked before the sweep reported the block: holdForAway.
    const noon = atLocal(12, 0, 0, now).getTime();
    this.holdForAway(`plan:${today}`, away, noon);
    // Ignored two days running → back off, like the wrap-up (cardDue). 11-09..11-12: four plan cards expired unanswered.
    if (workday && hour >= dayStart && hour < 12 && !away && this.dueToday("plan:", today)) {
      this.ask({
        kind: "plan",
        key: `plan:${today}`,
        once: true,
        priority: 95,
        prompt: "Morning. What are today's three?",
        context: "Up to three suggested, with why. Search or type to add anything else. Unticked items on today go back to the backlog.",
        options: [
          opt("plan", "Commit to these", { type: "commitPlan" }, "primary"),
          opt("later", "Ask me in 30 min", { type: "snooze", minutes: 30 }, "quiet"),
        ],
      });
    }

    // 3b. Prep: one card for the day's 1-1s and small meetings, after the plan.
    // Asked before noon only, but an open card keeps following the calendar all day (drops started meetings, expires).
    // Ignored two days running → back off (cardDue); an open card still follows the calendar.
    // Not while away. A new card is still asked before noon only (a morning off past noon gets none, like the plan),
    // but an open card's hold window is the workday: a block over lunch holds it (a 15:00 1-1 still wants its
    // brief), one to the end of the day expires it. It follows the calendar again once you're back.
    this.holdForAway(`prep:${today}`, away, atLocal(0, Math.round(dayEnd * 60), 0, now).getTime());
    if (workday && hour >= dayStart && !away && (this.hub.store.openQuestionByKey(`prep:${today}`) || (hour < 12 && this.dueToday("prep:", today)))) this.askPrep(now, today);

    // 4. Wrap-up, once per workday, 90 min before the end of the day. Ignored two days running → back off (cardDue).
    // The journal still flushes on the scheduler's cadence on a skipped day; only the "is this the truth" check is lost.
    // Today's card already exists: ask() won't re-ask it (once), so skip the history query on every later tick.
    // Not while away (11-11: an all-day OOO still got one at 17:30); a short block (creche pickup) only delays it.
    const wrapKey = `wrap:${today}`;
    const wrapEnd = atLocal(0, Math.round((dayEnd + 3) * 60), 0, now).getTime();
    this.holdForAway(wrapKey, away, wrapEnd);
    if (workday && hour >= dayEnd - 1.5 && now.getTime() < wrapEnd && !away && this.dueToday("wrap:", today)) {
      this.ask({
        kind: "wrap",
        key: wrapKey,
        once: true,
        priority: 88,
        prompt: "Wrap up. What actually happened today?",
        context: "Confirm the real state of what you touched. It goes to memory, so tonight's reflection starts from the truth.",
        options: [
          opt("flush", "That's the truth — save it", { type: "flushJournal" }, "primary"),
          opt("later", "Ask me in an hour", { type: "snooze", minutes: 60 }, "quiet"),
        ],
      });
    }
    // 4a. Today's meetings with no notes found: one card beside the wrap-up, not one "X just ended" card each.
    // 11-09..11-12: 6 of 7 answered per-meeting cards were "Nothing new", three tapped within 13 s, none typed.
    // Not backed off with the wrap-up: what it lists rolls into tomorrow's morning card if it isn't asked or answered.
    // Not asked while away, like the wrap-up; an open card still picks up meetings.
    this.askUnrecorded(pending, today, workday && hour >= dayEnd - 1.5 && now.getTime() < wrapEnd && !away, now);

    // 4b. The coaching card's "one thing to try": at its time, ask whether it happened, once per reflection.
    // 10-17..10-19 the reflection kept finding the move hadn't happened, and only guessed why. The answer goes
    // to the journal as "M5 move: … → Done / Hand to an agent / Not today", which nightly-reflect §7 reads.
    this.askCoachMove(now, open);

    // 8. Reflection proposals — the ones that never turn into anything. Before the budget check: they have their own slots.
    const proposals = items
      // A proposal merged into an existing item (proposalOf) counts too, whatever that item's kind or source.
      .filter((i) => i.status === "proposed" && (i.proposalOf || (i.kind === "idea" && i.source.label?.startsWith("Proposals"))))
      // propAhead (reflection High/Medium first, then newest file, then section), then file order. createdAt is the
      // file order. memory sync writes rows top to bottom, so `updated` creeps up in file order, and store.items() is
      // ORDER BY updated DESC: without a tiebreak a day's proposals came out last-first (10-18: #9 and #8 asked, #1 never).
      .sort((a, b) => propAhead(a, b) || a.createdAt.localeCompare(b.createdAt));
    // A card nobody answers doesn't keep its slot: 11-12..11-18 two cards held both slots for six days and no
    // newer reflection's proposal was asked. It yields after PROPOSAL_YIELD_WORKDAYS, or sooner to a newer one.
    // One decision, one card: an open kill card asks the same thing ("Do it — send an agent" or Kill it). 11-12
    // it_mwcrrhjb97ogt got both. Not a candidate in the yield either, so it can't rank a card out of a slot it won't
    // take (an open card of its own still ages out as usual).
    const killing = new Set(open.filter((q) => q.key.startsWith("kill:")).map((q) => q.itemId));
    const askable = proposals.filter((i) => !killing.has(i.id));
    if (this.yieldProposals(askable, now)) open = this.open = store.questions("open");
    // Own slots: only open proposal cards count, never the total budget. Full (the usual case): no lookups here.
    let slots = CAP.proposal - openCount("dispatch", isProposalCard);
    for (const it of askable) {
      if (slots <= 0) break;
      const asked = this.ask({
        kind: "dispatch",
        itemId: it.id,
        key: `proposal:${it.id}`,
        priority: 45,
        prompt: it.title,
        context: `${propSource(it)} ${excerpt(it.detail) ?? ""}`,
        options: [
          opt("go", "Do it — send an agent", { type: "dispatch", action: "work" }, "primary"),
          ...whenOptions(now).slice(1, 2),
          WHEN_OPT,
          opt("no", "Reject", { type: "status", status: "dropped", note: "rejected proposal" }, "danger"),
        ],
        cooldownMin: PROPOSAL_COOLDOWN_MIN,
      });
      if (asked) slots--;
    }

    // Steps 5 and 5b stop on a spent budget themselves; 5c doesn't need one, so the early return waits until after it.
    // 5. Inbox triage — captured but nobody's decided what it is.
    const inbox = items
      .filter((i) => i.status === "inbox")
      .sort((a, b) => Number(b.signals?.pineapple ?? 0) - Number(a.signals?.pineapple ?? 0));
    for (const it of inbox) {
      if (budget <= 0 || openCount("confirm") >= CAP.inbox) break;
      // Something (a check) is already asking about it, with better answers than these.
      if (open.some((q) => q.itemId === it.id)) continue;
      if (busy.has(it.id)) continue;
      // 🍍 means "this should become a ticket" unless it's clearly a message/email.
      const act = it.signals?.pineapple && !["message", "email"].includes(it.kind) ? ACTION_FOR.ticket : actionFor(it);
      if (
        this.ask({
          kind: "confirm",
          itemId: it.id,
          key: `inbox:${it.id}`,
          badge: it.signals?.pineapple ? "🍍 Captured" : `Captured · ${it.source.type}`,
          priority: it.signals?.pineapple ? 82 : 65,
          prompt: it.title,
          context: [it.source.label, it.source.quote ? `“${it.source.quote}”` : ""].filter(Boolean).join(" — "),
          options: [
            ...(act ? [opt("go", act.label, { type: "dispatch", action: act.action }, "primary")] : []),
            opt("today", "Mine, today", { type: "status", status: "today" }, act ? "quiet" : "primary"),
            opt("later", "Mine, later", { type: "status", status: "proposed" }),
            WHEN_OPT,
            // Two drops, two meanings: only "Not real" teaches the transcript sweep it was a false catch
            // (prompts.rejectedTranscriptTitles). "Not mine" asks whose it is (web focus card).
            opt("notmine", "Not mine (someone else's)", { type: "status", status: "dropped", reason: "notMine" }, "danger"),
            opt("notreal", "Not real (didn't happen)", { type: "status", status: "dropped", reason: "notReal" }, "danger"),
          ],
          // An answer that leaves it in inbox (verify, a dispatch that finished without triage) waits before re-asking.
          cooldownMin: 30,
        })
      )
        budget--;
    }

    // 5b. `doing` with nobody on it: no live job, no open question, quiet for 4 work hours. 10-19..10-21 three items
    // sat there: a failed job whose after-card got "Show me the session", and two "I'm on it" taps on due cards.
    for (const it of this.idleDoing(items, busy, now)) {
      if (budget <= 0 || openCount("state", (q) => q.key.startsWith("doing:")) >= CAP.doing) break;
      const since = new Date(it.since);
      const last = it.job?.summary ?? it.job?.error;
      if (
        this.ask({
          kind: "state",
          itemId: it.item.id,
          key: `doing:${it.item.id}`,
          badge: "Still on it?",
          priority: 62,
          prompt: `Still on it? ${it.item.title}`,
          context: [
            `On “doing” since ${since.toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}, with no agent running and nothing asked.`,
            it.job ? `Last agent run ${it.job.status}${last ? `: ${excerpt(last, 200)}` : "."}` : "",
          ].filter(Boolean).join(" "),
          options: [
            opt("done", "Done", { type: "status", status: "done" }, "good"),
            opt("wait", "Waiting on someone", { type: "status", status: "waiting" }),
            opt("today", "Still mine today", { type: "status", status: "today" }, "primary"),
            opt("drop", "Drop it", { type: "status", status: "dropped" }, "danger"),
          ],
          cooldownMin: 24 * 60,
        })
      )
        budget--;
    }

    // 5c. A cmux agent waiting on you (pi has a question open) for 4 work hours. `blocked` counts as busy above, so
    // no other card asks about its item, and the only nudge was a passing notify when it blocked. 12-09..12-11 two
    // jobs sat blocked 30+ hours with no card. Own slots (CAP.blocked), like proposals: it never needs or spends the total
    // budget, so it asks on a full board (12-11: 26 open cards, a budget gate kept it away) and takes no slot from
    // another card. No new one while you're out of office.
    for (const { job, since } of this.longBlocked(items, now)) {
      if (away || openCount("state", (q) => q.key.startsWith("blocked:")) >= CAP.blocked) break;
      const s = new Date(since);
      this.ask({
        kind: "state",
        itemId: job.itemId,
        key: blockedKey(job),
        badge: "Agent waiting",
        priority: 70,
        prompt: `Agent waiting on you: ${job.title}`,
        context: `Waiting for your answer in its cmux tab since ${s.toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}.`,
        options: [
          opt("open", "Open its tab", { type: "focusSession", keep: true, jobId: job.id }, "primary"),
          opt("stop", "Stop it", { type: "stopJob", jobId: job.id }, "danger"),
          opt("later", "Later", { type: "snooze", minutes: 4 * 60 }),
        ],
        cooldownMin: 24 * 60,
      });
    }

    if (budget <= 0) return;

    // 6. Kill dates from the reflection — keep or kill.
    const openKeys = new Set(open.map((q) => q.key));
    for (const it of items) {
      if (budget <= 0 || openCount("state", (q) => q.key.startsWith("kill:")) >= CAP.kill) break;
      const kill = it.signals?.killDate;
      // Scheduled for later ("Extend a week", Scheduled for…): you've answered; ask again once the slot comes.
      // 11-05: "Extend a week" left killDate behind and this card came back the next day.
      if (!kill || ["done", "dropped"].includes(it.status) || slotAhead(it, now)) continue;
      const days = killDays(it, now);
      if (days === undefined) continue;
      // An agent is on it: its report answers keep-or-kill. Held by an out-of-office block: the due card carries
      // "Kill it" when it asks. Its slot's due card, carrying "Kill it", closed as stale: this asks nothing.
      if (busy.has(it.id) || held.has(it.id) || closedSlots.has(it.id)) continue;
      // One decision, one card. An open proposal card already asks do-or-reject (11-05 it_mw470qfbthyrj got both in one
      // tick); an open It's time card carries "Kill it" (syncDueKills).
      if (openKeys.has(`proposal:${it.id}`) || (it.scheduledFor && openKeys.has(`due:${it.id}:${it.scheduledFor}`))) continue;
      // A proposal card that yielded its slot within its cooldown was likely never seen: while the item is still
      // proposed, don't ask Kill it in its place before the kill date has passed. 11-19 proposal:it_mwe701x4nyu98
      // yielded at 23:51 and its kill card asked at 00:00.
      if (days >= 0 && it.status === "proposed" && isProposalItem(it) && this.yieldedLately(it.id, now)) continue;
      // Proposals and work-shaped items: "do it" on this card sends an agent (quickNote picks the dispatch option).
      // 11-12 "do it" on it_mw5m4rjjysw1k's kill card became "Do it today"; no agent ran and the card came back 11-18.
      const work = isProposalItem(it) || actionFor(it)?.action === "work";
      if (
        this.ask({
          kind: "state",
          itemId: it.id,
          key: `kill:${it.id}:${kill}`,
          badge: "Kill date",
          priority: days < 0 ? 78 : 72,
          prompt: it.title,
          context: `${days < 0 ? `Kill date ${kill} has passed` : `Kill date is ${days < 1 ? "today" : "tomorrow"}`} — the reflection set it so this stops carrying over. Keep or kill?`,
          options: [
            KILL_OPT,
            opt("today", "Do it today", { type: "status", status: "today" }, "primary"),
            ...(work ? [opt("go", "Do it — send an agent", { type: "dispatch", action: "work" })] : []),
            opt("done", "It's done", { type: "status", status: "done" }, "good"),
            opt("week", "Extend a week", { type: "schedule", at: atLocal(9, 30, 7, now).toISOString(), label: "a week from now" }),
            WHEN_OPT,
          ],
          cooldownMin: 24 * 60,
        })
      )
        budget--;
    }

    // 7. "State unknown" — the reflection's admission it doesn't know. Ask.
    const unknown = items
      .filter((i) => i.signals?.stateUnknown && ["proposed", "inbox"].includes(i.status))
      .filter((i) => !i.confirmedAt || now.getTime() - Date.parse(i.confirmedAt) > 3 * DAY)
      .sort((a, b) => rank(a) - rank(b) || a.createdAt.localeCompare(b.createdAt));
    for (const it of unknown) {
      if (budget <= 0 || openCount("state", (q) => q.key.startsWith("state:")) >= CAP.state) break;
      // An MR or ticket ref answers the question better than memory can. Hold the card until glab / JIRA has replied.
      const mr = this.landed(it);
      if (mr === "pending") continue;
      if (
        this.ask({
          kind: "state",
          itemId: it.id,
          key: `state:${it.id}`,
          ...(mr ? { badge: landedBadge([mr]) } : {}),
          priority: 60,
          prompt: it.title,
          context: mr ? `${mergedLine(mr)} Probably done.` : `Memory doesn't know where this stands.${it.detail ? ` ${excerpt(it.detail)}` : ""}`,
          options: [
            opt("done", mr ? mergedLabel(mr) : "Done", { type: "status", status: "done", ...(mr ? { note: mergedLine(mr) } : {}) }, mr ? "primary" : "good"),
            opt("today", "Doing it today", { type: "status", status: "today" }, mr ? "quiet" : "primary"),
            opt("wait", "Waiting on someone", { type: "status", status: "waiting" }),
            opt("check", "Check for me", { type: "dispatch", action: "verify" }),
            WHEN_OPT,
            opt("drop", "Drop it", { type: "status", status: "dropped" }, "danger"),
          ],
          cooldownMin: 3 * 24 * 60,
        })
      )
        budget--;
    }

    // 9. Waiting on work whose MRs all merged and tickets are done: one card for all of them, daily, instead of one per item after 3 days.
    const batched = budget > 0 ? this.sweepMergedWaiting(items, now) : this.mergedCardItems();
    if (batched.asked) budget--;

    // 10. Waiting too long.
    // "One by one" on the merged card skips the 3-day wait, until the item is touched.
    const { split } = this.mergedAnswers();
    const overdue = (i: Item) => now.getTime() - Date.parse(i.updatedAt) > 3 * DAY || (split[i.id] !== undefined && i.updatedAt <= split[i.id]!);
    for (const it of items.filter((i) => i.status === "waiting" && overdue(i))) {
      if (budget <= 0 || openCount("state", (q) => q.key.startsWith("wait:") && q.key !== MERGED_KEY) >= CAP.waiting) break;
      if (batched.ids.has(it.id)) continue;
      const mr = this.landed(it);
      if (mr === "pending") continue;
      const waited = `You've been waiting on this for ${Math.round((now.getTime() - Date.parse(it.updatedAt)) / DAY)} days.`;
      if (
        this.ask({
          kind: "state",
          itemId: it.id,
          key: `wait:${it.id}`,
          badge: mr ? landedBadge([mr]) : "Still waiting",
          priority: 50,
          prompt: it.title,
          context: mr ? `${waited} ${mergedLine(mr)}` : waited,
          options: [
            ...(mr ? [opt("done", mergedLabel(mr), { type: "status", status: "done", note: mergedLine(mr) }, "primary")] : []),
            // Nobody named: nothing to chase, so "Resolved" leads (10-24: a bug to fix got a chase job).
            ...(hasPeople(it) ? [opt("chase", "Chase them", { type: "dispatch", action: "reply" }, mr ? "quiet" : "primary")] : []),
            ...(mr ? [] : [opt("done", "Resolved", { type: "status", status: "done" }, hasPeople(it) ? "good" : "primary")]),
            opt("keep", "Keep waiting", { type: "status", status: "waiting" }),
            WHEN_OPT,
          ],
          cooldownMin: 2 * 24 * 60,
        })
      )
        budget--;
    }

    // 11. Blog posts — drafts to review first, then bare ideas. Low priority, never nags.
    const posts = items
      .filter((i) => i.kind === "post" && i.status === "proposed")
      .sort((a, b) => Number(hasDraft(b)) - Number(hasDraft(a)) || b.createdAt.localeCompare(a.createdAt));
    for (const it of posts) {
      if (budget <= 0 || openCount("post") >= CAP.post) break;
      const drafts = [it.post?.wikiDraft, it.post?.siteDraft].filter(Boolean) as string[];
      const { wiki, site } = config.writing;
      const venue = { wiki: wiki.name, site: site.name, both: `${wiki.name} + ${site.name}` }[it.post?.venue ?? "wiki"];
      if (
        this.ask({
          kind: "post",
          itemId: it.id,
          key: `post:${it.id}:${drafts.length ? "draft" : "idea"}`,
          badge: drafts.length ? "Draft to review" : "Post idea",
          priority: drafts.length ? 42 : 38,
          prompt: it.title,
          context: [`**${venue}**`, it.post?.why, excerpt(it.detail, 360), it.post?.gap ? `Gap check: ${it.post.gap}` : ""].filter(Boolean).join(" — "),
          options: drafts.length
            ? [
                opt("read", "Open draft", { type: "open", url: openUrl(drafts[0]!), keep: true }, "primary"),
                ...(drafts[1] ? [opt("read2", "Open public version", { type: "open", url: openUrl(drafts[1]), keep: true })] : []),
                opt("publish", "Publish…", { type: "dispatch", action: "publish" }, "good"),
                opt("revise", "Revise (use the note)", { type: "dispatch", action: "draft" }),
                WHEN_OPT,
                opt("no", "Not for me", { type: "status", status: "dropped", note: "post declined" }, "danger"),
              ]
            : [
                opt("draft", "Draft it", { type: "dispatch", action: "draft" }, "primary"),
                WHEN_OPT,
                opt("no", "Not for me", { type: "status", status: "dropped", note: "post idea declined" }, "danger"),
              ],
          cooldownMin: 4 * 24 * 60,
        })
      )
        budget--;
    }
  }

  private open: Question[] = [];

  /**
   * `doing` items nobody is on: no live job, no open question about it, and DOING_IDLE_MS of work time since the
   * last sign of life (the item's own update, its latest job, its latest answered card). Oldest first.
   */
  private idleDoing(items: Item[], busy: Set<string | undefined>, now: Date) {
    const asked = new Set(this.open.flatMap(cardItemIds));
    const doing = items.filter((i) => i.status === "doing" && !busy.has(i.id) && !asked.has(i.id));
    if (!doing.length) return [];
    const jobs = this.hub.store.jobs(500);
    const out: { item: Item; since: string; job?: Job }[] = [];
    for (const item of doing) {
      const job = jobs.find((j) => j.itemId === item.id); // newest first
      let since = [item.updatedAt, job?.finishedAt ?? job?.startedAt ?? job?.createdAt ?? ""].sort().pop()!;
      for (const q of this.hub.store.answeredForItem(item.id, since)) if (q.answeredAt && q.answeredAt > since) since = q.answeredAt;
      if (workMsBetween(new Date(since), now) >= DOING_IDLE_MS) out.push({ item, since, job });
    }
    return out.sort((a, b) => a.since.localeCompare(b.since));
  }

  /**
   * cmux action jobs blocked for BLOCKED_IDLE_MS of work time, on an open item, oldest first.
   */
  private longBlocked(items: Item[], now: Date) {
    const open = new Set(items.filter(isOpen).map((i) => i.id));
    return this.hub.store
      .liveJobs()
      .filter((j) => j.status === "blocked" && j.kind === "action" && j.surface === "cmux" && j.itemId && open.has(j.itemId))
      .map((job) => ({ job, since: blockedSince(job) }))
      .filter(({ since }) => workMsBetween(new Date(since), now) >= BLOCKED_IDLE_MS)
      .sort((a, b) => a.since.localeCompare(b.since));
  }

  private stillBlocked(key: string) {
    const job = this.hub.store.job(key.split(":")[1] ?? "");
    return job?.status === "blocked" && blockedKey(job) === key;
  }

  private askCoachMove(now: Date, open: Question[]) {
    const c = this.hub.coaching();
    const key = c ? coachKey(c) : undefined;
    // A newer reflection replaced the move: the old card is moot (unanswered is itself the answer §7 reports).
    for (const q of open) if (q.key.startsWith("coach:") && q.key !== key) this.hub.expireQuestion(q.id, "new reflection");
    if (!c || !key) return;
    const due = coachDue(c);
    if (!due || now < due) return;
    // A stale coaching block (the reflection stopped running) shouldn't surface days later.
    if (now.getTime() - due.getTime() > 2 * DAY) return;
    this.ask({ ...coachQuestion(c), key, once: true });
  }

  /**
   * Waiting items whose MRs all merged and JIRA tickets are done, on one card ("N waiting items: their MRs merged"), at most once a day.
   * 10-18: eight items sat in Waiting on MRs merged 10-14/10-15, and the per-item card only fires after 3 days, two at a time.
   * "Keep waiting" remembers those items (per merge date), so the card doesn't come back for them; the per-item card still can.
   * An open card is refreshed as items close on their own, and expires when none are left.
   */
  private sweepMergedWaiting(items: Item[], now: Date): { asked: boolean; ids: Set<string> } {
    const store = this.hub.store;
    const { kept } = this.mergedAnswers();
    const prev = store.openQuestionByKey(MERGED_KEY);
    if (!prev) {
      const last = store.lastAnswered(MERGED_KEY);
      // Answered only: a card that expired because its items moved on (closed elsewhere, left waiting) wasn't seen.
      if (last?.status === "answered" && last.answeredAt && now.getTime() - Date.parse(last.answeredAt) < MERGED_COOLDOWN_MIN * MIN) return { asked: false, ids: new Set() };
    }
    const found: Array<{ it: Item; mr: Landed }> = [];
    let pending = false;
    // On the open recheck card already: one card per item.
    const onRecheck = new Set((store.openQuestionByKey(RECHECK_KEY)?.picks ?? []).map((p) => p.id));
    const openKeys = new Set(store.questions("open").map((q) => q.key));
    for (const it of items) {
      if (it.status !== "waiting" || onRecheck.has(it.id)) continue;
      // A step waits on the merge (armed), or its card is open: "mark done?" would close the item before it runs.
      if (holdsDone(it, openKeys)) continue;
      const mr = this.landed(it);
      if (mr === "pending") pending = true;
      else if (mr && !(kept[it.id] !== undefined && (mr.at ?? "") <= kept[it.id]!)) found.push({ it, mr });
    }
    // Hold until every lookup has landed, so the card doesn't grow one item per tick.
    if (pending) return { asked: false, ids: new Set(mergedIds(prev)) };
    found.sort((a, b) => (a.mr.at ?? "").localeCompare(b.mr.at ?? "") || a.it.createdAt.localeCompare(b.it.createdAt));
    const ids = new Set(found.map((f) => f.it.id));
    if (prev) {
      if (!found.length) this.hub.expireQuestion(prev.id, "nothing left");
      // itemId too: a card drawn before mergedCard() set it (10-22 "chase Omar") heals on the next tick.
      else if (mergedIds(prev).join() !== [...ids].join() || prev.itemId !== mergedCard(found).itemId) {
        Object.assign(prev, mergedCard(found));
        store.putQuestion(prev);
        this.hub.emit({ type: "question", data: prev });
      }
      return { asked: false, ids };
    }
    if (!found.length) return { asked: false, ids };
    return { asked: Boolean(this.ask({ ...mergedCard(found), kind: "state", key: MERGED_KEY })), ids };
  }

  /**
   * "When <ref> lands → run the next step" (next-step.ts). An armed item whose refs have all landed (MR merged and on
   * its target, PR merged, ticket done) gets one card whose "Send an agent" carries the stored prompt, then the step is
   * spent (firedAt). Waits while an agent is on the item: the one that set it may still be running. A lookup that
   * fails or a merge that didn't land never fires. A card, not a silent dispatch: the owner still taps go.
   */
  private nextStepCards(items: Item[], busy: Set<string | undefined>) {
    let spent = false;
    for (const it of items) {
      const next = it.next;
      if (!next || next.firedAt || !isOpen(it) || busy.has(it.id)) continue;
      const probe = nextStepProbe(it, next);
      const l = this.landed(probe);
      if (!l) {
        // A ref closed without merging never lands: spend the step, so it stops holding the merged card back.
        const closed = [...this.mrs.closed(probe), ...this.prs.closed(probe)][0];
        if (closed) {
          this.hub.updateItem(it.id, { next: { ...next, firedAt: new Date().toISOString(), closed } }, { quiet: true });
          this.hub.journal(`Next step won't run, ${closed} closed without merging: ${it.title} — ${next.prompt.slice(0, 160)}`, { itemId: it.id, who: "hq" });
          spent = true;
        }
        continue;
      }
      if (l === "pending") continue;
      const action = next.action ?? "work";
      const landedLine = mergedLine(l);
      const q = this.ask({
        kind: "dispatch",
        itemId: it.id,
        key: nextStepKey(it.id, next),
        once: true,
        badge: "Landed: next step",
        priority: 88,
        prompt: `${landedLine.replace(/\.$/, "")}. Next: ${next.prompt.length > 160 ? `${next.prompt.slice(0, 159)}…` : next.prompt}`,
        context: `${it.title}\nSet ${next.setAt.slice(5, 10)}${next.by ? ` by ${next.by}` : ""}, to run once ${next.refs.join(" ")} landed.${next.prompt.length > 160 ? `\n\nNext step: ${next.prompt}` : ""}`,
        options: [
          opt("go", action === "work" ? "Send an agent" : `Send an agent (${action})`, { type: "dispatch", action, note: `${landedLine} The next step, set when this was handed back: ${next.prompt}` }, "primary"),
          opt("today", "Mine, today", { type: "status", status: "today" }),
          WHEN_OPT,
          opt("skip", "Not needed", { type: "noop" }, "quiet"),
        ],
      });
      // Spent whether this asked or the key was already taken (answered once): never a second card for the same step.
      const key = nextStepKey(it.id, next);
      if (q || this.hub.store.openQuestionByKey(key) || this.hub.store.lastAnswered(key)) {
        this.hub.updateItem(it.id, { next: { ...next, firedAt: new Date().toISOString() } }, { quiet: true });
        this.hub.journal(`Next step due, ${landedLine} ${it.title}`, { itemId: it.id, who: "hq" });
        spent = true;
      }
    }
    return spent;
  }

  /** Items on the open merged-MRs card, when the sweep doesn't run this tick. */
  private mergedCardItems() {
    return { asked: false, ids: new Set(mergedIds(this.hub.store.openQuestionByKey(MERGED_KEY))) };
  }

  /**
   * What the owner said on earlier merged-MRs cards. `kept`: item → when they chose to keep waiting or go one by one
   * (the card skips it unless a newer merge lands). `split`: item → when they asked for one card each (section 10 asks
   * without the 3-day wait until the item is touched). Folds in the latest answer once.
   */
  private mergedAnswers(): { kept: Record<string, string>; split: Record<string, string> } {
    const store = this.hub.store;
    let saved: { kept: Record<string, string>; split: Record<string, string>; seen?: string; seenRecheck?: string } = { kept: {}, split: {} };
    try {
      saved = { ...saved, ...JSON.parse(store.kv(KEPT_KEY) ?? "{}") };
    } catch {}
    const last = store.lastAnswered(MERGED_KEY);
    const keep = last?.answer?.startsWith(KEEP_LABEL);
    const split = last?.answer?.startsWith(SPLIT_LABEL);
    if (last?.status === "answered" && (keep || split) && saved.seen !== last.id) {
      // Everything on the card had merged by the answer; a later merge (a new MR on the item) puts it back on the card.
      const at = last.answeredAt ?? last.createdAt;
      for (const id of mergedIds(last)) {
        saved.kept[id] = at;
        if (split) saved.split[id] = at;
      }
      saved.seen = last.id;
      store.setKv(KEPT_KEY, JSON.stringify(saved));
    }
    // An answered recheck card already showed these items: the merged card skips them too, unless a newer merge lands.
    const re = store.lastAnswered(RECHECK_KEY);
    if (re?.status === "answered" && saved.seenRecheck !== re.id) {
      const at = re.answeredAt ?? re.createdAt;
      for (const p of re.picks ?? []) saved.kept[p.id] = at;
      saved.seenRecheck = re.id;
      store.setKv(KEPT_KEY, JSON.stringify(saved));
    }
    return saved;
  }

  /** "Push 1 hour" taps since local midnight on this item's due prompts (any slot). */
  private pushesToday(itemId: string, now: Date) {
    const since = atLocal(0, 0, 0, now).toISOString();
    return this.hub.store.answeredByPrefix(`due:${itemId}:`, since).filter((q) => q.answer?.startsWith(PUSH_1H)).length;
  }

  /**
   * Due holds kept in kv (DUE_HOLD_KEY), for when the sweep drops a block that has ended. Drops one whose time has
   * come, and one whose block left the list before it ended (cancelled or shortened: the list decides again). A card
   * parked by a dropped hold shows now; a hold that still applies parks it again in the due loop.
   */
  private dueHolds(now: Date): { list: Record<string, DueHold>; blocks: AwayBlock[]; dirty: boolean } {
    const blocks = this.hub.away();
    let list: Record<string, DueHold> = {};
    let dirty = false;
    const raw = this.hub.store.kv(DUE_HOLD_KEY);
    try {
      const v = JSON.parse(raw ?? "{}");
      if (v && typeof v === "object" && !Array.isArray(v)) list = v;
    } catch (e) {
      console.warn(`[work-hq] ${DUE_HOLD_KEY} unreadable, holds dropped: ${(e as Error).message}`);
      dirty = true;
    }
    const t = now.getTime();
    const keep: Record<string, DueHold> = {};
    for (const [k, h] of Object.entries(list)) {
      const until = h && typeof h.until === "string" && typeof h.end === "string" ? Date.parse(h.until) : NaN;
      const live = until > t && (awayMs(h.end) <= t || blocks.some((b) => b.start === h.start && b.end === h.end));
      if (live) keep[k] = h;
      else {
        dirty = true;
        const card = this.hub.store.openQuestionByKey(k);
        if (card?.notBefore === h?.until && until > t) this.hub.park(card, now.toISOString());
      }
    }
    return { list: keep, blocks, dirty };
  }

  /**
   * Today's plan / prep / wrap card asked before the calendar sweep reported the block covering now (a boot tick, an
   * OOO added today). A block that runs to the end of the card's window (`windowEnd`) expires it; one that ends
   * sooner holds it until then (expiring a `once` card would stop it coming back when you do). A hold that ends
   * earlier (a snooze, the previous of back-to-back blocks) moves to the block's end; one already at or past it
   * stays. A block that starts at or after `windowEnd` leaves it alone.
   */
  private holdForAway(key: string, away: AwayBlock | undefined, windowEnd: number) {
    if (!away || awayMs(away.start) >= windowEnd) return;
    const open = this.hub.store.openQuestionByKey(key);
    if (!open) return;
    const end = awayMs(away.end);
    if (end >= windowEnd) this.hub.expireQuestion(open.id, `${OOO_EXPIRY}: ${away.title || "calendar"}`);
    else if (!(open.notBefore && Date.parse(open.notBefore) >= end)) this.hub.park(open, new Date(end).toISOString());
  }

  /**
   * One prep card a day, in the morning plan window: tick the 1-1s and small meetings worth a brief, each tick
   * sends a prep agent. It replaced a card 20 min before each meeting: 17 of 19 expired untouched (10-22
   * proposal; 8 of 8 on 10-20). While open, the list follows the calendar: started meetings drop off, new ones
   * join, and the card goes once nothing's left to prep.
   */
  private askPrep(now: Date, today: string) {
    const key = `prep:${today}`;
    const picks = prepPicks(this.hub.todayEvents(now), now);
    const prev = this.hub.store.openQuestionByKey(key);
    if (prev) {
      if (!picks.length) return this.hub.expireQuestion(prev.id, "meetings started");
      const card = prepCard(picks);
      if (JSON.stringify(prev.picks) === JSON.stringify(card.picks)) return;
      Object.assign(prev, card);
      this.hub.store.putQuestion(prev);
      this.hub.emit({ type: "question", data: prev });
      return;
    }
    if (picks.length) this.ask({ ...prepCard(picks), key, once: true });
  }

  /**
   * May today's daily `<prefix><today>` card be asked? Already asked today (open or closed): yes, ask() dedupes it.
   * Else the back-off over earlier days (cardDue), worked out once per day: a backed-off morning ticks every 30 s.
   */
  private dueToday(prefix: string, today: string) {
    const key = `${prefix}${today}`;
    if (this.hub.store.openQuestionByKey(key) || this.hub.store.lastAnswered(key)) return true;
    let due = this.dueCache.get(key);
    if (due === undefined) {
      due = cardDue(prefix, this.hub.store.closedByPrefix(prefix, 100), today);
      for (const k of this.dueCache.keys()) if (k.startsWith(prefix)) this.dueCache.delete(k);
      this.dueCache.set(key, due);
    }
    return due;
  }

  private ask(q: Omit<Question, "id" | "status" | "createdAt"> & { cooldownMin?: number; once?: boolean }, notify = false) {
    const created = this.hub.ask(q);
    if (created) this.open.push(created);
    if (created && (notify || q.priority >= 80)) {
      this.hub.emit({ type: "notify", data: { title: "Work HQ", body: q.prompt, questionId: created.id } });
    }
    return created;
  }

  /**
   * Today's meetings that ended with nothing scanned (attended, with someone else, past the notes hold when the
   * transcript sweep runs), kept in kv UNRECORDED_KEY so one that ends after the day's card was answered isn't lost. When
   * the day rolls over, the meetings yesterday's card never got an answer for (still open, or never shown) go to
   * `stale`, for the morning card (foldReviews); an open card expires. Returns today's list.
   */
  private unrecordedMeetings(now: Date, stale: StaleMeeting[]): StaleMeeting[] {
    const store = this.hub.store;
    const today = localDate(now);
    let prev = readUnrecorded(this.hub);
    if (prev && prev.day !== today) {
      const card = store.openQuestionByKey(eodKey(prev.day));
      // Still open: all of the day's list goes on (its card's list is a subset). Answered or closed: what wasn't on it.
      const shown = card ? [] : (readMeetings(this.hub, eodKey(prev.day)) ?? []);
      if (card) this.hub.expireQuestion(card.id, "day moved on");
      stale.push(...prev.meetings.filter((m) => !shown.some((s) => sameMeeting(s, m))));
      prev = undefined;
    }
    const seen = prev?.meetings ?? [];
    const add: StaleMeeting[] = [];
    const hold = sweepOn("transcripts") ? REVIEW_HOLD_MIN * MIN : 0;
    for (const ev of this.hub.todayEvents(now)) {
      if (ev.response === "declined") continue;
      // Inside an out-of-office block: you weren't there (hub.missedAway). One reported later: hub.setAway drops it.
      if (this.hub.missedAway(ev)) continue;
      // Only you on the invite (e.g. a personal block mirrored from a personal address): not a meeting.
      if (ev.attendees?.length && ev.attendees.every((a) => isOwner(a))) continue;
      if (!reviewable(ev)) continue;
      const end = Date.parse(ev.end);
      // Wait out the last notes-sweep window (NOTES_WINDOWS_MIN): a scan that finds the notes keeps it off the card.
      if (!(end + hold <= now.getTime()) || localDate(new Date(ev.start)) !== today) continue;
      const m: StaleMeeting = { title: ev.title, day: today, start: ev.start, end: ev.end, eventId: ev.id };
      if (seen.some((s) => sameMeeting(s, m)) || add.some((s) => sameMeeting(s, m)) || this.hub.wasScanned(ev)) continue;
      // Its own "X just ended" card (asked before this card replaced it) has it, open or answered.
      if (store.openQuestionByKey(`review:${ev.id}`) || store.lastAnswered(`review:${ev.id}`)) continue;
      // You said what came out of it on its row (web Timeline): answered already.
      if (this.hub.wasReviewed(ev)) continue;
      add.push(m);
    }
    const meetings = [...seen, ...add].sort((a, b) => (a.start ?? a.day).localeCompare(b.start ?? b.day));
    if (add.length || !prev) store.setKv(UNRECORDED_KEY, JSON.stringify({ day: today, meetings }));
    return meetings;
  }

  /**
   * The end-of-day card for `pending` (unrecordedMeetings), key reviews:eod:<day>. Asked while `due` (the wrap-up's
   * window) until answered once that day; an open card picks up meetings that end later. Transcript scans take meetings off it
   * (pruneReviews), like the morning card.
   */
  private askUnrecorded(pending: StaleMeeting[], today: string, due: boolean, now: Date) {
    const key = eodKey(today);
    const unread = pending.filter((m) => !m.start || !this.hub.wasScanned({ title: m.title, start: m.start }));
    const card = this.hub.store.openQuestionByKey(key);
    if (card) {
      const on = readMeetings(this.hub, key);
      if (!on) return; // unreadable list: leave the card as it is
      const more = unread.filter((m) => !on.some((s) => sameMeeting(s, m)));
      if (more.length) redrawReviews(this.hub, card, [...on, ...more].sort((a, b) => (a.start ?? a.day).localeCompare(b.start ?? b.day)), now);
      return;
    }
    // Answered: once a day. Closed by a scan (every meeting on it read): a later meeting asks again.
    if (!due || !unread.length || this.hub.store.lastAnswered(key)?.status === "answered") return;
    const q = this.ask({ ...reviewDigest(unread, now, this.hub.sweepWindows()), key });
    if (q) this.hub.store.setKv(key, JSON.stringify(unread));
  }

  /**
   * Fold "X just ended" cards from earlier days into one card. Nine in ten of these got "Nothing new"
   * in a bulk clear the next morning (10-15), but a few caught real commitments — so keep one question
   * with the titles and the typed-input path, instead of one tap per meeting. An earlier day's morning card still
   * open joins it ("Earlier meetings (n)"), so unanswered days never stack up as one card each.
   */
  private foldReviews(stale: StaleMeeting[], now: Date) {
    const today = localDate(now);
    const key = `${REVIEWS_PREFIX}${today}`;
    // Earlier days' morning cards still open go onto today's: one card, not one per unanswered day (12-02..12-05 sat
    // open side by side until a bulk "Nothing new" on 12-07). Not the end-of-day cards (reviews:eod:, unrecordedMeetings
    // hands those over), not a snoozed card or one being read, not one whose list is unreadable.
    const earlier = this.hub.store
      .questions("open")
      .filter((q) => q.kind === "review" && EARLIER_REVIEWS.test(q.key) && q.key < key && !deferred(q, now) && !this.hub.isReading(q.id))
      .map((q) => ({ q, meetings: readMeetings(this.hub, q.key) }))
      .filter((c): c is { q: Question; meetings: StaleMeeting[] } => Boolean(c.meetings));
    const prev = this.hub.store.openQuestionByKey(key);
    const own = prev && readMeetings(this.hub, key);
    // Today's card is being read, or its list is unreadable: merge nothing into it this tick (the earlier cards stay).
    if (prev && (!own || this.hub.isReading(prev.id))) earlier.length = 0;
    // A sweep already read its notes (after the day rolled over, before this tick): nothing to ask about it.
    const fresh = stale.filter((m) => !m.start || !this.hub.wasScanned({ title: m.title, start: m.start }));
    // Nothing new and nothing to merge: no earlier card, or one earlier card and no card today (it is the one card).
    if (!fresh.length && earlier.length < (prev ? 1 : 2)) return;
    const seen = [...(own || []), ...earlier.flatMap((c) => c.meetings)];
    for (const c of earlier) this.hub.expireQuestion(c.q.id, "folded into today's card");
    // Chronological, not the order the open questions came back in (ORDER BY updated ties within a ms).
    const meetings = [...seen, ...fresh]
      .filter((m, i, all) => all.findIndex((x) => x.title === m.title && x.day === m.day) === i)
      .sort((a, b) => (a.start ?? a.day).localeCompare(b.start ?? b.day));
    if (prev) return redrawReviews(this.hub, prev, meetings, now);
    if (!meetings.length) return;
    this.hub.store.setKv(key, JSON.stringify(meetings));
    const q = reviewDigest(meetings, now, this.hub.sweepWindows());
    const [h] = config.sweeps.workHours;
    const start = atLocal(Math.floor(h), Math.round((h % 1) * 60), 0, now);
    this.ask({ ...q, key, ...(now < start ? { notBefore: start.toISOString() } : {}) });
  }

  /**
   * Cards older than STALE_WORKDAYS go on one card: tick the ones to close, close them all, or keep them. The
   * cards themselves stay open (an agent's question or a due slot keeps its buttons), they just stop counting
   * against the total (the budget in `tick`). "Keep them" remembers those cards, so the next stale card lists only new ones.
   * An open stale card follows the board: cards closed elsewhere drop off, newly stale ones join, it goes when
   * none are left, at any hour. A new one waits for `workTime` (a workday, inside work hours, no out-of-office block):
   * 11-04 22:19, 11-10 23:45 and three weekend cards (11-14/15) went unanswered. Returns whether it asked a new card.
   */
  private foldStale(open: Question[], old: number, now: Date, workTime: boolean): boolean {
    const store = this.hub.store;
    const kept = this.staleKept(open);
    const cards = open
      .filter((q) => isStale(q, old) && !deferred(q, now) && !kept.has(q.id))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const prev = store.openQuestionByKey(STALE_KEY);
    if (prev) {
      if (!cards.length) this.hub.expireQuestion(prev.id, "nothing left");
      else {
        const next = staleCard(cards);
        if ((prev.picks ?? []).map((p) => p.id).join() === next.picks.map((p) => p.id).join() && prev.prompt === next.prompt) return false;
        Object.assign(prev, next);
        store.putQuestion(prev);
        this.hub.emit({ type: "question", data: prev });
      }
      return false;
    }
    if (!cards.length || !workTime) return false;
    return Boolean(this.ask({ ...staleCard(cards), key: STALE_KEY, cooldownMin: STALE_COOLDOWN_MIN }));
  }

  /** Cards a "Keep them" answer on the stale card kept, still open. Folds in the latest answer once. */
  private staleKept(open: Question[]): Set<string> {
    const store = this.hub.store;
    let saved: { ids: string[]; seen?: string } = { ids: [] };
    try {
      saved = { ...saved, ...JSON.parse(store.kv(STALE_KEPT_KEY) ?? "{}") };
    } catch {}
    const openIds = new Set(open.map((q) => q.id));
    const last = store.lastAnswered(STALE_KEY);
    let ids = saved.ids.filter((id) => openIds.has(id));
    let dirty = ids.length !== saved.ids.length;
    if (last?.status === "answered" && last.answer?.startsWith(STALE_KEEP_LABEL) && saved.seen !== last.id) {
      ids = [...new Set([...ids, ...(last.picks ?? []).map((p) => p.id).filter((id) => openIds.has(id))])];
      saved.seen = last.id;
      dirty = true;
    }
    if (dirty) store.setKv(STALE_KEPT_KEY, JSON.stringify({ ids, seen: saved.seen }));
    return new Set(ids);
  }

  /**
   * Agent cards on an item whose links have all landed (every MR / PR merged, every ticket done) are about work
   * that's finished, whoever merged it: close them, and put the item on the merged card (it goes to `waiting`, the
   * merged card's lane) so the owner confirms "done" with one tap. Unless another agent card stays open on it: then
   * the item stays in its lane, on the board where the owner sees it. 10-23: 10 of 13 "Agent asks" cards asked to merge
   * PRs that had merged hours before; the job that merged them never touched the items.
   * Skipped: items an agent is on (it will report), cards that wait for the merge ("When #137 merges, …"), cards
   * asked after the last merge (they're about the next step), and cards that name an unlanded ref or ask for work
   * after the merge ("…and deploy"). The Boss check covers those.
   */
  private expireLanded(open: Question[], items: Item[]) {
    const byId = new Map(items.map((i) => [i.id, i]));
    const busy = new Set(this.hub.store.liveJobs().map((j) => j.itemId).filter(Boolean));
    // A Draft ready card is text to read, not work a merge settles.
    const cards = open.filter((q) => isAgentCard(q) && q.itemId && !followsMerge(q) && !q.key.startsWith("agent:draft:"));
    const done = new Map<string, Landed>();
    for (const q of cards) {
      const it = byId.get(q.itemId!);
      if (!it || !isOpen(it) || busy.has(it.id)) continue;
      const l = done.get(it.id) ?? this.landed(it);
      if (!l || l === "pending") continue;
      // Asked after the last merge: the agent knew, so it's about what comes next ("#150 merged. Now what?").
      // No landing date (some JIRA workflows): can't tell, leave it. Parsed: GitHub drops the milliseconds.
      if (!l.at || Date.parse(q.createdAt) >= Date.parse(l.at)) continue;
      if (!settledByLanding(q, l)) continue;
      done.set(it.id, l);
      this.hub.expireQuestion(q.id, `landed: ${mergedLine(l)}`);
    }
    const left = new Set(this.hub.store.questions("open").filter(isAgentCard).map((q) => q.itemId));
    for (const [id, l] of done) {
      const it = byId.get(id)!;
      // A scheduled item keeps its slot: its due card will ask then. An agent card still open on it (a deploy ask)
      // keeps it where it is too: "Done" on the merged card would close that card unanswered.
      if (it.status !== "waiting" && it.status !== "scheduled" && !left.has(id)) this.hub.updateItem(id, { status: "waiting" });
      this.hub.journal(`Closed agent cards, everything it links landed: ${it.title} — ${mergedLine(l)}`, { itemId: id, who: "hq" });
    }
    return done.size > 0;
  }

  /** The recheck card follows the board: items closed elsewhere drop off, and it goes once none are left. */
  private pruneRecheck(q: Question, byId: Map<string, Item>) {
    const keep = (q.picks ?? []).filter((p) => {
      const it = byId.get(p.id);
      return it && isOpen(it);
    });
    if (keep.length === (q.picks ?? []).length) return;
    if (!keep.length) return this.hub.expireQuestion(q.id, "nothing left");
    const n = keep.length;
    Object.assign(q, {
      picks: keep,
      prompt: n === 1 ? `Everything this links to has landed: ${keep[0]!.label}. Done?` : `${n} open items: everything they link to has landed. Which are done?`,
      context: `${(q.context ?? "").split("\n")[0]}\n${keep.map((p) => `- ${p.label} (${p.hint})`).join("\n")}`,
      options: q.options.map((o) => (o.id === "all" ? { ...o, label: n === 1 ? "Mark it done" : `Mark all ${n} done` } : o)),
    });
    this.hub.store.putQuestion(q);
    this.hub.emit({ type: "question", data: q });
  }

  /** The item's proposal card last closed by yielding its slot, within the proposal cooldown. */
  private yieldedLately(itemId: string, now: Date) {
    const last = this.hub.store.lastAnswered(`proposal:${itemId}`);
    const at = last?.answer === YIELDED ? last.answeredAt : undefined;
    return Boolean(at) && now.getTime() - Date.parse(at ?? "") < PROPOSAL_COOLDOWN_MIN * 60_000;
  }

  /**
   * Open proposal cards give their slot up ('yielded'; the item stays proposed and is asked again after the card's
   * cooldown, like an answer):
   * - Age: shown PROPOSAL_YIELD_WORKDAYS ago with no answer. Shown = the latest of createdAt, a past notBefore (a
   *   snooze, a note read or a batch defer parks the card and restarts the clock), moved on to the first work-hours
   *   moment (a card asked at 01:06 starts at dayStart), plus the time spent away since then. Not while you're away.
   * - Newer: the slots should hold the CAP.proposal best proposals that can be asked, in fill order (propAhead:
   *   reflection High/Medium before Low and Learn, then newest date, then High, Medium, Low, other). A card ranked out by an askable proposal strictly ahead of it yields; on an exact
   *   tie the card stays, so nothing churns. A free slot is used first: a card only yields when the others don't fit.
   * Left alone: a card parked now (notBefore ahead), one whose typed note is being read, and, for the newer rule, one
   * whose item is no longer a proposal (it has no date to rank by). They still hold their slots. Returns how many closed.
   */
  private yieldProposals(proposals: Item[], now: Date) {
    const cards = this.open.filter((q) => q.kind === "dispatch" && isProposalCard(q));
    if (!cards.length) return 0;
    const movable = (q: Question) => !deferred(q, now) && !this.hub.isReading(q.id);
    const byId = new Map(proposals.map((i) => [i.id, i]));
    const before = workdaysAgo(PROPOSAL_YIELD_WORKDAYS, now).getTime();
    // Time away since the card was shown doesn't count: a week off adds a week, a 45-min creche pickup adds 45 min
    // (restarting the clock at each block's end meant a daily pickup kept every card from ever ageing out).
    // Overlapping blocks (a school run inside a day off, one event on two calendars) count once. Only the blocks the
    // calendar sweep still lists (today on) are known: a multi-day OOO that ended before today no longer adds anything.
    const blocks = this.hub
      .away()
      .map((b) => [awayMs(b.start), Math.min(awayMs(b.end), now.getTime())] as const)
      .filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && s < e)
      .sort((a, b) => a[0] - b[0]);
    // The age clock's start: the first work-hours moment it was shown, pushed forward by the time away since then.
    const ageFrom = (q: Question) => {
      const from = workStart(Math.max(Date.parse(q.createdAt), q.notBefore ? Date.parse(q.notBefore) : 0), config.sweeps.workHours);
      let gone = 0;
      let upTo = from;
      for (const [s, e] of blocks) {
        const start = Math.max(s, upTo);
        if (e > start) (gone += e - start), (upTo = e);
      }
      return from + gone;
    };
    const away = Boolean(this.hub.awayAt(now));
    let closed = 0;
    const left: Question[] = [];
    for (const q of cards) {
      if (!away && movable(q) && ageFrom(q) < before) {
        this.hub.expireQuestion(q.id, YIELDED);
        closed++;
      } else left.push(q);
    }
    // Cards the newer rule can rank; the rest keep their slots whatever happens.
    const ranked = left
      .filter((q) => movable(q) && q.itemId && byId.has(q.itemId))
      .map((q) => ({ q: q as Question | undefined, it: byId.get(q.itemId!)! }));
    if (!ranked.length) return closed;
    const room = CAP.proposal - (left.length - ranked.length);
    // Fill order without its last key (file order only orders same-section proposals: never worth a yield).
    const ahead = propAhead;
    const worst = ranked.reduce((m, r) => (ahead(m, r.it) < 0 ? r.it : m), ranked[0]!.it);
    // Only proposals strictly ahead of the worst card can rank one out, and at most `room` of them fit: the usual
    // board (High/Medium cards from the newest reflection) stops at the first comparison, with no cooldown lookups.
    // A Low or Learn card as the worst looks up each High/Medium proposal ahead of it until `room` fit: a handful,
    // since kill dates clear proposals within about a week.
    const carded = new Set(cards.map((q) => q.itemId));
    const better: Item[] = [];
    for (const it of proposals) {
      if (better.length >= room) break;
      if (ahead(it, worst) >= 0) break; // fill order: nothing after this is ahead of it either
      if (carded.has(it.id) || this.hub.onCooldown(`proposal:${it.id}`, PROPOSAL_COOLDOWN_MIN)) continue;
      better.push(it);
    }
    if (!better.length) return closed;
    // Top `room` in fill order, a card before a candidate on an exact tie; cards below the cut yield.
    const all = [...ranked, ...better.map((it) => ({ q: undefined, it }))];
    all.sort((a, b) => ahead(a.it, b.it) || Number(!a.q) - Number(!b.q));
    for (const { q } of all.slice(room)) {
      if (!q) continue;
      this.hub.expireQuestion(q.id, YIELDED);
      closed++;
    }
    return closed;
  }

  /**
   * An open It's time card carries "Kill it" while the item's kill date is due (not added while an agent is on the
   * item; one already there stays; no change while a typed note on it is being read), and stands in for the kill card
   * then: a due card asked before the date gets it, one whose date moved later (a keep, a memory re-import) loses it,
   * and an open kill card beside it closes once it has the button. A kill date moved inside the window re-stamps it (killOpt). 11-11..11-18 it_mvryad2y4u8nl had its due and kill cards open side by side.
   * Returns how many kill cards it closed.
   */
  private syncDueKills(items: Item[], busy: Set<string | undefined>, now: Date) {
    const byId = new Map(items.map((i) => [i.id, i]));
    let closed = 0;
    for (const q of this.open) {
      const it = q.key.startsWith("due:") && q.itemId ? byId.get(q.itemId) : undefined;
      if (!it || q.key !== `due:${it.id}:${it.scheduledFor}`) continue;
      // An agent on it answers keep-or-kill in its report: don't add the button meanwhile (one already there stays).
      const due = killDays(it, now) !== undefined && (dueKills(q) || !busy.has(it.id));
      // A typed note being read picks from these buttons: leave them until the next tick.
      // A kill date moved inside the window re-stamps the button, so a stale close knows which date it answered.
      const restamp = due && dueKills(q) && carriedKill(q) !== it.signals?.killDate;
      if ((due !== dueKills(q) || restamp) && !this.hub.isReading(q.id)) {
        // Same place the slot's own card puts it: last.
        const rest = q.options.filter((o) => o.id !== KILL_OPT.id);
        q.options = due ? [...rest, killOpt(it.signals?.killDate)] : rest;
        this.hub.reviseOptions(q.id, q.options);
      }
      // Only once it carries the button and shows: a due card parked for later (an out-of-office hold) would hide the
      // decision, so the kill card stays until then. The store's copy: the due loop above may have just parked it.
      if (!due || !dueKills(q) || deferred(this.hub.store.question(q.id) ?? q, now)) continue;
      for (const k of this.open) {
        if (k.itemId !== it.id || !k.key.startsWith("kill:") || this.hub.isReading(k.id)) continue;
        this.hub.expireQuestion(k.id, "on It's time");
        closed++;
      }
    }
    return closed;
  }

  /** Close questions whose item moved on without them. Returns the meeting-ended cards it closed as stale. */
  private expireMoot(open: Question[], items: Item[], now: Date) {
    const byId = new Map(items.map((i) => [i.id, i]));
    const today = localDate(now);
    const stale: StaleMeeting[] = [];
    for (const q of open) {
      const it = q.itemId ? byId.get(q.itemId) : undefined;
      // An agent's question asked about the item after it closed (Question.askedClosed) is the point, not moot.
      if (q.itemId && (!it || (!isOpen(it) && !q.askedClosed))) this.hub.expireQuestion(q.id, "moot");
      // Kept on its closed item: no rule about the item's state applies to it (an agent key may start "doing:" or "due:").
      else if (q.askedClosed && it && !isOpen(it)) continue;
      // Rescheduled (or started / un-scheduled) since this was asked: the old slot's prompt is stale.
      else if (q.key.startsWith("due:") && it && (it.status !== "scheduled" || q.key !== `due:${it.id}:${it.scheduledFor}`)) this.hub.expireQuestion(q.id, "rescheduled");
      // A kill card still open when the item got a later slot some other way: it asks again at the slot.
      else if (q.key.startsWith("kill:") && it && slotAhead(it, now)) this.hub.expireQuestion(q.id, "rescheduled");
      // Kept on another card ("I'm on it", a push, an agent): the kill date moved (Hub.keepKill), this card's date is old.
      else if (q.key.startsWith("kill:") && it && q.key !== `kill:${it.id}:${it.signals?.killDate}`) this.hub.expireQuestion(q.id, "kill date moved");
      // "Still on it?" once it's off `doing` (answered elsewhere, re-dispatched) or an agent picked it up again.
      else if (q.key.startsWith("doing:") && it && (it.status !== "doing" || this.hub.store.liveJobs().some((j) => j.itemId === it.id))) this.hub.expireQuestion(q.id, "moved on");
      // "Agent waiting on you" once that agent runs again, finishes or is stopped.
      // Blocked again since (a new blockedAt): this card is for the old wait, the next tick asks about the new one.
      else if (q.key.startsWith("blocked:") && !this.stillBlocked(q.key)) this.hub.expireQuestion(q.id, "moved on");
      // The one-item merged card is that item's card now (it blocks its other prompts): gone once it's off `waiting`.
      else if (q.key === MERGED_KEY && it && it.status !== "waiting") this.hub.expireQuestion(q.id, "moved on");
      else if (q.key === RECHECK_KEY) this.pruneRecheck(q, byId);
      else if (isFoldCard(q)) pruneFold(this.hub, q);
      else if (q.kind === "confirm" && it && it.status !== "inbox") this.hub.expireQuestion(q.id, "triaged");
      else if (q.kind === "post" && it && q.key.endsWith(":idea") && hasDraft(it)) this.hub.expireQuestion(q.id, "drafted");
      else if (q.kind === "prep" && q.eventId && this.startedAgo(q.eventId, now) > 10 * MIN) this.hub.expireQuestion(q.id, "meeting started");
      // Yesterday's morning prep card (and any per-meeting card left from before it, which has an eventId).
      else if (q.kind === "prep" && !q.eventId && q.key !== `prep:${today}`) this.hub.expireQuestion(q.id, "day moved on");
      else if (q.kind === "plan" && now.getHours() >= 14) this.hub.expireQuestion(q.id, "day moved on");
      // A snoozed wrap/plan keeps its old key; once the date rolls over it's a stale duplicate.
      else if ((q.kind === "wrap" || q.kind === "plan") && q.key !== `${q.kind}:${localDate(now)}`) this.hub.expireQuestion(q.id, "day moved on");
      // A meeting from an earlier day: fold it into the one morning card (foldReviews).
      else if (q.kind === "review" && q.eventId) {
        const ev = this.hub.store.events().find((e) => e.id === q.eventId);
        const start = new Date(ev?.start ?? q.createdAt);
        const day = localDate(start);
        // Asked today, event gone from today's sync: it moved or was cancelled (10-19: a 1-1 moved to a new
        // series and the old instance's card sat next to the real one). Past days' events are never re-synced,
        // so an earlier card without its event still folds.
        if (!ev && day >= today) {
          this.hub.expireQuestion(q.id, "event removed");
          continue;
        }
        if (day >= today) continue;
        this.hub.expireQuestion(q.id, "day moved on");
        stale.push({ title: ev?.title ?? q.prompt.replace(/ just ended\. Anything you committed to\?$/, ""), day, start: start.toISOString(), ...(ev?.end ? { end: ev.end } : {}) });
      }
    }
    return stale;
  }

  private startedAgo(eventId: string, now: Date) {
    const ev: CalendarEvent | undefined = this.hub.todayEvents(now).find((e) => e.id === eventId);
    return ev ? now.getTime() - Date.parse(ev.start) : Infinity;
  }
}

export const coachKey = (c: Pick<Coaching, "date">) => `coach:${c.date}`;

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/**
 * When to ask about the move. Day: an explicit MM-DD in `when` ("Tue 10-20"), else a weekday name
 * ("Thursday", "Monday") after the reflection's date, else the next workday after it ("tomorrow").
 * Time: the last HH:MM in `when` ("before the 10:30 interview" → 10:30, "09:30–09:45" → 09:45), else 09:30.
 */
export function coachDue(c: Pick<Coaching, "date" | "when">): Date | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(c.date);
  if (!m) return undefined;
  const base = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12);
  const when = c.when ?? "";
  const times = [...when.matchAll(/\b([01]?\d|2[0-3]):([0-5]\d)\b/g)];
  const [h, min] = times.length ? [Number(times.at(-1)![1]), Number(times.at(-1)![2])] : [9, 30];
  let day: Date | undefined;
  // Strip times first so "09:30–09:45" can't read as a date.
  const md = /\b(\d{2})-(\d{2})\b/.exec(when.replace(/\b\d{1,2}:\d{2}\b/g, ""));
  if (md && Number(md[1]) >= 1 && Number(md[1]) <= 12) {
    day = new Date(base.getFullYear(), Number(md[1]) - 1, Number(md[2]), 12);
    if (day < base) day.setFullYear(day.getFullYear() + 1); // a December reflection about "01-04"
  } else {
    const wd = WEEKDAYS.findIndex((w) => new RegExp(`\\b${w}`, "i").test(when.replace(/\btomorrow\b/gi, "")));
    day = new Date(base);
    do day.setDate(day.getDate() + 1);
    while (wd >= 0 ? day.getDay() !== wd : day.getDay() === 0 || day.getDay() === 6);
  }
  day.setHours(h, min, 0, 0);
  return day;
}

/** "Spend ten minutes on the two things only you can do": the move's first line, plain, first sentence. */
export function coachShort(move: string) {
  const first = move.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  const s = plain(first.replace(/^(?:[-*]|\d+\.)\s+/, ""))
    .split(/(?<=[a-z0-9)\]])[.:]\s/i)[0]!
    .replace(/[.:]$/, "");
  return s.length > 140 ? s.slice(0, 140).replace(/\s+\S*$/, "") + "…" : s;
}

/** The card. Done / Not today only journal; "Hand to an agent" also makes an item for the move (Hub.applyEffect). */
export function coachQuestion(c: Pick<Coaching, "date" | "when" | "move">) {
  return {
    kind: "state" as const,
    badge: "M5 move",
    priority: 85,
    prompt: `M5 move: ${coachShort(c.move)}. Did it happen?`,
    context: `The ${c.date.slice(5)} reflection's one thing to try${c.when ? ` (${c.when})` : ""}:\n${c.move}\n\nYour answer goes to the journal, so tonight's reflection starts from what happened. Partly? Pick one and add a note.`,
    options: [
      opt("done", "Done", { type: "noop" }, "good"),
      opt("agent", "Hand to an agent", { type: "dispatch", action: "work", note: `The M5 "one thing to try" from the ${c.date} reflection. Do what an agent can (drafts, lookups, booking), and hand back what only the owner can send:\n${c.move}` }, "primary"),
      opt("not", "Not today", { type: "noop" }, "quiet"),
    ],
  };
}

/**
 * Today's meetings worth a prep brief, still to start: 1-1s and 2–4 person meetings you haven't declined, not
 * holds (0–1 attendees) or personal blocks (only you). Chronological.
 */
export function prepPicks(events: CalendarEvent[], now: Date): QuestionPick[] {
  return events
    .filter((ev) => {
      if (ev.response === "declined") return false;
      if (ev.attendees?.length && ev.attendees.every((a) => isOwner(a))) return false;
      const n = ev.attendees?.length ?? 0;
      return (ev.oneOnOne || (n >= 2 && n <= 4)) && Date.parse(ev.start) - now.getTime() > 2 * MIN;
    })
    .sort((a, b) => a.start.localeCompare(b.start))
    .map((ev) => {
      const who = (ev.attendees ?? []).filter((a) => !isOwner(a)).map((a) => a.split("@")[0]!);
      return { id: ev.id, label: `${fmt(new Date(ev.start))} · ${ev.title}`, ...(who.length ? { hint: who.slice(0, 4).join(", ") } : {}) };
    });
}

/** The morning prep card. Card only, no desktop ping (priority < 80): 41 pings to 09-25..10-16, 37 expired. */
export function prepCard(picks: QuestionPick[]) {
  const n = picks.length;
  return {
    kind: "prep" as const,
    badge: "Today's prep",
    priority: 75,
    prompt: `${n} ${n === 1 ? "meeting" : "1-1s and small meetings"} today. Any worth a brief?`,
    // The list is in the context too, so a typed note ("prep Kevin and Kuba") reads against it.
    context: `Tick the ones to prep. Each sends an agent for a brief.\n${picks.map((p) => `- ${p.label}${p.hint ? ` (${p.hint})` : ""}`).join("\n")}`,
    picks,
    options: [
      opt("prep", "Prep the ticked ones", { type: "prepMeetings" }, "primary"),
      opt("no", "None today", { type: "noop" }, "quiet"),
    ],
  };
}

/** The end-of-day card's key (and its meeting list's kv key). REVIEWS_PREFIX, so scans prune it and notes carry the list. */
export const eodKey = (day: string) => `${REVIEWS_PREFIX}eod:${day}`;
/** A morning card's key, reviews:<day> (not reviews:eod:<day>). */
const EARLIER_REVIEWS = new RegExp(`^${REVIEWS_PREFIX}\\d{4}-\\d{2}-\\d{2}$`);
const sameMeeting = (a: StaleMeeting, b: StaleMeeting) => a.title === b.title && a.day === b.day && (a.start ?? "") === (b.start ?? "");

function readUnrecorded(hub: Hub): { day: string; meetings: StaleMeeting[] } | undefined {
  try {
    const v = JSON.parse(hub.store.kv(UNRECORDED_KEY) || "null");
    if (!v || typeof v.day !== "string" || !Array.isArray(v.meetings)) return undefined;
    return { day: v.day, meetings: v.meetings.filter((m: StaleMeeting) => m && typeof m.title === "string" && typeof m.day === "string") };
  } catch {
    return undefined;
  }
}

/** What a review card's typed note goes to triage with: the question, plus the meeting list for a folded card. */
export function reviewUtterance(q: Pick<Question, "prompt" | "key" | "context">, note: string) {
  return [q.prompt, q.key.startsWith(REVIEWS_PREFIX) ? q.context : "", note].filter(Boolean).join("\n");
}

const PUSH_1H = "Push 1 hour";

/**
 * Should today's daily card (`wrap:`, `plan:`, `prep:` + date) be asked? `closed`: closed `<prefix><date>` questions,
 * any order (the caller passes the 100 most recently closed; only the trailing run of ignored days matters). Keys
 * that aren't `<prefix>YYYY-MM-DD` are skipped (pre-10-26 per-meeting `prep:<eventId>` cards). A card expired by an
 * out-of-office block wasn't ignored: that day doesn't count either way. A day counts as answered when one of its
 * cards got a real answer: a bare "Ask me in an hour" whose follow-up then expired is still an ignored day, but a
 * snooze with typed text counts (deliberate: he wrote something, so he's reading the card). One ignored day is forgiven (busy).
 * An OOO-expired card drops its day even after an earlier bare snooze that day. Two in a row: wait 2 calendar days after the last card; three or more: 4 (a Thursday miss skips to Monday).
 * An answer resets it to daily. 10-26..10-30 every card expired unanswered; with this, that week asks 10-26, 10-27
 * and 10-29 only, and 11-02 (answered) still gets its card. Plan and prep got it 11-12: plan answered 1 of 6 days
 * that week, prep 58 of 68 unanswered since September.
 */
export function cardDue(prefix: string, closed: Pick<Question, "key" | "status" | "answer" | "options">[], today: string) {
  const days = new Map<string, boolean>();
  const away = new Set<string>();
  for (const q of closed) {
    const day = q.key.slice(prefix.length);
    if (!q.key.startsWith(prefix) || !/^\d{4}-\d{2}-\d{2}$/.test(day) || day >= today) continue;
    // Expired because you were out of office: not an ignored day, even after an earlier bare snooze that day.
    if (q.status === "expired" && q.answer?.startsWith(OOO_EXPIRY)) {
      away.add(day);
      continue;
    }
    const snoozed = q.options.some((o) => o.effect.type === "snooze" && o.label === q.answer);
    days.set(day, (days.get(day) ?? false) || (q.status === "answered" && !snoozed));
  }
  for (const day of away) if (!days.get(day)) days.delete(day);
  const past = [...days].sort(([a], [b]) => b.localeCompare(a));
  let ignored = 0;
  while (ignored < past.length && !past[ignored]![1]) ignored++;
  if (ignored < 2) return true;
  const gap = ignored === 2 ? 2 : 4;
  return (Date.parse(today) - Date.parse(past[0]![0])) / DAY >= gap;
}

/** Next workday at 09:30: tomorrow, or Monday from Friday/the weekend. */
export const nextWorkMorning = (now: Date) => nextWorkMorningSlot(now).at;

/**
 * Options for an "It's time" prompt. After two "Push 1 hour" taps today the hour clearly isn't working:
 * lead with the next work morning and drop the hourly push.
 */
export function dueOptions(act: { action: ActionKind; label: string } | undefined, pushes: number, now: Date): QuestionOption[] {
  const tired = pushes >= 2;
  const { at: morning, label } = nextWorkMorningSlot(now);
  return [
    ...(tired ? [opt("am", label, { type: "schedule", at: morning.toISOString(), label: label.toLowerCase() }, "primary")] : []),
    ...(act ? [opt("go", act.label, { type: "dispatch", action: act.action }, tired ? "quiet" : "primary")] : []),
    opt("doing", "I'm on it", { type: "status", status: "doing" }, act || tired ? "quiet" : "primary"),
    opt("done", "Already done", { type: "status", status: "done" }, "good"),
    ...(tired ? [] : [opt("1h", PUSH_1H, { type: "schedule", at: new Date(now.getTime() + 60 * MIN).toISOString(), inMin: 60, label: "in an hour" })]),
    WHEN_OPT,
  ];
}

/** A card that waits for a merge rather than asks for one: "When #137 merges, should an agent flip the var?"
 *  Only "merges / merged / lands…": "After review, merge #150?" asks for the merge, so its card can close. */
export function followsMerge(q: Pick<Question, "prompt">) {
  // Up to the end of the sentence: "!16" and "v1.2" don't end one, ". " and a final "?" do.
  return /\b(when|once|after|as soon as)\b(?:(?![.?!](?:\s|$)).)*?\b(merges|merged|lands|landed|ships|shipped|closes|closed)\b/i.test(q.prompt);
}

/** Work that comes after a merge. A card that asks for it isn't settled by the merge ("Merge and deploy #150?"). */
const FOLLOW_UP = /\b(deploy\w*|releas\w*|roll(?:s|ed|ing)?[ -]?out|back(?:[ -]\w+){0,2}?[ -]?out\b|backout\w*|rollout|roll(?:s|ed|ing)?(?:[ -]\w+){0,2}?[ -]?back\b|rollback\w*|ship\w*|cut[ -]?over\w*|enabl\w*|feature[ -]?flag\w*|revert\w*|rebas\w*|migrat\w*|prod|production|tag|publish\w*|flip\w*|announc\w*|notif\w*|backport\w*)\b/i;

/**
 * Is the merge all this card asks about? Every PR (#n), MR (!n) and ticket key it names must be one that landed,
 * and it asks for nothing that comes after. "Merge #151 too?" on an item whose #150 merged stays open.
 */
export function settledByLanding(q: Pick<Question, "prompt">, l: Landed) {
  if (FOLLOW_UP.test(q.prompt)) return false;
  const landed = new Set([
    ...(l.prs ?? []).map((r) => `#${r.number}`),
    ...l.mrs.map((r) => `!${r.iid}`),
    ...l.tickets.map((t) => t.ref.key.toUpperCase()),
  ]);
  // Case-insensitive and loose on purpose: "GPT-4" reads as a ticket and keeps the card, which is the safe miss.
  const named = [...q.prompt.matchAll(/[#!]\d+\b|\b[A-Z][A-Z0-9_]+-\d+\b/gi)].map((m) => m[0].toUpperCase());
  return named.every((r) => landed.has(r));
}

/** Everything the item links to has landed: MRs and PRs merged, tickets done. `at` is the latest of those dates. */
export interface Landed {
  mrs: MrRef[];
  mergedAt?: string;
  prs?: PrRef[];
  prMergedAt?: string;
  tickets: JiraDone[];
  at?: string;
}

/** "10-14" (local), or "" when GitLab / JIRA gave no date. */
const day = (iso?: string) => (iso ? ` ${localDate(new Date(iso)).slice(5)}` : "");

/** "Done (merged 10-14)", "Done (ticket closed 10-14)", "Done (all closed 10-15)". */
function mergedLabel(l: Landed) {
  const what = !l.tickets.length ? "merged" : l.mrs.length || l.prs?.length ? "all closed" : l.tickets.length > 1 ? "tickets closed" : "ticket closed";
  return `Done (${what}${day(l.at)})`;
}

/** "agent-relay-mcp!1 merged 10-14.", "PAY-12 Done 10-14.", "api-worker!17 merged 10-14; PAY-12 Done 10-15.", "agent-memory-mcp#19 merged 10-19." */
function mergedLine(l: Landed) {
  const parts: string[] = [];
  if (l.mrs.length) {
    const names = l.mrs.map((r) => `${r.project.split("/").pop()}!${r.iid}`).join(", ");
    parts.push(`${names} ${l.mrs.length > 1 ? "all merged" : "merged"}${day(l.mergedAt)}`);
  }
  if (l.prs?.length) {
    const names = l.prs.map((r) => `${r.repo}#${r.number}`).join(", ");
    parts.push(`${names} ${l.prs.length > 1 ? "all merged" : "merged"}${day(l.prMergedAt)}`);
  }
  for (const t of l.tickets) parts.push(`${t.ref.key} ${t.status}${day(t.doneAt)}`);
  return `${parts.join("; ")}.`;
}

/** "api-worker!1691 merged, not on target (0 of 5 commits on staging)." */
function notLandedLine(refs: Array<MrRef & { landing?: string }>) {
  return `${refs.map((r) => `${r.project.split("/").pop()}!${r.iid} merged, not on target${r.landing ? ` (${r.landing})` : ""}`).join("; ")}.`;
}

/** What the refs on these items are: code (MRs / PRs) only, "jira" only, or "both". */
function refKinds(ls: Landed[]): "mr" | "jira" | "both" {
  const mr = ls.some((l) => l.mrs.length || l.prs?.length), jira = ls.some((l) => l.tickets.length);
  return mr && jira ? "both" : jira ? "jira" : "mr";
}

/** "MR", "PR", or "MR/PR": what to call the code refs on these items. */
function codeNoun(ls: Landed[]) {
  const mr = ls.some((l) => l.mrs.length), pr = ls.some((l) => l.prs?.length);
  return pr && !mr ? "PR" : pr ? "MR/PR" : "MR";
}

function landedBadge(ls: Landed[]) {
  return { mr: `${codeNoun(ls)} merged`, jira: "Ticket done", both: "Merged / done" }[refKinds(ls)];
}

/** Cards asked more than this many workdays ago stop counting against the total and go on the one stale card. */
export const STALE_WORKDAYS = 3;
const STALE_KEY = "stale";
const STALE_KEPT_KEY = "stale:kept";
const STALE_KEEP_LABEL = "Keep them";
/** At most one new stale card a day: closing some and leaving the rest shouldn't redraw it on the next tick. */
const STALE_COOLDOWN_MIN = 20 * 60;

/**
 * The moment `n` workdays (Mon–Fri) before `now`. On a workday, same time of day. On a weekend, counted from Saturday
 * 00:00 (the end of Friday), so the cutoff stands still until Monday. Keeping the time of day made it jump back a day
 * at each weekend midnight: 11-14/15 the stale card opened, emptied at 00:00 and reopened three times.
 */
export function workdaysAgo(n: number, now = new Date()) {
  const d = new Date(now);
  if (!isWorkday(d)) {
    d.setHours(0, 0, 0, 0);
    while (!isWorkday(new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1))) d.setDate(d.getDate() - 1);
  }
  for (let left = n; left > 0; ) {
    d.setDate(d.getDate() - 1);
    if (isWorkday(d)) left--;
  }
  return d;
}

/** Cards asked before this (ms) are stale. */
export const staleBefore = (now: Date) => workdaysAgo(STALE_WORKDAYS, now).getTime();
const deferred = (q: Pick<Question, "notBefore">, now: Date) => Boolean(q.notBefore) && Date.parse(q.notBefore!) > now.getTime();
const isProposalCard = (q: Pick<Question, "key">) => q.key.startsWith("proposal:");
/** yieldProposals closes a card with this answer. */
const YIELDED = "yielded";
/** An unanswered proposal card gives up its slot after this many workdays (yieldProposals). */
const PROPOSAL_YIELD_WORKDAYS = 2;
/** A proposal card answered or yielded isn't asked again for this long. */
const PROPOSAL_COOLDOWN_MIN = 5 * 24 * 60;
/** Older than STALE_WORKDAYS, and not a card with its own slots, the stale card itself or the stale-proposals card. */
// "Agent waiting" cards stay off it: their own slots, and an agent still holding a session isn't stale.
const isStale = (q: Pick<Question, "key" | "createdAt">, before: number) =>
  q.key !== STALE_KEY && !isStaleProposedCard(q) && !isProposalCard(q) && !q.key.startsWith("blocked:") && Date.parse(q.createdAt) < before;

/** The stale card lists the oldest this many; the rest join as those close. */
const STALE_PICKS = 20;
const DAY_FMT = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short" });

/** "N cards older than 3 workdays": tick the ones to close (the oldest STALE_PICKS). Pick id = question id. */
export function staleCard(cards: Array<Pick<Question, "id" | "prompt" | "badge" | "kind" | "createdAt">>) {
  const n = cards.length;
  const shown = cards.slice(0, STALE_PICKS);
  const day = (iso: string) => DAY_FMT.format(new Date(iso));
  const picks: QuestionPick[] = shown.map((q) => ({ id: q.id, label: excerpt(plain(q.prompt), 120) ?? q.prompt, hint: `${q.badge ?? q.kind} · asked ${day(q.createdAt)}` }));
  return {
    kind: "state" as const,
    badge: "Stale cards",
    priority: 40,
    prompt: n === 1 ? `1 card older than ${STALE_WORKDAYS} workdays: close it or keep it?` : `${n} cards older than ${STALE_WORKDAYS} workdays: close or keep?`,
    context: `They no longer count against the card limit. Close the ones that don't matter any more. Kept cards stay open and don't come back here.${n > shown.length ? ` Showing the oldest ${shown.length}; the rest join as these go (Keep keeps these ${shown.length}).` : ""}`,
    picks,
    options: [
      opt("close", "Close ticked", { type: "closePicks" }, "primary"),
      opt("all", n === 1 ? "Close it" : n > shown.length ? `Close these ${shown.length}` : `Close all ${n}`, { type: "closePicks", all: true }, "danger"),
      opt("keep", STALE_KEEP_LABEL, { type: "noop" }, "quiet"),
    ] satisfies QuestionOption[],
  };
}

const MERGED_KEY = "wait:merged";
/** The "Recheck" card (Prompter.recheck): every open item whose links all landed, any lane, tick the done ones. */
const RECHECK_KEY = "recheck";
const KEPT_KEY = "wait:merged:kept";
const KEEP_LABEL = "Keep waiting";
const SPLIT_LABEL = "One by one";
/** Once a day, give or take: a card answered at 09:40 can come back the next morning. */
const MERGED_COOLDOWN_MIN = 20 * 60;

/** Item ids on a merged-MRs card, read back from its "mark all done" option. */
function mergedIds(q: Question | undefined): string[] {
  const e = q?.options.find((o) => o.id === "done")?.effect;
  return e?.type === "multi" ? e.effects.flatMap((x) => (x.type === "status" && x.itemId ? [x.itemId] : [])) : [];
}

/** The batched card: titles and MR / ticket lines in the context, one tap closes them all. */
export function mergedCard(found: Array<{ it: Pick<Item, "id" | "title">; mr: Landed }>) {
  const n = found.length;
  const kinds = refKinds(found.map((f) => f.mr));
  const code = `${codeNoun(found.map((f) => f.mr))}s`;
  const one = { mr: `its ${code} merged`, jira: "its tickets are done", both: `its ${code} merged and tickets closed` }[kinds];
  const many = { mr: `their ${code} merged`, jira: "their tickets are done", both: `their ${code} merged or tickets closed` }[kinds];
  const each = (status: "done" | "waiting", note: (mr: Landed) => string): QuestionOption["effect"] => ({
    type: "multi",
    effects: found.map((f) => ({ type: "status", status, itemId: f.it.id, note: note(f.mr) })),
  });
  return {
    // One item: the card is that item's card, so a typed note ("chase Omar") acts on it. Several: no item, and
    // applyNote says so instead of filing the note as context (10-22: "Sending an agent", nothing started, twice).
    // Explicit undefined so Object.assign clears it when a one-item card grows.
    itemId: n === 1 ? found[0]!.it.id : undefined,
    badge: landedBadge(found.map((f) => f.mr)),
    priority: 55,
    prompt: n === 1 ? `Waiting on this, but ${one}: ${found[0]!.it.title}` : `${n} waiting items: ${many}. Mark all done?`,
    context: found.map((f) => `- ${f.it.title} — ${mergedLine(f.mr)}`).join("\n"),
    options: [
      opt("done", n === 1 ? mergedLabel(found[0]!.mr) : `Mark all ${n} done`, each("done", mergedLine), "primary"),
      ...(n > 1 ? [opt("split", SPLIT_LABEL, { type: "noop" })] : []),
      opt("keep", n > 1 ? `${KEEP_LABEL} on all` : KEEP_LABEL, each("waiting", (mr) => `kept waiting: ${mergedLine(mr)}`), "quiet"),
    ],
  };
}

export interface RecheckResult {
  checked: number;
  landed: Array<{ id: string; title: string; status: Item["status"]; line: string }>;
  /** Items with an MR GitLab calls merged whose code isn't on its target branch. Not on the card's picks. */
  notLanded: Array<{ id: string; title: string; status: Item["status"]; line: string }>;
  failed: number;
  question?: string;
}

/** What the recheck card's "Check for me" agent is for. Hub.dispatchPicks appends the items. */
export const RECHECK_VERIFY_NOTE =
  "Everything these items link to has merged or closed. For each one, find out if anything is still left after the merge (a deploy, a rollout, a check, a reply). Don't set any status yourself, even when the evidence is clear: propose it. Propose \"Mark done\" (a question per item) for the ones with nothing left; for the rest, say what's left and who has it.";

/** The recheck card: one tick-box per landed item (pick id = item id), nothing pre-ticked. */
export function recheckCard(found: Array<{ it: Pick<Item, "id" | "title" | "status">; l: Landed }>, notLanded: Array<{ title: string; line: string }> = []) {
  const n = found.length;
  const picks: QuestionPick[] = found.map((f) => ({ id: f.it.id, label: f.it.title, hint: `${f.it.status} · ${mergedLine(f.l)}` }));
  return {
    kind: "state" as const,
    key: RECHECK_KEY,
    badge: "Recheck",
    priority: 70,
    prompt: n === 1 ? `Everything this links to has landed: ${found[0]!.it.title}. Done?` : `${n} open items: everything they link to has landed. Which are done?`,
    // The list is in the context too, so a typed note ("all but the deploy one") reads against it.
    context:
      `Tick the done ones. Some ask for what comes after the merge (a deploy, a check).\n${picks.map((p) => `- ${p.label} (${p.hint})`).join("\n")}` +
      (notLanded.length ? `\n\nMerged, not on target (not done: reland them):\n${notLanded.map((n) => `- ${n.title} (${n.line})`).join("\n")}` : ""),
    picks,
    options: [
      opt("done", "Mark ticked done", { type: "donePicks" }, "primary"),
      opt("all", n === 1 ? mergedLabel(found[0]!.l) : `Mark all ${n} done`, { type: "donePicks", all: true }),
      // 10-27: "check them all yourself" on this card was parked for a week: it had no agent to send.
      // One verify job across the ticked items (all of them if none), see Hub.dispatchPicks.
      { ...opt("check", "Check for me", { type: "dispatch", action: "verify", note: RECHECK_VERIFY_NOTE }), hint: "One agent checks what's left after each merge" },
      opt("keep", "Leave them", { type: "noop" }, "quiet"),
    ],
  };
}

function opt(id: string, label: string, effect: QuestionOption["effect"], tone?: QuestionOption["tone"]): QuestionOption {
  return { id, label, effect, tone };
}

/** The due card's "Kill it" when the item's kill date is due (killDays). */
const KILL_OPT = opt("kill", "Kill it", { type: "status", status: "dropped", note: "killed at kill date" }, "danger");

/** The due card's "Kill it", stamped with the kill date it answers (carriedKill reads it back). */
const killOpt = (date: string | undefined): QuestionOption =>
  date ? opt("kill", "Kill it", { type: "status", status: "dropped", note: `killed at kill date ${date}` }, "danger") : KILL_OPT;

/** The kill date a due card's "Kill it" was stamped with; undefined for an unstamped (older) button. */
function carriedKill(q: Pick<Question, "options">): string | undefined {
  const e = q.options.find((o) => o.id === KILL_OPT.id)?.effect;
  return e?.type === "status" ? /^killed at kill date (\d{4}-\d{2}-\d{2})$/.exec(e.note ?? "")?.[1] : undefined;
}

/**
 * Days left to the end of the kill date when keep-or-kill should be asked, else undefined. Two days ahead for the
 * reflection's date; a date a keep answer set (Hub.keepKill: the slot's day, the next workday) asks on the day.
 */
function killDays(i: Pick<Item, "signals">, now: Date): number | undefined {
  const kill = i.signals?.killDate;
  if (!kill) return undefined;
  const days = (Date.parse(`${kill}T23:59:59`) - now.getTime()) / DAY;
  return days <= (i.signals?.killKept === kill ? 1 : 2) ? days : undefined;
}

/** An open due card that carries "Kill it" (asked or revised once the kill date was due): it stands in for the kill card. */
const dueKills = (q: Pick<Question, "options"> | undefined) => Boolean(q?.options.some((o) => o.id === KILL_OPT.id && setsStatus(o.effect, "dropped")));

/** An item the reflection proposed (its own Proposals row, or one merged into it). */
const isProposalItem = (i: Pick<Item, "proposalOf" | "source">) => Boolean(i.proposalOf || i.source.label?.startsWith("Proposals"));

/** Scheduled for a time that hasn't come yet. */
const slotAhead = (i: Pick<Item, "status" | "scheduledFor">, now: Date) =>
  i.status === "scheduled" && Boolean(i.scheduledFor) && Date.parse(i.scheduledFor!) > now.getTime();

/** Memory's own ordering: Immediate first, delegated last. */
function rank(i: Item) {
  const l = i.source.label ?? "";
  return /Immediate/.test(l) ? 0 : /Delegated/.test(l) ? 2 : 1;
}

function excerpt(s?: string, n = 320) {
  if (!s) return undefined;
  return s.length > n ? s.slice(0, n).replace(/\s+\S*$/, "") + "…" : s;
}

function hasDraft(i: Item) {
  return Boolean(i.post?.wikiDraft || i.post?.siteDraft);
}


type PropLike = { proposalOf?: string; source: { label?: string } };

/** The proposal's section label: its own source, or the proposal that merged into it. */
function propLabel(i: PropLike): string {
  return i.proposalOf ?? i.source.label ?? "";
}

/** "From the 2026-10-19 reflection." or, for learn-skill proposals, "From /learn after a pi session (2026-10-21)." */
function propSource(i: PropLike): string {
  const [head, section = ""] = propLabel(i).replace(/^Proposals /, "").split(" · ");
  return section.startsWith("Learn") ? `From /learn after a pi session (${head}).` : `From the ${head} reflection.`;
}

function propDate(i: PropLike): string {
  return /\d{4}-\d{2}-\d{2}/.exec(propLabel(i))?.[0] ?? "";
}

/**
 * Proposal fill and yield order: negative when `a` goes first. A High/Medium proposal (only reflections have those
 * sections) comes before a Low or Learn one whatever the dates, then the newest date, then High, Medium, Low, other. 11-19 09:08 two 11-19 Learn
 * proposals ranked the 11-18 reflection's #1 and #2 off the board because the date came first.
 */
function propAhead(a: PropLike, b: PropLike): number {
  const bucket = (i: PropLike) => (propRank(i) <= 1 ? 0 : 1);
  return bucket(a) - bucket(b) || propDate(b).localeCompare(propDate(a)) || propRank(a) - propRank(b);
}

/** "Proposals 2026-10-18 · High Priority (…)" → 0; Medium → 1; Low → 2; anything else → 3. */
function propRank(i: PropLike): number {
  const section = propLabel(i).split(" · ")[1] ?? "";
  const r = ["high", "medium", "low"].findIndex((w) => section.toLowerCase().startsWith(w));
  return r < 0 ? 3 : r;
}
