import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import OrderDetail from "@/pages/admin/OrderDetail";
import { DEFAULT_PERMISSIONS } from "@/lib/permissions";

// Renderiza a tela de pedido com banco, auth e UI do Radix falsos. Nada sai da maquina.
const h = vi.hoisted(() => ({
  db: {} as any,
  perms: {} as Record<string, boolean>,
  writes: [] as { table: string; op: string; payload: any }[],
  invoke: null as any,
  toast: null as any,
  prices: null as any,
}));

vi.mock("@/integrations/supabase/client", () => {
  const from = (table: string) => {
    let op = "select";
    let payload: any;
    let one = false;
    const run = () => {
      if (op !== "select") h.writes.push({ table, op, payload });
      if (table === "pedido_itens" && (op === "update" || op === "delete")) {
        return { data: h.db.blocked ? [] : [{ id: "i1" }], error: null };
      }
      if (table === "pedidos" && op === "delete" && h.db.blocked) return { data: [], error: null };
      if (table === "pedidos" && op === "update" && h.db.blocked) return { data: [], error: null };
      if (table === "pedidos" && op === "update") return { data: { ...h.db.order, ...payload }, error: null };
      if (op === "insert") return { data: table === "pedidos" ? { id: "o9", numero: 9 } : [], error: null };
      const rows = table === "pedidos" ? [h.db.order] : (h.db[table] ?? []);
      return { data: one ? rows[0] ?? null : rows.map((r: any) => ({ ...r })), error: null };
    };
    const q: any = new Proxy({}, {
      get: (_t, k: string) => {
        if (k === "then") return (ok: any, no: any) => Promise.resolve().then(run).then(ok, no);
        return (arg: any) => {
          if (k === "update" || k === "insert" || k === "delete") { op = k; payload = arg; }
          if (k === "single" || k === "maybeSingle") one = true;
          return q;
        };
      },
    });
    return q;
  };
  return {
    supabase: {
      from,
      rpc: async () => ({ data: [], error: null }),
      functions: { invoke: (...a: any[]) => h.invoke(...a) },
    },
  };
});
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ role: h.db.role ?? "x", hasPermission: (k: string) => h.perms[k] === true }),
}));
vi.mock("@/hooks/useActivityLog", () => ({ useActivityLog: () => ({ log: () => {} }) }));
vi.mock("@/components/layouts/AdminLayout", () => ({ default: ({ children }: any) => <div>{children}</div> }));
vi.mock("@/lib/pricing", () => ({
  getProductPrices: (a: any) => h.prices(a),
  getProductPrice: async (a: any) => (await h.prices({ productIds: [a.productId], customerId: a.customerId }))[a.productId],
}));
vi.mock("sonner", () => ({ toast: { success: (m: string) => h.toast.success(m), error: (m: string) => h.toast.error(m) } }));
vi.mock("@/components/ui/select", () => ({
  Select: ({ value, onValueChange, disabled, children }: any) => (
    <select value={value} disabled={disabled} onChange={(e) => onValueChange(e.target.value)}>
      <option value="" />
      {children}
    </select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: any) => <>{children}</>,
  SelectItem: ({ value, children }: any) => <option value={value}>{[children].flat().join("")}</option>,
}));
vi.mock("@/components/ui/checkbox", () => ({
  Checkbox: ({ checked, onCheckedChange, disabled }: any) => (
    <input type="checkbox" checked={!!checked} disabled={disabled} onChange={(e) => onCheckedChange(e.target.checked)} />
  ),
}));
vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: any) => (open ? <div>{children}</div> : null),
  DialogContent: ({ children }: any) => <>{children}</>,
  DialogHeader: ({ children }: any) => <>{children}</>,
  DialogTitle: ({ children }: any) => <>{children}</>,
}));

const PRICE: Record<string, number> = { A: 50, B: 65 };

beforeEach(() => {
  h.writes.length = 0;
  h.invoke = vi.fn(async () => ({ data: {}, error: null }));
  h.toast = { success: vi.fn(), error: vi.fn() };
  h.prices = vi.fn(async ({ productIds, customerId }: any) =>
    Object.fromEntries(productIds.map((id: string) => [id, { price: PRICE[customerId] }])));
  h.perms = { ...DEFAULT_PERMISSIONS.manager };
  h.db = {
    blocked: false,
    order: {
      id: "o1", numero: 1, status: "submitted", subtotal: 10, total: 10, is_paid: false,
      created_at: "2026-01-01T10:00:00Z", updated_at: "2026-01-01T10:00:00Z", po_number: "PO-1",
      delivery_mode: "truck", clientes: { id: "A", nome: "Ann", email: "a@x.test" },
    },
    pedido_itens: [{ id: "i1", pedido_id: "o1", produto_id: "p1", nome_produto: "Widget", sku: "W", preco_unitario: 10, quantidade: 1, subtotal: 10 }],
    clientes: [{ id: "A", empresa: "Alpha" }, { id: "B", empresa: "Beta" }],
    produtos: [{ id: "p1", nome: "Widget", sku: "W", preco: 99 }],
  };
});
afterEach(() => cleanup());

