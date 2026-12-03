// SPDX-License-Identifier: ISC

import { once } from "node:events";
import { createConnection } from "node:net";
import { afterEach, expect, test } from "vitest";
import { connect, createListener } from "../adapters/node.js";
import { createClient } from "../index.js";
import { fakeTerminal } from "./fake-terminal.js";

const cleanups = [];
const payment = { requestId: "demo-sale", amountMinor: 37, currency: "EUR" };

afterEach(async () => {
	for (const close of cleanups.splice(0).reverse()) await close();
});

async function setup(scenario, options = {}) {
	const { mode = "single", onOutput } = options;
	let callback;
	if (mode === "dual") {
		const listen = createListener({
			bind: "127.0.0.1",
			allowAddresses: ["127.0.0.1"],
		});
		callback = await listen({ port: 0 }, (socket) => client.connect(socket));
		cleanups.push(callback.close);
	}
	const terminal = await fakeTerminal({
		scenario,
		mode,
		returnPort: callback?.port,
	});
	cleanups.push(terminal.close);
	const log = [];
	const client = createClient({
		connect,
		terminal: { host: "127.0.0.1", port: terminal.port, mode },
		workstationId: "demo-pos",
		onOutput,
		onLog: (entry) => log.push(entry),
		timeouts: { payment: 500, service: 500, recovery: 250, device: 500 },
		...options.client,
	});
	cleanups.push(client.close);
	return { client, terminal, log };
}

test.each([
	["approved", "approved"],
	["declined", "declined"],
	["cancelled", "aborted"],
	["busy", "busy"],
	["timeout", "unknown"],
	["wrong-id", "unknown"],
	["wrong-amount", "unknown"],
	["wrong-currency", "unknown"],
	["malformed", "unknown"],
	["xxe", "unknown"],
	["bomb", "unknown"],
	["oversized", "unknown"],
	["encoding", "unknown"],
	["depth", "unknown"],
])("%s yields %s", async (scenario, status) => {
	const { client, log } = await setup(scenario);
	const result = await client.pay(payment);
	expect(result).toMatchObject({ status, ...payment });
	expect(JSON.stringify({ result, log })).not.toContain("1234560000000000");
	if (status === "unknown") {
		expect(await client.status()).toEqual({ status: "unresolved" });
		expect(await client.pay({ ...payment, requestId: "next-sale" })).toEqual({
			status: "unresolved",
		});
	}
});

test("dropped connection recovers only by repeating the original id", async () => {
	const { client, terminal } = await setup("recover");
	expect(await client.pay(payment)).toMatchObject({ status: "approved" });
	expect(
		terminal.requests.map((node) => [
			node.attrs.RequestType,
			node.attrs.RequestID,
		]),
	).toEqual([
		["CardPayment", payment.requestId],
		["RepeatLastMessage", payment.requestId],
	]);
});

test("duplicate requests share an in-flight result and completed cache", async () => {
	const { client, terminal } = await setup("approved");
	const [first, duplicate] = await Promise.all([
		client.pay(payment),
		client.pay(payment),
	]);
	expect(first).toEqual(duplicate);
	first.reference.STAN = "mutated";
	expect(await client.pay(payment)).toEqual(duplicate);
	expect(await client.pay({ ...payment, amountMinor: 71 })).toEqual({
		status: "conflict",
	});
	expect(terminal.requests).toHaveLength(1);
});

test.each([
	["split", "single"],
	["merged", "single"],
	["device", "dual"],
])("%s frames in %s mode deliver print and display", async (scenario, mode) => {
	const outputs = [];
	const { client, terminal } = await setup(scenario, {
		mode,
		onOutput: (output) => {
			outputs.push(output);
			return true;
		},
	});
	expect(await client.pay(payment)).toMatchObject({ status: "approved" });
	await expect.poll(() => terminal.devices.length).toBe(2);
	expect(terminal.devices.map((node) => node.attrs.OverallResult)).toEqual([
		"Success",
		"Success",
	]);
	expect(outputs).toEqual([
		{
			target: "CustomerDisplay",
			lines: [{ text: "Sample display", paperCut: false }],
		},
		{
			target: "Printer",
			lines: [
				{ text: "Sample receipt", paperCut: false },
				{ text: "**** **** **** ****", paperCut: true },
			],
		},
	]);
});

test("return listener refuses an unlisted sender before invoking the handler", async () => {
	let accepted = false;
	const listen = createListener({
		bind: "127.0.0.1",
		allowAddresses: ["192.0.2.19"],
	});
	const listener = await listen({ port: 0 }, () => {
		accepted = true;
	});
	cleanups.push(listener.close);
	const socket = createConnection({ host: "127.0.0.1", port: listener.port });
	const [hadError] = await once(socket, "close");
	expect(hadError).toBe(false);
	expect(accepted).toBe(false);
});

