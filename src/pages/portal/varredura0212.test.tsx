import { describe, it, expect, vi, afterEach } from "vitest";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
// @ts-expect-error — `tsconfig.app.json` nao inclui os tipos do Node.
import { readFileSync } from "node:fs";

vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));

import QtyInput from "./QtyInput";
import { adicionarEndereco } from "./Conta";
import { quantidadeDoReorder, descreverCorte } from "@/lib/quantidadeReorder";
import { ruaComNumero, gravarNumeroNaRua } from "@/lib/ruaComNumero";

const fonte = (nome: string): string => readFileSync(`src/pages/portal/${nome}.tsx`, "utf8");

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
let raiz: Root | null = null;
afterEach(() => { act(() => raiz?.unmount()); raiz = null; document.body.innerHTML = ""; });
const evento = (el: Element, nome: string) => act(() => { el.dispatchEvent(new FocusEvent(nome, { bubbles: true })); });
// Setter nativo: sem ele o React nao ve a mudanca no campo controlado.
const mudar = (el: HTMLInputElement, v: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, v);
  el.dispatchEvent(new Event("input", { bubbles: true }));
});

describe("campo de quantidade", () => {
  const montar = (inicial: number, min: number) => {
    const gravados: number[] = [];
    const Tela = () => {
      const [q, setQ] = useState(inicial);
      return <QtyInput min={min} value={q} onCommit={(n) => { gravados.push(n); setQ(n); }} />;
    };
    const alvo = document.body.appendChild(document.createElement("div"));
    raiz = createRoot(alvo);
    act(() => raiz!.render(<Tela />));
    const campo = alvo.querySelector("input")!;
    const digitar = (...valores: string[]) => valores.forEach((v) => mudar(campo, v));
    return { campo, digitar, gravados };
  };

  it("minimo 10: digitar 25 da 25, e o 2 do meio nao vira 10", () => {
    const { campo, digitar, gravados } = montar(10, 10);
    digitar("2");
    expect(campo.value).toBe("2");
    digitar("25");
    expect(campo.value).toBe("25");
    expect(gravados).toEqual([25]);
  });

  it("pode apagar; vazio so vira o minimo ao sair do campo", () => {
    const { campo, digitar, gravados } = montar(10, 10);
    digitar("");
    expect(campo.value).toBe("");
    expect(gravados).toEqual([]);
    evento(campo, "focusout");
    expect(campo.value).toBe("10");
    expect(gravados).toEqual([10]);
  });

  it("abaixo do minimo nunca e gravado; no blur sobe para o minimo", () => {
    const { campo, digitar, gravados } = montar(50, 10);
    digitar("5");
    expect(gravados).toEqual([]);
    evento(campo, "focusout");
    expect(campo.value).toBe("10");
    expect(gravados).toEqual([10]);
  });

  it("zero, negativo e infinito nao passam", () => {
    const { campo, digitar, gravados } = montar(3, 0);
    digitar("0", "-4", "1e999");
    expect(gravados).toEqual([]);
    evento(campo, "focusout");
    expect(gravados).toEqual([1]);
  });

  it("sair sem digitar nao grava nada", () => {
    const { campo, gravados } = montar(7, 1);
    evento(campo, "focusin");
    evento(campo, "focusout");
    expect(gravados).toEqual([]);
  });

  it("as tres telas usam o componente, sem forcar valor no onChange", () => {
    for (const nome of ["Carrinho", "Catalogo", "ProdutoDetalhe"]) {
      expect(fonte(nome), nome).toContain("<QtyInput");
      expect(fonte(nome), nome).not.toContain('type="number"');
    }
  });
});

