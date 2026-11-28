# Ridgeway Bank: Card Disputes and Chargebacks, Jobs-to-be-Done Analysis

## Executive summary

The sponsor's ask is an end-to-end GenAI agent that talks to customers, files chargebacks and closes cases. The evidence points to a different first slice. Most of the lost money comes from missed network deadlines (9% of disputes, about 4,680 a month) and wrong reason codes (22% of chargebacks lost at representment). A third of disputes (31%, about 16,120 a month) are caused by customers not recognising the merchant, which a clearer merchant descriptor can resolve before a dispute is raised. Policy also rules out an autonomous customer-facing agent: the AI policy allows supervised action only, and conduct rules require approved templates or a person for any message about money. The recommended scope is a deadline-and-reason-code engine and an agent-assist copilot for staff first, a merchant-recognition feature second, and a customer intake flow that uses approved templates third. A conversational customer agent becomes a later option, only after Legal and Conduct approve it.

## 1. Job hierarchy

The primary job is a bank-side job, and it is shared by every person who touches a dispute.

Primary job (bank): When a cardholder disputes a transaction, resolve it correctly, within the network and RBI deadlines, at the lowest handling cost and without a second contact.

Primary job (cardholder): When I see a charge I do not recognise or believe is wrong, get the right answer or my money back quickly and without having to explain myself repeatedly.

Underlying jobs that the bank must also complete:

1. Avoid losing a valid claim because a deadline passed.
2. Choose the reason code and evidence that the network will accept.
3. Give the customer a timely, accurate status and the money decision the regulator requires.
4. Keep every customer message and every filing within policy, with a named person accountable.
5. Learn from outcomes so that the same failure does not recur.

## 2. Actors and their jobs

| **Actor**                               | **Job statement**                                                                          | **Main pain today**                                                                     |
| :-------------------------------------- | :----------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------- |
| Cardholder                              | Find out what a charge is and, if it is wrong, get it reversed without repeating my story. | Does not recognise the merchant name; calls, then emails, then waits 34 days median.    |
| Contact-centre agent                    | Log a dispute correctly the first time and tell the customer what happens next.            | Must capture data across phone, app and email; CRM fields are fixed and change monthly. |
| Dispute analyst (operations, 120 staff) | Decide the category, reason code and evidence, then move the case forward without rework.  | 3.4 handoffs per dispute; email cases missing data (40%); wrong reason codes.           |
| Deadline and filing owner (operations)  | Make sure every chargeback reaches the network before its deadline.                        | No network API; one daily bulk file; late cases are written off.                        |
| Operations team lead                    | Know which cases are at risk today and where the queue is stuck.                           | No single view across phone, app, email and branch channels.                            |
| Cards product owner (Head of Cards)     | Reduce write-offs and handling cost while keeping the bank within policy.                  | Targets are not yet defined; the outcome owner is undecided.                            |
| Conduct and Legal                       | Confirm that every customer message about money is approved or sent by a person.           | Lost trust after the 2025 chatbot promised refunds it was not authorised to give.       |
| Fraud Risk                              | Keep fraud claims in a controlled process with separate data and access.                   | No integration with the disputes platform.                                              |
| Card network liaison                    | Keep the bank's filings aligned with network reason codes and deadlines.                   | Codes and evidence rules change twice a year.                                           |
| Ombudsman and complaints officer        | Confirm that the bank resolved a complaint fairly and within timelines.                    | About 1,900 dispute-related complaints a quarter, up 40% in a year.                     |

## 3. Job steps and opportunities

The workflow runs from dispute raised to customer letter. A dispute can loop back to evidence gathering more than once. Fraud disputes leave this flow for the Fraud Risk team.

