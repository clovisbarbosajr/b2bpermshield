import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import Stripe from "https://esm.sh/stripe@14.21.0?target=deno&no-check";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, stripe-signature",
};

const centavos = (total: unknown) => Math.round(Number(total) * 100);

const CANCELADOS = ["cancelled", "cancelado"];
const FECHADOS = [...CANCELADOS, "complete", "concluido"];

// Acrescenta uma nota (uma vez por marca) sem apagar o que o admin escreveu.
async function anotar(db: any, pedidoId: string, notasAtuais: unknown, marca: string, texto: string) {
  const notas = String(notasAtuais ?? "");
  if (notas.includes(marca)) return;
  const nota = `${marca}: ${texto}`;
  const { error } = await db.from("pedidos").update({ admin_notes: notas ? `${notas}\n${nota}` : nota }).eq("id", pedidoId);
  if (error) throw new Error("could not record the note: " + error.message);
}

// UNICO caminho que carimba `is_paid` (webhook e confirm_payment). So carimba se
// o que ENTROU na Stripe e exatamente o total ATUAL do pedido, em USD: um item
// inserido entre criar a intencao e pagar deixava o pedido "pago" por menos.
// Pedido cancelado tambem nao e marcado: nunca pago E cancelado.
// Divergiu -> nao marca e deixa nota no pedido para conciliacao manual.
// Erro de banco LANCA: o webhook responde 500 e a Stripe reenvia.
async function marcarPago(db: any, pedidoId: string, pi: any): Promise<"pago" | "divergente" | "sem_pedido"> {
  const ler = async () => {
    const { data, error } = await db.from("pedidos").select("total, status, is_paid, admin_notes").eq("id", pedidoId).maybeSingle();
    if (error) throw new Error("could not read the order: " + error.message);
    return data;
  };
  let pedido = await ler();
  if (!pedido) return "sem_pedido";
  if (pedido.is_paid) return "pago"; // idempotente — evita re-stamp
  if (!CANCELADOS.includes(pedido.status) && String(pi.currency).toLowerCase() === "usd" && pi.amount_received === centavos(pedido.total)) {
    // `.eq("total", ...)`: se o total mudar entre a leitura e a gravacao, zero linhas.
    const { data, error } = await db.from("pedidos")
      .update({ is_paid: true, payment_intent_id: pi.id })
      .eq("id", pedidoId).eq("is_paid", false).eq("total", pedido.total)
      .neq("status", "cancelled").neq("status", "cancelado").select("id");
    if (error) throw new Error("could not mark the order as paid: " + error.message);
    if (data?.length) return "pago";
    pedido = await ler();
    if (!pedido) return "sem_pedido";
    if (pedido.is_paid) return "pago";
  }
  console.error(`[stripe-checkout] pedido ${pedidoId}: PI ${pi.id} recebeu ${pi.amount_received} ${pi.currency}, total ${pedido.total}, status ${pedido.status} — NAO marcado como pago`);
  await anotar(db, pedidoId, pedido.admin_notes, `[Stripe ${pi.id}] MANUAL RECONCILIATION`,
    `received ${pi.amount_received} cents (${pi.currency}); order total is ${pedido.total} USD, status ${pedido.status}. Not marked as paid.`);
  return "divergente";
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  const adminClient = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
  );

  const stripeSignature = req.headers.get("stripe-signature");
  if (stripeSignature) {
    try {
      const { data: config } = await adminClient
        .from("configuracoes")
        .select("stripe_secret_key, stripe_webhook_secret")
        .limit(1)
        .maybeSingle();

      if (!config?.stripe_secret_key || !config?.stripe_webhook_secret) {
        console.error("[stripe-webhook] Missing stripe_secret_key or stripe_webhook_secret in configuracoes");
        return new Response(JSON.stringify({ error: "Stripe not configured" }), { status: 400 });
      }

      const stripe = new Stripe(config.stripe_secret_key, { apiVersion: "2023-10-16" });

      const rawBody = await req.text();
      let event: any;
      try {
        event = await (stripe as any).webhooks.constructEventAsync(
          rawBody,
          stripeSignature,
          config.stripe_webhook_secret
        );
      } catch (sigErr: any) {
        console.error("[stripe-webhook] Signature verification failed:", sigErr.message);
        return new Response(JSON.stringify({ error: "Invalid signature" }), { status: 400 });
      }

      console.log(`[stripe-webhook] Event: ${event.type} — id: ${event.id}`);

      if (event.type === "payment_intent.succeeded") {
        const pi = event.data.object as any;
        const pedidoId = pi.metadata?.pedido_id;

        if (pedidoId) {
          const resultado = await marcarPago(adminClient, String(pedidoId), pi);
          console.log(`[stripe-webhook] Order ${pedidoId}: ${resultado} (PI: ${pi.id})`);
        }
      }

      if (event.type === "payment_intent.payment_failed") {
        const pi = event.data.object as any;
        const pedidoId = pi.metadata?.pedido_id;
        const reason = pi.last_payment_error?.message || "Payment failed";

        // NAO cancela: isto e UMA tentativa que falhou, e a mesma intencao ainda
        // pode ser paga em seguida (cancelar aqui terminava em pago E cancelado).
        // Quem desfaz o pedido e o checkout, depois de cancelar a intencao.
        if (pedidoId) {
          const { data: pedido, error } = await adminClient.from("pedidos")
            .select("is_paid, admin_notes").eq("id", pedidoId).maybeSingle();
          if (error) throw new Error("could not read the order: " + error.message);
          if (pedido && !(pedido as any).is_paid) {
            await anotar(adminClient, String(pedidoId), (pedido as any).admin_notes, `[Stripe ${pi.id}] Payment attempt failed`, reason);
          }
          console.log(`[stripe-webhook] Order ${pedidoId} payment attempt failed: ${reason}`);
        }
      }

      return new Response(JSON.stringify({ received: true }), {
        headers: { "Content-Type": "application/json" },
      });
    } catch (err: any) {
      console.error("[stripe-webhook] Unhandled error:", err);
      return new Response(JSON.stringify({ error: err.message }), { status: 500 });
    }
  }

  try {
    const { data: config } = await adminClient
      .from("configuracoes")
      .select("stripe_secret_key, stripe_publishable_key, stripe_enabled")
      .limit(1)
      .maybeSingle();

    if (!config?.stripe_enabled || !config?.stripe_secret_key) {
      return new Response(
        JSON.stringify({ error: "Stripe is not enabled. Configure it in Settings → Payments." }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const stripe = new Stripe(config.stripe_secret_key, { apiVersion: "2023-10-16" });
    const body = await req.json();
    const { action } = body;

    // ----------------------------------------------------------------------
    // POSSE DO PEDIDO (A7)
    //
    // Esta funcao roda com SERVICE ROLE e nao conferia de quem era o
    // `pedido_id`. O cadastro deste sistema e ABERTO, entao qualquer pessoa com
    // uma conta podia criar intencao de cobranca sobre o pedido de OUTRO
    // cliente, e — pior — chamar `confirm_payment` com um `payment_intent_id`
    // alheio e carimbar `is_paid` num pedido que nao e dela.
    //
    // Hoje e inofensivo porque o Stripe esta desligado (`stripe_enabled`). Vira
    // plataforma de teste de cartao de terceiros na conta do dono no dia em que
    // ligar — por isso entra ANTES.
    //
    // O caminho do WEBHOOK nao passa por aqui: ele e tratado la em cima, pela
    // assinatura `stripe-signature`, e nao tem JWT nenhum.
    const donoDoPedido = async (pedidoId: string): Promise<boolean> => {
      const auth = req.headers.get("Authorization") ?? "";
      if (!auth.toLowerCase().startsWith("bearer ")) return false;

      const userClient = createClient(
        Deno.env.get("SUPABASE_URL")!,
        Deno.env.get("SUPABASE_ANON_KEY")!,
        { global: { headers: { Authorization: auth } } },
      );
      const { data: u } = await userClient.auth.getUser();
      const uid = u?.user?.id;
      if (!uid) return false;

      // Staff resolve pedido de qualquer cliente (atendimento, cobranca manual).
      const { data: papel } = await adminClient
        .from("user_roles").select("role").eq("user_id", uid).maybeSingle();
      if (papel && ["admin", "manager"].includes(String(papel.role))) return true;

      // Cliente: so o pedido da PROPRIA ficha, e so com a conta liberada (a dele e
      // a do titular). Comparar a raiz da empresa deixava funcionario desativado ou
      // sem historico mexer na cobranca do pai e dos colegas.
      const { data: ped } = await adminClient
        .from("pedidos")
        .select("clientes:cliente_id ( user_id )")
        .eq("id", pedidoId).maybeSingle();
      if ((ped as any)?.clientes?.user_id !== uid) return false;

      // Com o JWT do chamador: a funcao decide por `auth.uid()`. Erro nega.
      const { data: liberada, error } = await userClient.rpc("cliente_conta_liberada");
      return !error && liberada === true;
    };

    const recusaPosse = () => new Response(
      JSON.stringify({ error: "not allowed for this order" }),
      { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
    // ----------------------------------------------------------------------

    // Solta o carimbo SO desta intencao, e so depois de cancelada na Stripe: com
    // ele no pedido, `pedido_rollback_checkout` recusa (ROLLBACK_PAID) e a
    // reserva de estoque ficava presa. O navegador nunca limpa este campo.
    const soltarCarimbo = async (pedidoId: string, intentId: string) => {
      const { error } = await adminClient.from("pedidos")
        .update({ payment_intent_id: null } as any)
        .eq("id", pedidoId).eq("payment_intent_id", intentId);
      if (error) throw new Error("could not clear payment_intent_id: " + error.message);
    };

    // Cartao recusado: abandona a cobranca para o checkout poder desfazer o pedido.
    if (action === "abandon_payment_intent") {
      const responder = (corpo: Record<string, unknown>, status = 200) => new Response(
        JSON.stringify(corpo), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
      const pedidoId = String(body.pedido_id ?? "");
      if (!pedidoId) return responder({ error: "pedido_id is required" }, 400);
      if (!(await donoDoPedido(pedidoId))) return recusaPosse();

      const { data: pedido, error } = await adminClient.from("pedidos")
        .select("payment_intent_id, is_paid").eq("id", pedidoId).maybeSingle();
      if (error || !pedido) return responder({ error: "Order not found" }, 404);
      if ((pedido as any).is_paid) return responder({ error: "Order is already paid" }, 409);
      // A intencao e a GRAVADA no pedido, nunca uma enviada pelo navegador.
      const intentId = (pedido as any).payment_intent_id;
      if (!intentId) return responder({ success: true });

      const pi = await (stripe as any).paymentIntents.retrieve(intentId);
      // Lista do que PODE ser abandonado: pago, processando, a capturar ou status
      // desconhecido ficam como estao.
      const abandonavel = ["requires_payment_method", "requires_confirmation", "requires_action", "canceled"];
      if (pi.metadata?.pedido_id !== pedidoId || !abandonavel.includes(pi.status)) {
        return responder({ error: `Payment cannot be abandoned (status: ${pi.status})` }, 409);
      }
      // A Stripe tambem recusa cancelar intencao paga: se lancar, o campo fica.
      if (pi.status !== "canceled") await (stripe as any).paymentIntents.cancel(intentId);
      await soltarCarimbo(pedidoId, intentId);
      return responder({ success: true });
    }

    if (action === "create_payment_intent") {
      const { pedido_id, metadata = {} } = body;
      // Moeda e do SERVIDOR: aceitar a do corpo cobrava o mesmo numero em moeda fraca.
      const currency = "usd";

      // SEGURANÇA (7-4 / 2-A): NUNCA confiar no `amount` enviado pelo cliente.
      // O valor a cobrar é lido do próprio pedido no banco (service role).
      if (!pedido_id) {
        return new Response(
          JSON.stringify({ error: "pedido_id is required" }),
          { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      if (!(await donoDoPedido(String(pedido_id)))) {
        console.error(`[stripe-checkout] create_payment_intent negado para o pedido ${pedido_id}`);
        return recusaPosse();
      }

      const { data: pedido, error: pedidoError } = await adminClient
        .from("pedidos")
        .select("total, status, is_paid")
        .eq("id", pedido_id)
        .maybeSingle();

      if (pedidoError || !pedido) {
        return new Response(
          JSON.stringify({ error: "Order not found" }),
          { status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      if ((pedido as any).is_paid || FECHADOS.includes((pedido as any).status)) {
        return new Response(
          JSON.stringify({ error: "This order is closed or already paid. Nothing was charged." }),
          { status: 409, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      const serverAmount = Number((pedido as any).total) || 0;
      if (serverAmount <= 0) {
        return new Response(
          JSON.stringify({ error: "Invalid order total" }),
          { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      const paymentIntent = await (stripe as any).paymentIntents.create({
        amount: centavos(serverAmount),
        currency,
        // `pedido_id` DEPOIS do spread: o metadata vem do cliente e, com ele por
        // último, dava pra sobrescrever o pedido_id — pagava-se um pedido de $10
        // e o webhook/confirm_payment marcava OUTRO pedido (de qualquer valor)
        // como pago, ou o cancelava. O valor cobrado sempre veio do banco; o que
        // faltava era amarrar o metadata ao MESMO pedido que definiu o valor.
        metadata: { ...metadata, pedido_id: pedido_id || "" },
        automatic_payment_methods: { enabled: true },
      });

      // CARIMBA A INTENCAO NO PEDIDO, AGORA.
      //
      // Antes, `payment_intent_id` so era gravado quando o pagamento CONFIRMAVA
      // (webhook ou `confirm_payment`). Entre criar a intencao e confirmar, o
      // banco nao tinha sinal nenhum de que havia cobranca em curso — e o guard
      // `ROLLBACK_PAID` de `pedido_rollback_checkout` (20260825250000) le
      // exatamente esse campo.
      //
      // Consequencia: se o `confirmCardPayment` devolvesse erro de REDE depois de
      // a cobranca passar, o Checkout chamava o desfazer e o pedido PAGO virava
      // 'cancelled', liberando a reserva de estoque. O guard existia mas era
      // corrida — so pegava se o webhook chegasse antes.
      //
      // Com o carimbo aqui, o guard passa a valer desde o instante em que a
      // cobranca comeca. Por isso falhar em gravar e FATAL: sem o carimbo a
      // cobranca correria sem rastro no pedido. A intencao e cancelada.
      const cancelar = async (motivo: string) => {
        console.error(`[stripe-checkout] pedido ${pedido_id}, PI ${paymentIntent.id}: ${motivo}`);
        try {
          await (stripe as any).paymentIntents.cancel(paymentIntent.id);
          // So depois de a Stripe confirmar o cancelamento o pedido pode ser desfeito.
          // Filtrado pelo id desta intencao: se ela nao chegou a ser carimbada, nao apaga nada.
          await soltarCarimbo(String(pedido_id), paymentIntent.id);
        } catch (e: any) {
          console.error(`[stripe-checkout] NAO consegui cancelar/liberar a PI ${paymentIntent.id}: ${e?.message}`);
        }
        return new Response(
          JSON.stringify({ error: motivo }),
          { status: 409, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      };

      const { data: carimbado, error: carimboErr } = await adminClient
        .from("pedidos")
        .update({ payment_intent_id: paymentIntent.id } as any)
        .eq("id", pedido_id)
        // Nunca por cima de outra cobranca em curso nem de pedido pago: zero
        // linhas cancela a intencao NOVA e a anterior fica intacta.
        .is("payment_intent_id", null)
        .eq("is_paid", false)
        .eq("status", (pedido as any).status) // cancelado/fechado no meio: zero linhas
        .select("id");
      if (carimboErr || !carimbado?.length) {
        return await cancelar("Could not register the payment on the order. Nothing was charged.");
      }

      // RELE o total depois do carimbo: item inserido entre a leitura la em cima e
      // aqui deixaria a cobranca menor que o pedido.
      const { data: depois, error: depoisErr } = await adminClient
        .from("pedidos").select("total").eq("id", pedido_id).maybeSingle();
      if (depoisErr || !depois) {
        return await cancelar("Could not re-check the order total. Nothing was charged — please contact us.");
      }
      if (centavos((depois as any).total) !== centavos(serverAmount)) {
        return await cancelar("The order total changed during checkout. Nothing was charged — please contact us.");
      }

      return new Response(
        JSON.stringify({
          success: true,
          client_secret: paymentIntent.client_secret,
          payment_intent_id: paymentIntent.id,
          publishable_key: config.stripe_publishable_key,
        }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    if (action === "confirm_payment") {
      const { payment_intent_id } = body;
      const paymentIntent = await (stripe as any).paymentIntents.retrieve(payment_intent_id);

      const pedidoId = paymentIntent.metadata?.pedido_id;
      // Confere a posse ANTES de responder ou carimbar `is_paid`. Sem isto, quem
      // tivesse um `payment_intent_id` de outra pessoa marcava o pedido dela como pago.
      if (pedidoId && !(await donoDoPedido(String(pedidoId)))) {
        console.error(`[stripe-checkout] confirm_payment negado para o pedido ${pedidoId}`);
        return recusaPosse();
      }

      if (paymentIntent.status === "succeeded") {
        if (pedidoId) {
          const resultado = await marcarPago(adminClient, String(pedidoId), paymentIntent);
          if (resultado !== "pago") {
            return new Response(
              JSON.stringify({ success: false, status: resultado === "divergente" ? "amount_mismatch" : "order_not_found", pedido_id: pedidoId }),
              { headers: { ...corsHeaders, "Content-Type": "application/json" } }
            );
          }
        }
        return new Response(
          JSON.stringify({ success: true, status: "succeeded", pedido_id: pedidoId }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      return new Response(
        JSON.stringify({ success: false, status: paymentIntent.status }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    return new Response(
      JSON.stringify({ error: "Unknown action. Use: create_payment_intent, confirm_payment, abandon_payment_intent" }),
      { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  } catch (err: any) {
    console.error("[stripe-checkout] Error:", err);
    return new Response(
      JSON.stringify({ error: err.message || "Internal error" }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
});
