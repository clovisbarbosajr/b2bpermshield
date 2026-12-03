// Executa os handlers REAIS (send-email, notify-dispatch, company-member, generate-pdf) com banco,
// provedor de e-mail e pdf-lib FALSOS. Nada sai da maquina.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { Buffer } from "node:buffer";
import { DEFAULT_PERMISSIONS } from "../../../src/lib/permissions";
import { ruaComNumero } from "../../../src/lib/ruaComNumero";

type Row = Record<string, any>;

type Reserva = (a: { _chave: string; _max: number }) => { data: unknown; error: unknown };
// Sem `reservar`, a RPC "nao existe" (SQL ainda nao publicado).
function fakeDb(tabelas: Record<string, Row[]>, extra: { linkError?: string; user?: Row | null; reservar?: Reserva; teto?: boolean; falhaResend?: boolean; rlsErro?: string } = {}) {
  const logs: Row[] = [];
  const soltas: unknown[] = [];
  const consulta = (nome: string) => {
    const filtros: ((r: Row) => boolean)[] = [];
    let head = false, faixa: [number, number] | null = null, max = Infinity;
    const linhas = () => {
      let l = (tabelas[nome] ?? []).filter((r) => filtros.every((f) => f(r)));
      if (faixa) l = l.slice(faixa[0], faixa[1] + 1);
      return l.slice(0, max);
    };
    const q: any = {
      select: (_c?: string, o?: any) => { head = !!o?.head; return q; },
      eq: (c: string, v: any) => { filtros.push((r) => r[c] === v); return q; },
      ilike: (c: string, v: string) => { const alvo = v.replace(/\\/g, "").toLowerCase(); filtros.push((r) => String(r[c] ?? "").toLowerCase() === alvo); return q; },
      in: (c: string, v: any[]) => { filtros.push((r) => v.includes(r[c])); return q; },
      or: (e: string) => { const p = e.split(",").map((s) => s.split(".eq.")); filtros.push((r) => p.some(([c, v]) => r[c] === v)); return q; },
      gte: () => q, is: () => q, order: () => q,
      range: (a: number, b: number) => { faixa = [a, b]; return q; },
      limit: (n: number) => { max = n; return q; },
      maybeSingle: async () => ({ data: linhas()[0] ?? null, error: null }),
      single: async () => ({ data: linhas()[0] ?? null, error: null }),
      delete: () => ({ eq: async (_c: string, id: unknown) => { soltas.push(id); return { error: null }; } }),
      insert: (v: Row) => { if (nome === "notification_log") logs.push(v); return q; },
      update: () => q, upsert: () => q,
      then: (ok: any, no: any) => Promise.resolve(head ? { count: linhas().length, error: null } : { data: linhas(), count: linhas().length, error: null }).then(ok, no),
    };
    return q;
  };
  const cliente = {
    from: consulta,
    rpc: async (fn: string, args: any) => {
      if (fn === "reservar_envio") return extra.reservar ? extra.reservar(args) : { data: null, error: { code: "PGRST202", message: "missing" } };
      return { data: fn === "envio_permitido" ? { ok: !extra.teto, motivo: "teto" } : null, error: null };
    },
    auth: {
      getUser: async () => ({ data: { user: extra.user ?? null } }),
      admin: {
        generateLink: async () => extra.linkError
          ? { data: null, error: { message: extra.linkError } }
          : { data: { properties: { action_link: "https://link.test/x" } }, error: null },
        createUser: async () => ({ data: null, error: { message: "exists" } }),
        getUserById: async () => ({ data: null, error: null }),
        updateUserById: async () => ({ error: null }),
      },
    },
  };
  // Cliente com a anon key + JWT do chamador: so "pedidos", sob as policies de SELECT
  // (dono; sub com can_view_full_history no pai, 20260619191000; pai no pedido do
  // sub; contato em company_contacts; equipe).
  const podeLer = (p: Row) => {
    const uid = extra.user?.id;
    const fichas = tabelas.clientes ?? [];
    return !!uid && (
      (tabelas.user_roles ?? []).some((r) => r.user_id === uid && ["admin", "manager", "warehouse"].includes(r.role))
      || fichas.some((c) => c.user_id === uid && (c.id === p.cliente_id || (c.can_view_full_history === true && c.parent_customer_id === p.cliente_id)))
      || fichas.some((s) => s.id === p.cliente_id && fichas.some((c) => c.id === s.parent_customer_id && c.user_id === uid))
      || (tabelas.company_contacts ?? []).some((c) => c.user_id === uid && c.cliente_id === p.cliente_id && c.ativo));
  };
  const doUsuario = {
    ...cliente,
    from: (nome: string) => {
      if (nome !== "pedidos") throw new Error("leitura com JWT nao simulada: " + nome);
      const filtros: ((r: Row) => boolean)[] = [podeLer];
      const q: any = {
        select: () => q,
        eq: (c: string, v: any) => { filtros.push((r) => r[c] === v); return q; },
        then: (ok: any, no: any) => Promise.resolve(extra.rlsErro
          ? { data: null, error: { message: extra.rlsErro } }
          : { data: (tabelas.pedidos ?? []).filter((r) => filtros.every((f) => f(r))), error: null }).then(ok, no),
      };
      return q;
    },
  };
  return { cliente, doUsuario, logs, soltas };
}

// pdf-lib falso que, como o real, LANCA em caractere fora do WinAnsi.
function fakePdf() {
  const desenhado: string[] = [];
  const checa = (t: string) => {
    if (!/^[\x20-\x7E\xA0-\xFF€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ]*$/.test(t)) throw new Error(`WinAnsi cannot encode ${t}`);
  };
  const fonte = { widthOfTextAtSize: (t: string) => { checa(t); return t.length * 4; } };
  return {
    desenhado,
    mod: {
      StandardFonts: {}, rgb: () => ({}),
      PDFDocument: {
        create: async () => ({
          embedFont: async () => fonte,
          addPage: () => ({ drawText: (t: string) => { checa(t); desenhado.push(t); }, drawLine() {}, drawRectangle() {}, drawImage() {} }),
          save: async () => new Uint8Array([1, 2, 3]),
        }),
      },
    },
  };
}

