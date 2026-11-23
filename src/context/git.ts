import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type GitContextState = "ignored" | "new" | "existing" | "unavailable";

const gitEnvironment = (): NodeJS.ProcessEnv => {
  const env = { ...process.env };
  // Repository selection and command configuration must come from the target path,
  // not from a Git operation that happened to launch the extension host.
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith("GIT_")) delete env[key];
  }
  env.GIT_OPTIONAL_LOCKS = "0";
  env.LC_ALL = "C";
  return env;
};

interface GitResult {
  stdout: string;
  stderr: string;
  code: number;
}

function runGit(cwd: string, args: string[]): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["-c", "core.fsmonitor=false", ...args],
      { cwd, env: gitEnvironment(), timeout: 5000, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        if (!error) return resolve({ stdout, stderr, code: 0 });
        if (typeof error.code === "number" && !error.killed && !error.signal) {
          return resolve({ stdout, stderr, code: error.code });
        }
        reject(error);
      },
    );
  });
}

function missing(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR")
  );
}

async function existingDirectory(directory: string): Promise<string> {
  for (;;) {
    try {
      if ((await stat(directory)).isDirectory()) return directory;
    } catch (error) {
      if (!missing(error)) throw error;
    }
    const parent = path.dirname(directory);
    if (parent === directory) throw new Error(`No existing directory for ${directory}`);
    directory = parent;
  }
}

function gitFailure(command: string, result: GitResult): Error {
  return new Error(`git ${command} failed (${result.code}): ${result.stderr.trim()}`);
}

export async function getGitContextState(uri: string, checkNew: boolean): Promise<GitContextState> {
  const filename = fileURLToPath(uri);
  const cwd = await existingDirectory(path.dirname(filename));
  const relative = path.relative(cwd, filename);
  let ignored: GitResult;
  try {
    ignored = await runGit(cwd, [
      "check-ignore",
      "--no-index",
      "--",
      `./${relative.split(path.sep).join("/")}`,
    ]);
  } catch (error) {
    if (missing(error)) return "unavailable";
    throw error;
  }
  if (
    ignored.code === 128 &&
    (/^fatal: not a git repository \(or any of the parent directories\): \.git\s*$/.test(
      ignored.stderr,
    ) ||
      /^fatal: not a git repository \(or any parent up to mount point [^\r\n]+\)\r?\nStopping at filesystem boundary \(GIT_DISCOVERY_ACROSS_FILESYSTEM not set\)\.\s*$/.test(
        ignored.stderr,
      ))
  ) {
    return "unavailable";
  }
  if (ignored.stderr.trim() || (ignored.code !== 0 && ignored.code !== 1)) {
    throw gitFailure("check-ignore", ignored);
  }
  if (ignored.code === 0) return "ignored";
  if (!checkNew) return "existing";

  const status = await runGit(cwd, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--ignore-submodules=all",
    "--no-renames",
    "--",
    `:(literal)${relative}`,
  ]);
  if (status.code !== 0 || status.stderr.trim()) throw gitFailure("status", status);
  const entries = status.stdout.split("\0");
  if (entries.some((entry) => entry.slice(0, 2) === "??" || entry.slice(0, 2).includes("A"))) {
    return "new";
  }
  if (status.stdout) return "existing";
  try {
    await stat(filename);
    return "existing";
  } catch (error) {
    if (missing(error)) return "new";
    throw error;
  }
}
