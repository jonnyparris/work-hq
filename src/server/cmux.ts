// cmux surface: one sidebar workspace per dispatched job, in a "Work HQ" group,
// running interactive pi. Completion comes from the status beacon extension
// (pi/status-beacon.ts), never from scraping the terminal.

import { spawn, spawnSync } from "node:child_process";
import { linkSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { config, ROOT } from "./config.ts";
import type { Job, Question } from "../shared/types.ts";

export const BEACON_EXTENSION = resolve(ROOT, "pi/status-beacon.ts");

export interface Beacon {
  state: "idle" | "working" | "blocked" | "exited" | "starting";
  seq: number;
  outcome?: "completed" | "error" | "aborted";
  detail?: string;
  code?: number;
  at?: string;
}

export function readBeacon(path: string): Beacon | undefined {
  try {
    const b = JSON.parse(readFileSync(path, "utf8"));
    return typeof b?.state === "string" ? (b as Beacon) : undefined;
  } catch {
    return undefined;
  }
}

export const shq = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;

function cli(args: string[], bin = config.cmux.bin) {
  if (!bin) return { code: -1, stdout: "", stderr: "cmux not installed" };
  const r = spawnSync(bin, args, { encoding: "utf8", timeout: 20_000, env: { ...process.env, CMUX_QUIET: "1" } });
  return { code: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? String(r.error ?? "") };
}

export function cmuxAvailable() {
  return cli(["ping"]).code === 0;
}

/** `cmux ping` that doesn't block the event loop: for retrying a busy cmux at boot while the server serves. */
export function cmuxPing(timeoutMs = 5_000, bin = config.cmux.bin): Promise<boolean> {
  if (!bin) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const p = spawn(bin, ["ping"], { stdio: "ignore", env: { ...process.env, CMUX_QUIET: "1" } });
    // Our own timer, and SIGKILL: a cmux that ignores SIGTERM must not leave the boot probe hanging.
    const timer = setTimeout(() => {
      p.kill("SIGKILL");
      done(false);
    }, timeoutMs);
    p.on("error", () => done(false));
    p.on("close", (code) => done(code === 0));
  });
}

/** Corporate root CA for child processes, if configured. */
export function tlsEnv(): Record<string, string> {
  const ca = config.caFile;
  if (!ca) return {};
  return {
    NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS ?? ca,
    SSL_CERT_FILE: process.env.SSL_CERT_FILE ?? ca,
    REQUESTS_CA_BUNDLE: process.env.REQUESTS_CA_BUNDLE ?? ca,
  };
}

export interface Launched {
  workspace: string;
  statusPath: string;
}

/** A job's folder, without creating it (jobDir creates it). */
export const jobPath = (jobId: string) => resolve(config.stateDir, "jobs", jobId);

