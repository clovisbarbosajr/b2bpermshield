import { describe, it, expect, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import Pedidos from "@/pages/admin/Pedidos";

// A lista de pedidos tambem cancela: banco falso, nada sai da maquina.
const h = vi.hoisted(() => ({ invoke: null as any, order: null as any, blocked: false, toast: null as any }));
vi.mock("@/integrations/supabase/client", () => {
  const from = (table: string) => {
    let one = false;
    let update = false;
    const run = () => {
      if (update && h.blocked) return { data: [], error: null };
      const rows = table === "pedidos" ? [h.order] : [];
      return { data: one ? rows[0] ?? null : rows.map((r: any) => ({ ...r })), error: null, count: rows.length };
    };
    const q: any = new Proxy({}, {
      get: (_t, k: string) => {
        if (k === "then") return (ok: any, no: any) => Promise.resolve().then(run).then(ok, no);
        return () => { if (k === "maybeSingle") one = true; if (k === "update") update = true; return q; };
      },
    });
    return q;
  };
  return { supabase: { from, rpc: async () => ({ data: [], error: null }), functions: { invoke: (...a: any[]) => h.invoke(...a) } } };
});
vi.mock("@/components/layouts/AdminLayout", () => ({ default: ({ children }: any) => <div>{children}</div> }));
vi.mock("sonner", () => ({ toast: { success: (m: string) => h.toast?.success(m), error: (m: string) => h.toast?.error(m) } }));
vi.mock("@/components/ui/select", () => ({
  Select: ({ value, onValueChange, children }: any) => (
    <select value={value} onChange={(e) => onValueChange(e.target.value)}><option value="" />{children}</select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: any) => <>{children}</>,
  SelectItem: ({ value, children }: any) => <option value={value}>{[children].flat().join("")}</option>,
}));
vi.mock("@/components/ui/checkbox", () => ({ Checkbox: () => null }));

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

describe("lista de pedidos: cancelar pela linha", () => {
  it("abandona a cobranca aberta", async () => {
    h.invoke = vi.fn(async () => ({ data: { success: true }, error: null }));
    h.order = { id: "o1", numero: 1, status: "submitted", total: 10, is_paid: false, created_at: "2026-01-01T10:00:00Z", payment_intent_id: "pi_1", clientes: {} };
    const div = document.body.appendChild(document.createElement("div"));
    const root = createRoot(div);
    act(() => { root.render(<MemoryRouter><Pedidos /></MemoryRouter>); });
    const linha = () => div.querySelector<HTMLSelectElement>("tbody select");
    for (let i = 0; i < 100 && !linha(); i++) await flush();
    const select = linha()!;
    h.order = { ...h.order, status: "cancelled" };
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, "cancelled");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    for (let i = 0; i < 5; i++) await flush();
    expect(h.invoke).toHaveBeenCalledWith("stripe-checkout", { body: { action: "abandon_payment_intent", pedido_id: "o1" } });
    act(() => root.unmount());
  });

  it("gravacao sem linha afetada: erro, status real na tela e nada disparado", async () => {
    h.invoke = vi.fn(async () => ({ data: { success: true }, error: null }));
    h.toast = { success: vi.fn(), error: vi.fn() };
    h.order = { id: "o1", numero: 1, status: "submitted", total: 10, is_paid: false, created_at: "2026-01-01T10:00:00Z", payment_intent_id: "pi_1", clientes: {} };
    const div = document.body.appendChild(document.createElement("div"));
    const root = createRoot(div);
    act(() => { root.render(<MemoryRouter><Pedidos /></MemoryRouter>); });
    const linha = () => div.querySelector<HTMLSelectElement>("tbody select");
    for (let i = 0; i < 100 && !linha(); i++) await flush();
    const select = linha()!;
    // Outro admin ja cancelou; a escrita desta tela nao casa linha nenhuma.
    h.blocked = true;
    h.order = { ...h.order, status: "cancelled" };
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, "cancelled");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    for (let i = 0; i < 10; i++) await flush();
    expect(h.toast.error).toHaveBeenCalledWith(expect.stringMatching(/^Error updating status: nothing was changed/));
    expect(h.toast.success).not.toHaveBeenCalled();
    expect(h.invoke).not.toHaveBeenCalled();
    expect(linha()!.value).toBe("cancelled");
    act(() => root.unmount());
  });
});
