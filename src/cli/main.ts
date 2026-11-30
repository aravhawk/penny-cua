#!/usr/bin/env node
import { ConfigError } from "../config/load.js";
import { explainError } from "../util/errors.js";
import { createProgram } from "./program.js";

try {
  await createProgram().parseAsync(process.argv);
} catch (err) {
  const { message, fix } = explainError(err);
  console.error(`penny-cua: ${message}`);
  if (fix) console.error(`  fix: ${fix}`);
  process.exitCode = err instanceof ConfigError ? 2 : 1;
}
