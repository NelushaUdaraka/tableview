/**
 * The tab store is the state every open view is derived from, so a write that
 * changes nothing still has consequences: it replaces the tab object and
 * invalidates every computed reading it. A watcher that writes back what it
 * derived then retriggers itself, and production builds carry no recursion
 * guard to stop it — the window simply locks up.
 */
import { computed, nextTick, watch } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useSettingsStore } from '../../../src/renderer/src/stores/settings'
import {
  hasUnsavedRoutineChanges,
  useTabStore,
  type ClosePrompt,
  type LeaveReason,
  type ActivityTab,
  type QueryTab,
  type TableTab
} from '../../../src/renderer/src/stores/tabs'
import { detachedTabFrom, openTabFrom } from '../../../src/renderer/src/lib/detach'
import type { TableCache } from '../../../src/renderer/src/lib/tableCache'
import type { SessionState } from '../../../src/shared/types'
import { endSession, stopRun } from '../../../src/renderer/src/lib/tabSessions'

// What the store asks of the main process for a tab's session; the store
// decides when, which is what these tests read.
vi.mock('../../../src/renderer/src/lib/tabSessions', () => ({
  STOP_WAIT_MS: 10_000,
  endSession: vi.fn(async () => undefined),
  stopRun: vi.fn(async () => true)
}))

beforeEach(() => setActivePinia(createPinia()))

describe('tab store updates', () => {
  it('applies a patch that changes something', async () => {
    const tabs = useTabStore()
    await tabs.openQuery('c1', 'SELECT 1')
    const tab = tabs.tabs[0] as QueryTab
    tabs.update<QueryTab>(tab.id, { statementLine: 3, dirty: true })

    const updated = tabs.tabs[0] as QueryTab
    expect(updated.statementLine).toBe(3)
    expect(updated.dirty).toBe(true)
    expect(updated.sql).toBe('SELECT 1')
  })

  it('leaves the tab object untouched when the patch changes nothing', async () => {
    const tabs = useTabStore()
    await tabs.openQuery('c1', 'SELECT 1')
    const tab = tabs.tabs[0] as QueryTab
    const before = tabs.tabs[0]

    tabs.update<QueryTab>(tab.id, { statementLine: null, running: false })
    // Same object, so nothing computed from it is invalidated.
    expect(tabs.tabs[0]).toBe(before)

    tabs.update<QueryTab>(tab.id, { statementLine: 2 })
    expect(tabs.tabs[0]).not.toBe(before)
  })

  it('ignores a patch for a tab that is gone', async () => {
    const tabs = useTabStore()
    await tabs.openQuery('c1', 'SELECT 1')
    expect(() => tabs.update<QueryTab>('tab-does-not-exist', { dirty: true })).not.toThrow()
  })

  /**
   * The shape that froze the query view: a computed rebuilding an object from
   * the tab, and a watcher pushing part of it back into the store.
   */
  it('settles a watcher that writes back a value it derived from the tab', async () => {
    const tabs = useTabStore()
    await tabs.openQuery('c1', 'SELECT 1')
    const tab = tabs.tabs[0] as QueryTab

    // A fresh object per evaluation, like `statementAt` returns.
    const derived = computed(() => ({ line: (tabs.tabs[0] as QueryTab).sql.length }))

    let runs = 0
    const stop = watch(
      derived,
      (value) => {
        runs += 1
        // Bail out rather than hang the suite if the loop is ever reopened.
        if (runs > 50) return
        tabs.update<QueryTab>(tab.id, { statementLine: value.line })
      },
      { immediate: true }
    )

    await nextTick()
    await nextTick()
    stop()

    expect(runs).toBeLessThan(5)
    expect((tabs.tabs[0] as QueryTab).statementLine).toBe('SELECT 1'.length)
  })
})

/**
 * A new query tab is a new tab — `+`, Ctrl+T and the empty pane's button each
 * open one — even with a blank one already open: several scratch queries side
 * by side is what the tabs are for.
 */
describe('opening a query tab', () => {
  it('opens another blank tab beside the blank one already open', async () => {
    const tabs = useTabStore()
    await tabs.openQuery('c1')
    const first = tabs.activeId!

    await tabs.openQuery('c1')

    const strip = tabs.tabsIn(tabs.panes[0].id).map((tab) => tab.id)
    expect(strip).toHaveLength(2)
    expect(strip[0]).toBe(first)
    // The new one is at the end of the strip, and on screen.
    expect(tabs.activeId).toBe(strip[1])
  })

  it('opens it in the pane that has the focus, not where a blank one already is', async () => {
    const tabs = useTabStore()
    await tabs.openQuery('c1')
    await tabs.openTable('c1', 'dbo', 'customers')
    await tabs.splitTab(tabs.activeId!)
    const [left, right] = tabs.panes

    await tabs.openQuery('c1')

    expect(tabs.focusedPaneId).toBe(right.id)
    expect(tabs.tabsIn(right.id).map((tab) => tab.kind)).toEqual(['table', 'query'])
    expect(tabs.tabsIn(left.id)).toHaveLength(1)
  })
})

/**
 * The row panel belongs to the tab showing it, not to the window: a split is
 * two things being compared, and spelling one of them out field by field says
 * nothing about the other.
 */
describe('the row panel', () => {
  it('opens a tab the way the setting says', async () => {
    const tabs = useTabStore()
    const settings = useSettingsStore()

    await tabs.openQuery('c1', 'SELECT 1')
    expect((tabs.tabs[0] as QueryTab).showRowPanel).toBe(settings.settings.showRowPanel)

    settings.settings.showRowPanel = false
    await tabs.openTable('c1', 'dbo', 'customers')
    expect((tabs.tabs[1] as TableTab).showRowPanel).toBe(false)
    // The tab that was already open keeps its own answer.
    expect((tabs.tabs[0] as QueryTab).showRowPanel).toBe(true)
  })

  it('is answered by one tab without answering for the other', async () => {
    const tabs = useTabStore()
    await tabs.openTable('c1', 'dbo', 'customers')
    await tabs.openTable('c1', 'dbo', 'orders')
    const [first, second] = tabs.tabs.map((tab) => tab.id)

    await tabs.splitTab(second)
    tabs.update<TableTab>(second, { showRowPanel: false })

    expect((tabs.tabs.find((tab) => tab.id === first) as TableTab).showRowPanel).toBe(true)
    expect((tabs.tabs.find((tab) => tab.id === second) as TableTab).showRowPanel).toBe(false)
  })

  it('gives a second view of a tab the same starting answer', async () => {
    const tabs = useTabStore()
    await tabs.openTable('c1', 'dbo', 'customers')
    const only = tabs.activeId!
    tabs.update<TableTab>(only, { showRowPanel: false })

    await tabs.splitTab(only)
    const copy = tabs.activeIdIn(tabs.panes[1].id)!

    expect((tabs.tabs.find((tab) => tab.id === copy) as TableTab).showRowPanel).toBe(false)
    // ...and from there the two are independent.
    tabs.update<TableTab>(copy, { showRowPanel: true })
    expect((tabs.tabs.find((tab) => tab.id === only) as TableTab).showRowPanel).toBe(false)
  })
})

