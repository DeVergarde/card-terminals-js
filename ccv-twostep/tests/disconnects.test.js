// SPDX-License-Identifier: ISC

import { expect, test, vi } from "vitest";
import { assertReleased, deferred, transport } from "../../tests/transport.js";
import { createClient } from "../client.js";
import { ACK, ENQ, NAK, encodeFrame } from "../frame.js";

const payment = { amountCents: 1 };
const approval = encodeFrame(`00D1${"0".repeat(22)}0`);
const broken = new Error("transport lost");

test.each([false, true])(
	"EOF or read error at every result byte offset (error=%s)",
	async (error) => {
		for (let offset = 0; offset < approval.length; offset++) {
			let writes = 0;
			const peer = transport({
				write() {
					if (++writes === 1) peer.push(Uint8Array.of(ACK, ENQ));
					else {
						peer.push(approval.subarray(0, offset));
						peer.end(error ? broken : undefined);
					}
				},
			});
			const client = createClient({ connect: () => peer });
			expect(
				await client.startPayment(payment),
				`offset ${offset}`,
			).toMatchObject({ status: "unknown" });
			assertReleased(peer);
		}
	},
);

const phases = [
	"open",
	"request-write",
	"link-reply",
	"enquiry",
	"enquiry-ack",
	"result",
	"partial-result",
	"result-ack",
	"close",
];

function fixture(phase, fail) {
	const reached = deferred();
	const stalled = deferred();
	const at = (name) => {
		if (phase !== name) return false;
		reached.resolve();
		return true;
	};
	const block = (name) =>
		at(name) ? (fail ? Promise.reject(broken) : stalled.promise) : undefined;
	let writes = 0;
	const peer = transport({
		write() {
			switch (++writes) {
				case 1: {
					const pending = block("request-write");
					if (pending) return pending;
					if (at("link-reply")) {
						if (fail) peer.end(broken);
						return;
					}
					peer.push(Uint8Array.of(ACK));
					if (at("enquiry")) {
						if (fail) peer.end(broken);
						return;
					}
					peer.push(Uint8Array.of(ENQ));
					return;
				}
				case 2: {
					const pending = block("enquiry-ack");
					if (pending) return pending;
					if (at("result") || at("partial-result")) {
						if (phase === "partial-result") peer.push(approval.subarray(0, 7));
						if (fail) peer.end(broken);
						return;
					}
					peer.push(approval);
					return;
				}
				default:
					return block("result-ack");
			}
		},
	});
	const close = peer.close;
	peer.close = vi.fn(() => {
		close();
		return block("close");
	});
	const connect = vi.fn(() => block("open") ?? peer);
	return { peer, reached, stalled, connect };
}

test.each(phases)(
	"settles and releases resources on timeout, abort and transport failure during %s",
	async (phase) => {
		for (const mode of ["timeout", "abort", "fail"]) {
			vi.useFakeTimers();
			try {
				const { peer, reached, stalled, connect } = fixture(
					phase,
					mode === "fail",
				);
				const client = createClient({ connect, timeouts: { payment: 50 } });
				const controller = new AbortController();
				const pending = client.startPayment({
					...payment,
					signal: controller.signal,
				});
				await reached.promise;
				expect(client.clearUnknown()).toBe(false);
				expect(await client.startPayment(payment)).toMatchObject({
					status: "busy",
				});
				if (mode === "timeout") await vi.advanceTimersByTimeAsync(50);
				if (mode === "abort") controller.abort();
				expect(await pending).toMatchObject({ status: "unknown" });
				expect(await client.startPayment(payment)).toMatchObject({
					status: "unknown",
					reason: "unresolved",
				});
				stalled.resolve(peer);
				await vi.advanceTimersByTimeAsync(0);
				if (phase !== "open" || mode !== "fail") assertReleased(peer);
				if (mode !== "fail" && !["open", "close"].includes(phase)) {
					expect(peer.cancelled).toHaveBeenCalledOnce();
				}
			} finally {
				vi.useRealTimers();
			}
		}
	},
);

