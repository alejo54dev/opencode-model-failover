# Model Failover (never stop)

![Version](https://img.shields.io/badge/version-1.1.29-blue)
![License](https://img.shields.io/badge/license-AGPL%203.0-blue)
![OpenCode v2](https://img.shields.io/badge/OpenCode-v2-purple)

> You're in the middle of something important, the model fails, the task gets interrupted, you lose the thread. You have to pick another model, restart the flow. And if you leave it running and go to sleep? Time wasted, everything wrong. Not anymore!

## 💡 What it does

> Models fail. Your conversation doesn't.

- **Auto failover** — hooks the retry decision (except if you cancelled), switches the session to the next model in the chain, and lets the retry run. You never notice.

- **Smart cascade** — if the second one also fails, it moves to the third. If all fail, it stops retrying and says so clearly. No awkward silence.

- **Zero intervention** — you touch nothing. The plugin decides when OpenCode asks whether to retry; aborted requests are left alone.

- **Cross-provider** — `switchModel()` can move between providers, not just models inside one provider.

## 🧠 Philosophy

A dead session murders productivity. Model errors are expected infrastructure — switch the model, keep the retry, and the conversation continues.

Not all errors are equal. An aborted request is ignored — you cancelled, not a failover. Only non-abort failures matter.

## 🔄 How it works

```mermaid
flowchart TD
    A["⚠️ retry hook<br/>(model error)"] --> B{"abort error?"}
    B -->|"✅ Yes"| C["⏭️ Leave the retry<br/>decision untouched"]
    B -->|"❌ No"| D["🧭 stateFor(session)<br/>→ next chain model"]

    D --> E{"Candidate<br/>available?"}
    E -->|"✅ Yes"| F["🔀 switchModel()<br/>(cross-provider)"]
    F -->|"ok"| G["🔁 decision.retry = true<br/>delay 1s"]
    F -.->|"switch failed"| D
    E -->|"❌ No / capped"| H["⛔ decision.retry = false<br/>→ terminal notice"]

    K["🛑 session.deleted"] --> L["🧹 drop session state"]
    M["✏️ session.model.selected"] --> N["♻️ reset chain<br/>(ignores our own switch)"]

    style A fill:#16213e,stroke:#e94560,color:#fff
    style B fill:#16213e,stroke:#e94560,color:#fff
    style C fill:#1a1a2e,stroke:#53a8b6,color:#fff
    style D fill:#0f3460,stroke:#53a8b6,color:#fff
    style E fill:#16213e,stroke:#e94560,color:#fff
    style F fill:#0f3460,stroke:#53a8b6,color:#fff
    style G fill:#1a1a2e,stroke:#53a8b6,color:#fff
    style H fill:#1a1a2e,stroke:#e94560,color:#fff
    style K fill:#1a1a2e,stroke:#e94560,color:#fff
    style L fill:#1a1a2e,stroke:#53a8b6,color:#fff
    style M fill:#1a1a2e,stroke:#e94560,color:#fff
    style N fill:#1a1a2e,stroke:#53a8b6,color:#fff
```

The chain is walked **after** the failed model. If the failed model is not in the chain, the walk starts at the head. The model just tried (`lastTarget`) and the failed model itself are skipped, so the cascade cannot ping-pong.

## 🎯 Use cases

**Model down mid-task.** You're halfway through a refactor and the model throws a 500. The conversation never breaks stride — a backup model steps in and the task keeps moving.

**Long unattended runs.** You start a big build-and-fix loop and step away. If a model fails while you're gone, the chain keeps walking instead of stalling the whole job.

**Provider outage.** Your main provider has a bad hour. Traffic shifts to the backup automatically, and the session rides out the outage.

**Graceful last resort.** Every model in the chain fails. Instead of a silent dead end, you get a clear message that the chain is exhausted and can take over manually.

## 🚀 Installation

```bash
cp model-failover.ts ~/.config/opencode/plugins/model-failover.ts
cp model-failover.jsonc ~/.config/opencode/model-failover.jsonc
```

No npm, no build step, no dependencies. OpenCode runs TypeScript natively.

## ⚙️ Configuration

Copy `model-failover.jsonc` (included in this repo) to `~/.config/opencode/` and edit:

```jsonc
{
	"enabled": true,
	"chain":
	[
		{ "model": "openrouter/deepseek/deepseek-v4.1-flash-1017", "variant": "max" },
		{ "model": "deepseek/deepseek-flash", "variant": "max" },
		{ "model": "openrouter/tencent/hy4-flash", "variant": "high" },
		{ "model": "openrouter/nvidia/nemotron-3.5-super-vl:free", "variant": "high" },
		{ "model": "openrouter/cohere/north-mini-code:free", "variant": "high" },
	],
	"log_level": "info",    // "silent" | "error" | "info" | "debug"
}
```

| Option | Type | Default | Description |
|---|---|---|---|
| `enabled` | `boolean` | `true` | Master switch. |
| `chain` | `object[]` | `[]` | Ordered model entries `{ model, variant? }` where `model` is `"providerID/modelID"`. `providerID` is everything before the first `/`; the rest is the model id. Variant can be `max`, `high`, `medium`, `low`, etc. |
| `log_level` | `string` | `"info"` | `"silent"`, `"error"`, `"info"`, or `"debug"`. |

Entries without a non-empty string `model` are filtered out at load time. A chain that is not an array becomes `[]`, and an empty chain disables the plugin's failover.

## 🪵 Logs

`~/.config/opencode/model-failover.log` (append-only). Format: `[TIMESTAMP] [LEVEL]: message`.

```bash
tail -f ~/.config/opencode/model-failover.log
```

```log
[2026-07-05T10:30:00] [INFO]: Config loaded
[2026-07-05T10:30:01] [INFO]: Loaded: 5 models
[2026-07-05T10:35:22] [INFO]: Model selected: deepseek/deepseek-flash:max
[2026-07-05T10:35:25] [INFO]: Failover ses_abc: deepseek/deepseek-flash:max -> openrouter/tencent/hy4-flash:high (switch 1)
[2026-07-05T10:36:00] [INFO]: Failover ses_abc: openrouter/tencent/hy4-flash:high -> openrouter/nvidia/nemotron-3.5-super-vl:free:high (switch 2)
[2026-07-05T10:40:00] [INFO]: Chain exhausted for ses_abc: no model left
[2026-07-05T10:45:00] [DEBUG]: Switch failed for openrouter/cohere/north-mini-code:free:high: model unavailable
[2026-07-05T10:50:00] [INFO]: Disposed
```

## 📖 Behavior

| Event | Reaction |
|---|---|
| `session.hook("retry")` with a non-abort error | Walk the chain from the failed model: `switchModel()` to the next candidate and set `decision.retry = { retry: true, delay: 1000 }`. |
| Switch fails | Log at DEBUG, mark it as `lastTarget` and advance to the next chain model. |
| Malformed chain entry (no `/`, or filtered at load time) | Silently skipped; the walk continues with the next entry. |
| Abort error (`message` contains "aborted", or `type` contains "abort") | Ignored; the retry decision is left untouched. |
| Chain empty, no `sessionID`, or no `model` | Ignored; the retry decision is left untouched. |
| Chain end or switch cap (`8`) reached | `decision.retry = false` and one synthetic terminal notice ("❌ Failover chain exhausted."). Retrying stays off until a manual model selection. |
| Already exhausted | `decision.retry = false`; no second notice. |
| Duplicate/already-tried target | Skipped (`lastTarget`) so the cascade cannot ping-pong between two models. |
| User switches model via `/models` | Resets switches/exhaustion for that session; the next failure starts the chain again. Our own `switchModel` event is ignored. |
| `session.deleted` | Drops that session's state. |
| Event stream error | Logged at ERROR unless the abort came from plugin teardown. |

## 💬 Notes

- Per-session state is a bounded `Map` (`MAX_SESSIONS`, 64); the oldest inserted session is dropped when it grows. Switch cap is `MAX_SWITCHES` (8) per session.
- The retry delay after a successful switch is `PRE_WAIT_MS` (1000 ms).
- The terminal notice is created through `session.synthetic()` with `description: "model-failover"` and `resume: false`, so it never starts another model run.
- Lifecycle events come from `ctx.event.subscribe()` filtered to `session.deleted` and `session.model.selected`; the cleanup aborts the stream, disposes the retry registration and clears state.

Less is more. :)

## 👤 Authors

- Alejandro Carraretto
- DeepSeek-V4 — assistant model during development

## 📄 License

AGPL-3.0 — version 1.1.29
