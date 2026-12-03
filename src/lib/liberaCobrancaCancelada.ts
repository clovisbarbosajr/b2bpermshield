import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { canonicalStatus } from "@/lib/orderStatuses";
import { motivoDaEdge } from "@/lib/reenvioPlacar";

// Funcao antiga publicada (sem a acao) ou Stripe desligado: o cancelamento segue como antes.
const SEM_ACAO = /Unknown action|Stripe is not enabled/;

// Chamar DEPOIS de gravar o status. Pedido cancelado pela equipe com cobranca de
// cartao aberta: pede ao servidor para abandona-la. Nunca desfaz o cancelamento.
export async function liberaCobrancaCancelada(pedidoId: string, novoStatus: string): Promise<void> {
  if (canonicalStatus(novoStatus) !== "cancelled") return;
  // Le do banco: a tela pode ser velha, e um UPDATE barrado (0 linhas) nao da erro.
  // `as any`: `payment_intent_id` ainda nao esta nos tipos gerados.
  const { data: pedido, error } = await (supabase as any).from("pedidos")
    .select("status, is_paid, payment_intent_id").eq("id", pedidoId).maybeSingle();
  let motivo: string;
  if (error) {
    motivo = error.message;
  } else {
    if (!pedido?.payment_intent_id || pedido.is_paid || canonicalStatus(pedido.status) !== "cancelled") return;
    const r = await supabase.functions.invoke("stripe-checkout", {
      body: { action: "abandon_payment_intent", pedido_id: pedidoId },
    });
    if (!r.error && !r.data?.error) return;
    motivo = await motivoDaEdge(r.data, r.error, "unknown error");
    if (SEM_ACAO.test(motivo)) return;
  }
  toast.error(
    `The order was cancelled, but its open card payment could not be released: ${motivo}. Check it in Stripe.`,
    { duration: Infinity },
  );
}
