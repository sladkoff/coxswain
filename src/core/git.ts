import { FileReadQueue } from "./file-read-queue.ts";
import { ContentDigests, digestContent } from "./content-digests.ts";
import type { FileReadPriority, FileReadTarget } from "../shared/file-reads.ts";
import { readFile } from "node:fs/promises";
import { execFile, spawn } from "node:child_process";
import { match } from "ts-pattern";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import type { Db } from "./db";
import {
  createPullRequest,
  type CreatedPullRequest,
  findPullRequest,
  getPullRequestHead,
  type GitHubProblem,
} from "./github.ts";
import { addLocalProject, getProject, gitHubRepo, type Project } from "./projects.ts";
import { snapshotOf } from "./snapshot.ts";
import {
  getWorkspaceRepo,
  listWorkspaces,
  removeWorkspace,
  setWorkspacePullRequest,
  getAutoUpdate,
  setAutoUpdate,
} from "./workspaces.ts";

// ADR 0008: coxswain's own blobless clone per GitHub project, or the user's own repository for a local one (ADR 0040),
// and one worktree per workspace on the PR's head branch, or on the workspace's own branch (ADR 0028).
export type GitProblem = { status: "git-error"; message: string };

export type ChangedFile = {
  path: string;
  previousPath: string | null; // set for renames
  status: "added" | "deleted" | "modified" | "renamed";
  additions: number;
  deletions: number;
};

export type ChangedFileList = { status: "ok"; files: ChangedFile[] } | GitProblem;
export type FileTreeResult = { status: "ok"; paths: string[] } | GitProblem;
// A commit of the PR, or a local one on top. parent: its first parent, the old side of its commit diff. An agent turn
// is shown like one (turn: when it ran): its snapshots after and before (ADR 0028), subject its first message.
export type Commit = { sha: string; parent: string; subject: string; turn?: string };
// text is null when the file doesn't exist on that side or is binary. image: a binary image's data: URL, to show it.
export type FileText =
  | { status: "ok"; text: string | null; binary: boolean; image?: string }
  | GitProblem;
export type CloneResult = { status: "ok" } | GitProblem | GitHubProblem;
// head: what's on GitHub (ADR 0028), the PR's head or the branch's (on origin, for a project not on GitHub); the merge
// base while a branch isn't pushed. Local changes are what the worktree has on top of it. prNumber: the workspace's PR,
// which a branch workspace gets once one is opened for its branch. remote: whether there's an origin to push to (ADR
// 0040). notice: something the user should know, e.g. the PR moved on but local changes kept the worktree back.
export type WorktreeResult =
  | {
      status: "ok";
      head: string;
      mergeBase: string;
      prNumber: number | null;
      remote: boolean;
      notice: string | null;
    }
  | GitProblem
  | GitHubProblem;

const root = join(homedir(), "coxswain");
type ProjectRepo = Pick<Project, "path" | "github">;
// ADR 0040: a local repository is the user's own; a GitHub one is coxswain's clone.
const repoPath = (p: ProjectRepo) => p.path ?? join(root, "repos", p.github!);
// The project's folder under worktrees/ and checkouts/: owner/name for a clone, local/<folder>-<hash of its path> for a
// local repository, so two repositories in folders of the same name don't share one.
const projectDir = (p: ProjectRepo) =>
  p.path
    ? join(
        "local",
        `${basename(p.path)}-${createHash("sha256").update(p.path).digest("hex").slice(0, 8)}`,
      )
    : p.github!;
// ADR 0005: worktrees go in ~/coxswain/worktrees/<owner>/<name>/pr-<number>/, or branch-<branch>/ for a workspace
// started on a branch, kept once it has a PR (agents' sessions are tied to the folder). Named by the PR or branch, not
// the workspace's row ID, so a database made afresh finds the same folder and never another's.
// ponytail: a branch's slashes become "+", so a/b and a+b share a folder; the second then moves the first's away.
export const worktreePath = (
  p: ProjectRepo,
  w: { prNumber: number | null; branch: string | null },
) =>
  join(
    root,
    "worktrees",
    projectDir(p),
    w.branch ? `branch-${w.branch.replaceAll("/", "+")}` : `pr-${w.prNumber}`,
  );

const fileReads = new FileReadQueue();
const contentDigests = new ContentDigests();
const fileReadKey = (cwd: string, file: string, commit?: string) =>
  JSON.stringify([cwd, commit ?? null, file]);

// Raising priority changes scheduling only; it never starts a second read or changes stored data.
export async function prioritizeFileReads(
  db: Db,
  workspaceId: number,
  files: FileReadTarget[],
  priority: FileReadPriority,
): Promise<void> {
  const cwd = await openedWorktree(db, workspaceId);
  for (const file of files)
    fileReads.prioritize(fileReadKey(cwd, file.path, file.commit), priority);
}

class GitError extends Error {}

// ADR 0008 decision 7: git never prompts; missing credentials fail instead of hanging.
function git(cwd: string, args: string[], env: Record<string, string> = {}): Promise<Buffer> {
  return new Promise((done, fail) =>
    execFile(
      "git",
      args,
      {
        cwd,
        encoding: "buffer",
        maxBuffer: 256 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env },
      },
      (e, stdout, stderr) =>
        e ? fail(new GitError(stderr.toString().trim() || e.message)) : done(stdout),
    ),
  );
}
const gitText = async (cwd: string, args: string[], env?: Record<string, string>) =>
  (await git(cwd, args, env)).toString();
const hasRef = (cwd: string, ref: string) =>
  git(cwd, ["rev-parse", "--verify", "--quiet", ref]).then(
    () => true,
    () => false,
  );

async function withGit<T>(fn: () => Promise<T>): Promise<T | GitProblem> {
  try {
    return await fn();
  } catch (e) {
    return { status: "git-error", message: (e as Error).message };
  }
}

const clones = new Map<string, Promise<CloneResult>>();

// Clones the project if it isn't yet; safe to call again while a clone runs.
export async function cloneProject(db: Db, projectId: number): Promise<CloneResult> {
  return clone(await getProject(db, projectId));
}

