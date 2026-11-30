#!/usr/bin/env node
// A stand-in for link-cli (@stripe/link-cli). Behaviour comes from the JSON file named by FAKE_LINK_STATE;
// every call is appended to state.calls so tests can assert on argv and environment.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

const stateFile = process.env.FAKE_LINK_STATE;
const state = JSON.parse(readFileSync(stateFile, "utf8"));
const args = process.argv.slice(2);
const save = () => {
  const tmp = `${stateFile}.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(state));
  renameSync(tmp, stateFile);
};
const out = (value, code = 0) => {
  save();
  process.stdout.write(JSON.stringify(value));
  process.exit(code);
};
const fail = (code, message, exit = 1) => out({ code, message }, exit);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

state.calls ??= [];
state.calls.push({ args, authFile: process.env.LINK_AUTH_FILE, update: process.env.NO_UPDATE_NOTIFIER });

if (args[0] === "--version") {
  process.stdout.write("1.6.0\n");
  process.exit(0);
}
const [group, action] = args;
const sr = () => (state.spendRequest ??= { id: "lsrq_fake1", status: "pending_approval", approval_url: "https://link.com/approve/lsrq_fake1", amount: 0, currency: "usd" });

if (group === "auth" && action === "login") {
  state.pending = true;
  if (state.loginFails) fail("UNKNOWN", state.loginFails);
  out([
    { verification_url: "https://link.com/device", phrase: "blue-otter-seven", instruction: "Open the URL and confirm the phrase", _next: { command: "auth status" } },
    ...(state.loginPolls ? [{ authenticated: false, pending: true, verification_url: "https://link.com/device", phrase: "blue-otter-seven" }] : []),
  ]);
}
if (group === "auth" && action === "status") {
  if (state.pending && flag("--interval")) {
    state.polls = (state.polls ?? 0) + 1;
    if (state.polls >= (state.authAfterPolls ?? 1)) {
      state.authenticated = true;
      state.pending = false;
    }
  }
  if (!state.authenticated && !state.pending) fail("NOT_AUTHENTICATED", 'Not authenticated. Run "link-cli auth login" first.');
  out([{ authenticated: state.authenticated === true, credentials_path: process.env.LINK_AUTH_FILE, pending: state.pending === true, ...(state.pending ? { verification_url: "https://link.com/device", phrase: "blue-otter-seven" } : {}) }]);
}
if (group === "auth" && action === "logout") {
  state.authenticated = false;
  state.pending = false;
  out([{ authenticated: false }]);
}
if (!state.authenticated) fail("NOT_AUTHENTICATED", 'Not authenticated. Run "link-cli auth login" first.');

if (group === "user-info") {
  out([state.userInfo ?? { address: { country: "us" }, agent_wallet_spend_limits: { per_transaction: { limit: 50000 }, daily: { limit: 50000, used: 0, remaining: 50000 } } }]);
}
if (group === "spend-request" && action === "create") {
  if (state.createError) fail(state.createError.code, state.createError.message);
  state.created = { amount: Number(flag("--amount")), merchantUrl: flag("--merchant-url") };
  state.spendRequest = { id: "lsrq_fake1", status: state.createStatus ?? "pending_approval", approval_url: state.noApprovalUrl ? undefined : "https://link.com/approve/lsrq_fake1", amount: Number(flag("--amount")), currency: flag("--currency") };
  out([state.spendRequest]);
}
if (group === "spend-request" && action === "retrieve") {
  const request = sr();
  if (state.statuses?.length) {
    const next = state.statuses.length > 1 ? state.statuses.shift() : state.statuses[0];
    if (typeof next === "string") request.status = next;
    else Object.assign(request, next);
  }
  if (state.pollTimeout && request.status === "pending_approval" && flag("--interval")) {
    state.pollTimeout -= 1;
    fail("POLLING_TIMEOUT", "Polling timed out");
  }
  const outputFile = flag("--output-file");
  if (outputFile && args.includes("--include")) {
    if (request.status === "approved") {
      if (existsSync(outputFile) && !args.includes("--force")) fail("FILE_EXISTS", "file exists");
      writeFileSync(outputFile, JSON.stringify(state.card), { mode: 0o600 });
      state.cardFile = outputFile;
      out([{ ...request, card: { brand: "visa", last4: state.card.number.slice(-4), exp_month: state.card.exp_month, exp_year: state.card.exp_year }, card_output_file: outputFile }]);
    }
    out([request]);
  }
  out([request]);
}
if (group === "spend-request" && action === "cancel") {
  sr().status = "canceled";
  state.canceledCount = (state.canceledCount ?? 0) + 1;
  out([{ id: sr().id, status: "canceled" }]);
}
if (group === "report") out([{ ok: true }]);
fail("UNKNOWN_COMMAND", "unknown command: " + args.join(" "));
