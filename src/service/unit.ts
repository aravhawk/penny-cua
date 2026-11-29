export const SERVICE_NAME = "penny-cua";
export const LAUNCHD_LABEL = "ai.penny-cua";

export interface UnitSpec {
  /** Absolute node binary and the CLI entry it runs. */
  node: string;
  cli: string;
  /** Arguments after `serve`. */
  serveArgs: string[];
  /** PATH captured at install time: service managers start with a minimal one that lacks npm and nvm bins. */
  path: string;
  home: string;
  /** Extra environment (PENNY_CUA_HOME, PENNY_CUA_CONFIG) when not at the defaults. */
  env: Record<string, string>;
  logFile: string;
}

const quoteSystemd = (value: string): string => (/[\s"'\\$%]/.test(value) ? `"${value.replace(/(["\\])/g, "\\$1").replace(/%/g, "%%").replace(/\$/g, "$$$$")}"` : value);
const escapeXml = (value: string): string => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** systemd user unit: restarts after crashes and update exits, stops gracefully so running tasks resume. */
export function systemdUnit(spec: UnitSpec): string {
  const env = { PATH: spec.path, ...spec.env };
  const exec = [spec.node, spec.cli, "serve", ...spec.serveArgs].map(quoteSystemd).join(" ");
  return [
    "[Unit]",
    "Description=penny-cua computer-use agent",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${exec}`,
    ...Object.entries(env).map(([key, value]) => `Environment=${quoteSystemd(`${key}=${value}`)}`),
    "EnvironmentFile=-%h/.penny-cua/service.env",
    "Restart=on-failure",
    "RestartSec=5",
    "TimeoutStopSec=30",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

/** launchd agent: starts at login, restarts on crashes and on the non-zero exit an update uses. */
export function launchdPlist(spec: UnitSpec): string {
  const env = { PATH: spec.path, HOME: spec.home, ...spec.env };
  const args = [spec.node, spec.cli, "serve", ...spec.serveArgs];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    `  <key>Label</key><string>${LAUNCHD_LABEL}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...args.map((arg) => `    <string>${escapeXml(arg)}</string>`),
    "  </array>",
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    ...Object.entries(env).map(([key, value]) => `    <key>${escapeXml(key)}</key><string>${escapeXml(value)}</string>`),
    "  </dict>",
    "  <key>RunAtLoad</key><true/>",
    "  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>",
    "  <key>ThrottleInterval</key><integer>5</integer>",
    "  <key>ExitTimeOut</key><integer>30</integer>",
    `  <key>StandardOutPath</key><string>${escapeXml(spec.logFile)}</string>`,
    `  <key>StandardErrorPath</key><string>${escapeXml(spec.logFile)}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}
