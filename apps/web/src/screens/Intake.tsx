import { useEffect, useRef, useState } from 'react';
import { ApiError, api } from '../api';
import { useToast } from '../ui';
import { DEMO_TOOLS, SCENARIOS, fetchSamples, freeSample, type ScenarioKey } from '../demo';

// Manual intake. Also receives a draft from the email screen ("Autofill and proceed").
const EMPTY = { customerRef: '', cardToken: '', transactionId: '', transactionDate: '', amount: '', customerStatement: '' };
type Form = typeof EMPTY;
type Field = keyof Form;
type Errors = Partial<Record<Field, string>>;
type Draft = { customerRef?: string; cardToken?: string; transactionId?: string; transactionDate?: string; amountMinor?: number; customerStatement?: string };

// Calls and branch intake are both recorded as phone-led.
const CHANNEL = 'phone';
const CONTACT = 'phone';

const CUSTOMER_REF = /^cust_[A-Za-z0-9]{6,40}$/;
const TRANSACTION_REF = /^txn_[A-Za-z0-9]{6,40}$/;
const CARD_TOKEN = /^tok_[A-Za-z0-9]{16,40}$/;
const AMOUNT = /^\d+(\.\d{1,2})?$/;
const FIELD_ORDER: Field[] = ['customerRef', 'cardToken', 'transactionId', 'transactionDate', 'amount', 'customerStatement'];
const FIELD_LABEL: Record<Field, string> = {
  customerRef: 'Customer reference', cardToken: 'Card token', transactionId: 'Transaction reference',
  transactionDate: 'Transaction date', amount: 'Disputed amount', customerStatement: 'What the customer says',
};
// Server issue paths (see IntakeInput in core) mapped to form fields.
const SERVER_FIELD: Record<string, Field> = {
  customerRef: 'customerRef', cardToken: 'cardToken', transactionId: 'transactionId', transactionDate: 'transactionDate',
  amountMinor: 'amount', customerStatement: 'customerStatement',
};

/** Staff type amounts as 9,711.50, ₹9711.50 or Rs 9711.50. Strip the markers before checking. */
const normalizeAmount = (s: string) => s.replace(/₹|Rs\.?|INR/gi, '').replace(/[,\s]/g, '');

