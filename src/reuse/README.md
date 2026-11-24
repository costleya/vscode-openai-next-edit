# Typed-prefix completion reuse

`reuseCompletion` advances a completed insertion to the snapshot after matching typing. Offsets are UTF-16 code units. The returned candidate carries the exact untyped text and a zero-width range at the new cursor. Applying it to the new snapshot produces the same document as accepting the original insertion, including any existing suffix.

## Local timing

In a historical November 4 measurement on arm64 macOS with Node.js 24.21.0, a warmed in-process run of 3,000 calls per size produced these timings. Each call matched four UTF-16 code units of a multiline suggestion at the middle of a prebuilt document with an existing suffix and checked the returned remainder. These figures have not been remeasured for the current lifecycle interface.

| Document size (UTF-16 code units) |    Median |       p95 |
| --------------------------------: | --------: | --------: |
|                             8,192 |   2.83 µs |   3.04 µs |
|                           131,072 |  40.75 µs |  45.29 µs |
|                         1,048,576 | 330.29 µs | 367.08 µs |

These synthetic timings cover local validation and remainder construction. Snapshot capture, event handling, network inference, and editor paint are outside the measurement.
