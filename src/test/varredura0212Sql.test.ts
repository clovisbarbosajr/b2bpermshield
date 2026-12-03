import { describe, it, expect } from "vitest";
// @ts-expect-error — `tsconfig.app.json` nao inclui os tipos do Node; em execucao
// o modulo existe (vitest roda em Node).
import { readdirSync, readFileSync } from "node:fs";

// Contrato ESTATICO das migrations de 02/12 (nao ha Postgres local): prova o que
// o texto do SQL deixa valendo, nao o comportamento num banco.

const DIR = "supabase/migrations";
const arquivos: string[] = readdirSync(DIR).filter((n: string) => n.endsWith(".sql")).sort();
const SQL: string = arquivos
  .map((n) => readFileSync(`${DIR}/${n}`, "utf8"))
  .join("\n")
  .replace(/--.*$/gm, "");

/** Quem executa a funcao depois de todas as migrations, partindo do default do Supabase. */
function quemExecuta(sql: string, nome: string): Set<string> {
  const re = new RegExp(
    `(CREATE\\s+(?:OR\\s+REPLACE\\s+)?FUNCTION|DROP\\s+FUNCTION(?:\\s+IF\\s+EXISTS)?)\\s+(?:public\\.)?${nome}\\s*\\(` +
      `|(REVOKE|GRANT)\\s+(?:ALL|EXECUTE)\\s+ON\\s+FUNCTION\\s+(?:public\\.)?${nome}\\s*\\([^)]*\\)\\s+(?:FROM|TO)\\s+([^;]+);`,
    "gi",
  );
  let papeis: Set<string> | null = null;
  for (const m of sql.matchAll(re)) {
    if (m[1]) {
      if (/^DROP/i.test(m[1])) papeis = null;
      else papeis ??= new Set(["public", "anon", "authenticated"]);
      continue;
    }
    for (const p of m[3].split(",").map((s) => s.trim().toLowerCase())) {
      if (m[2].toUpperCase() === "GRANT") papeis?.add(p);
      else papeis?.delete(p);
    }
  }
  if (!papeis) throw new Error(`funcao ${nome} nao encontrada`);
  return papeis;
}
const anonExecuta = (s: Set<string>) => s.has("anon") || s.has("public");
const logadoExecuta = (s: Set<string>) => s.has("authenticated") || s.has("public");

const SO_SERVIDOR = ["_vault_upsert_secret", "sync_upsert_precos", "bump_notify_counter",
  "envio_permitido", "increment_coupon_usage", "_vault_secret_exists"];
const SO_LOGADO = ["pausar_envios", "set_suppress_order_notify", "set_suppress_stock_notify",
  "ensure_my_cliente_record", "pedido_rollback_checkout", "set_user_locations", "cupom_por_codigo"];

function falhasDePermissao(sql: string): string[] {
  return [
    ...SO_SERVIDOR.filter((f) => anonExecuta(quemExecuta(sql, f)) || logadoExecuta(quemExecuta(sql, f))),
    ...SO_LOGADO.filter((f) => anonExecuta(quemExecuta(sql, f)) || !logadoExecuta(quemExecuta(sql, f))),
    // a tela de cadastro e anonima
    ...(anonExecuta(quemExecuta(sql, "registration_is_open")) ? [] : ["registration_is_open"]),
  ];
}

/** Corpo VIVO (ultima definicao) da funcao. */
function corpo(sql: string, nome: string): string {
  // `CREATE ... FUNCTION`: `EXECUTE FUNCTION x()` do gatilho nao e definicao.
  const re = new RegExp(`CREATE\\s+(?:OR\\s+REPLACE\\s+)?FUNCTION\\s+public\\.${nome}\\s*\\([^)]*\\)[\\s\\S]*?(\\$\\w*\\$)([\\s\\S]*?)\\1`, "gi");
  const todos = [...sql.matchAll(re)];
  return (todos[todos.length - 1]?.[2] ?? "").replace(/\s+/g, " ");
}

