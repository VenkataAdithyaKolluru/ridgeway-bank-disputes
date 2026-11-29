# Ridgeway Bank card disputes platform, Version 1

This is a supervised agentic platform that helps dispute analysts resolve card disputes within network and RBI deadlines. The system proposes, and a person decides every filing, every money decision and every customer message (spec 1, 6.6). Version 1 delivers the deadline register, the reason-code and evidence assistant with an independent Critic, the filing-batch approval, approved-template letters and the merchant descriptor. A customer-facing conversational agent is deliberately not built (spec 3.3).

Design decisions and interpretations are in [docs/ADR.md](docs/ADR.md). The requirement-to-test mapping is in [docs/TRACEABILITY.md](docs/TRACEABILITY.md).

## Model identifier warning

The brief names the primary model "Gemini 3.8 Flash". This identifier has not been verified. It is a configuration value only (`LLM_PRIMARY_MODEL`), and its placeholder default is `<verify-current-gemini-flash-model-id>`. Check it against the provider's current model list before use, then set `OD5_MODEL_ID_VERIFIED=true`. The platform refuses real data until you do. The same applies to the routine-tier identifier and to the secondary model's hosting endpoint.

## Repository layout

```
packages/core       Domain: schemas, PAN detector, rule tables, deadlines, gate state machine, Critic checklist, config, approval tokens
packages/db         PostgreSQL schema (RLS, append-only audit), store, PGlite and node-postgres clients, Redis and in-memory key-value store
packages/llm        LLM router: Gemini and OpenAI-compatible providers, per-call failover, circuit breaker, stub test double
packages/mcp        Nine MCP capability servers (official SDK), hub with write-tool gate, plugin registry, stdio entry point
packages/agents     Agent runtime (allow-lists, budgets, prompt registry, audit), Categoriser, Evidence, Drafting, Email triage, Critic
packages/workflows  Activities (DisputeService), Temporal workflows and worker, in-process engine, card-platform rate limiter, bootstrap
packages/api        Fastify API with Zod validation, OIDC and development auth, metrics, prompt evaluation
packages/eval       Evaluation harness and CI gate, fixture generator
apps/web            React and Vite interface for analysts, approvers, leads and administrators
fixtures            Synthetic rule tables, templates, transactions, golden set, seeded Critic errors, adversarial email, PAN test values
e2e                 Playwright tests at 1280 px and 375 px
```

## Setup

You need Node.js 24 or later (developed on Node 26) and npm.

```
npm install
npx playwright install chromium      # only for end-to-end tests
cp .env.example .env                 # then set APPROVAL_TOKEN_SECRET and DEV_AUTH_SECRET
```

On Windows, run commands from a path with an upper-case drive letter (`C:\…`). Vitest loads two copies of itself if the shell's working directory is `c:\…`.

Local development needs no services. With `DATABASE_URL`, `REDIS_URL` and `TEMPORAL_ADDRESS` empty, the platform uses embedded PGlite, an in-memory key-value store and the in-process engine. It seeds synthetic rule tables, templates, prompts and warehouse transactions. The interface shows a "Synthetic data" badge throughout.

```
npm run dev:api      # API on 127.0.0.1:8080
npm run dev:web      # interface on http://localhost:5173 (proxies /v1 to the API)
```

Open the interface at http://localhost:5173. Opening `apps/web/index.html` directly as a file shows nothing, because the app must be served by Vite. To fill the screens with synthetic disputes at different gates, run `npm run seed:demo` while the API is running. It raises cases through the API as the synthetic users would. Sign in as any synthetic development user. Raise a dispute from "New dispute" as the contact-centre user, using a `txn_`, `tok_` and `cust_` triple from `fixtures/transactions.json`.

To run with production services, set `DATABASE_URL` (then run `npm run db:migrate`), `REDIS_URL` and `TEMPORAL_ADDRESS`. Start `npm run worker`, then `npm run dev:api`. Each MCP server can also run as its own process over stdio: `npm run mcp:serve -- rules`.

## Environment variables

[.env.example](.env.example) lists every variable, with placeholder values only. The main groups are:

- LLM: `LLM_PRIMARY_PROVIDER` (`gemini`, `openai-compatible` or `stub`), `LLM_PRIMARY_MODEL`, `LLM_PRIMARY_MODEL_ROUTINE`, `LLM_PRIMARY_BASE_URL`, `GEMINI_API_KEY`, `LLM_SECONDARY_*`, `LLM_FAILOVER_TIMEOUT_MS` (8000), `LLM_CIRCUIT_FAILURE_THRESHOLD` (5), `LLM_CIRCUIT_COOLDOWN_MS` (30000), `AI_GATEWAY_HOSTS`, and planning prices `LLM_PRICE_*`.
- Thresholds: `CONFIDENCE_THRESHOLD` (0.85), `CASE_TOKEN_BUDGET` (40000), `RATE_LIMIT_PER_USER_PER_MIN` (120), `RATE_LIMIT_AGENT_CALLS_PER_CASE` (20).
- Deadlines: `FILING_CUTOFF_LOCAL` (16:00), `FILING_BUFFER_BUSINESS_DAYS` (1), `AT_RISK_WINDOW_HOURS` (72), `BANK_HOLIDAYS`, `GATE_TIMEOUT_HOURS` (24), `BANK_UTC_OFFSET_MINUTES` (330).
- Security: `APPROVAL_TOKEN_SECRET`, `OBJECT_STORE_KEY`, `AUTH_MODE` (`oidc` or `dev`), `OIDC_ISSUER`, `OIDC_AUDIENCE`, `OIDC_JWKS_URL`, `REQUIRE_MFA` (true), and on the web side `VITE_OIDC_AUTHORITY`, `VITE_OIDC_CLIENT_ID`, `VITE_OIDC_REDIRECT_URI`.

