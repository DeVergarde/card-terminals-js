// SPDX-License-Identifier: ISC

import { expect, test, vi } from "vitest";
import { join } from "../../tests/bytes.js";
import { assertReleased, deferred, transport } from "../../tests/transport.js";
import { createClient } from "../index.js";
import { createSerialParser, serialFrame } from "../serial-frame.js";

const payment = { requestId: "sale", amountMinor: 37, currency: "EUR" };
const when = (connect, options = {}) =>
	createClient({
		connect,
		terminal: { mode: "serial", serial: { frameMs: 10 } },
		workstationId: "pos",
		allow: ["CardPayment", "AbortRequest"],
		timeouts: { payment: 50, recovery: 20 },
		...options,
	});
const amount = '<TotalAmount Currency="EUR">0.37</TotalAmount>';
const reply = (type, id, result, body = "") =>
	serialFrame(
		3,
		`<CardServiceResponse RequestType="${type}" WorkstationID="pos" RequestID="${id}" OverallResult="${result}">${body}</CardServiceResponse>`,
	);
const approval = reply("CardPayment", "sale", "Success", amount);
const device = serialFrame(
	1,
	'<DeviceRequest RequestID="dev" RequestType="Output" WorkstationID="pos" RouteID="route-1" OtherID="invalid value"><Output OutDeviceTarget="Printer"><TextLine>Receipt</TextLine></Output></DeviceRequest>',
);
const decode = (bytes) => [...createSerialParser().push(bytes)][0];
const next = { ...payment, requestId: "next" };

test("answers device output while payment is pending and skips unrelated and duplicate results", async () => {
	const printed = deferred();
	const onOutput = vi.fn(() => printed.promise);
	const wroteDevice = deferred();
	const peer = transport({
		write(bytes) {
			const { channel, node } = decode(bytes);
			if (node.name === "CardServiceRequest") {
				expect(channel).toBe(1);
				peer.push(
					join(
						serialFrame(1, '<ServiceResponse RequestID="sale"/>'),
						reply("CardPayment", "old", "Success", amount),
						reply("AbortRequest", "sale", "Success"),
						device,
					),
				);
			} else {
				expect(channel).toBe(2);
				expect(node).toMatchObject({
					name: "DeviceResponse",
					attrs: {
						RequestID: "dev",
						OverallResult: "Success",
						RouteID: "route-1",
					},
					children: [
						{ attrs: { OutDeviceTarget: "Printer", OutResult: "Success" } },
					],
				});
				expect(node.attrs.OtherID).toBeUndefined();
				wroteDevice.resolve();
				peer.push(join(approval, approval));
			}
		},
	});
	const client = when(() => peer, {
		onOutput,
		terminal: {
			mode: "serial",
			serial: { routingAttributes: ["RouteID", "RouteID", "OtherID"] },
		},
	});
	const pending = client.pay(payment);
	expect(await client.pay(next)).toEqual({ status: "busy" });
	await vi.waitFor(() => expect(onOutput).toHaveBeenCalledOnce(), {
		interval: 1,
	});
	printed.resolve(true);
	await wroteDevice.promise;
	expect(await pending).toMatchObject({ status: "approved" });
	assertReleased(peer);
	await client.close();
});

test.each([
	["Failure", "failed"],
	["Aborted", "aborted"],
	["ValidationError", "request-error"],
	["Busy", "unknown"],
	["TimedOut", "unknown"],
	["PartialFailure", "unknown"],
	["DeviceUnavailable", "unknown"],
	["Unexpected", "unknown"],
])("interprets serial %s as %s", async (result, status) => {
	const peer = transport({
		write: () => peer.push(reply("CardPayment", "sale", result)),
	});
	const client = when(() => peer);
	expect(await client.pay(payment)).toMatchObject({ status });
	assertReleased(peer);
	await client.close();
});

