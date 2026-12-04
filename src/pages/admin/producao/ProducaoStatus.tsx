import { useState, useEffect, useMemo, useRef } from "react";
import AdminLayout from "@/components/layouts/AdminLayout";
import { supabase } from "@/integrations/supabase/client";
import { fetchAllRows } from "@/lib/fetchAllRows";
import { useAuth } from "@/contexts/AuthContext";
import { useActivityLog } from "@/hooks/useActivityLog";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { Check, Truck, PackageCheck, Pencil, Trash2, ChevronDown, ChevronRight, StickyNote, Copy, Search, ArrowUp, ArrowDown, ArrowUpDown } from "lucide-react";
import { toast } from "sonner";
import { espelharTracking, espelharContainer } from "@/lib/espelhoContainer";
import { avisoDeMudanca, condicaoDoCarregado, soAlterados } from "@/lib/gravaSoAlterado";

type Row = {
  id: string; produto_id: string; quantidade: number; est_ready: string | null; est_entrega: string | null; numero_ordem: string | null;
  numero_container: string | null; status: string; tracking: string | null; notes: string | null;
  quantidade_recebida: number | null; recebido_em: string | null; created_at: string;
  // Preenchidos pela sincronizacao diaria de ETA (edge `sync-container-eta`).
  eta_atualizado_em: string | null; eta_fonte: string | null;
  produtos: { nome: string; sku: string } | null;
};
type Produto = { id: string; nome: string; sku: string; categoria_id: string | null };
type Categoria = { id: string; nome: string; parent_id: string | null };

const fmtDT = (s: string) => new Date(s).toLocaleString("en-US", { month: "short", day: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });

// Cabeçalho ordenável: seta cheia = coluna ativa (asc/desc); seta dupla apagada = clicável.
const SortHead = ({ k, label, sortKey, sortDir, onSort }: {
  k: string; label: string; sortKey: string; sortDir: "asc" | "desc"; onSort: (k: any) => void;
}) => (
  <TableHead onClick={() => onSort(k)} className="cursor-pointer select-none whitespace-nowrap hover:text-foreground">
    <span className="inline-flex items-center gap-1">
      {label}
      {sortKey === k
        ? (sortDir === "asc" ? <ArrowUp className="h-3 w-3 text-primary" /> : <ArrowDown className="h-3 w-3 text-primary" />)
        : <ArrowUpDown className="h-3 w-3 opacity-30" />}
    </span>
  </TableHead>
);