/**
 * Only a pane's active tab is mounted, so only those can be holding staged
 * work — and every way of unmounting one goes through here. Guards are keyed
 * by tab because a split workspace has a mounted view per pane.
 */
describe('leaving a tab', () => {
  async function twoTabs(): Promise<ReturnType<typeof useTabStore>> {
    const tabs = useTabStore()
    await tabs.openQuery('c1', 'SELECT 1')
    await tabs.openTable('c1', 'dbo', 'customers')
    return tabs
  }

  it('asks the guard before switching away, and stays when it says no', async () => {
    const tabs = await twoTabs()
    const table = tabs.activeId!
    const query = tabs.tabs[0].id

    tabs.setLeaveGuard(table, async () => false)
    await tabs.select(query)
    expect(tabs.activeId).toBe(table)

    tabs.setLeaveGuard(table, async () => true)
    await tabs.select(query)
    expect(tabs.activeId).toBe(query)
  })

  it('asks before opening another table over it', async () => {
    const tabs = await twoTabs()
    tabs.setLeaveGuard(tabs.activeId!, async () => false)

    await tabs.openTable('c1', 'sales', 'orders')
    expect(tabs.tabs).toHaveLength(2)
    await tabs.openQuery('c1', 'SELECT 2')
    expect(tabs.tabs).toHaveLength(2)
  })

  it('asks before closing the tab that holds the work', async () => {
    const tabs = await twoTabs()
    const table = tabs.activeId!
    tabs.setLeaveGuard(table, async () => false)

    expect(await tabs.close(table)).toBe(false)
    expect(tabs.tabs.some((tab) => tab.id === table)).toBe(true)

    // A background tab is not the one being left, so it closes regardless.
    await tabs.close(tabs.tabs[0].id)
    expect(tabs.tabs).toHaveLength(1)
  })

  it('does not ask when the guard is cleared', async () => {
    const tabs = await twoTabs()
    const table = tabs.activeId!
    tabs.setLeaveGuard(table, async () => false)
    tabs.setLeaveGuard(table, null)

    await tabs.select(tabs.tabs[0].id)
    expect(tabs.activeId).toBe(tabs.tabs[0].id)
  })

  it('does not ask when selecting the tab that is already active', async () => {
    const tabs = await twoTabs()
    let asked = 0
    tabs.setLeaveGuard(tabs.activeId!, async () => {
      asked += 1
      return true
    })

    await tabs.select(tabs.activeId!)
    expect(asked).toBe(0)
  })

  it('asks only the tab that is being unmounted', async () => {
    const tabs = await twoTabs()
    const query = tabs.tabs[0].id
    const table = tabs.activeId!
    let askedQuery = 0

    // The query tab is in the background; closing the table must not ask it.
    tabs.setLeaveGuard(query, async () => {
      askedQuery += 1
      return true
    })
    tabs.setLeaveGuard(table, async () => true)

    await tabs.close(table)
    expect(askedQuery).toBe(0)
  })
})

/**
 * Two panes, so two tables can be read side by side. Every tab belongs to
 * exactly one pane, and a pane with nothing in it stops being a pane.
 */
