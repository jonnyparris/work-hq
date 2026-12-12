// Morning checks: plain shell commands (no pi, no tokens) that run once per
// workday at the start of the day, so their findings are on the board before
// the morning plan is answered. A check with `everyMin` runs on that interval
// during work hours instead (e.g. agent runs that keep failing), and toasts
// only when it finds something new. A check prints an AgentReport-shaped JSON
// object on stdout — `{ "items": [{ "title", "kind", "source": { "key" } … }] }`.
//
// Every item needs a stable `source.key`. An item a check reported before and
// no longer reports is closed as done ("check no longer reports it"), so a
// fixed problem leaves the board on its own. Items the owner already closed
// stay closed, and an agent's Waiting or Done stands. An open item (Waiting included) still closes when the
// check stops reporting it, and only that close is undone when the check reports it again: the problem came
// back, so it's back in the inbox even if the owner had touched it (hub.ts quietStatus).
//
// A check may also send `questions` about its own items: point at one with
// `itemKey` (its source.key) and give a stable `key`; they're asked once.
//
// The exit code is ignored when stdout parses: "found something" commonly
// exits 1. No JSON on stdout is a failure, recorded in sync state as an error. `error` holds only the latest
// one and the next success clears it, so each failure is also counted per day and error class
// (`syncState.failures`); `bin/work-hq usage` prints those counts under "Check failures".

import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { dirname } from "node:path";
import type { AgentReport, Item, SyncState } from "../shared/types.ts";
import { localDay } from "../shared/batch.ts";
import { redact } from "../shared/redact.ts";
import { config } from "./config.ts";
import { nowIso } from "./db.ts";
import type { Hub } from "./hub.ts";
import { extractJson, gatewayAuthError } from "./agents.ts";

export interface CheckConfig {
  /** Short name; shows as the item's source label. */
  name: string;
  /** Run with `sh -c` in workspace.dir. */
  command: string;
  timeoutSec?: number;
  /** Local "HH:MM": don't run before this time of day (e.g. "17:00" for an
   *  end-of-day check ahead of the nightly run). Default: from dayStart. */
  after?: string;
  /** Run every N minutes (after `after`, in work hours) instead of once a day. */
  everyMin?: number;
}

const syncName = (c: CheckConfig) => `check:${c.name}`;

/** Days of failure counts kept per check. */
export const FAILURE_DAYS = 30;

/**
 * DNS or connection failures: a login won't fix these. Live texts 12-02 to 12-11: "getaddrinfo ENOTFOUND", Python's
 * "nodename nor servname", glab's "Unable to connect". A bare ENOTFOUND (npm: no such package) isn't one.
 */
const NETWORK =
  /getaddrinfo\s+(?:ENOTFOUND|EAI_AGAIN)|no such host|nodename nor servname|name or service not known|temporary failure in name resolution|could not resolve host|\bE(?:CONNREFUSED|CONNRESET|TIMEDOUT|HOSTUNREACH|NETUNREACH)\b|connection refused|unable to connect|socket hang up|fetch failed/i;

/**
 * A token named as a credential: "access/api/bearer… token(s)" (also inside personal_access_token), "no/missing/bad
 * token", "token(s) expired/revoked", "token missing" (not after unexpected/expected/page/pagination), or an all-caps env var
 * like GITLAB_TOKEN (not MAX_TOKENS, NEXT_PAGE_TOKEN, max_tokens or page_token). Not a bare "token": a parse error's
 * "SyntaxError: unexpected token" showed as auth 11-30 to 12-03. "token invalid/rejected" stays out too: lexers say it.
 */
