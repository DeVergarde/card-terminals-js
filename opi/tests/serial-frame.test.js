// SPDX-License-Identifier: ISC

import { expect, test } from "vitest";
import { join } from "../../tests/bytes.js";
import {
	crc16,
	createSerialParser,
	maxSerialFrameBytes,
	serialFrame,
} from "../serial-frame.js";

const encode = (text) => new TextEncoder().encode(text);
const header = (length, channel = 1) => {
	const bytes = Uint8Array.of(255, 250, 0, channel, 0, 0, 0, 0);
	new DataView(bytes.buffer).setUint32(4, length);
	return bytes;
};

function clock() {
	const timers = new Set();
	return {
		timers,
		timer: {
			set(callback) {
				timers.add(callback);
				return callback;
			},
			clear: (callback) => timers.delete(callback),
		},
		tick() {
			for (const callback of [...timers]) callback();
		},
	};
}

test("matches the CRC check value and the EUR 12.34 envelope bytes", () => {
	const xml = `<?xml version="1.0" encoding="utf-8"?>
<CardServiceRequest WorkstationID="POS" RequestID="123" RequestType="CardPayment" xmlns="http://www.nrf-arts.org/IXRetail/namespace">
  <POSdata>
    <POSTimeStamp>2026-01-01T12:00:00</POSTimeStamp>
  </POSdata>
  <TotalAmount Currency="EUR">12.34</TotalAmount>
</CardServiceRequest>`;
	const bytes = serialFrame(1, xml);
	expect(crc16(encode("123456789"))).toBe(0x29b1);
	expect(bytes.subarray(0, 8)).toEqual(header(322));
	expect([...bytes.subarray(-2)]).toEqual([0x28, 0x0b]);
});

test("rejects invalid limits and encoder inputs", () => {
	for (const maxLength of [0, 1.5, maxSerialFrameBytes + 1])
		expect(() => createSerialParser({ maxLength })).toThrow(
			"invalid-frame-limit",
		);
	for (const frameMs of [0, 1.5, 600_001])
		expect(() => createSerialParser({ frameMs })).toThrow(
			"invalid-frame-deadline",
		);
	expect(() => serialFrame(4, "<x/>")).toThrow("frame-channel");
	expect(() => serialFrame(1, "")).toThrow("frame-size");
	expect(() => serialFrame(1, "<x/>", 3)).toThrow("frame-size");
});

test("drops one byte on deadline, ignores stale timer callbacks and releases state", () => {
	const { timer, tick, timers } = clock();
	let deadlines = 0;
	const parser = createSerialParser({ timer, onDeadline: () => deadlines++ });
	expect([
		...parser.push(join(header(100), serialFrame(2, "<x/>"))),
	]).toHaveLength(0);
	const [stale] = timers;
	tick();
	expect(deadlines).toBe(1);
	expect([...parser.push()]).toMatchObject([
		{ channel: 2, node: { name: "x" } },
	]);
	stale();
	expect(deadlines).toBe(1);
	expect([...parser.push(header(200))]).toHaveLength(0);
	parser.release();
	expect(timers.size).toBe(0);
	expect(parser.bufferedBytes).toBe(0);
});

test("expires a candidate without requiring a deadline observer", () => {
	const { timer, tick } = clock();
	const parser = createSerialParser({ timer });
	expect([...parser.push(header(25))]).toHaveLength(0);
	tick();
	expect([...parser.push()]).toHaveLength(0);
});

test("remains bounded on endless junk and rejects oversized candidates at the header", () => {
	const parser = createSerialParser({ maxLength: 32, timer: clock().timer });
	const junk = new Uint8Array(32768).fill(255);
	for (let i = 0; i < 32; i++) {
		expect([...parser.push(junk)]).toHaveLength(0);
		expect(parser.bufferedBytes).toBe(1);
	}
	for (const length of [0, 33, 0xffffffff]) {
		expect([...parser.push(header(length))]).toHaveLength(0);
		expect(parser.bufferedBytes).toBe(length === 0xffffffff ? 1 : 0);
	}
	expect([...parser.push(serialFrame(6, "<x/>"))]).toHaveLength(1);
	expect([...parser.push(Uint8Array.of(255, 250))]).toHaveLength(0);
	expect([...parser.finish()]).toHaveLength(0);
	expect(parser.bufferedBytes).toBe(0);
});