describe("re-order", () => {
  const base = { pedida: 50, disponivel: 0, minima: 10 };

  it("pre-venda leva a quantidade pedida, sem estoque", () => {
    expect(quantidadeDoReorder({ ...base, statusProduto: "pre_venda" })).toBe(50);
    expect(quantidadeDoReorder({ ...base, statusProduto: "Pre-Order " })).toBe(50);
  });

  it("produto comum continua limitado ao estoque, com o minimo de piso", () => {
    expect(quantidadeDoReorder({ ...base, statusProduto: "disponivel" })).toBe(10);
    expect(quantidadeDoReorder({ ...base, disponivel: 30, statusProduto: null })).toBe(30);
    expect(quantidadeDoReorder({ ...base, disponivel: 80, statusProduto: null })).toBe(50);
  });

  it("aviso de corte informa o estoque real, mesmo quando sobra o minimo", () => {
    const q = quantidadeDoReorder({ pedida: 50, disponivel: 3, minima: 10, statusProduto: null });
    expect(q).toBe(10);
    expect(descreverCorte("Glove", 50, q, 3)).toBe("Glove: quantity reduced from 50 to 10 (in stock: 3)");
    expect(descreverCorte("Glove", 50, 10, -2)).toContain("(in stock: 0)");
    for (const nome of ["Pedidos", "PedidoDetalhe"]) {
      expect(fonte(nome), nome).toContain("descreverCorte(item.nome_produto, item.quantidade, quantidade, disponivel)");
      expect(fonte(nome), nome).not.toContain("to the available stock");
    }
  });

  it("as duas telas leem o status e usam a regra", () => {
    for (const nome of ["Pedidos", "PedidoDetalhe"]) {
      expect(fonte(nome), nome).toContain('imagem_url, status_produto")');
      expect(fonte(nome), nome).toContain("quantidadeDoReorder({");
      expect(fonte(nome), nome).not.toContain("Math.max(disponivel");
    }
  });
});

