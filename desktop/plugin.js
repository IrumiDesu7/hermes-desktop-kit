// Desktop Kit for Hermes Desktop: agent tabs, settled chats, last model for new chats, usage limits.
// Plain ESM that the app loads as is: no build step, and only the SDK and React can be imported.
// Each feature is one block below. The last block turns features on and off.
import {
  atom,
  Button,
  cn,
  Codicon,
  host,
  KEYBINDS_AREA,
  PALETTE_AREA,
  ROUTES_AREA,
  SESSION_ROW_AREAS,
  SIDEBAR_NAV_AREA,
  SIDEBAR_PROFILE_GROUP_HEADER_AREA,
  Tip,
  useQuery,
  useQueryClient,
  useValue
} from '@hermes/plugin-sdk'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'

// One agent at a time, like browser profiles: the agents become round tabs at the foot of the sidebar.
// The app has no slot for this, so the plugin works on the sidebar's own markup:
// it hides the other agents and forwards every action to the app's own buttons.
const agentTabs = (() => {
  const GROUP = '[data-slot="agent-group"]'
  const NEWS = '.portal-row-mark:is([data-state="unread"], [data-state="working"], [data-state="needs-input"])'

  let sidebar = null
  let dock = null
  let drawn = ''
  let selected = null
  let viewed = null
  let frame = 0
  const owners = new Map() // agent name -> [connection, profile]
  const expandedAt = new WeakMap()

  const nameOf = group => group.getAttribute('aria-label') || ''
  const groups = () => [...(sidebar?.querySelectorAll(GROUP) || [])]
  const groupOf = name => groups().find(group => nameOf(group) === name)

  const observer = new MutationObserver(schedule)

  function schedule() {
    frame ||= requestAnimationFrame(() => {
      frame = 0
      sync()
    })
  }

  // With the headings hidden nobody can unfold a folded agent, so unfold it here.
  function unfold(button) {
    if (!button || button.disabled || button.getAttribute('aria-expanded') !== 'false') return
    if (Date.now() - (expandedAt.get(button) || 0) < 2000) return
    expandedAt.set(button, Date.now())
    button.click()
  }

  function select(name) {
    selected = name
    sync()
  }

  function forward(name, target, type, event) {
    groupOf(name)
      ?.querySelector(target)
      ?.dispatchEvent(
        new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          clientX: event.clientX,
          clientY: event.clientY,
          ctrlKey: event.ctrlKey,
          metaKey: event.metaKey
        })
      )
  }

  function drawTab(group) {
    const name = nameOf(group)
    const isSelected = name === selected
    const hasNews = !isSelected && Boolean(group.querySelector(NEWS))

    const tab = document.createElement('button')
    tab.type = 'button'
    tab.className = 'agent-tabs-tab'
    tab.title = name
    tab.dataset.agent = name
    tab.setAttribute('aria-pressed', String(isSelected))
    tab.setAttribute('aria-label', hasNews ? `${name}, has activity` : name)

    const avatar = group.querySelector('.portal-agent-avatar')?.cloneNode(true)
    if (avatar) {
      avatar.setAttribute('aria-hidden', 'true')
      tab.append(avatar)
    }
    if (isSelected || !avatar) {
      const label = document.createElement('span')
      label.className = 'agent-tabs-name'
      label.textContent = name
      tab.append(label)
    }
    if (hasNews) {
      const dot = document.createElement('span')
      dot.className = 'agent-tabs-dot'
      tab.append(dot)
    }
    tab.addEventListener('click', () => select(name))
    tab.addEventListener('dblclick', event => forward(name, '.portal-agent-chat', 'click', event))
    tab.addEventListener('contextmenu', event => {
      event.preventDefault()
      event.stopPropagation()
      forward(name, '[data-slot="agent-heading"]', 'contextmenu', event)
    })
    return tab
  }

  function drawDock(list) {
    if (!dock) {
      dock = document.createElement('div')
      dock.className = 'agent-tabs'
      dock.setAttribute('role', 'group')
      dock.setAttribute('aria-label', 'Agents')
      drawn = ''
    }
    if (dock.parentElement !== sidebar) sidebar.append(dock)
    const tabs = list.map(drawTab)
    const next = tabs.map(tab => tab.outerHTML).join('')
    if (next === drawn) return
    const focused = dock.contains(document.activeElement) ? document.activeElement.dataset.agent : null
    drawn = next
    dock.replaceChildren(...tabs)
    if (focused) tabs.find(tab => tab.dataset.agent === focused)?.focus()
  }

  function filterPins(searching) {
    const owner = owners.get(selected)
    for (const row of sidebar.querySelectorAll('[data-slot="pinned-section"] [data-session-key]')) {
      let other = false
      try {
        const [connection, profile] = JSON.parse(row.dataset.sessionKey)
        other = Boolean(owner) && ((connection || 'local') !== (owner[0] || 'local') || profile !== owner[1])
      } catch {
        other = false
      }
      row.toggleAttribute('data-tab-off', !searching && other)
    }
  }

  function sync() {
    if (!sidebar?.isConnected) return
    const searching = Boolean(sidebar.querySelector('.portal-sidebar-search input')?.value.trim())
    sidebar.dataset.agentTabs = searching ? 'search' : 'on'
    if (!searching) {
      sidebar.querySelectorAll('[data-slot="gateway-heading"][data-tone="online"] .portal-machine-row').forEach(unfold)
    }

    const list = groups()
    if (!list.length) {
      dock?.remove()
      return
    }
    for (const group of list) {
      const owner = group.querySelector('[data-agent-owner]')
      if (owner) owners.set(nameOf(group), JSON.parse(owner.dataset.agentOwner))
    }

    // Opening a chat of another agent, for example from search, moves the tab along.
    const current = list.find(group => group.getAttribute('aria-current') === 'true')
    if (current && nameOf(current) !== viewed) {
      viewed = nameOf(current)
      selected = viewed
    }
    if (!searching && !list.some(group => nameOf(group) === selected)) selected = nameOf(current || list[0])

    for (const group of list) {
      const off = !searching && nameOf(group) !== selected
      group.toggleAttribute('data-tab-off', off)
      if (!off && !searching) unfold(group.querySelector('.portal-agent-collapse'))
    }
    filterPins(searching)
    if (!searching) drawDock(list)
  }

  function attach() {
    const found = document.querySelector('.portal-sidebar')
    if (found === sidebar && (!found || dock?.parentElement === found)) return
    if (found !== sidebar) {
      observer.disconnect()
      sidebar = found
      if (!sidebar) return
      observer.observe(sidebar, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['aria-current', 'aria-expanded', 'aria-label', 'data-state', 'data-tone']
      })
    }
    sync()
  }

  // The app's New chat follows the chat on screen. Follow the selected tab instead.
  function redirectNewChat(event) {
    if (!event.target.closest?.('.portal-new-session-main')) return
    const group = groupOf(selected)
    if (!group || group.getAttribute('aria-current') === 'true' || !group.querySelector('.portal-agent-new')) return
    event.preventDefault()
    event.stopImmediatePropagation()
    forward(selected, '.portal-agent-new', 'click', event)
  }

  // Cmd+N follows the chat on screen too. The app sees the key before a plugin can, so let it act and
  // then ask for the right agent: a newer request replaces the older one, so only one chat opens.
  function redirectShortcut(event) {
    if (event.key?.toLowerCase() !== 'n' || event.shiftKey || event.altKey || event.repeat) return
    const isMac = navigator.platform.startsWith('Mac')
    if (isMac ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) return
    const name = selected
    const group = groupOf(name)
    const owner = owners.get(name)
    if (!owner || !group || group.getAttribute('aria-current') === 'true' || !newChatUsesDefaultKey()) return
    const [connectionId, profile] = owner
    setTimeout(() => {
      if (event.defaultPrevented) void host.newChat(connectionId ? { connectionId, profile } : profile)
    })
  }

  function newChatUsesDefaultKey() {
    try {
      const custom = JSON.parse(localStorage.getItem('hermes.desktop.keybinds') || '{}')['session.new']
      return !custom || custom.includes('mod+n')
    } catch {
      return true
    }
  }

  const onInput = event => {
    if (sidebar?.contains(event.target)) schedule()
  }

  const CSS = `
  .portal-sidebar[data-agent-tabs] {
    --portal-sidebar-inset: 1rem;
    --portal-sidebar-bleed: 0.5rem;
    --portal-sidebar-gutter: 0.5rem;
    --portal-sidebar-head-start: 1rem;
    --portal-sidebar-head-end: 0.5rem;
    --portal-sidebar-head-bottom: 1rem;
    --portal-sidebar-actions-gap: 0.5rem;
    --portal-sidebar-action-pad: 0.5rem;
    --portal-sidebar-section-gap: 0.25rem;
    --portal-sidebar-label-size: 0.75rem;
    --portal-sidebar-label-bottom: 0.25rem;
    --portal-sidebar-dot-gap: 0.5rem;
    --portal-sidebar-pin-row: 2.25rem;
    --portal-sidebar-chat-row: 2.25rem;
    --portal-sidebar-chat-start: 0.5rem;
    --portal-sidebar-chat-end: 0.5rem;
    --portal-sidebar-chat-dot-gap: 0.5rem;
    --portal-sidebar-chat-title: 0.5rem;
    --portal-sidebar-chats-pad: 0;
    --portal-sidebar-agent-inset: 0;
    --portal-sidebar-machine-pad: 0px;
    --portal-sidebar-machine-radius: 0px;
    --portal-sidebar-machine-fill: transparent;
  }
  .portal-sidebar[data-agent-tabs] [data-tab-off],
  .portal-sidebar[data-agent-tabs] .portal-new-session-picker,
  .portal-sidebar[data-agent-tabs] .portal-row-mark:empty,
  .portal-sidebar[data-agent-tabs='on'] [data-slot='agent-section'] > .portal-section-header,
  .portal-sidebar[data-agent-tabs='on'] [data-slot='agent-heading'],
  .portal-sidebar[data-agent-tabs='on'] [data-slot='gateway-heading'][data-tone='online'],
  .portal-sidebar[data-agent-tabs='on'] [data-slot='gateway-group']:has([data-tab-off]):not(:has([data-slot='agent-group']:not([data-tab-off]))),
  .portal-sidebar[data-agent-tabs='on'] [data-slot='pinned-section'][data-open='true']:has([data-tab-off]):not(:has([data-session-key]:not([data-tab-off]))) {
    display: none;
  }
  .portal-sidebar[data-agent-tabs='on'] .portal-session-meta-agent { display: none; }
  .portal-sidebar[data-agent-tabs] .portal-agent-body-clip { display: flex; flex-direction: column; }
  .portal-sidebar[data-agent-tabs] .portal-agent-header-slot { order: 1; padding: 0; }
  .agent-tabs {
    order: 99;
    display: flex;
    flex: none;
    align-items: center;
    justify-content: center;
    gap: 0.375rem;
    padding: 0.5rem;
    overflow-x: auto;
    scrollbar-width: none;
  }
  .agent-tabs-tab {
    position: relative;
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 0.5rem;
    height: 2rem;
    padding: 0 0.25rem;
    border-radius: 1rem;
    color: var(--ui-text-primary);
    font-size: 0.8125rem;
    cursor: pointer;
  }
  .agent-tabs-tab .portal-agent-avatar { width: 1.5rem; height: 1.5rem; border-radius: 50%; }
  .agent-tabs-tab[aria-pressed='true'] { padding-inline-end: 0.75rem; background: var(--portal-sidebar-press); }
  .agent-tabs-tab[aria-pressed='false'] .portal-agent-avatar { opacity: 0.55; }
  .agent-tabs-tab[aria-pressed='false']:is(:hover, :focus-visible) .portal-agent-avatar { opacity: 1; }
  .agent-tabs-name { max-width: 9rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .agent-tabs-dot {
    position: absolute;
    top: 0.125rem;
    inset-inline-end: 0.125rem;
    width: 0.5rem;
    height: 0.5rem;
    border-radius: 50%;
    background: var(--portal-text-brand);
    box-shadow: 0 0 0 2px var(--portal-sidebar-background);
  }
  `

  return {
    register(ctx) {
      const style = document.createElement('style')
      style.textContent = CSS
      document.head.append(style)

      // The markup does not say which profile a group belongs to. This marker does.
      ctx.register({
        id: 'owner',
        area: SIDEBAR_PROFILE_GROUP_HEADER_AREA,
        data: {
          render: ({ connectionId, profile }) =>
            jsx('span', { hidden: true, 'data-agent-owner': JSON.stringify([connectionId, profile]) })
        }
      })

      window.addEventListener('click', redirectNewChat, true)
      window.addEventListener('keydown', redirectShortcut, true)
      window.addEventListener('input', onInput, true)
      const stopFocus = host.state.focusedStoredSessionId.listen(schedule)
      const timer = setInterval(attach, 1000)
      attach()

      ctx.onDispose?.(() => {
        clearInterval(timer)
        stopFocus()
        observer.disconnect()
        cancelAnimationFrame(frame)
        window.removeEventListener('click', redirectNewChat, true)
        window.removeEventListener('keydown', redirectShortcut, true)
        window.removeEventListener('input', onInput, true)
        sidebar?.querySelectorAll('[data-tab-off]').forEach(node => node.removeAttribute('data-tab-off'))
        sidebar?.removeAttribute('data-agent-tabs')
        dock?.remove()
        style.remove()
      })
    }
  }
})()