function carregar(arquivo: string | string[], db: ReturnType<typeof fakeDb>, fetchFn?: (url: string, init: any) => Promise<Response>) {
  const fonte = [arquivo].flat().map((a) => readFileSync(`supabase/functions/${a}`, "utf8")).join("\n")
    .replace(/^import [^\n]+ from "\.[^"]+";/gm, "")
    .replace(/^export \{[^}]*\};/gm, "")
    .replace(/^export (?=async |function |const )/gm, "")
    .replace(/^import \{([^}]+)\} from "(?:https|npm|node):[^"]+";/gm, "const {$1} = __deps;")
    .replace(/^import (\w+) from "(?:https|npm|node):[^"]+";/gm, "const $1 = __deps.$1;");
  const js = ts.transpileModule(fonte, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } })
    .outputText.replace(/^export \{\};?$/gm, "");
  const pdf = fakePdf();
  const enviados: any[] = [];
  const env: Record<string, string> = { SUPABASE_URL: "http://sb.test", SUPABASE_SERVICE_ROLE_KEY: "SERVICE", SUPABASE_ANON_KEY: "ANON", RESEND_API_KEY: "re_fake", TWILIO_ACCOUNT_SID: "AC", TWILIO_AUTH_TOKEN: "t", CRON_SECRET: "CRON" };
  let handler!: (r: Request) => Promise<Response>;
  const Deno = { env: { get: (k: string) => env[k] }, serve: (h: any) => { handler = h; } };
  const fakeFetch = fetchFn ?? (async (url: string, init: any) => {
    if (url !== "https://api.resend.com/emails") throw new Error("fetch inesperado: " + url);
    enviados.push(JSON.parse(init.body));
    return new Response("{}");
  });
  const deps = { createClient: (_u: string, chave: string) => (chave === "ANON" ? db.doUsuario : db.cliente), nodemailer: {}, Buffer, ...pdf.mod };
  const erros: string[] = [];
  new Function("__deps", "Deno", "fetch", "console", js)(deps, Deno, fakeFetch, { log() {}, warn() {}, error: (...a: unknown[]) => { erros.push(a.join(" ")); } });
  const chamar = async (body: unknown, auth = "Bearer user", headers: Record<string, string> = {}) => {
    const r = await handler(new Request("http://fn.test", { method: "POST", headers: { Authorization: auth, ...headers }, body: JSON.stringify(body) }));
    return { status: r.status, body: await r.json() as any };
  };
  return { chamar, enviados, erros, desenhado: pdf.desenhado };
}

const agora = new Date().toISOString();
const base = (papel?: string, permissions: Row = {}) => ({
  configuracoes: [{ email_contato: "loja@x.com", email_new_orders: "", email_new_customer: "", email_order_template: "T|{{customerAddress}}|{{itemsTable}}|{{grossTotal}}" }],
  notification_channels: [{ id: "email", enabled: true }],
  user_roles: [{ user_id: "u1", role: papel ?? "cliente", permissions }],
  clientes: [
    { id: "c1", user_id: !papel || papel === "cliente" ? "u1" : "u9", email: "dono@x.com", nome: "Dono", empresa: "Dona Co", status: "ativo", is_active: true, endereco: "Ficha St" },
    { id: "c2", user_id: "u2", email: "outro@x.com", nome: "Outro", empresa: "Outra Co", status: "rejeitado", is_active: false },
  ],
  pedidos: [
    { id: "p1", numero: 10, cliente_id: "c1", status: "sent", total: 100, subtotal: 100, created_at: agora, endereco_entrega_id: "e1", observacoes: "ok 👍 ≥ 5″" },
    { id: "p2", numero: 11, cliente_id: "c2", status: "sent", total: 7, subtotal: 7, created_at: agora },
  ],
  pedido_itens: [{ pedido_id: "p1", sku: "REAL", nome_produto: "Piso 12″ ≥ 😀", quantidade: 2, preco_unitario: 50, subtotal: 100 }],
  enderecos: [{ id: "e1", logradouro: "Entrega Rd", cidade: "Miami", estado: "FL", cep: "33000" }],
});

function como(papel: string | null, permissions: Row = {}, email = "staff@x.com", extra: Parameters<typeof fakeDb>[1] = {}, tabelas = base(papel ?? undefined, permissions)) {
  const db = fakeDb(tabelas, { ...extra, user: papel ? { id: "u1", email } : null });
  return { ...carregar("send-email/index.ts", db), db };
}
const pedidoFalso = {
  order: { id: "p1", total: 1, numero: "<a href=x>golpe</a>" },
  items: [{ sku: "FALSO", nome_produto: "mentira", quantidade: "<b>9</b>", preco_unitario: 0.01, subtotal: 0.01 }],
};

