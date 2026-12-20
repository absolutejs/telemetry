// What the package saw while it ran, for the checks in
// `@absolutejs/telemetry/health`: sending spans, storing, reading and removing
// them, the app's callbacks, and how many spans were lost.
//
// The log is per process and lives on `globalThis` under a registered symbol,
// so every bundled entry point shares one log. Nothing from a span is kept.

export type TelemetryHealthSeries =
  | "callbacks"
  | "cleanup"
  | "export"
  | "reading"
  | "storage";

/** A failure's meaning. Refused credentials last until someone acts. */
export type TelemetryFailureKind =
  | "credentials"
  | "busy"
  | "timeout"
  | "down"
  /** The database tables are missing or out of date. Lasts, as above. */
  | "not-set-up"
  | "rejected"
  /** Not a span at all: its ids are wrong. */
  | "invalid"
  | "error";

export type TelemetryHealthEvent = {
  at: number;
  /** The part, so each is judged by itself. Never anything from a span. */
  key: string;
  kind: TelemetryFailureKind | "success";
  ok: boolean;
};

export type TelemetryHealthCounts = { failed: number; ok: number };

type TelemetryHealthLog = {
  /** Every outcome by minute: events are spaced and capped, shares are not. */
  counts: Map<string, Map<number, TelemetryHealthCounts>>;
  lastSuccess: Map<string, number>;
  queues: Set<{ counters: WeakRef<{ queued: number }>; limit: number }>;
  series: Map<TelemetryHealthSeries, TelemetryHealthEvent[]>;
  waiting: Map<symbol, { series: TelemetryHealthSeries; startedAt: number }>;
};

const MINUTE = 60_000;
const RETENTION_MS = 60 * MINUTE;
const MAX_EVENTS = 500;
const SUCCESS_SPACING_MS = 1_000;
const SPANS = "spans:all";
const STATE = Symbol.for("@absolutejs/telemetry/health-log");

const isLog = (value: unknown): value is TelemetryHealthLog =>
  value instanceof Object &&
  Reflect.get(value, "series") instanceof Map &&
  Reflect.get(value, "counts") instanceof Map &&
  Reflect.get(value, "queues") instanceof Set;

const sharedLog = () => {
  const existing: unknown = Reflect.get(globalThis, STATE);
  if (isLog(existing)) return existing;
  const fresh: TelemetryHealthLog = {
    counts: new Map(),
    lastSuccess: new Map(),
    queues: new Set(),
    series: new Map(),
    waiting: new Map(),
  };
  Reflect.set(globalThis, STATE, fresh);

  return fresh;
};

const log = sharedLog();

const count = (
  name: string,
  added: Partial<TelemetryHealthCounts>,
  when: number,
) => {
  const minutes = log.counts.get(name) ?? new Map();
  log.counts.set(name, minutes);
  const minute = Math.floor(when / MINUTE) * MINUTE;
  let counts = minutes.get(minute);
  if (!counts) {
    counts = { failed: 0, ok: 0 };
    minutes.set(minute, counts);
    for (const at of minutes.keys())
      if (at < when - RETENTION_MS) minutes.delete(at);
  }
  counts.failed += added.failed ?? 0;
  counts.ok += added.ok ?? 0;
};

const append = (series: TelemetryHealthSeries, event: TelemetryHealthEvent) => {
  const events = log.series.get(series) ?? [];
  events.push(event);
  if (events.length >= MAX_EVENTS * 2) events.splice(0, MAX_EVENTS);
  log.series.set(series, events);
};

/** Success events are spaced a second apart, but the first one after a failure
 *  is always kept: "in a row" must mean nothing worked in between. */
export const recordTelemetrySuccess = (
  series: TelemetryHealthSeries,
  key: string,
  when = Date.now(),
) => {
  const name = `${series}:${key}`;
  count(name, { ok: 1 }, when);
  const last = log.lastSuccess.get(name);
  if (last !== undefined && when - last < SUCCESS_SPACING_MS) return;
  log.lastSuccess.set(name, when);
  append(series, { at: when, key, kind: "success", ok: true });
};

export const recordTelemetryProblem = (
  series: TelemetryHealthSeries,
  key: string,
  kind: TelemetryFailureKind,
  when = Date.now(),
) => {
  const name = `${series}:${key}`;
  count(name, { failed: 1 }, when);
  log.lastSuccess.delete(name);
  append(series, { at: when, key, kind, ok: false });
};

/** Spans that arrived, or never will. */
export const recordSpans = (
  delivered: number,
  lost: number,
  when = Date.now(),
) => count(SPANS, { failed: lost, ok: delivered }, when);

