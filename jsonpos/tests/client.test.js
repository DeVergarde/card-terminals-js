// SPDX-License-Identifier: ISC

import { expect, test, vi } from "vitest";
import { createClient, paymentCents } from "../client.js";
import { createParser, encodeFrame, FramingError } from "../frame.js";
import { syntheticTerminal } from "../synthetic-terminal.js";

const sale = { amount: "0.37", currency: "EUR", receiptId: 42, sequenceId: 3, apiKey: "test-key" };
const approval = { amount: 37, currency: "EUR", transaction_id: "txn", response_code: "00" };
const getClient = (options) => createClient({ persist() {}, terminalId: "test", ...options });
const flush = async () => { for (let n = 0; n < 30; n++) await Promise.resolve(); };

function peer(onRequest = () => {}, onClose = () => {}) {
	let output;
	const requests = [];
	const readable = new ReadableStream({ start(controller) { output = controller; } });
	const parser = createParser();
	const send = (message) => output.enqueue(encodeFrame({ jsonrpc: "2.0", ...message }));
	const reply = (id, result = approval) => send({ id, result });
	const connection = {
		readable,
		writable: new WritableStream({
			async write(bytes) {
				for (const message of parser.push(bytes)) {
					requests.push(message);
					await onRequest(message, reply);
				}
			},
		}),
		close: vi.fn((error) => { parser.close(); onClose(error); }),
	};
	return { requests, output, send, reply, connection, client: getClient({ connect: () => connection }) };
}

test("validates client options, payment input and amount representation before connecting", async () => {
	for (const options of [{}, { connect() {} }, { connect() {}, persist() {} },
		{ connect() {}, persist() {}, terminalId: "" },
		{ connect() {}, persist() {}, terminalId: "test", timeouts: { payment: 0 } },
		{ connect() {}, persist() {}, terminalId: "test", timeouts: { payment: 1.5 } },
		{ connect() {}, persist() {}, terminalId: "test", timeouts: { check: 2 ** 31 } }])
		expect(() => createClient(options)).toThrow(TypeError);
	const connect = vi.fn();
	const client = getClient({ connect });
	for (const overrides of [{ amountCents: 2 }, { amount: 1 }, { amount: "1.999" }, { amount: "0" },
		{ currency: "USD" }, { receiptId: "42" }, { sequenceId: NaN }, { receiptId: -1 },
		{ sequenceId: -1 }, { apiKey: null }, { apiKey: "" }])
		await expect(client.startPayment({ ...sale, ...overrides })).rejects.toThrow(TypeError);
	expect(() => paymentCents()).toThrow(TypeError);
	expect(paymentCents({ amount: "1" })).toBe(100);
	expect(paymentCents({ amountCents: 1 })).toBe(1);
	expect(connect).not.toHaveBeenCalled();
});

test("awaits persistence, refuses overlap, validates the wire request and releases the connection", async () => {
	const terminal = syntheticTerminal({ split: true });
	const gate = Promise.withResolvers();
	const persist = vi.fn(() => gate.promise);
	const connect = vi.fn(terminal.connect);
	const client = getClient({ connect, persist });
	const payment = client.startPayment(sale);
	expect(persist).toHaveBeenCalledWith({ receiptId: 42, sequenceId: 3, terminalId: "test" });
	expect(connect).not.toHaveBeenCalled();
	expect(await client.startPayment(sale)).toMatchObject({ status: "unknown", reason: "in-flight" });
	expect(await client.recover(sale)).toMatchObject({ status: "unknown", reason: "in-flight" });
	expect(client.clearUnknown()).toBe(false);
	await client.abort();
	gate.resolve();
	expect(await payment).toMatchObject({ status: "success", code: "00" });
	expect(terminal.requests[0]).toEqual({ jsonrpc: "2.0", id: expect.any(String), method: "Purchase",
		params: { amount: 37, currency: "EUR", receipt_id: 42, sequence_id: 3, api_key: "test-key" } });
});

test.each([
	["removed", {}, "failed", "CARD_REMOVED"], ["decline", {}, "unknown", "SYNTHETIC_DECLINE"],
	["decline", { declineCodes: ["SYNTHETIC_DECLINE"] }, "failed", "SYNTHETIC_DECLINE"],
	["decline", { cancelCodes: ["SYNTHETIC_DECLINE"] }, "failed", "SYNTHETIC_DECLINE"],
])("classifies %s with configured mappings", async (scenario, options, status, code) => {
	const client = getClient({ connect: syntheticTerminal({ scenario }).connect, ...options });
	expect(await client.startPayment(sale)).toMatchObject({ status, code });
});

