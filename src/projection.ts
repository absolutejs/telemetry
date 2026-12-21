import type {
  TelemetryAttributeScalar,
  TelemetryAttributes,
  TelemetryAttributeValue,
} from "./store";
export const MAX_ATTRIBUTE_COUNT = 128;
export const MAX_ATTRIBUTE_KEY_LENGTH = 256;
export const MAX_ATTRIBUTE_STRING_LENGTH = 4_096;
export const MAX_EVENT_COUNT = 128;

export const MAX_NAME_LENGTH = 512;
const SECRET_ATTRIBUTE =
  /(^|[._-])(authorization|cookie|credential|password|secret|token|api[._-]?key|accessToken|refreshToken|clientSecret|setCookie)($|[._-])/i;
const PAYLOAD_ATTRIBUTE =
  /^(db\.statement|db\.query\.text|url\.query|http\.(request|response)\.body|messaging\.message\.body|rpc\.(request|response)\.metadata)$/i;

export const validTraceId = (value: string) =>
  typeof value === "string" &&
  !/^0+$/.test(value) &&
  /^[0-9a-f]{32}$/i.test(value);
export const validSpanId = (value: string) =>
  typeof value === "string" &&
  !/^0+$/.test(value) &&
  /^[0-9a-f]{16}$/i.test(value);

/* PostgreSQL refuses a NUL in text, and one would lose the whole batch. */
export const bounded = (value: string, maximum: number) =>
  value.replaceAll("\0", "").slice(0, maximum);

const sanitizeUrl = (value: string) => {
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    url.hash = "";
    url.search = "";
    return url.toString();
  } catch {
    return value.includes("@")
      ? "[redacted]"
      : (value.split(/[?#]/u, 1)[0] ?? "");
  }
};

const scalar = (
  value: unknown,
  key: string,
  redact: (value: string) => string,
): TelemetryAttributeScalar | undefined => {
  if (typeof value === "boolean" || typeof value === "number")
    return Number.isFinite(value) || typeof value === "boolean"
      ? value
      : undefined;
  if (typeof value !== "string") return undefined;
  const safe = /(^|[._-])(url|url[._-]full|http[._-]target)$/i.test(key)
    ? sanitizeUrl(value)
    : value;
  return bounded(redact(safe), MAX_ATTRIBUTE_STRING_LENGTH);
};

export const attributesFrom = (
  input: Record<string, unknown> | undefined,
  redact: (value: string) => string,
  attributeFilter: (key: string) => boolean,
): TelemetryAttributes => {
  const entries: Array<[string, TelemetryAttributeValue]> = [];
  for (const [rawKey, rawValue] of Object.entries(input ?? {})) {
    if (entries.length >= MAX_ATTRIBUTE_COUNT) break;
    if (rawKey.length > MAX_ATTRIBUTE_KEY_LENGTH || rawKey.includes("\0"))
      continue;
    const key = rawKey;
    if (
      !key ||
      SECRET_ATTRIBUTE.test(key) ||
      PAYLOAD_ATTRIBUTE.test(key) ||
      attributeFilter(key) !== true
    )
      continue;
    if (Array.isArray(rawValue)) {
      const values = rawValue
        .slice(0, MAX_ATTRIBUTE_COUNT)
        .map((value) => scalar(value, key, redact))
        .filter(
          (value): value is TelemetryAttributeScalar => value !== undefined,
        );
      if (values.length > 0) entries.push([key, values]);
      continue;
    }
    const value = scalar(rawValue, key, redact);
    if (value !== undefined) entries.push([key, value]);
  }
  return Object.fromEntries(entries);
};
