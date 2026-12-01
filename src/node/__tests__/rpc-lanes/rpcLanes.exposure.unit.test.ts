import * as exposureModule from "../../exposure/createNodeExposure";
import { startRpcLanesExposure } from "../../rpc-lanes/rpcLanes.exposure";

describe("rpcLanes.exposure", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("applies request body policy only to JWT-authenticated served lanes", async () => {
    let capturedOptions: any;
    jest
      .spyOn(exposureModule, "createNodeExposure")
      .mockImplementation(async (_cfg, _deps, options) => {
        capturedOptions = options;
        return {
          close: async () => undefined,
        } as any;
      });

    await startRpcLanesExposure({
      resourceId: "rpcLanes",
      config: {
        profile: "server",
        mode: "network",
        exposure: {
          http: {
            listen: { port: 0, host: "127.0.0.1" },
            auth: { allowAnonymous: true },
          },
        },
      },
      resolved: {
        mode: "network",
        profile: "server",
        serveLaneIds: new Set(["lane-served", "lane-unsigned"]),
        taskLaneByTaskId: new Map([
          ["task-off-lane", { id: "lane-off" }],
          ["task-signed", { id: "lane-served" }],
          ["task-unsigned", { id: "lane-unsigned" }],
        ]),
        eventLaneByEventId: new Map([["event-off-lane", { id: "lane-off" }]]),
        bindingsByLaneId: new Map([
          ["lane-served", { auth: { secret: "shared-key" } }],
          ["lane-unsigned", { auth: { mode: "none" } }],
        ]),
        serveTaskIds: new Set([
          "task-off-lane",
          "task-signed",
          "task-unsigned",
        ]),
        serveEventIds: new Set(["event-off-lane"]),
        taskAllowAsyncContext: new Map(),
        eventAllowAsyncContext: new Map(),
        taskAsyncContextAllowList: new Map(),
        eventAsyncContextAllowList: new Map(),
        communicatorByLaneId: new Map(),
      },
      dependencies: {
        store: {
          findIdByDefinition: (id: string) => id,
        },
        logger: { warn: jest.fn() },
      },
    } as any);

    expect(
      await capturedOptions.authorization.authorizeTaskBody(
        { headers: {} },
        "task-off-lane",
        "{}",
      ),
    ).toBeNull();
    expect(
      await capturedOptions.authorization.authorizeEventBody(
        { headers: {} },
        "event-off-lane",
        "{}",
      ),
    ).toBeNull();
    const authorizeTaskBody = capturedOptions.authorization.authorizeTaskBody;
    expect(
      await authorizeTaskBody({ headers: {} }, "task-signed"),
    ).toMatchObject({
      status: 415,
      body: { error: { code: "UNSUPPORTED_MEDIA_TYPE" } },
    });
    expect(
      await authorizeTaskBody({ headers: {} }, "task-signed", ""),
    ).toMatchObject({
      status: 400,
      body: { error: { code: "INVALID_JSON" } },
    });
    expect(
      await authorizeTaskBody({ headers: {} }, "task-unsigned"),
    ).toBeNull();
  });
});