describe("manager/warehouse: e-mails das telas de pedido e ficha", () => {
  const status = { type: "order_status_change", order: { id: "p1" }, customer: { email: "dono@x.com" }, newStatus: "<golpe>" };

  it("status: envia ao cliente do pedido, com o status do banco", async () => {
    for (const papel of ["manager", "warehouse"]) {
      const t = como(papel);
      expect((await t.chamar(status)).body.success).toBe(true);
      expect(t.enviados[0].to).toEqual(["dono@x.com"]);
      expect(t.enviados[0].html).toContain("Sent");
      expect(t.enviados[0].html).not.toContain("golpe");
    }
  });

  it("recusa destinatario que nao e o cliente do pedido", async () => {
    const t = como("manager");
    expect((await t.chamar({ ...status, customer: { email: "vitima@x.com" } })).status).toBe(403);
    expect((await t.chamar({ ...status, customer: { email: "vitima@x.com" }, customerEmail: "staff@x.com" })).status).toBe(403);
    expect(t.enviados).toHaveLength(0);
  });

  it("respeita permissoes: warehouse nao cria pedido nem aprova; chave gravada vence o default", async () => {
    const criar = { type: "new_order_customer", order: { id: "p1" }, customer: { email: "dono@x.com" } };
    const aprovar = { type: "approval", customerEmail: "dono@x.com" };
    expect((await como("warehouse").chamar(criar)).status).toBe(403);
    expect((await como("warehouse").chamar(aprovar)).status).toBe(403);
    expect((await como("manager", { approve_customers: false }).chamar(aprovar)).status).toBe(403);
    expect((await como("warehouse", { change_order_status: false }).chamar(status)).status).toBe(403);
    expect((await como("manager").chamar(criar)).body.success).toBe(true);
  });

  it("aprovacao/recusa: so para ficha no estado certo, sem link nem nome do corpo", async () => {
    const t = como("manager");
    expect((await t.chamar({ type: "approval", customerEmail: "dono@x.com", loginUrl: "https://golpe.test" })).body.success).toBe(true);
    expect(t.enviados[0].html).not.toContain("golpe.test");
    expect((await t.chamar({ type: "rejection", customerEmail: "outro@x.com", customerName: "NOME FALSO" })).body.success).toBe(true);
    expect(t.enviados[1].html).toContain("Outro");
    expect(t.enviados[1].html).not.toContain("NOME FALSO");
    for (const body of [{ type: "rejection", customerEmail: "dono@x.com" }, { type: "approval", customerEmail: "outro@x.com" }, { type: "approval", customerEmail: "vitima@x.com" }]) {
      expect((await t.chamar(body)).status).toBe(403);
    }
  });

  it("nao abre relay: product_available, waiting_approval, raw e toOverride seguem negados", async () => {
    const t = como("manager");
    for (const body of [{ type: "product_available", customerEmail: "dono@x.com" }, { type: "waiting_approval", customerEmail: "dono@x.com" },
      { type: "raw", to: "dono@x.com" }, { ...status, toOverride: "vitima@x.com" }]) {
      expect((await t.chamar(body)).status).toBe(403);
    }
    expect(t.enviados).toHaveLength(0);
  });

  it("o espelho de permissoes bate com DEFAULT_PERMISSIONS", () => {
    const fonte = readFileSync("supabase/functions/send-email/index.ts", "utf8");
    const bloco = fonte.match(/const PADRAO_DA_EQUIPE[^\n]*\n([\s\S]*?)\n\};/)![1];
    for (const papel of ["manager", "warehouse"] as const) {
      const linha = bloco.match(new RegExp(`  ${papel}: \\{([^}]+)\\}`))![1];
      const pares = [...linha.matchAll(/(\w+): (true|false)/g)];
      expect(pares).toHaveLength(5);
      for (const [, k, v] of pares) expect(DEFAULT_PERMISSIONS[papel][k as "view_orders"], `${papel}.${k}`).toBe(v === "true");
    }
  });
});

describe("itens, totais e endereco vem do banco", () => {
  it("cliente comum nao falsifica linhas no e-mail do admin nem no PDF", async () => {
    const t = como("cliente", {}, "dono@x.com");
    expect((await t.chamar({ type: "new_order_admin", ...pedidoFalso, customer: { email: "x@x.com" } })).body.success).toBe(true);
    const { html, attachments } = t.enviados[0];
    expect(html).toContain("REAL");
    expect(html.endsWith("|$100.00"), "total do corpo").toBe(true);
    expect(t.enviados[0].subject).toContain("#10 ");
    expect(html).not.toMatch(/FALSO|mentira|golpe|<b>9/);
    expect(attachments).toHaveLength(1);
    expect(t.desenhado).toContain("REAL");
    expect(t.desenhado).not.toContain("FALSO");
  });

  it("{{customerAddress}} traz o endereco de ENTREGA mesmo com corpo sem endereco", async () => {
    for (const type of ["new_order_customer", "new_order_admin"]) {
      const t = como("cliente", {}, "dono@x.com");
      await t.chamar({ type, order: { id: "p1" }, customer: { id: "c1", email: "dono@x.com" }, items: [] });
      expect(t.enviados[0].html).toContain("T|Entrega Rd, Miami, FL, 33000|");
    }
  });

  it("cliente comum nao puxa pedido de outra conta para a propria caixa", async () => {
    const t = como("cliente", {}, "dono@x.com");
    expect((await t.chamar({ type: "new_order_customer", order: { id: "p2" }, customer: { email: "dono@x.com" } })).status).toBe(403);
    expect(t.enviados).toHaveLength(0);
  });

  it("pedido inexistente nao sai com os dados do corpo", async () => {
    const t = como("cliente", {}, "dono@x.com");
    const r = await t.chamar({ type: "new_order_admin", order: { id: "nao-existe" }, customer: {}, items: pedidoFalso.items });
    expect(r.body.skipped).toBe(true);
    expect(t.enviados).toHaveLength(0);
  });

  it("emoji e simbolos fora do WinAnsi: o PDF sai anexado", async () => {
    const t = como("admin");
    await t.chamar({ type: "new_order_customer", order: { id: "p1" }, customer: { email: "dono@x.com" } });
    expect(t.enviados[0].attachments).toHaveLength(1);
    expect(t.desenhado).toContain('Piso 12" >= ?');
    expect(t.desenhado).toContain('ok ? >= 5"');
  });

  it("generate-pdf nao devolve 500 com emoji", async () => {
    const db = fakeDb(base("admin"), { user: { id: "u1" } });
    const t = carregar("generate-pdf/index.ts", db);
    expect((await t.chamar({ pedido_id: "p1" })).status).toBe(200);
  });

  it("Resend para endereco avulso do admin leva o PDF", async () => {
    const t = como("admin");
    await t.chamar({ type: "new_order_customer", order: { id: "p1" }, customer: { email: "dono@x.com" }, toOverride: "contador@y.com", force: true });
    expect(t.enviados[0].to).toEqual(["contador@y.com"]);
    expect(t.enviados[0].attachments).toHaveLength(1);
  });
});

