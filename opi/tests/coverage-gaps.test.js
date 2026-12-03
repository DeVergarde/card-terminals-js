// SPDX-License-Identifier: ISC

import { expect, test, vi } from "vitest";
import { assertReleased, deferred, transport } from "../../tests/transport.js";
import { frame } from "../framing.js";
import { createClient } from "../index.js";

const payment = { requestId: "sale", amountMinor: 37, currency: "EUR" };
const config = {
	terminal: { host: "test", mode: "single" },
	workstationId: "pos",
};
const next = { ...payment, requestId: "next" };
const ref = {
	TerminalID: "terminal",
	TerminalBatch: "batch",
	STAN: "7",
	TimeStamp: "2026-01-01T10:00:00Z",
};

test("closed and invalid operations return without opening a socket", async () => {
	const connect = vi.fn();
	const listen = vi.fn();
	const client = createClient({
		...config,
		terminal: { host: "test" },
		connect,
		listen,
	});
	expect(await client.close()).toBeUndefined();
	expect(await client.status()).toEqual({ status: "closed" });
	expect(await client.login()).toEqual({ status: "closed" });
	expect(await client.pay(payment)).toEqual({ status: "closed" });
	expect(await client.abort()).toEqual({ status: "closed" });
	expect(await client.reverse()).toEqual({ status: "closed" });
	expect(await client.pay()).toEqual({ status: "invalid" });
	expect(connect).not.toHaveBeenCalled();
	expect(listen).not.toHaveBeenCalled();
});

test("handles a rejected listener and socket close errors", async () => {
	const connect = vi.fn();
	const offline = new Error("offline");
	const client = createClient({
		...config,
		connect,
		terminal: { host: "test" },
		listen: async () => {
			throw offline;
		},
	});
	expect(await client.login()).toEqual({ status: "failed" });
	await client.close();
	expect(connect).not.toHaveBeenCalled();
	await client.connect({
		closed: Promise.reject(offline),
		close() {
			throw offline;
		},
	});
	await client.connect({
		close: async () => {
			throw offline;
		},
	});
});

test("a service times out before a socket is ready", async () => {
	vi.useFakeTimers();
	try {
		const gate = deferred();
		const peer = transport({ opened: gate.promise });
		const connect = vi.fn(() => peer);
		const client = createClient({
			...config,
			connect,
			timeouts: { service: 20 },
		});
		const result = client.login();
		await vi.advanceTimersByTimeAsync(20);
		expect(await result).toEqual({ status: "timeout" });
		assertReleased(peer);
		gate.resolve();
		await client.close();
	} finally {
		vi.useRealTimers();
	}
});

test("refuses other operations during a payment and a second simultaneous abort", async () => {
	const requestSent = deferred();
	const abortSent = deferred();
	const peer = transport({ write: () => requestSent.resolve() });
	const abortPeer = transport({ write: () => abortSent.resolve() });
	const connect = vi
		.fn()
		.mockReturnValueOnce(peer)
		.mockReturnValueOnce(abortPeer);
	const client = createClient({
		...config,
		connect,
		allow: ["CardPayment", "AbortRequest"],
	});
	expect(await client.abort()).toEqual({ status: "idle" });
	const result = client.pay(payment);
	const recovery = client.recover(payment);
	await requestSent.promise;
	expect(await client.status()).toEqual({ status: "busy" });
	expect(await client.login()).toEqual({ status: "busy" });
	expect(await client.reverse()).toEqual({ status: "busy" });
	const abort = client.abort();
	await abortSent.promise;
	expect(await client.abort()).toEqual({ status: "busy" });
	abortPeer.end();
	expect(await abort).toEqual({ status: "failed" });
	await client.close();
	expect(await result).toMatchObject({ status: "unknown" });
	expect(await recovery).toEqual(await result);
	assertReleased(peer);
	assertReleased(abortPeer);
});

