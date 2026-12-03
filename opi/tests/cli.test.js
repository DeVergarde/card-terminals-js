// SPDX-License-Identifier: ISC

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import { main } from "../cli-main.js";
import { createClient } from "../index.js";

vi.mock("node:fs/promises", () => ({ open: vi.fn() }));
vi.mock("../index.js", () => ({ createClient: vi.fn() }));

const base = [
	"--yes-i-am-supervising",
	"--log",
	"test.log",
	"--amount-minor",
	"37",
	"--currency",
	"EUR",
];
afterEach(() => vi.restoreAllMocks());

test.each([
	["--unexpected"],
	[...base, "--serial", ""],
	[...base, "--serial", "mock-port", "--dry-run"],
	[...base, "--serial", "mock-port", "--port", "4100"],
	[...base.slice(1), "--serial", "mock-port"],
	["--dry-run"],
	["--yes-i-am-supervising"],
	[...base, "--amount-minor", "01a"],
	[...base, "--amount-minor", "101"],
	[...base, "--amount-minor", "0"],
	[...base, "--currency", "GBP"],
	[...base, "--port", "0"],
	[...base, "--return-port", "65536"],
	[...base, "--host", "hostname"],
	[...base, "--host", "127.0.0.1"],
])("refuses invalid CLI inputs %#", async (...args) => {
	vi.spyOn(console, "error").mockImplementation(() => {});
	expect(await main(args)).toBe(2);
});

test.each([
	["login", 1],
	["payment", 1],
	["reversal", 1],
	["logoff", 1],
	["dry-run", 0],
	["success", 0],
	["serial", 0],
])("runs the CLI up to %s", async (stage, code) => {
	const file = { appendFile: vi.fn(), close: vi.fn() };
	const close = vi.fn();
	vi.spyOn(console, "log").mockImplementation(() => {});
	vi.mocked(open).mockResolvedValue(file);
	vi.mocked(createClient).mockImplementation(({ onLog, terminal, listen }) => {
		if (stage === "serial") {
			expect(terminal.mode).toBe("serial");
			expect(listen).toBeUndefined();
		}
		onLog({ type: "Login", status: "ok" });
		return {
			login: async () => ({ status: stage === "login" ? "failed" : "ok" }),
			pay: async () => ({
				status: stage === "payment" ? "unknown" : "approved",
			}),
			reverse: async () => ({ status: stage === "reversal" ? "failed" : "ok" }),
			logoff: async () => ({ status: stage === "logoff" ? "failed" : "ok" }),
			close,
		};
	});
	const mode =
		stage === "dry-run"
			? ["--dry-run"]
			: stage === "serial"
				? ["--serial", "mock-port"]
				: ["--host", "127.0.0.1", "--bind", "127.0.0.1", "--reverse"];
	expect(await main([...base, ...mode])).toBe(code);
	expect(file.close).toHaveBeenCalledOnce();
	expect(close).toHaveBeenCalledOnce();
});

test("runs the executable with a loopback fake terminal", () => {
	const dir = mkdtempSync(join(tmpdir(), "opi-cli-"));
	try {
		const cli = fileURLToPath(new URL("../cli.js", import.meta.url));
		const result = spawnSync(
			process.execPath,
			[cli, ...base, "--log", join(dir, "run.log"), "--dry-run"],
			{
				encoding: "utf8",
				timeout: 5000,
			},
		);
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toContain("approved");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
