# Disco Elysium Companion

A local, spoiler-safe AI companion for a Disco Elysium playthrough. It reads the game's save files, turns them into a game-neutral JSON "digest", works out what changed since the last time you asked, and hands that to an AI agent session that gives directional guidance without revealing anything the player has not seen yet.

This is a personal, single-machine project built around one ongoing playthrough. It is published so others can read the design and reuse the save-parsing and state-diffing ideas, not as a packaged product. Expect Windows-only tooling, absolute paths in some configuration, and design records written for the author's own agent sessions.

> **Spoiler warning.** The documentation, the digest, the pipeline's diagnostics and the guidance are written to be spoiler-free: mechanical examples only, no dialogue, task names or plot variables. The raw dump that the Go tool produces is unfiltered save content, dialogue variables included; in the normal pipeline it stays in the scratch area, but if you run the tool by hand without an output path it prints all of it to the terminal. The runtime's store of research, `guidance.json` under `runtime-data/`, is the other exception. It is not tracked, and it can hold facts about the game that the player has not discovered. The Git history also holds an earlier research file, `memory/projects/playthrough-guidance-research.md`, with quest timing, check details and route planning. Do not open either of them if you want to play blind.

## How it works

Disco Elysium writes saves as `*.ntwtf.zip` archives. Each one holds JSON files for the character sheet, journal, inventory and clock, plus a binary Lua file carrying roughly twelve thousand dialogue variables. The companion never writes to that directory. It opens an original save only to hash it and copy it into a scratch area, and checks that the original did not change meanwhile; unpacking and parsing operate on the copy.

From there the pipeline runs in four stages:

1. **Dump.** A small Go tool (`adapters/disco_elysium/dump-tool/`) unpacks the save copy and emits one complete JSON document. Its binary Lua parser is adapted from the open-source `disco-elysium-editor` project, with the deviations recorded in the design document and the upstream licence in `THIRD_PARTY-NOTICES.md`.
2. **Digest.** A mapper (`adapters/disco_elysium/native/`) reduces that dump to a versioned, game-neutral digest: day and time, location, level and skills, money, vitals, objectives, inventory, and a game-specific `extra` block. Objective titles are derived from engine ids, never from journal text, so they are spoiler-safe by construction.
3. **Diff.** The game-agnostic core (`core/`) keeps the latest digest as `current.json` and a `baseline.json` snapshot from the last time the companion consumed state. Reading the diff is a consuming transaction: under one lock it computes what changed and rolls the baseline forward, so two readers cannot double-show or drop a change. What can still go wrong after that point differs between the two routes described below and is spelled out under "Design principles". If the baseline is missing or invalid, the core resets it and says so, because changes since the previous read may then be missing.
4. **Guide.** An agent session, in Claude Code or Codex or hosted by the runtime below, receives the fresh digest and the consumed diff and answers under the standing rules in `AGENTS.md`: classify options as critical path, side content or busywork, keep advice directional, and end with a choice of what to do next.

The split between `core/` and `adapters/` is deliberate. Nothing in the core knows about Disco Elysium; its tests use a small stub adapter. Game-specific tuning reaches the core only as data in the adapter's `adapter.json`, which is what makes a second game adapter possible without touching the diff engine.

## Repository layout

| Path | What it holds |
|---|---|
| `AGENTS.md` | Standing rules for the companion's own agent sessions: the state-acquisition protocol, guidance rules and spoiler discipline. `CLAUDE.md` just points at it. |
| `core/native/` | The game-agnostic state core, a Go module with its tests. It is one program, `core/companion-core.exe`, whose commands are the save watcher, the one-shot state update, the diff reader, turn-context acquisition, the idle walk-back, consumer ownership and the state-event outbox. |
| `core/digest-schema.md` | The digest and diff JSON shapes. |
| `adapters/disco_elysium/` | The Disco Elysium adapter: `adapter.json` configuration, `runtime-manifest.json` with the name of the game's program, the Go dump tool, the digest mapper and validator, vendored reference data, and `knowledge.md` with spoiler-safe notes on the save format. |
| `runtime/` | A Node and TypeScript coordinator that hosts one Claude Agent SDK session, supervises the core, journals state events durably and exposes a text chat client. See `runtime/README.md`. |
| `.nightshift/` | The project backlog and design records: feature designs, bug diagnoses, reports and shipped-work history. `.nightshift/features/state-extraction.md` is the authoritative design for the extraction pipeline. |
| `memory/projects/` | Working notes carried between agent sessions. |

