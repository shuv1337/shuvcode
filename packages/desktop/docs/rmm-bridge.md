# Remote support bridge protocol 1

The native desktop is the confirmation and connection client. The verified helper owns request inspection, atomic claim, key checks, signing, tunnel provisioning, bundle decryption and dismissal. The console only hands off two opaque identifiers in `shuvcode://rmm?request=<id>&tenant=<id>`. Each identifier is 1–128 ASCII letters, digits, underscores or hyphens.

## Installation

On Unix, install the operator-owned executable as `~/.local/bin/shuvrmm-cli` or `~/.cargo/bin/shuvrmm-cli` with mode 0700 or 0500. Each directory must be owned by the operator or root and deny group and other writes. Symlinks are rejected. Windows looks beside the desktop executable for `shuvrmm-cli.exe` with a valid LTC Authenticode chain, exact publisher subject, code signing EKU and Latitudes identity EKU.

## Proposed wire contract for the companion CLI

One verified process handles one request. Launch with `bridge --stdio --protocol 1`. Use one UTF-8 JSON object per line on stdin and stdout, at most 65,536 bytes including LF. All messages require integer `protocol` 1, string `type`, and the original `request_id` and `tenant_id`. Times are integer Unix seconds. Log nothing to stdout. Keep codes, tokens and key material out of diagnostics.

1. Desktop sends `inspect`. Inspection must leave the request unclaimed.
2. The helper sends `review` with the fields shown below. The review must identify the exact operation and scope the helper will sign. Expiry must be within 120 seconds. The helper verifies the device identity and reports any key change.
3. Desktop sends `confirm` with the displayed review fields after explicit approval. The helper must bind confirmation to its original inspection, recheck identity and expiration, and reject a changed request. The helper owns all opaque Track 1 material, including DeviceKeyBundle and SealedSecretsV1. Desktop ignores additional fields and never echoes them.
4. For a completed operation send `complete`. For a connection send `session` with a decrypted `bundle` and keep the process alive for the lease. The helper should release resources on `dismiss`, EOF or lease expiry. Closing the last owning tab, window or app, expiry and helper failure end the local connection. Desktop does not automatically retry a claim or a redemption.

Example inspection and response with illustrative timestamps and identifiers

```json
{"protocol":1,"type":"inspect","request_id":"R1","tenant_id":"T1"}
{"protocol":1,"type":"review","request_id":"R1","tenant_id":"T1","review":{"hostname":"LAB-01","action":"summon","scope":"observe","ttl_secs":900,"sas":"v2-ABCD-EFGH","device_key_changed":false,"expires_at":1800000100}}
```

The session bundle requires `url` (an exact HTTPS origin of the form `https://<label>.tunnel.latitudes.dev` or `https://shuvcode.<label>.tunnel.latitudes.dev`, where `<label>` is one lowercase DNS label), `tls_leaf_spki_sha256` (64 hex characters), `pairing_code` (16–64 characters from the identifier alphabet) and `expires_at` (future, within the approved duration and four hours). The helper and endpoint enforce the code's 60-second, single-use lifetime. Redemption goes directly to that origin without redirects or a proxy. HTTP, SSE and WebSockets require both built-in WebPKI trust and the leaf SPKI pin.