function random(seed) {
	return (limit) => {
		seed ^= seed << 13;
		seed ^= seed >>> 17;
		seed ^= seed << 5;
		return (seed >>> 0) % limit;
	};
}

const cases = 20_000;
const good = serialFrame(1, "<x/>");
const noTimer = { set() {}, clear() {} };

test("seeded inverse property across random chunks and every split point", () => {
	const roll = random(0xbadc0de);
	const parser = createSerialParser({ timer: noTimer });
	const known = [1, 2, 3, 6];
	for (let i = 0; i < cases; i++) {
		const channel = known[roll(known.length)];
		const text = `é€${roll(1_000_000)}`;
		const bytes = serialFrame(channel, `<x>${text}</x>`);
		const split = i % (bytes.length + 1);
		const decoded = [...parser.push(bytes.subarray(0, split))];
		for (let offset = split; offset < bytes.length; ) {
			const end = offset + 1 + roll(8);
			decoded.push(...parser.push(bytes.subarray(offset, end)));
			offset = end;
		}
		if (
			decoded.length !== 1 ||
			decoded[0].channel !== channel ||
			decoded[0].node.text !== text
		)
			throw new Error(`inverse failed at case ${i}`);
	}
	for (let i = 0; i <= good.length; i++) {
		expect([
			...parser.push(good.subarray(0, i)),
			...parser.push(good.subarray(i)),
		]).toHaveLength(1);
	}
});

const corruptions = [
	[
		"channel",
		(bytes) => {
			bytes[3] = 4;
		},
	],
	[
		"long length",
		(bytes) => {
			bytes[7]++;
		},
	],
	[
		"short length",
		(bytes) => {
			bytes[7]--;
		},
	],
	[
		"oversized length",
		(bytes) => {
			bytes[4] = 255;
		},
	],
	[
		"CRC",
		(bytes, roll) => {
			bytes[bytes.length - 1] ^= 1 + roll(255);
		},
	],
	[
		"invalid XML with a valid CRC",
		(bytes) => {
			bytes.set(serialFrame(3, "not-valid-xml!"));
		},
	],
	[
		"payload",
		(bytes, roll) => {
			bytes[8] ^= 1 + roll(255);
		},
	],
];

test.each(corruptions)(
	"seeded resynchronisation after junk, false markers and %s corruption",
	(_, corruptFrame) => {
		const roll = random(0x5077a1);
		const { timer, tick, timers } = clock();
		const parser = createSerialParser({ maxLength: 128, timer });
		const bad = serialFrame(3, "<bad>bad</bad>");
		const partial = serialFrame(6, "<incomplete/>");
		const falseMarker = header(125);
		for (let i = 0; i < cases; i++) {
			const junk = Uint8Array.from({ length: roll(40) }, () => roll(256));
			const corrupt = bad.slice();
			corruptFrame(corrupt, roll);
			const bytes = join(
				junk,
				falseMarker.subarray(0, roll(9)),
				partial.subarray(0, roll(partial.length)),
				corrupt,
				good,
			);
			const found = [];
			for (let offset = 0; offset < bytes.length; ) {
				const end = offset + 1 + roll(16);
				found.push(...parser.push(bytes.subarray(offset, end)));
				offset = end;
			}
			while (timers.size) {
				tick();
				found.push(...parser.push());
			}
			if (
				found.length !== 1 ||
				found[0].channel !== 1 ||
				found[0].node.name !== "x"
			)
				throw new Error(`resynchronisation failed at case ${i}`);
			if (parser.bufferedBytes > 3)
				throw new Error(`unbounded junk at case ${i}`);
			parser.release();
		}
	},
);
