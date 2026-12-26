import { join } from "node:path";
import { expect, it } from "vitest";
import { configSchema } from "../config/schema.js";
import { resolveAgentDesktop } from "./binary.js";
import { planLaunch } from "./launch.js";

it.each([".", "..", " ../ "])("rejects a profile that resolves to a directory marker (%s)", (profile) => {
  const config = configSchema.parse({ browser: { stealth: false } });
  expect(() => planLaunch(config, { prompt: "test", profile }, {
    profilesDir: join("home", "profiles"),
    session: "test",
    mode: { headless: true, env: {}, reason: "test" },
  })).toThrow(/profile/i);
});

it("does not substitute the bundled desktop adapter for an unavailable custom command", () => {
  const config = configSchema.parse({ desktop: { command: join(process.execPath, "nonexistent-adapter") } });
  expect(resolveAgentDesktop(config)).toBeUndefined();
});