// A local repository isn't cloned; it only has to be there still.
function clone(p: ProjectRepo): Promise<CloneResult> {
  const path = repoPath(p);
  if (existsSync(join(path, ".git"))) return Promise.resolve({ status: "ok" });
  if (p.path)
    return Promise.resolve({
      status: "git-error",
      message: `The repository at ${p.path} is gone; put it back, or add it again from where it is now`,
    });
  const key = p.github!;
  let cloning = clones.get(key);
  if (!cloning) {
    cloning = withGit(async () => {
      // ADR 0006: clone with the protocol the user chose for gh; HTTPS relies on gh's credential helper.
      const ssh = (await ghProtocol()) === "ssh";
      const url = ssh ? `git@github.com:${key}.git` : `https://github.com/${key}.git`;
      // Clone next to the final place and rename, so an interrupted clone never looks finished.
      const tmp = `${path}.cloning`;
      rmSync(tmp, { recursive: true, force: true });
      mkdirSync(dirname(path), { recursive: true });
      await git(dirname(path), ["clone", "--filter=blob:none", "--no-checkout", url, tmp]);
      renameSync(tmp, path);
      return { status: "ok" as const };
    }).finally(() => clones.delete(key));
    clones.set(key, cloning);
  }
  return cloning;
}

// ADR 0040: the local repository folder is in, as a project: its top level, on GitHub if its origin is. Refuses a folder
// that isn't in a repository or one with no commit yet (worktrees need one), and coxswain's own worktrees.
export async function addLocalRepository(db: Db, folder: string): Promise<Project> {
  const top = (
    await gitText(folder, ["rev-parse", "--show-toplevel"]).catch(() => {
      throw new Error(`${folder} isn't in a git repository`);
    })
  ).trim();
  if (top === root || top.startsWith(`${root}/`))
    throw new Error(`${top} is coxswain's own; add the repository it was made from`);
  if (!(await hasRef(top, "HEAD")))
    throw new Error(`${top} has no commits yet; commit something first, then add it`);
  const origin = await gitText(top, ["remote", "get-url", "origin"]).catch(() => "");
  return addLocalProject(db, top, basename(top), gitHubOf(origin.trim()));
}

// ADR 0040: a new project in a new, empty folder at path: git init, on the user's default branch (else main), and an
// empty first commit with their git identity, so workspaces have something to start from.
export async function createRepository(db: Db, path: string): Promise<Project> {
  if (existsSync(path) && readdirSync(path).length)
    throw new Error(`${path} already exists and isn't empty; pick a new folder`);
  const made = !existsSync(path);
  mkdirSync(path, { recursive: true });
  try {
    const branch = await gitText(path, ["config", "--get", "init.defaultBranch"]).catch(() => "");
    await git(path, ["init", "--initial-branch", branch.trim() || "main"]);
    await git(path, ["commit", "--allow-empty", "--message", "Initial commit"]);
  } catch (e) {
    // Gone again, so trying once more (e.g. after setting git's user.name) starts afresh.
    rmSync(made ? path : join(path, ".git"), { recursive: true, force: true });
    throw new Error((e as Error).message);
  }
  return addLocalRepository(db, path);
}

// A remote's owner/name if it's on github.com (HTTPS, SSH or git: URLs), else null.
export function gitHubOf(url: string): string | null {
  const m = url.match(
    /^(?:(?:https?|ssh|git):\/\/(?:[^@/]+@)?|[^@/:]+@)github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/,
  );
  return m ? `${m[1]}/${m[2]}` : null;
}

function ghProtocol(): Promise<string> {
  return new Promise((done) =>
    execFile("gh", ["config", "get", "git_protocol"], (e, out) => done(e ? "" : out.trim())),
  );
}

// The last result of opening each workspace's worktree, so switching back needs no network.
// ponytail: memory only, so the first open after a restart waits for GitHub and fetch (~2.5 s); persist if that hurts.
const lastOpened = new Map<
  number,
  { head: string; mergeBase: string; prNumber: number | null; remote: boolean }
>();

// What openWorktree last said, if the worktree is still there; null when it has to be opened properly.
export async function openedBefore(db: Db, workspaceId: number): Promise<WorktreeResult | null> {
  const last = lastOpened.get(workspaceId);
  const w = await getWorkspaceRepo(db, workspaceId);
  if (!last || !existsSync(join(worktreePath(w, w), ".git"))) return null;
  return { status: "ok", ...last, notice: null };
}

// A fetch started before Close must not recreate the worktree after its history is gone.
const worktreeWrites = new Map<number, Promise<void>>();
async function withWorktreeWrite<T>(id: number, write: () => Promise<T>) {
  const previous = worktreeWrites.get(id);
  const next = Promise.withResolvers<void>();
  worktreeWrites.set(id, next.promise);
  try {
    await previous;
    return await write();
  } finally {
    next.resolve();
    if (worktreeWrites.get(id) === next.promise) worktreeWrites.delete(id);
  }
}

export function closeWorkspace(db: Db, workspaceId: number) {
  return withWorktreeWrite(workspaceId, async () => {
    const w = await getWorkspaceRepo(db, workspaceId);
    const path = worktreePath(w, w);
    const repo = repoPath(w);
    if (existsSync(path)) {
      const siblings = await listWorkspaces(db, w.projectId);
      if (siblings.some((s) => s.id !== workspaceId && worktreePath(w, s) === path))
        throw new GitError("Another workspace uses this worktree.");
      if (
        !path.startsWith(`${root}/worktrees/`) ||
        realpathSync(path) !== path ||
        !(await worktreeList(repo)).slice(1).some((tree) => tree.path === path)
      )
        throw new GitError(`Not a dedicated coxswain worktree: ${path}`);
      // Git refuses dirty or locked worktrees. Never force removal or delete the branch.
      await git(repo, ["worktree", "remove", path]);
    }
    lastOpened.delete(workspaceId);
    await removeWorkspace(db, workspaceId);
  });
}

export function openWorktree(db: Db, workspaceId: number, manual = false) {
  return withWorktreeWrite(workspaceId, () => prepareWorktree(db, workspaceId, manual));
}

