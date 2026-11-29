import { describe, expect, it } from "vitest";
import { buildAgentEnv } from "./env.js";

describe("buildAgentEnv", () => {
  it("passes only allowlisted variables and never PENNY_* ones", () => {
    const env = buildAgentEnv(
      { EXTRA: "1" },
      { PATH: "/bin", HOME: "/home/u", LC_ALL: "C", PENNY_CUA_VAULT_PASSPHRASE: "pw", PENNY_TOOLS_TOKEN: "t", AWS_SECRET_ACCESS_KEY: "k", GITHUB_TOKEN: "g" },
    );
    expect(env).toEqual({ PATH: "/bin", HOME: "/home/u", LC_ALL: "C", EXTRA: "1" });
  });

  it("lets explicit agent env override the base", () => {
    expect(buildAgentEnv({ HOME: "/override" }, { HOME: "/home/u" })["HOME"]).toBe("/override");
  });
});
