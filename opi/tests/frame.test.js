// SPDX-License-Identifier: ISC

import assert from "node:assert/strict";
import { expect, test } from "vitest";
import { chunks, join, random } from "../../tests/bytes.js";
import { createParser, frame, maxFrameBytes } from "../framing.js";
import { namespace, parseXml } from "../xml.js";

const count = 20_000;

test("20,000 pairs of XML frames match the whole stream across all split offsets", () => {
	const next = random(0xb467194c);
	let splitsChecked = 0;
	for (let i = 0; i < count; i++) {
		const value = String(next(1000));
		const wire = join(frame(`<x>${value}</x>`), frame("<y/>"));
		const whole = [...createParser().push(wire)];
		assert.equal(whole[0].text, value);
		assert.equal(whole[1].name, "y");
		const sweep = splitsChecked < count;
		const firstSplit = sweep ? 0 : next(wire.length + 1);
		const lastSplit = sweep ? wire.length : firstSplit;
		for (let split = firstSplit; split <= lastSplit; split++) {
			splitsChecked++;
			const parser = createParser();
			const found = [
				...parser.push(wire.subarray(0, split)),
				...parser.push(wire.subarray(split)),
			];
			assert.equal(found.length, 2);
			assert.equal(found[0].text, whole[0].text);
			assert.equal(found[1].name, whole[1].name);
		}
	}
}, 10_000);

test("random bytes, false lengths and XML mutations fail closed within the frame bound", () => {
	const next = random(0x0349caae);
	const marker = frame("<marker/>");
	for (let i = 0; i < count; i++) {
		const noise = Uint8Array.from({ length: 1 + next(80) }, () => next(256));
		let first;
		switch (i % 3) {
			case 0:
				first = noise;
				break;
			case 1:
				first = join(Uint8Array.of(0, 0, 0, noise.length + 1, 0xff), noise);
				break;
			default:
				first = frame(`<x a="${next(1_000)}" a="${next(1_000)}"/>`);
		}
		const wire = join(first, marker);
		const parser = createParser();
		for (const block of chunks(wire, () => 1 + next(13))) {
			assert.equal([...parser.push(block)].length, 0);
			assert.ok(parser.bufferedBytes <= maxFrameBytes);
		}
		parser.finish();
		assert.ok(parser.error);
		assert.deepEqual([...parser.push(marker)], []);
	}
});

test("supports a frame at the cap and rejects empty and oversized bodies", () => {
	const parser = createParser();
	const wire = frame(`<a>${"x".repeat(maxFrameBytes - 7)}</a>`);
	expect([...parser.push(wire.subarray(0, 4))]).toEqual([]);
	expect(parser.bufferedBytes).toBe(maxFrameBytes);
	expect([...parser.push(wire.subarray(4))][0].text).toHaveLength(
		maxFrameBytes - 7,
	);
	expect(() => frame("")).toThrow("frame-size");
	expect(() => frame("x".repeat(maxFrameBytes + 1))).toThrow("frame-size");
	expect([...parser.push(Uint8Array.of(0, 0, 0, 0))]).toEqual([]);
	expect(parser.error.message).toBe("frame-size");
});

const xsi = "http://www.w3.org/2001/XMLSchema-instance";
const decoded = (xml) => parseXml(new TextEncoder().encode(xml));

test.each([
	"non-xml",
	"<x",
	"<x a>",
	"<x a='1'a='2'/>",
	"<x a='1' a='2'/>",
	"<x></y>",
	"<x></x/>",
	"<x>unclosed",
	"<x>]]></x>",
	"<x/><y/>",
	"<x>&amp;</x>",
	"<x xmlns:xml='wrong'/>",
	"<x xmlns:xmlns='wrong'/>",
	"<x xmlns:q=''/>",
	"<x xmlns:q='http://www.w3.org/XML/1998/namespace'/>",
	"<x xmlns:q='http://www.w3.org/2000/xmlns/'/>",
	"<q:x/>",
	"<x xmlns='wrong'/>",
	"<x q:schemaLocation='a'/>",
	`<x xmlns:q="${xsi}" q:other="x"/>`,
	`<x xmlns:a="${xsi}" xmlns:b="${xsi}" a:schemaLocation="x" b:schemaLocation="y"/>`,
	`<x>${"<y/>".repeat(2048)}</x>`,
])("rejects malformed or unsupported XML %#", (xml) => {
	expect(() => decoded(xml)).toThrow();
});

test("parses supported XML namespaces and declaration forms, and rejects Latin-1", () => {
	expect(
		decoded(`<?xml version='1.0' encoding='utf-8'?>
		<p:x xmlns:p="${namespace}" xmlns:q="${xsi}" q:schemaLocation="a"><y a='b' /></p:x>`),
	).toMatchObject({
		name: "x",
		children: [{ name: "y", attrs: { a: "b" } }],
	});
	expect(decoded("<?xml version='1.0'?><x/>").name).toBe("x");
	const latin = Buffer.from(
		'<?xml version="1.0" encoding="ISO-8859-1"?><x>é</x>',
		"latin1",
	);
	expect(() => parseXml(latin)).toThrow();
	expect(() =>
		decoded('<?xml version="1.0" encoding="ISO-8859-1"?><x/>'),
	).toThrow("invalid-xml");
});

test("channel releases ownership when a writer cannot be acquired or cancellation rejects", async () => {
	const { channel } = await import("../framing.js");
	const socket = {
		readable: new ReadableStream({
			cancel() {
				throw Error("cancel");
			},
		}),
		writable: new WritableStream(),
	};
	const writer = socket.writable.getWriter();
	expect(() => channel(socket)).toThrow();
	expect(socket.readable.locked).toBe(false);
	writer.releaseLock();
	socket.readable = new ReadableStream({
		cancel() {
			throw Error("cancel");
		},
	});
	socket.writable = new WritableStream({
		abort() {
			throw Error("abort");
		},
	});
	channel(socket).release();
	expect(socket.readable.locked).toBe(false);
	expect(socket.writable.locked).toBe(false);
});

test("deadline skips work when cancellation precedes or races scheduling", async () => {
	const { deadline } = await import("../framing.js");
	const controller = new AbortController();
	const work = () => expect.unreachable("work ran after abort");
	const racing = deadline(work, 100, controller.signal);
	controller.abort();
	await expect(racing).rejects.toThrow("closed");
	await expect(deadline(work, 100, controller.signal)).rejects.toThrow(
		"closed",
	);
});
