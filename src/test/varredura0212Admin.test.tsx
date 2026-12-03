// Varredura 02/12/2026, achados 3, 4, 14, 15, 20, 29, 32 e 33 (+ os irmaos).
// Monta as telas de verdade com o supabase-js de verdade sobre um `fetch` falso:
// nada sai para a rede.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";

const h = vi.hoisted(() => {
  const db = {
    tables: {} as Record<string, any[]>,
    denied: new Set<string>(), // "delete:clientes" — RLS: zero linhas, sem erro
    fail: new Set<string>(), // "insert:tabela" — erro com `code`
    log: [] as { method: string; table: string; url: string }[],
    uploadGate: null as null | Promise<void>,
    gate: {} as Record<string, Promise<void>>, // "insert:tabela" segura a resposta
    seq: 0,
    fnReply: {} as unknown,
  };
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(body === null ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

  const casa = (row: any, params: URLSearchParams) => [...params].every(([col, expr]) => {
    if (["select", "order", "offset", "limit", "columns", "on_conflict", "or"].includes(col)) return true;
    const [op, ...rest] = expr.split(".");
    const v = rest.join(".");
    const x = row[col];
    if (op === "eq") return String(x) === v;
    if (op === "is") return x === null || x === undefined;
    if (op === "lte") return Number(x) <= Number(v);
    if (op === "gte") return String(x) >= v;
    if (op === "in") return v.slice(1, -1).split(",").map((s) => s.replace(/"/g, "")).includes(String(x));
    if (op === "not") return true;
    throw new Error(`fake fetch: operador ${op}`);
  });

  const fakeFetch = async (input: any, init: any = {}) => {
    const url = new URL(String(input));
    const method = (init.method ?? "GET").toUpperCase();
    const headers = new Headers(init.headers);
    if (url.pathname.startsWith("/storage/")) {
      await db.uploadGate;
      return json({ Key: "k", Id: "i" });
    }
    if (!url.pathname.startsWith("/rest/v1/")) {
      db.log.push({ method, table: url.pathname, url: url.search });
      return json(db.fnReply);
    }
    const table = url.pathname.replace("/rest/v1/", "");
    if (table.startsWith("rpc/")) return json([]);
    db.log.push({ method, table, url: decodeURIComponent(url.search) });
    const op = ({ GET: "select", HEAD: "select", POST: "insert", PATCH: "update", DELETE: "delete" } as any)[method];
    if (db.fail.has(`${op}:${table}`)) return json({ code: "23000", message: "forced failure" }, 400);
    await db.gate[`${op}:${table}`];
    const rows = (db.tables[table] ??= []);
    let out: any[] = [];
    if (op === "insert") {
      const body = [JSON.parse(init.body)].flat();
      const columns = url.searchParams.get("columns")?.replace(/"/g, "").split(",") ?? [];
      for (const b of body) {
        // Igual ao PostgREST sem `missing=default`: coluna listada e ausente = NULL.
        if (columns.includes("id") && b.id === undefined) return json({ code: "23502", message: "null value in column id" }, 400);
        const chaves = url.searchParams.get("on_conflict")?.split(",");
        const velho = chaves && rows.find((r) => chaves.every((k) => r[k] === b[k]));
        if (velho) { Object.assign(velho, b); out.push(velho); continue; }
        const novo = { id: b.id ?? `new-${++db.seq}`, ...b };
        rows.push(novo); out.push(novo);
      }
    } else {
      out = rows.filter((r) => casa(r, url.searchParams));
      if (db.denied.has(`${op}:${table}`)) out = [];
      if (op === "update") out.forEach((r) => Object.assign(r, JSON.parse(init.body)));
      if (op === "delete") db.tables[table] = rows.filter((r) => !out.includes(r));
    }
    if (method === "HEAD") return json(null, 200, { "content-range": `*/${out.length}` });
    const total = out.length;
    if (op === "select") {
      const off = Number(url.searchParams.get("offset") ?? 0);
      out = out.slice(off, off + Number(url.searchParams.get("limit") ?? 1000));
    }
    const copia = out.map((r) => ({ ...r }));
    if (headers.get("accept")?.includes("vnd.pgrst.object")) {
      return copia.length === 1 ? json(copia[0]) : json({ code: "PGRST116", details: "Results contain 0 rows", message: "no rows" }, 406);
    }
    return json(copia, 200, { "content-range": `0-0/${total}` });
  };

  const toasts: string[] = [];
  const toast: any = {};
  for (const k of ["success", "error", "warning", "info"]) toast[k] = (m: string) => toasts.push(`${k}: ${m}`);
  const auth = { role: "admin" as string, perms: {} as Record<string, boolean> };
  return { db, fakeFetch, toast, toasts, auth };
});

vi.mock("@/integrations/supabase/client", async () => {
  const { createClient } = await import("@supabase/supabase-js");
  return {
    supabase: createClient("http://fake.local", "anon", {
      global: { fetch: h.fakeFetch as any }, auth: { persistSession: false, autoRefreshToken: false },
    }),
  };
});
vi.mock("sonner", () => ({ toast: h.toast }));
vi.mock("@/components/layouts/AdminLayout", () => ({ default: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock("@/hooks/useActivityLog", () => ({ useActivityLog: () => ({ log: () => {} }) }));
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ role: h.auth.role, user: { id: "u" }, hasPermission: (k: string) => h.auth.role === "admin" || h.auth.perms[k] === true }),
}));
// Radix Select nao abre no jsdom: um <select> nativo exercita o mesmo contrato.
vi.mock("@/components/ui/select", () => ({
  Select: ({ value, onValueChange, children }: any) => (
    <select value={value} onChange={(e) => onValueChange?.(e.target.value)}>{children}</select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: any) => <>{children}</>,
  SelectItem: ({ value, children }: any) => <option value={value}>{children}</option>,
}));

import ProductEdit from "@/pages/admin/ProductEdit";
import CustomerEdit from "@/pages/admin/CustomerEdit";
import OrderDetail from "@/pages/admin/OrderDetail";
import Clientes from "@/pages/admin/Clientes";
import ActivityLogs from "@/pages/admin/settings/ActivityLogs";
import InventoryControl from "@/pages/admin/reports/InventoryControl";
import { sincronizaFilhas } from "@/lib/sincronizaFilhas";
import { supabase } from "@/integrations/supabase/client";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as any).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };

