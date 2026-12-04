import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import ProducaoStatus from "@/pages/admin/producao/ProducaoStatus";

// Tela velha: a linha parece pendente, mas outro ja recebeu. Banco falso.
const h = vi.hoisted(() => ({
  gravadas: 0,
  falha: false,
  row: {} as any,
  writes: [] as { op: string; payload: any; filtros: unknown[][] }[],
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
  log: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: h.toast }));
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { id: "u" } }) }));
vi.mock("@/hooks/useActivityLog", () => ({ useActivityLog: () => ({ log: h.log }) }));
vi.mock("@/components/layouts/AdminLayout", () => ({ default: ({ children }: any) => <div>{children}</div> }));
vi.mock("@/integrations/supabase/client", () => {
  const from = (table: string) => {
    let op = "select";
    let payload: any;
    let um = false;
    const filtros: unknown[][] = [];
    const run = () => {
      if (op !== "select") {
        h.writes.push({ op, payload, filtros });
        if (h.falha) return { data: null, error: { message: "offline" } };
        if (h.gravadas && op === "update") Object.assign(h.row, payload);
        return { data: Array(h.gravadas).fill({ ...h.row, ...payload }), error: null };
      }
      const rows = table === "producao_pedidos" ? [{ ...h.row }] : [];
      if (table === "producao_pedidos" && um) return { data: { notes: "de outro" }, error: null };
      return { data: table === "producao_eta_sync_log" ? null : rows, error: null };
    };
    const q: any = new Proxy({}, {
      get: (_t, k: string) => {
        if (k === "then") return (ok: any, no: any) => Promise.resolve().then(run).then(ok, no);
        return (...a: unknown[]) => {
          if (k === "update" || k === "delete") { op = k; payload = a[0]; }
          if (k === "maybeSingle") um = true;
          if (k === "is" || k === "eq") filtros.push([k, ...a]);
          return q;
        };
      },
    });
    return q;
  };
  return { supabase: { from } };
});

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const botao = (nome: string) => Array.from(document.querySelectorAll("button"))
  .find((b) => b.textContent!.trim() === nome || b.title === nome)!;
const clica = async (nome: string) => { await act(async () => botao(nome).click()); await flush(); };

beforeEach(async () => {
  vi.clearAllMocks(); h.writes.length = 0; h.gravadas = 0; h.falha = false;
  h.row = { id: "r1", produto_id: "p", quantidade: 10, status: "solicitado", tracking: null, notes: null, numero_ordem: "PO1", numero_container: null,
    est_ready: null, est_entrega: "2026-12-10", recebido_em: null, eta_fonte: "arrival", produtos: { nome: "Widget", sku: "W" } };
  vi.spyOn(window, "confirm").mockReturnValue(true);
  const div = document.body.appendChild(document.createElement("div"));
  await act(async () => { root = createRoot(div); root.render(<ProducaoStatus />); });
  for (let i = 0; i < 20 && !botao("Receive"); i++) await flush();
});
afterEach(() => { act(() => root.unmount()); document.body.innerHTML = ""; });

const caminhos: [string, string[]][] = [
  ["recebimento", ["Receive", "Check in"]],
  ["on the way", ["On the way"]],
  ["salvar tracking", ["Save"]],
  ["excluir", ["Delete"]],
];

