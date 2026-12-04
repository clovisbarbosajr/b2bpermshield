// Executa o handler REAL do stripe-checkout com Stripe e banco FALSOS.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { fatiaEntre } from "../../../src/test/fatia";

type Opcoes = {
  total?: number; pi?: Record<string, unknown>;
  falhaCarimbo?: boolean; carimboZeroLinhas?: boolean; falhaReleitura?: boolean;
  aoCarimbar?: (p: any) => void; antesDeMarcar?: (p: any) => void;
  status?: string; evento?: string; aoCriar?: (p: any) => void; falhaCancelar?: boolean; aoCancelar?: (p: any) => void; gravada?: string; pago?: boolean; papel?: string;
  uid?: string; donoDoPedido?: string; liberada?: unknown; erroRpc?: boolean;
};

// Titular "pai" com dois funcionarios.
const FICHAS: Record<string, string> = { pai: "u-pai", sub: "u-sub", irmao: "u-irmao" };

function montar(o: Opcoes = {}) {
  const pedido: any = { id: "p1", status: o.status ?? "submitted", total: o.total ?? 100, is_paid: !!o.pago, payment_intent_id: o.gravada ?? null, admin_notes: null };
  const config = { stripe_enabled: true, stripe_secret_key: "sk_fake", stripe_webhook_secret: "wh_fake" };
  const db = {
    from: (tabela: string) => {
      const filtros: [string, unknown][] = [];
      const diferentes: [string, unknown][] = [];
      let patch: any = null;
      const executar = () => {
        if (tabela === "clientes") return { data: [], error: null };
        if (tabela === "configuracoes") return { data: [config], error: null };
        if (tabela === "user_roles") return { data: [{ role: o.papel ?? "admin" }], error: null };
        if (patch) {
          if (patch.payment_intent_id && !patch.is_paid) {
            if (o.falhaCarimbo) return { data: null, error: { message: "boom" } };
            if (o.carimboZeroLinhas) return { data: [], error: null };
          }
          if (patch.is_paid) o.antesDeMarcar?.(pedido);
        }
        if (o.falhaReleitura && tabela === "pedidos" && !patch && pedido.payment_intent_id === "pi_1") return { data: null, error: { message: "read boom" } };
        if (!filtros.every(([c, v]) => pedido[c] === v) || diferentes.some(([c, v]) => pedido[c] === v)) return { data: [], error: null };
        if (patch) {
          Object.assign(pedido, patch);
          if (patch.payment_intent_id && !patch.is_paid) o.aoCarimbar?.(pedido);
        }
        const dono = o.donoDoPedido ?? "pai";
        return { data: [{ ...pedido, cliente_id: dono, clientes: { user_id: FICHAS[dono] } }], error: null };
      };
      const q: any = {
        select: () => q, limit: () => q,
        eq: (c: string, v: unknown) => { filtros.push([c, v]); return q; },
        is: (c: string, v: unknown) => { filtros.push([c, v]); return q; },
        neq: (c: string, v: unknown) => { diferentes.push([c, v]); return q; },
        update: (p: any) => { patch = p; return q; },
        maybeSingle: async () => { const r = executar(); return { data: r.data?.[0] ?? null, error: r.error }; },
        then: (ok: any, no: any) => Promise.resolve(executar()).then(ok, no),
      };
      return q;
    },
    auth: { getUser: async () => ({ data: { user: { id: o.uid ?? "u1" } } }) },
  };
  // A RPC so existe no cliente criado com a chave anon + o JWT de quem chamou.
  const criarCliente = (_url: string, chave: string, opcoes?: any) =>
    chave !== "SUPABASE_ANON_KEY" ? db : {
      ...db,
      rpc: async (nome: string) => {
        if (nome !== "cliente_conta_liberada" || opcoes?.global?.headers?.Authorization !== "Bearer u") throw new Error("rpc errada: " + nome);
        return o.erroRpc ? { data: true, error: { message: "rpc boom" } } : { data: "liberada" in o ? o.liberada : true, error: null };
      },
    };
  const criadas: any[] = [], canceladas: string[] = [];
  const pi = { id: "pi_1", status: "succeeded", currency: "usd", amount_received: 10000, metadata: { pedido_id: "p1" }, ...o.pi };
  class Stripe {
    paymentIntents = {
      create: async (a: any) => { criadas.push(a); o.aoCriar?.(pedido); return { id: "pi_1", client_secret: "sec" }; },
      retrieve: async () => pi,
      cancel: async (id: string) => {
        if (o.falhaCancelar) throw new Error("cannot cancel");
        o.aoCancelar?.(pedido); canceladas.push(id);
      },
    };
    webhooks = { constructEventAsync: async () => ({ type: o.evento ?? "payment_intent.succeeded", id: "evt", data: { object: pi } }) };
  }
  const fonte = readFileSync("supabase/functions/stripe-checkout/index.ts", "utf8")
    .replace(/^import \{ createClient \} from "[^"]+";/m, "const { createClient } = __deps;")
    .replace(/^import Stripe from "[^"]+";/m, "const Stripe = __deps.Stripe;");
  const js = ts.transpileModule(fonte, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } })
    .outputText.replace(/^export \{\};?$/gm, "");
  let handler!: (r: Request) => Promise<Response>;
  new Function("__deps", "Deno", "console", js)(
    { createClient: criarCliente, Stripe }, { env: { get: (k: string) => k }, serve: (h: any) => { handler = h; } }, { log() {}, error() {} });
  const chamar = async (body: unknown, headers: Record<string, string> = { Authorization: "Bearer u" }) => {
    const r = await handler(new Request("http://fn.test", { method: "POST", headers, body: JSON.stringify(body) }));
    return { status: r.status, body: await r.json() as any };
  };
  const webhook = () => chamar({}, { "stripe-signature": "sig" });
  const confirmar = () => chamar({ action: "confirm_payment", payment_intent_id: "pi_1" });
  const criar = () => chamar({ action: "create_payment_intent", pedido_id: "p1", currency: "jpy", amount: 1 });
  const abandonar = () => chamar({ action: "abandon_payment_intent", pedido_id: "p1" });
  return { pedido, criadas, canceladas, webhook, confirmar, criar, abandonar };
}