describe('split view', () => {
  async function threeTabs(): Promise<ReturnType<typeof useTabStore>> {
    const tabs = useTabStore()
    await tabs.openTable('c1', 'dbo', 'customers')
    await tabs.openTable('c1', 'dbo', 'orders')
    await tabs.openTable('c1', 'dbo', 'products')
    return tabs
  }

  it('starts with one pane holding everything', async () => {
    const tabs = await threeTabs()
    expect(tabs.panes).toHaveLength(1)
    expect(tabs.tabsIn(tabs.panes[0].id)).toHaveLength(3)
    expect(tabs.isSplit).toBe(false)
  })

  it('moves the split tab into a pane of its own and shows it there', async () => {
    const tabs = await threeTabs()
    const moved = tabs.activeId!

    await tabs.splitTab(moved)

    expect(tabs.panes).toHaveLength(2)
    expect(tabs.tabsIn(tabs.panes[0].id).map((tab) => tab.id)).not.toContain(moved)
    expect(tabs.tabsIn(tabs.panes[1].id).map((tab) => tab.id)).toEqual([moved])
    // Both panes have something showing, and the new one has the focus.
    expect(tabs.activeIdIn(tabs.panes[0].id)).not.toBeNull()
    expect(tabs.activeId).toBe(moved)
  })

  it('opens a second view of a tab that is the only one in its pane', async () => {
    const tabs = useTabStore()
    await tabs.openTable('c1', 'dbo', 'customers')
    const only = tabs.activeId!

    await tabs.splitTab(only)

    expect(tabs.panes).toHaveLength(2)
    expect(tabs.tabs).toHaveLength(2)
    // A copy, not the same tab moved: the first pane keeps what it had.
    expect(tabs.activeIdIn(tabs.panes[0].id)).toBe(only)
    const copy = tabs.activeIdIn(tabs.panes[1].id)
    expect(copy).not.toBe(only)
    expect(tabs.tabs.find((tab) => tab.id === copy)).toMatchObject({
      kind: 'table',
      table: 'customers',
      pendingEdits: 0
    })
  })

  it('sends a third split to the pane that already exists', async () => {
    const tabs = await threeTabs()
    const first = tabs.tabs[0].id
    const second = tabs.tabs[1].id

    await tabs.splitTab(first)
    await tabs.splitTab(second)

    expect(tabs.panes).toHaveLength(2)
    expect(tabs.tabsIn(tabs.panes[1].id).map((tab) => tab.id)).toEqual([first, second])
  })

  it('asks both ends before a tab changes pane', async () => {
    const tabs = await threeTabs()
    const moved = tabs.tabs[0].id
    await tabs.splitTab(tabs.tabs[2].id)
    const target = tabs.panes[1].id
    const showing = tabs.activeIdIn(target)!

    // The tab showing in the destination is about to be replaced.
    tabs.setLeaveGuard(showing, async () => false)
    await tabs.moveToPane(moved, target)
    expect(tabs.tabsIn(target).map((tab) => tab.id)).toEqual([showing])

    tabs.setLeaveGuard(showing, async () => true)
    await tabs.moveToPane(moved, target, 0)
    expect(tabs.tabsIn(target).map((tab) => tab.id)).toEqual([moved, showing])
  })

  it('takes the pane away when its last tab goes', async () => {
    const tabs = await threeTabs()
    const moved = tabs.activeId!
    await tabs.splitTab(moved)

    await tabs.close(moved)

    expect(tabs.panes).toHaveLength(1)
    expect(tabs.tabs).toHaveLength(2)
    // The focus lands back on the pane that is left, with a tab showing.
    expect(tabs.activeId).toBe(tabs.activeIdIn(tabs.panes[0].id))
    expect(tabs.activeId).not.toBeNull()
  })

  it('folds the split away, keeping every tab', async () => {
    const tabs = await threeTabs()
    const moved = tabs.activeId!
    await tabs.splitTab(moved)

    await tabs.closeSplit()

    expect(tabs.panes).toHaveLength(1)
    expect(tabs.tabsIn(tabs.panes[0].id)).toHaveLength(3)
    // What was showing in the pane that went is what is showing now.
    expect(tabs.activeId).toBe(moved)
  })

  it('reorders a strip without asking anything', async () => {
    const tabs = await threeTabs()
    const [first, second, third] = tabs.tabs.map((tab) => tab.id)
    tabs.setLeaveGuard(third, async () => false)

    tabs.reorder(third, 0)

    expect(tabs.tabsIn(tabs.panes[0].id).map((tab) => tab.id)).toEqual([third, first, second])
  })

  it('drops a tab into the gap the pointer is over, not one past it', async () => {
    const tabs = await threeTabs()
    const [first, second, third] = tabs.tabs.map((tab) => tab.id)

    // The strip reads [first, second, third]; dragging the first tab into the
    // gap before the third means landing between second and third. The index
    // counts gaps in the strip as drawn, so it still counts the dragged tab.
    tabs.reorder(first, 2)
    expect(tabs.tabsIn(tabs.panes[0].id).map((tab) => tab.id)).toEqual([second, first, third])

    // Dragging backwards needs no such correction.
    tabs.reorder(third, 0)
    expect(tabs.tabsIn(tabs.panes[0].id).map((tab) => tab.id)).toEqual([third, second, first])

    // Past the last gap the tab goes to the end.
    tabs.reorder(third, 3)
    expect(tabs.tabsIn(tabs.panes[0].id).map((tab) => tab.id)).toEqual([second, first, third])
  })

  it('cycles within the focused pane only', async () => {
    const tabs = await threeTabs()
    const moved = tabs.activeId!
    await tabs.splitTab(moved)

    // The split pane holds one tab, so cycling stays on it.
    await tabs.cycle(1)
    expect(tabs.activeId).toBe(moved)

    tabs.focusPane(tabs.panes[0].id)
    const before = tabs.activeId
    await tabs.cycle(1)
    expect(tabs.activeId).not.toBe(before)
    expect(tabs.tabsIn(tabs.panes[0].id).map((tab) => tab.id)).toContain(tabs.activeId)
  })

  it('shows a table that is already open in the pane it is in', async () => {
    const tabs = await threeTabs()
    const moved = tabs.activeId!
    await tabs.splitTab(moved)
    tabs.focusPane(tabs.panes[0].id)

    // Opening it again from the sidebar reaches for the tab that exists.
    await tabs.openTable('c1', 'dbo', 'products')

    expect(tabs.tabs).toHaveLength(3)
    expect(tabs.focusedPaneId).toBe(tabs.panes[1].id)
    expect(tabs.activeId).toBe(moved)
  })

  it('closes a connection\'s tabs across both panes', async () => {
    const tabs = await threeTabs()
    await tabs.openQuery('c2', 'SELECT 2')
    await tabs.splitTab(tabs.activeId!)

    tabs.closeForConnection('c1')

    expect(tabs.tabs.map((tab) => tab.connectionId)).toEqual(['c2'])
    expect(tabs.panes).toHaveLength(1)
  })
})

/**
 * Only a pane's active tab is mounted, so a tab that is not showing has no
 * view to hold anything. The page it last had lives on the tab instead, which
 * is what lets the browser draw it again before it has asked the server
 * anything.
 */
describe('a tab\'s cached page', () => {
  function page(over: Partial<TableCache> = {}): TableCache {
    return {
      columns: [
        {
          name: 'id',
          index: 0,
          dataType: 'int',
          jsKind: 'number',
          nullable: false,
          isIdentity: true,
          isReadOnly: false
        }
      ],
      rows: [[1], [2]],
      totalRows: 2,
      offset: 0,
      pageSize: 100,
      sorts: [{ column: 'id', direction: 'asc' }],
      filters: [],
      filterMode: 'builder',
      rawWhere: '',
      applied: null,
      showFilters: false,
      durationMs: 12,
      sql: 'SELECT * FROM [dbo].[customers]',
      grid: { top: 240, left: 90, widths: [60] },
      database: 'beekeeper_test',
      filterRevision: 0,
      ...over
    }
  }

  it('is still there when the tab is picked again', async () => {
    const tabs = useTabStore()
    await tabs.openTable('c1', 'dbo', 'customers')
    const customers = tabs.activeId!
    tabs.update<TableTab>(customers, { cache: page() })

    await tabs.openTable('c1', 'dbo', 'orders')
    await tabs.select(customers)

    const cache = (tabs.tabs.find((tab) => tab.id === customers) as TableTab).cache
    expect(cache?.rows).toEqual([[1], [2]])
    expect(cache?.grid).toEqual({ top: 240, left: 90, widths: [60] })
    expect(cache?.sorts).toEqual([{ column: 'id', direction: 'asc' }])
  })

  it('goes with the tab when it closes', async () => {
    const tabs = useTabStore()
    await tabs.openTable('c1', 'dbo', 'customers')
    const customers = tabs.activeId!
    tabs.update<TableTab>(customers, { cache: page() })

    await tabs.close(customers)
    expect(tabs.tabs).toHaveLength(0)
  })

  /**
   * A query tab's result cannot come along — nobody ran it in the new tab —
   * but a table tab loads the moment it opens, so the copy is about to ask for
   * those very rows and may as well show them while it waits.
   */
  it('comes along when a lone tab is split into a second view', async () => {
    const tabs = useTabStore()
    await tabs.openTable('c1', 'dbo', 'customers')
    const customers = tabs.activeId!
    tabs.update<TableTab>(customers, { cache: page(), pendingEdits: 3 })

    await tabs.splitTab(customers)

    const copy = tabs.tabs.find((tab) => tab.id !== customers) as TableTab
    expect(copy.table).toBe('customers')
    expect(copy.cache?.rows).toEqual([[1], [2]])
    // The staged edits do not: they belong to the view that is holding them.
    expect(copy.pendingEdits).toBe(0)
  })
})

