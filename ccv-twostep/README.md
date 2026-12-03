<!-- SPDX-License-Identifier: ISC -->

# CCV Duo Base two-step till link

Status: implemented from interoperability research and checked against synthetic fixtures; not yet verified on real hardware.

The client sends one EUR payment request over an injected serial byte stream and returns its final outcome. The JavaScript core uses Web Streams, abort signals and timers.

```js
import { createClient } from "./ccv-twostep/client.js";
import { syntheticTerminal } from "./ccv-twostep/synthetic-terminal.js";

const terminal = syntheticTerminal({ scenario: "approve" });
const client = createClient({ connect: terminal.connect });
const result = await client.startPayment({
	amount: "12.34",
	reference: "sale-42",
});
// { status: "success", code: "0", reference: "sale-42" }
```

Pass either `amountCents` as an integer from 1 through 9,999,999 or `amount` as a decimal string with up to five whole digits and up to two fractional digits. Invalid input rejects before connecting. The optional `reference` is echoed locally. Configure `registerConfig` as eight printable ASCII characters and `registerNumber` as six decimal digits. Both fields default to all zeroes.

## Transport

Inject `connect({ signal })` returning an open transport with `readable` and `writable` Web Streams carrying `Uint8Array` chunks, and `close()` to release the port and settle pending I/O. The connector can return a promise and should honor the abort signal during acquisition. Writes must resolve after transmission. The client owns the transport for one exchange and waits for closure within the payment deadline. A disconnect should end or error the streams. Use a single owner per serial port.

Set the line to 9600 baud, seven data bits, even parity, one stop bit and flow control off. The Node adapter exports `createSerialConnector(path)` with these settings. Install the optional `serialport` v13 peer where Node can resolve it for live use. The adapter loads it on demand. The synthetic terminal and core run without it.

## Payment exchange

1. The client sends a fixed-width `00C1` request and waits for the terminal's link reply. NAK means the payment failed to start. ACK leaves it pending.
2. The terminal sends ENQ when the result is ready. The client responds with ACK and reads the result. It can also receive the result directly after the link ACK.
3. The client ACKs a valid result frame or NAKs one with a bad checksum, invalid payload, wrong prefix, or truncated result. A valid result has the `00D1` prefix. Code `0` means `success`, `1` through `9` mean `failed`, and `A` means `busy`. A 26-byte result is treated as `failed` with reason `no-card`. Shorter results are `unknown`. The result includes the raw code when available and `null` otherwise.

Each frame starts with STX and ends with ETX plus a single raw checksum byte. The checksum XORs the payload bytes and ETX. The parser caps payloads at 1024 bytes and buffers them across chunks.

Only one payment can run at a time. An overlapping call returns `busy` with reason `in-flight`. Set `timeouts.payment` in milliseconds to override the default 180-second deadline. A lost reply, disconnect, expiry, corrupt or unexpected result, or unrecognized code yields `unknown`. An unresolved client blocks further payments and sends no automatic retry. After reconciling the sale at the terminal, call `clearUnknown()` before submitting a new sale.

## Robustness

- A new STX replaces a partial payload. After ETX the parser consumes one raw LRC byte, including any control value. If that byte is STX, the parser also treats it as a possible next frame start. This handles both a bad LRC and a truncated frame whose calculated LRC happens to be STX. An invalid speculative candidate stays silent. The parser resumes scanning after an invalid or oversized candidate and retains at most 1,024 payload bytes plus framing state.
- Any chunking, including one byte at a time, produces the same frames. Arbitrary noise can itself contain a well-formed frame. The wire format cannot distinguish such a frame from one sent by the terminal, and its XOR checksum does not detect every multi-byte corruption. The result carries no transaction ID used by this client.
- Pass an optional `signal` to `startPayment`. A pre-aborted signal sends nothing. An in-flight abort, timeout, transport failure, or invalid result leaves the payment unknown. A result becomes authoritative only after its ACK write succeeds and the exchange completes. The parser can find later frames, while the payment client stops the uncertain exchange and discards late or duplicate replies on that connection.
- The client cancels its reader, aborts its writer, releases both locks, and closes the transport. If a connector resolves after cancellation, the client closes it without sending a payment. Even after `clearUnknown()`, new charge attempts return `busy` until pending acquisition or closure settles. Connectors must honor the signal and close the underlying port.

## Supervised CLI

Every invocation requires supervision confirmation and caps the amount at EUR 1.00. The JSON Lines log records fixed payment, mode and status labels. Use a private log path.

```sh
node ccv-twostep/cli.js --dry-run --amount 0.37 \
  --yes-i-am-supervising --log /path/to/private/ccv-dry-run.jsonl
```

For a supervised hardware session the CLI takes `--port <path>` in place of `--dry-run`. Every invocation starts a new sale. After an uncertain outcome, reconcile at the terminal before starting it again.

## Tests

```sh
npx vitest run ccv-twostep/tests --maxWorkers=2
```

The Vitest suite exhaustively checks decimal conversion and checks wire round trips with seeded amounts. For a full wire round trip of every supported amount, run `node ccv-twostep/tests/exhaustive-amounts.js` from the repository root.
