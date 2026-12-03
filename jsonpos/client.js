// SPDX-License-Identifier: ISC

import { createParser, encodeFrame, FramingError } from "./frame.js";

export function paymentCents({ amount, amountCents } = {}) {
	if (amount !== undefined) {
		if (amountCents !== undefined || typeof amount !== "string" ||
			!/^\d+(?:\.\d{1,2})?$/.test(amount))
			throw new TypeError("invalid-amount");
		const [euros, cents = ""] = amount.split(".");
		amountCents = Number(euros + cents.padEnd(2, "0"));
	}
	if (!Number.isSafeInteger(amountCents) || amountCents < 1)
		throw new TypeError("invalid-amount");
	return amountCents;
}

function paymentParams(input) {
	const { currency, receiptId, sequenceId } = input;
	const amount = paymentCents(input);
	if (currency !== "EUR" || !Number.isSafeInteger(receiptId) ||
		!Number.isSafeInteger(sequenceId) || receiptId < 0 || sequenceId < 0)
		throw new TypeError("invalid-payment");
	return { amount, currency, receipt_id: receiptId, sequence_id: sequenceId };
}

function outcome(status, code = null, reason) {
	return { status, code, reason };
}

function interpret(message, params, failureCodes) {
	const { error, result } = message;
	if (error && !Object.hasOwn(message, "result") && typeof error.code === "number") {
		const stringCode = error.data?.string_code;
		const code = stringCode ?? error.code;
		return failureCodes.has(stringCode) ? outcome("failed", code) : outcome("unknown", code);
	}
	const code = result?.response_code;
	if (Object.hasOwn(message, "error")) return outcome("unknown", code);
	if (result?.terminal_processing === true) return outcome("unknown", code, "pending");
	const transactionId = result?.transaction_id;
	if (code === "00" && result.amount === params.amount && result.currency === params.currency &&
		((typeof transactionId === "string" && transactionId.length > 0) ||
			Number.isSafeInteger(transactionId)))
		return outcome("success", code);
	return outcome("unknown", code);
}

let rpcId = 0n;
function request(method, params) {
	return { jsonrpc: "2.0", id: String(++rpcId), method, params };
}

async function exchange({ connect, timers, timeout, onEvent, failureCodes }, operation, active, persist) {
	const controller = new AbortController();
	const { signal } = controller;
	let transport;
	let reader;
	let writer;
	let heartbeat;
	let keepaliveId;
	let finish;
	const completed = new Promise((resolve) => { finish = resolve; });
	let closeReason;
	let finished = false;
	function settle(result, error) {
		if (finished) return;
		finished = true;
		closeReason = error;
		finish(result);
		controller.abort();
	}
	function transportError(error) {
		settle(outcome("unknown", null, error instanceof FramingError ? error.message : "transport"), error);
	}
	const parser = createParser({ timers, onError: transportError });
	const deadline = timers.setTimeout(() => settle(outcome("unknown", null, "timeout")), timeout);
	const close = () => void Promise.resolve().then(() => transport.close(closeReason)).catch(() => {});
	function send(message) {
		signal.throwIfAborted();
		return writer.write(encodeFrame(message));
	}
	function scheduleKeepalive() {
		heartbeat = timers.setTimeout(() => {
			if (keepaliveId !== undefined) return settle(outcome("unknown", null, "keepalive-timeout"));
			const keepalive = request("_Keepalive");
			keepaliveId = keepalive.id;
			scheduleKeepalive();
			void send(keepalive).catch(transportError);
		}, 5000);
	}

	async function work() {
		const bytes = encodeFrame(operation);
		if (persist) await persist();
		signal.throwIfAborted();
		transport = await connect({ signal });
		if (signal.aborted) return close();
		reader = transport.readable.getReader();
		writer = transport.writable.getWriter();
		scheduleKeepalive();
		if (operation.method === "Purchase") {
			active.abort = async () => {
				try {
					await Promise.race([send(request("Abort")), completed]);
				} catch (error) {
					transportError(error);
				}
			};
		}
		const write = writer.write(bytes);
		void write.catch(transportError);
		while (!signal.aborted) {
			const { value, done } = await reader.read();
			if (signal.aborted) return;
			if (done) {
				parser.end();
				return settle(outcome("unknown", null, "disconnect"));
			}
			for (const message of parser.push(value)) {
				if (message.jsonrpc !== "2.0") continue;
				if (Object.hasOwn(message, "method")) {
					if (message.method === "_Keepalive" && Object.hasOwn(message, "id")) {
						void send({ jsonrpc: "2.0", id: message.id, result: {} }).catch(transportError);
					} else if (message.method === "StatusEvent" || message.method === "PosMessage") {
						if (onEvent) void Promise.resolve().then(() => onEvent(message)).catch(() => {});
					}
				} else if (keepaliveId !== undefined && message.id === keepaliveId &&
					Object.hasOwn(message, "result") && !Object.hasOwn(message, "error")) {
					keepaliveId = undefined;
				} else if (message.id === operation.id) {
					await write;
					settle(interpret(message, operation.params, failureCodes));
					return;
				}
			}
		}
	}

	void work().catch(transportError);
	try {
		return await completed;
	} finally {
		timers.clearTimeout(deadline);
		timers.clearTimeout(heartbeat);
		parser.close();
		active.abort = undefined;
		reader?.releaseLock();
		writer?.releaseLock();
		if (transport) close();
	}
}

