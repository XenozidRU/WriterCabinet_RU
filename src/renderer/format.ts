// Форматирование счётчиков для длинных книг.
// Книги Кабира обычно 22–25 глав по 15–30 К кириллических знаков в главе,
// поэтому счётчики знаков показываются в «К»-нотации: 18450 → «18,5 К»,
// 18000 → «18 К». Числа меньше 10 000 — обычные, с разделением разрядов.

const GROUP = /\B(?=(\d{3})+(?!\d))/g;

export function formatInt(n: number): string {
  return Math.round(n)
    .toString()
    .replace(GROUP, ' ');
}

export function formatK(n: number): string {
  const v = Math.round(Number(n) || 0);
  if (v < 10000) return formatInt(v);
  const s = (v / 1000).toFixed(1);
  return `${s.endsWith('.0') ? s.slice(0, -2) : s.replace('.', ',')} К`;
}