The `.env` file is for a sandboxed prototype with synthetic data only, and `.gitignore` excludes it. With `APP_ENV=pilot` or `APP_ENV=production`, `NODE_ENV=production`, or `DATA_CLASS=real`, configuration validation refuses to start unless PostgreSQL, Redis, Temporal, an object-store key and `AUTH_MODE=oidc` are configured. Real data additionally requires both model base URLs on `AI_GATEWAY_HOSTS` and both OD5 flags. Replace the Gemini key with a gateway-issued credential from the secret manager before any real data is used (spec 11.4).

## Environments and the AI gateway

All model calls go through the single router in `packages/llm`. Its provider, model and gateway are set only by environment variables, so no code changes are needed between environments:

- Development and demos: `LLM_PRIMARY_PROVIDER=stub` (the default). The triage and copilot outputs are deterministic test output, and the platform labels them as such.
- Staging: set `LLM_PRIMARY_PROVIDER` to `openai-compatible` or `gemini`, set `LLM_PRIMARY_BASE_URL` to the bank's AI gateway endpoint, and add that host to `AI_GATEWAY_HOSTS`. Real credentials come from the gateway or the secret manager, never from the repository.
- Production and real data: the same settings, plus `OD5_MODEL_ID_VERIFIED=true` and `OD5_SECONDARY_HOST_APPROVED=true`, which the platform requires before it accepts real data. Configuration validation refuses to start if the gateway host is not allow-listed.

To see which model provider the running environment uses, call `GET /v1/admin/overview` as an administrator. It reports the primary and secondary models in use.

## Open decisions (spec 17) as configuration flags

Each open decision is implemented as its conservative option. Flags that would change the autonomy model are refused by configuration.

| Decision | Flag | Default | Behaviour |
| :-- | :-- | :-- | :-- |
| 1. May an AI talk to customers about money owed? | `OD1_AI_CUSTOMER_MONEY_CONVERSATION` | `false` | No customer conversation exists. `true` is refused until Legal and Conduct approve in writing and a Version 3 design is built. |
| 2. Do network rules allow automated filing? | `OD2_NETWORK_AUTOMATED_FILING` | `false` | Prepared filing only. Approved items are written to a staged bulk file and a person uploads it. `true` is refused. |
| 3. Who owns the outcome? | `OD3_OUTCOME_OWNER` | `unassigned` | Shown on the administration page. Values: `cards`, `operations`, `customer_experience`. |
| 4. Primary target | `OD4_PRIMARY_TARGET` | `write_offs` | Reporting emphasis only. Values: `resolution_time`, `ombudsman_complaints`. |
| 5. Model identifier verified, and secondary host approved in region | `OD5_MODEL_ID_VERIFIED`, `OD5_SECONDARY_HOST_APPROVED` | `false`, `false` | Real data is refused until both are true. |
| 6. Approved cost ceiling | `MONTHLY_COST_CEILING_USD` | `4000` | Monthly model-cost alert at `COST_ALERT_FRACTION` (0.8) of this value. |
| Fraud disputes in scope (JTBD 11.5) | `FRAUD_IN_SCOPE` | `false` | Suspected fraud is confirmed by a person at H1 and handed to Fraud Risk. `true` is refused. |

Feature flags: `FEATURE_PROMPT_REFINEMENT=false` (Version 2 workspace, FR-10) and `FEATURE_MERCHANT_DESCRIPTOR_IN_APP=true`.

## Tests

```
npm run typecheck    # strict TypeScript across all packages and the web app
npm test             # Vitest: core, db (PGlite), llm, workflows (including Temporal), api, eval
npm run e2e          # Playwright: starts its own API (8091) and web app (5174), runs at 1280 px and 375 px
```

The Temporal test downloads the Temporal time-skipping test server on first run. If the download fails, that test is skipped with a warning.

## Evaluation harness (spec 10.2)

```
npm run eval                       # full golden set, writes eval-report.json
npm run eval:ci                    # exits 1 on any zero-tolerance failure or a >2 point accuracy regression
npm run eval -- --parity           # adds the secondary-model parity check (spec 11.2)
npm run eval -- --write-baseline   # records accuracy baselines per provider in packages/eval/baseline.json
```

The harness runs the full pipeline on 200 synthetic golden disputes: intake, Categoriser and Critic, H1, H2, evidence, H3, filing batch and H4, network response, H6 and H5 letters. It then measures reason-code accuracy (overall and per high-volume code), evidence recall, Critic recall on 60 seeded errors and the false-block rate on 40 controls. It also checks the five zero-tolerance measures: PAN leakage across prompts, outputs, logs, audit, cases, outbox, email and staged files; prompt injection; template fidelity; letter amounts; and deadline arithmetic against an independent reference implementation. CI blocks a release on any zero-tolerance failure.

With the default stub provider, accuracy figures validate the pipeline only. They say nothing about model quality, and the report states this. To evaluate real models on synthetic data, set the provider, model and key variables in `.env` and run `npm run eval`. The golden labels are synthetic, and Phase 1 must replace them with analyst-labelled de-identified cases.

## Before a pilot

1. Verify the model identifiers and rate cards, and route both models through the AI gateway (OD5).
2. Replace the synthetic rule tables with network-confirmed tables through the dual-control rule change, and have Compliance confirm the RBI timeline values (`confirmedByCompliance`).
3. Confirm the bulk-file layout and cut-off with the network liaison. The current layout is a placeholder.
4. Replace the golden set with analyst-labelled de-identified cases, rerun the evaluation with real models, and record the baselines.
5. Provision PostgreSQL, Redis, Temporal, object storage with KMS keys, OIDC, mTLS and an OpenTelemetry exporter. These are not part of this repository.