test("services, status and reversal from the payment reference", async () => {
	const { client, terminal } = await setup("approved");
	expect(await client.login()).toEqual({ status: "ok" });
	expect(await client.status()).toEqual({ status: "idle" });
	expect(await client.totals()).toEqual({
		status: "ok",
		totals: [{ amountMinor: 734, currency: "EUR" }],
	});
	await client.pay(payment);
	expect(await client.reverse({ requestId: payment.requestId })).toEqual({
		status: "ok",
	});
	const reversal = terminal.requests.at(-1);
	expect(await client.reverse({ requestId: payment.requestId })).toEqual({
		status: "ok",
	});
	expect(
		terminal.requests.filter(
			(node) => node.attrs.RequestType === "PaymentReversal",
		),
	).toHaveLength(1);
	expect(reversal.children[0].attrs).toMatchObject({
		TerminalID: "DEMO-TILL",
		STAN: "41",
	});
	expect(await client.logoff()).toEqual({ status: "ok" });
});

test("abort leaves the original response authoritative", async () => {
	const { client, terminal } = await setup("abort");
	const pending = client.pay(payment);
	await expect.poll(() => terminal.requests.length, { interval: 5 }).toBe(1);
	expect(await client.abort()).toEqual({ status: "ok" });
	expect(await pending).toMatchObject({ status: "aborted" });
	expect(terminal.requests[1].children[0].text).toBe(payment.requestId);
});

test("caps and allow list refuse requests locally", async () => {
	const { client, terminal } = await setup("approved", {
		client: { allow: ["Login", "CardPayment"], amountCapMinor: 50 },
	});
	expect(await client.pay({ ...payment, amountMinor: 51 })).toEqual({
		status: "invalid",
	});
	expect(await client.totals()).toEqual({ status: "forbidden" });
	expect(await client.recover(payment)).toEqual({ status: "forbidden" });
	expect(terminal.requests).toHaveLength(0);
	expect(() =>
		createClient({
			connect,
			terminal: { host: "127.0.0.1" },
			workstationId: "demo-pos",
			allow: ["Administration"],
		}),
	).toThrow("invalid-client-options");
});

test("a listener that becomes ready after a deadline cannot send a late payment", async () => {
	let start;
	const ready = new Promise((resolve) => {
		start = resolve;
	});
	const { client, terminal } = await setup("approved", {
		mode: "dual",
		client: {
			listen: () => ready,
			allow: ["CardPayment"],
			timeouts: { payment: 15 },
		},
	});
	expect(await client.pay(payment)).toMatchObject({ status: "unknown" });
	start();
	await new Promise((resolve) => setTimeout(resolve, 25));
	expect(terminal.requests).toHaveLength(0);
});

test("a fresh client can recover a persisted intent without issuing a new sale", async () => {
	const { client, terminal } = await setup("recover", {
		client: { allow: ["CardPayment"] },
	});
	expect(await client.pay(payment)).toMatchObject({ status: "unknown" });
	await client.close();
	const restarted = createClient({
		connect,
		terminal: { host: "127.0.0.1", port: terminal.port, mode: "single" },
		workstationId: "demo-pos",
		allow: ["RepeatLastMessage"],
	});
	cleanups.push(restarted.close);
	expect(await restarted.recover(payment)).toMatchObject({
		status: "approved",
	});
	expect(await restarted.pay(payment)).toMatchObject({ status: "approved" });
	expect(terminal.requests.map((req) => req.attrs.RequestType)).toEqual([
		"CardPayment",
		"RepeatLastMessage",
	]);
});

test("injected listener opens before the request and is closed by the client", async () => {
	const listen = createListener({
		bind: "127.0.0.1",
		allowAddresses: ["127.0.0.1"],
	});
	let listenerClosed = false;
	let listenerStarted = false;
	const { client } = await setup("approved", {
		client: {
			terminal: { host: "127.0.0.1" },
			listen: async ({ port }, handler) => {
				expect(port).toBe(4102);
				const listener = await listen({ port: 0 }, handler);
				listenerStarted = true;
				return {
					async close() {
						await listener.close();
						listenerClosed = true;
					},
				};
			},
			connect: () => {
				expect(listenerStarted).toBe(true);
				throw new Error("synthetic transport failure");
			},
		},
	});
	expect(await client.login()).toEqual({ status: "failed" });
	expect(listenerStarted).toBe(true);
	await client.close();
	expect(listenerClosed).toBe(true);
});
