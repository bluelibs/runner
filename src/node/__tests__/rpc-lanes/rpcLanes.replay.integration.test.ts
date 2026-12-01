import { defineResource } from "../../../define";
import { globalTags } from "../../../globals/globalTags";
import { r } from "../../../public";
import { run } from "../../../run";
import { Serializer } from "../../../serializer";
import {
  rpcLanesResource,
  type RpcLaneRequestReceipt,
  type RpcLaneRequestReceiptOutcome,
  type RpcLaneRequestReceiptStore,
} from "../../rpc-lanes";
import {
  buildRpcLaneAuthHeaders,
  hashRpcLaneJsonBody,
} from "../../rpc-lanes/rpcLanes.auth";
import {
  createRpcLaneRequestId,
  RPC_LANE_REQUEST_ID_HEADER,
} from "../../rpc-lanes/rpcLanes.replay";
import {
  createMockRpcLaneCommunicator,
  createServerRpcLaneTopology,
} from "./test.utils";

async function expectOneAdmission(responses: Response[], result: unknown) {
  expect(responses.map((response) => response.status).sort()).toEqual([
    200, 409,
  ]);
  const duplicate = responses.find((response) => response.status === 409)!;
  await expect(duplicate.json()).resolves.toMatchObject({
    error: { code: "RPC_REQUEST_DUPLICATE" },
  });
  const admitted = responses.find((response) => response.status === 200)!;
  await expect(admitted.json()).resolves.toMatchObject({ result });
}

