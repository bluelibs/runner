import {
  hashRemoteLanePayload,
  issueRemoteLaneToken,
} from "../../remote-lanes/laneAuth";
import { RUNNER_ASYNC_CONTEXT_HEADER } from "../../../remote-lanes/http/constants";
import { buildEventRequestBody } from "../../../remote-lanes/http/protocol";
import {
  authorizeRpcLaneRequest,
  buildRpcLaneAuthHeaders,
  enforceRpcLaneAuthReadiness,
  getBindingAuthForRpcLane,
  hashRpcLaneJsonBody,
} from "../../rpc-lanes/rpcLanes.auth";

function expectRunnerErrorId(fn: () => unknown, errorId: string): void {
  try {
    fn();
    throw new Error(`Expected RunnerError "${errorId}"`);
  } catch (error) {
    const candidate = error as { id?: string; name?: string };
    expect(candidate.id ?? candidate.name).toBe(errorId);
  }
}

describe("rpcLanes auth helpers", () => {
  it("resolves binding auth and enforces readiness across modes", () => {
    const lane = { id: "lane-rpc-auth" } as any;
    const config = {
      profile: "p",
      topology: {
        profiles: { p: { serve: [lane] } },
        bindings: [{ lane, communicator: {}, auth: { secret: "rpc-secret" } }],
      },
    } as any;
    const resolved = {
      mode: "network",
      serveLaneIds: new Set([lane.id]),
      taskLaneByTaskId: new Map([["task.id", lane]]),
      eventLaneByEventId: new Map([["event.id", lane]]),
      bindingsByLaneId: new Map([
        [lane.id, { lane, auth: { secret: "rpc-secret" } }],
      ]),
    } as any;

    expect(getBindingAuthForRpcLane(config, lane.id)).toEqual({
      secret: "rpc-secret",
    });
    expect(() => enforceRpcLaneAuthReadiness(config, resolved)).not.toThrow();
    expect(() =>
      enforceRpcLaneAuthReadiness(config, { ...resolved, mode: "transparent" }),
    ).not.toThrow();
    expect(() =>
      enforceRpcLaneAuthReadiness(config, {
        ...resolved,
        mode: "local-simulated",
      }),
    ).not.toThrow();
  });

  it("builds auth headers and authorizes request variants", () => {
    const lane = { id: "lane-rpc-authz" } as any;
    const bindingAuth = { secret: "authz-secret" };
    const payloadText = JSON.stringify({ input: { value: 1 } });
    const target = {
      kind: "rpc-task" as const,
      targetId: "task.id",
      payloadHash: hashRpcLaneJsonBody(payloadText),
    };
    const headers = buildRpcLaneAuthHeaders({ lane, bindingAuth, target });
    expect(headers).toBeTruthy();
    expect(headers?.authorization).toContain("Bearer ");

    expect(
      buildRpcLaneAuthHeaders({
        lane: { id: "lane-none" } as any,
        bindingAuth: { mode: "none" },
        target,
      }),
    ).toBeUndefined();

    const validToken = issueRemoteLaneToken({
      laneId: lane.id,
      bindingAuth,
      capability: "produce",
      target,
    })!;
    const reqWithValidToken = {
      headers: { authorization: `Bearer ${validToken}` },
    } as any;
    expect(
      authorizeRpcLaneRequest(
        reqWithValidToken,
        lane,
        bindingAuth,
        {
          kind: "rpc-task",
          targetId: "task.id",
        },
        hashRpcLaneJsonBody(payloadText),
      ),
    ).toBeNull();

    expect(
      authorizeRpcLaneRequest(
        reqWithValidToken,
        lane,
        bindingAuth,
        {
          kind: "rpc-task",
          targetId: "task.id",
        },
        hashRpcLaneJsonBody(JSON.stringify({ input: { value: 2 } })),
      ),
    ).toMatchObject({ status: 401 });

    const reqWithInvalidToken = {
      headers: { authorization: "Bearer wrong" },
    } as any;
    expect(
      authorizeRpcLaneRequest(
        reqWithInvalidToken,
        lane,
        bindingAuth,
        {
          kind: "rpc-task",
          targetId: "task.id",
        },
        hashRpcLaneJsonBody(payloadText),
      ),
    ).toMatchObject({ status: 401 });

    const reqWithoutToken = { headers: {} } as any;
    expect(
      authorizeRpcLaneRequest(
        reqWithoutToken,
        lane,
        bindingAuth,
        {
          kind: "rpc-task",
          targetId: "task.id",
        },
        hashRpcLaneJsonBody(payloadText),
      ),
    ).toMatchObject({
      status: 401,
    });

    const eventBodyText = JSON.stringify(buildEventRequestBody({ value: 1 }));
    const eventBodyWithResultText = JSON.stringify(
      buildEventRequestBody({ value: 1 }, { returnPayload: true }),
    );
    const eventToken = issueRemoteLaneToken({
      laneId: lane.id,
      bindingAuth,
      capability: "produce",
      target: {
        kind: "rpc-event",
        targetId: "event.id",
        payloadHash: hashRpcLaneJsonBody(eventBodyText),
      },
    })!;
    const reqWithEventToken = {
      headers: { authorization: `Bearer ${eventToken}` },
    } as any;

    expect(
      authorizeRpcLaneRequest(
        reqWithEventToken,
        lane,
        bindingAuth,
        {
          kind: "rpc-event",
          targetId: "event.id",
        },
        hashRpcLaneJsonBody(eventBodyText),
      ),
    ).toBeNull();

    expect(
      authorizeRpcLaneRequest(
        reqWithEventToken,
        lane,
        bindingAuth,
        {
          kind: "rpc-event",
          targetId: "event.id",
        },
        hashRpcLaneJsonBody(eventBodyWithResultText),
      ),
    ).toMatchObject({ status: 401 });

    expect(
      authorizeRpcLaneRequest(
        reqWithoutToken,
        { id: "lane-none" } as any,
        { mode: "none" },
        {
          kind: "rpc-task",
          targetId: "task.id",
        },
      ),
    ).toBeNull();
  });

  it("binds the serialized async context header into the token hash", () => {
    const lane = { id: "lane-rpc-context-bind" } as any;
    const bindingAuth = { secret: "context-secret" };
    const bodyText = JSON.stringify({ input: { value: 1 } });
    const contextBlob = JSON.stringify({ tenant: "acme" });

    const token = issueRemoteLaneToken({
      laneId: lane.id,
      bindingAuth,
      capability: "produce",
      target: {
        kind: "rpc-task",
        targetId: "task.context-bind",
        payloadHash: hashRpcLaneJsonBody(bodyText, contextBlob),
      },
    })!;

    const reqWithContext = {
      headers: {
        authorization: `Bearer ${token}`,
        [RUNNER_ASYNC_CONTEXT_HEADER]: contextBlob,
      },
    } as any;

    // Matching context header verifies...
    expect(
      authorizeRpcLaneRequest(
        reqWithContext,
        lane,
        bindingAuth,
        { kind: "rpc-task", targetId: "task.context-bind" },
        hashRpcLaneJsonBody(
          bodyText,
          reqWithContext.headers[RUNNER_ASYNC_CONTEXT_HEADER],
        ),
      ),
    ).toBeNull();

    // ...but a rewritten context header must invalidate the token.
    const reqWithTamperedContext = {
      headers: {
        authorization: `Bearer ${token}`,
        [RUNNER_ASYNC_CONTEXT_HEADER]: JSON.stringify({ tenant: "evil" }),
      },
    } as any;
    expect(
      authorizeRpcLaneRequest(
        reqWithTamperedContext,
        lane,
        bindingAuth,
        { kind: "rpc-task", targetId: "task.context-bind" },
        hashRpcLaneJsonBody(
          bodyText,
          reqWithTamperedContext.headers[RUNNER_ASYNC_CONTEXT_HEADER],
        ),
      ),
    ).toMatchObject({ status: 401 });
  });

  it("requires verifier material for local-simulated lanes", () => {
    const lane = { id: "lane-rpc-auth-simulated" } as any;
    const config = {
      profile: "p",
      topology: {
        profiles: { p: { serve: [lane] } },
        bindings: [
          {
            lane,
            communicator: {},
            auth: { produceSecret: "produce-only" },
          },
        ],
      },
    } as any;
    const resolved = {
      mode: "local-simulated",
      serveLaneIds: new Set<string>(),
      taskLaneByTaskId: new Map([["task.id", lane]]),
      eventLaneByEventId: new Map(),
      bindingsByLaneId: new Map([
        [lane.id, { lane, auth: { produceSecret: "produce-only" } }],
      ]),
    } as any;

    expectRunnerErrorId(
      () => enforceRpcLaneAuthReadiness(config, resolved),
      "remoteLanes-auth-verifierMissing",
    );
  });

  it("uses the UTF-8 body byte count when framing the signed request", () => {
    const body = '"é"';
    expect(hashRpcLaneJsonBody(body, "{}")).toBe(
      hashRemoteLanePayload(["\0runner.rpc.json\0", "4:", body, "{}"].join("")),
    );
  });

  it("uses a separate token domain for complete JSON requests", () => {
    const bodyText = JSON.stringify({ input: { value: 1 } });
    const context = JSON.stringify({ tenant: "acme" });

    expect(hashRpcLaneJsonBody(bodyText, context)).not.toBe(
      hashRpcLaneJsonBody(bodyText + context),
    );
    expect(hashRpcLaneJsonBody(context)).not.toBe(
      hashRemoteLanePayload(context),
    );
  });
});