// Sem @testing-library/dom no projeto: o minimo sobre react-dom.
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;
const cleanup = () => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; };
const render = (ui: any) => {
  const div = document.body.appendChild(document.createElement("div"));
  act(() => { root = createRoot(div); root.render(ui); });
};
const all = (selector: string) => Array.from(document.querySelectorAll<any>(selector));
const textOf = (e: Element) => (e.textContent ?? "").trim();
const withText = (text: string) => all("body *").filter((e) => !e.children.length && textOf(e) === text);
const buttons = (name: RegExp | string) =>
  all("button").filter((b) => (typeof name === "string" ? textOf(b) === name : name.test(textOf(b))));
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
async function waitFor<T>(check: () => T): Promise<T> {
  for (let i = 0; ; i++) {
    try { return check(); } catch (e) { if (i > 100) throw e; }
    await flush();
  }
}
const find = <T,>(get: () => T | undefined) => waitFor(() => { const e = get(); expect(e).toBeTruthy(); return e as T; });
const type = (el: any, value: string) => act(() => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value);
  el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
});
const click = (el: any) => act(() => { el.click(); });
const blur = (el: any) => act(() => { el.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });

const open = (id: string) => render(
  <MemoryRouter initialEntries={[`/admin/orders/${id}`]}>
    <Routes><Route path="/admin/orders/:id" element={<OrderDetail />} /></Routes>
  </MemoryRouter>,
);
const createButton = () => buttons(/Create Order/)[0] as HTMLButtonElement;
const customerSelect = () => all("select")[0];
const shows = (text: string) => withText(text).length > 0;
const search = () => all('input[placeholder="Search by name or SKU..."]')[0];

async function draftWithWidget() {
  open("new");
  await find(() => all("option").find((o) => textOf(o) === "Beta"));
  type(customerSelect(), "A");
  click(buttons(/Add product/)[0]);
  type(search(), "Wid");
  click(await find(() => buttons(/Widget/)[0]));
  return find<HTMLInputElement>(() => all('input[aria-label="Quantity of Widget"]')[0]);
}

describe("Create Order: draft", () => {
  it("changing the customer reprices the draft, and the order and emails use the new price", async () => {
    await draftWithWidget();
    expect(shows("$ 50.00")).toBe(true);
    type(customerSelect(), "B");
    await waitFor(() => expect(shows("$ 65.00")).toBe(true));
    expect(shows("$ 50.00")).toBe(false);
    click(createButton());
    await waitFor(() => expect(h.invoke).toHaveBeenCalled());
    expect(h.writes.find((w) => w.table === "pedido_itens")!.payload[0]).toMatchObject({ preco_unitario: 65, subtotal: 65 });
    const email = h.invoke.mock.calls.find((c: any[]) => c[1].body.type === "new_order_customer");
    expect(email[1].body.items[0].preco_unitario).toBe(65);
  });

  it("blocks creation while the new customer's prices are missing, and retries", async () => {
    await draftWithWidget();
    const ok = h.prices;
    h.prices = vi.fn(async () => { throw new Error("offline"); });
    type(customerSelect(), "B");
    const retry = await find(() => buttons("Retry prices")[0]);
    expect(createButton().disabled).toBe(true);
    h.prices = ok;
    click(retry);
    await waitFor(() => expect(createButton().disabled).toBe(false));
    expect(shows("$ 65.00")).toBe(true);
  });

  it("a late answer for the previous customer is ignored", async () => {
    await draftWithWidget();
    let late!: (v: any) => void;
    const ok = h.prices;
    h.prices = vi.fn(() => new Promise((r) => { late = r; }));
    type(customerSelect(), "B");
    h.prices = ok;
    type(customerSelect(), "A");
    await act(async () => { late({ p1: { price: 65 } }); });
    await flush();
    expect(shows("$ 65.00")).toBe(false);
    expect(createButton().disabled).toBe(false);
  });

  it("the quantity can be erased and retyped without a forced 1", async () => {
    const qty = await draftWithWidget();
    type(qty, "");
    expect(qty.value).toBe("");
    expect(createButton().disabled).toBe(true);
    type(qty, "50");
    expect(qty.value).toBe("50");
    expect(createButton().disabled).toBe(false);
  });
});

