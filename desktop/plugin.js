// Desktop Kit for Hermes Desktop: agent tabs, waiting chats, approvals in view, settled chats,
// last model for new chats, usage limits.
// Plain ESM that the app loads as is: no build step, and only the SDK and React can be imported.
// Each feature is one block below. The last block turns features on and off.
import {
  atom,
  Button,
  cn,
  Codicon,
  COMPOSER_AREAS,
  host,
  KEYBINDS_AREA,
  PALETTE_AREA,
  queryClient,
  ROUTES_AREA,
  SESSION_ROW_AREAS,
  SIDEBAR_NAV_AREA,
  SIDEBAR_PROFILE_GROUP_HEADER_AREA,
  Tip,
  useComposerSession,
  useQuery,
  useQueryClient,
  useValue
} from '@hermes/plugin-sdk'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'

// Which chats of the agents on this device run now, what each one waits for, and which ones failed
// or have an unread reply. Read-only.
// It runs only while a feature uses it. The app has no slot or atom for this, so it asks the server.
const liveChats = (() => {
  const POLL_MS = 5000
  const QUIET_POLL_MS = 15000 // only unread or failed chats: nothing runs
  const NOISY_MS = 2000
  const ROWS_MS = 15000
  const AGENTS_MS = 5 * 60 * 1000
  const ROW_RETRY_MS = 5000
  const ROW_RETRY_MAX_MS = 60 * 1000
  const RUNNING = ['starting', 'working', 'streaming']

  // { key, id, runtimeId, ids, profile, title, state: 'needs' | 'failed' | 'unread' | 'working', kind, waits: [text], since }
  const $chats = atom([])
  const questions = new Map() // runtime id -> the questions its clarify tool asks now
  const cards = new Set() // chats with an approval that can outlive its turn, such as a folder request
  const turnStarts = new Map() // key -> ms, only when this plugin saw the turn start
  const waitStarts = new Map() // key -> ms, only when this plugin saw the wait start
  const seenAgents = new Set() // agents with a finished snapshot: their next new chat has just started
  const rowRetries = new Map() // id without a row -> { at, wait }: hidden chats never get one
  const endedTurns = new Map() // runtime id -> { text, at } for a failed turn, else null, until its stored chat is known
  let failures = {} // key -> { text, at }: failed chats that the user has not opened since
  let storage = null
  let rows = new Map() // every id of a listed chat -> its row
  let rowsAt = 0
  let rowsOld = true
  let agents = []
  let agentsAt = 0
  let users = 0
  let run = 0
  let timer = 0
  let dueAt = 0
  let busy = false
  let again = false
  let stops = []

  const isLocal = connectionId => !connectionId || connectionId === 'local'
  const keyOf = (profile, id) => `${profile}\n${id}`
  const isLive = chat => chat.state === 'needs' || chat.state === 'working'

  function schedule(delay) {
    if (!users) return
    const at = Date.now() + delay
    if (timer && dueAt <= at) return
    clearTimeout(timer)
    dueAt = at
    timer = setTimeout(() => {
      timer = 0
      void refresh()
    }, delay)
  }

  async function listAgents() {
    const home = host.state.gatewayProfile.get() || 'default'
    if (Date.now() - agentsAt > AGENTS_MS || !agents.includes(home)) {
      agentsAt = Date.now()
      const routes = await host.profileRoutes().catch(() => [])
      agents = [...new Set([home, ...routes.filter(route => route.mode === 'local').map(route => route.profile)])]
    }
    return agents
  }

  async function findRows(ids) {
    const missing = ids.filter(id => !rows.has(id))
    const isDue = rowsOld && Date.now() - rowsAt >= ROWS_MS
    if (!isDue && !missing.some(id => Date.now() >= (rowRetries.get(id)?.at || 0))) return
    rowsAt = Date.now()
    rowsOld = false
    const page = await host.listPersistedSessions(null, { profile: 'all', limit: 500 }).catch(() => null)
    if (page?.sessions) rows = new Map()
    else rowsOld = true
    for (const row of page?.sessions || []) {
      if (row.hidden) continue
      for (const id of [row.id, row._lineage_root_id, ...(row._lineage_ids || [])]) if (id) rows.set(id, row)
    }
    for (const id of missing) {
      const wait = Math.min((rowRetries.get(id)?.wait || ROW_RETRY_MS / 2) * 2, ROW_RETRY_MAX_MS)
      if (rows.has(id)) rowRetries.delete(id)
      else rowRetries.set(id, { at: Date.now() + wait, wait })
    }
  }

  const rowIds = row => [row.id, row._lineage_root_id, ...(row._lineage_ids || [])].filter(Boolean)
  const rowKey = (row, profile) => keyOf(row.profile || profile || 'default', row._lineage_root_id || row.id)

  // The app's own unread marks: agent -> chat ids. It adds one when a chat ends off screen and removes it
  // when the chat is opened. A plugin has no atom for them.
  function readMarks() {
    try {
      const marks = JSON.parse(localStorage.getItem('hermes.desktop.unreadFinishedSessions') || '{}') || {}
      // An id that starts with a null character belongs to an agent's own chat, which has no row.
      return new Map(
        Object.entries(marks).map(([profile, ids]) => [profile, new Set(ids.filter(id => !id.startsWith('\0')))])
      )
    } catch {
      return new Map()
    }
  }

  function setFailure(key, failure) {
    if (!failure && !failures[key]) return
    const { [key]: _, ...rest } = failures
    failures = failure ? { ...rest, [key]: failure } : rest
    storage?.set('failures', failures)
  }

  // Ties each ended turn to its stored chat. A new turn in the same chat clears the failure.
  function noteFailures(found) {
    const focused = host.state.focusedStoredSessionId.get()
    for (const { chat, profile } of found) {
      const row = rows.get(chat.session_key || chat.id)
      if (!row) continue
      const key = rowKey(row, profile)
      if (RUNNING.includes(chat.status)) setFailure(key, null)
      else if (endedTurns.has(chat.id)) {
        setFailure(key, rowIds(row).includes(focused) ? null : endedTurns.get(chat.id))
        endedTurns.delete(chat.id)
      }
    }
  }

  // Chats that ended while the user was elsewhere: the failed ones first, then the newest reply first.
  function endedChats(marks, taken) {
    const focused = host.state.focusedStoredSessionId.get()
    const ended = []
    for (const row of new Set(rows.values())) {
      const ids = rowIds(row)
      const key = rowKey(row)
      if (row.source === 'cron' || taken.has(key) || ids.includes(focused)) continue
      const marked = marks.get(row.profile || 'default')
      if (!row.unread && !ids.some(id => marked?.has(id))) continue
      const failure = failures[key]
      ended.push({
        key,
        id: row.id,
        runtimeId: null,
        ids: [...new Set(ids)],
        profile: row.profile || 'default',
        title: row.title || row.preview || 'Untitled chat',
        state: failure ? 'failed' : 'unread',
        kind: null,
        waits: [failure ? `Failed: ${failure.text}` : 'Unread reply'],
        since: failure?.at || (row.last_active || row.started_at || 0) * 1000 || null
      })
    }
    return ended.sort((a, b) => (a.state === b.state ? b.since - a.since : a.state === 'failed' ? -1 : 1))
  }

  // Opening a chat counts as reading it.
  function markOpened(id) {
    const row = id && rows.get(id)
    if (row) {
      row.unread = false
      setFailure(rowKey(row), null)
    }
    schedule(200)
  }

  // The same words as the app's card: the folder or site, else the command, else the description.
  function approvalText(approval) {
    const command = String(approval.command || '').trim()
    const isPlaceholder = !command || /^<[^>]+> \(/.test(command)
    const isCommand = !approval.kind || approval.kind === 'command'
    const target = approval.path || approval.label || approval.host
    return target || (isCommand && !isPlaceholder ? command : String(approval.description || '').trim() || command)
  }

  async function readWait(profile, runtimeId) {
    const reply = await host.request('approval.pending', { session_id: runtimeId, profile }).catch(() => null)
    const approvals = reply?.approvals || []
    if (reply && !approvals.length) cards.delete(runtimeId)
    if (approvals.length) {
      return { kind: 'approval', waits: approvals.map(item => approvalText(item) || 'Needs your approval') }
    }
    if (questions.has(runtimeId)) return { kind: 'question', waits: questions.get(runtimeId) }
    // A password, a secret or an unseen question. The server does not say which one, so neither does the row.
    return { kind: 'input', waits: ['Needs your input'] }
  }

  async function readAgent(profile) {
    // The open socket answers for every agent on this device. It never starts another agent's backend.
    const reply = await host.request('session.active_list', { profile })
    const live = (reply?.sessions || []).filter(
      chat => chat.status === 'waiting' || RUNNING.includes(chat.status) || cards.has(chat.id) || endedTurns.has(chat.id)
    )
    return Promise.all(
      live.map(async chat => {
        const asks = chat.status === 'waiting' || cards.has(chat.id)
        const wait = asks ? await readWait(profile, chat.id) : null
        const waits = wait && (chat.status === 'waiting' || wait.kind === 'approval')
        return { chat, profile, wait: waits ? wait : null }
      })
    )
  }

  function describe({ chat, profile, wait }) {
    const id = chat.session_key || chat.id
    const row = rows.get(id)
    if (!wait) {
      // No row means a hidden chat, an agent's own chat or a job: nothing the list would show.
      if (!row || !RUNNING.includes(chat.status) || (row.source || chat.source) === 'cron') return null
    }
    const owner = row?.profile || profile
    const key = keyOf(owner, row?._lineage_root_id || id)
    const now = seenAgents.has(profile) ? Date.now() : null
    // Null means that it was already running: its real start is unknown, so no time is shown.
    if (!turnStarts.has(key)) turnStarts.set(key, now)
    if (!wait) waitStarts.delete(key)
    else if (!waitStarts.has(key)) waitStarts.set(key, now)
    return {
      key,
      id: row?.id || id,
      runtimeId: chat.id,
      ids: [...new Set([chat.id, id, row?.id, row?._lineage_root_id, ...(row?._lineage_ids || [])].filter(Boolean))],
      profile: owner,
      title: chat.title || row?.title || row?.preview || chat.preview || 'Untitled chat',
      state: wait ? 'needs' : 'working',
      kind: wait?.kind || null,
      waits: wait?.waits || [],
      since: (wait ? waitStarts.get(key) : turnStarts.get(key)) || null
    }
  }

  async function refresh() {
    if (busy) {
      again = true
      return
    }
    busy = true
    const mine = run
    try {
      let next = []
      if (isLocal(host.state.connectionId.get())) {
        const names = await listAgents()
        const replies = await Promise.all(names.map(name => readAgent(name).catch(() => null)))
        const found = replies.flatMap(reply => reply || [])
        const marks = readMarks()
        await findRows([...found.map(({ chat }) => chat.session_key || chat.id), ...[...marks.values()].flatMap(ids => [...ids])])
        if (mine !== run) return
        noteFailures(found)
        const failed = names.filter((_, index) => !replies[index])
        // An agent that did not answer keeps its last known chats.
        const byKey = new Map(
          $chats.get().filter(chat => isLive(chat) && failed.includes(chat.profile)).map(chat => [chat.key, chat])
        )
        for (const item of found) {
          const chat = describe(item)
          if (chat && !byKey.has(chat.key)) byKey.set(chat.key, chat)
        }
        next = [...byKey.values(), ...endedChats(marks, byKey)]
        names.forEach((name, index) => replies[index] && seenAgents.add(name))
      }
      for (const starts of [turnStarts, waitStarts]) {
        for (const key of starts.keys()) if (!next.some(chat => chat.key === key)) starts.delete(key)
      }
      if (JSON.stringify(next) !== JSON.stringify($chats.get())) $chats.set(next)
    } catch (error) {
      console.warn('[live-chats]', error)
    } finally {
      busy = false
      if (again) {
        again = false
        schedule(0)
      } else if (mine === run) {
        const isBusy = $chats.get().some(isLive) || Object.values(host.state.busyBySession.get()).some(Boolean)
        if (isBusy) schedule(POLL_MS)
        else if ($chats.get().length || rowsOld) schedule(QUIET_POLL_MS)
      }
    }
  }

  function readQuestions(payload) {
    const asked = Array.isArray(payload?.args?.questions) ? payload.args.questions : []
    const texts = asked.map(item => String(item?.question || '').trim()).filter(Boolean)
    return texts.length ? texts : ['Has a question']
  }
  const isClarify = payload => /(^|__)clarify$/.test(payload?.name || '')

  function listen() {
    const on = (type, act, delay = 200) =>
      host.onEvent(type, event => {
        if (!isLocal(event.connectionId)) return
        if (act?.(event.session_id, event.payload) !== false) schedule(delay)
      })
    const forget = id => void questions.delete(id)
    const fail = (id, text) => {
      forget(id)
      endedTurns.set(id, { text: String(text || '').trim() || 'Hermes reported an error', at: Date.now() })
    }
    const endTurn = (id, payload) => {
      forget(id)
      endedTurns.set(id, null)
      if (payload?.status === 'error') fail(id, payload.error || payload.text)
    }
    const startTurn = id => {
      forget(id)
      endedTurns.delete(id)
      const chat = $chats.get().find(item => item.runtimeId === id)
      if (chat) turnStarts.delete(chat.key)
    }
    return [
      on('tool.start', (id, payload) => isClarify(payload) && Boolean(questions.set(id, readQuestions(payload)))),
      on('tool.complete', (id, payload) => isClarify(payload) && forget(id)),
      // Some turns ask one card per question and send these events instead.
      on('clarify.request', (id, payload) => void questions.set(id, [payload?.question || 'Has a question'])),
      on('clarify.settled'),
      on('approval.request', id => void cards.add(id)),
      on('approval.settled'),
      on('request.cancel'),
      on('message.start', startTurn),
      on('message.complete', endTurn),
      on('error', (id, payload) => (id ? fail(id, payload?.message) : false)),
      on('gateway.ready'),
      on('session.info', null, NOISY_MS),
      on('sessions.changed', () => void (rowsOld = true), NOISY_MS),
      host.state.focusedStoredSessionId.listen(markOpened),
      host.state.busyBySession.listen(() => schedule(200)),
      host.state.connectionId.listen(() => schedule(200)),
      host.state.gateway.listen(state => state === 'open' && schedule(200))
    ]
  }

  function stop() {
    run += 1
    clearTimeout(timer)
    timer = 0
    again = false
    stops.splice(0).forEach(dispose => dispose())
    for (const memory of [questions, cards, turnStarts, waitStarts, seenAgents, rowRetries, endedTurns, rows]) memory.clear()
    agentsAt = 0
    rowsAt = 0
    rowsOld = true
    $chats.set([])
  }

  return {
    $chats,
    isLocal,
    // Failures survive a restart: the app keeps the unread mark, but not the reason.
    keepIn(store) {
      storage = store
      failures = store.get('failures', {})
    },
    // Returns the release function. The last release stops every listener and timer.
    use() {
      users += 1
      if (users === 1) {
        stops = listen()
        schedule(0)
      }
      let released = false
      return () => {
        if (released) return
        released = true
        users -= 1
        if (!users) stop()
      }
    }
  }
})()

// One agent at a time, like browser profiles: the agents become round tabs at the foot of the sidebar.
// The app has no slot for this, so the plugin works on the sidebar's own markup:
// it hides the other agents and forwards every action to the app's own buttons.
const agentTabs = (() => {
  const GROUP = '[data-slot="agent-group"]'
  // A folded agent has no rows: its heading sums them up in one mark.
  const NEWS =
    ':is(.portal-row-mark, [data-slot="collapsed-live-rollup"]):is([data-state="unread"], [data-state="working"], [data-state="needs-input"])'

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

  function needsMe(name) {
    const owner = owners.get(name)
    if (!owner || !liveChats.isLocal(owner[0])) return false
    return liveChats.$chats.get().some(chat => chat.state !== 'working' && chat.profile === owner[1])
  }

  function drawTab(group) {
    const name = nameOf(group)
    const isSelected = name === selected
    const isNeeded = !isSelected && needsMe(name)
    const hasNews = isNeeded || (!isSelected && Boolean(group.querySelector(NEWS)))

    const tab = document.createElement('button')
    tab.type = 'button'
    tab.className = 'agent-tabs-tab'
    tab.title = name
    tab.dataset.agent = name
    tab.setAttribute('aria-pressed', String(isSelected))
    tab.setAttribute('aria-label', isNeeded ? `${name}, needs you` : hasNews ? `${name}, has activity` : name)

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
  .portal-sidebar[data-agent-tabs] .portal-agent-header-slot { display: contents; }
  .portal-sidebar[data-agent-tabs] .portal-agent-header-slot > :not(.needs-you) { order: 1; }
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
      const stopChats = liveChats.$chats.listen(schedule)
      const timer = setInterval(attach, 1000)
      attach()

      ctx.onDispose?.(() => {
        clearInterval(timer)
        stopFocus()
        stopChats()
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
  let isRunning = false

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

  // For a chat that waits for the user: it must not stay hidden.
  function reopenIfSettled(ids) {
    if (!isRunning) return
    const settled = ids.map(findSettled).find(Boolean)
    if (settled) void reopenSafely(settled[0])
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
    reopenIfSettled,
    register(ctx) {
      isRunning = true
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
        isRunning = false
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

// "Needs you" and "Working" at the top of each agent, so a waiting chat is never lost in the list.
// "Needs you" also holds the chats that failed or have an unread reply, until they are opened.
// It only shows what a chat waits for. The answer is given in the chat, on the app's own card.
const needsYou = (() => {
  const OFF = 'data-needs-you-off'
  const $shown = atom({}) // agent -> how many sections of it are on screen

  const count = (profile, change) => $shown.set({ ...$shown.get(), [profile]: ($shown.get()[profile] || 0) + change })

  function age(since, now) {
    if (!since) return ''
    const minutes = Math.floor((now - since) / 60000)
    if (minutes < 1) return 'now'
    if (minutes < 60) return `${minutes}m`
    const hours = Math.floor(minutes / 60)
    return hours < 24 ? `${hours}h ${minutes % 60}m` : `${Math.floor(hours / 24)}d`
  }

  // Sits in every chat row and hides the row while a section shows the same chat.
  // The attribute works only with the style below, so a removed style brings every row back.
  function RowSwitch({ sessionId }) {
    const chats = useValue(liveChats.$chats)
    const shown = useValue($shown)
    const ref = useRef(null)
    const isOff = chats.some(chat => shown[chat.profile] > 0 && chat.ids.includes(sessionId))

    useLayoutEffect(() => {
      const item = ref.current?.closest('.portal-session-item')
      if (!item || !isOff) return
      item.setAttribute(OFF, '')
      return () => item.removeAttribute(OFF)
    }, [isOff])

    return jsx('span', { ref, hidden: true })
  }

  function ChatRow({ chat, now, isOpen }) {
    const time = age(chat.since, now)
    const [first, ...more] = chat.waits
    const ref = useRef(null)
    const [hasTip, setHasTip] = useState(false)
    // The tooltip only repeats the row, so it opens only when the row cannot show everything.
    const isCut = () =>
      more.length > 0 ||
      [...(ref.current?.querySelectorAll('.needs-you-text') || [])].some(text => text.scrollWidth > text.clientWidth + 1)
    const open = () =>
      host.openSession(chat.id, { profile: chat.profile }).catch(error => {
        console.warn('[needs-you]', error)
        host.notify({ kind: 'error', message: 'Could not open the chat.' })
      })

    return jsx(Tip, {
      className: 'needs-you-card',
      side: 'right',
      align: 'start',
      sideOffset: 12,
      boundary: 'viewport',
      open: hasTip,
      onOpenChange: next => setHasTip(next && isCut()),
      label: jsxs('span', {
        className: 'needs-you-tip',
        children: [jsx('strong', { children: chat.title }), ...chat.waits.map((wait, index) => jsx('span', { children: wait }, index))]
      }),
      children: jsxs('button', {
        ref,
        type: 'button',
        className: 'needs-you-row',
        'aria-current': isOpen ? 'page' : undefined,
        onClick: () => void open(),
        children: [
          jsxs('span', {
            className: 'needs-you-line',
            children: [
              jsx('span', { className: 'needs-you-text', children: chat.title }),
              time && jsx('span', { className: 'needs-you-age', children: time })
            ]
          }),
          first &&
            jsxs('span', {
              className: 'needs-you-line needs-you-wait',
              children: [
                jsx('span', { className: 'needs-you-text', children: first.replace(/\s+/g, ' ') }),
                more.length > 0 && jsx('span', { className: 'needs-you-age', children: `+${more.length}` })
              ]
            })
        ]
      })
    })
  }

  function Group({ label, chats, now, focused, isUrgent }) {
    return jsxs('div', {
      role: 'group',
      'aria-label': label,
      children: [
        jsxs('div', {
          className: 'needs-you-head',
          'data-urgent': isUrgent ? '' : undefined,
          children: [
            label,
            jsx('span', { className: 'needs-you-count', children: chats.length })
          ]
        }),
        ...chats.map(chat => jsx(ChatRow, { chat, now, isOpen: chat.ids.includes(focused) }, chat.key))
      ]
    })
  }

  function Sections({ profile }) {
    const chats = useValue(liveChats.$chats).filter(chat => chat.profile === profile)
    const focused = useValue(host.state.focusedStoredSessionId)
    const [now, setNow] = useState(() => Date.now())
    const isEmpty = chats.length === 0

    useLayoutEffect(() => {
      count(profile, 1)
      return () => count(profile, -1)
    }, [profile])
    useEffect(() => {
      if (isEmpty) return
      setNow(Date.now())
      const timer = setInterval(() => setNow(Date.now()), 30000)
      return () => clearInterval(timer)
    }, [isEmpty])

    if (isEmpty) return null
    // A chat that started after the last tick must not show a negative age.
    const time = Math.max(now, ...chats.map(chat => chat.since || 0))
    const needs = ['needs', 'failed', 'unread'].flatMap(state => chats.filter(chat => chat.state === state))
    const working = chats.filter(chat => chat.state === 'working')
    return jsxs('div', {
      className: 'needs-you',
      children: [
        needs.length > 0 && jsx(Group, { label: 'Needs you', chats: needs, now: time, focused, isUrgent: needs[0].state !== 'unread' }),
        working.length > 0 && jsx(Group, { label: 'Working', chats: working, now: time, focused })
      ]
    })
  }

  const CSS = `
  .portal-session-item[${OFF}],
  [data-slot='pinned-section'][data-open='true']:has([${OFF}]):not(:has([data-session-key]:not([${OFF}], [data-tab-off]))) { display: none; }
  .needs-you { display: flex; flex-direction: column; gap: 4px; min-width: 0; padding-block-end: 4px; }
  .needs-you-head { display: flex; align-items: center; height: 32px; padding: 0 8px; color: var(--portal-sidebar-meta, var(--ui-text-tertiary)); font-size: 12px; font-weight: 500; }
  .needs-you-count { margin-inline-start: auto; font-weight: 400; font-variant-numeric: tabular-nums; }
  .needs-you-head[data-urgent] { color: var(--portal-status-attention, var(--ui-status-warning)); }
  .needs-you-row { display: flex; flex-direction: column; justify-content: center; gap: 2px; width: 100%; min-width: 0; min-height: 36px; padding: 6px 8px; border-radius: var(--portal-sidebar-row-radius, 6px); color: var(--ui-text-primary); text-align: start; cursor: pointer; }
  .needs-you-row:hover { background: var(--portal-sidebar-hover, var(--chrome-action-hover)); }
  .needs-you-row[aria-current] { background: var(--portal-sidebar-press, var(--chrome-action-hover)); }
  .needs-you-row:focus-visible { outline: var(--portal-focus-ring-width, 2px) solid var(--portal-focus-ring-color, var(--ui-accent)); outline-offset: -2px; }
  .needs-you-line { display: flex; align-items: baseline; gap: 8px; min-width: 0; font-size: var(--portal-type-ui-size, 13px); line-height: 1.4; }
  .needs-you-wait { color: var(--ui-text-secondary); font-size: 12px; }
  .needs-you-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .needs-you-age { flex: none; color: var(--portal-sidebar-meta, var(--ui-text-tertiary)); font-size: 12px; font-variant-numeric: tabular-nums; }
  .needs-you-card { width: max-content; max-width: min(20rem, calc(100vw - 1rem)); padding: 10px 12px; border: 1px solid var(--ui-stroke-secondary); border-radius: var(--portal-radius-floating, 8px); background: var(--ui-bg-elevated); box-shadow: var(--portal-shadow-floating, none); color: var(--ui-text-secondary); font-size: 12px; font-weight: 400; line-height: 1.5; }
  .needs-you-card [data-slot='tooltip-arrow'] { visibility: hidden; }
  .needs-you-tip { display: flex; flex-direction: column; gap: 4px; max-height: 50vh; overflow: hidden; overflow-wrap: anywhere; white-space: pre-wrap; }
  .needs-you-tip strong { color: var(--ui-text-primary); font-weight: 500; }
  `

  return {
    register(ctx) {
      const style = document.createElement('style')
      style.textContent = CSS
      document.head.append(style)

      ctx.register({
        id: 'needs-you',
        area: SIDEBAR_PROFILE_GROUP_HEADER_AREA,
        order: -1, // above Settled
        data: {
          render: ({ connectionId, profile }) => (liveChats.isLocal(connectionId) ? jsx(Sections, { profile }) : null)
        }
      })
      ctx.register({
        id: 'needs-you-row',
        area: SESSION_ROW_AREAS.trailing,
        data: { render: ({ sessionId }) => jsx(RowSwitch, { sessionId }) }
      })

      const stopChats = liveChats.$chats.listen(chats => {
        for (const chat of chats) if (chat.state === 'needs') settleChats.reopenIfSettled(chat.ids)
      })
      const release = liveChats.use()

      ctx.onDispose?.(() => {
        stopChats()
        release()
        style.remove()
      })
    }
  }
})()

// The app draws an approval at the end of the chat, so it scrolls away. Keep that same card in view.
// CSS only: the app still owns the card, its buttons and the answer.
// A question is drawn inside a message, where sticky cannot hold it: a bar above the input points to it.
const stickyApproval = (() => {
  const LIVE_QUESTION = '[data-clarify-batch]'
  const CARDS = `[data-slot='tool-approval-card'], [data-slot='device-consent-card']`
  const STACK = `:root [data-slot='aui_thread-content'] [data-slot='tool-approval-stack']:has(${CARDS})`

  // The clearance is the app's own distance from the end of the chat to the input and its status tray.
  // Your messages have z-index 40 in the app, so the card needs more to stay above them.
  // "Jump to approval" would cover the card that is already in view.
  const CSS = `
  ${STACK} { position: sticky; bottom: calc(var(--thread-last-message-clearance, 1rem) + var(--chat-overlay-clearance, 0px)); z-index: 41; background: var(--portal-surface-stage, var(--ui-bg-chrome)); }
  /* Covers the chat text between the card and the input. The input is on a layer above the whole chat. */
  ${STACK}::after { content: ''; position: absolute; z-index: -1; inset-inline: 0; top: 100%; height: calc(var(--thread-last-message-clearance, 1rem) + var(--chat-overlay-clearance, 0px)); background: inherit; pointer-events: none; }
  ${STACK} :is([data-slot='card-stack-surface'], [data-slot='card-stack-edge'], [data-slot='device-consent-card']) {
    background: linear-gradient(var(--portal-surface-card-inline, transparent) 0 0) var(--portal-surface-stage, var(--ui-bg-chrome));
  }
  ${STACK} :is([data-slot='card-stack-surface'], [data-slot='device-consent-card']) { border-color: var(--stroke-nous); box-shadow: var(--shadow-nous); }
  ${STACK} [data-slot='tool-approval-card'] > :is(pre, [data-slot='tool-approval-target'], [data-slot='tool-approval-jobs'], [data-slot='tool-approval-why'], [data-slot='tool-approval-effect']) { max-height: min(10rem, 25vh); overflow-y: auto; }
  [data-chat-surface] .thread-jump-button.text-primary { display: none; }
  .question-bar { display: flex; align-items: center; gap: 8px; min-width: 0; padding: 4px 4px 4px 8px; border: 1px solid var(--ui-stroke-tertiary); border-radius: 6px; background: var(--ui-bg-secondary); color: var(--ui-text-primary); font-size: 12px; }
  .question-bar-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  `

  const surfaceOf = node => node?.closest('[data-chat-surface]')

  // True while the question of this chat is on the page, but outside the part that the input leaves free.
  function useIsOutOfView(ref, isAsking) {
    const [isOut, setIsOut] = useState(false)
    useEffect(() => {
      if (!isAsking) return
      let observer = null
      let card = null
      const watch = () => {
        const surface = surfaceOf(ref.current)
        const found = surface?.querySelector(LIVE_QUESTION) || null
        if (found === card) return
        card = found
        observer?.disconnect()
        observer = null
        setIsOut(false)
        if (!card) return
        const covered = surface.querySelector('[data-slot="composer-surface"]')?.offsetHeight || 0
        observer = new IntersectionObserver(entries => setIsOut(!entries.at(-1).isIntersecting), {
          root: card.closest('[data-slot="aui_thread-viewport"]'),
          rootMargin: `0px 0px -${covered}px 0px`
        })
        observer.observe(card)
      }
      watch()
      // The app can draw the card a moment later, or draw it again.
      const timer = setInterval(watch, 1000)
      return () => {
        clearInterval(timer)
        observer?.disconnect()
        setIsOut(false)
      }
    }, [ref, isAsking])
    return isOut
  }

  function jump(node) {
    const card = surfaceOf(node)?.querySelector(LIVE_QUESTION)
    const view = card?.closest('[data-slot="aui_thread-viewport"]')
    if (!view) return
    const offset = card.getBoundingClientRect().top - view.getBoundingClientRect().top
    const isStill = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    // A quarter from the top: below the pinned message and above the input.
    view.scrollBy({ top: offset - view.clientHeight / 4, behavior: isStill ? 'auto' : 'smooth' })
  }

  function QuestionBar() {
    const { sessionId, storedSessionId } = useComposerSession()
    const chats = useValue(liveChats.$chats)
    const ref = useRef(null)
    const chat = chats.find(item => item.ids.includes(sessionId) || item.ids.includes(storedSessionId))
    const isAsking = chat?.state === 'needs' && chat.kind !== 'approval'
    const isOut = useIsOutOfView(ref, isAsking)
    if (!isAsking) return null

    const [first, ...more] = chat.kind === 'question' ? chat.waits : ['Has a question']
    return jsx('div', {
      ref,
      hidden: !isOut,
      children:
        isOut &&
        jsxs('div', {
          className: 'question-bar',
          role: 'status',
          children: [
            jsx(Tip, {
              label: [first, ...more].join('\n'),
              children: jsx('span', { className: 'question-bar-text', children: first.replace(/\s+/g, ' ') })
            }),
            more.length > 0 && jsx('span', { children: `+${more.length}` }),
            jsx(Button, {
              type: 'button',
              variant: 'secondary',
              size: 'sm',
              onClick: () => jump(ref.current),
              children: 'Jump to question'
            })
          ]
        })
    })
  }

  return {
    register(ctx) {
      const style = document.createElement('style')
      style.textContent = CSS
      document.head.append(style)
      ctx.register({ id: 'question-bar', area: COMPOSER_AREAS.top, render: () => jsx(QuestionBar, {}) })
      const release = liveChats.use()

      ctx.onDispose?.(() => {
        release()
        style.remove()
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
  const $hasPage = atom(false)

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
    PATH,
    QUERY_KEY,
    $hasPage,
    register(ctx) {
      rest = ctx.rest
      $hasPage.set(true)
      ctx.onDispose?.(() => $hasPage.set(false))
      ctx.register({ id: 'page', area: ROUTES_AREA, data: { path: PATH }, render: () => jsx(LimitsPage, {}) })
      ctx.register({ id: 'nav', area: SIDEBAR_NAV_AREA, data: { path: PATH, label: 'Usage limits', codicon: 'dashboard' } })
    }
  }
})()

// One quiet line under the input: what is left of the plan, and how full this chat's context is.
// It shares the data of the usage limits page. It asks again only after a turn, and only when the data is old.
const limitsStrip = (() => {
  const FRESH_MS = 5 * 60 * 1000 // the backend keeps its answer this long
  const LOW = 20
  const PLANS = ['anthropic', 'openai-codex', 'opencode-go'] // providers with session and weekly limits

  const $providers = atom({}) // runtime session id -> provider, as last reported by the server
  let rest = null

  function remember(sessionId, provider) {
    if (!sessionId || !provider || $providers.get()[sessionId] === provider) return
    $providers.set({ ...$providers.get(), [sessionId]: provider })
  }

  // A chat that was open before this feature started has not reported its provider.
  async function readProvider(sessionId) {
    // The server answers with the default model while the agent is not built: trust it only if it matches the screen.
    if (host.state.activeSessionId.get() !== sessionId) return
    const options = await host.request('model.options', { session_id: sessionId })
    if (host.state.activeSessionId.get() !== sessionId || options?.model !== host.state.model.get()) return
    if (!$providers.get()[sessionId]) remember(sessionId, options.provider)
  }

  function refreshOld() {
    const query = queryClient.getQueryState(usageLimits.QUERY_KEY)
    const asked = Math.max(query?.dataUpdatedAt || 0, query?.errorUpdatedAt || 0)
    if (Date.now() - asked >= FRESH_MS) void queryClient.invalidateQueries({ queryKey: usageLimits.QUERY_KEY })
  }

  function limitParts(data, provider) {
    const windows = data?.providers?.find(item => item.id === provider)?.windows || []
    return ['Session', 'Weekly'].flatMap(name => {
      const win = windows.find(item => item.label.replace(/^Go · /, '') === name)
      // After its reset time the old number is wrong, and the new one is not known yet.
      const isOver = win?.resets_at && Date.parse(win.resets_at) <= Date.now()
      if (typeof win?.used_percent !== 'number' || isOver) return []
      const left = Math.round(Math.max(0, Math.min(100, 100 - win.used_percent)))
      return [{ text: `${name} ${left}% left`, isLow: left <= LOW }]
    })
  }

  function contextPart(usage) {
    if (!usage?.context_max || usage.context_used == null || usage.context_percent == null) return []
    const used = Math.round(Math.max(0, Math.min(100, usage.context_percent)))
    return [{ text: `Context ${usage.context_estimated ? '~' : ''}${used}% used`, isLow: 100 - used <= LOW }]
  }

  // The slot does not say which chat it belongs to. The chat around it does.
  function useIsFocused(target) {
    const focused = useValue(host.state.focusedSessionId)
    const active = useValue(host.state.activeSessionId)
    const stored = useValue(host.state.focusedStoredSessionId)
    if (!target || !focused) return false
    return target === 'main' ? focused === active : target === `tile:${stored}`
  }

  function Line() {
    const sessionId = useValue(host.state.focusedSessionId)
    const owner = useValue(host.state.focusedSessionOwner)
    const usage = useValue(host.state.focusedUsage)
    const provider = useValue($providers)[sessionId]
    const hasPage = useValue(usageLimits.$hasPage)
    // The limits are read on this device, so they say nothing about an agent on another machine.
    const hasPlan = PLANS.includes(provider) && liveChats.isLocal(owner?.connectionId)
    const { data } = useQuery({
      queryKey: usageLimits.QUERY_KEY,
      queryFn: () => rest('/limits'),
      enabled: hasPlan,
      staleTime: FRESH_MS
    })

    useEffect(() => {
      if (provider) return
      const timer = setTimeout(() => readProvider(sessionId).catch(error => console.warn('[limits-strip]', error)), 1500)
      return () => clearTimeout(timer)
    }, [sessionId, provider])

    const parts = [...(hasPlan ? limitParts(data, provider) : []), ...contextPart(usage)]
    if (!parts.length) return null
    const children = parts.map((part, index) =>
      jsxs(
        'span',
        {
          children: [index > 0 && ' · ', jsx('span', { 'data-low': part.isLow ? '' : undefined, children: part.text })]
        },
        part.text
      )
    )
    if (!hasPage) return jsx('div', { className: 'limits-strip', children })
    return jsx(Tip, {
      label: 'Open usage limits',
      children: jsx('button', {
        type: 'button',
        className: 'limits-strip',
        onClick: () => host.navigate(usageLimits.PATH),
        children
      })
    })
  }

  function Strip() {
    const ref = useRef(null)
    const [target, setTarget] = useState(undefined)
    useLayoutEffect(() => {
      setTarget(ref.current?.closest('[data-composer-target]')?.dataset.composerTarget || null)
    }, [])
    const isFocused = useIsFocused(target)
    // An empty slot takes no space, so the marker leaves as soon as it has found its chat.
    if (target === undefined) return jsx('span', { ref, hidden: true })
    return isFocused ? jsx(Line, {}) : null
  }

  const CSS = `
  .limits-strip { max-width: 100%; overflow: hidden; padding: 0 8px; border-radius: 4px; color: var(--ui-text-tertiary); font-size: 11px; font-variant-numeric: tabular-nums; line-height: 16px; text-overflow: ellipsis; white-space: nowrap; }
  button.limits-strip { cursor: pointer; }
  button.limits-strip:hover { color: var(--ui-text-secondary); }
  button.limits-strip:focus-visible { outline: var(--portal-focus-ring-width, 2px) solid var(--portal-focus-ring-color, var(--ui-accent)); outline-offset: -1px; }
  .limits-strip [data-low] { color: var(--portal-status-attention, var(--ui-status-warning)); }
  /* While the app shows its "Approvals off" button under the input, the line shares that row. */
  @supports (top: anchor(--a top)) {
    .portal-composer-approvals { anchor-name: --kit-approvals-row; }
    .portal-composer-approvals .portal-approvals-off { anchor-name: --kit-approvals; }
    [data-slot='composer-root']:has(.portal-approvals-off) ~ :has(> .limits-strip:only-child) { padding-top: 0; }
    [data-slot='composer-root']:has(.portal-approvals-off) ~ * > .limits-strip {
      position: absolute;
      inset-inline-start: anchor(--kit-approvals-row start);
      top: anchor(--kit-approvals top);
      bottom: anchor(--kit-approvals bottom);
      height: 16px;
      margin-block: auto;
      max-width: calc(anchor-size(--kit-approvals-row width) - anchor-size(--kit-approvals width) - 12px);
    }
  }
  `

  return {
    register(ctx) {
      rest = ctx.rest
      const style = document.createElement('style')
      style.textContent = CSS
      document.head.append(style)
      ctx.register({ id: 'limits-strip', area: COMPOSER_AREAS.underside, render: () => jsx(Strip, {}) })
      const stopInfo = host.onEvent('session.info', event => remember(event.session_id, event.payload?.provider))
      const stopTurn = host.onEvent('message.complete', refreshOld)

      ctx.onDispose?.(() => {
        stopInfo()
        stopTurn()
        $providers.set({})
        style.remove()
      })
    }
  }
})()

const FEATURES = [
  { id: 'agent-tabs', label: 'Agent tabs', feature: agentTabs },
  { id: 'needs-you', label: 'Needs you', feature: needsYou },
  { id: 'sticky-approval', label: 'Keep approvals in view', feature: stickyApproval },
  { id: 'settle-chats', label: 'Settle chats', feature: settleChats },
  { id: 'carry-model', label: 'New chats keep the last model', feature: carryModel },
  { id: 'usage-limits', label: 'Usage limits', feature: usageLimits },
  { id: 'limits-strip', label: 'Limits under the input', feature: limitsStrip }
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
    liveChats.keepIn(ctx.storage)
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
