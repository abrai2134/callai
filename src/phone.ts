/** Digits with country code and no "+", the form Plivo uses. Bare 10-digit Indian mobiles get 91. */
export function normalizePhone(raw: string): string | null {
  if (!/^[\d\s()+.\-]+$/.test(raw.trim())) return null;
  const international = /^\s*(\+|00)/.test(raw);
  let d = raw.replace(/\D/g, "");
  if (international) d = d.replace(/^00/, "");
  else {
    if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
    if (d.length === 10) d = "91" + d;
  }
  return /^[1-9]\d{9,14}$/.test(d) ? d : null;
}