function falhasDeTrava(sql: string): string[] {
  const item = corpo(sql, "fn_item_so_em_pedido_aberto");
  const wh = corpo(sql, "fn_trava_pedido_warehouse");
  const total = corpo(sql, "fn_pedido_total_appside");
  const livres = /_livres text\[\] := ARRAY\[([^\]]*)\]/.exec(wh)?.[1] ?? "";
  const regras: [string, boolean][] = [
    ["gatilho de item", /CREATE TRIGGER a_trg_item_so_em_pedido_aberto\s+BEFORE INSERT ON public\.pedido_itens/.test(sql)],
    ["item: status", item.includes("_p.status <> 'submitted'")],
    ["item: pago", item.includes("_p.is_paid IS TRUE")],
    ["item: cobranca em curso", item.includes("_p.payment_intent_id IS NOT NULL")],
    ["item: importado", item.includes("_p.b2bwave_order_id IS NOT NULL")],
    ["item: recusa", item.includes("RAISE EXCEPTION")],
    ["gatilho warehouse", /CREATE TRIGGER a_trg_trava_pedido_warehouse\s+BEFORE UPDATE ON public\.pedidos/.test(sql)],
    ["warehouse: compara o resto", wh.includes("(to_jsonb(NEW) - _livres) IS DISTINCT FROM (to_jsonb(OLD) - _livres)")],
    ["warehouse: status e rastreio livres", livres.includes("'status'") && livres.includes("'tracking_number'")],
    ["warehouse: dinheiro travado", livres !== "" && !/is_paid|payment|shipping|total|desconto|tax|coupon|cupom|cliente/.test(livres)],
    ["warehouse: gatilho aninhado passa", wh.includes("pg_trigger_depth() > 1")],
    ["total: so entradas", total.includes("NEW.subtotal IS DISTINCT FROM OLD.subtotal OR NEW.coupon_id IS DISTINCT FROM OLD.coupon_id")],
    ["total: cliente", total.includes("_muda_desconto OR NEW.cliente_id IS DISTINCT FROM OLD.cliente_id")],
    ["total: preserva desconto", total.includes("IF NOT _muda_desconto THEN NEW.desconto := OLD.desconto;")],
    ["total: imposto condicionado", /IF _muda_imposto THEN .*NEW\.sales_tax := round.* ELSE NEW\.sales_tax := OLD\.sales_tax;/.test(total)],
    ["total: frete recalcula", total.includes("TG_OP = 'UPDATE' AND NOT _muda_imposto AND COALESCE(NEW.shipping_costs, 0) = COALESCE(OLD.shipping_costs, 0) THEN NEW.total := OLD.total;")],
    ["total: consumo atomico mantido", total.includes("UPDATE public.coupons") && total.includes("NEW.cupom_consumido := true")],
    ["total: guarda de frete mantida", total.includes("NEW.endereco_entrega_id IS NOT DISTINCT FROM OLD.endereco_entrega_id")],
  ];
  return regras.filter(([, ok]) => !ok).map(([n]) => n);
}

