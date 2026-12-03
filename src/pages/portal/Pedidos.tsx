import { useState, useEffect } from "react";
import { useNavigate } from "react-router-dom";
import { supabase } from "@/integrations/supabase/client";
import { escaparCelulaCSV } from "@/lib/export-csv";
import { useAuth } from "@/contexts/AuthContext";
import { useCart } from "@/contexts/CartContext";
import PortalLayout from "@/components/layouts/PortalLayout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ClipboardList, Download } from "lucide-react";
import { toast } from "sonner";
import { ORDER_STATUSES, statusLabel, statusBadge as statusBadgeClass } from "@/lib/orderStatuses";
import { formatOpcao } from "@/lib/variants";

import { getProductPrice } from "@/lib/pricing";
import { quantidadeDoReorder, descreverCorte } from "@/lib/quantidadeReorder";
import { paginasVisiveis, paginaValida } from "@/lib/paginacao";
const STATUS_OPTIONS = [{ value: "", label: "Please select..." }, ...ORDER_STATUSES];

const statusBadge = (status: string) => (
  <span className={`inline-flex items-center px-2.5 py-1 rounded text-xs font-semibold border ${statusBadgeClass(status)}`}>
    {statusLabel(status).toUpperCase()}
  </span>
);

// `true` = pode deixar a RLS escopar sozinha; `false` = a tela TEM que filtrar
// por `cliente_id`.
//
// So uma conta de CLIENTE pode confiar na RLS. Staff (admin/manager/warehouse) le
// TODOS os pedidos por `Admins can manage` / `Managers manage` / `Warehouse read`,
// e as rotas do portal nao exigem papel nenhum (`/portal/pedidos` em App.tsx e so
// `<ProtectedRoute>`). No "view as" o `AuthContext` finge `role = "cliente"`
// (`applyViewAsSession`) mas a sessao HTTP continua sendo a do ADMIN — por isso o
// segundo termo. Falha fechado: papel desconhecido -> filtra.
export const escoparPelaRls = (role: string | null | undefined, impersonatedId?: string | null) =>
  role === "cliente" && !impersonatedId;

// Limite do dia LOCAL, em ISO. `pedidos.created_at` e timestamptz e a tela exibe
// em hora LOCAL; um literal sem offset ("2026-08-28") e resolvido no fuso da
// SESSAO (UTC). A lista e o export TEM que usar a mesma conversao — enquanto
// divergiram, o CSV omitia pedidos que estavam visiveis na tela.
export const limiteDataISO = (dia: string, borda: "inicio" | "fim") =>
  new Date(`${dia}T${borda === "inicio" ? "00:00:00" : "23:59:59.999"}`).toISOString();

const PAGE_SIZE = 10;
// Teto do PostgREST (`db-max-rows`) no Supabase. Serve pra saber se o export
// veio truncado e avisar o cliente.
const EXPORT_CAP = 1000;

