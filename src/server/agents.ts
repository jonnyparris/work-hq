// Everything that runs pi. Three shapes:
//   sweep   — headless, read-only, scheduled (transcripts, calendar). Streams into the dashboard.
//   triage  — headless, no tools, fast. Turns the owner's words into state changes.
//   action  — interactive pi in a cmux workspace. Anything the owner dispatches. Highly visible.

import { type BulkRequest, deferHorizon, localDay } from "../shared/batch.ts";
import { nextWorkdayAt } from "../shared/workday.ts";
import { isAgentCard, isWaitingSession } from "../shared/boss.ts";
import { claimsDispatch, claimsStatus, parksDispatch } from "../shared/dead-button.ts";
import { explainKey, sentences } from "../shared/detail.ts";
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { loadavg } from "node:os";
import { resolve } from "node:path";
import type { ActionKind, AgentReport, Item, Job, JobKind, NoteDecision, QuestionOption } from "../shared/types.ts";
import * as cmux from "./cmux.ts";
import { config } from "./config.ts";
import { newId, nowIso } from "./db.ts";
import { type DemoScript, demoActionScript, demoSweepScript, feedLine } from "./demo.ts";
import { ACCESS_APP, accessReruns, type Dispatcher, errText, type Hub, isCrash, queuedNote, rerunLabel, sayFrom } from "./hub.ts";
import { GatewayToken } from "./gateway-token.ts";
import { backoffMs, isRateLimited, isTransient, LaunchGate, RunCap } from "./launch-gate.ts";
import { OtherAgents } from "./other-agents.ts";
import { overloaded } from "./load.ts";
import { assertShortArgs, PiPool, PiRpc, piStamp, type RunOutcome } from "./pi-rpc.ts";
import {
  actionPrompt, type BossCard, bossPrompt, calendarPrompt, calendarSweepPrompt, explainPrompt, notePrompt, openUrl, postSweepPrompt, schedulePrompt, SITE_LINK, SITE_POSTS,
  rejectedTranscriptTitles, stoppedJobNote, takeoverNote, transcriptSweepPrompt, triagePrompt, WIKI_DRAFTS,
} from "./prompts.ts";
import { cleanupWorktree, createWorktree, repoFor, type WorktreeResult } from "./worktrees.ts";
import { actionFor, WHEN_OPT } from "./prompter.ts";
import { foldStopped, isFoldCard } from "./stopped-fold.ts";
import { BACKFILL_TRIES, capSince, queueBackfill, refundBackfill, settleBackfill, startBackfill } from "./review-fold.ts";

/** The after-card's "Check for me": a verify agent reads what the stopped job left (see stoppedJobNote). */
export function checkStoppedOption(job: Pick<Job, "id" | "title" | "status" | "summary" | "error" | "session">): QuestionOption {
  return { id: "check", label: "Check for me", hint: "An agent reads its transcript, commits, MRs", effect: { type: "dispatch", action: "verify", note: stoppedJobNote(job) } };
}

/**
 * A stopped job's after-card leads with "Check for me" (primary) and puts "Done" last, quiet: Done claims the work
 * landed, and a stopped job is the one case that's least likely. 10-29: five stopped cards got "Done" within 5s,
 * two hadn't landed; 11-02 the same tap closed CF Access. Order matters twice over: the focus card's 1-key and the
 * deck row both take options in order. One primary per card, and the check takes it ("Still mine today" loses its
 * primary tone). Idempotent; no check option → unchanged.
 */
export function leadWithCheck(options: QuestionOption[]): QuestionOption[] {
  const check = options.find((o) => o.id === "check");
  if (!check) return options;
  const done = options.filter((o) => o.id === "done").map((o) => ({ ...o, tone: "quiet" as const }));
  const look = options.filter((o) => o.id === "look");
  const rest = options
    .filter((o) => !["check", "done", "look"].includes(o.id))
    .map(({ tone, ...o }) => (tone === "primary" ? o : { ...o, tone }));
  return [{ ...check, tone: "primary" }, ...rest, ...done, ...look];
}

/** Open cards an agent raised (or raised about an agent): what the boss check verifies. */
export function bossCards(hub: Hub): BossCard[] {
  const jobs = hub.store.jobs(500);
  return hub.store
    .questions("open")
    .filter(isAgentCard)
    .map((q) => {
      const item = q.itemId ? hub.store.item(q.itemId) : undefined;
      const askedBy = item
        ? jobs.filter((j) => j.kind === "action" && j.itemId === item.id && j.createdAt <= q.createdAt).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]
        : undefined;
      return { q, item, askedBy };
    });
}

const modelArgs = () => (config.pi.model ? ["--model", config.pi.model] : []);
const backoff = () => backoffMs({ minSec: config.pi.rateLimitBackoffSec[0] ?? 60, maxSec: config.pi.rateLimitBackoffSec[1] ?? 90 });
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** Tool-less triage: no tools, no context files, skills or prompt templates, no session file. */
const TRIAGE_FLAGS = ["-nt", "-nc", "-ns", "-np", "--no-session"];
const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);
/** One "Couldn't triage" card per mode + words, not per job: 11-27..12-08 the same Dodo model-watch line stacked
 *  eight cards, one per failed run. `from` (a `whq say --from` script) gets its own card: a fold across sources would
 *  mislabel it or its Retry. The owner's key is unchanged, so cards open from before `from` existed still fold; the
 *  NUL separator keeps typed words from posing as a script's. */
export function triageFailedKey(text: string, mode: TriageMode, from?: string) {
  return `triage-failed:${createHash("sha256").update(`${mode}\n${text.trim()}${from ? `\0from:${from}` : ""}`).digest("hex").slice(0, 16)}`;
}

/** How long a cmux turn that ended on a model error gets to recover (new turn or report) before the job fails. */
export const ERROR_GRACE_MS = 180_000;
/** A cmux job with no workspace that has written no beacon this long after it started is failed (see pollCmux). */
export const NO_BEACON_MS = 30 * 60_000;
export const NO_BEACON_ERROR = "no session beacon: never started or lost in a restart";
/**
 * A cmux job's workspace counts as closed only when the job started (or was adopted) at least WORKSPACE_GONE_MIN_MS
 * ago and `cmux tree` snapshots have missed it in a row for WORKSPACE_GONE_SPAN_MS: about five snapshots at pollCmux's
 * 3 s, never fewer than two. The first tree after a launch can miss the new workspace (11-09: job_mw9g8jfbhh74g got
 * "workspace closed" 0.18 s after launch, then reported done; 14 such false cards by 11-11).
 */
export const WORKSPACE_GONE_MIN_MS = 60_000;
export const WORKSPACE_GONE_SPAN_MS = 10_000;
/** A cmux session only gets the shared gateway token if it has at least this long left (see GatewayToken.env). */
export const CMUX_TOKEN_TTL_MS = 24 * 3600_000;
const RESUME_NUDGE = "Your last request failed on a provider rate limit. Carry on from where you stopped.";
/**
 * A cmux turn that ended on a network blip (isTransient) gets one nudge this long after it settled; a headless action
 * run gets one more run this long after it failed (Agents.actionBlipRetryMs).
 */
export const TRANSIENT_RETRY_MS = 60_000;
/** A headless action job's error when a restart killed it (boot fails it; takeOver sends one re-run). */
const RESTARTED = "server restarted mid-run";
/** kv: ids of restart-killed jobs whose takeover hasn't been handled yet (Agents.runTakeovers). */
const TAKEOVER_KV = "takeoverPending";

/** A tool-less triage that failed on a network blip waits this long before its one rerun (right after wake, Wi-Fi needs a moment). */
export const TRIAGE_BLIP_RETRY_MS = 10_000;
/**
 * A blip whose attempt ran longer than this (machine sleep excluded, rate-limit backoff included) isn't
 * rerun: the ask's request is still open, and a late blip plus a full 4-min rerun could hold it 8+ min.
 */
export const TRIAGE_BLIP_MAX_FIRST_MS = 60_000;
/**
 * A live job for the same action on the same item created this recently takes a new dispatch's note instead of a
 * second job. 11-16: a "Resume in the worktree" tap and a typed "so do it" on the item's after: card started two
 * WORK jobs 18 s apart; the second waited 51 minutes, then stood down.
 */
export const SAME_ACTION_WINDOW_MS = 10 * 60_000;
/** One line, safe to put in a prompt bullet or type into a terminal: no line breaks or control characters (C0, DEL, C1). */
const oneLine = (s?: string) => (s ?? "").replace(/[\s\x00-\x1f\x7f-\x9f]+/g, " ").trim();
const TRANSIENT_NUDGE = "Your last request failed on a network error (timeout or dropped connection). Carry on from where you stopped.";
const NUDGE = { rate: RESUME_NUDGE, transient: TRANSIENT_NUDGE } as const;

/**
 * `slept`: ms the laptop slept mid-run (rpc runner). A failure after a sleep gets rerun, not counted as a stall.
 * `sleepCaused`: it failed because of that sleep: a network blip or stall after it, not a timeout or a bad read (see sleepCaused()).
 */
type RunResult = { ok: boolean; text: string; error?: string; session?: string; toolsRan?: boolean; slept?: number; sleepCaused?: boolean };

interface Running {
  statusPath?: string;
  seenWork: boolean;
  proc?: ReturnType<typeof spawn>;
  /** rpc runner: abort this run (and stop its process if it's not a shared worker). */
  cancel?: () => void;
  /** cmux: rate-limit nudges sent so far, and the pending one (if any). */
  rateRetries?: number;
  retry?: { at: number; seq: number; sent?: number; kind: "rate" | "transient" };
  /** cmux: network-blip retry scheduled (one per job, back to 0 if a new turn beats it; a blip after it fails the job). */
  transientRetries?: number;
  /** cmux: when adoptCmux took the job over. The no-beacon limit counts from here too, not just from startedAt. */
  adoptedAt?: number;
  /** cmux: the turn ended on a model error at this beacon seq. pi keeps the session, so wait for it to recover or report. */
  errored?: { at: number; seq: number };
  /** cmux: last settled turn (beacon seq) already passed to noteGateway. */
  gatewaySeq?: number;
  /** cmux: `cmux tree` snapshots in a row that didn't list the job's workspace, and when the first of them was taken (see WORKSPACE_GONE_MIN_MS). */
  missing?: number;
  missingAt?: number;
  /** Beacon `at` of the last blocked state acted on (Job.blockedAt), so the same prompt never counts twice. */
  blockAt?: string;
}

export interface TriageResult {
  reply?: string;
  items?: Array<Partial<Item> & { title: string }>;
  updates?: Array<{ id: string; note?: string } & Partial<Item>>;
  dispatch?: Array<{ id: string; action: ActionKind; note?: string }>;
  journal?: string[];
  question?: { prompt: string; options?: string[] } | null;
  calendar?: Array<{ id: string; start: string; durationMin?: number }>;
  bulk?: BulkRequest[];
}

interface PostIdea {
  id?: string;
  title: string;
  slug?: string;
  venue?: "wiki" | "site" | "both";
  why?: string;
  gap?: string;
  angle?: string;
  evidence?: string[];
  wikiDraft?: string;
  siteDraft?: string;
}


export function slugify(s: string) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "post";
}

export function extractJson<T = any>(text: string): T | undefined {
  const tries = [text.trim()];
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  if (fence) tries.push(fence[1]!.trim());
  const a = text.indexOf("{");
  const b = text.lastIndexOf("}");
  if (a >= 0 && b > a) tries.push(text.slice(a, b + 1));
  for (const t of tries) {
    try {
      return JSON.parse(t) as T;
    } catch {}
  }
  return undefined;
}

/** The cmux seams, swappable in tests (a real ping/launch would reach the owner's cmux). */
export interface CmuxDeps {
  available(): boolean;
  launch: typeof cmux.launchInCmux;
  /** One launch per job (see cmux.claimLaunch). Defaults to the real claim file. */
  claim?: typeof cmux.claimLaunch;
  /**
   * The cmux workspace already running this job, if any. Defaults to a cmux tree lookup. false = cmux couldn't list:
   * only pollCmux's no-beacon check tells that apart from "not found"; other callers treat both as not found.
   */
  findWorkspace?: (jobId: string) => string | undefined | false;
  /** Defaults to cmux.closeWorkspace. */
  closeWorkspace?: (id: string) => unknown;
  /** Type a line into a workspace (the retry nudges). Defaults to cmux.sendLine; tests stub it. */
  send?: typeof cmux.sendLine;
  /** Ids and refs of every open workspace, undefined if cmux couldn't list. Defaults to cmux.liveWorkspaces. */
  liveWorkspaces?: typeof cmux.liveWorkspaces;
  /** Boot only: is cmux configured at all? No binary means no point waiting for it. Defaults to true. */
  installed?(): boolean;
  /** Boot only: a ping that doesn't block the event loop. Defaults to available(). */
  ping?(): Promise<boolean>;
  /** Boot only: how long to keep pinging a cmux that doesn't answer before failing queued jobs. Defaults to CMUX_BOOT_WAIT_MS. */
  bootWaitMs?: number;
  /** Boot only: gap between those pings. Defaults to CMUX_BOOT_RETRY_MS. */
  bootRetryMs?: number;
}
/**
 * A restart under load can catch cmux too busy to answer one ping (10-23: job_mvk4yyv2kw6e6 failed "server restarted
 * before launch" with its item and prompt in place). Keep asking this long before giving the queued jobs up.
 */
export const CMUX_BOOT_WAIT_MS = 60_000;
export const CMUX_BOOT_RETRY_MS = 3_000;
const realCmux: CmuxDeps = {
  available: () => Boolean(config.cmux.bin) && cmux.cmuxAvailable(),
  launch: cmux.launchInCmux,
  installed: () => Boolean(config.cmux.bin),
  ping: () => cmux.cmuxPing(),
};

function findJobWorkspace(jobId: string) {
  return cmux.jobWorkspaces()?.find((w) => w.jobId === jobId)?.id;
}

/** Prompt saved at dispatch, so a restart while the job waits on the launch gate can still launch it. */
const promptFile = (jobId: string) => resolve(cmux.jobDir(jobId), "prompt.md");
/** The owner's words for a triage job, so a restart mid-triage can still offer them back. */
const triageFile = (jobId: string) => resolve(cmux.jobDir(jobId), "triage.json");
/** When a parked chat triage started raising its own "Send an agent?" card (2b214e6). */
const PARKED_CARDS_SINCE = "2026-11-09T16:34:53.000Z";
type TriageMode = "chat" | "review";

export class Agents implements Dispatcher {
  private running = new Map<string, Running>();
  /** Jobs whose prompt has gone to a launch (finalPrompt): a fold after that can't go into the prompt. */
  private promptSent = new Set<string>();
  /** Tests shorten these. */
  triageBlipRetryMs = TRIAGE_BLIP_RETRY_MS;
  /** A headless action run that ended on a network blip waits this long before its one more run (test hook). */
  actionBlipRetryMs = TRANSIENT_RETRY_MS;
  triageBlipMaxFirstMs = TRIAGE_BLIP_MAX_FIRST_MS;
  /** Every pi launch goes through here, so bursts can't trip per-minute provider limits. */
  readonly gate = new LaunchGate(() => config.pi.launchSpacingSec * 1000);
  /** Agent sessions mid-turn in cmux that aren't ours (src/server/other-agents.ts). Tests swap it. */
  otherAgents: { working(): number | undefined } = Object.assign(
    new OtherAgents(() => new Set(this.hub.store.liveJobs().flatMap((j) => (j.workspace ? [j.workspace] : [])))),
    { onChange: () => this.cap.pump() },
  );
  /** At most `jobCap()` action jobs working at once, none while load > `pi.maxLoad`; the rest wait as "queued". */
  readonly cap = new RunCap(
    () => this.jobCap(),
    () => this.runningActions(),
    () => overloaded(config.pi.maxLoad, this.readLoad),
  );
  /** os.loadavg, swappable in tests. */
  readLoad: () => number[] = loadavg;

  /**
   * Work HQ's share of the machine. `pi.maxAgents` on: what the other working agents leave of it, between
   * `pi.minRunningJobs` (at least 1) and `pi.maxRunningJobs` (0 = no ceiling). Off: `pi.maxRunningJobs`.
   */
  jobCap(): number {
    const { maxAgents, maxRunningJobs, minRunningJobs } = config.pi;
    if (!(maxAgents > 0)) return maxRunningJobs; // 0 or NaN: off
    // At least 1: RunCap reads 0 (or NaN) as "no cap", the opposite of what a full budget means.
    const floor = Math.max(1, Number.isFinite(minRunningJobs) ? minRunningJobs : 1);
    const others = this.otherAgents.working();
    // Not counted yet (just booted): the safe end, until the first count pumps.
    const share = others === undefined ? floor : Math.max(floor, maxAgents - others);
    return maxRunningJobs > 0 ? Math.min(maxRunningJobs, share) : share;
  }

  /** Action jobs holding a slot. A headless run waiting out a rate limit sits at "queued" with a startedAt: it keeps its slot for the retry. */
  runningActions() {
    return this.hub.store.liveJobs().filter((j) => j.kind === "action" && (j.status === "running" || (j.status === "queued" && j.startedAt))).length;
  }

