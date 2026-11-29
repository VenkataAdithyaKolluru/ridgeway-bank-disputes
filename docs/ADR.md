# Architecture decision record

Status: accepted for design review, 2026-11-26. Sources: `ridgeway_capstone.md` (brief, authoritative), `ridgeway_card_disputes_spec.md` v1.0 (governs over the JTBD), `ridgeway_card_disputes_jtbd.md` (governs where the specification is silent).

This record lists every interpretation made while building Version 1, with the section that prompted it. Decisions that would change the security or autonomy model were not needed. Every one below keeps or tightens supervised action.

## Conflicts and gaps found before the build

C1. Local infrastructure (spec 6.2). The build machine has no Temporal server, Redis or Docker, and the PostgreSQL password was not available. Production adapters exist for all three. Tests run real PostgreSQL SQL in PGlite, use an in-memory key-value store, and drive the same gate machine through an in-process engine. The Temporal workflows are tested against the official Temporal time-skipping test server. Configuration refuses these substitutes when `NODE_ENV=production` or `DATA_CLASS=real` (ADR-003).

C2. Scope versus requirements (spec 3.1, 3.2, FR-01, FR-10). Structured email and phone intake, and the prompt-refinement workspace, are listed as Version 2, but FR-01 and FR-10 are required. Both are implemented. FR-01 is the shared minimum data set for all four channels. FR-10 sits behind `FEATURE_PROMPT_REFINEMENT=false`.

C3. Facts the documents do not supply (brief 2, spec 6.7, 9.2). The documents give no real network reason codes, network windows, RBI timeline values, bulk-file layout, minimum data set or confidence threshold. Each is a versioned configuration value or fixture, marked synthetic or placeholder, and needs owner confirmation (ADR-006 to ADR-009).

C4. Model tiers (spec 11.3 versus 11.4). Routine classification needs a lower-cost primary tier, but the example configuration has one primary model. `LLM_PRIMARY_MODEL_ROUTINE` is added and defaults to the primary model.

C5. Handoffs versus people (brief versus spec 2). The brief says each dispute is "touched by 3.4 people", while the derived documents say "handoffs". The brief governs, so the metric counts distinct people per closed dispute (`touchesPerDispute`).

C6. Timelines (spec 15 versus JTBD 8). The JTBD assumes a four-week prototype and the specification a six-week one. The specification governs. There is no code impact.

C7. Request guard versus inbound email (spec 8.3 versus FR-09). The API rejects any staff-entered body that contains a card number. Inbound customer email can legitimately contain one, so the email route is the single exception. Its handler redacts before anything is stored or sent to a model, and it rejects attachments that contain a card number (ADR-015).

## Decisions

ADR-001. One gate state machine (spec 6.6, 8.2). `packages/core/src/machine/dispute-machine.ts` and `batch-machine.ts` are pure, deterministic reducers that hold every gate rule: roles, queue scope, segregation of duties, ordering, and human-only versus system-only commands. Temporal activities and the in-process engine both call them, so neither path can skip a gate. The API accepts only the `HumanCommand` schema, and the machine also rejects system commands from people.

ADR-002. The database is authoritative and Temporal orchestrates (spec 6.2). Each dispute is a Temporal workflow (`disputeWorkflow`). Human decisions arrive as workflow updates. Durable timers drive deadline escalation and gate timeouts, and a per-network, per-day `batchWorkflow` auto-submits approved items 15 minutes before the cut-off. State changes happen in activities, which apply the machine with optimistic concurrency on PostgreSQL.

ADR-003. Development substitutes (spec 6.2). If `DATABASE_URL`, `REDIS_URL` or `TEMPORAL_ADDRESS` is empty, the platform uses PGlite, an in-memory key-value store or the in-process engine. Without `OBJECT_STORE_KEY`, it uses an ephemeral AES key. Configuration validation refuses these substitutes in pilot/production environments and for real data.

