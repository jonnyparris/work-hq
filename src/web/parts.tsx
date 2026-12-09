import { useEffect, useMemo, useRef, useState } from "react";
import type { CalendarEvent, Coaching, CoachOutcome, Effect, Item, ItemStatus, Job, JournalEntry, LoadNow, Question, SyncState } from "../shared/types.ts";
import { explainKey } from "../shared/detail.ts";
import { AGENT_NOW_LABEL, agentNowAction, asksWords, explainAgentNow, explainOption, showAgentNow } from "../shared/explain-option.ts";
import { committedView } from "../shared/committed.ts";
import { BOSS_MIN, waitingOnYou } from "../shared/boss.ts";
import { REVIEW_HOLD_MIN, reviewable } from "../shared/meetings.ts";
import { type PlanGroup, planView, score, searchPlan } from "../shared/plan.ts";
import { morningButtons } from "../shared/workday.ts";
import { CalmScene } from "./calm.tsx";
import { api } from "./store.ts";
import { ACTIONS, Icon, KIND_LABEL, Md, Q_BADGE, ago, dictateInto, finishDictation, hhmm, people, shortUrl, stopDictation, ticketKeys, ticketUrl, useStoredFlag, whenLabel } from "./ui.tsx";

// ── Now + timeline ────────────────────────────────────────────────────────
export function NowPanel({ now, events, workHours }: { now: Date; events: CalendarEvent[]; workHours: [number, number] }) {
  const [a, b] = workHours;
  const h = now.getHours() + now.getMinutes() / 60;
  const pct = Math.max(0, Math.min(100, ((h - a) / (b - a)) * 100));
  const upcoming = events.filter((e) => e.response !== "declined" && Date.parse(e.start) > now.getTime()).sort((x, y) => x.start.localeCompare(y.start));
  // Prefer a real meeting over a solo hold ("🚫 No interviews").
  const next = upcoming.find((e) => people(e.attendees).length > 0) ?? upcoming[0];
  const live = events.find((e) => Date.parse(e.start) <= now.getTime() && Date.parse(e.end) > now.getTime() && e.response !== "declined");
  const mins = next ? Math.round((Date.parse(next.start) - now.getTime()) / 60000) : 0;
  return (
    <div className="panel">
      <div className="now-big">{now.toTimeString().slice(0, 5)}</div>
      <div className="now-sub">{now.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" })}</div>
      <div className="dayline"><i style={{ width: `${pct}%` }} /></div>
      <div className="dayline-l"><span>{a}:00</span><span>{Math.round(pct)}% of the day</span><span>{b}:00</span></div>
      {live && (
        <div className="next" style={{ background: "var(--sky-soft)", borderColor: "rgba(124,196,255,0.3)" }}>
          <small style={{ color: "var(--sky)" }}>Now · until {hhmm(live.end)}</small>
          <div>{live.title}</div>
        </div>
      )}
      {next && !live && (
        <div className="next">
          <small>Next · {mins < 60 ? `in ${mins} min` : hhmm(next.start)}</small>
          <div>{next.title}</div>
        </div>
      )}
    </div>
  );
}

export function Timeline({ now, events, items, questions = [], jobs = [], onRefresh, onOpenItem, sync }: { now: Date; events: CalendarEvent[]; items: Item[]; questions?: Question[]; jobs?: Job[]; onRefresh: () => void; onOpenItem?: (id: string) => void; sync?: SyncState }) {
  // A meeting that just ended gets a dictation box on its row until the notes-sweep window closes (REVIEW_HOLD_MIN):
  // after that, a meeting with no notes goes on the end-of-day card (prompter askUnrecorded). An open per-meeting
  // "X just ended" card (from before that card) keeps its box and takes the words as its note. Drafts live here, not
  // in the box: the box outlives its window or card while it still holds words, so nothing half-typed vanishes.
  const [drafts, setDrafts] = useState<Record<string, ReviewDraft>>({});
  const reviews = useRef(new Map<string, Question>());
  for (const q of questions) if (q.kind === "review" && q.status === "open" && q.eventId) reviews.current.set(q.eventId, q);
  const openReview = new Set(questions.filter((q) => q.kind === "review" && q.status === "open" && q.eventId).map((q) => q.eventId!));
  // Any draft keeps the box, even emptied mid-edit; an empty one is dropped on blur once the card is gone.
  const hasDraft = (d?: ReviewDraft) => Boolean(d);
  const draftFor = (id: string) => (d: ReviewDraft | undefined) => setDrafts((x) => { const n = { ...x }; if (d) n[id] = d; else delete n[id]; return n; });
  const slots = items.filter((i) => i.status === "scheduled" && i.scheduledFor && new Date(i.scheduledFor).toDateString() === now.toDateString());
  const rows = [
    ...events.map((e) => ({ t: e.start, e })),
    ...slots.map((i) => ({ t: i.scheduledFor!, i })),
  ].sort((x, y) => x.t.localeCompare(y.t));
  let nowPlaced = false;
  return (
    <div className="panel">
      <div className="panel-h">
        <h3>Today</h3>
        <span className="count">{events.length}</span>
        <button className="act" onClick={onRefresh} title={sync?.error ?? `calendar ${ago(sync?.lastOkAt)}`}>↻</button>
      </div>
      {!rows.length && <div className="empty">{sync?.lastOkAt ? "Nothing on the calendar." : "Calendar not read yet — ↻ to fetch."}</div>}
      <div className="timeline">
        {rows.map((r, idx) => {
          const before = !nowPlaced && Date.parse(r.t) > now.getTime();
          if (before) nowPlaced = true;
          const line = before ? <div className="nowline" key={`now${idx}`} /> : null;
          if ("e" in r && r.e) {
            const e = r.e;
            const past = Date.parse(e.end) < now.getTime();
            const live = !past && Date.parse(e.start) <= now.getTime();
            return [line,
              <div key={e.id} className={`ev ${past ? "past" : ""} ${live ? "live" : ""} ${e.response === "declined" ? "declined" : ""}`}>
                <time>{hhmm(e.start)}</time>
                <div>
                  <div className="t">{e.url ? <a href={e.url} target="_blank" rel="noreferrer" style={{ color: "inherit" }}>{e.title}</a> : e.title}</div>
                  {!past && e.response !== "declined" && people(e.attendees).length > 0 && <BriefMe e={e} items={items} jobs={jobs} onOpenItem={onOpenItem} />}
                  {people(e.attendees).length ? <div className="a">{people(e.attendees).slice(0, 4).join(", ")}{people(e.attendees).length > 4 ? ` +${people(e.attendees).length - 4}` : ""}</div> : null}
                  {(() => {
                    const card = openReview.has(e.id);
                    const held = past && reviewable(e) && now.getTime() - Date.parse(e.end) < REVIEW_HOLD_MIN * 60_000;
                    if (!card && !held && !hasDraft(drafts[e.id])) return null;
                    return <HeldReview q={reviews.current.get(e.id) ?? justEnded(e)} card={card} open={card || held} draft={drafts[e.id]} setDraft={draftFor(e.id)} />;
                  })()}
                </div>
              </div>];
          }
          const i = (r as any).i as Item;
          return [line,
            <div key={i.id} className="ev slot">
              <time>{hhmm(i.scheduledFor!)}</time>
              <div className="t">↳ {i.title}</div>
            </div>];
        })}
        {!nowPlaced && rows.length > 0 && <div className="nowline" />}
      </div>
    </div>
  );
}

/**
 * "Brief me" on a meeting row that hasn't ended: a prep agent for that meeting, whatever kind it is (Hub.briefEvent).
 * Shows on hover; stays visible while the brief is being written, and once it's done it opens the brief's item.
 */
export function BriefMe({ e, items, jobs, onOpenItem }: { e: CalendarEvent; items: Item[]; jobs: Job[]; onOpenItem?: (id: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | undefined>();
  const prep = items.find((i) => i.source.key === `cal:prep:${e.id}`);
  const preps = prep ? jobs.filter((j) => j.itemId === prep.id && j.kind === "action" && j.name === "prep").sort((a, b) => b.createdAt.localeCompare(a.createdAt)) : [];
  const live = preps.find((j) => ["queued", "running", "blocked"].includes(j.status));
  // Written: the item closed, or its latest prep run finished (an agent can leave the item on doing).
  const ready = prep && (prep.status === "done" || preps[0]?.status === "done");
  const send = async () => {
    if (busy) return;
    setBusy(true);
    setErr(undefined);
    try { await api.brief(e.id); }
    catch (x) { setErr((x as Error).message); }
    finally { setBusy(false); }
  };
  if (live) {
    return (
      <button className="ev-act on" onClick={() => (live.workspace ? api.focusJob(live.id) : prep && onOpenItem?.(prep.id))} title="An agent is writing the brief. Click to watch it.">
        <span className="thinking"><i /><i /><i /></span> Briefing…
      </button>
    );
  }
  if (prep && ready) {
    return (
      <span className="ev-acts on">
        <button className="ev-act on" onClick={() => onOpenItem?.(prep.id)} title="The brief is written. Opens its item: the file is under Source.">Brief ready ↗</button>
        <button className="ev-act" disabled={busy} onClick={send} title="Send another agent to write a fresh brief for this meeting.">Again</button>
      </span>
    );
  }
  return (
    <button className={`ev-act ${err ? "on err" : ""}`} disabled={busy} onClick={send} title={err ? `Couldn't start: ${err}` : "Send an agent now to write a brief for this meeting: the calendar event, the people, what's open with them and what to raise. It opens when done. Nothing is sent to anyone."}>
      {busy ? "Sending…" : err ? "Retry brief" : "Brief me"}
    </button>
  );
}

type ReviewDraft = { text: string; state: "idle" | "busy" | "sent" | "listening"; err?: string };

/** The prompt a meeting row's box sends its words to triage with, when no card is open for it. */
const justEnded = (e: CalendarEvent): Question =>
  ({ id: `held:${e.id}`, kind: "review", eventId: e.id, key: `review:${e.id}`, prompt: `${e.title} just ended. Anything you committed to?`, options: [], priority: 70, status: "open", createdAt: e.end }) satisfies Question;

/**
 * Dictation box on a meeting row that just ended (`open`: still in its window, or its card is open): what you committed
 * to goes to triage as a review utterance, or as the note of its open "just ended" card (`card`).
 */
function HeldReview({ q, open, card, draft, setDraft }: { q: Question; open: boolean; card?: boolean; draft?: ReviewDraft; setDraft: (d: ReviewDraft | undefined) => void }) {
  const d = draft ?? { text: "", state: "idle" as const };
  const latest = useRef(d);
  latest.current = d;
  const mine = useRef<((t: string, final: boolean) => void) | undefined>(undefined);
  // Interim dictation results arrive faster than renders: build on the last draft we set, not the last render's.
  const put = (p: Partial<ReviewDraft>) => { latest.current = { ...latest.current, ...p }; setDraft(latest.current); };
  // Mic hand-off: another borrower (the Focus card's "when?"), a cancel, or the command-bar mic (whq:dictate-take)
  // ends ours. Backstop: a dictation that goes idle without our final result also releases it.
  useEffect(() => {
    const release = () => { mine.current = undefined; if (latest.current.state === "listening") put({ state: "idle" }); };
    const taken = (e: Event) => { clearTimeout(t); if (mine.current && (e as CustomEvent).detail !== mine.current) release(); };
    const stopped = () => { if (mine.current) release(); };
    let t: ReturnType<typeof setTimeout> | undefined;
    const phase = (e: Event) => {
      clearTimeout(t);
      if ((e as CustomEvent).detail === "idle" && mine.current) { const fn = mine.current; t = setTimeout(() => { if (mine.current === fn) release(); }, 1500); }
    };
    window.addEventListener("whq:dictate", taken);
    window.addEventListener("whq:dictate-stop", stopped);
    window.addEventListener("whq:dictate-take", stopped);
    window.addEventListener("whq:dictate-phase", phase);
    return () => {
      window.removeEventListener("whq:dictate-take", stopped);
      clearTimeout(t);
      window.removeEventListener("whq:dictate", taken);
      window.removeEventListener("whq:dictate-stop", stopped);
      window.removeEventListener("whq:dictate-phase", phase);
    };
  }, []);
  // Card closed with nothing written and the box not in use: drop the empty box.
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!open && !d.text.trim() && d.state === "idle" && document.activeElement !== input.current) setDraft(undefined);
  }, [open, d.text, d.state]);
  // Row gone mid-dictation: mic off.
  useEffect(() => () => { if (mine.current) stopDictation(); }, []);
  // "Sent" shows briefly, then the box goes (or stays empty while the card is still open).
  useEffect(() => {
    if (d.state !== "sent") return;
    const t = setTimeout(() => setDraft(undefined), 3000);
    return () => clearTimeout(t);
  }, [d.state]);
  const send = async () => {
    const t = d.text.trim();
    if (!t || d.state === "busy") return;
    if (mine.current) { mine.current = undefined; stopDictation(); }
    put({ state: "busy", err: undefined });
    try {
      if (card) await api.note(q.id, t);
      else await api.say(`${q.prompt}\n${t}`, "review", q.eventId); // same text reviewUtterance gives a per-meeting card
      setDraft({ text: "", state: "sent" });
    } catch (e) { put({ state: "idle", err: (e as Error).message }); }
  };
  const mic = () => {
    if (d.state === "listening") { finishDictation(); return; }
    const fn = (t: string, final: boolean) => {
      if (mine.current !== fn) return;
      if (final) mine.current = undefined;
      put({ text: t, ...(final ? { state: "idle" as const } : {}) });
    };
    mine.current = fn;
    put({ state: "listening" });
    dictateInto(fn);
  };
  if (d.state === "sent") return <div className="a held-review">Sent to triage.</div>;
  return (
    <div className="held-review" title="Anything you committed to can go in now. If no notes turn up, the meeting goes on the end-of-day card.">
      <input
        ref={input}
        value={d.text}
        onChange={(e) => put({ text: e.target.value })}
        onBlur={() => { if (!open && !latest.current.text.trim() && latest.current.state === "idle") setDraft(undefined); }}
        onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); send(); } if (e.key === "Escape") (e.target as HTMLInputElement).blur(); }}
        placeholder={d.state === "listening" ? "Listening…" : "Committed to anything? ↵ to triage"}
      />
      <button className={`mini ${d.state === "listening" ? "on" : ""}`} onMouseDown={(e) => e.preventDefault()} onClick={mic} title="Dictate"><Icon name="mic" /></button>
      {d.text.trim() && <button className="mini" disabled={d.state === "busy"} onClick={send}>Send</button>}
      {d.err && <div className="a" style={{ color: "var(--coral)" }}>Couldn't send: {d.err}</div>}
    </div>
  );
}

