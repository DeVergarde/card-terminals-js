// SPDX-License-Identifier: ISC

import { expect, test, vi } from "vitest";
import { createClient } from "../client.js";
import { ACK, NAK } from "../frame.js";
import { syntheticTerminal } from "../synthetic-terminal.js";

const payment = { amount: "12.34", reference: "sale-test" };

test("sends a configured request and returns approval across byte-sized chunks", async () => {
	const terminal = syntheticTerminal({ split: true });
	const client = createClient({
		connect: terminal.connect,
		registerConfig: "12345678",
		registerNumber: "654321",
	});
	expect(await client.startPayment(payment)).toEqual({
		status: "success",
		code: "0",
		reference: "sale-test",
	});
	expect(terminal.requests).toEqual([
		{
			type: "frame",
			payload: `00C112345678000000001234${" ".repeat(20)}65432100`,
		},
	]);
	expect(terminal.replies).toEqual([ACK, ACK]);
	expect((await client.startPayment(payment)).status).toBe("success");
});

test.each([
	["abort", "failed", "1", [ACK, ACK]],
	["busy", "busy", "A", [ACK, ACK]],
	["no-card", "failed", null, [ACK, ACK]],
	["truncated", "unknown", null, [ACK, NAK]],
	["bad-lrc", "unknown", null, [ACK, NAK]],
	["unknown-code", "unknown", "Z", [ACK, ACK]],
	["unexpected-frame", "unknown", null, [ACK, NAK]],
	["link-nak", "failed", null, []],
	["disconnect", "unknown", null, []],
	["garbage", "success", "0", [ACK, ACK]],
	["direct-result", "success", "0", [ACK]],
])(
	"%s returns %s with the expected handshake",
	async (scenario, status, code, replies) => {
		const terminal = syntheticTerminal({ scenario });
		const client = createClient({ connect: terminal.connect });
		expect(await client.startPayment(payment)).toMatchObject({ status, code });
		expect(terminal.replies).toEqual(replies);
		expect(terminal.requests).toHaveLength(1);
		if (status === "unknown") {
			expect(await client.startPayment(payment)).toMatchObject({
				status,
				reason: "unresolved",
			});
			expect(terminal.requests).toHaveLength(1);
		}
	},
);

test.each(["lost-link-reply", "lost-result"])(
	"times out on %s and never charges again on that client",
	async (scenario) => {
		vi.useFakeTimers();
		try {
			const terminal = syntheticTerminal({ scenario });
			const client = createClient({
				connect: terminal.connect,
				timeouts: { payment: 50 },
			});
			const pending = client.startPayment(payment);
			expect(await client.startPayment(payment)).toMatchObject({
				status: "busy",
				reason: "in-flight",
			});
			await vi.advanceTimersByTimeAsync(50);
			expect(await pending).toMatchObject({
				status: "unknown",
				reason: "timeout",
			});
			expect(await client.startPayment(payment)).toMatchObject({
				status: "unknown",
				reason: "unresolved",
			});
			expect(terminal.requests).toHaveLength(1);
		} finally {
			vi.useRealTimers();
		}
	},
);

test("closes a connection that opens after timeout without sending a request", async () => {
	vi.useFakeTimers();
	try {
		const terminal = syntheticTerminal();
		const close = vi.fn();
		const connect = async () => {
			await new Promise((resolve) => setTimeout(resolve, 200_000));
			const transport = terminal.connect();
			return {
				...transport,
				close: () => {
					close();
					return transport.close();
				},
			};
		};
		const pending = createClient({ connect }).startPayment(payment);
		await vi.advanceTimersByTimeAsync(179_999);
		expect(close).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(await pending).toMatchObject({
			status: "unknown",
			reason: "timeout",
		});
		await vi.advanceTimersByTimeAsync(20_000);
		expect(close).toHaveBeenCalledOnce();
		expect(terminal.requests).toEqual([]);
	} finally {
		vi.useRealTimers();
	}
});

test("rejects bad input before connecting", async () => {
	const connect = vi.fn();
	const client = createClient({ connect });
	await expect(client.startPayment({ amount: "0" })).rejects.toThrow(
		"invalid-amount",
	);
	expect(() => createClient({ connect, registerNumber: "bad" })).toThrow(
		"invalid-register-fields",
	);
	expect(connect).not.toHaveBeenCalled();
});

test("returns unknown when the final acknowledgement cannot be written", async () => {
	const terminal = syntheticTerminal();
	const connect = () => {
		const transport = terminal.connect();
		const writer = transport.writable.getWriter();
		let writes = 0;
		return {
			...transport,
			writable: new WritableStream({
				write(bytes) {
					if (++writes === 3) throw new Error("disconnected");
					return writer.write(bytes);
				},
			}),
			close() {
				writer.releaseLock();
				return transport.close();
			},
		};
	};
	expect(await createClient({ connect }).startPayment(payment)).toMatchObject({
		status: "unknown",
		reason: "transport",
	});
	expect(terminal.replies).toEqual([ACK]);
});
