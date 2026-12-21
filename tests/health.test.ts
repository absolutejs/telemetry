import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/pglite";
import { createAgentTelemetryObserver } from "../src/agent";
import { createDrizzleTraceStore } from "../src/drizzle";
import {
  clearTelemetryHealthLog,
  createTelemetryHealthChecks,
  type TelemetryHealthCheckName,
  type TelemetryHealthOptions,
} from "../src/health";
import {
  recordTelemetryProblem,
  startTelemetryWait,
  telemetryFailureKind,
} from "../src/healthLog";
import { createNoopTracer } from "../src/index";
import {
  createOtlpTracerProvider,
  type OtlpExporterOptions,
} from "../src/otlpHttp";
import {
  createMemoryTraceStore,
  createTraceStoreSpanExporter,
  projectStoredSpan,
  type ReadableSpanLike,
  type SpanExportResult,
  type TraceStore,
} from "../src/store";

const MINUTE = 60_000;
const run = async (
  name: TelemetryHealthCheckName,
  options: TelemetryHealthOptions = {},
) => {
  const check = createTelemetryHealthChecks({ graceMs: 0, ...options }).find(
    (candidate) => candidate.name === name,
  );
  if (!check) throw new Error(`no ${name}`);

  return check.check();
};
const status = async (
  name: TelemetryHealthCheckName,
  options?: TelemetryHealthOptions,
) => (await run(name, options)).status;
const later = (ms: number) => ({ now: () => Date.now() + ms });

type Sent = {
  resourceSpans: {
    scopeSpans: {
      scope: { name: string };
      spans: { kind: number; name: string; status: { code: number } }[];
    }[];
  }[];
};
/** A collector whose answer can change. */
const collector = (extra: Partial<OtlpExporterOptions> = {}) => {
  const state: { answer: () => Response | Promise<Response>; sent: Sent[] } = {
    answer: () => new Response("{}"),
    sent: [],
  };
  const provider = createOtlpTracerProvider({
    endpoint: "https://collector.secret/v1/traces",
    fetch: (async (_: unknown, init?: RequestInit) => {
      state.sent.push(JSON.parse(String(init?.body)));

      return state.answer();
    }) as unknown as typeof fetch,
    onError: () => {},
    serviceName: "api",
    ...extra,
  });
  const span = (name = "work") => provider.getTracer("t").startSpan(name).end();
  const names = () =>
    state.sent.flatMap(({ resourceSpans }) =>
      resourceSpans.flatMap(({ scopeSpans }) =>
        scopeSpans.flatMap(({ spans }) => spans.map(({ name }) => name)),
      ),
    );

  return { names, provider, span, state };
};
const unavailable = () => new Response(null, { status: 503 });

const readable = (
  spanId = "0011223344556677",
  name = "request",
): ReadableSpanLike => ({
  attributes: {},
  duration: [0, 1],
  endTime: [1_800_000_000, 1],
  events: [],
  kind: 1,
  links: [],
  name,
  resource: { attributes: {} },
  spanContext: () => ({
    spanId,
    traceFlags: 1,
    traceId: "0123456789abcdef0123456789abcdef",
  }),
  startTime: [1_800_000_000, 0],
  status: { code: 0 },
});
const storeSpans = (
  store: TraceStore,
  spans: ReadableSpanLike[],
  onError?: (error: unknown) => void,
) =>
  new Promise<SpanExportResult>((resolve) =>
    createTraceStoreSpanExporter({ onError, store }).export(spans, resolve),
  );

beforeEach(clearTelemetryHealthLog);

describe("telemetry health checks", () => {
  test("pass when nothing has happened, and when spans arrive", async () => {
    const pass = async () => {
      for (const check of createTelemetryHealthChecks({ graceMs: 0 }))
        expect((await check.check()).status).toBe("pass");
    };
    await pass();
    const { provider, span } = collector();
    for (let index = 0; index < 30; index += 1) span();
    await provider.shutdown();
    await pass();
    expect((await run("telemetry_lost")).observed).toMatchObject({
      delivered: 30,
    });
  });

  test("describe themselves, for the team unless told otherwise", () => {
    const described = new Map(
      createTelemetryHealthChecks({
        describe: { telemetry_export: { audience: "public", title: "Traces" } },
        exclude: ["telemetry_cleanup"],
        group: "Monitoring",
      }).map((check) => [check.name, check.describe]),
    );
    expect(described.has("telemetry_cleanup")).toBe(false);
    expect(described.get("telemetry_export")).toMatchObject({
      audience: "public",
      group: "Monitoring",
      source: "@absolutejs/telemetry",
      title: "Traces",
    });
    expect(described.get("telemetry_lost")?.audience).toBe("team");
    expect(described.get("telemetry_lost")).not.toHaveProperty("group");
  });

  test("pass during the grace period, and forget old failures", async () => {
    for (let index = 0; index < 3; index += 1)
      recordTelemetryProblem("export", "api", "down");
    const result = await run("telemetry_export", { graceMs: MINUTE });
    expect(result.status).toBe("pass");
    expect(result.observed?.wouldBe).toBe("fail");
    expect(await status("telemetry_export")).toBe("fail");
    expect(await status("telemetry_export", later(10 * MINUTE))).toBe("pass");
  });

  test("failures are told apart by their cause", () => {
    const kind = (cause: unknown) =>
      telemetryFailureKind(new Error("failed", { cause }));
    expect(kind({ code: "42P01" })).toBe("not-set-up");
    expect(kind({ status: 401 })).toBe("credentials");
    expect(kind({ status: 429 })).toBe("busy");
    expect(kind({ name: "TimeoutError" })).toBe("timeout");
    expect(kind({ status: 503 })).toBe("down");
    expect(kind({ status: 400 })).toBe("rejected");
  });
});