/**
 * A routine opened from the tree is its definition, in a query tab that knows
 * which routine it is and what is stored for it — which is what the editor
 * marks changes against.
 */
describe('a routine\'s tab', () => {
  const routine = {
    schema: 'dbo',
    name: 'usp_orders',
    type: 'procedure' as const,
    database: 'Sales',
    baseline: 'CREATE OR ALTER PROCEDURE dbo.usp_orders AS\r\nSELECT 1'
  }

  it('opens holding the definition, titled by the routine', async () => {
    const tabs = useTabStore()
    await tabs.openRoutine('c1', routine)

    const tab = tabs.tabs[0] as QueryTab
    expect(tab.title).toBe('usp_orders')
    expect(tab.sql).toBe(routine.baseline)
    expect(tab.routine).toEqual(routine)
    expect(tab.changeCount).toBe(0)
    expect(tab.dirty).toBe(false)
  })

  it('keeps its own copy of what it was given', async () => {
    const tabs = useTabStore()
    const given = { ...routine }
    await tabs.openRoutine('c1', given)
    given.baseline = 'changed afterwards'
    expect((tabs.tabs[0] as QueryTab).routine?.baseline).toBe(routine.baseline)
  })

  it('shows the tab that already has the routine rather than opening another', async () => {
    const tabs = useTabStore()
    await tabs.openRoutine('c1', routine)
    const first = tabs.activeId
    await tabs.openQuery('c1', 'SELECT 2')

    await tabs.openRoutine('c1', { ...routine, baseline: 'read again' })

    expect(tabs.tabs).toHaveLength(2)
    expect(tabs.activeId).toBe(first)
    // The tab is left as it was: its edits and its baseline are its own.
    expect((tabs.tabs[0] as QueryTab).routine?.baseline).toBe(routine.baseline)
  })

  it('is found by routine and database, on its own connection', async () => {
    const tabs = useTabStore()
    await tabs.openRoutine('c1', routine)

    expect(tabs.routineTab('c1', routine)?.id).toBe(tabs.tabs[0].id)
    // The same name in another database is another routine.
    expect(tabs.routineTab('c1', { ...routine, database: 'Archive' })).toBeUndefined()
    expect(tabs.routineTab('c2', routine)).toBeUndefined()
    expect(tabs.routineTab('c1', { ...routine, name: 'usp_other' })).toBeUndefined()
  })

  it('opens beside the one already open when it arrives with edits of its own', async () => {
    const tabs = useTabStore()
    await tabs.openRoutine('c1', routine)

    // Dragged in from another window: its text exists nowhere else.
    await tabs.openRoutine('c1', routine, { sql: 'CREATE OR ALTER PROCEDURE dbo.usp_orders AS SELECT 2' })
    expect(tabs.tabs).toHaveLength(2)
    expect((tabs.tabs[1] as QueryTab).sql).toContain('SELECT 2')
    expect((tabs.tabs[1] as QueryTab).routine?.baseline).toBe(routine.baseline)

    // The same text again is nothing new.
    await tabs.openRoutine('c1', routine, { sql: routine.baseline })
    expect(tabs.tabs).toHaveLength(2)
  })

  it('gives a second view the same routine and baseline', async () => {
    const tabs = useTabStore()
    await tabs.openRoutine('c1', routine)
    await tabs.splitTab(tabs.activeId!)

    const copy = tabs.tabs[1] as QueryTab
    expect(copy.routine).toEqual(routine)
  })

  it('moves the baseline of every tab on the routine once one of them saves it', async () => {
    const tabs = useTabStore()
    await tabs.openRoutine('c1', routine)
    await tabs.splitTab(tabs.activeId!)
    await tabs.openRoutine('c1', { ...routine, name: 'usp_other' })
    await tabs.openRoutine('c1', { ...routine, database: 'Archive' })

    tabs.storeRoutine('c1', routine, 'CREATE OR ALTER PROCEDURE dbo.usp_orders AS SELECT 2')

    const baselines = (tabs.tabs as QueryTab[]).map((tab) => tab.routine?.baseline)
    expect(baselines).toEqual([
      'CREATE OR ALTER PROCEDURE dbo.usp_orders AS SELECT 2',
      'CREATE OR ALTER PROCEDURE dbo.usp_orders AS SELECT 2',
      // Another routine, and the same name in another database, are untouched.
      routine.baseline,
      routine.baseline
    ])
  })
})

/**
 * Closing a routine's tab with changes the server does not have asks first,
 * the way a table with staged edits does — but a routine's text lives on the
 * tab, not in its view, so any tab can be holding some, on screen or not.
 */
