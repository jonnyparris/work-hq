# Work HQ — architecture

## Shape

```
                       ┌──────────────── Chrome (localhost:7717) ────────────────┐
                       │  Focus question · Board · Timeline · Agents · Journal   │
                       │  Command bar (⌘K) · Dictation                            │
                       └───────────────▲─────────────────────┬───────────────────┘
                                WebSocket (push)        HTTP (answers, say, dispatch)
                       ┌───────────────┴─────────────────────▼───────────────────┐
                       │                  Bun server (one process)                │
                       │  Hub ── state transitions, journal, pub/sub              │
                       │  Prompter ── deterministic "what to ask now" rules       │
                       │  Scheduler ── ticks, sweeps, memory import/flush         │
                       │  Agents ── the only place pi is spawned                  │
                       │  SQLite (~/.local/state/work-hq/work-hq.db)              │
                       └───┬──────────────┬──────────────────┬───────────────────┘
            memory MCP     │   pi --mode rpc (headless, events)│  pi in cmux (beacon)
          (HTTP, token)    │   sweeps + triage                │  dispatched actions
                           ▼              ▼                   ▼
                    markdown memory   your MCPs / CLIs        same tools, human-visible
                                   (via pi's own auth)       ── bin/whq report ──▶ server
```

### Why this split

- **The rules decide when to interrupt; the model decides what things mean.** Prompter is
  plain code — predictable, testable, cheap to run every 30s. The model does extraction
  (transcripts, 🍍), interpretation (what you said), and work (dispatched actions).
- **pi owns all credentials that need OAuth.** Your calendar, chat, tracker and code-review
  MCPs live inside pi; rather than scrape their tokens, Work HQ asks pi sessions to do the
  work and report back over HTTP (`bin/whq`). The memory MCP has a static token, so memory
  I/O is direct.
- **Agents don't file ideas unasked.** The report contract (a short form in action and boss-check prompts, the full one in `whq report --help`) allows a new idea item, or a follow-up for unasked work, only when you asked,
  the agent found a defect it didn't fix, or (ideas only) the dispatch note asks for ideas (`asksForIdeas`); anything else is one
  "Could also:" line in the summary. As a backstop, unless the note asks for ideas, an action job files at most 2 new ideas
  (`src/shared/ideas.ts`); hub folds the rest into its summary. `bin/work-hq usage` shows ideas filed per day.