ADR-004. MCP capability boundaries (spec 6.3, 8.4, FR-11). There are nine MCP servers, built with the official SDK. Tools are classified as read, proposal or write. Agents run the model and call read and proposal tools through a per-agent allow-list, and every denial is audited. Only `filing.submit_batch` and `templates.send` have external effects. Three independent layers protect them: no agent allow-list includes them, the hub rejects write tools from any caller except the workflow, and each server verifies a single-use HMAC approval token minted by the workflow after the human gate. `templates.send` also checks that the content hash and approvers match. Plugins register through a manifest that rejects card-number data classes and write scopes not approved by Governance.

ADR-005. The Critic (spec 6.5). The Critic is a fixed deterministic checklist (rules C1 to C8, `critic-checks.ts`), exposed as the `critic.review` tool, plus a separate model call with its own prompt. The model sees the proposal and source facts, but the producing agent's basis text is withheld from it. The more severe verdict wins. The Critic output schema cannot express approval. A block sets shown confidence to zero, and the UI then offers no default. A flag caps shown confidence at 0.5, which routes the case to H1. If the Critic model fails, the checklist result stands with a flag. A token-budget error propagates, so the case pauses.

ADR-006. Minimum data set (FR-01). The required fields are: channel, customer reference (`cust_`), card token (`tok_`, which must not look like a card number), transaction reference (`txn_`), transaction date, amount in minor units, currency, the customer's statement (10 to 4,000 characters, with no card number), contact preference and received time. Intake also checks that the transaction exists for that token and customer, and that the disputed amount does not exceed the transaction amount. Incomplete records are rejected with the missing fields listed.

ADR-007. RBI timelines (brief 2, spec 6.6 H2). Temporary credit is due within 10 business days and resolution within 90 calendar days. Both values are placeholders, flagged `confirmedByCompliance: false` in the rule table, and they need Compliance confirmation.

ADR-008. Deadlines (spec 6.7). The network deadline is the end of the local day, the transaction date plus the code's window. The latest safe filing time is the last business-day upload cut-off at or before the deadline minus `FILING_BUFFER_BUSINESS_DAYS` (default 1). Escalation happens at the latest safe filing time, and never later than the start of the day before the deadline. Before H3, deadlines are provisional and use the shortest window for the network, which is the conservative choice. At H3 the server recomputes them from the confirmed code, and client-supplied deadlines are never accepted. Pre-arbitration windows run from the representment date.

ADR-009. Bulk file (JTBD 6, spec 3.3, open decision 2). The layout is a placeholder CSV pending network liaison confirmation. It carries tokens only, so detokenisation must happen in the card platform's export step. `filing.submit_batch` writes the approved items to an encrypted staging area, idempotent per batch key, and a person uploads the file through the portal. There is no automated upload.

ADR-010. Open decisions (spec 17) are configuration flags with conservative defaults. OD1 and OD2 cannot be switched on. Configuration refuses them, because the specification puts both out of scope pending written approval. OD5 must be true before real data is used. `FRAUD_IN_SCOPE=true` is refused. The README lists the defaults.

ADR-011. H1 (spec 6.6, FR-03). H1 is skipped only when shown confidence is at or above `CONFIDENCE_THRESHOLD` (default 0.85), the Critic passes, and the category is not fraud. The reason code is still confirmed by a person at H3 before any filing. Suspected fraud always goes to H1, and a person's confirmation triggers the documented handoff to Fraud Risk. A synthetic routing code, `X-FRAUD`, keeps the categoriser's output inside the rule table.

ADR-012. H2 (spec 6.6, brief conduct). The system raises the temporary-credit decision as due, with the RBI date. It does not propose a money decision. An approver chooses grant, decline or not applicable, with a reason, and a grant cannot exceed the disputed amount.

ADR-013. H4 and the batch diff (spec 4, 6.6, 7, 8.2). An approver cannot approve an item they confirmed at H3, or a batch they prepared. "Diff against the previous batch" is read as the difference from the previous revision of the same day's batch, which is the change an approver needs to review. Rejected items return to H3, and pending items roll to the next batch.