const Pedidos = () => {
  const { user, role, impersonatedCustomer } = useAuth();
  const { addItem } = useCart();
  const navigate = useNavigate();
  const rlsEscopa = escoparPelaRls(role, impersonatedCustomer?.id);
  const [clienteId, setClienteId] = useState<string | null>(null);
  const [pedidos, setPedidos] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  // Leitura FALHOU (rede/RLS/token) — diferente de "nao tem pedido". Sem isso a
  // tela AFIRMA "No orders found" e o cliente conclui que o historico dele sumiu.
  const [erroLeitura, setErroLeitura] = useState(false);
  const [page, setPage] = useState(1);
  // DERIVADO AQUI EM CIMA porque a BUSCA precisa dele, e nao so o render.
  //
  // Ter `paginaValida` so no render era COSMETICO nesta tela: a paginacao e do
  // SERVIDOR, a query usava `page` cru, e o clamp mexia apenas no destaque e nas
  // setas. Com `page` alem do fim o servidor devolvia vazio, nada disparava
  // refetch (`setPage` nunca era chamado) e a barra sumia pelo `totalPages > 1`.
  //
  // Caminho medido: staff na pagina 5 do historico do cliente A troca a
  // impersonacao para o cliente B, que tem 3 pedidos. O efeito refaz a leitura
  // (`clienteId` esta nas deps) mas NAO reseta `page` — o reset so existe em
  // `handleSearch`/`handleClear`. Busca em `range(40,49)`, vazio; `count = 3`,
  // `totalPages = 1`, barra desmonta: "No orders found" para um cliente que TEM
  // pedidos, sem botao de saida.
  //
  // Buscar por `pageOk` converge sozinho: a primeira leitura devolve o `count`
  // novo, `pageOk` cai para dentro da faixa e o efeito refaz uma vez.
  const totalPages = Math.ceil(total / PAGE_SIZE);
  const pageOk = paginaValida(page, totalPages);
  const [reordering, setReordering] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);

  // Filters
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [reference, setReference] = useState("");
  const [applied, setApplied] = useState({ fromDate: "", toDate: "", status: "", reference: "" });

  const fmtDate = (d: string) => {
    if (!d) return "-";
    const dt = new Date(d);
    return `${String(dt.getMonth() + 1).padStart(2, "0")}/${String(dt.getDate()).padStart(2, "0")}/${dt.getFullYear()} ${String(dt.getHours()).padStart(2, "0")}:${String(dt.getMinutes()).padStart(2, "0")}`;
  };
  // So `delivery_date`, que e DATA de calendario gravada a meia-noite UTC: lido
  // no fuso local, o cliente via a entrega um dia ANTES do combinado (e o CSV
  // que ele exporta saia com a mesma data errada).
  const fmtDateShort = (d: string) => {
    if (!d) return "-";
    const dt = new Date(d);
    return `${String(dt.getUTCMonth() + 1).padStart(2, "0")}/${String(dt.getUTCDate()).padStart(2, "0")}/${dt.getUTCFullYear()}`;
  };

  // Load cliente ID once
  useEffect(() => {
    const fetch = async () => {
      if (!user && !impersonatedCustomer) return;
      const q = impersonatedCustomer?.id
        ? supabase.from("clientes").select("id").eq("id", impersonatedCustomer.id).maybeSingle()
        : supabase.from("clientes").select("id").eq("user_id", user!.id).maybeSingle();
      const { data, error } = await q;
      // Falha aqui deixava `clienteId` nulo, o efeito abaixo nem consultava, e a
      // tela dizia "No orders found" — afirmacao sobre o cadastro do cliente
      // feita por causa de um erro de rede.
      if (error) { console.error(error); setErroLeitura(true); setLoading(false); return; }
      setErroLeitura(false);
      setClienteId(data?.id ?? null);
    };
    fetch();
  }, [user, impersonatedCustomer]);

  // Load orders
  useEffect(() => {
    if (!clienteId) { setLoading(false); return; }
    // GUARDA DE CANCELAMENTO. Dois cliques rapidos em paginas diferentes deixavam
    // duas leituras no ar, e a que chegasse por ULTIMO vencia: a tabela mostrava
    // as linhas da pagina 2 com o "3" destacado na paginacao. O padrao ja existe
    // em `Carrinho.tsx:145`.
    let cancelado = false;

    const fetchOrders = async () => {
      setLoading(true);
      // Sem `*`: `admin_notes` e campo de staff e ia junto para o navegador do
      // cliente. Estas sao as colunas que a lista realmente usa.
      let q = supabase.from("pedidos")
        .select("id, numero, status, total, quantidade_total, created_at, updated_at, delivery_date, po_number", { count: "exact" })
        // Desempate unico: OFFSET sem ordem estavel repete/pula linha entre
        // paginas — o cliente veria o mesmo pedido duas vezes, ou nenhuma.
        .order("created_at", { ascending: false })
        .order("id", { ascending: true })
        .range((pageOk - 1) * PAGE_SIZE, pageOk * PAGE_SIZE - 1);

      // QUAIS pedidos aparecem e decisao da RLS, nao desta tela. As policies
      // vivas em `pedidos` ja entregam: o pedido proprio (`Clients can read own`),
      // o do PAI quando `can_view_full_history` esta ligado (`Sub-customer reads
      // parent history`) e o do sub-usuario para o dono da conta (`Parent reads
      // sub-customer orders`). Fixar `cliente_id = o meu` aqui anulava as duas
      // ultimas — as flags do admin nao mudavam nada no portal.
      //
      // Fora da conta de cliente (impersonacao, staff) o filtro fica: ver
      // `escoparPelaRls`.
      if (!rlsEscopa) q = q.eq("cliente_id", clienteId);

      // `created_at` e timestamptz e a tela exibe em hora LOCAL; literal sem
      // offset e resolvido no fuso da sessao (UTC). Converter o limite do dia
      // local para ISO alinha filtro e exibicao — senao o cliente filtra "ate
      // hoje" e nao ve o pedido que acabou de fazer.
      if (applied.fromDate) q = q.gte("created_at", limiteDataISO(applied.fromDate, "inicio"));
      if (applied.toDate) q = q.lte("created_at", limiteDataISO(applied.toDate, "fim"));
      if (applied.status && applied.status !== "_all") q = q.eq("status", applied.status as any);
      if (applied.reference) q = q.ilike("po_number", `%${applied.reference}%`);

      const { data, count, error } = await q;
      // A leitura CANCELADA nao escreve nada — nem o resultado, nem o erro, nem o
      // `loading`. Escrever qualquer um deles faria a resposta velha mandar na
      // tela da nova.
      if (cancelado) return;
      // Erro nao pode virar lista vazia: "No orders found" e uma AFIRMACAO.
      if (error) {
        console.error(error);
        setErroLeitura(true);
        setPedidos([]); setTotal(0); setLoading(false);
        return;
      }
      setErroLeitura(false);
      setPedidos(data ?? []);
      setTotal(count ?? 0);
      setLoading(false);
    };
    fetchOrders();
    return () => { cancelado = true; };
  }, [clienteId, pageOk, applied, rlsEscopa]);

  const handleSearch = () => {
    setPage(1);
    setApplied({ fromDate, toDate, status: statusFilter, reference });
  };

  const handleClear = () => {
    setFromDate(""); setToDate(""); setStatusFilter(""); setReference("");
    setPage(1);
    setApplied({ fromDate: "", toDate: "", status: "", reference: "" });
  };

  const handleReorder = async (pedidoId: string) => {
    setReordering(pedidoId);
    const { data: itens, error: itensErr } = await supabase.from("pedido_itens").select("*").eq("pedido_id", pedidoId).order("created_at");
    // Falha de consulta virava "No items found" — diagnostico falso, e o cliente
    // conclui que o pedido dele esta vazio.
    if (itensErr) { console.error(itensErr); toast.error("Could not load the order items. Please try again."); setReordering(null); return; }
    if (!itens || itens.length === 0) { toast.error("No items found"); setReordering(null); return; }
    const productIds = itens.map((i: any) => i.produto_id);
    // A variante agora tem coluna própria (`pedido_itens.variante_id`). Sem isso o
    // re-order remontava o item só com `produto_id` e o cliente repetia o pedido
    // recebendo o produto errado (o tamanho/cor só existia no texto do nome).
    const variantIds = itens.map((i: any) => i.variante_id).filter(Boolean) as string[];

    // TUDO em lotes de 100 e com o erro CHECADO.
    //
    // Antes: `.in("id", productIds)` sem lote (mesmo problema de URL que motivou
    // o lote no catalogo), `{ data: prods }` sem `error` (falha ali esvaziava o
    // mapa, todo item caia no `continue`, e a funcao retornava sem toast), e a
    // checagem de variante cortada em 100 — ou seja, protegia so os 100
    // primeiros produtos e deixava o resto exatamente como estava. Buraco que eu
    // mesmo abri na rodada anterior.
    const emLotes = async <T,>(ids: string[], f: (lote: string[]) => any): Promise<T[] | null> => {
      const out: T[] = [];
      for (let i = 0; i < ids.length; i += 100) {
        const { data, error } = await f(ids.slice(i, i + 100));
        if (error) { console.error(error); return null; }
        out.push(...((data ?? []) as T[]));
      }
      return out;
    };

    const prods = await emLotes<any>(productIds as string[], (lote) => supabase.from("produtos")
      .select("id, preco, estoque_total, estoque_reservado, quantidade_minima, unidade_venda, imagem_url, status_produto")
      .in("id", lote));
    const vars = variantIds.length
      ? await emLotes<any>(variantIds, (lote) => supabase.from("produto_variantes")
          .select("id, produto_id, codigo, quantidade, estoque_reservado, imagem_url, valores_opcao, ativo").in("id", lote))
      : [];
    if (prods === null || vars === null) {
      toast.error("Could not load the products. Please try again.");
      setReordering(null);
      return;
    }
    const prodMap = new Map((prods ?? []).map((p: any) => [p.id, p]));
    const varMap = new Map((vars ?? []).map((v: any) => [v.id, v]));

    // Quais destes produtos TEM variante hoje. Pedido importado do B2BWave nao
    // guarda `variante_id`, entao sem esta consulta o "buy again" mandaria o
    // produto-pai (sem tamanho/cor, com o preco do pai) sem nenhum aviso.
    const idsProd = [...prodMap.keys()] as string[];
    const todasVariantes = await emLotes<any>(idsProd, (lote) => supabase
      .from("produto_variantes").select("produto_id").eq("ativo", true).in("produto_id", lote));
    // Falha aqui NAO pode virar "nenhum tem variante" — seria o pedido errado
    // outra vez. Aborta o re-order e avisa (e libera o botao).
    if (todasVariantes === null) {
      toast.error("Could not check product options. Please try again.");
      setReordering(null);
      return;
    }
    const produtosComVariante = new Set<string>(todasVariantes.map((r: any) => r.produto_id));
    let added = 0;
    const perdidos: string[] = [];
    const cortados: string[] = [];
    // `as any`: `variante_id` foi adicionada em 20260802130000 e os types gerados
    // do Supabase (src/integrations/supabase/types.ts) ainda não foram regerados
    // contra o schema novo. Sem o cast, o tsc reclama de coluna inexistente.
    for (const item of (itens as any[])) {
      const prod = prodMap.get(item.produto_id);
      if (!prod) continue;
      const v = item.variante_id ? varMap.get(item.variante_id) : null;
      // Variante apagada ou desativada desde o pedido original: não dá pra repetir
      // essa linha (adicionar sem variante mandaria o produto errado de novo).
      if (item.variante_id && (!v || v.ativo === false)) { perdidos.push(item.nome_produto); continue; }
      // Pedido IMPORTADO do B2BWave nao tem `variante_id` (o sync nunca grava).
      // Se o produto tem variante hoje, repetir a linha "sem variante" manda o
      // produto-pai, com o preco do pai — o mesmo pedido errado que a guarda
      // acima existe para evitar, pela outra ponta.
      if (!item.variante_id && (produtosComVariante?.has(item.produto_id) ?? false)) {
        perdidos.push(item.nome_produto); continue;
      }
      const dispProduto = (prod.estoque_total ?? 0) - (prod.estoque_reservado ?? 0);
      // Desconta o reservado da VARIANTE tambem — mesma razao do carrinho e do
      // checkout (ver `src/lib/stock.ts`): o banco decide por
      // `quantidade - estoque_reservado`.
      const dispVariante = v ? (v.quantidade ?? 0) - ((v as any).estoque_reservado ?? 0) : 0;
      const disponivel = v ? Math.min(dispProduto, dispVariante) : dispProduto;

      // PRECO DA TABELA DO CLIENTE, e nao o preco de balcao.
      //
      // Estava `prod.preco ?? item.preco_unitario` — o preco BASE. Quem tem
      // tabela de preco ou desconto por volume via no carrinho um valor MAIOR do
      // que vai pagar (o servidor recalcula no fechamento). Nao cobrava errado,
      // mas mostrava errado — e "o carrinho mente" e exatamente o que faz o
      // cliente desistir ou ligar reclamando.
      //
      // Falha aqui NAO impede o re-order: cai no preco base, que e o
      // comportamento de antes. O valor cobrado continua sendo o do servidor.
      let precoCliente = prod.preco ?? item.preco_unitario;
      try {
        const r = await getProductPrice({
          productId: item.produto_id,
          customerId: clienteId!,
          quantity: item.quantidade,
        });
        if (r?.price != null) precoCliente = r.price;
      } catch (e) {
        console.error("[re-order] preco do cliente falhou, usando o preco base", item.produto_id, e);
      }
      const quantidade = quantidadeDoReorder({
        pedida: item.quantidade, disponivel, minima: prod.quantidade_minima, statusProduto: prod.status_produto,
      });
      if (quantidade < item.quantidade) cortados.push(descreverCorte(item.nome_produto, item.quantidade, quantidade, disponivel));
      addItem({
        produto_id: item.produto_id,
        variante_id: item.variante_id ?? null,
        variante_label: v ? formatOpcao(v.valores_opcao) || v.codigo : null,
        nome: item.nome_produto,
        sku: v?.codigo || item.sku || "",
        preco: precoCliente,
        quantidade,
        unidade_venda: prod.unidade_venda ?? "UN",
        quantidade_minima: prod.quantidade_minima ?? 1,
        estoque_disponivel: disponivel, // estoque REAL (antes inflava p/ 99 e furava a validação)
        imagem_url: v?.imagem_url || prod.imagem_url || null,
      });
      added++;
    }
    if (added > 0) toast.success(`${added} item(s) added to cart`);
    if (cortados.length) toast.warning(cortados.join("; "));
    if (perdidos.length) {
      toast.error(`Not re-ordered (option no longer available): ${[...new Set(perdidos)].join(", ")}`);
    }
    if (added === 0) { setReordering(null); return; }
    navigate("/portal/carrinho");
    setReordering(null);
  };

  // Campo CSV com aspas: sem isso, um po_number/status com vírgula quebrava as colunas.
  const csvCell = (v: any) => {
    const s = v === null || v === undefined ? "" : String(v);
    // `escaparCelulaCSV`: o arquivo que o CLIENTE baixa tambem passa pelo Excel.
    return String(escaparCelulaCSV(s));
  };

  const handleExport = async () => {
    if (!clienteId || exporting) return;
    setExporting(true);
    try {
      // Antes exportava só a página atual (.range) — o botão diz "Export" e o
      // cliente achava que tinha baixado o histórico inteiro. Agora traz TODOS
      // os pedidos que casam com os filtros aplicados.
      let q = supabase.from("pedidos")
        .select("numero, created_at, delivery_date, total, quantidade_total, status")
        .order("created_at", { ascending: false });

      // MESMO escopo da lista — senao o arquivo sai diferente do que esta na tela.
      if (!rlsEscopa) q = q.eq("cliente_id", clienteId);

      // MESMA conversao de fuso da lista. Literal sem offset (`2026-08-28`) e
      // resolvido em UTC; a tela exibe em hora LOCAL. Sem converter, o export
      // cortava pedidos que estao visiveis na tela — o cliente baixa o arquivo e
      // falta a ultima compra do dia.
      if (applied.fromDate) q = q.gte("created_at", limiteDataISO(applied.fromDate, "inicio"));
      if (applied.toDate) q = q.lte("created_at", limiteDataISO(applied.toDate, "fim"));
      if (applied.status && applied.status !== "_all") q = q.eq("status", applied.status as any);
      if (applied.reference) q = q.ilike("po_number", `%${applied.reference}%`);

      const { data, error } = await q;
      if (error) { toast.error("Export failed"); return; }
      const linhas = data ?? [];
      if (linhas.length === 0) { toast.error("Nothing to export"); return; }

      const rows = [
        ["ID", "Date", "Delivery Date", "Total", "Quantity", "Status"],
        ...linhas.map((p: any) => [
          p.numero, fmtDate(p.created_at), fmtDateShort(p.delivery_date ?? ""),
          Number(p.total).toFixed(2), p.quantidade_total ?? "", statusLabel(p.status),
        ]),
      ];
      const csv = rows.map(r => r.map(csvCell).join(",")).join("\r\n");
      const url = URL.createObjectURL(new Blob(["﻿" + csv], { type: "text/csv;charset=utf-8;" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = "order-history.csv";
      a.click();
      // Revogar na hora cancelava o download em alguns navegadores (o blob morria
      // antes de a gravação começar).
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      // PostgREST corta em `db-max-rows` (1000 no Supabase). Se vier exatamente no
      // limite, o arquivo pode estar incompleto — avisa em vez de fingir que veio tudo.
      if (linhas.length >= EXPORT_CAP) {
        toast.warning(`Exported the ${linhas.length} most recent orders (limit). Narrow the date range to get the rest.`);
      } else {
        toast.success(`${linhas.length} order(s) exported`);
      }
    } finally {
      setExporting(false);
    }
  };

  // JANELA EM VOLTA DA PAGINA ATUAL, e nao as sete primeiras fixas — a regra
  // esta em `lib/paginacao.ts`, com teste, porque as tres telas do admin tinham
  // o mesmo defeito. Com `totalPages === 8` a pagina 8 nao ganhava botao nenhum
  // (o `if` exigia `> 8`); com 20, as paginas 8 a 18 tambem nao. So dava para
  // chegar clicando `>` varias vezes — e sem saber onde se esta indo parar.
  const pageNumbers = () => paginasVisiveis(pageOk, totalPages);

  return (
    <PortalLayout>
      {/* Breadcrumb */}
      <div className="mb-4 flex items-center gap-2 text-sm text-muted-foreground border-b pb-3">
        <button onClick={() => navigate("/portal")} className="hover:text-primary">Home</button>
        <span>|</span>
        <span className="text-foreground font-medium">Order history</span>
      </div>

      <div className="flex items-center justify-between mb-4">
        <h2 className="text-2xl font-bold">Order History</h2>
        <Button variant="outline" size="sm" className="gap-1" onClick={handleExport} disabled={exporting}>
          <Download className="h-4 w-4" /> {exporting ? "EXPORTING..." : "EXPORT"}
        </Button>
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-end gap-3 mb-4 p-3 bg-card rounded-lg border">
        <div>
          <p className="text-xs font-semibold text-muted-foreground uppercase mb-1">From Date</p>
          <Input type="date" className="h-8 w-36 text-sm" value={fromDate} onChange={e => setFromDate(e.target.value)} />
        </div>
        <div>
          <p className="text-xs font-semibold text-muted-foreground uppercase mb-1">To Date</p>
          <Input type="date" className="h-8 w-36 text-sm" value={toDate} onChange={e => setToDate(e.target.value)} />
        </div>
        <div>
          <p className="text-xs font-semibold text-muted-foreground uppercase mb-1">Status</p>
          <Select value={statusFilter} onValueChange={setStatusFilter}>
            <SelectTrigger className="h-8 w-44 text-sm"><SelectValue placeholder="Please select..." /></SelectTrigger>
            <SelectContent>
              {STATUS_OPTIONS.map(o => <SelectItem key={o.value} value={o.value || "_all"}>{o.label}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        <div>
          <p className="text-xs font-semibold text-muted-foreground uppercase mb-1">Reference</p>
          <Input className="h-8 w-32 text-sm" placeholder="#" value={reference} onChange={e => setReference(e.target.value)}
            onKeyDown={e => e.key === "Enter" && handleSearch()} />
        </div>
        <button onClick={handleClear} className="text-sm text-muted-foreground hover:text-foreground underline">CLEAR</button>
        <Button size="sm" onClick={handleSearch}>SEARCH</Button>
      </div>

      {/* Pagination top */}
      {totalPages > 1 && (
        <div className="flex items-center gap-1 mb-3">
          <button onClick={() => setPage(Math.max(1, pageOk - 1))} className="px-2 py-1 text-sm rounded hover:bg-muted">‹</button>
          {/* `key={n}`, e nao `key={i}`. Com a janela FIXA de antes, indice e numero
              eram a mesma coisa e o indice servia. Com a janela deslizante o
              indice 5 e "6" antes do clique e "7" depois: por chave de indice o
              React reaproveita o MESMO nó do DOM e so troca o rotulo, entao o
              foco fica no botao que agora diz "7". Quem clicou com o teclado e
              apertou Enter de novo (a tela busca no servidor e mostra spinner —
              "nao aconteceu nada, aperto de novo" e o reflexo normal) ia parar na
              pagina errada. Verificado em DOM real, nao por leitura. */}
          {pageNumbers().map((n, i) =>
            n === "..." ? (
              <span key={`e${i}`} className="px-2 py-1 text-sm text-muted-foreground">...</span>
            ) : (
              <button
                key={n}
                onClick={() => setPage(Number(n))}
                className={`px-2.5 py-1 text-sm rounded ${pageOk === n ? "bg-primary text-primary-foreground" : "hover:bg-muted"}`}
              >{n}</button>
            )
          )}
          <button onClick={() => setPage(Math.min(totalPages, pageOk + 1))} className="px-2 py-1 text-sm rounded hover:bg-muted">›</button>
        </div>
      )}

      {/* Table */}
      {loading ? (
        <div className="flex justify-center py-20"><div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" /></div>
      ) : pedidos.length === 0 ? (
        <div className="flex flex-col items-center py-16">
          <ClipboardList className="mb-4 h-12 w-12 text-muted-foreground/30" />
          {erroLeitura ? (
            <>
              <p className="text-destructive">Could not load your orders. Please try again.</p>
              <Button size="sm" variant="outline" className="mt-3" onClick={() => window.location.reload()}>RETRY</Button>
            </>
          ) : (
            <p className="text-muted-foreground">No orders found.</p>
          )}
        </div>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-border bg-card">
          <table className="w-full text-sm">
            <thead className="border-b border-border">
              <tr>
                {["ID", "DATE", "DELIVERY DATE", "TOTAL", "QUANTITY", "STATUS", "LAST UPDATE", ""].map(h => (
                  <th key={h} className="px-4 py-3 text-left text-xs font-semibold text-muted-foreground uppercase tracking-wider whitespace-nowrap">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {pedidos.map(p => (
                <tr key={p.id} className="hover:bg-muted/30 transition-colors">
                  <td className="px-4 py-3 font-medium">{p.numero}</td>
                  <td className="px-4 py-3 text-muted-foreground whitespace-nowrap">{fmtDate(p.created_at)}</td>
                  <td className="px-4 py-3 text-muted-foreground whitespace-nowrap">{fmtDateShort(p.delivery_date ?? "")}</td>
                  <td className="px-4 py-3 font-medium">${Number(p.total).toFixed(2)}</td>
                  <td className="px-4 py-3">{p.quantidade_total ?? "-"}</td>
                  <td className="px-4 py-3">{statusBadge(p.status)}</td>
                  <td className="px-4 py-3 text-muted-foreground whitespace-nowrap">{fmtDate(p.updated_at ?? p.created_at)}</td>
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-2">
                      <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => navigate(`/portal/pedidos/${p.id}`)}>
                        VIEW
                      </Button>
                      <Button
                        size="sm"
                        className="h-7 text-xs bg-slate-700 hover:bg-slate-600 text-white"
                        disabled={reordering === p.id}
                        onClick={() => handleReorder(p.id)}
                      >
                        {reordering === p.id ? "..." : "RE-ORDER"}
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Pagination bottom */}
      {totalPages > 1 && (
        <div className="flex items-center gap-1 mt-3">
          <button onClick={() => setPage(Math.max(1, pageOk - 1))} className="px-2 py-1 text-sm rounded hover:bg-muted">‹</button>
          {/* `key={n}`, e nao `key={i}`. Com a janela FIXA de antes, indice e numero
              eram a mesma coisa e o indice servia. Com a janela deslizante o
              indice 5 e "6" antes do clique e "7" depois: por chave de indice o
              React reaproveita o MESMO nó do DOM e so troca o rotulo, entao o
              foco fica no botao que agora diz "7". Quem clicou com o teclado e
              apertou Enter de novo (a tela busca no servidor e mostra spinner —
              "nao aconteceu nada, aperto de novo" e o reflexo normal) ia parar na
              pagina errada. Verificado em DOM real, nao por leitura. */}
          {pageNumbers().map((n, i) =>
            n === "..." ? (
              <span key={`e${i}`} className="px-2 py-1 text-sm text-muted-foreground">...</span>
            ) : (
              <button
                key={n}
                onClick={() => setPage(Number(n))}
                className={`px-2.5 py-1 text-sm rounded ${pageOk === n ? "bg-primary text-primary-foreground" : "hover:bg-muted"}`}
              >{n}</button>
            )
          )}
          <button onClick={() => setPage(Math.min(totalPages, pageOk + 1))} className="px-2 py-1 text-sm rounded hover:bg-muted">›</button>
        </div>
      )}
    </PortalLayout>
  );
};

export default Pedidos;
