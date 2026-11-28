import type { Deadlines, Network } from './schemas.ts';
import { codesFor, reasonCode, type RuleTable } from './rules.ts';

// Deadline register arithmetic (spec 6.7, FR-04). Pure and deterministic.
// Must not depend on a model call (spec 13).

export interface CalendarConfig {
  utcOffsetMinutes: number; // bank local time offset, default IST +330
  cutoffLocalTime: string; // daily bulk-file upload cut-off, "HH:MM"
  bufferBusinessDays: number; // default 1 (spec 6.7)
  holidays: string[]; // YYYY-MM-DD local dates
}

const DAY = 86_400_000;

function local(iso: string, cfg: CalendarConfig): Date {
  return new Date(Date.parse(iso) + cfg.utcOffsetMinutes * 60_000);
}
function fromLocal(y: number, m: number, d: number, hh: number, mm: number, ss: number, cfg: CalendarConfig): string {
  return new Date(Date.UTC(y, m, d, hh, mm, ss) - cfg.utcOffsetMinutes * 60_000).toISOString();
}
function ymd(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function isBusinessDay(localDate: Date, cfg: CalendarConfig): boolean {
  const dow = localDate.getUTCDay();
  return dow !== 0 && dow !== 6 && !cfg.holidays.includes(ymd(localDate));
}

/** Local business date (YYYY-MM-DD) of an instant. */
export function localDateOf(iso: string, cfg: CalendarConfig): string {
  return ymd(local(iso, cfg));
}

export function addBusinessDays(iso: string, n: number, cfg: CalendarConfig): string {
  let d = local(iso, cfg);
  let step = n >= 0 ? 1 : -1;
  let left = Math.abs(n);
  while (left > 0) {
    d = new Date(d.getTime() + step * DAY);
    if (isBusinessDay(d, cfg)) left--;
  }
  return new Date(d.getTime() - cfg.utcOffsetMinutes * 60_000).toISOString();
}

/** End of the local day (23:59:59) that is `days` calendar days after a local date. */
export function endOfLocalDayAfter(dateYmd: string, days: number, cfg: CalendarConfig): string {
  const [y, m, d] = dateYmd.split('-').map(Number) as [number, number, number];
  const base = new Date(Date.UTC(y, m - 1, d) + days * DAY);
  return fromLocal(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate(), 23, 59, 59, cfg);
}

/** The cut-off instant on a local date. */
export function cutoffOn(localYmd: string, cfg: CalendarConfig): string {
  const [y, m, d] = localYmd.split('-').map(Number) as [number, number, number];
  const [hh, mm] = cfg.cutoffLocalTime.split(':').map(Number) as [number, number];
  return fromLocal(y, m - 1, d, hh, mm, 0, cfg);
}

/** Latest business-day upload cut-off that is at or before `notAfter`. */
export function latestCutoffAtOrBefore(notAfter: string, cfg: CalendarConfig): string {
  let d = local(notAfter, cfg);
  for (let i = 0; i < 400; i++) {
    const day = ymd(d);
    if (isBusinessDay(d, cfg)) {
      const c = cutoffOn(day, cfg);
      if (c <= notAfter) return c;
    }
    d = new Date(d.getTime() - DAY);
  }
  throw new Error('No cut-off found');
}

/** Next business-day cut-off strictly after `now` (the batch a newly queued case can join). */
export function nextCutoffAfter(now: string, cfg: CalendarConfig): string {
  let d = local(now, cfg);
  for (let i = 0; i < 400; i++) {
    if (isBusinessDay(d, cfg)) {
      const c = cutoffOn(ymd(d), cfg);
      if (c > now) return c;
    }
    d = new Date(d.getTime() + DAY);
  }
  throw new Error('No cut-off found');
}

export interface DeadlineInput {
  transactionDate: string;
  receivedAt: string;
  network: Network;
  reasonCode: string | null; // null before H3: provisional, shortest window (ADR-008)
  stage: 'chargeback' | 'pre_arbitration';
  stageStartedAt?: string; // representment received date for pre-arbitration
}

export function computeDeadlines(input: DeadlineInput, table: RuleTable, cfg: CalendarConfig): Deadlines {
  const codes = input.reasonCode ? [reasonCode(table, input.network, input.reasonCode)] : codesFor(table, input.network);
  if (codes.some((c) => !c) || codes.length === 0) throw new Error(`Unknown reason code ${input.reasonCode} in ${table.version}`);
  const windowDays = Math.min(
    ...codes.map((c) => (input.stage === 'chargeback' ? c!.filingWindowDays : c!.preArbWindowDays)),
  );
  const startYmd = input.stage === 'chargeback' ? input.transactionDate : localDateOf(input.stageStartedAt ?? input.receivedAt, cfg);
  const networkDeadline = endOfLocalDayAfter(startYmd, windowDays, cfg);
  const bufferEnd = addBusinessDays(networkDeadline, -cfg.bufferBusinessDays, cfg);
  const latestSafeFiling = latestCutoffAtOrBefore(bufferEnd, cfg);
  // Escalate when the safe filing time is missed, and never later than the start of the
  // day before the deadline (spec 6.7: "the day before the deadline, not on the day").
  const startOfDayBefore = endOfLocalDayAfter(localDateOf(networkDeadline, cfg), -2, cfg); // 23:59:59 two days before = start of day before
  const escalateAt = latestSafeFiling < startOfDayBefore ? latestSafeFiling : startOfDayBefore;
  const rbiTempCreditDue = addBusinessDays(input.receivedAt, table.regulatory.rbiTempCreditBusinessDays, cfg);
  const rbiResolutionDue = endOfLocalDayAfter(localDateOf(input.receivedAt, cfg), table.regulatory.rbiResolutionCalendarDays, cfg);
  const explanationDue = endOfLocalDayAfter(localDateOf(input.receivedAt, cfg), table.regulatory.explanationDays, cfg);
  return { networkDeadline, latestSafeFiling, escalateAt, rbiTempCreditDue, rbiResolutionDue, explanationDue };
}

export type RiskLevel = 'overdue' | 'at_risk' | 'on_track';

/** FR-04: a case is at risk when its latest safe filing time is within the window. */
export function deadlineRisk(d: Deadlines, now: string, windowHours: number): { level: RiskLevel; hoursRemaining: number } {
  const hoursRemaining = Math.floor((Date.parse(d.latestSafeFiling) - Date.parse(now)) / 3_600_000);
  if (Date.parse(now) > Date.parse(d.latestSafeFiling)) return { level: 'overdue', hoursRemaining };
  if (hoursRemaining <= windowHours) return { level: 'at_risk', hoursRemaining };
  return { level: 'on_track', hoursRemaining };
}