// ── Focus: the one question ───────────────────────────────────────────────
export function Focus({ q, total, fresh = 0, nav = 0, onHold, items, jobs = [], onSkip, onBack, canBack, onOpenItem }: { q?: Question; total: number; fresh?: number; nav?: number; onHold?: (hold: boolean) => void; items: Item[]; jobs?: Job[]; onSkip: () => void; onBack?: () => void; canBack?: boolean; onOpenItem: (id: string) => void }) {
  const [note, setNote] = useState("");
  const [noteFocus, setNoteFocus] = useState(false);
  // Set when you answer or send: the card leaving is expected, so the note goes with it.
  const leaving = useRef(false);
  // The card you were writing on closed elsewhere: the note stays, flagged, rather than vanishing.
  const [carried, setCarried] = useState(false);
  const [busy, setBusy] = useState(false);
  const noteRef = useRef<HTMLInputElement>(null);
  const [picked, setPicked] = useState<string[]>([]);
  // The card's own tick-boxes (q.picks: the morning prep card's meetings). Nothing pre-ticked: each tick costs an agent.
  const [ticks, setTicks] = useState<string[]>([]);
  useEffect(() => setTicks([]), [q?.id]);
  // A meeting that dropped off the card (it started) drops out of the ticks.
  useEffect(() => { if (q?.picks && ticks.some((id) => !q.picks!.some((p) => p.id === id))) setTicks(ticks.filter((id) => q.picks!.some((p) => p.id === id))); }, [q?.picks]);
  // "Scheduled for…": the option id waiting for the owner to say when.
  const [whenFor, setWhenFor] = useState<string | undefined>();
  const [heard, setHeard] = useState(false);
  const [phase, setPhase] = useState<string>("idle");
  useEffect(() => {
    const on = (e: Event) => setPhase((e as CustomEvent).detail);
    window.addEventListener("whq:dictate-phase", on);
    return () => window.removeEventListener("whq:dictate-phase", on);
  }, []);
  const whenRef = useRef<HTMLInputElement>(null);
  const typed = useRef(false);
  // Never wipe words you didn't send. The note clears on answer, send, skip or back — not just because
  // the card in front changed.
  const noteNow = useRef(note);
  noteNow.current = note;
  useEffect(() => {
    setBusy(false); setWhenFor(undefined);
    // The input remounts with the card (key={q.id}), so it can't still have focus; onBlur doesn't fire on unmount.
    setNoteFocus(false);
    if (leaving.current || !noteNow.current.trim()) { setNote(""); setCarried(false); }
    else setCarried(true);
    leaving.current = false;
  }, [q?.id]);
  useEffect(() => { if (nav) { setNote(""); setCarried(false); } }, [nav]);
  useEffect(() => { onHold?.(noteFocus || Boolean(note.trim()) || Boolean(whenFor) || phase !== "idle"); }, [noteFocus, note, whenFor, phase, onHold]);
  useEffect(() => () => onHold?.(false), [onHold]);
  // Never leave the mic open behind a question that's gone.
  const whenOpen = useRef(false);
  whenOpen.current = Boolean(whenFor);
  useEffect(() => () => { if (whenOpen.current) stopDictation(); }, [q?.id]);

  const answer = async (optionId: string, itemIds?: string[], words?: string, skipAsk = false) => {
    if (!q || busy) return;
    const o = q.options.find((x) => x.id === optionId);
    const text = (words ?? note).trim();
    if (o && asksWords(o.effect) && !text && !skipAsk) return startWhen(optionId);
    // "Prep the ticked ones" / "Mark ticked done" with nothing ticked and no note would do nothing.
    if (o && blockedOption(o.effect, ticks.length, text)) return;
    // Typed or ⌘↵ submit while still dictating: release the mic now, drop the late final result.
    if (whenFor) { stopDictation(); setHeard(false); }
    setBusy(true);
    leaving.current = true;
    try { await api.answer(q.id, optionId, text || undefined, itemIds ?? (q.kind === "plan" ? picked : undefined), q.picks ? ticks.filter((id) => q.picks!.some((p) => p.id === id)) : undefined); }
    catch { leaving.current = false; setBusy(false); }
  };

  // "Agent: deal with it now": a work agent on the card's item (a brief for a meeting), whatever the card's own buttons.
  const agentNow = async () => {
    if (!q || busy) return;
    if (whenFor) { stopDictation(); setHeard(false); }
    setBusy(true);
    setNoteErr(undefined);
    leaving.current = true;
    try { await api.agentNow(q.id, note.trim() || undefined); }
    catch (e) { leaving.current = false; setBusy(false); setNoteErr(`No agent sent: ${(e as Error).message}`); }
  };
  // The button under the pointer or keyboard focus: its "what happens" line shows under the buttons.
  const [hover, setHover] = useState<string | undefined>();
  useEffect(() => setHover(undefined), [q?.id]);

  const startWhen = (optionId: string) => {
    setWhenFor(optionId);
    setNote("");
    typed.current = false;
    setHeard(true);
    setTimeout(() => whenRef.current?.focus(), 0);
    dictateInto((t, final) => {
      if (typed.current) return;
      setNote(t);
      if (final) {
        setHeard(false);
        // Spoken answers go straight through: that's the point.
        if (t.trim()) answer(optionId, undefined, t);
      }
    });
  };
  const cancelWhen = () => { stopDictation(); setWhenFor(undefined); setHeard(false); setNote(""); };

  // ⌘↵ in the note: the note is the answer. The server reads it and acts (pick an option, set status,
  // schedule, send an agent); pure context parks the question till the next working morning.
  // Either way it leaves the queue now and doesn't bounce straight back.
  const [noteErr, setNoteErr] = useState<string | undefined>();
  useEffect(() => setNoteErr(undefined), [q?.id]);
  const saveNote = async () => {
    const text = note.trim();
    if (!q || busy || !text) return;
    setBusy(true);
    setNoteErr(undefined);
    leaving.current = true;
    try {
      await api.note(q.id, text);
      setNote("");
      noteRef.current?.blur();
    } catch (e) {
      leaving.current = false;
      setNoteErr((e as Error).message);
      setBusy(false);
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!q || whenFor || (e.target as HTMLElement)?.closest("input, textarea, [contenteditable]") || e.metaKey || e.ctrlKey || e.altKey) return;
      const n = Number(e.key);
      if (n >= 1 && n <= q.options.length) { e.preventDefault(); answer(q.options[n - 1]!.id); }
      else if (e.key === "s" || e.key === "ArrowRight") { e.preventDefault(); onSkip(); }
      else if (e.key === "ArrowLeft" && canBack) { e.preventDefault(); onBack?.(); }
      else if (e.key === "n") { e.preventDefault(); noteRef.current?.focus(); }
      else if (e.key === "a" && agentAction) { e.preventDefault(); agentNow(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  if (!q) {
    return (
      <div className="focus calm allclear">
        <CalmScene />
        <div className="big">Nothing needs you right now.</div>
        <p>I'll ask when something's due, a meeting ends, or a capture lands. Say 🍍 or type below any time.</p>
      </div>
    );
  }
  const [defBadge, tone] = Q_BADGE[q.kind];
  const badge = q.badge ?? defBadge;
  const item = q.itemId ? items.find((i) => i.id === q.itemId) : undefined;
  // A meeting card's agent works on the meeting's prep item: busy if its brief is being written.
  const busyOn = q.itemId ?? (q.eventId ? items.find((i) => i.source.key === `cal:prep:${q.eventId}`)?.id : undefined);
  const agentBusy = Boolean(busyOn && jobs.some((j) => j.kind === "action" && j.itemId === busyOn && ["queued", "running", "blocked"].includes(j.status)));
  const agentAction = showAgentNow(q, item, agentBusy) ? agentNowAction(q, item) : undefined;
  // The words the open input asks for: whose it is ("Not mine"), else when.
  const whose = Boolean(whenFor && asksWords(q.options.find((o) => o.id === whenFor)?.effect) === "whose");
  const hovered = hover && hover !== "agent-now" ? q.options.find((o) => o.id === hover) : undefined;
  const hoverText = hover === "agent-now" && agentAction ? explainAgentNow(agentAction, { typed: Boolean(note.trim()) }) : hovered ? explainOption(hovered, q, { typed: Boolean(note.trim()) }) : undefined;
  return (
    <div className="focus" key={q.id}>
      <div className="focus-top">
        <span className={`badge ${tone}`}>{badge}</span>
        {item && (
          <button className="tag" onClick={() => onOpenItem(item.id)} title="Open item">
            {KIND_LABEL[item.kind]}{item.project ? ` · ${item.project}` : ""} ↗
          </button>
        )}
        {fresh > 0 && <span className="badge sky" title="Arrived while you were writing. They'll come up when you're done with this card.">+{fresh} new</span>}
        <span className="focus-count">1 of {total}</span>
      </div>
      <h1><Md inline className="" text={q.prompt} /></h1>
      {/* A card with tick-boxes repeats its list in the context for typed notes; show only the lead line. */}
      {q.context && <Md className="ctx md" text={q.picks?.length ? q.context.split("\n")[0]! : q.context} />}
      {item?.notes?.some((n) => !(((n.who === "hq" && q.context?.includes(n.text)) || (n.draft && q.context === n.text)))) ? (
        <div className="ctx prior-notes" title="Notes on this before (✎ yours)">
          {item.notes.filter((n) => !(((n.who === "hq" && q.context?.includes(n.text)) || (n.draft && q.context === n.text)))).slice(-2).map((n, i) => <div key={`${n.at}-${i}`}>{n.who === "hq" ? "↳ HQ" : n.who === "agent" ? "↳ agent" : "✎"} <span className="when">{relDay(n.at)}</span> {n.text}</div>)}
        </div>
      ) : null}
      {q.kind === "plan" && <Planner items={items} picked={picked} setPicked={setPicked} />}
      {q.kind === "wrap" && <Wrap items={items} />}
      {q.picks?.length ? (
        <div className="pick">
          {q.picks.map((p) => (
            <button key={p.id} className={`pick-row ${ticks.includes(p.id) ? "on" : ""}`} onClick={() => setTicks(ticks.includes(p.id) ? ticks.filter((x) => x !== p.id) : [...ticks, p.id])}>
              <span className="tick">✓</span>
              <span style={{ minWidth: 0 }}>
                <div style={{ fontSize: 13.5 }}>{p.label}</div>
                {p.hint && <div className="meta"><span className="why-tag">{p.hint}</span></div>}
              </span>
              <span />
            </button>
          ))}
        </div>
      ) : null}
      {whenFor ? (
        <div className="when-say">
          {whose ? (
            <div className="when-prompt">{heard && phase === "transcribing" ? <><span className="thinking"><i /><i /><i /></span> Transcribing…</> : heard ? <><span className="rec-dot" /> Listening — whose is it? <kbd>↵</kbd> when done</> : "Whose is it?"} <span>“Priya's” · “the vendor team” · “Sam's, he said so in standup”</span></div>
          ) : (
          <div className="when-prompt">{heard && phase === "transcribing" ? <><span className="thinking"><i /><i /><i /></span> Transcribing…</> : heard ? <><span className="rec-dot" /> Listening — say when. <kbd>↵</kbd> when done</> : "When?"} <span>“booked it Thu 2pm” · “put it in Friday morning” · “remind me Monday”</span></div>
          )}
          <div className="when-row">
            <input
              ref={whenRef}
              className="note-in"
              value={note}
              placeholder="…or type it"
              onChange={(e) => { typed.current = true; stopDictation(); setHeard(false); setNote(e.target.value); }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && note.trim()) answer(whenFor, undefined, note);
                // Still talking, nothing typed: ↵ / ⌘↵ means "that's it" — stop the mic, send what was heard.
                else if (e.key === "Enter" && heard) { e.preventDefault(); finishDictation(); }
                if (e.key === "Escape") cancelWhen();
              }}
            />
            <button className="opt primary" disabled={!note.trim() || busy} onClick={() => answer(whenFor, undefined, note)}>{whose ? "Drop it" : "Set"}</button>
            {whose && <button className="opt quiet" disabled={busy} onClick={() => { stopDictation(); setHeard(false); answer(whenFor, undefined, "", true); }}>Don't know</button>}
            <button className="skip" onClick={cancelWhen}>Cancel</button>
          </div>
        </div>
      ) : (
      <>
      <div className="options" onMouseLeave={() => setHover(undefined)}>
        {q.options.map((o, i) => (
          <button
            key={o.id}
            className={`opt ${o.tone ?? ""}`}
            disabled={busy || blockedOption(o.effect, ticks.length, note)}
            onClick={() => answer(o.id)}
            title={explainOption(o, q, { typed: Boolean(note.trim()) })}
            onMouseEnter={() => setHover(o.id)}
            onFocus={() => setHover(o.id)}
            onBlur={() => setHover(undefined)}
          >
            <kbd>{i + 1}</kbd>{q.kind === "plan" && o.id === "plan" ? (picked.length ? `Commit to ${picked.length}` : "Clear today") : o.effect.type === "prepMeetings" ? (ticks.length ? `Prep ${ticks.length}` : "Tick a meeting to prep") : o.effect.type === "donePicks" && !o.effect.all ? (ticks.length ? `Mark ${ticks.length} done` : "Tick the done ones") : o.effect.type === "closePicks" && !o.effect.all ? (ticks.length ? `Close ${ticks.length}` : "Tick the ones to close") : o.effect.type === "retirePicks" && !o.effect.all && !o.effect.keep ? (ticks.length ? `Retire ${ticks.length}, keep the rest` : "Tick the ones to retire") : o.effect.type === "stoppedPicks" && !o.effect.all ? (ticks.length ? `${o.effect.act === "check" ? "Check" : "Send again"}: ${ticks.length}` : o.effect.act === "check" ? "Tick the ones to check" : "Tick the ones to send again") : o.label}
          </button>
        ))}
        {agentAction && (
          <button
            className="opt agent"
            disabled={busy}
            onClick={agentNow}
            title={explainAgentNow(agentAction, { typed: Boolean(note.trim()) })}
            onMouseEnter={() => setHover("agent-now")}
            onFocus={() => setHover("agent-now")}
            onBlur={() => setHover(undefined)}
          >
            <kbd>a</kbd><Icon name="bolt" />{agentAction === "prep" ? "Agent: brief me now" : AGENT_NOW_LABEL}
          </button>
        )}
      </div>
      <div className={`opt-explain ${hoverText ? "on" : ""}`} aria-live="polite" data-testid="opt-explain">
        {hoverText ?? "Point at a button to see exactly what it does."}
      </div>
      </>
      )}
      <div className="focus-foot">
        {canBack && <button className="skip" onClick={onBack} title="Previous card (←)">← Back</button>}
        <input
          ref={noteRef}
          className="note-in"
          value={note}
          onChange={(e) => { setNote(e.target.value); setCarried(false); }}
          onFocus={() => setNoteFocus(true)}
          onBlur={() => setNoteFocus(false)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); saveNote(); }
            if (e.key === "Escape") (e.target as HTMLInputElement).blur();
          }}
          placeholder={q.kind === "review" ? "What came out of it? (goes to triage)  ⌘↵ send" : "Tell me what to do, or correct me — I'll act on it  (n · ⌘↵)"}
        />
        {note.trim() && <button className="skip send" disabled={busy} onClick={saveNote}>Send ⌘↵</button>}
        <button className="skip" onClick={onSkip} title="Next card, nothing changes (s or →)">Next →</button>
      </div>
      {carried && note.trim() && <div className="ctx" style={{ color: "var(--text-2)" }}>The card you were writing on closed elsewhere. Your note is kept — ⌘↵ sends it to this card, or clear it.</div>}
      {noteErr && <div className="ctx" style={{ color: "var(--coral)" }}>Couldn't send: {noteErr}</div>}
    </div>
  );
}