let box: HTMLElement;
let root: Root;
const tick = () => act(async () => { await new Promise((r) => setTimeout(r, 15)); });
async function ate(cond: () => unknown, oque: string) {
  for (let i = 0; i < 200; i++) { if (cond()) return; await tick(); }
  throw new Error(`nao aconteceu: ${oque}\n${h.toasts.join("\n")}`);
}
async function monta(el: ReactNode, path = "/", rota = "/") {
  await act(async () => {
    root.render(<MemoryRouter initialEntries={[path]}><Routes><Route path={rota} element={el} /></Routes></MemoryRouter>);
  });
  await tick();
}
const botoes = () => [...box.querySelectorAll("button")] as HTMLButtonElement[];
const botao = (texto: string) => botoes().find((b) => b.textContent?.trim() === texto || b.title === texto);
const clica = async (el: Element | undefined | null) => {
  expect(el, "elemento nao encontrado").toBeTruthy();
  await act(async () => { (el as HTMLElement).click(); });
  await tick();
};
const aba = async (nome: RegExp) => {
  const t = [...box.querySelectorAll('[role="tab"]')].find((e) => nome.test(e.textContent ?? ""));
  expect(t, `aba ${nome}`).toBeTruthy();
  await act(async () => { t!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); });
  await tick();
};
const digita = async (el: Element | null | undefined, valor: string) => {
  expect(el, "campo nao encontrado").toBeTruthy();
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, valor);
    el!.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
};
const campo = (rotulo: RegExp) => {
  const l = [...box.querySelectorAll("label")].find((e) => rotulo.test(e.textContent ?? ""));
  return l?.parentElement?.querySelector("input");
};
const avisou = (re: RegExp) => h.toasts.some((t) => re.test(t));

beforeEach(() => {
  h.db.tables = {}; h.db.denied.clear(); h.db.fail.clear(); h.db.log.length = 0; h.db.uploadGate = null; h.db.gate = {}; h.db.fnReply = {};
  h.toasts.length = 0; h.auth.role = "admin"; h.auth.perms = {};
  window.confirm = () => true;
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
});
afterEach(() => { act(() => root.unmount()); box.remove(); });