test("clearing an unknown opens a new connection and ignores the old result", async () => {
	const old = transport({ write: () => old.end() });
	let writes = 0;
	const fresh = transport({
		write() {
			if (++writes === 1) fresh.push(Uint8Array.of(0xff, 0x00, ACK, ENQ));
			if (writes === 2) {
				fresh.push(approval);
				fresh.push(approval);
				fresh.push(Uint8Array.of(0xff));
			}
		},
	});
	const connect = vi.fn().mockReturnValueOnce(old).mockReturnValueOnce(fresh);
	const client = createClient({ connect });
	expect(await client.startPayment(payment)).toMatchObject({
		status: "unknown",
	});
	expect(() => old.push(approval)).toThrow();
	expect(await client.startPayment(payment)).toMatchObject({
		reason: "unresolved",
	});
	expect(client.clearUnknown()).toBe(true);
	expect(await client.startPayment(payment)).toMatchObject({
		status: "success",
	});
	expect(writes).toBe(3);
	assertReleased(old);
	assertReleased(fresh);
});

test.each([
	["prefix", encodeFrame("99D100000000000000000000000")],
	["length", encodeFrame("00D1")],
	["payload", Uint8Array.of(2, 0xff, 3, 0xfc)],
	[
		"checksum",
		Uint8Array.from(approval, (byte, offset) =>
			offset === approval.length - 1 ? byte ^ 1 : byte,
		),
	],
])(
	"NAKs a corrupt %s and leaves the sale unknown even with a subsequent approval",
	async (_, damaged) => {
		const replies = [];
		const peer = transport({
			write(bytes) {
				if (bytes.length > 1) peer.push(Uint8Array.of(ACK, ENQ));
				else {
					replies.push(bytes[0]);
					if (replies.length === 1) {
						peer.push(damaged);
						peer.push(approval);
					}
				}
			},
		});
		expect(
			await createClient({ connect: () => peer }).startPayment(payment),
		).toMatchObject({ status: "unknown" });
		expect(replies).toEqual([ACK, NAK]);
		assertReleased(peer);
	},
);

test("clearing an unknown cannot race a late-opening connection", async () => {
	const opening = deferred();
	const closing = deferred();
	const late = transport();
	const close = late.close;
	late.close = vi.fn(() => {
		close();
		return closing.promise;
	});
	const connect = vi
		.fn()
		.mockReturnValueOnce(opening.promise)
		.mockRejectedValue(broken);
	const client = createClient({ connect });
	const controller = new AbortController();
	const pending = client.startPayment({
		...payment,
		signal: controller.signal,
	});
	controller.abort();
	expect(await pending).toMatchObject({ status: "unknown", reason: "aborted" });
	expect(client.clearUnknown()).toBe(true);
	expect(await client.startPayment(payment)).toMatchObject({
		status: "busy",
		reason: "transport-closing",
	});
	opening.resolve(late);
	await new Promise(setImmediate);
	expect(await client.startPayment(payment)).toMatchObject({
		status: "busy",
		reason: "transport-closing",
	});
	closing.resolve();
	await new Promise(setImmediate);
	expect(await client.startPayment(payment)).toMatchObject({
		status: "unknown",
		reason: "transport",
	});
	expect(connect).toHaveBeenCalledTimes(2);
	assertReleased(late);
});

test.each(["before", "during"])(
	"EOF %s the final ACK keeps a complete result unknown",
	async (when) => {
		let writes = 0;
		const peer = transport({
			write() {
				if (++writes === 1) peer.push(Uint8Array.of(ACK, ENQ));
				if (writes === 2) {
					peer.push(approval);
					if (when === "before") peer.end();
				}
				if (writes === 3) peer.end();
			},
		});
		const client = createClient({ connect: () => peer });
		expect(await client.startPayment(payment)).toMatchObject({
			status: "unknown",
		});
		expect(writes).toBe(when === "before" ? 2 : 3);
		assertReleased(peer);
	},
);
