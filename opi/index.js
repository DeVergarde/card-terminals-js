// SPDX-License-Identifier: ISC

import { channel, deadline } from "./framing.js";
import {
	deviceResponse,
	identifier,
	request,
	response,
	responseName,
	safeReference,
	types,
	validCurrency,
	validRoutingAttribute,
} from "./messages.js";

const defaults = {
	service: 90_000,
	payment: 330_000,
	recovery: 5_000,
	device: 30_000,
};
const outcome = (status) => ({ status });
const uncertain = (status) => status === "unknown" || status === "timeout";

function observeClose(socket) {
	Promise.resolve(socket.closed).catch(() => {});
}

function stop(socket) {
	try {
		return Promise.resolve(socket.close()).catch(() => {});
	} catch {
		return Promise.resolve();
	}
}

export function createClient({
	connect,
	listen,
	terminal: {
		host,
		port = 4100,
		returnPort = 4102,
		mode = "dual",
		serial: serialOptions,
	},
	workstationId,
	amountCapMinor = 99_999_999,
	allow = types,
	onLog,
	onOutput,
	timeouts = {},
}) {
	const serial = mode === "serial" ? { ...serialOptions } : undefined;
	const routing = serial?.routingAttributes ?? [];
	const limits = { ...defaults, ...timeouts };
	const validPort = (value) =>
		Number.isInteger(value) && value > 0 && value <= 65535;
	if (
		typeof connect !== "function" ||
		(mode !== "serial" &&
			(typeof host !== "string" ||
				!host ||
				!validPort(port) ||
				!validPort(returnPort))) ||
		!identifier(workstationId) ||
		!Array.isArray(routing) ||
		routing.some((name) => !validRoutingAttribute(name)) ||
		!["dual", "single", "serial"].includes(mode) ||
		(mode !== "dual" && listen) ||
		!Number.isSafeInteger(amountCapMinor) ||
		amountCapMinor < 1 ||
		!Array.isArray(allow) ||
		allow.some((type) => !types.includes(type)) ||
		Object.values(limits).some(
			(ms) => !Number.isInteger(ms) || ms < 1 || ms > 600_000,
		)
	)
		throw new TypeError("invalid-client-options");

	const allowed = new Set(allow);
	const routingAttributes = [...new Set(routing)];
	const incoming = new Set();
	const payments = new Map();
	const reversals = new Set();
	const lifetime = new AbortController();
	let active;
	let aborting;
	let unresolved;
	let uncertainReversal = false;
	let nextId = 0;
	let closed = false;
	let closeTask;
	let ready;

	function serviceId() {
		return `svc-${Date.now()}-${++nextId}`;
	}

	function log(type, status) {
		try {
			onLog?.({ type, status });
		} catch {
			// Logging has no effect on a payment.
		}
	}

	async function accept(socket) {
		observeClose(socket);
		if (closed || mode !== "dual" || !active) {
			void stop(socket);
			return;
		}
		const controller = new AbortController();
		incoming.add(controller);
		let stream;
		try {
			await deadline(
				async () => {
					stream = channel(socket);
					for (
						let node = await stream.read();
						node;
						node = await stream.read()
					) {
						controller.signal.throwIfAborted();
						if (node.name !== "DeviceRequest")
							throw new Error("unexpected-device");
						const reply = await deviceResponse(node, workstationId, onOutput);
						if (controller.signal.aborted) return;
						await stream.write(reply);
					}
				},
				limits.device,
				controller.signal,
			);
		} catch {
			log("Device", "failed");
		} finally {
			incoming.delete(controller);
			controller.abort();
			stream?.release();
			void stop(socket);
		}
	}

	async function exchange(
		type,
		id,
		fields,
		limit,
		payment,
		progress,
		signal = lifetime.signal,
	) {
		if (!allowed.has(type)) return outcome("forbidden");
		let socket;
		let stream;
		let finished = false;
		let dispatched = false;
		let result;
		try {
			result = await deadline(
				async () => {
					await ready;
					signal.throwIfAborted();
					if (finished) throw new Error("closed");
					socket = serial
						? connect({ type })
						: connect(
								{ hostname: host, port },
								{ secureTransport: "off", allowHalfOpen: false },
							);
					observeClose(socket);
					await socket.opened;
					signal.throwIfAborted();
					if (finished) throw new Error("closed");
					stream = channel(socket, serial);
					const xml = request(type, workstationId, id, fields);
					dispatched = true;
					if (progress) progress.sent = true;
					await stream.write(xml);
					if (progress && !finished) progress.waiting = true;
					while (!finished) {
						const node = await stream.read();
						if (!node) break;
						signal.throwIfAborted();
						if (mode !== "dual" && node.name === "DeviceRequest") {
							const reply = await deviceResponse(
								node,
								workstationId,
								onOutput,
								routingAttributes,
							);
							if (finished) break;
							await stream.write(reply, 2);
						} else {
							if (
								serial &&
								(node.name !== responseName(type) ||
									node.attrs.RequestID !== id ||
									node.attrs.RequestType !== type)
							)
								continue;
							return response(
								node,
								type,
								workstationId,
								id,
								payment,
								Boolean(serial),
							);
						}
					}
					throw new Error("disconnected");
				},
				limit,
				signal,
			);
		} catch (error) {
			if (payment || (dispatched && type === "PaymentReversal")) {
				result =
					error?.message === "timeout"
						? { status: "unknown", reason: "timeout" }
						: outcome("unknown");
			} else {
				result = outcome(error?.message === "timeout" ? "timeout" : "failed");
			}
		} finally {
			finished = true;
			if (socket) {
				stream?.release();
				void stop(socket);
			}
		}
		log(type, result.status);
		return result;
	}

	function exclusive(work) {
		const task = Promise.resolve()
			.then(work)
			.finally(() => {
				active = undefined;
				for (const controller of incoming) controller.abort();
				incoming.clear();
			});
		active = task;
		return task;
	}

	async function service(type) {
		if (closed) return outcome("closed");
		if (active || aborting) return outcome("busy");
		return exclusive(() =>
			exchange(
				type,
				serviceId(),
				{ printer: Boolean(onOutput) },
				limits.service,
			),
		);
	}

	function validPayment(payment) {
		return (
			identifier(payment.requestId) &&
			!payment.requestId.startsWith("svc-") &&
			validCurrency(payment.currency) &&
			Number.isSafeInteger(payment.amountMinor) &&
			payment.amountMinor > 0 &&
			payment.amountMinor <= amountCapMinor
		);
	}

	let pending;
	async function transact(input, recovering) {
		const { requestId, currency, amountMinor, signal } = input ?? {};
		const payment = { requestId, currency, amountMinor };
		if (!validPayment(payment)) return outcome("invalid");
		const existing = payments.get(requestId);
		if (existing) {
			if (
				existing.amountMinor !== amountMinor ||
				existing.currency !== currency
			)
				return outcome("conflict");
			if (
				!recovering ||
				!existing.result ||
				!uncertain(existing.result.status)
			) {
				return structuredResult(await existing.task);
			}
		}
		if (closed) return outcome("closed");
		if (active || aborting) return outcome("busy");
		if (uncertainReversal || (unresolved && unresolved !== requestId))
			return outcome("unresolved");
		const type = recovering ? "RepeatLastMessage" : "CardPayment";
		if (!allowed.has(type)) return outcome("forbidden");

		const operation = signal
			? AbortSignal.any([signal, lifetime.signal])
			: lifetime.signal;
		const entry = { ...payment };
		entry.task = exclusive(async () => {
			const progress = { requestId, sent: false, waiting: false };
			pending = recovering ? undefined : progress;
			let result = await exchange(
				type,
				serial && recovering ? serviceId() : requestId,
				payment,
				recovering ? limits.recovery : limits.payment,
				payment,
				progress,
				operation,
			);
			pending = undefined;
			if (
				!recovering &&
				progress.sent &&
				uncertain(result.status) &&
				allowed.has("RepeatLastMessage") &&
				!operation.aborted
			) {
				await aborting;
				const previous = result;
				result = await exchange(
					"RepeatLastMessage",
					serial ? serviceId() : requestId,
					{},
					limits.recovery,
					payment,
					undefined,
					operation,
				);
				if (
					result.status === "unknown" &&
					(previous.reason === "timeout" || previous.status === "timeout")
				) {
					result.reason = "timeout";
				}
			}
			unresolved = uncertain(result.status) ? requestId : undefined;
			entry.result = { ...result, ...payment };
			return entry.result;
		});
		payments.set(requestId, entry);
		return structuredResult(await entry.task);
	}

	function structuredResult(result) {
		return {
			...result,
			...(result.reference && { reference: { ...result.reference } }),
		};
	}

	// Imperative listener adapters register the same handler a plugin exports.
	ready = Promise.resolve().then(() =>
		!closed && listen ? listen({ port: returnPort }, accept) : undefined,
	);
	void ready.catch(() => {});

	return {
		connect: accept,
		clearUnknown() {
			if (active || aborting) return false;
			unresolved = undefined;
			uncertainReversal = false;
			return true;
		},
		login: () => service("Login"),
		logoff: () => service("Logoff"),
		pay: (input) => transact(input, false),
		recover: (input) => transact(input, true),
		async reverse(input) {
			const { requestId, reference } = input ?? {};
			if (closed) return outcome("closed");
			if (active || aborting) return outcome("busy");
			if (unresolved || uncertainReversal) return outcome("unresolved");
			const entry = payments.get(requestId);
			if (requestId !== undefined && reference !== undefined)
				return outcome("invalid");
			const original = safeReference(
				requestId === undefined ? reference : entry?.result?.reference,
			);
			if (!original) return outcome("invalid");
			const key = JSON.stringify(original);
			if (reversals.has(key)) return outcome("ok");
			return exclusive(async () => {
				const result = await exchange(
					"PaymentReversal",
					serviceId(),
					{ reference: original },
					limits.service,
				);
				if (result.status === "ok") reversals.add(key);
				if (result.status === "unknown" || result.status === "timeout")
					uncertainReversal = true;
				return result;
			});
		},
		async abort() {
			if (closed) return outcome("closed");
			if (!pending?.waiting) return outcome("idle");
			if (aborting) return outcome("busy");
			aborting = exchange(
				"AbortRequest",
				serviceId(),
				{ requestId: pending.requestId },
				limits.service,
			);
			try {
				return await aborting;
			} finally {
				aborting = undefined;
			}
		},
		totals: () => service("Reconciliation"),
		async status() {
			return outcome(
				closed
					? "closed"
					: active || aborting
						? "busy"
						: unresolved || uncertainReversal
							? "unresolved"
							: "idle",
			);
		},
		close() {
			if (!closeTask) {
				closed = true;
				lifetime.abort();
				for (const controller of incoming) controller.abort();
				closeTask = deadline(async () => {
					const listener = await ready;
					await listener?.close();
				}, limits.service).catch(() => {});
			}
			return closeTask;
		},
	};
}