  constructor(private hub: Hub, private cmuxDeps: CmuxDeps = realCmux) {
    hub.dispatcher = this;
    ensureSiteLink();
    this.migrateAfterCards();
    this.backfillParkedOffers();
    // One `cmux tree` for every job the restart caught, not one per job: it's a blocking CLI call at boot.
    // Only a successful tree is cached: a failed call falls back to a per-job lookup rather than "no workspace".
    let tree: Map<string, string> | undefined;
    const bootFind = (id: string) => {
      if (this.cmuxDeps.findWorkspace || this.cmuxDeps !== realCmux) return this.findWorkspace(id);
      if (!tree) {
        const listed = cmux.jobWorkspaces();
        if (!listed) return this.findWorkspace(id);
        tree = new Map(listed.map((w) => [w.jobId, w.id]));
      }
      return tree.get(id);
    };
    // Pick up jobs that were live when the server restarted. Every live job, oldest first, so queued cmux
    // launches rejoin the cap queue in their old order (a recent-100 window could strand an old one).
    const takeovers: Job[] = [];
    for (const job of hub.store.liveJobs().sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      if (job.surface === "cmux" && job.status === "queued" && !job.workspace) {
        // Was waiting on the launch gate; never started, so it's safe to launch again.
        this.relaunchUnstarted(job, bootFind);
      } else if (job.surface === "cmux" && ["running", "blocked", "queued"].includes(job.status)) {
        this.running.set(job.id, { statusPath: resolve(cmux.jobDir(job.id), "status.json"), seenWork: true });
      } else if (job.surface === "headless" && job.kind === "action" && ["running", "queued"].includes(job.status)) {
        // Fail the job. The first restart to kill it sends a fresh agent to take over (no session survives to
        // resume); a takeover killed again, or one that can't be sent, takes the usual path: ask where it stands.
        const again = this.canTakeOver(job);
        this.finishAction(job.id, { ok: false, text: "", error: RESTARTED }, { card: !again });
        if (again) takeovers.push(job);
      } else if (job.surface === "headless" && ["running", "queued"].includes(job.status)) {
        hub.putJob({ ...job, status: "failed", error: RESTARTED, finishedAt: nowIso() });
        if (job.kind === "triage") this.reaskTriage(job.id, RESTARTED);
      }
    }
    this.runTakeovers(takeovers);
  }

  /**
   * After the boot loop, so every job this restart killed is failed first (a takeover can't fold into a dead sibling),
   * and after the non-blocking boot ping, whose answer picks the surface (dispatch's own check is a blocking ping).
   * One at a time: each dispatch may build a worktree (git fetch), and the run cap only gates the launch after that.
   * The ids wait in kv until handled, so a restart before then still sends them (the jobs are no longer live).
   */
  private runTakeovers(found: Job[]) {
    let left: string[] = [];
    try {
      const v: unknown = JSON.parse(this.hub.store.kv(TAKEOVER_KV) ?? "[]");
      if (Array.isArray(v)) left = v.filter((x): x is string => typeof x === "string");
    } catch {}
    const jobs = [...new Set([...left, ...found.map((j) => j.id)])].flatMap((id) => this.hub.store.job(id) ?? []);
    const save = () => this.hub.store.setKv(TAKEOVER_KV, JSON.stringify(jobs.map((j) => j.id)));
    save();
    if (!jobs.length) return;
    void this.cmuxAtBoot().then(async (cmuxUp) => {
      for (const job of [...jobs]) {
        try {
          await this.takeOver(job, cmuxUp);
        } catch (e) {
          // Left in kv: the next boot tries again (the already-sent check keeps that from doubling it).
          console.warn(`[work-hq] takeover of ${job.id} failed:`, e);
          continue;
        }
        jobs.splice(jobs.indexOf(job), 1);
        save();
      }
    });
  }

  /**
   * Old open after-cards get today's shape: ones drawn before "Check for me" existed (10-29) get it, and stopped-job
   * ones drawn before 11-03 lead with it (leadWithCheck). Idempotent; drop the whole thing once no after-card from
   * before 11-03 can be open.
   */
  private migrateAfterCards() {
    for (const q of this.hub.store.questions("open")) {
      if (!q.key.startsWith("after:") || isFoldCard(q)) continue;
      const job = this.hub.store.job(q.key.slice("after:".length));
      if (!job) continue;
      let options = q.options;
      if (!options.some((o) => o.id === "check")) {
        const at = options.findIndex((o) => o.id === "look");
        options = [...options];
        options.splice(at < 0 ? options.length : at, 0, checkStoppedOption(job));
      }
      if (job.status === "failed") options = leadWithCheck(options);
      if (JSON.stringify(options) !== JSON.stringify(q.options)) this.hub.store.putQuestion({ ...q, options });
    }
  }

  /**
   * One-off (it_mwahl8nte50sv): asks a chat triage parked before parked cards existed (2b214e6, 11-09 16:34 UTC) get
   * their "Send an agent?" card now. 11-06: four asks sat on Proposed with "Not dispatched; say the word" and no
   * button. Triage jobs don't record their items, so the match is a heuristic: a voice item created in the 5 s before
   * the job finished (applyTriage creates them a millisecond before the job is marked done; the model call before
   * that can take minutes). An item inside two chat/review triage jobs' windows is ambiguous and gets no card, and so do items
   * triage only updated or made more than 5 s before it finished. Skips items done or dropped, ones any action job
   * was ever started for, and ones that already had a parked card. Runs once (kv), even if it fails, so it can never
   * block or loop boot. Remove after 2026-11-17, the item's kill date.
   */
  private backfillParkedOffers() {
    const KEY = "parkedBackfill";
    try {
      if (this.hub.store.kv(KEY)) return;
      this.hub.store.setKv(KEY, nowIso());
      this.raiseParkedBackfill();
    } catch (e) {
      console.warn("[work-hq] parked-card backfill failed:", e);
      try {
        this.hub.journal(`Backfill of "Send an agent?" cards failed: ${errText(e)}`, { who: "hq" });
      } catch {}
    }
  }

