// Budget's part of "Your data" (tasks 11.1 and 11.3): the export warning and "Delete all budget data".
// Calls go through the Budget transport (budget-api.ts), never get(), so nothing lands in the offline cache (R17.4).
import { budgetRequest } from './budget-api.ts'
import { t } from './i18n.ts'

export type DeleteAllAnswer = { deleted: true; couldNotRemove: string[]; message: string }

/** Whether an export file (its text) has a Budget section: bank transactions, accounts and rules in plain words (R15.4).
 * The server only adds the section for a grown-up's own device, and only when Budget has something in it. */
export function exportHasBudgetData(fileText: string): boolean {
  try {
    const data: unknown = JSON.parse(fileText)
    return !!data && typeof data === 'object' && !Array.isArray(data) && !!(data as { budget?: unknown }).budget
  } catch { return false }
}

/** `DELETE /api/budget`. It works while Budget is off, and needs the same access as the rest of Budget. */
export const deleteAllBudgetData = () => budgetRequest<DeleteAllAnswer>('', { method: 'DELETE' })

/** What to tell the person once it's done; a bank Plaid couldn't remove is named (R16.3). */
export function deletedText(a: DeleteAllAnswer): string {
  if (!a.couldNotRemove.length) return t('All budget data is deleted.')
  return t('All budget data is deleted. {banks} may still list Kinwall as connected. Remove Kinwall in your bank’s settings.', { banks: a.couldNotRemove.join(', ') })
}
