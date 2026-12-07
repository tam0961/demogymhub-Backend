export const fold = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/gi, 'd').toLowerCase();

export const normPhone = (s: string) => {
  const d = s.replace(/\D/g, '');
  return d.startsWith('84') && d.length >= 10 ? `0${d.slice(2)}` : d;
};

export function makeMatcher(raw: string) {
  const tokens = fold(raw).split(/\s+/).filter(Boolean);
  const qd = /^[\d\s.+()-]+$/.test(raw) ? normPhone(raw) : '';
  return (texts: (string | null | undefined)[], phones: (string | null | undefined)[] = []) => {
    if (qd && phones.some((p) => p && normPhone(p).includes(qd))) return true;
    if (!tokens.length) return false;
    const hay = fold(texts.filter(Boolean).join(' '));
    return tokens.every((t) => hay.includes(t));
  };
}
