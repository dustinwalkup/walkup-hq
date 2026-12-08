// The Budget router (design, "API"): the guard, GET /access, and the three child routers that the
// other lanes fill in (budget-session, budget-plan, budget-transactions). Every route under
// /api/budget goes through budgetGuard (budget/guard.ts); a child router never checks access itself.
import { createRoute, z } from '@hono/zod-openapi';
import { createRouter } from '../router.ts';
import { ErrorSchema } from '../schemas.ts';
import { accessFor, budgetGuard } from '../budget/guard.ts';
import { BudgetAccessResponseSchema, BudgetLockedSchema, BudgetSettingsSchema, RevSchema } from '../budget/types.ts';
import { readRev } from '../budget/db.ts';
import { budgetSessionRoutes } from './budget-session.ts';
import { budgetPlanRoutes } from './budget-plan.ts';
import { budgetTransactionsRoutes } from './budget-transactions.ts';

export const budgetRoutes = createRouter();

budgetRoutes.use('/api/budget', budgetGuard);
budgetRoutes.use('/api/budget/*', budgetGuard);

/** Standard answers every guarded Budget route can give, for its OpenAPI `responses`. */
export const budgetGuardResponses = {
  401: { description: 'A Budget session is needed on this device (`locked: true`)', content: { 'application/json': { schema: BudgetLockedSchema } } },
  403: { description: "Budget isn't open to this device", content: { 'application/json': { schema: ErrorSchema } } },
  404: { description: 'Budget is turned off in Settings', content: { 'application/json': { schema: ErrorSchema } } },
};

budgetRoutes.openapi(
  createRoute({
    method: 'get',
    path: '/api/budget/access',
    tags: ['Budget'],
    summary: 'How this key may open Budget: directly, with a Budget session, or not at all',
    description:
      "Answers for every signed-in key, so a screen knows which sign-in to show. `direct`: a grown-up's own device or the setup key. `session-required`: a shared device (the wall, or a sign-in with no owner); open a Budget session with the PIN or a grown-up's passkey. `denied`: a kid's device, an automation key, a connected app or an assistant; it can never open a session. `pinSet` and `passkeys` say which ways of opening a session exist.",
    security: [{ Bearer: [] }],
    responses: {
      200: { description: 'ok', content: { 'application/json': { schema: BudgetAccessResponseSchema } } },
      404: budgetGuardResponses[404],
    },
  }),
  async (c) => {
    const [{ access }, pin, passkey] = await Promise.all([
      accessFor(c),
      c.env.DB.prepare("SELECT 1 AS x FROM settings WHERE key = 'budgetPinHash'").first(),
      c.env.DB.prepare('SELECT 1 AS x FROM passkeys LIMIT 1').first(),
    ]);
    return c.json({ access, pinSet: !!pin, passkeys: !!passkey, enabled: true }, 200);
  },
);

budgetRoutes.openapi(
  createRoute({
    method: 'get',
    path: '/api/budget/rev',
    tags: ['Budget'],
    summary: 'The Budget change counter, for live refresh',
    description: 'Goes up with every Budget change. An open Budget screen polls it and reloads when it moves. Budget changes never raise the main change counter or send webhooks.',
    security: [{ Bearer: [] }],
    responses: {
      200: { description: 'ok', content: { 'application/json': { schema: RevSchema } } },
      ...budgetGuardResponses,
    },
  }),
  async (c) => c.json({ rev: await readRev(c.env.DB) }, 200),
);

budgetRoutes.openapi(
  createRoute({
    method: 'get',
    path: '/api/budget/settings',
    tags: ['Budget'],
    summary: 'Budget settings: start month, bank connections used, and whether Plaid is set up',
    security: [{ Bearer: [] }],
    responses: {
      200: { description: 'ok', content: { 'application/json': { schema: BudgetSettingsSchema } } },
      ...budgetGuardResponses,
    },
  }),
  async (c) => {
    const rows = (await c.env.DB.prepare("SELECT key, value FROM settings WHERE key IN ('budgetStartMonth', 'budgetConnectionsCreated')").all<{ key: string; value: string }>()).results;
    const val = (k: string) => rows.find((r) => r.key === k)?.value;
    // PLAID_* and BUDGET_CONNECTION_LIMIT join env.ts in the Plaid task; read here without touching that shared file.
    const env = c.env as unknown as Record<string, unknown>;
    const limit = Number(env.BUDGET_CONNECTION_LIMIT);
    return c.json({
      startMonth: val('budgetStartMonth') ?? null,
      connectionsUsed: Number(val('budgetConnectionsCreated')) || 0,
      connectionLimit: Number.isInteger(limit) && limit > 0 ? limit : 10,
      plaidConfigured: !!(env.PLAID_CLIENT_ID && env.PLAID_SECRET),
    }, 200);
  },
);

budgetRoutes.route('/', budgetSessionRoutes);
budgetRoutes.route('/', budgetPlanRoutes);
budgetRoutes.route('/', budgetTransactionsRoutes);
