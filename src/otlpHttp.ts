/**
 * @absolutejs/telemetry/otlp-http — zero-dependency OTLP-HTTP-JSON
 * span exporter. Implements the `TracerProvider` interface from
 * `./index`, so any substrate package taking a `tracerProvider`
 * option (sync, queue, runtime, etc.) can plug it in directly.
 *
 * Scope:
 *
 *   - Spans are batched in memory and flushed on a schedule (or when
 *     the queue fills).
 *   - Wire format is OTLP/JSON over HTTP (the OTel spec's
 *     standardized HTTP encoding). Most OTLP collectors accept
 *     either Protobuf or JSON; JSON has zero dependencies.
 *   - Head-based ratio sampling — sampled at root, propagated to
 *     every child span in the trace.
 *
 * Out of scope (use `@opentelemetry/sdk-node` if you need them):
 *
 *   - Async context propagation across `await` boundaries. Each call
 *     to `tracer.startSpan(name)` creates a fresh root unless the
 *     caller threads the parent explicitly (`options.links` or by
 *     calling `span.spanContext()` on a parent and using it).
 *   - W3C `traceparent` parsing on inbound HTTP requests.
 *   - OTLP/Protobuf encoding (use the official SDK for that).
 *   - Metric or log exports — this is the span exporter only.
 *
 * The trade is real but the audit surface is one repo, the bundle
 * is small (~10 KB), and the install footprint is zero peer deps.
 */

import type {
	Attributes,
	AttributeValue,
	Span,
	SpanContext,
	SpanOptions,
	SpanStatus,
	Tracer,
	TracerProvider
} from './index';
import {
	recordSpans,
	recordTelemetryFailure,
	recordTelemetryProblem,
	recordTelemetrySuccess,
	startTelemetryWait,
	watchQueue
} from './healthLog';
import { SpanStatusCode } from './index';

// =============================================================================
// Public options + result
// =============================================================================

export type OtlpExporterOptions = {
	/**
	 * Full OTLP traces endpoint, e.g.
	 * `http://localhost:4318/v1/traces` for a local collector,
	 * `https://otel.honeycomb.io/v1/traces` for Honeycomb, etc.
	 */
	endpoint: string;
	/** Required — appears on every exported span as `service.name`. */
	serviceName: string;
	/** Optional `service.version` resource attribute. */
	serviceVersion?: string;
	/** Optional additional HTTP headers (auth, tenant routing, etc.). */
	headers?: Record<string, string>;
	/** Resource attributes merged into the OTLP `resource.attributes`. */
	resourceAttributes?: Record<string, string>;
	/**
	 * Periodic flush interval. Default 5_000 ms. Spans are also flushed
	 * eagerly when `maxBatchSize` is reached.
	 */
	scheduledDelayMs?: number;
	/** Max spans per HTTP batch. Default 512. */
	maxBatchSize?: number;
	/**
	 * Max spans queued before we start dropping. Default 2048. Drops
	 * are counted in `metrics().droppedDueToQueueLimit`.
	 */
	maxQueueSize?: number;
	/**
	 * Head-based sample ratio in [0, 1]. Default 1.0 (export every
	 * span). Set to e.g. 0.1 to export 10% of traces. Sampled at root;
	 * all children of a sampled trace are also sampled.
	 */
	sampleRatio?: number;
	/** Override `fetch`. Useful for tests + injecting retry/auth. */
	fetch?: typeof fetch;
	/** Override `Date.now()`. Useful for deterministic tests. */
	clock?: () => number;
	/**
	 * Hi-res clock — nanoseconds since epoch as a `bigint`. Default
	 * uses `BigInt(Date.now()) * 1_000_000n + BigInt(process.hrtime.bigint() % 1_000_000n)`,
	 * which gives microsecond-grade precision on most platforms.
	 */
	hrClock?: () => bigint;
	/**
	 * Override the ID generator. Default uses `crypto.getRandomValues`.
	 */
	idGenerator?: {
		generateTraceId: () => string;
		generateSpanId: () => string;
	};
	/** How long one export may take. Default 10_000 ms. */
	timeoutMs?: number;
	/**
	 * Per-export error handler. Default `console.warn`. A batch the
	 * collector couldn't take (no connection, 408, 429, 502, 503, 504) is
	 * kept and sent again, up to 5 times with growing pauses; it counts
	 * towards `maxQueueSize` while it waits.
	 */
	onError?: (error: unknown, batchSize: number) => void;
};