// Settle, like T3 Code: a chat that is done for now leaves the list and moves to "Settled".
// It is not archived. Sending a message in it brings it back.
// Settled chats use the app's own `hidden` flag, so this plugin must keep the list of what it hid.
const settleChats = (() => {
  const AUTO_SETTLE_DAYS = 7
  const HOUR_MS = 60 * 60 * 1000
  const PAGE = 10

  const $settled = atom({}) // durable chat id -> { id, ids, title, profile, pinned, settledAt }
  const $autoSettle = atom(false)
  const storedIds = new Map() // runtime session id -> stored session id
  const working = new Set() // chats with a settle or reopen in progress
  let storage

  const saveSettled = next => {
    $settled.set(next)
    storage.set('settled', next)
  }

  // Settle was a separate plugin first. Without its list, the chats it hid could not be reopened.
  function adoptStandaloneData() {
    if (storage.get('settled', null)) return
    for (const key of ['settled', 'autoSettle', 'keepOpen']) {
      const saved = localStorage.getItem(`hermes.plugin.settle-chats.${key}`)
      if (saved) storage.set(key, JSON.parse(saved))
    }
  }

  const durableId = row => row._lineage_root_id || row.id
  const allIds = row => [...new Set([durableId(row), row.id, ...(row._lineage_ids || [])])]
  const findSettled = id => Object.entries($settled.get()).find(([key, chat]) => key === id || chat.ids.includes(id))
  const setHidden = (chat, hidden) =>
    host.setPersistedSessionHidden(null, { sessionId: chat.id, profile: chat.profile, hidden })

  async function listChats() {
    const page = await host.listPersistedSessions(null, { profile: 'all', limit: 500 })
    return page?.sessions || []
  }

  function busyIds() {
    const busy = new Set()
    for (const [runtimeId, isBusy] of Object.entries(host.state.busyBySession.get())) {
      if (isBusy && storedIds.has(runtimeId)) busy.add(storedIds.get(runtimeId))
    }
    if (host.state.busy.get()) busy.add(host.state.focusedStoredSessionId.get())
    return busy
  }

  async function settleRow(row) {
    const key = durableId(row)
    if (working.has(key) || $settled.get()[key]) return
    working.add(key)
    const chat = {
      id: row.id,
      ids: allIds(row),
      title: row.title || row.preview || 'Untitled chat',
      profile: row.profile || 'default',
      pinned: Boolean(row.pinned),
      settledAt: Date.now()
    }
    // Save first: if the app closes halfway, the chat is still listed under Settled.
    saveSettled({ ...$settled.get(), [key]: chat })
    try {
      await setHidden(chat, true)
      if (chat.pinned) host.sessions.pin(key, false)
    } catch (error) {
      const { [key]: _, ...rest } = $settled.get()
      saveSettled(rest)
      throw error
    } finally {
      working.delete(key)
    }
  }

  async function reopen(key, { restorePin = false } = {}) {
    const chat = $settled.get()[key]
    if (!chat || working.has(key)) return
    working.add(key)
    try {
      await setHidden(chat, false)
      const { [key]: _, ...rest } = $settled.get()
      saveSettled(rest)
      // A chat the user reopened by hand is not settled automatically again.
      storage.set('keepOpen', [...new Set([...storage.get('keepOpen', []), key])])
      if (restorePin && chat.pinned) host.sessions.pin(key, true)
    } finally {
      working.delete(key)
    }
  }

  const fail = message => error => {
    console.warn('[settle-chats]', error)
    host.notify({ kind: 'error', message })
  }
  const reopenSafely = (key, options) => reopen(key, options).catch(fail('Could not reopen the chat.'))

  async function settle(sessionId) {
    const row = (await listChats()).find(chat => allIds(chat).includes(sessionId))
    if (!row) return host.notify({ kind: 'info', message: 'Send a message first. An empty chat cannot be settled.' })
    const busy = busyIds()
    if (allIds(row).some(id => busy.has(id))) {
      return host.notify({ kind: 'info', message: 'This chat is still working. Settle it when it is done.' })
    }
    await settleRow(row)
    const key = durableId(row)
    host.notify({
      kind: 'success',
      message: 'Chat settled',
      durationMs: 5000,
      action: { label: 'Undo', onClick: () => void reopenSafely(key, { restorePin: true }) }
    })
  }
  const settleSafely = id => settle(id).catch(fail('Could not settle the chat.'))

  function toggleFocused() {
    const id = host.state.focusedStoredSessionId.get()
    if (!id) return host.notify({ kind: 'info', message: 'Open a chat first.' })
    const settled = findSettled(id)
    return settled ? reopenSafely(settled[0]) : settleSafely(id)
  }

  async function reopenAll() {
    for (const key of Object.keys($settled.get())) await reopenSafely(key)
  }

  async function autoSettle() {
    if (!$autoSettle.get()) return
    const cutoff = Date.now() / 1000 - AUTO_SETTLE_DAYS * 24 * 60 * 60
    const skip = busyIds()
    skip.add(host.state.focusedStoredSessionId.get())
    storage.get('keepOpen', []).forEach(id => skip.add(id))
    for (const row of await listChats()) {
      const old = (row.last_active || row.started_at) < cutoff
      if (!old || row.pinned || row.is_active || row.source === 'cron' || allIds(row).some(id => skip.has(id))) continue
      await settleRow(row)
    }
  }
  const autoSettleSafely = () => autoSettle().catch(error => console.warn('[settle-chats]', error))

  function reopenWorkingChats() {
    for (const id of busyIds()) {
      const settled = id && findSettled(id)
      if (settled) void reopenSafely(settled[0])
    }
  }

  const stop = event => event.stopPropagation()

  function SettleButton({ sessionId }) {
    const settled = useValue($settled)
    const ref = useRef(null)
    const isSettled = Boolean(settled[sessionId])

    // The app refreshes the list a few seconds later: hide the row now.
    useLayoutEffect(() => {
      const item = ref.current?.closest('.portal-session-item')
      if (!item || !isSettled) return
      item.style.display = 'none'
      return () => {
        item.style.display = ''
      }
    }, [isSettled])

    return jsx('span', {
      ref,
      className: 'settle-chats-row',
      onPointerDown: stop,
      children: jsx(Tip, {
        label: 'Settle',
        children: jsx('button', {
          type: 'button',
          tabIndex: -1,
          'aria-label': 'Settle chat',
          className: 'settle-chats-button',
          onClick: event => {
            event.stopPropagation()
            void settleSafely(sessionId)
          },
          children: jsx(Codicon, { name: 'check' })
        })
      })
    })
  }

  function SettledSection({ profile }) {
    const settled = useValue($settled)
    const auto = useValue($autoSettle)
    const [open, setOpen] = useState(false)
    const [limit, setLimit] = useState(PAGE)
    const chats = Object.entries(settled)
      .filter(([, chat]) => chat.profile === profile)
      .sort(([, a], [, b]) => b.settledAt - a.settledAt)

    return jsxs('div', {
      className: 'settle-chats-section',
      children: [
        jsxs('button', {
          type: 'button',
          'aria-expanded': open,
          className: 'settle-chats-line settle-chats-head',
          onClick: () => setOpen(!open),
          children: [
            'Settled',
            jsx('span', { className: 'settle-chats-count', children: chats.length }),
            jsx(Codicon, { name: open ? 'chevron-down' : 'chevron-right' })
          ]
        }),
        open &&
          chats.slice(0, limit).map(([key, chat]) =>
            jsxs(
              'div',
              {
                className: 'settle-chats-item',
                children: [
                  jsx('button', {
                    type: 'button',
                    title: chat.title,
                    className: 'settle-chats-title',
                    onClick: () =>
                      host.openSession(chat.id, { profile: chat.profile }).catch(fail('Could not open the chat.')),
                    children: chat.title
                  }),
                  jsx(Tip, {
                    label: 'Reopen',
                    children: jsx('button', {
                      type: 'button',
                      'aria-label': `Reopen ${chat.title}`,
                      className: 'settle-chats-button',
                      onClick: () => void reopenSafely(key),
                      children: jsx(Codicon, { name: 'discard' })
                    })
                  })
                ]
              },
              key
            )
          ),
        open &&
          chats.length > limit &&
          jsx('button', {
            type: 'button',
            className: 'settle-chats-line',
            onClick: () => setLimit(limit + PAGE),
            children: `Show more (${chats.length - limit})`
          }),
        open &&
          jsxs('label', {
            className: 'settle-chats-line',
            children: [
              jsx('input', {
                type: 'checkbox',
                checked: auto,
                onChange: event => {
                  $autoSettle.set(event.target.checked)
                  storage.set('autoSettle', event.target.checked)
                  void autoSettleSafely()
                }
              }),
              `Auto-settle after ${AUTO_SETTLE_DAYS} days`
            ]
          })
      ]
    })
  }

  const CSS = `
  .settle-chats-row { position: absolute; top: 50%; inset-inline-end: 2.25rem; display: none; transform: translateY(-50%); }
  .portal-session-item:hover .portal-session-row:not([data-provisional]) .settle-chats-row { display: inline-flex; }
  .portal-session-item:hover .portal-session-open:has(~ * .settle-chats-row) { padding-inline-end: 1.25rem; }
  .settle-chats-button { display: inline-flex; flex: none; align-items: center; justify-content: center; width: 1.75rem; height: 1.75rem; border-radius: var(--portal-radius-control); color: var(--ui-text-tertiary); cursor: pointer; }
  .settle-chats-button:hover { background: var(--portal-sidebar-press); color: var(--ui-text-primary); }
  .settle-chats-section { display: flex; flex-direction: column; color: var(--portal-sidebar-meta); }
  .settle-chats-line { display: flex; flex: none; align-items: center; gap: 8px; width: 100%; min-width: 0; height: 32px; padding: 0 8px; border-radius: 6px; font-size: 12px; text-align: left; cursor: pointer; }
  .settle-chats-line:hover { color: var(--ui-text-primary); }
  .settle-chats-head { font-weight: 500; }
  .settle-chats-item { display: flex; align-items: center; height: 36px; padding: 0 4px 0 8px; border-radius: 6px; }
  .settle-chats-item:hover { background: var(--portal-sidebar-hover); color: var(--ui-text-primary); }
  .settle-chats-title { flex: 1; min-width: 0; height: 100%; overflow: hidden; font-size: var(--portal-type-ui-size); text-align: left; text-overflow: ellipsis; white-space: nowrap; cursor: pointer; }
  .settle-chats-item .settle-chats-button { opacity: 0; }
  .settle-chats-item:is(:hover, :focus-within) .settle-chats-button { opacity: 1; }
  .settle-chats-count { margin-inline-start: auto; font-weight: 400; font-variant-numeric: tabular-nums; }
  `

  return {
    register(ctx) {
      storage = ctx.storage
      adoptStandaloneData()
      $settled.set(storage.get('settled', {}))
      $autoSettle.set(storage.get('autoSettle', false))

      const style = document.createElement('style')
      style.textContent = CSS
      document.head.append(style)

      ctx.register({
        id: 'row',
        area: SESSION_ROW_AREAS.trailing,
        data: { render: ({ sessionId }) => jsx(SettleButton, { sessionId }) }
      })
      ctx.register({
        id: 'section',
        area: SIDEBAR_PROFILE_GROUP_HEADER_AREA,
        data: {
          render: ({ connectionId, profile }) =>
            !connectionId || connectionId === 'local' ? jsx(SettledSection, { profile }) : null
        }
      })
      ctx.register({
        id: 'toggle',
        area: PALETTE_AREA,
        data: {
          id: 'settle-chats.toggle',
          action: 'settle-chats.toggle',
          label: 'Settle or reopen this chat',
          keywords: ['settle', 'done', 'unsettle'],
          run: () => void toggleFocused()
        }
      })
      ctx.register({
        id: 'reopen-all',
        area: PALETTE_AREA,
        data: {
          id: 'settle-chats.reopen-all',
          label: 'Reopen all settled chats',
          keywords: ['settle', 'unsettle'],
          run: () => void reopenAll()
        }
      })
      ctx.register({
        id: 'key',
        area: KEYBINDS_AREA,
        data: { id: 'settle-chats.toggle', label: 'Settle or reopen this chat', defaults: [], run: () => void toggleFocused() }
      })

      const stopInfo = host.onEvent('session.info', ({ session_id, payload }) => {
        if (session_id && payload?.stored_session_id) storedIds.set(session_id, payload.stored_session_id)
        reopenWorkingChats()
      })
      const stopBusy = host.state.busyBySession.listen(reopenWorkingChats)
      const stopFocusedBusy = host.state.busy.listen(reopenWorkingChats)
      const timer = setInterval(autoSettleSafely, HOUR_MS)
      void autoSettleSafely()

      ctx.onDispose?.(() => {
        stopInfo()
        stopBusy()
        stopFocusedBusy()
        clearInterval(timer)
        style.remove()
        storedIds.clear()
      })
    }
  }
})()

