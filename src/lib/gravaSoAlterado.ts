// Gravacao de tela de edicao: manda so o que mudou, e so se o banco ainda mostra o carregado.

/** Chaves de `agora` cujo valor difere de `base` (os dois ja no formato das colunas). */
export const soAlterados = (agora: Record<string, unknown>, base: Record<string, unknown>): Record<string, any> =>
  Object.fromEntries(Object.entries(agora).filter(([k, v]) => v !== base[k]));

// Texto longo nao cabe no filtro, que vai na URL.
const LONGO = 1500;

/**
 * Filtro "cada coluna enviada ainda vale o carregado" (`row` bruto), para o MESMO UPDATE.
 * Coluna longa: confere por leitura e prende o UPDATE ao `updated_at` dessa leitura
 * (gatilho `update_*_updated_at`), entao uma escrita no meio tambem da zero linhas.
 */
export async function condicaoDoCarregado(
  sb: any, tabela: string, id: string, row: Record<string, any>, chaves: string[],
): Promise<{ tipo: "ok"; filtro: (q: any) => any } | { tipo: "mudou" } | { tipo: "erro"; mensagem: string }> {
  const longas = chaves.filter((k) => encodeURIComponent(String(row[k] ?? "")).length > LONGO);
  let trava: string | undefined;
  if (longas.length) {
    const { data, error } = await sb.from(tabela).select("*").eq("id", id).maybeSingle();
    if (error || !data) return { tipo: "erro", mensagem: error?.message ?? "the record could not be read" };
    if (longas.some((k) => data[k] !== row[k])) return { tipo: "mudou" };
    trava = data.updated_at;
  }
  return {
    tipo: "ok",
    filtro: (q) => {
      for (const k of chaves) {
        if (longas.includes(k)) continue;
        q = row[k] === null || row[k] === undefined ? q.is(k, null) : q.eq(k, row[k]);
      }
      return trava ? q.eq("updated_at", trava) : q;
    },
  };
}

/** Campos digitados que tambem mudaram no banco desde `base`: o operador precisa saber antes de salvar. */
export function mudadosPorFora<T extends object>(atual: T, base: T, banco: T): (keyof T)[] {
  return (Object.keys(banco) as (keyof T)[]).filter(
    (k) => atual[k] !== base[k] && banco[k] !== base[k] && atual[k] !== banco[k],
  );
}

export const avisoDeMudanca = (itens: [string, unknown][]) =>
  "Changed by someone else while you were editing: " +
  itens.map(([nome, v]) => `${nome} is now "${String(v ?? "").slice(0, 120)}"`).join("; ") +
  ". What you typed was kept and NOT saved — check it before saving again.";
