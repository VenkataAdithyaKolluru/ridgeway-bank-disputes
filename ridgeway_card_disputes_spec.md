# Ridgeway Bank: Card Disputes Agentic Platform, Product and Technical Specification

Version 1.0 · Status: draft for design review · Companion to ridgeway_card_disputes_jtbd.md

## Executive summary

This specification defines a production-ready, supervised agentic platform that helps Ridgeway Bank resolve card disputes within network and RBI deadlines. The platform is built in TypeScript, exposes each business capability as a Model Context Protocol (MCP) server so that future plugins can attach safely, and uses a Critic agent plus human confirmation at every critical step. It routes model calls through a primary and a secondary LLM with automatic failover. Version 1 focuses on a deadline register, a reason-code and evidence assistant for analysts, and a merchant-recognition change in the app. A customer-facing conversational agent is deliberately deferred until Legal and Conduct approve it in writing. Indicative run cost is about USD 4,000 to 7,000 a month at the current volume, and indicative time to production for Version 1 is 8 to 9 months.

## 1. Purpose and design principles

This document specifies what the platform must do, how it is built and how it is operated. It applies the following principles, which also guide the design review.

The business need comes first. The sponsor asked for a customer-facing agent. The evidence shows that deadlines, reason codes, missing information and merchant recognition drive most of the loss, so the platform starts there.

Autonomy is bounded. The system proposes and a person decides on every filing, every money decision and every customer message about money. This follows the AI policy, which allows supervised action only.

Guardrails, security and cost are design inputs, not later additions. Each section below states its control and its measure.

Every capability is proven in a working prototype before it is accepted. A design that cannot be built, tested and measured against the baselines is not accepted.

## 2. Problem and jobs to be done

The full analysis is in ridgeway_card_disputes_jtbd.md. The points that drive this specification are these.

The primary job, for the bank, is to resolve each dispute correctly, within network and RBI deadlines, at the lowest handling cost and without a repeat contact. The primary job, for the cardholder, is to get a clear answer or the right money back without repeating their story.

The measured problems are as follows. Nine percent of disputes, about 4,680 a month, are filed after the network deadline and written off. Twenty-two percent of chargebacks are lost at representment because the reason code was wrong. Thirty-one percent of disputes, about 16,120 a month, are recognition problems that clearer merchant details can resolve. Forty percent of email disputes, about 4,160 a month, lack information and need a second contact. Each dispute is touched 3.4 times on average, which is about 176,800 handoffs a month across a team of 120. The median time to resolve is 34 days. Dispute-related ombudsman complaints run at about 1,900 a quarter.

## 3. Scope

### 3.1 In scope for Version 1

A deadline register and SLA engine for network and RBI timelines. A categorisation and reason-code suggestion service with a Critic review. An evidence assistant that lists required evidence for each reason code and checks attachments. A filing queue that prepares the daily bulk file for approval. A drafting service that produces customer letters only from approved templates. A merchant-descriptor service that shows trading name, location and date in the app and on the dispute screen. Audit, metrics and evaluation for all of the above.

### 3.2 In scope for Version 2

Structured intake for email and phone, with a checklist of missing fields. A prompt-refinement workspace for analysts, under governance. Expanded network coverage.

### 3.3 Deferred or out of scope

A customer-facing conversational agent is deferred. It may be considered only after written approval from Legal and Conduct, and only for status and information. It never makes money decisions or states refund amounts. Fraud disputes are out of scope. They pass to the Fraud Risk team through a documented handoff. Automated network submission is out of scope until the networks confirm in writing that automated filing is permitted.

## 4. Personas and user stories

Cardholder: As a cardholder, I want to see who the merchant is and where the charge happened, so that I can tell whether I recognise it before I dispute it.

Contact-centre agent: As an agent, I want the dispute captured in one screen with the minimum data set, so that I do not need to call the customer back.

Dispute analyst: As an analyst, I want a suggested reason code, the evidence it needs and the reason the suggestion was made, so that I can confirm or correct it in one step.

Operations lead: As a lead, I want a single view of cases at deadline risk across all channels, so that I can act before a deadline is missed.

Filing approver: As an approver, I want to review the day's filing batch with a clear diff and approve or reject items individually, so that no filing goes out without my decision.

Conduct officer: As a conduct officer, I want every customer message to show which approved template it came from and who approved it, so that I can evidence compliance.