// New chats start with the model and effort of the chat you have open, like T3 Code.
// With no chat open, the app's own memory of the last pick applies.
// The app alone remembers the model and the effort separately, so they can mix.
const carryModel = (() => {
  const PREFIX = 'hermes.desktop.composer.'
  const NEW_TAB_SECONDS = 15

  // Runtime session id -> { model, provider, effort } as last reported by the server.
  const routes = new Map()
  // New tabs whose agent is still starting: session id -> effort it should start with.
  const starting = new Map()

  const warn = error => console.warn('[carry-last-model]', error)

  const getEffort = async sessionId =>
    (await host.request('config.get', { key: 'reasoning', session_id: sessionId }))?.value

  // Always pass a session id: without one the server writes the global config.
  const setEffort = (sessionId, value) =>
    host.request('config.set', { key: 'reasoning', session_id: sessionId, value })

  function remember(sessionId, info) {
    // "custom" is a billing class, not a provider that a new chat can be started with.
    if (!sessionId || !info?.model || !info.provider || info.provider === 'custom') return
    routes.set(sessionId, { model: info.model, provider: info.provider, effort: info.reasoning_effort || '' })
  }

  // The app reads these keys at the moment it creates a chat.
  function carryFocused() {
    const route = routes.get(host.state.focusedSessionId.get())
    const owner = host.state.focusedSessionOwner.get()
    if (!route || !owner?.connectionId) return
    const profile = owner.profile || 'default'
    const scopes = [`.registry.${encodeURIComponent(owner.connectionId)}.${encodeURIComponent(profile)}`]
    if (owner.connectionId === 'local' && host.state.gatewayProfile.get() === profile) scopes.push('')
    for (const scope of scopes) {
      localStorage.setItem(`${PREFIX}model${scope}`, route.model)
      localStorage.setItem(`${PREFIX}provider${scope}`, route.provider)
      localStorage.setItem(`${PREFIX}model-source${scope}`, 'manual')
    }
  }

  // A chat that was already open when this plugin loaded has not reported its model yet.
  async function readOpenChat() {
    const id = host.state.activeSessionId.get()
    if (!id || routes.has(id)) return
    const [options, effort] = await Promise.all([host.request('model.options', { session_id: id }), getEffort(id)])
    // The server answers with the default model while the agent is not built: trust it only if it matches the screen.
    if (routes.has(id) || host.state.activeSessionId.get() !== id || options?.model !== host.state.model.get()) return
    remember(id, { ...options, reasoning_effort: effort })
    carryFocused()
  }

  // The app starts a new tab with the main chat's effort, which can differ from the focused chat's.
  async function matchNewTabEffort(sessionId, wanted) {
    const [live, current] = await Promise.all([host.request('session.active_list', {}), getEffort(sessionId)])
    const chat = live?.sessions?.find(s => s.id === sessionId)
    const isNewAndEmpty =
      chat && chat.message_count === 0 && !chat.preview && Date.now() / 1000 - chat.started_at < NEW_TAB_SECONDS
    if (!isNewAndEmpty || wanted === current) return
    starting.set(sessionId, wanted)
    await setEffort(sessionId, wanted)
  }

  // The agent may have started with the old effort before the change arrived.
  async function confirmEffort(sessionId, reported) {
    const wanted = starting.get(sessionId)
    if (!wanted) return
    starting.delete(sessionId)
    if (reported === wanted) return
    // A different value here means the user picked another effort in the meantime.
    if ((await getEffort(sessionId)) === wanted) await setEffort(sessionId, wanted)
  }

  return {
    register(ctx) {
      let previous = host.state.focusedSessionId.get()
      const seen = new Set([previous])

      const stopFocus = host.state.focusedSessionId.listen(id => {
        const from = routes.get(previous)
        previous = id
        carryFocused()
        if (!id || seen.has(id)) return
        seen.add(id)
        // No `from` means an empty draft was just sent: keep the effort picked there.
        if (from?.effort) matchNewTabEffort(id, from.effort).catch(warn)
      })
      const stopInfo = host.onEvent('session.info', event => {
        remember(event.session_id, event.payload)
        if (event.session_id === host.state.focusedSessionId.get()) carryFocused()
        confirmEffort(event.session_id, event.payload?.reasoning_effort).catch(warn)
      })
      readOpenChat().catch(warn)

      ctx.onDispose?.(() => {
        stopFocus()
        stopInfo()
        routes.clear()
        starting.clear()
      })
    }
  }
})()

