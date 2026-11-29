# Workflow and deployment review

Review date: 2026-11-29. Scope: `ridgeway_capstone.md`, the deployed Cloud Run workflow metadata available from public GitHub Actions, and the local application source. The deployed service URL and run logs were not accessible: GitHub's workflow-log endpoint returned 403 (`Must have admin rights to Repository`). Therefore this is a source and deployment-configuration review, not a claim that a live production dispute was exercised.

## Fixes made in this revision

- Case state, audit events, and generated follow-up work now commit in one database transaction. A failed write cannot leave a case transition without its audit record or lose its required side effects.
- Follow-up work is persisted in a database outbox with retry/backoff, abandoned-claim recovery, per-case active-effect serialization, and stable delivery keys for retried CRM, channel, notification, and letter effects. The API and long-lived Temporal worker both poll it.
- Pilot/production and real-data configuration can no longer bypass managed identity and durable database, Redis, Temporal, and key checks by setting `NODE_ENV=development`.
- The case screen no longer presents a fake email composer as if it had sent an email. It accurately records a missing-evidence request and moves the case to customer-info wait.
- Deployment workflow now verifies `/v1/health` and publishes the Cloud Run URL in the next deployment's GitHub Actions summary.

## Issues still blocking a coordinated real pilot

These are infrastructure or integration gaps, not things a local code change can truthfully claim to have completed:

1. **Current deployment is a demo configuration.** The successful run is `Deploy to Cloud Run` [46245166974](https://github.com/VenkataAdithyaKolluru/ridgeway-bank-disputes/actions/runs/46245166974), commit `153e9a8` (2026-11-29 08:59 UTC). Its workflow config sets public unauthenticated access, dev auth, synthetic data, stub LLMs, `APP_ENV=prototype`, and demo seeding. The fixes in this working tree are not in that deployed commit. A URL/health check was not captured by that old workflow.
2. **No actual external workflow connections are configured in that deployment.** Without configured endpoints, CRM is audit-only, card lookup is synthetic, telephony/mobile callbacks are absent, and network filing remains manual. The capstone's daily manual network upload is represented in the workflow; it is not a live network connection.
3. **Production-grade attachment/object storage is absent.** The current adapter is filesystem-backed. A configured encryption key alone does not make it durable or shared across Cloud Run instances. A managed object-store adapter, retention/access policy, and deployment wiring are needed before real evidence can be used.
4. **Warehouse refresh is absent.** The prototype seeds a fixed synthetic transaction snapshot. The capstone's 18-month transaction warehouse needs an approved scheduled sync, monitoring, freshness/version reporting, and failure handling.
5. **Fraud is intentionally out of scope.** The workflow can record a fraud handoff packet, but the capstone requires a separate fraud team/system and the repository has no connected destination or acknowledgement/return path.
6. **Customer communications are only partly integrated.** Approved template letters are persisted to an outbox; no email/SMS delivery provider is configured here. Phone and app event callbacks depend on their respective configured webhooks. Branch/email intake and customer tracker behavior need an operational owner and real-channel integration before claiming end-to-end customer coordination.
7. **The new migration and code are not deployed.** The next deploy must apply `002_workflow_effect_outbox.sql` (the app migration runner applies it on DB connect), run with managed services, and start the Temporal worker against the same durable database and task queue.

## Full-dispute role-play checklist for the next live deployment

Use only an approved synthetic test case and test network/CRM/customer destinations. Record a correlation ID and verify each boundary in the UI, API, audit history, and connector destination:

1. Intake through app, phone, branch, and email; reject mismatched customer/transaction references, duplicate open disputes, and PAN-containing input.
2. Confirm category and valid reason code; review deadline/calendar computation, low-confidence handling, and temporary-credit maker/checker gates.
3. Attach evidence, resolve missing information through the tracker and approved-template delivery, and verify safe retry behavior if a connector is unavailable.
4. Prepare a network batch, approve/reject items with separate human identities, submit only approved items, and verify the manual portal staging instructions and stable file hash.
5. Ingest representment, loop through evidence and pre-arbitration, record final outcome, make/check final credit/debit, and send the approved final letter.
6. For fraud, verify the separate team's receipt and acknowledgement; this step cannot pass until that integration exists.
7. Inject CRM, card-platform, messaging, object-store, Temporal, and DB failures. Verify no lost case/audit/effect, no duplicate external action after timeout/retry, and an operator-visible alert/recovery path.

## Verification run against this working tree

- `npm run typecheck` — passed.
- `npm test` — 128 tests passed.
- `npm run e2e` — 13 UI tests passed.
- `npm run eval:ci` — passed 200 synthetic cases with zero seeded safety/deadline/template failures. The provider is a deterministic stub, so these figures do not measure model quality.

The live role-play remains pending until an authorized deployment URL is available and these external test integrations are provisioned.
