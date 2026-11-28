import { z } from 'zod';
import { assertNoPan } from './machine/pan.ts';
import { sha256 } from './security.ts';

// Approved customer letter templates (spec 9.3, FR-07). Only Conduct-approved versions render.

export const Template = z.object({
  id: z.string(),
  version: z.number().int().positive(),
  purpose: z.enum(['acknowledgement', 'missing_information', 'temporary_credit', 'final_outcome', 'withdrawal']),
  status: z.enum(['draft', 'approved', 'retired']),
  approvedBy: z.array(z.string()),
  quotesAmount: z.boolean(),
  variables: z.array(z.string()),
  body: z.string(),
});
export type Template = z.infer<typeof Template>;

export function formatInr(minor: number): string {
  const s = (minor / 100).toFixed(2);
  const [i, f] = s.split('.') as [string, string];
  const last3 = i.slice(-3);
  const rest = i.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',');
  return `INR ${rest ? rest + ',' : ''}${last3}.${f}`;
}

export function renderTemplate(t: Template, vars: Record<string, string>): { content: string; contentHash: string } {
  if (t.status !== 'approved') throw new Error(`Template ${t.id}@${t.version} is not approved`);
  for (const v of t.variables) if (!(v in vars)) throw new Error(`Missing template variable ${v}`);
  for (const k of Object.keys(vars)) if (!t.variables.includes(k)) throw new Error(`Unexpected template variable ${k}`);
  assertNoPan(vars, 'template variables');
  const content = t.body.replace(/\{\{(\w+)\}\}/g, (_, k: string) => {
    const val = vars[k];
    if (val === undefined) throw new Error(`Missing template variable ${k}`);
    return val;
  });
  return { content, contentHash: sha256(content) };
}
