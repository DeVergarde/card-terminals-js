// SPDX-License-Identifier: ISC

export const maxPayloadBytes = 1024 * 1024;
const encoder = new TextEncoder();
// Read byte arrays through their intrinsic properties, including cross-realm chunks.
const typedArray = Object.getPrototypeOf(Uint8Array.prototype);
const arrayTag = Object.getOwnPropertyDescriptor(typedArray, Symbol.toStringTag).get;
const arrayLength = Object.getOwnPropertyDescriptor(typedArray, "length").get;
const hex = new Int8Array(256).fill(-1);
for (const [digit, char] of [..."0123456789abcdef"].entries()) {
	hex[char.charCodeAt(0)] = digit;
	hex[char.toUpperCase().charCodeAt(0)] = digit;
}
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export class FramingError extends Error {
	constructor(reason) {
		super(reason);
		this.name = "FramingError";
	}
}

function isObject(object) {
	return object !== null && typeof object === "object" && !Array.isArray(object);
}

export function encodeFrame(message) {
	const json = JSON.stringify(message);
	if (json?.[0] !== "{") throw new FramingError("invalid-json-object");
	const payload = encoder.encode(json);
	if (payload.length > maxPayloadBytes) throw new FramingError("invalid-length");
	const frame = new Uint8Array(payload.length + 10);
	frame.set(encoder.encode(payload.length.toString(16).padStart(8, "0") + ":"));
	frame.set(payload, 9);
	frame[frame.length - 1] = 10;
	return frame;
}

export function createParser({ timers = globalThis, onError = () => {} } = {}) {
	let digits = 0;
	let length = 0;
	let payload;
	let offset = 0;
	let timer;
	let error;
	let ended = false;

	function reset() {
		if (digits) timers.clearTimeout(timer);
		digits = length = offset = 0;
		payload = undefined;
	}

	function fail(reason) {
		reset();
		error = new FramingError(reason);
		onError(error);
	}

	return {
		get error() {
			return error;
		},
		*push(chunk) {
			if (error || ended) return;
			if (arrayTag.call(chunk) !== "Uint8Array") return fail("invalid-chunk");
			const size = arrayLength.call(chunk);
			for (let index = 0; index < size; index++) {
				if (error || ended) return;
				const byte = chunk[index];
				if (digits < 8) {
					const digit = hex[byte];
					if (!(digit >= 0)) return fail("invalid-length");
					if (digits++ === 0)
						timer = timers.setTimeout(() => fail("incomplete-frame"), 10_000);
					length = length * 16 + digit;
					if (length > maxPayloadBytes) return fail("invalid-length");
				} else if (!payload) {
					if (!length) return fail("invalid-length");
					if (byte !== 58) return fail("missing-colon");
					payload = new Uint8Array(length);
				} else if (offset < length) {
					payload[offset++] = byte;
				} else {
					if (byte !== 10) return fail("missing-lf");
					let message;
					try {
						message = JSON.parse(decoder.decode(payload));
					} catch {
						return fail("invalid-json");
					}
					if (!isObject(message)) return fail("invalid-json-object");
					reset();
					yield message;
				}
			}
		},
		end() {
			if (digits) fail("incomplete-frame");
			ended = true;
		},
		close() {
			reset();
			ended = true;
		},
	};
}
