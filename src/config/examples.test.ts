import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadConfig } from "./load.js";

const dir = fileURLToPath(new URL("../../examples", import.meta.url));

describe("examples", () => {
  for (const name of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
    it(`${name} is a valid config`, () => {
      const { config } = loadConfig({ file: join(dir, name), home: "/tmp/penny-examples" });
      expect(config.defaultAgent).toBeTruthy();
    });
  }
});
