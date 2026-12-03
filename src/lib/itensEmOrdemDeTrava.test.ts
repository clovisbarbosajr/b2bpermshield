import { describe, it, expect } from "vitest";
// @ts-expect-error — `tsconfig.app.json` nao inclui os tipos do Node.
import { readFileSync } from "node:fs";
import { itensEmOrdemDeTrava } from "./itensEmOrdemDeTrava";

const linha = (produto_id: string, variante_id: string | null = null) => ({ produto_id, variante_id });
const chaves = (l: { produto_id: string; variante_id?: string | null }[]) => l.map((i) => `${i.produto_id}:${i.variante_id ?? ""}`);

describe("itensEmOrdemDeTrava", () => {
  const carrinho = [linha("b", "2"), linha("a"), linha("b", "1")];

  it("carrinhos em ordem invertida inserem na mesma ordem", () => {
    const esperado = ["a:", "b:1", "b:2"];
    expect(chaves(itensEmOrdemDeTrava(carrinho))).toEqual(esperado);
    expect(chaves(itensEmOrdemDeTrava([...carrinho].reverse()))).toEqual(esperado);
    expect(chaves(carrinho)).toEqual(["b:2", "a:", "b:1"]);
  });

  it("ler por created_at devolve a ordem original, depois do pedido", () => {
    const pedido = "2026-12-02T10:00:00.999+00:00";
    const saida = itensEmOrdemDeTrava(carrinho, pedido);
    const lidas = [...saida].sort((x, y) => Date.parse(x.created_at!) - Date.parse(y.created_at!));
    expect(chaves(lidas)).toEqual(chaves(carrinho));
    expect(Date.parse(lidas[0].created_at!)).toBeGreaterThan(Date.parse(pedido));
  });

  it("sem data do pedido, o banco usa o default", () => {
    expect(itensEmOrdemDeTrava(carrinho)[0]).not.toHaveProperty("created_at");
  });

  it("os dois inserts em lote usam a ordem, e as telas leem por created_at", () => {
    for (const f of ["src/pages/portal/Checkout.tsx", "src/pages/admin/OrderDetail.tsx"]) {
      expect(readFileSync(f, "utf8"), f).toContain(".insert(itensEmOrdemDeTrava(itens, pedido.created_at)");
    }
    for (const f of ["src/pages/portal/PedidoDetalhe.tsx", "src/pages/portal/Pedidos.tsx"]) {
      expect(readFileSync(f, "utf8"), f).toMatch(/from\("pedido_itens"\)\.select\("\*"\)\.eq\("pedido_id", \w+\)\.order\("created_at"\)/);
    }
  });
});