| **Step**                                      | **Current state**                                                                                                                   | **Desired outcome**                                                                          | **Opportunity**                                                                                                                    |
| :-------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------- |
| 1. Dispute raised (app, phone, email, branch) | Four channels with different data quality. Email is unstructured and 40% of it is incomplete.                                       | Every channel captures the same minimum data set the first time.                             | Guided capture in the app and phone script; structured email intake that asks for missing fields.                                  |
| 2. Recognition check (before or at intake)    | 31% of disputes are "I don't recognise this." Most customers recognise the transaction once they see the trading name and location. | Customers who would have disputed a legitimate charge see the merchant clearly and withdraw. | Show merchant trading name, location and date in the app and on the dispute screen. Resolve before a dispute is raised.            |
| 3. Categorise                                 | Manual, with 3.4 handoffs per case on average.                                                                                      | Category assigned automatically and checked by a person when confidence is low.              | Classifier on dispute text and transaction metadata. Human confirms.                                                               |
| 4. Temporary credit decision                  | Timelines are set by RBI rules and are at risk when cases stall.                                                                    | Decision made within the RBI window, with the reason recorded.                               | Deadline and SLA tracker that raises the decision as due. A person approves.                                                       |
| 5. Gather evidence                            | Manual. Email attachments are of mixed types.                                                                                       | Evidence list is specific to the reason code and complete the first time.                    | Evidence checklist per reason code, generated from the rule table. Attachments scanned and redacted.                               |
| 6. File chargeback with network               | No filing API. One bulk file upload a day. Late filings are written off (9%).                                                       | Every chargeback is filed before its deadline with the right reason code.                    | Deadline register that works backwards from the daily upload cut-off. Reason-code suggestion with a person confirming each filing. |
| 7. Merchant representment                     | 22% of chargebacks lose because the wrong reason code was chosen.                                                                   | Higher win rate and fewer lost representments.                                               | Reason-code and representment-pattern assistant that shows why a code was chosen and which evidence matches it.                    |
| 8. Pre-arbitration                            | Manual.                                                                                                                             | Case is escalated on time with a complete file.                                              | Deadline tracking as in step 6, and a pre-filled file for the analyst to review.                                                   |
| 9. Final credit or debit                      | Manual.                                                                                                                             | Outcome applied correctly and recorded.                                                      | Posting checklist for the analyst. Outcome written back to the warehouse.                                                          |
| 10. Customer letter                           | Varies. Money messages must use an approved template or a person.                                                                   | Customer receives an accurate, timely letter that uses an approved template.                 | Template library, with variables filled from the case record. A person sends or approves.                                          |

## 4. Outcome statements

These statements measure what matters to the job. Each should be measured against a baseline before any build begins.

Minimise the number of disputes written off because the network deadline passed. Minimise the time to identify a dispute that is at risk of missing its deadline. Minimise the share of chargebacks lost at representment because of the reason code. Minimise the number of times a case is returned to the customer for missing information. Minimise the share of disputes raised for a transaction the customer would recognise once shown the merchant details. Minimise the number of people who handle a single dispute. Minimise the median time from dispute to resolution (currently 34 days). Minimise the cost of handling each dispute. Minimise the number of dispute-related ombudsman complaints. Minimise the chance that a customer receives a message about money that the bank has not approved. Minimise the chance that card data reaches a model, a log or a message. Maximise the share of decisions that are traceable to a named person and a recorded rule.

## 5. Reframing the sponsor's ask

The sponsor's request assumes that customer conversation is the source of value. The evidence shows that deadlines, reason codes, missing information and merchant recognition cause most of the losses. Each of these can be addressed without an autonomous agent.

Three constraints shape the answer.

First, the AI policy allows supervised action only. The system may act only when a person confirms. An agent that files and closes cases on its own would break this rule.

Second, conduct rules require any message about money to use an approved template or come from a person. A free-form conversational agent cannot meet this rule without a Legal and Conduct approval that does not yet exist.

Third, the 2025 chatbot was withdrawn after it promised refunds the bank had not approved. Any design that could repeat this must be ruled out or tightly controlled before a build begins.

The network filing constraint is also significant. There is no filing API, so the bank can file only through a daily bulk upload. Automation can prepare filings at any time, but actual submission happens once a day and has to be planned around that cut-off.

The recommended scope is therefore:

Version 1 is a deadline register, a reason-code and evidence assistant for analysts, and a merchant-recognition change to the app. Each filing and each customer message is confirmed by a person.

Version 2 is a guided, structured intake for email and phone, using approved templates for customer messages.

Version 3, if approved, is a customer-facing assistant that answers status questions and gathers information. It handles no money decisions and sends no money messages without a person's approval.

Fraud disputes are out of scope for all three versions. The disputes platform should pass them to the Fraud Risk team through a documented handoff, which is a separate integration project.

## 6. Target solution design

The design fits the existing estate. Each constraint in the client landscape is answered explicitly.

Card management (10 requests a second on transaction lookup): The model does not call the card platform live. A nightly sync from the cloud warehouse supplies transaction and merchant data to the dispute service. Any live call is rate-limited and queued. A contract change is a later option if live lookup is needed.

