import { pathToFileURL } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({ execFile: vi.fn(), stat: vi.fn() }));
vi.mock("node:child_process", () => ({ execFile: mocks.execFile }));
vi.mock("node:fs/promises", () => ({ stat: mocks.stat }));

import { getGitContextState } from "../../src/context/git";

const filename = "/workspace/nested/file.txt";
const uri = pathToFileURL(filename).href;
const failure = (code: string | number, extra: object = {}) =>
  Object.assign(new Error(`failure ${code}`), { code, ...extra });
const result = (code: number, stdout = "", stderr = "") => ({ code, stdout, stderr });

function gitResults(...results: Array<ReturnType<typeof result> | Error>) {
  mocks.execFile.mockImplementation((_command, _args, _options, callback) => {
    const next = results.shift();
    if (!next) throw new Error("Unexpected Git invocation");
    if (next instanceof Error) callback(next, "", "");
    else callback(next.code === 0 ? null : failure(next.code), next.stdout, next.stderr);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.stat.mockResolvedValue({ isDirectory: () => true });
});

describe("Git context state", () => {
  it("uses the nearest existing directory and sanitizes inherited Git configuration", async () => {
    mocks.stat
      .mockRejectedValueOnce(failure("ENOENT"))
      .mockResolvedValue({ isDirectory: () => true });
    gitResults(result(0));
    const previous = process.env.GIT_DIR;
    process.env.GIT_DIR = "/wrong/repository";
    try {
      expect(await getGitContextState(uri, true)).toBe("ignored");
      expect(mocks.execFile).toHaveBeenCalledOnce();
      const [command, args, options] = mocks.execFile.mock.calls[0];
      expect(command).toBe("git");
      expect(args).toEqual([
        "-c",
        "core.fsmonitor=false",
        "check-ignore",
        "--no-index",
        "--",
        "./nested/file.txt",
      ]);
      expect(options.cwd).toBe("/workspace");
      expect(options.env.GIT_DIR).toBeUndefined();
      expect(options.env.GIT_OPTIONAL_LOCKS).toBe("0");
      expect(options.env.LC_ALL).toBe("C");
    } finally {
      if (previous === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = previous;
    }
  });

  it("ascends past non-directories and ENOTDIR", async () => {
    mocks.stat
      .mockResolvedValueOnce({ isDirectory: () => false })
      .mockRejectedValueOnce(failure("ENOTDIR"));
    gitResults(result(1));
    expect(await getGitContextState(uri, false)).toBe("existing");
    expect(mocks.execFile.mock.calls[0][2].cwd).toBe("/");
  });

  it("propagates directory errors and reports when no directory exists", async () => {
    mocks.stat.mockRejectedValue(failure("EACCES"));
    await expect(getGitContextState(uri, false)).rejects.toMatchObject({ code: "EACCES" });
    mocks.stat.mockRejectedValue(failure("ENOENT"));
    await expect(getGitContextState(uri, false)).rejects.toThrow("No existing directory for /");
  });

  it("propagates filesystem errors without a missing-path code", async () => {
    for (const error of [new Error("filesystem failed"), "filesystem failed"]) {
      mocks.stat.mockRejectedValue(error);
      await expect(getGitContextState(uri, false)).rejects.toBe(error);
    }
  });

  it.each([
    "fatal: not a git repository (or any of the parent directories): .git\n",
    "fatal: not a git repository (or any parent up to mount point /mount)\nStopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).\n",
  ])("recognizes Git's non-repository diagnostic", async (stderr) => {
    gitResults(result(128, "", stderr));
    expect(await getGitContextState(uri, true)).toBe("unavailable");
  });

  it("treats a missing Git executable as unavailable and propagates execution errors", async () => {
    gitResults(failure("ENOENT"));
    expect(await getGitContextState(uri, true)).toBe("unavailable");
    for (const error of [
      failure("EACCES"),
      failure(1, { killed: true }),
      failure(1, { signal: "SIGTERM" }),
    ]) {
      gitResults(error);
      await expect(getGitContextState(uri, true)).rejects.toBe(error);
    }
  });

  it.each([
    result(2, "", "bad pattern\n"),
    result(1, "", "warning\n"),
    result(128, "", "fatal: another error\n"),
  ])("reports unexpected check-ignore failures", async (response) => {
    gitResults(response);
    await expect(getGitContextState(uri, true)).rejects.toThrow(
      `git check-ignore failed (${response.code}): ${response.stderr.trim()}`,
    );
  });

  it.each([
    ["?? file.txt\0", "new"],
    ["A  file.txt\0", "new"],
    [" A file.txt\0", "new"],
    [" M file.txt\0", "existing"],
  ])("classifies status entry %s as %s", async (stdout, expected) => {
    gitResults(result(1), result(0, stdout));
    expect(await getGitContextState(uri, true)).toBe(expected);
    expect(mocks.execFile.mock.calls[1][1]).toContain(":(literal)file.txt");
  });

  it("checks file existence when Git status is clean", async () => {
    gitResults(result(1), result(0));
    expect(await getGitContextState(uri, true)).toBe("existing");
    mocks.stat
      .mockResolvedValueOnce({ isDirectory: () => true })
      .mockRejectedValueOnce(failure("ENOENT"));
    gitResults(result(1), result(0));
    expect(await getGitContextState(uri, true)).toBe("new");
    mocks.stat
      .mockResolvedValueOnce({ isDirectory: () => true })
      .mockRejectedValueOnce(failure("EACCES"));
    gitResults(result(1), result(0));
    await expect(getGitContextState(uri, true)).rejects.toMatchObject({ code: "EACCES" });
  });

  it.each([result(2, "", "status failed"), result(0, "", "warning")])(
    "reports status errors",
    async (response) => {
      gitResults(result(1), response);
      await expect(getGitContextState(uri, true)).rejects.toThrow(
        `git status failed (${response.code}): ${response.stderr}`,
      );
    },
  );

  it("propagates status process errors", async () => {
    const error = failure("EACCES");
    gitResults(result(1), error);
    await expect(getGitContextState(uri, true)).rejects.toBe(error);
  });
});
