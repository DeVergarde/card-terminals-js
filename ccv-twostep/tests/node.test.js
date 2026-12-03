// SPDX-License-Identifier: ISC

import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { expect, test, vi } from "vitest";
import { wrapPort } from "../adapters/node.js";
import { ACK, ENQ } from "../frame.js";

test("maps a Node byte stream and waits for serial drain before closing", async () => {
	const port = new Duplex({
		read() {},
		write(bytes, _encoding, done) {
			expect([...bytes]).toEqual([ACK]);
			done();
		},
	});
	port.isOpen = true;
	port.drain = vi.fn((done) => done());
	port.close = vi.fn((done) => {
		port.isOpen = false;
		port.emit("close");
		done();
	});
	const transport = wrapPort(port);
	const reader = transport.readable.getReader();
	const writer = transport.writable.getWriter();
	port.push(Buffer.of(ENQ));
	expect(await reader.read()).toEqual({
		value: Uint8Array.of(ENQ),
		done: false,
	});
	await writer.write(Uint8Array.of(ACK));
	expect(port.drain).toHaveBeenCalledOnce();
	await transport.close();
	expect(port.close).toHaveBeenCalledOnce();
	await expect(reader.read()).rejects.toMatchObject({ name: "AbortError" });
	reader.releaseLock();
	writer.releaseLock();
});

const cli = fileURLToPath(new URL("../cli.js", import.meta.url));

test.each([
	["1.00", true, 0],
	["1.01", true, 2],
	["0.01", false, 2],
])(
	"dry-run at EUR %s with supervision=%s exits %i",
	async (amount, supervised, code) => {
		const dir = await mkdtemp(join(tmpdir(), "ccv-cli-"));
		const log = join(dir, "test.jsonl");
		try {
			const run = spawnSync(
				process.execPath,
				[
					cli,
					"--dry-run",
					"--amount",
					amount,
					"--log",
					log,
					...(supervised ? ["--yes-i-am-supervising"] : []),
				],
				{ encoding: "utf8", timeout: 5000 },
			);
			expect(run.status).toBe(code);
			if (code === 0) {
				expect(run.stdout.trim()).toBe("success");
				const entries = (await readFile(log, "utf8"))
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line));
				expect(entries).toEqual([
					{ type: "payment", mode: "dry-run", status: "starting" },
					{ type: "payment", mode: "dry-run", status: "success" },
				]);
			} else {
				await expect(readFile(log)).rejects.toMatchObject({ code: "ENOENT" });
			}
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	},
);
