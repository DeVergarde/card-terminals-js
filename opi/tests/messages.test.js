// SPDX-License-Identifier: ISC

import { expect, test } from "vitest";
import {
	deviceResponse,
	request,
	response,
	safeReference,
} from "../messages.js";
import { parseXml } from "../xml.js";

const read = (xml) => parseXml(new TextEncoder().encode(xml));
const payment = { amountMinor: 37, currency: "EUR" };
const amount = '<TotalAmount Currency="EUR">0.37</TotalAmount>';
const ref = {
	TerminalID: "terminal",
	TerminalBatch: "batch",
	STAN: "7",
	TimeStamp: "2026-01-01T10:00:00Z",
};

function node(
	type,
	body = "",
	overall = "Success",
	root = "CardServiceResponse",
) {
	return read(
		`<${root} RequestType="${type}" WorkstationID="pos" RequestID="sale" OverallResult="${overall}">${body}</${root}>`,
	);
}

test("builds a login request with an available printer and validates references", () => {
	expect(request("Login", "pos", "sale", { printer: true })).toContain(
		"<PrinterStatus>Available</PrinterStatus>",
	);
	for (const reference of [null, 42, {}, { ...ref, TimeStamp: "bad" }])
		expect(safeReference(reference)).toBeUndefined();
	expect(safeReference(ref)).toEqual(ref);
});

test.each([
	[
		"unexpected root",
		node("CardPayment", amount, "Success", "ServiceResponse"),
		"CardPayment",
	],
	["non-whitespace root text", node("CardPayment", "garbage"), "CardPayment"],
	[
		"wrong repeat header",
		node("CardPayment", '<OriginalHeader RequestType="CardPayment"/>'),
		"RepeatLastMessage",
	],
	[
		"mismatched repeat without original",
		node("RepeatLastMessage", amount),
		"RepeatLastMessage",
	],
	["conflicting total", node("CardPayment", amount.repeat(2)), "CardPayment"],
	[
		"malformed amount",
		node("CardPayment", '<TotalAmount Currency="EUR">0</TotalAmount>'),
		"CardPayment",
	],
	[
		"nested amount markup",
		node("CardPayment", '<TotalAmount Currency="EUR"><x/></TotalAmount>'),
		"CardPayment",
	],
	[
		"unsafe amount",
		node(
			"CardPayment",
			'<TotalAmount Currency="EUR">99999999999999.99</TotalAmount>',
		),
		"CardPayment",
	],
])("rejects %s", (_, reply, type) => {
	expect(() => response(reply, type, "pos", "sale", payment)).toThrow();
});

test("supports a direct original response to RepeatLastMessage and terminal timestamps", () => {
	const reply = node(
		"CardPayment",
		amount +
			'<Terminal TerminalID="t" TerminalBatch="b" STAN="1" TimeStamp="2026-01-01T10:00:00Z"/>',
	);
	expect(
		response(reply, "RepeatLastMessage", "pos", "sale", payment),
	).toMatchObject({
		status: "approved",
		reference: { STAN: "1" },
	});
});

test.each([
	["CardPayment", "Other", "unknown", "CardServiceResponse", payment],
	["PaymentReversal", "Other", "unknown", "CardServiceResponse"],
	["Login", "Other", "failed", "ServiceResponse"],
	["Login", "Declined", "declined", "ServiceResponse"],
	["Reconciliation", "Success", "unavailable", "ServiceResponse"],
])("interprets %s %s as %s", (type, overall, status, root, intent) => {
	expect(
		response(node(type, "", overall, root), type, "pos", "sale", intent),
	).toEqual({ status });
});

test("rejects invalid reconciliation totals", () => {
	const reply = node(
		"Reconciliation",
		"<Reconciliation><TotalAmount>bad</TotalAmount></Reconciliation>",
		"Success",
		"ServiceResponse",
	);
	expect(() => response(reply, "Reconciliation", "pos", "sale")).toThrow(
		"unexpected-response",
	);
});

function device(body, station = "pos") {
	return read(
		`<DeviceRequest WorkstationID="${station}" RequestID="dev" RequestType="Output">${body}</DeviceRequest>`,
	);
}

test.each([
	device("", "other"),
	device('<Output OutDeviceTarget="bad"/>'),
	device(
		'<Output OutDeviceTarget="Printer"><TextLine><x/></TextLine></Output>',
	),
])("rejects invalid device requests %#", async (reply) => {
	await expect(deviceResponse(reply, "pos")).rejects.toThrow(
		"unexpected-device",
	);
});

test("device output is unavailable without a callback, after refusal, or after a callback error", async () => {
	const reply = device(
		'<Output OutDeviceTarget="Printer"><TextLine>text</TextLine></Output>',
	);
	for (const onOutput of [
		undefined,
		() => false,
		() => {
			throw Error("offline");
		},
	]) {
		expect(await deviceResponse(reply, "pos", onOutput)).toContain(
			'OverallResult="DeviceUnavailable"',
		);
	}
});