describe('closing a routine\'s tab with its changes unsaved', () => {
  const routine = {
    schema: 'dbo',
    name: 'usp_orders',
    baseline: 'CREATE OR ALTER PROCEDURE dbo.usp_orders AS\r\nSELECT 1'
  }
  const EDITED = 'CREATE OR ALTER PROCEDURE dbo.usp_orders AS\nSELECT 2'

  /** The tab the store is asking about, once it has got round to asking. */
  async function asked(tabs: ReturnType<typeof useTabStore>): Promise<string | null> {
    for (let i = 0; i < 20 && !tabs.closePrompt; i += 1) await Promise.resolve()
    return tabs.closePrompt?.tabId ?? null
  }

  async function editedRoutine(name = routine.name): Promise<{ tabs: ReturnType<typeof useTabStore>; id: string }> {
    const tabs = useTabStore()
    await tabs.openRoutine('c1', { ...routine, name })
    const id = tabs.activeId!
    tabs.update<QueryTab>(id, { sql: EDITED.replace('usp_orders', name) })
    return { tabs, id }
  }

  it('reads the tab, not its editor, and does not count line endings', () => {
    const base: QueryTab = {
      id: 't',
      kind: 'query',
      title: 'usp_orders',
      connectionId: 'c1',
      sql: routine.baseline.replace(/\r\n/g, '\n'),
      cursor: 0,
      result: null,
      running: false,
      executionId: null,
      activeResultIndex: 0,
      dirty: true,
      statementLine: null,
      showRowPanel: false,
      routine
    }
    expect(hasUnsavedRoutineChanges(base)).toBe(false)
    expect(hasUnsavedRoutineChanges({ ...base, sql: EDITED })).toBe(true)
    // A plain query is never a routine with changes, however dirty.
    expect(hasUnsavedRoutineChanges({ ...base, routine: undefined })).toBe(false)
    expect(hasUnsavedRoutineChanges(undefined)).toBe(false)
  })

  it('closes a routine that has nothing unsaved without asking', async () => {
    const tabs = useTabStore()
    await tabs.openRoutine('c1', routine)
    expect(await tabs.close(tabs.activeId!)).toBe(true)
    expect(tabs.closePrompt).toBeNull()
    expect(tabs.tabs).toHaveLength(0)
  })

  it('asks, and keeps the tab when told to stay', async () => {
    const { tabs, id } = await editedRoutine()
    const closing = tabs.close(id)
    expect(await asked(tabs)).toBe(id)

    tabs.answerClose(false)
    expect(await closing).toBe(false)
    expect(tabs.tabs.map((tab) => tab.id)).toEqual([id])
    expect(tabs.closePrompt).toBeNull()
  })

  it('asks, and closes when told to', async () => {
    const { tabs, id } = await editedRoutine()
    const closing = tabs.close(id)
    expect(await asked(tabs)).toBe(id)

    tabs.answerClose(true)
    expect(await closing).toBe(true)
    expect(tabs.tabs).toHaveLength(0)
  })

  it('asks about a routine that is not on screen as well', async () => {
    const { tabs, id } = await editedRoutine()
    await tabs.openQuery('c1', 'SELECT 1')
    expect(tabs.activeId).not.toBe(id)

    const closing = tabs.close(id)
    expect(await asked(tabs)).toBe(id)
    tabs.answerClose(false)
    expect(await closing).toBe(false)
    expect(tabs.tabs).toHaveLength(2)
  })

  it('does not ask about switching away, which loses nothing', async () => {
    const { tabs, id } = await editedRoutine()
    await tabs.openQuery('c1', 'SELECT 1')
    await tabs.select(id)
    expect(tabs.activeId).toBe(id)
    expect(tabs.closePrompt).toBeNull()
  })

  it('does not ask about a tab moving to another window, which takes its text along', async () => {
    const { tabs, id } = await editedRoutine()
    expect(await tabs.close(id, { moving: true })).toBe(true)
    expect(tabs.closePrompt).toBeNull()
  })

  it('asks about each unsaved routine in turn when all are closed, and stops at a no', async () => {
    const tabs = useTabStore()
    const first = (await editedRoutine('usp_first')).id
    const second = (await editedRoutine('usp_second')).id
    await tabs.openQuery('c1', 'SELECT 1')

    const closing = tabs.closeAll()
    expect(await asked(tabs)).toBe(first)
    tabs.answerClose(true)
    // The first said yes; nothing goes until the second has answered too.
    expect(await asked(tabs)).toBe(second)
    expect(tabs.tabs).toHaveLength(3)
    tabs.answerClose(false)
    await closing

    expect(tabs.tabs).toHaveLength(3)
  })

  it('closes everything once every unsaved routine has said yes', async () => {
    const tabs = useTabStore()
    await editedRoutine('usp_first')
    await editedRoutine('usp_second')

    const closing = tabs.closeAll()
    await asked(tabs)
    tabs.answerClose(true)
    await asked(tabs)
    tabs.answerClose(true)
    await closing

    expect(tabs.tabs).toHaveLength(0)
  })

  it('leaves the tab being kept out of Close others', async () => {
    const tabs = useTabStore()
    const kept = (await editedRoutine('usp_kept')).id
    const other = (await editedRoutine('usp_other')).id

    const closing = tabs.closeOthers(kept)
    expect(await asked(tabs)).toBe(other)
    tabs.answerClose(true)
    await closing

    expect(tabs.tabs.map((tab) => tab.id)).toEqual([kept])
  })

  it('refuses a second close while the first is waiting on its answer', async () => {
    const { tabs, id } = await editedRoutine()
    const first = tabs.close(id)
    expect(await asked(tabs)).toBe(id)

    expect(await tabs.close(id)).toBe(false)
    // The first is still the one being asked about, and still answerable.
    expect(tabs.closePrompt?.tabId).toBe(id)
    tabs.answerClose(true)
    expect(await first).toBe(true)
  })

  it('still closes a plain query tab with unsaved text without asking', async () => {
    const tabs = useTabStore()
    await tabs.openQuery('c1', 'SELECT 1')
    tabs.update<QueryTab>(tabs.activeId!, { sql: 'SELECT 2', dirty: true })
    expect(await tabs.close(tabs.activeId!)).toBe(true)
    expect(tabs.closePrompt).toBeNull()
  })
})

/**
 * Disconnecting, closing the window and quitting each take tabs with them,
 * so each asks the same questions closing those tabs would — and says which
 * of them it is, so the prompt is not "reloading" when it is disconnecting.
 */
