import { normalizeStatus } from "@/lib/stock";

// Quanto o "re-order" / "add to order" leva para o carrinho. Pre-venda e
// backorder de proposito: nao se corta por estoque (mesma regra do
// `checkCartStock`).
export function quantidadeDoReorder(p: {
  pedida: number;
  disponivel: number;
  minima?: number | null;
  statusProduto?: string | null;
}): number {
  if (normalizeStatus(p.statusProduto) === "pre-order") return p.pedida;
  return Math.min(p.pedida, Math.max(p.disponivel, p.minima ?? 1, 1));
}

// O resultado pode ser o minimo, ACIMA do estoque: o aviso nao pode dizer que
// reduziu "ao estoque disponivel".
export const descreverCorte = (nome: string, pedida: number, quantidade: number, disponivel: number) =>
  `${nome}: quantity reduced from ${pedida} to ${quantidade} (in stock: ${Math.max(disponivel, 0)})`;
