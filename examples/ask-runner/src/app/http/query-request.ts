import type { Request } from "express";

export interface QueryRequestContext {
  ip: string;
  query: string;
}

export function prepareQueryRequest(req: Request): QueryRequestContext {
  const query = String(req.query.query ?? "");
  const ip = requestIp(req);
  return {
    ip,
    query,
  };
}

function requestIp(req: Request): string {
  return req.ip || req.socket.remoteAddress || "unknown";
}
