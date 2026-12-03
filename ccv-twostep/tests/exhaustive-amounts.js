// SPDX-License-Identifier: ISC

import assert from "node:assert/strict";
import { createParser, encodePayment } from "../frame.js";

const parser = createParser();
const start = performance.now();

for (let amountCents = 1; amountCents <= 9_999_999; amountCents++) {
	const events = parser.push(encodePayment({ amountCents }));
	const { value } = events.next();
	if (
		value?.type !== "frame" ||
		Number(value.payload.slice(13, 24)) !== amountCents ||
		!events.next().done
	) {
		assert.fail(`Amount ${amountCents} did not round-trip`);
	}
}

const seconds = ((performance.now() - start) / 1000).toFixed(2);
console.log(`9,999,999 complete wire round trips passed in ${seconds} s`);
