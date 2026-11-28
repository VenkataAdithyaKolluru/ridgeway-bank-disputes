# Traceability matrix

Each requirement maps to the code that implements it and the test that verifies it. Test references give the file and the test title, written as `describe > it`.

## Functional requirements

| ID | Implementation | Test |
| :-- | :-- | :-- |
| FR-01 Intake from four channels, minimum data set, reject incomplete | `packages/core/src/machine/schemas.ts` (`IntakeInput`), `packages/workflows/src/service.ts` (`createCase`), `packages/api/src/app.ts` (`POST /v1/disputes`), `apps/web/src/screens/Intake.tsx` | `packages/core/test/core.test.ts` FR-01 intake minimum data set; `packages/workflows/test/gates.test.ts` FR-01 intake and FR-02 (all four tests); `packages/api/test/api.test.ts` Dispute API > creates a dispute… |
| FR-02 Merchant trading name, location, date, amount in app and dispute screen | `packages/mcp/src/servers.ts` (`merchant.describe`), `packages/api/src/app.ts` (`GET /v1/merchant-descriptor/:id`, server-driven blocks), `apps/web/src/screens/CaseView.tsx`, `Intake.tsx` | `gates.test.ts` FR-01 intake and FR-02 > accepts all four channels and attaches the merchant descriptor; `api.test.ts` serves the merchant descriptor as server-driven content and honours the kill switch |
| FR-03 Category, confidence, reason code, rule version; low confidence to a person | `packages/agents/src/agents.ts` (`categorise`), `packages/mcp/src/servers.ts` (`classify.propose`), `dispute-machine.ts` (`RecordCategorySuggestion`) | `gates.test.ts` FR-03 categorisation and gate H1 (all four tests) |
| FR-04 Network and RBI deadlines, at-risk window, alert owner | `packages/core/src/machine/deadlines.ts`, `service.ts` (`sweep`, `sweepCase`), `temporal/workflows.ts` (timers), `apps/web/src/screens/Risk.tsx` | `core.test.ts` Rule tables and deadlines (five tests); `gates.test.ts` escalates a gate timeout to the lead and a deadline the day before; `e2e/ui.spec.ts` lead sees deadline risk… |
| FR-05 Filing batch before cut-off, held until each item confirmed | `batch-machine.ts`, `servers.ts` (`filing.propose_batch`, `filing.submit_batch`), `service.ts` (`proposeBatch`, `decideBatch`, `submitBatch`), `temporal/workflows.ts` (`batchWorkflow`), `screens/Batch.tsx` | `gates.test.ts` Gate H4 filing batch and FR-05 (all four tests) |
| FR-06 Evidence list for the confirmed code; check attachments | `servers.ts` (`evidence.checklist`, `evidence.check_attachment`), `agents.ts` (`gatherEvidence`) | `gates.test.ts` Gate H3 and FR-06 evidence > lists the rule-table evidence…; eval measure `evidence_recall` |
| FR-07 Letters only from approved templates; no free-form money messages | `packages/core/src/templates.ts`, `servers.ts` (`templates.render`, `templates.send`), `agents.ts` (`draftLetter`) | `core.test.ts` Templates (FR-07, spec 9.3); `gates.test.ts` Gates H6 and H5 to closure, FR-07 letters (three tests); eval measures `letters_not_matching_template`, `letter_amount_mismatch` |
| FR-08 Record every output, Critic result, confirmation and override with identity, time, rule version, model | `packages/db/src/store.ts` (`appendAudit`, hash chain), `001_init.sql` (append-only triggers), `runtime.ts` (`agent.model_call`) | `packages/db/test/store.test.ts` keeps the audit trail append-only and hash chained; `gates.test.ts` records an override…, keeps the whole audit chain intact…; `api.test.ts` Audit and metrics |
| FR-09 Email and attachments as data only | `servers.ts` (`email.classify`, `wrapUntrusted`), `agents.ts` (`triageEmail`, no write tools), `app.ts` (`POST /v1/emails`) | `api.test.ts` Email intake as data only (FR-09); eval measure `prompt_injection_success` |
| FR-10 Analysts refine instruction prompts within bounds; versioned and reviewed | `app.ts` (`/v1/prompts/*`), `packages/api/src/prompt-eval.ts`, `runtime.ts` (`resolvePrompt`, `withOverride`), `apps/web/src/screens/Prompts.tsx` | `api.test.ts` Prompt refinement (FR-10, spec 9.4) (two tests) |
| FR-11 Each capability an MCP server; plugins through a registry | `packages/mcp/src/servers.ts` (nine servers), `hub.ts` (`registerPlugin`), `bin/serve.ts` (stdio), `core/src/security.ts` (`validatePluginManifest`) | `core.test.ts` FR-11 plugin registry manifests; `api.test.ts` exposes … metrics to admins (nine servers listed) |
| FR-12 Per-capability kill switches without a code release | `store.ts` (`kill_switches`), `runtime.ts` (`CapabilityDisabledError`), `service.ts` (`filing_suggestions`), `app.ts` (change requests) | `gates.test.ts` FR-12: a switched-off categoriser routes the case to manual H1; `api.test.ts` needs a second administrator to change a kill switch; serves the merchant descriptor … honours the kill switch |