/**
 * The cards waiting behind the one in front. Folded: the next few as chips and "+N more". "+N more" (or "Show all")
 * opens every waiting card as a list, so you can pick the one to answer instead of taking the queue's order; snoozed
 * cards are listed below with when they come back. Picking one brings it to the front (skip.ts jump).
 */
export function Queue({ queue, later = [], items, now, onPick, chips = 7 }: { queue: Question[]; later?: Question[]; items: Item[]; now: Date; onPick: (id: string) => void; chips?: number }) {
  const [open, setOpen] = useState(false);
  const rest = queue.slice(1);
  if (!rest.length && !later.length) return null;
  const row = (q: Question, when?: string) => {
    const [defBadge, tone] = Q_BADGE[q.kind];
    const it = q.itemId ? items.find((i) => i.id === q.itemId) : undefined;
    return (
      <button key={q.id} className="qrow" onClick={when ? undefined : () => { onPick(q.id); setOpen(false); }} disabled={Boolean(when)} title={when ? `Snoozed. Comes back ${when}.` : "Answer this one now"}>
        <span className={`badge ${tone}`}>{q.badge ?? defBadge}</span>
        <span className="qrow-t"><Md inline className="" text={q.prompt} /></span>
        <span className="qrow-m">{when ?? [it ? KIND_LABEL[it.kind] : "", it?.project, ago(q.createdAt, now.getTime())].filter(Boolean).join(" · ")}</span>
      </button>
    );
  };
  if (open) {
    return (
      <div className="queue-list" data-testid="queue-list">
        <div className="queue-list-h">
          <span>{rest.length} more waiting{later.length ? ` · ${later.length} snoozed` : ""}. Pick any to answer it first.</span>
          <button className="kbd-btn" onClick={() => setOpen(false)}>Show less ▴</button>
        </div>
        {rest.map((q) => row(q))}
        {later.length > 0 && <div className="queue-list-sub">Snoozed</div>}
        {[...later].sort((a, b) => (a.notBefore ?? "").localeCompare(b.notBefore ?? "")).map((q) => row(q, whenLabel(q.notBefore!, now)))}
      </div>
    );
  }
  return (
    <div className="queue">
      {rest.slice(0, chips).map((q) => (
        <button key={q.id} className="qchip" onClick={() => onPick(q.id)} title={q.prompt}>
          {q.prompt}
        </button>
      ))}
      {rest.length > chips && <button className="qchip more" onClick={() => setOpen(true)} title="Show every waiting card">+{rest.length - chips} more ▾</button>}
      {rest.length <= chips && rest.length > 2 && <button className="qchip more" onClick={() => setOpen(true)} title="Show every waiting card as a list">Show all ▾</button>}
      {later.length > 0 && <button className="qchip later" onClick={() => setOpen(true)} title="Show snoozed cards and when they come back">{later.length} snoozed</button>}
    </div>
  );
}

