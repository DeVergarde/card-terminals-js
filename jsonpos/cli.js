// SPDX-License-Identifier: ISC

import { open } from "node:fs/promises";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { createTcpConnector } from "./adapters/node.js";
import { createClient, paymentCents } from "./client.js";
import { syntheticTerminal } from "./synthetic-terminal.js";

const usage = "node jsonpos/cli.js --yes-i-am-supervising --log <file> --amount <EUR 0.01-1.00> (--dry-run | --host <host> --receipt-id <number> --sequence-id <number>)";

export async function main(argv, env, output) {
	let args;
	let amountCents;
	try {
		args = parseArgs({
			args: argv,
			options: {
				"yes-i-am-supervising": { type: "boolean" },
				"dry-run": { type: "boolean" },
				amount: { type: "string" },
				host: { type: "string" },
				"receipt-id": { type: "string" },
				"sequence-id": { type: "string" },
				log: { type: "string" },
			},
		}).values;
		amountCents = paymentCents(args);
	} catch {
		output.error(usage);
		return 2;
	}
	const dryRun = args["dry-run"];
	const apiKey = dryRun ? "synthetic" : env.JSONPOS_API_KEY;
	const receiptId = Number(args["receipt-id"] ?? (dryRun ? "1" : NaN));
	const sequenceId = Number(args["sequence-id"] ?? (dryRun ? "1" : NaN));
	if (!args["yes-i-am-supervising"] || !args.log || amountCents > 100 ||
		Boolean(dryRun) === Boolean(args.host) || !apiKey ||
		args["receipt-id"] === "" || args["sequence-id"] === "" ||
		!Number.isSafeInteger(receiptId) || receiptId < 0 ||
		!Number.isSafeInteger(sequenceId) || sequenceId < 0) {
		output.error(usage);
		return 2;
	}

	try {
		const file = await open(args.log, "a", 0o600);
		try {
			const log = (entry) => file.appendFile(JSON.stringify(entry) + "\n");
			const client = createClient({
				terminalId: dryRun ? "synthetic" : args.host,
				connect: dryRun ? syntheticTerminal().connect : createTcpConnector({ host: args.host }),
				async persist(reference) {
					await log({ type: "payment", ...reference, amountCents, currency: "EUR", status: "starting" });
					await file.sync();
				},
			});
			const { status } = await client.startPayment({ amountCents, currency: "EUR", receiptId, sequenceId, apiKey });
			await log({ type: "payment", status, receiptId, sequenceId });
			output.log(status);
			return status === "success" ? 0 : 1;
		} finally {
			await file.close();
		}
	} catch {
		output.error("JSONPOS payment could not be completed");
		return 1;
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
	process.exitCode = await main(process.argv.slice(2), process.env, console);