ADR-014. H5 (spec 6.6, brief conduct). The brief allows an approved template or a person. The build requires both. Letters are rendered only from approved templates, with variables taken from the case record, and each letter is approved by a person. A letter that quotes an amount needs a second, different approver with the approver role.

ADR-015. Email is data only (FR-09, spec 8.3, 8.4). Email bodies and attachments are redacted, wrapped in delimiters and passed to a triage agent that has no write tools. Its output is a suggestion stored with the email record. There is no code path from email to a filing, a status change or a message. Attachments that contain a card number are rejected and not stored.

ADR-016. PAN-safe identifiers (spec 8.3). The evaluation harness found that case ids and SHA-256 hex digests can contain Luhn-valid digit runs, which the detector correctly blocks. Case ids now include a letter after the date, and digests use a letters-only hex alphabet. The detector itself was not weakened. A regression test checks 20,000 samples.

ADR-017. Stub provider (spec 10.2, 11). `LLM_*_PROVIDER=stub` is a deterministic test double, so that CI and the harness run offline. Configuration refuses it for real data. Accuracy measured with the stub validates only the pipeline, and the harness says so in every report.

ADR-018. Model configuration (spec 11.1, 11.4). No model name is hard-coded. The primary identifier defaults to `<verify-current-gemini-flash-model-id>` because "Gemini 3.8 Flash" could not be verified. Real data requires base URLs on `AI_GATEWAY_HOSTS`, together with `OD5_MODEL_ID_VERIFIED=true` and `OD5_SECONDARY_HOST_APPROVED=true`. Failover happens on server errors, rate limits, timeouts, network errors and an open circuit. It does not happen on client errors or on a card-number block. The audit record carries the model role for every call.

ADR-019. Prompt governance (spec 9.4, FR-10). The prompt registry stores system and instruction prompts. Analysts can propose instruction prompts for their own queue only. The proposal runs an evaluation: no card numbers, no rule-override wording, no money or filing wording, 100 percent schema validity, and categoriser accuracy within two points of the current prompt. A different lead then approves it, and it can be rolled back in one step. System prompts change only through a dual-control administrator change request, which also runs the evaluation.

ADR-020. Dual control (spec 8.2, 9.2). Kill switches, rule tables and system prompts change through change requests that need a second administrator. A rule table runs a regression suite before it takes effect: version and date ordering, at least two approvals, a required evidence item for every code, and a safe filing window for every code.

ADR-021. Card platform limit (brief 2, spec 14). Transaction and merchant data come from the warehouse snapshot. A snapshot miss goes through a token-bucket queue capped at `CARD_PLATFORM_MAX_RPS` (10). The model never calls the card platform.

ADR-022. CRM (JTBD 6). Only the agreed summary fields (case id, status, open gate, latest safe filing, RBI temporary-credit due date) are pushed through a `CrmSink` interface. The development sink records them in the audit trail. There is no CRM connector, because the field set needs the central CRM team.

ADR-023. Dependencies beyond spec 6.2, each needed to meet it: `tsx` (TypeScript runtime), `@electric-sql/pglite` (PostgreSQL for local use and tests), `jose` (OIDC JWT and JWKS verification), `ioredis` (Redis client) and `@opentelemetry/api` (traces). Fastify request validation uses Zod directly, with no plugin. Vitest is pinned at 4.1.12. Vitest 5.1.2 failed on this machine, and the cause turned out to be Windows drive-letter casing in the working directory, not the version. Vitest 5 was not retested after the cause was found.

ADR-024. Not built (out of scope for this repository, or needing bank systems): Terraform and Kubernetes manifests, mTLS service configuration, a real CRM, telephony, mobile-app or network-portal connector, malware scanning of attachments, an OpenTelemetry exporter SDK, and the customer-facing assistant (deferred by spec 3.3).
