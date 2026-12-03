<!-- SPDX-License-Identifier: ISC -->

# OPI terminal client

Import `createClient` from `opi/index.js`. The client and its protocol modules use ES2022 and the host's Web Streams, text codecs, abort signals and timers. Node 22 supplies those APIs. The guest SDK supplies the same APIs and the socket hooks. Use one client per terminal and workstation.

```js
import { createClient } from "./opi/index.js";
import { connect, createListener } from "./opi/adapters/node.js";

const client = createClient({
	connect,
	listen: createListener({
		bind: "127.0.0.1",
		allowAddresses: ["127.0.0.1"],
	}),
	terminal: { host: "127.0.0.1", port: 4100, returnPort: 4102 },
	workstationId: "demo-pos",
	amountCapMinor: 100,
	allow: ["Login", "Logoff", "CardPayment", "RepeatLastMessage"],
});

try {
	const login = await client.login();
	if (login.status === "ok") {
		// In a till, persist this intent before calling pay.
		const result = await client.pay({
			requestId: "demo-sale-1",
			amountMinor: 37,
			currency: "EUR",
		});
		// Post only a matched approval, using a unique journal key for the intent.
	}
} finally {
	await client.close();
}
```

## Sockets and the plugin

- Inject `connect({ hostname, port }, { secureTransport, allowHalfOpen })`. It returns a socket immediately with `readable` and `writable` byte streams, `opened` and `closed` promises, and `close()`. The client requests plain TCP and opens one request connection per exchange.
- For dual socket, declare the inbound TCP listener in the plugin manifest and approve it on the device. Configure source-address filtering there. The SDK calls the plugin's `connect(socket, env, ctx)` handler with the same socket shape. Pass the approved connection to `client.connect(socket)`. Hosts may expose the sender as `socket.remoteAddress` and `socket.remotePort`. The core assumes that the host or adapter has already enforced the source allow-list and closes idle or unexpected connections.
- For Node, `createListener({ bind, allowAddresses })` returns the optional `listen({ port }, handler)` injection. It binds a concrete local IP, checks the sender IP before invoking the handler, and resolves to an object with `close()`. Configure `terminal.mode: 'single'` and omit `listen` to acknowledge device messages on the request socket.
- The guest plugin imports the same source, passes in the SDK's outbound `connect`, and includes `connect(socket) { return client.connect(socket); }` in its exported handlers. Approve only the required terminal destination and listener in the host. Include the core JavaScript modules in the plugin bundle and supply the SDK that implements the TCP hooks. The Node adapter is for the Node process.

## Serial mode

Serial mode is implemented from a specification of the framing; not verified on hardware.

```js
import { createClient } from "./opi/index.js";
import { createSerialConnector } from "./opi/adapters/node.js";

const client = createClient({
	connect: createSerialConnector("/path/to/serial-port"),
	terminal: { mode: "serial", serial: { maxLength: 1024 * 1024, frameMs: 5000 } },
	workstationId: "demo-pos",
	amountCapMinor: 100,
});
```

Omit the TCP listener. The Node connector loads the optional `serialport` library on open and uses 115200 baud, 8N1, no flow control, with DTR and RTS off. An injected connector receives `{ type }` and returns the same byte streams, `opened` promise and `close()` as the TCP connector. Each operation opens a fresh transport. Use the operation type to route `AbortRequest` to an independent connection if your terminal provides one. Each Node connector owns one serial path and rejects overlapping operations on that path.

Service requests use channel `01`. Device requests share the stream and can arrive while a payment is pending. Device responses use channel `02`. If a terminal uses extra routing identifiers, list their attribute names in `terminal.serial.routingAttributes` to echo valid identifier values. The client correlates final responses by XML type and request ID and verifies the workstation and payment details. Inbound channel assignments are inferred.

The decoder scans for `FF FA 00` and a known channel (`01`, `02`, `03`, or `06`). It checks the big-endian XML length against the cap before buffering a candidate body, validates its big-endian CRC-16/IBM-3740 over the header and XML, and parses the XML before accepting a frame. Each candidate has a deadline starting at the known channel byte. After a failed candidate, scanning resumes one byte after its start. The decoder sends no link acknowledgements or retransmissions. Set `terminal.serial.timer` to inject `{ set(callback, ms), clear(handle) }` for frame timing.

Silence or corruption without a correlated result leaves the payment unknown. Serial recovery sends `RepeatLastMessage` with a fresh request ID on a new connection and requires a matching original payment header. It never repeats `CardPayment`. Serial payment results use `aborted` for `Aborted`, `failed` for `Failure` and `request-error` for the specified request errors. Ambiguous results such as `Busy` and `TimedOut` require recovery.

## Requests and outcomes

