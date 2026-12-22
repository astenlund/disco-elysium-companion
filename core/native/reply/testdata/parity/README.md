# Core-reply parity data

`corpus.json` holds synthetic core replies, never game data. Each entry names a core `operation`, the entry script's `exitCode`, `stdout` and `stderr`, and `envelope`, which is true when the entry exercises only the runtime's envelope rules (how the exit code pairs with the two streams, the stream bounds and the failure line's framing). `vectors.json` holds one vector per corpus entry, in the same order and under the same `name`. A vector's `reply` is the document that `Validate` must return for the entry, or `null` when `Validate` must refuse it.

Two tests read these files:

- `TestValidateMatchesConvertCoreReplyVectors` in `parity_test.go` requires `Validate` to return each vector's reply, or to refuse the entry when the reply is `null`.
- `runtime/test/core-reply-drift.test.ts` runs the core's own PowerShell readers over every corpus entry whose `envelope` is false, through `runtime/test/fixtures/Invoke-CoreReplyOracle.ps1`, and requires the helper's decision, `class`, `reason` and `data` to match the reader's. It also fails when the corpus does not exercise an entry of a core registry that the grammar reads.

The vectors that existed when the core-reply slice of the Go native helper shipped were produced by `Convert-CoreReply`, the PowerShell validator that the slice removed. Changing one of those vectors is a format migration, which needs its own decision, as the Go native helper design says.

## Adding a corpus entry

The drift test asks for a new entry when the core adds a registry entry, such as a new reason, warning code or admitted value. The removed validator does not know such an addition, so a new entry takes its vector from the Go service instead:

1. Update the Go port in `reader.go`, `diagnostic.go` and `registry.go` to match the core change.
2. Append the entry to `corpus.json`.
3. Produce its reply by calling `Validate` on the entry, for example from a temporary test that prints the result, and append `{"name": ..., "reply": ...}` to `vectors.json`, writing `null` as the reply when `Validate` refuses the entry.
4. Delete the temporary test, then re-pin the helper image as the [Native helper section of the runtime README](../../../../../runtime/README.md#native-helper) describes. The drift test runs the pinned image, and it refuses with `sourceMismatch` before comparing anything while any helper `.go` source differs from the pins, so the step 1 edits need a re-pin first. Files under `testdata` are not part of the pins.
5. Run the drift test, and run the parity test in the contained Go environment that the same section describes. Keep the vector only when the drift test passes, since its pass shows that the core's readers reach the same decision, `class`, `reason` and `data` as the service.

The drift test does not check two parts of a vector, so review them by hand against the Go native helper design:

- A vector's `coreReplyVersion` and `targetIdentitySha256`, which the drift test does not compare.
- A whole entry whose `envelope` is true, which the drift test skips.