function relDay(iso: string) {
  const d = new Date(iso);
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(iso).setHours(0, 0, 0, 0)) / 86400000);
  const t = d.toTimeString().slice(0, 5);
  return days === 0 ? t : days === 1 ? `yesterday ${t}` : d.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

/**
 * Morning plan: at most three suggested and pre-ticked, with a reason each (src/shared/plan.ts). Picks sit on top,
 * the rest below by group. The list follows the live items. Typing filters every open item; ↵ on no match adds
 * it as a task. Unticked items on today go back to the backlog when you commit.
 */
function Planner({ items, picked, setPicked }: { items: Item[]; picked: string[]; setPicked: (x: string[]) => void }) {
  const view = useMemo(() => planView(items), [items]);
  const seeded = useRef(false);
  useEffect(() => {
    if (seeded.current) return;
    seeded.current = true;
    setPicked(view.suggested);
  }, [view]);
  // A pick that got closed or handed to an agent elsewhere drops out.
  useEffect(() => {
    const keep = picked.filter((id) => { const it = items.find((i) => i.id === id); return it && !["done", "dropped", "doing"].includes(it.status); });
    if (keep.length !== picked.length) setPicked(keep);
  }, [items]);
  const [q, setQ] = useState("");
  const [adding, setAdding] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const toggle = (id: string) => setPicked(picked.includes(id) ? picked.filter((x) => x !== id) : [...picked, id]);
  const byId = new Map(view.rows.map((r) => [r.item.id, r]));
  const results = q.trim() ? searchPlan(items, q) : [];
  const add = async () => {
    const title = q.trim();
    if (!title || adding) return;
    setAdding(true);
    try {
      const it = await api.add(title, "proposed") as Item;
      setPicked([...picked, it.id]);
      setQ("");
    } finally { setAdding(false); }
  };
  const row = (i: Item, why?: string, suggested?: boolean) => (
    <button key={i.id} className={`pick-row ${picked.includes(i.id) ? "on" : ""}`} onClick={() => toggle(i.id)}>
      <span className="tick">✓</span>
      <span style={{ minWidth: 0 }}>
        <div style={{ fontSize: 13.5 }}>{i.title}</div>
        <div className="meta">
          {suggested && <span className="tag suggest">suggested</span>}
          {why && <span className="why-tag">{why}</span>}
          {i.project && <span className="tag proj">{i.project}</span>}
          {!["today", "proposed", "inbox"].includes(i.status) && <span className="tag">{i.status}</span>}
        </div>
      </span>
      <span className="tag">{KIND_LABEL[i.kind]}</span>
    </button>
  );
  const pickedItems = picked.map((id) => items.find((i) => i.id === id)).filter((i): i is Item => Boolean(i));
  const groups: Array<[PlanGroup, string]> = [["today", "Already on today"], ["due", "Due or scheduled"], ["backlog", "From the backlog"]];
  const todayLeft = view.rows.filter((r) => r.group === "today" && !picked.includes(r.item.id)).length;
  return (
    <div className="planner">
      <div className="plan-search">
        <input
          ref={inputRef}
          className="note-in"
          value={q}
          placeholder="Find anything open, or type a new task and press ↵"
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") { setQ(""); (e.target as HTMLInputElement).blur(); }
            if (e.key === "Enter" && q.trim()) { e.preventDefault(); if (results.length === 1 && !picked.includes(results[0]!.id)) { toggle(results[0]!.id); setQ(""); } else if (!results.length) add(); }
          }}
        />
      </div>
      <div className="pick">
        {q.trim() ? (
          <>
            {results.map((i) => row(i, byId.get(i.id)?.why))}
            <button className="pick-row add-row" disabled={adding} onClick={add}>
              <span className="tick">+</span>
              <span>Add “{q.trim()}” as a task for today{!results.length && <kbd style={{ marginLeft: 8 }}>↵</kbd>}</span>
              <span />
            </button>
          </>
        ) : (
          <>
            <div className="pick-h">Today's picks <span>{pickedItems.length}{pickedItems.length > 3 ? " · three's the point" : ""}</span></div>
            {pickedItems.length ? pickedItems.map((i) => row(i, byId.get(i.id)?.why, view.suggested.includes(i.id))) : <div className="pick-empty">Nothing picked. Tick something below, or type a task above.</div>}
            {groups.map(([g, label]) => {
              const rs = view.rows.filter((r) => r.group === g && !picked.includes(r.item.id));
              return rs.length ? (
                <div key={g}>
                  <div className="pick-h">{label}</div>
                  {rs.map((r) => row(r.item, r.why))}
                </div>
              ) : null;
            })}
          </>
        )}
      </div>
      <div className="pick-foot">
        {todayLeft > 0 && <span>{todayLeft} unticked on today go back to the backlog.</span>}
        {view.withAgents > 0 && <span>{view.withAgents} with agents, not shown.</span>}
        {view.hiddenIdeas > 0 && <span>{view.hiddenIdeas} agent ideas hidden. Search finds them.</span>}
      </div>
    </div>
  );
}