describe("RPC replay protection over HTTP", () => {
  it("admits signed RPC tasks and events once across two receivers after both auth layers", async () => {
    const lane = r.rpcLane("replay-http").build();
    const auth = { secret: "receipt-test-secret" };
    const communicator = createMockRpcLaneCommunicator("receipt-communicator");
    const topology = createServerRpcLaneTopology(
      [lane],
      [{ lane, communicator, auth, replayProtection: true }],
    );
    let taskRuns = 0;
    const task = r
      .task("record-effect")
      .tags([globalTags.rpcLane.with({ lane })])
      .run(async () => ++taskRuns)
      .build();
    const event = r
      .event<{ count: number }>("record-event")
      .tags([globalTags.rpcLane.with({ lane })])
      .build();
    let eventRuns = 0;
    const hook = r
      .hook("count-event")
      .on(event)
      .run(async ({ data }) => {
        data.count = ++eventRuns;
      })
      .build();

    // Test double for one shared atomic receipt authority across both runtimes.
    const committed = new Map<string, RpcLaneRequestReceipt>();
    const claim = jest.fn(
      async (
        receipt: RpcLaneRequestReceipt,
      ): Promise<RpcLaneRequestReceiptOutcome> => {
        const now = Date.now();
        if (now < receipt.validFromMs || now >= receipt.validUntilMs) {
          return "outside_window";
        }
        const key = JSON.stringify([receipt.laneId, receipt.requestId]);
        const existing = committed.get(key);
        if (existing) {
          return existing.fingerprint === receipt.fingerprint &&
            existing.targetKind === receipt.targetKind &&
            existing.targetId === receipt.targetId
            ? "duplicate"
            : "conflict";
        }
        committed.set(key, receipt);
        return "claimed";
      },
    );
    const requestReceiptStore = defineResource({
      id: "shared-receipt-authority",
      init: async (): Promise<RpcLaneRequestReceiptStore> => ({ claim }),
    });
    const httpToken = "receipt-edge-auth";
    const rpc = rpcLanesResource.with({
      profile: "server",
      topology,
      exposure: {
        http: {
          listen: { port: 0, host: "127.0.0.1" },
          auth: { token: httpToken },
        },
        requestReceiptStore,
      },
    });
    const app = defineResource({
      id: "protected-receiver",
      register: [task, event, hook, communicator, requestReceiptStore, rpc],
    });
    const senderSerializer = new Serializer();
    const first = await run(app);
    try {
      const second = await run(app);
      try {
        const receivers = await Promise.all(
          [first, second].map((runtime) =>
            runtime.getResourceValue(rpcLanesResource),
          ),
        );
        const baseUrls = receivers.map(({ exposure }) => {
          const handlers = exposure?.getHandlers?.();
          const address = handlers?.server?.address();
          if (!handlers || !address || typeof address === "string") {
            throw new Error("Missing test HTTP listener");
          }
          return `http://127.0.0.1:${address.port}${handlers.basePath}`;
        });
        const post = (
          baseUrl: string,
          targetKind: RpcLaneRequestReceipt["targetKind"],
          targetId: string,
          requestId: string,
          input: unknown,
          edgeToken?: string,
        ) => {
          const path = targetKind === "rpc-task" ? "task" : "event";
          const body = senderSerializer.stringify(input);
          const headers: Record<string, string> = {
            "content-type": "application/json",
            [RPC_LANE_REQUEST_ID_HEADER]: requestId,
            ...buildRpcLaneAuthHeaders({
              lane,
              bindingAuth: auth,
              target: {
                kind: targetKind,
                targetId,
                payloadHash: hashRpcLaneJsonBody(body, undefined, requestId),
              },
            }),
          };
          if (edgeToken) headers["x-runner-token"] = edgeToken;
          return fetch(`${baseUrl}/${path}/${encodeURIComponent(targetId)}`, {
            method: "POST",
            headers,
            body,
          });
        };
        const targetId = receivers[0].serveTaskIds[0];
        const requestId = createRpcLaneRequestId();
        const beforeEdgeAuth = await post(
          baseUrls[0],
          "rpc-task",
          targetId,
          requestId,
          { input: 1 },
        );
        expect(beforeEdgeAuth.status).toBe(401);
        await beforeEdgeAuth.text();
        expect(claim).not.toHaveBeenCalled();

        const taskResponses = await Promise.all(
          baseUrls.map((url) =>
            post(url, "rpc-task", targetId, requestId, { input: 1 }, httpToken),
          ),
        );
        await expectOneAdmission(taskResponses, 1);
        expect(taskRuns).toBe(1);
        expect(claim).toHaveBeenCalledTimes(2);

        const conflict = await post(
          baseUrls[0],
          "rpc-task",
          targetId,
          requestId,
          { input: 2 },
          httpToken,
        );
        expect(conflict.status).toBe(409);
        await expect(conflict.json()).resolves.toMatchObject({
          error: { code: "RPC_REQUEST_ID_CONFLICT" },
        });
        expect(taskRuns).toBe(1);

        const eventId = receivers[0].serveEventIds[0];
        const eventRequestId = createRpcLaneRequestId();
        const eventResponses = await Promise.all(
          baseUrls.map((url) =>
            post(
              url,
              "rpc-event",
              eventId,
              eventRequestId,
              { payload: { count: 0 }, returnPayload: true },
              httpToken,
            ),
          ),
        );
        await expectOneAdmission(eventResponses, { count: 1 });
        expect(eventRuns).toBe(1);
      } finally {
        await second.dispose();
      }
    } finally {
      await first.dispose();
    }
  });
  it.each(["local-simulated", "transparent"] as const)(
    "reuses a protected serving topology in %s without HTTP or a receipt backend",
    async (mode) => {
      const lane = r.rpcLane("replay-local").build();
      const communicator = createMockRpcLaneCommunicator("unused-communicator");
      const topology = createServerRpcLaneTopology(
        [lane],
        [
          {
            lane,
            communicator,
            auth: { secret: "local-test-secret" },
            replayProtection: true,
          },
        ],
      );
      const task = r
        .task("local-effect")
        .tags([globalTags.rpcLane.with({ lane })])
        .run(async () => "local")
        .build();
      const claim = jest.fn(async () => "claimed" as const);
      const requestReceiptStore = defineResource({
        id: "unused-receipt-authority",
        init: async (): Promise<RpcLaneRequestReceiptStore> => ({ claim }),
      });
      const app = defineResource({
        id: "local-receiver",
        register: [
          task,
          rpcLanesResource.with({
            mode,
            profile: "server",
            topology,
            exposure: { requestReceiptStore },
          }),
        ],
      });
      const runtime = await run(app);

      try {
        await expect(runtime.runTask(task)).resolves.toBe("local");
        expect(claim).not.toHaveBeenCalled();
      } finally {
        await runtime.dispose();
      }
    },
  );
});
