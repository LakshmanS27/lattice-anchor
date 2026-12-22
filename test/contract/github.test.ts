import { existsSync, readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { UpstreamTool } from "../../src/adapters/types.js";
import { type Rig, rig } from "../helpers.js";

const TOOLS: UpstreamTool[] = JSON.parse(readFileSync("test/fixtures/github-tools-2.4.1.json", "utf8"));
const policy = "version: 1\nsession: { github: { repos: [Octo/Hello], access: read-write } }\nagents: { reviewer: { github: { access: read } } }\n";

/** Real tool definitions, with a stand-in that records calls instead of contacting GitHub. */
describe("GitHub", () => {
  let r: Rig;
  const sent: { name: string; args: Record<string, unknown> }[] = [];
  beforeAll(async () => {
    r = await rig({
      policy,
      connect: async () => ({
        tools: () => TOOLS,
        call: async (name, args) => {
          sent.push({ name, args });
          return { content: [{ type: "text", text: "done" }] };
        },
        close: async () => {},
      }),
    });
    r.start();
  });
  afterAll(() => r.broker.close());

  it("replaces owner and repo with a handle on every tool, and offers nothing that can name another repository", () => {
    const list = r.broker.listTools({ kind: "session" }).filter((t) => t.name.startsWith("github_"));
    expect(list.length).toBeGreaterThan(15);
    for (const t of list) {
      expect(
        Object.keys(t.inputSchema.properties ?? {}).filter((k) => /owner|org/i.test(k) || (k !== "repo" && /repo/i.test(k))),
        t.name,
      ).toEqual([]);
      expect(t.name).not.toMatch(/search|fork|create_repository|merge/);
    }
  });
  it("sends the right repository and blocks redirects", async () => {
    const repo = r.handles()["octo/hello"];
    expect((await r.call("github_list_issues", { repo })).ok).toBe(true);
    expect(sent.at(-1)).toEqual({ name: "list_issues", args: { owner: "octo", repo: "hello" } });
    expect((await r.call("github_create_or_update_file", { repo, path: "a/b.md", branch: "x/y", message: "see ../z", content: "import '../a'" })).ok).toBe(
      true,
    );
    const before = sent.length;
    for (const [tool, args] of [
      ["github_list_issues", { repo, owner: "evil" }],
      ["github_list_issues", { repo: "evil/repo" }],
      ["github_issue_write", { repo, method: "create", title: "t", parent_owner: "evil", parent_repo: "x", parent_issue_number: 1 }],
      ["github_create_pull_request", { repo, title: "t", head: "evil:main", base: "main" }],
      ["github_search_code", { query: "repo:evil/x token" }],
      ["github_fork_repository", { repo }],
      ["github_get_release_by_tag", { repo, tag: "../../../../victim/private/releases/tags/v1" }],
      ["github_get_commit", { repo, sha: "..%2f..%2fvictim" }],
      ["github_push_files", { repo, branch: "b", message: "m", files: [{ path: "../../x", content: "x" }] }],
    ] as const)
      expect((await r.call(tool, args)).ok, tool).toBe(false);
    expect(sent.length).toBe(before);
  });
  it("gives a reviewer reads only", async () => {
    r.spawn("reviewer", "kid");
    const repo = r.handles("kid")["octo/hello"];
    expect((await r.call("github_get_file_contents", { repo, path: "README.md" }, "kid")).ok).toBe(true);
    expect((await r.call("github_issue_write", { repo, method: "create", title: "t" }, "kid")).ok).toBe(false);
  });
});

const real = process.env.LATTICE_GITHUB_MCP ?? "";
it.skipIf(!existsSync(real))("the real GitHub server still offers the tools we rely on", async () => {
  const p = `${policy}servers: { github: { command: "${real}", args: [stdio], env: { GITHUB_PERSONAL_ACCESS_TOKEN: not-a-real-token } } }\n`;
  const r = await rig({ policy: p });
  r.start();
  expect(r.broker.problems).toEqual([]);
  expect(r.broker.listTools({ kind: "session" }).filter((t) => t.name.startsWith("github_")).length).toBeGreaterThan(15);
  await r.broker.close();
});