export function Wrap({ items }: { items: Item[] }) {
  const todayStr = new Date().toDateString();
  const rows = items.filter(
    (i) => ["today", "doing"].includes(i.status) || (i.confirmedAt && new Date(i.confirmedAt).toDateString() === todayStr && i.status !== "dropped"),
  );
  if (!rows.length) return <div className="empty" style={{ marginTop: 12 }}>Nothing was committed today. Honest answer — save it anyway.</div>;
  const set = (i: Item, s: "done" | "carry" | "waiting" | "dropped") => {
    if (s === "carry") return api.carry(i.id);
    return api.setStatus(i.id, s as ItemStatus);
  };
  return (
    <div className="pick">
      {rows.map((i) => (
        <div key={i.id} className="pick-row" style={{ gridTemplateColumns: "1fr auto" }}>
          <Md inline className="" text={i.title} />
          <span className="seg">
            <button className={`${i.status === "done" ? "on done" : ""}`} onClick={() => set(i, "done")}>Done</button>
            <button className={`${i.status === "scheduled" ? "on" : ""}`} onClick={() => set(i, "carry")}>Carry</button>
            <button className={`${i.status === "waiting" ? "on wait" : ""}`} onClick={() => set(i, "waiting")}>Waiting</button>
            <button className={`${i.status === "dropped" ? "on drop" : ""}`} onClick={() => set(i, "dropped")}>Drop</button>
          </span>
        </div>
      ))}
    </div>
  );
}

// ── Items ─────────────────────────────────────────────────────────────────
export function ItemRow({ it, onOpen, selected, compact }: { it: Item; onOpen: () => void; selected?: boolean; compact?: boolean }) {
  const now = new Date();
  const stop = (fn: () => unknown) => (e: React.MouseEvent) => { e.stopPropagation(); fn(); };
  return (
    <div className={`item k-${it.kind} ${it.status} ${selected ? "sel" : ""}`} onClick={onOpen}>
      {compact ? (
        <button className="check" onClick={stop(() => api.setStatus(it.id, it.status === "done" ? "today" : "done"))}>✓</button>
      ) : (
        <span className="glyph"><Icon name={it.kind} /></span>
      )}
      <div style={{ minWidth: 0 }}>
        <div className="title"><Md inline className="" text={it.title} /></div>
        <div className="meta">
          {it.project && <span className="tag proj">{it.project}</span>}
          {it.scheduledFor && it.status === "scheduled" && <span className="tag when">⏱ {whenLabel(it.scheduledFor, now)}</span>}
          {it.when && it.status !== "scheduled" && <span className="tag when">{it.when}</span>}
          {it.signals?.pineapple && <span className="tag src-pineapple">🍍</span>}
          {it.source.type !== "memory" && !compact && <span className={`tag src-${it.source.type}`}>{it.source.label ?? it.source.type}</span>}
          {it.signals?.killDate && !["done", "dropped"].includes(it.status) && <span className="tag warn">kill {it.signals.killDate.slice(5)}</span>}
          {it.signals?.stateUnknown && !it.confirmedAt && !compact && <span className="tag">state?</span>}
          {it.status === "doing" && <span className="tag src-agent">🛰 in progress</span>}
          {it.links?.slice(0, 2).map((l) => (
            <a key={l} className="tag" href={l} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>{shortUrl(l)}</a>
          ))}
        </div>
      </div>
      <div className="quick">
        {!compact && it.status !== "today" && <button className="qbtn" title="Today" onClick={stop(() => api.setStatus(it.id, "today"))}><Icon name="sun" /></button>}
        {!compact && <button className="qbtn good" title="Done" onClick={stop(() => api.setStatus(it.id, "done"))}><Icon name="check" /></button>}
        <button className="qbtn" title="Waiting" onClick={stop(() => api.setStatus(it.id, "waiting"))}><Icon name="wait" /></button>
        <button className="qbtn bad" title="Drop" onClick={stop(() => api.setStatus(it.id, "dropped"))}><Icon name="x" /></button>
      </div>
    </div>
  );
}

const LANES: Array<{ id: string; label: string; test: (i: Item) => boolean }> = [
  { id: "inbox", label: "Captured", test: (i) => i.status === "inbox" },
  { id: "proposed", label: "Proposed", test: (i) => i.status === "proposed" },
  { id: "scheduled", label: "Scheduled", test: (i) => i.status === "scheduled" },
  { id: "waiting", label: "Waiting", test: (i) => i.status === "waiting" },
  { id: "done", label: "Closed", test: (i) => i.status === "done" || i.status === "dropped" },
];

export function Board({ items, selected, onOpen, onPile }: { items: Item[]; selected?: string; onOpen: (id: string) => void; onPile?: () => void }) {
  const [lane, setLane] = useState<string>(() => (items.some((i) => i.status === "inbox") ? "inbox" : "proposed"));
  const [q, setQ] = useState("");
  // Folded by default: the tabs (with counts) stay as a one-line header; a tab or the chevron opens it.
  // Open/closed is remembered per browser (whq:open:lists), so a list you keep open stays open after a reload.
  const [open, setOpen] = useStoredFlag("whq:open:lists", false);
  const L = LANES.find((l) => l.id === lane)!;
  const list = items
    .filter(L.test)
    .filter((i) => !q || `${i.title} ${i.project ?? ""} ${i.detail ?? ""}`.toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) => (lane === "scheduled" ? (a.scheduledFor ?? "").localeCompare(b.scheduledFor ?? "") : score(b) - score(a) || b.updatedAt.localeCompare(a.updatedAt)));
  return (
    <div className={`panel board ${open ? "" : "folded"}`}>
      <div className="lanes-h">
        <FoldToggle open={open} onToggle={() => setOpen((x) => !x)} label="lists" />
        {LANES.map((l) => (
          <button key={l.id} className={`lane-tab ${open && lane === l.id ? "on" : ""}`} onClick={() => { setLane(l.id); setOpen(true); }}>
            {l.label} <span className="n">{items.filter(l.test).length}</span>
          </button>
        ))}
        {open && <input className="filter-in" placeholder="Filter…" value={q} onChange={(e) => setQ(e.target.value)} />}
      </div>
      {open && lane === "proposed" && onPile && list.length > 10 && (
        <div className="pile-hint">
          {list.length} proposed is a lot to scroll. <button className="kbd-btn" onClick={onPile}>Sort the pile →</button> filters by age and source and acts on many at once.
        </div>
      )}
      {open && (
        <div className="items">
          {list.map((i) => <ItemRow key={i.id} it={i} selected={selected === i.id} onOpen={() => onOpen(i.id)} />)}
          {!list.length && <div className="empty">{lane === "inbox" ? "No fresh captures. Transcripts and 🍍 land here." : "Nothing here."}</div>}
        </div>
      )}
    </div>
  );
}

