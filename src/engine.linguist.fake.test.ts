import { afterAll, describe, expect, test } from "bun:test";
import { GhError, readBaseAttributeFiles, review, type Deps, type GhFn, type ReviewOutput } from "./engine";
import { requestPromptText, type ProviderAdapter, type ProviderAuth, type ProviderRequest, type ProviderResult } from "./providers/types";
import { commit, emptyRepo, removeTempRepos } from "../test/support/temp-repo";
import { explicitConfig } from "./test-config";

/**
 * `review.linguist_exclude` against a fake GitHub and provider. These tests build real git
 * repositories, so they live apart from `engine.fake.test.ts`, which the CLI benchmark times.
 */

afterAll(removeTempRepos);

/** Answers every call with the review below and records what the engine asked for. */
class FakeProvider implements ProviderAdapter {
  readonly name = "fake";
  readonly requests: ProviderRequest[] = [];
  auth: ProviderAuth | undefined;
  preflight() {}
  modelLabel() {
    return "Fake Model 1 via Fake CLI 0.1";
  }
  leaksSecret() {
    return false;
  }
  async run(request: ProviderRequest): Promise<ProviderResult> {
    this.requests.push(request);
    const structuredOutput: ReviewOutput = {
      files_reviewed: ["src/n.ts"],
      files_skipped: [],
      findings: [],
      thread_replies: [],
      summary: "ok",
    };
    return { costUsd: 0, turns: 1, durationMs: 1, terminalReason: "success", isError: false, raw: {}, structuredOutput };
  }
}

type PrFile = { filename: string; additions: number; deletions: number; patch: string };

const b64 = (t: string) => JSON.stringify({ type: "file", encoding: "base64", content: Buffer.from(t).toString("base64") });

/** A GitHub with one pull request whose base commit is `base`; `answer` serves the base's files and tree first. */
function fakeGh(base: string, files: PrFile[], answer: (line: string) => string | undefined, calls: string[] = []): GhFn {
  return (args) => {
    const line = args.join(" ");
    calls.push(line);
    const answered = answer(line);
    if (answered !== undefined) return answered;
    if (line.includes("contents/")) throw new GhError("gh: Not Found (HTTP 404)", 404, "Not Found");
    if (line.startsWith("api repos/o/r/pulls/7 ")) return base;
    if (line.startsWith("pr view"))
      return JSON.stringify({ headRefOid: "head1234567", baseRefName: "main", title: "t", body: "b", author: { login: "u" } });
    if (line.includes("/pulls/7/files")) return files.map((f) => JSON.stringify(f)).join("\n");
    if (line.includes("/pulls/7/reviews") && !args.includes("POST")) return "";
    if (line.includes("-X POST repos/o/r/pulls/7/reviews")) return "{}";
    throw new Error(`unexpected gh call: ${line}`);
  };
}

