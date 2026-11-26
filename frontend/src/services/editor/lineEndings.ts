/**
 * Explicit line-ending converters (docs/PLAN_M3.md decisions 5, FR-3.9).
 * Pure. The editor preserves whatever endings a file holds; these run only
 * when the user presses a convert button. `/\r?\n/` leaves lone \r
 * characters untouched (preserve-as-is covers them too).
 */

export function toCrlf(text: string): string {
  return text.replace(/\r?\n/g, "\r\n");
}

export function toLf(text: string): string {
  return text.replace(/\r?\n/g, "\n");
}