test("recovers only with a fresh correlated repeat and its original header", async () => {
	const first = transport({ write: () => first.end() });
	const ids = [];
	const repeats = ["direct", "unrelated", "match"].map((kind) => {
		const peer = transport({
			write(bytes) {
				const { node } = decode(bytes);
				expect(node.attrs.RequestType).toBe("RepeatLastMessage");
				const id = node.attrs.RequestID;
				ids.push(id);
				peer.push(
					kind === "direct"
						? reply("RepeatLastMessage", id, "Success", amount)
						: join(
								approval,
								reply(
									"RepeatLastMessage",
									id,
									"Success",
									`<OriginalHeader RequestType="CardPayment" WorkstationID="pos" RequestID="${kind === "match" ? "sale" : "other"}" OverallResult="Success"/>${amount}`,
								),
							),
				);
				peer.end();
			},
		});
		return peer;
	});
	const peers = [first, ...repeats];
	const connect = vi.fn(() => peers.shift());
	const client = when(connect, { allow: ["CardPayment", "RepeatLastMessage"] });
	expect(await client.pay(payment)).toMatchObject({ status: "unknown" });
	expect(await client.pay(next)).toEqual({ status: "unresolved" });
	expect(await client.recover(payment)).toMatchObject({ status: "unknown" });
	expect(await client.recover(payment)).toMatchObject({ status: "approved" });
	expect(connect.mock.calls.map(([{ type }]) => type)).toEqual([
		"CardPayment",
		"RepeatLastMessage",
		"RepeatLastMessage",
		"RepeatLastMessage",
	]);
	expect(new Set([...ids, payment.requestId]).size).toBe(4);
	[first, ...repeats].forEach(assertReleased);
	await client.close();
});

test("opens a separate abort connection while the payment result stays authoritative", async () => {
	const sent = deferred();
	const main = transport({ write: () => sent.resolve() });
	const abort = transport({
		write(bytes) {
			const { channel, node } = decode(bytes);
			expect(channel).toBe(1);
			expect(node.children[0].text).toBe("sale");
			abort.push(reply("AbortRequest", node.attrs.RequestID, "Success"));
		},
	});
	const client = when(({ type }) => (type === "AbortRequest" ? abort : main));
	const pending = client.pay(payment);
	await sent.promise;
	let result;
	do {
		result = await client.abort();
	} while (result.status === "idle");
	expect(result).toEqual({ status: "ok" });
	expect(await client.status()).toEqual({ status: "busy" });
	main.push(reply("CardPayment", "sale", "Aborted"));
	expect(await pending).toMatchObject({ status: "aborted" });
	assertReleased(main);
	assertReleased(abort);
	await client.close();
});

test.each([false, true])(
	"disconnects at every incoming byte in the device and payment exchange (error=%s)",
	async (error) => {
		const bytes = join(device, approval);
		for (let offset = 0; offset < bytes.length; offset++) {
			const peer = transport({
				write() {
					if (writes++) return;
					peer.push(bytes.subarray(0, offset));
					peer.end(error ? Error("disconnected") : undefined);
				},
			});
			let writes = 0;
			const client = when(() => peer);
			expect(await client.pay(payment), `offset ${offset}`).toMatchObject({
				status: "unknown",
			});
			assertReleased(peer);
			await client.close();
		}
	},
);

test.each([
	"open",
	"request-write",
	"reply",
	"partial-reply",
	"sink",
	"device-write",
])(
	"local abort and operation deadline release resources during %s",
	async (phase) => {
		vi.useFakeTimers();
		try {
			for (const timeout of [false, true]) {
				const reached = deferred();
				const stalled = deferred();
				const controller = new AbortController();
				const stop = () => {
					reached.resolve();
					return stalled.promise;
				};
				let writes = 0;
				const peer = transport({
					opened: phase === "open" ? stalled.promise : undefined,
					write() {
						if (++writes === 2 || phase === "request-write") return stop();
						if (phase === "sink" || phase === "device-write") peer.push(device);
						else {
							if (phase === "partial-reply") peer.push(approval.subarray(0, 7));
							reached.resolve();
						}
					},
				});
				const client = when(
					() => {
						if (phase === "open") reached.resolve();
						return peer;
					},
					{ onOutput: phase === "sink" ? stop : () => true },
				);
				const pending = client.pay({ ...payment, signal: controller.signal });
				await reached.promise;
				if (timeout) await vi.advanceTimersByTimeAsync(50);
				else controller.abort();
				expect(await pending).toMatchObject({ status: "unknown" });
				stalled.reject(Error("late failure"));
				// For read-only phases this deferred was never exposed to the transport.
				void stalled.promise.catch(() => {});
				assertReleased(peer);
				expect(() => peer.push(approval)).toThrow();
				expect(await client.pay(next)).toEqual({ status: "unresolved" });
				expect(await client.pay(payment)).toMatchObject({ status: "unknown" });
				await client.close();
				expect(vi.getTimerCount()).toBe(0);
			}
		} finally {
			vi.useRealTimers();
		}
	},
);