test("an uncertain reversal blocks new payments until explicitly cleared", async () => {
	const peer = transport({ write: () => peer.end() });
	const connect = vi.fn(() => peer);
	const client = createClient({ ...config, connect });
	expect(await client.reverse()).toEqual({ status: "invalid" });
	expect(await client.reverse({ requestId: "sale", reference: ref })).toEqual({
		status: "invalid",
	});
	expect(await client.reverse({ reference: ref })).toEqual({
		status: "unknown",
	});
	expect(await client.reverse({ reference: ref })).toEqual({
		status: "unresolved",
	});
	expect(await client.pay(next)).toEqual({ status: "unresolved" });
	expect(client.clearUnknown()).toBe(true);
	expect(await client.status()).toEqual({ status: "idle" });
	expect(connect).toHaveBeenCalledOnce();
	assertReleased(peer);
	await client.close();
});

test("explicit recovery replaces a cached unknown using a fresh connection", async () => {
	const peer = transport({ write: () => peer.end() });
	const repeat = transport({
		write() {
			repeat.push(
				frame(
					'<CardServiceResponse RequestType="CardPayment" WorkstationID="pos" RequestID="sale" OverallResult="Declined"/>',
				),
			);
		},
	});
	const connect = vi.fn().mockReturnValueOnce(peer).mockReturnValueOnce(repeat);
	const client = createClient({ ...config, connect, allow: ["CardPayment"] });
	expect(await client.pay(payment)).toMatchObject({ status: "unknown" });
	expect(await client.reverse({ reference: ref })).toEqual({
		status: "unresolved",
	});
	// Enabling repeat on a new client is covered separately. Here the cached
	// unknown still requires an allow-listed explicit recovery.
	expect(await client.recover(payment)).toEqual({ status: "forbidden" });
	expect(connect).toHaveBeenCalledOnce();
	await client.close();
	const reopened = createClient({ ...config, connect });
	expect(await reopened.recover(payment)).toMatchObject({ status: "declined" });
	expect(await reopened.recover(payment)).toMatchObject({ status: "declined" });
	await reopened.close();
});

const outputRequest = frame(
	'<DeviceRequest RequestID="device" RequestType="Output" WorkstationID="pos"><Output OutDeviceTarget="Printer"><TextLine>text</TextLine></Output></DeviceRequest>',
);

test.each(["single", "dual"])(
	"does not write a delayed device response after closing in %s mode",
	async (mode) => {
		const entered = deferred();
		const output = deferred();
		const onOutput = () => {
			entered.resolve();
			return output.promise;
		};
		const write = vi.fn();
		const request = deferred();
		const paymentPeer = transport({
			write(bytes) {
				write(bytes);
				request.resolve();
				if (mode === "single") paymentPeer.push(outputRequest);
			},
		});
		const devicePeer = transport({ write });
		const client = createClient({
			...config,
			terminal: { host: "test", mode },
			connect: () => paymentPeer,
			onOutput,
		});
		const pending = client.pay(payment);
		await request.promise;
		const callback = mode === "dual" ? client.connect(devicePeer) : undefined;
		if (callback) devicePeer.push(outputRequest);
		await entered.promise;
		await client.close();
		expect(await pending).toMatchObject({ status: "unknown" });
		await callback;
		output.resolve(true);
		await new Promise(setImmediate);
		expect(write).toHaveBeenCalledOnce();
		assertReleased(paymentPeer);
		if (callback) assertReleased(devicePeer);
	},
);

test("closes invalid callbacks and times out an unanswered return channel", async () => {
	vi.useFakeTimers();
	try {
		const paymentPeer = transport();
		const log = vi.fn(() => {
			throw Error("logging");
		});
		const client = createClient({
			...config,
			terminal: { host: "test" },
			connect: () => paymentPeer,
			onLog: log,
			timeouts: { device: 10, payment: 50, recovery: 20 },
			allow: ["CardPayment"],
		});
		const idle = transport();
		await client.connect(idle);
		assertReleased(idle);
		const pending = client.pay(payment);
		const wrong = transport();
		const expired = transport();
		wrong.push(frame("<wrong/>"));
		await client.connect(wrong);
		const callback = client.connect(expired);
		await vi.advanceTimersByTimeAsync(10);
		await callback;
		assertReleased(wrong);
		assertReleased(expired);
		paymentPeer.end();
		expect(await pending).toMatchObject({ status: "unknown" });
		expect(log).toHaveBeenCalledWith({ type: "Device", status: "failed" });
		await client.close();
	} finally {
		vi.useRealTimers();
	}
});
