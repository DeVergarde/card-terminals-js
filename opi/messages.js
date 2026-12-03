// SPDX-License-Identifier: ISC

import { child, namespace } from "./xml.js";

export const types = Object.freeze([
	"Login",
	"Logoff",
	"CardPayment",
	"PaymentReversal",
	"AbortRequest",
	"Reconciliation",
	"RepeatLastMessage",
]);

const service = new Set(["Login", "Logoff", "Reconciliation"]);
const targets = new Set([
	"Printer",
	"PrinterReceipt",
	"CashierDisplay",
	"CustomerDisplay",
	"EFT-TerminalDisplay",
	"EFT-TerminalPrinter",
]);
const outcomes = new Map([
	["Declined", "declined"],
	["Aborted", "aborted"],
	["Cancelled", "aborted"],
	["Canceled", "aborted"],
	["Busy", "busy"],
	["TerminalBusy", "busy"],
	["TimedOut", "timeout"],
	["TimeOut", "timeout"],
]);

export const identifier = (value) =>
	typeof value === "string" && /^[A-Za-z0-9._-]{1,48}$/.test(value);
export const validCurrency = (value) =>
	typeof value === "string" && /^[A-Z]{3}$/.test(value);
const declaration = '<?xml version="1.0" encoding="UTF-8"?>';
const decimal = (minor) =>
	`${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, "0")}`;
const timestamp = () => new Date().toISOString().slice(0, 19);
const header = (type, station, id) =>
	`RequestType="${type}" WorkstationID="${station}" RequestID="${id}"`;
const referenceFields = ["TerminalID", "TerminalBatch", "STAN", "TimeStamp"];

export function safeReference(reference) {
	if (!reference || typeof reference !== "object") return undefined;
	const [terminal, batch, stan, time] = referenceFields.map(
		(field) => reference[field],
	);
	if (
		![terminal, batch, stan].every(
			(field) => identifier(field) && field.length <= 12,
		) ||
		typeof time !== "string" ||
		!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})?$/.test(
			time,
		)
	)
		return undefined;
	return {
		TerminalID: terminal,
		TerminalBatch: batch,
		STAN: stan,
		TimeStamp: time,
	};
}

export function request(type, station, id, fields = {}) {
	const root = service.has(type) ? "ServiceRequest" : "CardServiceRequest";
	let body = "";
	if (type === "Login") {
		body = `<POSdata><POSTimeStamp>${timestamp()}</POSTimeStamp><LanguageCode>en</LanguageCode><ShiftNumber>1</ShiftNumber><PrinterStatus>${fields.printer ? "Available" : "Unavailable"}</PrinterStatus></POSdata>`;
	} else if (service.has(type)) {
		body = `<POSdata><POSTimeStamp>${timestamp()}</POSTimeStamp></POSdata>`;
	} else if (type === "CardPayment") {
		body = `<POSdata><POSTimeStamp>${timestamp()}</POSTimeStamp></POSdata><TotalAmount Currency="${fields.currency}">${decimal(fields.amountMinor)}</TotalAmount>`;
	} else if (type === "AbortRequest") {
		body = `<ReferenceNumber>${fields.requestId}</ReferenceNumber>`;
	} else if (type === "PaymentReversal") {
		const attrs = referenceFields
			.map((field) => `${field}="${fields.reference[field]}"`)
			.join(" ");
		body = `<OriginalTransaction ${attrs}/>`;
	}
	return `${declaration}<${root} xmlns="${namespace}" ${header(type, station, id)}>${body}</${root}>`;
}

function matches(attrs, type, station, id) {
	return (
		attrs.RequestType === type &&
		attrs.WorkstationID === station &&
		attrs.RequestID === id
	);
}

function readAmount(node) {
	if (!node || node.children.length || !validCurrency(node.attrs.Currency))
		return undefined;
	const value = node.text.trim();
	if (!/^\d{1,14}\.\d{2}$/.test(value)) return undefined;
	const amountMinor = Number(value.replace(".", ""));
	if (Number.isSafeInteger(amountMinor))
		return { amountMinor, currency: node.attrs.Currency };
}

function paymentFields(node) {
	const terminal = child(node, "Terminal")?.attrs;
	const tender = child(node, "Tender");
	const authorization =
		(tender && child(tender, "Authorization")) ?? child(node, "Authorization");
	const time = authorization?.attrs.TimeStamp ?? terminal?.TimeStamp;
	return safeReference({ ...terminal, TimeStamp: time });
}

export const responseName = (type) =>
	service.has(type) ? "ServiceResponse" : "CardServiceResponse";

