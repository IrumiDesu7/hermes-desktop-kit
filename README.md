# Hermes Desktop Kit

One plugin that makes the Hermes desktop app calmer. Settling chats and the limits page are inspired by [T3 Code](https://github.com/pingdotgg/t3code). This is an unofficial community plugin.

| Feature | What it does |
|---|---|
| Agent tabs | Shows one agent at a time. Switch with the round tabs at the bottom of the sidebar. |
| Settle chats | Moves a finished chat out of the list, into **Settled**. A new message brings it back. |
| Last model for new chats | A new chat starts with the model and effort of the chat you have open. |
| Usage limits | A page with the remaining limits of Claude, Codex, OpenRouter and OpenCode Go. |

## Install

```sh
hermes plugins install IrumiDesu7/hermes-desktop-kit --enable
```

1. In the app, press Cmd+K, type "Plugins", and turn on **Desktop Kit**.
2. Quit and reopen Hermes. The usage limits page needs this once.

## Use

- **Settle a chat:** hover over it and click the check mark. **Undo** shows for 5 seconds.
- **Settle old chats automatically:** open **Settled** and tick **Auto-settle after 7 days**. It is off at first. Pinned chats are skipped.
- **Agent tabs:** right-click a tab for the agent's menu. Double-click it to open the agent's permanent chat. **New chat** and Cmd+N start a chat with the selected agent.
- **Turn one feature off:** press Cmd+K and type "Desktop Kit".

## Before you turn off Settle or remove the plugin

Press Cmd+K and run **Reopen all settled chats**. Settled chats use the app's own hidden flag, so they stay hidden if you skip this step.

## Known limits

- Tested only with Hermes Desktop 1.0.8 canary on macOS, with the redesigned interface.
- Agent tabs depends on the app's internal sidebar markup. An app update can break it. If that happens, turn the feature off.
- Agent tabs hides the sidebar buttons for a new agent and a new group chat.
- Settled chats may not show in the app's search.
- Settle works for agents on this device, not for remote machines.

## Privacy

The usage limits page reads the credentials that Hermes or OpenCode already stores on your machine. It sends each one only to its own provider, to ask for your limits. The plugin has no analytics and no server of its own.

## License

MIT
