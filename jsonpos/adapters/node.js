// SPDX-License-Identifier: ISC

import { once } from "node:events";
import { Socket } from "node:net";
import { Duplex } from "node:stream";

export function createTcpConnector({ host, port = 10001, localAddress, localPort } = {}) {
	if (typeof host !== "string" || !host)
		throw new TypeError("invalid-host");
	return async ({ signal } = {}) => {
		signal?.throwIfAborted();
		const socket = new Socket();
		// Abort can remove the connection waiter just before a socket error.
		socket.on("error", () => {});
		try {
			socket.connect({ host, port, localAddress, localPort });
			await once(socket, "connect", { signal });
			signal?.throwIfAborted();
			return {
				...Duplex.toWeb(socket),
				close() { socket.destroy(); },
			};
		} catch (error) {
			socket.destroy();
			throw error;
		}
	};
}
