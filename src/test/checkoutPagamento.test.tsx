import { describe, it, expect } from "vitest";
import React, { act, useState } from "react";
import { createRoot } from "react-dom/client";
// @ts-expect-error — `tsconfig.app.json` nao inclui os tipos do Node.
import { readFileSync } from "node:fs";
import ts from "typescript";
import { fatiaEntre } from "./fatia";

// Renderiza o JSX REAL dos radios de pagamento do Checkout, com o estado da tela.
const tela = readFileSync("src/pages/portal/Checkout.tsx", "utf8");
const jsx = fatiaEntre(tela, "{paymentOptions.length > 0 && (", "{/* Coupon */}", 90);
const js = ts.transpileModule(`return <>${jsx}</>;`, {
  fileName: "x.tsx",
  compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
}).outputText;

function Pagamento() {
  const [paymentId, setPaymentId] = useState("");
  const [payByCard, setPayByCard] = useState(false);
  const deps = {
    React, paymentId, setPaymentId, payByCard, setPayByCard,
    paymentOptions: [{ id: "n30", nome: "NET 30" }, { id: "cod", nome: "COD" }],
    stripeEnabled: true, stripeReady: true, stripeError: "", cardMountRef: { current: null }, Lock: () => null,
  };
  return new Function(...Object.keys(deps), js)(...Object.values(deps));
}

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

describe("Checkout com Stripe: radios de pagamento", () => {
  it("um clique marca a opcao clicada, em qualquer ordem", () => {
    const div = document.body.appendChild(document.createElement("div"));
    const root = createRoot(div);
    act(() => root.render(<Pagamento />));
    const radios = () => Array.from(div.querySelectorAll<HTMLInputElement>('input[type="radio"]'));
    const marcado = () => radios().map((r) => r.checked);
    const [net30, cod, card, other] = [0, 1, 2, 3];
    expect(marcado()).toEqual([false, false, false, true]);
    for (const i of [net30, cod, card, net30, other, cod, card, other]) {
      act(() => radios()[i].click());
      expect(marcado(), `clique no radio ${i}`).toEqual([0, 1, 2, 3].map((j) => j === i));
    }
    act(() => root.unmount());
  });
});