describe("destinatario do corpo e HTML do nome", () => {
  for (const type of ["new_registration_admin", "new_order_admin"]) {
    it(`${type}: adminEmail do corpo ignorado para quem nao e admin, aceito de admin`, async () => {
      const body = { type, adminEmail: "vitima@x.com", order: { id: "p1" }, empresa: "e", customerEmail: "a@x.com" };
      for (const [papel, email] of [["cliente", "dono@x.com"], ["manager", "staff@x.com"]]) {
        const t = como(papel, {}, email);
        const r = await t.chamar(body);
        if (type === "new_registration_admin") {
          expect(r.status, papel).toBe(403);
          expect(t.enviados).toHaveLength(0);
        } else expect(t.enviados[0].to).toEqual(["loja@x.com"]);
      }
      const admin = como("admin");
      await admin.chamar(body);
      expect(admin.enviados[0].to).toEqual(["vitima@x.com"]);
    });
  }

  it("new_registration_admin pela service key (register-customer) envia", async () => {
    const t = como(null);
    expect((await t.chamar({ type: "new_registration_admin", customerEmail: "a@x.com", empresa: "e" }, "Bearer SERVICE")).body.success).toBe(true);
    expect(t.enviados[0].to).toEqual(["loja@x.com"]);
  });

  it("nome com HTML sai escapado no reset e no magic link", async () => {
    for (const type of ["password_reset", "request_magic_link", "magic_link", "set_password"]) {
      const tabelas = base("admin");
      tabelas.clientes[0].nome = '<a href="https://golpe">x</a>';
      const t = como("admin", {}, "a@x.com", {}, tabelas);
      await t.chamar({ type, email: "dono@x.com", customerEmail: "dono@x.com", customerName: tabelas.clientes[0].nome });
      expect(t.enviados[0].html, type).toContain("&lt;a href=");
      expect(t.enviados[0].html, type).not.toContain('<a href="https://golpe"');
    }
  });
});

describe("link de acesso que nao saiu", () => {
  const limite = (papel?: string) => {
    const t = base(papel);
    (t as any).notification_log = [1, 2, 3].map(() => ({ recipient: "dono@x.com", event: "password_reset" }));
    return t;
  };
  const casos: [string, any, { linkError?: string }, ((papel?: string) => any)?][] = [
    ["reset com generateLink falhando", { type: "password_reset", email: "ninguem@x.com" }, { linkError: "User not found" }],
    ["reset no limite de 15 min", { type: "password_reset", email: "dono@x.com" }, {}, limite],
    ["magic link no limite", { type: "request_magic_link", email: "dono@x.com" }, {}, limite],
    ["magic link para cliente inativo", { type: "request_magic_link", email: "outro@x.com" }, {}],
    ["magic link com generateLink falhando", { type: "request_magic_link", email: "dono@x.com" }, { linkError: "boom" }],
  ];
  for (const [nome, body, extra, tabelas] of casos) {
    it(`${nome}: equipe/servidor ve a recusa, anonimo ve a generica`, async () => {
      for (const [papel, auth] of [["manager", "Bearer user"], [null, "Bearer SERVICE"]] as const) {
        const t = como(papel, {}, "a@x.com", extra, tabelas?.(papel ?? undefined));
        const r = await t.chamar(body, auth);
        expect(r.body.skipped).toBe(true);
        expect(r.body.reason).toBeTruthy();
      }
      for (const papel of [null, "cliente"]) {
        const anon = como(papel, {}, "a@x.com", extra, tabelas?.(papel ?? undefined));
        expect((await anon.chamar(body)).body).toEqual({ success: true });
        expect(anon.enviados).toHaveLength(0);
      }
    });
  }

  const equipe = (resposta: Row) => {
    const tabelas = base("admin");
    const db = fakeDb({ ...tabelas, clientes: [{ id: "c1", empresa: "Dona Co", status: "ativo", is_active: true, parent_customer_id: null },
      { id: "m1", email: "func@x.com", parent_customer_id: "c1" }] }, { user: { id: "u1" } });
    return carregar("company-member/index.ts", db, async () => new Response(JSON.stringify(resposta)));
  };
  it("company-member: HTTP 200 com skipped nao e e-mail enviado", async () => {
    const body = { action: "create", cliente_id: "c1", email: "func@x.com" };
    expect((await equipe({ skipped: true, reason: "x" }).chamar(body)).body.mailOk).toBe(false);
    expect((await equipe({ success: true }).chamar(body)).body.mailOk).toBe(true);
  });
});

// Mesma semantica da funcao SQL: conta e insere sem intercalar.
function reservas() {
  const usadas = new Map<string, number>();
  let id = 0;
  const reservar: Reserva = ({ _chave, _max }) => {
    const n = usadas.get(_chave) ?? 0;
    if (n >= _max) return { data: null, error: null };
    usadas.set(_chave, n + 1);
    return { data: ++id, error: null };
  };
  return { reservar, usadas };
}