describe('disconnecting and closing the window', () => {
  const routine = { schema: 'dbo', name: 'usp_orders', baseline: 'CREATE OR ALTER PROCEDURE p AS SELECT 1' }

  async function asked(tabs: ReturnType<typeof useTabStore>): Promise<ClosePrompt | null> {
    for (let i = 0; i < 20 && !tabs.closePrompt; i += 1) await Promise.resolve()
    return tabs.closePrompt
  }

  /** A table on screen holding staged edits, as its view's leave guard reports. */
  async function tableWithStagedEdits(
    tabs: ReturnType<typeof useTabStore>,
    answer: boolean,
    connectionId = 'c1'
  ): Promise<{ id: string; reasons: LeaveReason[] }> {
    await tabs.openTable(connectionId, 'dbo', 'customers')
    const id = tabs.activeId!
    const reasons: LeaveReason[] = []
    tabs.setLeaveGuard(id, async (reason) => {
      reasons.push(reason)
      return answer
    })
    tabs.update<TableTab>(id, { pendingEdits: 2 })
    return { id, reasons }
  }

  it('says why when it asks a view to go', async () => {
    const tabs = useTabStore()
    const { id, reasons } = await tableWithStagedEdits(tabs, true)
    await tabs.openQuery('c1', 'SELECT 1') // picks another tab: leave
    await tabs.select(id)
    await tabs.close(id) // close
    expect(reasons).toEqual(['leave', 'close'])
  })

  it('asks a tab moving to another window as one being left, not closed', async () => {
    const tabs = useTabStore()
    const { id, reasons } = await tableWithStagedEdits(tabs, true)
    await tabs.close(id, { moving: true })
    expect(reasons).toEqual(['leave'])
  })

  it('asks the connection\'s tabs before disconnecting, and keeps them all on a no', async () => {
    const tabs = useTabStore()
    await tabs.openRoutine('c1', routine)
    tabs.update<QueryTab>(tabs.activeId!, { sql: 'CREATE OR ALTER PROCEDURE p AS SELECT 2' })
    const table = await tableWithStagedEdits(tabs, true)

    const closing = tabs.closeConnection('c1')
    const prompt = await asked(tabs)
    expect(table.reasons).toEqual(['disconnect'])
    expect(prompt?.reason).toBe('disconnect')
    tabs.answerClose(false)

    expect(await closing).toBe(false)
    expect(tabs.tabs).toHaveLength(2)
  })

  it('closes only the connection\'s own tabs once they have said yes', async () => {
    const tabs = useTabStore()
    await tabs.openRoutine('c1', routine)
    tabs.update<QueryTab>(tabs.activeId!, { sql: 'CREATE OR ALTER PROCEDURE p AS SELECT 2' })
    await tabs.openQuery('c2', 'SELECT 1')

    const closing = tabs.closeConnection('c1')
    await asked(tabs)
    tabs.answerClose(true)

    expect(await closing).toBe(true)
    expect(tabs.tabs.map((tab) => tab.connectionId)).toEqual(['c2'])
  })

  it('stops at a table that is to stay, before asking any routine', async () => {
    const tabs = useTabStore()
    await tabs.openRoutine('c1', routine)
    tabs.update<QueryTab>(tabs.activeId!, { sql: 'CREATE OR ALTER PROCEDURE p AS SELECT 2' })
    await tableWithStagedEdits(tabs, false)

    expect(await tabs.closeConnection('c1')).toBe(false)
    expect(tabs.closePrompt).toBeNull()
    expect(tabs.tabs).toHaveLength(2)
  })

  it('disconnects with nothing to ask about without asking', async () => {
    const tabs = useTabStore()
    await tabs.openRoutine('c1', routine)
    await tabs.openQuery('c1', 'SELECT 1')
    expect(await tabs.closeConnection('c1')).toBe(true)
    expect(tabs.tabs).toHaveLength(0)
  })

  it('asks every tab before the window closes or the app quits, and closes nothing itself', async () => {
    const tabs = useTabStore()
    await tabs.openRoutine('c1', routine)
    tabs.update<QueryTab>(tabs.activeId!, { sql: 'CREATE OR ALTER PROCEDURE p AS SELECT 2' })
    await tabs.openQuery('c2', 'SELECT 1')
    const table = await tableWithStagedEdits(tabs, true, 'c2')

    const quitting = tabs.canCloseWindow('quit')
    const prompt = await asked(tabs)
    expect(prompt?.reason).toBe('quit')
    expect(table.reasons).toEqual(['quit'])
    tabs.answerClose(true)

    expect(await quitting).toBe(true)
    // The window takes its tabs with it; there is nothing to take away here.
    expect(tabs.tabs).toHaveLength(3)
  })

  it('knows when anything in the window would be lost', async () => {
    const tabs = useTabStore()
    expect(tabs.hasUnsavedWork).toBe(false)

    await tabs.openRoutine('c1', routine)
    const routineId = tabs.activeId!
    await tabs.openTable('c1', 'dbo', 'customers')
    const tableId = tabs.activeId!
    expect(tabs.hasUnsavedWork).toBe(false)

    tabs.update<QueryTab>(routineId, { sql: 'CREATE OR ALTER PROCEDURE p AS SELECT 2' })
    expect(tabs.hasUnsavedWork).toBe(true)
    tabs.update<QueryTab>(routineId, { sql: routine.baseline })
    expect(tabs.hasUnsavedWork).toBe(false)

    tabs.update<TableTab>(tableId, { pendingEdits: 1 })
    expect(tabs.hasUnsavedWork).toBe(true)
    tabs.update<TableTab>(tableId, { pendingEdits: 0 })
    expect(tabs.hasUnsavedWork).toBe(false)
  })
})

/**
 * A table's structure replaces its rows on screen, and the rows' view is
 * where staged edits live — so trading one for the other asks first, the way
 * leaving the tab does.
 */
describe('switching a table between its rows and its structure', () => {
  async function tableOnScreen(answer: boolean): Promise<{
    tabs: ReturnType<typeof useTabStore>
    id: string
    asked: LeaveReason[]
  }> {
    const tabs = useTabStore()
    await tabs.openTable('c1', 'dbo', 'customers')
    const id = tabs.activeId!
    const asked: LeaveReason[] = []
    tabs.setLeaveGuard(id, async (reason) => {
      asked.push(reason)
      return answer
    })
    return { tabs, id, asked }
  }

  const viewOf = (tabs: ReturnType<typeof useTabStore>, id: string): string =>
    (tabs.tabs.find((tab) => tab.id === id) as TableTab).view

  it('asks before the structure takes the rows off screen, and stays on a no', async () => {
    const { tabs, id, asked } = await tableOnScreen(false)
    expect(await tabs.setTableView(id, 'structure')).toBe(false)
    expect(asked).toEqual(['leave'])
    expect(viewOf(tabs, id)).toBe('data')
  })

  it('switches once the rows have said yes', async () => {
    const { tabs, id } = await tableOnScreen(true)
    expect(await tabs.setTableView(id, 'structure')).toBe(true)
    expect(viewOf(tabs, id)).toBe('structure')
  })

  it('goes back to the rows without asking — the structure holds nothing', async () => {
    const { tabs, id, asked } = await tableOnScreen(true)
    await tabs.setTableView(id, 'structure')
    await tabs.setTableView(id, 'data')
    expect(asked).toEqual(['leave'])
    expect(viewOf(tabs, id)).toBe('data')
  })

  it('switches a table that is not on screen without asking', async () => {
    const { tabs, id, asked } = await tableOnScreen(true)
    await tabs.openQuery('c1', 'SELECT 1')
    expect(tabs.activeId).not.toBe(id)
    expect(await tabs.setTableView(id, 'structure')).toBe(true)
    // Asked once, by the query tab taking its place — not again for the switch.
    expect(asked).toEqual(['leave'])
    expect(viewOf(tabs, id)).toBe('structure')
  })

  it('asks when the tree opens the structure of a table whose rows are showing', async () => {
    const { tabs, id, asked } = await tableOnScreen(false)
    await tabs.openTable('c1', 'dbo', 'customers', 'table', 'structure')
    expect(asked).toEqual(['leave'])
    expect(viewOf(tabs, id)).toBe('data')
  })

  it('still lands new filters on a table that is reopened with them', async () => {
    const { tabs, id } = await tableOnScreen(true)
    const before = (tabs.tabs[0] as TableTab).filterRevision
    await tabs.openTable('c1', 'dbo', 'customers', 'table', 'data', [
      { column: 'customer_id', operator: '=', value: '2' }
    ])
    const tab = tabs.tabs.find((entry) => entry.id === id) as TableTab
    expect(tab.filterRevision).toBe(before + 1)
    expect(tab.filters).toEqual([{ column: 'customer_id', operator: '=', value: '2' }])
  })
})