- `login()` and `logoff()` send session service messages. `totals()` sends non-closing reconciliation and returns typed amounts when present. `status()` reports local session activity and whether an outcome remains unresolved. It performs no network operation. Terminal diagnosis may trigger transaction cleanup and is outside the allow-list.
- `pay({ amountMinor, currency, requestId })` uses positive integer minor units with two decimal places on the wire. Request IDs use up to 48 ASCII letters, digits, dots, underscores or hyphens. The client reserves IDs beginning with `svc-` for service exchanges. An approval requires the returned request type, workstation ID, request ID, amount and currency to match. The client recognizes explicit decline, cancellation, busy and timeout codes. Generic card failure is ambiguous.
- `abort()` sends an abort on a separate socket once the payment request is written. The payment's final response remains authoritative. `reverse({ requestId })` uses the reference captured on an approved payment. `reverse({ reference })` accepts a persisted reference with `TerminalID`, `TerminalBatch`, `STAN` and `TimeStamp`. An ambiguous reversal blocks further charge and reversal attempts in the instance and requires terminal or journal reconciliation.
- A repeat or concurrent call with the same request ID and amount shares the existing result. A conflicting amount or currency yields `conflict`. This cache lives in the client. A durable till must persist the intent before sending, resume unresolved intents with `recover(intent)` across restarts, and post exactly once using the request ID.
- On a lost or unusable payment response the client attempts one explicit `RepeatLastMessage`, subject to the allow-list. TCP uses the original ID. A usable original response resolves the payment. When neither exchange establishes the result, the client returns `unknown`, with `reason: 'timeout'` if a deadline elapsed. It blocks other payment IDs until explicit recovery succeeds or staff reconcile separately. An explicit terminal timeout can also yield `timeout` when repeat is disabled. Neither result authorizes a new charge.
- `onOutput({ target, lines })` handles display or print output. Each line contains `text` and `paperCut`. Return `true` after delivery. Missing or failed output handlers produce `DeviceUnavailable`. Keep output on a protected display or printer. Device messages contain free-form text even after long digit runs are masked. For live use, ensure the terminal or the supervised output path can produce the required receipt.
- `timeouts` values are milliseconds. Defaults are 90,000 for services, 330,000 for payment, 5,000 for recovery and 30,000 for a return connection. Keep a client alive while a payment is in flight.

## Security

Use a dedicated payment segment. Restrict terminal TCP 4100 to the till or tunnel endpoint and restrict TCP 4102 on the till to the terminal or tunnel endpoint. Plain OPI TCP provides no authentication or encryption. Match final results before posting and reconcile the journal against the terminal's day totals.

The allow-list can narrow the built-in set. Initialization, configuration, updates, closing reconciliation and requests for full card numbers are excluded. The bounded XML parser accepts UTF-8 and rejects DTDs, entity references and other encodings. The TCP frame limit is 64 KiB, XML depth is capped at 24 and XML element count at 2,048. Responses expose typed results and an optional narrow reversal reference. Logs contain fixed operation and status values. Raw XML, card fields, device text and reversal references stay out of logs.

## Robustness

- A newly opened connection starts at the four-byte big-endian length. A zero or oversized length, partial frame at EOF, invalid UTF-8, or malformed or unsupported XML ends the exchange and closes the connection. The parser buffers at most one 64 KiB body plus its four-byte header, independently of how the transport splits frames.
- Pass an optional `signal` to `pay` or `recover` to cancel the local exchange. `abort()` separately sends the terminal's abort request when the original exchange is awaiting a reply. Cancellation and framing failures release stream locks and close the socket. Automatic recovery, when enabled, opens a separate connection for `RepeatLastMessage` and verifies the original ID and payment details.
- A reply arriving on a closed socket cannot change an `unknown` already returned. Resolve it through explicit `recover(intent)` or reconcile externally and call `clearUnknown()` before sending a different payment ID. Clearing the block preserves the cached outcome for the old ID.

## Supervised terminal test

Run the simulated sale and reversal first. The CLI requires supervision confirmation on every invocation and caps sales at 100 minor units in EUR.

```sh
node opi/cli.js --dry-run --amount-minor 37 --currency EUR \
  --yes-i-am-supervising --reverse --log /path/to/private/opi-dry-run.jsonl
```

Use the terminal's local receipt facility for the live CLI, which has no external print or display sink. Use a private log path. The CLI starts a new sale every time. After any uncertain outcome, reconcile the previous sale before starting the CLI again.

The supervising operator runs the SSH forwards from the laptop on the terminal network. Replace the bracketed values with the approved endpoints.

```sh
ssh -N -o ExitOnForwardFailure=yes \
  -R 127.0.0.1:4100:<terminal-ip>:4100 \
  -L <laptop-wired-ip>:4102:127.0.0.1:4102 \
  <ssh-user>@<box>
```

The terminal's POS callback destination must be the laptop's wired IP on port 4102. The POS process on the box connects to `127.0.0.1:4100`, binds its return listener to `127.0.0.1:4102`, and sees the SSH-forwarded sender as `127.0.0.1`. Confirm reachability from the laptop first with a connect-only TCP check. Run the CLI as an unprivileged user on the box. Use a supervised test card and amount. The optional `--reverse` sends a reversal of the approved sale within the same invocation.

```sh
node opi/cli.js --host 127.0.0.1 --port 4100 --return-port 4102 \
  --bind 127.0.0.1 --amount-minor 1 --currency EUR \
  --yes-i-am-supervising --log /path/to/private/opi-live.jsonl
```

For the serial CLI, use `--serial <path>` in place of the network options. The supervision flag, EUR cap and private log apply in both modes.

Confirm on the real device which setting controls the POS destination, when it opens and closes the return channel, and which reference fields the firmware needs for reversal. Check framing, encodings, namespaces, request-ID format, payment and result names, receipt routing and recovery semantics. The fake exercises the implemented wire format. Firmware behavior remains to be verified.

## Tests

```sh
npx vitest run opi/tests --maxWorkers=2
```
