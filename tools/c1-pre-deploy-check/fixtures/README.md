# Fixtures for `check.test.mjs`

Desensitized live captures from the T03 evidence set
(`FL-ENGINEERING-CLOSURE-001/t03-raw/`), plus the approved candidate bundle.
They exist so the suite runs in the submitted state (GitHub CI) instead of
only on the author's machine.

| File | Source | Notes |
|---|---|---|
| `t03-02-settings.json` | T03 raw capture, worker settings | Byte-identical to the capture (SHA `5fea47f9…`) |
| `t03-03-deployments.json` | T03 raw capture, deployments list | `author_email` redacted (9×) |
| `t03-14-version-e5aa6718.json` | T03 raw capture, candidate version detail | `author_email` redacted (1×, `result.metadata`) |
| `t03-11-version-7bec79b6.json` | T03 raw capture, production version detail | `author_email` redacted (1×, `result.metadata`) |
| `worker-build-only.js` | Approved candidate bundle, 141,469 B | SHA-256 `bee717020189bd400b0866e593e360cf2bab28187d50a22b4ea610fa516e1574` (byte-identical to the T03 evidence bundle) |

Desensitization: every `author_email` value (`gccltd.co2026@gmail.com`) was
replaced with `redacted@example.invalid`. No check reads `author_email`, and
no other field was changed. The captures contain no credential values: the
two `secret_text` bindings (`C1_SOURCE_TRANSPORT_KEY`,
`C1_WRITER_PRIVATE_KEY`) carry name and type only — the Cloudflare API
returns no value for them.

To run the suite against an external evidence tree instead, set
`C1_CHECK_FIXTURES` (directory holding the four JSON captures) and/or
`C1_CHECK_BUNDLE` (path to the bundle file).