export function jobDir(jobId: string) {
  const dir = jobPath(jobId);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export type LaunchOwner = "cmux" | "headless";

export const claimPath = (jobId: string) => resolve(jobDir(jobId), "launch.claim");

/**
 * One launch per job. The cmux session (launch.sh, as it starts) and the headless fallback both claim the job's
 * launch.claim with an exclusive create; the first wins and the other stands down. Returns true if this caller won,
 * else who holds it. 10-23: `cmux workspace create` hit cli()'s 20 s timeout, the server fell back to headless, and
 * cmux then made the workspace anyway: two pi sessions on one item, both editing scripts/mr-workflow.
 */
export function claimLaunch(jobId: string, owner: LaunchOwner): true | string {
  const path = claimPath(jobId);
  // Write then hard-link: link() fails if the claim exists, and the claim never exists empty (a bare "wx" create
  // would let the other side read it between create and write).
  const tmp = `${path}.${owner}.${process.pid}`;
  writeFileSync(tmp, `${owner}\n`);
  try {
    linkSync(tmp, path);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    return readClaim(jobId) ?? "unknown";
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Who holds the job's launch claim, if anyone. */
export function readClaim(jobId: string): string | undefined {
  try {
    return readFileSync(claimPath(jobId), "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Start interactive pi in a new cmux workspace. */
export function launchInCmux(opts: {
  jobId: string;
  title: string;
  prompt: string;
  cwd: string;
  piArgs: string[];
  env?: Record<string, string>;
  /** Run this instead of pi (demo mode's scripted agent). Must write the beacon itself. */
  command?: string[];
  /** Sidebar group; defaults to config.cmux.group. */
  group?: string;
}): Launched | undefined {
  const dir = jobDir(opts.jobId);
  const promptPath = resolve(dir, "prompt.md");
  const statusPath = resolve(dir, "status.json");
  const launchPath = resolve(dir, "launch.sh");
  writeFileSync(promptPath, opts.prompt);
  const env = { ...tlsEnv(), ...(opts.env ?? {}), WORK_HQ_PI_STATUS: statusPath, WORK_HQ_JOB: opts.jobId, WORK_HQ_URL: `http://127.0.0.1:${config.port}` };
  const pi = (opts.command ?? [config.pi.bin, ...opts.piArgs, "-e", BEACON_EXTENSION, `Read ${promptPath} and follow the instructions in it exactly.`])
    .map(shq)
    .join(" ");
  writeFileSync(
    launchPath,
    [
      "#!/bin/zsh",
      `# Work HQ job ${opts.jobId} — ${opts.title}`,
      `bail() { printf '{"state":"exited","seq":-1,"code":1}\\n' > ${shq(statusPath)}; exit 1; }`,
      `cd ${shq(opts.cwd)} || bail`,
      // Claim the job before starting pi: if the server already gave up on this workspace and ran the job headless
      // (a slow `cmux workspace create`), this session must not start a second agent. See claimLaunch.
      `claim=${shq(claimPath(opts.jobId))}; print cmux > "$claim.cmux.$$" || bail`,
      `if ! ln "$claim.cmux.$$" "$claim" 2>/dev/null; then`,
      `  rm -f "$claim.cmux.$$"`,
      `  [[ -e "$claim" ]] || { print -- "Work HQ: couldn't claim $claim"; bail; }`,
      `  print -- ${shq(`Work HQ job ${opts.jobId} is already running`)}" ($(cat "$claim" 2>/dev/null)). Not starting a second session; close this workspace."`,
      "  exit 0",
      "fi",
      `rm -f "$claim.cmux.$$"`,
      `export PATH=${shq(`${process.env.HOME}/.local/bin:${process.env.HOME}/.bun/bin:/opt/homebrew/bin:${process.env.PATH ?? "/usr/bin:/bin"}`)}`,
      ...Object.entries(env).map(([k, v]) => `export ${k}=${shq(v)}`),
      `printf '\\033]0;%s\\007' ${shq(`🛰 ${opts.title}`)}`,
      pi,
      `code=$?; printf '{"state":"exited","seq":-1,"code":%s}\\n' "$code" > ${shq(statusPath)}`,
      "exec /bin/zsh -l",
      "",
    ].join("\n"),
    { mode: 0o600 }, // may hold the gateway token; zsh runs it as an argument, so no exec bit needed
  );

  const group = ensureGroup(opts.group);
  const created = cli([
    "workspace", "create",
    "--name", opts.title.slice(0, 60),
    "--description", `work-hq · ${opts.jobId}`,
    "--cwd", opts.cwd,
    "--command", `/bin/zsh -l ${shq(launchPath)}`,
    "--focus", "false",
    ...(group ? ["--group", group] : []),
  ]);
  const ref = /workspace:\d+/.exec(created.stdout)?.[0];
  if (created.code !== 0 || !ref) return undefined;
  return { workspace: idForRef(ref) ?? ref, statusPath };
}

function ensureGroup(name = config.cmux.group): string | undefined {
  const key = name === config.cmux.group ? "work-hq" : `work-hq:${name}`;
  const r = cli(["--json", "workspace-group", "create", "--name", name, "--idempotency-key", key]);
  if (r.code !== 0) return undefined;
  try {
    return JSON.parse(r.stdout)?.group?.ref;
  } catch {
    return undefined;
  }
}

function tree(): Array<{ id: string; ref: string }> | undefined {
  const r = cli(["--json", "--id-format", "both", "tree", "--all"]);
  if (r.code !== 0) return undefined;
  try {
    const parsed = JSON.parse(r.stdout);
    return (parsed.windows ?? []).flatMap((w: any) =>
      (w.workspaces ?? []).filter((ws: any) => ws.id && ws.ref).map((ws: any) => ({ id: ws.id, ref: ws.ref })),
    );
  } catch {
    return undefined;
  }
}

function idForRef(ref: string) {
  return tree()?.find((w) => w.ref === ref)?.id;
}

export function liveWorkspaces(): Set<string> | undefined {
  const t = tree();
  return t ? new Set(t.flatMap((w) => [w.id, w.ref])) : undefined;
}

/** A cmux workspace Work HQ launched (tagged "work-hq · <jobId>" in its description). */
export interface JobWorkspace {
  id: string;
  ref: string;
  jobId: string;
  title: string;
  /** Selected in its window, or pinned by the owner: never prune. */
  keep: boolean;
}

export function jobWorkspaces(): JobWorkspace[] | undefined {
  const r = cli(["--json", "--id-format", "both", "tree", "--all"]);
  if (r.code !== 0) return undefined;
  try {
    const parsed = JSON.parse(r.stdout);
    return (parsed.windows ?? []).flatMap((w: any) =>
      (w.workspaces ?? []).flatMap((ws: any) => {
        const jobId = /work-hq · (job_\w+)/.exec(ws.description ?? "")?.[1];
        if (!jobId || !ws.id) return [];
        return [{ id: ws.id, ref: ws.ref, jobId, title: ws.title ?? "", keep: Boolean(ws.selected || ws.active || ws.pinned) }];
      }),
    );
  } catch {
    return undefined;
  }
}

/** When the job's pi session last went quiet, from its beacon. Undefined = working, waiting on you, or unknown. */
export function idleSince(jobId: string): number | undefined {
  const path = resolve(config.stateDir, "jobs", jobId, "status.json");
  const b = readBeacon(path);
  if (!b || !["idle", "exited"].includes(b.state)) return undefined;
  const at = b.at ? Date.parse(b.at) : NaN;
  if (!Number.isNaN(at)) return at;
  try {
    return statSync(path).mtimeMs; // launch.sh writes "exited" without a timestamp
  } catch {
    return undefined;
  }
}

/** Done, and no open card on its item (incl. its own "Agent finished" card): nothing left to look at in the session. */
export function finishedCleanly(job: Pick<Job, "id" | "status" | "itemId"> | undefined, open: Pick<Question, "key" | "itemId">[]) {
  if (job?.status !== "done") return false;
  return !open.some((q) => q.key === `after:${job.id}` || (job.itemId !== undefined && q.itemId === job.itemId));
}

/** Which job workspaces have sat idle long enough to close. Pure, for tests. */
export function pickIdle(
  workspaces: JobWorkspace[],
  o: { now: number; idleMs: number; busy: Set<string>; idleSince: (jobId: string) => number | undefined; idleMsFor?: (jobId: string) => number | undefined },
): JobWorkspace[] {
  return workspaces.filter((w) => {
    if (w.keep || o.busy.has(w.jobId)) return false;
    const since = o.idleSince(w.jobId);
    const ms = o.idleMsFor?.(w.jobId) ?? o.idleMs;
    return since !== undefined && ms > 0 && o.now - since >= ms;
  });
}

export function focusWorkspace(id: string) {
  const r = cli(["workspace", "select", id]);
  spawnSync("open", ["-a", "cmux"]);
  return r.code === 0;
}

/**
 * `--force`: since cmux 0.65 a workspace with a running process (every idle pi session) answers
 * "confirmation_required" without it. 12-09..12-14 the pruner closed nothing that way and 48 finished
 * sessions piled up (90 workspaces, 87 pi processes, cmux at ~180% CPU). Callers decide it's safe first.
 */
export function closeWorkspace(id: string, bin = config.cmux.bin) {
  return cli(["workspace", "close", id, "--force"], bin).code === 0;
}

/** Type a line into the workspace's terminal and press Enter (e.g. nudge an idle pi session). */
export function sendLine(workspace: string, text: string) {
  if (cli(["send", "--workspace", workspace, "--", text]).code !== 0) return false;
  return cli(["send-key", "--workspace", workspace, "enter"]).code === 0;
}

/** True while the demo sandbox is on screen: live jobs don't pop cmux notifications over it. */
let quiet = false;
export const setQuiet = (on: boolean) => { quiet = on; };

export function notify(workspace: string | undefined, title: string, body: string) {
  if (quiet) return;
  cli(["notify", ...(workspace ? ["--workspace", workspace] : []), "--title", title, "--body", body]);
}
