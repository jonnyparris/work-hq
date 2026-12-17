import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { closeWorkspace } from "../src/server/cmux.ts";

// cmux 0.65+ refuses to close a workspace with a running process (an idle pi) unless --force is passed.
const dir = mkdtempSync(resolve(tmpdir(), "cmux-close-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const log = resolve(dir, "args");
const bin = resolve(dir, "cmux");
writeFileSync(
  bin,
  `#!/bin/sh
echo "$@" > "${log}"
for a in "$@"; do [ "$a" = "--force" ] && { echo "OK workspace:1"; exit 0; }; done
echo "Error: confirmation_required: Workspace has a running process; retry with --force" >&2
exit 1
`,
);
chmodSync(bin, 0o755);

test("closing a workspace whose pi is still running passes --force", () => {
  expect(closeWorkspace("WS-1", bin)).toBe(true);
  expect(readFileSync(log, "utf8").trim()).toBe("workspace close WS-1 --force");
});

test("no cmux: false", () => {
  expect(closeWorkspace("WS-1", "")).toBe(false);
});