describe("reserva atomica sob concorrencia", () => {
  const cinquenta = (f: () => Promise<any>) => Promise.all(Array.from({ length: 50 }, f));

  for (const type of ["password_reset", "request_magic_link"]) {
    it(`50 ${type} anonimos em paralelo: 3 envios e resposta neutra`, async () => {
      const t = como(null, {}, "", { reservar: reservas().reservar });
      const r = await cinquenta(() => t.chamar({ type, email: "dono@x.com" }));
      expect(t.enviados).toHaveLength(3);
      for (const x of r) expect(x.body).toEqual({ success: true });
    });
  }

  it("equipe ve a recusa do quarto link", async () => {
    const t = como("manager", {}, "a@x.com", { reservar: reservas().reservar });
    const r = await cinquenta(() => t.chamar({ type: "password_reset", email: "dono@x.com" }));
    expect(r.filter((x) => x.body.skipped)).toHaveLength(47);
  });

  const confirmacao = { type: "new_order_customer", order: { id: "p1" }, customer: { email: "dono@x.com" } };

  it("50 confirmacoes do mesmo pedido pelo dono: 1 envio por tipo e destinatario", async () => {
    const t = como("cliente", {}, "dono@x.com", { reservar: reservas().reservar });
    await cinquenta(() => t.chamar(confirmacao));
    expect(t.enviados).toHaveLength(1);
    await cinquenta(() => t.chamar({ ...confirmacao, type: "new_order_admin" }));
    expect(t.enviados).toHaveLength(2);
    await t.chamar({ ...confirmacao, force: true }); // `force` de cliente nao fura
    expect(t.enviados).toHaveLength(2);
  });

  it("reenvio legitimo passa: admin, e manager com force", async () => {
    for (const [papel, body] of [["admin", confirmacao], ["manager", { ...confirmacao, type: "new_order_admin", force: true }]] as const) {
      const t = como(papel, {}, "a@x.com", { reservar: reservas().reservar });
      await t.chamar(body);
      await t.chamar(body);
      expect(t.enviados, papel).toHaveLength(2);
    }
  });

  it("envio que nao saiu (teto ou provedor) solta a reserva do pedido", async () => {
    const teto = como("cliente", {}, "dono@x.com", { reservar: reservas().reservar, teto: true });
    expect((await teto.chamar(confirmacao)).body.skipped).toBe(true);
    expect(teto.db.soltas).toEqual([1]);
    const db = fakeDb(base("cliente"), { user: { id: "u1", email: "dono@x.com" }, reservar: reservas().reservar });
    const caiu = carregar("send-email/index.ts", db, async () => new Response("down", { status: 500 }));
    expect((await caiu.chamar(confirmacao)).status).toBe(502);
    expect(db.soltas).toEqual([1]);
    const ok = como("cliente", {}, "dono@x.com", { reservar: reservas().reservar });
    await ok.chamar(confirmacao);
    expect(ok.db.soltas).toEqual([]);
  });

  it("SQL ausente: envia como antes; erro na RPC existente: nao envia", async () => {
    const antes = como("cliente", {}, "dono@x.com");
    await antes.chamar(confirmacao);
    expect(antes.enviados).toHaveLength(1);
    for (const body of [confirmacao, { type: "password_reset", email: "dono@x.com" }]) {
      const t = como("cliente", {}, "dono@x.com", { reservar: () => ({ data: null, error: { code: "57014", message: "timeout" } }) });
      await t.chamar(body);
      expect(t.enviados).toHaveLength(0);
    }
  });

  it.each([
    ["erro na RPC", () => ({ data: null, error: { code: "57014", message: "timeout" } })],
    ["RPC que lanca", () => { throw new Error("timeout"); }],
  ] as [string, Reserva][])("%s: anonimo recebe a resposta neutra e a falha fica registrada", async (_n, reservar) => {
    for (const type of ["password_reset", "request_magic_link"]) {
      const t = como(null, {}, "", { reservar });
      expect((await t.chamar({ type, email: "dono@x.com" })).body).toEqual({ success: true });
      expect(t.enviados).toHaveLength(0);
      expect(t.db.logs).toMatchObject([{ status: "failed", error: expect.stringMatching(/duplicidade.*timeout/) }]);
      expect(t.erros.join()).toMatch(/reservar_envio.*timeout/);
    }
    const equipeVe = como("manager", {}, "a@x.com", { reservar });
    expect((await equipeVe.chamar({ type: "password_reset", email: "dono@x.com" })).body.reason).toMatch(/duplicidade/);
    expect(equipeVe.db.logs).toHaveLength(1);
  });

  it("recusa normal por limite: anonimo sem registro, equipe com um", async () => {
    const reservar: Reserva = () => ({ data: null, error: null });
    for (const [papel, n] of [[null, 0], ["manager", 1]] as const) {
      const t = como(papel, {}, "a@x.com", { reservar });
      await t.chamar({ type: "password_reset", email: "dono@x.com" });
      expect([t.enviados.length, t.db.logs.length, t.erros.length]).toEqual([0, n, 0]);
    }
  });

  it("a migration e o bloco de docs sao iguais e a funcao e so do servidor", () => {
    const sql = readFileSync("supabase/migrations/20261202150000_reserva_atomica_envio.sql", "utf8");
    expect(readFileSync("docs/sql-varredura-3-2026-12-02.sql", "utf8")).toBe(sql);
    expect(sql).toContain("pg_advisory_xact_lock");
    expect(sql).toContain("REVOKE ALL ON FUNCTION public.reservar_envio(text, integer, integer) FROM PUBLIC, anon, authenticated;");
  });
});