export function createClient({
	connect, persist, terminalId, declineCodes = [], cancelCodes = [], onEvent,
	timers = globalThis, timeouts: { payment = 180_000, check = 10_000 } = {},
} = {}) {
	if (typeof connect !== "function" || typeof persist !== "function" ||
		typeof terminalId !== "string" || !terminalId ||
		![payment, check].every((ms) => Number.isInteger(ms) && ms > 0 && ms <= 2_147_483_647))
		throw new TypeError("invalid-client-options");

	const failureCodes = new Set(["CARD_REMOVED", ...declineCodes, ...cancelCodes].filter(
		(code) => typeof code === "string" && !["UNKNOWN", "NOT_FOUND", "TRANSACTION_NOT_FOUND"].includes(code),
	));
	const options = { connect, timers, onEvent, failureCodes };
	let active;
	let unresolved;

	return {
		async startPayment(input) {
			if (active) return outcome("unknown", null, "in-flight");
			if (unresolved) return outcome("unknown", null, "unresolved");
			const params = paymentParams(input);
			const { apiKey, receiptId, sequenceId } = input;
			if (typeof apiKey !== "string" || !apiKey) throw new TypeError("invalid-api-key");
			active = {};
			try {
				const result = await exchange({ ...options, timeout: payment },
					request("Purchase", { ...params, api_key: apiKey }), active,
					() => persist({ receiptId, sequenceId, terminalId }));
				if (result.status === "unknown") unresolved = params;
				return result;
			} finally {
				active = undefined;
			}
		},
		async recover(input) {
			if (active) return outcome("unknown", null, "in-flight");
			const params = paymentParams(typeof input.amount === "number" && input.amountCents === undefined
				? { ...input, amount: undefined, amountCents: input.amount } : input);
			if (unresolved && Object.keys(params).some((key) => params[key] !== unresolved[key]))
				return outcome("unknown", null, "recovery-mismatch");
			active = {};
			try {
				let result;
				for (let attempt = 0; attempt < 3; attempt++) {
					result = await exchange({ ...options, timeout: check }, request("Check", params), active);
					if (result.status !== "unknown") break;
				}
				unresolved = result.status === "unknown" ? params : undefined;
				return result;
			} finally {
				active = undefined;
			}
		},
		async abort() {
			await active?.abort?.();
		},
		clearUnknown() {
			if (active) return false;
			unresolved = undefined;
			return true;
		},
	};
}