export type OtlpProviderMetrics = {
	/** Spans currently in the in-memory queue. */
	queued: number;
	/** Total spans successfully exported. */
	exported: number;
	/** Total spans dropped because the queue was full. */
	droppedDueToQueueLimit: number;
	/** Total spans not exported because the sampler rejected them. */
	notSampled: number;
	/** Total spans the sampler kept. */
	sampled: number;
	/** Total batches POSTed. */
	batches: number;
	/** Total batches that failed the POST. */
	batchErrors: number;
};

export type OtlpTracerProvider = TracerProvider & {
	/** Send everything that is waiting, after the export in progress. Stops at
	 *  the first batch that has to be sent again later. */
	flush: () => Promise<void>;
	/**
	 * Stop scheduling exports, drain the queue, mark the provider
	 * closed. Subsequent `getTracer().startSpan()` calls still build
	 * spans but their `end()` will not enqueue.
	 */
	shutdown: () => Promise<void>;
	/** Operator visibility — cumulative counters since construction. */
	metrics: () => OtlpProviderMetrics;
};

// =============================================================================
// ID generation
// =============================================================================

const toHex = (bytes: Uint8Array): string => {
	let out = '';
	for (const b of bytes) out += b.toString(16).padStart(2, '0');
	return out;
};

const defaultIdGenerator = {
	generateSpanId: (): string => {
		const bytes = new Uint8Array(8);
		crypto.getRandomValues(bytes);
		return toHex(bytes);
	},
	generateTraceId: (): string => {
		const bytes = new Uint8Array(16);
		crypto.getRandomValues(bytes);
		return toHex(bytes);
	}
};

// =============================================================================
// Internal span record (what gets queued for export)
// =============================================================================

type SpanEventRecord = {
	name: string;
	time: bigint;
	attributes?: Attributes;
};

type EndedSpan = {
	traceId: string;
	spanId: string;
	parentSpanId?: string;
	name: string;
	kind: number;
	startTime: bigint;
	endTime: bigint;
	attributes: Attributes;
	events: SpanEventRecord[];
	status: SpanStatus;
	scopeName: string;
	scopeVersion?: string;
};

// =============================================================================
// OTLP/JSON encoding (per
// https://github.com/open-telemetry/opentelemetry-proto/blob/main/docs/specification.md#otlphttp)
// =============================================================================

type OtlpKeyValue = { key: string; value: OtlpAnyValue };

type OtlpAnyValue =
	| { stringValue: string }
	| { intValue: string }
	| { doubleValue: number }
	| { boolValue: boolean }
	| { arrayValue: { values: OtlpAnyValue[] } };

const encodeValue = (
	value: AttributeValue | undefined
): OtlpAnyValue | undefined => {
	if (value === undefined) return undefined;
	if (typeof value === 'string') return { stringValue: value };
	if (typeof value === 'boolean') return { boolValue: value };
	if (typeof value === 'number') {
		// OTLP distinguishes int and double — emit int when value is a
		// finite integer, otherwise double.
		if (Number.isFinite(value) && Number.isInteger(value)) {
			return { intValue: String(value) };
		}
		return { doubleValue: value };
	}
	if (Array.isArray(value)) {
		return {
			arrayValue: {
				values: value
					.map((v) => encodeValue(v as AttributeValue))
					.filter((v): v is OtlpAnyValue => v !== undefined)
			}
		};
	}
	return undefined;
};

const encodeAttributes = (attrs: Attributes): OtlpKeyValue[] => {
	const out: OtlpKeyValue[] = [];
	for (const [key, value] of Object.entries(attrs)) {
		const encoded = encodeValue(value);
		if (encoded !== undefined) out.push({ key, value: encoded });
	}
	return out;
};

