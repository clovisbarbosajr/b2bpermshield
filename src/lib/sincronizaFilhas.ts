import { fetchAllRows } from "./fetchAllRows";
import { nadaFoiEscrito } from "./linhaAfetada";

/**
 * Sincroniza uma tabela filha de `produtos` com as linhas da tela, casando pela
 * chave natural (`cliente_id`, `produto_relacionado_id`).
 *
 * Substitui o "apaga tudo e reinsere": ali o DELETE ja estava commitado quando o
 * INSERT falhava, e os dados sumiam. Aqui o DELETE vem por ULTIMO e so alcanca o
 * que saiu da tela — qualquer falha antes dele nao apaga nada.
 *
 * Linha nova vai SEM a chave `id`. `id: undefined` nao serve: o postgrest-js poe
 * "id" em `?columns=` e o banco recebe NULL na PK.
 */
export async function sincronizaFilhas(
  sb: any,
  tabela: string,
  produtoId: string,
  chave: string,
  linhas: Record<string, any>[],
): Promise<void> {
  const atuais = await fetchAllRows<any>((from, to) =>
    sb.from(tabela).select("*").eq("produto_id", produtoId).order("id", { ascending: true }).range(from, to));
  const porChave = new Map(atuais.map((r) => [r[chave], r]));
  const mantidos = new Set<string>();
  const novas: Record<string, any>[] = [];

  for (const linha of new Map(linhas.map((l) => [l[chave], l])).values()) {
    const { id: _id, created_at: _criado, produto_id: _produto, ...campos } = linha;
    const atual = porChave.get(linha[chave]);
    if (!atual) { novas.push({ ...campos, produto_id: produtoId }); continue; }
    mantidos.add(atual.id);
    if (Object.keys(campos).every((k) => campos[k] === atual[k])) continue;
    const { data, error } = await sb.from(tabela).update(campos).eq("id", atual.id).select("id");
    if (error) throw new Error(error.message);
    if (nadaFoiEscrito(data, error)) throw new Error("a row was not updated (no permission, or it was removed)");
  }

  if (novas.length > 0) {
    const { error } = await sb.from(tabela).insert(novas);
    if (error) throw new Error(error.message);
  }

  const sobras = atuais.map((r) => r.id).filter((id) => !mantidos.has(id));
  // Em lotes: o filtro `in` vai na URL.
  for (let i = 0; i < sobras.length; i += 100) {
    const lote = sobras.slice(i, i + 100);
    const { data, error } = await sb.from(tabela).delete().in("id", lote).select("id");
    if (error) throw new Error(error.message);
    if ((data?.length ?? 0) < lote.length) throw new Error("some removed rows were not deleted");
  }
}
