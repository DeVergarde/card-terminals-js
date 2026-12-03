// SPDX-License-Identifier: ISC

import { open } from "node:fs/promises";
import { parseArgs } from "node:util";
import { createSerialConnector } from "./adapters/node.js";
import { createClient } from "./client.js";
import { paymentCents } from "./frame.js";
import { syntheticTerminal } from "./synthetic-terminal.js";

const cap = 100;
const usage =
	"node ccv-twostep/cli.js --yes-i-am-supervising --log <file> --amount <EUR 0.01-1.00> (--dry-run | --port <path>)";

export async function main(argv) {
	let args;
	let amountCents;
	try {
		args = parseArgs({
			args: argv,
			options: {
				"yes-i-am-supervising": { type: "boolean" },
				"dry-run": { type: "boolean" },
				amount: { type: "string" },
				port: { type: "string" },
				log: { type: "string" },
			},
		}).values;
		amountCents = paymentCents(args);
	} catch {
		console.error(usage);
		return 2;
	}
	if (
		!args["yes-i-am-supervising"] ||
		!args.log ||
		amountCents > cap ||
		Boolean(args["dry-run"]) === Boolean(args.port) ||
		(args["dry-run"] && args.port !== undefined)
	) {
		console.error(usage);
		return 2;
	}

	const file = await open(args.log, "a", 0o600);
	try {
		const client = createClient({
			connect: args["dry-run"]
				? syntheticTerminal().connect
				: createSerialConnector(args.port),
		});
		const log = (status) =>
			file.appendFile(
				`${JSON.stringify({ type: "payment", mode: args["dry-run"] ? "dry-run" : "serial", status })}\n`,
			);
		await log("starting");
		const { status } = await client.startPayment({ amountCents });
		await log(status);
		console.log(status);
		return status === "success" ? 0 : 1;
	} finally {
		await file.close();
	}
}