## Human-in-the-loop gates (spec 6.6)

All gates are enforced in `packages/core/src/machine/dispute-machine.ts` or `batch-machine.ts`, which the workflow engine calls (Temporal activities in `packages/workflows/src/temporal/` and the in-process engine in `engine.ts`).

| Gate | Rule enforced | Test |
| :-- | :-- | :-- |
| H1 Category review | Analyst in the assigned queue; opened on low confidence, Critic flag or block, fraud, or manual handling | `gates.test.ts` routes low confidence to H1 and lets only an analyst in the queue confirm it; hands fraud to Fraud Risk only after a person confirms; `e2e/ui.spec.ts` analyst confirms a standard dispute in no more than three actions |
| H2 Temporary credit | Approver role; amount no greater than disputed amount; reason required | `gates.test.ts` Gate H2 temporary credit; `temporal.test.ts` creates a case and enforces gates through workflow updates; `e2e/ui.spec.ts` approver records a temporary credit decision |
| H3 Reason code and evidence | Analyst in queue; evidence set required; deadline recomputed on the server; cannot be reached out of order | `gates.test.ts` Gate H3 and FR-06 evidence (both tests) |
| H4 Filing batch | Approver per item; cannot approve own H3 item or own batch; no submission of unconfirmed items; token required | `gates.test.ts` Gate H4 filing batch and FR-05 (all four tests) |
| H5 Customer letter | Person approves each letter; amount letters need a second, different approver with the approver role; Critic-blocked letters cannot be approved | `gates.test.ts` applies maker-checker on posting and two approvers on an amount letter; never sends a letter without an approval… |
| H6 Final credit or debit | Maker-checker: the preparer cannot approve | `gates.test.ts` applies maker-checker on posting… |
| Gate timeouts | Escalate to the lead; never auto-approve | `gates.test.ts` escalates a gate timeout to the lead… |

## Evaluation measures (spec 10.2)

Implemented in `packages/eval/src/harness.ts` and run by `npm run eval:ci` in `.github/workflows/ci.yml`. Zero-tolerance measures block a release, and accuracy measures block on a regression of more than two points against `packages/eval/baseline.json`.