const changed = (filename: string): PrFile => ({ filename, additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-1\n+2" });

describe("linguist marks come from the base commit", () => {
  /** A pull request that changes `gen/a.js` and `src/n.ts`, whose base marks `gen/**` generated; `settings` is the base's `.wachiman.yml`. */
  async function markedRun(settings: string | null) {
    // The checkout holds the base commit too, and still only the base's attribute files, read through the API, count.
    const dir = emptyRepo();
    const base = commit(dir, { ".gitattributes": "gen/** linguist-generated\n", "gen/a.js": "1\n", "src/n.ts": "1\n" }, "base");
    commit(
      dir,
      { ".gitattributes": "gen/** linguist-generated\nsrc/n.ts linguist-generated\n", "gen/a.js": "2\n", "src/n.ts": "2\n" },
      "head",
    );
    const calls: string[] = [];
    const gh = fakeGh(
      base,
      [changed("gen/a.js"), changed("src/n.ts")],
      (line) => {
        if (line.includes(`git/trees/${base}?recursive=1`))
          return JSON.stringify({ truncated: false, tree: [{ path: ".gitattributes", type: "blob" }] });
        if (line.includes(`contents/.gitattributes?ref=${base}`)) return b64("gen/** linguist-generated\n");
        if (settings !== null && line.includes(`contents/.wachiman.yml?ref=${base}`)) return b64(settings);
        return undefined;
      },
      calls,
    );
    const provider = new FakeProvider();
    const logs: string[] = [];
    const deps: Deps = { gh, provider, config: explicitConfig({}), repoDir: dir, log: (l) => void logs.push(l), warn: () => {} };
    await review(deps, "o/r", 7, []);
    return { prompt: requestPromptText(provider.requests[0]), logs, calls };
  }

  test("with review.linguist_exclude on, a file the base marks generated is not reviewed, and a mark the pull request adds is ignored", async () => {
    const { prompt, logs } = await markedRun("review:\n  linguist_exclude: true\n");
    expect(prompt).toContain("src/n.ts");
    expect(prompt).not.toContain("gen/a.js");
    expect(logs).toContain("1 file(s) are marked linguist-generated or linguist-vendored at the base commit and are not reviewed.");
  });

  test("off by default: with no setting, or linguist_exclude: false, every file is reviewed and no attribute file is read", async () => {
    for (const settings of [null, "review:\n  linguist_exclude: false\n"]) {
      const { prompt, logs, calls } = await markedRun(settings);
      expect(prompt).toContain("src/n.ts");
      expect(prompt).toContain("gen/a.js");
      expect(logs.some((l) => l.includes("linguist"))).toBe(false);
      expect(calls.some((c) => c.includes("git/trees/") || c.includes("contents/.gitattributes"))).toBe(false);
    }
  });

  test("with the setting on, the base's attribute files come through the API, nested ones too", async () => {
    const dir = emptyRepo();
    commit(dir, { "src/n.ts": "1\n", "gen/a.js": "1\n" }, "head only");
    const missingBase = "1".repeat(40);
    const gh = fakeGh(missingBase, [changed("gen/a.js"), changed("src/n.ts"), changed("my dir/#x/z.js")], (line) => {
      if (line.includes(`git/trees/${missingBase}?recursive=1`)) {
        return JSON.stringify({
          truncated: false,
          tree: [
            { path: "a.txt", type: "blob" },
            { path: ".gitattributes", type: "blob" },
            { path: "my dir/#x/.gitattributes", type: "blob" },
            { path: "docs", type: "tree" },
          ],
        });
      }
      if (line.includes("contents/.gitattributes?ref=")) return b64("gen/** linguist-generated\n");
      if (line.includes("contents/my%20dir/%23x/.gitattributes?ref=")) return b64("z.js linguist-generated\n");
      if (line.includes("contents/.wachiman.yml?ref=")) return b64("review:\n  linguist_exclude: true\n");
      return undefined;
    });
    const provider = new FakeProvider();
    const logs: string[] = [];
    await review({ gh, provider, config: explicitConfig({}), repoDir: dir, log: (l) => void logs.push(l), warn: () => {} }, "o/r", 7, []);
    const prompt = requestPromptText(provider.requests[0]);
    expect(prompt).toContain("src/n.ts");
    expect(prompt).not.toContain("gen/a.js");
    expect(prompt).not.toContain("z.js");
    expect(logs).toContain("2 file(s) are marked linguist-generated or linguist-vendored at the base commit and are not reviewed.");
  });
  test("readBaseAttributeFiles: a truncated tree leaves the root file, and a failing read throws for the caller to fail open", () => {
    const logs: string[] = [];
    const calls: string[] = [];
    const gh: GhFn = (args) => {
      const line = args.join(" ");
      calls.push(line);
      if (line.includes("git/trees/")) return JSON.stringify({ truncated: true, tree: [] });
      return JSON.stringify({ type: "file", encoding: "base64", content: Buffer.from("a linguist-vendored\n").toString("base64") });
    };
    expect(readBaseAttributeFiles(gh, "o/r", "a".repeat(40), (l) => logs.push(l))).toEqual([
      { path: ".gitattributes", content: "a linguist-vendored\n" },
    ]);
    expect(calls.filter((c) => c.includes("/contents/")).length).toBe(1);
    expect(logs.length).toBe(1);
    const boom: GhFn = () => {
      throw new GhError("gh: boom (HTTP 502)", 502, "boom");
    };
    expect(() => readBaseAttributeFiles(boom, "o/r", "a".repeat(40), () => {})).toThrow();
  });
});
