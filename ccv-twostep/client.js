// SPDX-License-Identifier: ISC

import {
	ACK,
	ENQ,
	encodePayment,
	NAK,
	readFrames,
	registerFields,
} from "./frame.js";

function interpret(payload) {
	if (!payload.startsWith("00D1"))
		return { status: "unknown", reason: "unexpected-frame" };
	if (payload.length < 26) return { status: "unknown", reason: "truncated" };
	if (payload.length === 26) return { status: "failed", reason: "no-card" };
	const code = payload[26];
	if (code === "0") return { status: "success", code };
	if (/^[1-9]$/.test(code)) return { status: "failed", code };
	if (code === "A") return { status: "busy", code };
	return { status: "unknown", code, reason: "unknown-code" };
}

async function exchange(transport, request, signal) {
	const reader = transport.readable.getReader();
	let readClosed = false;
	const markClosed = () => {
		readClosed = true;
	};
	void reader.closed.then(markClosed, markClosed);
	let writer;
	function release() {
		void reader.cancel().catch(() => {});
		reader.releaseLock();
		if (writer) {
			void writer.abort().catch(() => {});
			writer.releaseLock();
		}
	}
	signal.addEventListener("abort", release, { once: true });
	try {
		writer = transport.writable.getWriter();
		const send = (bytes) => {
			signal.throwIfAborted();
			return writer.write(bytes);
		};
		await send(request);
		let phase = "link-reply";
		for await (const event of readFrames(reader)) {
			signal.throwIfAborted();
			if (phase === "link-reply") {
				if (event.byte === NAK) return { status: "failed", reason: "link-nak" };
				if (event.byte !== ACK) continue;
				phase = "enquiry";
			} else if (phase === "enquiry" && event.byte === ENQ) {
				await send(Uint8Array.of(ACK));
				phase = "result";
			} else if (event.type === "frame") {
				const outcome = interpret(event.payload);
				if (readClosed) break;
				await send(
					Uint8Array.of(
						outcome.reason === "unexpected-frame" ||
							outcome.reason === "truncated"
							? NAK
							: ACK,
					),
				);
				if (readClosed) break;
				return outcome;
			} else if (event.type === "invalid") {
				await send(Uint8Array.of(NAK));
				return { status: "unknown", reason: event.reason };
			}
		}
		return { status: "unknown", reason: "lost-or-unexpected-reply" };
	} finally {
		signal.removeEventListener("abort", release);
		if (!signal.aborted) release();
	}
}

export function createClient({
	connect,
	registerConfig,
	registerNumber,
	timeouts: { payment = 180_000 } = {},
} = {}) {
	const register = registerFields({ registerConfig, registerNumber });
	if (
		typeof connect !== "function" ||
		!Number.isInteger(payment) ||
		payment < 1 ||
		payment > 2_147_483_647
	)
		throw new TypeError("invalid-client-options");

	let active = false;
	let unresolved = false;
	let transportPending = false;
	return {
		clearUnknown() {
			if (active) return false;
			unresolved = false;
			return true;
		},
		async startPayment({ amountCents, amount, reference, signal } = {}) {
			const result = (outcome) => ({ code: null, reference, ...outcome });
			if (active) return result({ status: "busy", reason: "in-flight" });
			if (unresolved)
				return result({ status: "unknown", reason: "unresolved" });
			if (transportPending)
				return result({ status: "busy", reason: "transport-closing" });
			if (signal?.aborted)
				return result({ status: "failed", reason: "aborted" });
			const request = encodePayment({ amountCents, amount }, register);
			active = true;
			transportPending = true;
			const controller = new AbortController();
			const operation = signal
				? AbortSignal.any([signal, controller.signal])
				: controller.signal;
			let transport;
			let timer;
			let abort;
			let closing;
			const stop = () => {
				if (transport)
					closing ??= Promise.resolve()
						.then(() => transport.close())
						.finally(() => {
							transportPending = false;
						});
				return closing;
			};
			const cancelled = new Promise((resolve) => {
				abort = () => resolve({ status: "unknown", reason: "aborted" });
				signal?.addEventListener("abort", abort, { once: true });
			});
			const deadline = new Promise((resolve) => {
				timer = setTimeout(() => {
					controller.abort();
					resolve({ status: "unknown", reason: "timeout" });
				}, payment);
			});

			const work = async () => {
				try {
					transport = await connect({ signal: operation });
				} catch (error) {
					transportPending = false;
					throw error;
				}
				try {
					operation.throwIfAborted();
					return await exchange(transport, request, operation);
				} finally {
					await stop();
				}
			};
			try {
				const outcome = await Promise.race([
					work().catch(() => ({ status: "unknown", reason: "transport" })),
					deadline,
					cancelled,
				]);
				unresolved = outcome.status === "unknown";
				return result(outcome);
			} finally {
				clearTimeout(timer);
				signal?.removeEventListener("abort", abort);
				controller.abort();
				void stop()?.catch(() => {});
				active = false;
			}
		},
	};
}
