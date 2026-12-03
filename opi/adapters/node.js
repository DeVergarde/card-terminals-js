// SPDX-License-Identifier: ISC

import { createConnection, createServer, isIP } from "node:net";
import { Duplex, Readable } from "node:stream";

export function wrapSocket(socket) {
	const { readable, writable } = Duplex.toWeb(socket);
	const closed = new Promise((resolve) => socket.once("close", resolve));
	const opened = new Promise((resolve, reject) => {
		const ready = () =>
			resolve({
				remoteAddress: socket.remoteAddress,
				localAddress: socket.localAddress,
			});
		if (socket.connecting) {
			socket.once("connect", ready);
			socket.once("error", reject);
			void closed.then(() => reject(new Error("disconnected")));
		} else {
			ready();
		}
	});
	void opened.catch(() => {});
	return {
		readable,
		writable,
		opened,
		closed,
		remoteAddress: socket.remoteAddress,
		remotePort: socket.remotePort,
		close() {
			socket.destroy();
			return closed;
		},
	};
}

export function connect(
	{ hostname, port },
	{ secureTransport = "off", allowHalfOpen = false } = {},
) {
	if (secureTransport !== "off") throw new TypeError("unsupported transport");
	return wrapSocket(createConnection({ host: hostname, port, allowHalfOpen }));
}

export function createListener({ bind, allowAddresses }) {
	if (
		!isIP(bind) ||
		bind === "0.0.0.0" ||
		/^[:0]+$/.test(bind) ||
		!Array.isArray(allowAddresses) ||
		!allowAddresses.length ||
		allowAddresses.some((address) => !isIP(address))
	) {
		throw new TypeError(
			"listener requires a concrete address and an IP allow-list",
		);
	}
	const normalize = (address) =>
		address?.toLowerCase().replace(/^::ffff:(?=\d+\.)/, "");
	const allowed = new Set(allowAddresses.map(normalize));
	return async ({ port }, handler) => {
		const peers = new Set();
		const server = createServer((socket) => {
			if (!allowed.has(normalize(socket.remoteAddress))) {
				socket.destroy();
				return;
			}
			peers.add(socket);
			socket.once("close", () => peers.delete(socket));
			const wrapped = wrapSocket(socket);
			void Promise.resolve()
				.then(() => handler(wrapped))
				.catch(() => {})
				.finally(() => wrapped.close());
		});
		server.maxConnections = 8;
		await new Promise((resolve, reject) => {
			server.once("error", reject);
			server.listen({ host: bind, port, ipv6Only: isIP(bind) === 6 }, resolve);
		});
		return {
			port: server.address().port,
			close() {
				for (const peer of peers) peer.destroy();
				return new Promise((resolve, reject) => {
					server.close((error) => (error ? reject(error) : resolve()));
				});
			},
		};
	};
}

function complete(run) {
	return new Promise((resolve, reject) => {
		run((error) => (error ? reject(error) : resolve()));
	});
}

export function createSerialConnector(path) {
	if (typeof path !== "string" || !path)
		throw new TypeError("invalid-port-path");
	let closing;
	let inUse = false;
	return () => {
		if (inUse) throw new Error("serial-port-in-use");
		inUse = true;
		let port;
		let readable;
		let writable;
		let opening;
		let closeTask;
		const previousClose = closing;
		const cancelled = Promise.withResolvers();
		const setup = (async () => {
			await previousClose;
			const { SerialPort } = await import("serialport");
			if (closeTask) return;
			port = new SerialPort({
				path,
				autoOpen: false,
				baudRate: 115200,
				dataBits: 8,
				parity: "none",
				stopBits: 1,
				rtscts: false,
				xon: false,
				xoff: false,
				xany: false,
			});
			readable = Readable.toWeb(port);
			port.once("close", () => port.destroy());
			writable = new WritableStream({
				async write(bytes) {
					await complete((done) => port.write(bytes, done));
					await complete((done) => port.drain(done));
				},
			});
			opening = complete((done) => port.open(done));
			await opening;
			if (!closeTask)
				await complete((done) => port.set({ dtr: false, rts: false }, done));
		})();
		const opened = Promise.race([setup, cancelled.promise]);
		void opened.catch(() => {});
		return {
			opened,
			get readable() {
				return readable;
			},
			get writable() {
				return writable;
			},
			close() {
				if (closeTask) return closeTask;
				cancelled.reject(new Error("closed"));
				closeTask = (async () => {
					await previousClose;
					await opening?.catch(() => {});
					if (!port) return;
					try {
						if (port.isOpen) await complete((done) => port.close(done));
					} finally {
						port.destroy();
					}
				})();
				closing = closeTask.catch(() => {});
				inUse = false;
				return closeTask;
			},
		};
	};
}