  private raiseParkedBackfill() {
    const store = this.hub.store;
    const agented = new Set(store.jobsOfKind("action").map((j) => j.itemId).filter(Boolean));
    const items = store.items().filter((i) => i.source?.type === "voice");
    // Only chat and review triage run applyTriage and create items; note, explain and when reads don't.
    const triages = store.jobsOfKind("triage").filter((j) => (j.name === "chat" || j.name === "review") && j.status === "done" && j.finishedAt);
    const windowOf = (j: Job) => [Date.parse(j.finishedAt!) - 5000, Date.parse(j.finishedAt!)] as const;
    const inside = (i: Item, [from, to]: readonly [number, number]) => {
      const at = Date.parse(i.createdAt);
      return at >= from && at <= to;
    };
    let cards = 0;
    const failed: string[] = [];
    const parked = triages
      .filter((j) => j.name === "chat" && j.finishedAt! < PARKED_CARDS_SINCE && parksDispatch(j.summary))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    for (const job of parked) {
      try {
        const w = windowOf(job);
        const made = items.filter((i) =>
          inside(i, w) && !agented.has(i.id) && !store.lastAnswered(`parked:${i.id}`) &&
          !triages.some((o) => o.id !== job.id && inside(i, windowOf(o))));
        // parkedTargets drops done/dropped and items with a live action job; offerAgents skips an open card.
        const reply = (job.summary ?? "").replace(/\s*\((?:No agent started|Nothing was marked)[^)]*\)/g, "").trim();
        cards += this.offerAgents(this.parkedTargets(made, []), reply);
      } catch (e) {
        failed.push(`${job.id} (${errText(e)})`);
      }
    }
    if (cards || failed.length) {
      this.hub.journal(`Backfill: ${cards} "Send an agent?" card(s) for asks triage parked before parked cards existed${failed.length ? `; failed on ${failed.join(", ")}` : ""}`, { who: "hq" });
    }
  }

  /**
   * A cmux job a restart caught on the launch gate. Put it back on the gate with the prompt
   * saved at dispatch. If that can't work (no cmux, no saved prompt, item gone, demo), fail it
   * and hand the item back with a card to send it again — never leave the item stuck on `doing`.
   */
  private relaunchUnstarted(job: Job, find: (jobId: string) => string | undefined) {
    // Everything waits on one boot probe, so the jobs rejoin the cap queue oldest first among themselves (a dispatch
    // made meanwhile can still get the next slot). The claim and workspace checks come after it: `cmux tree` on a
    // busy cmux would block boot, and the old launch.sh may claim the job while we wait.
    void this.cmuxAtBoot().then((ok) => {
      const now = this.hub.store.job(job.id);
      if (now?.status !== "queued" || now.workspace) return; // cancelled (or otherwise moved on) while we waited
      // Already launched before the restart (claim file): don't launch it a second time.
      const claim = cmux.readClaim(job.id);
      if (claim === "cmux") {
        return void this.adoptCmux(job.id, job.title, "▸ its cmux session started before the restart — tracking it", ok ? find(job.id) : undefined, ok);
      }
      if (claim) return this.finishAction(job.id, { ok: false, text: "", error: RESTARTED });
      // No claim yet, but its workspace exists: the restart came while `cmux workspace create` ran or before its
      // launch.sh claimed. Track that one; a second launch would only stand down and leave us tracking the wrong one.
      // (Still being made? startAction re-reads the claim just before it launches.) No cmux: nothing to find.
      const made = ok ? find(job.id) : undefined;
      if (made) return void this.adoptCmux(job.id, job.title, "▸ its cmux workspace was made before the restart — tracking it", made);
      const item = job.itemId ? this.hub.store.item(job.itemId) : undefined;
      const prompt = existsSync(promptFile(job.id)) ? readFileSync(promptFile(job.id), "utf8") : undefined;
      if (!ok || !(item && prompt && job.kind === "action" && !config.demo)) return this.failUnstarted(now);
      this.hub.putJob({ ...now, tail: [...now.tail, "▸ server restarted before launch — queued again"].slice(-12) });
      void this.launchAction(job.id, job.title, prompt, true);
    });
  }

  /** Is cmux there? Asked once per boot, pinging for up to CMUX_BOOT_WAIT_MS before saying no. */
  private bootProbe?: Promise<boolean>;
  private cmuxAtBoot() {
    return (this.bootProbe ??= (async () => {
      const wait = this.cmuxDeps.bootWaitMs ?? CMUX_BOOT_WAIT_MS;
      const every = this.cmuxDeps.bootRetryMs ?? CMUX_BOOT_RETRY_MS;
      if (this.cmuxDeps.installed && !this.cmuxDeps.installed()) return false;
      const ping = this.cmuxDeps.ping ?? (async () => this.cmuxDeps.available());
      const t0 = Date.now();
      for (let n = 1; ; n++) {
        if (await ping()) {
          if (n > 1) console.log(`cmux answered on ping ${n}, ${Math.round((Date.now() - t0) / 1000)}s after boot: relaunching queued jobs`);
          return true;
        }
        const left = wait - (Date.now() - t0);
        if (left <= 0) {
          console.warn(`cmux didn't answer ${n} ping(s) over ${Math.round((Date.now() - t0) / 1000)}s at boot: failing queued cmux jobs`);
          return false;
        }
        if (n === 1) console.warn(`cmux didn't answer at boot: retrying for up to ${Math.round(wait / 1000)}s before failing queued jobs`);
        await sleep(Math.min(every, left));
      }
    })());
  }

  /**
   * A headless action job a restart kills gets one fresh re-run (11-19: a forced restart killed two long jobs and
   * nothing re-sent them for six hours): same action, note and decision, plus a "took over from" note. Not for a job
   * that's a takeover itself (one re-run per chain), one whose agent already said it's finished, or an item nobody's
   * on any more (moved off `doing`; a verify job, which never moves it, while the item is still open).
   */
  private canTakeOver(job: Job): job is Job & { itemId: string; name: ActionKind } {
    if (job.kind !== "action" || job.takeoverOf || job.reportedFinal || !isActionKind(job.name) || !job.itemId) return false;
    const status = this.hub.store.item(job.itemId)?.status;
    if (job.name === "verify") return status !== undefined && status !== "done" && status !== "dropped";
    return status === "doing";
  }

  private async takeOver(job: Job, cmuxUp: boolean) {
    // Sent already, by a boot a restart cut short after dispatch: that one has it (and asks, or got cancelled). One
    // takeover per job, whatever became of it.
    if (this.hub.store.jobsOfKind("action").some((j) => j.takeoverOf === job.id)) return;
    // Read again: the owner may have moved the item while boot waited on cmux. Not ours any more: the usual card
    // (askAfter asks only while the item is on doing).
    if (!this.canTakeOver(job)) return this.stoppedAfterAll(job);
    const ran = Boolean(job.startedAt);
    // Notes folded into a job that never started never reached an agent: the takeover carries them. A started job's
    // went into its prompt, its session or the journal (foldInto), so they aren't repeated.
    const folded = ran ? [] : (job.folded ?? []).map((f) => `Also sent for this job before the restart: ${f}`);
    const note = [job.note, ...folded, takeoverNote(job)].filter(Boolean).join("\n");
    let error: string | undefined;
    try {
      const next = await this.dispatch(job.itemId, job.name, note, job.decision, { takeoverOf: job.id, cmux: cmuxUp });
      if (next && next.status !== "failed") {
        // Another live job on the item took the note (dispatch folded it in): that one reports.
        const how = next.takeoverOf === job.id ? `sent ${next.id} to take over` : `passed its task to ${next.id}, already on the item`;
        this.hub.journal(`Restart killed ${job.id} ${ran ? "mid-run" : "before it started"}: ${how} (${job.title})`, { itemId: job.itemId, who: "hq" });
        return;
      }
      error = next ? (next.error ?? `${next.id} failed`) : "item gone";
    } catch (e) {
      error = errText(e);
    }
    this.hub.journal(`Restart killed ${job.id}; couldn't send an agent to take over (${error})`, { itemId: job.itemId, who: "hq" });
    this.stoppedAfterAll(job);
  }

  /** No takeover after all: the card and notice finishAction held back. */
  private stoppedAfterAll(job: Job) {
    // What finishAction held back. A started job's folds went into its prompt, its session or the journal (foldInto).
    this.foldedLost(job.id);
    this.askAfter(job.id, { ok: false, error: RESTARTED }, job.summary);
    this.hub.emit({ type: "notify", data: { title: "Agent failed", body: job.title } });
  }

  /** Fail a job a restart caught before launch, and hand its item back with a card to send it again. */
  private failUnstarted(job: Job) {
    this.hub.putJob({ ...job, status: "failed", error: "server restarted before launch", finishedAt: nowIso() });
    this.foldedLost(job.id);
    const item = job.itemId ? this.hub.store.item(job.itemId) : undefined;
    if (!item || job.kind !== "action") return;
    if (item.status === "doing") this.hub.updateItem(item.id, { status: "proposed" });
    const action = job.name as ActionKind;
    this.hub.ask({
      kind: "dispatch",
      itemId: item.id,
      key: `restart:${job.id}`,
      badge: "Didn't run",
      priority: 80,
      prompt: `Restart killed this before it ran: ${item.title}. Send it again?`,
      context: `The server restarted while "${ACTION_LABEL[action] ?? action}" was waiting to launch.`,
      options: [
        { id: "again", label: "Send it again", tone: "primary", effect: { type: "dispatch", action } },
        { id: "later", label: "Not now", tone: "quiet", effect: { type: "noop" } },
      ],
    });
  }

  private newJob(kind: JobKind, name: string, title: string, surface: Job["surface"], itemId?: string, extra: Partial<Job> = {}): Job {
    return this.hub.putJob({ id: newId("job"), kind, name, title, surface, status: "queued", itemId, tail: [], createdAt: nowIso(), ...extra });
  }

  /** The session opened a prompt (pi waits on the owner): mark the job blocked from that time, and say so once. */
  private blocked(id: string, job: Job, b: { at?: string }) {
    this.patch(id, { status: "blocked", blockedAt: beaconBlockedAt(b, job), tail: [...job.tail, "⏸ waiting for you in cmux"].slice(-12) });
    this.hub.emit({ type: "notify", data: { title: "Agent needs you", body: job.title } });
    cmux.notify(job.workspace, "Work HQ", `Waiting for you: ${job.title}`);
  }

  private patch(id: string, p: Partial<Job>) {
    const cur = this.hub.store.job(id);
    if (!cur) return;
    const out = this.hub.putJob({ ...cur, ...p });
    // A job left "running" (finished, failed, blocked, cancelled) or a waiter was cancelled: a queued launch may go now.
    if (p.status && p.status !== cur.status && (cur.status === "running" || cur.status === "queued")) this.cap.pump();
    return out;
  }

  /** Count a network-blip rerun on the job (job.nudges.transient), which the usage digest sums. Called as the rerun
   *  starts, so a cancel or report during the wait isn't counted. Headless triage and action runs; cmux also stamps
   *  transientSeq, so it writes nudges itself. */
  private countTransientRetry(id: string) {
    const n = this.hub.store.job(id)?.nudges;
    this.patch(id, { nudges: { ...n, transient: (n?.transient ?? 0) + 1 } });
  }

  private line(id: string, text: string) {
    const cur = this.hub.store.job(id);
    if (cur) this.hub.putJob({ ...cur, tail: [...cur.tail, text].slice(-12) });
  }

  // ── actions (cmux) ─────────────────────────────────────────────────────
  /** `opts.takeoverOf`: this job re-runs one a restart killed (takeOver). `opts.cmux`: cmux is up, already asked. */
  async dispatch(itemId: string, action: ActionKind, note?: string, decision?: string, opts: { takeoverOf?: string; cmux?: boolean } = {}) {
    const item = this.hub.store.item(itemId);
    if (!item) return undefined;
    const title = `${ACTION_LABEL[action]} · ${item.title}`.slice(0, 80);
    // Other agents already on this item. The same action for the same answer is a double dispatch
    // (a double tap, a note read twice): hand back the job that's already going instead of a second one.
    const siblings = this.hub.store.liveJobs().filter((j) => j.kind === "action" && j.itemId === itemId);
    const same = siblings.find((j) => j.name === action && (j.decision ?? "") === (decision ?? "") && (j.note ?? "") === (note ?? ""));
    if (same) {
      this.hub.toast(`Already running: ${same.title}`, "info");
      return same;
    }
    // The same action on the item, started a moment ago, for another answer: one agent, not two. Its note goes to the
    // journal against the live job and, when it has a session, into that session so the agent acts on it.
    const now = Date.now();
    const recent = siblings
      .filter((j) => j.name === action && now - Date.parse(j.createdAt) < SAME_ACTION_WINDOW_MS)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    if (recent) return this.foldInto(recent, note, decision);
    const useCmux = opts.cmux ?? this.cmuxDeps.available();
    const job = this.newJob("action", action, title, useCmux ? "cmux" : "headless", itemId, { decision, note, ...(opts.takeoverOf ? { takeoverOf: opts.takeoverOf } : {}) });
    // Verifying doesn't change what the item *is*; everything else means someone's on it.
    // Sending an agent is a keep answer too: the kill date waits a workday for the agent's report (Hub.keepKill).
    if (action !== "verify") this.hub.updateItem(itemId, { status: "doing" });
    // Someone's on it: the item's own state cards are answered (Hub.closeStateCards). Only once the worktree and
    // prompt are built: a build that throws leaves them open. Sending an agent is a keep answer too, so the kill
    // date waits a workday for the agent's report (Hub.keepKill), from the same point. A job queued behind the run cap
    // that then fails or is cancelled leaves both done, as the card close always has: worst case the kill card asks a
    // workday late.
    const sent = () => {
      if (action === "verify") return;
      this.hub.keepKill(itemId, localDay(nextWorkdayAt(0)));
      this.hub.closeStateCards(itemId, "agent sent");
    };
    if (config.demo) {
      sent();
      void this.launchDemoAction(job.id, title, demoActionScript(item, action, note), useCmux);
      return this.hub.store.job(job.id);
    }
    // Jobs on other items from the same source (a parent and its child item, one meeting doc): 10-22 a parent and
    // child item with the same source.url ran the same Dodo createAI work twice, because neither saw the other.
    const url = item.source.url;
    const related = url
      ? this.hub.store.liveJobs().filter((j) => j.kind === "action" && j.id !== job.id && j.itemId && j.itemId !== itemId && this.hub.store.item(j.itemId)?.source.url === url)
      : [];
    // Nothing will run (the build threw, or Stop landed while it built): a queued job left behind would sit forever and
    // the same-dispatch check above would swallow every retry, with the item in doing and nobody on it.
    const giveBack = (error?: string) => {
      // A cancel while it built already failed the job: keep its "cancelled".
      if (error && !this.cancelled(job.id)) this.patch(job.id, { status: "failed", error, finishedAt: nowIso() });
      // worktreeFor may have made the worktree: nothing else would remove it (finishAction never runs).
      void cleanupWorktree(job.id).catch(() => {});
      this.foldedLost(job.id);
      // Another agent on the item (verify doesn't count: it never moves the item to doing) keeps it in doing.
      const others = this.hub.store.liveJobs().some((j) => j.kind === "action" && j.id !== job.id && j.itemId === itemId && j.name !== "verify");
      if (action !== "verify" && !others && this.hub.store.item(itemId)?.status === "doing") this.hub.updateItem(itemId, { status: item.status });
    };
    let prompt: string;
    try {
      prompt = actionPrompt(job.id, item, action, note, await this.worktreeFor(job.id, item, action), {
        decision,
        siblings: [
          ...siblings.map((j) => ({ id: j.id, action: j.name, decision: j.decision ?? j.note })),
          ...related.map((j) => ({ id: j.id, action: j.name, decision: j.decision ?? j.note, item: this.hub.store.item(j.itemId!)?.title ?? "" })),
        ],
      });
      if (useCmux) writeFileSync(promptFile(job.id), prompt);
    } catch (e) {
      giveBack(`couldn't prepare the job: ${errText(e)}`);
      throw e;
    }
    // Stopped while it built: don't answer the item's cards for an agent that won't run.
    if (this.cancelled(job.id)) {
      giveBack();
      return this.hub.store.job(job.id);
    }
    sent();
    // Launch in the background: the gate may hold it for a while and callers shouldn't wait.
    void this.launchAction(job.id, title, prompt, useCmux);
    return this.hub.store.job(job.id);
  }

  /**
   * A dispatch that joins a live job instead of starting another. What it asked for is journalled and kept on the job:
   * a job that hasn't launched gets it in its prompt (startAction), a live cmux session gets it typed in.
   */
  private foldInto(job: Job, note?: string, decision?: string) {
    const d = oneLine(decision);
    const n = oneLine(note);
    const asked = [d, n !== d ? n : ""].filter(Boolean).join(" — ");
    if (!asked || job.folded?.includes(asked)) {
      this.hub.toast(`Already running: ${job.title}`, "info");
      return job;
    }
    this.patch(job.id, { folded: [...(job.folded ?? []), asked] });
    let how: "prompt" | "typed" | "journal";
    if (job.status === "queued" && !this.promptSent.has(job.id)) how = "prompt";
    else {
      // Only into a pi that's up and not in a dialog: launch.sh drops to a shell once pi exits (the job's status lags
      // the beacon), and a blocked pi has a select/confirm open that Enter would answer.
      const r = this.running.get(job.id);
      const b = r?.statusPath ? cmux.readBeacon(r.statusPath) : undefined;
      const up = b && (b.state === "idle" || b.state === "working");
      const line = `Work HQ: ${config.owner.name} sent another ${job.name.toUpperCase()} for this item while you're running. Work it into this job: ${asked}`;
      how = job.surface === "cmux" && job.workspace && up && (this.cmuxDeps.send ?? cmux.sendLine)(job.workspace, oneLine(line)) ? "typed" : "journal";
    }
    const where = { prompt: ", for its prompt when it launches", typed: ", typed into its session", journal: ", no session to pass it to" }[how];
    this.hub.journal(`Folded into ${job.id} (${job.title})${where}: ${asked}`, { itemId: job.itemId, who: "hq" });
    if (how === "journal") this.hub.toast(`Already running: ${job.title}. Couldn't pass your note to it: it's in the journal`, "warn");
    else this.hub.toast(`Already running: ${job.title} (note passed on)`, "info");
    // Someone's on it, as a new job would say: the item back to doing, its state cards answered.
    if (job.name !== "verify" && job.itemId) {
      if (this.hub.store.item(job.itemId)?.status !== "doing") this.hub.updateItem(job.itemId, { status: "doing" });
      this.hub.closeStateCards(job.itemId, "agent sent");
    }
    return this.hub.store.job(job.id) ?? job;
  }

  /**
   * "Boss check": one agent verifies every open agent card (Agent asks / finished / stopped / didn't run) and every
   * live session against the real state, closes what's stale and leaves the real asks. Not tied to an item.
   * 10-23: 13 "Agent asks" cards were open; 10 were about PRs that had already merged.
   */
  async bossCheck() {
    const live = this.hub.store.liveJobs();
    const running = live.find((j) => j.kind === "action" && j.name === "boss");
    if (running) {
      this.hub.toast(`Already running: ${running.title}`, "info");
      return running;
    }
    const cards = bossCards(this.hub);
    const sessions = live
      .filter((j) => j.kind === "action" && j.surface === "cmux" && ["blocked", "running"].includes(j.status))
      .map((job) => ({ job, statusFile: resolve(cmux.jobDir(job.id), "status.json") }));
    if (!cards.length && !sessions.some((s) => isWaitingSession(s.job))) {
      this.hub.toast("Nothing for the boss to check: no agent is waiting on you", "info");
      return undefined;
    }
    const useCmux = this.cmuxDeps.available();
    const title = `Boss check \u00b7 ${cards.length} agent card${cards.length === 1 ? "" : "s"}${sessions.length ? `, ${sessions.length} live` : ""}`;
    const job = this.newJob("action", "boss", title, useCmux ? "cmux" : "headless");
    this.hub.journal(`Boss check sent: ${cards.length} cards, ${sessions.length} live sessions`, { who: "hq" });
    if (config.demo) {
      this.patch(job.id, { status: "done", startedAt: nowIso(), finishedAt: nowIso(), summary: `Demo: would check ${cards.length} cards and ${sessions.length} sessions` });
      return this.hub.store.job(job.id);
    }
    const prompt = bossPrompt(job.id, cards, sessions.filter((s) => s.job.id !== job.id), useCmux);
    if (useCmux) writeFileSync(promptFile(job.id), prompt);
    void this.launchAction(job.id, title, prompt, useCmux);
    return this.hub.store.job(job.id);
  }

  /** Work on a shared repo (config `repos`) gets its own worktree before launch, so the agent can't commit in the main checkout. */
  private async worktreeFor(jobId: string, item: Item, action: ActionKind): Promise<WorktreeResult | undefined> {
    const rule = repoFor(item, action);
    if (!rule) return undefined;
    const wt = await createWorktree(rule, jobId);
    this.line(jobId, "error" in wt ? `⚠ worktree: ${wt.error}` : `▸ worktree ${wt.dir}`);
    return wt;
  }

  private async launchAction(jobId: string, title: string, prompt: string, useCmux: boolean) {
    const queued = () => this.hub.store.job(jobId)?.status === "queued";
    if (this.cap.full()) {
      const ahead = this.cap.waiting;
      if (this.cap.blocker() === "load") {
        const l1 = (this.readLoad()[0] ?? 0).toFixed(1);
        this.line(jobId, `⏳ holding: load ${l1} is above ${config.pi.maxLoad} (pi.maxLoad), ${ahead} ahead`);
        this.hub.toast(`Queued: ${title} — load ${l1}, holding launches above ${config.pi.maxLoad}`, "info");
      } else {
        const max = this.jobCap();
        const running = this.cap.busy;
        const others = config.pi.maxAgents > 0 ? `, ${this.otherAgents.working() ?? "?"} other agents working (pi.maxAgents ${config.pi.maxAgents})` : "";
        this.line(jobId, `⏳ waiting for a slot: ${running} of ours running or starting (cap ${max}${others}), ${ahead} ahead`);
        this.hub.toast(`Queued: ${title} — ${running} agents running or starting`, "info");
      }
    }
    const release = await this.cap.acquire(queued);
    if (!release) return; // cancelled while waiting for a slot
    try {
      await this.startAction(jobId, title, prompt, useCmux);
    } catch (e) {
      this.finishAction(jobId, { ok: false, text: "", error: `launch failed: ${(e as Error).message}` });
    } finally {
      release();
    }
  }

  /** A job that ended (or was adopted) before its prompt went out: the dispatches folded into it never ran. Say so once. */
  private foldedLost(jobId: string) {
    const job = this.hub.store.job(jobId);
    const n = job?.folded?.length;
    // startedAt: it launched before a restart emptied promptSent.
    if (!job || !n || this.promptSent.has(jobId) || job.startedAt) return;
    this.promptSent.add(jobId); // said once
    this.hub.journal(`${job.id} never got its folded note${n === 1 ? "" : "s"} (it ended or was adopted before launch): ${job.folded!.join(" | ")}`, { itemId: job.itemId, who: "hq" });
    this.hub.toast(`${job.title}: ${n} note${n === 1 ? "" : "s"} folded into it never reached the agent. Send again`, "warn");
  }

  /** The prompt as launched: plus any dispatches folded into the job while it waited. Later folds can't change it. */
  private finalPrompt(jobId: string, prompt: string) {
    this.promptSent.add(jobId);
    const folded = (this.hub.store.job(jobId)?.folded ?? []).map(oneLine).filter(Boolean);
    if (!folded.length) return prompt;
    // scopeBlock's "do this one, nothing else" must not rule the folded ones out.
    const scoped = prompt.replace("THIS JOB'S DECISION (do this one, nothing else):", "THIS JOB'S DECISION (do this one and the folded ones at the end, nothing else):");
    return `${scoped}\n\nALSO THIS JOB'S DECISIONS (sent for the same action on this item while this job waited to launch; Work HQ folded them into this job instead of starting a second agent, so no other job has them). Do these too, along with the decision above:\n${folded.map((f) => `- ${f}`).join("\n")}\n`;
  }

  /** Resolves once the job is running (or has failed to launch); a headless run carries on in the background. */
  private async startAction(jobId: string, title: string, prompt: string, useCmux: boolean) {
    if (useCmux) {
      const wait = this.gate.wait();
      if (wait > 0) {
        this.line(jobId, `⏳ queued ${Math.ceil(wait / 1000)} s — spacing launches`);
        this.hub.toast(`Queued: ${title} — launching in ${Math.ceil(wait / 1000)} s`, "info");
      }
      await this.gate.acquire();
      if (this.hub.store.job(jobId)?.status !== "queued") return; // cancelled while waiting
      // A session from before a restart may have claimed the job while this one waited on the cap and gate.
      // Launching now would only stand down, with no beacon, and leave the job tracking the wrong workspace.
      const prior = cmux.readClaim(jobId);
      if (prior === "cmux") return void this.adoptCmux(jobId, title, "▸ its cmux session from before the restart claimed it — tracking that");
      if (prior) return this.finishAction(jobId, { ok: false, text: "", error: `already launched (${prior}); not starting a second session` });
      // The shared gateway token, as headless runs get it: no per-run key mint, and a lapsed login shows up
      // here as one auth error. Only a token with a day left — the session can stay open for hours.
      const env = await this.token.env(Date.now(), CMUX_TOKEN_TTL_MS);
      const launched = this.cmuxDeps.launch({
        jobId: jobId,
        title,
        // After the last await: a fold from here on types into the session instead (foldInto).
        prompt: this.finalPrompt(jobId, prompt),
        cwd: config.workspace.dir,
        piArgs: [...modelArgs(), "-n", `work-hq: ${title}`],
        env,
      });
      if (launched) {
        this.running.set(jobId, { statusPath: launched.statusPath, seenWork: false });
        this.hub.toast(`Dispatched to cmux: ${title}`, "good");
        return this.patch(jobId, { status: "running", workspace: launched.workspace, startedAt: nowIso(), tail: ["▸ launched in cmux · Work HQ group"] });
      }
      this.line(jobId, "cmux launch failed — falling back to headless");
    }
    // The cmux workspace may exist after all (create timed out, cmux made it anyway). Its launch.sh claims the job
    // first; if it got there, adopt that session instead of starting a second pi.
    const claim = (this.cmuxDeps.claim ?? cmux.claimLaunch)(jobId, "headless");
    if (claim !== true) {
      if (claim === "cmux") return void this.adoptCmux(jobId, title, "▸ the cmux session started after all — using it, not starting headless");
      return this.finishAction(jobId, { ok: false, text: "", error: `already launched (${claim}); not starting a second session` });
    }
    // Headless now, whatever was planned: a restart must fail this run, not wait on a cmux beacon that never comes.
    if (useCmux) this.patch(jobId, { surface: "headless" });
    // No cmux: run headless with full tools. Still visible in the dashboard feed.
    // Don't hold the reservation for the whole run: once runHeadless marks the job running, the store counts it.
    let settled = false;
    // The stall watchdog (pi.stallMin) catches a hung run; this ceiling only stops a busy one that never ends.
    // 45 min killed two review-heavy jobs mid-review on 10-23 (max event gap ~5 min: busy, not hung).
    // A network blip gets one more run after actionBlipRetryMs, as a cmux session gets one nudge (11-13: the headless
    // job died on its first ENOTFOUND while its cmux sibling was retried).
    void this.runHeadless(jobId, this.finalPrompt(jobId, prompt), { tools: true, thinking: "medium", perms: false, timeoutMin: 120, blipRetryMs: this.actionBlipRetryMs })
      .then((r) => this.finishAction(jobId, r))
      .catch((e) => this.finishAction(jobId, { ok: false, text: "", error: (e as Error).message }))
      .finally(() => (settled = true));
    while (!settled && this.hub.store.job(jobId)?.status === "queued") await sleep(100);
  }

  /**
   * Track a cmux session that claimed the job though its launch looked failed (create timed out) or a restart
   * came between. The workspace may not be listed yet: look a few times, since cancel/focus/close-detection need it.
   * `look` false (cmux not answering at boot): don't look at all, each lookup would block the server.
   */
  private async adoptCmux(jobId: string, title: string, note: string, known?: string, look = true) {
    // Its session launched from a prompt written before any folds: they never reach it.
    this.foldedLost(jobId);
    this.running.set(jobId, { statusPath: resolve(cmux.jobDir(jobId), "status.json"), seenWork: false, adoptedAt: Date.now() });
    const tail = (extra: string) => [...(this.hub.store.job(jobId)?.tail ?? []), extra].slice(-12);
    this.patch(jobId, { status: "running", surface: "cmux", startedAt: this.hub.store.job(jobId)?.startedAt ?? nowIso(), tail: tail(note) });
    this.hub.toast(`Dispatched to cmux: ${title}`, "good");
    // cmux isn't answering (boot probe gave up): each lookup would block the server for up to 20 s, for nothing.
    if (!look) return this.line(jobId, "⚠ cmux didn't answer at boot, so its workspace isn't looked up: Focus won't reach it, Stop looks once; the session's beacon still reports");
    // Cancelled: look for longer (past cmux's 20 s create timeout), so the session that claimed the job still gets
    // closed. No new look starts after 35 s: each lookup is a blocking CLI call that a hung cmux stretches to 20 s.
    const t0 = Date.now();
    for (let i = 0; i < (this.cancelled(jobId) ? 30 : 5) && Date.now() - t0 < 35_000; i++) {
      const workspace = i === 0 && known ? known : this.findWorkspace(jobId);
      const live = ["running", "blocked"].includes(this.hub.store.job(jobId)?.status ?? "");
      // Cancelled while we looked: close what we found rather than reviving the job. Finished normally: leave it open.
      if (workspace && this.cancelled(jobId)) return void (this.cmuxDeps.closeWorkspace ?? cmux.closeWorkspace)(workspace);
      if (workspace) return this.patch(jobId, { workspace });
      // Cancelled before it was listed: keep looking so the session that claimed the job still gets closed.
      if (!live && !this.cancelled(jobId)) return;
      await sleep(1000);
    }
    if (this.cancelled(jobId)) return this.line(jobId, "⚠ stopped, but its cmux workspace never showed up to close: close it in cmux if it's there");
    this.line(jobId, "⚠ couldn't find its cmux workspace: Stop/Focus won't reach it; the session's beacon still reports");
  }

  // ── demo mode: scripted runs that look real and reach nothing ───────────
  private async launchDemoAction(jobId: string, title: string, script: DemoScript, useCmux: boolean) {
    if (useCmux) {
      const dir = cmux.jobDir(jobId);
      const scriptPath = resolve(dir, "demo-script.json");
      writeFileSync(scriptPath, JSON.stringify({ ...script, title }));
      const launched = cmux.launchInCmux({
        jobId, title, prompt: `(demo) ${title}`, cwd: config.workspace.dir, piArgs: [],
        command: [process.execPath, resolve(import.meta.dir, "../cli/demo-agent.ts"), scriptPath],
        group: `${config.cmux.group} · demo`,
      });
      if (launched) {
        this.running.set(jobId, { statusPath: launched.statusPath, seenWork: false });
        this.hub.toast(`Dispatched to cmux: ${title}`, "good");
        this.patch(jobId, { status: "running", workspace: launched.workspace, startedAt: nowIso(), tail: ["▸ launched in cmux · Work HQ group"] });
        // Mirror the script into the dashboard feed so the Agents panel moves in step with the terminal.
        void this.playFeed(jobId, script, 600);
        return;
      }
      this.line(jobId, "cmux launch failed — running in the dashboard");
    }
    const claim = (this.cmuxDeps.claim ?? cmux.claimLaunch)(jobId, "headless");
    if (claim === "cmux") return void this.adoptCmux(jobId, title, "▸ the cmux session started after all — using it");
    if (claim !== true) return this.finishAction(jobId, { ok: false, text: "", error: `already launched (${claim})` });
    if (useCmux) this.patch(jobId, { surface: "headless" });
    this.patch(jobId, { status: "running", startedAt: nowIso() });
    await this.playFeed(jobId, script, 0);
    this.hub.ingestReport({ ...script.report, jobId }, "agent");
    this.finishAction(jobId, { ok: true, text: "" });
  }

  /** Stream a demo script's steps into the job's tail, at the script's pace. */
  private async playFeed(jobId: string, script: DemoScript, startMs: number) {
    await sleep(startMs);
    for (const step of script.steps) {
      await sleep(step.ms);
      if (this.cancelled(jobId)) return;
      if (step.t !== "out") this.line(jobId, feedLine(step));
    }
  }

  private async demoSweep(name: "transcripts" | "calendar" | "posts") {
    const title = { transcripts: "Scan meeting transcripts", calendar: "Read today's calendar", posts: "Scout blog posts worth writing" }[name];
    const job = this.newJob("sweep", name, title, "headless");
    this.hub.putSync({ ...this.hub.store.syncState(name), lastRunAt: nowIso() });
    this.patch(job.id, { status: "running", startedAt: nowIso() });
    const script = demoSweepScript(name);
    await this.playFeed(job.id, script, 0);
    const { created } = this.hub.ingestReport({ ...script.report, jobId: job.id }, name === "calendar" ? "calendar" : name === "posts" ? "agent" : "transcript");
    this.patch(job.id, { status: "done", finishedAt: nowIso(), summary: script.report.summary });
    this.hub.putSync({ ...this.hub.store.syncState(name), lastOkAt: nowIso(), error: undefined, cursor: "demo" });
    if (created.length) this.hub.toast(`${created.length} new from ${name}`, "good");
  }

  /** Poll cmux beacons. Called every few seconds by the scheduler. */
  pollCmux() {
    this.cap.pump(); // catches status changes that bypassed patch() (direct putJob, restarts)
    if (![...this.running.values()].some((r) => r.statusPath)) return;
    const live = (this.cmuxDeps.liveWorkspaces ?? cmux.liveWorkspaces)();
    // Workspace lookup for jobs past the no-beacon limit: one `cmux tree` per tick, only when one needs it.
    // false = cmux couldn't list workspaces.
    let tree: { jobId: string; id: string }[] | null | undefined;
    const lastLook = (jobId: string): string | undefined | false => {
      if (this.cmuxDeps.findWorkspace) return this.cmuxDeps.findWorkspace(jobId);
      if (this.cmuxDeps !== realCmux) return undefined;
      if (!live) return false; // `cmux tree` just failed this tick: don't block on it a second time
      if (tree === undefined) tree = cmux.jobWorkspaces() ?? null;
      return tree === null ? false : tree.find((w) => w.jobId === jobId)?.id;
    };
    for (const [id, r] of this.running) {
      if (!r.statusPath) continue;
      const job = this.hub.store.job(id);
      if (!job) {
        this.running.delete(id);
        continue;
      }
      const b = cmux.readBeacon(r.statusPath);
      // Gone only when missing from snapshots in a row for WORKSPACE_GONE_SPAN_MS (two at least), a minute or more after
      // start. A tick where cmux can't list neither counts nor resets.
      if (live && job.workspace && live.has(job.workspace)) r.missing = r.missingAt = undefined;
      else if (live && job.workspace) {
        r.missing = (r.missing ?? 0) + 1;
        r.missingAt ??= Date.now();
      }
      // Every writer stores ISO times; an unparseable one counts the minute from adoption, else from the first miss.
      const parsed = Date.parse(job.startedAt ?? job.createdAt);
      const started = Number.isFinite(parsed) ? Math.max(parsed, r.adoptedAt ?? 0) : (r.adoptedAt ?? r.missingAt ?? Infinity);
      if (
        live && job.workspace && (r.missing ?? 0) >= 2 && r.missingAt !== undefined &&
        Date.now() - r.missingAt >= WORKSPACE_GONE_SPAN_MS && Date.now() - started >= WORKSPACE_GONE_MIN_MS
      ) {
        this.running.delete(id);
        this.finishAction(id, { ok: job.reported ?? false, text: "", error: job.reported ? undefined : "workspace closed" });
        continue;
      }
      if (!b) {
        // No workspace and still no beacon long after it started: the session never ran or a restart lost it (10-22:
        // two such jobs held 2 cap slots for 6.5 days). The limit never applies to a job with a workspace: that one
        // is left to the live-workspace check above (which waits while cmux can't list workspaces).
        const since = Math.max(Date.parse(job.startedAt ?? job.createdAt), r.adoptedAt ?? 0);
        if (!job.workspace && Date.now() - since > NO_BEACON_MS) {
          // Already reported: nothing left to wait for, finish it done.
          if (job.reported) {
            this.running.delete(id);
            this.finishAction(id, { ok: true, text: "" });
            continue;
          }
          // Look once before failing: a session adoptCmux never found would keep running with no owner. cmux can't
          // list workspaces: absence isn't proven, so try again next tick, for one more limit at most (cmux gone for
          // good, or uninstalled, must not hold the slot for ever).
          const workspace = lastLook(id);
          if (workspace === false && Date.now() - since <= 2 * NO_BEACON_MS) continue;
          if (workspace) {
            this.patch(id, { workspace });
            this.line(id, "▸ found its cmux workspace (no beacon yet) — tracking it");
            continue;
          }
          // The session may have written its beacon while the lookup ran.
          if (cmux.readBeacon(r.statusPath)) continue;
          this.running.delete(id);
          const error = workspace === false ? `${NO_BEACON_ERROR} (cmux couldn't list workspaces: if a session is still open, close it)` : NO_BEACON_ERROR;
          this.finishAction(id, { ok: false, text: "", error });
        }
        continue;
      }
      // A settled turn tells us about the model gateway too: an auth error raises the "Login expired" card
      // (and drops the shared token), a clean turn retires it. Once per turn.
      if (b.state === "idle" && b.seq >= 1 && b.seq !== r.gatewaySeq && (b.outcome === "error" || b.outcome === "completed")) {
        r.gatewaySeq = b.seq;
        const ok = b.outcome === "completed";
        this.noteGateway({ ok, text: "", error: ok ? undefined : b.detail });
        if (!ok && isAuthFailure(b.detail ?? "")) this.token.invalidate();
      }
      // Waiting out a provider rate limit. Any new turn (seq bump — ours or the owner's) ends the wait.
      if (r.retry && b.seq > r.retry.seq) {
        // A turn the owner started before our network-blip nudge went out: the retry wasn't used, so it's still there.
        if (r.retry.kind === "transient" && !r.retry.sent) r.transientRetries = 0;
        r.retry = undefined;
        r.seenWork = true;
      }
      if (r.retry && b.state === "idle") {
        const { kind } = r.retry;
        const what = b.detail ?? (kind === "rate" ? "rate limited" : "network error");
        if (!r.retry.sent && Date.now() >= r.retry.at && this.gate.wait() === 0) {
          void this.gate.acquire();
          if (job.workspace && (this.cmuxDeps.send ?? cmux.sendLine)(job.workspace, NUDGE[kind])) {
            r.retry.sent = Date.now();
            const key = kind === "rate" ? "rateLimit" : "transient";
            const nudges = { ...job.nudges, [key]: (job.nudges?.[key] ?? 0) + 1, ...(kind === "transient" ? { transientSeq: r.retry.seq } : {}) };
            this.patch(id, { nudges });
            this.line(id, kind === "rate" ? `↻ nudged after rate limit (${r.rateRetries}/${config.pi.rateLimitRetries})` : `↻ nudged after ${what} (retry 1/1)`);
          } else {
            this.running.delete(id);
            this.finishAction(id, { ok: false, text: "", error: `${what} (couldn't nudge the session)` });
          }
        } else if (r.retry.sent && Date.now() - r.retry.sent > 120_000) {
          this.running.delete(id);
          this.finishAction(id, { ok: false, text: "", error: `${what} (nudge didn't start a new turn)` });
        }
        continue;
      }
      if (b.state !== "idle" || (r.errored && b.seq !== r.errored.seq)) r.errored = undefined;
      if (b.state === "working" && job.status !== "running") {
        r.seenWork = true;
        this.patch(id, { status: "running", blockedAt: undefined });
      } else if (b.state === "working") {
        r.seenWork = true;
      } else if (b.state === "blocked" && job.status === "blocked" && !job.blockedAt) {
        // Blocked before blockedAt existed: date the wait it was already announced for, quietly.
        r.blockAt = b.at;
        this.patch(id, { blockedAt: beaconBlockedAt(b, job) });
      } else if (b.state === "blocked" && job.status === "blocked" && b.at !== r.blockAt && newerBlock(b, job)) {
        // A newer prompt than the one blockedAt dates (pi wrote working, then blocked, between two polls): a new wait.
        // r.blockAt: the beacon time already acted on, so a skewed (future) one isn't taken for a new prompt later.
        r.blockAt = b.at;
        this.blocked(id, job, b);
      } else if (b.state === "blocked" && job.status !== "blocked") {
        r.blockAt = b.at;
        this.blocked(id, job, b);
      } else if (
        b.state === "idle" && b.seq >= 1 && (r.seenWork || job.status === "running") &&
        b.outcome === "error" && isRateLimited(b.detail) && (r.rateRetries ?? 0) < config.pi.rateLimitRetries && job.workspace
      ) {
        r.rateRetries = (r.rateRetries ?? 0) + 1;
        const ms = backoff();
        r.retry = { at: Date.now() + ms, seq: b.seq, kind: "rate" };
        this.patch(id, { status: "running", tail: [...job.tail, `⏳ rate limited — retrying in ${Math.round(ms / 1000)} s (${r.rateRetries}/${config.pi.rateLimitRetries})`].slice(-12) });
      } else if (
        b.state === "idle" && b.seq >= 1 && (r.seenWork || job.status === "running") &&
        b.outcome === "error" && !job.reported && isTransient(b.detail) && job.workspace
      ) {
        // A network blip ("Request timed out.", "Connection error."): pi won't go on by itself. Nudge once after
        // TRANSIENT_RETRY_MS; if the retried turn blips too, fail now and say so rather than sit out the grace.
        // job.nudges survives a restart; r.transientRetries doesn't. Still at the seq of the errored turn we nudged: a
        // restart came between the nudge and its turn, so give the nudge its 120 s window (from now; the send time isn't
        // kept) rather than call it a second blip.
        if (!r.transientRetries && job.nudges?.transient && job.nudges.transientSeq === b.seq) {
          r.transientRetries = 1;
          r.retry = { at: Date.now(), seq: b.seq, sent: Date.now(), kind: "transient" };
        } else if (!r.transientRetries && !job.nudges?.transient) {
          r.transientRetries = 1;
          r.retry = { at: Date.now() + TRANSIENT_RETRY_MS, seq: b.seq, kind: "transient" };
          this.line(id, `⏳ ${b.detail} — retrying once in ${Math.round(TRANSIENT_RETRY_MS / 1000)} s`);
        } else {
          this.running.delete(id);
          this.finishAction(id, { ok: false, text: "", error: `${b.detail} (again after one retry)` });
          this.hub.emit({ type: "notify", data: { title: "Agent failed twice on a network error", body: job.title } });
          cmux.notify(job.workspace, "Work HQ", `Failed twice on ${b.detail}: ${job.title}`);
        }
      } else if (b.state === "idle" && b.seq >= 1 && (r.seenWork || job.status === "running")) {
        // Turn settled. The session stays open for follow-ups; the job is done.
        // An errored turn isn't the end: pi keeps the session and the agent often recovers and reports.
        // A report wins; otherwise wait ERROR_GRACE_MS for a new turn before calling it stopped.
        if (b.outcome === "error" && !job.reported) {
          if (!r.errored) {
            r.errored = { at: Date.now(), seq: b.seq };
            this.line(id, `⚠ ${b.detail ?? "model error"} — giving the session ${Math.round(ERROR_GRACE_MS / 60_000)} min to recover`);
            continue;
          }
          if (Date.now() - r.errored.at < ERROR_GRACE_MS) continue;
        }
        this.running.delete(id);
        const failed = b.outcome === "error" && !job.reported;
        this.finishAction(id, { ok: !failed, text: "", error: failed ? b.detail ?? "model error" : undefined });
      } else if (b.state === "exited") {
        this.running.delete(id);
        this.finishAction(id, { ok: job.reported ?? false, text: "", error: job.reported ? undefined : `pi exited (${b.code ?? "?"})` });
      }
    }
  }

  /**
   * Close cmux workspaces whose session has sat idle past the threshold: `cmux.pruneDoneMinutes` (20) for a job
   * that finished cleanly with no open card on its item, `cmux.pruneIdleHours` (3) for the rest (failed, or
   * something still to answer, where you may want the session). 10-21: 31 finished sessions sat open, all under 3 h.
   */
  pruneCmux(now = Date.now()) {
    const hours = config.cmux.pruneIdleHours;
    const doneMin = config.cmux.pruneDoneMinutes;
    if (config.demo || !config.cmux.bin || !(hours > 0 || doneMin > 0)) return [];
    const all = cmux.jobWorkspaces();
    if (!all) return [];
    const open = this.hub.store.questions("open");
    const quick = (jobId: string) => doneMin > 0 && cmux.finishedCleanly(this.hub.store.job(jobId), open);
    const idleMsFor = (jobId: string) => (quick(jobId) ? doneMin * 60_000 : hours * 3600_000);
    const idle = cmux.pickIdle(all, { now, idleMs: hours * 3600_000, busy: new Set(this.running.keys()), idleSince: cmux.idleSince, idleMsFor });
    const closed = idle.filter((w) => cmux.closeWorkspace(w.id));
    for (const w of closed) {
      const job = this.hub.store.job(w.jobId);
      const after = quick(w.jobId) ? `${doneMin} min` : `${hours}h`;
      if (job?.workspace) this.patch(job.id, { workspace: undefined, tail: [...job.tail, `▸ cmux workspace closed after ${after} idle`].slice(-12) });
    }
    if (closed.length) console.log(`[cmux] closed ${closed.length} idle workspace(s): ${closed.map((w) => w.jobId).join(", ")}`);
    return closed;
  }

  /** `card: false`: no card or notice (a takeover is being sent; takeOver gives both if that fails). */
  private finishAction(jobId: string, r: { ok: boolean; text: string; error?: string }, o: { card?: boolean } = {}) {
    // A takeover carries the folded notes (takeOver); stoppedAfterAll says they're lost if it can't be sent.
    if (o.card !== false) this.foldedLost(jobId);
    this.promptSent.delete(jobId);
    const job = this.hub.store.job(jobId);
    if (!job || ["done", "failed"].includes(job.status)) return;
    // Headless fallback: the final message may itself be the report (also after a progress `whq report`).
    if (job.surface === "headless" && awaitsFinalReport(job)) {
      const report = extractJson<AgentReport>(r.text);
      if (report) this.hub.ingestReport({ ...report, jobId }, "agent");
    }
    const after = this.hub.store.job(jobId)!;
    // An untouched worktree goes; one with commits or edits stays for the owner (and shows in the feed).
    void cleanupWorktree(jobId).then((r) => r === "kept" && this.line(jobId, "▸ worktree kept: unlanded commits or edits"));
    this.patch(jobId, {
      status: r.ok ? "done" : "failed",
      error: r.error,
      finishedAt: nowIso(),
      summary: after.summary ?? (r.ok ? "Finished" : undefined),
    });
    if (o.card === false) return;
    this.askAfter(jobId, r, after.summary);
    this.hub.emit({ type: "notify", data: { title: r.ok ? "Agent finished" : "Agent failed", body: job.title } });
  }

  /** A job ended without settling its item: if the item is still on `doing`, ask the owner where it stands. */
  private askAfter(jobId: string, r: { ok: boolean; error?: string }, summary?: string) {
    const job = this.hub.store.job(jobId);
    if (!job) return;
    const after = { ...job, summary };
    const item = job.itemId ? this.hub.store.item(job.itemId) : undefined;
    // If the agent didn't settle the item (and didn't ask its own question), ask the owner.
    const agentAsked = this.hub.store.questions("open").some((q) => q.itemId === item?.id && q.key.startsWith("agent:"));
    // Stopped on the same error as other agents just now (a gateway blip, a restart): one card for all of them.
    const folded = item && item.status === "doing" && !agentAsked && !r.ok && foldStopped(this.hub, this.hub.store.job(jobId)!, item);
    if (item && item.status === "doing" && !agentAsked && !folded) {
      const options: QuestionOption[] = [
        { id: "done", label: "Done", tone: "good", effect: { type: "status", status: "done" } },
        { id: "wait", label: "Waiting on someone", effect: { type: "status", status: "waiting" } },
        { id: "today", label: "Still mine today", tone: "primary", effect: { type: "status", status: "today" } },
        { id: "when", label: "Scheduled for…", hint: "say when", effect: { type: "when" } },
        checkStoppedOption({ ...after, status: r.ok ? "done" : "failed", error: r.error }),
        ...(job.workspace ? [{ id: "look", label: "Show me the session", tone: "quiet" as const, effect: { type: "focusSession" as const, keep: true } }] : []),
      ];
      this.hub.ask({
        kind: "state",
        itemId: item.id,
        key: `after:${jobId}`,
        badge: r.ok ? "Agent finished" : "Agent stopped",
        priority: 75,
        prompt: `${r.ok ? "Agent finished" : "Agent stopped"}: ${item.title}. Where does it stand?`,
        context: after.summary ?? r.error,
        options: r.ok ? options : leadWithCheck(options),
      });
    }
  }

  // ── sweeps (headless) ──────────────────────────────────────────────────
  private sweeping = new Set<string>();

  /**
   * `{ rerun: true }`: failed after the laptop slept mid-run; the scheduler runs it again on its next awake tick.
   * `since` (transcripts only): a backfill, the folded card's scan. It's capped at BACKFILL_DAYS when asked for and
   * kept in kv (review-fold.ts: queueBackfill) until a sweep that read from it succeeds, so a failed run, a sleep or
   * a restart doesn't lose it: the next scheduled sweep picks it up. BACKFILL_TRIES tries per ask; a run the laptop's
   * sleep killed gives its try back (BACKFILL_SLEEPS times at most).
   */
  async sweep(name: "transcripts" | "calendar", opts: { since?: string } = {}): Promise<{ rerun?: boolean } | undefined> {
    const asked = name === "transcripts" && opts.since ? capSince(opts.since) : undefined;
    if (this.sweeping.has(name)) {
      // A backfill tapped mid-sweep (that card is already answered) rides the next scheduled sweep, which goes
      // through the scheduler's restart hold and wake grace.
      if (asked) {
        queueBackfill(this.hub, asked);
        this.hub.toast("A transcript scan is already running: the earlier days go with the next scheduled scan.", "info");
      }
      return;
    }
    if (config.demo) {
      this.sweeping.add(name);
      return this.demoSweep(name).then(() => undefined).finally(() => this.sweeping.delete(name));
    }
    this.sweeping.add(name);
    const state = this.hub.store.syncState(name);
    this.hub.putSync({ ...state, lastRunAt: nowIso() });
    try {
      const day = new Date();
      const dayStr = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
      const job = this.newJob("sweep", name, name === "transcripts" ? "Scan meeting transcripts" : "Read the calendar", "headless");
      let prompt: string;
      let through: string | undefined;
      let since = "";
      const startedAt = nowIso();
      // A backfill: the folded card's scan, or one queued earlier (while another sweep ran, or by a run that failed).
      // Persisted before the run, used verbatim (capped when asked for), cleared only once a run that read it succeeds.
      if (asked) queueBackfill(this.hub, asked);
      const bf = name === "transcripts" ? startBackfill(this.hub) : {};
      if (bf.dropped) {
        const msg = `Dropped the queued transcript scan from ${localDay(new Date(bf.dropped.since))}: ${BACKFILL_TRIES} tries failed.`;
        this.line(job.id, `\u2715 ${msg}`);
        this.hub.toast(msg, "warn");
      }
      const backfillFrom = bf.run?.since;
      if (name === "transcripts") {
        const midnight = new Date(day);
        midnight.setHours(0, 0, 0, 0);
        since = backfillFrom ?? (state.cursor && state.cursor > midnight.toISOString() ? state.cursor : midnight.toISOString());
        const items = this.hub.store.items();
        const rejected = rejectedTranscriptTitles(items);
        const shown = new Set(rejected);
        const known = items.filter((i) => (i.source.type === "transcript" || i.status !== "dropped") && !shown.has(i.title)).map((i) => i.title);
        prompt = transcriptSweepPrompt(job.id, since, known, rejected);
      } else {
        through = deferHorizon(day);
        prompt = calendarSweepPrompt(job.id, dayStr, through);
      }
      const r = await this.runHeadless(job.id, prompt, { tools: true, thinking: config.pi.sweepThinking, perms: true, timeoutMin: 20 });
      const report = extractJson<AgentReport>(r.text);
      if (!r.ok || !report) {
        const error = r.error ?? "no JSON in final message";
        this.patch(job.id, { status: "failed", error, finishedAt: nowIso() });
        this.hub.putSync({ ...this.hub.store.syncState(name), error });
        // A backfill stays queued in kv: the rerun (or the next scheduled sweep) reads it.
        if (r.slept && !this.cancelled(job.id)) {
          // A failure the sleep caused isn't a failed read: it gives its try back (capped). Any other failure counts.
          const kept = backfillFrom && r.sleepCaused && refundBackfill(this.hub);
          this.line(job.id, `\u21bb slept mid-run: rerunning on the next awake tick${kept ? " (the queued backfill keeps its try)" : ""}`);
          return { rerun: true };
        }
        return;
      }
      const { created } = this.hub.ingestReport({ ...report, jobId: job.id, eventsThrough: through }, name === "transcripts" ? "transcript" : "calendar");
      if (name === "transcripts") {
        this.hub.noteSweepWindow(since, startedAt);
        if (backfillFrom) settleBackfill(this.hub, since);
        this.hub.markScanned(scannedFrom(report, this.hub.store.items().filter((i) => created.includes(i.id)), Boolean(backfillFrom)));
      }
      this.patch(job.id, { status: "done", finishedAt: nowIso(), summary: report.summary });
      this.hub.putSync({
        ...this.hub.store.syncState(name),
        lastOkAt: nowIso(),
        error: undefined,
        // A backfill (`since`, the folded card's scan) reads older docs: its newest can be behind the cursor.
        cursor: name === "transcripts" ? (backfillFrom ? laterIso(report.cursor, state.cursor) ?? state.cursor : report.cursor ?? state.cursor) : `${report.events?.length ?? 0} events`,
        through: name === "calendar" && report.events ? through : state.through,
      });
      if (created.length) this.hub.toast(`${created.length} new from transcripts`, "good");
    } finally {
      this.sweeping.delete(name);
    }
  }

  // ── triage (headless, no tools) ────────────────────────────────────────
  /**
   * A crash (pi died, signal, restart) gets one silent rerun: triage has no tools, so a rerun can't
   * repeat side effects. A network blip ("Connection error.", "Request timed out.") that surfaced within
   * triageBlipMaxFirstMs gets one rerun after triageBlipRetryMs, so Wi-Fi can come back after wake.
   * If it still fails, the words come back as a card with Retry / Drop — a failed triage must never
   * leave the ask only in the journal (10-15: lost for 35 hours). 10-26, 10-27, 11-04: asks right
   * after wake failed on blips and needed a Retry tap.
   */
  async triage(utterance: string, mode: TriageMode = "chat", opts: { from?: string } = {}): Promise<TriageResult & { jobId: string }> {
    if (mode !== "review") mode = "chat"; // a Retry card saved before the 🍍 listener went says "pineapple"
    const from = sayFrom(opts.from); // a script (`whq say --from`): a failure card names it, not the command bar
    const job = this.newJob("triage", mode, utterance.slice(0, 80), "headless");
    writeFileSync(triageFile(job.id), JSON.stringify({ text: utterance, mode, from }));
    const prompt = triagePrompt(utterance, { now: new Date(), items: this.hub.store.items(), events: this.hub.todayEvents(), questions: this.hub.store.questions("open") }, mode);
    const run = () => this.runHeadless(job.id, prompt, { tools: false, thinking: config.pi.triageThinking, perms: false, timeoutMin: 4 });
    const started = Date.now();
    let r = await run();
    const took = Date.now() - started - (r.slept ?? 0);
    if (!r.ok && !this.cancelled(job.id) && isCrash(r.error ?? "")) {
      this.line(job.id, `↻ pi crashed (${r.error}), retrying once`);
      this.hub.journal(`Triage crashed (${r.error}), retrying once`, { who: "hq" });
      r = await run();
    } else if (!r.ok && !this.cancelled(job.id) && isTransient(r.error) && took <= this.triageBlipMaxFirstMs) {
      this.line(job.id, `⏳ ${r.error} — retrying once in ${Math.round(this.triageBlipRetryMs / 1000)} s`);
      this.hub.journal(`Triage hit a network blip (${r.error}), retrying once`, { who: "hq" });
      await sleep(this.triageBlipRetryMs);
      if (!this.cancelled(job.id)) {
        this.countTransientRetry(job.id);
        r = await run();
      }
    }
    const result = r.ok ? extractJson<TriageResult>(r.text) : undefined;
    if (!r.ok || !result) {
      // Cancelled (also during the blip wait, when r still holds the blip): cancel() already marked the
      // job failed/"cancelled"; patching first would overwrite that and raise a card for a stopped ask.
      if (this.cancelled(job.id)) return { jobId: job.id, reply: "Triage cancelled." };
      const error = r.error ?? "couldn't parse triage output";
      this.patch(job.id, { status: "failed", error, finishedAt: nowIso() });
      this.reaskTriage(job.id, error, { text: utterance, mode, from });
      return { jobId: job.id, reply: `Triage failed — ${from ? "the" : "your"} words are on a card to retry.` };
    }
    const { missed, applied, bulkDispatched, created, updated } = await this.applyTriage(result, mode, utterance, from);
    // The reply was written before anything ran. If it promised an agent that never started, say so:
    // either a dispatch that failed (missed), or a reply that claims one with dispatch[] empty.
    const unbacked = !result.dispatch?.length && !bulkDispatched && claimsDispatch(result.reply);
    if (unbacked) this.hub.journal(`Triage reply claimed a dispatch but dispatch[] was empty (heuristic, check it): "${result.reply}"`, { who: "hq" });
    // Same for status: "Marked the Joao Duarte reference calls done." with nothing marked (10-23).
    const unmarked = !applied && claimsStatus(result.reply);
    if (unmarked) this.hub.journal(`Triage reply claimed a status change but none was applied (heuristic, check it): "${result.reply}"`, { who: "hq" });
    // The reply parked the agent ("Not dispatched; say the word") or claimed one that never started: put the offer on a
    // card so it's one tap. 11-06: four asks went straight to Proposed this way, no card, one hunted for at 22:23.
    // Chat only: meeting notes (review) capture to inbox, and their Captured cards carry the agent button.
    const parked = mode === "chat" && !result.dispatch?.length && !bulkDispatched && !result.question?.prompt && (unbacked || parksDispatch(result.reply))
      ? this.offerAgents(this.parkedTargets(created, updated), result.reply ?? "")
      : 0;
    const onCard = parked ? "Send an agent? is on a card." : "";
    let reply = missed
      ? `${result.reply ?? ""} (No agent started for ${missed} of those: item not found.)`.trim()
      : unbacked
        ? `${result.reply} (No agent started.${onCard ? ` ${onCard}` : ""})`
        : onCard
          ? `${result.reply} (${onCard})`
          : result.reply;
    if (unmarked) reply = `${reply} (Nothing was marked.)`;
    // reply-safe: applyTriage ran first; the prompt words dispatches as handed off; failed or missing dispatches, and status claims with nothing applied, get a suffix; a parked agent gets "Send an agent? is on a card." only once the card is open.
    this.patch(job.id, { status: "done", finishedAt: nowIso(), summary: reply });
    return { ...result, reply, jobId: job.id };
  }

  /** Put a failed triage's words back in front of the owner: Retry runs triage again, Drop lets them go. */
  private reaskTriage(jobId: string, error: string, saved?: { text: string; mode: TriageMode; from?: string }) {
    if (!saved) {
      try {
        saved = JSON.parse(readFileSync(triageFile(jobId), "utf8"));
      } catch {
        return; // triage from before words were saved: nothing to offer back
      }
    }
    const text = saved?.text?.trim();
    if (!text) return;
    const mode = saved!.mode ?? "chat";
    const quote = text.length > 80 ? `${text.slice(0, 80)}…` : text;
    // A script's words (`whq say --from`) name the script: they're not yours, and the command bar never saw them.
    let from: string | undefined;
    try {
      from = sayFrom(saved?.from); // read back from triage.json: clean it like any other source
    } catch {
      from = "script";
    }
    const key = triageFailedKey(text, mode, from);
    const where = from ? `From ${from}` : mode === "review" ? "Review note" : "Command bar";
    const why = error.replace(/\s+/g, " ").trim() || "no error text"; // one line: a blank line in it would read as a note's paragraph
    const tail = from ? "Nothing was acted on." : "Your words are in the journal; nothing was acted on.";
    const context = (times: number) => `${where} · ${why}.${times > 1 ? ` Failed ${times} times.` : ""} ${tail}`;
    // Same words failed again while their card is open: refresh that card (latest error, count), no second card.
    // Ours is everything before the first note reply (Hub.applyNote appends "\n\n**You asked:** …"); replies stay.
    // A deferred card stays deferred: the words and the Retry are the same.
    const open = this.hub.store.openQuestionByKey(key);
    if (open) {
      const was = open.context ?? "";
      const cut = was.indexOf("\n\n**You asked:**");
      const head = cut < 0 ? was : was.slice(0, cut);
      const before = Number(/Failed (\d+) times\. (?:Your words are in the journal|Nothing was acted on)/.exec(head)?.[1] ?? 1);
      open.context = context(before + 1) + (cut < 0 ? "" : was.slice(cut));
      this.hub.emit({ type: "question", data: this.hub.store.putQuestion(open) });
      return;
    }
    this.hub.ask({
      kind: "open",
      key,
      badge: "Triage failed",
      priority: 85,
      prompt: `Couldn't triage: "${quote}"`,
      context: context(1),
      options: [
        { id: "retry", label: "Retry", tone: "primary", effect: { type: "triage", text, mode, ...(from ? { from } : {}) } },
        { id: "drop", label: "Drop", tone: "quiet", effect: { type: "noop" } },
      ],
    });
  }

  /** Items a parked triage can offer an agent for: open, no live action job on them. The ones it created; if none of
   *  those is eligible (done, dropped, busy), the ones it updated: an ask matched to an existing item. */
  private parkedTargets(created: Item[], updated: string[]): Item[] {
    // An agent already on it (queued, running or blocked): no second one. Action jobs only, like hub.pickTargets; the
    // prompter's `busy` counts every live job, but a note reader or explain run isn't an agent on the item.
    const busy = new Set(this.hub.store.liveJobs().filter((j) => j.kind === "action" && j.itemId).map((j) => j.itemId));
    const eligible = (ids: string[]) => [...new Set(ids)]
      .map((id) => this.hub.store.item(id))
      .filter((i): i is Item => Boolean(i && !["done", "dropped"].includes(i.status) && !busy.has(i.id)));
    const fresh = eligible(created.map((i) => i.id));
    return fresh.length ? fresh : eligible(updated);
  }

  /** One "Send an agent?" card per item (first 3) triage left without an agent. Returns the cards open for them. */
  private offerAgents(items: Item[], reply: string): number {
    let n = 0;
    for (const item of items.slice(0, 3)) {
      const act = actionFor(item);
      if (!act) continue;
      // Asked again about an item whose card is still open: that card is the offer.
      if (this.hub.store.questions("open").some((q) => q.key === `parked:${item.id}`)) {
        n++;
        continue;
      }
      const q = this.hub.ask({
        kind: "dispatch",
        itemId: item.id,
        key: `parked:${item.id}`,
        badge: "Send an agent?",
        priority: 75,
        prompt: item.title,
        context: `Triage logged it without an agent: “${reply.slice(0, 200)}”`,
        options: [
          { id: "go", label: act.label, tone: "primary", effect: { type: "dispatch", action: act.action } },
          { id: "today", label: "Mine, today", effect: { type: "status", status: "today" } },
          { id: "later", label: "Mine, later", effect: { type: "status", status: "proposed" } },
          WHEN_OPT,
          { id: "drop", label: "Drop it", tone: "quiet", effect: { type: "status", status: "dropped" } },
        ],
      });
      if (q) n++;
    }
    return n;
  }

  /** missed: requested dispatches that didn't start (unknown id, bad 'new:' index).
   *  bulkDispatched: cards a bulk dispatch op answered (agents started).
   *  applied: status changes that landed (updates with a status on known ids, bulk done/drop, new items born with a status). */
  private async applyTriage(t: TriageResult, mode: TriageMode, utterance: string, from?: string): Promise<{ missed: number; applied: number; bulkDispatched: number; created: Item[]; updated: string[] }> {
    let missed = 0;
    let applied = 0;
    let bulkDispatched = 0;
    const created: Item[] = [];
    const updated: string[] = [];
    for (const raw of t.items ?? []) {
      created.push(
        this.hub.createItem({
          ...raw,
          status: raw.status ?? "inbox",
          source: { type: "voice", ...(raw.source ?? {}) },
        }),
      );
    }
    applied += (t.items ?? []).filter((i) => i.status && i.status !== "inbox").length;
    for (const u of t.updates ?? []) {
      if (!this.hub.store.item(u.id)) {
        // 10-23: a skipped update used to vanish while the reply said "Marked … done".
        this.hub.journal(`Triage update skipped: unknown item ${u.id}`, { who: "hq" });
        continue;
      }
      const { id, note, ...patch } = u;
      updated.push(id);
      if (patch.scheduledFor && !patch.status) patch.status = "scheduled";
      if (patch.status) applied++; // a detail-only edit doesn't back "Marked … done"
      if (patch.status) this.hub.setStatus(id, patch.status, note, "you", true);
      const { status: _s, ...rest } = patch;
      if (Object.keys(rest).length) this.hub.updateItem(id, { ...rest, confirmedAt: nowIso() });
    }
    for (const line of t.journal ?? []) this.hub.journal(line, { who: "hq" });
    for (const b of t.bulk ?? []) {
      if (!b?.op || !(b.group || b.kind || b.ids?.length)) continue;
      try {
        const { count } = await this.hub.bulk(b);
        if (b.op === "done" || b.op === "drop") applied += count; // dispatch/dismiss/defer mark nothing
        if (b.op === "dispatch") bulkDispatched += count; // backs "Dispatched …" like dispatch[] does (over-counts an item-less card: rare)
      } catch (e) {
        this.hub.toast(`Batch ${b.op}: ${(e as Error).message}`, "warn");
      }
    }
    // A follow-up tap goes back through triage with the original words plus the answer, so
    // "Yes, dispatch" dispatches. Until 10-17 every option was a noop: the tap wrote a journal
    // line and the work was silently dropped (3 times in a week).
    if (t.question?.prompt) {
      const prompt = t.question.prompt;
      this.hub.ask({
        kind: "open",
        key: `triage:${Date.now()}`,
        priority: 80,
        prompt,
        options: (t.question.options?.length ? t.question.options : ["Yes", "No"]).map((l, i) => ({
          id: `o${i}`,
          label: l,
          tone: i === 0 ? "primary" : "quiet",
          effect: {
            type: "multi",
            effects: [
              { type: "noop" }, // keeps the "prompt → answer" journal line
              { type: "triage", text: `${utterance}\n\nYou asked: ${prompt}\nThey answered: ${l}`, mode, ...(from ? { from } : {}) },
            ],
          },
        })),
      });
    }
    for (const d of t.dispatch ?? []) {
      const id = d.id?.startsWith("new:") ? created[Number(d.id.slice(4))]?.id : d.id;
      if (!(id && (await this.dispatch(id, d.action, d.note)))) missed++;
    }
    for (const c of t.calendar ?? []) {
      const id = c.id.startsWith("new:") ? created[Number(c.id.slice(4))]?.id : c.id;
      const item = id ? this.hub.store.item(id) : undefined;
      if (!item || !c.start || Number.isNaN(Date.parse(c.start))) continue;
      if (item.scheduledFor !== c.start) this.hub.schedule(item.id, c.start, item.when ?? new Date(c.start).toLocaleString(), "you");
      void this.calendarBlock(item.id, c.start, c.durationMin ?? 30);
    }
    return { missed, applied, bulkDispatched, created, updated };
  }

  // ── a note typed on a question: what does it mean? ─────────────────────
  /** Throws when the run fails or its output won't parse: a crash must never read as "context only". Undefined = the question is gone. */
  async readNote(questionId: string, text: string): Promise<NoteDecision | undefined> {
    const q = this.hub.store.question(questionId);
    if (!q) return undefined;
    const item = q.itemId ? this.hub.store.item(q.itemId) : undefined;
    const job = this.newJob("triage", "note", `Note: ${item?.title ?? q.prompt}`.slice(0, 80), "headless", item?.id);
    const r = await this.runHeadless(job.id, notePrompt(q, item, text, { now: new Date() }), {
      tools: false, thinking: config.pi.triageThinking, perms: false, timeoutMin: 3,
    });
    const out = extractJson<NoteDecision>(r.text);
    if (!r.ok || !out) {
      const error = r.error ?? "couldn't parse note reader output";
      this.patch(job.id, { status: "failed", error, finishedAt: nowIso() });
      throw new Error(error);
    }
    // Summary before applyNote runs anything: fixed words when the note only starts work (10-16: "Asking Maryna in chat").
    // reply-safe: queuedNote covers every queued path; out.reply only shows when the change is synchronous.
    this.patch(job.id, { status: "done", finishedAt: nowIso(), summary: queuedNote(q, out, item?.title) ?? out.reply ?? "Read the note" });
    return out;
  }

  // ── "Explain simply" — a plain-English read of an item ─────────────────────
  private explaining = new Map<string, Promise<Item>>();

  /** Writes `item.explain` and returns the item. One run per item at a time; a second click waits on the first. Throws on failure. */
  explainItem(itemId: string): Promise<Item> {
    const running = this.explaining.get(itemId);
    if (running) return running;
    const p = this.runExplain(itemId).finally(() => this.explaining.delete(itemId));
    this.explaining.set(itemId, p);
    return p;
  }

  private async runExplain(itemId: string): Promise<Item> {
    const item = this.hub.store.item(itemId);
    if (!item) throw new Error("no such item");
    const key = explainKey(item);
    if (config.demo) {
      const what = item.detail ? sentences(item.detail)[0] ?? item.title : item.title;
      return this.hub.updateItem(itemId, { explain: { at: nowIso(), for: key, what, why: "Demo mode: this is the first sentence of the detail, not a model's read." } });
    }
    const job = this.newJob("triage", "explain", `Explain: ${item.title}`.slice(0, 80), "headless", itemId);
    const r = await this.runHeadless(job.id, explainPrompt(item, { now: new Date() }), { tools: false, thinking: config.pi.triageThinking, perms: false, timeoutMin: 3 });
    const out = extractJson<{ what?: string; why?: string; done?: string; terms?: Array<{ term?: string; meaning?: string }> }>(r.text);
    if (!r.ok || !out?.what?.trim()) {
      const error = r.error ?? "couldn't parse the explanation";
      this.patch(job.id, { status: "failed", error, finishedAt: nowIso() });
      throw new Error(error);
    }
    const clean = (s?: string) => s?.trim() || undefined;
    const terms = (out.terms ?? []).filter((t) => t.term?.trim() && t.meaning?.trim()).slice(0, 4).map((t) => ({ term: t.term!.trim(), meaning: t.meaning!.trim() }));
    this.patch(job.id, { status: "done", finishedAt: nowIso(), summary: out.what.trim() });
    return this.hub.updateItem(itemId, {
      explain: { at: nowIso(), for: key, what: out.what.trim(), why: clean(out.why), done: clean(out.done), ...(terms.length ? { terms } : {}) },
    });
  }

  // ── "Scheduled for…" — the owner says when, in words ──────────────────────
  async scheduleFromWords(itemId: string, words: string) {
    const item = this.hub.store.item(itemId);
    if (!item) return;
    const job = this.newJob("triage", "when", `When: ${item.title}`.slice(0, 80), "headless", itemId);
    // 11-18: "next meeting with Celso" failed with only today's events; the meeting was 5 days out.
    const now = new Date();
    const r = await this.runHeadless(job.id, schedulePrompt(item, words, { now, events: this.hub.comingEvents(now) }), {
      tools: false, thinking: config.pi.triageThinking, perms: false, timeoutMin: 3,
    });
    const out = extractJson<{ at?: string | null; label?: string; calendar?: "create" | "exists" | "none"; durationMin?: number; reply?: string }>(r.text);
    const at = out?.at && !Number.isNaN(Date.parse(out.at)) ? out.at : undefined;
    if (!r.ok || !out || !at) {
      this.patch(job.id, { status: "failed", error: r.error ?? "no time in that", finishedAt: nowIso() });
      this.hub.journal(`Tried to schedule "${item.title}" from: “${words}” — couldn't tell when`, { itemId });
      // reply-safe: failure path, the reply asks when.
      this.hub.toast(out?.reply ?? "Couldn't tell when. Asking again.", "warn");
      this.hub.ask({
        kind: "when", itemId, key: `when-retry:${itemId}:${Date.now()}`, badge: "When?", priority: 92,
        prompt: `When for: ${item.title}?`, context: `I heard “${words}” and couldn't find a time in it.`,
        options: [
          { id: "when", label: "Scheduled for…", tone: "primary", hint: "say when", effect: { type: "when" } },
          { id: "today", label: "Today, no fixed time", effect: { type: "status", status: "today" } },
        ],
      });
      return;
    }
    const label = out.label ?? new Date(at).toLocaleString();
    this.hub.schedule(itemId, at, label);
    this.hub.journal(`${out.calendar === "exists" ? "Already booked" : "Will do"} ${label}: ${item.title} — “${words}”`, { itemId });
    // 10-16 20:55Z: the model's reply said "Booked a 30-min 1-1 with Kevin" and the calendar write failed 16s later.
    // The write hasn't run yet here, and it only ever makes a private block. calendarBlock toasts the real outcome.
    if (out.calendar === "create") {
      const msg = `Scheduled ${label} — adding a private block to your calendar`;
      this.patch(job.id, { status: "done", finishedAt: nowIso(), summary: msg });
      this.hub.toast(msg, "good");
      void this.calendarBlock(itemId, at, out.durationMin ?? 30);
      return;
    }
    // reply-safe: schedule() already ran and there's no calendar write left (create returned above with fixed words).
    this.patch(job.id, { status: "done", finishedAt: nowIso(), summary: out.reply ?? `Scheduled ${label}` });
    const cal = out.calendar === "exists" ? " — I'll remind you then" : " — I'll remind you";
    this.hub.toast(`${out.reply ?? `Scheduled ${label}`}${out.reply ? "" : cal}`, "good");
  }

  /** A private block in the owner's own calendar. No attendees, no invites. */
  async calendarBlock(itemId: string, start: string, durationMin: number) {
    const item = this.hub.store.item(itemId);
    if (!item) return;
    if (config.demo) {
      this.hub.journal(`In calendar ${new Date(start).toLocaleString()}: ${item.title}`, { itemId, who: "hq" });
      this.hub.toast(`In your calendar: ${item.title}`, "good");
      return;
    }
    const end = new Date(Date.parse(start) + Math.max(15, Math.min(240, durationMin)) * 60_000).toISOString();
    const job = this.newJob("sweep", "calendar-write", `Calendar: ${item.title}`.slice(0, 80), "headless", itemId);
    const r = await this.runHeadless(job.id, calendarPrompt(job.id, item, start, end), { tools: true, thinking: "low", perms: true, timeoutMin: 6 });
    const out = extractJson<{ summary?: string; status?: string; eventId?: string; eventUrl?: string }>(r.text);
    if (!r.ok || !out || out.status === "failed" || !(out.eventId || out.eventUrl)) {
      const error = r.error ?? out?.summary ?? "calendar write failed";
      this.patch(job.id, { status: "failed", error, finishedAt: nowIso() });
      this.hub.toast(`Couldn't add it to your calendar: ${error}. The in-app reminder still stands.`, "warn");
      return;
    }
    const cur = this.hub.store.item(itemId)!;
    if (out.eventUrl) this.hub.updateItem(itemId, { links: [...new Set([...(cur.links ?? []), out.eventUrl])] });
    this.hub.journal(`In calendar ${new Date(start).toLocaleString()}: ${cur.title}`, { itemId, who: "hq" });
    this.patch(job.id, { status: "done", finishedAt: nowIso(), summary: out.summary ?? "Event created" });
    this.hub.toast(`In your calendar: ${cur.title}`, "good");
    void this.sweep("calendar");
  }

  // ── writing scout (weekly, headless) ───────────────────────────────────
  async postSweep() {
    if (this.sweeping.has("posts")) return;
    if (config.demo) {
      this.sweeping.add("posts");
      return this.demoSweep("posts").finally(() => this.sweeping.delete("posts"));
    }
    this.sweeping.add("posts");
    const state = this.hub.store.syncState("posts");
    this.hub.putSync({ ...state, lastRunAt: nowIso() });
    try {
      const today = localDay(new Date());
      const known = this.hub.store.items().filter((i) => i.kind === "post" && i.status !== "dropped");
      const inFlight = listDrafts();
      const job = this.newJob("sweep", "posts", "Scout blog posts worth writing", "headless");
      const r = await this.runHeadless(job.id, postSweepPrompt(job.id, known, today, inFlight), {
        tools: true, thinking: config.pi.sweepThinking, perms: true, timeoutMin: 25,
      });
      const out = extractJson<{ summary?: string; ideas?: PostIdea[] }>(r.text);
      if (!r.ok || !out?.ideas) {
        const error = r.error ?? "no JSON in final message";
        this.patch(job.id, { status: "failed", error, finishedAt: nowIso() });
        this.hub.putSync({ ...this.hub.store.syncState("posts"), error });
        return;
      }
      let drafted = 0;
      for (const idea of out.ideas) if (this.savePostIdea(idea, today)) drafted++;
      this.patch(job.id, { status: "done", finishedAt: nowIso(), summary: out.summary });
      this.hub.putSync({ ...this.hub.store.syncState("posts"), lastOkAt: nowIso(), error: undefined, cursor: `${out.ideas.length} ideas · ${drafted} drafted` });
      if (out.ideas.length) this.hub.toast(`${out.ideas.length} post ideas, ${drafted} drafted`, "good");
    } finally {
      this.sweeping.delete("posts");
    }
  }

  /** Writes drafts to disk (never overwrites) and upserts the item. Returns true if a draft was written. */
  savePostIdea(idea: PostIdea, today: string): boolean {
    if (!idea.title?.trim()) return false;
    const slug = slugify(idea.slug ?? idea.title);
    const existing = idea.id ? this.hub.store.item(idea.id) : this.hub.store.itemBySourceKey(`post:${slug}`);
    const post = { ...(existing?.post ?? {}), venue: idea.venue ?? existing?.post?.venue ?? "wiki", why: idea.why ?? existing?.post?.why, gap: idea.gap ?? existing?.post?.gap };
    let wrote = false;
    if (idea.wikiDraft && !post.wikiDraft) {
      mkdirSync(WIKI_DRAFTS, { recursive: true });
      const path = `${WIKI_DRAFTS}/${today}-${slug}.md`;
      if (!existsSync(path)) {
        writeFileSync(path, idea.wikiDraft.endsWith("\n") ? idea.wikiDraft : `${idea.wikiDraft}\n`);
        post.wikiDraft = path;
        wrote = true;
      }
    }
    if (idea.siteDraft && !post.siteDraft && SITE_POSTS && existsSync(SITE_POSTS)) {
      const path = `${SITE_POSTS}/${slug}.md`;
      if (!existsSync(path)) {
        const body = /^---\n[\s\S]*?draft:\s*true/.test(idea.siteDraft) ? idea.siteDraft : idea.siteDraft.replace(/^---\n/, "---\ndraft: true\n");
        writeFileSync(path, body.endsWith("\n") ? body : `${body}\n`);
        post.siteDraft = path;
        wrote = true;
      }
    }
    if (post.siteDraft) ensureSiteLink();
    const links = [post.wikiDraft, post.siteDraft].filter(Boolean).map((p) => openUrl(p!));
    const detail = [idea.angle, idea.evidence?.length ? `Evidence: ${idea.evidence.join(" · ")}` : ""].filter(Boolean).join("\n\n") || existing?.detail;
    if (existing) {
      this.hub.updateItem(existing.id, { post, detail, links: [...new Set([...(existing.links ?? []), ...links])] }, { quiet: true });
    } else {
      this.hub.createItem({
        title: idea.title.trim(), kind: "post", status: "proposed", detail, post, links,
        source: { type: "agent", label: "Writing scout", key: `post:${slug}` },
      });
    }
    return wrote;
  }

  // ── the one place pi gets spawned headless ─────────────────────────────
  /**
   * Tool runs are spaced by the launch gate. If the run dies on a provider rate limit, wait 60–90 s and
   * try again (up to pi.rateLimitRetries). Tool runs resume their own session so finished
   * tool calls aren't repeated; tool-less runs have no side effects and simply rerun.
   * `blipRetryMs` set (action jobs): a network blip (isTransient) before the agent reported gets one more run
   * after that wait, on the same terms; a second blip fails with "(again after one retry)", as in cmux.
   */
  private async runHeadless(
    jobId: string,
    prompt: string,
    o: { tools: boolean; thinking: string; perms: boolean; timeoutMin: number; blipRetryMs?: number },
  ): Promise<RunResult> {
    let resume: string | undefined;
    let nudge = RESUME_NUDGE;
    let blipped = false;
    let blipRerun = false; // the next run is the blip's rerun: count it as it starts
    const finished = () => Boolean(this.hub.store.job(jobId)?.reportedFinal);
    for (let attempt = 0; ; ) {
      // Finished while it waited out a blip (or the launch gate after it): that's the job done, don't run it again.
      if (blipped && finished()) return { ok: true, text: "" };
      // Tool-less triage stays instant: no tool schemas, nothing to compile, and the owner is waiting on it.
      if (o.tools) {
        const wait = this.gate.wait();
        if (wait > 0) this.line(jobId, `⏳ queued ${Math.ceil(wait / 1000)} s — spacing launches`);
        await this.gate.acquire();
      }
      if (this.cancelled(jobId)) return { ok: false, text: "", error: "cancelled" };
      if (blipped && finished()) return { ok: true, text: "" };
      if (blipRerun) {
        blipRerun = false;
        this.countTransientRetry(jobId);
      }
      const r = await this.runHeadlessOnce(jobId, prompt, o, resume, nudge);
      this.noteGateway(r);
      if (r.ok || this.cancelled(jobId)) return r;
      if (o.blipRetryMs !== undefined && isTransient(r.error)) {
        // A report as the run's last message (no `whq report`): take it now, or the rerun's text replaces it.
        const job = this.hub.store.job(jobId);
        const last = job && awaitsFinalReport(job) ? extractJson<AgentReport>(r.text) : undefined;
        if (last && typeof last.summary === "string" && (!last.status || ["done", "failed", "progress"].includes(last.status))) {
          this.hub.ingestReport({ ...last, jobId }, "agent");
        }
        // The agent said it finished, then the network dropped: the report wins, as in cmux (pollCmux). A progress
        // report doesn't count: the work isn't done, so it gets its retry.
        if (finished()) return { ok: true, text: "" };
        if (blipped) return { ...r, error: `${r.error} (again after one retry)` };
        if (o.tools && r.toolsRan && !r.session) return r;
        blipped = true;
        blipRerun = true;
        // Tools ran: resume, so finished tool calls aren't repeated. None ran: a fresh run is the same run.
        resume = o.tools && r.toolsRan ? r.session ?? resume : undefined;
        nudge = TRANSIENT_NUDGE;
        this.line(jobId, `⏳ ${r.error} — retrying once in ${Math.round(o.blipRetryMs / 1000)} s`);
        this.patch(jobId, { status: "queued" });
        // In slices, so a report or a cancel during the wait frees the job's RunCap slot at once.
        for (const until = Date.now() + o.blipRetryMs; Date.now() < until && !finished() && !this.cancelled(jobId); ) {
          await sleep(Math.min(250, until - Date.now()));
        }
        if (this.cancelled(jobId)) return { ok: false, text: "", error: "cancelled" };
        continue;
      }
      if (attempt >= config.pi.rateLimitRetries) return r;
      if (!isRateLimited(`${r.error ?? ""}\n${r.text}`)) return r;
      // A tool run that already did things must resume, not restart. No session → give up.
      if (o.tools && r.toolsRan && !r.session) return r;
      attempt++;
      resume = o.tools ? r.session ?? resume : undefined;
      nudge = RESUME_NUDGE;
      const ms = backoff();
      this.line(jobId, `⏳ rate limited — retrying in ${Math.round(ms / 1000)} s (${attempt}/${config.pi.rateLimitRetries})`);
      this.patch(jobId, { status: "queued" });
      await sleep(ms);
      if (this.cancelled(jobId)) return { ok: false, text: "", error: "cancelled" };
    }
  }

  // ── model gateway auth ─────────────────────────────────────────────────
  // pi reaches the model through the provider in pi.model. Some providers get their key from a shell
  // command (e.g. `cloudflared access token -app=…` for a gateway behind Cloudflare Access). When that
  // login lapses, a headless pi can't open a browser to renew it, so every sweep fails until someone
  // logs in. Ask once, offer the login, and stop burning sweeps meanwhile.
  private gateway: { down?: string; app?: string; lastTry?: number } = {};
  /** Called once each time the gateway comes back (login renewed, or a run succeeds while it was down). The
   *  scheduler hooks this to rerun checks that failed on auth meanwhile (Scheduler.gatewayBack). */
  onGatewayBack?: () => void;

  private gatewayBack() {
    try {
      this.onGatewayBack?.();
    } catch (e) {
      console.error("[gateway]", e instanceof Error ? e.message : String(e));
    }
  }

  /** True while the gateway login is known to be broken (sweeps hold off; one retry every 30 min). */
  gatewayBlocked(now = Date.now()) {
    if (!this.gateway.down) return false;
    if (now - (this.gateway.lastTry ?? 0) > 30 * 60_000) {
      this.gateway.lastTry = now;
      return false;
    }
    return true;
  }

  private noteGateway(r: RunResult) {
    const text = `${r.error ?? ""}\n${r.ok ? "" : r.text}`;
    if (r.ok) {
      if (this.gateway.down) {
        this.gateway = {};
        this.hub.toast("Model gateway is back. Sweeps resume.", "good");
        for (const q of this.hub.store.questions("open").filter((q) => q.key.startsWith("gateway-auth:"))) this.hub.expireQuestion(q.id, "gateway back");
        this.gatewayBack();
      }
      return;
    }
    const auth = gatewayAuthError(text);
    if (!auth) return;
    const first = !this.gateway.down;
    this.gateway = { down: this.gateway.down ?? nowIso(), app: auth.app ?? this.gateway.app, lastTry: Date.now() };
    if (first) this.hub.journal(`Model gateway login lapsed (${auth.provider}); sweeps paused until it's back`, { who: "hq" });
    this.hub.ask({
      kind: "open",
      key: `gateway-auth:${new Date().toDateString()}`,
      badge: "Login expired",
      priority: 93,
      prompt: `pi can't reach the model: your Cloudflare Access login for ${auth.app ? new URL(auth.app).host : auth.provider} lapsed`,
      context: `Sweeps, agents and the note reader fail until you log in. Headless pi can't open the browser itself. Provider \`${auth.provider}\` is the one pi uses for the model.`,
      options: [
        ...(auth.app ? [{ id: "login", label: "Log in now (opens one tab)", tone: "primary" as const, effect: { type: "gatewayLogin" as const, app: auth.app } }] : []),
        { id: "later", label: "Later", tone: "quiet" as const, effect: { type: "noop" as const } },
      ],
    });
  }

  async gatewayLogin(app: string) {
    if (!(await this.cloudflaredLogin(app))) return;
    this.gateway = {};
    this.hub.journal(`Model gateway login renewed (${new URL(app).host})`, { who: "hq" });
    this.hub.settleAccessLoginTodos(new URL(app).host, "Access login renewed");
    this.hub.toast("Logged in. Sweeps resume.", "good");
    void this.sweep("transcripts");
    this.gatewayBack();
  }

  /**
   * "Log in now" on an `access-login:` card (`whq access-login`): log in, close the app's open cards, and kickstart
   * the job (`rerun`, a launchd label, or several when two jobs posted to the day's card) if the card names one. A
   * card a job posted while this login was in flight (the tapped one was already answered) closes here too: its labels
   * run with these. A login back in under 2 s opened no browser: the session
   * was already live, so the job's own check failed for another reason (11-11: "renewed" at 13:02 and 20:48 in under
   * 0.5 s, after a 10:44 login; `cloudflared access token` needs the network). Journal that, not "renewed".
   */
  async accessLogin(app: string, rerun?: string | string[]) {
    const t0 = Date.now();
    if (!(await this.cloudflaredLogin(app))) return;
    const envF = Number(process.env.WORK_HQ_ACCESS_FAST_MS); // test hook
    const live = Date.now() - t0 < (Number.isFinite(envF) && envF >= 0 ? envF : 2_000);
    const host = new URL(app).host;
    const labels = [...new Set([...accessReruns(rerun), ...this.hub.openAccessReruns(host)])].filter(rerunLabel);
    this.hub.closeAccessLoginCards(host, "logged in");
    this.hub.journal(live ? `Cloudflare Access login for ${host} was already live (login returned in under 2 s, no browser): the job's own check failed, see its log` : `Cloudflare Access login renewed (${host})`, { who: "hq" });
    this.hub.settleAccessLoginTodos(host, "Access login renewed");
    const ok: string[] = [];
    const bad: string[] = [];
    for (const label of labels) ((await this.kickstart(label)) ? ok : bad).push(label);
    const next = [
      ...(ok.length ? [`Reran ${ok.join(", ")}.`] : []),
      ...(bad.length ? [`Couldn't rerun ${bad.join(", ")}; the next run gets through.`] : []),
    ].join(" ") || "Its job gets through on the next run.";
    this.hub.toast(`${live ? `${host} was already logged in.` : `Logged in to ${host}.`} ${next}`, bad.length ? "warn" : "good");
  }

  /** `launchctl kickstart gui/<uid>/<label>`: start a local launchd job now. No `-k`: a run in progress is left alone. */
  private async kickstart(label: string) {
    const bin = process.env.WORK_HQ_LAUNCHCTL_BIN || "/bin/launchctl";
    const target = `gui/${process.getuid?.() ?? 0}/${label}`;
    const why = await new Promise<string | undefined>((done) => {
      let p: ReturnType<typeof spawn>;
      try {
        p = spawn(bin, ["kickstart", target], { stdio: "ignore" });
      } catch (e) {
        return done(e instanceof Error ? e.message : String(e));
      }
      const t = setTimeout(() => {
        done("timed out");
        p.kill();
        setTimeout(() => { if (p.exitCode === null && p.signalCode === null) p.kill("SIGKILL"); }, 5_000).unref();
      }, 15_000);
      p.on("exit", (code, signal) => { clearTimeout(t); done(code === 0 ? undefined : code != null ? `exit ${code}` : `killed by ${signal ?? "a signal"}`); });
      p.on("error", (e) => { clearTimeout(t); done(e.message); });
    });
    this.hub.journal(why === undefined ? `Reran ${label} after the Access login` : `Couldn't rerun ${label} after the Access login (${why})`, { who: "hq" });
    return why === undefined;
  }

  /**
   * `cloudflared access login <app>`: one browser tab, 5 min to finish. False if it didn't, with a toast and a journal
   * line saying why (exit code, signal, timeout, or spawn error). 11-06 12:15: a failed "Log in now" left no record
   * and the card came back at 14:00 with nothing to say what happened.
   */
  private async cloudflaredLogin(app: string) {
    if (!ACCESS_APP.test(app)) return false;
    const bin = process.env.WORK_HQ_CLOUDFLARED_BIN || (existsSync("/opt/homebrew/bin/cloudflared") ? "/opt/homebrew/bin/cloudflared" : "cloudflared");
    // Test hook. Only a positive value under setTimeout's cap counts; anything else is the 5 min default.
    const envT = Number(process.env.WORK_HQ_CLOUDFLARED_TIMEOUT_MS);
    const timeoutMs = Number.isFinite(envT) && envT > 0 && envT < 2 ** 31 ? envT : 5 * 60_000;
    this.hub.toast("Opening the Access login in your browser…", "info");
    // undefined = it worked; otherwise why it didn't.
    const failed = await new Promise<string | undefined>((done) => {
      let settled = false;
      const finish = (why: string | undefined) => { if (!settled) { settled = true; clearTimeout(t); done(why); } };
      let p: ReturnType<typeof spawn>;
      let t: ReturnType<typeof setTimeout> | undefined;
      try {
        p = spawn(bin, ["access", "login", app], { stdio: "ignore" });
      } catch (e) {
        return finish(`couldn't start ${bin}: ${e instanceof Error ? e.message : String(e)}`);
      }
      t = setTimeout(() => {
        finish(`timed out after ${Math.round(timeoutMs / 1000)}s`);
        p.kill();
        setTimeout(() => { if (p.exitCode === null && p.signalCode === null) p.kill("SIGKILL"); }, 5_000).unref();
      }, timeoutMs);
      p.on("exit", (code, signal) => finish(code === 0 ? undefined : code != null ? `exit ${code}` : `killed by ${signal ?? "a signal"}`));
      p.on("error", (e) => finish(`couldn't start ${bin}: ${e.message}`));
    });
    if (failed === undefined) return true;
    const host = new URL(app).host;
    this.hub.journal(`Cloudflare Access login for ${host} didn't finish (${failed})`, { who: "hq" });
    this.hub.toast("Login didn't finish. Run `cloudflared access login " + app + "` yourself.", "warn");
    return false;
  }

  /** The cmux workspace running this job, if listed. Only real cmux (or an injected finder) is asked: tests never reach the CLI. */
  private findWorkspace(jobId: string) {
    if (this.cmuxDeps.findWorkspace) return this.cmuxDeps.findWorkspace(jobId) || undefined;
    return this.cmuxDeps === realCmux ? findJobWorkspace(jobId) : undefined;
  }

  private cancelled(jobId: string) {
    return this.hub.store.job(jobId)?.error === "cancelled";
  }

  private async runHeadlessOnce(
    jobId: string,
    prompt: string,
    o: { tools: boolean; thinking: string; perms: boolean; timeoutMin: number },
    resume?: string,
    nudge = RESUME_NUDGE,
  ): Promise<RunResult> {
    // Belt and braces: demo mode never gives pi tools (sweeps and actions are scripted above).
    if (config.demo && o.tools) return { ok: false, text: "", error: "demo mode: no tool runs" };
    const promptPath = resolve(cmux.jobDir(jobId), "prompt.md");
    writeFileSync(promptPath, prompt); // the print runner reads it; the rpc runner keeps it for debugging
    const env = await this.headlessEnv(jobId, o.perms);
    this.patch(jobId, { status: "running", startedAt: nowIso() });
    let r: RunResult;
    try {
      r = config.pi.runner === "print" ? await this.runPrint(jobId, promptPath, o, env, resume, nudge) : await this.runRpc(jobId, prompt, o, env, resume, nudge);
    } catch (e) {
      r = { ok: false, text: "", error: (e as Error).message };
    }
    this.running.delete(jobId);
    if (r.session) this.patch(jobId, { session: r.session });
    if (!r.ok && isAuthFailure(`${r.error ?? ""}\n${r.text}`)) this.token.invalidate();
    return r;
  }

  // ── env shared by every headless run ─────────────────────────────────────
  readonly token = new GatewayToken(config.pi.gatewayToken);

  private async headlessEnv(jobId: string | undefined, perms: boolean) {
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      ...cmux.tlsEnv(),
      PATH: `${process.env.HOME}/.local/bin:${process.env.HOME}/.bun/bin:/opt/homebrew/bin:${process.env.PATH ?? "/usr/bin:/bin"}`,
      WORK_HQ_URL: `http://127.0.0.1:${config.port}`,
      // Not a terminal: cmux hooks mustn't treat this pi as the surface the server happened to start in.
      CMUX_PI_HOOKS_DISABLED: "1",
      ...(await this.token.env()),
    };
    for (const k of ["CMUX_SURFACE_ID", "CMUX_WORKSPACE_ID", "CMUX_PANEL_ID", "CMUX_PANE_ID", "CMUX_TAB_ID"]) delete env[k];
    if (jobId) env.WORK_HQ_JOB = jobId;
    if (perms) Object.assign(env, config.pi.headlessEnv);
    return env;
  }

  // ── rpc runner: prompt over stdin, warm workers for triage ────────────────
  private pool?: PiPool;
  private poolEnv: Record<string, string> = {};

  private triagePool() {
    this.pool ??= new PiPool({
      size: config.pi.triageWorkers,
      make: () => new PiRpc({ bin: config.pi.bin, args: [...modelArgs(), "--thinking", config.pi.triageThinking, ...TRIAGE_FLAGS], cwd: config.workspace.dir, env: this.poolEnv }),
      // A pi/extension update or a new gateway token retires the warm workers.
      stamp: () => `${piStamp(config.pi.bin)}:${config.pi.gatewayToken ? (this.poolEnv[config.pi.gatewayToken.env] ?? "").slice(-16) : ""}`,
    });
    return this.pool;
  }

  /** Start the warm triage workers so the first question of the day doesn't wait on pi starting. */
  async warm() {
    if (config.pi.runner !== "rpc" || config.pi.triageWorkers <= 0 || config.demo) return;
    this.poolEnv = await this.headlessEnv(undefined, false);
    this.triagePool().warm();
  }

  async stop() {
    await this.pool?.stop();
  }

  private async runRpc(
    jobId: string,
    prompt: string,
    o: { tools: boolean; thinking: string; perms: boolean; timeoutMin: number },
    env: Record<string, string>,
    resume?: string,
    nudge = RESUME_NUDGE,
  ): Promise<RunResult> {
    const onEvent = (ev: any) => {
      if (ev.type === "tool_execution_start") this.line(jobId, `▸ ${describeTool(ev.toolName, ev.args)}`);
      else if (ev.type === "extension_ui_request" && DIALOG_METHODS.has(ev.method)) {
        this.line(jobId, `⊘ declined a prompt nobody can answer: ${String(ev.title ?? ev.message ?? ev.method).slice(0, 80)}`);
      }
    };
    const timeoutMs = o.timeoutMin * 60_000;
    let out: RunOutcome;
    if (!o.tools && o.thinking === config.pi.triageThinking) {
      // Shared workers carry no job id and no perms env: tool-less triage needs neither.
      this.poolEnv = (({ WORK_HQ_JOB, ...rest }) => rest)(env);
      out = await this.triagePool().run(prompt, { timeoutMs, onEvent, onStart: (cancel) => this.running.set(jobId, { seenWork: true, cancel }) });
    } else {
      const job = this.hub.store.job(jobId)!;
      const args = [...modelArgs(), "--thinking", o.thinking];
      if (o.tools) args.push("-a", "-n", `work-hq: ${job.title}`.slice(0, 120), "-xt", config.pi.headlessDenyTools);
      else args.push(...TRIAGE_FLAGS);
      if (resume) args.push("--session", resume);
      // Every record pi sends or gets, type and time only: says how far a stalled run got.
      const logPath = resolve(cmux.jobDir(jobId), "rpc.jsonl");
      const rpc = new PiRpc({ bin: config.pi.bin, args, cwd: config.workspace.dir, env, logPath });
      this.running.set(jobId, { seenWork: true, cancel: () => void rpc.stop() });
      try {
        rpc.start();
        const idleMs = o.tools && config.pi.stallMin > 0 ? config.pi.stallMin * 60_000 : undefined;
        out = await rpc.run(resume ? nudge : prompt, { timeoutMs, idleMs, onEvent });
      } finally {
        await rpc.stop();
      }
    }
    const session = out.session ?? resume;
    const toolsRan = out.toolsRan || Boolean(resume);
    const slept = out.sleptMs;
    if (slept) this.line(jobId, `☾ machine slept ${Math.round(slept / 60_000)} min mid-run, not counted against the deadline`);
    if (out.ok) return { ok: true, text: out.text, session, toolsRan, slept };
    const lastStderr = out.stderr.trim().split("\n").pop() ?? "";
    if ((out.timedOut || out.stalled) && lastStderr) this.line(jobId, `stderr: ${lastStderr}`);
    return { ok: false, text: out.text, session, toolsRan, slept, sleepCaused: sleepCaused(out), error: rpcError(out, o.timeoutMin, config.pi.stallMin) };
  }

  // ── print runner (`pi -p`): the old path, kept behind pi.runner = "print" ──
  private runPrint(
    jobId: string,
    promptPath: string,
    o: { tools: boolean; thinking: string; perms: boolean; timeoutMin: number },
    env: Record<string, string>,
    resume?: string,
    nudge = RESUME_NUDGE,
  ): Promise<RunResult> {
    const job = this.hub.store.job(jobId)!;
    const args = ["-p", "--mode", "json", ...modelArgs(), "--thinking", o.thinking];
    if (o.tools) args.push("-a", "-n", `work-hq: ${job.title}`, "-xt", config.pi.headlessDenyTools);
    else args.push(...TRIAGE_FLAGS);
    if (resume) args.push("--session", resume);
    // Without tools pi can't read the file itself, so attach it with @file. Never put the prompt in argv.
    if (o.tools) args.push(resume ? nudge : `Read ${promptPath} and follow the instructions in it exactly.`);
    else args.push(`@${promptPath}`, "Follow the instructions in the attached file exactly.");
    assertShortArgs(args);

    return new Promise((done) => {
      const proc = spawn(config.pi.bin, args, { cwd: config.workspace.dir, env, stdio: ["ignore", "pipe", "pipe"] });
      this.running.set(jobId, { seenWork: true, proc });
      let buf = "";
      let lastText = "";
      let lastError: string | undefined;
      let toolsRan = Boolean(resume);
      let stderr = "";
      let session: string | undefined = resume;
      // Our own kill: say so. Otherwise the error is "pi exited 143" plus whatever stderr said last.
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        proc.kill("SIGTERM");
      }, o.timeoutMin * 60_000);
      proc.stdout.on("data", (chunk: Buffer) => {
        buf += chunk.toString();
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          let ev: any;
          try {
            ev = JSON.parse(line);
          } catch {
            continue;
          }
          if (ev.type === "session") session = ev.id;
          else if (ev.type === "tool_execution_start") {
            toolsRan = true;
            this.line(jobId, `▸ ${describeTool(ev.toolName, ev.args)}`);
          } else if (ev.type === "message_end" && ev.message?.role === "assistant") {
            const text = (ev.message.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("");
            if (text) lastText = text;
            lastError = ev.message.stopReason === "error" ? ev.message.errorMessage : undefined;
          }
        }
      });
      proc.stderr.on("data", (c: Buffer) => (stderr = (stderr + c.toString()).slice(-2000)));
      proc.on("close", (code, signal) => {
        clearTimeout(timer);
        const base = { text: lastText, session, toolsRan };
        if (code === 0 && !lastError) return done({ ok: true, ...base });
        const lastStderr = stderr.trim().split("\n").pop() ?? "";
        if (timedOut && lastStderr) this.line(jobId, `stderr: ${lastStderr}`); // keep it in the tail, not the label
        done({ ok: false, ...base, error: runError({ code, signal, timedOut, timeoutMin: o.timeoutMin, lastError, stderr }) });
      });
      proc.on("error", (e) => {
        clearTimeout(timer);
        done({ ok: false, text: "", error: String(e) });
      });
    });
  }

  cancel(jobId: string) {
    const r = this.running.get(jobId);
    r?.proc?.kill("SIGTERM");
    r?.cancel?.();
    const job = this.hub.store.job(jobId);
    // An adopted session whose workspace wasn't found yet: one more look, so Stop still reaches it.
    const workspace = job?.workspace ?? (job?.surface === "cmux" && ["running", "blocked"].includes(job.status) ? this.findWorkspace(jobId) : undefined);
    if (workspace) (this.cmuxDeps.closeWorkspace ?? cmux.closeWorkspace)(workspace);
    this.running.delete(jobId);
    if (job && !["done", "failed"].includes(job.status)) this.patch(jobId, { status: "failed", error: "cancelled", finishedAt: nowIso() });
    this.foldedLost(jobId);
  }

  focus(jobId: string) {
    const job = this.hub.store.job(jobId);
    return job?.workspace ? cmux.focusWorkspace(job.workspace) : false;
  }
}

