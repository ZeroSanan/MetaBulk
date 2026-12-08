import { parsePhoneNumberFromString, type CountryCode } from 'libphonenumber-js';

/**
 * Normalizes any phone input to E.164 (e.g. "+14155550123").
 * Accepts "+1 415 555 0123", "0014155550123", "14155550123" (wa_id style) and,
 * if a default country is provided, national numbers like "(415) 555-0123".
 */
export function toE164(input: string, defaultCountry?: CountryCode): string | null {
  if (!input) return null;
  let s = String(input).trim().replace(/[^\d+]/g, '');
  if (!s) return null;
  if (s.startsWith('00')) s = '+' + s.slice(2);
  let parsed = s.startsWith('+') ? parsePhoneNumberFromString(s) : undefined;
  if (!parsed && !s.startsWith('+') && defaultCountry) parsed = parsePhoneNumberFromString(s, defaultCountry);
  if (!parsed && !s.startsWith('+')) parsed = parsePhoneNumberFromString('+' + s);
  if (!parsed || !parsed.isPossible()) return null;
  return parsed.number;
}

/** Meta wa_id is the E.164 number without '+'. */
export function waIdToE164(waId: string): string {
  return toE164('+' + waId.replace(/\D/g, '')) ?? '+' + waId.replace(/\D/g, '');
}

export function e164ToWaId(e164: string): string {
  return e164.replace(/\D/g, '');
}

export function callingCode(e164: string): string | null {
  const p = parsePhoneNumberFromString(e164);
  return p ? p.countryCallingCode : null;
}