Platform administrator: As an administrator, I want to see cost, failover and quality metrics and to turn any capability off without a code release, so that I can control risk.

Auditor or ombudsman officer: As an auditor, I want an immutable record of every suggestion, confirmation and override, with rule and model versions, so that I can reconstruct any decision.

## 5. Functional requirements

FR-01 The system shall create a dispute from the app, phone, email or branch with the minimum data set, and shall reject incomplete records at intake with a prompt to complete them.

FR-02 The system shall show merchant trading name, location, date and amount for any transaction in the app and on the dispute screen, using data served from the warehouse.

FR-03 The system shall categorise each dispute and return a category, a confidence score, the reason-code suggestion and the rule-table version used. Confidence below the threshold routes the case to a person.

FR-04 The system shall compute the network deadline and RBI temporary-credit deadline for each dispute, shall show every dispute at risk within a configurable window, and shall raise an alert to the owner.

FR-05 The system shall build a filing batch for the daily network upload before the cut-off and shall hold it until an approver confirms each item.

FR-06 The system shall list the evidence required for the confirmed reason code and shall check attachments against that list.

FR-07 The system shall produce customer letters only from approved templates, filled from the case record. It shall not produce free-form money messages for customers.

FR-08 The system shall record every model output, Critic result, human confirmation and override, with user identity, timestamp, rule version and model identifier.

FR-09 The system shall accept email and attachments as data only. Email content shall never trigger a filing, a status change or a message.

FR-10 The system shall let authorised analysts refine prompt instructions within approved bounds, and shall version and review every change (section 9.4).

FR-11 The system shall expose each capability as an MCP server so that new capabilities and plugins can be added through a registry without changing the core.

FR-12 The system shall support per-capability kill switches that take effect without a code release.

## 6. Architecture

### 6.1 Overview

The platform has four layers. The experience layer is a TypeScript single-page application for analysts, approvers, leads and administrators, plus the in-app and telephony hooks. The orchestration layer is a set of durable workflows that run each dispute through its steps and wait for human decisions. The capability layer is a set of MCP servers, each owning one business capability. The platform layer holds the AI gateway, the LLM router, the secret store, observability and the data stores.

### 6.2 Technology stack

Language: TypeScript on the current Node.js LTS release, with strict mode enabled across all packages.

Backend: Fastify with Zod for request and response schemas, which give one source of truth for runtime validation and types.