const CRED_TOKEN = new RegExp(
  [
    /(?<![a-z])(?:access|api|auth|bearer|refresh|session)[ _-]tokens?(?![a-z])/,
    /(?<![a-z])(?:no|missing|bad) token(?![a-z])/,
    /(?<![a-z_.-])(?<!(?:unexpected|expected|page|pagination)[\s_.-]+)tokens?(?:\s*[:=]\s*|\s+(?:(?:has|have|is|are|was|were)\s+)?(?:been\s+)?)(?:expired|revoked)(?![a-z])/,
    /(?<![a-z_.-])(?<!(?:unexpected|expected|page|pagination)[\s_.-]+)token(?:\s*[:=]\s*|\s+(?:(?:is|was)\s+)?)missing(?![a-z])/,
  ]
    .map((r) => r.source)
    .join("|"),
  "i",
);
const ENV_TOKEN = /(?<![A-Za-z0-9_])(?![A-Z0-9_]*PAGE_TOKEN)[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_TOKEN(?![A-Za-z0-9_])/;

/**
 * A status-shaped 401 or 403: not PAY-403, v1.401, 4030ms, /items/403, a port (gw:403, [::1]:401, "port 401") or a
 * source position (Makefile:401, foo.ts(401,5), "line 403"; "(403) Forbidden" is a status); after a colon only as a status/code/error/http key
 * ("HTTP 403.", {"status":401} and {"statusCode":401} are).
 */
const HTTP_AUTH = /(?<![\w.\/-])(?<!\w\()(?<!(?<!(?:status|code|error|http)"?):)(?<!\b(?:port|line) )40[13](?![\w-]|\.\d)/i;

/** Auth words strong enough to beat network words around them ("fetch failed: invalid api key"); not "credentials"
 *  (a host or a credential-helper hint). */
const STRONG_AUTH = /(?<![a-z])(?:unauthori[sz]ed|invalid api key)(?![a-z])/i;

/** Coarse error class for counting: killed by the timeout, a network failure, an auth problem, else the exit code. */
export function failureClass(code: number | null, timedOut: boolean, text: string): string {
  if (timedOut) return "timed out";
  // The gateway's own auth error, a 401/403 and a named credential first: the gateway's relogin reruns "auth"
  // checks (rerunAuthFailed), and "GITHUB_TOKEN not set; fetch failed" is fixed by the token, not by waiting out an
  // outage. Then network, before the weak auth words: an outage's text can carry one (a host like auth.example.com,
  // a "run: … login" hint).
  if (gatewayAuthError(text) || HTTP_AUTH.test(text) || CRED_TOKEN.test(text) || ENV_TOKEN.test(text) || STRONG_AUTH.test(text))
    return "auth";
  if (NETWORK.test(text)) return "network";
  // Letter-bounded, so AUTH_TOKEN matches but "author(ed|ity)" and "2 items expired" don't.
  if (/(?<![a-z])(log ?in|auth(?:enticat\w*|ori[sz]\w*|_\w*)?|credentials?|invalid key)(?![a-z])/i.test(text)) return "auth";
  return code === null ? "no exit code" : `exit ${code}`;
}

/** Count one failure in today's bucket for its class; drop days older than FAILURE_DAYS. Returns a new object. */
export function recordFailure(failures: SyncState["failures"], cls: string, message: string, now = new Date()): NonNullable<SyncState["failures"]> {
  const day = localDay(now);
  const next = { ...(failures ?? {}) };
  const bucket = { ...(next[day] ?? {}) };
  bucket[cls] = { n: (bucket[cls]?.n ?? 0) + 1, last: redact(message).slice(0, 300) }; // redact again: callers may pass raw text
  next[day] = bucket;
  const oldest = localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - (FAILURE_DAYS - 1)));
  for (const d of Object.keys(next)) if (d < oldest) delete next[d];
  return next;
}

/** Which of this check's open items the latest run no longer reports. */
export function staleCheckItems(items: Item[], checkName: string, report: AgentReport): Item[] {
  const keys = new Set((report.items ?? []).map((i) => i.source?.key).filter(Boolean));
  return items.filter(
    (i) =>
      i.source.type === "check" &&
      i.source.label === checkName &&
      !["done", "dropped"].includes(i.status) &&
      i.source.key &&
      !keys.has(i.source.key),
  );
}

/**
 * Daily check: true when it has not succeeded today (since `after`, if set) and has not been tried in the last hour.
 * With `everyMin`: true when it has not been tried in the last `everyMin` minutes (and it's past `after`).
 */
export function checkDue(state: { lastOkAt?: string; lastRunAt?: string }, now = new Date(), after?: string, everyMin?: number): boolean {
  const m = after?.match(/^(\d{1,2}):(\d{2})$/);
  const from = new Date(now.getFullYear(), now.getMonth(), now.getDate(), m ? +m[1] : 0, m ? +m[2] : 0);
  if (now < from) return false;
  if (everyMin && everyMin > 0) return !state.lastRunAt || now.getTime() - Date.parse(state.lastRunAt) >= everyMin * 60_000;
  if (state.lastOkAt && Date.parse(state.lastOkAt) >= from.getTime()) return false;
  return !state.lastRunAt || now.getTime() - Date.parse(state.lastRunAt) > 60 * 60_000;
}

/**
 * Class of the latest failure: `errorClass`, or for state written before it existed, the class whose stored latest
 * message is this `error` (recordFailure keeps the same redacted text), else classing the stored text itself (state
 * from before `failures` existed; it only sees the 200-char tail).
 */
export function lastErrorClass(s: SyncState): string {
  if (s.errorClass) return s.errorClass;
  if (!s.error) return "";
  const err = s.error.slice(0, 300);
  for (const day of Object.keys(s.failures ?? {}).sort().reverse()) {
    const hit = Object.entries(s.failures![day]!).find(([, v]) => v.last === err);
    if (hit) return hit[0];
  }
  return failureClass(null, s.error.startsWith("timed out"), s.error);
}

export class Checks {
  private running = new Set<string>();

  constructor(private hub: Hub) {}

  /** Run every due check. Called from the scheduler's cadence during work hours. */
  async runDue(now = new Date()) {
    for (const c of config.checks) {
      if (checkDue(this.hub.store.syncState(syncName(c)), now, c.after, c.everyMin)) await this.run(c);
    }
  }

  /**
   * The model gateway login just came back: run now every check whose latest run failed with an auth error and is
   * otherwise due, without waiting out the hourly retry. 12-10: approvals, escalation-triage and jira-mentions
   * failed at 10:46 on the model gateway token, the gateway was back at 11:17, and they waited until 11:47.
   * The retry wait (an hour, or `everyMin`) is skipped; `after` and "already ok today" still hold. One check throwing
   * doesn't stop the rest.
   */
  async rerunAuthFailed(now = new Date()) {
    for (const c of config.checks) {
      const s = this.hub.store.syncState(syncName(c));
      if (!s.error || lastErrorClass(s) !== "auth") continue;
      if (!checkDue({ ...s, lastRunAt: undefined }, now, c.after, c.everyMin)) continue;
      await this.run(c).catch((e) => console.error(`[check ${c.name}] gateway-back rerun threw:`, redact(e instanceof Error ? e.message : String(e)).slice(0, 300)));
    }
  }

  /** Source keys of this check's open items. */
  private openKeys(name: string): string[] {
    return this.hub.store
      .items()
      .filter((i) => i.source.type === "check" && i.source.label === name && !["done", "dropped"].includes(i.status) && i.source.key)
      .map((i) => i.source.key!);
  }

  async run(c: CheckConfig) {
    if (this.running.has(c.name)) return;
    this.running.add(c.name);
    const name = syncName(c);
    this.hub.putSync({ ...this.hub.store.syncState(name), lastRunAt: nowIso() });
    const fail = (cls: string, raw: string) => {
      const error = redact(raw);
      const s = this.hub.store.syncState(name);
      this.hub.putSync({ ...s, error, errorClass: cls, failures: recordFailure(s.failures, cls, error) });
      console.error(`[check ${c.name}]`, error);
    };
    try {
      const { stdout, stderr, code, timedOut } = await exec(c.command, (c.timeoutSec ?? 120) * 1000);
      const report = extractJson<AgentReport>(stdout);
      if (!report || !Array.isArray(report.items)) {
        const raw = (stderr || stdout).trim();
        const tail = redact(raw).slice(-200); // redact before the cut: a token across it would leak its tail
        fail(failureClass(code, timedOut, raw.slice(-2000)), `${timedOut ? "timed out" : code === null ? "no exit code" : `exit ${code}`}, no JSON report: ${tail}`);
        return;
      }
      const items = report.items
        .filter((i) => i.source?.key)
        .map((i) => ({ ...i, source: { ...i.source, type: "check" as const, label: c.name } }));
      const questions = (report.questions ?? [])
        .filter((q) => q.itemKey && items.some((i) => i.source.key === q.itemKey))
        .map((q) => ({ ...q, key: `check:${c.name}:${q.key ?? q.itemKey}`, once: true }));
      const wasOpen = new Set(this.openKeys(c.name));
      this.hub.ingestReport({ items, questions });
      for (const it of staleCheckItems(this.hub.store.items(), c.name, { items })) {
        this.hub.setStatus(it.id, "done", `${c.name} no longer reports it`, "agent", false, { checkClosed: nowIso() });
      }
      this.hub.putSync({ ...this.hub.store.syncState(name), lastOkAt: nowIso(), error: undefined, errorClass: undefined, cursor: `${items.length} open` });
      // Interval checks re-report the same items every few minutes: toast only what's new.
      const fresh = c.everyMin ? items.filter((i) => !wasOpen.has(i.source.key!)).length : items.length;
      if (fresh) this.hub.toast(`${c.name}: ${fresh} ${c.everyMin ? "new " : ""}to look at`, "warn");
    } catch (e) {
      // Ingesting the report threw: count it too, then let the scheduler log it as before.
      fail("threw", redact(`threw: ${e instanceof Error ? e.message : String(e)}`).slice(0, 300));
      throw e;
    } finally {
      this.running.delete(c.name);
    }
  }
}

function exec(command: string, timeoutMs: number): Promise<{ stdout: string; stderr: string; code: number | null; timedOut: boolean }> {
  // launchd hands us a bare PATH; checks usually want bun, glab, brew tools.
  const extra = [dirname(process.execPath), `${homedir()}/.local/bin`, "/opt/homebrew/bin", "/usr/local/bin"];
  const env = { ...process.env, PATH: [...extra, process.env.PATH ?? "/usr/bin:/bin"].join(":") };
  return new Promise((resolve) => {
    const proc = spawn("sh", ["-c", command], { cwd: config.workspace.dir, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (d) => (stdout += d));
    proc.stderr.on("data", (d) => (stderr += d));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGTERM");
    }, timeoutMs);
    proc.on("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code, timedOut });
    });
    proc.on("error", (e) => {
      clearTimeout(timer);
      resolve({ stdout, stderr: String(e), code: null, timedOut });
    });
  });
}