// Makes sure the workspace's worktree exists and is on its latest head on GitHub, then says what its diff is against.
// Talks to GitHub and fetches, so it takes a second or more; show openedBefore meanwhile.
async function prepareWorktree(
  db: Db,
  workspaceId: number,
  manual = false,
): Promise<WorktreeResult> {
  const w = await getWorkspaceRepo(db, workspaceId);
  const cloned = clone(w);
  let prNumber = w.prNumber;
  // ADR 0028: a branch workspace gets its PR once one is opened for the branch, here or on GitHub. Offline, or the PR
  // already has a workspace of its own: it carries on as a branch. A project not on GitHub has none (ADR 0040).
  if (prNumber === null && w.branch && w.github) {
    const { owner, name } = gitHubRepo(w);
    const found = await findPullRequest(owner, name, w.branch);
    if (found.status === "ok" && found.number !== null)
      prNumber = await setWorkspacePullRequest(db, workspaceId, found.number).then(
        () => found.number,
        () => null,
      );
  }
  if (prNumber === null) {
    const c = await cloned;
    return c.status === "ok" ? openBranch(db, workspaceId, w, manual) : c;
  }
  const { owner, name } = gitHubRepo(w);
  const [pr, c] = await Promise.all([getPullRequestHead(owner, name, prNumber), cloned]);
  if (pr.status !== "ok") return pr;
  if (c.status !== "ok") return c;
  // ponytail: fork PRs need a remote for the fork (ADR 0008); read-only via pull/<n>/head would be the cheap first step.
  if (pr.fromFork) return { status: "git-error", message: "PRs from forks are not supported yet" };

  return withGit(async () => {
    const repo = repoPath(w);
    const path = worktreePath(w, w);
    const branch = pr.headRef;
    const upstream = `origin/${branch}`;
    const expectedHead = await prepareRemoteUpdate(db, workspaceId, path, upstream, manual);
    await git(repo, ["fetch", "origin", `+refs/heads/${branch}:refs/remotes/${upstream}`]);
    await addWorktree(repo, path, branch, upstream, true);
    const notice = await catchUp(db, workspaceId, path, upstream, expectedHead, manual);
    const opened = { head: pr.head, mergeBase: pr.mergeBase, prNumber, remote: true };
    lastOpened.set(workspaceId, opened);
    return { status: "ok" as const, ...opened, notice };
  });
}

// A branch workspace without a PR (ADR 0028): its worktree on its branch, made from the base branch unless it's on
// GitHub already. Its diff is against where it forked from the base branch, like a PR's; what's pushed is on GitHub.
// Offline, it carries on with what was fetched before. A local repository's base branch is the user's own, and what's
// pushed is on its origin, if it has one (ADR 0040).
function openBranch(
  db: Db,
  workspaceId: number,
  w: ProjectRepo & { branch: string | null; baseBranch: string | null },
  manual: boolean,
): Promise<WorktreeResult> {
  return withGit(async () => {
    const repo = repoPath(w);
    const path = worktreePath(w, { prNumber: null, branch: w.branch });
    const [branch, base] = [w.branch!, w.baseBranch!];
    const remote = await hasOrigin(repo);
    const fetch = (b: string) =>
      git(repo, ["fetch", "origin", `+refs/heads/${b}:refs/remotes/origin/${b}`]).then(
        () => true,
        () => false,
      );
    // Fetching a branch that was never pushed fails too, so only the base branch's failure says we're offline.
    const expectedHead = await prepareRemoteUpdate(
      db,
      workspaceId,
      path,
      `origin/${branch}`,
      manual,
    );
    const [fetched, branchFetched] = remote
      ? await Promise.all([fetch(base), fetch(branch)])
      : [true, false];
    if (manual && remote && !branchFetched)
      throw new GitError(
        "Could not fetch the workspace’s branch from remote; the workspace was not updated.",
      );
    const pushed = remote && (await hasRef(repo, `refs/remotes/origin/${branch}`));
    const baseRef =
      w.path && (await hasRef(repo, `refs/heads/${base}`))
        ? `refs/heads/${base}`
        : `origin/${base}`;
    await addWorktree(repo, path, branch, pushed ? `origin/${branch}` : baseRef, pushed);
    const behind = pushed
      ? await catchUp(db, workspaceId, path, `origin/${branch}`, expectedHead, manual)
      : null;
    const mergeBase = (await gitText(path, ["merge-base", baseRef, "HEAD"])).trim();
    const head = pushed
      ? (await gitText(repo, ["rev-parse", `origin/${branch}`])).trim()
      : mergeBase;
    lastOpened.set(workspaceId, { head, mergeBase, prNumber: null, remote });
    const notice = fetched
      ? behind
      : `Could not fetch from ${w.github ? "GitHub" : "origin"}; showing what was fetched before`;
    return { status: "ok" as const, head, mergeBase, prNumber: null, remote, notice };
  });
}

const hasOrigin = async (repo: string) =>
  (await gitText(repo, ["remote"])).split("\n").includes("origin");

// Makes sure the worktree at path has branch checked out. Without a worktree there: one of coxswain's elsewhere may hold
// the branch already, e.g. one named by an older coxswain or a database made since, so it's moved here, local changes
// and all (coxswain's registrations whose folder is gone are dropped first); else one is added, the branch made from
// start if it doesn't exist yet, tracking start if track. A worktree that isn't coxswain's is never moved (ADR 0040): in
// a local repository it's the user's, so a branch checked out there can't be a workspace's.
// ponytail: fails when the branch is the default branch, which the clone itself has checked out; make the clone bare
// (with an explicit fetch refspec) if such PRs show up.
async function addWorktree(
  repo: string,
  path: string,
  branch: string,
  start: string,
  track: boolean,
) {
  if (existsSync(join(path, ".git"))) return;
  if (existsSync(path) && readdirSync(path).length)
    throw new GitError(
      `${path} exists and isn't a worktree; move it away and reopen the workspace`,
    );
  await pruneOurs(repo);
  const holder = (await worktreeList(repo)).find((w) =>
    w.lines.includes(`branch refs/heads/${branch}`),
  )?.path;
  if (holder && holder !== repo && !isOurs(holder))
    throw new GitError(
      `“${branch}” is checked out at ${holder}; check out another branch there, or start the workspace on another one`,
    );
  if (holder && holder !== repo) await git(repo, ["worktree", "move", holder, path]);
  if (existsSync(join(path, ".git"))) return;
  const hasBranch = await hasRef(repo, `refs/heads/${branch}`);
  await git(
    repo,
    hasBranch
      ? ["worktree", "add", path, branch]
      : ["worktree", "add", track ? "--track" : "--no-track", "-b", branch, path, start],
  );
}