const produto = () => ({
  id: "p1", nome: "Glove", sku: "G1", preco: 10, estoque_total: 100, estoque_reservado: 0, quantidade_minima: 1,
  unidade_venda: "un", ativo: true, status_produto: "disponivel", permitir_backorder: false, admin_rev: 0, imagem_url: "",
});
function semeiaProduto() {
  h.db.tables = {
    produtos: [produto()],
    produto_precos_cliente: [{ id: "pc1", produto_id: "p1", cliente_id: "c1", preco: 7, aplicar_descontos_extras: false, created_at: "x" }],
    produtos_relacionados: [{ id: "r1", produto_id: "p1", produto_relacionado_id: "p2", comprar_junto: false, created_at: "x" }],
    produto_variantes: [{ id: "v1", produto_id: "p1", codigo: "M", ativo: true, quantidade: 40, estoque_reservado: 0, valores_opcao: [] }],
  };
}
const abreProduto = async () => {
  await monta(<ProductEdit />, "/admin/products/p1", "/admin/products/:id");
  await ate(() => campo(/Quantity \(Stock\)/), "ficha carregada");
};
const salva = async () => {
  await clica(botao("Save and stay on page"));
  await ate(() => h.toasts.length > 0, "resultado do save");
  await tick();
};
const nomeInput = () => [...box.querySelectorAll("input")].find((i) => i.value === "Glove");

describe("achado 3: precos por cliente e relacionados", () => {
  it("salvar a ficha nao perde as linhas existentes", async () => {
    semeiaProduto();
    await abreProduto();
    await salva();
    expect(h.toasts).toContain("success: Product saved");
    expect(h.db.tables.produto_precos_cliente.map((r) => r.id)).toEqual(["pc1"]);
    expect(h.db.tables.produtos_relacionados.map((r) => r.id)).toEqual(["r1"]);
  });

  const precos = () => h.db.tables.produto_precos_cliente;
  const sync = (linhas: any[]) => sincronizaFilhas(supabase, "produto_precos_cliente", "p1", "cliente_id", linhas);

  it("linha nova entra sem `id`; alterada atualiza; removida sai", async () => {
    semeiaProduto();
    precos().push({ id: "pc9", produto_id: "p1", cliente_id: "c9", preco: 1 });
    await sync([{ ...precos()[0], preco: 8 }, { id: undefined, cliente_id: "c2", preco: 5, aplicar_descontos_extras: false }]);
    expect(precos().map((r) => [r.cliente_id, r.preco])).toEqual([["c1", 8], ["c2", 5]]);
  });

  it("insert que falha nao apaga nada", async () => {
    semeiaProduto();
    h.db.fail.add("insert:produto_precos_cliente");
    await expect(sync([{ cliente_id: "c2", preco: 5 }])).rejects.toThrow("forced failure");
    expect(precos().map((r) => r.id)).toEqual(["pc1"]);
  });

  it("delete filtrado pela RLS vira erro", async () => {
    semeiaProduto();
    h.db.denied.add("delete:produto_precos_cliente");
    await expect(sync([])).rejects.toThrow("not deleted");
  });
});

