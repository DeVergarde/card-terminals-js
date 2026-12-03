// SPDX-License-Identifier: ISC

import { ACK, ENQ, encodeFrame, NAK, readFrames } from "./frame.js";

function bytePipe() {
	let controller;
	let ended = false;
	const readable = new ReadableStream({
		start(stream) {
			controller = stream;
		},
		cancel() {
			ended = true;
		},
	});
	const writable = new WritableStream({
		write(bytes) {
			controller.enqueue(bytes.slice());
		},
	});
	return {
		readable,
		writable,
		end() {
			if (!ended) controller.close();
			ended = true;
		},
	};
}

export function syntheticTerminal({
	scenario = "approve",
	split = false,
} = {}) {
	const requests = [];
	const replies = [];
	async function serve(incoming, outgoing) {
		const reader = incoming.getReader();
		const writer = outgoing.getWriter();
		const frames = readFrames(reader);
		const send = async (bytes) => {
			if (split) {
				for (const byte of bytes) await writer.write(Uint8Array.of(byte));
			} else {
				await writer.write(bytes);
			}
		};
		try {
			const { value: request } = await frames.next();
			if (!request) return;
			requests.push(request);
			if (
				scenario === "link-nak" ||
				request.type !== "frame" ||
				!/^00C1.{8}0\d{11} {20}\d{6}00$/.test(request.payload)
			) {
				await send(Uint8Array.of(NAK));
				return;
			}
			if (scenario === "lost-link-reply") return;
			await send(Uint8Array.of(ACK));
			if (scenario === "disconnect") return;
			if (scenario === "garbage")
				await send(Uint8Array.of(0xff, 0x00, 0x41, 0x03, 0xfe));

			if (scenario !== "direct-result") {
				await send(Uint8Array.of(ENQ));
				const { value: enquiryReply } = await frames.next();
				if (!enquiryReply) return;
				replies.push(enquiryReply.byte);
				if (enquiryReply.byte !== ACK) return;
			}
			if (scenario === "lost-result") return;

			const prefix = `00D1${"0".repeat(22)}`;
			const payload =
				{
					abort: `${prefix}1`,
					busy: `${prefix}A`,
					"no-card": prefix,
					truncated: prefix.slice(0, -1),
					"unknown-code": `${prefix}Z`,
					"unexpected-frame": "00C1",
				}[scenario] ?? `${prefix}0`;
			const frame = encodeFrame(payload);
			if (scenario === "bad-lrc") frame[frame.length - 1] ^= 1;
			await send(frame);
			const { value: resultReply } = await frames.next();
			if (resultReply) replies.push(resultReply.byte);
		} finally {
			await frames.return();
			reader.releaseLock();
			writer.releaseLock();
		}
	}

	return {
		requests,
		replies,
		connect() {
			const toPOS = bytePipe();
			const toTerminal = bytePipe();
			const endOutput = toPOS.end;
			const task = serve(toTerminal.readable, toPOS.writable)
				.catch(endOutput)
				.finally(() => {
					if (scenario === "disconnect") endOutput();
				});
			return {
				readable: toPOS.readable,
				writable: toTerminal.writable,
				close() {
					toTerminal.end();
					endOutput();
					return task;
				},
			};
		},
	};
}
