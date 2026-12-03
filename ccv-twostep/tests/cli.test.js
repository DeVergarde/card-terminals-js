// SPDX-License-Identifier: ISC

import { afterEach, expect, test, vi } from "vitest";
import { open } from "node:fs/promises";
import { createSerialConnector } from "../adapters/node.js";
import { main } from "../cli-main.js";
import { createClient } from "../client.js";

vi.mock("node:fs/promises", () => ({ open: vi.fn() }));
vi.mock("../adapters/node.js", () => ({ createSerialConnector: vi.fn() }));
vi.mock("../client.js", () => ({ createClient: vi.fn() }));

const base = [
	"--yes-i-am-supervising",
	"--log",
	"test.log",
	"--amount",
	"0.37",
];
afterEach(() => vi.restoreAllMocks());

test.each([
	["--unknown"],
	["--dry-run"],
	[...base, "--amount", "2", "--dry-run"],
	[...base],
	[...base, "--port", "mock", "--dry-run"],
	[...base, "--port", "", "--dry-run"],
	["--yes-i-am-supervising", "--amount", "1", "--dry-run"],
])("refuses invalid CLI inputs %#", async (...args) => {
	vi.spyOn(console, "error").mockImplementation(() => {});
	expect(await main(args)).toBe(2);
});

test.each([
	[["--dry-run"], "success", 0],
	[["--port", "mock"], "unknown", 1],
])("logs %s and closes the file", async (args, status, code) => {
	const file = { appendFile: vi.fn(), close: vi.fn() };
	vi.spyOn(console, "log").mockImplementation(() => {});
	vi.mocked(open).mockResolvedValue(file);
	vi.mocked(createClient).mockReturnValue({
		startPayment: async () => ({ status }),
	});
	expect(await main([...base, ...args])).toBe(code);
	expect(file.appendFile).toHaveBeenCalledTimes(2);
	expect(file.close).toHaveBeenCalledOnce();
	if (args[0] === "--port")
		expect(createSerialConnector).toHaveBeenCalledWith("mock");
});
