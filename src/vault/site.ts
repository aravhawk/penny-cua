import { InvalidInputError } from "../util/errors.js";

/** Reduces a URL or hostname to a lowercase hostname without port, trailing dot or leading "www.". */
export function normalizeSite(input: string): string {
  const raw = input.trim();
  if (!raw) throw new InvalidInputError("Site is empty");
  let host: string;
  try {
    host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`).hostname;
  } catch {
    throw new InvalidInputError(`Invalid site: ${raw}`);
  }
  return host.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
}

/** True when a secret saved for `site` applies to `host` (same host or any subdomain of it). */
export function hostCovers(site: string, host: string): boolean {
  const s = normalizeSite(site);
  const h = normalizeSite(host);
  return h === s || h.endsWith(`.${s}`);
}

const HOST_LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

/** True for what a real site normalises to: a DNS hostname, an IPv4 address or a bracketed IPv6 address. */
export function isHostname(host: string): boolean {
  if (host.length === 0 || host.length > 253) return false;
  if (/^\[[0-9a-f:.]+\]$/.test(host)) return true;
  return host.split(".").every((label) => HOST_LABEL.test(label));
}
