import { expect, test } from 'bun:test';
import {
	createOtlpTracerProvider as create,
	type OtlpExporterOptions
} from '../src/otlpHttp';
const options = {
	serviceName: 'app',
	endpoint: 'https://example.test/traces',
	scheduledDelayMs: 60000
};
function provider(
	send: (url: unknown, init: RequestInit) => Promise<Response>,
	overrides: Partial<OtlpExporterOptions> = {}
) {
	return create({
		...options,
		fetch: send as unknown as typeof fetch,
		...overrides
	});
}
test('no recursive exports and concurrent shutdown waits for both spans', async () => {
	let depth = 0,
		peak = 0,
		calls = 0;
	const p = provider(
		async () => {
			calls++;
			peak = Math.max(peak, ++depth);
			if (calls === 1) p.getTracer('app').startSpan('nested').end();
			await Bun.sleep(5);
			depth--;
			return new Response('{}');
		},
		{ maxBatchSize: 1 }
	);
	p.getTracer('app').startSpan('first').end();
	await Promise.all([p.flush(), p.shutdown(), p.shutdown()]);
	expect(peak).toBe(1);
	expect(p.metrics().exported).toBe(2);
});
test('one queue budget includes pending and held spans', async () => {
	const p = provider(
		async () => {
			await Bun.sleep(2);
			return new Response(null, { status: 503 });
		},
		{ maxBatchSize: 1, maxQueueSize: 2, onError: () => {} }
	);
	for (let i = 0; i < 4; i++) p.getTracer('app').startSpan('s').end();
	await Bun.sleep(10);
	const state = p.metrics();
	await p.shutdown();
	expect(state.queued).toBe(2);
	expect(state.droppedDueToQueueLimit).toBe(2);
});
test('check settings before timers or work start', () => {
	for (const bad of [
		{ sampleRatio: NaN },
		{ sampleRatio: 2 },
		{ maxBatchSize: 0 },
		{ maxQueueSize: -1 },
		{ scheduledDelayMs: 0 },
		{ timeoutMs: 2 ** 31 },
		{ serviceName: ' ' }
	])
		expect(() => create({ ...options, ...bad })).toThrow();
});

test('attributes use shared filtering and immutable parent sampling across awaits', async () => {
	let payload = '';
	const p = provider(
		async (_, init) => {
			payload = String(init.body);
			return new Response('{}');
		},
		{ sampleRatio: 0, resourceAttributes: { clientSecret: 'PRIVATE' } }
	);
	const t = p.getTracer('app');
	const parent = {
		traceId: 'a'.repeat(32),
		spanId: 'b'.repeat(16),
		traceFlags: 1
	};
	const child = t.startSpan('child', {
		parent,
		attributes: {
			'url.full': 'https://user:PRIVATE@site.test/path?q=PRIVATE',
			'db.statement': 'PRIVATE',
			token: 'PRIVATE',
			ok: true
		}
	});
	await Promise.resolve();
	child.addEvent('event', { 'http.request.body': 'PRIVATE' });
	child.recordException(new Error('PRIVATE'));
	child.setStatus({ code: 2, message: 'PRIVATE' });
	child.end();
	expect(t.startSpan('root', { parent, root: true }).isRecording()).toBe(false);
	expect(() =>
		t.startSpan('bad', { parent: { ...parent, spanId: '0'.repeat(16) } })
	).toThrow();
	await p.shutdown();
	expect(payload).not.toContain('PRIVATE');
	expect(payload).toContain('https://site.test/path');
	expect(
		JSON.parse(payload).resourceSpans[0].scopeSpans[0].spans[0]
	).toMatchObject({ parentSpanId: parent.spanId, traceId: parent.traceId });
});
test('pin destination and headers, decline redirects and hide failures', async () => {
	for (const endpoint of [
		'http://outside.test',
		'https://u:p@site.test',
		'file:///tmp/example',
		'https://site.test/#private'
	])
		expect(() => create({ ...options, endpoint })).toThrow();
	const headers = { authorization: 'approved' };
	let sent = '',
		calls = 0,
		detail = '';
	const opts = {
		...options,
		headers,
		fetch: (async (url: unknown, init: RequestInit) => {
			calls++;
			sent = [
				url,
				init.redirect,
				new Headers(init.headers).get('authorization')
			].join(' ');
			return new Response(null, { status: 307, statusText: 'PRIVATE' });
		}) as unknown as typeof fetch,
		onError: async (error: unknown) => {
			detail = String(error);
			throw Error('PRIVATE');
		}
	};
	const p = create(opts);
	headers.authorization = 'changed';
	opts.endpoint = 'https://changed.test';
	p.getTracer('a').startSpan('s').end();
	await p.shutdown();
	expect(sent).toBe(options.endpoint + ' manual approved');
	expect(calls).toBe(1);
	expect(detail).not.toContain('PRIVATE');
});
test('malformed, oversized and stalled response bodies never count as accepted', async () => {
	for (const body of [
		'bad',
		'x'.repeat(65537),
		'{"partialSuccess":{"rejectedSpans":-1}}',
		new ReadableStream<Uint8Array>()
	]) {
		const p = provider(async () => new Response(body), {
			timeoutMs: 15,
			onError: () => {}
		});
		p.getTracer('scope').startSpan('s').end();
		await p.shutdown();
		expect(p.metrics().exported).toBe(0);
		expect(p.metrics().batchErrors).toBe(1);
	}
});

test('native Bun fetch never follows the collector redirect', async () => {
	let requests = 0;
	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch(req) {
			requests++;
			return new Response(null, {
				status: 307,
				headers: { location: new URL('/other', req.url).href }
			});
		}
	});
	try {
		const p = create({
			...options,
			endpoint: server.url.href,
			onError: () => {}
		});
		p.getTracer('test').startSpan('span').end();
		await p.shutdown();
		expect(requests).toBe(1);
		expect(p.metrics().batchErrors).toBe(1);
	} finally {
		server.stop(true);
	}
});
