// SPDX-License-Identifier: ISC

import { createServer } from "node:net";
import { connect, wrapSocket } from "../adapters/node.js";
import { channel, frame, maxFrameBytes } from "../framing.js";
import { child } from "../xml.js";

export async function fakeTerminal({
	scenario = "approved",
	mode = "single",
	returnPort,
} = {}) {
	const requests = [];
	const devices = [];
	const peers = new Set();
	let last;
	let originalId;
	let originalStation;
	let abortPayment;
	const server = createServer((peer) => {
		peers.add(peer);
		peer.once("close", () => peers.delete(peer));
		const socket = wrapSocket(peer);
		const stream = channel(socket);
		void serve(peer, stream)
			.catch(() => {})
			.finally(() => {
				stream.release();
				return socket.close();
			});
	});
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});

	async function serve(peer, stream) {
		const node = await stream.read();
		if (!node) return;
		const {
			RequestID: id,
			WorkstationID: station,
			RequestType: type,
		} = node.attrs;
		requests.push(node);
		const service = node.name === "ServiceRequest";
		const tag = service ? "ServiceResponse" : "CardServiceResponse";
		const reply = (result = "Success", body = "", responseId = id) =>
			`<${tag} RequestType="${type}" WorkstationID="${station}" RequestID="${responseId}" OverallResult="${result}">${body}</${tag}>`;

		if (type === "RepeatLastMessage") {
			if (
				scenario === "recover" &&
				last &&
				id === originalId &&
				station === originalStation
			) {
				await stream.write(
					reply(
						"Success",
						`<OriginalHeader RequestType="CardPayment" WorkstationID="${station}" RequestID="${id}" OverallResult="Success"/>${last}`,
					),
				);
			} else {
				await stream.write(reply("Failure"));
			}
			return;
		}
		if (type === "AbortRequest") {
			abortPayment?.();
			await stream.write(reply());
			return;
		}
		if (type === "Reconciliation") {
			await stream.write(
				reply(
					"Success",
					'<Reconciliation><TotalAmount Currency="EUR">7.34</TotalAmount></Reconciliation>',
				),
			);
			return;
		}
		if (type !== "CardPayment") {
			await stream.write(reply());
			return;
		}
		originalId = id;
		originalStation = station;
		const amount = child(node, "TotalAmount");
		const amountText = scenario === "wrong-amount" ? "999.01" : amount.text;
		const currency =
			scenario === "wrong-currency" ? "ZZZ" : amount.attrs.Currency;
		last = `<Terminal TerminalID="DEMO-TILL" TerminalBatch="7" STAN="41"/><Tender><TotalAmount Currency="${currency}">${amountText}</TotalAmount><Authorization TimeStamp="2026-01-02T03:04:05" CardPAN="1234560000000000"/></Tender>`;
		if (scenario === "recover") return;
		if (scenario === "timeout" || scenario === "abort") {
			const wasAborted = await new Promise((resolve) => {
				abortPayment = () => resolve(true);
				peer.once("close", () => resolve(false));
			});
			if (wasAborted) await stream.write(reply("Aborted"));
			return;
		}
		const invalid = {
			malformed: "<CardServiceResponse><a></CardServiceResponse>",
			xxe: '<!DOCTYPE x [<!ENTITY d SYSTEM "file:///synthetic">]><x>&d;</x>',
			bomb: '<!DOCTYPE x [<!ENTITY a "abc"><!ENTITY b "&a;&a;&a;">]><x>&b;</x>',
			encoding: '<?xml version="1.0" encoding="UTF-16"?><x/>',
			depth: "<x>".repeat(25) + "</x>".repeat(25),
		}[scenario];
		if (invalid) {
			await stream.write(invalid);
			return;
		}
		if (scenario === "oversized") {
			const prefix = Buffer.alloc(4);
			prefix.writeUInt32BE(maxFrameBytes + 1);
			peer.write(prefix);
			return;
		}

		const final =
			{
				declined: reply("Declined"),
				cancelled: reply("Aborted"),
				busy: reply("Busy"),
				"wrong-id": reply("Success", last, "different"),
			}[scenario] ?? reply("Success", last);
		if (
			scenario !== "device" &&
			scenario !== "merged" &&
			scenario !== "split"
		) {
			await stream.write(final);
			return;
		}
		const display = `<DeviceRequest RequestType="Output" WorkstationID="${station}" RequestID="d-one"><Output OutDeviceTarget="CustomerDisplay"><TextLine>Sample display</TextLine></Output></DeviceRequest>`;
		const print = `<DeviceRequest RequestType="Output" WorkstationID="${station}" RequestID="d-two"><Output OutDeviceTarget="Printer"><TextLine>Sample receipt</TextLine><TextLine PaperCut="true">1234 5600 0000 0000</TextLine></Output></DeviceRequest>`;
		if (mode === "dual") {
			const callback = connect({ hostname: "127.0.0.1", port: returnPort });
			try {
				await callback.opened;
				const device = channel(callback);
				await device.write(display);
				devices.push(await device.read());
				await device.write(print);
				devices.push(await device.read());
				device.release();
			} finally {
				await callback.close();
			}
			await stream.write(final);
		} else if (scenario === "merged") {
			peer.write(Buffer.concat([frame(display), frame(print), frame(final)]));
			devices.push(await stream.read(), await stream.read());
		} else {
			const bytes = frame(display);
			for (const part of [
				bytes.subarray(0, 2),
				bytes.subarray(2, 9),
				bytes.subarray(9),
			]) {
				await new Promise((resolve, reject) =>
					peer.write(part, (error) => (error ? reject(error) : resolve())),
				);
				await new Promise((resolve) => setTimeout(resolve, 5));
			}
			devices.push(await stream.read());
			await stream.write(print);
			devices.push(await stream.read());
			await stream.write(final);
		}
	}

	return {
		port: server.address().port,
		requests,
		devices,
		close() {
			for (const peer of peers) peer.destroy();
			return new Promise((resolve) => server.close(resolve));
		},
	};
}
