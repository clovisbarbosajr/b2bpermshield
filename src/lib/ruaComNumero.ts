// `enderecos.numero` so era escrito pelo "My Account"; checkout, pedido, PDF e
// e-mail leem apenas logradouro + complemento. O numero passa a morar na rua.

const escapar = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const FIM = String.raw`(?=$|[\s,;)]|\.(?:\s|$))`;
const UNIDADE = String.raw`(?:#|\b(?:ste|suite|unit|apt)\b\.?)\s*#?\s*`;
// "7 Mile Road" e nome de via, nao numero de casa.
const NOME_DE_VIA = /^\d+[a-z]?\s+mile\b/i;

/**
 * Rua com o numero junto, idempotente. So conta como "ja esta la" se a rua
 * COMECA com ele ou, numa rua com numero de casa, se ele aparece como unidade.
 * Coincidir com outra palavra ("US Highway 1") nao basta: repetir e aceitavel,
 * descartar o numero nunca.
 */
export function ruaComNumero(logradouro?: string | null, numero?: string | null): string {
  const rua = (logradouro ?? "").trim();
  const n = (numero ?? "").trim();
  if (!n.replace(/[#\s,;.]/g, "")) return rua;
  if (!rua) return n;
  const nomeDeVia = NOME_DE_VIA.test(rua);
  if (!nomeDeVia && new RegExp(`^${escapar(n)}${FIM}`, "i").test(rua)) return rua;
  if (nomeDeVia || !/^\d+[a-z]?\s/i.test(rua)) return `${n} ${rua}`;
  const solto = n.replace(new RegExp(`^${UNIDADE}`, "i"), "") || n;
  if (new RegExp(`${UNIDADE}${escapar(solto)}${FIM}`, "i").test(rua)) return rua;
  // Numero que ja vem rotulado ("Apt 4") fica como esta; solto vira "#4".
  return /^(?:ste|suite|unit|apt)\b/i.test(n) ? `${rua} ${n}` : `${rua} #${solto}`;
}

type LinhaEndereco = {
  id: string;
  cliente_id?: string | null;
  logradouro: string;
  numero?: string | null;
  complemento?: string | null;
  bairro?: string | null;
  cidade?: string | null;
  estado?: string | null;
  cep?: string | null;
};

const chave = (e: LinhaEndereco) =>
  [e.logradouro, e.complemento, e.cidade, e.estado, e.cep].map((v) => (v ?? "").trim().toLowerCase()).join("|");

/**
 * Antes de um pedido apontar para uma linha antiga (com `numero` separado),
 * grava o numero na rua — e o que o PDF e o e-mail leem. Sub-login nao tem
 * UPDATE nos enderecos do pai (zero linhas, sem `error`): nesse caso usa uma
 * copia ja corrigida, criando-a se ainda nao existir.
 */
export async function gravarNumeroNaRua(
  db: any,
  linha: LinhaEndereco,
  outras: LinhaEndereco[] = [],
): Promise<{ ok: true; linha: LinhaEndereco } | { ok: false; mensagem: string }> {
  if (!(linha.numero ?? "").trim()) return { ok: true, linha };
  const logradouro = ruaComNumero(linha.logradouro, linha.numero);
  const { data: mudou } = await db.from("enderecos")
    .update({ logradouro, numero: null }).eq("id", linha.id).select("id");
  if (mudou?.length) return { ok: true, linha: { ...linha, logradouro, numero: null } };

  const copia = outras.find((e) => !(e.numero ?? "").trim() && chave(e) === chave({ ...linha, logradouro }));
  if (copia) return { ok: true, linha: copia };

  const { data: criada, error } = await db.from("enderecos").insert({
    cliente_id: linha.cliente_id, logradouro, complemento: linha.complemento ?? null,
    bairro: linha.bairro ?? null, cidade: linha.cidade, estado: linha.estado, cep: linha.cep,
    principal: false,
  }).select().single();
  if (error || !criada?.id) return { ok: false, mensagem: error?.message ?? "address not saved" };
  return { ok: true, linha: criada };
}
