import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseModelIds } from "../../scripts/model-ids.mjs";
import { MODELS } from "./models";

const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");

describe("parseModelIds", () => {
  it("reads the same ids from the text of models.ts as importing it gives", () => {
    expect(parseModelIds(read("./models.ts"))).toEqual([...new Set(Object.values(MODELS))]);
  });

  it("ignores ids that only appear in comments", () => {
    const source = `export const MODELS = {\n  /** was "claude-old", gone */\n  A: "claude-a-1", // not "claude-b"\n} as const;`;
    expect(parseModelIds(source)).toEqual(["claude-a-1"]);
  });

  it.each([
    ["no MODELS block", `export const OTHER = {} as const;`],
    [
      "an old copy left in a comment",
      `/* export const MODELS = { A: "claude-old" } as const; */\nexport const MODELS = { A: "claude-new" } as const;`,
    ],
    ["an empty block", `export const MODELS = {} as const;`],
    ["an expression", `export const MODELS = { A: process.env.HOME } as const;`],
    ["a spread", `export const MODELS = { ...others } as const;`],
    ["an id that is not a Claude model", `export const MODELS = { A: "gpt-4" } as const;`],
  ])("throws on %s", (_name, source) => {
    expect(() => parseModelIds(source)).toThrow();
  });
});

describe("model liveness keeps the API key away from a pull request's code", () => {
  const workflow = read("../../.github/workflows/model-liveness.yml");
  const checker = read("../../scripts/check-models.mts");

  it("checks out the base branch, and only ever writes the PR's file outside the repo", () => {
    expect(workflow).toContain("ref: ${{ github.event.pull_request.base.sha || github.sha }}");
    expect(workflow).toContain('> "$RUNNER_TEMP/pr-models.txt"');
    expect(workflow).not.toMatch(/git checkout/);
  });

  it("restores no cache, which the PR's own CI run could have written", () => {
    expect(workflow).not.toMatch(/^\s*cache:/m);
    expect(workflow).toContain("package-manager-cache: false");
  });

  it("does not import models.ts in the checker", () => {
    expect(checker).not.toMatch(/^import[^\n]*\/models(\.js|\.ts)?["']/m);
    expect(checker).not.toMatch(/(import|require)\([^\n]*models/);
  });
});