describe("stripe-checkout: so marca pago pelo total atual em USD", () => {
  it("valor certo marca pago nos dois caminhos", async () => {
    const a = montar(); await a.webhook(); expect(a.pedido.is_paid).toBe(true);
    const b = montar(); expect((await b.confirmar()).body.status).toBe("succeeded"); expect(b.pedido.is_paid).toBe(true);
  });

  const divergencias: [string, Opcoes][] = [
    ["total maior que o recebido", { total: 150 }],
    ["moeda diferente", { pi: { currency: "jpy" } }],
    ["total muda entre a leitura e a gravacao", { antesDeMarcar: (p) => { p.total = 150; } }],
  ];
  for (const [nome, o] of divergencias) {
    it(`${nome}: nao marca e registra para conciliacao, uma vez so`, async () => {
      for (const caminho of ["webhook", "confirmar"] as const) {
        const t = montar(o);
        const r = await t[caminho]();
        await t[caminho]();
        expect(r.status).toBe(200);
        if (caminho === "confirmar") expect(r.body.status).toBe("amount_mismatch");
        expect(t.pedido.is_paid).toBe(false);
        expect(t.pedido.admin_notes.match(/MANUAL RECONCILIATION/g)).toHaveLength(1);
        expect(t.pedido.admin_notes).toContain("pi_1");
      }
    });
  }

  it("cria a intencao em usd com o total do banco", async () => {
    const t = montar();
    expect((await t.criar()).body.client_secret).toBe("sec");
    expect(t.criadas[0]).toMatchObject({ currency: "usd", amount: 10000 });
    expect(t.pedido.payment_intent_id).toBe("pi_1");
    expect(t.canceladas).toEqual([]);
  });

  it("falha (erro ou zero linhas) ao gravar payment_intent_id cancela a intent", async () => {
    for (const o of [{ falhaCarimbo: true }, { carimboZeroLinhas: true }]) {
      const t = montar(o);
      const r = await t.criar();
      expect(r.status).toBe(409);
      expect(r.body.client_secret).toBeUndefined();
      expect(t.canceladas).toEqual(["pi_1"]);
    }
  });

  const mudou: Opcoes = { aoCarimbar: (p) => { p.total = 150; } };
  it("total mudou depois do carimbo: cancela, devolve erro e solta payment_intent_id", async () => {
    const t = montar(mudou);
    const r = await t.criar();
    expect(r.status).toBe(409);
    expect(r.body.client_secret).toBeUndefined();
    expect(t.canceladas).toEqual(["pi_1"]);
    expect(t.pedido.payment_intent_id).toBeNull();
  });

  it("releitura do total falha: cancela e solta payment_intent_id", async () => {
    const t = montar({ falhaReleitura: true });
    expect((await t.criar()).status).toBe(409);
    expect(t.canceladas).toEqual(["pi_1"]);
    expect(t.pedido.payment_intent_id).toBeNull();
  });

  it("total mudou mas o cancelamento falhou: payment_intent_id fica", async () => {
    const t = montar({ ...mudou, falhaCancelar: true });
    expect((await t.criar()).status).toBe(409);
    expect(t.pedido.payment_intent_id).toBe("pi_1");
  });

  it("total mudou e outra intencao ja foi carimbada: nao apaga a dela", async () => {
    const t = montar({ ...mudou, aoCancelar: (p) => { p.payment_intent_id = "pi_2"; } });
    await t.criar();
    expect(t.pedido.payment_intent_id).toBe("pi_2");
  });
});

