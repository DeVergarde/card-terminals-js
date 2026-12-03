// SPDX-License-Identifier: ISC

import { randomUUID } from "node:crypto";
import { open } from "node:fs/promises";
import { isIP } from "node:net";
import { parseArgs } from "node:util";
import {
	connect,
	createListener,
	createSerialConnector,
} from "./adapters/node.js";
import { createClient } from "./index.js";

const cap = 100;
const usage =
	"node opi/cli.js --yes-i-am-supervising --log <file> --amount-minor <1-100> --currency EUR [--dry-run | --serial <path> | --host <ip> --port <port> --return-port <port> --bind <ip>] [--reverse]";
const options = Object.fromEntries(
	[
		"serial",
		"host",
		"port",
		"return-port",
		"bind",
		"amount-minor",
		"currency",
		"log",
	].map((key) => [key, { type: "string" }]),
);
for (const key of ["yes-i-am-supervising", "dry-run", "reverse"]) {
	options[key] = { type: "boolean" };
}

function integer(raw, fallback, max) {
	if (raw === undefined) return fallback;
	if (!/^\d+$/.test(raw)) return undefined;
	const value = Number(raw);
	if (value >= 1 && value <= max) return value;
}

export async function main(argv) {
	let args;
	try {
		args = parseArgs({ args: argv, options }).values;
	} catch {
		console.error(usage);
		return 2;
	}
	const amountMinor = integer(args["amount-minor"], undefined, cap);
	const port = integer(args.port, 4100, 65535);
	const returnPort = integer(args["return-port"], 4102, 65535);
	const dry = args["dry-run"];
	const serial = args.serial !== undefined;
	if (
		!args["yes-i-am-supervising"] ||
		!args.log ||
		!amountMinor ||
		args.currency !== "EUR" ||
		!port ||
		!returnPort ||
		(serial &&
			(!args.serial ||
				dry ||
				["host", "bind", "port", "return-port"].some((key) => key in args))) ||
		(!serial && !dry && (!isIP(args.host) || !isIP(args.bind)))
	) {
		console.error(usage);
		return 2;
	}

	const file = await open(args.log, "a", 0o600);
	const events = [];
	let fake;
	let client;
	try {
		if (dry) {
			const { fakeTerminal } = await import("./tests/fake-terminal.js");
			fake = await fakeTerminal();
		}
		const host = dry ? "127.0.0.1" : args.host;
		client = createClient({
			connect: serial ? createSerialConnector(args.serial) : connect,
			listen:
				dry || serial
					? undefined
					: createListener({ bind: args.bind, allowAddresses: [host] }),
			terminal: {
				host,
				port: fake?.port ?? port,
				returnPort,
				mode: serial ? "serial" : dry ? "single" : "dual",
			},
			workstationId: "supervised-pos",
			amountCapMinor: cap,
			allow: [
				"Login",
				"Logoff",
				"CardPayment",
				"RepeatLastMessage",
				...(args.reverse ? ["PaymentReversal"] : []),
			],
			onLog: (event) => events.push(event),
		});
		const login = await client.login();
		if (login.status !== "ok") {
			console.log(login.status);
			return 1;
		}
		const requestId = randomUUID();
		await file.appendFile(
			`${JSON.stringify({
				type: "CardPayment",
				status: "starting",
				amountMinor,
				currency: args.currency,
			})}\n`,
		);
		const payment = await client.pay({
			requestId,
			amountMinor,
			currency: args.currency,
		});
		console.log(payment.status);
		if (payment.status !== "approved") return 1;
		if (args.reverse) {
			const reversal = await client.reverse({ requestId });
			console.log(`reversal ${reversal.status}`);
			if (reversal.status !== "ok") return 1;
		}
		return (await client.logoff()).status === "ok" ? 0 : 1;
	} finally {
		try {
			await client?.close();
			await fake?.close();
			for (const event of events)
				await file.appendFile(`${JSON.stringify(event)}\n`);
		} finally {
			await file.close();
		}
	}
}
