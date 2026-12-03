// SPDX-License-Identifier: ISC

import { EventEmitter } from "node:events";
import { expect, test, vi } from "vitest";

const { sockets, file, connector, mode, toWeb } = vi.hoisted(() => ({
	sockets: [], file: { appendFile: vi.fn(), sync: vi.fn(), close: vi.fn() },
	connector: vi.fn(), mode: { socket: "success" },
	toWeb: vi.fn(() => ({ readable: new ReadableStream(), writable: new WritableStream() })),
}));

vi.mock("node:net", () => ({
	Socket: class extends EventEmitter {
		constructor() { super(); sockets.push(this); }
		destroy = vi.fn();
		connect = vi.fn(() => {
			if (mode.socket === "success") queueMicrotask(() => this.emit("connect"));
			if (mode.socket === "refuse") queueMicrotask(() => this.emit("error", new Error("refused")));
			if (mode.socket === "invalid") throw new Error("invalid port");
		});
	},
}));
vi.mock("node:stream", () => ({ Duplex: { toWeb } }));
vi.mock("node:fs/promises", () => ({ open: vi.fn(async () => file) }));
import { open } from "node:fs/promises";
import { createTcpConnector } from "../adapters/node.js";
import { syntheticTerminal } from "../synthetic-terminal.js";

test("TCP adapter validates the host, defaults its port, and passes the local bind options", async () => {
	expect(() => createTcpConnector()).toThrow("invalid-host");
	expect(() => createTcpConnector({ host: "" })).toThrow("invalid-host");
	const connect = createTcpConnector({ host: "synthetic", localAddress: "127.0.0.1", localPort: 1024 });
	const connection = await connect();
	const socket = sockets.at(-1);
	expect(socket.connect).toHaveBeenCalledWith({ host: "synthetic", port: 10001, localAddress: "127.0.0.1", localPort: 1024 });
	expect(connection.readable).toBeInstanceOf(ReadableStream);
	expect(connection.writable).toBeInstanceOf(WritableStream);
	connection.close();
	expect(socket.destroy).toHaveBeenCalledOnce();
});

test("TCP adapter cancels before opening and during acquisition and destroys failed sockets", async () => {
	const connect = createTcpConnector({ host: "synthetic", port: 20000 });
	const controller = new AbortController();
	controller.abort();
	const before = sockets.length;
	await expect(connect({ signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
	expect(sockets).toHaveLength(before);
	mode.socket = "pending";
	const pending = new AbortController();
	const connecting = connect({ signal: pending.signal });
	pending.abort();
	await expect(connecting).rejects.toMatchObject({ name: "AbortError" });
	expect(sockets.at(-1).destroy).toHaveBeenCalledOnce();
	mode.socket = "refuse";
	await expect(connect({})).rejects.toThrow("refused");
	expect(sockets.at(-1).destroy).toHaveBeenCalledOnce();
	mode.socket = "invalid";
	await expect(connect()).rejects.toThrow("invalid port");
	expect(sockets.at(-1).destroy).toHaveBeenCalledOnce();
	mode.socket = "success";
});

vi.mock("../adapters/node.js", async (importOriginal) => {
	const original = await importOriginal();
	return {
		...original,
		createTcpConnector(options = {}) {
			return options.host === "cli-test" ? connector : original.createTcpConnector(options);
		},
	};
});

const args = ["--yes-i-am-supervising", "--log", "test.jsonl", "--amount", "1.00"];
const live = [...args, "--host", "cli-test", "--receipt-id", "42", "--sequence-id", "3"];
const env = { JSONPOS_API_KEY: "secret-api-key" };
const quiet = () => ({ log: vi.fn(), error: vi.fn() });

test("CLI checks supervision, mode, amount cap, identifiers and live credentials", async () => {
	const { main } = await import("../cli.js");
	const output = quiet();
	for (const [argv, variables] of [
		[["--bad"], {}],
		[args.slice(1).concat("--dry-run"), {}],
		[["--yes-i-am-supervising", "--amount", "1", "--dry-run"], {}],
		[args.slice(0, -1).concat("1.01", "--dry-run"), {}],
		[args, {}],
		[live.concat("--dry-run"), env],
		[live, {}],
		[live.slice(0, -1).concat(""), env],
		[live.slice(0, -3).concat("", "--sequence-id", "3"), env],
		[live.slice(0, -3).concat("oops", "--sequence-id", "3"), env],
		[live.slice(0, -3).concat("-1", "--sequence-id", "3"), env],
		[live.slice(0, -1).concat("oops"), env],
		[live.slice(0, -1).concat("-1"), env],
	]) expect(await main(argv, variables, output)).toBe(2);
	expect(open).not.toHaveBeenCalled();
	expect(output.log).not.toHaveBeenCalled();
});

test("CLI durably records the reference and writes masked statuses", async () => {
	const { main } = await import("../cli.js");
	const output = quiet();
	expect(await main([...args, "--dry-run"], env, output)).toBe(0);
	expect(open).toHaveBeenCalledWith("test.jsonl", "a", 0o600);
	expect(file.sync).toHaveBeenCalledOnce();
	expect(file.close).toHaveBeenCalledOnce();
	const terminal = syntheticTerminal({ scenario: "removed" });
	connector.mockImplementation(terminal.connect);
	expect(await main(live, env, output)).toBe(1);
	expect(terminal.requests[0].params.api_key).toBe(env.JSONPOS_API_KEY);
	expect(file.sync.mock.invocationCallOrder[1]).toBeLessThan(connector.mock.invocationCallOrder[0]);
	expect(file.appendFile.mock.calls.map(([line]) => JSON.parse(line).status)).toEqual([
		"starting", "success", "starting", "failed",
	]);
	expect(JSON.stringify(file.appendFile.mock.calls)).not.toMatch(/secret-api-key|CARD_REMOVED|authorisation/);
	expect(output.log.mock.calls).toEqual([["success"], ["failed"]]);

	open.mockRejectedValueOnce(new Error(env.JSONPOS_API_KEY));
	expect(await main(live, env, output)).toBe(1);
	expect(output.error.mock.calls).toEqual([["JSONPOS payment could not be completed"]]);
});

test("CLI main module sets the process exit code and skips an absent script path", async () => {
	const original = process.argv;
	const originalExitCode = process.exitCode;
	const output = vi.spyOn(console, "error").mockImplementation(() => {});
	try {
		process.argv = ["node"];
		vi.resetModules();
		await import("../cli.js");
		expect(output).not.toHaveBeenCalled();
		process.argv = ["node", new URL("../cli.js", import.meta.url).pathname];
		vi.resetModules();
		await import("../cli.js");
		expect(process.exitCode).toBe(2);
		expect(output).toHaveBeenCalledOnce();
	} finally {
		process.argv = original;
		process.exitCode = originalExitCode;
		output.mockRestore();
	}
});