const ProducaoStatus = () => {
  const { user } = useAuth();
  const { log } = useActivityLog();
  const [rows, setRows] = useState<Row[]>([]);
  const [produtos, setProdutos] = useState<Produto[]>([]);
  const [categorias, setCategorias] = useState<Categoria[]>([]);
  const [loading, setLoading] = useState(true);
  const [erro, setErro] = useState<string | null>(null);
  // GERACAO DO LOAD. Os oito handlers de mutacao terminam em `load()`, e com a
  // leitura agora paginada um load leva segundos, nao milissegundos. Duas
  // mutacoes em sequencia disparam dois loads, e o mais VELHO pode chegar por
  // ultimo: a linha que acabou de mudar volta ao estado anterior na tela, o
  // operador clica de novo e o `log()` grava uma auditoria com `status_before`
  // falso. Pior ainda quando o load velho FALHA: o `catch` limpava a tela toda
  // depois de ela ja ter carregado. So a geracao mais recente pode escrever.
  const loadSeq = useRef(0);
  const [trackingEdit, setTrackingEdit] = useState<Record<string, string>>({});
  // Retrato da linha no clique em Receive: e o que o operador confirma, mesmo apos um reload.
  const [receiving, setReceiving] = useState<Row | null>(null);
  const [recvQty, setRecvQty] = useState<string>("");
  const [busy, setBusy] = useState<string | null>(null);
  const [editRow, setEditRow] = useState<Row | null>(null);
  const [editForm, setEditForm] = useState({ produto_id: "", quantidade: "", est_ready: "", est_entrega: "", numero_ordem: "", numero_container: "", status: "solicitado" });
  const [showReceived, setShowReceived] = useState(false);
  const [notesRow, setNotesRow] = useState<Row | null>(null);
  const [notesText, setNotesText] = useState("");

  // Ultima execucao da sincronizacao de ETA (cron diario). Sem isto o pedido
  // "1x por dia, sem falha" so seria verificavel rodando SQL na mao.
  const [ultimoSync, setUltimoSync] = useState<any>(null);

  const load = async () => {
    const meu = ++loadSeq.current;
    // As colunas `eta_atualizado_em`/`eta_fonte` vem da migration da integracao de
    // ETA. Se a UI subir ANTES do SQL, o PostgREST responde 400 "column does not
    // exist", `data` vem null e a tela de Producao ficaria VAZIA — sem erro, sem
    // aviso. Entao pede as colunas novas e, se o banco nao as tiver ainda, refaz
    // a consulta sem elas. A tela funciona nos dois estados; some so o selo.
    // PAGINADO em `created_at` ASCENDENTE, e isso importa. `.range()` vira
    // LIMIT/OFFSET e cada pagina e um request separado. Com `DESC`, toda entrada
    // nova ocupa a posicao 0 e empurra tudo uma casa: quem salvasse em
    // `ProducaoEntrada` entre a pagina 1 e a 2 — as duas telas sao usadas pela
    // mesma equipe ao mesmo tempo — faria a linha do offset 999 reaparecer no
    // 1000, duplicada na tabela e contada duas vezes no "Received log". Em ASC a
    // linha nova entra no FIM e nao mexe no que ja foi lido. O `.order("id")` de
    // desempate cobre `created_at` igual. A ordem visivel e do `sortKey`.
    const pagina = (cols: string) => (f: number, t: number) =>
      supabase.from("producao_pedidos").select(cols)
        .order("created_at", { ascending: true }).order("id", { ascending: true }).range(f, t) as any;
    // So e "coluna que ainda nao existe" se o Postgres disser isso. Qualquer outro
    // erro (JWT expirado, rede caindo na pagina 2) NAO pode virar fallback.
    const eColunaInexistente = (e: any) =>
      e?.causa?.code === "42703" || /column .* does not exist/i.test(e?.message ?? "");
    const pedidosQuery = async () => {
      try {
        return await fetchAllRows<any>(pagina("id, produto_id, quantidade, est_ready, est_entrega, numero_ordem, numero_container, status, tracking, notes, quantidade_recebida, recebido_em, created_at, eta_atualizado_em, eta_fonte, produtos(nome, sku)"));
      } catch (e: any) {
        // Se a UI subiu ANTES do SQL da integracao de ETA, o PostgREST responde 400
        // "column does not exist". Refaz sem as colunas novas: a tela funciona nos
        // dois estados, some so o selo.
        //
        // O `catch` NU aqui era pior que o bug que veio consertar: um blip de rede
        // na pagina 2 tambem caia no fallback, e ai as linhas chegavam SEM a chave
        // `eta_fonte`. O `saveEdit` decide limpar a procedencia com
        // `"eta_fonte" in editRow` — sem a chave, nao limpava, e o selo verde
        // "arrived" voltava a aparecer sobre uma data que o admin tinha acabado de
        // digitar na mao. Reintroduzia, por um caminho novo, exatamente a mentira
        // que a guarda das linhas 274-281 existe para impedir.
        if (!eColunaInexistente(e)) throw e;
        return await fetchAllRows<any>(pagina("id, produto_id, quantidade, est_ready, est_entrega, numero_ordem, numero_container, status, tracking, notes, quantidade_recebida, recebido_em, created_at, produtos(nome, sku)"));
      }
    };

    try {
      const [pr, prod, cat] = await Promise.all([
        pedidosQuery(),
        fetchAllRows<Produto>((f, t) => supabase.from("produtos").select("id, nome, sku, categoria_id").eq("ativo", true).order("id", { ascending: true }).range(f, t)),
        fetchAllRows<Categoria>((f, t) => supabase.from("categorias").select("id, nome, parent_id").eq("ativo", true).order("id", { ascending: true }).range(f, t)),
      ]);
      if (meu !== loadSeq.current) return;
      setRows(pr);
      setProdutos([...prod].sort((x, y) => x.nome.localeCompare(y.nome)));
      setCategorias(cat);
      setErro(null);
    } catch (e: any) {
      if (meu !== loadSeq.current) return;
      setErro(e?.message ?? String(e));
      setRows([]); setProdutos([]); setCategorias([]);
    }
    // O carimbo do ultimo sync e informativo: falhar aqui nao pode esvaziar a tela.
    const { data: sync } = await (supabase as any)
      .from("producao_eta_sync_log")
      .select("iniciado_em, ok, mensagem, itens_lidos, itens_casados, itens_atualizados, itens_com_erro")
      .order("iniciado_em", { ascending: false }).limit(1).maybeSingle();
    if (meu !== loadSeq.current) return;
    setUltimoSync(sync ?? null);
    setLoading(false);
  };
  useEffect(() => { load(); }, []);

  // Busca (produto/SKU/order/container/tracking) + ordenação por coluna.
  // Padrão: por ETA (mais próximo primeiro; sem ETA no fim) — mesmo padrão do
  // Dashboard. Clicar no cabeçalho alterna asc/desc.
  const [search, setSearch] = useState("");
  type SortKey = "produto" | "quantidade" | "est_ready" | "est_entrega" | "numero_ordem" | "status";
  const [sortKey, setSortKey] = useState<SortKey>("est_entrega");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const toggleSort = (k: SortKey) => {
    if (sortKey === k) setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    else { setSortKey(k); setSortDir("asc"); }
  };
  const matches = (r: Row) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return [r.produtos?.nome, r.produtos?.sku, r.numero_ordem, r.numero_container, r.tracking]
      .some((v) => (v ?? "").toLowerCase().includes(q));
  };
  const cmp = (a: Row, b: Row): number => {
    // Vazios sempre por último, independente da direção.
    const txt = (va: string | null | undefined, vb: string | null | undefined) => {
      const x = (va ?? "").trim(), y = (vb ?? "").trim();
      if (!x && !y) return 0;
      if (!x) return 1;
      if (!y) return -1;
      return sortDir === "asc" ? x.localeCompare(y) : y.localeCompare(x);
    };
    switch (sortKey) {
      case "produto":     return txt(a.produtos?.nome, b.produtos?.nome);
      case "quantidade":  return sortDir === "asc" ? a.quantidade - b.quantidade : b.quantidade - a.quantidade;
      case "est_ready":   return txt(a.est_ready, b.est_ready);
      case "est_entrega": return txt(a.est_entrega, b.est_entrega);
      case "numero_ordem": return txt(a.numero_ordem, b.numero_ordem);
      case "status":      return txt(a.status, b.status);
    }
  };
  const active = useMemo(
    () => rows.filter((r) => r.status !== "delivered" && matches(r)).sort(cmp),
    [rows, search, sortKey, sortDir]);
  const received = useMemo(
    () => rows.filter((r) => r.status === "delivered" && matches(r)),
    [rows, search]);

  // Agrupa pela categoria REAL (id) e rotula com o caminho completo (Estado › ... › One Plus)
  // — categorias homônimas em estados diferentes ficavam misturadas num grupo só.
  const grouped = useMemo(() => {
    const catById = new Map(categorias.map((c) => [c.id, c]));
    const catPath = (catId: string | null): string => {
      const chain: string[] = [];
      let cur = catId ? catById.get(catId) : undefined;
      let guard = 0;
      while (cur && guard++ < 12) { chain.unshift(cur.nome); cur = cur.parent_id ? catById.get(cur.parent_id) : undefined; }
      return chain.length ? chain.join(" › ") : "Uncategorized";
    };
    const groups = new Map<string, { path: string; prods: Produto[] }>();
    for (const p of produtos) {
      const key = p.categoria_id ?? "__uncat__";
      if (!groups.has(key)) groups.set(key, { path: catPath(p.categoria_id), prods: [] });
      groups.get(key)!.prods.push(p);
    }
    return [...groups.values()].sort((a, b) => a.path.localeCompare(b.path));
  }, [produtos, categorias]);

  const clearTrackingEdit = (id: string) => setTrackingEdit((p) => { const n = { ...p }; delete n[id]; return n; });

  /**
   * Espelha o tracking no Container SO SE ELE AINDA ESTIVER VAZIO — e quem decide
   * isso e o BANCO, com `.is("numero_container", null)`, nao o estado da tela.
   *
   * `espelharContainer` compara com `r.numero_container`, que e o valor carregado
   * quando a tela ABRIU. `load()` so roda no mount e depois de um save proprio:
   * nao ha realtime nem polling aqui. Entao dois operadores bastam — B preenche o
   * container real (MSCU1234567) pelo editor, A salva um tracking de courier
   * minutos depois com a tela velha, e o UPDATE incondicional gravava o numero do
   * courier POR CIMA do container. Invisivel: a lista ativa nem exibe a coluna
   * Container. E `numero_container` e a chave do `sync-container-eta`, entao a
   * ETA passava a ser buscada por um numero que nao e de container.
   *
   * Devolve o valor gravado, ou null se outro ja tinha preenchido.
   */
  const espelhaContainerSeVazio = async (id: string, tracking: string, containerNaTela: string | null | undefined) => {
    const valor = espelharContainer(tracking, containerNaTela);
    if (!valor) return null;
    const { data, error } = await supabase.from("producao_pedidos")
      .update({ numero_container: valor })
      .eq("id", id).is("numero_container", null).is("recebido_em", null)
      .select("numero_container").maybeSingle();
    // "Falhou" e "outro ja preencheu" davam os dois `data: null` — e o operador
    // via so "Tracking saved". A coluna Container nao esta na lista ativa (ver o
    // comentario mais abaixo), entao ele nao tinha NENHUMA forma de perceber.
    if (error) {
      toast.warning("Tracking saved, but the container could not be filled in: " + error.message);
      return null;
    }
    return data?.numero_container ?? null;
  };

  // A linha da tela passa a valer o gravado ja, sem esperar o load(): a proxima acao
  // do mesmo operador compara com isto.
  const atualizaLinha = (id: string, v: Partial<Row>) => setRows((rs) => rs.map((x) => x.id !== id ? x
    : { ...x, ...v, produtos: (v.produto_id !== x.produto_id && produtos.find((p) => p.id === v.produto_id)) || x.produtos }));

  // Escrita de tela velha so vale se o banco ainda mostra o carregado nas colunas
  // `chaves`, e a condicao vai na propria escrita. `.select`: 0 linhas volta sem erro.
  // true = gravou; false = mudou por fora; null = falhou (o que foi digitado fica).
  const gravaSeIgual = async (linha: Row, chaves: string[], escrita: any) => {
    const c = await condicaoDoCarregado(supabase, "producao_pedidos", linha.id, linha, chaves);
    let falha = c.tipo === "erro" ? c.mensagem : undefined;
    if (c.tipo === "ok") {
      const { data, error } = await c.filtro(escrita.eq("id", linha.id)).select("*");
      if (!error && data?.length) { atualizaLinha(linha.id, data[0]); return true; }
      falha = error?.message;
    }
    toast.error(falha ?? "This item was already received, changed or removed by someone else. Nothing was saved.");
    if (falha) return null;
    load();
    return false;
  };
  // Linha ja recebida nao aceita mais mudanca (so as notas).
  const soSePendente = (linha: Row, chaves: string[], escrita: any) =>
    gravaSeIgual(linha, chaves, escrita.is("recebido_em", null));

  const saveTracking = async (r: Row) => {
    const tracking = (trackingEdit[r.id] ?? r.tracking ?? "").trim();
    const patch: any = { tracking: tracking || null };
    if (tracking && r.status === "solicitado") patch.status = "a_caminho";
    setBusy(r.id);
    const ok = await soSePendente(r, ["tracking"], supabase.from("producao_pedidos").update(patch));
    if (!ok) { setBusy(null); if (ok === false) clearTrackingEdit(r.id); return; }
    // Tracking -> Container: este era o sentido que NAO existia. Vai num UPDATE
    // proprio e condicional — ver `espelhaContainerSeVazio`.
    const container = await espelhaContainerSeVazio(r.id, tracking, r.numero_container);
    if (container) atualizaLinha(r.id, { produto_id: r.produto_id, numero_container: container });
    setBusy(null);
    log("updated", "production", r.id, `${r.produtos?.nome ?? "Item"} (qty ${r.quantidade})`, { field: "tracking", tracking: tracking || null, ...(container ? { container } : {}), ...(patch.status ? { status: patch.status } : {}) });
    clearTrackingEdit(r.id);
    toast.success("Tracking saved"); load();
  };

  // "On the way" também SALVA o tracking pendente (antes sumia ao avançar o status).
  const goOnTheWay = async (r: Row) => {
    const tracking = (trackingEdit[r.id] ?? r.tracking ?? "").trim();
    setBusy(r.id);
    const ok = await soSePendente(r, ["tracking"], supabase.from("producao_pedidos").update({
      status: "a_caminho",
      tracking: tracking || null,
    }));
    if (!ok) { setBusy(null); if (ok === false) clearTrackingEdit(r.id); return; }
    // Mesmo espelhamento do saveTracking, e pelo mesmo caminho condicional:
    // avancar para "On the way" com tracking pendente tambem preenche o Container.
    const espelhoContainer = await espelhaContainerSeVazio(r.id, tracking, r.numero_container);
    if (espelhoContainer) atualizaLinha(r.id, { produto_id: r.produto_id, numero_container: espelhoContainer });
    setBusy(null);
    // Registra tambem o container: "On the way" pode preenche-lo pelo espelho, e
    // ele e a chave do sync de ETA — escrever nele sem deixar rastro no audit log
    // deixaria uma mudanca invisivel num campo que a lista nem exibe.
    log("updated", "production", r.id, `${r.produtos?.nome ?? "Item"} (qty ${r.quantidade})`, { status: "a_caminho", tracking: tracking || null, ...(espelhoContainer ? { container: espelhoContainer } : {}) });
    clearTrackingEdit(r.id); load();
  };

  const setStatus = async (r: Row, status: string) => {
    setBusy(r.id);
    const ok = await soSePendente(r, ["status"], supabase.from("producao_pedidos").update({ status }));
    setBusy(null);
    if (!ok) return;
    log("updated", "production", r.id, `${r.produtos?.nome ?? "Item"} (qty ${r.quantidade})`, { status_before: r.status, status_after: status });
    load();
  };

  const openNotes = (r: Row) => { setNotesRow(r); setNotesText(r.notes ?? ""); };
  const saveNotes = async () => {
    if (!notesRow) return;
    setBusy(notesRow.id);
    const ok = await gravaSeIgual(notesRow, ["notes"], supabase.from("producao_pedidos").update({ notes: notesText || null }));
    setBusy(null);
    if (!ok) {
      // Mantem o texto digitado e passa a comparar com o que esta no banco agora.
      const { data } = await supabase.from("producao_pedidos").select("notes").eq("id", notesRow.id).maybeSingle();
      if (data && data.notes !== notesRow.notes) {
        // So o dialogo do mesmo item: o operador pode ter aberto outro enquanto isso.
        setNotesRow((cur) => (cur?.id === notesRow.id ? { ...cur, notes: data.notes } : cur));
        toast.error(avisoDeMudanca([["Notes", data.notes]]));
      }
      return;
    }
    toast.success("Notes saved"); setNotesRow(null); load();
  };

  const startReceive = (r: Row) => { setReceiving(r); setRecvQty(String(r.quantidade)); };

  const checkIn = async (r: Row) => {
    const q = parseInt(recvQty, 10);
    // `q >= 0` ACEITAVA ZERO, e zero aqui e uma armadilha permanente:
    // o gatilho do banco so soma quando a quantidade e MAIOR que zero
    // (`IF _qtd > 0`), mas a linha ja fica marcada como recebida
    // (`recebido_em` preenchido). Como a condicao do gatilho e
    // `OLD.recebido_em IS NULL`, ele NUNCA MAIS dispara para esse item.
    // Resultado: mercadoria que chegou de verdade jamais entra no inventario,
    // e a tela diz "recebido". Perda silenciosa e irreversivel pela tela.
    if (!Number.isFinite(q) || q < 1) {
      toast.error("Received quantity must be at least 1. If nothing arrived, leave the item as pending instead of receiving it with 0.");
      return;
    }
    if (!confirm(`Receive ${q} of "${r.produtos?.nome}"? This adds ${q} to inventory and cannot be undone here.`)) return;
    setBusy(r.id);
    // O gatilho credita o produto que estiver no banco: tem de ser o confirmado.
    const ok = await soSePendente(r, ["produto_id", "quantidade"], supabase.from("producao_pedidos")
      .update({ status: "delivered", quantidade_recebida: q, recebido_em: new Date().toISOString(), recebido_por: user?.id ?? null }));
    setBusy(null);
    if (!ok) { if (ok === false) setReceiving(null); return; }
    log("updated", "production", r.id, `${r.produtos?.nome ?? "Item"}`, { received_qty: q, ordered_qty: r.quantidade, status: "delivered", added_to_inventory: true });
    toast.success(`Received — ${q} added to inventory.`);
    setReceiving(null); load();
  };

  const openEdit = (r: Row) => {
    setEditRow(r);
    setEditForm({ produto_id: r.produto_id, quantidade: String(r.quantidade), est_ready: r.est_ready ?? "", est_entrega: r.est_entrega ?? "", numero_ordem: r.numero_ordem ?? "", numero_container: r.numero_container ?? "", status: r.status });
  };
  const saveEdit = async () => {
    if (!editRow) return;
    if (!editForm.produto_id || !(parseInt(editForm.quantidade) > 0)) { toast.error("Product and quantity are required."); return; }
    // So o que o operador mudou: reenviar o formulario inteiro desfazia o que outro gravou.
    const colunas = (f: any) => ({
      produto_id: f.produto_id, quantidade: parseInt(f.quantidade), status: f.status,
      est_ready: f.est_ready || null, est_entrega: f.est_entrega || null,
      numero_ordem: (f.numero_ordem ?? "").trim() || null, numero_container: (f.numero_container ?? "").trim() || null,
    });
    const patch: any = soAlterados(colunas(editForm), colunas(editRow));
    // ETA alterado A MAO deixa de ser "do tracker": limpa a marca de origem.
    // Sem isto o selo continuava — inclusive o VERDE "arrived", afirmando que o
    // container chegou, numa data que o admin acabou de digitar.
    // `"eta_fonte" in editRow`: se a UI subir ANTES do SQL, o fallback da leitura
    // traz a linha SEM essas chaves — e mandar `eta_fonte: null` num banco que
    // ainda nao tem a coluna faz o PostgREST recusar o UPDATE INTEIRO (PGRST204),
    // perdendo qtd, status, order # e container junto. Blindei a leitura no
    // `pedidosQuery` e tinha reaberto o mesmo risco aqui, na escrita — logo na
    // acao mais comum da tela, que e justamente mexer no ETA.
    if ("est_entrega" in patch && "eta_fonte" in (editRow as any)) {
      patch.eta_fonte = null;
      patch.eta_atualizado_em = null;
    }
    // Container -> Tracking.
    const espelhoTracking = espelharTracking(editForm.numero_container, editRow.tracking, editRow.numero_container);
    if (espelhoTracking) patch.tracking = espelhoTracking;
    const enviadas = Object.keys(patch).filter((k) => !k.startsWith("eta_"));
    if (!enviadas.length) { setEditRow(null); return; }
    // `produto_id` e `quantidade` sempre: nao editar em cima de outro item.
    const chaves = [...new Set([...enviadas, "produto_id", "quantidade"])];
    setBusy(editRow.id);
    const ok = await soSePendente(editRow, chaves, supabase.from("producao_pedidos").update(patch));
    setBusy(null);
    if (!ok) { if (ok === false) setEditRow(null); return; }
    const nomes: Record<string, string> = { quantidade: "qty_after", est_entrega: "eta", numero_ordem: "order_no", numero_container: "container" };
    log("updated", "production", editRow.id, `${editRow.produtos?.nome ?? "Item"}`, {
      ...("quantidade" in patch ? { qty_before: editRow.quantidade } : {}),
      ...Object.fromEntries(enviadas.map((k) => [nomes[k] ?? k, patch[k]])),
    });
    // O espelho pode ter gravado `tracking`, mas o input daquela linha na lista
    // guarda rascunho em `trackingEdit` e continuaria mostrando o texto ANTIGO —
    // ou seja, a queixa original ("digito e o outro nao preenche") voltaria na
    // tela, e um Save ali por cima desfaria o espelho.
    if (espelhoTracking) clearTrackingEdit(editRow.id);
    toast.success("Updated"); setEditRow(null); load();
  };

  const remove = async (r: Row) => {
    if (!confirm(`Delete this production item ("${r.produtos?.nome}")? This cannot be undone.`)) return;
    if (!(await soSePendente(r, ["produto_id", "quantidade", "status", "numero_ordem", "numero_container"], supabase.from("producao_pedidos").delete()))) return;
    log("deleted", "production", r.id, `${r.produtos?.nome ?? "Item"} (qty ${r.quantidade})`, { status: r.status, order_no: r.numero_ordem, container: r.numero_container });
    toast.success("Deleted"); load();
  };

  // Duplica a entrada (mesmo produto/qtd/datas/ordem), como nova solicitação.
  const duplicate = async (r: Row) => {
    setBusy(r.id);
    const { error } = await supabase.from("producao_pedidos").insert({
      produto_id: r.produto_id, quantidade: r.quantidade,
      est_ready: r.est_ready ?? null, est_entrega: r.est_entrega ?? null,
      numero_ordem: r.numero_ordem ?? null, numero_container: r.numero_container ?? null,
      status: "solicitado", created_by: user?.id ?? null,
    } as any);
    setBusy(null);
    if (error) { toast.error(error.message); return; }
    log("created", "production", r.id, `${r.produtos?.nome ?? "Item"} (qty ${r.quantidade})`, { duplicated_from: r.id, order_no: r.numero_ordem, container: r.numero_container });
    toast.success("Entry duplicated"); load();
  };

  const StatusPill = ({ r }: { r: Row }) => {
    if (r.status === "delivered") return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-400 px-2.5 py-1 text-xs font-medium">
        <PackageCheck className="h-3.5 w-3.5" /> Delivered
      </span>
    );
    if (r.status === "a_caminho") return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-400 px-2.5 py-1 text-xs font-medium">
        <span className="relative flex h-2 w-2">
          <span className="absolute inline-flex h-full w-full rounded-full bg-blue-500 opacity-75 animate-ping" />
          <span className="relative inline-flex h-2 w-2 rounded-full bg-blue-500" />
        </span>
        <Truck className="h-3.5 w-3.5" /> On the way
      </span>
    );
    return <span className="inline-flex items-center rounded-full bg-muted text-muted-foreground px-2.5 py-1 text-xs font-medium">Requested</span>;
  };

  return (
    <AdminLayout>
      <div className="mb-6">
        <h2 className="font-display text-2xl font-semibold">Production — Status</h2>
        <p className="text-sm text-muted-foreground">Active items in production. When you check in a received item it moves to the Received log below and is added to inventory.</p>
      </div>

      <div className="relative mb-4 sm:w-96">
        <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <Input placeholder="Search by product, SKU, order #, container or tracking..." className="pl-9"
          value={search} onChange={(e) => setSearch(e.target.value)} />
      </div>

      {/* Painel da sincronizacao automatica de ETA. E a PROVA de que o cron
          diario rodou: sem isto, "1x por dia sem falha" so seria verificavel
          rodando SQL na mao. Some quando a integracao ainda nao rodou nenhuma vez. */}
      {ultimoSync && (
        <Card className="mb-4 p-3">
          <div className="flex flex-wrap items-center gap-x-6 gap-y-1 text-sm">
            <span className="flex items-center gap-2 font-medium">
              {/* Ambar quando o lote rodou ate o fim MAS teve item com erro:
                  verde com "40 failed" ao lado seria mentira visual. */}
              <span className={`inline-block h-2 w-2 rounded-full ${
                !ultimoSync.ok ? "bg-destructive"
                : ultimoSync.itens_com_erro > 0 ? "bg-amber-500"
                : "bg-green-500"
              }`} />
              ETA sync
            </span>
            <span className="text-muted-foreground">
              Last run: <strong className="text-foreground">{fmtDT(ultimoSync.iniciado_em)}</strong>
            </span>
            <span className="text-muted-foreground">
              Matched <strong className="text-foreground">{ultimoSync.itens_casados}</strong> of {ultimoSync.itens_lidos} ·
              updated <strong className="text-foreground">{ultimoSync.itens_atualizados}</strong>
            </span>
            {ultimoSync.itens_com_erro > 0 && (
              <span className="text-destructive">{ultimoSync.itens_com_erro} failed</span>
            )}
            {ultimoSync.mensagem && (
              <span className="text-xs text-muted-foreground" title={ultimoSync.mensagem}>
                {String(ultimoSync.mensagem).slice(0, 80)}
              </span>
            )}
          </div>
        </Card>
      )}

      <Card className="p-0 overflow-hidden">
        <Table>
          <TableHeader>
            <TableRow>
              <SortHead k="produto" label="Product" sortKey={sortKey} sortDir={sortDir} onSort={toggleSort} />
              <SortHead k="quantidade" label="Qty" sortKey={sortKey} sortDir={sortDir} onSort={toggleSort} />
              <SortHead k="est_ready" label="Est Ready" sortKey={sortKey} sortDir={sortDir} onSort={toggleSort} />
              <SortHead k="est_entrega" label="ETA" sortKey={sortKey} sortDir={sortDir} onSort={toggleSort} />
              <SortHead k="numero_ordem" label="Order #" sortKey={sortKey} sortDir={sortDir} onSort={toggleSort} />
              <TableHead className="min-w-[190px]">Tracking</TableHead>
              <SortHead k="status" label="Status" sortKey={sortKey} sortDir={sortDir} onSort={toggleSort} />
              <TableHead className="text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading ? (
              <TableRow><TableCell colSpan={8} className="text-center py-8 text-muted-foreground">Loading…</TableCell></TableRow>
            ) : erro ? (
              <TableRow><TableCell colSpan={8} className="py-8 text-center">
                <p className="font-semibold text-destructive">Production could not be loaded — this is NOT an empty list.</p>
                <p className="mt-1 text-sm text-muted-foreground">{erro}</p>
                {/* Com `erro`, `rows` e vazio e NENHUM botao da tela esta na tela —
                    sem este Retry a unica saida do estado de erro seria F5. */}
                <Button variant="outline" size="sm" className="mt-3" onClick={() => { setLoading(true); load(); }}>Retry</Button>
              </TableCell></TableRow>
            ) : active.length === 0 ? (
              <TableRow><TableCell colSpan={8} className="text-center py-8 text-muted-foreground">Nothing active in production.</TableCell></TableRow>
            ) : active.map((r) => {
              const isReceiving = receiving?.id === r.id;
              return (
                <TableRow key={r.id} className={r.status === "a_caminho" ? "bg-blue-50/40 dark:bg-blue-950/10" : ""}>
                  <TableCell className="font-medium">{r.produtos?.nome ?? "—"}{r.produtos?.sku && <span className="text-xs text-muted-foreground"> ({r.produtos.sku})</span>}</TableCell>
                  <TableCell>{r.quantidade}</TableCell>
                  <TableCell>{r.est_ready ?? "—"}</TableCell>
                  {/* Selo quando o ETA veio do tracker (Container ZAP). Mostra a
                      diferenca entre "chegou" (arrival) e "vai chegar" — sem isto
                      o admin nao sabe se a data e estimativa ou fato consumado. */}
                  <TableCell>
                    <div className="flex items-center gap-1.5">
                      <span>{r.est_entrega ?? "—"}</span>
                      {r.eta_atualizado_em && (
                        <span
                          title={`From container tracking (${r.eta_fonte ?? "tracker"}) — ${fmtDT(r.eta_atualizado_em)}`}
                          className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                            r.eta_fonte === "arrival"
                              ? "bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-400"
                              : r.eta_fonte === "sheet"
                                ? "bg-muted text-muted-foreground"
                                : "bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-400"
                          }`}
                        >
                          {/* `sheet` = planilha do tracker (dado estatico, so preenche
                              vazio). Misturar com o rastreio ao vivo apagaria justamente
                              a distincao que faz a planilha nao sobrescrever ETA manual. */}
                          {r.eta_fonte === "arrival" ? "arrived" : r.eta_fonte === "sheet" ? "sheet" : "auto"}
                        </span>
                      )}
                    </div>
                  </TableCell>
                  {/* Container saiu desta coluna (duplicava o Tracking, que agora sincroniza
                      com o Container #). O dado continua no banco, no diálogo de edição e
                      na tabela de Received. */}
                  <TableCell className="text-sm">{r.numero_ordem ?? "—"}</TableCell>
                  <TableCell>
                    <div className="flex gap-1">
                      <Input className="h-8" placeholder="Tracking #" value={trackingEdit[r.id] ?? r.tracking ?? ""} onChange={(e) => setTrackingEdit((p) => ({ ...p, [r.id]: e.target.value }))} />
                      <Button size="sm" variant="outline" disabled={busy === r.id} onClick={() => saveTracking(r)}>Save</Button>
                    </div>
                  </TableCell>
                  <TableCell><StatusPill r={r} /></TableCell>
                  <TableCell className="text-right">
                    {isReceiving ? (
                      <div className="flex items-center gap-2 justify-end">
                        <Input type="number" min={0} className="h-8 w-20" value={recvQty} onChange={(e) => setRecvQty(e.target.value)} title="Received quantity" />
                        <Button size="sm" className="gap-1 bg-green-600 hover:bg-green-700 text-white" disabled={busy === r.id} onClick={() => checkIn(receiving!)}><Check className="h-4 w-4" /> Check in</Button>
                        <Button size="sm" variant="ghost" onClick={() => setReceiving(null)}>Cancel</Button>
                      </div>
                    ) : (
                      <div className="flex items-center gap-1 justify-end">
                        {r.status === "solicitado"
                          ? <Button size="sm" variant="outline" className="gap-1" disabled={busy === r.id} onClick={() => goOnTheWay(r)}><Truck className="h-4 w-4" /> On the way</Button>
                          : <Button size="sm" variant="ghost" className="text-xs text-muted-foreground" disabled={busy === r.id} onClick={() => setStatus(r, "solicitado")}>↩ Undo</Button>}
                        <Button size="sm" variant="outline" className="gap-1" onClick={() => startReceive(r)}><PackageCheck className="h-4 w-4" /> Receive</Button>
                        <Button size="icon" variant="ghost" className="h-8 w-8" title="Edit" onClick={() => openEdit(r)}><Pencil className="h-4 w-4" /></Button>
                        <Button size="icon" variant="ghost" className="h-8 w-8" title={r.notes ? "Notes (has content)" : "Add notes"} onClick={() => openNotes(r)}><StickyNote className={`h-4 w-4 ${r.notes ? "text-primary fill-primary/20" : ""}`} /></Button>
                        <Button size="icon" variant="ghost" className="h-8 w-8" title="Duplicate entry" disabled={busy === r.id} onClick={() => duplicate(r)}><Copy className="h-4 w-4" /></Button>
                        <Button size="icon" variant="ghost" className="h-8 w-8" title="Delete" onClick={() => remove(r)}><Trash2 className="h-4 w-4 text-destructive" /></Button>
                      </div>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </Card>

      {/* Log de Recebidos (colapsável) */}
      <Card className="mt-4 overflow-hidden">
        <button className="w-full flex items-center justify-between px-4 py-3 hover:bg-muted/30 transition-colors" onClick={() => setShowReceived((v) => !v)}>
          <span className="flex items-center gap-2 font-semibold text-green-700 dark:text-green-400">
            <PackageCheck className="h-4 w-4" /> Received log ({erro ? "—" : received.length})
          </span>
          {showReceived ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
        </button>
        {showReceived && (
          <Table>
            <TableHeader>
              <TableRow><TableHead>Product</TableHead><TableHead>Ordered → Received</TableHead><TableHead>Container</TableHead><TableHead>Received at</TableHead></TableRow>
            </TableHeader>
            <TableBody>
              {erro ? (
                // O painel de recebidos vinha do mesmo `rows`, que o `catch` zera.
                // Dizer "Nothing received yet." quando a leitura falhou e o proprio
                // defeito que esta leva veio consertar, so que no outro painel.
                <TableRow><TableCell colSpan={4} className="text-center py-6 text-destructive">Could not be loaded — this is NOT an empty log.</TableCell></TableRow>
              ) : received.length === 0 ? (
                <TableRow><TableCell colSpan={4} className="text-center py-6 text-muted-foreground">Nothing received yet.</TableCell></TableRow>
              ) : received.map((r) => (
                <TableRow key={r.id} className="bg-green-50/30 dark:bg-green-950/10">
                  <TableCell className="font-medium">{r.produtos?.nome ?? "—"}{r.produtos?.sku && <span className="text-xs text-muted-foreground"> ({r.produtos.sku})</span>}</TableCell>
                  <TableCell>{r.quantidade} → <b className={r.quantidade_recebida !== r.quantidade ? "text-amber-600" : "text-green-700"}>{r.quantidade_recebida ?? r.quantidade}</b></TableCell>
                  <TableCell className="text-sm">{r.numero_container ?? "—"}</TableCell>
                  <TableCell className="text-sm text-muted-foreground">{r.recebido_em ? fmtDT(r.recebido_em) : "—"}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Card>

      {/* Editar (inclui status — pra desfazer "on the way") */}
      <Dialog open={!!editRow} onOpenChange={(o) => !o && setEditRow(null)}>
        <DialogContent>
          <DialogHeader><DialogTitle>Edit production item</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <div>
              <Label>Product *</Label>
              <Select value={editForm.produto_id} onValueChange={(v) => setEditForm((f) => ({ ...f, produto_id: v }))}>
                <SelectTrigger className="h-11"><SelectValue placeholder="Choose product" /></SelectTrigger>
                <SelectContent className="max-h-[400px]">
                  {grouped.map((g) => (
                    <SelectGroup key={g.path}>
                      <SelectLabel className="text-primary font-bold text-sm uppercase bg-primary/10 px-2 py-1.5 my-1 rounded-sm">{g.path}</SelectLabel>
                      {g.prods.map((p) => <SelectItem key={p.id} value={p.id} className="py-2 pl-4">{p.nome}{p.sku && <span className="text-xs text-muted-foreground"> ({p.sku})</span>}</SelectItem>)}
                    </SelectGroup>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div><Label>Quantity *</Label><Input type="number" min={1} value={editForm.quantidade} onChange={(e) => setEditForm((f) => ({ ...f, quantidade: e.target.value }))} /></div>
              <div>
                <Label>Status</Label>
                <Select value={editForm.status} onValueChange={(v) => setEditForm((f) => ({ ...f, status: v }))}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="solicitado">Requested</SelectItem>
                    <SelectItem value="a_caminho">On the way</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div><Label>Est Ready</Label><Input type="date" value={editForm.est_ready} onChange={(e) => setEditForm((f) => ({ ...f, est_ready: e.target.value }))} /></div>
              <div><Label>ETA</Label><Input type="date" value={editForm.est_entrega} onChange={(e) => setEditForm((f) => ({ ...f, est_entrega: e.target.value }))} /></div>
              <div><Label>Order #</Label><Input value={editForm.numero_ordem} onChange={(e) => setEditForm((f) => ({ ...f, numero_ordem: e.target.value }))} /></div>
              <div><Label>Container #</Label><Input value={editForm.numero_container} onChange={(e) => setEditForm((f) => ({ ...f, numero_container: e.target.value }))} /></div>
            </div>
            <p className="text-xs text-muted-foreground">To mark as received (and add to inventory), use the green "Check in" on the list — not here.</p>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setEditRow(null)}>Cancel</Button>
            <Button disabled={!!busy} onClick={saveEdit}>Save changes</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Notes do item/container */}
      <Dialog open={!!notesRow} onOpenChange={(o) => !o && setNotesRow(null)}>
        <DialogContent>
          <DialogHeader><DialogTitle className="flex items-center gap-2"><StickyNote className="h-4 w-4" /> Notes — {notesRow?.produtos?.nome}{notesRow?.numero_container ? ` (container ${notesRow.numero_container})` : ""}</DialogTitle></DialogHeader>
          <Textarea rows={6} value={notesText} onChange={(e) => setNotesText(e.target.value)} placeholder="Write a note about this container/order…" />
          <DialogFooter>
            <Button variant="ghost" onClick={() => setNotesRow(null)}>Close</Button>
            <Button disabled={!!busy} onClick={saveNotes}>Save</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </AdminLayout>
  );
};

export default ProducaoStatus;