test.each([false, true])(
	"rescans a valid message behind a false bounded candidate on deadline or EOF (EOF=%s)",
	async (end) => {
		vi.useFakeTimers();
		try {
			const falseHeader = Uint8Array.of(255, 250, 0, 1, 0, 0, 3, 0);
			const peer = transport({
				write() {
					peer.push(join(falseHeader, approval));
					if (end) peer.end();
				},
			});
			const client = when(() => peer);
			const pending = client.pay(payment);
			await vi.advanceTimersByTimeAsync(10);
			expect(await pending).toMatchObject({ status: "approved" });
			assertReleased(peer);
			await client.close();
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	},
);

test.each(["CardServiceRequest", "DeviceResponse"])(
	"disconnects at every outgoing byte of %s",
	async (root) => {
		let length = 1;
		for (let offset = 0; offset < length; offset++) {
			const peer = transport({
				write(bytes) {
					const { node } = decode(bytes);
					if (node.name !== root) {
						peer.push(device);
						return;
					}
					length = bytes.length;
					// The mock consumes only the prefix before losing the connection.
					const parser = createSerialParser();
					expect([
						...parser.push(bytes.subarray(0, offset)),
						...parser.finish(),
					]).toHaveLength(0);
					peer.push(approval);
					throw new Error("write disconnected");
				},
			});
			const client = when(() => peer);
			expect(await client.pay(payment), `offset ${offset}`).toMatchObject({
				status: "unknown",
			});
			assertReleased(peer);
			await client.close();
		}
	},
);

test("a corrupt reply and simultaneous frame and payment deadlines cannot approve", async () => {
	vi.useFakeTimers();
	try {
		const corrupt = approval.slice();
		corrupt[corrupt.length - 1] ^= 0x80;
		const falseHeader = Uint8Array.of(255, 250, 0, 1, 0, 0, 3, 0);
		const peer = transport({
			write: () => peer.push(join(corrupt, falseHeader, approval)),
		});
		const client = when(() => peer, {
			terminal: { mode: "serial", serial: { frameMs: 50 } },
		});
		const pending = client.pay(payment);
		await vi.advanceTimersByTimeAsync(50);
		expect(await pending).toMatchObject({
			status: "unknown",
			reason: "timeout",
		});
		expect(await client.pay(next)).toEqual({ status: "unresolved" });
		assertReleased(peer);
		await client.close();
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		vi.useRealTimers();
	}
});

test.each([42, [42], ["bad:name"], ["xmlns"], ["RequestID"]])(
	"rejects invalid routing attribute configuration %#",
	(routingAttributes) => {
		expect(() =>
			when(() => {}, {
				terminal: { mode: "serial", serial: { routingAttributes } },
			}),
		).toThrow("invalid-client-options");
	},
);

test.each([
	approval,
	reply("CardPayment", "sale", "Success", amount.replace("EUR", "USD")),
	reply("CardPayment", "sale", "Success", amount.replace("0.37", "0.38")),
])("refuses approval with mismatched correlation details %#", async (bytes) => {
	const wrongStation = serialFrame(
		1,
		`<CardServiceResponse RequestType="CardPayment" WorkstationID="other" RequestID="sale" OverallResult="Success">${amount}</CardServiceResponse>`,
	);
	const peer = transport({
		write: () => peer.push(bytes === approval ? wrongStation : bytes),
	});
	const client = when(() => peer);
	expect(await client.pay(payment)).toMatchObject({ status: "unknown" });
	assertReleased(peer);
	await client.close();
});