const encodeResource = (
	serviceName: string,
	serviceVersion: string | undefined,
	extras: Record<string, string>
): { attributes: OtlpKeyValue[] } => {
	const attrs: Attributes = { 'service.name': serviceName };
	if (serviceVersion !== undefined) attrs['service.version'] = serviceVersion;
	for (const [key, value] of Object.entries(extras)) attrs[key] = value;
	return { attributes: encodeAttributes(attrs) };
};

/* OTLP numbers its kinds from 1 (0 is "unspecified"); the API's start at 0.
 * Its JSON encoding takes enum numbers only, never their names. */
const otlpKind = (kind: number) => kind + 1;

/* The app's clock may give fractions, which BigInt refuses. */
const nanoseconds = (milliseconds: number) =>
	Number.isFinite(milliseconds)
		? BigInt(Math.round(milliseconds * 1_000)) * 1_000n
		: defaultHrClock();

const buildBatchPayload = (
	spans: ReadonlyArray<EndedSpan>,
	serviceName: string,
	serviceVersion: string | undefined,
	resourceAttributes: Record<string, string>
): unknown => {
	// Group by (scope name, scope version).
	const byScope = new Map<string, EndedSpan[]>();
	for (const span of spans) {
		const key = `${span.scopeName}|${span.scopeVersion ?? ''}`;
		const list = byScope.get(key);
		if (list !== undefined) list.push(span);
		else byScope.set(key, [span]);
	}

	const scopeSpans: unknown[] = [];
	for (const [, group] of byScope) {
		const first = group[0] as EndedSpan;
		scopeSpans.push({
			scope: {
				name: first.scopeName,
				...(first.scopeVersion !== undefined
					? { version: first.scopeVersion }
					: {})
			},
			spans: group.map((span) => ({
				attributes: encodeAttributes(span.attributes),
				endTimeUnixNano: span.endTime.toString(),
				events: span.events.map((event) => ({
					attributes: event.attributes
						? encodeAttributes(event.attributes)
						: [],
					name: event.name,
					timeUnixNano: event.time.toString()
				})),
				kind: otlpKind(span.kind),
				name: span.name,
				...(span.parentSpanId !== undefined
					? { parentSpanId: span.parentSpanId }
					: {}),
				spanId: span.spanId,
				startTimeUnixNano: span.startTime.toString(),
				status: {
					code: span.status.code,
					...(span.status.message !== undefined
						? { message: span.status.message }
						: {})
				},
				traceId: span.traceId
			}))
		});
	}

	return {
		resourceSpans: [
			{
				resource: encodeResource(
					serviceName,
					serviceVersion,
					resourceAttributes
				),
				scopeSpans
			}
		]
	};
};

// =============================================================================
// Provider implementation
// =============================================================================

const TRACE_FLAGS_SAMPLED = 1;

const isSampled = (ratio: number): boolean => {
	if (ratio >= 1) return true;
	if (ratio <= 0) return false;
	return Math.random() < ratio;
};

const defaultHrClock = (): bigint => {
	// Date.now() gives ms precision. Using process.hrtime.bigint() gets us
	// sub-ms precision on Node/Bun. The combination is "stable wall clock
	// + monotonic sub-ms offset" — close enough for span timestamps.
	const ms = BigInt(Date.now()) * 1_000_000n;
	if (
		typeof process !== 'undefined' &&
		typeof process.hrtime?.bigint === 'function'
	) {
		const nano = process.hrtime.bigint();
		return ms + (nano % 1_000_000n);
	}
	return ms;
};

const FIRST_RETRY_MS = 1_000;
const LAST_RETRY_MS = 30_000;
const MAX_ATTEMPTS = 5;
/* https://opentelemetry.io/docs/specs/otlp/#retryable-response-codes */
const RETRYABLE: ReadonlySet<number> = new Set([408, 429, 502, 503, 504]);