// Empresa com dois sub-logins sem "ver historico", e um contato comprador cujo
// login nao tem ficha ligada (so o e-mail na familia + company_contacts).
// O fake nao resolve o embed `clientes:cliente_id` que o buildOrderPdf pede.
const embed: Record<string, Row> = {
  pai: { email: "pai@x.com" }, sub: { email: "sub@x.com", parent_customer_id: "pai" },
  sub2: { email: "sub2@x.com", parent_customer_id: "pai" }, solo: { email: "solo@x.com" },
};
const empresa = (verHistorico = false) => ({
  ...base(),
  user_roles: [] as Row[],
  clientes: [
    { id: "pai", user_id: "u9", email: "pai@x.com", nome: "Pai", status: "ativo" },
    { id: "sub", user_id: "u1", email: "sub@x.com", nome: "Sub", parent_customer_id: "pai", can_view_full_history: verHistorico },
    { id: "sub2", user_id: "u2", email: "sub2@x.com", nome: "Sub2", parent_customer_id: "pai", can_view_full_history: false },
    { id: "k", user_id: null, email: "compra@x.com", nome: "Compra", parent_customer_id: "pai" },
    { id: "solo", user_id: "u5", email: "solo@x.com", nome: "Solo" },
  ] as Row[],
  company_contacts: [{ user_id: "u7", cliente_id: "pai", ativo: true }],
  pedidos: ([["p1", 10, "pai"], ["p2", 11, "sub2"], ["p3", 12, "sub"], ["p4", 13, "solo"]] as const)
    .map(([id, numero, cliente_id]) => ({ id, numero, cliente_id, clientes: embed[cliente_id], status: "sent", total: 5, subtotal: 5, created_at: agora })),
  pedido_itens: ["p1", "p2", "p3", "p4"].map((pedido_id) => ({ pedido_id, sku: "S-" + pedido_id, quantidade: 1, preco_unitario: 5, subtotal: 5 })),
});
function logado(id: string, email: string, extra: Parameters<typeof fakeDb>[1] = {}, tabelas: Record<string, Row[]> = empresa()) {
  const db = fakeDb(tabelas, { ...extra, user: { id, email } });
  return { ...carregar("send-email/index.ts", db), db };
}
const aviso = (type: string, order: Row, email: string) => ({ type, order, customer: { email } });

describe("send-email: pedido so sai para quem consegue le-lo", () => {
  it("sub sem ver historico: pedido do pai, por id e por numero, 403 e zero envios", async () => {
    for (const type of ["new_order_customer", "order_status_change", "new_order_admin"]) {
      for (const order of [{ id: "p1" }, { numero: 10 }]) {
        const t = logado("u1", "sub@x.com");
        expect((await t.chamar(aviso(type, order, "sub@x.com"))).status, type).toBe(403);
        expect(t.enviados).toHaveLength(0);
      }
    }
  });

  it("pedido de outro sub-login: 403", async () => {
    for (const type of ["new_order_customer", "new_order_admin"]) {
      const t = logado("u1", "sub@x.com");
      expect((await t.chamar(aviso(type, { id: "p2" }, "sub@x.com"))).status).toBe(403);
      expect(t.enviados).toHaveLength(0);
    }
  });

  it.each([
    ["sub com a flag no pedido do pai", "u1", "sub@x.com", "p1", true],
    ["sub no proprio pedido", "u1", "sub@x.com", "p3", false],
    ["cliente comum", "u5", "solo@x.com", "p4", false],
    ["pai no pedido do sub", "u9", "pai@x.com", "p2", false],
    ["contato comprador sem ficha", "u7", "compra@x.com", "p1", false],
  ] as const)("%s: envia com PDF", async (_n, id, email, pedido, flag) => {
    const t = logado(id, email, {}, empresa(flag));
    expect((await t.chamar(aviso("new_order_customer", { id: pedido }, email))).body.success).toBe(true);
    expect(t.enviados[0].to).toEqual([email]);
    expect(t.enviados[0].attachments).toHaveLength(1);
    expect(t.desenhado).toContain("S-" + pedido);
  });

  it("erro na leitura com o JWT: nada sai", async () => {
    const t = logado("u5", "solo@x.com", { rlsErro: "timeout" });
    expect((await t.chamar(aviso("new_order_customer", { id: "p4" }, "solo@x.com"))).status).toBe(403);
    expect(t.enviados).toHaveLength(0);
  });

  it("order_status_change de cliente: 403 mesmo no proprio pedido", async () => {
    const t = logado("u5", "solo@x.com");
    expect((await t.chamar(aviso("order_status_change", { id: "p4" }, "solo@x.com"))).status).toBe(403);
    expect(t.enviados).toHaveLength(0);
  });

  it("admin, service e manager nao dependem da leitura com JWT", async () => {
    for (const [papel, auth] of [["admin", "Bearer user"], [null, "Bearer SERVICE"], ["manager", "Bearer user"]] as const) {
      for (const type of ["new_order_customer", "order_status_change", "new_order_admin"]) {
        const t = como(papel, {}, "a@x.com", { rlsErro: "timeout" });
        expect((await t.chamar(aviso(type, { id: "p1" }, "dono@x.com"), auth)).body.success, `${papel} ${type}`).toBe(true);
        expect(t.enviados).toHaveLength(1);
      }
    }
  });
});

