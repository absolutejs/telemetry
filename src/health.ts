/**
 * `@absolutejs/telemetry/health` — tracing's own health checks, for
 * `@absolutejs/health`. Each check is described, so a status page can import
 * it: what it is called, what a failure means, and whether the public sees it.
 * All of them are for the team: people using the app notice none of this.
 *
 *   const checker = createHealthChecker({ checks: createTelemetryHealthChecks() });
 *
 * Nothing to wire, and quiet is never broken. What the spans say doesn't
 * matter: an app whose requests fail is not a broken tracer.
 */
import type {
  CheckResult,
  HealthCheckDefinition,
  HealthDescription,
  HealthStatus,
} from "@absolutejs/health";
import {
  queueGauges,
  spansSince,
  telemetryCounts,
  telemetryHealthEvents,
  telemetryWaitingSince,
  type TelemetryFailureKind,
  type TelemetryHealthEvent,
  type TelemetryHealthSeries,
} from "./healthLog";

export {
  clearTelemetryHealthLog,
  type TelemetryHealthEvent,
} from "./healthLog";

export type TelemetryHealthCheckName =
  | "telemetry_export"
  | "telemetry_storage"
  | "telemetry_lost"
  | "telemetry_backlog"
  | "telemetry_reading"
  | "telemetry_cleanup"
  | "telemetry_callbacks";

export type TelemetryHealthOptions = {
  /** Suggested status page heading, for checks you make public. */
  group?: string;
  /** The window failures are counted over. Default 5 min. */
  windowMs?: number;
  /** Failures in a row, with no success between, that fail a check. Default 3.
   *  Refused credentials and missing tables fail at once. */
  failAfter?: number;
  /** Share of attempts failing that warns. Default 0.01. */
  warnShare?: number;
  /** Something unanswered for this long warns. Default 1 min. */
  stuckAfterMs?: number;
  /** After the checks are created, how long a failing check passes (with
   *  `observed.wouldBe`). Default 2 min. */
  graceMs?: number;
  /** Leave out checks for parts the app doesn't use. */
  exclude?: readonly TelemetryHealthCheckName[];
  /** Per check: change its title, impact, audience, group or summary. */
  describe?: Partial<
    Record<TelemetryHealthCheckName, Partial<HealthDescription>>
  >;
  /** Clock, for tests. */
  now?: () => number;
};

const SOURCE = "@absolutejs/telemetry";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const PERCENT = 100;
const DEFAULT_WINDOW_MS = 5 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_STUCK_MS = MINUTE;
const DEFAULT_FAIL_AFTER = 3;
const DEFAULT_WARN_SHARE = 0.01;
/* Half of them failing is broken, even when others get through. */
const BROKEN_SHARE = 0.5;
const ATTEMPTS_TO_JUDGE = 5;
/* Fewer spans say little about a share. */
const MANY_TO_JUDGE = 20;
const BACKLOG_WARN = 0.5;
const BACKLOG_FAIL = 0.9;

/* These stay until someone acts, so one is enough. */
const LASTING: ReadonlySet<TelemetryHealthEvent["kind"]> = new Set([
  "credentials",
  "not-set-up",
] as const);
const REASONS: Partial<Record<TelemetryFailureKind, string>> = {
  busy: ": it is turning requests away",
  credentials: ": the key or password is refused",
  down: ": it can't be reached",
  invalid: ": they have no valid id",
  "not-set-up": ": its tables are missing or out of date",
  rejected: ": it refuses what is sent",
  timeout: ": it doesn't answer in time",
};

const verdict = (
  status: HealthStatus,
  message: string,
  observed?: Record<string, unknown>,
): CheckResult => ({ message, status, ...(observed && { observed }) });

const failuresInRow = (events: readonly TelemetryHealthEvent[]) =>
  events.slice(events.findLastIndex((event) => event.ok) + 1);

const plural = (count: number, word: string) =>
  `${count} ${word}${count === 1 ? "" : "s"}`;

const percent = (share: number) => Math.round(share * PERCENT * 10) / 10;

const reason = (events: readonly TelemetryHealthEvent[]) => {
  const [first] = events;

  return first &&
    first.kind !== "success" &&
    events.every((event) => event.kind === first.kind)
    ? (REASONS[first.kind] ?? "")
    : "";
};

