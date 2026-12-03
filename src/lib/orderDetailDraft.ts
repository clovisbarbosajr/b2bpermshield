// Pure helpers for the admin order screen.

/** Reload merge: a field the user changed since `base` (the last load/save) stays; the rest follows the database. */
export function keepUnsaved<T extends object>(current: T, base: T, fresh: T): T {
  const out = { ...fresh };
  for (const k of Object.keys(fresh) as (keyof T)[]) {
    if (current[k] !== base[k]) out[k] = current[k];
  }
  return out;
}

/** Typed line price. Empty, invalid or negative is `null` (do not save); an explicit 0 is a price. */
export function parsePrice(raw: string | number): number | null {
  const text = String(raw).trim();
  const n = Number(text);
  return text !== "" && Number.isFinite(n) && n >= 0 ? n : null;
}

/** Applies the freshly quoted prices of `customerId` to the draft lines. */
export function repriceDraft<T extends { produto_id: string; quantidade: number }>(
  items: T[],
  prices: Record<string, { price: number }>,
  customerId: string,
) {
  return items.map((i) => {
    const p = prices[i.produto_id];
    return p ? { ...i, preco_unitario: p.price, subtotal: p.price * i.quantidade, priced_for: customerId } : i;
  });
}
