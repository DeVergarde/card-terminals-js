// SPDX-License-Identifier: ISC

import { parseXml } from "./xml.js";

export const maxSerialFrameBytes = 1024 * 1024;
const marker = [0xff, 0xfa, 0x00];
const channels = new Set([1, 2, 3, 6]);
const headerBytes = 8;
const overhead = headerBytes + 2;
const encoder = new TextEncoder();
const noop = () => {};
const systemTimer = {
	set: (callback, ms) => setTimeout(callback, ms),
	clear: (handle) => clearTimeout(handle),
};

export function crc16(bytes) {
	let crc = 0xffff;
	for (const byte of bytes) {
		crc ^= byte << 8;
		for (let bit = 0; bit < 8; bit++)
			crc = ((crc << 1) ^ (crc & 0x8000 ? 0x1021 : 0)) & 0xffff;
	}
	return crc;
}

export function serialFrame(channel, xml, maxLength = maxSerialFrameBytes) {
	if (!channels.has(channel)) throw new Error("frame-channel");
	const body = encoder.encode(xml);
	if (!body.length || body.length > maxLength) throw new Error("frame-size");
	const bytes = new Uint8Array(overhead + body.length);
	bytes.set(marker);
	bytes[3] = channel;
	const view = new DataView(bytes.buffer);
	view.setUint32(4, body.length);
	bytes.set(body, headerBytes);
	view.setUint16(bytes.length - 2, crc16(bytes.subarray(0, -2)));
	return bytes;
}

export function createSerialParser({
	maxLength = maxSerialFrameBytes,
	frameMs = 5_000,
	timer = systemTimer,
	onDeadline = noop,
} = {}) {
	if (
		!Number.isInteger(maxLength) ||
		maxLength < 1 ||
		maxLength > maxSerialFrameBytes
	)
		throw new TypeError("invalid-frame-limit");
	if (!Number.isInteger(frameMs) || frameMs < 1 || frameMs > 600_000)
		throw new TypeError("invalid-frame-deadline");

	let bytes = new Uint8Array(headerBytes);
	let view = new DataView(bytes.buffer);
	let start = 0;
	let end = 0;
	let candidate;
	let expired = false;

	function clear() {
		if (candidate) {
			timer.clear(candidate.handle);
			candidate = undefined;
		}
		expired = false;
	}

	function drop(count) {
		clear();
		start += count;
		if (start === end) start = end = 0;
	}

	function append(byte) {
		if (end === bytes.length) {
			if (start) {
				bytes.copyWithin(0, start, end);
				end -= start;
				start = 0;
			} else {
				const larger = new Uint8Array(
					Math.min(bytes.length * 2, maxLength + overhead),
				);
				larger.set(bytes);
				bytes = larger;
				view = new DataView(bytes.buffer);
			}
		}
		bytes[end++] = byte;
	}

	function scan(eof) {
		while (start < end) {
			const count = end - start;
			if (
				bytes[start] !== marker[0] ||
				(count >= 2 && bytes[start + 1] !== marker[1]) ||
				(count >= 3 && bytes[start + 2] !== marker[2]) ||
				(count >= 4 && !channels.has(bytes[start + 3]))
			) {
				drop(1);
				continue;
			}
			if (count < 4) {
				if (eof) drop(count);
				return;
			}
			if (expired) {
				drop(1);
				continue;
			}
			if (!candidate && !eof) {
				const token = {};
				candidate = token;
				token.handle = timer.set(() => {
					if (candidate !== token) return;
					expired = true;
					onDeadline();
				}, frameMs);
			}
			if (count >= headerBytes) {
				const length = view.getUint32(start + 4);
				if (!length || length > maxLength) {
					drop(1);
					continue;
				}
				const size = length + overhead;
				if (count >= size) {
					const crcAt = start + size - 2;
					if (crc16(bytes.subarray(start, crcAt)) === view.getUint16(crcAt)) {
						let node;
						try {
							node = parseXml(bytes.subarray(start + headerBytes, crcAt));
						} catch {
							drop(1);
							continue;
						}
						const channel = bytes[start + 3];
						drop(size);
						return { channel, node };
					}
					drop(1);
					continue;
				}
			}
			if (!eof) return;
			drop(1);
		}
	}

	function* drain(eof) {
		for (let frame = scan(eof); frame; frame = scan(eof)) yield frame;
	}

	return {
		get bufferedBytes() {
			return end - start;
		},
		*push(chunk) {
			yield* drain(false);
			if (!(chunk instanceof Uint8Array)) return;
			for (const byte of chunk) {
				append(byte);
				for (let frame = scan(false); frame; frame = scan(false)) yield frame;
			}
		},
		finish: () => drain(true),
		release() {
			clear();
			start = end = 0;
		},
	};
}

export function serialReader(reader, options) {
	let wake = noop;
	const parser = createSerialParser({
		...options,
		onDeadline: () => wake(),
	});
	let pending;
	let released = false;
	return {
		async *frames() {
			while (!released) {
				yield* parser.push();
				pending ??= reader.read();
				const chunk = await Promise.race([
					pending,
					new Promise((resolve) => {
						wake = resolve;
					}),
				]);
				wake = noop;
				if (released) return;
				if (!chunk) continue;
				pending = undefined;
				if (chunk.done) {
					yield* parser.finish();
					return;
				}
				yield* parser.push(chunk.value);
			}
		},
		release() {
			released = true;
			parser.release();
		},
	};
}
