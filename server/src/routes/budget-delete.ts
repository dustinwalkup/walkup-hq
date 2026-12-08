// DELETE /api/budget: "Delete all budget data" (task 11.3, R16). Behind the Budget guard like every Budget route, except that
// the guard lets this one through while Budget is off (budget/guard.ts). The logic is in budget/delete-all.ts.
import { createRoute, z } from '@hono/zod-openapi';
import { createRouter } from '../router.ts';
import { ErrorSchema } from '../schemas.ts';
import { deleteAllBudgetData } from '../budget/delete-all.ts';
import { BudgetLockedSchema } from '../budget/types.ts';

export const budgetDeleteRoutes = createRouter();

const DeleteAllResponseSchema = z.object({
  deleted: z.literal(true),
  /** Banks Plaid could not be told to remove: they may still list Kinwall as connected. */
  couldNotRemove: z.array(z.string()),
  /** Plain English for the screen. */
  message: z.string(),
}).openapi('BudgetDeleteAllResponse');

budgetDeleteRoutes.openapi(
  createRoute({
    method: 'delete', path: '/api/budget', tags: ['Budget'], security: [{ Bearer: [] }],
    summary: 'Delete all budget data',
    description: "Removes every bank connection at Plaid (best effort), wipes every stored bank credential, and deletes all accounts, transactions, parts, categories, plans and rules, and the start month and PIN. Only the count of bank connections used stays: Plaid's Trial counts removed banks too. Works while Budget is turned off. The answer names any bank that could not be removed at Plaid.",
    responses: {
      200: { description: 'Deleted', content: { 'application/json': { schema: DeleteAllResponseSchema } } },
      401: { description: 'A Budget session is needed on this device (`locked: true`)', content: { 'application/json': { schema: BudgetLockedSchema } } },
      403: { description: "Budget isn't open to this device", content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => c.json(await deleteAllBudgetData(c.env), 200),
);
