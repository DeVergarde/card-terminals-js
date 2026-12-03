// SPDX-License-Identifier: ISC

import { expect, test, vi } from "vitest";
import { createParser, encodeFrame, FramingError, maxPayloadBytes } from "../frame.js";

const noTimers = { setTimeout() {}, clearTimeout() {} };
const utf8 = new TextEncoder();
const wire = (text) => utf8.encode(text);

function random(seed) {
	return (max) => {
		seed ^= seed << 13;
		seed ^= seed >>> 17;
		seed ^= seed << 5;
		return (seed >>> 0) % max;
	};
}

test("every frame split and seeded random chunkings preserve message boundaries in 20,000 cases each", () => {
	const next = random(0xb58109ab);
	for (let n = 0; n < 20_000; n++) {
		const message = { n: next(999), s: String.fromCodePoint(0x1f300 + next(100)) };
		const bytes = encodeFrame(message);
		for (let cut = 0; cut <= bytes.length; cut++) {
			const parser = createParser({ timers: noTimers });
			const decoded = [...parser.push(bytes.subarray(0, cut)), ...parser.push(bytes.subarray(cut))];
			if (decoded.length !== 1 || decoded[0].n !== message.n || decoded[0].s !== message.s)
				throw new Error(`split failed at case ${n}, byte ${cut}`);
		}
		const pair = new Uint8Array(2 * bytes.length);
		pair.set(bytes);
		pair.set(bytes, bytes.length);
		const parser = createParser({ timers: noTimers });
		const decoded = [];
		for (let start = 0; start < pair.length;) {
			const end = start + 1 + next(13);
			decoded.push(...parser.push(pair.subarray(start, end)));
			start = end;
		}
		parser.end();
		if (parser.error || JSON.stringify(decoded) !== JSON.stringify([message, message]))
			throw new Error(`chunking failed at case ${n}`);
	}
}, 9500);

test("20,000 cases each of seeded junk, corrupt frames and truncation end in typed errors", () => {
	const next = random(0x92fa0c34);
	for (let n = 0; n < 20_000; n++) {
		const frame = encodeFrame({ n: next(65536), s: "é" });
		const junk = Uint8Array.from({ length: 1 + next(64) }, () => next(256));
		const corrupt = frame.slice();
		const badOffsets = [next(8), 8, 9, 10 + next(frame.length - 12), frame.length - 1];
		corrupt[badOffsets[next(badOffsets.length)]] = 255;
		for (const bytes of [junk, corrupt, frame.subarray(0, 1 + next(frame.length - 1))]) {
			let reported;
			const parser = createParser({ timers: noTimers, onError: (error) => { reported = error; } });
			for (let offset = 0; offset < bytes.length;) {
				const end = offset + 1 + next(11);
				if ([...parser.push(bytes.subarray(offset, end))].length)
					throw new Error(`unexpected message at case ${n}`);
				offset = end;
			}
			parser.end();
			if (!(reported instanceof FramingError) || reported !== parser.error || [...parser.push(frame)].length)
				throw new Error(`missing terminal error at case ${n}`);
		}
	}
}, 9500);

test.each([
	[null, "invalid-chunk"], ["00000000:", "invalid-length"], ["00100001:", "invalid-length"],
	["00000002;{}\n", "missing-colon"], ["00000002:{}\r", "missing-lf"],
	["00000002:!}\n", "invalid-json"], ["00000002:[]\n", "invalid-json-object"],
	["00000004:null\n", "invalid-json-object"], ["00000001:1\n", "invalid-json-object"],
	[Uint8Array.of(...wire("00000001:"), 255, 10), "invalid-json"],
])("rejects malformed frame %s", (chunk, reason) => {
	const parser = createParser();
	expect([...parser.push(typeof chunk === "string" ? wire(chunk) : chunk)]).toEqual([]);
	expect(parser.error).toEqual(new FramingError(reason));
});

test("accepts uppercase and bounds payloads, with a ten-second deadline starting at the first byte", () => {
	vi.useFakeTimers();
	try {
		const parser = createParser();
		const full = encodeFrame({ a: "x".repeat(maxPayloadBytes - 8) });
		expect(full.length).toBe(maxPayloadBytes + 10);
		expect(encodeFrame({ a: "é" }).slice(0, 9)).toEqual(wire("0000000a:"));
		expect([...parser.push(wire('0000000A:{"a":"é"}\n'))]).toEqual([{ a: "é" }]);
		expect([...parser.push(full)][0].a.length).toBe(maxPayloadBytes - 8);
		expect(() => encodeFrame({ a: "x".repeat(maxPayloadBytes) })).toThrow(FramingError);
		expect(() => encodeFrame([])).toThrow(FramingError);
		expect(() => encodeFrame(undefined)).toThrow(FramingError);
		expect([...parser.push(wire("0"))]).toEqual([]);
		vi.advanceTimersByTime(9999);
		expect(parser.error).toBeUndefined();
		vi.advanceTimersByTime(1);
		expect(parser.error).toEqual(new FramingError("incomplete-frame"));
	} finally {
		vi.useRealTimers();
	}
});

test("closing a suspended parser prevents it from reading another frame", () => {
	const parser = createParser();
	const bytes = wire("00000002:{}\n00000002:{}\n");
	const frames = parser.push(bytes);
	expect(frames.next().value).toEqual({});
	parser.close();
	expect(frames.next().done).toBe(true);
	const ended = createParser();
	ended.end();
	expect([...ended.push(bytes)]).toEqual([]);
});

test("non-byte objects and detached buffers never throw in the decoder", () => {
	const parser = createParser();
	const bytes = wire("00000002:{}\n");
	bytes[Symbol.iterator] = () => { throw new Error("custom iterator"); };
	expect([...parser.push(bytes)]).toEqual([{}]);
	const detached = new Uint8Array(10);
	structuredClone(detached.buffer, { transfer: [detached.buffer] });
	expect([...parser.push(detached)]).toEqual([]);
	const revoked = Proxy.revocable(bytes, {});
	revoked.revoke();
	expect([...parser.push(revoked.proxy)]).toEqual([]);
	expect(parser.error).toEqual(new FramingError("invalid-chunk"));
});