export function TodayPanel({ items, jobs = [], onOpen, selected }: { items: Item[]; jobs?: Job[]; onOpen: (id: string) => void; selected?: string }) {
  // Your open items + the last couple of hours' closures (src/shared/committed.ts); agent-run work is in Agents.
  const { rows: list, open: openCount, doneToday, withAgents } = committedView(items, jobs);
  const [adding, setAdding] = useState("");
  // Folded by default to a one-line header with the count; click it to see the list and the add box.
  // Open/closed is remembered per browser (whq:open:committed).
  const [open, setOpen] = useStoredFlag("whq:open:committed", false);
  return (
    <div className={`panel today ${open ? "" : "folded"}`}>
      <button className="panel-h fold-h" aria-expanded={open} onClick={() => setOpen((x) => !x)} title={open ? "Collapse" : "Show commitments"}>
        <Chev open={open} />
        <h3>Committed</h3>
        <span className="count" title="Open items">{openCount}</span>
        {doneToday > 0 && <span className="act">{doneToday} done today</span>}
      </button>
      {open && (
        <>
          <div className="items">
            {list.map((i) => <ItemRow key={i.id} it={i} compact selected={selected === i.id} onOpen={() => onOpen(i.id)} />)}
            {!list.length && <div className="empty">Nothing committed yet. The morning plan fixes that.</div>}
          </div>
          {withAgents > 0 && <div className="empty" style={{ fontSize: 12 }}>{withAgents} more with agents: see Agents.</div>}
          <input
            className="note-in"
            style={{ marginTop: 10, width: "100%" }}
            placeholder="+ Add a commitment"
            value={adding}
            onChange={(e) => setAdding(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && adding.trim()) { api.add(adding.trim()); setAdding(""); } }}
          />
        </>
      )}
    </div>
  );
}

