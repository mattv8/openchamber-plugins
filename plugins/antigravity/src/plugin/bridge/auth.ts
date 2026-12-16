import { timingSafeEqual } from "node:crypto";

export function authorized(header: string | null, token: string, active: boolean): boolean {
  if (!active || !header) return false;
  const supplied = Buffer.from(header);
  const expected = Buffer.from(`Bearer ${token}`);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}
