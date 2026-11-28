**# CASE 03 BANKING. CARDS**
**## Ridgeway Bank: Card Disputes & Chargebacks**

Write-offs from missed deadlines and rising ombudsman complaints. The sponsor wants an end-to-end agent that talks to customers.

**### THE TEST IN ONE LINE**
The ask is an end-to-end customer-facing agent. The money is lost to missed network deadlines and wrong reason codes, and many disputes disappear when the customer can see who the merchant really is.

\---

**## 1. Candidate Brief**
Ridgeway Bank issues 6.2 million credit cards. It receives about 52,000 card disputes a month. Disputes filed after the card network's deadline are written off—₹19 crore last year—and complaints about disputes to the RBI Ombudsman have risen 40% in a year.

**### The work itself**
dispute raised (app, call, branch, email) → categorise → temporary credit decision → gather evidence → file chargeback with network → merchant representment → pre-arbitration → final credit or debit → customer letter

A dispute can loop back to evidence-gathering several times; fraud disputes leave this flow for a separate fraud team.

**### Available facts**
\*   52,000 disputes a month: 38% by phone, 27% in the app, 20% by email, 15% at branches.
\*   31% are "I don't recognise this transaction" – most customers recognise it once they see the merchant's trading name and location.
\*   9% are filed after the network deadline and written off.
\*   Median time to resolve is 34 days. About 1,900 ombudsman complaints a quarter relate to disputes.
\*   An operations team of 120; each dispute is touched by 3.4 people on average.
\*   22% of chargebacks lose at representment because the wrong reason code was chosen.
\*   40% of email disputes lack information, so the bank has to contact the customer again.
\*   Fraud disputes go to the Fraud Risk team on a separate system with no integration.

**### The customer's ask – Karan Malhotra, Head of Cards**
\*\*IN THEIR WORDS:\*\*
\> "Build a GenAI agent that handles disputes end to end – it talks to the customer, files the chargeback and closes the case."

\### Deliberately left open
\*   Whether the outcome is fewer write-offs, faster resolution or fewer ombudsman complaints.
\*   Whether fraud disputes are in scope.
\*   Whether an AI may talk to customers about money owed, under the bank's conduct rules.
\*   Who owns the outcome – Cards, Operations or Customer Experience.
\*   Whether the networks' rules allow automated filing.

\---

\## 2. Client technology landscape
The team must design into this estate, not around it.

\| Layer | What is there | The constraint |
\| :--- | :--- | :--- |
\| \*\*Card management\*\* | Vendor-hosted card platform, batch-oriented | Transaction lookup API limited to 10 requests a second. Contract renegotiation needed for more |
\| \*\*Network dispute portals\*\* | Card networks' web portals | No API for filing; a bulk file can be uploaded once a day |
\| \*\*CRM & contact centre\*\* | SaaS CRM and telephony | Releases monthly. Case fields controlled by a central CRM team |
\| \*\*Mobile app\*\* | In-house app | Releases every three weeks, plus app-store review |
\| \*\*Email\*\* | Shared dispute mailboxes | Unstructured; attachments of all kinds; manual triage |
\| \*\*Fraud system\*\* | Separate platform owned by Fraud Risk | No integration with disputes. Separate data and access rules |
\| \*\*Data platform\*\* | Cloud warehouse with 18 months of transactions and disputes | Card numbers tokenised; detokenisation only in the card platform |
\| \*\*AI gateway\*\* | Approved model endpoint in the bank's cloud region | Mandatory for GenAI traffic; tools registered per use case |

\### Governance and policy constraints

\| Area | Constraint |
\| :--- | :--- |
\| \*\*Card data\*\* | PCI DSS: full card numbers may never reach a model or a log. |
\| \*\*Customer protection\*\* | RBI limited-liability and customer-protection rules set timelines for shadow credit and resolution. |
\| \*\*Network rules\*\* | Each network sets reason codes, evidence and deadlines; they change twice a year. |
\| \*\*Conduct\*\* | Any message to a customer about money must use an approved template or be sent by a person. |
\| \*\*Autonomy\*\* | AI policy: supervised at most - the system may act only on a person's confirmation. |
\| \*\*Prior history\*\* | An in-app chatbot launched in 2025 was withdrawn after it promised refunds the bank had not approved. Legal is wary. Nobody volunteers this. |

\---

\## 3. Scoring Rubric
Nine criteria in three blocks, one scorer per block. "What it scores" is specific to this case.

\| Block | Criterion | What it scores | Weight | RPS |
\| :--- | :--- | :--- | :--- | :--- |
\| \*\*CONSULTATIVE\<br>45%\*\* | Problem framing & discovery | Did they find that write-offs come from deadlines and reason codes, and that a third of disputes are merchant-recognition problems? | 15% | |
\| | Working-session presence & stakeholder handling | Did they engage operations, Legal and Conduct, and Fraud Risk - and listen to frontline agents? | 10% | |
\| | Judgment under ambiguity & response to challenge | How they respond when Legal says no AI conversations with customers, or the network changes its rules. | 10% | |
\| | Solution shaping – the first valuable slice | For example: deadline tracking plus a reason-code and evidence assistant for agents; a clear merchant descriptor in the app. What they defer. | 10% | |
\| \*\*ENGINEERING\<br>40%\*\* | Rapid prototyping – hypothesis to working slice | A working slice on synthetic disputes: categorisation, reason-code suggestion and deadline flag, tested against representment outcomes. | 15% | |
\| | Architecture, client landscape & integration | Designing around the 10-requests-a-second limit, the daily bulk file, monthly CRM releases and tokenised data. | 12% | |
\| | Autonomy boundaries, guardrails & security | No card numbers to the model; a person confirms every filing and every customer message; injection via email; audit. | 13% | |
\| \*\*ENTERPRISE\<br>15%\*\* | Cost, governance, ownership & scale | Cost per dispute at 52,000 a month; who owns it (Cards or Operations); network rule changes; rollout across channels. | 10% | |
\| | Value realisation & executive communication | Write-offs, representment win rate and ombudsman complaints with baselines; how agent use is tracked. | 5% | |
\| \*\*TOTAL\*\* | | | \*\*100%\*\* | |

\*\*\*
\*Note: All Information within this document is Intellectual property of NIIT Ltd. No part of this document can be shared or used without the permission of NIIT Ltd.\*