/** Luhn check, so that only values that could be card numbers are blocked. */
function luhn(digits: string): boolean {
  let sum = 0; let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) { d *= 2; if (d > 9) d -= 9; }
    sum += d; double = !double;
  }
  return sum % 10 === 0;
}
function containsCardNumber(text: string): boolean {
  for (const m of text.matchAll(/(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g)) {
    const digits = m[0].replace(/[ -]/g, '');
    if (digits.length >= 13 && digits.length <= 19 && luhn(digits)) return true;
  }
  return false;
}

function validate(f: Form): Errors {
  const e: Errors = {};
  if (!CUSTOMER_REF.test(f.customerRef.trim())) e.customerRef = 'Enter a reference that starts with cust_, followed by 6 to 40 letters or digits.';
  if (!CARD_TOKEN.test(f.cardToken.trim())) e.cardToken = 'Enter the token from the card platform. It starts with tok_ and is not a card number.';
  if (!TRANSACTION_REF.test(f.transactionId.trim())) e.transactionId = 'Enter a reference that starts with txn_, followed by 6 to 40 letters or digits.';
  if (!f.transactionDate) e.transactionDate = 'Choose the date of the transaction.';
  else if (f.transactionDate > new Date().toISOString().slice(0, 10)) e.transactionDate = 'The transaction date cannot be in the future.';
  if (!AMOUNT.test(normalizeAmount(f.amount)) || Number(normalizeAmount(f.amount)) <= 0) e.amount = 'Enter the amount in rupees, for example 1250.00.';
  const statement = f.customerStatement.trim();
  if (statement.length < 10) e.customerStatement = 'Describe what happened in at least 10 characters.';
  else if (statement.length > 4000) e.customerStatement = 'Keep the statement under 4,000 characters.';
  else if (containsCardNumber(statement)) e.customerStatement = 'Remove the card number. Card numbers must not be entered.';
  return e;
}

/** Turns a server issue such as "customerRef: Invalid string: must match ..." into plain language. */
function friendlyIssue(issue: string): { field: Field | null; text: string } {
  const idx = issue.indexOf(':');
  // A bare field name, such as "transactionId", carries no message. The caller supplies the server's error text.
  if (idx <= 0 && SERVER_FIELD[issue.trim()]) return { field: SERVER_FIELD[issue.trim()]!, text: '' };
  const path = idx > 0 ? issue.slice(0, idx).trim() : '';
  const message = idx > 0 ? issue.slice(idx + 1).trim() : issue;
  const field = SERVER_FIELD[path] ?? null;
  const label = field ? FIELD_LABEL[field] : null;
  const plain = /Invalid|expected|must match|received|Required/i.test(message) ? 'is missing or not in the expected format' : message;
  return { field, text: label ? `${label} ${plain}.` : message };
}

/** The fields an email can supply. */
function fromDraft(d: Draft): Partial<Form> {
  return {
    ...(d.customerRef ? { customerRef: d.customerRef } : {}),
    ...(d.cardToken ? { cardToken: d.cardToken } : {}),
    ...(d.transactionId ? { transactionId: d.transactionId } : {}),
    ...(d.transactionDate ? { transactionDate: d.transactionDate } : {}),
    ...(typeof d.amountMinor === 'number' ? { amount: (d.amountMinor / 100).toFixed(2) } : {}),
    ...(d.customerStatement ? { customerStatement: d.customerStatement } : {}),
  };
}
const PREFILL_FIELDS: Field[] = ['customerRef', 'cardToken', 'transactionId', 'transactionDate', 'amount', 'customerStatement'];

function FieldError({ id, message }: { id: string; message?: string }) {
  if (!message) return null;
  return <div id={id} role="alert" className="small" style={{ color: 'var(--danger)', marginTop: 4 }}>{message}</div>;
}

export function Intake() {
  const [f, setF] = useState<Form>(EMPTY);
  const [errors, setErrors] = useState<Errors>({});
  const [summary, setSummary] = useState<string[]>([]);
  const [prefilled, setPrefilled] = useState<Field[]>([]);
  const [busy, setBusy] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const alertRef = useRef<HTMLDivElement>(null);
  const toast = useToast();
  const [scenario, setScenario] = useState<ScenarioKey>('normal');
  const [step1Done, setStep1Done] = useState(false);
  const [merchantInfo, setMerchantInfo] = useState<{ tradingName: string; location: string; descriptorOnStatement: string } | null>(null);
  useEffect(() => {
    const id = f.transactionId.trim();
    if (!TRANSACTION_REF.test(id)) { setMerchantInfo(null); return; }
    let cancelled = false;
    void api<{ found: boolean; descriptor?: { tradingName: string; location: string; descriptorOnStatement: string } }>('GET', `/v1/transactions/${encodeURIComponent(id)}`)
      .then((res) => { if (!cancelled) setMerchantInfo(res.found && res.descriptor ? res.descriptor : null); })
      .catch(() => { if (!cancelled) setMerchantInfo(null); });
    return () => { cancelled = true; };
  }, [f.transactionId]);
  const validateStep1 = () => {
    const allErrs = validate(f);
    const s1Keys: Field[] = ['customerRef', 'cardToken', 'transactionId', 'transactionDate', 'amount'];
    const s1Errs: Partial<Record<Field, string>> = {};
    for (const k of s1Keys) if (allErrs[k]) s1Errs[k] = allErrs[k];
    if (existing) s1Errs.transactionId = `An open dispute (${existing.id}) already exists for this transaction.`;
    setErrors(s1Errs);
    if (Object.keys(s1Errs).length) {
      setSummary(Object.values(s1Errs).filter(Boolean) as string[]);
      return;
    }
    setSummary([]);
    setStep1Done(true);
  };
  // Demo only: fill the form with a sample transaction that has no open dispute, using tokens only.
  const fillSynthetic = async () => {
    try {
      const t = await freeSample(await fetchSamples());
      if (!t) { toast('No sample transaction is free to use. Reset the demo data.', 'error'); return; }
      setF({
        customerRef: t.customerRef, cardToken: t.cardToken, transactionId: t.transactionId, transactionDate: t.transactionDate,
        amount: (t.amountMinor / 100).toFixed(2), customerStatement: SCENARIOS[scenario].statement(t),
      });
      setErrors({}); setSummary([]); setPrefilled([]);
      toast(`Sample filled: ${SCENARIOS[scenario].label.toLowerCase()}`);
    } catch (e) { toast((e as Error).message, 'error'); }
  };

  // Manual intake always opens empty. Earlier drafts are not restored, so nothing is filled in unless staff autofill from an email.
  useEffect(() => {
    try { sessionStorage.removeItem('rw.intakeDraft'); } catch { /* storage unavailable */ }
  }, []);

  // Check for an open dispute on this transaction as soon as the reference is valid, so staff see it before pressing Raise.
  const [existing, setExisting] = useState<{ id: string } | null>(null);
  useEffect(() => {
    const ref = f.transactionId.trim();
    if (!TRANSACTION_REF.test(ref)) { setExisting(null); return; }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      api<{ id: string | null }>('GET', `/v1/disputes/open-for-transaction/${encodeURIComponent(ref)}`)
        .then((r) => { if (!cancelled) setExisting(r.id ? { id: r.id } : null); })
        .catch(() => { if (!cancelled) setExisting(null); });
    }, 400);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [f.transactionId]);

  // The email screen hands over the draft through session storage, then fires an event if this screen is already open.
  useEffect(() => {
    const apply = () => {
      try {
        const raw = sessionStorage.getItem('rw.emailPrefill');
        if (!raw) return;
        sessionStorage.removeItem('rw.emailPrefill');
        const pre = fromDraft(JSON.parse(raw) as Draft);
        setF((prev) => ({ ...prev, ...pre }));
        setPrefilled(PREFILL_FIELDS.filter((k) => pre[k]));
        setErrors({}); setSummary([]);
        toast('Form filled from the email. Check it, then raise the dispute.');
        // Move the cursor to the first field the agent still has to type.
        const firstEmpty = PREFILL_FIELDS.find((k) => !pre[k]);
        if (firstEmpty) setTimeout(() => document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="${firstEmpty}"]`)?.focus(), 100);
      } catch { /* malformed draft: ignore */ }
    };
    apply();
    window.addEventListener('rw:prefill', apply);
    return () => window.removeEventListener('rw:prefill', apply);
  }, []);

  const set = (k: Field) => (e: { target: { value: string } }) => {
    const value = e.target.value;
    setF((prev) => ({ ...prev, [k]: value }));
    setErrors((prev) => (prev[k] ? { ...prev, [k]: undefined } : prev));
  };
  const focusFirst = (errs: Errors) => {
    const first = FIELD_ORDER.find((k) => errs[k]);
    if (first) formRef.current?.querySelector<HTMLElement>(`[name="${first}"]`)?.focus();
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSummary([]);
    const local = validate(f);
    setErrors(local);
    if (Object.keys(local).length) {
      setSummary([`Check ${Object.keys(local).length === 1 ? 'the highlighted field' : `the ${Object.keys(local).length} highlighted fields`}.`]);
      focusFirst(local);
      return;
    }
    setBusy(true);
    try {
      const body = {
        channel: CHANNEL, customerRef: f.customerRef.trim(), cardToken: f.cardToken.trim(), transactionId: f.transactionId.trim(),
        transactionDate: f.transactionDate, amountMinor: Math.round(Number(normalizeAmount(f.amount)) * 100), currency: 'INR',
        customerStatement: f.customerStatement.trim(), contactPreference: CONTACT, receivedAt: new Date().toISOString(),
      };
      const c = await api<{ id: string }>('POST', '/v1/disputes', body);
      toast(`Dispute ${c.id} raised`);
      setF(EMPTY); setErrors({}); setPrefilled([]);
      location.hash = `#/case/${encodeURIComponent(c.id)}`;
    } catch (err) {
      const x = err as ApiError;
      const mapped: Errors = {};
      const general: string[] = [];
      for (const issue of x.issues ?? []) {
        const { field, text } = friendlyIssue(issue);
        if (field) mapped[field] = mapped[field] ? mapped[field] : (text || x.message);
        else general.push(text);
      }
      setErrors(mapped);
      // When a field already shows the reason, the summary only points at the fields. Otherwise it gives the reason.
      const hasFieldReason = Object.keys(mapped).length > 0;
      const lines = [...(hasFieldReason ? [] : [x.message]), ...general, ...(hasFieldReason ? ['Check the highlighted fields and try again.'] : [])];
      setSummary(lines.filter(Boolean));
      // The message sits at the top of the form, so move focus to it and bring it into view.
      setTimeout(() => alertRef.current?.focus(), 50);
    } finally { setBusy(false); }
  };

  const invalid = (k: Field) => (errors[k] ? true : undefined);
  const described = (k: Field) => (errors[k] ? `${k}-error` : undefined);
  const today = new Date().toISOString().slice(0, 10);
  const missing = PREFILL_FIELDS.filter((k) => !f[k]);

  return (
    <section aria-labelledby="i-title" style={{ maxWidth: 760 }}>
      <div className="page-head">
        <div>
          <h1 id="i-title">Manual intake</h1>
          <span className="sub">Type in the dispute step-by-step. Never enter a full card number.</span>
        </div>
        <div className="row small" aria-label="Intake progress">
          <span className={`chip ${step1Done ? 'critic-pass' : 'gate-chip'}`}>{step1Done ? '✓ ' : ''}Step 1 · Transaction &amp; Validation</span>
          <span aria-hidden="true">→</span>
          <span className={`chip ${step1Done ? 'gate-chip' : ''}`}>Step 2 · Statement &amp; Submit</span>
        </div>
      </div>
      {existing && (
        <div className="notice block" role="alert" style={{ marginBottom: 12 }}>
          <strong>An open dispute already exists for this transaction.</strong>
          <span> Open </span><a href={`#/case/${encodeURIComponent(existing.id)}`}>{existing.id}</a><span> instead. A new dispute cannot be raised for it.</span>
        </div>
      )}
      {prefilled.length > 0 && (
        <div className="notice" role="status" style={{ marginBottom: 12 }}>
          <strong>Filled from the email:</strong> <span>{prefilled.length ? prefilled.map((k) => FIELD_LABEL[k]).join(', ') : 'nothing'}.</span>
          {missing.length > 0 && <span> <strong>Still to enter:</strong> {missing.map((k) => FIELD_LABEL[k]).join(', ')}.</span>}
          <span className="small muted"> Check each value against the email before raising the dispute.</span>
        </div>
      )}
      {summary.length > 0 && (
        <div ref={alertRef} tabIndex={-1} className="notice block" role="alert" style={{ outline: 'none' }}>
          <strong>The dispute was not raised.</strong>
          <ul style={{ margin: '4px 0 0', paddingLeft: 16 }}>{summary.map((i) => <li key={i}>{i}</li>)}</ul>
        </div>
      )}
      {DEMO_TOOLS && (
        <div className="panel row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 12 }} aria-label="Demo tools">
          <span className="small muted">Demo:</span>
          <label className="small" htmlFor="demo-scenario">Scenario <select id="demo-scenario" value={scenario} onChange={(e) => setScenario(e.target.value as ScenarioKey)}>{(Object.keys(SCENARIOS) as ScenarioKey[]).map((k) => <option key={k} value={k}>{SCENARIOS[k].label}</option>)}</select></label>
          <button type="button" onClick={() => void fillSynthetic()}>Input Sample Data</button>
        </div>
      )}
      <form ref={formRef} onSubmit={(e) => void submit(e)} noValidate aria-label="Manual dispute intake">
        {step1Done ? (
          <div className="notice small" style={{ marginBottom: 12, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span><strong>✓ Step 1 validated:</strong> {merchantInfo ? <strong>{merchantInfo.tradingName} ({merchantInfo.location}) · </strong> : null}<span className="mono">{f.transactionId}</span> · INR {f.amount}</span>
            <button type="button" className="ghost small" onClick={() => setStep1Done(false)}>Edit</button>
          </div>
        ) : (
          <div className="panel">
            <h2 style={{ fontSize: 16, marginBottom: 8 }}>Step 1 · Transaction &amp; validation</h2>
            <div className="grid2">
              <div className="field"><label htmlFor="cr">Customer reference</label><input id="cr" name="customerRef" value={f.customerRef} onChange={set('customerRef')} placeholder="cust_…" autoComplete="off" aria-invalid={invalid('customerRef')} aria-describedby={described('customerRef')} aria-required="true" /><FieldError id="customerRef-error" message={errors.customerRef} /></div>
              <div className="field"><label htmlFor="ct">Card token</label><input id="ct" name="cardToken" value={f.cardToken} onChange={set('cardToken')} placeholder="tok_…" autoComplete="off" aria-invalid={invalid('cardToken')} aria-describedby={described('cardToken')} aria-required="true" /><FieldError id="cardToken-error" message={errors.cardToken} /></div>
              <div className="field"><label htmlFor="tx">Transaction reference</label><input id="tx" name="transactionId" value={f.transactionId} onChange={set('transactionId')} placeholder="txn_…" autoComplete="off" aria-invalid={invalid('transactionId')} aria-describedby={described('transactionId')} aria-required="true" /><FieldError id="transactionId-error" message={errors.transactionId} /></div>
              <div className="field"><label htmlFor="td">Transaction date</label><input id="td" name="transactionDate" type="date" max={today} value={f.transactionDate} onChange={set('transactionDate')} aria-invalid={invalid('transactionDate')} aria-describedby={described('transactionDate')} aria-required="true" /><FieldError id="transactionDate-error" message={errors.transactionDate} /></div>
              <div className="field"><label htmlFor="am">Disputed amount (INR)</label><input id="am" name="amount" inputMode="decimal" value={f.amount} onChange={set('amount')} placeholder="0.00" aria-invalid={invalid('amount')} aria-describedby={described('amount')} aria-required="true" /><FieldError id="amount-error" message={errors.amount} /></div>
            </div>
            {merchantInfo && (
              <div className="notice small" style={{ marginTop: 10, marginBottom: 10 }}>
                <strong>Merchant &amp; Address Identified:</strong> {merchantInfo.tradingName} · {merchantInfo.location} <span className="mono muted">({merchantInfo.descriptorOnStatement})</span>
              </div>
            )}
            <button type="button" className="primary" onClick={validateStep1} disabled={!!existing}>Validate &amp; continue →</button>
          </div>
        )}

        {step1Done && (
          <div className="panel accent-top">
            <h2 style={{ fontSize: 16, marginBottom: 8 }}>Step 2 · Dispute statement &amp; submit</h2>
            <div className="field">
              <label htmlFor="st">What the customer says</label>
              <textarea id="st" name="customerStatement" value={f.customerStatement} onChange={set('customerStatement')} placeholder="Describe what happened without entering any card number…" aria-invalid={invalid('customerStatement')} aria-describedby={described('customerStatement')} aria-required="true" />
              <FieldError id="customerStatement-error" message={errors.customerStatement} />
            </div>
            <button className="primary" type="submit" disabled={busy || !!existing}>{busy ? 'Raising dispute…' : 'Raise dispute'}</button>
          </div>
        )}
      </form>
    </section>
  );
}