/**
 * When a blocked beacon's wait began, for Job.blockedAt (the prompter's "Agent waiting on you" card counts work hours
 * from it): the beacon's own time, so a block written while the server was down counts from when it happened.
 * Otherwise it's now: when the time is missing, in the future, or before this run started (a leftover beacon).
 */
function beaconBlockedAt(b: { at?: string }, job: Job): string {
  const at = beaconTime(b, job);
  return at === undefined ? nowIso() : new Date(at).toISOString();
}

/** The beacon's time, if it's a usable one: parseable, not in the future, not before this run started. */
function beaconTime(b: { at?: string }, job: Job): number | undefined {
  const at = Date.parse(b.at ?? "");
  const floor = [job.startedAt, job.createdAt].map((t) => Date.parse(t ?? "")).find(Number.isFinite);
  if (!Number.isFinite(at) || at > Date.now()) return undefined;
  // No usable start to check against: a leftover beacon can't be told apart, so don't trust its time.
  if (floor === undefined || at < floor) return undefined;
  return at;
}

/** A blocked beacon whose usable time is later than the job's blockedAt: pi opened another prompt since. */
function newerBlock(b: { at?: string }, job: Job): boolean {
  const at = beaconTime(b, job);
  return at !== undefined && Boolean(job.blockedAt) && at > Date.parse(job.blockedAt!);
}

