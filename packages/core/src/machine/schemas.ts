import { z } from 'zod';
import { containsPan } from './pan.ts';

// Shared schemas: one source of truth for runtime validation and types (spec 6.2).

export const Channel = z.enum(['app', 'phone', 'email', 'branch']);
export type Channel = z.infer<typeof Channel>;

export const MissingField = z.enum([
  'transaction reference',
  'transaction date',
  'amount',
  'customer reference',
  'card token from the app',
  'receipt',
  'cancellation confirmation',
]);
export type MissingField = z.infer<typeof MissingField>;

export const Network = z.enum(['NETWORK_A', 'NETWORK_B']);
export type Network = z.infer<typeof Network>;

export const Role = z.enum(['contact_agent', 'analyst', 'approver', 'lead', 'admin', 'conduct', 'auditor', 'customer']);
export type Role = z.infer<typeof Role>;

export const Actor = z.object({
  userId: z.string().min(1),
  kind: z.enum(['human', 'system']),
  roles: z.array(Role),
  queues: z.array(z.string()),
  displayName: z.string().optional(),
});
export type Actor = z.infer<typeof Actor>;

export const SYSTEM_ACTOR: Actor = { userId: 'system:workflow', kind: 'system', roles: [], queues: [] };

// Tokenised identifiers only (brief: card numbers tokenised; PCI DSS).
export const CardToken = z.string().regex(/^tok_[A-Za-z0-9]{16,40}$/, 'cardToken must be a platform token (tok_...)');
const noPan = (s: string) => !containsPan(s);
const SafeText = (min: number, max: number) =>
  z.string().trim().min(min).max(max).refine(noPan, 'Remove the card number. Card numbers must not be entered.');

export const DisputeCategory = z.enum([
  'not_recognised',
  'not_received',
  'duplicate',
  'amount_incorrect',
  'cancelled_recurring',
  'not_as_described',
  'credit_not_processed',
  'atm_cash_not_dispensed',
  'fraud_suspected',
  'other',
]);
export type DisputeCategory = z.infer<typeof DisputeCategory>;

// FR-01 minimum data set. Interpretation recorded in ADR-006.
export const IntakeInput = z.object({
  channel: Channel,
  customerRef: z.string().regex(/^cust_[A-Za-z0-9]{6,40}$/),
  cardToken: CardToken,
  transactionId: z.string().regex(/^txn_[A-Za-z0-9]{6,40}$/),
  transactionDate: z.iso.date(),
  amountMinor: z.number().int().positive(),
  currency: z.string().length(3),
  customerStatement: SafeText(10, 4000),
  contactPreference: z.enum(['app', 'email', 'post', 'phone']),
  receivedAt: z.iso.datetime(),
});
export type IntakeInput = z.infer<typeof IntakeInput>;

export const MerchantDescriptor = z.object({
  transactionId: z.string(),
  tradingName: z.string(),
  descriptorOnStatement: z.string(),
  location: z.string(),
  transactionDate: z.string(),
  amountMinor: z.number().int(),
  currency: z.string(),
  mcc: z.string(),
  network: Network,
});
export type MerchantDescriptor = z.infer<typeof MerchantDescriptor>;

const Basis = z.string().min(1).max(240); // one-line basis (spec 7)

export const CategoryProposal = z.object({
  category: DisputeCategory,
  confidence: z.number().min(0).max(1),
  reasonCode: z.string().min(1),
  basis: Basis,
});
export type CategoryProposal = z.infer<typeof CategoryProposal>;

export const EvidenceItem = z.object({
  id: z.string(),
  label: z.string(),
  required: z.boolean(),
  satisfiedBy: z.string().nullable(),
});
export type EvidenceItem = z.infer<typeof EvidenceItem>;

export const EvidenceProposal = z.object({
  reasonCode: z.string(),
  items: z.array(EvidenceItem),
  basis: Basis,
});
export type EvidenceProposal = z.infer<typeof EvidenceProposal>;

export const CriticFinding = z.object({
  ruleId: z.string(),
  severity: z.enum(['flag', 'block']),
  message: z.string(),
});
export const CriticResult = z.object({
  verdict: z.enum(['pass', 'pass_with_flags', 'block']),
  findings: z.array(CriticFinding),
  modelId: z.string().nullable(),
  modelRole: z.enum(['primary', 'secondary']).nullable(),
});
export type CriticResult = z.infer<typeof CriticResult>;

export const ModelMark = z.object({
  modelId: z.string(),
  modelRole: z.enum(['primary', 'secondary', 'stub']),
  promptVersion: z.string(),
  tokensIn: z.number().int(),
  tokensOut: z.number().int(),
});
export type ModelMark = z.infer<typeof ModelMark>;

export const Suggestion = <T extends z.ZodTypeAny>(p: T) =>
  z.object({
    proposal: p,
    ruleVersion: z.string(),
    critic: CriticResult,
    model: ModelMark.nullable(),
    // shown confidence after Critic (Critic may only lower it, spec 6.5)
    shownConfidence: z.number().min(0).max(1),
  });

export const CategorySuggestion = Suggestion(CategoryProposal);
export type CategorySuggestion = z.infer<typeof CategorySuggestion>;
export const EvidenceSuggestion = Suggestion(EvidenceProposal);
export type EvidenceSuggestion = z.infer<typeof EvidenceSuggestion>;