const serialOutcomes = new Map([
	["Failure", "failed"],
	["Aborted", "aborted"],
	["FormatError", "request-error"],
	["ParsingError", "request-error"],
	["MissingMandatoryData", "request-error"],
	["ValidationError", "request-error"],
]);

export function response(node, type, station, id, payment, serial = false) {
	if (node.name !== responseName(type) || node.text.trim())
		throw new Error("unexpected-response");
	let result = node.attrs.OverallResult;
	if (type === "RepeatLastMessage") {
		const original = child(node, "OriginalHeader");
		if (original) {
			if (
				!matches(node.attrs, type, station, id) ||
				result !== "Success" ||
				!matches(
					original.attrs,
					"CardPayment",
					station,
					serial ? payment.requestId : id,
				)
			)
				throw new Error("unexpected-response");
			result = original.attrs.OverallResult;
		} else if (serial || !matches(node.attrs, "CardPayment", station, id)) {
			throw new Error("unexpected-response");
		}
	} else if (!matches(node.attrs, type, station, id)) {
		throw new Error("unexpected-response");
	}
	if (payment) {
		if (result !== "Success")
			return {
				status: (serial ? serialOutcomes : outcomes).get(result) ?? "unknown",
			};
		const tender = child(node, "Tender");
		const direct = child(node, "TotalAmount");
		const nested = tender && child(tender, "TotalAmount");
		const amounts = [direct, nested].filter(Boolean).map(readAmount);
		if (
			!amounts.length ||
			amounts.some(
				(amount) =>
					amount?.amountMinor !== payment.amountMinor ||
					amount.currency !== payment.currency,
			)
		) {
			throw new Error("payment-mismatch");
		}
		const reference = paymentFields(node);
		return { status: "approved", ...(reference && { reference }) };
	}
	if (result !== "Success") {
		return {
			status:
				outcomes.get(result) ??
				(type === "PaymentReversal" ? "unknown" : "failed"),
		};
	}
	if (type !== "Reconciliation") return { status: "ok" };
	const reconciliation = child(node, "Reconciliation");
	if (!reconciliation) return { status: "unavailable" };
	const totals = reconciliation.children
		.filter((entry) => entry.name === "TotalAmount")
		.map(readAmount);
	if (totals.some((entry) => !entry)) throw new Error("unexpected-response");
	return { status: "ok", totals };
}

const replyAttributes = new Set([
	"RequestType",
	"WorkstationID",
	"RequestID",
	"OverallResult",
]);

export function validRoutingAttribute(name) {
	return (
		typeof name === "string" &&
		/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(name) &&
		name !== "xmlns" &&
		!replyAttributes.has(name)
	);
}

export async function deviceResponse(
	node,
	station,
	onOutput,
	routingAttributes = [],
) {
	const {
		RequestID: id,
		RequestType: type,
		WorkstationID: incoming,
	} = node.attrs;
	if (
		incoming !== station ||
		!identifier(id) ||
		!["Output", "Input"].includes(type)
	) {
		throw new Error("unexpected-device");
	}
	const outputs =
		type === "Output"
			? node.children.filter((entry) => entry.name === "Output")
			: [];
	const replies = [];
	let overall = outputs.length ? "Success" : "DeviceUnavailable";
	for (const output of outputs) {
		const target = output.attrs.OutDeviceTarget;
		if (!targets.has(target)) throw new Error("unexpected-device");
		const lines = output.children.filter((entry) => entry.name === "TextLine");
		if (lines.some((line) => line.children.length))
			throw new Error("unexpected-device");
		let result = "DeviceUnavailable";
		if (onOutput && lines.length) {
			try {
				// Device text is for a protected display or printer. Mask long numeric runs,
				// including groups divided by spaces, punctuation or a line break.
				const masked = lines
					.map((line) => line.text)
					.join("\n")
					.replace(/[0-9](?:[ \t\r\n.-]*[0-9]){5,}/g, (digits) =>
						digits.replace(/[0-9]/g, "*"),
					)
					.split("\n");
				const delivered = await onOutput({
					target,
					lines: lines.map((line, index) => ({
						text: masked[index],
						paperCut: line.attrs.PaperCut === "true",
					})),
				});
				if (delivered === true) result = "Success";
			} catch {
				// A printer or display failure is reported without exposing callback errors.
			}
		}
		if (result !== "Success") overall = result;
		replies.push(`<Output OutDeviceTarget="${target}" OutResult="${result}"/>`);
	}
	const routing = routingAttributes
		.filter((name) => identifier(node.attrs[name]))
		.map((name) => ` ${name}="${node.attrs[name]}"`)
		.join("");
	return `${declaration}<DeviceResponse ${header(type, station, id)} OverallResult="${overall}"${routing}>${replies.join("")}</DeviceResponse>`;
}
