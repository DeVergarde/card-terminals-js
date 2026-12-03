// SPDX-License-Identifier: ISC

import { Duplex } from "node:stream";
import { expect, test, vi } from "vitest";
import { createSerialConnector, wrapPort } from "../adapters/node.js";
import { createClient } from "../client.js";
import { encodeFrame, registerFields } from "../frame.js";
import { syntheticTerminal } from "../synthetic-terminal.js";

const { setup } = vi.hoisted(() => ({ setup: vi.fn() }));
vi.mock("serialport", () => ({
	SerialPort: class extends Duplex {
		constructor(options) {
			super({ read() {} });
			setup(this, options);
		}
	},
}));

test("validates additional frame and client inputs", async () => {
	expect(() => createClient()).toThrow("invalid-client-options");
	for (const payment of [0, 0.1, 2_147_483_648]) {
		expect(() => createClient({ connect() {}, timeouts: { payment } })).toThrow(
			"invalid-client-options",
		);
	}
	for (const register of [
		{ registerConfig: 1 },
		{ registerConfig: "x" },
		{ registerNumber: 1 },
	]) {
		expect(() => registerFields(register)).toThrow("invalid-register-fields");
	}
	for (const payload of [42, "\n"])
		expect(() => encodeFrame(payload)).toThrow("invalid-payload");
	const client = createClient({ connect() {} });
	await expect(client.startPayment()).rejects.toThrow("invalid-amount");
	expect(
		await client.startPayment({ signal: AbortSignal.abort() }),
	).toMatchObject({ status: "failed" });
});

test("rejects bad port paths and never instantiates a port after cancellation", async () => {
	setup.mockClear();
	for (const path of [null, ""])
		expect(() => createSerialConnector(path)).toThrow("invalid-port-path");
	await expect(
		createSerialConnector("mock")({ signal: AbortSignal.abort() }),
	).rejects.toMatchObject({ name: "AbortError" });
	expect(setup).not.toHaveBeenCalled();
});

test.each([false, true])(
	"serial connector closes the synthetic stream on open failure=%s",
	async (fail) => {
		const error = new Error("mock open failure");
		let port;
		setup.mockImplementation((instance, options) => {
			port = instance;
			expect(options).toMatchObject({
				path: "mock",
				baudRate: 9600,
				autoOpen: false,
			});
			port.open = (done) => {
				port.isOpen = !fail;
				done(fail ? error : undefined);
			};
			port.close = (done) => done();
		});
		const connect = createSerialConnector("mock");
		if (fail) await expect(connect()).rejects.toBe(error);
		else
			await (await connect({ signal: new AbortController().signal })).close();
		expect(port.destroyed).toBe(true);
	},
);

test("propagates failure to drain through the writable stream", async () => {
	const error = new Error("mock drain failure");
	const port = new Duplex({
		read() {},
		write(_bytes, _encoding, done) {
			done();
		},
	});
	port.drain = (done) => done(error);
	const peer = wrapPort(port);
	const writer = peer.writable.getWriter();
	await expect(writer.write(Uint8Array.of(6))).rejects.toBe(error);
	writer.releaseLock();
	await peer.close();
});

test.each([Uint8Array.of(5), encodeFrame("wrong"), null])(
	"synthetic terminal rejects an invalid or absent request %#",
	async (bytes) => {
		const terminal = syntheticTerminal();
		const peer = terminal.connect();
		if (bytes) {
			const writer = peer.writable.getWriter();
			const reader = peer.readable.getReader();
			await writer.write(bytes);
			expect((await reader.read()).value).toEqual(Uint8Array.of(0x15));
			writer.releaseLock();
			reader.releaseLock();
		}
		await peer.close();
	},
);

test.each([null, 0x15])(
	"synthetic terminal stops if an enquiry is unanswered or rejected %#",
	async (byte) => {
		const terminal = syntheticTerminal();
		const { encodePayment } = await import("../frame.js");
		const peer = terminal.connect();
		const writer = peer.writable.getWriter();
		const reader = peer.readable.getReader();
		await writer.write(encodePayment({ amountCents: 1 }));
		await reader.read();
		await reader.read();
		if (byte !== null) await writer.write(Uint8Array.of(byte));
		writer.releaseLock();
		reader.releaseLock();
		await peer.close();
		expect(terminal.replies).toEqual(byte === null ? [] : [byte]);
	},
);

test("releases the readable when the writable is locked and cancellation fails", async () => {
	const { transport } = await import("../../tests/transport.js");
	const peer = transport();
	peer.readable = new ReadableStream({
		cancel() {
			throw Error("cancel");
		},
	});
	const writer = peer.writable.getWriter();
	expect(
		await createClient({ connect: () => peer }).startPayment({
			amountCents: 1,
		}),
	).toMatchObject({ status: "unknown" });
	expect(peer.readable.locked).toBe(false);
	writer.releaseLock();
});

test("retries the next candidate after a speculative checksum fails", async () => {
	const { ENQ, STX, ETX, createParser } = await import("../frame.js");
	const parser = createParser();
	expect([
		...parser.push(Uint8Array.of(STX, 65, 64, ETX, STX, 65, ETX)),
	]).toEqual([{ type: "frame", payload: "A@" }]);
	expect(parser.bufferedBytes).toBe(3);
	expect([...parser.push(Uint8Array.of(ENQ))]).toEqual([
		{ type: "control", byte: ENQ },
	]);
});

test("client ignores non-ACK events while waiting for link acknowledgement", async () => {
	const { ENQ } = await import("../frame.js");
	const { transport } = await import("../../tests/transport.js");
	const peer = transport({
		write() {
			peer.push(Uint8Array.of(ENQ));
			peer.end();
		},
	});
	expect(
		await createClient({ connect: () => peer }).startPayment({
			amountCents: 1,
		}),
	).toMatchObject({ reason: "lost-or-unexpected-reply" });
});

test("ignores stray post-ACK controls and handles a rejected writable abort", async () => {
	const { ACK } = await import("../frame.js");
	const peer = {
		readable: new ReadableStream({
			start(controller) {
				controller.enqueue(Uint8Array.of(ACK, ACK));
				controller.close();
			},
		}),
		writable: new WritableStream({
			abort() {
				throw Error("abort");
			},
		}),
		close() {},
	};
	expect(
		await createClient({ connect: () => peer }).startPayment({
			amountCents: 1,
		}),
	).toMatchObject({ status: "unknown" });
	expect(peer.writable.locked).toBe(false);
});
