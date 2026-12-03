// SPDX-License-Identifier: ISC

import assert from "node:assert/strict";
import { test } from "vitest";
import { chunks, join, random } from "../../tests/bytes.js";
import {
	ACK,
	createParser,
	ENQ,
	encodeFrame,
	encodePayment,
	ETX,
	maxPayloadBytes,
	NAK,
	paymentCents,
	STX,
} from "../frame.js";

const cases = 20_000;
const controls = [STX, ETX, ENQ, ACK, NAK];
const result = (value) => `00D1${String(value).padStart(22, "0")}0`;
const onlyFrames = (events) =>
	events.filter(({ type }) => type === "frame").map(({ payload }) => payload);

test("finds a unique marker after random junk, false starts and every cut of a preceding frame", () => {
	const next = random(0xb281ac87);
	for (let i = 0; i < cases; i++) {
		const previous = encodeFrame(result(i));
		const payload = result(i + cases);
		const valid = encodeFrame(payload);
		const cut = i % previous.length;
		const junk = Uint8Array.from({ length: next(64) }, () =>
			next(2) ? next(256) : controls[next(controls.length)],
		);
		const falseStart =
			i % 3 === 0
				? Uint8Array.of(STX, 65, ETX)
				: Uint8Array.of(STX, 65, 64, ETX); // Calculated LRC equals STX.
		const bytes = join(
			junk,
			i % 4 < 2 ? previous.subarray(0, cut) : falseStart,
			valid,
		);
		const parser = createParser();
		const blocks =
			i % 3 === 0 ? chunks(bytes, () => 1) : chunks(bytes, () => 1 + next(17));
		const found = onlyFrames(
			[...blocks].flatMap((chunk) => [...parser.push(chunk)]),
		);
		assert.equal(found.at(-1), payload, `case ${i}`);
		assert.equal(
			found.indexOf(payload),
			found.lastIndexOf(payload),
			`case ${i}`,
		);
	}
});

test("split at every offset, back-to-back frames and controls with raw control-valued LRCs", () => {
	const next = random(0xacc1919b);
	let splitsChecked = 0;
	for (let i = 0; i < cases; i++) {
		const lrc = controls[i % controls.length];
		const byte = 0x40 + next(32);
		const first = String.fromCharCode(byte, byte ^ ETX ^ lrc);
		const second = result(i);
		const a = encodeFrame(first);
		const b = encodeFrame(second);
		assert.equal(a.at(-1), lrc);
		const interleave =
			i % 2 ? Uint8Array.of(0xff, ACK, NAK, ENQ, ETX) : new Uint8Array();
		const wire = join(a, interleave, b);
		const sweep = splitsChecked < cases;
		const firstSplit = sweep ? 0 : next(wire.length + 1);
		const lastSplit = sweep ? wire.length : firstSplit;
		for (let split = firstSplit; split <= lastSplit; split++) {
			splitsChecked++;
			const parser = createParser();
			const found = [];
			const link = [];
			for (const block of [wire.subarray(0, split), wire.subarray(split)]) {
				for (const event of parser.push(block)) {
					if (event.type === "frame") found.push(event.payload);
					if (event.type === "control") link.push(event.byte);
				}
			}
			if (
				found.length !== 2 ||
				found[0] !== first ||
				found[1] !== second ||
				link.join(",") !== (i % 2 ? "6,21,5" : "")
			) {
				assert.fail(`case ${i} split at ${split}`);
			}
		}
	}
}, 10_000);

test("rejects single-byte corruption and resumes at the following frame", () => {
	const next = random(0xc21386e7);
	for (let i = 0; i < cases; i++) {
		const damaged = encodeFrame(result(i));
		const offset = i % 2 ? damaged.length - 1 : 1 + next(damaged.length - 3);
		damaged[offset] ^= 1;
		const marker = result(i + cases);
		const parser = createParser();
		const events = [...parser.push(join(damaged, encodeFrame(marker)))];
		assert.equal(events[0].type, "invalid");
		assert.deepEqual(onlyFrames(events), [marker]);
	}
});

test("arbitrary byte streams are bounded and emitted frames occur verbatim on the wire", () => {
	const next = random(0x7d309d55);
	const parser = createParser();
	for (let i = 0; i < cases; i++) {
		const wire = Uint8Array.from({ length: 1 + next(64) }, () => next(256));
		const fresh = createParser();
		for (const payload of onlyFrames([...fresh.push(wire)])) {
			assert.ok(Buffer.from(wire).includes(encodeFrame(payload)));
		}
		for (const event of parser.push(wire)) {
			assert.ok(["frame", "invalid", "control"].includes(event.type));
		}
		assert.ok(parser.bufferedBytes <= maxPayloadBytes + 2);
	}
	const noEnd = new Uint8Array(maxPayloadBytes).fill(0x41);
	for (let i = 0; i < cases; i++) {
		for (const event of parser.push(join(Uint8Array.of(STX), noEnd))) {
			assert.equal(event.type, "invalid");
		}
		assert.equal(parser.bufferedBytes, maxPayloadBytes + 1);
	}
});

test("round-trips every decimal amount, seeded payment frames, and every result code", () => {
	const parser = createParser();
	for (let amountCents = 1; amountCents <= 9_999_999; amountCents++) {
		const decimal = `${Math.floor(amountCents / 100)}.${String(amountCents % 100).padStart(2, "0")}`;
		if (paymentCents({ amount: decimal }) !== amountCents) assert.fail(decimal);
	}
	const next = random(0xb322ea31);
	for (let i = 0; i < cases; i++) {
		const amountCents = i === 0 ? 1 : i === 1 ? 9_999_999 : 1 + next(9_999_999);
		const frames = onlyFrames([...parser.push(encodePayment({ amountCents }))]);
		assert.equal(frames.length, 1);
		assert.equal(Number(frames[0].slice(13, 24)), amountCents);
	}
	for (const code of "0123456789A") {
		const payload = result(0).slice(0, -1) + code;
		assert.deepEqual(onlyFrames([...parser.push(encodeFrame(payload))]), [
			payload,
		]);
	}
}, 10_000);
