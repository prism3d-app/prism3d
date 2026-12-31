# One CAD agent turn

The [Host](../adr/0027-one-ai-provider.md) sends **one** request to the selected model.
It never executes a tool. The [CAD session](../adr/0033-browser-cad.md#working-with-an-agent)
owns the design, conversation, edit lock and decision to ask again. The Host does not save
the request, reply or conversation. A provider's retention policy is separate.

This Host API is mounted in releases with the CAD editor. In the
[#1972 first CAD Agent turn](https://github.com/prism3d-app/prism3d/issues/1972),
the person selects a connected model and one existing, enabled, one-sided New body
Extrude that no other step references. The browser sends one user message with the person's request, the
selected step's name, step and sketch IDs, current depth and design units, plus
instructions for proposing the existing `step.change` command. It sends no
geometry, attachments, measurements or previous messages.

CAD holds the browser edit lock across the request and command. A Library design
also needs confirmation of its existing file lock before Send and before applying
the command. The worker checks the exact open state number. Only a completed
`cad_command` with a positive, explicitly dimensioned new depth, the same step
and profile, and no other fields can enter history. Before applying it, the browser asks the
current CAD worker to build and release the proposed prism with the normal Extrude preview.
An unbuildable proposal leaves history untouched. The CAD session records the
edit's attribution alongside its normal Undo/Redo state, not in the saved design.
Stop aborts a pending request; it cannot undo a command already given to the
worker. There is no continuation, automatic retry or fallback.

## Request

`POST /api/ai/cad/turn` takes `application/json`. A request names the connection's
`id` and `updated_at` from [AI providers](README.md#ai-provider) as `provider` and
`revision`, plus the exact `model` ID. The session determines the caller. The caller
cannot supply a credential, provider address, system prompt or tool definitions.
Never use an invoice preference or another model as a fallback.

```json
{
  "provider": "a61c6143-5cef-4691-b9b4-a5807e7fad07",
  "revision": "2026-12-30T00:00:00Z",
  "model": "fixture",
  "messages": [
    {"role": "user", "text": "Change the design units to millimetres.", "images": []},
    {"role": "tool", "id": "call_1", "name": "cad_command",
     "arguments": {"type": "design.units", "units": "mm"},
     "result": {"status": "accepted"}}
  ]
}
```

Begin with a user message. Include earlier `{role: "assistant", text}` replies as
needed. A `tool` entry replays a completed request and its **actual** browser result,
including any refusal. It does not ask the Host to repeat the operation. End with a
user message or tool result. Only include context the person has agreed to send.

The body limit is 8 MiB, including up to four inline images and 128 messages. A user
image is `{media_type, data}` with `image/jpeg` or `image/png` and standard base64
bytes, never a URL. Text and each arguments or result object are limited to 256 KiB
each (compact JSON for objects). Model IDs are at most 200 bytes.

## Reply

Before streaming, expect HTTP 401 for a lost session, 404 for an unavailable or
another person's connection, 409 `provider_changed` for a stale selection, 413 for
an oversized body, 415 for the wrong media type or 422 `invalid_turn` for invalid
history or continuation. Key access follows the normal
Host settings-key rules. A refused ChatGPT refresh can return 502 `sign_in_again`
before streaming. No model receives the turn if the refresh or authorization fails.

The response is a private, non-cacheable `text/event-stream`. Read the POST response
as a stream, not a reconnecting EventSource. Each data field holds one JSON object:

```text
data: {"type":"text","text":"I'll switch to millimetres."}

data: {"type":"done","call":{"id":"call_1","name":"cad_command","arguments":{"type":"design.units","units":"mm"}},"usage":{"input_tokens":36,"output_tokens":18}}

```

Only `done` can carry a proposal. `call` is null for a text-only answer; `usage` is
null if not reported. Treat even a completed proposal as untrusted. `cad_command`
uses the [normal design commands](cad-design-v1.md), `cad_measure` names selected
parts, and `cad_view` asks for a picture. Check the session, access, current design
state and command arguments in the browser before acting. No server operation,
project management, slicing, printing or settings tool is available.

An `error` event instead of `done` carries a `code`, never the upstream error body.
Even after HTTP 200, `sign_in_again` can mean that ChatGPT rejected an expired
access token. End the turn and ask the person to reconnect in Settings.
`usage_limit`, `key_refused`, `refused`, `unsupported_tools`, `unsupported_images`
and `unsupported_streaming` let the person correct the request or choose another
model. A connection failure, `timeout`, broken response or EOF without `done`
leaves no usable call. `access_lost` ends the turn if the session or provider
changes. Never retry or change models automatically.

Cancel by aborting the POST. The response owns the provider task and aborts it on
disconnect. One text update can wait in the channel. A full channel stops upstream
reads, not the turn deadline or access checks. The Host checks the exact session
and provider revision after resolving the destination, before releasing each update
and at one-second intervals during upstream or downstream waits. The five-minute
timeout and 8 MiB response limit apply to the whole upstream turn, not each chunk.
Cancellation is not a promise of a refund.

## Native tool history

| Connection | Streaming protocol | End of turn |
| --- | --- | --- |
| OpenAI API or ChatGPT sign-in | Responses, `store: false` | `response.completed` with a completed response |
| Anthropic | Messages | `message_stop` after the stop reason and complete content blocks |
| Gemini | `streamGenerateContent?alt=sse` | `STOP` on a complete candidate |
| xAI or OpenAI-compatible | Chat Completions | Matching finish reason followed by `[DONE]` |

Anthropic can send several `message_delta` events. Keep the latest cumulative
count for each field, not their sum. Repeated explicit stop reasons must agree.
A conflicting reason, refusal or limit discards the proposal even if the tool
arguments were already complete.

For a call that needs private provider state, `done.call` includes an opaque
`continuation`. Return it unchanged on that `tool` message with the original ID
and name. It allows the provider to recognize its own earlier work, such as a
Gemini thought signature or an encrypted Responses reasoning item. It is not an
access grant. The Host seals at most 256 KiB of this material with the existing
settings key, scoped to the caller, connection, revision, model, call ID and
tool name. It never returns the unsealed state to CAD.

Do not display, log, share or transfer these tokens to another model. When
changing models or continuing another person's shared conversation, start a
new provider history using the visible conversation and completed work as
context. Do not replay the other model's native tool records. An invalid token
rejects the turn instead of silently dropping required state.
