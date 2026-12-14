import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { paths } from "../../config/paths.js";
import { serviceEnv } from "./service.js";

const loaded = (home: string, location?: string) => {
  const p = paths(home);
  return { paths: p, location: location ?? p.config };
};

const saved = process.env["PENNY_CUA_HOME"];
afterEach(() => {
  if (saved === undefined) delete process.env["PENNY_CUA_HOME"];
  else process.env["PENNY_CUA_HOME"] = saved;
});

describe("serviceEnv", () => {
  it("adds nothing for the default home and config", () => {
    delete process.env["PENNY_CUA_HOME"];
    expect(serviceEnv(loaded(join(homedir(), ".penny-cua")))).toEqual({});
  });

  it("pins a home that came from PENNY_CUA_HOME, which the service manager does not inherit", () => {
    process.env["PENNY_CUA_HOME"] = "/data/penny";
    expect(serviceEnv(loaded("/data/penny"))).toEqual({ PENNY_CUA_HOME: "/data/penny" });
  });

  it("pins a custom config file and makes relative paths absolute", () => {
    delete process.env["PENNY_CUA_HOME"];
    expect(serviceEnv(loaded("state", "conf/penny.json"))).toEqual({ PENNY_CUA_HOME: resolve("state"), PENNY_CUA_CONFIG: resolve("conf/penny.json") });
  });
});