describe("achado 4: estoque do produto e das variantes", () => {
  it("editar outro campo nao regrava o estoque que mudou por fora", async () => {
    semeiaProduto();
    await abreProduto();
    h.db.tables.produtos[0].estoque_total = 150;
    h.db.tables.produto_variantes[0].quantidade = 90;
    await digita(nomeInput(), "Glove XL");
    await salva();
    expect(h.db.tables.produtos[0]).toMatchObject({ nome: "Glove XL", estoque_total: 150 });
    expect(h.db.tables.produto_variantes[0].quantidade).toBe(90);
    expect(h.toasts).toContain("success: Product saved");
  });

  it("mudar o estoque sem concorrencia grava, tambem no segundo save", async () => {
    semeiaProduto();
    await abreProduto();
    await digita(campo(/Quantity \(Stock\)/), "120");
    await salva();
    expect(h.db.tables.produtos[0].estoque_total).toBe(120);
    h.toasts.length = 0;
    await digita(campo(/Quantity \(Stock\)/), "130");
    await salva();
    expect(h.db.tables.produtos[0].estoque_total).toBe(130);
  });

  it("mudar o estoque por cima de mudanca concorrente e recusado", async () => {
    semeiaProduto();
    await abreProduto();
    h.db.tables.produtos[0].estoque_total = 150;
    await digita(campo(/Quantity \(Stock\)/), "120");
    await salva();
    expect(h.db.tables.produtos[0].estoque_total).toBe(150);
    expect(avisou(/stock changed to 150/)).toBe(true);
    expect(avisou(/success/)).toBe(false);
  });

  const qtdVariante = async (valor: string) => {
    await aba(/Variant/i);
    await digita([...box.querySelectorAll('input[type="number"]')].find((i) => (i as HTMLInputElement).value === "40"), valor);
  };

  it("variante editada sem concorrencia grava", async () => {
    semeiaProduto();
    await abreProduto();
    await qtdVariante("55");
    await salva();
    expect(h.db.tables.produto_variantes[0].quantidade).toBe(55);
    expect(h.toasts).toContain("success: Product saved");
  });

  it("variante ja negativa e nao mexida nao bloqueia o save", async () => {
    semeiaProduto();
    h.db.tables.produto_variantes[0].quantidade = -3;
    await abreProduto();
    await digita(nomeInput(), "Glove XL");
    await salva();
    expect(h.toasts).toContain("success: Product saved");
    expect(h.db.tables.produtos[0].nome).toBe("Glove XL");
    expect(h.db.tables.produto_variantes[0].quantidade).toBe(-3);
  });

  it("digitar negativo na variante continua recusado, mesmo partindo de negativo", async () => {
    semeiaProduto();
    h.db.tables.produto_variantes[0].quantidade = -3;
    await abreProduto();
    await aba(/Variant/i);
    await digita([...box.querySelectorAll('input[type="number"]')].find((i) => (i as HTMLInputElement).value === "-3"), "-5");
    await salva();
    expect(avisou(/Invalid stock quantity on: M/)).toBe(true);
    expect(h.db.tables.produto_variantes[0].quantidade).toBe(-3);
  });

  it("entrada de estoque sobre variante negativa grava", async () => {
    semeiaProduto();
    h.db.tables.produto_variantes[0].quantidade = -3;
    await abreProduto();
    await aba(/Variant/i);
    await digita([...box.querySelectorAll('input[type="number"]')].find((i) => (i as HTMLInputElement).value === "-3"), "12");
    await salva();
    expect(h.db.tables.produto_variantes[0].quantidade).toBe(12);
    expect(h.toasts).toContain("success: Product saved");
  });

  it("variante editada por cima de mudanca concorrente e recusada", async () => {
    semeiaProduto();
    await abreProduto();
    await qtdVariante("55");
    h.db.tables.produto_variantes[0].quantidade = 38;
    await salva();
    expect(h.db.tables.produto_variantes[0].quantidade).toBe(38);
    expect(avisou(/Variant M was NOT saved/)).toBe(true);
    expect(avisou(/success/)).toBe(false);
  });

  it("variante nao desce abaixo do reservado", async () => {
    semeiaProduto();
    h.db.tables.produto_variantes[0].estoque_reservado = 30;
    await abreProduto();
    await qtdVariante("10");
    await salva();
    expect(h.db.tables.produto_variantes[0].quantidade).toBe(40);
    expect(avisou(/Variant M was NOT saved/)).toBe(true);
  });
});

describe("manager sem policy de escrita em variantes", () => {
  const abre = async () => {
    semeiaProduto();
    h.auth.role = "manager"; h.auth.perms = { edit_products: true };
    h.db.denied.add("update:produto_variantes");
    await abreProduto();
  };

  it("mudar so o produto salva, sem escrever na variante intocada", async () => {
    await abre();
    await digita(nomeInput(), "Glove XL");
    await salva();
    expect(h.toasts).toEqual(["success: Product saved"]);
    expect(h.db.log.filter((l) => l.method === "PATCH" && l.table === "produto_variantes")).toEqual([]);
  });

  it("variante alterada e recusada: a mensagem cita permissao, nao estoque", async () => {
    await abre();
    await aba(/Variant/i);
    await digita([...box.querySelectorAll("input")].find((i) => i.value === "M"), "L");
    await salva();
    expect(avisou(/Variant L was NOT saved.*permission/)).toBe(true);
    expect(avisou(/stock changed|success/)).toBe(false);
  });
});

describe("edicao feita durante a gravacao nao vira valor lido", () => {
  const trava = (chave: string) => {
    let solta!: () => void;
    h.db.gate[chave] = new Promise((r) => { solta = r; });
    return () => { delete h.db.gate[chave]; solta(); };
  };
  const editaDurante = async (chave: string, campoEditado: () => Element | undefined, valor: string) => {
    const solta = trava(chave);
    await clica(botao("Save and stay on page"));
    await ate(() => h.db.log.some((l) => l.method === "POST" && chave.endsWith(l.table)), "gravacao em voo");
    await digita(campoEditado(), valor);
    await act(async () => { solta(); });
    await ate(() => avisou(/Product saved/), "primeiro save");
    h.toasts.length = 0;
    await salva();
  };
  const numero = (valor: string) => () =>
    [...box.querySelectorAll('input[type="number"]')].find((i) => (i as HTMLInputElement).value === valor);

  it("variante nova editada durante o insert e gravada no save seguinte", async () => {
    semeiaProduto();
    h.db.tables.produto_variantes = [];
    await abreProduto();
    await aba(/Variant/i);
    await clica(botoes().find((b) => /Add Variant/.test(b.textContent ?? "")));
    await digita([...box.querySelectorAll("input")].find((i) => i.className.includes("w-40")), "L");
    await digita(numero("0")(), "5");
    await editaDurante("insert:produto_variantes", numero("5"), "8");
    expect(h.db.tables.produto_variantes.map((v) => v.quantidade)).toEqual([8]);
  });

  it("preco de tabela editado durante o upsert e gravado no save seguinte", async () => {
    semeiaProduto();
    h.db.tables.tabela_preco_itens = [{ id: "t1", produto_id: "p1", tabela_preco_id: "tp", preco: 3 }];
    await abreProduto();
    await aba(/Price Lists/);
    await digita(numero("3")(), "4");
    await editaDurante("insert:tabela_preco_itens", numero("4"), "6");
    expect(h.db.tables.tabela_preco_itens.map((p) => p.preco)).toEqual([6]);
  });
});