export const LetterDraft = z.object({
  letterId: z.string(),
  purpose: z.enum(['acknowledgement', 'missing_information', 'temporary_credit', 'final_outcome', 'withdrawal']),
  templateId: z.string(),
  templateVersion: z.number().int(),
  content: z.string(),
  contentHash: z.string(),
  quotesAmount: z.boolean(),
  amountMinor: z.number().int().nullable(),
  critic: CriticResult,
});
export type LetterDraft = z.infer<typeof LetterDraft>;

export const GateId = z.enum(['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
export type GateId = z.infer<typeof GateId>;

export const DisputeStatus = z.enum([
  'categorising',
  'awaiting_h1',
  'awaiting_h2',
  'gathering_evidence',
  'awaiting_h3',
  'awaiting_customer_info',
  'queued_for_filing',
  'filed',
  'awaiting_h6_maker',
  'awaiting_h6_checker',
  'awaiting_final_letter',
  'closed',
  'withdrawn',
  'handed_off_fraud',
]);
export type DisputeStatus = z.infer<typeof DisputeStatus>;

export const Deadlines = z.object({
  networkDeadline: z.string(),
  latestSafeFiling: z.string(),
  escalateAt: z.string(),
  rbiTempCreditDue: z.string(),
  rbiResolutionDue: z.string(),
  // The explanation or ombudsman-readiness date (rule table: regulatory.explanationDays). Optional for older records.
  explanationDue: z.string().nullish(),
});
export type Deadlines = z.infer<typeof Deadlines>;

export const PendingLetter = LetterDraft.extend({
  status: z.enum(['awaiting_h5', 'approved', 'sent', 'rejected']),
  approvedAt: z.string().nullish(),
  requestedBy: z.string(),
  approvals: z.array(z.string()),
});
export type PendingLetter = z.infer<typeof PendingLetter>;

export const DisputeCase = z.object({
  id: z.string(),
  version: z.number().int(),
  status: DisputeStatus,
  queue: z.string(),
  network: Network,
  intake: IntakeInput,
  merchant: MerchantDescriptor.nullable(),
  ruleVersion: z.string(),
  deadlines: Deadlines,
  pendingGate: GateId.nullable(),
  gateOpenedAt: z.string().nullable(),
  categorySuggestion: CategorySuggestion.nullable(),
  category: z
    .object({ value: DisputeCategory, reasonCode: z.string(), confirmedBy: z.string(), overridden: z.boolean() })
    .nullable(),
  tempCredit: z
    .object({
      decision: z.enum(['grant', 'decline', 'not_applicable']),
      amountMinor: z.number().int().min(0),
      reason: z.string(),
      decidedBy: z.string(),
      decidedAt: z.string(),
    })
    .nullable(),
  evidenceSuggestion: EvidenceSuggestion.nullable(),
  evidence: z
    .object({
      reasonCode: z.string(),
      items: z.array(EvidenceItem),
      confirmedBy: z.string(),
      overridden: z.boolean(),
    })
    .nullable(),
  filing: z
    .object({
      stage: z.enum(['chargeback', 'pre_arbitration']),
      batchId: z.string().nullable(),
      filedAt: z.string().nullable(),
      outcome: z.enum(['won', 'representment', 'lost']).nullable(),
    })
    .nullable(),
  posting: z
    .object({
      direction: z.enum(['credit', 'debit', 'none']),
      amountMinor: z.number().int().min(0),
      reason: z.string(),
      preparedBy: z.string(),
      approvedBy: z.string().nullable(),
      approvedAt: z.string().nullish(),
    })
    .nullable(),
  letters: z.array(PendingLetter),
  // Set while the case waits for the customer. resumeStatus is where the case returns when the information arrives.
  resumeStatus: DisputeStatus.nullish(),
  customerInfoRequest: z.object({ missingFields: z.array(z.string()), requestedAt: z.string(), requestedBy: z.string() }).nullish(),
  manualReason: z.string().nullable(),
  escalated: z.boolean(),
  touchedBy: z.array(z.string()),
  attachments: z.array(z.object({ id: z.string(), name: z.string(), kind: z.string() })),
  notes: z.array(z.object({ by: z.string(), at: z.string(), text: z.string() })),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type DisputeCase = z.infer<typeof DisputeCase>;

export const BatchItem = z.object({
  caseId: z.string(),
  reasonCode: z.string(),
  ruleVersion: z.string(),
  amountMinor: z.number().int(),
  currency: z.string(),
  stage: z.enum(['chargeback', 'pre_arbitration']),
  latestSafeFiling: z.string(),
  preparedBy: z.string(), // analyst who confirmed H3
  criticVerdict: z.enum(['pass', 'pass_with_flags', 'block']),
  decision: z.enum(['pending', 'approved', 'rejected']),
  decidedBy: z.string().nullable(),
  decidedAt: z.string().nullish(),
});
export type BatchItem = z.infer<typeof BatchItem>;

export const FilingBatch = z.object({
  id: z.string(),
  network: Network,
  businessDate: z.string(),
  cutoffAt: z.string(),
  revision: z.number().int(),
  previousItemIds: z.array(z.string()),
  status: z.enum(['proposed', 'submitted']),
  preparedBy: z.string(),
  items: z.array(BatchItem),
  submittedAt: z.string().nullable(),
  fileKey: z.string().nullable(),
});
export type FilingBatch = z.infer<typeof FilingBatch>;
