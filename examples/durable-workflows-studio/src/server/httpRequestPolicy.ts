import type { IncomingHttpHeaders } from "node:http";

export function isLoopbackAuthority(host: string | undefined): host is string {
  if (host === undefined) return false;
  const authority = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::([0-9]{1,5}))?$/i.exec(
    host,
  );
  return authority !== null && Number(authority[1] ?? 0) <= 65_535;
}

export function isSameOriginRequest(
  headers: IncomingHttpHeaders,
  host: string,
): boolean {
  const fetchSite = headers["sec-fetch-site"];
  if (fetchSite !== undefined && fetchSite !== "same-origin" && fetchSite !== "none") {
    return false;
  }

  const origin = headers.origin;
  return origin === undefined || origin === new URL(`http://${host}`).origin;
}

export function isJsonRequest(headers: IncomingHttpHeaders): boolean {
  return (
    headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() ===
    "application/json"
  );
}
