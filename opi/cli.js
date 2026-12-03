// SPDX-License-Identifier: ISC

import { main } from "./cli-main.js";

try {
	process.exitCode = await main(process.argv.slice(2));
} catch {
	console.error("OPI test failed");
	process.exitCode = 1;
}
