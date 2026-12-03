// SPDX-License-Identifier: ISC

export function random(seed) {
	return (max) => {
		seed ^= seed << 13;
		seed ^= seed >>> 17;
		seed ^= seed << 5;
		return (seed >>> 0) % max;
	};
}

export function join(...parts) {
	const bytes = new Uint8Array(
		parts.reduce((size, part) => size + part.length, 0),
	);
	let offset = 0;
	for (const part of parts) {
		bytes.set(part, offset);
		offset += part.length;
	}
	return bytes;
}

export function* chunks(bytes, size) {
	for (let offset = 0; offset < bytes.length; ) {
		const end = offset + size();
		yield bytes.subarray(offset, end);
		offset = end;
	}
}