test("uses status and display only as advisory events and answers the terminal's keepalive", async () => {
	const onEvent = vi.fn(() => { throw new Error("observer error"); });
	const terminal = syntheticTerminal({ scenario: "traffic" });
	const client = getClient({ connect: terminal.connect, onEvent });
	expect(await client.startPayment(sale)).toMatchObject({ status: "success" });
	expect(onEvent.mock.calls.map(([event]) => event.method)).toEqual(["StatusEvent", "PosMessage"]);
	expect(terminal.requests[1]).toEqual({ jsonrpc: "2.0", id: "terminal-heartbeat", result: {} });
});

test("reconnects for pending and unknown checks with original fields and unique ids", async () => {
	const terminal = syntheticTerminal({ scenario: "drop", checks: ["pending", "unknown", "approve"] });
	const client = getClient({ connect: terminal.connect });
	expect(await client.startPayment(sale)).toMatchObject({ status: "unknown", reason: "disconnect" });
	expect(await client.startPayment(sale)).toMatchObject({ status: "unknown", reason: "unresolved" });
	expect(await client.recover({ ...sale, sequenceId: 4 })).toMatchObject({ reason: "recovery-mismatch" });
	expect(await client.recover(sale)).toMatchObject({ status: "success" });
	expect(terminal.requests.map(({ method }) => method)).toEqual(["Purchase", "Check", "Check", "Check"]);
	expect(new Set(terminal.requests.map(({ id }) => id)).size).toBe(4);
	expect(terminal.requests[3].params).toEqual({ amount: 37, currency: "EUR", receipt_id: 42, sequence_id: 3 });
});

test.each(["unknown", "not-found", "pending"])("keeps %s unresolved after three checks", async (script) => {
	const terminal = syntheticTerminal({ checks: [script] });
	const client = getClient({ connect: terminal.connect, declineCodes: ["UNKNOWN", "NOT_FOUND", "TRANSACTION_NOT_FOUND", 1] });
	expect(await client.recover(sale)).toMatchObject({ status: "unknown" });
	expect(terminal.requests).toHaveLength(3);
	expect(await client.startPayment(sale)).toMatchObject({ status: "unknown", reason: "unresolved" });
	expect(client.clearUnknown()).toBe(true);
	expect(await client.startPayment(sale)).toMatchObject({ status: "success" });
});

test("disconnects at every byte of a final reply, including before and after the frame", async () => {
	for (let cut = 0; ; cut++) {
		const terminal = syntheticTerminal({ disconnectAt: cut });
		const client = getClient({ connect: terminal.connect });
		const result = await client.startPayment(sale);
		const frameLength = encodeFrame({ jsonrpc: "2.0", id: terminal.requests[0].id,
			result: { ...approval, transaction_id: "synthetic" } }).length;
		expect(result.status).toBe(cut < frameLength ? "unknown" : "success");
		if (cut === frameLength) break;
	}
});

test("garbage closes the connection with a typed error and releases stream locks", async () => {
	const terminal = syntheticTerminal({ scenario: "garbage" });
	const transport = terminal.connect();
	const close = vi.spyOn(transport, "close");
	expect(await getClient({ connect: () => transport }).startPayment(sale)).toMatchObject({ status: "unknown" });
	expect(close).toHaveBeenCalledWith(expect.any(FramingError));
	expect(transport.readable.locked).toBe(false);
	expect(transport.writable.locked).toBe(false);
});

test.each([
	{ result: { ...approval, response_code: "01" } }, { result: { ...approval, amount: 38 } },
	{ result: { ...approval, currency: "USD" } }, { result: { ...approval, transaction_id: "" } },
	{ result: { ...approval, transaction_id: null } }, { result: {}, error: { code: 1 } },
	{ result: approval, error: null }, { error: { code: 5 } },
])("rejects a matching but nonauthoritative response %o", async (response) => {
	const terminal = peer(({ id }) => terminal.send({ id, ...response }));
	expect(await terminal.client.startPayment(sale)).toMatchObject({ status: "unknown" });
});

