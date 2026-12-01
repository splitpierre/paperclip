import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { materializeFreshWorkspaceSeed } from "../services/fresh-workspace-seed.js";

const exec = promisify(execFile);
const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

const git = (cwd: string, ...args: string[]) => exec("git", ["-C", cwd, "-c", "user.name=Test",
  "-c", "user.email=test@example.invalid", ...args]).then(result => result.stdout.trim());

/** A main checkout whose local `main` is behind `origin/main`, as on the server when BUD-1184 failed. */
async function sourceBehindOrigin() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fresh-seed-")));
  roots.push(root);
  vi.stubEnv("PAPERCLIP_HOME", path.join(root, "home"));
  vi.stubEnv("PAPERCLIP_INSTANCE_ID", "default");
  const upstream = path.join(root, "upstream");
  const source = path.join(root, "source");
  await exec("git", ["init", "-b", "main", upstream]);
  await git(upstream, "commit", "--allow-empty", "-m", "initial");
  await exec("git", ["clone", upstream, source]);
  await fs.writeFile(path.join(upstream, "ahead.txt"), "only on origin/main\n");
  await git(upstream, "add", "ahead.txt");
  await git(upstream, "commit", "-m", "ahead");
  await git(source, "fetch", "origin");
  const local = await git(source, "rev-parse", "main");
  const remote = await git(source, "rev-parse", "origin/main");
  expect(local).not.toBe(remote);
  return { source, local, remote };
}

describe("fresh workspace seed (BUD-1200)", () => {
  it("seeds a base ref that only a remote-tracking branch reaches", async () => {
    const { source, remote } = await sourceBehindOrigin();
    const cwd = await materializeFreshWorkspaceSeed({
      companyId: randomUUID(), issueId: randomUUID(), runId: randomUUID(), sourceCwd: source,
      baseRef: "origin/main", repoUrl: "https://github.com/Bu-Digital/example",
    });
    expect(await git(cwd, "rev-parse", "HEAD")).toBe(remote);
    expect(await fs.readFile(path.join(cwd, "ahead.txt"), "utf8")).toBe("only on origin/main\n");
    expect(await git(cwd, "remote", "get-url", "origin")).toBe("https://github.com/Bu-Digital/example");
    // Only the commit was fetched: no source ref names were copied in.
    expect(await git(cwd, "for-each-ref", "--format=%(refname)", "refs/remotes")).toBe("");
  });

  it("still seeds a base ref already present on a local branch", async () => {
    const { source, local } = await sourceBehindOrigin();
    const cwd = await materializeFreshWorkspaceSeed({
      companyId: randomUUID(), issueId: randomUUID(), runId: randomUUID(), sourceCwd: source, baseRef: "main",
    });
    expect(await git(cwd, "rev-parse", "HEAD")).toBe(local);
  });
});