/**
 * Usage Limits: a T3 Code-style "Limits" page for Hermes Desktop.
 * Data comes from this package's backend (dashboard/plugin_api.py) via ctx.rest.
 * Plain ESM, loaded uncompiled: jsx() calls, no JSX syntax.
 */
const usageLimits = (() => {
  const ID = 'usage-limits'
  const PATH = '/usage-limits'
  const QUERY_KEY = [ID, 'limits']

  let rest = null

  // Inline colors: arbitrary Tailwind classes in a runtime plugin are not compiled by the app.
  const FILL = {
    anthropic: 'color-mix(in oklab, #d97757 45%, transparent)',
    'openai-codex': 'color-mix(in oklab, #10a37f 40%, transparent)',
    default: 'color-mix(in oklab, #8fa8bf 38%, transparent)'
  }

  const HATCH =
    'repeating-linear-gradient(135deg, color-mix(in oklab, currentColor 12%, transparent) 0 1px, transparent 1px 7px)'

  function useNow(intervalMs) {
    const [now, setNow] = useState(() => Date.now())
    useEffect(() => {
      const t = setInterval(() => setNow(Date.now()), intervalMs)
      return () => clearInterval(t)
    }, [intervalMs])
    return now
  }

  function fmtCountdown(ms) {
    if (!(ms > 0)) return 'now'
    const mins = Math.floor(ms / 60000)
    const d = Math.floor(mins / 1440)
    const h = Math.floor((mins % 1440) / 60)
    const m = mins % 60
    if (d > 0) return `${d}d ${h}h`
    if (h > 0) return `${h}h ${m}m`
    return `${m}m`
  }

  function clamp(n) {
    return Math.max(0, Math.min(100, n))
  }

  // T3 Code's rule: compare used % with elapsed % of the window; a 5-point band counts as on pace.
  const PACE = {
    ahead: { tip: 'Ahead of pace: spending faster than the window elapses', icon: 'trendingUp' },
    on: { tip: 'On pace with the window', icon: 'gauge' },
    under: { tip: 'Under pace: headroom left for the rest of the window', icon: 'trendingDown' }
  }

  // Lucide paths (same icons T3 Code uses), drawn inline so they do not depend on the app's icon set.
  const ICON_PATHS = {
    trendingUp: ['M22 7 13.5 15.5 8.5 10.5 2 17', 'M16 7h6v6'],
    trendingDown: ['M22 17 13.5 8.5 8.5 13.5 2 7', 'M16 17h6v-6'],
    gauge: ['m12 14 4-4', 'M3.34 19a10 10 0 1 1 17.32 0'],
    reset: ['M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8', 'M21 3v5h-5']
  }

  function Icon({ name, size = 14 }) {
    return jsx('svg', {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 2,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': true,
      style: { flexShrink: 0 },
      children: ICON_PATHS[name].map(d => jsx('path', { d }, d))
    })
  }

  function paceOf(used, elapsedPct) {
    const gap = used - elapsedPct
    if (gap > 5) return 'ahead'
    if (gap < -5) return 'under'
    return 'on'
  }

  function fmtResetAt(iso, now) {
    const at = new Date(iso)
    const time = at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    const sameDay = at.toDateString() === new Date(now).toDateString()
    if (sameDay) return time
    return `${at.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })} ${time}`
  }

  const MUTED = { color: 'var(--ui-text-tertiary)' }

  function CardRow({ label, value }) {
    return jsxs('div', {
      style: { display: 'grid', gridTemplateColumns: '92px 1fr', gap: 12, lineHeight: '20px' },
      children: [jsx('span', { style: MUTED, children: label }), jsx('span', { children: value })]
    })
  }

  function HoverCard({ provider, left, used, win, now, timeLeftPct, resetMs, x }) {
    const divider = { borderTop: '1px solid var(--ui-stroke-secondary)', paddingTop: 10 }
    return jsxs('div', {
      role: 'tooltip',
      style: {
        position: 'absolute',
        top: 'calc(100% + 8px)',
        left: x,
        transform: 'translateX(-50%)',
        width: 300,
        zIndex: 50,
        padding: 14,
        borderRadius: 10,
        border: '1px solid var(--ui-stroke-secondary)',
        background: 'var(--ui-bg-elevated, var(--ui-bg-card))',
        color: 'var(--foreground)',
        boxShadow: '0 12px 32px rgba(0,0,0,0.35)',
        fontSize: 13,
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        pointerEvents: 'none'
      },
      children: [
        jsx('div', { style: { fontSize: 14, fontWeight: 500 }, children: provider.label }),
        (provider.plan || provider.host) &&
          jsxs('div', {
            style: divider,
            children: [
              provider.plan && jsx(CardRow, { label: 'Plan', value: provider.plan }),
              provider.host && jsx(CardRow, { label: 'Signed in', value: provider.host })
            ]
          }),
        jsxs('div', {
          style: divider,
          children: [
            jsx(CardRow, { label: 'Left', value: left === null ? '—' : `${left}%` }),
            resetMs !== null &&
              jsx(CardRow, { label: 'Resets', value: `${fmtResetAt(win.resets_at, now)} · in ${fmtCountdown(resetMs)}` }),
            timeLeftPct !== null &&
              jsx(CardRow, { label: 'Even pace', value: `${Math.round(timeLeftPct)}% left by now` }),
            used !== null && used > 0 && resetMs !== null &&
              jsx(CardRow, { label: 'Restores', value: `+${Math.round(used)}% at reset` })
          ]
        })
      ]
    })
  }

  function Row({ provider, win, now }) {
    const [hoverX, setHoverX] = useState(null)
    const used = typeof win.used_percent === 'number' ? clamp(win.used_percent) : null
    const left = used === null ? null : Math.round(100 - used)
    const resetMs = win.resets_at ? Date.parse(win.resets_at) - now : null
    // Marker = share of the window's time still left ("even pace"). Bar past the marker = under pace.
    const timeLeftPct =
      win.window_mins && resetMs !== null ? clamp((resetMs / (win.window_mins * 60000)) * 100) : null
    const pace = used === null || timeLeftPct === null ? null : PACE[paceOf(used, 100 - timeLeftPct)]
    const onMove = e => {
      const box = e.currentTarget.getBoundingClientRect()
      setHoverX(Math.max(150, Math.min(box.width - 150, e.clientX - box.left)))
    }

    return jsxs('div', {
      className: 'flex items-center rounded-lg px-5 py-4',
      style: { gap: 24, border: '1px solid var(--ui-stroke-secondary)' },
      children: [
        jsxs('div', {
          className: 'shrink-0',
          style: { width: 176 },
          children: [
            jsx('div', { className: 'text-sm', style: { color: 'var(--ui-text-secondary)' }, children: win.label }),
            jsxs('div', {
              className: 'mt-1 flex items-baseline',
              style: { gap: 6 },
              children: [
                jsx('span', {
                  className: 'text-3xl font-semibold tabular-nums',
                  children: left === null ? '—' : `${left}%`
                }),
                jsx('span', { className: 'text-sm', style: MUTED, children: 'left' }),
                pace &&
                  jsx(Tip, {
                    label: pace.tip,
                    children: jsx('span', {
                      role: 'img',
                      'aria-label': pace.tip,
                      style: { ...MUTED, display: 'inline-flex', alignSelf: 'center' },
                      children: jsx(Icon, { name: pace.icon })
                    })
                  })
              ]
            })
          ]
        }),
        jsxs('div', {
          className: 'relative flex-1',
          style: { height: 44 },
          onMouseMove: onMove,
          onMouseLeave: () => setHoverX(null),
          children: [
            jsxs('div', {
              className: 'absolute inset-0 overflow-hidden rounded-md',
              style: { backgroundImage: HATCH },
              children: [
                left !== null &&
                  jsx('div', {
                    className: 'absolute inset-y-0 left-0 rounded-md',
                    style: {
                      width: `${left}%`,
                      background: FILL[provider.id] || FILL.default,
                      transition: 'width 500ms'
                    }
                  }),
                timeLeftPct !== null &&
                  jsx('div', {
                    className: 'absolute rounded-full',
                    style: {
                      left: `clamp(3px, calc(${timeLeftPct}% - 1px), calc(100% - 5px))`,
                      top: 4,
                      bottom: 4,
                      width: 2,
                      background: 'var(--foreground)'
                    }
                  }),
                resetMs !== null &&
                  jsxs('div', {
                    className: 'absolute flex items-center rounded text-xs tabular-nums',
                    style: {
                      right: 8,
                      top: '50%',
                      transform: 'translateY(-50%)',
                      gap: 4,
                      padding: '2px 8px',
                      color: 'var(--ui-text-secondary)',
                      background: 'color-mix(in oklab, var(--ui-bg-card, var(--ui-bg-primary)) 85%, transparent)'
                    },
                    children: [jsx(Icon, { name: 'reset', size: 12 }), fmtCountdown(resetMs)]
                  })
              ]
            }),
            hoverX !== null &&
              jsx(HoverCard, { provider, left, used, win, now, timeLeftPct, resetMs, x: hoverX })
          ]
        })
      ]
    })
  }

  function ProviderSection({ provider, now }) {
    return jsxs('section', {
      className: 'flex flex-col',
      style: { gap: 12 },
      children: [
        jsxs('div', {
          className: 'flex items-center gap-2 text-base font-medium',
          children: provider.label
        }),
        !provider.available &&
          jsx('div', {
            className: 'rounded-lg px-5 py-4 text-sm',
            style: { ...MUTED, border: '1px solid var(--ui-stroke-secondary)' },
            children: provider.reason || 'Limits are not available for this account.'
          }),
        ...provider.windows.map(win => jsx(Row, { provider, win, now }, win.id)),
        ...(provider.details || []).map((d, i) =>
          jsx('div', { className: 'text-xs',
                      style: MUTED, children: d }, `d${i}`)
        )
      ]
    })
  }

  function LimitsPage() {
    const queryClient = useQueryClient()
    const now = useNow(30000)
    const [refreshing, setRefreshing] = useState(false)
    const { data, error, isLoading } = useQuery({
      queryKey: QUERY_KEY,
      queryFn: () => rest('/limits'),
      refetchInterval: 120000
    })

    const refresh = async () => {
      setRefreshing(true)
      try {
        queryClient.setQueryData(QUERY_KEY, await rest('/refresh', { method: 'POST' }))
      } catch (e) {
        queryClient.invalidateQueries({ queryKey: QUERY_KEY })
      } finally {
        setRefreshing(false)
      }
    }

    const providers = (data && data.providers) || []

    return jsx('div', {
      className: 'h-full overflow-y-auto',
      children: jsxs('div', {
        className: 'mx-auto flex max-w-4xl flex-col px-8 py-8',
        style: { gap: 32 },
        children: [
          jsxs('div', {
            className: 'flex items-center justify-between',
            children: [
              jsx('h1', { className: 'text-lg font-semibold', children: 'Usage limits' }),
              jsxs('div', {
                className: 'flex items-center gap-3',
                children: [
                  data &&
                    jsx('span', {
                      className: 'text-xs',
                      style: MUTED,
                      children: `Updated ${new Date(data.fetched_at).toLocaleTimeString()}`
                    }),
                  jsx(Button, {
                    variant: 'ghost',
                    size: 'sm',
                    disabled: refreshing,
                    onClick: refresh,
                    children: jsx(Codicon, { name: 'refresh', className: cn(refreshing && 'animate-spin') })
                  })
                ]
              })
            ]
          }),
          isLoading && jsx('div', { className: 'text-sm', style: MUTED, children: 'Loading limits…' }),
          error &&
            jsx('div', {
              className: 'text-sm',
              style: MUTED,
              children:
                'Could not reach the plugin backend. Check that desktop-kit is enabled, then quit and reopen Hermes.'
            }),
          !isLoading && !error && providers.length === 0 &&
            jsx('div', {
              className: 'text-sm',
              style: MUTED,
              children: 'No connected provider reports subscription limits.'
            }),
          ...providers.map(p => jsx(ProviderSection, { provider: p, now }, p.id))
        ]
      })
    })
  }

  return {
    register(ctx) {
      rest = ctx.rest
      ctx.register({ id: 'page', area: ROUTES_AREA, data: { path: PATH }, render: () => jsx(LimitsPage, {}) })
      ctx.register({ id: 'nav', area: SIDEBAR_NAV_AREA, data: { path: PATH, label: 'Usage limits', codicon: 'dashboard' } })
    }
  }
})()