describe("notify-dispatch: new_order de cliente", () => {
  function disparo(user: Row | null, extra: Parameters<typeof fakeDb>[1] = {}, papel?: string) {
    const tabelas: Record<string, Row[]> = {
      ...empresa(),
      user_roles: papel ? [{ user_id: user!.id, role: papel }] : [],
      notification_channels: [{ id: "sms", enabled: true, config: { from_number: "+10000000000" } }],
      notification_events: [{ id: "new_order", enabled: true, notify_admin: true, channels: ["sms"], template_sms: "Novo {{order_numero}}" }],
      notification_recipients: [{ active: true, phone: "+15550000000" }],
    };
    const db = fakeDb(tabelas, { ...extra, user });
    const sms: string[] = [];
    const t = carregar(["_shared/cors.ts", "_shared/senders.ts", "_shared/dispatch.ts", "notify-dispatch/index.ts"], db,
      async (url) => { if (!url.includes("twilio.com")) throw new Error("fetch inesperado: " + url); sms.push(url); return new Response('{"sid":"1"}'); });
    return { ...t, db, sms };
  }
  const novo = (order_id = "p4") => ({ event: "new_order", vars: { order_id, order_numero: 13 } });
  const dono = { id: "u5" };

  it("sem ficha, ficha alheia e sub sem a flag: 403 e zero SMS", async () => {
    for (const [id, pedido] of [["fantasma", "p4"], ["u2", "p4"], ["u1", "p1"], ["u1", "10"]]) {
      const t = disparo({ id }, { reservar: reservas().reservar });
      expect((await t.chamar(novo(pedido))).status, id + pedido).toBe(403);
      expect(t.sms).toHaveLength(0);
    }
  });

  it("erro na leitura com o JWT: 500 e zero SMS", async () => {
    const t = disparo(dono, { rlsErro: "timeout" });
    expect((await t.chamar(novo())).status).toBe(500);
    expect(t.sms).toHaveLength(0);
  });

  it("dono: um envio; a segunda chamada (por id ou numero) nada", async () => {
    const t = disparo(dono, { reservar: reservas().reservar });
    expect((await t.chamar(novo())).body.sent).toBe(1);
    expect((await t.chamar(novo("13"))).body.sent).toBe(0);
    expect(t.sms).toHaveLength(1);
    expect(t.db.soltas).toEqual([]);
  });

  it("50 chamadas paralelas: um SMS", async () => {
    const t = disparo(dono, { reservar: reservas().reservar });
    await Promise.all(Array.from({ length: 50 }, () => t.chamar(novo())));
    expect(t.sms).toHaveLength(1);
  });

  it("bloqueio pelo teto solta a reserva", async () => {
    const t = disparo(dono, { reservar: reservas().reservar, teto: true });
    expect((await t.chamar(novo())).body.sent).toBe(0);
    expect(t.sms).toHaveLength(0);
    expect(t.db.soltas).toEqual([1]);
  });

  it("RPC ausente: como antes; outro erro: nao envia e registra", async () => {
    const antes = disparo(dono);
    expect((await antes.chamar(novo())).body.sent).toBe(1);
    const t = disparo(dono, { reservar: () => ({ data: null, error: { code: "57014", message: "timeout" } }) });
    expect((await t.chamar(novo())).body.sent).toBe(0);
    expect(t.sms).toHaveLength(0);
    expect(t.db.logs).toMatchObject([{ status: "failed", error: expect.stringMatching(/duplicidade.*timeout/) }]);
    expect(t.erros.join()).toMatch(/timeout/);
  });

  it("equipe e cron: sem reserva nem leitura com JWT", async () => {
    const nega: Reserva = () => ({ data: null, error: null });
    for (const papel of ["manager", "warehouse", "admin"]) {
      const t = disparo({ id: "s" }, { reservar: nega, rlsErro: "x" }, papel);
      await t.chamar(novo()); await t.chamar(novo());
      expect(t.sms, papel).toHaveLength(2);
    }
    const cron = disparo(null, { reservar: nega, rlsErro: "x" });
    await cron.chamar(novo(), "Bearer x", { "x-cron-secret": "CRON" });
    expect(cron.sms).toHaveLength(1);
  });
});

describe("numero na rua nas edge functions", () => {
  const casos: [string, string | null, string][] = [
    ["Palm Ave", "4821", "4821 Palm Ave"],
    ["4821 Palm Ave", "4821", "4821 Palm Ave"],
    ["US Highway 1", "1", "1 US Highway 1"],
    ["100 Main St", "4", "100 Main St #4"],
    ["100 Main St Apt 4", "4", "100 Main St Apt 4"],
    ["100 Main St", "Apt 4", "100 Main St Apt 4"],
    ["7 Mile Road", "7", "7 7 Mile Road"],
    ["Main St", null, "Main St"],
    ["Main St", "#", "Main St"],
    ["", "12", "12"],
  ];

  it.each(["send-email/index.ts", "generate-pdf/index.ts"])("%s: copia igual a src/lib/ruaComNumero", (arquivo) => {
    const fonte = readFileSync(`supabase/functions/${arquivo}`, "utf8").replace(/\r/g, "").match(/^function ruaComNumero[\s\S]*?^\}/m)![0];
    const js = ts.transpileModule(fonte, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    const copia = new Function(js + "; return ruaComNumero;")() as typeof ruaComNumero;
    for (const [rua, n, esperado] of casos) {
      expect(ruaComNumero(rua, n), rua).toBe(esperado);
      expect(copia(rua, n), rua).toBe(esperado);
    }
  });

  const comNumero = () => { const t = base("admin"); Object.assign(t.enderecos[0], { logradouro: "Palm Ave", numero: "4821" }); return t; };

  it("e-mail e PDF anexado trazem o numero", async () => {
    const t = como("admin", {}, "a@x.com", {}, comNumero());
    await t.chamar(aviso("new_order_customer", { id: "p1" }, "dono@x.com"));
    expect(t.enviados[0].html).toContain("4821 Palm Ave");
    expect(t.desenhado.join("|")).toContain("4821 Palm Ave");
  });

  it("generate-pdf traz o numero", async () => {
    const t = carregar("generate-pdf/index.ts", fakeDb(comNumero(), { user: { id: "u1" } }));
    expect((await t.chamar({ pedido_id: "p1" })).status).toBe(200);
    expect(t.desenhado.join("|")).toContain("4821 Palm Ave");
  });
});

