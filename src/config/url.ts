const LOOPBACK = /^(localhost|127(\.\d+){3}|\[::1\])$/i;

/**
 * Turn what a person types for a web address into a clean http(s) URL: "cc.example.com" becomes
 * "https://cc.example.com", surrounding space and trailing slashes go, a bare loopback host stays
 * http. Returns undefined when the text cannot be a web address.
 */
export function normalizeUrl(input: string): string | undefined {
  const text = input.trim();
  if (!text || /[\s@]/.test(text)) return undefined;
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
  const bareHost = /^\[[^\]]*\]/.exec(text)?.[0] ?? text.split(/[/:?#]/)[0] ?? "";
  const candidate = hasScheme ? text : `${LOOPBACK.test(bareHost) ? "http" : "https"}://${text}`;
  try {
    const url = new URL(candidate);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname) return undefined;
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return undefined;
  }
}
