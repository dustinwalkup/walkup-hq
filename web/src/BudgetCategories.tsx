// Budget's categories (R7): the first-run choice between the starter list and an empty start, then
// groups and categories you can add, rename, reorder, move, give an emoji, and remove. A category
// that has history is archived instead of deleted (the server decides); it stays in past months.
import { useId, useState } from 'react'
import { useApp } from './AppContext.tsx'
import { useDialog } from './dialog.tsx'
import Sheet from './Sheet.tsx'
import { Choose } from './PickField.tsx'
import { AnyEmojiField } from './AnyEmojiField.tsx'
import { ChevronDown, PlusIcon } from './icons.tsx'
import { t } from './i18n.ts'
import { budgetApi, BudgetConflictError, type BudgetCategory, type BudgetGroup, type GroupKind, type GroupsAnswer } from './budget-api.ts'
import { categoryLabel } from './budget.ts'

const say = (e: unknown) => (e instanceof Error ? e.message : t("Couldn't save. Try again."))

/** Shown the first time Budget opens, with nothing set up (R7.1). */
export function BudgetSetup({ onDone, toast }: { onDone: () => void; toast: (m: string, persist?: boolean) => void }) {
  const [busy, setBusy] = useState(false)
  const go = async (starter: boolean) => {
    setBusy(true)
    try { await budgetApi.setup(starter); onDone() } catch (e) { toast(say(e), true) } finally { setBusy(false) }
  }
  return (
    <div className="state-card budget-setup">
      <h1>{t('Set up Budget')}</h1>
      <p>{t('Start with a list of everyday categories like Groceries, Gas and Mortgage or rent. You can change any of them later.')}</p>
      <div className="budget-start-actions">
        <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void go(true)}>{t('Use the starter list')}</button>
        <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => void go(false)}>{t('Start empty')}</button>
      </div>
    </div>
  )
}

export function BudgetCategories({ data, onClose, reload }: { data: GroupsAnswer; onClose: () => void; reload: () => void }) {
  const { toast } = useApp()
  const [group, setGroup] = useState<BudgetGroup | 'new' | null>(null)
  const [category, setCategory] = useState<BudgetCategory | { groupId: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const groups = [...data.groups].sort((a, b) => a.sort - b.sort)
  const inGroup = (id: string, archived: boolean) => data.categories.filter(c => c.groupId === id && c.archived === archived).sort((a, b) => a.sort - b.sort)

  // Each save carries the version it was read at.
  const swap = async <T extends { id: string; sort: number; version: number }>(list: T[], i: number, dir: -1 | 1, patch: (x: T, sort: number) => Promise<unknown>) => {
    const a = list[i], b = list[i + dir]
    if (!b) return
    setBusy(true)
    try {
      // Swap the two, then number the list 0, 1, 2… so equal sorts can't undo the move.
      const next = [...list]; next[i] = b; next[i + dir] = a
      const order = new Map(next.map((x, k) => [x.id, k]))
      await Promise.all(list.filter(x => order.get(x.id) !== x.sort).map(x => patch(x, order.get(x.id)!)))
      reload()
    } catch (e) { toast(say(e), true); reload() } finally { setBusy(false) }
  }

  return (
    <Sheet title={t('Categories')} onClose={onClose} actions={<button type="button" className="btn btn-primary" onClick={onClose}>{t('Done')}</button>}>
      <div className="budget-edit">
        {groups.filter(g => !g.archived).map((g, gi, all) => (
          <section key={g.id} className="budget-edit-group" aria-label={g.name}>
            <header className="budget-edit-head">
              <button type="button" className="budget-edit-name" onClick={() => setGroup(g)}><strong>{g.name}</strong> <span className="field-hint">{g.kind === 'income' ? t('Money coming in') : t('Money going out')}</span></button>
              <MoveButtons label={g.name} first={gi === 0} last={gi === all.length - 1} disabled={busy} onMove={d => void swap(all, gi, d, (x, sort) => budgetApi.patchGroup(x.id, { sort, version: x.version }))} />
            </header>
            <ul>
              {inGroup(g.id, false).map((c, ci, cats) => (
                <li key={c.id} className="budget-edit-row">
                  <button type="button" className="budget-edit-name" onClick={() => setCategory(c)}>{categoryLabel(c)}</button>
                  <MoveButtons label={c.name} first={ci === 0} last={ci === cats.length - 1} disabled={busy} onMove={d => void swap(cats, ci, d, (x, sort) => budgetApi.patchCategory(x.id, { sort, version: x.version }))} />
                </li>
              ))}
              {inGroup(g.id, true).map(c => (
                <li key={c.id} className="budget-edit-row is-archived">
                  <span className="budget-edit-name">{categoryLabel(c)} <span className="chip chip-static">{t('Archived')}</span></span>
                  <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => void budgetApi.patchCategory(c.id, { archived: false, version: c.version }).then(reload, e => toast(say(e), true))}>{t('Bring back')}</button>
                </li>
              ))}
            </ul>
            <button type="button" className="btn btn-secondary budget-add-cat" onClick={() => setCategory({ groupId: g.id })}><PlusIcon aria-hidden="true" /> {t('Add a category')}</button>
          </section>
        ))}
        <button type="button" className="btn btn-secondary" onClick={() => setGroup('new')}><PlusIcon aria-hidden="true" /> {t('Add a group')}</button>
      </div>
      {group && <GroupSheet group={group} groups={data.groups} onClose={() => setGroup(null)} onSaved={reload} />}
      {category && <CategorySheet category={category} data={data} onClose={() => setCategory(null)} onSaved={reload} />}
    </Sheet>
  )
}

