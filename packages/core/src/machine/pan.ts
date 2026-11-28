// PAN detector (spec 8.3, FR-08, measure "PAN leakage = zero").
// Pure module: safe inside Temporal workflow code.
// Detects 13 to 19 digit sequences, optionally separated by single spaces or hyphens,
// that pass the Luhn check. Any match is treated as a card number and blocked.

const CANDIDATE = /(?<![0-9])(?:[0-9][ -]?){12,18}[0-9](?![0-9])/g;

export function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

export interface PanMatch {
  index: number;
  length: number;
}

export function findPans(text: string): PanMatch[] {
  const out: PanMatch[] = [];
  for (const m of text.matchAll(CANDIDATE)) {
    const digits = m[0].replace(/[ -]/g, '');
    if (digits.length >= 13 && digits.length <= 19 && luhnValid(digits)) {
      out.push({ index: m.index ?? 0, length: m[0].length });
    }
  }
  return out;
}

export function containsPan(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return findPans(text).length > 0;
}

export function redactPans(text: string): string {
  const matches = findPans(text);
  if (matches.length === 0) return text;
  let out = '';
  let cursor = 0;
  for (const m of matches) {
    out += text.slice(cursor, m.index) + '[PAN-REDACTED]';
    cursor = m.index + m.length;
  }
  return out + text.slice(cursor);
}

export class PanDetectedError extends Error {
  constructor(public readonly where: string) {
    super(`Card number pattern detected in ${where}; blocked`);
    this.name = 'PanDetectedError';
  }
}

export function assertNoPan(value: unknown, where: string): void {
  if (containsPan(value)) throw new PanDetectedError(where);
}
