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
