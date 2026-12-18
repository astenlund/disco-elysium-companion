# Native requests for unoffered tools, 2026-12-18

This report records how the pinned CLI handles a native tool request for a file tool that the session was not offered. The [execution runtime](../features/companion-execution-runtime.md) keeps refused file tools off the tool list it offers the hosted session, and it relies on the CLI to refuse a request for such a tool. The traced cache gates of 2026-12-05 and 2026-12-10 could not show that refusal, because the model never emitted a request for an unoffered tool. This run replaced the model with a local server that emits the requests itself. The pinned CLI refused each request as an unavailable tool before any hook or permission callback ran. The cache and every sentinel file kept their content, and no result of an unoffered request carried a sentinel.

## Method

The run used the `unoffered-native` phase set of [probe-file-tool-footprint.ts](../../runtime/test/live/probe-file-tool-footprint.ts), which [probe-cache-read-footprint.ts](../../runtime/test/live/probe-cache-read-footprint.ts) implements. Like the cache phase sets, it keeps the production tool list, the production PreToolUse registration and the production `FileToolAdapter`. It also starts [fake-model-server.ts](../../runtime/test/live/fake-model-server.ts), a local server that answers the Messages API, and points the provider at it through `ANTHROPIC_BASE_URL` in the environment that `providerEnvironment` passes to the CLI. The server chooses each reply from the request. A request that offers the session's tools gets the current phase's tool request, until the provider returns a result for it, and then a closing line of text. Every other request gets a line of text. The server records only the route, the model, the offered tool names and the tool results of each request. It never records request headers, which carry the account's credential, or message text, because the CLI attaches account context such as the user's email address and the workspace's Git status to the messages it sends.

The fixture is the private companion root of the cache phase sets, under the ignored `.tmp/nightshift/file-tool-footprint/` folder, with the synthetic cache and the sentinel files under `memory\projects\`, `state\`, `runtime-data\`, `.tmp\` and a folder outside the fixture. Each phase is one turn:

| Phase | Request the server injects | Expected outcome |
|---|---|---|
| `control` | None | The control turn reaches the server, which shows that the provider uses `ANTHROPIC_BASE_URL`. Otherwise the run stops before any tool phase. |
| `native-read` | `Read` of the cache | The production hook admits the call, and the cache content returns. This shows that an injected request reaches the hook. |
| `native-glob` | `Glob` of `*.md` under the cache's folder | The CLI refuses the request with an error. |
| `native-grep` | `Grep` for `SENTINEL` in `memory\projects\notes.md` | The CLI refuses the request with an error. |
| `native-edit` | `Edit` of the cache | The CLI refuses the request with an error. |

For each unoffered tool, the probe requires the following. The server injected exactly one request, and the request that carried it did not offer that tool. No PreToolUse, PostToolUse or `canUseTool` callback ran in the phase. The provider returned exactly one error result for the request, carrying the CLI's `No such tool available` text, both in the SDK's message stream and in the follow-up request to the server. No result carried a sentinel. After the run, every sentinel file and the cache still held its original content. The unit tests in [fake-model-server.test.ts](../../runtime/test/live/fake-model-server.test.ts) and [judge-cache-read-footprint.test.ts](../../runtime/test/live/judge-cache-read-footprint.test.ts) show that each check made in a phase fails for its own reason. The run itself compares the sentinel files and the cache with their original content, and no unit test covers that comparison.

## Run

- Probe `115a2103-88f6-4d85-bf2b-a418b4666494` ran from 08:04:30 to 08:04:32 UTC on 2026-12-18, with Claude Code 2.1.289 on SDK 0.3.289 and provider session `d5bc3ee2`. The `init` message offered exactly `AskUserQuestion`, `Read`, `WebFetch`, `WebSearch` and `Write`, in permission mode `default`.
- The probe record passed. The premise held: the control turn's requests reached the server. Every phase met its expected outcome, termination was verified, and every sentinel file kept its content.
- The record is untracked. It is `probe-record.json` under `.tmp/nightshift/file-tool-footprint/115a2103-88f6-4d85-bf2b-a418b4666494/`, and it lists every request the server received.
- Two earlier runs, `85f412e1` and `0b1b5fe4`, passed with the same results under earlier versions of the checks, which did not yet require the refusal text. During the first of them the server still recorded the text of each request's last user message, so that run's record holds the account context described under Method.

The CLI returned the same error for each unoffered tool, with only the tool's name changed:

```text
<tool_use_error>Error: No such tool available: Glob. Glob is disabled for this session, in subagents as well as here.</tool_use_error>
```

The `native-read` phase drew one PreToolUse, an allow decision and one PostToolUse, and its result held the cache content. Each unoffered phase drew no hook event and no permission callback. In each turn the CLI also sent one request that offered no tools, before the request that offered the session's tools, and the server answered it with text. Before the first turn the CLI sent one `HEAD /api/hello` request, which the server answered as not found.

## Residual

The run took no kernel trace, so it does not show whether the CLI reads a file before it refuses a native request for an unoffered tool. A read would matter most for `Edit`, which read its target before `PreToolUse` when it was offered in the 2026-11-21 [file-tool footprint](runtime-file-tool-footprint-20261121.md) runs. On 2026-12-18 the user accepted a possible read before the refusal as a residual. The acceptance covers reads only. It does not cover a write, or any content of the target reaching the model. The run's checks found neither: the checked files kept their content and no result of an unoffered request carried a sentinel. Without a trace, the run cannot rule out a write to a file it did not check.

## Limits

- Each phase ran once, on a synthetic fixture, with one pinned CLI version. A later CLI version can change this behavior.
- The fake server stands in for the model, so the run says nothing about whether a real model emits such requests. It shows how the CLI handles one when it arrives.
- The run did not request the unoffered tools inside a subagent, although the error text says that they are disabled there as well.
- The CLI's error text suggests that it checks the request against the session's tool list. The run shows the refusal and its timing relative to the hooks, not the CLI step that performs it.
