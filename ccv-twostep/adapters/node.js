// SPDX-License-Identifier: ISC

import { Readable } from "node:stream";

function complete(run) {
	return new Promise((resolve, reject) => {
		run((error) => (error ? reject(error) : resolve()));
	});
}

export function wrapPort(port) {
	const readable = Readable.toWeb(port);
	port.once("close", () => port.destroy());
	const writable = new WritableStream({
		async write(bytes) {
			await complete((done) => port.write(bytes, done));
			await complete((done) => port.drain(done));
		},
	});
	return {
		readable,
		writable,
		async close() {
			try {
				if (port.isOpen) await complete((done) => port.close(done));
			} finally {
				port.destroy();
			}
		},
	};
}

export function createSerialConnector(path) {
	if (typeof path !== "string" || !path)
		throw new TypeError("invalid-port-path");
	return async ({ signal } = {}) => {
		const { SerialPort } = await import("serialport");
		signal?.throwIfAborted();
		const port = new SerialPort({
			path,
			autoOpen: false,
			baudRate: 9600,
			dataBits: 7,
			parity: "even",
			stopBits: 1,
			rtscts: false,
			xon: false,
			xoff: false,
		});
		const transport = wrapPort(port);
		try {
			await complete((done) => port.open(done));
			return transport;
		} catch (error) {
			await transport.close();
			throw error;
		}
	};
}
