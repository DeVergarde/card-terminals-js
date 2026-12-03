// SPDX-License-Identifier: ISC

import { createParser, encodeFrame } from "./frame.js";

export function syntheticTerminal({
	scenario = "approve", checks = ["approve"], split = false, disconnectAt, disconnectRequestAt,
} = {}) {
	const requests = [];
	let checkIndex = 0;
	return {
		requests,
		connect() {
			let output;
			let closed = false;
			const readable = new ReadableStream({
				start(controller) { output = controller; },
			});
			function close() {
				parser.close();
				if (closed) return;
				closed = true;
				output.close();
			}
			const parser = createParser({ onError: close });
			function send(message, cut) {
				const frame = encodeFrame({ jsonrpc: "2.0", ...message }).slice(0, cut);
				if (split) {
					for (const byte of frame) output.enqueue(Uint8Array.of(byte));
				} else {
					output.enqueue(frame);
				}
			}
			function answer({ id, params }, script, cut) {
				if (script === "drop") return close();
				if (script === "garbage") return output.enqueue(Uint8Array.of(255));
				const stringCode = { decline: "SYNTHETIC_DECLINE", removed: "CARD_REMOVED",
					"not-found": "TRANSACTION_NOT_FOUND" }[script];
				if (stringCode) {
					send({ id, error: { code: 1, data: { string_code: stringCode } } }, cut);
				} else {
					const result = { amount: params.amount, currency: params.currency,
						transaction_id: "synthetic", response_code: "00" };
					if (script === "unknown") result.response_code = "UNKNOWN";
					if (script === "pending") result.terminal_processing = true;
					send({ id, result }, cut);
				}
				if (cut !== undefined) close();
			}
			let purchase;
			let received = 0;
			const writable = new WritableStream({
				write(bytes) {
					const cut = disconnectRequestAt === undefined
						? bytes.length : Math.max(0, disconnectRequestAt - received);
					for (const message of parser.push(bytes.subarray(0, cut))) {
						requests.push(message);
						const { id, method } = message;
						if (method === "Check") answer(message, checks[Math.min(checkIndex++, checks.length - 1)]);
						if (method === "Purchase") {
							if (scenario === "traffic") {
								purchase = message;
								send({ method: "StatusEvent", params: { status: "PROCESSING" } });
								send({ method: "PosMessage", params: { text: "Processing" } });
								send({ method: "_Keepalive", id: "terminal-heartbeat" });
							} else {
								answer(message, scenario, disconnectAt);
							}
						}
						if (method === "Abort" || method === "_Keepalive") send({ id, result: {} });
						if (purchase && id === "terminal-heartbeat" && message.result) {
							answer(purchase, "approve");
							purchase = undefined;
						}
					}
					received += bytes.length;
					if (disconnectRequestAt !== undefined && received >= disconnectRequestAt) close();
				},
			});
			return { readable, writable, close };
		},
	};
}