describe("stripe-checkout: nao sobrescreve cobranca", () => {
  for (const [nome, o] of [["outra intencao em curso", { gravada: "pi_0" }], ["pedido pago no meio", { aoCriar: (p) => { p.is_paid = true; } }]] as [string, Opcoes][]) {
    it(`${nome}: cancela a intencao nova e nao grava nada`, async () => {
      const t = montar(o);
      const r = await t.criar();
      expect(r.status).toBe(409);
      expect(r.body.client_secret).toBeUndefined();
      expect(t.canceladas).toEqual(["pi_1"]);
      expect(t.pedido.payment_intent_id).toBe(o.gravada ?? null);
    });
  }
});

describe("stripe-checkout: pedido fechado e tentativa falha", () => {
  for (const o of [{ status: "cancelled" }, { status: "cancelado" }, { status: "complete" }, { status: "concluido" }, { pago: true }] as Opcoes[]) {
    it(`nao cria cobranca: ${JSON.stringify(o)}`, async () => {
      const t = montar(o);
      const r = await t.criar();
      expect(r.status).toBe(409);
      expect(r.body.client_secret).toBeUndefined();
      expect(t.criadas).toHaveLength(0);
    });
  }

  it("pedido cancelado entre a leitura e o carimbo: cancela a intencao", async () => {
    const t = montar({ aoCriar: (p) => { p.status = "cancelled"; } });
    expect((await t.criar()).status).toBe(409);
    expect(t.canceladas).toEqual(["pi_1"]);
    expect(t.pedido.payment_intent_id).toBeNull();
  });

  it("payment_failed nao cancela; o succeeded seguinte marca pago num pedido aberto", async () => {
    const o: Opcoes = { evento: "payment_intent.payment_failed", gravada: "pi_1" };
    const t = montar(o);
    t.pedido.admin_notes = "nota do admin";
    await t.webhook(); await t.webhook();
    expect(t.pedido.status).toBe("submitted");
    expect(t.pedido.admin_notes.startsWith("nota do admin\n")).toBe(true);
    expect(t.pedido.admin_notes.match(/attempt failed/g)).toHaveLength(1);
    o.evento = "payment_intent.succeeded";
    await t.webhook();
    expect([t.pedido.status, t.pedido.is_paid]).toEqual(["submitted", true]);
  });

  const cancelados: [string, Opcoes][] = [
    ["ja cancelado", { status: "cancelled" }],
    ["cancelado entre a leitura e a gravacao", { antesDeMarcar: (p) => { p.status = "cancelled"; } }],
  ];
  for (const [nome, o] of cancelados) {
    it(`pagamento em pedido ${nome}: nao marca pago, registra`, async () => {
      const t = montar(o);
      expect((await t.confirmar()).body.status).toBe("amount_mismatch");
      expect(t.pedido.is_paid).toBe(false);
      expect(t.pedido.admin_notes).toContain("MANUAL RECONCILIATION");
    });
  }
});

