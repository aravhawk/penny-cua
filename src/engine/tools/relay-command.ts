import type { RelayCommand } from "../deps.js";
import { selfCommand } from "../../util/self.js";

/** Command that launches `penny-cua tools-mcp` from the CLI entry next to this package (dist or source). */
export function defaultRelayCommand(): RelayCommand {
  return selfCommand(["tools-mcp"]);
}
