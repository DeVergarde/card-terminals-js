<!-- SPDX-License-Identifier: ISC -->

# card-terminals-js

Local card-terminal clients in plain JavaScript: send a payment amount to a terminal and read the final status. No framework or platform dependencies: Web APIs (Web Streams, `AbortSignal`, `TextEncoder`), injected byte-stream transports, and Node only for the optional adapters and the tests. Each adapter sits behind the same payments contract (start a payment with amount, currency and reference; result `success`, `failed`, `busy` or `unknown`; recovery of an `unknown` payment at the terminal before any new charge). Transports are injected as a pair of `readable` and `writable` byte streams, so the same client runs over a TCP socket, a Web Serial port, or a test fake. Cloud payment providers are out of scope.

**Licence:** ISC (see `LICENSE`). Specification notes in `docs/` are dedicated under CC0 1.0. A file taken from an ISC-licensed base keeps its own notice (per-file SPDX headers).

## Status

| Adapter | Terminals | Transport | Status |
|---|---|---|---|
| `opi/` | terminals speaking OPI-NL (for example CCV A920/A77, VX820 ITS) | TCP dual socket (4100/4102) and extended serial | TCP tested against a synthetic terminal. Serial implemented from a specification of the framing; not verified on hardware |
| `ccv-twostep/` | CCV Duo Base A80/A35 two-step till link | serial (9600 baud, 7E1) | implemented from interoperability research and checked against synthetic fixtures; **not verified on hardware** |
| `jsonpos/` | Castles VEGA3000 family with a provisioned JSONPOS application | TCP 10001, JSON-RPC with length-prefixed text frames | implemented from a published specification and checked against a synthetic terminal; **not verified on hardware**; needs a provider-provisioned API key |

Specification notes in `docs/` (CC0): `ccv-two-step-rs232.pdf`, `opi-nl-framing.md` (classic and serial frames, one payment, recovery) and `jsonpos-castles.md`. Not planned until the terminal provider confirms an interface: a Castles semi-integrated adapter.

All adapters are covered 100% (lines, branches, functions, statements; enforced per file by the test configuration) and tested against seeded fuzz input, mid-stream joins and disconnects at every byte; see each adapter's README for what is and is not guaranteed.

## Maintenance

This library exists for the card-terminal needs of the project that uses it, and is maintained to that extent. It is not published to npm and is not meant as a general community package: use it by pinning a release tag or commit from git (for example `github:DeVergarde/card-terminals-js#v0.1.0`). Issues and pull requests are welcome, but there is no support or release-schedule promise.

## How the specifications were obtained

Protocol facts here come from public documentation, from interoperability research and from our own observations of our own devices, written in our own words. We do not copy vendor documents, tables or code, and nothing here depends on a confidentiality agreement. Facts that are not publicly corroborated are marked as such in each adapter's README and in `docs/`. If something here is wrong or should not be published, open an issue.

## Safety

- No real card payments in tests. Real-terminal tests are supervised, observe-only first, with a hard amount cap.
- Terminals belong on their own isolated network or cable. OPI has no authentication or encryption.
- Use only the provider's own cable for serial links; some terminal serial jacks carry power.
- Card data, PAN and EMV tags are never stored or logged by these adapters.

## Development

This project was developed with AI assistance (Claude and Codex) under human direction and review. Everything here is covered by the test suite described above; nothing has been verified on real terminals yet.
