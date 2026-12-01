import { authorizeRpcLaneRequest } from "./rpcLanes.auth";
import { authorizeRpcLaneBody } from "./rpcLanes.replay";
import { jsonErrorResponse } from "../exposure/httpResponse";
import { safeLogWarn } from "../exposure/logging";
import { hasServedEndpoints } from "../exposure/policy";
import { createNodeExposure } from "../exposure/createNodeExposure";
import type {
  NodeExposureDeps,
  NodeExposureHandlers,
} from "../exposure/resourceTypes";
import { rpcLanesExposureModeError } from "../../errors";
import { toRpcLanesExposurePolicy } from "./RpcLanesInternals";
import type { RpcLanesRuntimeContext } from "./rpcLanes.runtime.utils";

export async function startRpcLanesExposure(
  context: RpcLanesRuntimeContext,
): Promise<{
  close: () => Promise<void>;
  getHandlers: () => NodeExposureHandlers;
} | null> {
  const { config, resolved, dependencies, resourceId } = context;
  if (!config.exposure?.http) {
    return null;
  }

  if (resolved.mode !== "network") {
    rpcLanesExposureModeError.throw({ mode: resolved.mode });
  }

  const policy = toRpcLanesExposurePolicy(resolved, (id) =>
    dependencies.store.findIdByDefinition(id),
  );
  if (!hasServedEndpoints(policy)) {
    safeLogWarn(dependencies.logger, "rpc-lanes.exposure.skipped", {
      profile: resolved.profile,
      mode: resolved.mode,
      reason: "no-served-task-or-event",
    });
    return null;
  }

  const exposure = await createNodeExposure(
    { http: config.exposure.http },
    dependencies as NodeExposureDeps,
    {
      policy,
      sourceResourceId: resourceId,
      authorization: {
        authorizeTask: async (req, taskId) => {
          const canonicalTaskId = taskId;
          const lane = resolved.taskLaneByTaskId.get(canonicalTaskId);
          if (!lane || !resolved.serveLaneIds.has(lane.id)) {
            return null;
          }
          const binding = resolved.bindingsByLaneId.get(lane.id);
          return authorizeRpcLaneRequest(req, lane, binding?.auth, {
            kind: "rpc-task",
            targetId: canonicalTaskId,
          });
        },
        authorizeEvent: async (req, eventId) => {
          const canonicalEventId = eventId;
          const lane = resolved.eventLaneByEventId.get(canonicalEventId);
          if (!lane || !resolved.serveLaneIds.has(lane.id)) {
            return null;
          }
          const binding = resolved.bindingsByLaneId.get(lane.id);
          return authorizeRpcLaneRequest(req, lane, binding?.auth, {
            kind: "rpc-event",
            targetId: canonicalEventId,
          });
        },
        authorizeTaskBody: async (req, taskId, bodyText) => {
          const lane = resolved.taskLaneByTaskId.get(taskId);
          if (!lane || !resolved.serveLaneIds.has(lane.id)) {
            return null;
          }
          const binding = resolved.bindingsByLaneId.get(lane.id);
          const auth = binding?.auth;
          if (!bodyText && auth && auth.mode !== "none") {
            // A legacy stream token signed an empty body and could otherwise
            // still authorize a JSON task call without any request payload.
            const streaming = bodyText === undefined;
            return jsonErrorResponse(
              streaming ? 415 : 400,
              "JWT-authenticated RPC tasks require a JSON request body",
              streaming ? "UNSUPPORTED_MEDIA_TYPE" : "INVALID_JSON",
            );
          }
          return authorizeRpcLaneBody({
            req,
            lane,
            binding,
            targetKind: "rpc-task",
            targetId: taskId,
            bodyText,
            receipts: dependencies.requestReceiptStore,
          });
        },
        authorizeEventBody: async (req, eventId, bodyText) => {
          const lane = resolved.eventLaneByEventId.get(eventId);
          if (!lane || !resolved.serveLaneIds.has(lane.id)) {
            return null;
          }
          const binding = resolved.bindingsByLaneId.get(lane.id);
          return authorizeRpcLaneBody({
            req,
            lane,
            binding,
            targetKind: "rpc-event",
            targetId: eventId,
            bodyText,
            receipts: dependencies.requestReceiptStore,
          });
        },
      },
    },
  );

  return {
    close: async () => {
      await exposure.close();
    },
    getHandlers: () => exposure,
  };
}
