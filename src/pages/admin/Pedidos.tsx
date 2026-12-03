import { useState, useEffect, useCallback } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { supabase } from "@/integrations/supabase/client";
import { paginasVisiveis, paginaValida } from "@/lib/paginacao";
import { escaparCelulaCSV } from "@/lib/export-csv";
import { fetchAllRows } from "@/lib/fetchAllRows";
import { descendantIds } from "@/lib/categoryTree";
import AdminLayout from "@/components/layouts/AdminLayout";
import { Input } from "@/components/ui/input";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Plus, ChevronLeft, ChevronRight, Pencil, X, Download } from "lucide-react";
import { toast } from "sonner";
import { ORDER_STATUSES, statusLabel, statusBadge, canonicalStatus } from "@/lib/orderStatuses";
import { categoryTreeOptions } from "@/lib/categoryTree";
import { liberaCobrancaCancelada } from "@/lib/liberaCobrancaCancelada";
import { nadaFoiEscrito } from "@/lib/linhaAfetada";

// Os 7 status do B2BWave (fonte única).
const statusOptions = ORDER_STATUSES;

const PAGE_SIZE = 25;

const emptyFilters = {
  fromDeliveryDate: "",
  toDeliveryDate: "",
  fromDate: "",
  toDate: "",
  status: "",
  containsProductSku: "",
  category: "",
  paymentOption: "",
  isPaid: "",
  shippingOption: "",
  id: "",
  company: "",
  fullName: "",
  phone: "",
  email: "",
  country: "",
  state: "",
  purchaseOrder: "",
  salesRep: "",
  submittedBy: "",
  withBackorderedItems: "",
  productSku: "",
  // Vem SO da URL (`?customer=<id>`, botao "View all orders" da ficha do
  // cliente). Sem isto o botao abria a lista inteira e o admin lia os pedidos
  // de todo mundo como se fossem daquele cliente.
  clienteId: "",
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// O Dashboard linka pra ca com o filtro ja aplicado (`?from=&to=&status=`).
// A URL so SEMEIA o estado inicial: param invalido/desconhecido e ignorado em
// silencio (tela normal, nao tela vazia).
// Checagem ida-e-volta, e nao regex + `Date.parse`: `Date.parse("2026-02-30")`
// NAO rejeita, ele TRANSBORDA pra 2026-03-02. Como so volta identico o que ja
// era YYYY-MM-DD valido, isto tambem dispensa a regex de formato.
const dataOuNada = (v: string | null) => {
  if (!v) return undefined;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v ? v : undefined;
};

export const filtrosDaUrl = (params: URLSearchParams): Partial<typeof emptyFilters> => {
  const from = dataOuNada(params.get("from"));
  const to = dataOuNada(params.get("to"));
  const status = params.get("status");
  const cliente = params.get("customer");
  return {
    ...(from ? { fromDate: from } : {}),
    ...(to ? { toDate: to } : {}),
    ...(status && statusOptions.some((s) => s.value === status) ? { status } : {}),
    // minusculo: o Postgres emite uuid em minusculas e a comparacao e exata —
    // um link com o id em maiusculas passava na validacao e dava lista vazia.
    ...(cliente && UUID.test(cliente) ? { clienteId: cliente.toLowerCase() } : {}),
  };
};

const AdminPedidos = () => {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [pedidos, setPedidos] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  // Inicializador preguicoso no primeiro render; o efeito abaixo so re-semeia
  // quando a URL MUDA, nunca a cada re-render (isso apagaria o que o usuario
  // acabou de escolher).
  const [filters, setFilters] = useState(() => ({ ...emptyFilters, ...filtrosDaUrl(searchParams) }));
  // Re-semeia QUANDO A URL MUDA (o router nao remonta a tela se so a query muda):
  // sem isto, quem entrava pelo link do painel e depois clicava "Orders" no menu
  // continuava com o periodo filtrado, com a URL ja limpa. Filtro digitado a mao
  // nao mexe na URL, entao nao e apagado por isto.
  const urlDosFiltros = searchParams.toString();
  useEffect(() => {
    setFilters({ ...emptyFilters, ...filtrosDaUrl(new URLSearchParams(urlDosFiltros)) });
  }, [urlDosFiltros]);
  // Nome do cliente filtrado, lido da ficha e NAO dos pedidos carregados: cliente
  // sem pedido nenhum (o caso mais comum de clicar em "View all orders") nao tem
  // de onde tirar o nome, e o chip dizia so "selected".
  const [nomeDoFiltro, setNomeDoFiltro] = useState("");
  useEffect(() => {
    if (!filters.clienteId) { setNomeDoFiltro(""); return; }
    let vigente = true;
    supabase.from("clientes").select("nome, empresa").eq("id", filters.clienteId).maybeSingle()
      .then(({ data }) => {
        if (vigente) setNomeDoFiltro((data as any)?.empresa || (data as any)?.nome || "not found");
      });
    return () => { vigente = false; };
  }, [filters.clienteId]);
  const [categories, setCategories] = useState<any[]>([]);
  const [paymentOpts, setPaymentOpts] = useState<any[]>([]);
  const [shippingOpts, setShippingOpts] = useState<any[]>([]);
  const [reps, setReps] = useState<any[]>([]);
  // produto_id -> categoria_id, pro filtro de categoria (que inclui subcategorias).
  const [prodCategoria, setProdCategoria] = useState<Record<string, string | null>>({});

  const fetchData = useCallback(async () => {
    try {
      // `fetchAllRows` (já usado nos 13 relatórios): o PostgREST corta em 1000
      // linhas SEM erro. Como a paginação desta tela é toda no navegador, acima
      // de 1000 pedidos os MAIS ANTIGOS sumiam da lista, da busca, do contador de
      // páginas e do Export — sem nenhum aviso. A base já tem ~884 pedidos.
      const [orderList, cats, payOpts, shipOpts, repData] = await Promise.all([
        fetchAllRows((f, t) => supabase.from("pedidos")
          // `parent_customer_id`: pedido feito por SUB-LOGIN e gravado com o id do
          // funcionario, mas e pedido DA EMPRESA (a propria RLS deixa o pai ler).
          // Sem ele, filtrar pela empresa escondia os pedidos dos funcionarios.
          .select("*, clientes(nome, empresa, email, telefone, parent_customer_id)")
          .order("created_at", { ascending: false }).order("id", { ascending: true }).range(f, t)),
        fetchAllRows((f, t) => supabase.from("categorias").select("id, nome, parent_id, ordem").eq("ativo", true).order("nome").order("id", { ascending: true }).range(f, t)),
        fetchAllRows((f, t) => supabase.from("payment_options").select("id, nome").eq("ativo", true).order("ordem").order("id", { ascending: true }).range(f, t)),
        fetchAllRows((f, t) => supabase.from("shipping_options").select("id, nome").eq("ativo", true).order("ordem").order("id", { ascending: true }).range(f, t)),
        fetchAllRows((f, t) => supabase.from("representantes").select("id, nome").eq("ativo", true).order("nome").order("id", { ascending: true }).range(f, t)),
      ]);

      // Quantidade e SKUs reais por pedido. Antes o lote era de 200 pedidos com a
      // query SEM paginar: 200 pedidos × 6 itens estoura as 1000 linhas e o
      // "Total Quantity" saía menor que o real. Agora pagina de verdade, e de
      // quebra traz `sku`/`backorder` pros filtros que não funcionavam.
      if (orderList.length > 0) {
        const ids = orderList.map((o: any) => o.id);
        const qtyMap: Record<string, number> = {};
        const skuMap: Record<string, string[]> = {};
        const prodMap: Record<string, string[]> = {};
        const backorderIds = new Set<string>();
        for (let i = 0; i < ids.length; i += 200) {
          const batch = ids.slice(i, i + 200);
          const items = await fetchAllRows<any>((f, t) => supabase
            .from("pedido_itens")
            .select("id, pedido_id, produto_id, quantidade, sku, backorder")
            .in("pedido_id", batch).order("id", { ascending: true }).range(f, t) as any);
          items.forEach((it: any) => {
            qtyMap[it.pedido_id] = (qtyMap[it.pedido_id] ?? 0) + (it.quantidade ?? 0);
            if (it.sku) (skuMap[it.pedido_id] ??= []).push(String(it.sku).toLowerCase());
            if (it.produto_id) (prodMap[it.pedido_id] ??= []).push(it.produto_id);
            if (it.backorder) backorderIds.add(it.pedido_id);
          });
        }
        orderList.forEach((o: any) => {
          o._real_qty = qtyMap[o.id] ?? 0;
          o._skus = skuMap[o.id] ?? [];
          o._produtos = prodMap[o.id] ?? [];
          o._has_backorder = backorderIds.has(o.id);
        });
      }

      // Categoria de cada produto, pro filtro por categoria (que inclui as
      // subcategorias, igual ao portal).
      const prods = await fetchAllRows<any>((f, t) =>
        supabase.from("produtos").select("id, categoria_id").order("id", { ascending: true }).range(f, t) as any);
      setProdCategoria(Object.fromEntries(prods.map((p: any) => [p.id, p.categoria_id])));

      setPedidos(orderList);
      setCategories(cats as any[]);
      setPaymentOpts(payOpts as any[]);
      setShippingOpts(shipOpts as any[]);
      setReps(repData as any[]);
    } catch (e: any) {
      // Antes o erro era ignorado: a tela mostrava "No orders found" com cara de
      // banco vazio, sem nada no console pro dono ver.
      console.error(e);
      toast.error("Could not load orders. Please try again.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  const handleStatusChange = async (pedidoId: string, newStatus: string) => {
    // Concluir/desconcluir MEXE NO ESTOQUE (trigger fn_adjust_stock_on_order_status).
    // Este select fica dentro da LINHA da tabela, então é fácil errar de pedido —
    // e a baixa é imediata. Confirma antes.
    const atual = pedidos.find((p) => p.id === pedidoId);
    const virandoDone = canonicalStatus(newStatus) === "complete";
    const saindoDeDone = canonicalStatus(atual?.status ?? "") === "complete";
    if (virandoDone || saindoDeDone) {
      const numero = atual?.numero ?? "";
      const msg = virandoDone
        ? `Mark order #${numero} as Complete? This deducts the ordered quantities from stock.`
        : `Move order #${numero} out of Complete? This puts the ordered quantities back into stock.`;
      if (!confirm(msg)) return;
    }
    // `.select("id")`: sob RLS a recusa nao traz `error`, so zero linhas.
    const { data: changed, error } = await supabase.from("pedidos").update({ status: newStatus as any }).eq("id", pedidoId).select("id");
    if (error || nadaFoiEscrito(changed, error)) {
      toast.error("Error updating status: " + (error?.message ?? "nothing was changed (no permission, or the order no longer exists)."));
      fetchData();
      return;
    }
    setPedidos((prev) => prev.map((p) => p.id === pedidoId ? { ...p, status: newStatus } : p));
    toast.success("Status updated");
    void liberaCobrancaCancelada(pedidoId, newStatus);
  };

  const fmt = (v: number) => `$ ${Number(v).toFixed(2)}`;
  const fmtDate = (d: string) => new Date(d).toLocaleDateString("en-US", { month: "2-digit", day: "2-digit", year: "numeric" });
  // `delivery_date` e DATA de calendario gravada a meia-noite UTC (o `<input
  // type="date">` de OrderDetail). Formatar no fuso local mostrava o DIA
  // ANTERIOR a oeste de Greenwich — e a coluna discordava do filtro ao lado,
  // que ja compara em UTC. `created_at` e INSTANTE e continua local.
  const fmtEntrega = (d: string) => new Date(d).toLocaleDateString("en-US", { month: "2-digit", day: "2-digit", year: "numeric", timeZone: "UTC" });

  const setFilter = (key: string, value: string) => setFilters((f) => ({ ...f, [key]: value }));
  const clearFilters = () => setFilters({ ...emptyFilters });

  const handleExport = () => {
    // `escaparCelulaCSV`: aspas resolvem virgula, NAO resolvem formula — o Excel
    // tira as aspas e avalia a celula. Campos gravaveis pelo cliente saem aqui.
    const esc = escaparCelulaCSV;
    const rows = [
      ["Order", "Company", "Name", "Email", "PO", "Status", "Total", "Created"],
      ...filtered.map((p) => [
        p.numero, p.clientes?.empresa, p.clientes?.nome, p.clientes?.email,
        p.po_number, p.status, Number(p.total ?? 0).toFixed(2), fmtDate(p.created_at),
      ]),
    ];
    const csv = rows.map((r) => r.map(esc).join(",")).join("\n");
    const a = document.createElement("a");
    a.href = "data:text/csv;charset=utf-8," + encodeURIComponent(csv);
    a.download = "orders.csv";
    a.click();
  };

  const filtered = pedidos.filter((p) => {
    const f = filters;
    if (f.id && !String(p.numero).includes(f.id)) return false;
    if (f.company && !(p.clientes?.empresa ?? "").toLowerCase().includes(f.company.toLowerCase())) return false;
    if (f.fullName && !(p.clientes?.nome ?? "").toLowerCase().includes(f.fullName.toLowerCase())) return false;
    if (f.phone && !(p.clientes?.telefone ?? "").includes(f.phone)) return false;
    if (f.email && !(p.clientes?.email ?? "").toLowerCase().includes(f.email.toLowerCase())) return false;
    if (f.purchaseOrder && !(p.po_number ?? "").toLowerCase().includes(f.purchaseOrder.toLowerCase())) return false;
    if (f.clienteId && p.cliente_id !== f.clienteId && p.clientes?.parent_customer_id !== f.clienteId) return false;
    if (f.status && canonicalStatus(p.status) !== f.status) return false;
    // "T00:00:00" e o que torna a borda LOCAL. `new Date("2026-09-01")` (so data)
    // e meia-noite UTC pela especificacao, entao pedido da noite do dia anterior
    // entrava aqui e nao no card do painel que linka para esta lista — e a linha
    // do `toDate` logo abaixo ja era local, a tela discordava de si mesma.
    // `delivery_date` (linhas seguintes) e DATA gravada em UTC: continua sem sufixo.
    if (f.fromDate && new Date(p.created_at) < new Date(f.fromDate + "T00:00:00")) return false;
    if (f.toDate && new Date(p.created_at) > new Date(f.toDate + "T23:59:59")) return false;
    if (f.fromDeliveryDate && (!p.delivery_date || new Date(p.delivery_date) < new Date(f.fromDeliveryDate))) return false;
    // `Z`: `delivery_date` e DATA gravada a meia-noite UTC (o resto do app a le
    // com `timeZone: "UTC"`). Sem o `Z` a borda virava 23:59:59 LOCAL — em fuso
    // a oeste isso e madrugada do dia SEGUINTE, e filtrar "ate 22" trazia as
    // entregas do dia 23.
    if (f.toDeliveryDate && (!p.delivery_date || new Date(p.delivery_date) > new Date(f.toDeliveryDate + "T23:59:59.999Z"))) return false;
    if (f.shippingOption && p.shipping_option_id !== f.shippingOption) return false;
    if (f.paymentOption && p.payment_option_id !== f.paymentOption) return false;
    if (f.state && !(p.clientes?.estado ?? "").toLowerCase().includes(f.state.toLowerCase())) return false;
    if (f.country && f.country !== "__all__" && !(p.clientes?.pais ?? "").toLowerCase().includes(f.country.toLowerCase())) return false;

    // ===== FILTROS QUE APARECIAM NA TELA E NÃO FILTRAVAM NADA =====
    // Estavam renderizados mas não entravam neste `filtered`. Pior que não existir:
    // o admin selecionava "Is paid? No", via a lista igual e tirava conclusão
    // errada — e o Export come este mesmo `filtered`, então o CSV saía junto.
    if (f.isPaid === "yes" && !p.is_paid) return false;
    if (f.isPaid === "no" && p.is_paid) return false;
    if (f.withBackorderedItems === "yes" && !p._has_backorder) return false;
    if (f.withBackorderedItems === "no" && p._has_backorder) return false;
    const skus: string[] = p._skus ?? [];
    if (f.productSku && !skus.some((s) => s === f.productSku.trim().toLowerCase())) return false;
    if (f.containsProductSku && !skus.some((s) => s.includes(f.containsProductSku.trim().toLowerCase()))) return false;
    if (f.category) {
      // Inclui as SUBCATEGORIAS, igual ao portal (`Catalogo.tsx` usa `descendantIds`).
      // Sem isso, escolher a categoria-pai devolvia quase nada.
      const alvo = new Set(descendantIds(categories as any, f.category));
      const temNaCategoria = (p._produtos ?? []).some((pid: string) => {
        const cat = prodCategoria[pid];
        return cat && alvo.has(cat);
      });
      if (!temNaCategoria) return false;
    }
    return true;
  });

  const totalPages = Math.ceil(filtered.length / PAGE_SIZE);
  // `paginaValida`: apagar/desativar a unica linha da ultima pagina reduz
  // `totalPages`, a barra inteira desmonta (esta sob `totalPages > 1`) e a fatia
  // fica vazia — beco sem saida, so F5. Ver `paginacao.ts` e o teste que EXECUTA.
  const pageOk = paginaValida(page, totalPages);
  const paginated = filtered.slice((pageOk - 1) * PAGE_SIZE, pageOk * PAGE_SIZE);

  useEffect(() => {
    setPage(1);
  }, [filters]);

  const toggleAll = () => {
    if (selected.size === paginated.length) setSelected(new Set());
    else setSelected(new Set(paginated.map((p) => p.id)));
  };

  const toggleOne = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const getStatusLabel = (status: string) => statusLabel(status);

  return (
    <AdminLayout>
      <h2 className="font-display text-2xl font-semibold mb-4">Orders</h2>

      <Card className="mb-4 p-4 bg-card/80 backdrop-blur-sm">
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3 text-sm">
          <div><Label className="text-xs text-primary">From delivery date</Label><Input type="date" value={filters.fromDeliveryDate} onChange={(e) => setFilter("fromDeliveryDate", e.target.value)} className="h-8" /></div>
          <div><Label className="text-xs text-primary">To delivery date</Label><Input type="date" value={filters.toDeliveryDate} onChange={(e) => setFilter("toDeliveryDate", e.target.value)} className="h-8" /></div>
          <div><Label className="text-xs text-primary">From Date</Label><Input type="date" value={filters.fromDate} onChange={(e) => setFilter("fromDate", e.target.value)} className="h-8" /></div>
          <div><Label className="text-xs text-primary">To Date</Label><Input type="date" value={filters.toDate} onChange={(e) => setFilter("toDate", e.target.value)} className="h-8" /></div>
          <div>
            <Label className="text-xs text-primary">Status</Label>
            <Select value={filters.status || "__all__"} onValueChange={(v) => setFilter("status", v === "__all__" ? "" : v)}>
              <SelectTrigger className="h-8"><SelectValue placeholder="Please select..." /></SelectTrigger>
              <SelectContent>
                <SelectItem value="__all__">Please select...</SelectItem>
                {statusOptions.map((s) => <SelectItem key={s.value} value={s.value}>{s.label}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div><Label className="text-xs text-primary">Contains product SKU</Label><Input value={filters.containsProductSku} onChange={(e) => setFilter("containsProductSku", e.target.value)} className="h-8" /></div>
        </div>

        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-3 text-sm mt-3">
          <div>
            <Label className="text-xs text-primary">Category</Label>
            <Select value={filters.category || "__all__"} onValueChange={(v) => setFilter("category", v === "__all__" ? "" : v)}>
              <SelectTrigger className="h-8"><SelectValue placeholder="Choose category" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="__all__">Choose category</SelectItem>
                {categoryTreeOptions(categories).map((c) => <SelectItem key={c.id} value={c.id}>{c.label}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div>
            <Label className="text-xs text-primary">Payment option</Label>
            <Select value={filters.paymentOption || "__all__"} onValueChange={(v) => setFilter("paymentOption", v === "__all__" ? "" : v)}>
              <SelectTrigger className="h-8"><SelectValue placeholder="Please select..." /></SelectTrigger>
              <SelectContent>
                <SelectItem value="__all__">Please select...</SelectItem>
                {paymentOpts.map((p) => <SelectItem key={p.id} value={p.id}>{p.nome}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div>
            <Label className="text-xs text-primary">Is paid?</Label>
            <Select value={filters.isPaid || "__all__"} onValueChange={(v) => setFilter("isPaid", v === "__all__" ? "" : v)}>
              <SelectTrigger className="h-8"><SelectValue placeholder="All" /></SelectTrigger>
              <SelectContent><SelectItem value="__all__">All</SelectItem><SelectItem value="yes">Yes</SelectItem><SelectItem value="no">No</SelectItem></SelectContent>
            </Select>
          </div>
          <div>
            <Label className="text-xs text-primary">Shipping option</Label>
            <Select value={filters.shippingOption || "__all__"} onValueChange={(v) => setFilter("shippingOption", v === "__all__" ? "" : v)}>
              <SelectTrigger className="h-8"><SelectValue placeholder="Please select..." /></SelectTrigger>
              <SelectContent>
                <SelectItem value="__all__">Please select...</SelectItem>
                {shippingOpts.map((s) => <SelectItem key={s.id} value={s.id}>{s.nome}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
        </div>

        {/* 8 campos em grid de 4 colunas = 2 fileiras cheias (sem buracos — os filtros
            Phone/Email/Country/Sales Rep/Submitted By foram removidos a pedido). */}
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-3 text-sm mt-3">
          <div><Label className="text-xs text-primary">Id</Label><Input value={filters.id} onChange={(e) => setFilter("id", e.target.value)} className="h-8" /></div>
          <div><Label className="text-xs text-primary">Company</Label><Input value={filters.company} onChange={(e) => setFilter("company", e.target.value)} className="h-8" /></div>
          <div><Label className="text-xs text-primary">Full Name</Label><Input value={filters.fullName} onChange={(e) => setFilter("fullName", e.target.value)} className="h-8" /></div>
          <div><Label className="text-xs text-primary">State</Label><Input value={filters.state} onChange={(e) => setFilter("state", e.target.value)} className="h-8" /></div>
          <div><Label className="text-xs text-primary">Purchase order</Label><Input value={filters.purchaseOrder} onChange={(e) => setFilter("purchaseOrder", e.target.value)} className="h-8" /></div>
          {/* "Has Invoice?" REMOVIDO: não existe dado de nota por pedido. O único
              campo de invoice é `configuracoes.enable_invoice`, que é global do
              sistema. O controle estava na tela sem nunca filtrar nada — não era
              filtro esquecido, era filtro impossível. Se um dia existir
              `pedidos.invoice_*`, é aqui que ele volta. */}
          <div>
            <Label className="text-xs text-primary">With backordered items</Label>
            <Select value={filters.withBackorderedItems || "__all__"} onValueChange={(v) => setFilter("withBackorderedItems", v === "__all__" ? "" : v)}>
              <SelectTrigger className="h-8"><SelectValue placeholder="All" /></SelectTrigger>
              <SelectContent><SelectItem value="__all__">All</SelectItem><SelectItem value="yes">Yes</SelectItem><SelectItem value="no">No</SelectItem></SelectContent>
            </Select>
          </div>
          <div><Label className="text-xs text-primary">Product SKU</Label><Input value={filters.productSku} onChange={(e) => setFilter("productSku", e.target.value)} className="h-8" /></div>
        </div>

        <div className="flex items-center gap-2 mt-4">
          <Button variant="outline" size="sm" onClick={clearFilters} className="gap-1"><X className="h-3 w-3" /> Clear</Button>
          {/* O filtro por cliente vem da URL e nao tem campo proprio: sem este
              aviso a lista pareceria conter TODOS os pedidos do sistema. */}
          {filters.clienteId && (
            <span className="flex items-center gap-1 rounded-full bg-primary/10 px-2 py-1 text-xs text-primary">
              Customer: {nomeDoFiltro || "…"}
              <button type="button" aria-label="Clear customer filter" onClick={() => setFilter("clienteId", "")}>
                <X className="h-3 w-3" />
              </button>
            </span>
          )}
        </div>
      </Card>

      <div className="flex items-center justify-between mb-3">
        <Button onClick={() => navigate("/admin/orders/new")} className="gap-1 bg-green-600 hover:bg-green-700"><Plus className="h-4 w-4" /> Create Order</Button>
        <Button variant="outline" size="sm" className="gap-1" onClick={handleExport}><Download className="h-4 w-4" /> Export</Button>
      </div>

      {!loading && totalPages > 1 && (
        <div className="flex items-center gap-1 mb-3">
          <Button variant="outline" size="icon" className="h-7 w-7" disabled={pageOk <= 1} onClick={() => setPage(pageOk - 1)}><ChevronLeft className="h-3 w-3" /></Button>
          {/* `paginasVisiveis` no lugar da janela fixa. A antiga mostrava sempre
              `1..7` mais as duas ultimas: com 20 paginas, as paginas 8 a 18 nao
              tinham botao. E o item rotulado `...` era um Button que levava para
              `totalPages - 1` — clicar nas reticencias jogava o admin na
              penultima pagina sem avisar. Agora `...` e texto. */}
          {paginasVisiveis(pageOk, totalPages).map((n, i) =>
            n === "..." ? (
              <span key={`e${i}`} className="px-1 text-xs text-muted-foreground select-none">...</span>
            ) : (
              <Button key={n} variant={pageOk === n ? "default" : "outline"} size="icon" className="h-7 w-7 text-xs" onClick={() => setPage(n)}>{n}</Button>
            ),
          )}
          <Button variant="outline" size="icon" className="h-7 w-7" disabled={pageOk >= totalPages} onClick={() => setPage(pageOk + 1)}><ChevronRight className="h-3 w-3" /></Button>
        </div>
      )}

      {loading ? (
        <div className="flex justify-center py-20"><div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" /></div>
      ) : (
        <Card className="bg-card/80 backdrop-blur-sm">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-10"><Checkbox checked={paginated.length > 0 && selected.size === paginated.length} onCheckedChange={toggleAll} /></TableHead>
                <TableHead>Id</TableHead>
                <TableHead>Date ▼</TableHead>
                <TableHead>Delivery date</TableHead>
                <TableHead>Customer</TableHead>
                <TableHead>PO</TableHead>
                <TableHead>E-mail</TableHead>
                <TableHead>Phone</TableHead>
                <TableHead className="text-right">Total</TableHead>
                <TableHead className="text-right">Total Quantity</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="w-10" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {paginated.map((p) => (
                <TableRow key={p.id} className="cursor-pointer hover:bg-muted/50" onClick={() => navigate(`/admin/orders/${p.id}`)}>
                  <TableCell onClick={(e) => e.stopPropagation()}><Checkbox checked={selected.has(p.id)} onCheckedChange={() => toggleOne(p.id)} /></TableCell>
                  <TableCell className="font-medium">{p.numero}</TableCell>
                  <TableCell className="whitespace-nowrap">{fmtDate(p.created_at)}</TableCell>
                  <TableCell className="whitespace-nowrap">{p.delivery_date ? fmtEntrega(p.delivery_date) : ""}</TableCell>
                  <TableCell>{p.clientes?.empresa || p.clientes?.nome || "—"}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{p.po_number || "—"}</TableCell>
                  <TableCell className="text-muted-foreground text-xs">{p.clientes?.email || ""}</TableCell>
                  <TableCell className="text-muted-foreground text-xs">{p.clientes?.telefone || ""}</TableCell>
                  <TableCell className="text-right font-medium">{fmt(p.total || p.subtotal || 0)}</TableCell>
                  <TableCell className="text-right">{p._real_qty || p.quantidade_total || 0}</TableCell>
                  <TableCell onClick={(e) => e.stopPropagation()}>
                    <Select value={canonicalStatus(p.status)} onValueChange={(val) => handleStatusChange(p.id, val)}>
                      <SelectTrigger className={`h-7 w-[150px] border-0 text-xs ${statusBadge(p.status)}`}>
                        <SelectValue>{getStatusLabel(p.status)}</SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        {statusOptions.map((s) => <SelectItem key={s.value} value={s.value}>{s.label}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </TableCell>
                  <TableCell onClick={(e) => e.stopPropagation()}>
                    <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => navigate(`/admin/orders/${p.id}`)} title="Edit order"><Pencil className="h-4 w-4" /></Button>
                  </TableCell>
                </TableRow>
              ))}
              {paginated.length === 0 && <TableRow><TableCell colSpan={12} className="text-center text-muted-foreground py-8">No orders found</TableCell></TableRow>}
            </TableBody>
          </Table>
        </Card>
      )}
    </AdminLayout>
  );
};

export default AdminPedidos;