// The repository's worktrees, as `git worktree list --porcelain` gives them: each one's path and its lines.
async function worktreeList(repo: string) {
  return (await gitText(repo, ["worktree", "list", "--porcelain"]))
    .split("\n\n")
    .filter(Boolean)
    .map((w) => ({ path: w.match(/^worktree (.+)$/m)?.[1] ?? "", lines: w.split("\n") }));
}

// Under ~/coxswain: one of coxswain's worktrees or checkouts, never one of the user's.
const isOurs = (path: string) => path.startsWith(`${root}/`);

// Drops the registrations of coxswain's worktrees and checkouts whose folder is gone, one by one, rather than with
// `git worktree prune`, which in a local repository would also drop the user's (e.g. one on a drive not mounted now)
// (ADR 0040). `remove --force` on a missing folder only deletes git's record of it; one that's there is skipped.
async function pruneOurs(repo: string) {
  for (const w of await worktreeList(repo))
    if (isOurs(w.path) && !existsSync(w.path) && w.lines.some((l) => l.startsWith("prunable")))
      await git(repo, ["worktree", "remove", "--force", w.path]);
}

type RemoteUpdate = { head: string | null; notice: string | null };
const automaticUpdateOff = "Auto-update from remote is off for this workspace";
const localWorkNotice =
  "The workspace was not updated because it has local edits or unpushed commits.";

// Inspect before fetching: the old remote ref distinguishes local commits from a remote rewrite.
// Preserve the decision through the fetch; enabling automatic updates cannot authorize an earlier check.
export async function prepareRemoteUpdate(
  db: Db,
  workspaceId: number,
  path: string,
  upstream: string,
  manual = false,
): Promise<RemoteUpdate> {
  if (!existsSync(join(path, ".git"))) return { head: null, notice: null };
  const head = (await gitText(path, ["rev-parse", "HEAD"])).trim();
  const automatic = await getAutoUpdate(db, workspaceId);
  if (!automatic && !manual) return { head, notice: automaticUpdateOff };
  const dirty = (await gitText(path, ["status", "--porcelain"])).trim();
  const local = await gitText(path, ["rev-list", "--count", `${upstream}..HEAD`]).catch(() => "1");
  const blocked = !!dirty || Number(local.trim()) > 0;
  if (blocked && automatic) await setAutoUpdate(db, workspaceId, false);
  return { head, notice: blocked ? localWorkNotice : null };
}

// The watcher also notices local edits while no remote check is running.
export async function protectLocalWorkspace(db: Db, workspaceId: number) {
  if (!(await getAutoUpdate(db, workspaceId))) return;
  const w = await getWorkspaceRepo(db, workspaceId);
  const path = worktreePath(w, w);
  if (!existsSync(join(path, ".git"))) return;
  const upstream = (
    await gitText(path, ["rev-parse", "--abbrev-ref", "@{upstream}"]).catch(() => "origin/missing")
  ).trim();
  await prepareRemoteUpdate(db, workspaceId, path, upstream);
}

export async function catchUp(
  db: Db,
  workspaceId: number,
  path: string,
  upstream: string,
  expected: RemoteUpdate,
  manual = false,
): Promise<string | null> {
  const [head, remote, dirty] = await Promise.all([
    gitText(path, ["rev-parse", "HEAD"]),
    gitText(path, ["rev-parse", upstream]),
    gitText(path, ["status", "--porcelain"]),
  ]);
  // A commit or edit made during the fetch disables updating too.
  if (dirty.trim() || (expected.head !== null && head.trim() !== expected.head)) {
    if (await getAutoUpdate(db, workspaceId)) await setAutoUpdate(db, workspaceId, false);
    return localWorkNotice;
  }
  if (expected.notice) return expected.notice;
  if (!manual && !(await getAutoUpdate(db, workspaceId))) return automaticUpdateOff;
  if (head.trim() !== remote.trim()) await git(path, ["reset", "--keep", remote.trim()]);
  return null;
}

export async function openedWorktree(db: Db, workspaceId: number): Promise<string> {
  const w = await getWorkspaceRepo(db, workspaceId);
  const path = worktreePath(w, w);
  if (!existsSync(join(path, ".git"))) throw new GitError("The worktree is not ready yet");
  return path;
}

// The project's branches on GitHub (as last fetched), to start a branch workspace from, and its default branch. A
// local repository's are its own and origin's, the default the one the user's checkout is on (ADR 0040).
// ponytail: as of the clone and the fetches since; fetch them all first if a new branch is missed.
export type BranchList =
  | { status: "ok"; branches: string[]; defaultBranch: string }
  | GitProblem
  | GitHubProblem;
export async function listBranches(db: Db, projectId: number): Promise<BranchList> {
  const p = await getProject(db, projectId);
  const cloned = await clone(p);
  if (cloned.status !== "ok") return cloned;
  return withGit(async () => {
    const repo = repoPath(p);
    const [refs, head, local, current] = await Promise.all([
      gitText(repo, ["for-each-ref", "--format=%(refname:lstrip=3)", "refs/remotes/origin"]),
      gitText(repo, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).catch(() => ""),
      p.path ? gitText(repo, ["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"]) : "",
      p.path ? gitText(repo, ["symbolic-ref", "--short", "-q", "HEAD"]).catch(() => "") : "",
    ]);
    const lines = (out: string) => out.split("\n").filter((b) => b && b !== "HEAD");
    const branches = [...new Set([...lines(local), ...lines(refs)])];
    const defaultBranch =
      current.trim() || head.trim().replace(/^origin\//, "") || branches[0] || "main";
    return { status: "ok" as const, branches, defaultBranch };
  });
}

// A commit named by a (possibly short) hash, HEAD, a branch or tag, or one of those with ~ or ^, as its full hash;
// throws if the worktree has no such commit. Names that git could read as an option or a range are refused.
export async function resolveCommit(db: Db, workspaceId: number, rev: string): Promise<string> {
  if (!/^[A-Za-z0-9_][A-Za-z0-9_./~^-]*$/.test(rev) || rev.includes(".."))
    throw new GitError(`Not a commit: ${rev}`);
  const path = await openedWorktree(db, workspaceId);
  return (
    await gitText(path, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]).catch(() => {
      throw new GitError(`${rev} isn't a commit in the worktree`);
    })
  ).trim();
}

