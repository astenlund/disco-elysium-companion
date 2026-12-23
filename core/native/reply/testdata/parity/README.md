# Core-reply parity data

`corpus.json` holds synthetic core replies, never game data. Each entry names a core `operation`, the command's `exitCode`, `stdout` and `stderr`, and `envelope`, which is true when the entry exercises only the runtime's envelope rules (how the exit code pairs with the two streams, the stream bounds and the failure line's framing). `vectors.json` holds one vector per corpus entry, in the same order and under the same `name`. A vector's `reply` is the document that `Validate` must return for the entry, or `null` when `Validate` must refuse it.

`TestValidateMatchesConvertCoreReplyVectors` in `parity_test.go` requires `Validate` to return each vector's reply, or to refuse the entry when the reply is `null`.

The vectors that existed when the core-reply slice of the Go native helper shipped were produced by `Convert-CoreReply`, the PowerShell validator that the slice removed. Changing one of those vectors is a format migration, which needs its own decision, as the Go native helper design says.

## Adding a corpus entry

Add an entry when the core gets a new failure reason, warning code, record kind or other admitted value. The removed validator does not know such an addition, so its vector comes from `Validate` itself:

1. Add the value where the core defines it. The package `reply` defines the operations, classes and reasons. It reads the warning codes from the package `warnings` and the record kinds from the package `records`.
2. Append the entry to `corpus.json`.
3. Produce its reply by calling `Validate` on the entry, for example from a temporary test that prints the result, and append `{"name": ..., "reply": ...}` to `vectors.json`, writing `null` as the reply when `Validate` refuses the entry. Compare the reply with the design by hand, because no second implementation checks it.
4. Delete the temporary test, and run the parity test.
5. Renew the pins of both images as the [Native programs section of the runtime README](../../../../../runtime/README.md#native-programs) describes, because both programs contain the package `reply`. Files under `testdata` are not part of the pins.