const FEATURES = [
  { id: 'agent-tabs', label: 'Agent tabs', feature: agentTabs },
  { id: 'settle-chats', label: 'Settle chats', feature: settleChats },
  { id: 'carry-model', label: 'New chats keep the last model', feature: carryModel },
  { id: 'usage-limits', label: 'Usage limits', feature: usageLimits }
]

// Runs one feature with its own cleanup, so it can stop while the others keep running.
function start(ctx, feature) {
  const disposers = []
  feature.register({
    rest: ctx.rest,
    storage: ctx.storage,
    register: contribution => disposers.push(ctx.register(contribution)),
    onDispose: dispose => disposers.push(dispose)
  })
  return () => disposers.splice(0).forEach(dispose => dispose?.())
}

export default {
  id: 'desktop-kit',
  name: 'Desktop Kit',
  register(ctx) {
    const running = new Map()
    const isOn = id => !ctx.storage.get('off', []).includes(id)

    for (const { id, label, feature } of FEATURES) {
      if (isOn(id)) running.set(id, start(ctx, feature))
      ctx.register({
        id: `switch-${id}`,
        area: PALETTE_AREA,
        data: {
          id: `desktop-kit.switch-${id}`,
          label: `Desktop Kit: ${label}`,
          detail: () => (isOn(id) ? 'On' : 'Off'),
          detailVariant: 'state',
          run: () => {
            const off = ctx.storage.get('off', [])
            if (isOn(id)) {
              ctx.storage.set('off', [...off, id])
              running.get(id)?.()
              running.delete(id)
            } else {
              ctx.storage.set('off', off.filter(other => other !== id))
              running.set(id, start(ctx, feature))
            }
          }
        }
      })
    }
    ctx.onDispose?.(() => running.forEach(stop => stop()))
  }
}
