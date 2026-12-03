// SPDX-License-Identifier: ISC

import { expect, test, vi } from "vitest";
import { join } from "../../tests/bytes.js";
import { assertReleased, deferred, transport } from "../../tests/transport.js";
import { frame } from "../framing.js";
import { createClient } from "../index.js";

const payment = { requestId: "sale", amountMinor: 37, currency: "EUR" };
const approval = frame(
	'<CardServiceResponse RequestType="CardPayment" WorkstationID="pos" RequestID="sale" OverallResult="Success"><TotalAmount Currency="EUR">0.37</TotalAmount></CardServiceResponse>',
);
const device = frame(
	'<DeviceRequest RequestID="dev" RequestType="Input" WorkstationID="pos"/>',
);
const next = { ...payment, requestId: "next" };
const broken = new Error("transport lost");
const clientFor = (connect, options) =>
	createClient({
		connect,
		terminal: { host: "test", mode: "single" },
		workstationId: "pos",
		allow: ["CardPayment"],
		timeouts: { payment: 50 },
		...options,
	});

test.each([false, true])(
	"EOF or read error at every reply offset (error=%s)",
	async (error) => {
		for (let offset = 0; offset < approval.length; offset++) {
			const peer = transport({
				write() {
					peer.push(approval.subarray(0, offset));
					peer.end(error ? broken : undefined);
				},
			});
			const client = clientFor(() => peer);
			expect(await client.pay(payment), `offset ${offset}`).toMatchObject({
				status: "unknown",
			});
			assertReleased(peer);
			await client.close();
		}
	},
);

test.each(["open", "request-write", "reply", "partial-reply", "device-write"])(
	"settles on timeout, abort or failure during %s",
	async (phase) => {
		for (const mode of ["timeout", "abort", "fail"]) {
			vi.useFakeTimers();
			try {
				const reached = deferred();
				const stalled = deferred();
				const block = () => {
					reached.resolve();
					return stalled.promise;
				};
				let writes = 0;
				const peer = transport({
					opened: phase === "open" ? stalled.promise : undefined,
					write() {
						if (++writes === 2 || phase === "request-write") return block();
						if (phase === "device-write") peer.push(device);
						else {
							if (phase === "partial-reply") peer.push(approval.subarray(0, 7));
							reached.resolve();
						}
					},
				});
				const client = clientFor(() => {
					if (phase === "open") reached.resolve();
					return peer;
				});
				const controller = new AbortController();
				const pending = client.pay({ ...payment, signal: controller.signal });
				await reached.promise;
				expect(client.clearUnknown()).toBe(false);
				expect(await client.pay(next)).toEqual({ status: "busy" });
				if (mode === "timeout") await vi.advanceTimersByTimeAsync(50);
				if (mode === "abort") controller.abort();
				if (mode === "fail") {
					if (phase.includes("write") || phase === "open")
						stalled.reject(broken);
					else peer.end(broken);
				}
				expect(await pending).toMatchObject({
					status: "unknown",
					...(mode === "timeout" && { reason: "timeout" }),
				});
				if (mode !== "fail") stalled.resolve();
				await vi.advanceTimersByTimeAsync(0);
				assertReleased(peer);
				if (mode !== "fail" && phase !== "open")
					expect(peer.cancelled).toHaveBeenCalledOnce();
				expect(await client.pay(next)).toEqual({ status: "unresolved" });
				await client.close();
			} finally {
				vi.useRealTimers();
			}
		}
	},
);

test.each([
	frame("not XML"),
	Uint8Array.of(255, 0, 0, 0),
	Uint8Array.of(0, 0, 0, 1, 0xff),
])(
	"closes at framing error %# even if a duplicate approved reply follows",
	async (garbage) => {
		const peer = transport({
			write: () => peer.push(join(garbage, approval, approval)),
		});
		const nextReply = frame(
			'<CardServiceResponse RequestType="CardPayment" WorkstationID="pos" RequestID="next" OverallResult="Declined"/>',
		);
		const fresh = transport({
			write: () => fresh.push(join(nextReply, garbage)),
		});
		const connect = vi
			.fn()
			.mockReturnValueOnce(peer)
			.mockReturnValueOnce(fresh);
		const client = clientFor(connect);
		expect(await client.pay(payment)).toMatchObject({ status: "unknown" });
		assertReleased(peer);
		expect(peer.cancelled).toHaveBeenCalledOnce();
		expect(() => peer.push(approval)).toThrow();
		expect(await client.pay(next)).toEqual({ status: "unresolved" });
		expect(client.clearUnknown()).toBe(true);
		expect(await client.pay(next)).toMatchObject({ status: "declined" });
		expect(await client.pay(payment)).toMatchObject({ status: "unknown" });
		assertReleased(fresh);
		await client.close();
	},
);

test("uses a separate recovery deadline and never accepts a late repeat", async () => {
	vi.useFakeTimers();
	try {
		const first = transport({ write: () => first.end() });
		const repeat = transport();
		const connect = vi
			.fn()
			.mockReturnValueOnce(first)
			.mockReturnValueOnce(repeat);
		const client = clientFor(connect, {
			allow: ["CardPayment", "RepeatLastMessage"],
			timeouts: { payment: 50, recovery: 20 },
		});
		const pending = client.pay(payment);
		await vi.advanceTimersByTimeAsync(19);
		expect(connect).toHaveBeenCalledTimes(2);
		expect(repeat.close).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(await pending).toMatchObject({
			status: "unknown",
			reason: "timeout",
		});
		expect(() => repeat.push(approval)).toThrow();
		expect(await client.pay(next)).toEqual({ status: "unresolved" });
		assertReleased(first);
		assertReleased(repeat);
		expect(repeat.cancelled).toHaveBeenCalledOnce();
		await client.close();
	} finally {
		vi.useRealTimers();
	}
});

test("pre-aborted payment settles without opening a socket", async () => {
	const connect = vi.fn();
	const client = clientFor(connect);
	expect(
		await client.pay({ ...payment, signal: AbortSignal.abort() }),
	).toMatchObject({
		status: "unknown",
	});
	expect(connect).not.toHaveBeenCalled();
	expect(await client.pay(next)).toEqual({ status: "unresolved" });
	await client.close();
});