- **The model login is pi's too.** pi reaches the model through whatever provider `pi.model` names
  (a gateway behind Cloudflare Access, say). When that login lapses, headless pi can't open a browser,
  so every sweep would fail. Work HQ spots the "API key auth failed for provider …" error, asks once
  ("Log in now" runs `cloudflared access login <app>`, one tab), and pauses sweeps. It retries once
  every 30 min until a run works again. When it's back (login renewed, or a run works), checks whose latest run
  failed with class "auth" (`lastErrorClass`: `syncState.errorClass`, else the `failures` entry for that message, else the stored 200-char tail)
  run at once, skipping only the retry wait; `after` and "ok today" still count (`Checks.rerunAuthFailed`, via
  `Agents.onGatewayBack` → `Scheduler.gatewayBack`; nothing runs with sweeps or checks off, outside work hours, or
  with a restart pending).
  A local job that needs another Access app (launchd scripts; first user: browser-run-growth) calls
  `whq access-login <app>` instead of a free-text `whq say`: one "Log in now" card per app per day
  (`access-login:<host>:<day>`, `Hub.accessLoginCard`), no triage job; `whq access-ok <app>` closes it.
  Outside demo mode a lapse for an example/test host (example.com, `.test`, …) is refused and its access-ok settles no todo (11-18: a live
  check posted one to the real board); every action prompt says to test against the demo sandbox (`SANDBOX_RULE`).
  A JIRA host's (`jira.hosts`) first card of the day waits `ACCESS_QUIET_MIN` (150 min, `notBefore`): its
  callers retry hourly and the token often comes back, so an `access-ok` inside the window closes it unseen
  (11-12..11-17: 3 of 5 closed "session back" with no tap). After a login that day a lapse
  asks at once; after a self-close ("session back") it waits again.
  A "Log in now" that doesn't finish leaves a journal line with why (exit code, signal, timeout, spawn
  error). A login that works (or `whq access-ok`) also marks done the open todo that asks only for that
  login (`Hub.settleAccessLoginTodos`, `accessLoginTodo`: an open task whose title has a re-login phrase and
  names the host or its first label; titles naming two things, "X and Y", "X/Y", "X, then Y", stay open).
  `--rerun <launchd-label>` puts the job's label on the card: a login that works then runs `launchctl kickstart`
  on it (journalled), so the job doesn't wait for its next slot. A label that reaches the day's open card joins its
  login, up to 8 a card (the rest journalled), so each job that passed `--rerun` reruns (11-16: weekly.sh posted
  first without one and daily.sh's label was dropped); a card posted while that login is in flight closes with it
  and its labels run too. After "Later" no card is open that day: a later job waits for its next slot. Work HQ's own label is refused: its restarts
  go through `POST /api/restart`. A login back in under 2 s opened no browser:
  the session was already live, and the journal says so instead of "renewed" (11-11: two such "renewals" hid a
  job check that failed with a valid token).
- **Headless pi runs over RPC, never with the prompt in argv** (`src/server/pi-rpc.ts`). Endpoint
  security (SentinelOne) SIGKILLs any exec whose argv holds a string over ~1 KB, so prompts go over
  stdin (`pi --mode rpc`) and `assertShortArgs` rejects anything over 512 bytes. Each tool run gets its
  own process (its own env, kill to cancel). Tool-less triage uses a warm worker (`pi.triageWorkers`,
  default 1) that arms a fresh session after every run and retires itself after 50 runs, 30 min idle,
  2 h, a crash, a timeout, or a pi/extension update. A request that finds no idle worker waits for the
  one re-arming, or gets a one-off. Deadlines abort first (the run settles, the session is kept) and
  SIGKILL 15 s later. A tool run with no event for `pi.stallMin` (default 10) is aborted as stalled; a
  headless-fallback work job also stops at a 120 min ceiling (busy, not hung). The ceiling is per
  attempt (a rate-limit retry starts a fresh one). The stall watchdog is rpc-only (`pi.runner: "rpc"`,
  the default); print runs have only the ceiling.
  The rpc deadline and idle clocks count awake time only (print's ceiling is wall clock): a watchdog tick over 30 s late means the laptop slept, and the gap
  moves the deadline and the idle limit out instead of aborting (`sleptMs`, a `☾` line in the job log).
  A sweep that still fails after a sleep says `machine slept mid-run (N min), then …` and is due again on
  the next awake tick. No sweeps start for 3 min after a wake: Power Nap DarkWakes (2–10 s) fire the
  overdue cadence tick and froze the sweep they started (10-19: all four non-restart sweep failures).
  RPC request timeouts (the 60 s prompt ack) follow the same rule: a timer that fires over 30 s late
  waits again instead of failing the run.
  Dialogs (permission asks) are declined, as print mode does. `pi.runner: "print"` brings back the
  old `pi -p @file` path.
- **One gateway token for all pi runs** (`pi.gatewayToken`, `src/server/gateway-token.ts`).
  The server runs the token command once, passes the token in the env var the provider's key command
  prefers, refreshes it 5 min before the JWT's `exp`, and drops it on an auth error. cmux sessions
  get it too (in `launch.sh`, mode 0600), but only with 24 h left: the key command never re-mints
  while the env var is set, and a session can stay open for hours. A cmux turn that ends on an auth
  error raises the same "Login expired" card as a headless one; a clean turn retires it.
  Without the env var, pi-plugin (0.18+, native pi) mints once, keeps the token in-process,
  re-mints 15 min before `exp` and logs in again by itself when the session lapsed. Access JWTs
  last 30 days, so the 24 h cut-off costs one `cloudflared` spawn per session start on the last day.
  A token file the plugin re-reads (proposed 10-21) was dropped: it needs a plugin MR, puts the
  token on disk, and like the env var it is an override the plugin's own re-login can't change, so
  a lapse would wait on the server rewriting the file instead of being fixed in the session.
- **Company-specific instructions are data, not code.** Which tools to call, how tickets are
  filed, what voice replies use: all in `prompts/*.md`, overridable per user (`promptsDir`).
  Output shapes the server parses stay in `src/server/prompts.ts`.
- **Anything that writes to the world is visible.** Dispatched actions run as interactive pi
  in cmux, grouped under "Work HQ", with a small pi extension (`pi/status-beacon.ts`) telling the
  server when a turn settles, blocks on input, or exits. Sweeps are read-only and headless,
  but stream tool calls into the Agents panel. `WORK_HQ_SWEEP_SURFACE=cmux` if you want those
  in cmux too. Every 10 minutes the scheduler closes job workspaces whose session has been idle
  (beacon `idle`/`exited`) longer than `cmux.pruneIdleHours` (default 3), or `cmux.pruneDoneMinutes`
  (default 20) when the job finished cleanly and nothing is open on its item. It never touches a
  workspace that is selected, pinned, still working, or waiting on you.
- **Restarts wait for headless runs.** `whq land` and `scripts/worktree.sh land` on the server's own checkout ask the
  server (`POST /api/restart`) instead of kickstarting it. The server runs its repo rule's `restart` once no
  headless job (sweep, triage, work fallback, or the headless landing job itself, so it can report) is live, starts
  no new sweeps meanwhile, folds several landings into one restart, and gives up waiting after 25 min (from each
  landing job's own ask, for the rest from the first ask; `src/server/restart.ts`), so a headless work job that runs longer dies on a landing (cmux
  work jobs don't). Boot sweeps only what's due by
  its last good run, so a restart doesn't start a fresh calendar sweep for the next one to kill.
  A headless action job a restart kills gets one fresh re-run at boot, one job at a time after the cmux ping: same
  action, note and decision, plus a "took over from `<job id>`" note pointing at its transcript and worktree
  (`Job.takeoverOf`), and any notes folded into it before it started. Pending ids sit in kv `takeoverPending` until sent, so a restart
  mid-way still sends them. No takeover when the job is itself a takeover (so never a third run), or its agent had
  sent a final report. Other than that, a verify job is taken over while its item is open (not done or dropped); other
  actions need the item still on `doing`. Those get the usual stopped handling: an "Agent stopped" card while the item is still on `doing`.
  A cmux job the restart caught before launch goes back on the gate with its saved prompt. If cmux
  doesn't answer the first ping (busy under load), boot keeps pinging every 3 s for up to 60 s, without
  blocking the server, before failing those jobs. No cmux binary configured: they fail at once. Server
  `console.log/info/warn/error/debug` lines in `~/Library/Logs/work-hq.log` start (after any blank spacer lines) with an ISO timestamp
  (crash output from bun itself doesn't).
- **Provider rate limits are waited out, not fatal.** Every pi launch with tools (cmux actions,
  sweeps) goes through one launch gate (`src/server/launch-gate.ts`) that spaces starts at least
  `pi.launchSpacingSec` apart (default 20). Tool-less triage skips the gate. If a run still dies
  on a rate limit, 429, 503 or "overloaded" (e.g. the per-org "Grammar compilation rate limit",
  20/min), Work HQ waits 60–90 s (`pi.rateLimitBackoffSec`) and retries up to `pi.rateLimitRetries`
  (default 2) times. A cmux session is nudged in place ("carry on"); a headless tool run resumes
  its own session so finished tool calls aren't repeated. pi's own retries (2/4/8 s) sit inside
  this and don't outlast a per-minute limit on their own.
- **Network blips get one retry.** A cmux turn that ends on "Request timed out.", "Connection error.",
  a failed DNS lookup (`getaddrinfo ENOTFOUND` or `getaddrinfo EAI_AGAIN`) or a cut stream (`isTransient` in
  `src/server/launch-gate.ts`) leaves pi idle for good. Unless the
  agent already reported, Work HQ nudges the session once after 60 s (`TRANSIENT_RETRY_MS`, through the
  launch gate so a burst of blips doesn't come back at once). If the retried turn blips too, the job
  fails at once with "(again after one retry)" and a notification, instead of sitting out the 3-min
  error grace. A turn you type before the nudge goes out drops it and gets its own retry. A restart
  between the nudge and its turn waits up to 120 s for that turn rather than failing it as a second
  blip. Nudges sent are kept on the job (`job.nudges`) and `bin/work-hq usage` counts them under
  "Agent runs". 10-19 and 10-22: the owner typed "retry" into 13 stalled sessions by hand.
  A headless action run (cmux off, or its launch fell back) gets the same one retry: after 60 s
  (`TRANSIENT_RETRY_MS`), through the launch gate, it resumes its own session with the network
  "carry on" nudge if a tool ran, reruns fresh if none did, and gives up if tools ran with no session
  to resume. A finished report (`whq report` with status done/failed, or one as the run's last message)
  before the blip or during the wait wins: the job ends done, as in cmux. A progress report doesn't
  count (`job.reportedFinal`). A second blip fails it with "(again after one retry)". The rerun is counted in
  `job.nudges.transient` as it starts (a cancel or report during the wait isn't), so `usage` counts it with the cmux
  nudges; the job log says "retrying once". 11-13: a headless job 12 tool calls in died on its first ENOTFOUND while its cmux
  sibling was retried.
  Tool-less triage gets one retry too: a blip whose attempt ran under 60 s, machine sleep excluded and
  rate-limit backoff included (`TRIAGE_BLIP_MAX_FIRST_MS`), reruns once after 10 s (`TRIAGE_BLIP_RETRY_MS`); a second failure
  puts the words on a Retry / Drop card. That card is keyed on mode + words (+ the script, for `whq say --from`; `triageFailedKey`), not the job: the same
  words failing again while it's open refresh it (latest error, "Failed N times") instead of stacking a second one
  (11-27..12-08: eight identical Dodo model-watch cards). No card on the first blip, just a journal and job-log line;
  the rerun is counted in `job.nudges.transient` as it starts, like the action one. 12-08: the digest counted only cmux
  nudges and missed the dark-wake triage and headless blips behind that week's failed runs.
- **At most 8 action agents work at once.** The launch gate spaces starts but doesn't cap them: on
  10-21 a burst had 20-25 pi sessions working together, load hit 255 on 12 cores and test suites
  everywhere timed out. `RunCap` (`src/server/launch-gate.ts`) holds launches past
  `pi.maxRunningJobs` (default 8, 0 = off) as "queued" in the Agents panel, oldest first, until a
  running one finishes, fails, is stopped or blocks on you. Blocked and finished-but-open sessions
  don't count; sweeps and triage aren't capped. A blocked session you resume counts again at once,
  so the count can go over the cap until a session finishes; a job stuck on "running" holds its slot until you Stop it.
- **The cap can be a budget for the whole machine.** `pi.maxAgents` (default 0 = off) counts every agent
  working, not just ours: Work HQ gets `maxAgents` minus the agent sessions mid-turn in cmux that it didn't
  launch (your own pi sessions, mr-workflow authors, nightly-reflect), at least `pi.minRunningJobs` (default 2, never
  under 1, so the queue never stalls) and at most `pi.maxRunningJobs`. `src/server/other-agents.ts` reads cmux's hook
  records (`~/.cmuxterm/*-hook-sessions.json`, no socket): a surface counts once if any agent process on it
  (subagents share their session's surface) has a newest record of "running", is alive with the start time
  cmux recorded (a reused pid doesn't count; without a recorded start, liveness alone), was updated in the last 3 h (cmux only updates a record on prompt submit and Stop, so a working turn's
  record ages the whole turn; a turn past 3 h stops counting, a lost Stop counts for 3 h), and isn't in a Work HQ job's
  workspace. The count refreshes in the background, at most every 10 s (the scheduler asks every 15 s, and each queue
  pump asks while launches wait), and pumps the queue itself when it changes; until the first
  count after a boot, Work HQ holds to the floor. Idle sessions you left open don't
  count. 11-20: a fixed cap of 6 kept 16 jobs queued for an hour while load sat under `pi.maxLoad`.
- **Load is logged, and can gate launches.** The job count is a proxy; load is what hurts. The
  scheduler samples `os.loadavg()` once a minute into the `load` table (8 days kept) with the number
  of action jobs running (`src/server/load.ts`). The Agents header shows the latest 1-min load (gold
  above the core count). `GET /api/load?hours=24` returns the samples plus a summary (peak, minutes
  over the core count, Pearson r between running jobs and load, mean load per job count), and
  `bin/work-hq usage` prints the same as "Machine load". `pi.maxLoad` (default 0 = off) makes
  `RunCap` also hold launches while the 1-min load is above it, but only while one of ours is
  running, so outside load can't stall an empty queue. A 15 s timer re-checks held launches (load, or other agents
  finishing under `pi.maxAgents`).
- **Human decisions are the source of truth.** `confirmedAt` is set whenever the owner decides
  something. Memory re-imports refresh text but never undo a confirmed status. A check or agent
  re-report (default status inbox) never moves an item an agent settled back to inbox either; only an
  item its check closed as no longer reported (`checkClosed`) comes back, confirmed or not: the
  check's close was the last call on it (`quietStatus`, hub.ts).

## Data model (src/shared/types.ts)

- **Item** — the unit of work. `kind` (task, ticket, message, email, followup, decision,
  review, meeting, idea) decides which action fits; `status` walks inbox → proposed →
  today/scheduled → doing/waiting → done/dropped. `signals` carries what the parser found
  in memory text (state unknown, kill date, due date, pineapple). Due dates come from
  `src/server/deadlines.ts`: a cue ("by", "due", "before", "target") right before a date phrase
  ("30 Oct", "10-19", "Friday", "end of next week"), resolved against today. With
  `deadlines.clairic` set, what that leaves unresolved goes to Workers AI's Clairic model in one
  batched call per import (cue clauses only, confidence ≥ 0.9, a date copied from the text refused).
  Proposals (reflection and /learn) quote other items' dates, so they get no due date and take a kill
  date only from a bold kill phrase outside tables, block quotes and open quote/backtick spans (`**Kill 2026-11-20.**`, `**Final kill …**`),
  not before the file's (or learn section's) date (`proposalFlags`; 11-11: it_mwcrrhjb97ogt was
  "past" 27 s after import). A plain-text "kill 2026-…" in a proposal sets nothing.
- **Question** — one ask with 2–6 options. Each option has an **Effect** (status, schedule,
  snooze, dispatch). Keyed for dedupe with cooldowns, so answering "Doing it today" doesn't
  bring the same question back tomorrow morning.
- **Notes** — what you typed about an item (`item.notes`). Kept apart from `detail`, so memory
  re-imports can't wipe them. They go into every agent prompt and show under the next question.
- **Job** — a pi run. `sweep` / `triage` headless, `action` in cmux.
- **JournalEntry** — every decision, correction, and agent fact. Flushed to memory.

## The memory loop

```
nightly reflection ──writes──▶ active-todos.md, *-improvement-proposals.md
        ▲                                   │ import every 30 min
        │                                   ▼
work-hq-journal.md ◀──flush 5 min── Journal ◀── your answers, corrections, agent facts
```

The journal (`memory.journalPath`) is capped at ~20 KB (older days spill to
`…-archive-YYYY-MM.md`) to stay under typical embedding size limits. Its header
(`prompts/journal-header.md`) tells reflections it outranks stale state.

The flush read-modify-writes both files, so `MemoryClient.read` must return the whole file. agent-memory-mcp
returns 50K chars a call; read follows `next_offset` and throws on anything that could be short or stitched (no
next_offset, a gap, a file that changes between pages, an unknown reply). The flush then fails and retries instead
of writing a cut file back (11-10, 11-11: one-page reads deleted the archive's 11-05..11-09).

### Duplicates across sources (src/server/dedupe.ts)

Each source has its own stable key (`memory:active-todos:<slug>`, `transcript:<doc>:<slug>`, a check's key),
so re-imports update in place. The same work can still arrive under two keys: memory rewords a todo, a
transcript sweep finds what an agent already filed, a proposal comes back as a todo. Before creating an
item, `findTwin` compares title tokens with the open items and with anything you closed in the last 14 days.
The thresholds are strict on purpose: titles that both name MRs/PRs (`!18`, `#7`) but not the same set never match,
even under one ticket key; the same goes for ticket keys, and for titles that both name refs and share none. Dates, times and
1-2 digit counters ("10-27 09:58", "day 8") don't count as words, since memory rewrites them when it rewords
a todo; titles whose small numbers differ need 4 shared words, not 3. Titles that both have 3+ digit numbers
(ids, amounts, years) and share none are different work, like different tickets. So are titles that both
have full dates (`2026-10-19` vs `2026-10-26`, e.g. weekly reports) unless one title's full dates are all in the
other (so ranges that share only an end differ). A short date, a full date on one side only, or the date right after a
kill or deadline cue (`kill 2026-11-11` → `kill 2026-11-20`; "kill on", "due date", and the `deadlines.ts` cues: by,
due, before, until, target…) still doesn't count: memory moves those. A full-date range after a cue counts in full (`due 2026-10-19→2026-10-26`, also
`-`, `–`, `to`), so a moved kill range is a second item; a short far end (`2026-10-19→10-26`) isn't parsed. A report titled only by its due date isn't
told apart, and slash or dot dates (`2026/10/19`) aren't full dates. Accents are folded ("Apéro" = "Apero").

- Twin is open → the new one is merged into it (links and people added, title and status kept).
- Twin is one you closed → it isn't re-added. The journal says so (`Not re-adding …`).
- Either way the new key becomes an **alias** (`item_keys` table), so the next import goes to the same item.
- Voice (and items from the old in-app 🍍 listener) never match a closed item: saying it again means it's live again. Checks, calendar
  items and manual adds are never merged.
- After each memory import, `dedupeExisting` merges duplicates that already exist. It only ever drops
  the copy you haven't confirmed.
- An item you kill (a drop by you, `setStatus` who `you`, stamps `killedAt`; not the "Not mine" button, which means real work,
  someone else's; typed "not mine" on a card without that button is a plain drop, so a kill) also matches near-twins: 7+ shared words covering 75% of the shorter title, small numbers the same. The kill
  drops its open, unconfirmed twins at once (journal: `Dropped near-twin of what you killed`), so one isn't asked before
  the next import (11-20: asked 8 minutes after its sibling was killed). A stale-card retire counts as a kill but doesn't
  cascade (a kept row may be a twin). Only your kills: a done item spawns follow-ups with the same words, and an agent's
  PATCH drop isn't your call. The 12-11 live-DB replay counted every drop with confirmedAt (a superset of kills) and found
  2 new matches, both true duplicates; loosening for all items would have made 3 false merges. Not backfilled: drops
  before this change carry no `killedAt`, so they never get the loose rule. Merges (the cascade and `dedupeExisting`)
  skip items with a live job or kept (`staleKeptAt`, the stale card's or the pile's Keep) in the last 14 days. An agent
  re-dropping your kill keeps `killedAt`.
- Agent cards too: a job report's question under a new key whose prompt passes `sameWork` against an open
  "Agent asks" card from the last 24 h folds into that card. Same item only, or both item-less: the card's buttons
  act on its own item, so folding another item's ask would leave that item unanswered. (11-20's three repo
  cards sat on duplicate items, and their long prompts don't pass `sameWork` anyway: this fold doesn't catch them.)
  A folded ask raises no card; the journal says `Folded card …` and `whq report` prints `Not asked (same as the open
  card …)` with that card's buttons. `once` asks never fold (once is keyed, and a fold leaves no row under the key),
  nor do asks about a closed item: those get their own card as before. Your own cards and "Agent finished" cards never absorb an ask.

Paths are config: `memory.todosPath`, `memory.proposalsDir`, `memory.learnProposalsPath`, `memory.journalPath`. No memory
server? Work HQ still runs; you just lose import and the flush.

## Proactive rules (src/server/prompter.ts)

| Rule | When | Priority |
|---|---|---|
| Morning plan | first tick in work hours before noon, not while a calendar out-of-office block covers now (the calendar sweep reports them as `away`, kv `calendarAway`; an office-closed or public/bank holiday block covering 09:30–17:00 counts too: the sweep lists it as an event, `isHolidayBlock` decides (not declined, not a holiday party) and moves it into kv `calendarHolidays`, replaced each sweep; `Hub.away` returns both); backs off like Wrap up (an OOO-expired day doesn't count) | 95 |
| It's time | scheduled item's time has passed, not while an out-of-office block that began has run past the slot (`dueHoldFor`): a block ending that day only delays it to the block's end; one running past the day or into the evening moves it to the slot's time of day on the next workday (`dueHoldUntil`). A card asked before the sweep knew is parked. kv `dueAwayHold` keeps a hold after the sweep drops its ended block; a block cancelled or shortened before it ends drops the hold. A held item gets no separate kill card: the due card carries Kill it. A due card closed from the stale card (`CLOSED_STALE`) ends its slot: no It's time on that key again (and no kill card if the closed card carried Kill it for the item's current kill date: the button's note is stamped with its date, `killOpt`/`carriedKill`, re-stamped when the date moves; one closed before the kill window, or a kill date moved since, lets the kill card ask); a different slot asks; the item stays scheduled. 11-20: the 15-min cooldown re-asked one a quarter of an hour after it was closed | 90 (notifies) |
| Landed: next step | `next-step.ts`: an agent set `updates[].next` (`{ refs, prompt, action? }`, refs = MR / PR / JIRA URLs, checked on report) and every ref has landed (MR merged and on target, PR merged, ticket done; a failed lookup or a merge that didn't land never fires), no agent on the item. One card (`next:<id>:<setAt>`, once): "Send an agent" dispatches with the stored prompt as the note. Then `next.firedAt` is set: never a second card. A ref closed unmerged spends the step (`next.closed`, journalled). The merged and recheck "mark done?" cards skip the item while the step is armed or its card is open. Recheck forgets the refs too. Report limits: 5 http(s) refs, 4000-char prompt, open items only (else a `warnings` line). A step that never lands (MR left open, merged-not-landed, failed lookups) keeps holding the merged card back; the 3-day Still waiting card still asks. A closed ref is cached for good, so a reopened MR needs the step re-armed. No budget, like It's time. 11-06..11-10: four "X merged, so is Y ready?" sessions | 88 (notifies) |
| Draft ready | `Hub.draftCards`: a report sets `updates[].draft` (any report), or an action job parks its own item "waiting" with a note handing text to the owner ("draft ready for <owner>", "draft for you to"; not "draft MR open"), no `next`. The text becomes the item's one draft note (`ItemNote.draft`, replaced by the next draft), so a "change X" re-dispatch sees it. Card `agent:draft:<id>:<hash>` with the full text: Posted it (done), Keep for later (waiting), Not needed (dropped); only Keep while a next step is armed or its card open (`holdsDone`). A newer draft expires the open one (held until a note being read on it is done); only a text a newer draft replaced is re-asked, not one the owner answered, moved or a boss check retired. Skipped when a card the report raised (or repeats while still open) shows the same text (whitespace aside; a draft of 40+ chars quoted in the context counts too), or the item is closed; any other card doesn't hide it. The journal says "Draft ready" only when a card went up. `Prompter.expireLanded` leaves it alone. 11-18: a meeting summary the owner asked to see first sat in a journal note; the cmux session closed idle and no card showed it | 80 |
| Wrap up | 90 min before end of day, not while an out-of-office block covers now (a short one only delays it; a card asked before the sweep knew is expired, or held until a block ends inside the window). Back-off (`cardDue`, shared with plan and prep): one ignored day is forgiven; two in a row → wait 2 calendar days after the last card, three or more → 4; a real answer resets it (a bare snooze doesn't) | 88 |
| M5 move | the coaching move's time has passed (day: MM-DD, weekday or next workday after the reflection; time: last HH:MM, else 09:30); once per reflection date, never > 2 days late; a newer reflection expires it; journaled as `M5 move: … → answer` | 85 (notifies) |
| 🍍 capture triage | new item with the pineapple signal (meeting transcripts) | 82 |
| Today's prep | work-hours morning (with the plan), weekday, today has 1-1s / 2–4 person meetings still to start; one card per day (`prep:<date>`), not while an out-of-office block covers now (an open card is held until a block ends, expired by one that runs to the end of the workday), tick-boxes per meeting, each tick dispatches `prep`; the list follows the calendar and the card expires once they've all started; backs off like Wrap up (an open card still follows the calendar). Replaced the per-meeting card 20 min before (17 of 19 expired, 10-22) | 75 |
| Kill date | ≤ 2 days to a reflection kill date (on the day once a keep answer set it); skipped while the item is scheduled for later, an agent is on it, or it has an open proposal card or an open It's time card for its current slot: one decision, one card. A proposal card that yielded within its 5-day cooldown also holds it back, while the item is still proposed, until the kill date has passed (`yieldedLately`): 11-19 it_mwe701x4nyu98's yielded at 23:51 and its kill card asked at 00:00, for a proposal never seen. That card carries "Kill it" exactly while the kill date is due (`syncDueKills`, before any budget check; not added while an agent is on it; no change while a typed note on the card is being read; a parked due card keeps the kill card open until it shows: a card asked before the date gains it, one whose date moved later loses it, and an open kill card beside it expires "on It's time"). 11-05..11-18 it_mw470qfbthyrj, it_mwcrrhjb97ogt (proposal) and it_mvryad2y4u8nl (due) had two cards each. Keep answers move `signals.killDate` later, never earlier, and stamp `killKept` so a memory re-import doesn't pull it back (`Hub.keepKill`, `keptKill`): your schedule or a bulk push → the slot's day; your `today` / `doing`, or any non-verify dispatch → the next workday. A kill card whose date moved expires. Proposals and `work`-shaped items get "Do it — send an agent", so a typed "do it" dispatches (quickNote); "Check all for me" still only verifies. 11-04..11-18: it_mvryad2y4u8nl (Extend a week) and it_mw5m4rjjysw1k ("do it" → today) got the same card back | 72–78 |
| Agent asks | a dispatched agent needs a decision. A job report that closes its item and asks in the same call (or asks about an item already done or dropped) keeps the card on the item with `askedClosed`, so expireMoot doesn't take it as moot; no item-state rule expires it while the item stays closed; any later status change on the item clears the flag, and the same key asked about another item replaces it (it_mw8gt7h0v7ldf) | 72 |
| Today's unrecorded meetings | with Wrap up (weekday, from 90 min before the end of the day): today's attended meetings with others that ended (60 min ago when the transcript sweep runs) and that no scan read; one card per day (`reviews:eod:<date>`, its list in kv under the same key; the day's running list in kv `unrecordedMeetings`); words dictated on the meeting's row keep it off (kv `reviewedEvents`); a meeting out-of-office time covers start to end (back-to-back blocks as one) stays off both cards, and a block the sweep reports later takes it off open ones (`hub.missedAway`, `setAway`); a scan that closes it lets it come back for a later meeting, an answer doesn't; an open card picks up later meetings, a scan takes them off. At rollover, meetings it never got an answer for (still open, or ended after it was answered) go to the next morning's Yesterday's meetings card (`reviews:<date>`). When the morning card is asked or redrawn (new meetings at rollover, a card already open today, or two earlier ones open), earlier days' morning cards still open fold into it and expire "folded into today's card", so unanswered days make one "Earlier meetings (n)" card, not one each (12-02..12-05 sat open side by side). A lone earlier card with nothing new stays as it is. A snoozed card or one being read waits; no earlier card merges into today's card while it's being read or its kv list is unreadable; end-of-day cards never fold. Replaced one "X just ended" card per meeting (11-09..11-12: 6 of 7 answered were "Nothing new", none typed) | 70 |
| Capture triage | new transcript item | 65 |
| Still on it? | `doing`, no live job, no open card for the item, 4 work hours (weekdays, `sweeps.workHours`) since its last update / job finish / answered card; 24 h cooldown; expires when it leaves `doing` or a job starts | 62 (max 3 open) |
| Agent waiting | a cmux action job `blocked` (pi waiting on you) for 4 work hours since `Job.blockedAt` (the beacon's time; until a poll dates a job blocked before the field existed, its start), on an open item; key `blocked:<job>:<since>`, so one card per wait; Open its tab (keeps the card) / Stop it / Later (4 h snooze); 24 h cooldown; expires when the job runs, ends or blocks anew; own slots like proposals (never needs or spends the 14 budget, so it adds up to 2 cards past it); never folded onto the stale card; no new one while away | 70 (max 2 open) |
| State unknown | memory admits it doesn't know | 60 (max 3 open) |
| PR / MR merged · Ticket done (batched) | waiting items whose MRs all merged and JIRA tickets are all done (`jira-state.ts`: REST + cloudflared token, 30 min cache; a failed lookup is unknown, never done); one card, ≤ once per 20 h; "Keep waiting" stops it re-listing them | 55 |
| Still waiting | waiting > 3 days | 50 |
| Stale proposals | `proposed`, untouched for 14 days (`stale-proposals.ts` `lastTouch`: created, confirmedAt, an owner note, latest job, staleKeptAt; not updatedAt, which memory re-imports bump daily); skipped with a future slot, a kill date, a live job or another open card on it (its item, or one of its picks: recheck, stopped-agents). One card (`proposed:stale`, oldest 20 rows, ≤ once per 20 h; asked before the budget check and counted against it like the stale card): "Retire ticked" drops the ticked and stamps staleKeptAt on the rest (not confirmedAt, which would stop memory-sync retiring it), "Retire all", "Keep all". Taps only, a typed note never answers it; a row an agent is on is left alone (its job is a touch, so it stays off the next card); only rows still `proposed` change. 11-06: 122 proposed, 87 over two weeks old | 40 |
| Reflection proposal | unconverted proposal with no open kill card (that card asks the same thing, and the yield doesn't count it as a candidate; the item is kept across nights until answered, its card isn't), in fill order (`propAhead`): a reflection's High/Medium before Low and Learn ones whatever the dates, then newest file, then higher section. An open card yields its slot (`yieldProposals`: expired "yielded", item stays `proposed`, 5-day cooldown like an answer) after 2 workdays unanswered (counted from the first work-hours moment at or after the later of creation and a past `notBefore`, plus time away since; not while away), or sooner when askable proposals ahead of it in fill order don't fit in the free slots (an exact tie keeps the card). Parked cards and ones with a note being read keep their slot. 11-12..11-18 two cards held both slots for six days; 11-19 two newer Learn proposals ranked the older reflection's #1 and #2 off | 45 (max 2 open) |
| Draft to review / post idea | `post` item, proposed | 42 / 38 (max 2 open) |

**Unrecorded meetings** skip a meeting once a transcript sweep has read its notes. The sweep reports every
meeting it read (`meetings` in its JSON) plus the meeting named on each item it made. Those are matched to the
calendar by title and start time, and come off an open card, which closes with "transcript scanned" when none are left. So the sweep runs 10–25 min
after a meeting with others ends, and again at 45–60 min if that meeting is still unscanned (`NOTES_WINDOWS_MIN`),
not only on its 30-min cadence. Gemini notes often land after 25 min: of 10 cards a scan closed in October, 3 closed
by 25 min and 9 by 60. With the transcript sweep on, a meeting joins the card only after 60 min (`REVIEW_HOLD_MIN`); the meeting row takes dictation until then.

**Two drops on the Captured card.** "Not mine (someone else's)" and "Not real (didn't happen)" both drop the item and
stamp `dropReason`. Only a drop that isn't `notMine` goes into the transcript sweep's "Rejected, don't re-extract"
list (`rejectedTranscriptTitles`); a Not mine item stays under Known (and findTwin skips a re-add for 14 days after its last write). On the
focus card Not mine first asks whose it is (say or type; "Don't know" skips) and keeps the answer as an item note.
Typed "not mine" / "not real" pick the matching button; a generic drop (typed "drop it", the deck's "Not real — drop
all", triage's drop op) takes a plain drop, else Not real (`dropOption`), never Not mine: a generic drop always fed the sweep. Any later status write
(`updateItem`), or a drop with no reason, clears `dropReason`; a quiet same-status re-import keeps it.

**Typed notes are answers.** ⌘↵ in a question's note field posts to `/api/questions/:id/note`. "drop", "done"
and "do it" map straight to an option. Anything else goes to a tool-less pi call (`notePrompt`). It returns one
decision: one of the question's options, a status, a time (handled like "Scheduled for…"), or an agent with
your words as the instruction, plus a corrected title if you fixed one. A note that's only background stays on
the item, and the question waits until the next working morning. While pi reads the note, the question is
hidden for 15 min, so it can't come straight back. **Next →** / `→` and **← Back** / `←` only move between cards.
A skipped card goes to the back in the order you skipped it, so Next keeps cycling after a full pass.
Back restores the queue as it was shown before the last move (Next, a queue chip, or the deck's focus), pinned card
included. Cards that arrived since go behind it, and steps that would show the same card are passed over. Rules in
`src/shared/skip.ts`; `src/web/main.tsx` keeps them per tab in sessionStorage (`whq:nav`, one key).

Open questions have a soft budget of 14 so it asks rather than nags (proposal and "Agent waiting" cards have their own slots). Deferred questions (see below) don't count
against the 14, but still count against their own kind's cap.

### Clear the deck (batch triage)

`b` swaps the focus card for every open question at once, grouped by how much of you it needs
([`src/shared/batch.ts`](../src/shared/batch.ts)):

| Effort | Groups | Bulk ops |
|---|---|---|
| one tap | meetings that ended, captured, still waiting, it's time | clear all, all later, chase all, send agents, push |
| hand off | state unknown / kill date, reflection proposals | check all for me (verify), send agents, reject all |
| needs you | agents asking, blog posts | defer, drop all |

Plan / wrap / prep are never touched in bulk. A bulk op runs each question's **own** option (same effects
and journal as answering one at a time) and writes one `Batch — …` journal line. Bulk dispatch never uses
`publish` or `draft`. **Defer** hides a question until 09:30 on the day picked (tomorrow, the rest of this
week, next Monday). An item that's already scheduled gets its time moved instead. With a `kind` (e.g. posts),
scheduled items of that kind that haven't come due yet move as well. "Push everything that needs your head to…"
defers every *needs you* group in one go.

A batch defer asks once before it moves anything, and shows the two facts about the slot it lands in:
how many open items already sit in that 30-minute slot, and any meeting it clashes with (solo holds like "Focus time" don't count)
(`Mon 09:30: 19 items already · clashes with CluePoints 09:30`). If there's a clash it offers the next free
30-minute gap that day as a second button. Nothing is blocked. To make this work, the calendar sweep reads from
today to the furthest defer target (`deferHorizon`), not only today. Later days go to `snapshot.upcoming`;
prep, review and triage still only look at today. If the sweep hasn't read that day, the line says so instead
of calling the slot free. The single-row Defer menu shows the same count and clash next to each day.

`q` sorts the normal one-at-a-time queue quick-first (one tap → hand off → needs you).

The command bar does the same in words: "skip all blog posts till Thursday", "clear the meeting ones",
"check all the unknowns for me", "push the rest to tomorrow". Triage sees the open groups and returns
`bulk: [{ op, group | kind | ids, until }]`. All of these go through `POST /api/questions/bulk`.

### What a button does, and "Agent: deal with it now"

Every option on a card says what tapping it does: under the buttons on hover or keyboard focus, and as the button's
tooltip ([`src/shared/explain-option.ts`](../src/shared/explain-option.ts), web only, from the option's `effect` and
`hint`). Each line answers three things: what happens to the item, whether an agent goes, and whether this card closes
or comes back (snooze, noop, `keep`, "Scheduled for…" and the stopped-agents fold say so; the rest end "This card closes.").
A verify doesn't claim the item moves to doing: `Agents.dispatch` leaves it. 11-18: "Still mine today" read as
maybe an agent, maybe a dismissal; it's `status: today` (Committed, no agent, the wrap-up asks).

A card about one item or one upcoming meeting also gets **Agent: deal with it now** (key `a`). Not on tick-box, plan,
wrap or "just ended" cards, closed items, items an agent is already on, or when one of the card's own buttons already
sends that agent. It's `POST /api/questions/:id/agent` → `Hub.agentNow`: the item's agent (`itemAgentAction`: `prep`
for a calendar prep item, `draft` for a post idea, else `work`; `prep` for a meeting card), answered like one of the
card's own options (`answerWith`): the card's answer and the job's decision line read `<prompt> → Agent: deal with it
now`, the journal gets `Dispatched <action>: <title>` (and the item's notes the answer, on agent cards, as for any
answer). A typed note goes to the agent. Refused, card left open: an agent already on the item (it would leave that one
unanswered), a meeting no longer on the calendar, a closed item.

### Brief me (schedule rows)

Every meeting with other people that hasn't ended gets a **Brief me** button on its schedule row (on hover).
`POST /api/events/:id/brief` → `Hub.briefEvent`: the meeting's prep item (`cal:prep:<event id>`, reused while open)
and a `prep` dispatch whose note (`briefNote`) says to brief whatever the meeting type, starting from the calendar
event (description, agenda, docs, organiser) and then memory (attendees, project, earlier meetings of the same title).
A live job on that item means nothing new starts. The row shows "Briefing…" (click to watch) and "Brief ready ↗" (opens
the item) after.

### Sort the pile (/pile)

The Proposed lane as its own page ([`src/web/pile.tsx`](../src/web/pile.tsx), [`src/shared/pile.ts`](../src/shared/pile.ts)):
every proposed item oldest first, filtered by age (from `createdAt`; memory re-imports bump `updatedAt` daily) and
by where it came from (to-do list, reflection or learn proposals, writing ideas, meetings, you, agents, checks). Tick
rows, then one bulk bar: Drop, Today, Agent (at most `PILE_AGENT_MAX` = 5 a tap, each the item's own agent:
`itemAgentAction`), Already done, Keep for now (staleKeptAt: off the stale-proposals card for 14 days).
`POST /api/items/bulk` → `Hub.bulkItems`; status changes journal per item (`— sorted from the pile`), keep journals once.
Only items still `proposed` and with no live agent change; a dispatch that throws skips that item. It returns the ids it
handled, and only those lose their tick.
11-18: 152 proposed, 53 over a month old; the stale-proposals card's 20 a day couldn't keep up.

### The right column

Committed and One thing to try start folded (`whq:open:committed`, `whq:open:coach`): the coaching panel shows the
move's first line and the done track; its M5 move card asks at the move's time anyway. The Agents panel lists only
dispatched agents: live ones in full, ones finished in the last 12 h as one-line rows (3, then "N more"). Sweeps and
triage runs fold into "N background runs" (the top-bar chips already show them), except a failed sweep, shown until
that sweep runs again.

### Morning slots skip weekends

"Tomorrow 09:30" means the next workday ([`src/shared/workday.ts`](../src/shared/workday.ts)): Wrap up's Carry,
the When options, the drawer's morning button and the It's time push. From Friday or Saturday it reads "Mon 09:30";
the separate "Next week · Mon" choice is dropped when it is the same slot. 11-06: Friday's wrap carried three items
to Saturday 09:30. Carry also skips days off (for now the only slot that does): the server picks its slot (`POST /api/items/:id/carry` →
`Hub.carry`), passing `Hub.offDays` (calendar away blocks, one or back-to-back, cover that day's 09:30–17:00, so a
creche pickup or a morning off doesn't count) to `carrySlot`. The label names the day ("mon 09:30 (carried)"), with
the date more than six days out. The When options, drawer buttons and It's time push don't check days off yet. The bulk defer targets (`deferTargets`, `src/shared/batch.ts`) skip weekends in their own loop, not through `workday.ts`.

### "Scheduled for…"

Most item questions carry a **Scheduled for…** option (`{ type: "when" }`). Picking it opens a "When?" box and
borrows the command bar's recogniser. Say "booked it Thu 2pm", "put it in Friday morning" or "remind me Monday" and
it submits when you stop talking. "Next meeting with Celso" works too: the prompt lists meetings still to start through
the calendar sweep's horizon (`Hub.comingEvents`, declined ones dropped) in your timezone, with attendees. `Agents.scheduleFromWords` asks a no-tools pi for `{ at, calendar }`:

- `exists`: you already booked it. The item goes to `scheduled` and the app reminds you at that time.
- `none` ("remind me"): same, reminder only.
- `create` (you asked for it in the calendar): also creates a private block in your own calendar via your
  calendar MCP (`prompts/sweeps/calendar-write.md`), with no attendees and no invites. The event link is added to the item.

The reminder is rule 1 ("It's time"), which already notifies. The command bar supports the same thing through
triage's `calendar` field.

### Replies never claim queued work

Triage, the note reader and `scheduleFromWords` write their `reply` before the work they asked for runs. A reply
that words the outcome ("Booked…", "Asking Maryna in chat…") is shown as a green toast and a job summary while
the job that does it hasn't started, and sometimes fails. So:

- Note → dispatch, a picked option that dispatches / schedules / re-triages, or a `when`: the note job summary
  and toast are fixed words from `queuedNote()` in `hub.ts` ("Sent an agent to send the message: X",
  "Noted → Ask her", "Working out when from “Thursday”"). The model's reply is only used when the state has
  already changed (status) or it's an answer (context only).
- `when` with `calendar: create`: "Scheduled X — adding a private block". `calendarBlock` toasts the real result.
- Triage: the prompt asks for dispatched work to be worded as handed off. If a dispatch it asked for didn't
  start (unknown id), the reply says so.
- Triage that parks an agent: a change to the owner's own tools in "let's / we need to / should / fix it" words is a
  request to act (chat prompt), so it dispatches `work`. If the reply still parks it ("Not dispatched; say the word",
  `parksDispatch`) or claims an agent with `dispatch[]` empty, and set no `question`, up to 3 items it created
  (done, dropped or with a live (queued, running, blocked) action job skipped; none left: the ones it updated) get a "Send an agent?" card
  (`parked:<id>`, priority 75, with Mine today/later, Scheduled for…, Drop) and the reply ends "Send an agent? is on
  a card." Chat only: meeting notes land in inbox, where the prompter's Captured card (budget allowing) carries the button. 11-06: four asks (three about his own tools) went
  straight to Proposed with no card. Test: `test/self-tool-dispatch.test.ts`. Asks parked before this existed got
  their card once at boot (`Agents.backfillParkedOffers`, kv `parkedBackfill`; item = a voice item created in the
  5 s before the triage job finished and in no other chat or review triage's window; skips items any action job was started for or
  that had a parked card). Remove after 2026-11-17. Test: `test/parked-backfill.test.ts`.
- The job that runs the work reports its own outcome. Tests: `test/claim-before-run.test.ts`,
  `test/schedule-reply.test.ts`.
- New sites can't slip in: `test/reply-sinks.test.ts` finds every `toast(`, `summary:` and `setReply(` line in
  `src/server` and `src/web` that uses a `reply`, and fails unless it's on the test's allowlist and has a
  `// reply-safe: <why>` comment at the site. Not caught: a reply copied to another variable first, and a triage
  reply that claims a dispatch when `dispatch[]` is empty.

### Writing scout

Weekly, `Agents.postSweep` reads memory (accomplishments, projects, learnings, the journal and any ideas
backlog), checks the wiki for posts from the last year so it doesn't suggest things someone already wrote,
and returns 3–5 `post` items. Each has a venue: `wiki`, `site` (your public site) or `both`. It also
returns full drafts for the top two. **The server writes the drafts, not the agent**, and never overwrites a file:

- wiki → `writing.wiki.draftsDir/<date>-<slug>.md`
- site → `writing.site.postsDir/<slug>.md` with `draft: true` (skipped if no site is configured). With an
  Obsidian vault configured, a `site` symlink next to the wiki drafts lets Obsidian open them.

The questions: **Open draft** (opens Obsidian and leaves the question open), **Publish…** (a cmux agent that shows
the final version and waits for your yes before `create_blog_post` or a push), **Revise** (uses the note),
Scheduled for…, and Not for me. Saying "I should blog about X" in the command bar creates a `post` item as well.

## Voice

Voice is push-to-talk dictation only. 🍍 capture comes from meeting transcripts
([`prompts/sweeps/transcripts.md`](../prompts/sweeps/transcripts.md)), not a live listener.

Dictation (command-bar mic, "Scheduled for…") uses `voice.dictation`, resolved on every press
([`transcribe.ts`](../src/server/transcribe.ts)):

- **hex** — [HEX](https://hex.kitlangton.dev)'s local API. HEX writes
  `~/Library/Application Support/voice-control/local-api.json` (port + bearer token); the server
  checks `/health`, then posts the WAV to `/transcriptions?model=<HEX's selected model>`.
- **command** — any shell command that reads `{file}` and prints text (whisper.cpp, parakeet-mlx, …).
- **browser** — Chrome Web Speech, `owner.speechLang` (default `en-GB`). Live interim text.
- **auto** (default) — hex if it's up, else command if set, else browser.

For hex/command the browser records (AudioWorklet → 16 kHz mono WAV), stops on `voice.silenceMs` of
quiet or ↵ / ⌘↵, **releases the mic before uploading**, and posts to `/api/transcribe`. No interim text;
the prompt shows "Transcribing…" instead. If HEX has quit, the next press falls back to Web Speech.

Next:
- **Conversation mode.** Read the focus question aloud (SpeechSynthesis), accept a spoken
  answer ("two", "done", "push it to tomorrow"), confirm with a chime. The option ids and
  triage already support it; it's a UI mode.

## What moves to the cloud, and how

The laptop limitation is real: sweeps stop when the lid closes, and nothing reaches you
away from the desk. Two routes, in order.

### 1. A scheduled agent — cheapest, soonest

Most companies now have *something* that runs code on a schedule with access to memory and chat
(an internal agent platform, a cron'd container, a CI schedule). The first job worth building there:
**"Work HQ away mode"**, twice a day.

1. Read the to-do list + journal from memory.
2. Run the same prompter rules (they're pure — lift `prompter.ts` + `parse.ts` into a
   shared package, swap `Store` for an in-memory one).
3. If the laptop hasn't checked in for > 30 min (the local server writes a heartbeat),
   DM the owner the top three questions.
4. Read the replies and write them to the journal, so answers made on the phone land in
   memory before the laptop opens.

Guardrails: messages only ever go to the owner's own DM, one idempotency key per day, and
preview-then-send until it has earned trust.

### 2. A Durable Object — the permanent home

`cloud/` has the scaffold (not deployed). One DO per person, SQLite-backed:

- **Mirror.** The local server pushes item/question/journal deltas (`POST /sync`) and pulls
  answers made elsewhere (`GET /answers?since=`). Local stays authoritative while online.
- **Alarm loop.** When the laptop is offline, `alarm()` runs the prompter over the mirror
  and fans out via a chat webhook — the same rules, one codebase.
- **Long-running agents.** Work that doesn't need the laptop (transcript sweeps with a
  service identity, ticket hygiene, review nudges) moves to Containers kicked by the DO, reporting
  through the same `AgentReport` contract `bin/whq` uses today.
- **Surface abstraction.** `Job.surface` is `headless | cmux` today; `scheduled` and `do` slot in
  beside them. The UI already renders any surface; only `agents.ts` needs a new launcher.

The seam is deliberately `AgentReport` + the Hub's state transitions: anything that can POST
JSON can be an agent, anywhere.

## Plugging it into your own setup

- Whatever writes your to-do list and proposals (a nightly reflection agent, a briefing prompt, you
  by hand) should read the journal first and treat it as higher authority than its own last output.
- Put your house rules in prompt overrides, not code: `prompts/actions/ticket.md` is where "search
  for dupes, use this project, this template" lives; `prompts/tools.md` is where your MCP servers
  and CLIs are described.
- The status beacon is a standalone pi extension; reuse it for any "run pi in a terminal and know
  when it's done" job.

## Usage digest (src/cli/usage.ts)

`bin/work-hq usage [--since] [--until] [--db]` reads the database read-only and prints markdown for a reflection
to work from. The "nothing happened" check looks for a state change, schedule or dispatch on the same item within
5 minutes of a note typed while its card was open. Notes added from the item drawer with no card open are
reported as context, except a question (trailing "?" or a question opener, `src/shared/question.ts`) without a
background opener (`isBackground`: `context:`, `fyi`, `note:`, `bg:`…), which reads **unanswered question**: questions typed in the drawer go to the note reader
(on an open item; its rule 0b sends a verify agent), so one kept as context slipped through. Lines an agent posted (`PATCH /api/items/:id` with `who: "agent"`) journal as `agent`, so
the digest's typed-input sections leave them out. "Asked more than once" counts only cards Work HQ itself put
up; agent follow-ups (`agent:*`, `after:<job>`, and a job's report questions on its own key, badged "Agent asks";
stopped-run fold cards `after:fold:*` excepted) are different questions from different runs, so they get their own
"Agent follow-ups" list. Each trail entry shows when it was answered (asked, if still open).
"Check failures" counts failed check runs per local day, check and error class (`syncState.failures`, written by
`src/server/checks.ts`, in this order: "timed out"; "auth" on a gateway auth error, a status-shaped 401 or 403 (not
a port or source line), a token named as a credential (not a parse error's "unexpected token", MAX_TOKENS or a page
token), "unauthorized" or "invalid api key"; "network" on a DNS or connection failure (getaddrinfo
ENOTFOUND, no such host, ECONNREFUSED, unable to connect, fetch failed…); "auth" again on the weaker login,
auth/authenticat*/authoriz*/AUTH_*, credentials or "invalid key" words. This is a summary: the regexes in
`failureClass` are authoritative; else "exit N", or "no exit code" when it didn't start or was killed; "threw" when ingesting its report failed). Days
older than 30 drop off the next time that check fails; each class keeps its latest message, token-like strings
masked (`redact`). Rows are whole local days the window touches. A success clears `error` but keeps the counts.
"Failing now" is current sync state, whatever the window: checks whose last run, in the past week, errored, oldest
last-ok first.

## Files

```
src/shared/types.ts       shared model + AgentReport contract
src/shared/workday.ts     workdays, next work morning slots (server + web)
src/shared/explain-option.ts  "what this button does" lines + the Agent-now rule
src/shared/pile.ts        Sort the pile: sources, ages, bulk ops
src/server/index.ts       Bun.serve: routes, websocket
src/server/hub.ts         state transitions, journal, agent-report ingest, typed notes, scanned meetings
src/server/dedupe.ts      cross-source duplicate check (title tokens)
src/server/prompter.ts    proactive rules
src/server/scheduler.ts   heartbeat + cadences
src/server/agents.ts      pi spawning: headless, cmux, triage
src/server/pi-rpc.ts      pi RPC client, warm triage pool, argv guard
src/server/gateway-token.ts shared model-gateway token (JWT-expiry aware)
src/server/launch-gate.ts launch spacing + rate-limit detection/backoff
src/server/cmux.ts        cmux workspace + beacon plumbing
src/server/config.ts      config file + env → typed config
src/server/prompts.ts     prompt assembly + the JSON contracts the server parses
prompts/                  instruction templates (override per user with promptsDir)
src/server/memory.ts      agent-memory MCP client
src/server/memory-sync.ts memory import, journal flush
src/server/parse.ts       active-todos / proposals markdown → items
src/web/*                 React UI (Bun HTML import, no build step)
pi/status-beacon.ts       pi extension: session state → JSON file
bin/work-hq               run / install / uninstall (launchd)
bin/whq                   CLI for agents and terminals
src/cli/demo.ts           `bin/work-hq demo`: sandbox with made-up data
src/server/demo.ts        demo seed data + scripted agents/sweeps (WORK_HQ_DEMO=on)
src/server/demo-sandbox.ts the live dashboard's Demo toggle: runs demo.ts as a child process
src/cli/demo-agent.ts     plays a scripted agent run in a cmux terminal
src/cli/config.ts         `bin/work-hq config`: print the resolved config
src/cli/usage.ts          `bin/work-hq usage`: usage digest for reflections
cloud/                    Durable Object scaffold (not deployed)
```
