const STOP = new Set(['STOP', 'STOP ALL', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'OPT OUT', 'OPTOUT', 'OPT-OUT', 'STOP PROMOTIONS', 'REMOVE']);
const START = new Set(['START', 'SUBSCRIBE', 'UNSTOP', 'OPT IN', 'OPTIN', 'OPT-IN', 'RESUME PROMOTIONS']);

function norm(text: string): string {
  return text.trim().toUpperCase().replace(/[.!¡¿?]+$/g, '').replace(/\s+/g, ' ');
}

/** Returns 'out' or 'in' when the whole message is a keyword, else null. */
export function detectOptKeyword(text: string | null | undefined): 'out' | 'in' | null {
  if (!text) return null;
  const t = norm(text);
  if (STOP.has(t)) return 'out';
  if (START.has(t)) return 'in';
  return null;
}
