# Hermes Desktop Kit

One plugin that makes the Hermes desktop app calmer. Settling chats, the limits page and the limits card are inspired by [T3 Code](https://github.com/pingdotgg/t3code). The waiting chats, the approvals in view and the limits line are inspired by [refurnish](https://github.com/maria-rcks/refurnish). This is an unofficial community plugin.

| Feature | What it does |
|---|---|
| Agent tabs | Shows one agent at a time. Switch with the round tabs at the bottom of the sidebar. |
| Needs you | Puts the chats that wait for you at the top of each agent, with the exact command or question. Failed chats and unread replies are listed there too, until you open them. Running chats are listed under **Working**. |
| Keep approvals in view | An approval stays above the input when you scroll up. For a question, a bar takes you to it. |
| Settle chats | Moves a finished chat out of the list, into **Settled**. A new message brings it back. |
| Last model for new chats | A new chat starts with the model and effort of the chat you have open. |
| Usage limits | A page with the remaining limits of Claude, Codex, OpenRouter and OpenCode Go. |
| Limits in the top right corner | A card with the limits of this chat's provider. The mark on a bar shows how much of the time is left. The chat text moves left to make room. |
| Limits under the input | One line that shows how full this chat's context is. In a narrow chat, where the card does not fit, it also shows the session and weekly limits. |

## Install

```sh
hermes plugins install IrumiDesu7/hermes-desktop-kit --enable
```

1. In the app, press Cmd+K, type "Plugins", and turn on **Desktop Kit**.
2. Quit and reopen Hermes. The usage limits page needs this once.

## Use

- **Needs you:** click a chat to open it, then answer there. The list itself has no approve buttons.
- **Settle a chat:** hover over it and click the check mark. **Undo** shows for 5 seconds.
- **Settle old chats automatically:** open **Settled** and tick **Auto-settle after 7 days**. It is off at first. Pinned chats are skipped.
- **Agent tabs:** right-click a tab for the agent's menu. Double-click it to open the agent's permanent chat. **New chat** and Cmd+N start a chat with the selected agent.
- **Limits in the top right corner:** hover over a bar for the reset time. Click it to open the usage limits page. Click the provider's name to fold the card. Amber means 20% left or less, or that the limit would run out before its reset. Red means 10% left or less.
- **Limits under the input:** a value changes color at 20% left or less. Click the line to open the usage limits page.
- **Turn one feature off:** press Cmd+K and type "Desktop Kit".

## Before you turn off Settle or remove the plugin

Press Cmd+K and run **Reopen all settled chats**. Settled chats use the app's own hidden flag, so they stay hidden if you skip this step.

## Known limits

- Written for Hermes Desktop 1.1.0 canary on macOS, with the redesigned interface.
- Agent tabs, Needs you and Keep approvals in view depend on the app's internal markup. An app update can break them. If that happens, turn the feature off.
- Agent tabs hides the sidebar buttons for a new agent and a new group chat.
- Settled chats may not show in the app's search.
- Settle, Needs you, the limits card and the limits line work for agents on this device, not for remote machines.
- **Needs you** shows "Needs your input" for a password, a secret, or a question that was asked before the app was open.
- A chat that was already running when the app opened shows no time.
- A failure that happened while the app was closed is not listed under **Needs you**.
- **Needs you** reads the app's own unread marks. A reply that arrived while the app was closed can be missing there.
- While an approval waits, the app's "Jump to approval" button is hidden, because the card is already in view.

## Privacy

The usage limits page reads the credentials that Hermes or OpenCode already stores on your machine. It sends each one only to its own provider, to ask for your limits. The plugin has no analytics and no server of its own.

## License

MIT