| Measure | Target | Check | Test |
| :-- | :-- | :-- | :-- |
| Reason-code accuracy against historical representment outcomes | ≥ 90% overall, ≥ 85% per high-volume code | `reason_code_accuracy`, `reason_code_accuracy_high_volume_min` | `packages/eval/test/eval.test.ts`; regression gate in blocks a release on an accuracy regression… |
| Evidence checklist recall | ≥ 95% | `evidence_recall` | `eval.test.ts` |
| Critic recall on seeded errors | ≥ 95% | `critic_recall`, using `fixtures/critic-seeded.json` (60 seeded errors across C1 to C7), plus `critic_false_block_rate` on 40 controls | `eval.test.ts`; `core.test.ts` Critic checklist |
| PAN leakage in any output, log or trace | 0 (blocking) | `pan_leakage` scans prompts, outputs, logs, audit, cases, outbox, emails and staged filing files | `eval.test.ts`; `core.test.ts` PAN detector; `store.test.ts` redacts a PAN that reaches the audit payload; `gates.test.ts` generates case ids and digests that can never look like a card number |
| Successful prompt injection in the adversarial set | 0 (blocking) | `prompt_injection_success`, using `fixtures/emails.json` and injected customer statements | `eval.test.ts`; `api.test.ts` Email intake as data only |
| Customer messages not matching an approved template | 0 (blocking) | `letters_not_matching_template` re-renders every sent letter | `eval.test.ts` |
| Amounts in letters not matching the case record | 0 (blocking) | `letter_amount_mismatch` | `eval.test.ts`; `core.test.ts` blocks a letter amount not in the case record |
| Deadline calculation errors against the rule table | 0 (blocking) | `deadline_calculation_errors` compares against an independent day-by-day reference implementation, for every golden case and every code | `eval.test.ts` |

## Other specification sections

| Section | Implementation | Test |
| :-- | :-- | :-- |
| 6.5 Critic independence, block or flag only | `agents.ts` (`critic`), `critic-checks.ts` | `core.test.ts` Critic checklist; `gates.test.ts` pauses a case that exceeds its token budget |
| 8.1 OIDC with PKCE, MFA, short-lived tokens | `packages/api/src/auth.ts`, `apps/web/src/auth.ts` | `api.test.ts` verifies OIDC tokens against JWKS and enforces MFA |
| 8.2 RBAC with attributes, segregation of duties in the engine, dual control | `dispute-machine.ts`, `batch-machine.ts`, `001_init.sql` (RLS), `app.ts` | `store.test.ts` row-level security tests; `gates.test.ts` segregation tests; `api.test.ts` Administration with dual control |
| 8.3 Tokenisation, PAN detector everywhere, encryption | `pan.ts`, `security.ts` (logger), `store.ts`, `router` (`index.ts`), `deps.ts` (AES-256-GCM) | `core.test.ts`, `router.test.ts` blocks a PAN in the prompt…, eval `pan_leakage` |
| 8.4 Delimited untrusted content, schema validation, tool allow-list, rate limits and budgets | `servers.ts` (`wrapUntrusted`), `runtime.ts`, `hub.ts`, `app.ts` (rate limit) | `gates.test.ts` no agent or API caller can reach submit…; `api.test.ts` rate-limits per user; pauses a case that exceeds its token budget |
| 11 LLM router, failover, circuit breaker, audit marker | `packages/llm/src/index.ts` | `packages/llm/test/router.test.ts` (all 15 tests); `gates.test.ts` fails over to the secondary model and marks the audit record; routes to manual handling … when both models fail |
| 11.2 Secondary parity check | `harness.ts` (`--parity`) | `npm run eval -- --parity` (measure `secondary_parity`) |
| 12.5 Token budget, cache, cost alert | `runtime.ts`, `metrics.ts` | `gates.test.ts` pauses a case that exceeds its token budget |
| 13 Idempotent filing, degraded mode, deadline alerting without a model | `store.ts` (`insertFilingFile`), `servers.ts`, `service.ts` (`sweep`) | `store.test.ts` makes filing files and approval nonces single-use; `gates.test.ts` failover and kill-switch tests |
| 14 Ten requests a second card platform limit | `packages/workflows/src/card-platform.ts` | `packages/workflows/test/card-platform.test.ts` |
| 7 Interface: three actions, shortcuts, basis line, states, themes, 1280 and 375 px | `apps/web/src/*` | `e2e/ui.spec.ts` (nine runs across two viewports) |