const ACTION_LABEL: Record<ActionKind, string> = {
  ticket: "Ticket",
  reply: "Reply",
  email: "Email",
  prep: "Prep",
  work: "Work",
  verify: "Verify",
  draft: "Draft",
  publish: "Publish",
};

const isActionKind = (name: string): name is ActionKind => Object.hasOwn(ACTION_LABEL, name);

/** Why a pi run failed, in words that point at the real cause. A timeout is ours, not pi's last stderr line. */
export function runError(r: { code: number | null; signal?: string | null; timedOut: boolean; timeoutMin: number; lastError?: string; stderr: string }): string {
  if (r.timedOut) return `timed out after ${r.timeoutMin} min`;
  if (r.code === null && r.signal === "SIGKILL") return "pi killed by SIGKILL (not us; endpoint security? check `log stream` for sentineld)";
  if (r.code === null && r.signal) return `pi killed by ${r.signal}`;
  return r.lastError ?? `pi exited ${r.code}: ${r.stderr.trim().split("\n").pop() ?? ""}`;
}

/**
 * No finished report yet: never reported, or only "progress" ones. A job from before `reportedFinal` existed that
 * reported counts as finished, as `reported` alone did then.
 */
function awaitsFinalReport(job: Job) {
  return !job.reported || job.reportedFinal === false;
}

