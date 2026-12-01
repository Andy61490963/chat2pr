import { EventEmitter } from "node:events";
import { Duplex, type Writable } from "node:stream";
import type { ClientRequest } from "node:http";
import { vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import type Docker from "dockerode";
import { registerRunnerAuth } from "../server/runner-auth.js";
import { Containers } from "../server/containers.js";

interface CapturedRunner {
  workerInputs: string[];
  options: Docker.ContainerCreateOptions[];
  extraNetworks: string[];
  phase(path: string, body: unknown): Promise<unknown>;
}

/** 實際登錄階段路由並檢查容器請求。所有外部介面在載入執行器前改接記憶體替身。 */
export async function withPlanningRunner(
  check: (runner: CapturedRunner) => Promise<void>,
) {
  const servers: FastifyInstance[] = [];
  const options: Docker.ContainerCreateOptions[] = [];
  const extraNetworks: string[] = [];
  const workerInputs: string[] = [];
  let stream: Duplex;
  let stdout: Writable;
  function memoryAttach() {
    stream = new Duplex({
      read() {},
      write(chunk, _encoding, done) {
        workerInputs.push(chunk.toString());
        done();
      },
    });
    Object.assign(stream, { setTimeout() {} });
    const req = Object.assign(new EventEmitter(), {
      end() {
        queueMicrotask(() => req.emit("upgrade", {}, stream, Buffer.alloc(0)));
      },
      destroy() {},
      setTimeout() {},
    });
    return req as unknown as ClientRequest;
  }
  const fakeDocker = {
    modem: {
      demuxStream(input: Duplex, output: Writable) {
        stdout = output;
        input.resume();
      },
    },
    async createContainer(input: Docker.ContainerCreateOptions) {
      options.push(input);
      return {
        id: "samplecontainer",
        async start() {},
        async wait() {
          stdout.write(JSON.stringify({ final: "{}" }));
          stream.push(null);
          return { StatusCode: 0 };
        },
      };
    },
    getNetwork(name: string) {
      return {
        async connect() {
          extraNetworks.push(name);
        },
      };
    },
  };
  vi.doMock("../server/runner-auth.js", () => ({
    registerRunnerAuth: (app: FastifyInstance) =>
      registerRunnerAuth(app, () => "sample303"),
  }));
  vi.doMock("fastify", () => ({
    default: () => {
      const app = Fastify();
      vi.spyOn(app, "listen").mockResolvedValue(undefined);
      servers.push(app);
      return app;
    },
  }));
  vi.doMock("../server/containers.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../server/containers.js")>()),
    Containers: class extends Containers {
      constructor() {
        super("verify-plan303", memoryAttach);
        this.docker = fakeDocker as unknown as Docker;
      }
      override async ready() {
        return "sampleimage";
      }
      override async ensureVolume() {}
      override async assertNetwork() {}
      override async ensureOpenNetwork() {}
      override async finishContainer() {}
      override async cleanup() {}
    },
  }));
  vi.doMock("../server/check-environments.js", async (importOriginal) => ({
    ...(await importOriginal<object>()),
    CheckEnvironments: class {
      async cleanupAll() {}
    },
  }));
  vi.doMock("../server/config.js", async (importOriginal) => ({
    ...(await importOriginal<object>()),
    validateRunnerEnvironment() {},
    secrets: () => ({ runnerSecret: "sample303" }),
    subscriptionBrokerPort: () => 15313,
  }));
  vi.doMock("../server/subscription-identity.js", () => ({
    subscriptionIdentity: () => async () => {
      throw new Error("測試禁止讀取訂閱登入");
    },
  }));
  vi.stubEnv("RUNNER_LISTEN_PORT", "15312");
  try {
    vi.resetModules();
    await import("../server/runner-main.js");
    await check({
      workerInputs,
      options,
      extraNetworks,
      async phase(path, body) {
        const response = await servers[0].inject({
          method: "POST",
          url: "/" + path,
          headers: {
            "x-runner-key": "sample303",
            "content-type": "application/json",
          },
          payload: JSON.stringify(body),
        });
        return response.json();
      },
    });
  } finally {
    for (const app of servers) await app.close();
    vi.doUnmock("fastify");
    vi.doUnmock("../server/runner-auth.js");
    vi.doUnmock("../server/config.js");
    vi.doUnmock("../server/containers.js");
    vi.doUnmock("../server/check-environments.js");
    vi.doUnmock("../server/subscription-identity.js");
    vi.unstubAllEnvs();
  }
}
