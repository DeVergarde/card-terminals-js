<!-- SPDX-License-Identifier: CC0-1.0 -->

# OPI-NL: framing, one payment, recovery

Interoperability note for a till that talks OPI-NL (the Dutch profile of the Open Payment Initiative, XML messages in the NRF IXRetail namespace) to a CCV-type payment terminal. Written in our own words. Status: the message layout and the TCP framing match what CCV's public terminal manuals describe and what we observed from a real terminal's own OPI client; the serial envelope and several behaviours come from interoperability research and are **not verified on hardware**. Anything marked *unverified* needs a passive capture on the target terminal first.

## 1. Ports and sockets (TCP)

Terminal defaults (configurable): the terminal listens for the till's payment requests on **4100**; the till listens for the terminal's device messages (display and receipt output) on **4102**. Some terminal families also list an admin listener on 4101 and an admin callback on 4103. Acquirer traffic, terminal management and logging are separate and not part of the till link. Which socket mode a given terminal accepts (two sockets, or one socket carrying both directions) is *unverified* per unit: start with two sockets and bind the till's listener **before** starting a payment.

## 2. Classic frame (TCP)

```
u32be(N) | N bytes of XML
```

N counts the XML bytes only (not the four prefix bytes). The XML is UTF-8, without a byte order mark. There is no delimiter, no checksum and no extra acknowledgement packet; read the four-byte prefix completely, then exactly N bytes, across arbitrary read boundaries. Reject a length above a sane cap (the reference cap is 1 MiB). After a framing error close the connection: a length-prefixed stream has no marker to resynchronise on.

## 3. Extended frame (serial and single-stream use)

```
FF FA 00 | channel | u32be(N) | N bytes of XML | CRC-16 (big-endian)
```

Channel: `01` service (till to terminal), `02` device reply (till to terminal), `03` a till-originated device request, `06` "connection" (purpose unknown; no traffic in a normal payment). The CRC is CRC-16/IBM-3740 (also called CCITT-FALSE): polynomial 0x1021, initial value 0xFFFF, no reflection, no final XOR, computed over every byte from the first `FF` through the last XML byte. Check value for the ASCII text `123456789`: `0x29B1`. Line settings in the client software this was seen in: 115200 baud, 8 data bits, no parity, 1 stop bit, no handshake, DTR and RTS off. Public CCV service manuals for two terminal families confirm that OPI can be switched from Ethernet to RS-232; they do not give byte framing or a CRC, so the envelope above is *unverified* on hardware and no independent public source for it was found.

**Receiver rules (ours, stricter than the client this was seen in).** That client assumed an aligned stream: it did not search for the marker, did not check the incoming CRC, had no length cap and no timeouts, so junk or a mid-stream start could misalign it for good. A receiver here must instead: (1) search for `FF FA 00` followed by a known channel; (2) enforce a maximum length (reject before allocating) and a frame deadline; (3) accept a candidate only after the full header, the bounded payload and the CRC all validate (and the XML parses); (4) on any failure drop **one** byte and search again, so a false marker never swallows the real frame behind it; (5) never ACK, NAK or resend at this level (the envelope has no acknowledgement, sequence number or retransmission); (6) keep the payment in an *unknown* state on silence or corruption and recover it at the terminal (section 7), never by resending the request.

**Channels in one payment (till view).** The till sends the `CardPayment` on `01` and keeps reading; there is no separate link receipt. The terminal's device requests are expected on `02` and are answered on `02` on the same stream; the final `CardServiceResponse` is expected on `01`. The inbound channel numbers are *inferred*; match messages by XML type and request ID, not by channel alone. One reader loop handles both message kinds in arrival order, and a device request can arrive while the service reply is still outstanding. Whether the terminal accepts this envelope, and the exact order of events, need a passive capture from a working serial till.

## 4. One EUR payment

Request (the line break before `xmlns` is a single space on the wire; LF line ends, no trailing newline; 322 bytes):

```xml
<?xml version="1.0" encoding="utf-8"?>
<CardServiceRequest WorkstationID="POS" RequestID="123" RequestType="CardPayment" xmlns="http://www.nrf-arts.org/IXRetail/namespace">
  <POSdata>
    <POSTimeStamp>2026-01-01T12:00:00</POSTimeStamp>
  </POSdata>
  <TotalAmount Currency="EUR">12.34</TotalAmount>
</CardServiceRequest>
```

Classic frame: `00 00 01 42` followed by those 322 bytes. Extended frame on the service channel: `FF FA 00 01 00 00 01 42`, the same XML, then CRC `28 0B`. Use a unique numeric `RequestID` per operation and the till's current time. The amount is decimal euros built from integer cents (never floating point). If the terminal's profile needs an advertised callback address, add a `DeviceChannel` element before `POSdata` with `Host` and `PortNumber`, then recompute the length and CRC. Whether a `Login` is required first on a given terminal is *unverified*.

## 5. While the payment runs

The terminal sends `DeviceRequest` messages (cashier and customer display text, and receipt or journal output). Answer each on the same connection with a `DeviceResponse` that echoes `RequestID`, `RequestType` and `WorkstationID` (and any routing identifiers), echoes each `OutDeviceTarget`, and gives each an `OutResult`; `OverallResult` says how the till handled the request. Acknowledge a printer or journal output only after your own sink has accepted it: an unanswered receipt request can leave the terminal wanting a reprint before it takes the next payment. Display text is advisory and varies by application; never log it or any card or authorisation field. The payment stays pending until the correlated `CardServiceResponse` arrives.

## 6. Result and what counts as success

The `CardServiceResponse` carries `RequestID`, `WorkstationID`, `RequestType` and `OverallResult`; a tender section may carry `TotalAmount` with `Currency`, authorisation data and error codes. A till should call a payment **successful** only when `OverallResult` is `Success`, the request ID and workstation match, and the amount and currency equal what it asked for. `Aborted` is cancelled. `Failure` is unsuccessful. `FormatError`, `ParsingError`, `MissingMandatoryData` and `ValidationError` are request errors. `Busy`, `PartialFailure`, `DeviceUnavailable`, `TimedOut` and anything unexpected are **unknown**: reconcile before charging again. A till-side wait of 90 seconds per operation was seen in common client software; terminal-side timing and retention are *unverified*.

## 7. Lost result, abort, reprint

If the final result is missing, keep the original workstation, request ID and amount. Open a **new** operation with a fresh ID and ask for `RepeatLastMessage`; trust the answer only if it echoes the original request ID, type and result in its original-header section. A missing or unrelated record leaves the payment unknown. Never resend the original `CardPayment`. `AbortRequest` asks the terminal to stop a payment in progress and is sent on another connection; keep waiting for, or recover, the original result, because the abort reply is not the payment result. `GetStatus` asks whether the terminal is available and is separate from recovery. A reversal acts on an earlier financial transaction and is not part of a first till integration.

## 8. Still to confirm on hardware

Socket mode and ports per unit; whether the serial envelope is accepted and which line settings apply; whether a login is needed; terminal-side timing and how long a lost result is remembered; decline and cancel result details; cable, pinout and power on the serial jack of the terminal's dock (use only the provider's cable).
