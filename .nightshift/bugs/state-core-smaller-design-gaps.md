# Smaller gaps between the state core and its design

Three reviewers found these gaps on 2026-12-23, during Nightshift run 38b74d11-e3c4-49b0-a1cc-e14ea069dce0, when they compared sections 6 to 11 of the [state extraction design](../features/state-extraction.md) with the Go core. The design asks for one behavior, and the core does something else. All eight are minor: they are rare or concern the wording of an error.

## Confirmed in the Go code

1. A digest and a diff may each be nested 64 levels deep. The design limits a digest to 62 levels and a diff to 63, so that the diff and the envelope around it always fit. The digest of the Disco Elysium adapter has a fixed shape, so only another adapter could reach the limit.
2. The mapper does not count the rows of the vendored files. The design asks for exactly 24 skill entries and 21 reputation rows. An unused extra row passes.
3. A missing or repeated skill in a save fails with a general message. The design asks for a message that names the skill.
4. `diff` prints `run-update-companion-state` when it needs an update, which is close to the name of the retired script. The design asks for a message that names `companion-core update`.

## Reported but not checked

Confirm each of these before a fix.

5. The reader of a diff accepts a session change whose two ends are equal. Only the producer refuses it.
6. With several adapter folders or none, the error does not list the candidates and does not say what to install. An empty adapter name counts as omitted, where the design refuses it.
7. A diagnostic that is too long becomes an unknown outcome. The design asks the core to drop optional details first.
8. The cleanup of old work files stays silent when it cannot open a lease for another reason than access rights. The design asks for a warning. It also asks for a warning about unreadable metadata, which the present code never reads separately.

## Status

Settled on 2026-12-24 and archived in [`BUGS_HISTORY.md`](../BUGS_HISTORY.md). The sections above describe the state before that. A look at the code confirmed the four gaps that were reported but not checked.

- **The code changed** for the depth of a digest and a diff, the remedy that `diff` prints, a session change with equal ends, an empty adapter name, and a lease that the cleanup cannot open.
- **The design text changed** for the rows of the vendored files, the message for a missing or repeated skill, the list of candidate adapters, a diagnostic that is too long, and the metadata that the cleanup reads. It now describes what the core does.