function MoveButtons({ label, first, last, disabled, onMove }: { label: string; first: boolean; last: boolean; disabled: boolean; onMove: (d: -1 | 1) => void }) {
  return (
    <span className="budget-move">
      <button type="button" className="icon-btn" aria-label={t('Move {name} up', { name: label })} disabled={disabled || first} onClick={() => onMove(-1)}><ChevronDown style={{ transform: 'rotate(180deg)' }} /></button>
      <button type="button" className="icon-btn" aria-label={t('Move {name} down', { name: label })} disabled={disabled || last} onClick={() => onMove(1)}><ChevronDown /></button>
    </span>
  )
}

function GroupSheet({ group, groups, onClose, onSaved }: { group: BudgetGroup | 'new'; groups: BudgetGroup[]; onClose: () => void; onSaved: () => void }) {
  const { toast } = useApp()
  const dialog = useDialog()
  const id = useId()
  const existing = group === 'new' ? null : group
  const [name, setName] = useState(existing?.name ?? '')
  const [kind, setKind] = useState<GroupKind>(existing?.kind ?? 'spending')
  const [busy, setBusy] = useState(false)
  const lastIncome = existing?.kind === 'income' && groups.filter(g => g.kind === 'income' && !g.archived).length === 1
  const save = async () => {
    setBusy(true)
    try {
      if (existing) await budgetApi.patchGroup(existing.id, { name: name.trim(), version: existing.version })
      else await budgetApi.createGroup({ name: name.trim(), kind })
      onSaved(); onClose()
    } catch (e) { toast(say(e), true); if (e instanceof BudgetConflictError) onSaved() } finally { setBusy(false) }
  }
  const remove = async () => {
    if (!existing || !(await dialog.confirm({ title: t('Delete “{name}”?', { name: existing.name }), body: t('Its categories have to be moved or removed first. A group that was used in past months is archived instead, so they stay as they were.'), confirmLabel: t('Delete'), danger: true }))) return
    setBusy(true)
    try {
      const r = await budgetApi.deleteGroup(existing.id)
      if (r.result === 'archived') toast(t('Archived: {name}. Its history stays.', { name: existing.name }))
      onSaved(); onClose()
    } catch (e) { toast(say(e), true) } finally { setBusy(false) }
  }
  return (
    <Sheet title={existing ? existing.name : t('Add a group')} onClose={() => { if (!busy) onClose() }} dismissable={!busy} dirty="auto" actions={<>
      <button type="button" className="btn btn-secondary" disabled={busy} onClick={onClose}>{t('Cancel')}</button>
      <button type="submit" form={id} className="btn btn-primary" disabled={busy || !name.trim()}>{busy ? t('Saving…') : t('Save')}</button>
    </>}>
      <form id={id} onSubmit={e => { e.preventDefault(); void save() }}>
        <div className="field"><label htmlFor={`${id}-name`}>{t('Name')}</label><input id={`${id}-name`} type="text" maxLength={80} autoFocus value={name} onChange={e => setName(e.target.value)} /></div>
        {!existing && <div className="field"><label htmlFor={`${id}-kind`}>{t('What goes in it?')}</label>
          <Choose hideLabel label={t('What goes in it?')} id={`${id}-kind`} value={kind} onChange={setKind} options={[{ value: 'spending', label: t('Money going out') }, { value: 'income', label: t('Money coming in') }]} /></div>}
      </form>
      {existing && (lastIncome ? <p className="field-hint">{t('Budget always keeps one group for money coming in.')}</p>
        : <div className="sheet-danger-zone"><button type="button" className="link-btn link-danger" disabled={busy} onClick={() => void remove()}>{t('Delete this group')}</button></div>)}
    </Sheet>
  )
}