Network portals (no API, one daily bulk file): A deadline register records each dispute's network deadline and the daily cut-off. A filing queue prepares the bulk file. A person confirms the batch before upload. Filing status is read back from the network's response file.

CRM and telephony (monthly releases, centrally controlled fields): The dispute service holds the working state and the audit trail. The CRM receives a small set of agreed summary fields. Any new field is requested early, because it will take one or more monthly release cycles.

Mobile app (three-week releases, app-store review): Merchant descriptor changes and the intake flow are delivered through server-driven content and feature flags, so that they do not wait for a release. The app change that is strictly required is limited to screens that can be switched on remotely.

Email (unstructured, manual triage): Incoming mail is classified and attachments are scanned. Each message is treated as untrusted input. Email content can suggest a category or a missing field. It cannot trigger a filing, a status change or a customer message. A reply asks the customer for the missing fields using an approved template.

Fraud system (separate, no integration): No data is exchanged in version 1. Disputes flagged as possible fraud are routed to the Fraud Risk queue with a documented handoff.

Data platform (18 months, tokenised cards): The model and the analysts see only tokens. Detokenisation stays inside the card platform. Logs hold tokens only.

AI gateway: All model calls go through the approved gateway in the bank's cloud region. Each use case registers its tools with the gateway. Tools are limited to read operations and to drafting. Filing and messaging tools exist only as proposals waiting for a person's confirmation.

Rule tables: Network reason codes, evidence requirements and deadlines are stored as versioned configuration, with effective dates. They are not embedded in model weights or prompts. Because the rules change twice a year, a rule change should be a configuration update with a regression test, not a retrain.

Core components:

1. Dispute intake service, with channel-specific capture and a shared minimum data set.
2. Recognition and merchant-descriptor service, which serves trading name and location from the warehouse.
3. Categorisation and reason-code service, which returns a suggestion, a confidence score and the matching rule version.
4. Deadline register and SLA engine, which tracks RBI and network timelines.
5. Filing queue, which prepares the bulk file for person approval.
6. Evidence assistant, which lists required evidence for the reason code and checks attachments.
7. Template and drafting service, which produces customer messages from approved templates only.
8. Audit and case store, which records every suggestion, every confirmation and every message.
9. Metrics and monitoring, which reports against the baselines.

## 7. Guardrails and autonomy

Autonomy level: supervised. The system proposes. A person confirms every filing, every temporary credit decision, every final credit or debit, and every customer message about money. The confirmation step is recorded with the person's identity, the rule version and the model's suggestion.

Card data: PAN is masked at the point of ingest. The model receives tokens only. Prompts, outputs and logs are checked for PAN patterns before storage, and any match is blocked. This is tested with synthetic card numbers in the prototype.

Prompt injection through email and attachments: Email bodies and attachments are untrusted. Instructions inside them are treated as data. Tools that change state are not reachable from the email classification path. Adversarial test cases are part of the evaluation set.

Customer messages: Only approved templates can be sent. Free-form generation is limited to internal drafts that a person reviews. The system never states a refund or amount that has not been approved in the case record.

Audit: Every model output, confirmation and override is logged with the rule version and the data version. Logs are retained under the bank's standard policy. Audit supports the RBI and ombudsman review process.

Kill switch and rollback: Each capability can be turned off without a code release. Filing suggestions can fall back to manual reason-code selection at any time.

Human override: Analysts can override any suggestion. Overrides are recorded and feed the evaluation set.

## 8. Delivery plan

Phase 0, discovery and baselines (about 3 weeks). Pull 12 months of dispute, deadline, representment and complaint data. Confirm the write-off amount, the representment win rate and the complaint volume as baselines. Agree the outcome owner. Confirm with Legal and Conduct which customer interactions are permitted. Confirm with the network liaison what the bulk file can carry and when the cut-off falls.

Phase 1, prototype on synthetic disputes (about 4 weeks). Build the categorisation, reason-code suggestion and deadline flag. Test them against historical representment outcomes. Include adversarial email cases and PAN leakage tests. Report accuracy by reason code, not only overall.

Phase 2, supervised pilot (about 8 weeks). Run the deadline register and reason-code assistant with a small analyst team on live cases. Analysts confirm every action. Compare outcomes with a matched control group.

