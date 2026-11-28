// Customer-facing rules. Deterministic only: fixed reasons, fixed evidence checklists, approved status labels.
// No generative model is involved. Customers are never told an outcome, a refund or a timeline that the bank has not approved.

export const CUSTOMER_REASONS = [
  { key: 'not_recognised', label: "I don't recognise this payment", evidence: [] as string[] },
  { key: 'not_received', label: 'I did not receive the goods or service', evidence: ['I expected delivery by a known date', 'I contacted the merchant about it'] },
  { key: 'duplicate', label: 'I was charged more than once', evidence: ['My statement shows the charge twice'] },
  { key: 'amount_incorrect', label: 'The amount charged is wrong', evidence: ['I have a receipt or invoice showing the agreed amount'] },
  { key: 'cancelled_recurring', label: 'I cancelled but was still charged', evidence: ['I have the cancellation confirmation'] },
  { key: 'not_as_described', label: 'The item was not as described', evidence: ['I have photos or documents showing the difference'] },
  { key: 'credit_not_processed', label: 'I was promised a refund that has not arrived', evidence: ['I have proof that I returned the item or asked for a refund'] },
  { key: 'atm_cash_not_dispensed', label: 'ATM did not dispense the cash', evidence: ['I have the ATM receipt or journal'] },
  { key: 'other', label: 'Something else', evidence: ['I have documents that support my claim'] },
] as const;

export type CustomerReasonKey = (typeof CUSTOMER_REASONS)[number]['key'];

export const customerReason = (key: string) => CUSTOMER_REASONS.find((r) => r.key === key);

/** Approved customer-facing status labels, keyed by the platform's internal status. */
export const CUSTOMER_STATUS: Record<string, { label: string; next: string }> = {
  categorising: { label: 'Received', next: 'We have received your dispute and are checking it.' },
  awaiting_h1: { label: 'Under review', next: 'A member of our team is reviewing your dispute.' },
  awaiting_h2: { label: 'Under review', next: 'A member of our team is reviewing your dispute.' },
  gathering_evidence: { label: 'Gathering information', next: 'We are collecting the information needed for your dispute.' },
  awaiting_h3: { label: 'Under review', next: 'A member of our team is reviewing your dispute.' },
  awaiting_customer_info: { label: 'Awaiting Customer Info', next: 'We need more information from you. Please see the items listed below.' },
  queued_for_filing: { label: 'Being prepared', next: 'Your dispute is being prepared to send to the card network.' },
  filed: { label: 'Sent to the card network', next: 'Your dispute has been sent to the card network.' },
  awaiting_h6_maker: { label: 'Being resolved', next: 'Your dispute is being resolved.' },
  awaiting_h6_checker: { label: 'Being resolved', next: 'Your dispute is being resolved.' },
  awaiting_final_letter: { label: 'Decision being sent', next: 'A decision on your dispute is being sent to you in writing.' },
  closed: { label: 'Closed', next: 'Your dispute is closed. A letter with the outcome has been sent to you.' },
  withdrawn: { label: 'Withdrawn', next: 'You withdrew this dispute.' },
  handed_off_fraud: { label: 'Transferred to Fraud Risk', next: 'Our fraud team is reviewing this. They will contact you through their own process.' },
};

export const customerStatus = (status: string) => CUSTOMER_STATUS[status] ?? { label: 'In progress', next: 'Your dispute is in progress.' };

/** Staff-facing labels for the same statuses. Internal names stay unchanged in the data and the API. */
export const STAFF_STATUS_LABEL: Record<string, string> = {
  awaiting_customer_info: 'Awaiting Customer Info',
  handed_off_fraud: 'Transferred to Fraud Risk',
};