/**
 * A query tab knows its session as the main process last reported it: after
 * a run, or when it moved or was lost on its own. The state belongs to that
 * tab alone — not to a copy split off it, and not to what is saved for the
 * next restart, where no session survives.
 */
describe("a query tab's session", () => {
  const live = { transactionCount: 1, transactionState: 1 as const, database: 'sales' }

  it("takes a change meant for it, and nobody else's", async () => {
    const tabs = useTabStore()
    await tabs.openQuery('c1')
    const id = tabs.activeId!
    tabs.applySessionEvent({ connectionId: 'c1', sessionId: id, state: live })
    expect((tabs.tabs[0] as QueryTab).session).toEqual(live)
    tabs.applySessionEvent({ connectionId: 'c2', sessionId: id, state: null, lost: live })
    expect((tabs.tabs[0] as QueryTab).session).toEqual(live)
    tabs.applySessionEvent({ connectionId: 'c1', sessionId: id, state: null, lost: live })
    expect(tabs.tabs[0] as QueryTab).toMatchObject({ session: undefined, sessionLost: live })
  })

  it('does not carry a session into a split copy', async () => {
    const tabs = useTabStore()
    await tabs.openQuery('c1', 'SELECT 1')
    tabs.update<QueryTab>(tabs.activeId!, { session: live, sessionLost: live })
    await tabs.splitTab(tabs.activeId!)
    const copy = tabs.tabs[1] as QueryTab
    expect(copy.session).toBeUndefined()
    expect(copy.sessionLost).toBeUndefined()
  })

  it('does not save a session with the tab', async () => {
    const tabs = useTabStore()
    await tabs.openQuery('c1', 'SELECT 1')
    tabs.update<QueryTab>(tabs.activeId!, { session: live })
    expect(JSON.stringify(tabs.snapshot('c1'))).not.toContain('transactionCount')
  })

  it('ends the session of a tab that closes', async () => {
    const tabs = useTabStore()
    await tabs.openQuery('c1', 'SELECT 1')
    const id = tabs.activeId!
    tabs.update<QueryTab>(id, { session: { ...live, transactionCount: 0, transactionState: 0 } })
    await tabs.close(id)
    expect(endSession).toHaveBeenCalledWith(expect.objectContaining({ id, connectionId: 'c1' }))
  })

  it('ends the session of a tab that closes while its first run is still opening one', async () => {
    const tabs = useTabStore()
    await tabs.openQuery('c1', 'SELECT 1')
    const id = tabs.activeId!
    tabs.update<QueryTab>(id, { running: true, executionId: 'exec-1' })
    // The session takes longer to open than a close waits for the run to stop.
    vi.mocked(stopRun).mockResolvedValueOnce(false)
    vi.mocked(endSession).mockClear()
    await tabs.close(id)
    expect(endSession).toHaveBeenCalledWith(expect.objectContaining({ id, connectionId: 'c1' }))
  })
})

/**
 * A tab's open transaction ends with its session, so anything that would end
 * the session — closing the tab, moving it to another window, disconnecting,
 * closing the window, quitting — asks first. A query still running is
 * stopped before anything is decided, unless it is running inside a
 * transaction that was already open, which is asked about before it is
 * stopped. Nothing new is asked of a tab with no transaction.
 */
describe('ending a session with a transaction open', () => {
  const open = { transactionCount: 1, transactionState: 1 as const, database: 'sales' }
  const none = { transactionCount: 0, transactionState: 0 as const, database: 'sales' }

  async function queryTab(tabs = useTabStore(), session: SessionState = open) {
    await tabs.openQuery('c1', 'SELECT 1')
    const id = tabs.activeId!
    tabs.update<QueryTab>(id, { session })
    return { tabs, id }
  }

  /** The question the store is asking, once it has got round to asking it. */
  async function asked(tabs: ReturnType<typeof useTabStore>) {
    for (let i = 0; i < 20 && !tabs.transactionPrompt; i += 1) await Promise.resolve()
    return tabs.transactionPrompt
  }

  it('closes without asking when no transaction is open and nothing runs', async () => {
    const { tabs, id } = await queryTab(undefined, none)
    expect(await tabs.close(id)).toBe(true)
    expect(tabs.transactionPrompt).toBeNull()
  })

  it('asks before closing a tab with a transaction open, and keeps it on Cancel', async () => {
    const { tabs, id } = await queryTab()
    const closing = tabs.close(id)
    expect(await asked(tabs)).toMatchObject({ tabId: id, reason: 'close', running: false, stopped: false })
    tabs.answerTransaction(false)
    expect(await closing).toBe(false)
    expect(tabs.tabs.map((tab) => tab.id)).toEqual([id])
  })

  it('asks before a tab with a transaction open moves to another window', async () => {
    const { tabs, id } = await queryTab()
    const moving = tabs.close(id, { moving: true })
    expect((await asked(tabs))?.reason).toBe('move')
    tabs.answerTransaction(true)
    expect(await moving).toBe(true)
  })

  it('asks before disconnecting, and before the window closes', async () => {
    const { tabs } = await queryTab()
    const disconnecting = tabs.closeConnection('c1')
    expect((await asked(tabs))?.reason).toBe('disconnect')
    tabs.answerTransaction(false)
    expect(await disconnecting).toBe(false)
    const quitting = tabs.canCloseWindow('quit')
    expect((await asked(tabs))?.reason).toBe('quit')
    tabs.answerTransaction(true)
    expect(await quitting).toBe(true)
  })

  it('stops a running query first, and asks only if that left a transaction open', async () => {
    const { tabs, id } = await queryTab(undefined, none)
    tabs.update<QueryTab>(id, { running: true, executionId: 'e1' })
    vi.mocked(stopRun).mockImplementationOnce(async () => {
      tabs.update<QueryTab>(id, { running: false })
      return true
    })
    expect(await tabs.close(id)).toBe(true)
    expect(stopRun).toHaveBeenCalled()

    const second = await queryTab(tabs, none)
    tabs.update<QueryTab>(second.id, { running: true, executionId: 'e2' })
    vi.mocked(stopRun).mockImplementationOnce(async () => {
      tabs.update<QueryTab>(second.id, { running: false, session: open })
      return true
    })
    const closing = tabs.close(second.id)
    expect(await asked(tabs)).toMatchObject({ stopped: true, running: false })
    tabs.answerTransaction(true)
    expect(await closing).toBe(true)
  })

  it('asks before stopping a query that runs inside an open transaction', async () => {
    const { tabs, id } = await queryTab()
    tabs.update<QueryTab>(id, { running: true, executionId: 'e1' })
    vi.mocked(stopRun).mockClear()
    const closing = tabs.close(id)
    expect(await asked(tabs)).toMatchObject({ running: true })
    expect(stopRun).not.toHaveBeenCalled()
    tabs.answerTransaction(false)
    expect(await closing).toBe(false)
  })

  it('closes anyway when a query does not stop in time', async () => {
    const { tabs, id } = await queryTab(undefined, none)
    tabs.update<QueryTab>(id, { running: true, executionId: 'e1' })
    vi.mocked(stopRun).mockResolvedValueOnce(false)
    expect(await tabs.close(id)).toBe(true)
    expect(tabs.transactionPrompt).toBeNull()
  })

  it('counts a running query or an open transaction as work the window would lose', async () => {
    const { tabs, id } = await queryTab(undefined, none)
    expect(tabs.hasUnsavedWork).toBe(false)
    tabs.update<QueryTab>(id, { session: open })
    expect(tabs.hasUnsavedWork).toBe(true)
    tabs.update<QueryTab>(id, { session: none, running: true })
    expect(tabs.hasUnsavedWork).toBe(true)
  })
})

