// Static checks only. Never evaluate caller expressions or report option values.
const targets = [
  {
    name: "createOtlpTracerProvider",
    from: "@absolutejs/telemetry/otlp-http",
    fields: {
      endpoint: "string",
      attributeFilter: "function",
      redact: "function",
      serviceName: "string",
      serviceVersion: "string",
      scheduledDelayMs: "number",
      maxBatchSize: "number",
      maxQueueSize: "number",
      sampleRatio: "number",
      clock: "function",
      hrClock: "function",
      timeoutMs: "number",
      onError: "function",
    },
  },
];
function inspectTelemetry(review, { absent, unknown }) {
  const { call, errors, pending } = review;
  const target = targets.find(
    (entry) => entry.name === call.name && entry.from === call.from,
  );
  for (const [key, kind] of Object.entries(target.fields)) {
    const field = call.argumentField?.(0, key);
    if (!field || field.literal === absent) {
      continue;
    }
    const { literal: value, callback } = field;
    if (value === unknown && callback === unknown) {
      pending.add(key);
      continue;
    }
    const valid = Array.isArray(kind)
      ? kind.includes(value)
      : kind === "function"
        ? callback === true
        : typeof value === kind;
    if (!valid) {
      errors.add(
        "Set " +
          key +
          " to " +
          (Array.isArray(kind) ? "one of " + kind.join(", ") : "a " + kind),
      );
      continue;
    }
    if (
      ["maxBatchSize", "maxQueueSize", "timeoutMs"].includes(key) &&
      !(Number.isSafeInteger(value) && value > 0)
    )
      errors.add("Use a positive integer for " + key);
    if (["sampleRatio"].includes(key) && !(value >= 0 && value <= 1))
      errors.add("Use a ratio from 0 to 1 for " + key);
  }
  const batch = call.literal("maxBatchSize"),
    queue = call.literal("maxQueueSize");
  if (typeof batch === "number" && typeof queue === "number" && batch > queue)
    review.warnings.add("Keep the span batch within the queue capacity");
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "telemetry diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspectTelemetry);
  },
};
