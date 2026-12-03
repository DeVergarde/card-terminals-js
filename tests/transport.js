// SPDX-License-Identifier: ISC

import { expect, vi } from "vitest";

export const deferred = () => Promise.withResolvers();

export function transport({
	opened = Promise.resolve(),
	write = () => {},
} = {}) {
	let reader;
	let writer;
	let ended = false;
	const cancelled = vi.fn();
	const readable = new ReadableStream({
		start(controller) {
			reader = controller;
		},
		cancel() {
			ended = true;
			cancelled();
		},
	});
	const writable = new WritableStream({
		start(controller) {
			writer = controller;
		},
		write,
	});
	const peer = {
		opened,
		readable,
		writable,
		cancelled,
		push: (bytes) => reader.enqueue(bytes),
		end(error) {
			if (ended) return;
			ended = true;
			if (error) reader.error(error);
			else reader.close();
		},
		failWrite: (error) => writer.error(error),
		close: vi.fn(() => peer.end()),
	};
	return peer;
}

export function assertReleased(peer) {
	expect(peer.close).toHaveBeenCalledOnce();
	expect(peer.readable.locked).toBe(false);
	expect(peer.writable.locked).toBe(false);
}
