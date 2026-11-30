const LOOPBACK = /^(localhost|127(\.\d+){3}|\[::1\])$/i;

export type ParsedUrl = { ok: true; url: string } | { ok: false; reason: string };

/**
 * Turn what a person types for a web address into a clean http(s) URL: "cc.example.com" becomes
 * "https://cc.example.com" (a bare loopback host stays http), surrounding space and trailing slashes go,
 * the query string is kept. With `originOnly` the path and query are dropped too.
 */
export function parseWebUrl(input: string, opts: { originOnly?: boolean } = {}): ParsedUrl {
  const text = input.trim();
  if (!text) return { ok: false, reason: "enter a host such as penny.example.com or a full https:// URL" };
  if (/\s/.test(text)) return { ok: false, reason: `"${text}" contains spaces; a web address cannot` };
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
  const bareHost = /^\[[^\]]*\]/.exec(text)?.[0] ?? text.split(/[/:?#]/)[0] ?? "";
  let url: URL;
  try {
    url = new URL(hasScheme ? text : `${LOOPBACK.test(bareHost) ? "http" : "https"}://${text}`);
  } catch {
    return { ok: false, reason: `"${text}" is not a web address; try something like https://penny.example.com` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { ok: false, reason: `use https:// (not ${url.protocol}//)` };
  if (url.username || url.password) return { ok: false, reason: "remove the user name and password from the address" };
  if (!url.hostname) return { ok: false, reason: `"${text}" has no host name` };
  if (opts.originOnly) return { ok: true, url: url.origin };
  return { ok: true, url: `${url.origin}${url.pathname.replace(/\/+$/, "")}${url.search}` };
}
