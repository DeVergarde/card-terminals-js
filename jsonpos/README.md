<!-- SPDX-License-Identifier: ISC -->

# JSONPOS for Castles VEGA3000

Status: implemented from a published specification and checked against synthetic fixtures; not verified on hardware. Requires a provisioned API key and the provider's payment application.

```js
import { createClient } from "./jsonpos/client.js";
import { syntheticTerminal } from "./jsonpos/synthetic-terminal.js";

const terminal = syntheticTerminal({ scenario: "approve" });
const client = createClient({
	connect: terminal.connect,
	terminalId: "test-terminal",
	// Synthetic example. A live integration must durably store these fields.
	async persist({ receiptId, sequenceId, terminalId }) {},
});
const sale = { amount: "0.37", currency: "EUR", receiptId: 123, sequenceId: 1 };
const result = await client.startPayment({ ...sale, apiKey: "synthetic" });
```

Pass a decimal string as `amount` or a positive safe integer as `amountCents`. Use numeric receipt and sequence IDs. The client awaits `persist` before connecting and writing the purchase. Retain the original amount and currency with the stored reference for recovery. Results include `status` (`success`, `failed` or `unknown`), a raw `code` when available (`null` otherwise) and a local `reason` when applicable. Optional `declineCodes` and `cancelCodes` arrays configure recognized failure strings. `onEvent` receives advisory `StatusEvent` and `PosMessage` messages.

## Transport

Inject `connect({ signal })` returning `{ readable, writable, close }` with Web Streams carrying `Uint8Array` chunks. Honor the signal during acquisition. A disconnect should end or error the streams. `close(error)` must release the connection and settle pending I/O. It receives a `FramingError` on invalid or incomplete framing. The client releases its locks and initiates closure on every exit.

The optional Node adapter exports `createTcpConnector({ host, port, localAddress, localPort })`. It defaults to TCP port 10001 and supports cancellation during connection, including when a local bind is requested.

## Payment and recovery

1. **Idle → active.** Persist the reference, open the connection and send `Purchase` once. One operation can run at a time. An overlapping call returns `unknown` with reason `in-flight`.
2. **Active → resolved.** A correlated approval (`response_code: "00"`) must include a `transaction_id` and match the original amount and currency. `CARD_REMOVED` and configured decline or cancel strings resolve as failures. The client answers terminal keepalives and sends its own every five seconds with a five-second reply deadline. `abort()` sends `Abort` during an active purchase once its connection is open. The purchase response remains authoritative.
3. **Active → unresolved.** A lost or ambiguous reply leaves the client blocked from starting another purchase. Use `client.recover(sale)` against the same terminal with the original reference. Recovery also accepts an integer in minor units as `amount`. It reconnects for each of up to three `Check` attempts. Pending, `UNKNOWN` and transaction-not-found replies leave the outcome unresolved. Recovery never sends `Purchase`.
4. **Unresolved → idle.** An authoritative recovery result unblocks purchases. After external reconciliation, the caller can explicitly use `client.clearUnknown()` to reset the local block. To recover after a restart, call `recover` with the persisted reference before starting another purchase.

The default deadlines are 180 seconds for a purchase, 10 seconds for each Check and 10 seconds for an incomplete frame. Supply `timeouts.payment` and `timeouts.check` in milliseconds to change the operation deadlines. The optional `timers` object provides `setTimeout` and `clearTimeout`.

## Supervised CLI

Every invocation requires a supervision confirmation and caps the amount at EUR 1.00. The private JSON Lines log records payment references and status. It omits wire payloads, API keys, card data and authorisation fields.

```sh
node jsonpos/cli.js --dry-run --amount 0.37 \
  --yes-i-am-supervising --log /path/to/private/jsonpos-dry-run.jsonl
```

For a supervised device session, supply `--host`, `--receipt-id` and `--sequence-id` in place of `--dry-run` and provide the provisioned key via `JSONPOS_API_KEY`. Each invocation starts a new sale. Reconcile an uncertain outcome before running another purchase.

## Tests

The synthetic terminal scripts approvals, declines, card removal, advisory events and keepalives, lost replies, recovery replies, framing garbage and byte-level disconnects. Use `scenario` for the purchase and `checks` for the sequence of recovery replies.

Run `vitest run --maxWorkers=2` and add `--coverage` to enforce 100% coverage in the JSONPOS source files.
