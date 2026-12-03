<!-- SPDX-License-Identifier: CC0-1.0 -->

# JSONPOS (Castles VEGA3000 family): framing, one payment, recovery

Interoperability note for the JSON-RPC till interface that Poplapay and Nexi publish for Castles VEGA3000 terminals (their JSONPOS API specification, https://poplapay.com/assets/jsonpos-api.pdf, and Nexi Digital Finland's Payment Card Core guide). Written in our own words from the public description. Status: **not verified on hardware**. It needs a provider-provisioned API key and the provider's payment application; whether any other deployment of the same hardware (for example one run by another provider) accepts it is unknown.

## 1. Transport and frame

TCP to the terminal, port **10001**. Each message on the text profile is:

```
8 ASCII hex digits (length of the JSON in bytes) | ':' | UTF-8 JSON object | LF (0A)
```

The colon and the line feed are outside the length. Send the hex in lowercase and accept either case. Parse by length across arbitrary read boundaries. There is no checksum, no STX/ETX and no single-byte ACK/NAK. Invalid framing or JSON makes the terminal close the connection, and a till should do the same: cap incoming JSON (the reference cap is 1 MiB) and give an incomplete frame a short limit (10 seconds).

## 2. Payment

JSON-RPC 2.0, method `Purchase`, a unique string `id`. In `params`: the provisioned `api_key`, a numeric `receipt_id`, a numeric `sequence_id`, `amount` as an integer in minor units (cents) and `currency` `EUR`. Persist the receipt and sequence numbers with the terminal's identity **before** sending: recovery needs them. Example for EUR 12.34 (146 bytes of JSON, 156 bytes on the wire; shown wrapped here, no spaces or newlines inside on the wire, final LF):

```
00000092:{"jsonrpc":"2.0","method":"Purchase","id":"demo-1","params":{"api_key":"EXAMPLE","receipt_id":123,"sequence_id":1,"amount":1234,"currency":"EUR"}}
```

## 3. Progress, keepalive and the result

`StatusEvent` messages report progress (for example `WAIT_CARD_IN`, `PROCESSING`, `WAIT_CARD_OUT`, `WAIT_POS`) and `PosMessage` carries display text for the cashier. Both are advisory: their wording and order can change. The terminal may send requests while a payment runs; answer `_Keepalive` with the incoming `id` and an empty result, and send your own keepalive (the publisher suggests allowing at least five seconds for a reply). A reply to `Abort` is not the payment result.

The outcome is the response to the `Purchase` (or to `Check`, below). Success is a result object with the amount, currency, a transaction identifier and a response code (`00` in the published example); call it successful only if the response matches your request and the amount and currency are equal. A negative outcome is a JSON-RPC error object, commonly with numeric code 1 and a `string_code` in its data (`CARD_REMOVED` is a published example). Stable codes for issuer decline and customer cancel were not found in the public description: treat unclassified errors as unresolved, and add explicit mappings only after they are established on the deployed application.

## 4. Lost reply, abort, cancel

If the reply to a `Purchase` is lost, reconnect to the same terminal and send `Check` with the original amount, currency, receipt and sequence numbers; a pending payment answers with `terminal_processing` true, so keep asking within a bounded policy (the reference sends up to three). A `Check` result of `UNKNOWN` stays unresolved, and a "transaction not found" answer alone does not prove that nothing was charged. Never replay the `Purchase`. `Abort` requests termination of the operation in progress and its reply can arrive after the payment has already completed: follow the sale through `Purchase` or `Check`. `Cancel` acts on an earlier purchase (matching amount, currency and terminal transaction id) before settlement and is not part of a first integration.

## 5. Still to confirm on hardware

Acceptance on the exact provisioned application and acquirer profile; the decline and cancel string codes; WebSocket transport details; whether any serial profile exists for these models (none was found).