describe("varredura 02/12 — SQL", () => {
  it("funcoes SECURITY DEFINER fechadas para quem nao deve executar", () => {
    expect(falhasDePermissao(SQL)).toEqual([]);
  });

  it("travas de item, de warehouse e de recalculo valem nas funcoes vivas", () => {
    expect(falhasDeTrava(SQL)).toEqual([]);
  });

  it("o bloco para colar no editor deixa o mesmo resultado", () => {
    const doc: string = readFileSync("docs/sql-varredura-2026-12-02.sql", "utf8").replace(/--.*$/gm, "");
    expect(falhasDePermissao(`${SQL}\n${doc}`)).toEqual([]);
    expect(falhasDeTrava(`${SQL}\n${doc}`)).toEqual([]);
  });

  it("quinto bloco: estoque reversivel, desfazer com trava e item recusado em pedido fechado", () => {
    const falha = (sql: string) => {
      const [st, rb, item] = ["fn_adjust_stock_on_order_status", "pedido_rollback_checkout", "fn_item_so_em_pedido_aberto"]
        .map((f) => corpo(sql, f));
      return !st.includes("estoque_total = p.estoque_total + _tot * it.qtd,") ||
        !st.includes("quantidade = CASE WHEN _tot = 0 THEN v.quantidade ELSE COALESCE(v.quantidade, 0) + _tot * iv.qtd END,") ||
        !rb.includes("AND c.user_id = auth.uid() FOR UPDATE OF p; IF NOT FOUND THEN RAISE EXCEPTION 'ROLLBACK_DENIED';") ||
        !rb.includes("(is_paid IS TRUE OR payment_intent_id IS NOT NULL)") ||
        !rb.includes("status <> 'submitted'::public.pedido_status") ||
        !item.includes("FROM public.pedidos WHERE id = NEW.pedido_id FOR NO KEY UPDATE;") ||
        !item.includes("(_staff AND _p.status IN ('cancelado','cancelled','concluido','complete'))") ||
        !item.includes("auth.role() = 'service_role' OR auth.role() IS NULL THEN RETURN NEW;") ||
        !sql.includes("REVOKE ALL ON FUNCTION public.pedido_rollback_checkout(uuid) FROM PUBLIC, anon;") ||
        ["fn_adjust_stock_on_order_status", "fn_item_so_em_pedido_aberto"]
          .some((f) => !sql.includes(`REVOKE ALL ON FUNCTION public.${f}() FROM PUBLIC, anon, authenticated;`));
    };
    for (const f of [`${DIR}/20261202170000_estoque_reversivel_e_travas_de_pedido.sql`, "docs/sql-varredura-5-2026-12-02.sql"]) {
      const sql: string = readFileSync(f, "utf8").replace(/\r\n/g, "\n").replace(/--.*$/gm, "");
      expect(falha(sql), f).toBe(false);
      for (const [de, para] of [["p.estoque_total + _tot * it.qtd,", "GREATEST(0, p.estoque_total + _tot * it.qtd),"],
        ["COALESCE(v.quantidade, 0) + _tot * iv.qtd END", "GREATEST(0, COALESCE(v.quantidade, 0) + _tot * iv.qtd) END"],
        ["FOR UPDATE OF p", ""], ["OR payment_intent_id IS NOT NULL)", ")"], ["status <> 'submitted'::public.pedido_status", "false"],
        ["NEW.pedido_id FOR NO KEY UPDATE", "NEW.pedido_id"], ["(_staff AND _p.status IN", "(false AND _p.status IN"],
        ["auth.role() = 'service_role' OR ", ""], ["pedido_rollback_checkout(uuid) FROM PUBLIC, anon;", "pedido_rollback_checkout(uuid) FROM PUBLIC;"],
        ["fn_item_so_em_pedido_aberto() FROM PUBLIC, anon, authenticated", "fn_item_so_em_pedido_aberto() FROM PUBLIC"]]) {
        const mutante = sql.split(de).join(para);
        expect(mutante, `alvo do mutante sumiu: ${de}`).not.toBe(sql);
        expect(falha(mutante), `mutante sobreviveu: ${de}`).toBe(true);
      }
    }
  });

  // A prova de comportamento (todas as transicoes) foi feita em Postgres real
  // fora do repositorio; aqui so a guarda contra voltar aos ramos sobrepostos.
  it("estoque por status e uma conta so por estado (migration e segundo bloco)", () => {
    const falha = (sql: string) => {
      const f = corpo(sql, "fn_adjust_stock_on_order_status");
      return !f.includes("_res := (NOT _new_cancel AND NOT _new_done)::int - (NOT _old_cancel AND NOT _old_done)::int;") ||
        !f.includes("_tot := _old_done::int - _new_done::int;") || /IF _old_cancel AND NOT _new_cancel/.test(f);
    };
    const doc: string = readFileSync("docs/sql-varredura-2-2026-12-02.sql", "utf8").replace(/--.*$/gm, "");
    expect(falha(SQL)).toBe(false);
    expect(falha(doc)).toBe(false);
    expect(falha(SQL.split("_tot := _old_done::int - _new_done::int;").join("_tot := 0;"))).toBe(true);
  });

  it("status e exclusao de item travam os produtos em ordem de id", () => {
    const trava = (id: string) =>
      `PERFORM 1 FROM produtos WHERE id IN (SELECT produto_id FROM pedido_itens WHERE pedido_id = ${id}) ORDER BY id FOR NO KEY UPDATE;`;
    const falha = (sql: string) => {
      const st = corpo(sql, "fn_adjust_stock_on_order_status");
      const i = st.indexOf(trava("NEW.id"));
      return i < 0 || i > st.indexOf("UPDATE produtos p SET") ||
        !corpo(sql, "fn_trava_produtos_no_delete_item").includes(`BEGIN PERFORM 1 FROM pedidos WHERE id = OLD.pedido_id FOR NO KEY UPDATE; ${trava("OLD.pedido_id")}`) ||
        !corpo(sql, "fn_trava_produtos_no_delete_item").includes(`${trava("OLD.pedido_id")} RETURN OLD;`) ||
        !/CREATE TRIGGER a_trg_trava_produtos_no_delete_item\s+BEFORE DELETE ON public\.pedido_itens\s+FOR EACH ROW/.test(sql) ||
        !/REVOKE ALL ON FUNCTION public\.fn_trava_produtos_no_delete_item\(\) FROM PUBLIC, anon, authenticated;/.test(sql);
    };
    // cada arquivo sozinho: um nao pode passar apoiado no outro
    for (const f of [`${DIR}/20261202140000_estoque_status_sem_reserva_presa.sql`, "docs/sql-varredura-2-2026-12-02.sql"]) {
      const sql: string = readFileSync(f, "utf8").replace(/--.*$/gm, "");
      expect(falha(sql), f).toBe(false);
      for (const [de, para] of [["ORDER BY id FOR NO KEY UPDATE", "FOR NO KEY UPDATE"], ["BEFORE DELETE ON", "AFTER DELETE ON"],
        ["FROM PUBLIC, anon, authenticated", "FROM PUBLIC"], ["pedido_id = OLD.pedido_id", "pedido_id = NULL"], ["FROM pedidos WHERE id = OLD.pedido_id", "FROM pedidos WHERE false"]]) {
        const mutante = sql.split(de).join(para);
        expect(mutante, `alvo do mutante sumiu: ${de}`).not.toBe(sql);
        expect(falha(mutante), `mutante sobreviveu: ${de}`).toBe(true);
      }
    }
  });

  it("apagar pedido/cliente devolve a reserva e cupom esgotado nao reativa (migration e quarto bloco)", () => {
    const fns = ["fn_libera_reserva_no_delete_pedido", "fn_trava_pedidos_no_delete_cliente", "fn_cupom_devolve_status"];
    const falha = (sql: string) => {
      const [del, cli, cup] = fns.map((f) => corpo(sql, f));
      return !del.includes("IF OLD.b2bwave_order_id IS NOT NULL OR OLD.status::text IN ('cancelado','cancelled','concluido','complete') THEN RETURN OLD;") ||
        !del.includes("ORDER BY id FOR NO KEY UPDATE;") ||
        !del.includes("UPDATE produtos p SET estoque_reservado = GREATEST(0, p.estoque_reservado - it.qtd)") ||
        !del.includes("UPDATE produto_variantes v SET estoque_reservado = GREATEST(0, v.estoque_reservado - iv.qtd)") ||
        !cli.includes("PERFORM 1 FROM pedidos WHERE cliente_id = OLD.id ORDER BY id FOR UPDATE;") ||
        !cli.includes("ORDER BY id FOR NO KEY UPDATE;") ||
        !cup.includes("ELSIF COALESCE(NEW.desconto, 0) > 0 AND NEW.b2bwave_order_id IS NULL THEN RAISE EXCEPTION") ||
        !cup.includes("COUPON_EXHAUSTED") ||
        !/CREATE TRIGGER a_trg_libera_reserva_no_delete_pedido\s+BEFORE DELETE ON public\.pedidos\s+FOR EACH ROW/.test(sql) ||
        !/CREATE TRIGGER a_trg_trava_pedidos_no_delete_cliente\s+BEFORE DELETE ON public\.clientes\s+FOR EACH ROW/.test(sql) ||
        fns.some((f) => !sql.includes(`REVOKE ALL ON FUNCTION public.${f}() FROM PUBLIC, anon, authenticated;`));
    };
    for (const f of [`${DIR}/20261202160000_reserva_no_delete_e_cupom_reativado.sql`, "docs/sql-varredura-4-2026-12-02.sql"]) {
      const sql: string = readFileSync(f, "utf8").replace(/--.*$/gm, "");
      expect(falha(sql), f).toBe(false);
      for (const [de, para] of [["OLD.b2bwave_order_id IS NOT NULL", "false"], ["'concluido','complete') THEN", "'concluido') THEN"],
        ["ORDER BY id FOR NO KEY UPDATE", "FOR NO KEY UPDATE"], ["UPDATE produto_variantes v SET", "UPDATE nada v SET"],
        ["ORDER BY id FOR UPDATE", "FOR UPDATE"], ["BEFORE DELETE ON public.pedidos", "AFTER DELETE ON public.pedidos"],
        ["BEFORE DELETE ON public.clientes", "AFTER DELETE ON public.clientes"], ["RAISE EXCEPTION USING", "RAISE NOTICE USING"],
        ["fn_cupom_devolve_status() FROM PUBLIC, anon, authenticated", "fn_cupom_devolve_status() FROM PUBLIC"]]) {
        const mutante = sql.split(de).join(para);
        expect(mutante, `alvo do mutante sumiu: ${de}`).not.toBe(sql);
        expect(falha(mutante), `mutante sobreviveu: ${de}`).toBe(true);
      }
    }
  });

  it("mutantes: desfazer cada correcao e acusado", () => {
    const permissao: [string, string][] = [
      ["sync_upsert_precos(jsonb)              FROM PUBLIC, anon, authenticated", "sync_upsert_precos(jsonb)              FROM PUBLIC"],
      ["set_suppress_stock_notify(boolean, integer) FROM PUBLIC, anon", "set_suppress_stock_notify(boolean, integer) FROM PUBLIC"],
      ["_vault_secret_exists(text) FROM PUBLIC, anon, authenticated", "_vault_secret_exists(text) FROM PUBLIC"],
    ];
    const trava: [string, string][] = [
      ["OR _p.payment_intent_id IS NOT NULL", ""],
      ["'po_number','admin_notes'", "'po_number','is_paid','admin_notes'"],
      ["IF pg_trigger_depth() > 1", "IF false"],
      ["IF _muda_imposto THEN", "IF true THEN"],
      ["NEW.total := OLD.total;", "NULL;"],
    ];
    for (const [casos, checa] of [[permissao, falhasDePermissao], [trava, falhasDeTrava]] as const) {
      for (const [de, para] of casos) {
        const mutante = SQL.split(de).join(para);
        expect(mutante, `alvo do mutante sumiu: ${de}`).not.toBe(SQL);
        expect(checa(mutante), `mutante sobreviveu: ${de}`).not.toEqual([]);
      }
    }
  });
});