function Chev({ open }: { open: boolean }) {
  return (
    <svg className={`chev ${open ? "on" : ""}`} width="12" height="12" viewBox="0 0 12 12" aria-hidden>
      <path d="M4.5 2.5 8 6l-3.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** Chevron that opens and closes a folded panel. */
export function FoldToggle({ open, onToggle, label }: { open: boolean; onToggle: () => void; label: string }) {
  return (
    <button className="fold-btn" aria-expanded={open} onClick={onToggle} title={open ? `Collapse ${label}` : `Show ${label}`}>
      <Chev open={open} />
    </button>
  );
}

// ── Coaching ──────────────────────────────────────────────────────────────
/** The nightly reflection's "one thing to try", so the tip doesn't depend on a briefing running. */
export function CoachingPanel({ c, now }: { c?: Coaching; now: Date }) {
  const [open, setOpen] = useState(false);
  const [added, setAdded] = useState(false);
  // Folded by default to the move's first line: the M5 move card asks about it at its time anyway, so the full
  // text doesn't need the column all day. Remembered per browser (whq:open:coach).
  const [full, setFull] = useStoredFlag("whq:open:coach", false);
  if (!c) return null;
  const age = Math.round((now.getTime() - Date.parse(`${c.date}T12:00:00`)) / 86_400_000);
  const stale = age > 2;
  const tone = /^(strong|on track|good)/i.test(c.signal) ? "leaf" : /^(weak|below|off)/i.test(c.signal) ? "coral" : "violet";
  const lines = c.move.split("\n").filter((l) => l.trim());
  const first = lines.map((l) => l.replace(/^\s*(?:[-*]|\d+\.)\s+/, "").replace(/\*\*|`/g, "").trim()).find(Boolean) ?? "";
  return (
    <div className={`panel coaching ${full ? "" : "folded"}`}>
      <div className="panel-h">
        <button className="fold-h coach-fold" aria-expanded={full} onClick={() => setFull((x) => !x)} title={full ? "Collapse" : "Show the whole move"}>
          <Chev open={full} />
          <h3>One thing to try</h3>
        </button>
        {c.signal && <span className={`badge ${tone}`} title="This week's M5 signal, from the nightly reflection">{c.signal}</span>}
        <a className="act" href={c.url} title={`Open the reflection it came from (${c.file})`}>{stale ? <span style={{ color: "var(--coral)" }}>{c.date.slice(5)} · stale</span> : c.date.slice(5)}</a>
      </div>
      {!full && (
        <button className="coach-peek" onClick={() => setFull(true)} title="Show the whole move">
          <Md text={first} inline />
        </button>
      )}
      {!full && <CoachTrack history={c.history ?? []} />}
      {full && <>
      {c.when && <div className="coach-when">{c.when}</div>}
      <div className="coach-move">
        {lines.map((l, i) => {
          const depth = Math.min(3, Math.floor((/^\s*/.exec(l)![0].length) / 2));
          const num = /^\s*(\d+)\.\s+/.exec(l)?.[1];
          const text = l.replace(/^\s*(?:[-*]|\d+\.)\s+/, "");
          return (
            <div key={i} className="coach-line" style={{ paddingLeft: depth * 14 }}>
              <span className="coach-mark">{num ? `${num}.` : /^\s*[-*]\s/.test(l) ? "•" : ""}</span>
              <Md text={text} inline />
            </div>
          );
        })}
      </div>
      <CoachTrack history={c.history ?? []} />
      <div className="coach-foot">
        {(c.wins.length > 0 || c.gaps.length > 0) && (
          <button className="kbd-btn" onClick={() => setOpen((x) => !x)}>{open ? "Hide" : "Why"} ({c.wins.length} wins · {c.gaps.length} gaps)</button>
        )}
        <span className="spacer" />
        <button className="kbd-btn" disabled={added || !first} title="Adds the move's first line as a task on your Committed list for today. No agent is sent." onClick={() => { api.add(`M5: ${first}`.slice(0, 160)); setAdded(true); }}>
          {added ? "Added to Committed ✓" : "+ Add to Committed"}
        </button>
      </div>
      {open && (
        <div className="coach-why">
          {c.wins.length > 0 && <><div className="coach-h">Did well</div>{c.wins.map((w, i) => <div key={i} className="coach-line"><span className="coach-mark" style={{ color: "var(--leaf)" }}>+</span><Md text={w} inline /></div>)}</>}
          {c.gaps.length > 0 && <><div className="coach-h">Below M5</div>{c.gaps.map((w, i) => <div key={i} className="coach-line"><span className="coach-mark" style={{ color: "var(--coral)" }}>−</span><Md text={w} inline /></div>)}</>}
        </div>
      )}
      </>}
    </div>
  );
}

const COACH_OUTCOME: Record<CoachOutcome["outcome"], { label: string; mark: string; color: string }> = {
  done: { label: "Done", mark: "✓", color: "var(--leaf)" },
  agent: { label: "Handed off", mark: "→", color: "var(--sky)" },
  not: { label: "Not today", mark: "✕", color: "var(--coral)" },
  missed: { label: "No answer", mark: "·", color: "var(--text-3)" },
};

/** Did the moves happen: the latest answer, and a dot per recent move (oldest left). */
export function CoachTrack({ history }: { history: CoachOutcome[] }) {
  if (!history.length) return null;
  const last = history[0]!;
  const o = COACH_OUTCOME[last.outcome];
  const done = history.filter((h) => h.outcome === "done").length;
  const handed = history.filter((h) => h.outcome === "agent" || h.via === "agent").length;
  const text = (h: CoachOutcome) => `${COACH_OUTCOME[h.outcome].label}${h.via === "agent" ? " (via agent)" : ""}`;
  return (
    <div className="coach-track">
      <span title={last.note ? `${text(last)} — ${last.note}` : undefined}>
        {last.date.slice(5)}: <b style={{ color: o.color }}>{text(last)}</b>
      </span>
      <span className="spacer" />
      <span className="coach-dots" aria-hidden>
        {[...history].reverse().map((h) => (
          <span key={h.date} title={`${h.date.slice(5)}: ${text(h)}${h.note ? ` — ${h.note}` : ""}`} style={{ color: COACH_OUTCOME[h.outcome].color }}>{COACH_OUTCOME[h.outcome].mark}</span>
        ))}
      </span>
      <span title={handed ? `${handed} handed to an agent` : undefined}>{history.length > 1 ? `${done} of last ${history.length} done` : done ? "done" : "not done"}</span>
    </div>
  );
}

// ── Agents ────────────────────────────────────────────────────────────────
/** Options that act on the card's ticked picks: no tick and no note, nothing to do. */
const needsTicks = (e: Effect) => e.type === "prepMeetings" || ((e.type === "donePicks" || e.type === "closePicks" || e.type === "stoppedPicks") && !e.all) || (e.type === "retirePicks" && !e.all && !e.keep);

/**
 * Would tapping this do nothing? Tick options with no tick and no note. closePicks never reads a note: "Close ticked"
 * needs a tick even with one, and "Close all" refuses one (the server keeps the card). Button and number keys both use it.
 */
export function blockedOption(e: Effect, ticked: number, note: string) {
  const typed = Boolean(note.trim());
  if (e.type === "closePicks") return e.all ? typed : !ticked;
  // Same as closePicks: ticks drop items, a note never picks them. "Keep all" needs nothing.
  if (e.type === "retirePicks") return e.keep ? false : e.all ? typed : !ticked;
  // A note goes to the agents; it never picks rows.
  if (e.type === "stoppedPicks") return !e.all && !ticked;
  return needsTicks(e) && !ticked && !typed;
}

/** Agents finished in the last this-many hours show in the panel; older ones are in each item's drawer. */
export const RECENT_AGENT_HOURS = 12;
/** Finished agents listed before "N more". */
export const RECENT_AGENT_ROWS = 3;

/**
 * Your agents: the ones sent on items (live first, full card; finished in the last RECENT_AGENT_HOURS as one-line
 * rows). Sweeps and triage runs are background plumbing whose state the top bar's chips already show: hidden behind
 * "N background runs" unless one failed. 11-18: the panel was mostly finished "Scan meeting transcripts" cards.
 */
export function AgentsPanel({ jobs, cmux, load, questions = [], now = Date.now() }: { jobs: Job[]; cmux: boolean; load?: LoadNow; questions?: Question[]; now?: number }) {
  const [bg, setBg] = useState(false);
  const [more, setMore] = useState(false);
  const isLive = (j: Job) => ["running", "blocked", "queued"].includes(j.status);
  const mine = jobs.filter((j) => j.kind === "action");
  const background = jobs.filter((j) => j.kind !== "action");
  const live = mine.filter(isLive);
  const recent = mine.filter((j) => !isLive(j) && now - Date.parse(j.finishedAt ?? j.createdAt) < RECENT_AGENT_HOURS * 3_600_000);
  // A failed sweep is news (its chip goes red too, but it's easy to miss): it shows until a later run of the same sweep.
  const failedBg = background.filter((j) => j.status === "failed" && !background.some((x) => x.name === j.name && x.createdAt > j.createdAt));
  const shownRecent = more ? recent : recent.slice(0, RECENT_AGENT_ROWS);
  return (
    <div className="panel">
      <div className="panel-h">
        <h3>Agents</h3>
        {live.length > 0 && <span className="count" style={{ color: "var(--sky)" }}>{live.length} live</span>}
        {load && <LoadChip load={load} />}
        <span className="act" title="Dispatched actions open as pi sessions in the cmux 'Work HQ' group">{cmux ? "cmux ✓" : "headless"}</span>
      </div>
      <BossButton jobs={jobs} questions={questions} />
      {!live.length && !recent.length && <div className="empty">No agents running. “Agent: deal with it now” on a card, or “Brief me” on a meeting, sends one.</div>}
      {live.map((j) => <JobCard key={j.id} j={j} />)}
      {shownRecent.length > 0 && <div className="jobs-sub">Finished</div>}
      {shownRecent.map((j) => <JobRow key={j.id} j={j} />)}
      {recent.length > RECENT_AGENT_ROWS && (
        <button className="kbd-btn jobs-more" onClick={() => setMore((x) => !x)}>{more ? "Show fewer" : `${recent.length - RECENT_AGENT_ROWS} more finished`}</button>
      )}
      {failedBg.map((j) => <JobCard key={j.id} j={j} />)}
      {background.length > 0 && (
        <button className="kbd-btn jobs-more" onClick={() => setBg((x) => !x)} title="Calendar and transcript sweeps, triage of what you type. Their status is also on the chips in the top bar.">
          {bg ? "Hide background runs" : `${background.filter(isLive).length ? `${background.filter(isLive).length} running · ` : ""}${background.length} background runs`}
        </button>
      )}
      {bg && background.filter((j) => !failedBg.includes(j)).slice(0, 8).map((j) => <JobRow key={j.id} j={j} />)}
    </div>
  );
}

/** A one-line job: finished agents and background runs. Click the title to read its summary. */
function JobRow({ j }: { j: Job }) {
  const [open, setOpen] = useState(false);
  const dot = { queued: "run", running: "run", blocked: "run", done: "ok", failed: "err" }[j.status];
  if (open) return <div className="job-wrap"><JobCard j={j} /><button className="kbd-btn" onClick={() => setOpen(false)}>Less</button></div>;
  return (
    <button className={`job-row ${j.status}`} onClick={() => setOpen(true)} title={j.summary ?? j.error ?? j.title}>
      <span className={`dot ${dot}`} />
      <span className="name">{j.title}</span>
      <span className="when">{ago(j.finishedAt ?? j.startedAt ?? j.createdAt)}</span>
    </button>
  );
}

/**
 * "Boss check": when several agents say they're waiting on you, one agent checks which are real (PR merged? job
 * gone?), closes the stale cards and leaves the short list. Shown from BOSS_MIN things waiting, or while one runs.
 */
export function BossButton({ jobs, questions, min = BOSS_MIN }: { jobs: Job[]; questions: Question[]; min?: number }) {
  const n = waitingOnYou(questions, jobs);
  const running = jobs.find((j) => j.kind === "action" && j.name === "boss" && ["running", "blocked", "queued"].includes(j.status));
  if (!running && n < min) return null;
  return (
    <div className="boss" data-testid="boss">
      <span>{n} agent{n === 1 ? "" : "s"} say{n === 1 ? "s" : ""} they need you</span>
      <button
        className="mini"
        disabled={Boolean(running)}
        title="Send one agent to check every agent card and waiting session against the real state (PRs, tickets, jobs), close the stale ones and leave you the real asks"
        onClick={() => api.bossCheck()}
      >
        {running ? "Boss checking…" : "Boss check: which are real?"}
      </button>
    </div>
  );
}

/** Latest 1-min load average. Gold above the core count, coral above pi.maxLoad (launches are held). */
export function LoadChip({ load }: { load: LoadNow }) {
  const held = load.max > 0 && load.l1 > load.max;
  const color = held ? "var(--coral)" : load.l1 > load.cores ? "var(--gold)" : "var(--text-3)";
  const title =
    `Load average ${load.l1} / ${load.l5} / ${load.l15} (1 / 5 / 15 min) on ${load.cores} cores, ${load.jobs} agents running, at ${new Date(load.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.` +
    (load.max > 0 ? ` New launches hold while the 1-min load is above ${load.max}.` : "") +
    " History: /api/load";
  return (
    <span className="count" data-testid="load" title={title} style={{ color }}>
      load {load.l1.toFixed(1)}{held ? " · holding" : ""}
    </span>
  );
}

function JobCard({ j }: { j: Job }) {
  const dot = { queued: "run", running: "run", blocked: "run", done: "ok", failed: "err" }[j.status];
  return (
    <div className={`job ${j.status}`}>
      <div className="job-h">
        <span className={`dot ${dot}`} style={{ width: 7, height: 7, borderRadius: "50%", display: "inline-block" }} />
        <span className="name" title={j.title}>{j.title}</span>
        <span className="surface">{j.kind === "action" ? (j.surface === "cmux" ? "cmux" : "pi") : j.kind}</span>
      </div>
      {j.status === "blocked" && <div className="sum" style={{ color: "var(--gold)" }}>Waiting for you in cmux</div>}
      {["running", "queued"].includes(j.status) && j.tail.length > 0 && (
        <div className="tail">{j.tail.slice(-3).map((l, i) => <div key={i}>{l}</div>)}</div>
      )}
      {j.summary && !["running", "queued"].includes(j.status) && <div className="sum">{j.summary}</div>}
      {j.error && <div className="err">{j.error}</div>}
      <div className="job-acts">
        {j.workspace && <button className="mini" onClick={() => api.focusJob(j.id)} title="Switch to this agent's terminal in cmux, to watch, nudge or take over.">Open in cmux ↗</button>}
        {["running", "queued", "blocked"].includes(j.status) && <button className="mini" onClick={() => api.cancelJob(j.id)} title="Stop this agent now and close its terminal. Anything it already did stays done.">Stop</button>}
        <span style={{ marginLeft: "auto", fontSize: 11, color: "var(--text-3)" }}>{ago(j.finishedAt ?? j.startedAt ?? j.createdAt)}</span>
      </div>
    </div>
  );
}

// ── Journal ───────────────────────────────────────────────────────────────
export function JournalPanel({ journal, onAll, onOpenItem }: { journal: JournalEntry[]; onAll: () => void; onOpenItem?: (id: string) => void }) {
  const pending = journal.filter((j) => !j.synced).length;
  return (
    <div className="panel">
      <div className="panel-h">
        <h3>Journal</h3>
        {pending > 0 && <span className="count" title="Not yet written to memory" style={{ color: "var(--gold)" }}>{pending} unsaved</span>}
        <button className="act" onClick={onAll}>All →</button>
      </div>
      {journal.slice(0, 10).map((j) => <JRow key={j.id} j={j} onOpen={onOpenItem} />)}
      {!journal.length && <div className="empty">Every decision you make here is written down, then saved to memory.</div>}
    </div>
  );
}

/** A row tied to an item opens its drawer, so you can reopen or redispatch something closed by mistake. */
export function JRow({ j, onOpen }: { j: JournalEntry; onOpen?: (id: string) => void }) {
  const id = j.itemId;
  const link = id && onOpen
    ? {
        role: "button",
        tabIndex: 0,
        title: "Open item",
        onClick: () => onOpen(id),
        onKeyDown: (e: { key: string; preventDefault: () => void }) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpen(id); } },
      }
    : {};
  return (
    <div className={id && onOpen ? "jr link" : "jr"} {...link}>
      <time>{hhmm(j.at)}</time>
      <div className={`who-${j.who}`}>{j.text}{!j.synced && <span className="unsynced" title="Not in memory yet" />}</div>
    </div>
  );
}

export function JournalPage({ journal, journalPath, onOpenItem }: { journal: JournalEntry[]; journalPath?: string; onOpenItem?: (id: string) => void }) {
  const byDay = new Map<string, JournalEntry[]>();
  for (const j of journal) {
    const d = new Date(j.at).toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" });
    byDay.set(d, [...(byDay.get(d) ?? []), j]);
  }
  return (
    <div className="journal-page">
      <div className="panel" style={{ marginBottom: 8 }}>
        <div className="md">
          Everything you decide, correct or dictate lands here first.{" "}
          {journalPath
            ? <>Every few minutes it's written to <code>{journalPath}</code> in memory, so your briefings and reflections read it before trusting anything that says “state unknown”.</>
            : <>Connect a memory server (<code>memory.url</code> in the config) and it's saved there too, for briefings and reflections to read.</>}
        </div>
      </div>
      {[...byDay.entries()].map(([d, list]) => (
        <div key={d}>
          <div className="day-h">{d}</div>
          {list.map((j) => <JRow key={j.id} j={j} onOpen={onOpenItem} />)}
        </div>
      ))}
    </div>
  );
}

// ── Drawer ────────────────────────────────────────────────────────────────
/**
 * The context first: a plain-English read on demand ("Explain simply", no tools, a few seconds), the source
 * quote with where it came from, then the detail split for skimming (lead sentence + bullets, long ones folded).
 */
function WhySection({ it }: { it: Item }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | undefined>();
  useEffect(() => { setBusy(false); setErr(undefined); }, [it.id]);
  const ex = it.explain;
  const stale = Boolean(ex && ex.for !== explainKey(it));
  const run = async () => {
    if (busy) return;
    setBusy(true);
    setErr(undefined);
    try { await api.explain(it.id); }
    catch (e) { setErr((e as Error).message); }
    finally { setBusy(false); }
  };
  return (
    <div className="sec why">
      <div className="sec-h">
        <h4>Why this exists</h4>
        <button className="mini" disabled={busy} onClick={run} title="A short plain-English read of this item. Uses only what's written here.">
          {busy ? <><span className="thinking"><i /><i /><i /></span> Explaining…</> : ex ? (stale ? "Explain again (changed)" : "Explain again") : "Explain simply"}
        </button>
      </div>
      {ex && (
        <div className={`explain ${stale ? "stale" : ""}`}>
          <div className="explain-row"><b>What</b><Md inline className="md" text={ex.what} /></div>
          {ex.why && <div className="explain-row"><b>Why</b><Md inline className="md" text={ex.why} /></div>}
          {ex.done && <div className="explain-row"><b>Done</b><Md inline className="md" text={ex.done} /></div>}
          {ex.terms?.length ? (
            <dl className="terms">
              {ex.terms.map((t) => <div key={t.term}><dt>{t.term}</dt><dd>{t.meaning}</dd></div>)}
            </dl>
          ) : null}
          <div className="explain-foot">Plain-English read · {ago(ex.at)}{stale ? " · the item changed since" : ""}</div>
        </div>
      )}
      {err && <div className="ctx" style={{ color: "var(--coral)" }}>Couldn't explain: {err}</div>}
      {it.source.quote && (
        <blockquote className="quote-block">
          “{it.source.quote}”
          <cite>{it.source.label ?? it.source.type}</cite>
        </blockquote>
      )}
      {it.detail ? <Md skim collapseAfter={5} text={it.detail} /> : !it.source.quote && !ex && <div className="empty-why">No detail written down. “Explain simply” works from the title alone.</div>}
    </div>
  );
}

const STATUSES: ItemStatus[] = ["inbox", "proposed", "today", "scheduled", "doing", "waiting", "done", "dropped"];

export function Drawer({ it, journal, jobs, onClose }: { it: Item; journal: JournalEntry[]; jobs: Job[]; onClose: () => void }) {
  const [note, setNote] = useState("");
  const [at, setAt] = useState("");
  const titleRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && !(e.target as HTMLElement)?.closest("textarea, input, h2") && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  const history = journal.filter((j) => j.itemId === it.id);
  const itemJobs = jobs.filter((j) => j.itemId === it.id);
  const sendNote = async () => {
    if (!note.trim()) return;
    await api.patch(it.id, { note: note.trim() });
    setNote("");
  };
  const quick = (label: string, d: Date) => (
    <button key={label} className="st" onClick={() => api.schedule(it.id, d.toISOString(), label)}>{label}</button>
  );
  const t = (h: number, m: number, plus = 0) => { const d = new Date(); d.setDate(d.getDate() + plus); d.setHours(h, m, 0, 0); return d; };
  return (
    <>
      <div className="scrim" onClick={onClose} />
      <aside className="drawer">
        <div className="drawer-h">
          <div className="row">
            <span className={`badge ${it.status === "done" ? "leaf" : it.status === "dropped" ? "coral" : "quiet"}`}>{it.status}</span>
            <select
              className="tag"
              value={it.kind}
              onChange={(e) => api.patch(it.id, { kind: e.target.value })}
              style={{ background: "var(--surface-2)", border: 0, color: "var(--text-2)" }}
              title="Correct the kind"
            >
              {Object.entries(KIND_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
            {it.project && <span className="tag proj">{it.project}</span>}
            <span className="spacer" />
            <button className="qbtn" onClick={onClose}><Icon name="x" /></button>
          </div>
          <h2
            ref={titleRef}
            contentEditable
            suppressContentEditableWarning
            onBlur={(e) => { const v = e.currentTarget.textContent?.trim(); if (v && v !== it.title) api.patch(it.id, { title: v }); }}
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); e.currentTarget.blur(); } }}
          >{it.title}</h2>
          {ticketKeys(`${it.title} ${it.detail ?? ""}`).length > 0 && (
            <div className="tickets">
              {ticketKeys(`${it.title} ${it.detail ?? ""}`).map((k) => <a key={k} className="ticket" href={ticketUrl(k)} target="_blank" rel="noreferrer">{k} ↗</a>)}
            </div>
          )}
        </div>
        <div className="drawer-b">
          <WhySection it={it} />

          <div className="sec">
            <h4>State</h4>
            <div className="status-row">
              {STATUSES.map((s) => (
                <button key={s} className={`st ${it.status === s ? "on" : ""}`} onClick={() => api.setStatus(it.id, s)}>{s}</button>
              ))}
            </div>
          </div>

          <div className="sec">
            <h4>Correct me</h4>
            <div className="correct">
              <textarea
                value={note}
                placeholder="What's actually true? “Sam owns this now”, “not a ticket, just a chat”… Goes to memory. An instruction (“do it”, “ask Sam…”, “check…”) gets acted on."
                onChange={(e) => setNote(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) sendNote(); }}
              />
            </div>
            <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
              <button className="mini" onClick={sendNote}>Save note ⌘↵</button>
              <button className="mini" onClick={() => note.trim() && api.say(`About "${it.title}" (${it.id}): ${note.trim()}`).then(() => setNote(""))}>
                Let triage apply it
              </button>
            </div>
          </div>

          <div className="sec">
            <h4>Send an agent</h4>
            <div className="actions-grid">
              {ACTIONS.filter((a) => it.kind === "post" || !["draft", "publish"].includes(a.action)).map((a) => (
                <button key={a.action} className="act-btn" onClick={() => api.dispatch(it.id, a.action, note.trim() || undefined)}>
                  <Icon name={a.action} />
                  <b>{a.label}</b>
                  <span>{a.hint}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="sec">
            <h4>When</h4>
            <div className="sched-row">
              {quick("in 1 hour", new Date(Date.now() + 3600_000))}
              {quick("14:00", t(14, 0))}
              {morningButtons().map((b) => quick(b.label, b.at))}
              <input type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} />
              {at && <button className="st on" onClick={() => api.schedule(it.id, new Date(at).toISOString())}>Set</button>}
            </div>
          </div>

          <div className="sec">
            <h4>Source</h4>
            <div className="md">
              {it.source.type}{it.source.label ? ` · ${it.source.label}` : ""}
              {it.source.url && <> · <a href={it.source.url} target="_blank" rel="noreferrer">open</a></>}
              {it.confidence !== undefined && ` · confidence ${Math.round(it.confidence * 100)}%`}
              {it.confirmedAt ? ` · you confirmed ${ago(it.confirmedAt)}` : " · not confirmed by you yet"}
            </div>
            {it.links?.length ? (
              <div className="meta" style={{ marginTop: 8 }}>
                {it.links.map((l) => <a key={l} className="tag" href={l} target="_blank" rel="noreferrer">{shortUrl(l)}</a>)}
              </div>
            ) : null}
          </div>

          {it.next && (
            <div className="sec">
              <h4>Next step{it.next.closed ? ` won't run: ${shortUrl(it.next.closed)} closed unmerged` : it.next.firedAt ? `, offered ${ago(it.next.firedAt)}` : ", once these land"}</h4>
              <div className="meta">
                {it.next.refs.map((l) => <a key={l} className="tag" href={l} target="_blank" rel="noreferrer">{shortUrl(l)}</a>)}
              </div>
              <div className="md" style={{ marginTop: 6 }}>{it.next.prompt}</div>
            </div>
          )}

          {itemJobs.length > 0 && (
            <div className="sec">
              <h4>Agents on this</h4>
              {itemJobs.map((j) => <JobCard key={j.id} j={j} />)}
            </div>
          )}

          {history.length > 0 && (
            <div className="sec">
              <h4>History</h4>
              <div className="hist">
                {history.map((j) => <div key={j.id}><time>{new Date(j.at).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" })}</time>{j.text}</div>)}
              </div>
            </div>
          )}
        </div>
      </aside>
    </>
  );
}
