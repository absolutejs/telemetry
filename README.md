# @absolutejs/telemetry

Tiny shared OpenTelemetry substrate for the AbsoluteJS substrate
packages.

It also ships a provider-neutral agent observer at
`@absolutejs/telemetry/agent`. Pass `createAgentTelemetryObserver(tracer)`
directly as `@absolutejs/agent-runtime`'s `onEvent` callback to correlate
runs, signed discovery identities, steps, effects, budgets, and failures.
Prompts and effect payloads are excluded, and actor IDs are private by default.

**Docs:** [absolutejs.com/documentation/telemetry-package](https://absolutejs.com/documentation/telemetry-package)

**What it is.** Type-replicated OTel surface + noop implementations +
the `tracerOrNoop()` helper + `ABS_ATTRS` semantic conventions. ~250
LOC, zero runtime deps.

**What it solves.** The deep-research audit's G2 gap: substrate
packages (runtime / sync / queue / router / secrets / rate-limit /
isolated-jsc) need OTel spans for the "one trace from edge → runtime
→ sync → queue → secret" SRE narrative. Without a shared substrate,
every package writes its own peer-dep / noop-fallback boilerplate
and picks its own attribute names.

**How it's wired.** Every substrate package factory takes an
optional `tracerProvider?: TracerProvider`. Internally it calls:

```ts
const tracer = tracerOrNoop(options.tracerProvider, "@absolutejs/<pkg>");
```

and uses `tracer.startActiveSpan(name, options, fn)` in hot paths.
When the user passes their `@opentelemetry/api` `TracerProvider`, real
spans flow through. When they don't, the noop tracer executes the
callback with zero allocations.

## Install

```sh
bun add @absolutejs/telemetry
# Optional — only if you want real OTel spans:
bun add @opentelemetry/api @opentelemetry/sdk-node
```

The package has **no** runtime dependencies. It does not peer-dep
`@opentelemetry/api` — its types are structurally compatible, so a
real OTel `TracerProvider` satisfies the shape this package expects.

## Durable trace storage

`@absolutejs/telemetry` owns the provider-neutral `TraceStore` contract.
`createTraceStoreSpanExporter()` projects OpenTelemetry SDK spans into a
bounded, credential-safe stored shape and writes batches through that contract.
It drops secret-bearing attribute keys, strips URL query/hash values, bounds
attributes/events/links, drops request/response bodies and database statements
by default, supports an application-specific attribute allowlist, and preserves
nanosecond timestamps as strings.

`createFanoutSpanExporter()` sends each batch to multiple exporters and reports
partial failures without hiding a healthy destination. This supports durable
first-party storage alongside an optional OTLP collector without coupling the
storage contract to either provider.

Use `createMemoryTraceStore()` for tests. For production PostgreSQL/Neon
storage, import `createDrizzleTraceStore()` and `telemetryDrizzleSchema` from
`@absolutejs/telemetry/drizzle`. The exported table is intended for host-owned
Drizzle migrations. Writes are idempotent on `(trace_id, span_id)`; the store
supports filtered trace summaries, complete trace retrieval, retention through
`prune()`, aggregate storage statistics, bucketed error/latency time series,
per-service health summaries, and a parent/child service dependency map without
prescribing a hosted observability vendor. The in-memory implementation exposes
the same `TraceAnalyticsStore` interface for local development and tests.

## Usage

### As a substrate-package author

```ts
import {
  tracerOrNoop,
  ABS_ATTRS,
  type TracerProvider,
} from "@absolutejs/telemetry";

export type MyPackageOptions = {
  // existing options...
  tracerProvider?: TracerProvider;
};

export const createMyPackage = (options: MyPackageOptions) => {
  const tracer = tracerOrNoop(options.tracerProvider, "@absolutejs/my-package");

  return {
    doWork: async (input: string) => {
      return tracer.startActiveSpan(
        "my-package.doWork",
        { attributes: { [ABS_ATTRS.tenant]: input } },
        async (span) => {
          try {
            const result = await actuallyDoWork(input);
            return result;
          } catch (error) {
            span.recordException(error);
            throw error;
          } finally {
            span.end();
          }
        },
      );
    },
  };
};
```

Or use the convenience wrapper `withSpan(tracer, name, options, fn)`
that auto-sets `status` + `recordException` + `end()` for the common
case.

### As a consumer wiring it all together

```ts
import { NodeTracerProvider } from "@opentelemetry/sdk-node";
import { createMyPackage } from "@absolutejs/my-package";

const tracerProvider = new NodeTracerProvider({
  /* exporter, sampler, etc */
});
tracerProvider.register();

const pkg = createMyPackage({ tracerProvider });
// Spans now flow through to your configured exporter.
```

## API

### `tracerOrNoop(provider, name, version?)`

Returns `provider.getTracer(name, version)` if `provider` is defined;
otherwise a noop tracer. The canonical entry point for substrate
packages.

### `withSpan(tracer, name, options, fn)` / `withSpanSync(...)`

Wrap an async (or sync) callback in a span that auto-sets:

- `status: OK` on success
- `status: ERROR` + `recordException(error)` on throw
- `span.end()` in either case (`finally`)

```ts
const result = await withSpan(
  tracer,
  "sync.runMutation",
  { attributes: { [ABS_ATTRS.mutation]: "createIssue" } },
  async (span) => {
    span.setAttribute(ABS_ATTRS.mutationAttempt, 1);
    return await engine.runMutation("createIssue", args, ctx);
  },
);
```

### `createNoopSpan()` / `createNoopTracer()` / `createNoopTracerProvider()`

Singletons. Useful in tests + as default fallbacks.

### `ABS_ATTRS`

Standard attribute names. Use these instead of inline string literals
so cross-package queries (`abs.tenant = "acme"`) resolve in one
filter:

```
abs.tenant                  // tenant / shard key
abs.shard.id

// sync
abs.engine.id
abs.collection
abs.mutation
abs.mutation.attempt
abs.subscription.id
abs.batch.size
abs.cluster.origin

// queue
abs.job.id
abs.job.kind
abs.job.attempt
abs.job.max_attempts
abs.worker.id

// runtime
abs.runtime.key
abs.runtime.pid
abs.runtime.port
abs.runtime.exit_reason
abs.runtime.readiness_ms

// router
abs.route.shard
abs.route.decision

// secrets
abs.secret.name
abs.secret.fingerprint

// audit
abs.audit.kind

// handoff
abs.handoff.correlation_id
abs.handoff.operation
abs.handoff.outcome
abs.handoff.service
abs.handoff.source
abs.handoff.attempt
abs.handoff.contradiction
```

Adding NEW attributes is a minor bump; renaming an existing one is a
breaking change (anyone querying their span store has hard-coded the
old name).

### Type re-exports

`Tracer`, `Span`, `TracerProvider`, `SpanContext`, `SpanStatus`,
`SpanStatusCode`, `SpanKind`, `SpanOptions`, `Attributes`,
`AttributeValue`, `AbsAttrName`. Mirror `@opentelemetry/api` exactly;
a real OTel `TracerProvider` satisfies these types structurally.

`handoffSpanAttributes()` and `handoffSummarySpanAttributes()` project
`@absolutejs/handoff` evidence into these conventions without copying messages,
references, external ids, raw payloads, or customer data into spans.

## Health checks

`@absolutejs/telemetry/health` gives a status page its checks, for
[`@absolutejs/health`](https://github.com/absolutejs/health):

```ts
import { createHealthChecker } from "@absolutejs/health";
import { createTelemetryHealthChecks } from "@absolutejs/telemetry/health";

const checker = createHealthChecker({ checks: createTelemetryHealthChecks() });
```

| Check                 | Warns                                                                  | Fails                                                                        |
| --------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `telemetry_export`    | 1% of a provider's batches failed, or one hasn't finished for a minute | 3 in a row or half of them; at once for a refused key                        |
| `telemetry_storage`   | the same, for the trace store's writes                                 | 3 in a row or half of them; at once for a refused password or missing tables |
| `telemetry_lost`      | any span was lost for good, in the last hour                           | half of at least 20                                                          |
| `telemetry_backlog`   | a provider's queue is half full                                        | 90%                                                                          |
| `telemetry_reading`   | reading traces from the Drizzle store failed                           | as `telemetry_storage`                                                       |
| `telemetry_cleanup`   | `prune` on the Drizzle store failed                                    | as `telemetry_storage`                                                       |
| `telemetry_callbacks` | `onError` or `additionalAttributes` threw (each is judged by itself)   | 3 in a row or half of them                                                   |

All of them are for the team; `describe` can make one public. Everything records
as it runs, quiet is never broken, and messages never hold endpoints or anything
from a span. The official OpenTelemetry SDK's own exporters aren't seen; spans
it sends through `createTraceStoreSpanExporter` are.

Options: `windowMs` (5 min), `failAfter` (3), `warnShare` (0.01),
`stuckAfterMs` (1 min), `graceMs` (2 min after start, while a failing check
passes with `observed.wouldBe`), `exclude`, `describe` and `group`. The log is
per process: each instance reports what it saw itself.

## License

[Apache 2.0](./LICENSE). Tier B substrate-adjacent under the
AbsoluteJS licensing policy.

## Migration to 0.5

For the standalone OTLP JSON exporter, configure an HTTPS endpoint without
userinfo or fragments. Local tests may use HTTP on localhost, 127.0.0.1 or
[::1]. Redirects are refused. Custom fetch implementations must honor manual
redirect mode and cancellation. The per-attempt timeout covers the response
body, capped at 64 KiB. Empty successful replies and JSON objects are accepted.
Malformed acknowledgements count as failed without automatic replay. A lost
response or timeout can still cause duplicate delivery on retry. The queue
budget now includes in-flight spans. Use positive integer timer, queue and batch
settings up to 2147483647, and a sample ratio from zero through one.

The HTTP exporter shares the store's attribute filters. It omits exception
messages, stacks and status text. Use attributeFilter and redact for domain
data. Keep secrets out of names, labels and arbitrary fields. Error hooks
receive a generic failure or status and batch size. Never rely on a credential
filter alone. Regenerate all-zero IDs before projecting historical records.

Pass `{ parent: span.spanContext() }` to startSpan for explicit parentage.
A child inherits the trace ID and sampled bit. Use `root: true` to start over.
Only pass trusted contexts. The standalone provider does not read inbound
headers, make links into parents or track ambient async state. Use the full
OpenTelemetry SDK for automatic propagation. Existing core consumers on
0.4 can upgrade independently.
