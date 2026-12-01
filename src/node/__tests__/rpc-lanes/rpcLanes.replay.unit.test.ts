import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { r } from "../../../public";
import { resolveRpcLaneRetryPolicy } from "../../../remote-lanes/retry";
import { RUNNER_ASYNC_CONTEXT_HEADER } from "../../../remote-lanes/http/constants";
import type { RemoteLaneBindingAuth } from "../../../types/remoteLaneAuth";
import {
  buildRpcLaneAuthHeaders,
  hashRpcLaneJsonBody,
} from "../../rpc-lanes/rpcLanes.auth";
import {
  authorizeRpcLaneBody,
  RPC_LANE_REQUEST_ID_HEADER,
  validateRpcLaneReplayProtection,
} from "../../rpc-lanes/rpcLanes.replay";
import type {
  RpcLaneRequestReceiptOutcome,
  RpcLaneRequestReceiptStore,
} from "../../rpc-lanes";
import type { RpcLanesRuntimeContext } from "../../rpc-lanes/rpcLanes.runtime.utils";

const lane = r.rpcLane("receipt-lane").build();
const auth = { secret: "receipt-test-secret" };
const binding = {
  lane,
  communicator: {},
  auth,
  allowAsyncContext: false,
  asyncContextAllowList: undefined,
  retry: resolveRpcLaneRetryPolicy(),
  replayProtection: true,
};
const requestId = "1700000000000.f7685afa-0556-4bfc-aeb1-2db0b51f9783";
const otherRequestId = "1700000000000.eb8ecbd0-8ff1-4204-a38d-99d24bb38b9f";
const bodyText = '{"input":1}';
const contextHeader = '{"context":"example"}';
const target = {
  targetKind: "rpc-task",
  targetId: "app.protected-task",
} as const;

function setup(claim = jest.fn(async () => "claimed" as const)) {
  const req = new IncomingMessage(new Socket());
  const fingerprint = hashRpcLaneJsonBody(bodyText, contextHeader, requestId);
  req.headers = {
    [RPC_LANE_REQUEST_ID_HEADER]: requestId,
    [RUNNER_ASYNC_CONTEXT_HEADER]: contextHeader,
    ...buildRpcLaneAuthHeaders({
      lane,
      bindingAuth: auth,
      target: {
        kind: target.targetKind,
        targetId: target.targetId,
        payloadHash: fingerprint,
      },
    }),
  };
  return {
    req,
    claim,
    fingerprint,
    options: { req, lane, binding, bodyText, receipts: { claim }, ...target },
  };
}

describe("RPC replay admission", () => {
  it("sends authenticated identity and the bounded request window to the receipt store", async () => {
    const { claim, fingerprint, options } = setup();

    await expect(authorizeRpcLaneBody(options)).resolves.toBeNull();
    expect(claim).toHaveBeenCalledWith({
      laneId: lane.id,
      requestId,
      ...target,
      fingerprint,
      validFromMs: 1699999970000,
      validUntilMs: 1700000300000,
    });
  });

  it.each([undefined, "invalid", [requestId, otherRequestId], otherRequestId])(
    "requires the bound request ID (%p)",
    async (header) => {
      const { req, claim, options } = setup();
      req.headers[RPC_LANE_REQUEST_ID_HEADER] = header;
      await expect(authorizeRpcLaneBody(options)).resolves.toMatchObject({
        status: 401,
      });
      expect(claim).not.toHaveBeenCalled();
    },
  );

  it("requires the signed wire body before claiming", async () => {
    const { claim, options } = setup();
    await expect(
      authorizeRpcLaneBody({ ...options, bodyText: undefined }),
    ).resolves.toMatchObject({ status: 401 });
    await expect(
      authorizeRpcLaneBody({ ...options, bodyText: "{}" }),
    ).resolves.toMatchObject({ status: 401 });
    expect(claim).not.toHaveBeenCalled();
  });

  it.each([
    ["duplicate", 409, "RPC_REQUEST_DUPLICATE"],
    ["conflict", 409, "RPC_REQUEST_ID_CONFLICT"],
    ["outside_window", 401, "UNAUTHORIZED"],
  ] as const)(
    "maps receipt outcome %s to a deterministic response",
    async (outcome, status, code) => {
      const { options } = setup();
      const claim = jest.fn(
        async (): Promise<RpcLaneRequestReceiptOutcome> => outcome,
      );
      await expect(
        authorizeRpcLaneBody({ ...options, receipts: { claim } }),
      ).resolves.toMatchObject({ status, body: { error: { code } } });
    },
  );

  it("denies protected calls without JWT binding authorization", async () => {
    const { claim, options } = setup();
    await expect(
      authorizeRpcLaneBody({
        ...options,
        binding: { ...binding, auth: { mode: "none" } },
      }),
    ).resolves.toMatchObject({ status: 401 });
    expect(claim).not.toHaveBeenCalled();
  });

  it("denies execution on unavailable or uncertain durable writes", async () => {
    const { options } = setup();
    const claim = jest.fn(async () => {
      throw new Error("backend failed");
    });
    const error = {
      status: 503,
      body: { error: { code: "RPC_RECEIPT_UNAVAILABLE" } },
    };
    await expect(
      authorizeRpcLaneBody({ ...options, receipts: { claim } }),
    ).resolves.toMatchObject(error);
    await expect(
      authorizeRpcLaneBody({ ...options, receipts: undefined }),
    ).resolves.toMatchObject(error);
  });
});

describe("RPC replay configuration", () => {
  function context(options: {
    auth?: RemoteLaneBindingAuth;
    serve?: boolean;
    http?: boolean;
    store?: RpcLaneRequestReceiptStore;
  }): RpcLanesRuntimeContext {
    return {
      config: { exposure: options.http ? { http: {} } : undefined },
      dependencies: { requestReceiptStore: options.store },
      resolved: {
        mode: "network",
        serveLaneIds: new Set(options.serve ? [lane.id] : []),
        bindingsByLaneId: new Map([
          [lane.id, { ...binding, auth: options.auth }],
        ]),
      },
    } as unknown as RpcLanesRuntimeContext;
  }

  it.each([undefined, { mode: "none" } as const])(
    "requires JWT binding auth (%p)",
    (noAuth) => {
      expect(() =>
        validateRpcLaneReplayProtection(context({ auth: noAuth })),
      ).toThrow("requires JWT binding auth");
    },
  );

  it("rejects auth header collisions", () => {
    expect(() =>
      validateRpcLaneReplayProtection(
        context({
          auth: { ...auth, header: RPC_LANE_REQUEST_ID_HEADER.toUpperCase() },
        }),
      ),
    ).toThrow("cannot use the managed");
  });

  it("requires both HTTP exposure and receipt storage on the serving profile", () => {
    const store = { claim: jest.fn(async () => "claimed" as const) };
    expect(() =>
      validateRpcLaneReplayProtection(context({ auth, serve: true, store })),
    ).toThrow("requires exposure.http");
    expect(() =>
      validateRpcLaneReplayProtection(
        context({ auth, serve: true, http: true }),
      ),
    ).toThrow("requires exposure.http");
    expect(() =>
      validateRpcLaneReplayProtection(
        context({ auth, serve: true, http: true, store }),
      ),
    ).not.toThrow();
    expect(() =>
      validateRpcLaneReplayProtection(context({ auth })),
    ).not.toThrow();
  });
});
