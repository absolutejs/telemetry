import { describe, expect, test } from "bun:test";
import { getTableName, isTable } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { telemetryDrizzleSchema, telemetrySpans } from "../src/drizzle";

/*
 * Compiled by `bun run typecheck`: the exported table must stay assignable to
 * the installed drizzle-orm's PgTable (rc.5 added a required `isAlias` to the
 * table config, so tables built against an older drizzle stop type-checking in
 * consumers).
 */
const spansTable: PgTable = telemetrySpans;
const schemaSpansTable: PgTable = telemetryDrizzleSchema.telemetrySpans;

describe("drizzle table types", () => {
  test("the exported trace table is a drizzle PgTable", () => {
    expect(isTable(spansTable)).toBe(true);
    expect(getTableName(spansTable)).toBe("telemetry_spans");
    expect(schemaSpansTable).toBe(telemetrySpans);
  });
});