// The worktree as a commit, uncommitted changes included (snapshot.ts).
export function snapshot(
  db: Db,
  workspaceId: number,
): Promise<{ status: "ok"; sha: string } | GitProblem> {
  return withGit(async () => ({
    status: "ok" as const,
    sha: await snapshotOf(await openedWorktree(db, workspaceId)),
  }));
}

// What the worktree has on top of HEAD, not committed yet: `git diff HEAD` plus untracked files, as the diff of that
// range lists them. The Commits pane's Uncommitted changes. size null: nothing uncommitted.
export function uncommitted(
  db: Db,
  workspaceId: number,
): Promise<{ status: "ok"; head: string; size: Size | null } | GitProblem> {
  return withGit(async () => {
    const path = await openedWorktree(db, workspaceId);
    const head = (await gitText(path, ["rev-parse", "HEAD"])).trim();
    const changed = await listChangedFiles(db, workspaceId, head);
    if (changed.status !== "ok") return changed;
    const size = {
      files: changed.files.length,
      additions: changed.files.reduce((n, f) => n + f.additions, 0),
      deletions: changed.files.reduce((n, f) => n + f.deletions, 0),
    };
    return { status: "ok" as const, head, size: size.files ? size : null };
  });
}

// #31: the commit an entry's code is at, kept from git gc under refs/coxswain/revisions/ so a force-push or rebase
// doesn't lose it: the commit given, or a snapshot of the worktree without one.
export async function pinRevision(
  db: Db,
  workspaceId: number,
  commit: string | null,
): Promise<string> {
  if (commit && !isCommit(commit)) throw new GitError(`Not a commit: ${commit}`);
  const path = await openedWorktree(db, workspaceId);
  const sha = commit ?? (await snapshotOf(path));
  await git(path, ["update-ref", `refs/coxswain/revisions/${sha}`, sha]);
  return sha;
}

// The merge base the workspace was last opened on, for the core's own reads of the live diff.
export const currentMergeBase = (workspaceId: number) => lastOpened.get(workspaceId)?.mergeBase;
// … and what was on GitHub then (ADR 0028): what comments are posted against (ADR 0037).
export const currentHead = (workspaceId: number) => lastOpened.get(workspaceId)?.head;

// Pushes the worktree's branch to GitHub and makes it its upstream. Never forced: if the branch moved on there, it fails
// with git's message.
export function push(db: Db, workspaceId: number): Promise<{ status: "ok" } | GitProblem> {
  return withGit(async () => {
    const path = await openedWorktree(db, workspaceId);
    if (!(await hasOrigin(path)))
      throw new GitError("The repository has no origin remote to push to");
    const branch = (await gitText(path, ["symbolic-ref", "--short", "HEAD"])).trim();
    await git(path, ["push", "--set-upstream", "origin", branch]);
    return { status: "ok" as const };
  });
}

// A branch workspace's PR (ADR 0028): pushes the branch and opens a draft PR into its base branch, titled by its one
// commit or else by the branch, with the commits listed. The workspace is the PR's from then on.
export async function openPullRequest(
  db: Db,
  workspaceId: number,
): Promise<CreatedPullRequest | GitProblem> {
  const w = await getWorkspaceRepo(db, workspaceId);
  if (w.prNumber !== null || !w.branch || !w.baseBranch)
    return { status: "git-error", message: "The workspace has a PR already" };
  if (!w.github) return { status: "git-error", message: "The project isn't on GitHub" };
  const pushed = await push(db, workspaceId);
  if (pushed.status !== "ok") return pushed;
  const log = await withGit(async () =>
    (
      await gitText(await openedWorktree(db, workspaceId), [
        "log",
        "-z",
        "--format=%s",
        `origin/${w.baseBranch}..HEAD`,
      ])
    )
      .split("\0")
      .filter(Boolean),
  );
  if (!Array.isArray(log)) return log;
  const { owner, name } = gitHubRepo(w);
  const pr = await createPullRequest(owner, name, {
    head: w.branch,
    base: w.baseBranch,
    title: log.length === 1 ? log[0] : w.branch,
    body: log.length > 1 ? log.map((s) => `- ${s}`).join("\n") : "",
  });
  if (pr.status === "ok") await setWorkspacePullRequest(db, workspaceId, pr.number);
  return pr;
}

const isCommit = (s: string) => /^[0-9a-f]{40}$/.test(s);

// Everything that differs between the merge base and the worktree: the PR's commits, and local commits,
// uncommitted and untracked files. With head, only what differs between the two commits (a commit diff).
export function listChangedFiles(
  db: Db,
  workspaceId: number,
  mergeBase: string,
  head?: string,
): Promise<ChangedFileList> {
  return withGit(async () => {
    if (!isCommit(mergeBase)) throw new GitError(`Not a commit: ${mergeBase}`);
    if (head !== undefined && !isCommit(head)) throw new GitError(`Not a commit: ${head}`);
    const path = await openedWorktree(db, workspaceId);
    const range = head ? [mergeBase, head] : [mergeBase];
    const read = async () => {
      const [names, counts, untracked] = await Promise.all([
        gitText(path, ["diff", "-M", "-z", "--name-status", ...range]),
        gitText(path, ["diff", "-M", "-z", "--numstat", ...range]),
        head ? "" : gitText(path, ["ls-files", "-z", "--others", "--exclude-standard"]),
      ]);
      return {
        status: "ok" as const,
        files: parseChanges(names, counts, untracked, (p) => countLines(join(path, p))),
      };
    };
    // The Guide and changed-since-review check ask for the same pinned diff concurrently.
    // Never share a live read across a worktree change.
    return head
      ? fileReads.run(`changes:${path}\0${mergeBase}\0${head}`, "interactive", read)
      : read();
  });
}

