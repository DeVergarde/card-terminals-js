// SPDX-License-Identifier: ISC

import { Duplex } from "node:stream";
import { expect, test, vi } from "vitest";
import { deferred } from "../../tests/transport.js";
import { createSerialConnector } from "../adapters/node.js";

const { mockPort } = vi.hoisted(() => ({ mockPort: vi.fn() }));
vi.mock("serialport", () => ({ SerialPort: mockPort }));

function portFor() {
	const port = new Duplex({
		read() {},
		write(bytes, _encoding, done) {
			expect([...bytes]).toEqual([1, 2]);
			done();
		},
	});
	port.isOpen = false;
	port.open = vi.fn((done) => {
		port.isOpen = true;
		done();
	});
	port.set = vi.fn((_, done) => done());
	port.drain = vi.fn((done) => done());
	port.close = vi.fn((done) => {
		port.isOpen = false;
		port.emit("close");
		done();
	});
	mockPort.mockImplementationOnce(
		class {
			constructor() {
				return port;
			}
		},
	);
	return port;
}

test("uses a lazy mocked port with 115200 8N1 and waits for drain and close", async () => {
	const port = portFor();
	const connect = createSerialConnector("mock-port");
	const connection = connect();
	await connection.opened;
	expect(mockPort).toHaveBeenLastCalledWith({
		path: "mock-port",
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
	expect(port.set).toHaveBeenCalledWith(
		{ dtr: false, rts: false },
		expect.any(Function),
	);
	const writer = connection.writable.getWriter();
	const reader = connection.readable.getReader();
	port.push(Buffer.of(3));
	expect((await reader.read()).value).toEqual(Uint8Array.of(3));
	await writer.write(Uint8Array.of(1, 2));
	expect(port.drain).toHaveBeenCalledOnce();
	reader.releaseLock();
	writer.releaseLock();

	const closing = deferred();
	port.close.mockImplementationOnce((done) =>
		closing.promise.then(() => {
			port.isOpen = false;
			port.emit("close");
			done();
		}),
	);
	const firstClose = connection.close();
	expect(connection.close()).toBe(firstClose);
	const next = portFor();
	const fresh = connect();
	expect(next.open).not.toHaveBeenCalled();
	closing.resolve();
	await firstClose;
	await fresh.opened;
	await fresh.close();
	expect(port.destroyed).toBe(true);
});

test("rejects invalid paths and cancellation before lazy construction", async () => {
	expect(() => createSerialConnector("")).toThrow("invalid-port-path");
	expect(() => createSerialConnector(null)).toThrow("invalid-port-path");
	const connection = createSerialConnector("mock-port")();
	await connection.close();
	await expect(connection.opened).rejects.toThrow("closed");
});

test("skips control line changes when closed during open and destroys failed ports", async () => {
	const started = deferred();
	const port = portFor();
	port.open.mockImplementationOnce((done) => started.resolve(done));
	const connection = createSerialConnector("mock-port")();
	const finish = await started.promise;
	const closed = connection.close();
	port.isOpen = true;
	finish();
	await closed;
	expect(port.set).not.toHaveBeenCalled();

	const broken = portFor();
	broken.open.mockImplementationOnce((done) => done(Error("open failed")));
	const refused = createSerialConnector("mock-port")();
	await expect(refused.opened).rejects.toThrow("open failed");
	await refused.close();
	expect(broken.destroyed).toBe(true);
});

test("destroys the port after close failure and allows a fresh open", async () => {
	const port = portFor();
	port.close.mockImplementationOnce((done) => done(Error("close failed")));
	const connect = createSerialConnector("mock-port");
	const connection = connect();
	await connection.opened;
	await expect(connection.close()).rejects.toThrow("close failed");
	expect(port.destroyed).toBe(true);
	const next = portFor();
	const fresh = connect();
	await fresh.opened;
	expect(next.open).toHaveBeenCalledOnce();
	await fresh.close();
});

test("rejects a second open on the same path and closes during a stalled control-line call", async () => {
	const started = deferred();
	const port = portFor();
	port.set.mockImplementationOnce(() => started.resolve());
	const connect = createSerialConnector("mock-port");
	const connection = connect();
	await started.promise;
	expect(connect).toThrow("serial-port-in-use");
	await connection.close();
	await expect(connection.opened).rejects.toThrow("closed");
	expect(port.destroyed).toBe(true);
	const next = portFor();
	const fresh = connect();
	await connection.close();
	expect(connect).toThrow("serial-port-in-use");
	await fresh.opened;
	await fresh.close();
	expect(next.destroyed).toBe(true);
});