describe("achado 29: upload nao reverte o que foi digitado durante ele", () => {
  const sobe = async (input: Element | null | undefined) => {
    expect(input, "input de arquivo").toBeTruthy();
    Object.defineProperty(input, "files", { configurable: true, value: [new File(["x"], "a.png")] });
    await act(async () => { input!.dispatchEvent(new Event("change", { bubbles: true })); });
  };

  it("imagem principal", async () => {
    semeiaProduto();
    await abreProduto();
    let solta!: () => void;
    h.db.uploadGate = new Promise((r) => { solta = r; });
    await sobe(box.querySelector('input[type="file"]'));
    await digita(nomeInput(), "Typed during upload");
    await act(async () => { solta(); });
    await ate(() => avisou(/Image uploaded/), "upload");
    expect([...box.querySelectorAll("input")].some((i) => i.value === "Typed during upload")).toBe(true);
  });
});

describe("achado 14: Clear dos Activity Logs", () => {
  it("rele sem os filtros antigos", async () => {
    await monta(<ActivityLogs />);
    const datas = box.querySelectorAll('input[type="date"]');
    await digita(datas[0], "2026-11-01");
    await clica(botao("Search"));
    const lidas = () => h.db.log.filter((l) => l.table === "activity_logs" && l.url.includes("select=*"));
    expect(lidas().slice(-1)[0].url).toContain("created_at=gte.");
    await clica(botoes().find((b) => /Clear/.test(b.textContent ?? "")));
    expect(lidas().slice(-1)[0].url).not.toContain("created_at=gte.");
  });
});

describe("achado 15: filtro de categoria do Inventory Control", () => {
  it("inclui subcategorias e mostra o caminho", async () => {
    h.db.tables = {
      categorias: [
        { id: "a", nome: "Accessories", parent_id: null },
        { id: "b", nome: "Reducer", parent_id: "a" },
      ],
      produtos: [{ id: "p1", sku: "S", nome: "Child product", custo: 1, estoque_total: 1, estoque_reservado: 0, categoria_id: "b", updated_at: "2026-01-01" }],
    };
    await monta(<InventoryControl />);
    await ate(() => box.textContent?.includes("Child product"), "relatorio");
    expect([...box.querySelectorAll("option")].map((o) => o.textContent)).toContain("Accessories › Reducer");
    await digita(box.querySelector("select"), "a");
    await clica(botoes().find((b) => /Search/.test(b.textContent ?? "")));
    expect(box.textContent).toContain("Child product");
  });
});

const ficha = { id: "c1", user_id: "au1", empresa: "Acme", nome: "Ann", email: "a@x.test", status: "pendente", is_active: false, admin_rev: 0 };
const abreCliente = async () => {
  await monta(<CustomerEdit />, "/admin/customers/c1", "/admin/customers/:id");
  await ate(() => box.textContent?.includes("Editing customer"), "ficha do cliente");
};

describe("achado 20: aprovacao por quem nao e admin", () => {
  it("manager nao consegue deixar o cliente meio aprovado e le o motivo", async () => {
    h.db.tables = { clientes: [{ ...ficha }] };
    h.auth.role = "manager"; h.auth.perms = { edit_customers: true };
    await abreCliente();
    const b = botoes().find((x) => /Approve Customer/.test(x.textContent ?? ""))!;
    expect(b.disabled).toBe(true);
    await clica(b);
    expect(h.db.tables.clientes[0].status).toBe("pendente");
    expect(box.textContent).toContain("Only an admin can approve");
  });

  it("admin continua aprovando", async () => {
    h.db.tables = { clientes: [{ ...ficha }] };
    await abreCliente();
    await clica(botoes().find((x) => /Approve Customer/.test(x.textContent ?? "")));
    await ate(() => avisou(/Customer approved/), "aprovacao");
    expect(h.db.tables.clientes[0].status).toBe("ativo");
  });
});