/**
 * A failed run the laptop's sleep likely caused: it slept at some point, and failed on a network blip (isTransient: a
 * request in flight died on wake) or a stall (a dead connection that never answered; the idle clock is credited the
 * sleep, so this is awake silence). `sleptMs` covers the whole run, so a blip long after waking counts too; refunds are
 * capped (BACKFILL_SLEEPS). Not a timeout: pi-rpc credits sleep to the deadline, so a timeout after a sleep means the
 * run used up its awake time. Not any other error: that's a failed read.
 */
export function sleepCaused(out: Pick<RunOutcome, "sleptMs" | "stalled" | "timedOut" | "lastError">): boolean {
  return Boolean(out.sleptMs && !out.timedOut && (out.stalled || isTransient(out.lastError)));
}

/** Why an rpc run failed. Our own deadlines first, then a dead process, then the model's error. */
export function rpcError(r: RunOutcome, timeoutMin: number, stallMin: number): string {
  // Awake time alone ran out, but a sleep in between likely broke pi's in-flight request. Say so: it's not a hang.
  const slept = r.sleptMs && (r.timedOut || r.stalled) ? `machine slept mid-run (${Math.round(r.sleptMs / 60_000)} min), then ` : "";
  if (r.timedOut) return `${slept}timed out after ${timeoutMin} min`;
  if (r.stalled) return `${slept}stalled: no activity for ${stallMin} min (${r.lastEvent ? `last event: ${r.lastEvent.type} at ${new Date(r.lastEvent.at).toISOString().slice(11, 19)}Z` : "no events from pi"})`;
  if (r.exit) return runError({ code: r.exit.code, signal: r.exit.signal, timedOut: false, timeoutMin, lastError: r.lastError, stderr: r.stderr });
  if (r.lastError) return r.lastError;
  return r.aborted ? "aborted" : "pi run failed";
}

