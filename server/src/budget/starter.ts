// The starter list of groups and categories (R7.1): inspired by a common zero-based budget and fully
// editable afterwards. Names are kept as msg() constants so they are translated when setup runs
// (setup writes them in the language of the request). Groups are shown in bold by the screen.
import { msg } from '../i18n.ts';
import type { GroupKind } from './types.ts';

export type StarterGroup = { name: string; kind: GroupKind; categories: string[] };

export const STARTER: readonly StarterGroup[] = [
  { name: msg('Income'), kind: 'income', categories: [msg('Paycheck 1'), msg('Paycheck 2')] },
  { name: msg('Giving'), kind: 'spending', categories: [msg('Church'), msg('Charity')] },
  { name: msg('Saving'), kind: 'spending', categories: [msg('Emergency fund')] },
  { name: msg('Housing'), kind: 'spending', categories: [msg('Mortgage or rent'), msg('Water'), msg('Natural gas'), msg('Electricity'), msg('Internet'), msg('Trash')] },
  { name: msg('Transportation'), kind: 'spending', categories: [msg('Gas'), msg('Car maintenance')] },
  { name: msg('Food'), kind: 'spending', categories: [msg('Groceries'), msg('Restaurants')] },
  { name: msg('Personal'), kind: 'spending', categories: [msg('Clothing'), msg('Phone'), msg('Fun money'), msg('Hair and cosmetics'), msg('Subscriptions')] },
  { name: msg('Lifestyle'), kind: 'spending', categories: [msg('Pet care'), msg('Child care'), msg('Entertainment'), msg('Miscellaneous')] },
  { name: msg('Health'), kind: 'spending', categories: [msg('Gym'), msg('Medicine and vitamins'), msg('Doctor visits')] },
  { name: msg('Insurance'), kind: 'spending', categories: [msg('Health insurance'), msg('Life insurance'), msg('Auto insurance'), msg('Home or renters insurance')] },
  { name: msg('Debt'), kind: 'spending', categories: [msg('Credit card'), msg('Car payment'), msg('Student loan')] },
];

/** "Start empty" still creates the one income group every budget needs (R7.3). */
export const EMPTY_START: readonly StarterGroup[] = [{ name: msg('Income'), kind: 'income', categories: [] }];
