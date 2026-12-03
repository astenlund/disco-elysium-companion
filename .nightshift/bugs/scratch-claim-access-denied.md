# Scratch claim access denied on fresh trees

Tracked from Nightshift run 5dcd8c2a-3867-414e-ae89-03b3194d7c1a on 2026-11-20, by the user's triage decision.

## Recorded evidence

During the run, the `Removal` group of `core/tests/Test-ScratchCleanup.ps1` began failing intermittently. `[System.IO.Directory]::Move` in `Remove-StaleScratchRoot` (`core/tests/TestSupport.psm1`), claiming a directory tree the group had just built under `.tmp`, failed with "Access to the path ... is denied". When the claim fails that way, the group's stub removal never runs, so other runs failed on a later assertion such as "A tree no attempt removes is attempted exactly three times. Expected '3', actual '0'". Running the group alone failed 1 of 3 times.

The base versions of `TestSupport.psm1` and `Test-ScratchCleanup.ps1` (commit `a19e9ff`), run in a private tree under `.tmp`, failed the same way in 4 of 5 runs. So the run's change did not cause it. Earlier the same day the full harness had passed repeatedly, which points to something in the environment that briefly holds newly created files, for example an antivirus or indexer scan. That holder was not identified. The run's recorded full-harness check passed on a retry.

## Investigation on 2026-12-03

The failure did not reproduce. The `Removal` group passed 46 sequential runs and 40 further runs in four concurrent loops, with `TestSupport.psm1` and `Test-ScratchCleanup.ps1` unchanged since the failing run.

A probe established the mechanism. While any file beneath a directory is open, `[System.IO.Directory]::Move` of that directory fails with "Access to the path ... is denied" (result `0x80070005`), even when the open handle shares reading, writing and deletion. A program that briefly opens a newly written file, as a scanner or an indexer does, can therefore make the claim fail exactly as recorded. The rename of a single file behaves differently: a handle that does not share deletion makes `[System.IO.File]::Move` fail with a sharing violation (result `0x80070020`), and a handle that shares deletion does not block the rename.

The holder was not identified. Microsoft Defender is not it, because its exclusion list holds `C:\Git` as a folder exclusion. The Windows Search indexer is unlikely, because `.tmp` carries the not-content-indexed attribute. A JetBrains IDE with the project open would index `.tmp`, because the project's `.idea` module excludes no folder, but `.idea/workspace.xml` had not been written since 2026-09-02. No FreeFileSync process or scheduled task was found.

## Follow-up

First identify the holder, for example with a handle trace while the group runs. Then decide whether directory claims should retry a transient access-denied rename within a short bound, or whether the tests should wait for such scans to settle. A retry must not turn a real refusal into a silent skip: per the stale-sweep rule, an entry that cannot be claimed fails the sweep.

## Status

Fixed on 2026-12-03 and archived in [`BUGS_HISTORY.md`](../BUGS_HISTORY.md). Instead of waiting for the holder to be identified, the user chose on 2026-12-03 to make the claims tolerate any brief holder. `Move-ScratchClaim` in `core/tests/TestSupport.psm1` now renames a stale root or file to its claim and, when the rename fails with access denied or a sharing violation, tries again after a 100-millisecond pause, five attempts in all. Any other failure, and a held failure that outlasts the attempts, still fails the sweep, and a root claim failure now names the root and keeps its cause. Tests in `core/tests/Test-ScratchCleanup.ps1` hold a real handle open inside a root and on a file, and release it during the first pause or keep it to the end. The Follow-up section above records the plan from before the fix.