/** The gateway rejected the token (or couldn't get one): drop the cached token. */
export function isAuthFailure(text: string) {
  return Boolean(gatewayAuthError(text)) || /\b401\b|unauthori[sz]ed|invalid (api )?key|token (is )?expired/i.test(text);
}

/** "API key auth failed for provider X: … access token -app='https://…'" → which provider, which Access app. */
export function gatewayAuthError(text: string): { provider: string; app?: string } | undefined {
  const m = /API key auth failed for provider "?([\w.-]+)"?|Failed to resolve API key for provider "([\w.-]+)"/.exec(text);
  if (!m) return undefined;
  const app = /-app='?(https:\/\/[a-z0-9.-]+)\/?'?/i.exec(text)?.[1];
  return { provider: (m[1] ?? m[2])!, app };
}

/**
 * Meetings a transcript sweep read: what it says it read, plus the meeting named on each item it made ("Delta Weekly
 * 15:00", placed today). `backfill`: the sweep read earlier days, so a bare time can't be placed; its own list only.
 */
export function scannedFrom(report: AgentReport, created: Item[], backfill = false): Array<{ title: string; start?: string }> {
  const out: Array<{ title: string; start?: string }> = [...(report.meetings ?? [])];
  if (backfill) return out;
  for (const i of created) {
    const m = /^(.*\S)\s+(\d{1,2}):(\d{2})$/.exec(i.source.label ?? "");
    if (!m) continue;
    const d = new Date();
    d.setHours(Number(m[2]), Number(m[3]), 0, 0);
    if (d.getTime() > Date.now()) continue; // a later time today = some other day's meeting; can't place it
    out.push({ title: m[1]!, start: d.toISOString() });
  }
  return out;
}