test("ignores late, duplicate, wrong-version and unrelated responses", async () => {
	const terminal = peer();
	const next = peer();
	const connect = vi.fn().mockReturnValueOnce(terminal.connection).mockReturnValueOnce(next.connection);
	const client = getClient({ connect });
	const first = client.startPayment(sale);
	await flush();
	const firstId = terminal.requests[0].id;
	terminal.send({ id: firstId, jsonrpc: "1.0", result: approval });
	terminal.send({ id: firstId, method: "_Keepalive" });
	terminal.send({ method: "_Keepalive" });
	terminal.send({ method: "PosMessage" });
	terminal.send({ method: "Other" });
	terminal.reply(firstId, { ...approval, transaction_id: 97 });
	terminal.reply(firstId, { ...approval, amount: 1 });
	expect(await first).toMatchObject({ status: "success" });
	const second = client.startPayment(sale);
	await flush();
	const secondId = next.requests[0].id;
	expect(secondId).not.toBe(firstId);
	next.reply(firstId);
	next.send({ id: secondId, error: { code: 1, data: { string_code: "CARD_REMOVED" } } });
	expect(await second).toMatchObject({ status: "failed" });
});

test("abort may arrive first and leaves only the original payment response authoritative", async () => {
	const terminal = peer(({ method, id }, reply) => {
		if (method === "Abort") reply(id);
	});
	const payment = terminal.client.startPayment(sale);
	await flush();
	await terminal.client.abort();
	expect(await terminal.client.startPayment(sale)).toMatchObject({ reason: "in-flight" });
	terminal.send({ id: terminal.requests[0].id, error: { code: 1, data: { string_code: "CARD_REMOVED" } } });
	expect(await payment).toMatchObject({ status: "failed" });
	await terminal.client.abort();
});

test("handles abort write failure and synchronous or asynchronous acquisition and I/O failure", async () => {
	const error = new Error("test failure");
	const connect = vi.fn(() => { throw error; });
	expect(await getClient({ connect }).startPayment(sale)).toMatchObject({ reason: "transport" });
	expect(await getClient({ connect, persist: () => Promise.reject(error) }).startPayment(sale)).toMatchObject({ reason: "transport" });
	expect(connect).toHaveBeenCalledTimes(1);
	const broken = peer(({ id }, reply) => { reply(id); throw error; });
	expect(await broken.client.startPayment(sale)).toMatchObject({ reason: "transport" });
	const read = peer(() => read.output.error(error), () => Promise.reject(error).catch(() => {}));
	read.connection.close.mockRejectedValueOnce(error);
	expect(await read.client.startPayment(sale)).toMatchObject({ reason: "transport" });
	const abort = peer(({ method }) => { if (method === "Abort") throw error; });
	const payment = abort.client.startPayment(sale);
	await flush();
	await abort.client.abort();
	expect(await payment).toMatchObject({ reason: "transport" });
});

test("bounds persistence, acquisition, hung writes, reads and recovery using injected timers", async () => {
	vi.useFakeTimers();
	try {
		const timers = { setTimeout, clearTimeout };
		const late = Promise.withResolvers();
		const terminal = peer();
		const checks = [peer(), peer(), peer()];
		const connect = vi.fn().mockReturnValueOnce(late.promise);
		for (const check of checks) connect.mockReturnValueOnce(check.connection);
		const client = getClient({ connect, timers, timeouts: { payment: 20, check: 20 } });
		const payment = client.startPayment(sale);
		await vi.advanceTimersByTimeAsync(20);
		expect(await payment).toMatchObject({ reason: "timeout" });
		expect(connect.mock.calls[0][0].signal.aborted).toBe(true);
		late.resolve(terminal.connection);
		await flush();
		expect(terminal.connection.close).toHaveBeenCalledTimes(1);
		expect(terminal.requests).toHaveLength(0);

		const frozen = Promise.withResolvers();
		const blocked = vi.fn();
		const waiting = getClient({ connect: blocked, persist: () => frozen.promise, timers,
			timeouts: { payment: 20 } }).startPayment(sale);
		await vi.advanceTimersByTimeAsync(20);
		expect(await waiting).toMatchObject({ reason: "timeout" });
		frozen.resolve();
		await flush();
		expect(blocked).not.toHaveBeenCalled();

		const hung = peer(({ id }, reply) => { reply(id); return new Promise(() => {}); });
		const stalled = getClient({ connect: () => hung.connection, timers, timeouts: { payment: 20 } });
		const written = stalled.startPayment(sale);
		await flush();
		const aborted = stalled.abort();
		await vi.advanceTimersByTimeAsync(20);
		expect(await written).toMatchObject({ reason: "timeout" });
		await aborted;
		expect(hung.connection.readable.locked).toBe(false);
		expect(hung.connection.writable.locked).toBe(false);

		const check = client.recover(sale);
		await vi.advanceTimersByTimeAsync(60);
		expect(await check).toMatchObject({ reason: "timeout" });
		expect(checks.flatMap(({ requests }) => requests.map(({ method }) => method))).toEqual(["Check", "Check", "Check"]);
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		vi.useRealTimers();
	}
});

