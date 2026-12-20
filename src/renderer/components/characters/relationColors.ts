// Палитра цветов связей (ТЗ 5.1.4): ключи хранятся в БД (relationship.color),
// отображаемые имена и HEX — только для интерфейса и карты связей.
// Ключи соответствуют RELATION_COLORS в src/main/characters.js.

export interface RelationColor {
  key: string;
  label: string;
  color: string;
}

export const RELATION_PALETTE: RelationColor[] = [
  { key: 'neutral', label: 'Нейтральный', color: '#9ca3af' },
  { key: 'blue', label: 'Голубой', color: '#38bdf8' },
  { key: 'indigo', label: 'Индиго', color: '#6366f1' },
  { key: 'violet', label: 'Фиолетовый', color: '#8b5cf6' },
  { key: 'rose', label: 'Розовый', color: '#f472b6' },
  { key: 'scarlet', label: 'Алый', color: '#ef4444' },
  { key: 'orange', label: 'Оранжевый', color: '#f97316' },
  { key: 'amber', label: 'Янтарный', color: '#f59e0b' }
];

export function relationColor(key: string | null | undefined): RelationColor {
  return RELATION_PALETTE.find((c) => c.key === key) ?? RELATION_PALETTE[0];
}