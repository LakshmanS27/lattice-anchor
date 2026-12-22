import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parsePolicy } from "../../src/policy/policy.js";

const error = (text: string) => {
  try {
    parsePolicy(text, "p.yaml");
  } catch (e) {
    return (e as Error).message;
  }
  return "accepted";
};
describe("policy file", () => {
  it.each([
    ["version: 1\nsession: {}\nshel: deny", /^p\.yaml:3:1: shel: unknown setting/],
    ["version: 2\nsession: {}", /^p\.yaml:1:10: version/],
    ["version: 1\nsession: {}\nshell: allow", /^p\.yaml:3:8: shell/],
    ["version: 1\nsession: {}\nsession: {}", /^p\.yaml:3:/],
    ["version: 1\nsession: { postgres: { tables: ['a; drop'] } }", /p\.yaml:2:.*schema\.table/],
    ["version: 1\nsession: { github: { repos: ['a/../b'] } }", /p\.yaml:2:/],
    ["version: 1\nsession: { filesystem: { roots: { src: { path: x, access: write } } } }", /p\.yaml:2:.*access/],
    ["version: 1\nsession: {}\nagents: { a: { filesystem: { acess: read } } }", /acess: unknown setting/],
    ["version: 1\nsession: { ttl: forever }", /ttl/],
    ["", /policy|version/],
    ["[1, 2]", /p\.yaml/],
    ["version: 1\nsession: {}\non_compact: { drop: ['*'] }", /drop/],
    [`version: 1\na: &a [x]\nb: [${"*a,".repeat(50)}]`, /./],
  ])("explains what is wrong: %s", (text, want) => expect(error(text)).toMatch(want));
  it("denies by default", () => {
    expect(parsePolicy("version: 1\nsession: {}")).toMatchObject({
      shell: "deny",
      web: "deny",
      agents: {},
      session: { filesystem: "none", postgres: "none", github: "none" },
    });
  });
});

describe("example policies", () => {
  it.each(["files-only", "files-and-database", "custom-server"])("%s.yaml is valid", (n) => {
    const file = `examples/${n}.yaml`;
    expect(() => parsePolicy(readFileSync(file, "utf8"), file)).not.toThrow();
  });
});