describe("stripe-checkout: abandonar cobranca de cartao recusado", () => {
  const recusado = { pi: { status: "requires_payment_method", amount_received: 0 }, gravada: "pi_1" };

  it("cancela na Stripe e so entao solta o campo; repetir nao quebra", async () => {
    const t = montar(recusado);
    expect((await t.abandonar()).body.success).toBe(true);
    expect(t.canceladas).toEqual(["pi_1"]);
    expect(t.pedido.payment_intent_id).toBeNull();
    expect((await t.abandonar()).body.success).toBe(true);
  });

  it("intencao ja cancelada: solta sem cancelar de novo", async () => {
    const t = montar({ ...recusado, pi: { status: "canceled" } });
    await t.abandonar();
    expect(t.canceladas).toEqual([]);
    expect(t.pedido.payment_intent_id).toBeNull();
  });

  const recusas: [string, Opcoes][] = [
    ["paga", { ...recusado, pi: { status: "succeeded" } }],
    ["processando", { ...recusado, pi: { status: "processing" } }],
    ["a capturar", { ...recusado, pi: { status: "requires_capture" } }],
    ["de outro pedido", { ...recusado, pi: { status: "requires_payment_method", metadata: { pedido_id: "p9" } } }],
    ["cancelamento falha", { ...recusado, falhaCancelar: true }],
    ["pedido ja pago", { ...recusado, pago: true }],
    ["chamador sem posse", { ...recusado, papel: "cliente" }],
  ];
  for (const [nome, o] of recusas) {
    it(`${nome}: o campo fica`, async () => {
      const t = montar(o);
      const r = await t.abandonar();
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(t.canceladas).toEqual([]);
      expect(t.pedido.payment_intent_id).toBe("pi_1");
    });
  }
});

describe("stripe-checkout: posse do pedido", () => {
  // A regra de conta liberada mora no banco; aqui a RPC devolve o que ele devolveria.
  const negados: [string, Opcoes][] = [
    ["funcionario desativado no pedido do pai", { uid: "u-sub", donoDoPedido: "pai", liberada: false }],
    ["funcionario desativado no pedido de colega", { uid: "u-sub", donoDoPedido: "irmao", liberada: false }],
    ["funcionario desativado no proprio pedido", { uid: "u-sub", donoDoPedido: "sub", liberada: false }],
    ["funcionario ativo no pedido do pai", { uid: "u-sub", donoDoPedido: "pai" }],
    ["funcionario ativo no pedido de colega", { uid: "u-sub", donoDoPedido: "irmao" }],
    ["cliente de fora", { uid: "u-alheio", donoDoPedido: "pai" }],
    ["titular suspenso", { uid: "u-pai", donoDoPedido: "pai", liberada: false }],
    ["funcionario de titular suspenso", { uid: "u-sub", donoDoPedido: "sub", liberada: false }],
    ["erro na RPC", { uid: "u-pai", donoDoPedido: "pai", erroRpc: true }],
    ["RPC sem booleano", { uid: "u-pai", donoDoPedido: "pai", liberada: null }],
  ];
  const acoes: [string, "criar" | "abandonar" | "confirmar", Opcoes][] = [
    ["criar", "criar", {}],
    ["abandonar", "abandonar", { gravada: "pi_1", pi: { status: "requires_payment_method" } }],
    ["confirmar pago", "confirmar", { gravada: "pi_1" }],
    ["confirmar nao pago", "confirmar", { gravada: "pi_1", pi: { status: "requires_action" } }],
  ];

  for (const [quem, o] of negados) {
    it.each(acoes)(`${quem}: %s da 403 sem efeito`, async (_n, acao, extra) => {
      const t = montar({ ...extra, ...o, papel: "cliente" });
      const antes = { ...t.pedido };
      const r = await t[acao]();
      expect(r.status).toBe(403);
      expect(r.body).toEqual({ error: "not allowed for this order" });
      expect([t.criadas, t.canceladas]).toEqual([[], []]);
      expect(t.pedido).toEqual(antes);
    });
  }

  const aceitos: [string, Opcoes][] = [
    ["titular ativo", { papel: "cliente", uid: "u-pai", donoDoPedido: "pai" }],
    ["funcionario ativo no proprio pedido", { papel: "cliente", uid: "u-sub", donoDoPedido: "sub" }],
    ["admin", { papel: "admin", liberada: false }],
    ["manager", { papel: "manager", liberada: false }],
  ];
  for (const [quem, o] of aceitos) {
    it.each(acoes)(`${quem}: %s da 200`, async (_n, acao, extra) => {
      expect((await montar({ ...extra, ...o })[acao]()).status).toBe(200);
    });
  }

  it("warehouse no pedido de cliente continua 403", async () => {
    expect((await montar({ papel: "warehouse" }).criar()).status).toBe(403);
  });
});

