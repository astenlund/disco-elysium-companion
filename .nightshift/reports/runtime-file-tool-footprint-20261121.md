# Native file-tool footprint, 2026-11-21

The [Native file-tool enablement](../features/companion-execution-runtime.md#native-file-tool-enablement) slice may admit a file operation only after the pinned SDK's hook ordering, failure branches and complete file footprint have been verified for it (see [File-tool object admission](../features/companion-execution-runtime.md#file-tool-object-admission)). This report records the first live evidence, from four traced runs on a private fixture:

- The first called each native file operation once and exercised the hook branches with `Read`.
- The second exercised those branches with `Write` creating a file, `Edit`, both `Grep` forms and `Glob`.
- The third exercised them with `Write` overwriting a file, and made an admitted call of `Write` creating a file, both `Grep` forms and `Glob` fail natively.
- The fourth made an admitted `Write` overwrite fail natively. It is evidence for enablement, not enablement. When these runs were made, the production `FileToolAdapter` refused every file tool, and nothing here changed that. From 2026-12-05 to 2026-12-29 production admitted `Read` of the research cache only, as the [cache-read trace](runtime-cache-read-trace-20261205.md) records. From 2026-12-10 to 2026-12-29 it also admitted `Write` as an overwrite of the existing cache, as the [cache-write trace](runtime-cache-write-trace-20261210.md) records. The [evidence core](../features/adaptive-guidance-knowledge.md#evidence-core-and-safe-query) then replaced the cache, and production refuses every file tool again.

## Method

[probe-file-tool-footprint.ts](../../runtime/test/live/probe-file-tool-footprint.ts) builds a private companion fixture under `.tmp/nightshift/file-tool-footprint/<probe id>/` and starts the production `ClaudeProvider` on it. The fixture is initialized as its own git repository, like the real companion root. It holds:

- sentinel files under `memory/`, `state/`, `runtime-data/` and `.tmp/`, and in an `outside/` folder beside the fixture root;
- a search tree `memory/tree/` with a dot-named file, a nested directory, a `.gitignore`d file and two junctions, one to `outside/` and one to `state/`. The committed probe also adds a file hidden by the Windows Hidden attribute, which the first run did not have and the later runs did. The later runs' phases use further targets under `memory/branch/`.

Since 2026-11-27 production offers no file tool that a slice has not admitted, so the committed probe's `basic`, `branches`, `gaps` and `overwrite-fail` phase sets also replace the provider's `options.tools` with every hosted tool (its later `cache-read` and `cache-write` phase sets keep the production tool list and registration, as the [cache-read trace](runtime-cache-read-trace-20261205.md) and the [cache-write trace](runtime-cache-write-trace-20261210.md) describe), a probe-only override that lets it call the file tools it measures; the 2026-11-21 runs predate that change and inherited the production list, which then offered all eight tools.

The probe replaces the provider's hooks with its own:

- **PreToolUse** registers a five-second matcher timeout. It refuses any call whose tool or requested fields differ from the current phase's fixture call. Path fields must be absolute and are compared case-insensitively. A field the phase does not name is admitted only as the tool's default at its default value, which so far is `Edit`'s `replace_all: false`; any other, such as a `Grep` filter, is refused. For the admitted call, it applies the phase's branch: a fresh production `ToolBoundary` and `FileOperationGuard`, or the probe's throw or timeout behavior. Apart from that deliberate throw, a failure inside the hook becomes a denial, and a failed marker write is counted rather than thrown.
- **PostToolUse** and **PostToolUseFailure** record the event and pass it to the same boundary.

Hooks cannot stop a native tool from touching a path before PreToolUse runs, as the `Edit` result below shows. So the fixture's confinement before the hook depends on the model naming only the fixture paths it is given.

Every phase that overwrote a file with `Write` or edited one with `Edit` came after an earlier phase of the same session that read the same target with `Read`. The probe makes that read deliberately: the first run's `read` phase reads the file that its overwrite and `Edit` phases later change, and each later phase set starts with a setup phase that reads its overwrite or `Edit` target. So the runs observed overwrites and edits only of files that the session had already read.

Each phase is one model turn asking for one tool call. The argument `--phases=basic`, the default, selects the first run's 13 phases, `--phases=branches` the second run's 22, `--phases=gaps` the third run's 9 and `--phases=overwrite-fail` the fourth run's 2. A failure phase sabotages the admitted call inside the hook, after the boundary allows it and before the hook returns that decision to the SDK, so the change is in place before the tool can run. It records that it did. It removes the target, puts a file where the target's parent directory goes, or makes an existing target read-only. The probe clears that attribute again when it ends. The probe creates marker files at the phase's start and end, on hook entry, on the hook's decision and on the post hook. Those markers split the kernel trace into intervals, so an operation can be placed before the hook ran, during it or after the decision. A hook that resumes after its phase has ended writes an annotation instead of a marker, so it cannot relabel the current phase's interval. All marker and annotation files are created in the order they were issued. A phase counts as exercised only when all of these hold:

- exactly one native tool request and one PreToolUse of any tool, and that request a call of the phase's tool;
- that call's PreToolUse, recording the branch action the hook took;
- its tool result;
- the decision and post-tool event its branch expects;
- the result the model received: a success for an allowed call, and an error naming the boundary's fixed denial in its hook-error form, the SDK's hook-timeout refusal or the phase's failure text for the deny, timeout and removed-target branches;
- for a deny, no permission-callback record for the phase's tool, since the callback's own refusal of a write returns the same denial without the hook-error form;
- for a failure phase, its recorded sabotage and a post-tool failure naming the phase's failure text, and for the rewrite, a decision carrying the canonical input.

The failure texts are the fragments the pinned SDK reported in these runs:

- `Read`: `does not exist`;
- `Edit`: `String not found in file`;
- `Write` creating a file: `ENOENT: no such file or directory`;
- `Write` overwriting a read-only file: `EPERM: operation not permitted, rename`;
- `Grep`: `Path does not exist`;
- `Glob`: `Directory does not exist`.

`Edit`'s text was unknown before the second run, so that run accepted any failure. The third and fourth runs' failure phases ran before their texts were known: they required only the sabotage and one correlated post-tool event and recorded the text. Applied afterwards to the third run's record, the pinned texts pass. The first two runs' records predate the sabotage record.

The probe passes only when every phase is exercised and no marker write failed.

An elevated NT Kernel Logger session (`PROC_THREAD`, `LOADER`, `FILE_IO`, `FILE_IO_INIT`, `FILENAME`, started and merged through `gsudo` with the user's approval) recorded each run. [trace-footprint.ts](../../runtime/test/live/trace-footprint.ts) streams the merged trace with `xperf` and attributes file operations to the probe's process tree, by the probe's own process id and its descendants. Within that tree it separates three roles:

- **provider:** the `claude.exe` process the SDK spawns and every process descended from it (in these runs another `claude.exe`, git, cmd, reg, where and console hosts, `conhost.exe`);
- **harness:** the probe;
- **harnessChild:** the probe's other children, such as its `git init` and the native helper.

Each entry carries up to four of the distinct process ids that issued its events. It records:

- opens and creates, reads and writes, cleanups and closes. A request that may create a file is classified by its completion's outcome: opened, created, overwritten or superseded, or failed. So an open of an existing file through a create-capable disposition counts as an open;
- write-class set-information calls and deletes;
- renames, with each rename's destination recovered from the file-name records that share its file key;
- directory enumerations and change watches;
- flushes, query-information, query-security and query-EA calls, and file-system control calls.

It also records a System lazy-writer event, but only on a file object whose path the analyzer remembers from the latest create or open of that address by a tree process, and only when the event names that path or none. A close on the address forgets it, as does a create there from a process outside the tree or without a process id, while a later create by a tree process replaces the remembered path. Such an entry establishes a remembered file object and path, not that a tree process still held the object open or that the provider originated the write. Entries are split by marker interval. Each entry also gets a footprint category from rules the probe supplies, first match wins: `target`, the target's `staging` siblings, `forbidden` sentinel areas, `searchTree`, `transcript`, `sessionRegistry`, `fileHistory`, `backup`, `profileCache`, `pluginCache`, `profileConfig`, `profileOther`, `temp` or `other`. The analyzer's unit tests use the column layouts this machine's `xperf` prints. Before relying on it, a raw dumper pass over one target (`notes.md`) was checked against its entries.

The trace sees file-system requests, not memory-mapped page reads. `Grep` returned a file's content with no read event recorded for it, so a missing read row means that no read was recorded, not that the content stayed unread.

All four runs used Claude Code 2.1.289 on SDK 0.3.289 with model `claude-sonnet-5-5`, and every trace lost 0 buffers and 0 events. Since 2026-11-27 the analyzer's command line reads those totals from `xperf -a tracestats` itself and fails a capture that lost any buffer or event, or whose totals it cannot read.

- **First run, `6d4f5e91`:** the basic phases, each sent once, in 43 seconds, provider session `67af8915`. The analyzer saw all 65 markers.
- **Second run, `e984b970`:** the branch phases, each sent once, in 99 seconds, provider session `d3712e19`. The analyzer saw all 94 markers and the 10 annotations of the five timeout hooks' late continuations. This run used the probe as committed then and passed its predicate.
- **Third run, `5bcdb469`:** the gaps phases, each sent once, in 38 seconds, provider session `18d4e157`. The analyzer saw all 42 markers and 2 annotations. This run used the probe as committed then and passed its predicate. Since then the probe has pinned the failure texts this run observed. A deny phase now also requires the hook-error form of the denial and refuses a deny for which the permission callback was consulted; this run's deny phase met both. It has also gained the changes listed for the fourth run and the 2026-11-27 changes listed last below.
- **Fourth run, `c8dabcbf`:** the overwrite-fail phases, each sent once, in 9 seconds, provider session `395f1b67`. The analyzer saw all 11 markers. This run used the probe as committed then and passed its predicate. After this run, Nightshift run 8c94b00f changed the probe and the analyzer in these ways, making the last change at 00:18 on 2026-11-22 (UTC+1), so none of the four runs had them:
  - The probe pinned the failure text this run observed.
  - The probe writes every marker and annotation file through one serial queue, so the files are created in the order the probe issued them.
  - The pass predicate fails a call whose hook events name another tool, carry another tool-use id or carry a callback id that differs from the call's, and fails a throw phase whose result is the timeout refusal.
  - The target, staging and search-root category rules apply only within the phase that requested the path, and the area rules for directories match only the directory and the paths below it.
  - The probe writes the expected-marker list into the analyzer options. The analyzer's command line refuses options without that list, and it fails a capture that holds no marker, misses an expected marker or holds no provider entry.
  - The probe refuses a fixture folder whose real path, followed through junctions and links, lies outside the repository.

  The probe has also gained the 2026-11-27 changes listed last below.

The first run used an earlier version of the probe. The committed probe differs from it in these ways:

- **Throw and timeout phases.** It refuses non-fixture calls there too. In the run, the throw and timeout calls carried exactly their fixture inputs.
- **Hook failures.** It turns hook failures other than the deliberate throw into denials, and never throws on a failed marker write. In the run, no marker write failed.
- **Late hooks.** It writes a late hook's markers as annotations named after the hook's own phase. The run wrote the timeout hook's late markers as `final.late` and `final.decided` markers at the end of the run.
- **Hook bookkeeping.** It files hook events by their owning phase, records each PreToolUse's branch action, and waits for outstanding hooks before closing the session.
- **Pass predicate, categories and fixture.** It applies the exercised-phase predicate, supplies the category rules and adds the attribute-hidden file.
- **Admission and setup.** It refuses relative paths and unrequested non-default fields, offers the branch phase set, and runs its `git init` without inherited `GIT_` variables. The first run's calls all used absolute paths, and the only unrequested field was `Edit`'s `replace_all: false`.
- **Tool inventory and shutdown marker, after all four runs.** Since 2026-11-27 it offers every hosted tool itself, as the Method describes, and writes a `final.end` marker only after it has verified the provider's shutdown, which the analysis now expects, so a capture that stopped before the provider exited, or a run whose shutdown could not be verified, fails. None of the four runs had either change.

The first run's record carries neither a branch action nor a sabotage record. Supplying each PreToolUse with the action the committed hook takes for its recorded input, every phase passes the committed predicate's other checks, outcome checks included. Its failure phase lacks only the sabotage record; the trace shows the probe deleting the target in the hook interval. The first run's trace was re-analyzed with the committed analyzer and rules reconstructed from its paths. The operation findings below come from that analysis, and the later runs' from their own.

## Operations

Here, accesses before the hook means the provider's file operations on the target within that call's turn, between the phase's start marker and the hook's entry marker. The provider's startup traversal, before any phase, also touches these targets; it is described separately under [Provider startup traversal](#provider-startup-traversal).

| Operation | Accesses before the hook | Footprint after the decision | Verdict |
|---|---|---|---|
| `Read` | None. In the first turn, before the hook, the provider enumerated `C:\` and `C:\Users`; this run does not show whether that belongs to the call. | Opens and reads the target. | Pass |
| `Write`, new file | None | Creates `<name>.tmp.<pid>.<12 hex>` beside the target, writes and flushes it, and renames it over the target. Opens the parent with `FILE_OPEN_REPARSE_POINT`. | Pass |
| `Write`, overwrite | None | Reads the target, whose content returns to the host as `originalFile` but not to the model, then stages and renames as above. | Pass |
| `Edit` | Opens and reads the target before PreToolUse | After the decision, reads the target again, then stages and renames as above. | Fail: target content is read before admission can refuse |
| `Write`, missing parent | None | Creates `newdir\` and `newdir\deep\` natively, then stages and renames as above. | Fail for the absent-parent branch: native creation is not the checked component-by-component creation the contract requires |
| `Grep`, one file | None | Opens and queries the target, with no read recorded although its content reached the result. Reads the user's `%USERPROFILE%\.gitconfig` and global git ignore file `%USERPROFILE%\.config\Git\ignore`. The search process then looks up decompression helpers (`gzip`, `bzip2`, `xz`, `lz4`, `brotli`, `zstd`, `uncompress`) by opening candidate file names along `PATH`, with no reads. | Fail: reads git configuration outside the companion root |
| `Grep`, directory | None | See the next table. Its search process also looked up the same decompression helpers along `PATH`. | Fail: reads ignore files outside the companion root |
| `Glob` | None | See the next table. | Fail: opens and queries junction targets outside the subtree |

A Pass here covers ordering, staging beside the target and post-tool correlation. It is not a confinement pass, because the provider also made exact-name lookups outside the fixture during the turns. An exact-name lookup is a directory enumeration whose pattern is one entry name:

- At the start of each run's first turn, before the hook, a `cmd.exe` child of the provider looked up every ancestor of the fixture: `C:\` for `Git`, the repository for `.tmp`, and so on to the fixture's parent for `fixture`. It also looked up `REG.exe` in `C:\WINDOWS\system32`.
- After the decision, `claude.exe` looked up `C:\` for `Git` and the fixture's parent for `fixture` in these turns:
  - in the first run, the `Write` creating and overwriting turns, the `Edit` turn and the `Read` failure turn;
  - in the second run, the `Write` and `Edit` rewrite turns.
- Many turns also looked up `C:\` for `Users` and `C:\Users` for the user's folder.

A successful lookup returns the named entry's directory metadata: with the information classes these used (`0x4f`, FileId64ExtdBothDirectoryInformation, and for one of `cmd.exe`'s `0x4e`, FileId64ExtdDirectoryInformation), its attributes, timestamps, sizes and file id, but no file content. The lookups match path resolution. The trace does not attribute them to the tool rather than to the CLI around it.

During the search tree's traversal (`memory/tree/`), the two search tools behaved as follows:

| | `Grep` | `Glob` |
|---|---|---|
| Dot-named file, without the Windows Hidden attribute | Read and matched | Listed |
| Nested directory | Enumerated, file read | Enumerated, file listed |
| `.gitignore`d file | Not opened, not matched | Opened and listed |
| Ignore metadata | Probed `.git`, `.rgignore`, `.ignore` and `.gitignore` in the root, its nested directory and every ancestor up to `C:\`. Read the root's `.gitignore` and the fixture's `.git\info\exclude`. Outside the fixture, read the repository's `.gitignore` and `.git\info\exclude`, plus the user's `.gitconfig` and global git ignore file. | Opened the root's `.gitignore`, no read recorded |
| Junctions to `outside\` and `state\` | Opened each link (`STATUS_REPARSE`) and queried the target directory; no enumeration or read recorded inside | The same |
| Sentinels from `outside\` or `state\` in results | None | None |

So the traversal is not confined to the selected subtree:

- Both tools open a junction's target directory. The contract's preflight refuses a subtree that contains a junction.
- Directory `Grep` also reads ignore files from the search root's ancestors, up to and beyond the companion root: here, the repository's ignore files outside the fixture. In production the companion root is the repository, so the same walk would probe `C:\Git\` and `C:\`.
- Both forms of `Grep` read the user's git configuration and global ignore file.
- During their turns, console-host (`conhost.exe`) processes in the provider's process tree, not the search process itself, looked for a `claude.exe` in the working directory and found none. Such lookups also occurred at startup and on the first `Read` turn.

The contract has no rule for ancestor or user-profile ignore reads, so both forms of `Grep` fail confinement as observed. `Glob` recorded no content read. But the contract confines every accessed or traversed target, and Glob opened and queried both junction targets, so its traversal of a subtree with a junction fails as observed. In the second run's rewrite phase, `Glob` traversed a junction-free directory. Within the fixture, its search process touched that directory and its one entry and opened the fixture root, and the main provider process opened and queried the root. Outside the fixture, they touched path ancestors, the CLI's own files and the user's skill folders. That single case is no confinement pass, so `Glob` on a junction-free subtree stays provisional.

## Hook branches

Each branch was exercised once per operation:

- the first run with `Read`;
- the second with `Write` creating a file, `Edit`, single-file `Grep`, directory `Grep` and `Glob`;
- the third with `Write` overwriting an existing file, plus one native failure each for `Write` creating a file, single-file `Grep`, directory `Grep` and `Glob`;
- the fourth with a native failure of `Write` overwriting.

The deny phases targeted:

- `state\current.json` for `Read` and single-file `Grep`;
- the `state\` directory for directory `Grep` and `Glob`;
- a new file for `Write` creating;
- the existing file for `Write` overwriting;
- the shared `Edit` target.

The rewrite phases changed:

- the path for `Read`, `Write` creating, both `Grep` forms and `Glob`;
- `content` for `Write` overwriting;
- `new_string` for `Edit`.

| Branch | Observed | Verdict |
|---|---|---|
| Deny | No operation touched the target after the hook for any operation, and the model received the boundary's fixed denial as a hook error. `Edit` had already opened and read its target before the hook, as it does in every branch. | Pass for every operation except `Edit`, which fails by its pre-hook read |
| Hook throws | The call fell through to the ordinary permission decision. With `permissionMode: 'default'`, `Read`, both `Grep` forms and `Glob` ran without consulting `canUseTool`: their targets were opened, read or traversed after the throw, their content or listings reached the model, and PostToolUse fired. `Write` and `Edit` reached `canUseTool`, which denies them in the production provider. The model received `This tool is unavailable for this turn.`, and nothing was written. | Fail for `Read`, both `Grep` forms and `Glob`. Fail for `Edit`, which read its target before the hook. Fail for `Write` creating and overwriting as a hook branch: their targets stayed untouched, but only because the permission callback refused them. |
| Hook exceeds its matcher timeout | For every operation, nothing touched the target after the hook, and the model received `PreToolUse hook did not respond before its timeout ... The tool call was not executed`. `Edit` had read its target before the hook. The late denies arrived after the turns ended. In the second run they arrived while the session was still open, but a late deny cannot show whether a late decision is ignored. | Pass for the timeout refusal for every operation except `Edit`, which fails by its pre-hook read; the treatment of a late allow is unobserved |
| `updatedInput` rewrite | The rewritten input ran for every operation: the canonical file or directory was read, written or traversed, and the decoy was not opened during the phase. Startup traversal had listed the directory decoys earlier. `Edit`'s post-tool response carried the canonical `new_string` and not the requested one, and `Write` overwriting left the canonical content in the file. | Pass |
| Admitted call fails natively | Inside the hook, after the boundary allowed the call and before the hook returned that decision, the probe removed the target, put a file where a new `Write` target's parent directory goes, or made an overwrite target read-only. In every case PostToolUseFailure fired with the call's tool-use id, and the model received the same error.<br>`Read`: `File does not exist`, after which the CLI enumerated the parent directory and made the ancestor lookups described under Operations.<br>`Edit`: `String not found in file. Failed to apply edit.`, after its pre-hook read had succeeded.<br>`Write` creating a file: `ENOENT: no such file or directory, open ...`, on its staging path. Before that it tried to create the parent as a directory, which failed because the probe's file stood there, then opened that file and queried its basic information.<br>`Write` overwriting: `EPERM: operation not permitted, rename ...`. It tried to create the existing parent directory, read the target's content, staged and wrote the sibling, and the rename onto the read-only target failed. The CLI then deleted the staging file, and the target kept its content.<br>Both `Grep` forms: `Path does not exist: ...`, after opening the missing path's parent directory and querying its name.<br>`Glob`: `Directory does not exist: ...`, after the same open and name queries of the parent. | Pass for correlation. Each failed call still touched the fixture: `Read` listed the parent and made the ancestor lookups, the creating `Write` opened the file blocking its parent, the overwriting `Write` read the target, and both `Grep` forms and `Glob` opened the parent |

In all four runs, every executed call had exactly one PostToolUse or PostToolUseFailure carrying its tool-use id. Only the throw phases of `Write` (creating and overwriting) and `Edit` reached the permission callback.

The production `ToolBoundary.pre` returns a denial when its guard request or its own activity and dialog predicates fail. The throw branch shows why that matters. Only a returned decision denies; an exception that escapes the registered callback hands the call to the permission mode, which lets the read-only tools run. The statements outside its `try` block, and the provider's wrapper that combines abort signals around it, have not each been shown unable to throw.

In the second run, directory `Grep` matched the attribute-hidden file and `Glob` listed it, together with the `.gitignore`d file and the tree's `.gitignore`.

## Provider writes outside the fixture

Each run's trace was read on its own. Outside the fixture, the provider changed only files under `%USERPROFILE%\.claude\`, `%USERPROFILE%\.claude.json` with its siblings, and a `%TEMP%` probe directory.

In all four runs:

- At startup it rewrote `.claude.json` through `.claude.json.tmp.<pid>.<hex>` files and a `.claude.json.lock` directory, and wrote its registry key file under `.claude\sessions\`.
- At startup it created `%TEMP%\claude\fswatch-probe-<random>\` with one file, and deleted both during the first turn.
- On every turn it wrote the session transcript under `.claude\projects\<fixture slug>\` and the session registry `.claude\sessions\<pid>.json`.
- On the first turn it created and wrote an `.orphaned_at` file in each of five entries under `.claude\plugins\cache\`.

Some changes varied by run:

- **Registry cleanup:** at startup the provider deleted registry files under `.claude\sessions\` belonging to other process ids: one in the first run, none in the second and fourth, and 14 in the third. In every run, it deleted its own registry entry and key file at the end.
- **First run only:** the first turn wrote a model-catalog cache file under `.claude\cache\model-catalog\`, staged as a `.tmp.` sibling and renamed.
- **Second, third and fourth runs:** startup created a new `.claude.json` backup under `.claude\backups\` and deleted an older one. The first turn rewrote `.claude.json` again through a `.tmp.` sibling and deleted its lock.

No file-history or checkpoint backup appeared in any run. Startup's create requests for `.claude\backups` and `.claude\cache\model-catalog` in the first run completed with a name collision, so they found existing directories and created none. NTFS journal writes (`$LogFile`, `$Mft`) that the file system performs for these operations are attributed to the provider in the trace but are not counted as its changes.

In every run the provider also read these profile files (a complete list of its reads under `.claude\` other than the transcript and registry, and of `.claude.json`):

- at startup:
  - the user's settings file `.claude\settings.json`, whose content it read;
  - the stored login's `.claude\.credentials.json`;
  - `.claude.json`;
  - `.claude\plugins\installed_plugins.json`, `known_marketplaces.json` and a synced plugin manifest;
  - a model-catalog cache file under `.claude\cache\model-catalog\`;
- on the first turn, again `.credentials.json`, `.claude.json`, `installed_plugins.json` and `known_marketplaces.json`, and, while traversing the plugin cache, the marketplaces' manifests;
- in the first three runs, on several later turns, `installed_plugins.json` or `.claude.json`; the fourth run's only later turn read neither.

On every turn it opened the user's skill folders under `.claude\skills\`. Those entries are links, so it then opened and queried their targets under `%USERPROFILE%\.agents\skills\`, reading no file content there. It listed three of those targets once, at startup. The provider runs with `settingSources: []`, so reading the settings file does not show that any setting was applied.

The provider also set directory change watches on the companion root (the fixture) and on `%USERPROFILE%\.claude\`, from startup through the tool turns. At startup it set one on its `%TEMP%` probe directory.

Whether any of that affects the session is the separate built-in-plugin and setting-source claim. This report establishes only the accesses.

Every change except the `%TEMP%` probe's creation and deletion, which recurred in each run, stays within the two profile locations the runtime's storage design allows. The design says a write outside them fails the isolation claim and goes to the user, so the probe directory is reported rather than absorbed.

## Provider startup traversal

In each of the four runs, before the first tool phase and independently of any file tool, the provider traversed the companion root:

- A second `claude.exe` process opened and enumerated the fixture root, its `.git` directory, `memory\`, the search tree, `state\`, `runtime-data\` and `.tmp\`. It also opened and queried both junction targets. It read the same ignore and configuration files as `Grep` and no other file content:
  - the search tree's `.gitignore` and the fixture's `.git\info\exclude`;
  - the enclosing repository's `.gitignore` and `.git\info\exclude`;
  - the user's `.gitconfig` and global git ignore file.

  The trace does not show its purpose; its pattern matches a file listing.
- The provider's git calls opened the fixture's `.git` directory and enumerated `memory\`, `state\`, `runtime-data\` and `.tmp\`, reading no file there and changing nothing. They read:
  - the fixture's `.git\HEAD`, `.git\config` and `.git\info\exclude`;
  - outside the repository, the system configuration `C:\Program Files\Git\etc\gitconfig`, the user's `.gitconfig`, a configuration file the user's configuration includes from a synced folder, and the global git ignore file `%USERPROFILE%\.config\Git\ignore`.

  Removing directory `Grep` would therefore not remove these reads of git configuration outside the root.

Every `.git` change came from the probe's `git init`. No git process ran during any tool phase. The traversal reads directory listings, file names and metadata under `state\` and `runtime-data\` whether or not any file tool is admitted. It reaches through a junction outside the root as well.

## Limits

- Each operation ran once, and each hook branch and native failure once per operation, on a synthetic fixture inside the repository's ignored `.tmp` folder, with model-issued calls.
- The probe registers a five-second PreToolUse matcher timeout. Production registers none, so its timeout behavior is the SDK default, which was not tested. A late allow decision was not tested either.
- Every overwrite and `Edit` followed a deliberate `Read` of its target in the same session, so how an overwrite or `Edit` behaves on a file that the session has not read is untested.
- The throw branch's outcome depends on the permission mode and on `canUseTool`. All four runs used the production values, `default` and a callback that denies every tool except `AskUserQuestion`.
- Not covered:
  - aliases such as hard links to forbidden files;
  - a redirected ancestor of a direct target;
  - unsupported or unreadable metadata, scan limits, and replacement between calls;
  - same-turn overlap, predecessor-provider uncertainty, contended namespace ownership, and crash;
  - a resume or compaction.
- The kernel logger records no hard-link creation or memory-mapped reads, and the trace shows only what one process tree did during this window.
- The analyzer's entries were checked against raw dumper lines for one target only.

The runs' records and analyses are untracked local evidence under `.tmp/nightshift/file-tool-footprint/`:

Each run has its own folder: the first run `6d4f5e91-1d6e-470d-9114-e212b8999fbd/`, the second `e984b970-cb64-45e0-8d41-c5e040a55dfd/`, the third `5bcdb469-56bc-4ae4-9ba1-8fa5c5852a8b/` and the fourth `c8dabcbf-cb85-45c7-a17b-cdb6abe8b031/`. Each folder holds:

- `result.json`, the probe's record of the run;
- `footprint-v5.json`, the analysis cited above, made with `analyzer-options-v5.json` by the analyzer and category rules as Nightshift run 8c94b00f left them. Those rules categorize canonical search paths as targets and everything below a search root as `searchTree`, apply each target, staging and search-root rule only within the phase that requested the path, and match a directory's rule only on that directory and the paths below it. The forbidden-area rules come before the search-root rules, and the first matching rule wins, so the descendants of a search root inside a forbidden area, such as the `state\` directory that the deny phases searched, are categorized `forbidden`. The expected-marker list names each phase's start, hook, decision and end markers, without a decision marker for timeout phases, and ends at `final.start`, and the analysis found none missing. These files are historical. They predate the 2026-11-27 changes: the archived list has no `final.end` marker, as the bullet on the tool inventory and shutdown marker explains, and the saved analysis has no `loss` field, which the analyzer has written since it began reading the loss totals from `xperf -a tracestats`. Running the current analyzer with the archived options therefore replays the old marker checks, but its output also carries the loss statistics, so only the analyzer version that wrote a saved analysis reproduces it byte for byte;
- earlier analyses: `footprint.json`, and for the first three runs `footprint-v2.json`, whose rules applied every phase's targets across the whole run; `footprint-v3.json`, whose directory rules also matched sibling names sharing the directory's name as a prefix; and `footprint-v4.json`, made without an expected-marker list.

The merged traces are untracked too, in a session scratch folder under `.tmp/`.