describe("cliente nao vira relay para terceiro", () => {
  // Ficha editada pelo proprio cliente, apontando para a vitima.
  const sequestrada = () => { const t = base("cliente"); Object.assign(t.clientes[0], { email: "vitima@x.com", telefone: "+15559999999" }); return t; };
  const pedidoPara = (email: string) => ({ type: "new_order_customer", order: { id: "p1" }, customer: { email } });

  it("confirmacao: so para o login; e-mail da ficha e recusado e registrado", async () => {
    const t = como("cliente", {}, "atk@x.com", {}, sequestrada());
    for (const body of [pedidoPara("vitima@x.com"), { ...pedidoPara("vitima@x.com"), customerEmail: "atk@x.com" }]) {
      expect((await t.chamar(body)).status).toBe(403);
    }
    expect(t.enviados).toHaveLength(0);
    expect(t.db.logs).toMatchObject([{ event: "new_order_customer", status: "failed" }, { event: "new_order_customer", status: "failed" }]);
    expect((await t.chamar(pedidoPara("ATK@x.com"))).body.success).toBe(true);
    expect(t.enviados[0].to).toEqual(["ATK@x.com"]);
  });

  it("demais tipos: cliente e anonimo 403, mesmo para o proprio login", async () => {
    for (const papel of ["cliente", null]) {
      for (const type of ["approval", "rejection", "waiting_approval", "product_available", "order_status_change"]) {
        for (const email of ["vitima@x.com", "atk@x.com"]) {
          const t = como(papel, {}, "atk@x.com", {}, sequestrada());
          expect((await t.chamar({ type, order: { id: "p1" }, customer: { email }, customerEmail: email })).status, type).toBe(403);
          expect(t.enviados).toHaveLength(0);
        }
      }
    }
  });

  it("equipe sem a permissao nao envia para si; admin, service e cron seguem", async () => {
    for (const type of ["approval", "rejection", "waiting_approval", "product_available"]) {
      const body = { type, customerEmail: "a@x.com" };
      const w = como("warehouse", {}, "a@x.com");
      expect((await w.chamar(body)).status, type).toBe(403);
      expect(w.enviados).toHaveLength(0);
      for (const [papel, auth, h] of [["admin", "Bearer user", {}], [null, "Bearer SERVICE", {}], [null, "Bearer x", { "x-cron-secret": "CRON" }]] as const) {
        const t = como(papel, {}, "a@x.com");
        expect((await t.chamar(body, auth, h as Record<string, string>)).body.success, `${type} ${auth}`).toBe(true);
      }
    }
  });

  it.each([false, true])("loginUrl escapado (template customizado: %s)", async (custom) => {
    const tabelas: Record<string, Row[]> = base("admin");
    if (custom) tabelas.email_templates = [{ tipo: "approval", corpo: '<a href="{{loginUrl}}">Login</a>' }];
    const t = como("admin", {}, "a@x.com", {}, tabelas as any);
    await t.chamar({ type: "approval", customerEmail: "dono@x.com", loginUrl: 'https://e.test/"><a href="https://e.test/2">x' });
    expect(t.enviados[0].html).not.toContain('<a href="https://e.test/2">');
    expect(t.enviados[0].html).toContain("&quot;&gt;");
  });

  function disparo(emailFicha: string, papel?: string) {
    const tabelas: Record<string, Row[]> = {
      ...empresa(),
      user_roles: papel ? [{ user_id: "u5", role: papel }] : [],
      notification_channels: ["sms", "whatsapp", "email"].map((id) => ({ id, enabled: true, config: { from_number: "+10000000000" } })),
      notification_events: [{ id: "new_order", enabled: true, notify_admin: true, notify_customer: true, channels: ["sms", "whatsapp", "email"],
        template_sms: "#{order_numero}|{order_id}|{total}|{date}|{customer_name}|{customer_company}|{customer_email}|{customer_phone}|{items}|{status}",
        template_email: "{customer_name}|{customer_email}", template_whatsapp: "{customer_name}" }],
      notification_recipients: [{ active: true, phone: "+15550000000" }],
    };
    Object.assign(tabelas.clientes.find((c) => c.id === "solo")!, { email: emailFicha, telefone: "+15559999999", nome: "N".repeat(500), empresa: "E".repeat(500) });
    const db = fakeDb(tabelas, { user: { id: "u5", email: "Solo@x.com" } });
    const saiu: { to: string; texto: string }[] = [];
    const t = carregar(["_shared/cors.ts", "_shared/senders.ts", "_shared/dispatch.ts", "notify-dispatch/index.ts"], db, async (url, init) => {
      if (url.includes("twilio.com")) { const p = new URLSearchParams(init.body); saiu.push({ to: p.get("To")!, texto: p.get("Body")! }); }
      else if (url.includes("resend.com")) { const m = JSON.parse(init.body); saiu.push({ to: m.to[0], texto: m.text }); }
      else throw new Error("fetch inesperado: " + url);
      return new Response("{}");
    });
    const body = { event: "new_order", vars: { order_id: "p4", order_numero: "http://evil.test", customer_name: "evil", customer_phone: "evil", items: "evil", status: "evil", total: "evil", origem: "b2bwave" },
      customer: { email: "vitima@x.com", phone: "+15558888888", whatsapp: "+15558888888" } };
    return { ...t, db, saiu, body };
  }

  it("notify-dispatch: ficha de terceiro nao recebe nada; texto vem do banco", async () => {
    const t = disparo("vitima@x.com");
    await t.chamar(t.body);
    expect(t.saiu.map((m) => m.to)).toEqual(["+15550000000"]);
    const dia = new Date(agora).toLocaleDateString("en-US", { timeZone: "America/New_York" });
    expect(t.saiu[0].texto).toBe(`#13|p4|5|${dia}|${"N".repeat(60)}|${"E".repeat(60)}|solo@x.com|||`);
    expect(JSON.stringify(t.db.logs)).not.toMatch(/evil|b2bwave/);
  });

  it("notify-dispatch: ficha igual ao login recebe so por e-mail", async () => {
    const t = disparo(" SOLO@x.com ");
    await t.chamar(t.body);
    expect(t.saiu.map((m) => m.to).sort()).toEqual(["+15550000000", "solo@x.com"]);
    expect(t.saiu.map((m) => m.texto).join()).not.toMatch(/evil|\{/);
  });

  it("notify-dispatch: equipe mantem destino e vars do corpo", async () => {
    const t = disparo("vitima@x.com", "manager");
    await t.chamar(t.body);
    expect(t.saiu.map((m) => m.to).sort()).toEqual(["+15550000000", "+15558888888", "vitima@x.com", "whatsapp:+15558888888"]);
    expect(t.saiu[0].texto).toContain("evil");
  });
});