export const createTelemetryHealthChecks = (
  options: TelemetryHealthOptions = {},
) => {
  const now = options.now ?? Date.now;
  const createdAt = now();
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
  const warnShare = options.warnShare ?? DEFAULT_WARN_SHARE;
  const stuckAfterMs = options.stuckAfterMs ?? DEFAULT_STUCK_MS;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const excluded = new Set(options.exclude ?? []);

  const graced = (result: CheckResult): CheckResult =>
    result.status !== "pass" && now() - createdAt < graceMs
      ? verdict("pass", `Starting: ${result.message}`, {
          ...result.observed,
          wouldBe: result.status,
        })
      : result;

  const checks: HealthCheckDefinition[] = [];
  const add = (
    name: TelemetryHealthCheckName,
    description: Omit<HealthDescription, "audience">,
    check: () => CheckResult,
  ) => {
    if (excluded.has(name)) return;
    const audience = options.describe?.[name]?.audience ?? "team";
    checks.push({
      check: async () => graced(check()),
      describe: {
        ...(options.group && audience === "public" && { group: options.group }),
        ...description,
        ...options.describe?.[name],
        audience,
        source: SOURCE,
      },
      kind: "readiness",
      name,
    });
  };

  /* Each part is judged by itself, so one that always fails can't hide behind
   * the others. */
  const judge = (
    series: TelemetryHealthSeries,
    words: { failed: string; working: string },
  ) => {
    const since = now() - windowMs;
    const events = telemetryHealthEvents(series).filter(
      (event) => event.at >= since,
    );
    const steps = [...new Set(events.map((event) => event.key))].map((key) => {
      const own = events.filter((event) => event.key === key);
      const counts = telemetryCounts(series, key, since);

      return {
        counts,
        failures: own.filter((event) => !event.ok),
        row: failuresInRow(own),
        share: counts.failed / Math.max(1, counts.failed + counts.ok),
      };
    });
    const worst = steps.toSorted((a, b) => b.row.length - a.row.length);
    const stuck = telemetryWaitingSince(series).filter(
      (startedAt) => now() - startedAt >= stuckAfterMs,
    ).length;
    const observed = {
      failures: steps.reduce((sum, step) => sum + step.counts.failed, 0),
      failuresInRow: worst[0]?.row.length ?? 0,
      stuck,
      successes: steps.reduce((sum, step) => sum + step.counts.ok, 0),
      windowMs,
    };
    const lasting = worst.find(({ row }) =>
      LASTING.has(row.at(-1)?.kind ?? "success"),
    );
    if (lasting)
      return verdict(
        "fail",
        `${words.failed}${reason(lasting.row.slice(-1))}`,
        observed,
      );
    const [longest] = worst;
    if (longest && longest.row.length >= failAfter)
      return verdict(
        "fail",
        `${words.failed} ${plural(longest.row.length, "time")} in a row${reason(longest.row)}`,
        observed,
      );
    const message = (step: (typeof steps)[number]) =>
      `${words.failed} ${plural(step.counts.failed, "time")} in the last ${windowMs / MINUTE} min${reason(step.failures)}`;
    const broken = steps.find(
      ({ counts, share }) =>
        counts.failed + counts.ok >= ATTEMPTS_TO_JUDGE && share >= BROKEN_SHARE,
    );
    if (broken) return verdict("fail", message(broken), observed);
    const some = steps.find(
      ({ failures, share }) => failures.length > 0 && share >= warnShare,
    );
    if (some) return verdict("warn", message(some), observed);
    if (stuck > 0)
      return verdict(
        "warn",
        `${words.failed}: ${stuck} unanswered for over ${Math.round(stuckAfterMs / 1_000)} seconds`,
        observed,
      );

    return verdict("pass", words.working, observed);
  };

  add(
    "telemetry_export",
    {
      impact: "degraded",
      summary:
        "Traces don't reach the service that collects them, so slow or failing requests are harder to look into.",
      title: "Sending traces",
    },
    () =>
      judge("export", {
        failed: "Sending traces failed",
        working: "Traces reach the collector",
      }),
  );

  add(
    "telemetry_storage",
    {
      impact: "degraded",
      summary:
        "Traces can't be saved, so slow or failing requests are harder to look into.",
      title: "Saving traces",
    },
    () =>
      judge("storage", {
        failed: "Saving traces failed",
        working: "Traces are being saved",
      }),
  );

  add(
    "telemetry_lost",
    {
      impact: "degraded",
      summary: "Parts of some traces were lost for good, so they have gaps.",
      title: "Lost spans",
    },
    () => {
      const { failed, ok } = spansSince(now() - HOUR);
      const observed = {
        delivered: ok,
        lost: failed,
        lostPercent: percent(failed / Math.max(1, failed + ok)),
      };
      if (failed === 0)
        return verdict("pass", "No spans were lost in the last hour", observed);

      return verdict(
        failed + ok >= MANY_TO_JUDGE && failed >= ok ? "fail" : "warn",
        `${plural(failed, "span")} lost in the last hour`,
        observed,
      );
    },
  );

  add(
    "telemetry_backlog",
    {
      impact: "degraded",
      summary:
        "Spans come in faster than they are sent. When the queue is full, new ones are dropped.",
      title: "Spans waiting to be sent",
    },
    () => {
      const fullest = queueGauges().toSorted(
        (a, b) => b.queued / b.limit - a.queued / a.limit,
      )[0] ?? { limit: 1, queued: 0 };
      const share = fullest.queued / fullest.limit;
      if (share < BACKLOG_WARN)
        return verdict("pass", "Spans are sent as they come in", fullest);

      return verdict(
        share >= BACKLOG_FAIL ? "fail" : "warn",
        `The queue of spans to send is ${percent(share)}% full`,
        fullest,
      );
    },
  );

  add(
    "telemetry_reading",
    {
      impact: "degraded",
      summary:
        "Saved traces can't be read, so pages that show them are empty or break.",
      title: "Reading traces",
    },
    () =>
      judge("reading", {
        failed: "Reading traces failed",
        working: "Traces can be read",
      }),
  );

  add(
    "telemetry_cleanup",
    {
      impact: "degraded",
      summary: "Old traces aren't removed, so the database keeps growing.",
      title: "Removing old traces",
    },
    () =>
      judge("cleanup", {
        failed: "Removing old traces failed",
        working: "Old traces are removed",
      }),
  );

  add(
    "telemetry_callbacks",
    {
      impact: "degraded",
      summary:
        "The app's own code around tracing breaks: what it does when sending fails, or the extra details it adds.",
      title: "Tracing callbacks",
    },
    () =>
      judge("callbacks", {
        failed: "A tracing callback failed",
        working: "Tracing callbacks work",
      }),
  );

  return checks;
};