// The commits from the merge base to the worktree's HEAD, or to head, newest first.
export function listCommits(
  db: Db,
  workspaceId: number,
  mergeBase: string,
  head?: string,
): Promise<{ status: "ok"; commits: LoggedCommit[] } | GitProblem> {
  return withGit(async () => {
    if (!isCommit(mergeBase)) throw new GitError(`Not a commit: ${mergeBase}`);
    if (head !== undefined && !isCommit(head)) throw new GitError(`Not a commit: ${head}`);
    const out = await gitText(await openedWorktree(db, workspaceId), [
      "log",
      "--shortstat",
      `--format=${logFormat}`,
      `${mergeBase}..${head ?? "HEAD"}`,
    ]);
    return { status: "ok" as const, commits: parseLog(out) };
  });
}

// A commit as the Commits pane shows it: who wrote it and when, who committed it if someone else (a rebase, GitHub's
// merge button), its message's body, co-authors from its trailers, and how much it changed.
export type LoggedCommit = Commit & {
  author: string;
  email: string;
  date: string; // ISO, the author's
  committer: string;
  body: string;
  coAuthors: string[];
  merge: boolean;
  files: number;
  additions: number;
  deletions: number;
};

// One record per commit, fields between unit separators; --shortstat's line follows the last one.
const logFormat = "%x1e%H%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%cn%x1f%s%x1f%b%x1f";

export function parseLog(out: string): LoggedCommit[] {
  return out
    .split("\x1e")
    .filter(Boolean)
    .map((record) => {
      const [sha, parents, author, email, date, committer, subject, body, stat = ""] =
        record.split("\x1f");
      const coAuthors = [...body.matchAll(/^Co-authored-by:\s*(.+?)\s*<[^>]*>\s*$/gim)].map(
        (m) => m[1],
      );
      return {
        sha,
        parent: parents.split(" ")[0],
        subject,
        author,
        email,
        date,
        committer,
        body: body.replace(/^Co-authored-by:.*$/gim, "").trim(),
        coAuthors,
        merge: parents.includes(" "),
        ...shortStat(stat),
      };
    });
}

// git's --shortstat line: "3 files changed, 10 insertions(+), 2 deletions(-)", any part left out when 0.
export type Size = { files: number; additions: number; deletions: number };
const shortStat = (stat: string): Size => {
  const n = (word: string) => Number(stat.match(new RegExp(`(\\d+) ${word}`))?.[1] ?? 0);
  return { files: n("files? changed"), additions: n("insertions?"), deletions: n("deletions?") };
};

// How much changed between two commits, e.g. an agent turn's snapshots. Cached: commits never change.
const sizes = new Map<string, Size>();
export async function diffSize(
  db: Db,
  workspaceId: number,
  base: string,
  head: string,
): Promise<Size> {
  if (!isCommit(base) || !isCommit(head)) throw new GitError(`Not a commit: ${base}..${head}`);
  const key = `${base}..${head}`;
  const known = sizes.get(key);
  if (known) return known;
  const path = await openedWorktree(db, workspaceId);
  const size = shortStat(await gitText(path, ["diff", "--shortstat", base, head]));
  sizes.set(key, size);
  return size;
}

// Joins `git diff -z --name-status` and `--numstat` output by path, and adds untracked files as added.
function parseChanges(
  names: string,
  counts: string,
  untracked: string,
  linesOf: (path: string) => number,
): ChangedFile[] {
  const lines = new Map<string, [number, number]>();
  const c = counts.split("\0");
  for (let i = 0; i < c.length - 1;) {
    const [add, del, path] = c[i].split("\t");
    // Renames have an empty path, then the old and new paths as their own fields. Binary files count "-".
    const key = path === "" ? c[i + 2] : path;
    i += path === "" ? 3 : 1;
    lines.set(key, [Number(add) || 0, Number(del) || 0]);
  }
  const files: ChangedFile[] = [];
  const n = names.split("\0");
  for (let i = 0; i < n.length - 1;) {
    const code = n[i][0];
    const renamed = code === "R" || code === "C";
    const previousPath = renamed ? n[i + 1] : null;
    const path = renamed ? n[i + 2] : n[i + 1];
    i += renamed ? 3 : 2;
    const status = match(code)
      .returnType<ChangedFile["status"]>()
      .with("R", "C", () => "renamed")
      .with("A", () => "added")
      .with("D", () => "deleted")
      .otherwise(() => "modified");
    const [additions, deletions] = lines.get(path) ?? [0, 0];
    files.push({
      path,
      previousPath: code === "C" ? null : previousPath,
      status,
      additions,
      deletions,
    });
  }
  for (const path of untracked.split("\0").filter(Boolean))
    files.push({
      path,
      previousPath: null,
      status: "added",
      additions: linesOf(path),
      deletions: 0,
    });
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

function countLines(file: string): number {
  try {
    const bytes = readFileSync(file);
    if (bytes.includes(0)) return 0;
    const text = bytes.toString("utf8");
    return text ? text.split("\n").length - (text.endsWith("\n") ? 1 : 0) : 0;
  } catch {
    return 0;
  }
}

// Every file in the worktree: tracked ones plus new files that aren't ignored.
export function listWorktreeFiles(db: Db, workspaceId: number): Promise<FileTreeResult> {
  return withGit(async () => {
    const path = await openedWorktree(db, workspaceId);
    // Git already knows which tracked files were deleted. Avoid one synchronous stat per repository file
    // in Electron's main process, which stalls native controls on large repositories.
    const [out, removed] = await Promise.all([
      gitText(path, [
        "ls-files",
        "-z",
        "--cached",
        "--others",
        "--exclude-standard",
        "--deduplicate",
      ]),
      gitText(path, ["ls-files", "-z", "--deleted"]),
    ]);
    const deleted = new Set(removed.split("\0"));
    const paths = out.split("\0").filter((p) => p && !deleted.has(p));
    return { status: "ok" as const, paths };
  });
}

// The worktree's HEAD commit: its committed changes, without the uncommitted ones.
export async function headCommit(db: Db, workspaceId: number): Promise<string> {
  return (await gitText(await openedWorktree(db, workspaceId), ["rev-parse", "HEAD"])).trim();
}

// Where the worktree's branch was on GitHub when last fetched or pushed (its origin/ ref, which a push moves whether
// or not it set an upstream); null for a branch never pushed or a detached HEAD.
export async function upstreamCommit(db: Db, workspaceId: number): Promise<string | null> {
  const path = await openedWorktree(db, workspaceId);
  try {
    const branch = (await gitText(path, ["symbolic-ref", "--short", "-q", "HEAD"])).trim();
    return (
      await gitText(path, ["rev-parse", "--verify", "-q", `refs/remotes/origin/${branch}`])
    ).trim();
  } catch {
    return null;
  }
}

// One changed file's diff between two commits, as `git diff` prints it; a rename names both paths so it's found.
export async function readFileDiff(
  db: Db,
  workspaceId: number,
  base: string,
  head: string,
  file: Pick<ChangedFile, "path" | "previousPath">,
): Promise<string> {
  if (!isCommit(base)) throw new GitError(`Not a commit: ${base}`);
  if (!isCommit(head)) throw new GitError(`Not a commit: ${head}`);
  const paths = file.previousPath ? [file.previousPath, file.path] : [file.path];
  return gitText(await openedWorktree(db, workspaceId), ["diff", "-M", base, head, "--", ...paths]);
}

// Blob paths at a pinned revision, including unchanged files; excludes directories and submodule commits.
export async function listFilesAt(db: Db, workspaceId: number, commit: string): Promise<string[]> {
  if (!isCommit(commit)) throw new GitError(`Not a commit: ${commit}`);
  const out = await gitText(await openedWorktree(db, workspaceId), ["ls-tree", "-r", "-z", commit]);
  return out.split("\0").flatMap((entry) => {
    const tab = entry.indexOf("\t");
    return tab >= 0 && entry.slice(0, tab).split(" ")[1] === "blob" ? [entry.slice(tab + 1)] : [];
  });
}

const imageTypes: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
};

