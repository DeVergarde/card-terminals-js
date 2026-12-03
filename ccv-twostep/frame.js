// SPDX-License-Identifier: ISC

export const STX = 0x02;
export const ETX = 0x03;
export const ENQ = 0x05;
export const ACK = 0x06;
export const NAK = 0x15;
export const maxPayloadBytes = 1024;
const maxCents = 9_999_999;
const decoder = new TextDecoder();

export function paymentCents({ amountCents, amount } = {}) {
	if (amount !== undefined) {
		if (
			amountCents !== undefined ||
			typeof amount !== "string" ||
			!/^\d{1,5}(?:\.\d{1,2})?$/.test(amount)
		)
			throw new TypeError("invalid-amount");
		const [euros, cents = ""] = amount.split(".");
		amountCents = Number(euros + cents.padEnd(2, "0"));
	}
	if (
		!Number.isInteger(amountCents) ||
		amountCents < 1 ||
		amountCents > maxCents
	)
		throw new TypeError("invalid-amount");
	return amountCents;
}

export function registerFields({
	registerConfig = "00000000",
	registerNumber = "000000",
} = {}) {
	if (
		typeof registerConfig !== "string" ||
		!/^[\x20-\x7e]{8}$/.test(registerConfig) ||
		typeof registerNumber !== "string" ||
		!/^\d{6}$/.test(registerNumber)
	)
		throw new TypeError("invalid-register-fields");
	return { registerConfig, registerNumber };
}

export function encodePayment(payment, register) {
	const cents = String(paymentCents(payment)).padStart(11, "0");
	const { registerConfig, registerNumber } = registerFields(register);
	return encodeAscii(
		`00C1${registerConfig}0${cents}${" ".repeat(20)}${registerNumber}00`,
	);
}

export function encodeFrame(payload) {
	if (
		typeof payload !== "string" ||
		payload.length > maxPayloadBytes ||
		!/^[\x20-\x7e]*$/.test(payload)
	)
		throw new TypeError("invalid-payload");

	return encodeAscii(payload);
}

function encodeAscii(payload) {
	const frame = new Uint8Array(payload.length + 3);
	frame[0] = STX;
	let lrc = ETX;
	for (let i = 0; i < payload.length; i++) {
		frame[i + 1] = payload.charCodeAt(i);
		lrc ^= frame[i + 1];
	}
	frame[frame.length - 2] = ETX;
	frame[frame.length - 1] = lrc;
	return frame;
}

export function createParser() {
	let state = "idle";
	const payload = new Uint8Array(maxPayloadBytes);
	let length = 0;
	let lrc = ETX;
	let speculative = false;

	function start(shadow = false) {
		state = "payload";
		length = 0;
		lrc = ETX;
		speculative = shadow;
	}

	return {
		get bufferedBytes() {
			return state === "idle" ? 0 : length + (state === "lrc" ? 2 : 1);
		},
		*push(chunk) {
			for (const byte of chunk) {
				if (state === "lrc") {
					const valid = byte === lrc;
					const event = valid
						? {
								type: "frame",
								payload: decoder.decode(payload.subarray(0, length)),
							}
						: { type: "invalid", reason: "bad-lrc" };
					const report = valid || !speculative;
					state = "idle";
					length = 0;
					// A truncated candidate and a valid STX-valued LRC are
					// indistinguishable until more bytes arrive.
					if (byte === STX) start(valid);
					if (report) yield event;
					if (valid || byte === STX) continue;
				}
				if (byte === STX) {
					start();
					continue;
				}
				if (state === "payload") {
					if (byte === ETX) {
						state = "lrc";
						continue;
					}
					if (byte >= 0x20 && byte <= 0x7e && length < maxPayloadBytes) {
						payload[length++] = byte;
						lrc ^= byte;
						continue;
					}
					state = "idle";
					length = 0;
					if (!speculative)
						yield { type: "invalid", reason: "invalid-payload" };
				}
				if (byte === ACK || byte === NAK || byte === ENQ) {
					yield { type: "control", byte };
				}
			}
		},
	};
}

export async function* readFrames(reader) {
	const parser = createParser();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return;
		yield* parser.push(value);
	}
}
