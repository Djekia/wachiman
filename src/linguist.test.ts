import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { commit, emptyRepo, git, removeTempRepos } from "../test/support/temp-repo";
import { gitSupportsAttrSource, linguistExcluded, parseCheckAttr } from "./linguist";

afterAll(removeTempRepos);

/** A `git` ahead on PATH that records each call's arguments and whether a token reached it, then runs the real git. */
function withGitShim<T>(run: (calls: () => string[]) => T): T {
  const real = Bun.which("git") ?? "git";
  const dir = join(tmpdir(), `wachiman-git-shim-${process.pid}`);
  const logFile = join(dir, "calls.log");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "git"),
    `#!/bin/sh\necho "token=\${GH_TOKEN:-}\${GITHUB_TOKEN:-}|config=\${GIT_CONFIG_COUNT:-} $*" >> "${logFile}"\nexec "${real}" "$@"\n`,
  );
  chmodSync(join(dir, "git"), 0o755);
  const saved = { PATH: process.env.PATH, GH_TOKEN: process.env.GH_TOKEN, GITHUB_TOKEN: process.env.GITHUB_TOKEN };
  process.env.PATH = `${dir}:${saved.PATH ?? ""}`;
  process.env.GH_TOKEN = "secret-token-value";
  process.env.GITHUB_TOKEN = "secret-token-value";
  try {
    // No log file means git was never called.
    return run(() => (existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n") : []));
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

const BASE_ATTRIBUTES = [
  "gen/** linguist-generated",
  "vendor/** linguist-vendored",
  "keep/** linguist-generated=false",
  "plain/** linguist-vendored=false",
  "",
].join("\n");

/**
 * A base commit whose `.gitattributes` marks `gen/**` generated and `vendor/**` vendored (and
 * switches both marks off for `keep/**` and `plain/**`), and a head that changes a file in each,
 * a normal file, and adds its own `.gitattributes` line marking the normal file generated.
 */
function fixture() {
  const dir = emptyRepo("wachiman-linguist-");
  const files = {
    "gen/a.js": "1\n",
    "vendor/b.js": "1\n",
    "keep/c.js": "1\n",
    "plain/d.js": "1\n",
    "src/n.ts": "1\n",
    "nested/x.txt": "1\n",
  };
  const base = commit(dir, { ".gitattributes": BASE_ATTRIBUTES, ...files }, "base");
  git(dir, "switch", "-q", "-c", "feat");
  const head = commit(
    dir,
    {
      ".gitattributes": `${BASE_ATTRIBUTES}src/n.ts linguist-generated\nnested/** linguist-vendored\n`,
      "gen/a.js": "2\n",
      "vendor/b.js": "2\n",
      "keep/c.js": "2\n",
      "plain/d.js": "2\n",
      "src/n.ts": "2\n",
      "nested/x.txt": "2\n",
    },
    "head",
  );
  const paths = ["gen/a.js", "vendor/b.js", "keep/c.js", "plain/d.js", "src/n.ts", "nested/x.txt", ".gitattributes"];
  return { dir, base, head, paths };
}

describe("linguist exclusion from the base commit", () => {
  test("AC11: generated and vendored files are excluded", () => {
    const f = fixture();
    const logs: string[] = [];
    const excluded = linguistExcluded(f.paths, { repoDir: f.dir, baseSha: f.base, log: (l) => logs.push(l) });
    expect([...excluded].sort()).toEqual(["gen/a.js", "vendor/b.js"]);
    expect(logs).toEqual(["2 file(s) are marked linguist-generated or linguist-vendored at the base commit and are not reviewed."]);
  });

  test("AC12: marks the head adds for its own files are never read", () => {
    const f = fixture();
    const excluded = linguistExcluded(f.paths, { repoDir: f.dir, baseSha: f.base, log: () => {} });
    expect(excluded.has("src/n.ts")).toBe(false);
    expect(excluded.has("nested/x.txt")).toBe(false);
    // Read from the head instead, the same call would exclude them: the base is what keeps them reviewed.
    const fromHead = linguistExcluded(f.paths, { repoDir: f.dir, baseSha: f.head, log: () => {} });
    expect(fromHead.has("src/n.ts")).toBe(true);
  });

  test("AC16: a local range reads the marks at its merge-base, never fetching", () => {
    const f = fixture();
    const mergeBase = git(f.dir, "merge-base", "main", "feat").trim();
    expect(mergeBase).toBe(f.base);
    const excluded = linguistExcluded(f.paths, { repoDir: f.dir, baseSha: mergeBase, log: () => {} });
    expect([...excluded].sort()).toEqual(["gen/a.js", "vendor/b.js"]);
  });

  test("run from a subdirectory, repository-root-relative paths still match", () => {
    const f = fixture();
    const excluded = linguistExcluded(f.paths, { repoDir: join(f.dir, "src"), baseSha: f.base, log: () => {} });
    expect([...excluded].sort()).toEqual(["gen/a.js", "vendor/b.js"]);
  });

  test("a root-commit range (the empty tree as base) excludes nothing and logs nothing", () => {
    const f = fixture();
    const tree = git(f.dir, "hash-object", "-t", "tree", "/dev/null").trim();
    const logs: string[] = [];
    expect(linguistExcluded(f.paths, { repoDir: f.dir, baseSha: tree, log: (l) => logs.push(l) }).size).toBe(0);
    expect(logs).toEqual([]);
  });

  test("a pull request run is answered from the base's attribute files alone, with no fetch and no token in any git", () => {
    const f = fixture();
    const logs: string[] = [];
    const reads: number[] = [];
    withGitShim((calls) => {
      const excluded = linguistExcluded(f.paths, {
        repoDir: f.dir,
        baseSha: "1".repeat(40),
        readBaseAttributes: () => {
          reads.push(1);
          return [
            { path: ".gitattributes", content: BASE_ATTRIBUTES },
            { path: "nested/.gitattributes", content: "x.txt linguist-vendored\n" },
          ];
        },
        log: (l) => logs.push(l),
      });
      expect([...excluded].sort()).toEqual(["gen/a.js", "nested/x.txt", "vendor/b.js"]);
      const all = calls();
      expect(all.some((c) => c.includes(" fetch "))).toBe(false);
      expect(all.filter((c) => c.includes(" check-attr ")).length).toBe(1);
      expect(all.every((c) => c.startsWith("token=|config= "))).toBe(true);
    });
    expect(reads).toEqual([1]);
    expect(logs).toEqual(["3 file(s) are marked linguist-generated or linguist-vendored at the base commit and are not reviewed."]);
  });

  test("given the base's attribute files, the clone is never asked, even when it holds the base", () => {
    const f = fixture();
    withGitShim((calls) => {
      const excluded = linguistExcluded(f.paths, {
        repoDir: f.dir,
        baseSha: f.base,
        readBaseAttributes: () => [{ path: ".gitattributes", content: "src/** linguist-generated\n" }],
        log: () => {},
      });
      // The files say `src/**`; the clone's base would have said `gen/**` and `vendor/**`.
      expect([...excluded]).toEqual(["src/n.ts"]);
      expect(calls().some((c) => c.includes(" cat-file ") || c.includes("--source"))).toBe(false);
    });
  });

  test("a failing attribute read fails open with one line", () => {
    const f = fixture();
    const logs: string[] = [];
    const excluded = linguistExcluded(f.paths, {
      repoDir: f.dir,
      baseSha: "1".repeat(40),
      readBaseAttributes: () => {
        throw new Error("HTTP 502");
      },
      log: (l) => logs.push(l),
    });
    expect(excluded.size).toBe(0);
    expect(logs).toEqual(["linguist-generated and linguist-vendored are not applied: Error: HTTP 502."]);
  });

  test("a base missing from the clone with no attribute files makes no throwaway repository", () => {
    const f = fixture();
    const logs: string[] = [];
    withGitShim((calls) => {
      const excluded = linguistExcluded(f.paths, {
        repoDir: f.dir,
        baseSha: "1".repeat(40),
        readBaseAttributes: () => [],
        log: (l) => logs.push(l),
      });
      expect(excluded.size).toBe(0);
      expect(calls().some((c) => c.includes(" init ") || c.includes(" check-attr "))).toBe(false);
    });
    expect(logs).toEqual([]);
  });

  test("a local run asks git twice: the base's type, then one check-attr; the version only when check-attr fails", () => {
    const f = fixture();
    withGitShim((calls) => {
      linguistExcluded(f.paths, { repoDir: f.dir, baseSha: f.base, log: () => {} });
      const all = calls();
      expect(all.length).toBe(2);
      expect(all[0]).toContain(" cat-file -t ");
      expect(all[1]).toContain(` check-attr --source=${f.base} `);
    });
  });

  test("a base commit that is not in the clone excludes nothing and logs one line", () => {
    const f = fixture();
    const logs: string[] = [];
    const excluded = linguistExcluded(f.paths, { repoDir: f.dir, baseSha: "1".repeat(40), log: (l) => logs.push(l) });
    expect(excluded.size).toBe(0);
    expect(logs).toEqual([
      `linguist-generated and linguist-vendored are not applied: the base commit ${"1".repeat(7)} is not in the clone.`,
    ]);
  });

  test("paths with spaces and glob characters match, and an empty path list excludes nothing", () => {
    const dir = emptyRepo("wachiman-linguist-odd-");
    const base = commit(dir, { ".gitattributes": "gen/** linguist-generated\n", "gen/a b.js": "1\n", "gen/[x].js": "1\n" }, "base");
    expect([...linguistExcluded(["gen/a b.js", "gen/[x].js", "z"], { repoDir: dir, baseSha: base, log: () => {} })].sort()).toEqual([
      "gen/[x].js",
      "gen/a b.js",
    ]);
    expect(linguistExcluded([], { repoDir: dir, baseSha: base, log: () => {} }).size).toBe(0);
  });

  test("on a git older than 2.40 the failed check-attr is explained by the version, and nothing is excluded", () => {
    const f = fixture();
    const real = Bun.which("git") ?? "git";
    const dir = join(tmpdir(), `wachiman-old-git-${process.pid}`);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    // Answers like git 2.39: no `--source` for check-attr; everything else is the real git.
    writeFileSync(
      join(dir, "git"),
      `#!/bin/sh\nfor a in "$@"; do\n  [ "$a" = "--version" ] && { echo "git version 2.39.5"; exit 0; }\n  [ "$a" = "check-attr" ] && { echo "error: unknown option source" >&2; exit 129; }\ndone\nexec "${real}" "$@"\n`,
    );
    chmodSync(join(dir, "git"), 0o755);
    const saved = process.env.PATH;
    process.env.PATH = `${dir}:${saved ?? ""}`;
    const logs: string[] = [];
    try {
      expect(linguistExcluded(f.paths, { repoDir: f.dir, baseSha: f.base, log: (l) => logs.push(l) }).size).toBe(0);
    } finally {
      process.env.PATH = saved;
      rmSync(dir, { recursive: true, force: true });
    }
    expect(logs).toEqual([
      "linguist-generated and linguist-vendored are not applied: this git (git version 2.39.5) has no check-attr --source (2.40 or newer).",
    ]);
  });
});

describe("helpers", () => {
  test("git older than 2.40 has no check-attr --source", () => {
    expect(gitSupportsAttrSource("git version 2.39.5")).toBe(false);
    expect(gitSupportsAttrSource("git version 2.40.0")).toBe(true);
    expect(gitSupportsAttrSource("git version 2.54.0 (Apple Git-157)")).toBe(true);
    expect(gitSupportsAttrSource("git version 3.0.0")).toBe(true);
    expect(gitSupportsAttrSource("not git")).toBe(false);
  });

  test("check-attr output: set and true count; false, unset and unspecified do not", () => {
    const out = [
      "a",
      "linguist-generated",
      "set",
      "a",
      "linguist-vendored",
      "unspecified",
      "b",
      "linguist-generated",
      "true",
      "c",
      "linguist-generated",
      "false",
      "d",
      "linguist-vendored",
      "unset",
      "",
    ].join("\0");
    expect([...parseCheckAttr(out)].sort()).toEqual(["a", "b"]);
  });
});