// ponytail: the whole image goes over IPC as base64; stream it from a custom protocol if big images drag.
export const asText = (bytes: Buffer, file: string): FileText => {
  const type = imageTypes[extname(file).toLowerCase()];
  if (type)
    return {
      status: "ok",
      text: null,
      binary: true,
      image: `data:${type};base64,${bytes.toString("base64")}`,
    };
  return bytes.includes(0)
    ? { status: "ok", text: null, binary: true }
    : { status: "ok", text: bytes.toString("utf8"), binary: false };
};

// A file as it is in the worktree now.
export function readWorktreeFile(
  db: Db,
  workspaceId: number,
  file: string,
  priority: FileReadPriority = "interactive",
): Promise<FileText> {
  return withGit(async () => {
    const path = await openedWorktree(db, workspaceId);
    const full = resolve(path, file);
    if (relative(path, full).startsWith("..")) throw new GitError(`Outside the worktree: ${file}`);
    return fileReads.run(fileReadKey(path, file), priority, async () => {
      try {
        return asText(await readFile(full), file);
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "ENOENT")
          return { status: "ok" as const, text: null, binary: false };
        throw error;
      }
    });
  });
}

// Identifies file diffs by their contents: the old side (base) and the new side's bytes, from the worktree, or at
// head for a pinned range (ADR 0014). Changes when either does, e.g. after an agent's edit or new commits on the PR;
// a file diff with no local changes gets the same fingerprint either way. Whole files ignore base and use a
// separate namespace, so their marks never apply to a diff (ADR 0014).
export async function diffFingerprints(
  db: Db,
  workspaceId: number,
  base: string,
  files: string[],
  head?: string,
  kind: "diff" | "file" = "diff",
): Promise<Map<string, string>> {
  return (await reviewFingerprints(db, workspaceId, base, files, head, kind)).current;
}

// Existing versions keyed diffs by base commit identity. Accept those marks only when that base's
// file contents equal today's base, so an unrelated base update cannot discard completed review.
export async function compatibleDiffFingerprints(
  db: Db,
  workspaceId: number,
  base: string,
  files: string[],
  head: string | undefined,
  legacyBases: string[],
): Promise<Map<string, Set<string>>> {
  return (await reviewFingerprints(db, workspaceId, base, files, head, "diff", legacyBases))
    .accepted;
}

async function reviewFingerprints(
  db: Db,
  workspaceId: number,
  base: string,
  files: string[],
  head: string | undefined,
  kind: "diff" | "file",
  legacyBases?: string[],
) {
  if (!files.length)
    return { current: new Map<string, string>(), accepted: new Map<string, Set<string>>() };
  const path = await openedWorktree(db, workspaceId);
  // Modern fingerprints need only digests. Immutable revisions reuse small, bounded cache entries;
  // live worktree contents are still re-read so same-size edits never retain a stale Reviewed mark.
  if (legacyBases === undefined) {
    const load = (commit: string) =>
      contentDigests.read(
        JSON.stringify([path, commit]),
        files,
        (missing) => readBlobs(path, commit, missing),
        kind,
      );
    const [next, old] = await Promise.all([
      head
        ? load(head)
        : Promise.resolve(
            new Map(
              files.map((file) => {
                const bytes = worktreeBytes(path, file);
                const digest = digestContent(bytes, kind);
                return [file, digest] as const;
              }),
            ),
          ),
      kind === "diff" ? load(base) : Promise.resolve(new Map()),
    ]);
    const current = new Map(
      files.map((file) => {
        const digest = next.get(file);
        if (!digest) throw new Error(`Missing fingerprint: ${file}`);
        const fingerprint =
          kind === "file"
            ? "file:" + digest
            : "diff:" +
              createHash("sha1")
                .update(old.get(file) ?? "absent")
                .update("\0")
                .update(digest)
                .digest("hex");
        return [file, fingerprint] as const;
      }),
    );
    return {
      current,
      accepted: new Map([...current].map(([file, hash]) => [file, new Set([hash])])),
    };
  }
  const contents = head
    ? await readBlobs(path, head, files)
    : new Map(files.map((f) => [f, worktreeBytes(path, f)]));
  const old =
    kind === "diff" ? await readBlobs(path, base, files) : new Map<string, Buffer | null>();
  const digest = (bytes: Buffer | null | undefined) =>
    bytes == null ? "absent" : createHash("sha1").update(bytes).digest("hex");
  const current = new Map(
    files.map((f) => {
      const bytes = contents.get(f);
      const fingerprint =
        kind === "file"
          ? "file:" +
            createHash("sha1")
              .update("file")
              .update("\0")
              .update(bytes ?? "deleted")
              .digest("hex")
          : "diff:" +
            createHash("sha1")
              .update(digest(old.get(f)))
              .update("\0")
              .update(digest(bytes))
              .digest("hex");
      return [f, fingerprint] as const;
    }),
  );
  const accepted = new Map([...current].map(([f, hash]) => [f, new Set([hash])]));
  for (const previousBase of new Set(legacyBases === undefined ? [] : [base, ...legacyBases])) {
    if (!isCommit(previousBase)) continue;
    const previous =
      previousBase === base
        ? old
        : await readBlobs(path, previousBase, files).catch(() => new Map<string, Buffer | null>());
    for (const f of files) {
      if (!previous.has(f) || digest(previous.get(f)) !== digest(old.get(f))) continue;
      accepted.get(f)?.add(
        createHash("sha1")
          .update(previousBase)
          .update("\0")
          .update(contents.get(f) ?? "deleted")
          .digest("hex"),
      );
    }
  }
  return { current, accepted };
}

