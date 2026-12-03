// SPDX-License-Identifier: ISC

import { once } from "node:events";
import { createConnection, createServer } from "node:net";
import { Duplex } from "node:stream";
import { expect, test } from "vitest";
import { connect, createListener, wrapSocket } from "../adapters/node.js";

const bind = "127.0.0.1";

test("rejects unsupported transport and invalid bind or allow list", () => {
	expect(() => connect({}, { secureTransport: "on" })).toThrow("unsupported");
	for (const config of [
		{ bind: "localhost" },
		{ bind: "0.0.0.0" },
		{ bind: "::" },
		{ bind },
		{ bind, allowAddresses: [] },
		{ bind, allowAddresses: ["hostname"] },
	])
		expect(() => createListener(config)).toThrow("listener requires");
});

test("reports a refused TCP connection without unhandled rejections", async () => {
	const server = createServer();
	server.listen(0, bind);
	await once(server, "listening");
	const { port } = server.address();
	await new Promise((resolve) => server.close(resolve));
	const socket = connect({ hostname: bind, port });
	await expect(socket.opened).rejects.toThrow();
	await socket.closed;
});

test("reports collision and catches handler and repeated close failures", async () => {
	const listen = createListener({ bind, allowAddresses: [bind] });
	const listener = await listen({ port: 0 }, () => {
		throw Error("handler");
	});
	try {
		await expect(
			listen({ port: listener.port }, () => {}),
		).rejects.toMatchObject({ code: "EADDRINUSE" });
		const socket = createConnection({ port: listener.port, host: bind });
		await once(socket, "close");
	} finally {
		await listener.close();
	}
	await expect(listener.close()).rejects.toMatchObject({
		code: "ERR_SERVER_NOT_RUNNING",
	});
});

test("settles opened when a connecting socket is destroyed before connect", async () => {
	const raw = new Duplex({ read() {} });
	raw.connecting = true;
	const socket = wrapSocket(raw);
	await socket.close();
	await expect(socket.opened).rejects.toThrow();
});
