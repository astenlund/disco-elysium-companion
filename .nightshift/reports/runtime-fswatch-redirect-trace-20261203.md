# Traced verification of the fswatch probe redirect (2026-12-03)

This report records the traced footprint run that verified the fix for the [fswatch bug](../bugs/provider-fswatch-probe.md). The fix sets `CLAUDE_CODE_TMPDIR` for the provider to `.claude\companion-provider-tmp` under the inherited `USERPROFILE`, so that the Claude Code settings watcher creates its `fswatch-probe-<random>` folder inside the profile's `.claude\` directory instead of under `%TEMP%`.

## Method

The user ran one probe on 2026-12-03 under an elevated NT Kernel Logger session (`PROC_THREAD`, `LOADER`, `FILE_IO`, `FILE_IO_INIT`, `FILENAME`), started and merged through `gsudo` and `xperf`, as in the 2026-11-21 [file-tool footprint](runtime-file-tool-footprint-20261121.md) runs:

- The probe was `runtime/test/live/probe-file-tool-footprint.ts --phases=basic`, run `89e04089-88b8-418a-8eb2-071629bf254b`, on the committed fix (`fix(runtime): keep the provider temp root in the profile .claude folder`, with its repairs from the same day), with the pinned SDK 0.3.289 and its bundled Claude Code 2.1.289 on the default profile with the stored login.
- The committed analyzer `runtime/test/live/trace-footprint.ts` attributed the merged trace to the probe's process tree with the probe's own `analyzer-options.json`.
- The trace lost 0 buffers and 0 events, the analyzer saw the root process, no expected marker was missing, and the analyzer dropped no event.
- The probe's own record passed: all 13 `basic` phases sent one message each with no recorded problem, no marker write failed, and termination was verified.

The evidence files are untracked: the probe record and analyzer options under `.tmp/nightshift/file-tool-footprint/89e04089-88b8-418a-8eb2-071629bf254b/`, and the merged trace and the analysis `footprint.json` under `.tmp/trace-20261203/`.

## Results

The bug record named three things that the traced run must show. The analysis shows all three, within the limit that the second item states:

1. **The probe folder appears under `.claude\companion-provider-tmp\claude\`.** Before the first marker, the provider's `claude.exe` created `C:\Users\<user>\.claude\companion-provider-tmp\` and its `claude\` subfolder itself. During the first phase it created `fswatch-probe-GXLep1\probe` in that subfolder, watched and rewrote the file, and deleted both. The analyzer placed every one of these entries in the allowed `profileOther` category, and no entry of any role fell in the `temp` category.
2. **The provider uses the profile under `USERPROFILE`.** The provider wrote its transcript under `.claude\projects\` and its session registry under `.claude\sessions\` in the same profile folder that the redirect points into. On this machine the inherited `USERPROFILE` and the account's own profile folder are the same path, and the run did not vary `USERPROFILE`. So the trace shows that the provider used the profile that `USERPROFILE` names, but not that the bundled CLI found its home folder through that variable rather than another source.
3. **No provider write outside the fixture falls outside the allowed profile locations.** A sweep of every write-class entry (creates that created or replaced a file, writes, write-class set-information calls, deletes and renames) by the provider or the System lazy writer found four paths outside the fixture and the profile's `.claude.json` and `.claude\` locations, in 12 entries across the marker intervals. None of them counts as a provider change:
   - NTFS journal writes to `C:\$LogFile` and `C:\$Mft` attributed to `claude.exe`. As in the 2026-11-21 report, these are file-system bookkeeping for the provider's own operations and are not counted as its changes.
   - Updates by the System lazy writer to the Windows Prefetch files for `git.exe` and `reg.exe`. Windows keeps a Prefetch file for each program that it starts, and in this run `git.exe` ran under both the harness and the provider while `reg.exe` ran under the provider. As the 2026-11-21 report notes, a lazy-writer entry does not establish that a process in the probe's tree originated the write, so these entries are not counted as provider writes.

## Scope

This run covers provider initialization and the `basic` phase set. It did not repeat the `branches`, `gaps` and `overwrite-fail` phase sets of the 2026-11-21 runs, and it did not cover a resume or a compaction. The run used a private fixture under the ignored `.tmp` folder, not the real companion root. The other provisional parts of the profile-write isolation claim in the runtime design stay provisional.