describe("sending spans", () => {
  test("a batch waits out an outage", async () => {
    const { names, provider, span, state } = collector();
    state.answer = unavailable;
    span("first");
    for (let index = 0; index < 8; index += 1) await provider.flush();
    const result = await run("telemetry_export");
    expect(result).toMatchObject({
      message: "Sending traces failed 8 times in a row: it can't be reached",
      status: "fail",
    });
    expect(JSON.stringify(result)).not.toMatch(/secret|first|api/u);
    expect(await status("telemetry_lost")).toBe("pass");
    expect(provider.metrics().queued).toBe(1);

    state.answer = () => new Response("{}");
    state.sent.length = 0;
    span("second");
    await provider.flush();
    expect(names()).toEqual(["first", "second"]);
    expect(provider.metrics()).toMatchObject({ exported: 2, queued: 0 });
  });

  test("it is sent again by itself", async () => {
    const { provider, span, state } = collector({ scheduledDelayMs: 1 });
    state.answer = () => {
      state.answer = () => new Response("{}");

      return unavailable();
    };
    span();
    await Bun.sleep(1_300);
    expect(provider.metrics()).toMatchObject({ batchErrors: 1, exported: 1 });
  });

  test("a refused key fails at once, and isn't tried again", async () => {
    const { provider, span, state } = collector();
    state.answer = () => new Response(null, { status: 401 });
    span();
    await provider.flush();
    await provider.flush();
    expect(state.sent).toHaveLength(1);
    expect((await run("telemetry_export")).message).toContain(
      "key or password is refused",
    );
    expect(await status("telemetry_export")).toBe("fail");
    expect((await run("telemetry_lost")).observed).toMatchObject({ lost: 1 });
  });

  test("spans a collector refuses out of a batch are counted", async () => {
    const { provider, span, state } = collector();
    state.answer = () =>
      Response.json({ partialSuccess: { rejectedSpans: "2" } });
    for (let index = 0; index < 5; index += 1) span();
    await provider.flush();
    expect(provider.metrics().exported).toBe(3);
    expect((await run("telemetry_lost")).observed).toMatchObject({
      delivered: 3,
      lost: 2,
    });
  });

  test("a flush during an export waits for it, then sends the rest", async () => {
    const { names, provider, span, state } = collector({ maxBatchSize: 1 });
    let answer = () => {};
    state.answer = () =>
      new Promise<Response>((resolve) => {
        answer = () => resolve(new Response("{}"));
      });
    span("one");
    state.answer = () => new Response("{}");
    span("two");
    expect(names()).toEqual(["one"]);
    const flushed = provider.flush();
    expect(
      await Promise.race([flushed, Bun.sleep(20).then(() => "waits")]),
    ).toBe("waits");
    answer();
    await flushed;
    expect(names()).toEqual(["one", "two"]);
  });

  test("a collector that never answers times out", async () => {
    const { provider, span, state } = collector({ timeoutMs: 20 });
    state.answer = () => new Promise<Response>(() => {});
    for (let index = 0; index < 3; index += 1) {
      span();
      await provider.flush();
    }
    expect((await run("telemetry_export")).message).toContain(
      "doesn't answer in time",
    );
  });

  test("a full queue warns, then loses spans; so does a shutdown", async () => {
    const { provider, span, state } = collector({ maxQueueSize: 4 });
    state.answer = unavailable;
    for (let index = 0; index < 2; index += 1) span();
    expect(await status("telemetry_backlog")).toBe("warn");
    for (let index = 0; index < 3; index += 1) span();
    expect(await status("telemetry_backlog")).toBe("fail");
    expect((await run("telemetry_lost")).observed).toMatchObject({ lost: 1 });
    await provider.shutdown();
    expect((await run("telemetry_lost")).observed).toMatchObject({ lost: 5 });
    expect(await status("telemetry_backlog")).toBe("pass");
  });

  test("a throwing onError is caught and seen", async () => {
    const { provider, span, state } = collector({
      onError: () => {
        throw new Error("hook");
      },
    });
    state.answer = unavailable;
    for (let index = 0; index < 3; index += 1) {
      span();
      await provider.flush();
    }
    expect(await status("telemetry_callbacks")).toBe("fail");
  });

  test("spans keep their own tracer's name, kind and fractional times", async () => {
    const { provider, state } = collector();
    const sync = provider.getTracer("sync");
    provider.getTracer("queue");
    sync.startActiveSpan("a", { kind: 1, startTime: 1.5 }, (active) => {
      active.addEvent("e", undefined, 2.25);
      active.setStatus({ code: 1 });
      active.end(3.75);
    });
    await provider.flush();
    expect(state.sent[0]?.resourceSpans[0]?.scopeSpans[0]).toMatchObject({
      scope: { name: "sync" },
      spans: [
        {
          endTimeUnixNano: "3750000",
          kind: 2,
          startTimeUnixNano: "1500000",
          status: { code: 1 },
        },
      ],
    });
  });
});

