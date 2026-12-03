// SPDX-License-Identifier: ISC

import { serialFrame, serialReader } from "./serial-frame.js";
import { parseXml } from "./xml.js";

export const maxFrameBytes = 64 * 1024;

export function frame(xml) {
	const body = new TextEncoder().encode(xml);
	if (!body.length || body.length > maxFrameBytes)
		throw new Error("frame-size");
	const bytes = new Uint8Array(4 + body.length);
	new DataView(bytes.buffer).setUint32(0, body.length);
	bytes.set(body, 4);
	return bytes;
}

export function createParser() {
	const header = new Uint8Array(4);
	const view = new DataView(header.buffer);
	let target = header;
	let count = 0;
	let error;
	return {
		get bufferedBytes() {
			return target.length;
		},
		get error() {
			return error;
		},
		*push(chunk) {
			let offset = 0;
			while (!error && offset < chunk.length) {
				const size = Math.min(chunk.length - offset, target.length - count);
				target.set(chunk.subarray(offset, offset + size), count);
				count += size;
				offset += size;
				if (count < target.length) continue;
				count = 0;
				if (target === header) {
					const length = view.getUint32(0);
					if (!length || length > maxFrameBytes) {
						error = new Error("frame-size");
					} else {
						target = new Uint8Array(length);
					}
				} else {
					const body = target;
					target = header;
					let node;
					try {
						node = parseXml(body);
					} catch (cause) {
						error = new Error("invalid-xml", { cause });
						continue;
					}
					yield node;
				}
			}
		},
		finish() {
			if (!error && (target !== header || count))
				error = new Error("disconnected");
		},
	};
}

export function channel(socket, serial) {
	const reader = socket.readable.getReader();
	let writer;
	let extended;
	try {
		if (serial) extended = serialReader(reader, serial);
		writer = socket.writable.getWriter();
	} catch (error) {
		void reader.cancel().catch(() => {});
		reader.releaseLock();
		throw error;
	}
	const parser = createParser();
	const serialFrames = extended?.frames();
	let frames;
	let released = false;
	return {
		async read() {
			if (serialFrames) return (await serialFrames.next()).value?.node;
			while (!released) {
				if (frames) {
					const { value, done } = frames.next();
					if (!done) return value;
					frames = undefined;
					if (parser.error) throw parser.error;
				}
				const { done, value } = await reader.read();
				if (done) {
					parser.finish();
					if (parser.error) throw parser.error;
					break;
				}
				frames = parser.push(value);
			}
		},
		write: (xml, number = 1) =>
			writer.write(
				serial ? serialFrame(number, xml, serial.maxLength) : frame(xml),
			),
		release() {
			released = true;
			extended?.release();
			void serialFrames?.return();
			frames = undefined;
			void reader.cancel().catch(() => {});
			void writer.abort().catch(() => {});
			reader.releaseLock();
			writer.releaseLock();
		},
	};
}

export function deadline(work, ms, signal) {
	if (signal?.aborted) return Promise.reject(new Error("closed"));
	let timer;
	let close;
	const timeout = new Promise((_, reject) => {
		timer = setTimeout(() => reject(new Error("timeout")), ms);
		close = () => reject(new Error("closed"));
		signal?.addEventListener("abort", close, { once: true });
	});
	const task = Promise.resolve().then(() => {
		if (signal?.aborted) throw new Error("closed");
		return work();
	});
	return Promise.race([task, timeout]).finally(() => {
		clearTimeout(timer);
		signal?.removeEventListener("abort", close);
	});
}