function CategorySheet({ category, data, onClose, onSaved }: { category: BudgetCategory | { groupId: string }; data: GroupsAnswer; onClose: () => void; onSaved: () => void }) {
  const { toast } = useApp()
  const dialog = useDialog()
  const id = useId()
  const existing = 'id' in category ? category : null
  const [name, setName] = useState(existing?.name ?? '')
  const [emoji, setEmoji] = useState(existing?.emoji ?? '')
  const [groupId, setGroupId] = useState(category.groupId)
  const [busy, setBusy] = useState(false)
  const save = async () => {
    setBusy(true)
    try {
      if (existing) await budgetApi.patchCategory(existing.id, { name: name.trim(), emoji: emoji || null, groupId, version: existing.version })
      else await budgetApi.createCategory({ groupId, name: name.trim(), emoji: emoji || null })
      onSaved(); onClose()
    } catch (e) { toast(say(e), true); if (e instanceof BudgetConflictError) onSaved() } finally { setBusy(false) }
  }
  const remove = async () => {
    if (!existing || !(await dialog.confirm({ title: t('Delete “{name}”?', { name: existing.name }), body: t('If it has transactions or a plan, it is archived instead and stays in the months where it was used.'), confirmLabel: t('Delete'), danger: true }))) return
    setBusy(true)
    try {
      const r = await budgetApi.deleteCategory(existing.id)
      if (r.result === 'archived') toast(t('Archived: {name}. Its history stays.', { name: existing.name }))
      onSaved(); onClose()
    } catch (e) { toast(say(e), true) } finally { setBusy(false) }
  }
  return (
    <Sheet title={existing ? existing.name : t('Add a category')} onClose={() => { if (!busy) onClose() }} dismissable={!busy} dirty="auto" actions={<>
      <button type="button" className="btn btn-secondary" disabled={busy} onClick={onClose}>{t('Cancel')}</button>
      <button type="submit" form={id} className="btn btn-primary" disabled={busy || !name.trim()}>{busy ? t('Saving…') : t('Save')}</button>
    </>}>
      <form id={id} onSubmit={e => { e.preventDefault(); void save() }}>
        <div className="field"><label htmlFor={`${id}-name`}>{t('Name')}</label><input id={`${id}-name`} type="text" maxLength={80} autoFocus value={name} onChange={e => setName(e.target.value)} /></div>
        <div className="field"><label>{t('Emoji')}</label><AnyEmojiField value={emoji} onChange={setEmoji} /></div>
        <div className="field"><label htmlFor={`${id}-group`}>{t('Group')}</label>
          <Choose hideLabel label={t('Group')} id={`${id}-group`} sheet value={groupId} onChange={setGroupId} options={data.groups.filter(g => !g.archived).map(g => ({ value: g.id, label: g.name }))} /></div>
      </form>
      {existing && <div className="sheet-danger-zone"><button type="button" className="link-btn link-danger" disabled={busy} onClick={() => void remove()}>{t('Delete this category')}</button></div>}
    </Sheet>
  )
}