describe("numero da casa", () => {
  it("entra na rua sem duplicar", () => {
    expect(ruaComNumero("N Powerline Rd", "1800")).toBe("1800 N Powerline Rd");
    expect(ruaComNumero("1800 N Powerline Rd", "1800")).toBe("1800 N Powerline Rd");
    expect(ruaComNumero("1800 N Powerline Rd", "A6")).toBe("1800 N Powerline Rd #A6");
    expect(ruaComNumero("1800 N Powerline Rd", "#A6")).toBe("1800 N Powerline Rd #A6");
    expect(ruaComNumero("1800 N Powerline Rd Ste A6", "a6")).toBe("1800 N Powerline Rd Ste A6");
    expect(ruaComNumero("NW 12th St", "12")).toBe("12 NW 12th St");
    expect(ruaComNumero("Main St", null)).toBe("Main St");
    expect(ruaComNumero("Main St", "  ")).toBe("Main St");
    const uma = ruaComNumero("Main St", "5");
    expect(ruaComNumero(uma, "5")).toBe(uma);
  });

  it.each([
    ["US Highway 1", "1", "1 US Highway 1"],
    ["County Road 100", "100", "100 County Road 100"],
    ["N Powerline Rd Ste 6", "6", "6 N Powerline Rd Ste 6"],
    ["7 Mile Road", "1800", "1800 7 Mile Road"],
    ["7 Mile Road", "7", "7 7 Mile Road"],
    ["1800 County Road 100", "100", "1800 County Road 100 #100"],
    ["1800 N Powerline Rd", "18", "1800 N Powerline Rd #18"],
    ["1800 Main St #6A", "6", "1800 Main St #6A #6"],
    ["1800 Main St Suite 6", "6", "1800 Main St Suite 6"],
    ["1800 Main St", "Apt 4", "1800 Main St Apt 4"],
    ["1800 Main St Apt. 4", "#4", "1800 Main St Apt. 4"],
    ["Main St", "(5+)", "(5+) Main St"],
    ["1800 Main St", "(B)", "1800 Main St #(B)"],
  ])("nunca descarta o numero: %s + %s", (rua, numero, esperado) => {
    expect(ruaComNumero(rua, numero)).toBe(esperado);
    expect(ruaComNumero(esperado, numero)).toBe(esperado);
  });

  it("My Account grava o numero na propria rua", async () => {
    const inseridos: any[] = [];
    const db: any = { from: () => ({ insert: async (l: any) => { inseridos.push(l); return { error: null }; } }) };
    await adicionarEndereco(db, { id: "c1" }, {
      logradouro: "N Powerline Rd", numero: "1800", complemento: "", bairro: "", cidade: "Pompano", estado: "FL", cep: "33069",
    });
    expect(inseridos[0]).toMatchObject({ logradouro: "1800 N Powerline Rd", numero: null });
  });

  const antiga = { id: "e1", cliente_id: "pai", logradouro: "N Powerline Rd", numero: "1800", cidade: "Pompano", estado: "FL", cep: "33069" };

  const banco = (linhasAtualizadas: any[], erroInsert: string | null = null) => {
    const chamadas = { update: [] as any[], insert: [] as any[] };
    const db: any = {
      from: () => ({
        update: (v: any) => ({ eq: () => ({ select: async () => { chamadas.update.push(v); return { data: linhasAtualizadas, error: null }; } }) }),
        insert: (v: any) => ({ select: () => ({ single: async () => {
          chamadas.insert.push(v);
          return erroInsert ? { data: null, error: { message: erroInsert } } : { data: { id: "nova", ...v }, error: null };
        } }) }),
      }),
    };
    return { db, chamadas };
  };

  it("linha antiga e corrigida no lugar quando ha permissao", async () => {
    const { db, chamadas } = banco([{ id: "e1" }]);
    const r = await gravarNumeroNaRua(db, antiga);
    expect(r).toMatchObject({ ok: true, linha: { id: "e1", logradouro: "1800 N Powerline Rd", numero: null } });
    expect(chamadas.update).toEqual([{ logradouro: "1800 N Powerline Rd", numero: null }]);
    expect(chamadas.insert).toEqual([]);
  });

  it("linha ja mostrada com o numero na rua nao duplica ao gravar", async () => {
    const { db, chamadas } = banco([{ id: "e1" }]);
    await gravarNumeroNaRua(db, { ...antiga, logradouro: "1800 N Powerline Rd" });
    expect(chamadas.update[0].logradouro).toBe("1800 N Powerline Rd");
  });

  it("sub-login (update sem efeito) cria uma copia e depois a reaproveita", async () => {
    const { db, chamadas } = banco([]);
    const r = await gravarNumeroNaRua(db, antiga);
    expect(r).toMatchObject({ ok: true, linha: { id: "nova", cliente_id: "pai", logradouro: "1800 N Powerline Rd" } });
    const copia = (r as any).linha;
    const de_novo = await gravarNumeroNaRua(db, antiga, [antiga, copia]);
    expect(de_novo).toMatchObject({ ok: true, linha: { id: "nova" } });
    expect(chamadas.insert).toHaveLength(1);
  });

  it("sem como gravar, falha em vez de seguir sem o numero", async () => {
    const { db } = banco([], "denied");
    expect(await gravarNumeroNaRua(db, antiga)).toEqual({ ok: false, mensagem: "denied" });
  });

  it("linha sem numero nao e tocada", async () => {
    const { db, chamadas } = banco([]);
    await gravarNumeroNaRua(db, { ...antiga, numero: null });
    expect(chamadas).toEqual({ update: [], insert: [] });
  });

  it("checkout e detalhe do pedido tratam linhas antigas", () => {
    const co = fonte("Checkout");
    expect(co).toContain("ruaComNumero(e.logradouro, e.numero)");
    expect(co).toContain("if (existing) return usarLinha(existing);");
    expect(co).toContain("if (escolhida) return usarLinha(escolhida);");
    expect(fonte("PedidoDetalhe")).toContain("ruaComNumero(addr.logradouro, addr.numero)");
  });
});

describe("checkout: pagamento", () => {
  it("escolher outra opcao desliga o cartao", () => {
    expect(fonte("Checkout")).toContain("onChange={() => { setPaymentId(p.id); setPayByCard(false); }}");
  });

  it("o texto do cartao usa a cor do tema, nao branco fixo", () => {
    const co = fonte("Checkout");
    expect(co).not.toContain('color: "#ffffff"');
    expect(co).toContain("color: corTexto");
    expect(co).toContain("bg-background text-foreground");
  });
});