describe("storing spans", () => {
  test("a missing table fails every part that needs it, at once", async () => {
    const client = new PGlite();
    const store = createDrizzleTraceStore({ db: drizzle({ client }) });
    expect((await storeSpans(store, [readable()])).code).toBe(1);
    await expect(store.getStats()).rejects.toThrow();
    await expect(store.prune("1")).rejects.toThrow();
    for (const name of [
      "telemetry_storage",
      "telemetry_reading",
      "telemetry_cleanup",
    ] as const) {
      const result = await run(name);
      expect(result.status).toBe("fail");
      expect(result.message).toContain("tables are missing");
    }
    await client.close();
  });

  test("one span without a valid id doesn't lose its batch", async () => {
    const store = createMemoryTraceStore();
    const errors: unknown[] = [];
    const result = await storeSpans(
      store,
      [readable("bad"), readable()],
      (error) => errors.push(error),
    );
    expect(result.code).toBe(0);
    expect((await store.getStats()).spanCount).toBe(1);
    expect(errors).toHaveLength(1);
    expect((await run("telemetry_lost")).observed).toMatchObject({ lost: 1 });
  });

  test("the caller hears back even when onError throws", async () => {
    const store = {
      ...createMemoryTraceStore(),
      write: () => Promise.reject(new Error("no")),
    };
    const result = await storeSpans(store, [readable()], () => {
      throw new Error("hook");
    });
    expect(result.code).toBe(1);
    expect((await run("telemetry_callbacks")).observed).toMatchObject({
      failures: 1,
    });
  });

  test("a shutdown waits for writes in progress", async () => {
    let written = false;
    const exporter = createTraceStoreSpanExporter({
      store: {
        ...createMemoryTraceStore(),
        write: async () => {
          await Bun.sleep(20);
          written = true;
        },
      },
    });
    exporter.export([readable()], () => {});
    await exporter.shutdown();
    expect(written).toBe(true);
  });

  test("a write that never answers warns", async () => {
    const over = startTelemetryWait("storage");
    expect(await status("telemetry_storage", later(2 * MINUTE))).toBe("warn");
    over();
    expect(await status("telemetry_storage", later(2 * MINUTE))).toBe("pass");
  });

  test("a NUL is removed, because PostgreSQL refuses it", () => {
    expect(projectStoredSpan(readable(undefined, "a\0b")).name).toBe("ab");
  });

  test("rejects zero span identifiers", () => {
    expect(() => projectStoredSpan(readable("0".repeat(16)))).toThrow(
      "invalid",
    );
  });
  test("a full memory store replaces a whole batch quickly", async () => {
    const store = createMemoryTraceStore({ maxSpans: 5_000 });
    const batch = (from: number, size: number) =>
      Array.from({ length: size }, (_, index) =>
        projectStoredSpan({
          ...readable((from + index + 1).toString(16).padStart(16, "0")),
          startTime: [1_800_000_000, from + index],
        }),
      );
    await store.write(batch(0, 5_000));
    const startedAt = performance.now();
    await store.write(batch(5_000, 500));
    expect(performance.now() - startedAt).toBeLessThan(500);
    const stats = await store.getStats();
    expect(stats.spanCount).toBe(5_000);
    expect(stats.oldestStartedAtUnixNano).toBe("1800000000000000500");
  });
});

test("an agent's run survives a broken extra attribute", async () => {
  const observe = createAgentTelemetryObserver(createNoopTracer(), {
    additionalAttributes: () => {
      throw new Error("bug");
    },
  });
  for (let index = 0; index < 3; index += 1)
    await observe({
      run: {
        actor: { agentId: "a", tenantId: "t", userId: "u" },
        agent: {
          descriptorDigest: "d",
          descriptorId: "i",
          descriptorVersion: "1",
        },
        id: "r",
        status: "running",
        usage: {
          actions: 0,
          costMicros: 0,
          inputTokens: 0,
          outputTokens: 0,
          spendMinor: 0,
          wallTimeMs: 0,
        },
      },
      type: "run.created",
    });
  expect(await status("telemetry_callbacks")).toBe("fail");
});