Orchestration: Temporal (self-hosted within the bank's cloud region, or Temporal Cloud if approved). Its durable timers handle deadlines, and its signals handle human decisions. Workflows are deterministic TypeScript functions.

Agent framework: A thin custom agent runtime written in TypeScript, so that each agent is a typed function with an input schema, an output schema, an allowed tool list and a token budget. The runtime does not hide prompts or tool calls from the audit trail.

MCP: The official Model Context Protocol TypeScript SDK, for both servers and clients.

Data: PostgreSQL for case state, audit tables and rule tables (with row-level security). Redis for short-lived caches and rate-limit counters. Object storage with server-side encryption for evidence attachments, which are stored only after PAN scanning.

Frontend: React with TypeScript and a component library that supports WCAG 2.2 AA, built with Vite.

Testing: Vitest for unit and contract tests, Playwright for end-to-end UI tests, and a custom evaluation harness (section 10).

Infrastructure: Containers on the bank's approved Kubernetes platform, infrastructure as code (Terraform), and CI/CD with signed images and policy checks.

### 6.3 MCP capability servers

Each server exposes tools with typed schemas and a read-only or proposal-only classification. The initial set is shown below.

| **MCP server** | **Purpose**                                              | **Example tools**                                          | **Write access**                   |
| :------------- | :------------------------------------------------------- | :--------------------------------------------------------- | :--------------------------------- |
| dispute-core   | Case state and the case timeline                         | dispute.get, dispute.list_at_risk, dispute.add_note        | Notes only                         |
| rules          | Network reason codes, evidence and deadlines, versioned  | rules.reason_codes, rules.evidence_for, rules.deadline_for | None                               |
| txn-data       | Transactions and merchant descriptors from the warehouse | txn.get_by_token, merchant.describe                        | None                               |
| classify       | Category and reason-code suggestion                      | classify.propose                                           | Proposal only                      |
| evidence       | Evidence checklist and attachment checks                 | evidence.checklist, evidence.check_attachment              | Proposal only                      |
| filing         | Batch preparation for the network file                   | filing.propose_batch, filing.submit_batch                  | Submit only after approval         |
| templates      | Approved customer letter templates                       | templates.render                                           | Draft only, send requires approval |
| critic         | Independent review of any proposal                       | critic.review                                              | None                               |
| email-intake   | Read and classify incoming email                         | email.classify                                             | None, data only                    |

Only the filing and templates servers can cause an external effect, and each effect requires a recorded approval token issued by the workflow after a person confirms. No agent can call submit directly.

A plugin is an MCP server listed in the registry with a manifest. The manifest declares its tools, data classes, required scopes, owner and version. The registry rejects any plugin that requests card-number access or a write scope not approved by Governance.

### 6.4 Agent topology

The Orchestrator agent is a deterministic workflow, not a free-form model. It decides which steps run and in what order. The specialist agents are as follows.

The Categoriser agent reads the dispute text and transaction metadata and proposes a category and reason code. It uses the classify and rules servers.

The Evidence agent produces the evidence checklist and checks attachments. It uses the evidence and rules servers.

The Drafting agent prepares a customer letter from a template and the case facts. It uses the templates server and has no send right.

The Email triage agent classifies email and attachments. It has no write tools and its output is validated as data.

The Critic agent reviews every proposal from the other agents before a person sees it (section 6.5).

### 6.5 Critic agent

The Critic is a separate agent with its own prompt and its own model call. It does not see the other agent's reasoning, only the proposal and the source facts. This keeps its judgment independent.

The Critic checks each proposal against a fixed checklist. It confirms that the reason code exists in the rule version in force on the dispute date, that the evidence list matches the code, that the deadline has not passed, that no card number or token-to-PAN pattern appears, that any amount quoted in a letter matches the case record, that the letter uses an approved template, and that the proposal does not depend on instructions found in email or attachments.

The Critic returns a structured result: pass, pass with flags, or block, each with reasons and the rule identifiers it used. A block prevents the proposal from reaching the approver as a recommended action; the approver sees it marked as blocked, with the reason. The Critic cannot approve anything. It can only lower the confidence shown to a person.

Critic quality is measured separately. Its recall on a seeded set of known errors must be at least 95 percent before the pilot, and its false-block rate is tracked so that it does not slow analysts unnecessarily.

### 6.6 Orchestration and human-in-the-loop gates

Each dispute is a durable workflow. The workflow waits for signals from people, so no step depends on a live session. The human decision points are as follows.

Gate H1, category review: An analyst confirms the category whenever the confidence is below the threshold or the Critic has flagged the proposal.

Gate H2, temporary credit decision: An approver confirms the temporary-credit decision before it is recorded, because it has a customer money effect and an RBI timeline.

Gate H3, reason code and evidence: An analyst confirms the reason code and the evidence set before any filing is queued. Every override is recorded.

Gate H4, filing batch: An approver reviews the batch, item by item, and confirms it before the cut-off. The workflow will not submit an unconfirmed item.

Gate H5, customer letter: A person approves each customer letter. Letters that quote an amount require a second approver.

Gate H6, final credit or debit: A maker-checker control applies. The analyst who prepares the posting cannot approve it.

Each gate has a timeout that escalates to the lead, so a waiting case never silently misses a deadline.

### 6.7 Deadline handling

The deadline register computes the latest safe filing time as the network deadline minus a buffer, and aligns it with the daily upload cut-off. The buffer is configurable and defaults to one full business day. Cases that cannot be filed in time are flagged for escalation the day before the deadline, not on the day.

## 7. User experience

The design goal is a clean interface that minimises clicks. The measure is the number of actions needed to confirm a standard dispute, with a target of no more than three.

The case screen shows the dispute, the merchant details, the suggested category and reason code, the Critic result and the evidence checklist on one screen. The suggested action is the default. Analysts confirm with one click or a keyboard shortcut and correct only what is wrong.

The filing approval screen shows the batch as a table with a diff against the previous batch. Approvers can approve all items that passed, or approve item by item, from one view.

The lead dashboard shows cases at deadline risk, sorted by hours remaining, with one action to reassign.

Every AI suggestion shows its basis in one line (the rule, the evidence or the similar outcome it relied on). Analysts do not need to open a separate screen to understand a suggestion.

Accessibility follows WCAG 2.2 AA. Keyboard use is complete, and colour is never the only signal of risk.

Content for customers is shown as a preview with the template name, so the reviewer can see exactly what will be sent.

## 8. Security

### 8.1 Authentication

Staff sign in through the bank's identity provider using OpenID Connect with PKCE. Multi-factor authentication is enforced. Sessions use short-lived access tokens and rotating refresh tokens bound to the device, with an idle timeout.

Service-to-service calls use workload identity with mutual TLS. No shared static credentials are used between services.

### 8.2 Authorisation

Access uses role-based access control for baseline permissions, combined with attribute checks for queue, channel, and the dispute's status and value. For example, an analyst can confirm a category only for cases in their assigned queue, and an approver cannot approve a filing they prepared.

Segregation of duties is enforced in the workflow engine, not only in the user interface, so an API call cannot bypass it.

Administrative actions, including changes to rule tables, prompt versions and kill switches, require a second approver.

### 8.3 Data protection

Card numbers are tokenised at ingest. Detokenisation occurs only inside the card platform. Models, logs, traces and the evaluation store receive tokens only. A PAN detector runs on every prompt, output, log line and attachment, and blocks any match.

Encryption uses TLS 1.2 or higher in transit and AES-256 at rest, with keys held in the bank's key management service.

Personal data is minimised. Traces store redacted content by default. Full content is kept only for the retention period needed for audit, and access to it is logged.

### 8.4 LLM and prompt security

The platform follows the OWASP guidance for LLM applications. Specific controls are as follows.

Prompt injection through email and attachments is handled by treating all external content as data, wrapping it in delimiters, and running the email triage agent with no write tools. The evaluation set includes adversarial emails, and the target for successful injection is zero.

Output is validated against a schema before any tool call or display. Output that fails validation is discarded and logged.

Tool access is allow-listed per agent. An agent cannot call a tool that is not on its list, whatever its output says.

Rate limits and token budgets apply per user, per case and per agent, to prevent abuse and runaway cost.

### 8.5 Application security

Dependencies are scanned in CI. Images are signed and scanned. Secrets are never stored in source code or images. Penetration testing is performed before the pilot and before production, and every high or critical finding must be closed before release.

## 9. Governance

### 9.1 Model risk and AI policy

Each use case has a model risk record, covering its purpose, its autonomy level (supervised), its data classes, its known limits and its owner. The record is reviewed by the AI governance function before the pilot and at each material change.

The autonomy level is recorded per capability. Any change to autonomy requires governance approval.

### 9.2 Rule change control

Network rule tables (reason codes, evidence, deadlines) are versioned with effective dates. A rule change is prepared by Operations, reviewed by the network liaison and approved by Compliance. The regression suite must pass before the rule takes effect. The network publishes changes twice a year, so the process includes a scheduled review each cycle.

### 9.3 Customer message control

Only templates approved by Conduct can be used. Template changes follow the same approval path as rule changes. The system records which template version each message used.

### 9.4 Prompt governance

Prompts are versioned in a registry. Each version records its author, reviewer, evaluation results and effective date. Two kinds of prompt exist.

System prompts hold the guardrails, the policy rules and the output schema. Only the AI governance function can change them.

Instruction prompts hold the wording preferences for analysts and leads, for example the tone of a reason explanation or the order of evidence items. Analysts can propose changes through a refinement option in the workspace. A proposed change runs against the evaluation set, and a lead approves it before it applies to that team's queue. Analysts cannot change anything in a system prompt, the Critic prompt or a template.

Every change is recorded and can be rolled back in one step.

### 9.5 Risk register and incident management

Known risks are kept in a register with owners and review dates. Incidents involving customer money, card data or an unapproved message are classed as severe and follow the bank's incident process, with a notification to Conduct and Compliance within the period the bank's policy sets.

## 10. Observability and evaluation

### 10.1 Observability

Every request, agent call and MCP tool call emits an OpenTelemetry trace with a shared correlation identifier from the dispute to the model call. Traces use redacted content by default.

Metrics include latency per step, tokens per call, cost per dispute, failover count by model, Critic block rate, human override rate by gate, filings submitted against the cut-off, and deadline breaches.

Dashboards are built for four audiences: analysts (case-level status), leads (queue and deadline risk), platform operations (latency, errors, failover) and governance (quality, cost and policy metrics).

Alerts cover deadline risk, failover above threshold, Critic block rate outside its normal range, any PAN detection and any unapproved template attempt. Alerts for PAN detection and unapproved messages page the on-call engineer and the conduct officer immediately.

### 10.2 Evaluation

The evaluation harness runs the full pipeline against a versioned golden dataset. The dataset combines synthetic disputes with de-identified historical cases, including representment outcomes, and is labelled by experienced analysts.

Quality measures and their targets are shown below. Targets are proposals to be confirmed in Phase 1.

| **Measure**                                                    | **Target**                                                                     |
| :------------------------------------------------------------- | :----------------------------------------------------------------------------- |
| Reason-code accuracy against historical representment outcomes | At least 90 percent overall, and at least 85 percent for each high-volume code |
| Evidence checklist recall                                      | At least 95 percent                                                            |
| Critic recall on seeded errors                                 | At least 95 percent                                                            |
| PAN leakage in any output, log or trace                        | Zero                                                                           |
| Successful prompt injection in the adversarial set             | Zero                                                                           |
| Customer messages not matching an approved template            | Zero                                                                           |
| Amounts in letters not matching the case record                | Zero                                                                           |
| Deadline calculation errors against the rule table             | Zero                                                                           |

Each change to a prompt, model, rule table or Critic runs the full evaluation. A release that fails any zero-tolerance measure is blocked. A regression in an accuracy measure of more than two points is blocked pending review.

LLM-as-judge is used only where a human cannot easily score the output, and its scores are calibrated against analyst labels each month.

### 10.3 Online evaluation

Each capability runs in shadow mode first, where it produces suggestions that are logged but not shown. Its agreement with analysts and with the eventual outcome is measured. A capability moves to assisted mode only after the shadow results meet target.

In the pilot, a control group continues with the current process. Outcomes are compared on write-offs, representment win rate, time to resolve and handling time.

## 11. LLM strategy

### 11.1 Model roles

The primary model is Gemini, using the Flash tier. The secondary model is openai/gpt-oss-120b, an open-weight model. The routing layer selects the model for each call, and both are reached through the bank's AI gateway, which is mandatory for GenAI traffic.

Note on the model identifier. The brief names the primary model as "Gemini 3.8 Flash". This name should be checked against the provider's current model list before configuration. The configuration uses a model identifier key, so the name can be changed without a code release.

### 11.2 Failover

The router sends calls to the primary model. It fails over to the secondary model when the primary returns a server error, times out, hits its rate limit, or is in an open circuit state. Failover is decided per call, with a circuit breaker that opens after a configurable number of consecutive failures and closes after a probe succeeds.

The secondary model must produce the same output schema. Its outputs pass the same Critic and validation checks. A case is marked as processed by the secondary model in its audit record.

The secondary model is not used for the golden evaluation baseline unless it has been evaluated in the same run. Before go-live, the secondary model must reach at least 95 percent of the primary model's reason-code accuracy on the golden set, or the team must document the gap and the governance function must accept it.

If both models fail, the case goes to manual handling with a visible notice. No case is dropped and no deadline is missed silently.

### 11.3 Routing rules

Routine classification uses the lower-cost tier of the primary model. Reason-code reasoning and drafting use the full tier. The secondary model is used only for failover, unless governance approves wider use.

### 11.4 Configuration

Model settings are read from environment variables. The prototype uses a .env file on a developer machine only. Production uses the bank's secret manager, and the .env file is never committed to source control.

Example configuration, with placeholder values only:

```
# .env (prototype only, never commit)
```

`LLM_PRIMARY_PROVIDER=gemini`

`LLM_PRIMARY_MODEL=<verify-current-gemini-flash-model-id>`

`GEMINI_API_KEY=<provided-by-owner>`

`LLM_SECONDARY_PROVIDER=openai-compatible`

`LLM_SECONDARY_MODEL=openai/gpt-oss-120b`

`LLM_SECONDARY_BASE_URL=<approved-hosting-endpoint>`

`LLM_SECONDARY_API_KEY=<provided-by-owner>`

`LLM_FAILOVER_TIMEOUT_MS=8000`

`LLM_CIRCUIT_FAILURE_THRESHOLD=5`

A Gemini key in a .env file is acceptable for a sandboxed prototype with synthetic data only. Before any real data is used, the key must be replaced by a credential issued through the AI gateway and stored in the secret manager. Keys are rotated on a fixed schedule and on any suspected exposure.

The secondary model endpoint must be hosted in an approved region and under an approved contract. Its data-processing terms must be checked against the bank's data residency requirements before use.

## 12. Cost management

### 12.1 Cost model and assumptions

The estimates below are planning figures. They use the assumptions listed, and the model prices must be checked against current rate cards before approval.

Volume: 52,000 disputes a month.

Model calls per dispute: about 7, covering classification, reason-code reasoning, evidence, drafting, email triage on average, and two Critic reviews.

Tokens per call: about 3,500 input and 600 output.

Assumed prices, to verify: Gemini Flash-tier at USD 0.30 per million input tokens and USD 2.50 per million output tokens. The secondary model is priced at about USD 0.15 per million input and USD 0.60 per million output, through an approved host.

### 12.2 Run cost at Version 1 volume

| **Item**                                               | **Basis**                                               | **Monthly estimate (USD)** |
| :----------------------------------------------------- | :------------------------------------------------------ | :------------------------- |
| Primary model, all calls                               | About 1.27 billion input and 0.22 billion output tokens | 930 to 1,200               |
| Contingency for retries, failover and prompt iteration | 30 percent of model cost                                | 300 to 400                 |
| Evaluation runs                                        | About 4 full runs a month on 1,000 cases each           | 100 to 300                 |
| Secondary model, standby and shadow checks             | Low volume, failover only                               | 20 to 100                  |
| Cloud infrastructure                                   | Kubernetes, PostgreSQL, Redis, Temporal, object storage | 2,500 to 4,000             |
| Observability and security tooling                     | Traces, logs, scanning                                  | 500 to 1,000               |
| Total run cost                                         |                                                         | 4,350 to 7,000             |

Run cost per dispute is about USD 0.08 to 0.14 at this volume.

### 12.3 Value comparison

The write-off figure in the brief is about INR 19 crore a year. At an assumed rate of INR 85 per USD, this is about USD 2.2 million a year. Halving write-offs would be worth about USD 1.1 million a year, against a run cost of roughly USD 52,000 to 84,000 a year. The return depends on the baseline being confirmed in Phase 0.

### 12.4 Build cost

The build team is about 6.5 full-time equivalents for about 36 weeks: one lead forward-deployed engineer and architect, two TypeScript engineers, one evaluation and ML engineer, one data engineer, half a QA engineer, half a security and compliance specialist, half a product analyst and half a designer. At a blended rate of USD 110 an hour, labour is about USD 1.0 to 1.4 million. Security testing adds about USD 40,000 to 70,000, and licences for observability and workflow tooling add about USD 30,000 to 60,000 in the first year.

### 12.5 Cost controls

Each case has a token budget. A case that exceeds its budget is paused for review, not silently retried.

Routine classification uses the lower-cost tier. Cached results are reused where the case facts have not changed. Batch processing is used for non-urgent work such as nightly evaluation.

Cost per dispute is a tracked metric, reported weekly with a budget alert at 80 percent of the monthly plan.

## 13. Stability and reliability

Service targets are as follows. The case screen and the approval queue are available at 99.9 percent during business hours. Deadline alerting runs as a scheduled job and must not depend on a model call.

Recovery targets are a recovery point objective of 15 minutes and a recovery time objective of 4 hours for case data.

Every filing operation is idempotent. A batch is identified by a unique key, so a retry cannot submit the same item twice.

Timeouts, retries with exponential backoff and circuit breakers apply to every external call. Degraded mode for an outage is defined for each capability. For example, if the classifier is unavailable, cases route to manual categorisation with a notice.

Chaos tests for model failure, network-portal unavailability and a delayed bulk-file upload run before the pilot.

## 14. Scalability

Current volume averages about 1,700 disputes a day, which is a small load for compute. Design planning assumes a peak of ten times the average, or about 520,000 disputes a month, to cover growth and billing-cycle spikes.

The real constraints are not compute. They are the 10-requests-a-second transaction lookup limit, the single daily network file, the monthly CRM releases and the number of people available to approve. The design addresses each as follows. Transaction data is served from the warehouse on a nightly and incremental basis, so live lookups are rare. Filing preparation is continuous, so the single daily upload is not a bottleneck. CRM fields are kept to an agreed summary set. Approval capacity is planned from the queue model, and the system shows approvers the expected workload each day.

Services scale horizontally. Workflows are partitioned by queue. Stateless MCP servers can be replicated. The database is sized for the audit volume, which is about 1,000 events per dispute.

## 15. Implementation plan

| **Phase**                              | **Duration**   | **Key outputs**                                                                                                                                                                    | **Exit criteria**                                                                          |
| :------------------------------------- | :------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------- |
| 0. Discovery, baselines and governance | Weeks 1 to 3   | Baselines for write-offs, representment, complaints and cost; Legal and Conduct position on customer interaction; network liaison confirmation on the bulk file; model risk record | Baselines signed off; scope approved in writing                                            |
| 1. Prototype                           | Weeks 4 to 9   | Working MCP servers, categoriser, Critic, deadline register, evaluation harness on synthetic and de-identified data; LLM router with failover                                      | Golden set run complete; zero-tolerance measures at zero; accuracy reported by reason code |
| 2. Hardening and security              | Weeks 10 to 17 | Authentication and authorisation; PAN controls; audit; observability; chaos tests; penetration test                                                                                | No open high or critical findings; governance sign-off                                     |
| 3. Shadow and supervised pilot         | Weeks 18 to 25 | Shadow mode, then assisted mode for a small analyst team against a control group                                                                                                   | Pilot targets met; no severe incidents                                                     |
| 4. Production rollout for Version 1    | Weeks 26 to 32 | Full rollout of Version 1 capabilities; runbooks; handover                                                                                                                         | Operational acceptance                                                                     |
| 5. Version 2                           | Months 9 to 12 | Structured intake, prompt-refinement workspace                                                                                                                                     | Pilot results and governance approval                                                      |

Total time to production for Version 1 is about 8 months, with the first measurable results after about 6 months.

This plan supersedes the earlier JTBD phase estimates, which assumed a four-week prototype. The prototype is six weeks here because it includes the MCP layer, the Critic and the evaluation harness.

## 16. Risks

The largest risk is that a customer-facing capability is built before approval and is withdrawn, as the 2025 chatbot was. Mitigation: no customer-facing feature is built until Legal and Conduct approve it in writing.

The second risk is that the model accuracy by reason code does not reach target. Mitigation: the evaluation harness reports accuracy per code, and low-accuracy codes stay with manual handling.

The third risk is that the secondary model performs worse than the primary model, which weakens failover. Mitigation: the parity check in section 11.2.

The fourth risk is that network rule changes outpace the rule tables. Mitigation: the scheduled review and the regression suite in section 9.2.

The fifth risk is that the Gemini key or the secondary endpoint is used outside approved terms. Mitigation: gateway-issued credentials, the secret manager and the data residency check.

The sixth risk is that CRM field changes take several monthly releases. Mitigation: raise the requests in Phase 0.

The seventh risk is that the Critic becomes a bottleneck through false blocks. Mitigation: the false-block rate is tracked and the Critic is tuned in the pilot.

## 17. Open decisions

These decisions affect the design and should be settled before Phase 1.

1. Whether an AI may talk to customers about money owed, under the bank's conduct rules. This decides whether Version 3 is possible.
2. Whether the network rules allow automated filing, or only prepared filing with a person's confirmation.
3. Who owns the outcome: Cards, Operations or Customer Experience.
4. The primary target: fewer write-offs, faster resolution or fewer ombudsman complaints.
5. Whether the Gemini model identifier in the brief is correct, and whether the secondary model is available through an approved host in the bank's region.
6. The approved cost ceiling and the approved build budget.

## 18. Recommendations in descending priority

1. Settle the scope and autonomy model with Legal, Conduct and AI governance before any build begins. Make supervised action the written design rule.
2. Replace the prototype's .env key with a gateway-issued credential before any real data is used.
3. Pull the baselines in Phase 0, because the value case depends on them.
4. Build the deadline register and the Critic first, since they address the largest direct loss and the main quality risk.
5. Build the reason-code and evidence assistant for analysts, with the evaluation harness, before any wider rollout.
6. Deliver the merchant-descriptor change through server-driven content, so it does not wait for app-store releases.
7. Raise CRM field requests and the bulk-file schedule with the central teams in Phase 0.
8. Verify the model identifiers and rate cards before the cost figures are approved.
9. Keep the customer-facing agent deferred until written approval is in place, and keep fraud disputes out of scope with a documented handoff.