async function existing() {
  const view = open("o1");
  await find(() => withText("Widget")[0]);
  await flush();
  return view;
}
const price = () => all('input[title="Manual price override (special price)"]')[0] as HTMLInputElement;
const field = (label: string) => {
  const cell = all("td").find((td) => textOf(td) === label)!.nextElementSibling!;
  return cell.querySelector("input, select") as HTMLInputElement;
};
const itemWrites = () => h.writes.filter((w) => w.table === "pedido_itens");

describe("existing order", () => {
  it("reloading after a price change keeps unsaved fields and takes database changes in the others", async () => {
    await existing();
    type(field("Tracking #"), "TRK-9");
    h.db.order = { ...h.db.order, po_number: "PO-2" };
    type(price(), "12");
    blur(price());
    await waitFor(() => expect(field("Purchase order").value).toBe("PO-2"));
    expect(field("Tracking #").value).toBe("TRK-9");
  });

  it("after Save, a later reload follows the database again", async () => {
    await existing();
    type(field("Tracking #"), "TRK-9");
    click(buttons("Save and stay on page")[0]);
    await waitFor(() => expect(h.toast.success).toHaveBeenCalledWith("Order saved"));
    h.db.order = { ...h.db.order, tracking_number: "FROM-DB" };
    type(price(), "12");
    blur(price());
    await waitFor(() => expect(field("Tracking #").value).toBe("FROM-DB"));
  });

  it.each(["", "-5"])("price %j is not saved and the old price comes back", async (typed) => {
    await existing();
    type(price(), typed);
    blur(price());
    await waitFor(() => expect(price().value).toBe("10"));
    expect(itemWrites()).toEqual([]);
    expect(h.toast.error).toHaveBeenCalled();
  });

  it("an explicit 0 is still saved", async () => {
    await existing();
    type(price(), "0");
    blur(price());
    await waitFor(() => expect(h.toast.success).toHaveBeenCalledWith("Price updated"));
    expect(itemWrites()[0].payload).toMatchObject({ preco_unitario: 0, subtotal: 0 });
  });

  it("deleting an order is a single delete (the cascade takes the items), and 0 rows is a failure", async () => {
    h.db.role = "admin";
    h.db.order.status = "complete";
    await existing();
    vi.spyOn(window, "confirm").mockReturnValue(true);
    h.db.blocked = true;
    click(buttons("Delete order")[0]);
    await waitFor(() => expect(h.toast.error).toHaveBeenCalledWith(expect.stringMatching(/delete the order: nothing/)));
    h.db.blocked = false;
    click(buttons("Delete order")[0]);
    await waitFor(() => expect(h.toast.success).toHaveBeenCalledWith("Order deleted"));
    expect(h.writes.filter((w) => w.op === "delete").map((w) => w.table)).toEqual(["pedidos", "pedidos"]);
  });

  it("zero affected rows on price, line field and delete is reported as failure", async () => {
    await existing();
    h.db.blocked = true;
    type(price(), "12");
    blur(price());
    await waitFor(() => expect(h.toast.error).toHaveBeenCalledWith(expect.stringMatching(/saving price: nothing/)));
    await flush();
    const backorder = all('input[type="checkbox"]')[1] as HTMLInputElement;
    click(backorder);
    await waitFor(() => expect(h.toast.error).toHaveBeenCalledWith(expect.stringMatching(/saving backorder: nothing/)));
    await waitFor(() => expect(backorder.checked).toBe(false));
    vi.spyOn(window, "confirm").mockReturnValue(true);
    click([...price().closest("tr")!.querySelectorAll("button")].pop());
    await waitFor(() => expect(h.toast.error).toHaveBeenCalledWith(expect.stringMatching(/removing item: nothing/)));
    expect(h.toast.success).not.toHaveBeenCalled();
  });

  it("warehouse: money and items are locked; status, tracking and delivery date stay", async () => {
    h.perms = { ...DEFAULT_PERMISSIONS.warehouse };
    await existing();
    for (const label of ["Shipping costs", "Shipping option", "Payment option"]) {
      expect(field(label).disabled, label).toBe(true);
    }
    for (const box of all('input[type="checkbox"]')) expect((box as HTMLInputElement).disabled).toBe(true);
    expect(price().disabled).toBe(true);
    expect((buttons(/Add product to order/)[0] as HTMLButtonElement).disabled).toBe(true);
    expect(field("Order status").disabled).toBe(false);
    expect(field("Delivery date").disabled).toBe(false);
    expect(field("Purchase order").disabled).toBe(false);

    // Salvar sem mudar nada nao pode avisar o cliente (delivery_mode fica fora do payload).
    click(buttons("Save and stay on page")[0]);
    await waitFor(() => expect(h.toast.success).toHaveBeenCalledWith("No changes to save"));
    expect(h.invoke).not.toHaveBeenCalled();
    type(field("Tracking #"), "TRK-1");
    click(buttons("Save and stay on page")[0]);
    await waitFor(() => expect(h.invoke).toHaveBeenCalled());
    expect(h.writes[h.writes.length - 1].payload).toEqual({
      tracking_number: "TRK-1",
    });
  });

  it("edit_orders without change_order_status locks only the status", async () => {
    h.perms = { edit_orders: true };
    await existing();
    expect(field("Order status").disabled).toBe(true);
    expect(price().disabled).toBe(false);
  });

  it("no permission at all: no Save button, with the reason on screen", async () => {
    h.perms = {};
    await existing();
    expect(buttons("Save")).toEqual([]);
    expect(document.body.textContent).toMatch(/Read-only —/);
    expect(field("Tracking #").disabled).toBe(true);
  });
});