// Files as text in a view of the diff: at a commit, or in the worktree without one; null where the file isn't there.
export async function readTexts(
  db: Db,
  workspaceId: number,
  files: string[],
  commit?: string,
): Promise<Map<string, string | null>> {
  const path = await openedWorktree(db, workspaceId);
  const bytes = commit
    ? await readBlobs(path, commit, files)
    : new Map(files.map((f) => [f, worktreeBytes(path, f)]));
  return new Map(files.map((f) => [f, bytes.get(f)?.toString("utf8") ?? null]));
}

function worktreeBytes(path: string, file: string): Buffer | null {
  const full = resolve(path, file);
  if (relative(path, full).startsWith("..")) throw new Error(`Outside the worktree: ${file}`);
  return existsSync(full) ? readFileSync(full) : null;
}

// Contents at a commit never change, so calls for the same files share one read. Without it a big PR's Reviewed
// queries, refetched on every worktree change while the last read still runs, pile up a git process and a copy of
// every changed file each, until the main process runs out of memory.
const reading = new Map<string, Promise<Map<string, Buffer | null>>>();
function readBlobs(
  cwd: string,
  commit: string,
  files: string[],
): Promise<Map<string, Buffer | null>> {
  const key = [cwd, commit, ...files].join("\0");
  let read = reading.get(key);
  if (!read) {
    read = fileReads
      .run(`batch:${key}`, "visible", () => catBlobs(cwd, commit, files))
      .finally(() => reading.delete(key));
    reading.set(key, read);
  }
  return read;
}

// Files' contents at a commit, in one `git cat-file --batch`; null where the file isn't there.
function catBlobs(
  cwd: string,
  commit: string,
  files: string[],
): Promise<Map<string, Buffer | null>> {
  if (!isCommit(commit)) throw new GitError(`Not a commit: ${commit}`);
  return new Promise((done, fail) => {
    const child = spawn("git", ["cat-file", "--batch"], {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => chunks.push(d));
    child.on("error", fail);
    child.on("close", (code) => {
      if (code) return fail(new GitError(`git cat-file exited with ${code}`));
      const out = Buffer.concat(chunks);
      const blobs = new Map<string, Buffer | null>();
      let at = 0;
      for (const f of files) {
        const eol = out.indexOf(10, at);
        const header = out.subarray(at, eol).toString();
        at = eol + 1;
        // "<oid> <type> <size>", then the contents and a newline; or "<name> missing".
        const size = header.endsWith(" missing") ? -1 : Number(header.split(" ")[2]);
        if (size < 0) blobs.set(f, null);
        else {
          blobs.set(f, out.subarray(at, at + size));
          at += size + 1;
        }
      }
      done(blobs);
    });
    child.stdin.end(files.map((f) => `${commit}:${f}\n`).join(""));
  });
}

// A file at a commit, e.g. the merge base. May fetch its contents from GitHub the first time (blobless clone).
export function readFileAt(
  db: Db,
  workspaceId: number,
  commit: string,
  file: string,
  priority: FileReadPriority = "interactive",
): Promise<FileText> {
  return withGit(async () => {
    if (!isCommit(commit)) throw new GitError(`Not a commit: ${commit}`);
    const cwd = await openedWorktree(db, workspaceId);
    return fileReads.run(fileReadKey(cwd, file, commit), priority, async () =>
      asText(await git(cwd, ["show", `${commit}:${file}`]), file),
    );
  });
}

// ADR 0034: a revision's files on disk for a language server. The worktree itself (commit null), or a commit that is
// its current snapshot; any other commit gets a detached, read-only checkout made from the clone, kept until
// pruneCheckouts. Made once, however many ask at a time.
export type Checkout = { path: string; worktree: string };
const checkouts = new Map<string, Promise<unknown>>();
const checkoutsPath = (p: ProjectRepo) => join(root, "checkouts", projectDir(p));
export async function checkoutAt(
  db: Db,
  workspaceId: number,
  commit: string | null,
): Promise<Checkout> {
  const w = await getWorkspaceRepo(db, workspaceId);
  const worktree = await openedWorktree(db, workspaceId);
  if (commit === null || commit === (await snapshotOf(worktree)))
    return { path: worktree, worktree };
  if (!isCommit(commit)) throw new GitError(`Not a commit: ${commit}`);
  const path = join(checkoutsPath(w), commit);
  if (!checkouts.has(path)) {
    const made = existsSync(join(path, ".git"))
      ? Promise.resolve()
      : git(repoPath(w), ["worktree", "add", "--detach", "--force", path, commit]);
    checkouts.set(
      path,
      made.catch((e) => {
        checkouts.delete(path);
        throw e;
      }),
    );
  }
  await checkouts.get(path);
  return { path, worktree };
}

// Removes the workspace's repository's commit checkouts but those kept, e.g. the ones a language server still reads.
export async function pruneCheckouts(db: Db, workspaceId: number, keep: string[]): Promise<void> {
  const w = await getWorkspaceRepo(db, workspaceId);
  const dir = checkoutsPath(w);
  if (!existsSync(dir)) return;
  const gone = readdirSync(dir)
    .map((sha) => join(dir, sha))
    .filter((p) => !keep.includes(p));
  for (const p of gone) {
    checkouts.delete(p);
    // Removed by hand, then pruned: also a checkout git no longer lists, e.g. one left half-made.
    rmSync(p, { recursive: true, force: true });
  }
  if (gone.length) await pruneOurs(repoPath(w));
}