describe('a table tab’s filter across a restart', () => {
  const status = { column: 'status', operator: '=' as const, value: 'open', conjunction: 'AND' as const }

  async function customers(): Promise<{ tabs: ReturnType<typeof useTabStore>; id: string }> {
    const tabs = useTabStore()
    await tabs.openTable('c1', 'dbo', 'customers')
    return { tabs, id: tabs.activeId! }
  }

  function cacheWith(applied: TableCache['applied'], over: Partial<TableCache> = {}): TableCache {
    return {
      columns: [],
      rows: [],
      totalRows: 0,
      offset: 0,
      pageSize: 100,
      sorts: [],
      filters: [],
      filterMode: 'builder',
      rawWhere: '',
      applied,
      showFilters: true,
      durationMs: 1,
      sql: '',
      grid: { top: 0, left: 0, widths: [] },
      database: 'db',
      filterRevision: 0,
      ...over
    }
  }

  it('keeps the filter the rows were read through, not a draft in the bar', async () => {
    const { tabs, id } = await customers()
    tabs.update<TableTab>(id, {
      cache: cacheWith({ filters: [status] }, { filters: [status, { column: 'x', operator: '=' }] })
    })
    const saved = tabs.snapshot('c1')!
    expect(saved.panes[0].tabs[0]).toMatchObject({ filters: [status] })

    setActivePinia(createPinia())
    const again = useTabStore()
    expect(again.restore('c1', saved)).toBe(true)
    expect(again.tabs[0]).toMatchObject({ kind: 'table', restoredFilters: { filters: [status] } })
    // Not shown since the restart: what it came back with is still what it keeps.
    expect(again.snapshot('c1')!.panes[0].tabs[0]).toMatchObject({ filters: [status] })
  })

  it('keeps a raw WHERE, and nothing for a table read unfiltered', async () => {
    const { tabs, id } = await customers()
    tabs.update<TableTab>(id, { cache: cacheWith({ rawWhere: 'id > 3' }) })
    expect(tabs.snapshot('c1')!.panes[0].tabs[0]).toMatchObject({ rawWhere: 'id > 3' })

    tabs.update<TableTab>(id, { cache: cacheWith(null), restoredFilters: { filters: [status] } })
    const saved = tabs.snapshot('c1')!.panes[0].tabs[0]
    expect(saved).not.toHaveProperty('filters')
    expect(saved).not.toHaveProperty('rawWhere')
  })
})

describe('the activity monitor tab', () => {
  it('opens once per connection and is shown again rather than opened twice', async () => {
    const tabs = useTabStore()
    await tabs.openActivity('c1')
    await tabs.openQuery('c1', 'SELECT 1')
    await tabs.openActivity('c1')
    expect(tabs.tabs.filter((tab) => tab.kind === 'activity')).toHaveLength(1)
    expect(tabs.active?.kind).toBe('activity')
    await tabs.openActivity('c2')
    expect(tabs.tabs.filter((tab) => tab.kind === 'activity')).toHaveLength(2)
  })

  it('has no unsaved work, and comes back after a restart', async () => {
    const tabs = useTabStore()
    await tabs.openActivity('c1')
    expect(tabs.hasUnsavedWork).toBe(false)
    const saved = tabs.snapshot('c1')!
    expect(saved.panes[0].tabs[0]).toMatchObject({ kind: 'activity', title: 'Activity' })

    setActivePinia(createPinia())
    const again = useTabStore()
    expect(again.restore('c1', saved)).toBe(true)
    expect(again.tabs[0]).toMatchObject({ kind: 'activity', connectionId: 'c1' })
  })

  it('takes its interval and idle setting into another window', async () => {
    const tabs = useTabStore()
    await tabs.openActivity('c1')
    tabs.update<ActivityTab>(tabs.tabs[0].id, { autoRefresh: 5000, showIdle: true })
    const described = detachedTabFrom(tabs.tabs[0])
    expect(described).toEqual({
      kind: 'activity',
      connectionId: 'c1',
      title: 'Activity',
      autoRefresh: 5000,
      showIdle: true
    })

    setActivePinia(createPinia())
    await openTabFrom(described)
    expect(useTabStore().tabs[0]).toMatchObject({ kind: 'activity', autoRefresh: 5000, showIdle: true })
  })

  it('splits into a second view of the same monitor', async () => {
    const tabs = useTabStore()
    await tabs.openActivity('c1')
    await tabs.splitTab(tabs.tabs[0].id)
    expect(tabs.tabs.map((tab) => tab.kind)).toEqual(['activity', 'activity'])
    expect(tabs.isSplit).toBe(true)
  })
})