describe("aprovar/rejeitar em tela velha nao grava nem avisa", () => {
  for (const nome of [/Approve Customer/, /Reject/]) {
    it(`${nome.source}: ficha ja processada por outro`, async () => {
      h.db.tables = { clientes: [{ ...ficha }], user_roles: [] };
      window.confirm = () => true;
      await abreCliente();
      h.db.tables.clientes[0].status = "inativo";
      await clica(botoes().find((x) => nome.test(x.textContent ?? "")));
      await ate(() => avisou(/Nothing was saved/), "aviso");
      expect(h.db.tables.clientes[0].status).toBe("inativo");
      expect(h.db.tables.user_roles).toHaveLength(0);
      expect(h.db.log.filter((l) => /send-email|notify-dispatch/.test(l.table))).toHaveLength(0);
    });
  }
});

describe("e-mail de aprovacao pulado: `force` so para admin", () => {
  const aprova = async (role: string) => {
    h.db.tables = { clientes: [{ ...ficha, user_id: null }] };
    h.auth.role = role; h.auth.perms = { edit_customers: true };
    h.db.fnReply = { skipped: true, reason: "approval notifications disabled" };
    const pergunta = vi.fn(() => false);
    window.confirm = pergunta;
    await abreCliente();
    await clica(botoes().find((x) => /Approve Customer/.test(x.textContent ?? "")));
    return pergunta;
  };

  it("manager le o motivo e nao recebe a oferta de forcar", async () => {
    const pergunta = await aprova("manager");
    await ate(() => avisou(/^error: .*approval notifications disabled/), "motivo");
    expect(pergunta).not.toHaveBeenCalled();
    expect(h.db.log.filter((l) => l.table.endsWith("/send-email"))).toHaveLength(1);
  });

  it("admin continua recebendo a oferta", async () => {
    const pergunta = await aprova("admin");
    await ate(() => pergunta.mock.calls.length > 0, "confirm");
  });
});

describe("achado 33: exclusao de endereco", () => {
  const abre = async () => {
    h.db.tables = {
      clientes: [{ ...ficha }],
      enderecos: [{ id: "e1", cliente_id: "c1", logradouro: "Main St", cidade: "X", estado: "FL", cep: "1" }],
    };
    await abreCliente();
    await aba(/Address/i);
    await ate(() => botao("Delete address"), "lixeira");
  };
  const naTela = () => [...box.querySelectorAll("input")].some((i) => i.value === "Main St");

  it.each([["denied"], ["fail"]] as const)("%s: a linha fica na tela e aparece erro", async (modo) => {
    await abre();
    h.db[modo].add("delete:enderecos");
    await clica(botao("Delete address"));
    expect(naTela()).toBe(true);
    expect(avisou(/^error: /)).toBe(true);
  });

  it("sucesso remove", async () => {
    await abre();
    await clica(botao("Delete address"));
    expect(naTela()).toBe(false);
  });
});

describe("funcionario: exclusao sem linha afetada", () => {
  it("nao apaga o login nem diz que apagou", async () => {
    h.db.tables = { clientes: [{ ...ficha }, { id: "c2", parent_customer_id: "c1", user_id: "au2", nome: "Bob", email: "b@x.test", status: "ativo", is_active: true }] };
    await abreCliente();
    await aba(/Employee|Contact/i);
    h.db.denied.add("delete:clientes");
    await clica(botao("Delete permanently (frees the email for re-registration)"));
    await ate(() => avisou(/nothing was deleted/), "recusa");
    expect(avisou(/deleted permanently/)).toBe(false);
    expect(h.db.log.some((l) => l.table.includes("admin-create-user"))).toBe(false);
  });
});

describe("achado 32: exclusao na lista de clientes", () => {
  const TITULO = "Delete permanently (also frees the login/email)";
  const abre = async () => {
    h.db.tables = { clientes: [{ ...ficha, created_at: "2026-01-01" }] };
    await monta(<Clientes />);
    await ate(() => box.textContent?.includes("Acme"), "lista");
  };

  it("zero linhas: nao diz que apagou e nao mexe no login", async () => {
    await abre();
    h.db.denied.add("delete:clientes");
    await clica(botao(TITULO));
    await ate(() => h.toasts.length > 0, "aviso");
    expect(avisou(/Nothing was deleted/)).toBe(true);
    expect(avisou(/Customer deleted/)).toBe(false);
    expect(h.db.log.some((l) => l.table.includes("admin-create-user"))).toBe(false);
  });

  it("warehouse nao ve o botao", async () => {
    h.auth.role = "warehouse"; h.auth.perms = { view_customers: true };
    await abre();
    expect(botao(TITULO)).toBeUndefined();
  });
});