const read = (value: unknown, name: string): unknown =>
  value instanceof Object ? Reflect.get(value, name) : undefined;

const MAX_CAUSES = 5;
/* Typed failures wrap the driver's error, so the reason is a few causes down. */
const causesOf = (error: unknown) => {
  const chain: unknown[] = [];
  for (
    let link = error;
    link instanceof Object &&
    chain.length < MAX_CAUSES &&
    !chain.includes(link);
    link = read(link, "cause")
  )
    chain.push(link);

  return chain;
};

const kindOf = (error: unknown): TelemetryFailureKind => {
  const text = ["name", "code", "message"]
    .map((name) => read(error, name))
    .filter((part) => typeof part === "string")
    .join(" ");
  const status = Number(read(error, "status") ?? read(error, "statusCode"));
  const state = String(read(error, "errno") ?? read(error, "code") ?? "");
  if (
    /^(?:3F000|42703|42P01)$/u.test(state) ||
    /relation .* does not exist|no such table/iu.test(text)
  )
    return "not-set-up";
  if (
    status === 401 ||
    status === 403 ||
    /^(?:28\w{3}|42501)$/u.test(state) ||
    /password authentication failed|permission denied|unauthori[sz]ed/iu.test(
      text,
    )
  )
    return "credentials";
  if (
    status === 429 ||
    /^53\w{3}$/u.test(state) ||
    /rate.?limit|too many (?:requests|clients|connections)/iu.test(text)
  )
    return "busy";
  if (
    status === 408 ||
    state === "57014" ||
    /TimeoutError|ETIMEDOUT|timed? ?out/iu.test(text)
  )
    return "timeout";
  if (
    (status >= 500 && status < 600) ||
    /^(?:08|57P)/u.test(state) ||
    /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EPIPE|ConnectionRefused|fetch failed|unable to connect|connection (?:closed|ended|terminated)|CONNECTION_/iu.test(
      text,
    )
  )
    return "down";
  if (status >= 400 && status < 500) return "rejected";

  return "error";
};

/** The first cause that says more than "it failed". */
export const telemetryFailureKind = (error: unknown): TelemetryFailureKind =>
  causesOf(error)
    .map(kindOf)
    .find((kind) => kind !== "error") ?? "error";

export const recordTelemetryFailure = (
  series: TelemetryHealthSeries,
  key: string,
  error: unknown,
) => recordTelemetryProblem(series, key, telemetryFailureKind(error));

/** Note that something started; call the result when it is over. */
export const startTelemetryWait = (series: TelemetryHealthSeries) => {
  const wait = Symbol(series);
  log.waiting.set(wait, { series, startedAt: Date.now() });

  return () => void log.waiting.delete(wait);
};

const countsSince = (name: string, since: number, until = Infinity) => {
  const total: TelemetryHealthCounts = { failed: 0, ok: 0 };
  for (const [minute, counts] of log.counts.get(name) ?? []) {
    if (minute + MINUTE <= since || minute >= until) continue;
    total.failed += counts.failed;
    total.ok += counts.ok;
  }

  return total;
};
export const telemetryCounts = (
  series: TelemetryHealthSeries,
  key: string,
  since: number,
) => countsSince(`${series}:${key}`, since);
export const spansSince = (since: number) => countsSince(SPANS, since);

export type QueueGauge = { limit: number; queued: number };
/** Follow a provider's queue for as long as the provider is in use. */
export const watchQueue = (counters: { queued: number }, limit: number) => {
  for (const gauge of log.queues)
    if (!gauge.counters.deref()) log.queues.delete(gauge);
  log.queues.add({ counters: new WeakRef(counters), limit });
};
export const queueGauges = (): QueueGauge[] =>
  [...log.queues].flatMap(({ counters, limit }) => {
    const live = counters.deref();

    return live ? [{ limit, queued: live.queued }] : [];
  });

export const telemetryWaitingSince = (series: TelemetryHealthSeries) =>
  [...log.waiting.values()]
    .filter((wait) => wait.series === series)
    .map((wait) => wait.startedAt);

export const telemetryHealthEvents = (series: TelemetryHealthSeries) => {
  const oldest = Date.now() - RETENTION_MS;

  return (log.series.get(series) ?? []).filter((event) => event.at >= oldest);
};

/** Forget everything recorded, for tests. */
export const clearTelemetryHealthLog = () => {
  log.counts.clear();
  log.lastSuccess.clear();
  log.queues.clear();
  log.series.clear();
  log.waiting.clear();
};