describe("Producao em tela velha", () => {
  it.each(caminhos)("%s em linha ja recebida: avisa, nao audita e nao anuncia sucesso", async (_n, cliques) => {
    for (const c of cliques) await clica(c);
    expect(h.writes[0].filtros).toContainEqual(["is", "recebido_em", null]);
    expect(h.toast.error).toHaveBeenCalledWith(expect.stringMatching(/already received/));
    expect(h.toast.success).not.toHaveBeenCalled();
    expect(h.log).not.toHaveBeenCalled();
  });

  const condicoes: [string, string[], unknown[][]][] = [
    ["recebimento", ["Receive", "Check in"], [["eq", "produto_id", "p"], ["eq", "quantidade", 10]]],
    ["on the way", ["On the way"], [["is", "tracking", null]]],
    ["salvar tracking", ["Save"], [["is", "tracking", null]]],
    ["excluir", ["Delete"], [["eq", "produto_id", "p"], ["eq", "quantidade", 10], ["eq", "status", "solicitado"], ["eq", "numero_ordem", "PO1"], ["is", "numero_container", null]]],
  ];
  it.each(condicoes)("%s so grava se o banco ainda mostra o carregado", async (_n, cliques, esperados) => {
    for (const c of cliques) await clica(c);
    for (const f of esperados) expect(h.writes[0].filtros).toContainEqual(f);
  });

  const digita = async (el: HTMLInputElement | HTMLTextAreaElement, v: string) => act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, v);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });

  it("editar manda so o campo mudado, preso ao produto e quantidade carregados", async () => {
    h.gravadas = 1;
    await clica("Edit");
    await digita(document.querySelector<HTMLInputElement>('input[value="PO1"]')!, "PO2");
    await clica("Save changes");
    expect(h.writes[0].payload).toEqual({ numero_ordem: "PO2" });
    for (const f of [["eq", "numero_ordem", "PO1"], ["eq", "produto_id", "p"], ["eq", "quantidade", 10], ["is", "recebido_em", null]]) {
      expect(h.writes[0].filtros).toContainEqual(f);
    }
    expect(h.log.mock.calls[0][4]).toEqual({ order_no: "PO2" });
  });

  it("editar sem mudar nada nao grava", async () => {
    await clica("Edit");
    await clica("Save changes");
    expect(h.writes).toHaveLength(0);
  });

  it("notas mudadas por outro: avisa, nao anuncia sucesso e mantem o texto", async () => {
    await clica("Add notes");
    await digita(document.querySelector("textarea")!, "minha");
    const salvarNota = Array.from(document.querySelectorAll("button")).filter((b) => b.textContent!.trim() === "Save").pop()!;
    await act(async () => salvarNota.click()); await flush();
    const gravacao = h.writes.find((w) => "notes" in (w.payload ?? {}));
    expect(gravacao!.filtros).toContainEqual(["is", "notes", null]);
    expect(h.toast.success).not.toHaveBeenCalledWith("Notes saved");
    expect(document.querySelector("textarea")!.value).toBe("minha");
  });

  it("duas acoes seguidas do mesmo operador: a segunda compara com o gravado, sem esperar o reload", async () => {
    h.gravadas = 1;
    await clica("Edit");
    await digita(document.querySelector<HTMLInputElement>('input[value="PO1"]')!, "PO2");
    await clica("Save changes");
    await clica("Delete");
    expect(h.writes[1].filtros).toContainEqual(["eq", "numero_ordem", "PO2"]);
    expect(h.toast.error).not.toHaveBeenCalled();
  });

  it("falha de rede mantem o editor e o texto digitado", async () => {
    h.falha = true;
    await clica("Edit");
    await digita(document.querySelector<HTMLInputElement>('input[value="PO1"]')!, "PO2");
    await clica("Save changes");
    expect(h.toast.error).toHaveBeenCalledWith("offline");
    expect(document.querySelector('input[value="PO2"]')).toBeTruthy();
  });

  it("espelho do container nao grava em item ja recebido", async () => {
    h.gravadas = 1;
    await act(async () => {
      const el = document.querySelector<HTMLInputElement>('input[placeholder="Tracking #"]')!;
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, "ABC1");
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await clica("Save");
    for (let i = 0; i < 5; i++) await flush();
    expect(h.writes[1].payload).toEqual({ numero_container: "ABC1" });
    expect(h.writes[1].filtros).toContainEqual(["is", "recebido_em", null]);
  });

  it("recebimento gravado continua anunciando e auditando", async () => {
    h.gravadas = 1;
    await clica("Receive");
    await clica("Check in");
    expect(h.toast.success).toHaveBeenCalledWith(expect.stringMatching(/10 added to inventory/));
    expect(h.log).toHaveBeenCalled();
  });
});