test("sends a keepalive every five seconds and gives each reply five seconds", async () => {
	vi.useFakeTimers();
	try {
		const terminal = peer();
		const payment = terminal.client.startPayment(sale);
		await vi.advanceTimersByTimeAsync(4999);
		expect(terminal.requests).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		const first = terminal.requests[1];
		expect(first.method).toBe("_Keepalive");
		terminal.reply(first.id, {});
		await vi.advanceTimersByTimeAsync(5000);
		const second = terminal.requests[2];
		expect(second.method).toBe("_Keepalive");
		expect(second.id).not.toBe(first.id);
		terminal.reply(first.id, {});
		terminal.send({ id: second.id });
		terminal.send({ id: second.id, result: {}, error: {} });
		await vi.advanceTimersByTimeAsync(4999);
		expect(terminal.connection.close).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(await payment).toMatchObject({ reason: "keepalive-timeout" });
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		vi.useRealTimers();
	}
});

test("closes a live partial frame on its deadline even when keepalive writes are acknowledged", async () => {
	vi.useFakeTimers();
	try {
		const peerConnection = peer();
		const payment = peerConnection.client.startPayment(sale);
		await flush();
		peerConnection.output.enqueue(Uint8Array.of(48));
		await vi.advanceTimersByTimeAsync(10_000);
		expect(await payment).toMatchObject({ reason: "incomplete-frame" });
		expect(peerConnection.connection.close).toHaveBeenCalledWith(expect.any(FramingError));
	} finally {
		vi.useRealTimers();
	}
});

test("ignores a final response delivered in the same turn as a timeout", async () => {
	vi.useFakeTimers();
	try {
		const terminal = peer();
		const timers = {
			clearTimeout,
			setTimeout(callback, ms) {
				return setTimeout(() => {
					callback();
					terminal.reply(terminal.requests[0].id);
				}, ms);
			},
		};
		const client = getClient({ connect: () => terminal.connection, timers, timeouts: { payment: 20 } });
		const payment = client.startPayment(sale);
		await vi.advanceTimersByTimeAsync(20);
		expect(await payment).toMatchObject({ status: "unknown", reason: "timeout" });
		expect(await client.startPayment(sale)).toMatchObject({ status: "unknown", reason: "unresolved" });
	} finally {
		vi.useRealTimers();
	}
});

test("synthetic terminal answers keepalive and abort as separate requests", async () => {
	const transport = syntheticTerminal().connect();
	const writer = transport.writable.getWriter();
	const reader = transport.readable.getReader();
	const parser = createParser();
	try {
		for (const [id, method] of [[1, "_Keepalive"], [2, "Abort"]]) {
			await writer.write(encodeFrame({ jsonrpc: "2.0", id, method }));
			const { value } = await reader.read();
			expect([...parser.push(value)]).toEqual([{ jsonrpc: "2.0", id, result: {} }]);
		}
	} finally {
		transport.close();
		reader.releaseLock();
		writer.releaseLock();
	}
});

test("disconnects at every byte of an outbound purchase frame", async () => {
	let written;
	for (let cut = 0; ; cut++) {
		const terminal = syntheticTerminal({ disconnectRequestAt: cut });
		const connect = () => {
			const transport = terminal.connect();
			const writer = transport.writable.getWriter();
			return {
				readable: transport.readable,
				writable: new WritableStream({
					write(bytes) {
						written = bytes.length;
						return writer.write(bytes.subarray(0, bytes.length - 1))
							.then(() => writer.write(bytes.subarray(bytes.length - 1)));
					},
				}),
				close() { writer.releaseLock(); transport.close(); },
			};
		};
		const result = await getClient({ connect }).startPayment(sale);
		expect(result.status).toBe(cut < written ? "unknown" : "success");
		expect(terminal.requests).toHaveLength(cut < written ? 0 : 1);
		if (cut === written) break;
	}
});

test("recovery accepts the persisted integer amount in minor units", async () => {
	const terminal = syntheticTerminal({ scenario: "drop" });
	const client = getClient({ connect: terminal.connect });
	await client.startPayment(sale);
	await expect(client.recover({ ...sale, amount: 37, amountCents: 37 })).rejects.toThrow("invalid-amount");
	expect(await client.recover({ ...sale, amount: 37 })).toMatchObject({ status: "success" });
});
