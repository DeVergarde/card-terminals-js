// SPDX-License-Identifier: ISC

import { expect, test } from "vitest";
import {
	ACK,
	createParser,
	ENQ,
	ETX,
	encodeFrame,
	encodePayment,
	maxPayloadBytes,
	NAK,
	paymentCents,
	STX,
} from "../frame.js";

test.each([
	["12.34", 0x75, "00000001234"],
	["0.01", 0x70, "00000000001"],
])("encodes the EUR %s request fixture", (amount, lrc, amountField) => {
	const frame = encodePayment({ amount });
	const payload = `00C1${"0".repeat(9)}${amountField}${" ".repeat(20)}${"0".repeat(8)}`;
	expect(frame).toHaveLength(55);
	expect(frame).toEqual(
		Uint8Array.of(STX, ...new TextEncoder().encode(payload), ETX, lrc),
	);
	expect(frame.slice(1, -1).reduce((xor, byte) => xor ^ byte, 0)).toBe(lrc);
});

test.each([
	["0", 0x46],
	["1", 0x47],
])(
	"encodes result code %s and accepts every possible two-chunk split",
	(code, lrc) => {
		const payload = `00D1${"0".repeat(22)}${code}`;
		const frame = encodeFrame(payload);
		expect(frame.at(-1)).toBe(lrc);
		expect(frame.slice(1, -1).reduce((xor, byte) => xor ^ byte, 0)).toBe(lrc);
		for (let i = 0; i <= frame.length; i++) {
			const parser = createParser();
			expect([
				...parser.push(frame.subarray(0, i)),
				...parser.push(frame.subarray(i)),
			]).toEqual([{ type: "frame", payload }]);
		}
	},
);

test.each([STX, ETX, ENQ, ACK, NAK])(
	"consumes raw LRC %i even across chunks",
	(lrc) => {
		const payload = `A${String.fromCharCode(0x41 ^ ETX ^ lrc)}`;
		const frame = encodeFrame(payload);
		expect(frame.at(-1)).toBe(lrc);
		const parser = createParser();
		expect([...parser.push(frame.subarray(0, -1))]).toEqual([]);
		expect([...parser.push(Uint8Array.of(lrc, ENQ))]).toEqual([
			{ type: "frame", payload },
			{ type: "control", byte: ENQ },
		]);
	},
);

test("resynchronizes after junk, abandoned payloads, and oversized frames", () => {
	const parser = createParser();
	expect([
		...parser.push(Uint8Array.of(0xff, ETX, STX, 0x41)),
		...parser.push(encodeFrame("first")),
		...parser.push(
			Uint8Array.of(
				STX,
				...new Uint8Array(maxPayloadBytes + 1).fill(0x41),
				ETX,
				ACK,
			),
		),
		...parser.push(encodeFrame("last")),
	]).toEqual([
		{ type: "frame", payload: "first" },
		{ type: "invalid", reason: "invalid-payload" },
		{ type: "control", byte: ACK },
		{ type: "frame", payload: "last" },
	]);
	expect(() => encodeFrame("A".repeat(maxPayloadBytes + 1))).toThrow(
		"invalid-payload",
	);
});

test("rejects a bad checksum and reuses a mismatched STX in the LRC slot", () => {
	const parser = createParser();
	const frame = encodeFrame("AB");
	frame[frame.length - 1] = STX;
	expect([
		...parser.push(Uint8Array.of(...frame, ...encodeFrame("OK"))),
	]).toEqual([
		{ type: "invalid", reason: "bad-lrc" },
		{ type: "frame", payload: "OK" },
	]);
});

test.each([0, -1, 1.5, 10_000_000, Number.NaN, Infinity, "100"])(
	"rejects invalid cents %s",
	(amountCents) =>
		expect(() => paymentCents({ amountCents })).toThrow("invalid-amount"),
);

test.each([1.23, "1.001", "0", "1e2", "1,23", "100000.00", "1.00\n"])(
	"rejects invalid decimal input %s",
	(amount) => expect(() => paymentCents({ amount })).toThrow("invalid-amount"),
);

test("accepts integer cents and exact decimal strings up to the maximum", () => {
	expect(paymentCents({ amountCents: 1 })).toBe(1);
	expect(paymentCents({ amount: "12.3" })).toBe(1230);
	expect(paymentCents({ amount: "99999.99" })).toBe(9_999_999);
	expect(() => paymentCents({ amount: "1", amountCents: 100 })).toThrow(
		"invalid-amount",
	);
});