describe("Checkout: cartao", () => {
  const tela = readFileSync("src/pages/portal/Checkout.tsx", "utf8").replace(/\r\n/g, "\n");

  it("erro ao criar a cobranca mostra o motivo do corpo", () => {
    const bloco = fatiaEntre(tela, "if (piError || !piData?.client_secret) {", "const pagamentoIncerto", 15);
    expect(bloco).toContain("await motivoDaEdge(piData, piError,");
  });

  // EXECUTA o trecho real da tela, da confirmacao do cartao ate antes do "succeeded".
  async function cartao(confirmacao: any, abandonoErro: unknown = null, motivo = "") {
    const trecho = fatiaEntre(tela, "const pagamentoIncerto = () => {", "if (paymentIntent?.status === \"succeeded\")", 50);
    const js = ts.transpileModule(`async function f() {
${trecho}
return "segue";
}`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    const passos: string[] = [];
    const anota = (p: string) => { passos.push(p); };
    const deps = {
      toast: { error: (m: string) => anota("toast:" + m) },
      supabase: { functions: { invoke: async (_f: string, a: any) => { anota("invoke:" + a.body.action); return { error: abandonoErro }; } } },
      stripeRef: { current: { confirmCardPayment: async () => confirmacao } },
      cardElementRef: { current: {} }, orderPlacedRef: { current: false },
      piData: { client_secret: "sec", payment_intent_id: "pi_ref" }, pedido: { id: "p1", numero: 7 },
      motivoDaEdge: async () => motivo,
      desfazerPedido: async () => anota("desfazer"), clearCart: () => anota("limpar"),
      navigate: (to: string) => anota("ir:" + to), setLoading: () => {}, console: { error() {} },
    };
    const fim = await new Function(...Object.keys(deps), js + "\nreturn f();")(...Object.values(deps));
    return { passos, fim, colocado: deps.orderPlacedRef.current };
  }
  const recusado = { error: { message: "declined" } };

  it("recusado e abandonado: abandona ANTES da mensagem, diz que falhou e desfaz", async () => {
    const r = await cartao(recusado);
    expect(r.passos).toEqual(["invoke:abandon_payment_intent", "toast:Payment failed: declined", "desfazer"]);
  });

  it("funcao antiga e cartao recusado: avisa a falha, mantem o carrinho e nao desfaz", async () => {
    const r = await cartao({ error: { message: "declined", type: "card_error" } }, { message: "400" }, "Unknown action. Use: x");
    expect(r.passos).toHaveLength(2);
    expect(r.passos[1]).toMatch(/Payment failed: declined.*Order #7/);
    expect(r.colocado).toBe(false);
  });

  for (const [nome, error] of [
    ["erro de rede", { message: "x", type: "api_connection_error" }],
    ["intencao ja paga", { message: "x", type: "card_error", payment_intent: { status: "succeeded" } }],
  ] as [string, any][]) {
    it(`funcao antiga e ${nome}: continua incerto`, async () => {
      const r = await cartao({ error }, { message: "400" }, "Unknown action. Use: x");
      expect(r.passos.join()).toContain("Do NOT pay again");
    });
  }

  for (const [nome, confirmacao, erro, antes] of [
    ["abandono recusado", recusado, { message: "409" }, ["invoke:abandon_payment_intent"]],
    ["processando", { paymentIntent: { status: "processing" } }, null, []],
  ] as [string, any, unknown, string[]][]) {
    it(`${nome}: nao desfaz, avisa para nao pagar de novo, limpa o carrinho e vai aos pedidos`, async () => {
      const r = await cartao(confirmacao, erro);
      expect(r.passos.slice(0, antes.length)).toEqual(antes);
      const resto = r.passos.slice(antes.length);
      expect(resto[0]).toMatch(/^toast:.*Do NOT pay again.*pi_ref/);
      expect(resto.slice(1)).toEqual(["limpar", "ir:/portal/pedidos"]);
      expect(r.passos.join()).not.toContain("Payment failed");
      expect(r.colocado).toBe(true);
    });
  }

  it("pago segue para a confirmacao, e o navegador nunca limpa o campo", async () => {
    expect((await cartao({ paymentIntent: { status: "succeeded" } })).fim).toBe("segue");
    expect(tela).not.toMatch(/payment_intent_id:\s*null/);
  });
});

describe("Checkout: confirmacao do pagamento no servidor", () => {
  const tela = readFileSync("src/pages/portal/Checkout.tsx", "utf8").replace(/\r\n/g, "\n");

  // EXECUTA o trecho real da tela, do confirm_payment ate a navegacao.
  async function confirmar(resposta: { data: unknown; error: unknown }) {
    const trecho = fatiaEntre(tela, "const { data: confData, error: confError }", "toast.error(\"Payment not completed.", 70);
    const js = ts.transpileModule(`async function f() { if (true) {\n${trecho}\n}`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    const toasts: [string, any][] = [];
    const passos: string[] = [];
    const deps = {
      toast: { error: (_m: string, o?: any) => toasts.push(["error", o]), success: (_m: string, o?: any) => toasts.push(["success", o]) },
      supabase: { functions: { invoke: async () => resposta } },
      paymentIntent: { id: "pi_ref", status: "succeeded" }, pedido: { id: "p1", numero: 7 }, recalculated: [], emailOrder: {},
      clienteId: "c", customerEmail: "", customerName: "", customerCompany: "", customerPhone: "", finalTotal: 1,
      fireOrderNotifications: async () => {}, orderPlacedRef: { current: false }, clearCart: () => passos.push("limpar"),
      navigate: (to: string) => passos.push("ir:" + to), setLoading: () => {}, console: { error() {} },
    };
    await new Function(...Object.keys(deps), js + "\nreturn f();")(...Object.values(deps));
    return { toasts, passos };
  }

  it.each([
    ["erro da funcao", { data: null, error: { message: "500" } }],
    ["valor divergente", { data: { status: "amount_mismatch" }, error: null }],
  ])("%s: so o erro, fixo na tela, e limpa o carrinho", async (_n, resposta) => {
    const r = await confirmar(resposta);
    expect(r.toasts).toEqual([["error", { duration: Infinity }]]);
    expect(r.passos).toEqual(["limpar", "ir:/portal/pedidos"]);
  });

  it("confirmado: so o sucesso", async () => {
    const r = await confirmar({ data: { status: "succeeded" }, error: null });
    expect(r.toasts.map((t) => t[0])).toEqual(["success"]);
    expect(r.passos).toEqual(["limpar", "ir:/portal/pedidos"]);
  });
});