const digitaTexto = async (el: HTMLTextAreaElement, valor: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, valor);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

describe("save do pedido: so o que o operador mudou", () => {
  const pedido = () => ({
    id: "o1", numero: 1, status: "submitted", subtotal: 10, total: 10, is_paid: false, updated_at: "u1",
    created_at: "2026-01-01T10:00:00Z", po_number: null, delivery_date: "2026-12-10T00:00:00+00:00",
    delivery_mode: "truck", tracking_number: null, admin_notes: null, observacoes: null,
    shipping_option_id: null, payment_option_id: null, shipping_costs: 10, clientes: null,
  });
  const linha = () => h.db.tables.pedidos[0];
  const celula = (rotulo: string) =>
    [...box.querySelectorAll("td")].find((t) => t.textContent?.trim() === rotulo)
      ?.nextElementSibling?.querySelector("input") as HTMLInputElement | undefined;
  const notas = () => box.querySelector('textarea[placeholder="Not shown to the customer"]') as HTMLTextAreaElement;
  const pago = () => [...box.querySelectorAll("label")].find((l) => /Is paid/.test(l.textContent ?? ""))!.querySelector("button")!;
  const escritas = () => h.db.log.filter((l) => l.method === "PATCH" && l.table === "pedidos");
  const envios = () => h.db.log.filter((l) => /send-email|notify-dispatch/.test(l.table));
  const abre = async (extra: Record<string, unknown> = {}) => {
    h.db.tables = { pedidos: [{ ...pedido(), ...extra }], pedido_itens: [] };
    await monta(<OrderDetail />, "/admin/orders/o1", "/admin/orders/:id");
    await ate(() => celula("Purchase order"), "pedido");
    await tick();
  };
  const grava = async () => {
    h.toasts.length = 0;
    await clica(botao("Save and stay on page"));
    await ate(() => h.toasts.length > 0, "resultado do save");
    await tick();
  };
  const porFora = {
    is_paid: true, admin_notes: "[Stripe pi_1] MANUAL RECONCILIATION", tracking_number: "TRK9", observacoes: "new comment",
    delivery_date: "2026-12-20T00:00:00+00:00", delivery_mode: "pickup", shipping_costs: 55, shipping_option_id: "s2", payment_option_id: "pay2",
  };

  it("pago, nota, rastreio, datas, opcoes e frete mudados por fora ficam quando so o PO muda", async () => {
    await abre();
    Object.assign(linha(), porFora);
    await digita(celula("Purchase order"), "PO-typed");
    await grava();
    expect(linha()).toMatchObject({ ...porFora, po_number: "PO-typed" });
    expect(escritas()).toHaveLength(1);
    expect(escritas()[0].url).toContain("po_number=is.null");
    expect(celula("Tracking #")!.value).toBe("TRK9");
    expect(celula("Shipping costs")!.value).toBe("55");
    expect(envios()).toEqual([]);
  });

  it("mesmo campo mudado dos dois lados: nada gravado, aviso com o valor novo, digitado fica", async () => {
    await abre();
    linha().tracking_number = "TRK-OTHER";
    await digita(celula("Tracking #"), "TRK-MINE");
    await digita(celula("Purchase order"), "PO-typed");
    await grava();
    expect(linha()).toMatchObject({ tracking_number: "TRK-OTHER", po_number: null });
    expect(avisou(/^error: .*Tracking # is now "TRK-OTHER"/)).toBe(true);
    expect(avisou(/^success/)).toBe(false);
    expect(celula("Tracking #")!.value).toBe("TRK-MINE");
    expect(celula("Purchase order")!.value).toBe("PO-typed");
    expect(envios()).toEqual([]);
    await grava(); // operador avisado, salva de novo
    expect(linha()).toMatchObject({ tracking_number: "TRK-MINE", po_number: "PO-typed" });
    expect(envios().some((l) => l.table.endsWith("/notify-dispatch"))).toBe(true);
  });

  it("Is paid marca e desmarca sem concorrencia, dois saves sem falso conflito", async () => {
    await abre();
    await clica(pago());
    await grava();
    expect(linha().is_paid).toBe(true);
    await clica(pago());
    await grava();
    expect(linha().is_paid).toBe(false);
    expect(h.toasts).toEqual(["success: Order saved"]);
  });

  it("sem alteracao nenhum UPDATE nem aviso ao cliente", async () => {
    await abre();
    await grava();
    expect(h.toasts).toEqual(["success: No changes to save"]);
    expect(escritas()).toEqual([]);
    expect(envios()).toEqual([]);
  });

  it("nota longa: fora da URL, presa ao updated_at; mudada por fora, nada gravado", async () => {
    const longa = "x".repeat(6000);
    await abre({ admin_notes: longa });
    await digitaTexto(notas(), longa + " mine");
    await grava();
    expect(linha().admin_notes).toBe(longa + " mine");
    expect(escritas()[0].url).toContain("updated_at=eq.u1");
    expect(escritas()[0].url.length).toBeLessThan(500);
    linha().admin_notes = "MANUAL RECONCILIATION " + longa;
    await digitaTexto(notas(), "overwrite");
    await grava();
    expect(linha().admin_notes).toBe("MANUAL RECONCILIATION " + longa);
    expect(escritas()).toHaveLength(1);
    expect(avisou(/^error: .*Admin notes is now "MANUAL RECONCILIATION/)).toBe(true);
    expect(notas().value).toBe("overwrite");
  });

  it("warehouse grava so a logistica alterada", async () => {
    h.auth.role = "warehouse"; h.auth.perms = { change_order_status: true };
    await abre();
    linha().po_number = "PO-other";
    await digita(celula("Tracking #"), "TRK-1");
    await grava();
    expect(linha()).toMatchObject({ tracking_number: "TRK-1", po_number: "PO-other" });
    expect(escritas()[0].url).toBe("?id=eq.o1&tracking_number=is.null&select=*");
  });
});

describe("save da ficha: so o que o admin mudou", () => {
  const sub = () => ({
    id: "c1", user_id: null, empresa: "Acme", nome: "Old name", email: "a@x.test", telefone: "111", status: "ativo",
    is_active: true, can_confirm_order: true, can_view_full_history: true, admin_rev: 0, updated_at: "u1",
  });
  const linha = () => h.db.tables.clientes[0];
  const abre = async (extra: Record<string, unknown> = {}) => {
    h.db.tables = { clientes: [{ ...sub(), ...extra }] };
    await abreCliente();
  };
  const grava = async () => {
    h.toasts.length = 0;
    await clica(botao("Save and stay on page"));
    await ate(() => h.toasts.length > 0, "resultado do save");
    await tick();
  };
  const ativo = () => [...box.querySelectorAll("label")].find((e) => /Is active/.test(e.textContent ?? ""))!.querySelector("button");
  const porFora = {
    status: "inativo", is_active: false, can_confirm_order: false, can_view_full_history: false,
    user_id: "u-linked", nome: "New name", telefone: "222",
  };

  it("remocao, vinculo de login e edicao pelo portal nao revertem; dois saves sem conflito", async () => {
    await abre();
    Object.assign(linha(), porFora);
    await digita(campo(/Company name/), "Acme 2");
    await grava();
    expect(h.toasts).toEqual(["success: Customer saved"]);
    expect(linha()).toMatchObject({ ...porFora, empresa: "Acme 2", admin_rev: 1 });
    expect(campo(/Full Name/)!.value).toBe("New name");
    await digita(campo(/Company name/), "Acme 3");
    await grava();
    expect(h.toasts).toEqual(["success: Customer saved"]);
    expect(linha()).toMatchObject({ ...porFora, empresa: "Acme 3", admin_rev: 2 });
  });

  it("mesmo campo dos dois lados: nada gravado nem listas, aviso, digitado fica", async () => {
    await abre();
    linha().telefone = "222";
    await digita(campo(/^Phone/), "333");
    await grava();
    expect(linha()).toMatchObject({ telefone: "222", admin_rev: 0 });
    expect(avisou(/^error: .*telefone is now "222"/)).toBe(true);
    expect(h.db.log.some((l) => l.method === "DELETE")).toBe(false);
    expect(campo(/^Phone/)!.value).toBe("333");
    await grava();
    expect(linha()).toMatchObject({ telefone: "333", admin_rev: 1 });
  });

  it("Is active desmarcado grava status e is_active juntos", async () => {
    await abre();
    await clica(ativo());
    await grava();
    expect(linha()).toMatchObject({ status: "inativo", is_active: false, user_id: null });
  });

  it("aprovar e depois desativar nao acusa conflito", async () => {
    await abre({ status: "pendente", is_active: false });
    await clica(botoes().find((x) => /Approve Customer/.test(x.textContent ?? "")));
    await ate(() => avisou(/Customer approved/), "aprovacao");
    await clica(ativo());
    await grava();
    expect(h.toasts).toEqual(["success: Customer saved"]);
    expect(linha()).toMatchObject({ status: "inativo", is_active: false });
  });
});