Some directories exist locally but are not tracked, by design:

- `state/` holds the live playthrough digests, baseline, locks and outbox. It is personal data and changes on every autosave.
- `adapters/disco_elysium/releases/` holds the installed, immutable adapter package that the pipeline actually runs. See "Setting up a fresh clone" below.
- `core/companion-core.exe`, the state core, and `runtime/native/companion-helper.exe`, the runtime's native helper, are build outputs. The runtime builds both on first launch and checks each against a reviewed pin; `runtime/README.md` describes that. Without the runtime, you build the core yourself, as the next section says.
- `.tmp/` is the scratch area for save copies and pipeline work files.
- `runtime-data/` holds runtime-owned journals, session bindings and the store of research, partitioned by game and Windows user.

## Setting up a fresh clone

A fresh clone cannot process a save until two untracked pieces exist. You need Go `go1.26.0` for both. Run the commands from the repository root.

1. **Build the state core.** The runtime builds it on first launch, so you can skip this step if you start with the runtime.

   ```
   go run -C core/native ./install
   ```

   Every start compares the program with the SHA-256 that `runtime/native/compiled-images.json` pins. If they differ, the program prints a line that starts with `[installation]` and does nothing else. This also happens after you check out a commit with other core sources, and the same command is the remedy. The command ignores your own Go settings, but it needs the Go version above and an unmodified checkout, and it tells you when the result does not match.
2. **Install the adapter package.** The pipeline never runs the tracked adapter sources directly. It runs an immutable package under `adapters/disco_elysium/releases/<adapterVersion>/schema-<schemaVersion>-native/`, so that editing the sources cannot change the behaviour of an already-configured install. The adapter version is currently 4 and the schema version 2.

   ```
   go run -C adapters/disco_elysium/native ./install
   ```

   This command builds the mapper with its validator and the dump tool, copies the reference data, checks that the validator starts, and then moves the finished package into place. It never changes a package that exists, so delete the folder of a damaged package before you install it again. The core refuses to run when the package or its validator is missing.

Then point `saveDirectory` in `adapters/disco_elysium/adapter.json` at your own save folder. The core fails closed with a classified configuration error until that directory exists.

## Two ways to run it

**Through an agent CLI.** Open the repository in Claude Code or Codex. `AGENTS.md` instructs the session to run `core/companion-core.exe turn-context` once before answering any game-related question. That command processes the newest save if needed, consumes the diff, validates the result and prints one JSON envelope for the session to use. This was the original mode. It is the default owner of state consumption on a fresh install, and it refuses to consume while the runtime below owns consumption, while runtime records are still pending, or while the ownership marker is unreadable.

**Through the companion runtime.** `runtime/` hosts a persistent Claude session of its own. Once it has been given ownership of state consumption, it keeps the save watcher running so current state stays fresh, acquires state at startup and before each chat turn that its journal and safety checks admit, journals every change durably before the model sees it, and after a restart replays only the changes whose delivery was never acknowledged. Install the dependencies, hand consumption to the runtime once, then start chatting:

```
npm --prefix runtime ci
node runtime/src/cli.ts consumer runtime
node runtime/src/cli.ts chat
```

`chat` refuses to start while something else owns consumption, which is what a fresh install reports until the `consumer runtime` step has run.

`companion.cmd` in the repository root is a shortcut for `node runtime/src/cli.ts`. Without an argument it starts the chat, and it passes any argument on, as in `companion.cmd status`. You can run it from any folder or double-click it.

`runtime/README.md` documents the commands, configuration and recovery model, and `runtime/STARTUP.md` explains each startup phase it prints.

Only one of the two may consume state at a time. A marker in `state/` records the owner, and `core/companion-core.exe consumer` and the runtime's `consumer` command switch it.

## Requirements