const retryAfterMs = (response: Response): number => {
	const header = response.headers?.get('retry-after');
	if (!header) return 0;
	const seconds = Number(header);
	const pause = Number.isFinite(seconds)
		? seconds * 1_000
		: Date.parse(header) - Date.now();

	return Number.isFinite(pause) ? Math.max(0, pause) : 0;
};

/** A collector can answer 200 and still refuse some of the spans. */
const rejectedSpans = async (response: Response): Promise<number> => {
	try {
		const body: unknown = JSON.parse(await response.text());
		const partial =
			body instanceof Object ? Reflect.get(body, 'partialSuccess') : undefined;
		const rejected =
			partial instanceof Object
				? Number(Reflect.get(partial, 'rejectedSpans'))
				: 0;

		return Number.isInteger(rejected) && rejected > 0 ? rejected : 0;
	} catch {
		// An empty or protobuf body says nothing was refused.
		return 0;
	}
};

export const createOtlpTracerProvider = (
	options: OtlpExporterOptions
): OtlpTracerProvider => {
	const scheduledDelayMs = options.scheduledDelayMs ?? 5_000;
	const maxBatchSize = options.maxBatchSize ?? 512;
	const maxQueueSize = options.maxQueueSize ?? 2048;
	const sampleRatio = options.sampleRatio ?? 1.0;
	const fetcher = options.fetch ?? fetch;
	const hrClock = options.hrClock ?? defaultHrClock;
	const idGen = options.idGenerator ?? defaultIdGenerator;
	const onError =
		options.onError ??
		((error, size) =>
			console.warn(`[telemetry/otlp] export failed for ${size} spans:`, error));

	const timeoutMs = options.timeoutMs ?? 10_000;
	const part = options.serviceName;
	const queue: EndedSpan[] = [];
	/* A batch the collector couldn't take yet. */
	let held: { attempts: number; spans: EndedSpan[] } | undefined;
	const counters: OtlpProviderMetrics = {
		batchErrors: 0,
		batches: 0,
		droppedDueToQueueLimit: 0,
		exported: 0,
		notSampled: 0,
		queued: 0,
		sampled: 0
	};
	let closed = false;
	let scheduled: ReturnType<typeof setTimeout> | undefined;
	let running: Promise<boolean> | undefined;
	let resumeAt = 0;
	watchQueue(counters, maxQueueSize);

	const waiting = () => queue.length + (held?.spans.length ?? 0);
	const count = () => {
		counters.queued = waiting();
	};

	const schedule = (delay: number): void => {
		if (closed || scheduled !== undefined || waiting() === 0) return;
		scheduled = setTimeout(() => {
			scheduled = undefined;
			void exportBatch();
		}, delay);
	};

	const enqueue = (span: EndedSpan): void => {
		if (closed) {
			recordSpans(0, 1);
			return;
		}
		if (waiting() >= maxQueueSize) {
			counters.droppedDueToQueueLimit += 1;
			recordSpans(0, 1);
			return;
		}
		queue.push(span);
		count();
		if (queue.length >= maxBatchSize && Date.now() >= resumeAt)
			void exportBatch();
		else schedule(scheduledDelayMs);
	};

	const report = (error: unknown, size: number): void => {
		try {
			onError(error, size);
		} catch (hookError) {
			recordTelemetryFailure('callbacks', 'onError', hookError);
			return;
		}
		recordTelemetrySuccess('callbacks', 'onError');
	};

	const post = async (spans: EndedSpan[]) => {
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		// A race as well, because an injected fetch may ignore the signal.
		const late = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				const error = new DOMException(
					`No answer in ${timeoutMs} ms`,
					'TimeoutError'
				);
				controller.abort(error);
				reject(error);
			}, timeoutMs);
		});
		const answer = async () => {
			const response = await fetcher(options.endpoint, {
				body: JSON.stringify(
					buildBatchPayload(
						spans,
						options.serviceName,
						options.serviceVersion,
						options.resourceAttributes ?? {}
					)
				),
				headers: {
					'content-type': 'application/json',
					...(options.headers ?? {})
				},
				method: 'POST',
				signal: controller.signal
			});

			return {
				rejected: response.ok ? await rejectedSpans(response) : 0,
				response
			};
		};
		try {
			return await Promise.race([answer(), late]);
		} finally {
			clearTimeout(timer);
		}
	};

	/** A batch failed: keep it for later, or give it up. True when kept. */
	const failed = (
		batch: { attempts: number; spans: EndedSpan[] },
		again: boolean,
		early: boolean,
		pauseMs = 0
	) => {
		counters.batchErrors += 1;
		// A flush may ask before the pause is over; that isn't a fair attempt.
		const attempts = batch.attempts + (early ? 0 : 1);
		if (!again || attempts >= MAX_ATTEMPTS) {
			recordSpans(0, batch.spans.length);

			return false;
		}
		held = { attempts, spans: batch.spans };
		const pause = Math.min(
			Math.max(FIRST_RETRY_MS * 2 ** Math.max(0, attempts - 1), pauseMs),
			LAST_RETRY_MS
		);
		resumeAt = Date.now() + pause;

		return true;
	};

	/** Sends one batch. False when it has to be sent again later. */
	const sendBatch = async (): Promise<boolean> => {
		const batch = held ?? {
			attempts: 0,
			spans: queue.splice(0, maxBatchSize)
		};
		const early = held !== undefined && Date.now() < resumeAt;
		held = undefined;
		const size = batch.spans.length;
		if (size === 0) return true;
		const over = startTelemetryWait('export');
		try {
			const { rejected, response } = await post(batch.spans);
			counters.batches += 1;
			if (response.ok) {
				resumeAt = 0;
				const lost = Math.min(rejected, size);
				counters.exported += size - lost;
				recordSpans(size - lost, lost);
				if (lost === 0) {
					recordTelemetrySuccess('export', part);

					return true;
				}
				// Sending it again would only repeat the ones that arrived.
				recordTelemetryProblem('export', part, 'rejected');
				report(new Error(`OTLP endpoint rejected ${lost} spans`), size);

				return true;
			}
			const error = Object.assign(
				new Error(
					`OTLP endpoint returned ${response.status} ${response.statusText}`
				),
				{ status: response.status }
			);
			recordTelemetryFailure('export', part, error);
			const kept = failed(
				batch,
				RETRYABLE.has(response.status),
				early,
				retryAfterMs(response)
			);
			report(error, size);

			return !kept;
		} catch (error) {
			recordTelemetryFailure('export', part, error);
			const kept = failed(batch, true, early);
			report(error, size);

			return !kept;
		} finally {
			over();
		}
	};

	/* One export at a time; everyone who asks meanwhile waits for that one. */
	const exportBatch = (): Promise<boolean> => {
		running ??= sendBatch().finally(() => {
			running = undefined;
			count();
			schedule(
				held !== undefined
					? Math.max(0, resumeAt - Date.now())
					: queue.length >= maxBatchSize
						? 0
						: scheduledDelayMs
			);
		});
		count();

		return running;
	};

	const flush = async (): Promise<void> => {
		if (running !== undefined) await running;
		if (scheduled !== undefined) {
			clearTimeout(scheduled);
			scheduled = undefined;
		}
		// Only what is here now: a busy app would never let this end.
		let left = waiting();
		while (left > 0 && waiting() > 0) {
			left -= held?.spans.length ?? Math.min(queue.length, maxBatchSize);
			if (!(await exportBatch())) return;
		}
	};

	const shutdown = async (): Promise<void> => {
		closed = true;
		if (scheduled !== undefined) {
			clearTimeout(scheduled);
			scheduled = undefined;
		}
		await flush();
		// Nothing will send these any more.
		recordSpans(0, waiting());
		queue.length = 0;
		held = undefined;
		count();
	};

	const buildSpan = (
		scopeName: string,
		scopeVersion: string | undefined,
		name: string,
		spanOptions: SpanOptions,
		traceId: string,
		spanId: string,
		parentSpanId: string | undefined,
		sampledForExport: boolean
	): Span => {
		const startTime = hrClock();
		const attributes: Attributes = { ...(spanOptions.attributes ?? {}) };
		const events: SpanEventRecord[] = [];
		let currentName = name;
		let status: SpanStatus = { code: SpanStatusCode.UNSET };
		let ended = false;

		const ctx: SpanContext = {
			spanId,
			traceFlags: sampledForExport ? TRACE_FLAGS_SAMPLED : 0,
			traceId
		};

		const self: Span = {
			addEvent: (eventName, attrs, time) => {
				if (!sampledForExport || ended) return self;
				const event: SpanEventRecord = {
					name: eventName,
					time: time !== undefined ? nanoseconds(time) : hrClock()
				};
				if (attrs !== undefined) event.attributes = attrs;
				events.push(event);
				return self;
			},
			end: (endTime) => {
				if (ended) return;
				ended = true;
				if (!sampledForExport) return;
				const record: EndedSpan = {
					attributes,
					endTime: endTime !== undefined ? nanoseconds(endTime) : hrClock(),
					events,
					kind: spanOptions.kind ?? 0,
					name: currentName,
					scopeName,
					...(scopeVersion !== undefined ? { scopeVersion } : {}),
					spanId,
					startTime:
						spanOptions.startTime !== undefined
							? nanoseconds(spanOptions.startTime)
							: startTime,
					status,
					traceId,
					...(parentSpanId !== undefined ? { parentSpanId } : {})
				};
				enqueue(record);
			},
			isRecording: () => !ended && sampledForExport,
			recordException: (exception, time) => {
				if (!sampledForExport || ended) return;
				const message =
					exception instanceof Error ? exception.message : String(exception);
				const exAttrs: Attributes = { 'exception.message': message };
				if (exception instanceof Error) {
					if (exception.name) exAttrs['exception.type'] = exception.name;
					if (exception.stack)
						exAttrs['exception.stacktrace'] = exception.stack;
				}
				const event: SpanEventRecord = {
					attributes: exAttrs,
					name: 'exception',
					time: time !== undefined ? nanoseconds(time) : hrClock()
				};
				events.push(event);
			},
			setAttribute: (key, value) => {
				if (!sampledForExport || ended) return self;
				attributes[key] = value;
				return self;
			},
			setAttributes: (attrs) => {
				if (!sampledForExport || ended) return self;
				for (const [k, v] of Object.entries(attrs)) attributes[k] = v;
				return self;
			},
			setStatus: (s) => {
				if (!sampledForExport || ended) return self;
				status = s;
				return self;
			},
			spanContext: () => ctx,
			updateName: (next) => {
				if (!sampledForExport || ended) return self;
				currentName = next;
				return self;
			}
		};
		return self;
	};

	const buildTracer = (scopeName: string, scopeVersion?: string): Tracer => {
		const tracer = {
			startActiveSpan: <T>(
				name: string,
				optionsOrFn: SpanOptions | ((span: Span) => T),
				maybeFn?: (span: Span) => T
			): T => {
				const fn = typeof optionsOrFn === 'function' ? optionsOrFn : maybeFn!;
				const opts = typeof optionsOrFn === 'function' ? {} : optionsOrFn;
				const span = tracer.startSpan(name, opts);
				return fn(span);
			},
			startSpan: (name, spanOptions = {}) => {
				const sampled = isSampled(sampleRatio);
				if (sampled) counters.sampled += 1;
				else counters.notSampled += 1;
				const traceId = idGen.generateTraceId();
				const spanId = idGen.generateSpanId();
				return buildSpan(
					scopeName,
					scopeVersion,
					name,
					spanOptions,
					traceId,
					spanId,
					undefined,
					sampled
				);
			}
		} as Tracer;

		return tracer;
	};

	return {
		flush,
		getTracer: (name, version) => {
			return buildTracer(name, version);
		},
		metrics: () => ({ ...counters }),
		shutdown
	};
};