Phase 3, rollout and channel expansion (based on pilot results). Add the merchant-recognition change to the app and the structured email intake. Plan the CRM field changes against the monthly release calendar. Review customer-facing assistant options only after Legal and Conduct approval.

Timelines are estimates for planning and depend on data access and approvals.

## 9. Metrics

The table below lists each metric with its baseline source and a target. Targets are proposals and must be confirmed by the outcome owner.

| **Metric**                                   | **Baseline (from brief or to be pulled)**                | **Proposed target**                                                  | **Measure of success**                         |
| :------------------------------------------- | :------------------------------------------------------- | :------------------------------------------------------------------- | :--------------------------------------------- |
| Disputes written off after deadline          | 9% of 52,000 a month, about 4,680; about 19 crore a year | Halve within two quarters                                            | Monthly write-off value                        |
| Representment loss from wrong reason code    | 22% of chargebacks lost                                  | Reduce by a third                                                    | Representment win rate by code                 |
| Median time to resolve                       | 34 days                                                  | Reduce by 25%                                                        | Median days, by channel                        |
| Email cases returned for missing information | 40% of about 10,400 email disputes a month, about 4,160  | Reduce by half                                                       | Re-contact rate                                |
| Recognition-type disputes                    | 31% of 52,000, about 16,120 a month                      | Reduce share by a clearly defined amount after the descriptor change | Withdrawal rate after merchant detail is shown |
| Handoffs per dispute                         | 3.4                                                      | Reduce to 2.5                                                        | Handoffs per case in the audit trail           |
| Ombudsman complaints about disputes          | About 1,900 a quarter                                    | Reduce by a set share                                                | Quarterly complaint count                      |
| Cost per dispute                             | To be pulled from operations                             | Reduce                                                               | Handling cost divided by case volume           |
| Unapproved customer messages                 | Currently unknown                                        | Zero                                                                 | Audit of sent messages against templates       |
| Card data exposure events                    | Currently unknown                                        | Zero                                                                 | DLP and PAN scan results                       |

Agent use is tracked through the audit trail. It records the share of suggestions accepted, edited or rejected by each analyst, and the outcome of each case.

## 10. Risks

The largest risk is that the sponsor's requested design is built and then withdrawn, as the 2025 chatbot was. Scope and autonomy must be agreed with Legal and Conduct before any customer-facing feature is built.

A second risk is that the baseline numbers are not available in the form the team needs. Phase 0 is the mitigation.

A third risk is rule change. Network changes twice a year can make the reason-code model out of date. The mitigation is rule tables with effective dates and a regression set refreshed at each change.

A fourth risk is that the bulk-file cut-off misses a deadline. Deadlines should be scheduled with a buffer before the cut-off.

A fifth risk is that the CRM field requests take several monthly releases. Requests should be raised in Phase 0.

## 11. Open decisions for the client

These decisions change the design and should be settled before Phase 1 begins. They are listed in descending order of impact.

1. Whether an AI may talk to customers about money owed, under the bank's conduct rules. This determines whether version 3 is possible at all.
2. Whether the network rules allow automated filing, or only prepared filing with a person's confirmation.
3. Who owns the outcome: Cards, Operations or Customer Experience.
4. Which outcome is the primary target: fewer write-offs, faster resolution or fewer ombudsman complaints.
5. Whether fraud disputes are in scope for any version. The recommendation is no.

## 12. Recommendations in descending priority

1. Confirm the scope and autonomy model with Legal, Conduct and the AI governance function before any build begins. Adopt supervised action as the design rule.
2. Pull baselines for write-offs, representment win rate, complaint volume and handling cost in Phase 0. Without them, value cannot be shown.
3. Build the deadline register first. It addresses the largest direct loss (9% of disputes).
4. Build the reason-code and evidence assistant for analysts next. It addresses the 22% representment loss and reduces handoffs.
5. Change the merchant descriptor in the app. It addresses the 31% recognition-type disputes at the earliest possible point. Use server-driven content to avoid waiting for app releases.
6. Replace free-form email intake with a structured intake that uses approved templates. It addresses the 40% incomplete email disputes.
7. Raise CRM field requests and the bulk-file schedule with the central teams in Phase 0, because both have long lead times.
8. Defer the customer-facing conversational agent until Legal and Conduct approve it in writing. When it is considered, limit it to status and information, with no money decisions.
9. Keep fraud disputes out of scope and document the handoff to the Fraud Risk team.
