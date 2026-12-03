type Item = { produto_id: string; variante_id?: string | null };

const comparar = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Os gatilhos de estoque travam o produto na ordem das linhas inseridas: dois
 * pedidos com os mesmos produtos em ordem invertida davam deadlock. A insercao
 * vai sempre por produto/variante.
 *
 * A ordem de LEITURA e `created_at` (tela, PDF, e-mail), e um insert em lote
 * empata todas no `now()`. Por isso cada linha leva a posicao original, contada
 * a partir do `created_at` do pedido (relogio do banco, nao do navegador).
 */
export function itensEmOrdemDeTrava<T extends Item>(itens: T[], pedidoCriadoEm?: string | null) {
  const base = Date.parse(pedidoCriadoEm ?? "");
  return itens
    .map((item, i): T & { created_at?: string } =>
      Number.isFinite(base) ? { ...item, created_at: new Date(base + i + 1).toISOString() } : { ...item })
    .sort((a, b) => comparar(a.produto_id, b.produto_id) || comparar(a.variante_id ?? "", b.variante_id ?? ""));
}
