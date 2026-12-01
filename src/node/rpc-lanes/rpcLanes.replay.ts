import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "http";
import type { IRpcLaneDefinition } from "../../defs";
import { rpcLaneCommunicatorContractError } from "../../errors";
import { readContextHeader } from "../exposure/handlers/contextWrapper";
import { jsonErrorResponse } from "../exposure/httpResponse";
import type { JsonResponse } from "../exposure/types";
import { getRemoteLaneAuthHeaderName } from "../remote-lanes/laneAuth";
import type { RpcLaneResolvedBinding } from "./RpcLanesInternals";
import { authorizeRpcLaneRequest, hashRpcLaneJsonBody } from "./rpcLanes.auth";
import type {
  RpcLaneRequestReceipt,
  RpcLaneRequestReceiptStore,
} from "./rpcLanes.replay.types";
import type { RpcLanesRuntimeContext } from "./rpcLanes.runtime.utils";

export const RPC_LANE_REQUEST_ID_HEADER = "x-runner-rpc-request-id";
const RPC_REQUEST_WINDOW_MS = 5 * 60_000;
const RPC_REQUEST_FUTURE_SKEW_MS = 30_000;

const requestIdPattern =
  /^(0|[1-9]\d{0,14})\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function createRpcLaneRequestId(): string {
  return `${Date.now()}.${randomUUID()}`;
}

export function validateRpcLaneReplayProtection(
  context: RpcLanesRuntimeContext,
): void {
  const { config, dependencies, resolved } = context;
  if (resolved.mode !== "network") return;

  for (const [laneId, binding] of resolved.bindingsByLaneId) {
    if (!binding.replayProtection) continue;
    if (!binding.auth || binding.auth.mode === "none") {
      rpcLaneCommunicatorContractError.throw({
        message: `RPC replay protection for lane "${laneId}" requires JWT binding auth.`,
      });
    }
    if (
      getRemoteLaneAuthHeaderName(binding.auth) === RPC_LANE_REQUEST_ID_HEADER
    ) {
      rpcLaneCommunicatorContractError.throw({
        message: `RPC binding auth for lane "${laneId}" cannot use the managed "${RPC_LANE_REQUEST_ID_HEADER}" header.`,
      });
    }
    if (
      resolved.serveLaneIds.has(laneId) &&
      (!config.exposure?.http ||
        typeof dependencies.requestReceiptStore?.claim !== "function")
    ) {
      rpcLaneCommunicatorContractError.throw({
        message: `Serving replay-protected RPC lane "${laneId}" requires exposure.http and a durable exposure.requestReceiptStore resource.`,
      });
    }
  }
}

export async function authorizeRpcLaneBody(options: {
  req: IncomingMessage;
  lane: IRpcLaneDefinition;
  binding?: RpcLaneResolvedBinding;
  targetKind: RpcLaneRequestReceipt["targetKind"];
  targetId: string;
  bodyText?: string;
  receipts?: RpcLaneRequestReceiptStore;
}): Promise<JsonResponse | null> {
  const { req, lane, binding, targetKind, targetId, bodyText, receipts } =
    options;
  const target = { kind: targetKind, targetId };
  if (!binding?.auth || binding.auth.mode === "none") {
    return binding?.replayProtection ? unauthorized() : null;
  }

  if (bodyText === undefined) return unauthorized();
  if (!binding.replayProtection) {
    return authorizeRpcLaneRequest(
      req,
      lane,
      binding.auth,
      target,
      hashRpcLaneJsonBody(bodyText, readContextHeader(req)),
    );
  }

  const requestId = req.headers[RPC_LANE_REQUEST_ID_HEADER];
  if (typeof requestId !== "string") return unauthorized();
  const stamp = requestIdPattern.exec(requestId)?.[1];
  if (stamp === undefined) return unauthorized();

  const fingerprint = hashRpcLaneJsonBody(
    bodyText,
    readContextHeader(req),
    requestId,
  );
  const authError = authorizeRpcLaneRequest(
    req,
    lane,
    binding.auth,
    target,
    fingerprint,
  );
  if (authError) return authError;

  const createdAtMs = Number(stamp);
  try {
    const outcome = await receipts?.claim({
      laneId: lane.id,
      requestId,
      targetKind,
      targetId,
      fingerprint,
      validFromMs: createdAtMs - RPC_REQUEST_FUTURE_SKEW_MS,
      validUntilMs: createdAtMs + RPC_REQUEST_WINDOW_MS,
    });
    switch (outcome) {
      case "claimed":
        return null;
      case "duplicate":
        return jsonErrorResponse(
          409,
          "RPC request already received",
          "RPC_REQUEST_DUPLICATE",
        );
      case "conflict":
        return jsonErrorResponse(
          409,
          "RPC request ID conflict",
          "RPC_REQUEST_ID_CONFLICT",
        );
      case "outside_window":
        return unauthorized();
    }
  } catch {
    // An uncertain insert must never authorize this attempt to execute.
  }
  return jsonErrorResponse(
    503,
    "RPC receipt store unavailable",
    "RPC_RECEIPT_UNAVAILABLE",
  );
}

function unauthorized(): JsonResponse {
  return jsonErrorResponse(401, "Unauthorized", "UNAUTHORIZED");
}