describe("cancelar pedido com cobranca de cartao aberta", () => {
  async function cancela(extra: Record<string, unknown>) {
    await existing();
    h.db.order = { ...h.db.order, status: "cancelled", ...extra };
    type(field("Order status"), "cancelled");
    for (let i = 0; i < 5; i++) await flush();
    return h.invoke.mock.calls.filter((c: any[]) => c[0] === "stripe-checkout");
  }

  it("pede para abandonar a cobranca", async () => {
    const calls = await cancela({ payment_intent_id: "pi_1" });
    expect(calls.map((c: any[]) => c[1].body)).toEqual([{ action: "abandon_payment_intent", pedido_id: "o1" }]);
    expect(h.toast.error).not.toHaveBeenCalled();
  });

  it.each([
    ["sem intencao", {}],
    ["pago", { payment_intent_id: "pi_1", is_paid: true }],
    ["cancelamento barrado no banco", { payment_intent_id: "pi_1", status: "submitted" }],
  ])("%s: nao chama", async (_n, extra) => {
    expect(await cancela(extra)).toEqual([]);
    expect(h.toast.error).not.toHaveBeenCalled();
  });

  const recusa = (error: string) => vi.fn(async () => ({
    data: null, error: { message: "non-2xx", context: { json: async () => ({ error }) } },
  }));

  it("falha ao abandonar: avisa o admin e o cancelamento fica", async () => {
    h.invoke = recusa("Payment cannot be abandoned (status: processing)");
    await cancela({ payment_intent_id: "pi_1" });
    expect(h.toast.success).toHaveBeenCalledWith("Status updated");
    expect(h.toast.error).toHaveBeenCalledWith(expect.stringMatching(/was cancelled.*status: processing/));
    expect(field("Order status").value).toBe("cancelled");
  });

  it.each(["Unknown action. Use: create_payment_intent, confirm_payment", "Stripe is not enabled. Configure it in Settings."])(
    "sem aviso falso: %s", async (erro) => {
      h.invoke = recusa(erro);
      expect(await cancela({ payment_intent_id: "pi_1" })).toHaveLength(1);
      expect(h.toast.error).not.toHaveBeenCalled();
    });
});

describe("status recusado sem erro (0 linhas)", () => {
  it("avisa erro, volta ao status real e nao envia nem libera nada", async () => {
    h.db.order = { ...h.db.order, payment_intent_id: "pi_1" };
    await existing();
    h.db.blocked = true;
    type(field("Order status"), "cancelled");
    await waitFor(() => expect(h.toast.error).toHaveBeenCalledWith(expect.stringMatching(/^Failed to update status: nothing was changed/)));
    for (let i = 0; i < 5; i++) await flush();
    expect(field("Order status").value).toBe("submitted");
    expect(h.toast.success).not.toHaveBeenCalled();
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it("gravacao aceita continua enviando o e-mail de status", async () => {
    await existing();
    type(field("Order status"), "cancelled");
    await waitFor(() => expect(h.toast.success).toHaveBeenCalledWith("Status updated"));
    expect(h.invoke).toHaveBeenCalledWith("send-email", expect.anything());
  });
});
