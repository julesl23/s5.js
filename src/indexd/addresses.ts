/** Which web addresses this module lets through: its own settings, and the approval link that comes from the indexer. */

/** The machine itself, for whoever runs an indexer there while developing. */
const isLoopback = (host: string): boolean => host === "localhost" || host.endsWith(".localhost") || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host);

/** The address as the URL standard writes it, or `undefined`: only https without a name or password in it, and http to this machine. */
export function safeAddress(address: unknown): URL | undefined {
  if (typeof address !== "string") return undefined;
  let url: URL;
  try { url = new URL(address); } catch { return undefined; }
  if (url.username || url.password) return undefined;
  if (url.protocol === "https:" || (url.protocol === "http:" && isLoopback(url.hostname))) return url;
  return undefined;
}

/**
 * The link the user is sent to. Apps give it to `window.open`, so a hostile indexer could run a script in the
 * app with `javascript:` (SR1). http only if the indexer itself runs on this machine.
 */
export function approvalAddress(link: unknown, indexerUrl: string): string | undefined {
  const url = safeAddress(link);
  return url && (url.protocol === "https:" || new URL(indexerUrl).protocol === "http:") ? url.href : undefined;
}