/** The later of two ISO times; an unparseable or missing one loses, both → undefined. */
export function laterIso(a?: string, b?: string) {
  return pickIso(a, b, (x, y) => y > x);
}

function pickIso(a: string | undefined, b: string | undefined, takeB: (ta: number, tb: number) => boolean) {
  const ta = Date.parse(a ?? ""), tb = Date.parse(b ?? "");
  if (!Number.isFinite(ta)) return Number.isFinite(tb) ? b : undefined;
  return Number.isFinite(tb) && takeB(ta, tb) ? b : a;
}

function ensureSiteLink() {
  if (!SITE_POSTS || !config.workspace.obsidianVault) return;
  try {
    lstatSync(SITE_LINK);
  } catch {
    try {
      mkdirSync(WIKI_DRAFTS, { recursive: true });
      symlinkSync(SITE_POSTS, SITE_LINK);
    } catch {}
  }
}

/** Blog drafts already on disk: scratch + wiki drafts + unpublished site posts. */
function listDrafts(): string[] {
  const out: string[] = [];
  const scratch = config.workspace.scratchDir;
  for (const dir of [scratch, WIKI_DRAFTS]) {
    try {
      for (const f of readdirSync(dir)) if (f.endsWith(".md") && (dir === WIKI_DRAFTS || /blog/i.test(f))) out.push(`${dir}/${f}`);
    } catch {}
  }
  if (SITE_POSTS) try {
    for (const f of readdirSync(SITE_POSTS)) {
      if (!f.endsWith(".md")) continue;
      const head = readFileSync(`${SITE_POSTS}/${f}`, "utf8").slice(0, 600);
      if (/^draft:\s*true/m.test(head)) out.push(`${SITE_POSTS}/${f}`);
    }
  } catch {}
  return out;
}

function describeTool(name: string, args: any): string {
  if (name === "bash") return `$ ${String(args?.command ?? "").split("\n")[0]!.slice(0, 90)}`;
  if (name === "read") return `read ${String(args?.path ?? "").replace(process.env.HOME ?? "", "~")}`;
  // pi built-in MCP: `codemode` scripts call tools.mcp__<server>__<tool>(...); direct tools are mcp__<server>__<tool>.
  if (name === "codemode") {
    const code = String(args?.code ?? "");
    const calls = [...new Set([...code.matchAll(/tools\.mcp__[a-z0-9_]+?__([a-z0-9_]+)/gi)].map((m) => m[1]!))];
    return `codemode ${calls.join(", ")}`.trim().slice(0, 100);
  }
  if (name === "mcp" || name.startsWith("mcp")) {
    const code: string = args?.args?.code ?? args?.code ?? "";
    const calls = [...code.matchAll(/codemode\.([a-z_]+)/g)].map((m) => m[1]!.replace(/^[a-z]+(?:_[a-z]+)*?_(?:mcp_server|mcp)_/, ""));
    const tool = String(args?.tool ?? (name.startsWith("mcp__") ? name : "")).replace(/^.*__/, "");
    return `mcp ${tool} ${calls.length ? calls.join(", ") : ""}`.slice(0, 100);
  }
  return name;
}