- Windows. The runtime and the core use Windows-specific process and file primitives.
- Exactly Go `go1.26.0`, to build the core and the adapter package as described above. The runtime needs it on `PATH` whenever it must build one of its two native programs, the core and the helper: on the first `chat`, `consumer` or `repair` after a clone, when a built image fails its pin or cannot be read for a reason other than a sharing violation, and for the runtime tests. A launch that finds both pinned images already built runs no Go.
- Node 22.23 or later for the runtime.
- PowerShell 7.5 or later (`pwsh`) for some of the runtime's tests. Neither the core nor the runtime uses it.
- A Disco Elysium installation. `adapters/disco_elysium/adapter.json` currently carries the author's absolute save path; the setup section above says how to change it.
- A companion folder path short enough for the adapter's tools to start: at most 197 characters for the current Disco Elysium release, on both routes. A longer path is refused before any acquisition; [the runtime startup guide](runtime/STARTUP.md) describes the refusals and the derivation.
- For the agent CLI route, a Claude Code or Codex login. For the runtime, a Claude Code login or API credentials; it uses the default Claude Code profile.

## Running the tests

The core, the adapter, the dump tool and the runtime's native helper each have ordinary Go tests:

```
go -C core/native test ./...
go -C adapters/disco_elysium/native test ./...
go -C adapters/disco_elysium/dump-tool test ./...
go -C runtime/native/helper test ./...
```

The runtime has a type check and a Node test suite:

```
npm --prefix runtime run typecheck
npm --prefix runtime test
```

The runtime's integration tests build private companion roots under a scratch directory and drive the coordinator with a fake provider, so they need no real save and no credentials, but the native checks can take a long time. They need the runtime's Go toolchain, and when a native program's image is absent they build it into the checkout.

## Design principles

- **Saves are sacred.** Nothing in this repository opens a file under the game's save directory for writing, and nothing moves or deletes one.
- **Account for every change.** Consuming the diff and advancing the baseline happen under an exclusive lock, so two readers cannot interleave and double-show or drop a change. The two routes differ in what happens after that. On the agent CLI route a change counts as consumed once the baseline advances, so a crash between that moment and the answer reaching the player can lose it; a failed baseline write, by contrast, is reported as not consumed and the change reappears next time. The runtime closes that window: it writes each change to a durable record before the model sees it, rebuilds a baseline that failed to advance from that record, and replays a change whose delivery was never acknowledged, marked as a redelivery so the model does not announce it as new again. In both routes a baseline reset is always disclosed.
- **Fail closed.** Any invalid digest, mismatched schema or adapter version, unreadable state file or unreadable save stops the pipeline with a classified error instead of guessing. Two conditions are repaired rather than fatal, and both are reported: a corrupt latest-state file is rebuilt from the save, and a missing or content-invalid baseline is reset, as described in the pipeline walkthrough above. The guidance layer discloses a failure rather than answering from stale state.
- **Spoiler discipline at every player-facing surface.** The digest, the diff, the pipeline's diagnostics and the guidance carry no dialogue, no unseen task names and no plot variables. Only the raw dump is unfiltered, and in the normal pipeline it never reaches the player. The guidance rules bind even when the player asks directly.

## Status and backlog

The extraction pipeline completed its cutover in August 2026 and is the layer the author's agent sessions acquire state through. The runtime was handed the real companion root on 2026-10-13 and has passed a live chat and restart smoke test; its remaining live claims (a new in-game save, crash redelivery and release back to the CLI path) are recorded as unprobed in `runtime/README.md`. Open work, exploratory ideas and known bugs are tracked in `.nightshift/FEATURES.md`, `.nightshift/QUICK_WINS.md` and `.nightshift/BUGS.md`. Planned work includes a terminal UI, an adaptive guidance knowledge base and an in-character psychologist persona. Speech playback and adapters for other games are still being explored.

## Licensing

The adapted Lua parser carries the MIT licence of its upstream project; see `THIRD_PARTY-NOTICES.md`. Disco Elysium and its save data belong to their rights holders. This repository ships no game content beyond two small reference tables taken from the same upstream project: the reputation axes with their initial values, and the skill key map with its ability, equipment, inventory, modifier, thought-state and healing-pool enumerations.
