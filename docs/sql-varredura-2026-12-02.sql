-- VARREDURA 02/12/2026 - bloco unico para colar no editor SQL.
-- Achados 6, 19, 21, 28 e o restante das funcoes abertas a `anon`.
-- (Os REVOKE de 20261202100000 ja foram aplicados em producao.)
-- Tudo ou nada. Idempotente. Nao altera dados e nao envia nada.
-- Nao depende de publicar front nem edge function, mas a publicacao depende dele:
-- rode os blocos 1, 2 e 3 antes do deploy das funcoes e do front.
-- Rollback: rodape de cada migration 202612021*.sql.

BEGIN;

-- ===== 20261202110000_fecha_funcoes_definer_anon.sql =====
-- Silenciam avisos e deixam passar auth.uid() NULL, ou seja, anon.
-- Chamador: InventoryAdjustment (staff logado).
REVOKE EXECUTE ON FUNCTION public.set_suppress_order_notify(boolean, integer) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.set_suppress_stock_notify(boolean, integer) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.set_suppress_order_notify(boolean, integer) TO authenticated, service_role;
GRANT  EXECUTE ON FUNCTION public.set_suppress_stock_notify(boolean, integer) TO authenticated, service_role;

-- Sem chamador (o Checkout deixou de usar; o consumo e por gatilho).
REVOKE EXECUTE ON FUNCTION public.increment_coupon_usage(uuid) FROM PUBLIC, anon, authenticated;

-- Revela quais segredos existem no Vault. Sem chamador em src/ nem functions/.
REVOKE EXECUTE ON FUNCTION public._vault_secret_exists(text) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public._vault_secret_exists(text) TO service_role;

-- Ja recusam anon por dentro; segunda camada. Chamadores sao todos logados.
REVOKE EXECUTE ON FUNCTION public.ensure_my_cliente_record(text, text) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.pedido_rollback_checkout(uuid)       FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.set_user_locations(uuid, uuid[])     FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.ensure_my_cliente_record(text, text) TO authenticated, service_role;
GRANT  EXECUTE ON FUNCTION public.pedido_rollback_checkout(uuid)       TO authenticated, service_role;
GRANT  EXECUTE ON FUNCTION public.set_user_locations(uuid, uuid[])     TO authenticated, service_role;

-- Permitia a anonimo testar codigos de cupom e ler o valor. Chamador: Checkout (logado).
REVOKE EXECUTE ON FUNCTION public.cupom_por_codigo(text) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.cupom_por_codigo(text) TO authenticated, service_role;

-- ===== 20261202120000_trava_item_pago_e_pedido_warehouse.sql =====
-- Faltava em producao (conferido 02/12): a trava abaixo le a coluna.
ALTER TABLE public.pedidos ADD COLUMN IF NOT EXISTS payment_intent_id text;

CREATE OR REPLACE FUNCTION public.fn_item_so_em_pedido_aberto()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE _p record;
BEGIN
  -- service_role, SQL editor (sem claim de role) e admin/manager ficam isentos.
  IF auth.role() = 'service_role' OR auth.role() IS NULL
     OR public.has_role(auth.uid(), 'admin') OR public.has_role(auth.uid(), 'manager') THEN
    RETURN NEW;
  END IF;

  -- Mesma trava que o recalculo do subtotal ja toma: serializa com a mudanca de
  -- status e com o carimbo do pagamento.
  SELECT status::text AS status, is_paid, payment_intent_id, b2bwave_order_id INTO _p
    FROM public.pedidos WHERE id = NEW.pedido_id FOR NO KEY UPDATE;

  IF FOUND AND (_p.status <> 'submitted' OR _p.is_paid IS TRUE
                OR _p.payment_intent_id IS NOT NULL OR _p.b2bwave_order_id IS NOT NULL) THEN
    RAISE EXCEPTION USING ERRCODE = 'insufficient_privilege',
      MESSAGE = 'ORDER_LOCKED: this order no longer accepts new items';
  END IF;
  RETURN NEW;
END $$;

-- `a_`: roda antes dos gatilhos de preco e de estoque.
DROP TRIGGER IF EXISTS a_trg_item_so_em_pedido_aberto ON public.pedido_itens;
CREATE TRIGGER a_trg_item_so_em_pedido_aberto
  BEFORE INSERT ON public.pedido_itens
  FOR EACH ROW EXECUTE FUNCTION public.fn_item_so_em_pedido_aberto();

CREATE OR REPLACE FUNCTION public.fn_trava_pedido_warehouse()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  -- Lista do que a logistica PODE mudar; coluna nova nasce travada.
  _livres text[] := ARRAY['status','tracking_number','delivery_date','delivery_mode',
                          'po_number','admin_notes','observacoes','updated_at'];
BEGIN
  -- Profundidade > 1 = gravacao feita por outro gatilho (ex.: devolucao de cupom
  -- no cancelamento marca `cupom_consumido`), nao pelo usuario.
  IF pg_trigger_depth() > 1
     OR NOT public.has_role(auth.uid(), 'warehouse')
     OR public.has_role(auth.uid(), 'admin') OR public.has_role(auth.uid(), 'manager') THEN
    RETURN NEW;
  END IF;

  -- A tela reenvia o formulario inteiro: frete 0 volta como NULL e pago NULL
  -- volta como false. Isso nao e mudanca.
  IF COALESCE(NEW.shipping_costs, 0) = COALESCE(OLD.shipping_costs, 0) THEN
    NEW.shipping_costs := OLD.shipping_costs;
  END IF;
  IF COALESCE(NEW.is_paid, false) = COALESCE(OLD.is_paid, false) THEN
    NEW.is_paid := OLD.is_paid;
  END IF;

  IF (to_jsonb(NEW) - _livres) IS DISTINCT FROM (to_jsonb(OLD) - _livres) THEN
    RAISE EXCEPTION USING ERRCODE = 'insufficient_privilege',
      MESSAGE = 'WAREHOUSE_READONLY_COLUMN: payment, shipping cost and totals can only be changed by an admin or manager';
  END IF;
  RETURN NEW;
END $$;

-- `a_`: compara o que o usuario mandou, antes de `trg_pedido_total_appside`.
DROP TRIGGER IF EXISTS a_trg_trava_pedido_warehouse ON public.pedidos;
CREATE TRIGGER a_trg_trava_pedido_warehouse
  BEFORE UPDATE ON public.pedidos
  FOR EACH ROW EXECUTE FUNCTION public.fn_trava_pedido_warehouse();

-- ===== 20261202130000_total_so_recalcula_se_entrada_mudou.sql =====
-- Se o banco tiver outra versao da funcao, para aqui em vez de sobrescrever.
DO $gate$
BEGIN
  IF position('cupom_consumido := true' IN
              pg_get_functiondef('public.fn_pedido_total_appside()'::regprocedure)) = 0 THEN
    RAISE EXCEPTION 'Rode 20260826030000_cupom_consumo_atomico.sql antes desta.';
  END IF;
END $gate$;

CREATE OR REPLACE FUNCTION public.fn_pedido_total_appside()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _d numeric; _preco numeric; _gratis numeric; _ncond int; _cond jsonb;
  _grp uuid; _taxclass uuid; _rate numeric;
  _pais text; _estado text; _best jsonb;
  _muda_desconto boolean := true; _muda_imposto boolean := true;
BEGIN
  IF NEW.b2bwave_order_id IS NULL THEN
    -- Pedido ja gravado so recalcula quando muda uma ENTRADA da conta. Status,
    -- pago ou tracking nao podem reaplicar a aliquota e o cupom de hoje.
    IF TG_OP = 'UPDATE' THEN
      _muda_desconto := NEW.subtotal  IS DISTINCT FROM OLD.subtotal
                     OR NEW.coupon_id IS DISTINCT FROM OLD.coupon_id;
      _muda_imposto  := _muda_desconto OR NEW.cliente_id IS DISTINCT FROM OLD.cliente_id;
    END IF;

    -- 1) desconto do cupom
    IF NOT _muda_desconto THEN
      NEW.desconto := OLD.desconto;
    ELSIF NEW.coupon_id IS NULL THEN
      NEW.desconto := 0;
    ELSE
      IF TG_OP = 'INSERT' AND NEW.status::text IN ('cancelado','cancelled') THEN
        -- PEDIDO QUE JA NASCE CANCELADO NAO CONSOME.
        --
        -- Guarda herdada de 20260825380000:72-75. Eu a tinha PERDIDO ao trocar
        -- o ramo do INSERT, e o efeito era pior do que o defeito original:
        -- `fn_cupom_devolve_status` e AFTER UPDATE **OF status**, e num pedido
        -- que ja nasce cancelado nunca houve mudanca de status — a devolucao
        -- nunca dispararia. O uso ficaria queimado ate alguem APAGAR o pedido.
        -- Em cupom de uso unico, um pedido desses mataria a promocao inteira.
        --
        -- Aqui so VALIDA (para nao deixar cupom invalido pendurado), sem
        -- consumir e sem marcar.
        SELECT CASE WHEN cp.tipo = 'percentual'
                    THEN round(COALESCE(NEW.subtotal,0) * cp.valor/100.0, 2)
                    ELSE LEAST(cp.valor, COALESCE(NEW.subtotal,0)) END
          INTO _d FROM public.coupons cp
          WHERE cp.id = NEW.coupon_id AND cp.ativo IS TRUE
            AND (cp.data_inicio IS NULL OR cp.data_inicio <= now())
            AND (cp.data_fim    IS NULL OR cp.data_fim    >= now())
            -- Tambem confere ESGOTADO. Sem esta linha, pedido nascido cancelado
            -- com cupom esgotado entrava com `coupon_id` preenchido e desconto
            -- aplicado; se depois fosse reativado, a devolucao tentaria consumir,
            -- falharia, e o desconto ficaria no pedido sem uso contabilizado.
            -- O codigo anterior nao tinha essa frouxidao — eu a introduzi.
            AND (cp.uso_maximo  IS NULL OR COALESCE(cp.uso_atual,0) < cp.uso_maximo);
        IF _d IS NULL THEN
          NEW.coupon_id := NULL;
        END IF;
      ELSIF TG_OP = 'INSERT' THEN
        -- CONSUMO ATOMICO. Antes eram duas etapas: este SELECT so CONFERIA a
        -- elegibilidade, e quem incrementava era `fn_cupom_consome` (AFTER
        -- INSERT, 20260825380000) — que, se falhasse, NAO derrubava o pedido.
        --
        -- Entre o SELECT de uma transacao e o UPDATE de outra cabe o mundo
        -- inteiro: N pedidos disparados em paralelo com o mesmo cupom de uso
        -- unico liam todos `uso_atual = 0`, todos ganhavam o desconto cheio, e
        -- so um incrementava. Cupom de uso unico virava ilimitado, e o dinheiro
        -- saia de verdade.
        --
        -- `UPDATE ... WHERE uso_atual < uso_maximo` resolve porque o UPDATE
        -- TRAVA a linha: a segunda transacao espera, re-avalia o WHERE com o
        -- valor ja incrementado, e nao casa. Mesma forma da reserva de estoque
        -- (20260825320000).
        UPDATE public.coupons cp
           SET uso_atual = COALESCE(cp.uso_atual, 0) + 1
         WHERE cp.id = NEW.coupon_id AND cp.ativo IS TRUE
           AND (cp.data_inicio IS NULL OR cp.data_inicio <= now())
           AND (cp.data_fim    IS NULL OR cp.data_fim    >= now())
           AND (cp.uso_maximo  IS NULL OR COALESCE(cp.uso_atual,0) < cp.uso_maximo)
        RETURNING CASE WHEN cp.tipo = 'percentual'
                       THEN round(COALESCE(NEW.subtotal,0) * cp.valor/100.0, 2)
                       ELSE LEAST(cp.valor, COALESCE(NEW.subtotal,0)) END
          INTO _d;

        -- >>> A CORRECAO <<<
        -- Cupom REPROVADO nao pode continuar pendurado no pedido. Antes ele
        -- ficava: o INSERT dava `desconto = 0` (parecia certo), mas o cupom
        -- inelegivel seguia gravado em `coupon_id` — e o ramo de UPDATE abaixo
        -- o reaplica SEM conferir nada.
        --
        -- `_d IS NULL` acontece SO quando o WHERE nao casou (cupom inexistente,
        -- inativo, fora da validade ou esgotado). Cupom valido em pedido de
        -- subtotal zero devolve 0, nao NULL, entao nao e derrubado aqui.
        IF _d IS NULL THEN
          NEW.coupon_id := NULL;
        ELSE
          -- Consumido AQUI, dentro da mesma transacao do INSERT: se o pedido
          -- nao entrar, o incremento volta junto. Marcar `cupom_consumido` faz
          -- `fn_cupom_consome` sair na primeira linha (ele testa exatamente
          -- isto) e NAO contar de novo. A devolucao no cancelamento e no delete
          -- continua funcionando — ela tambem se guia por esta marca.
          NEW.cupom_consumido := true;
        END IF;
      ELSE
        -- No UPDATE o cupom JÁ foi consumido por este pedido: só recalcula o
        -- valor (o subtotal pode ter mudado num ajuste de preço do admin).
        SELECT CASE WHEN cp.tipo = 'percentual'
                    THEN round(COALESCE(NEW.subtotal,0) * cp.valor/100.0, 2)
                    ELSE LEAST(cp.valor, COALESCE(NEW.subtotal,0)) END
          INTO _d FROM public.coupons cp WHERE cp.id = NEW.coupon_id;
      END IF;
      NEW.desconto := LEAST(GREATEST(COALESCE(_d,0),0), COALESCE(NEW.subtotal,0));
    END IF;

    -- 2) FRETE autoritativo, INCLUSIVE por condição/zona.
    --
    -- SÓ recalcula quando algo que AFETA o frete mudou (opção, subtotal ou
    -- endereço) — ou no INSERT. Sem esta guarda, o frete seria recomputado em
    -- QUALQUER update de `pedidos` (status, tracking, is_paid): um pedido JÁ PAGO
    -- mudaria de total sozinho se o admin editasse a opção de frete depois, e o
    -- frete digitado à mão no admin (OrderDetail) seria sobrescrito no próprio
    -- save. É a mesma classe de bug que a 20260801130000 corrigiu no cupom.
    IF TG_OP = 'UPDATE'
       AND NEW.shipping_option_id IS NOT DISTINCT FROM OLD.shipping_option_id
       AND NEW.subtotal            IS NOT DISTINCT FROM OLD.subtotal
       AND NEW.endereco_entrega_id IS NOT DISTINCT FROM OLD.endereco_entrega_id THEN
      -- Mantém o que veio (valor atual, ou o override manual do admin).
      NEW.shipping_costs := GREATEST(COALESCE(NEW.shipping_costs, 0), 0);
    ELSIF NEW.shipping_option_id IS NULL THEN
      NEW.shipping_costs := 0;
    ELSE
      SELECT so.preco, so.gratis_acima_de, COALESCE(jsonb_array_length(so.condicoes), 0), so.condicoes
        INTO _preco, _gratis, _ncond, _cond
      FROM public.shipping_options so WHERE so.id = NEW.shipping_option_id;

      IF COALESCE(_ncond,0) = 0 THEN
        -- Modelo simples: grátis acima do limiar, senão o preço da opção.
        NEW.shipping_costs := CASE
          WHEN _gratis IS NOT NULL AND COALESCE(NEW.subtotal,0) >= _gratis THEN 0
          ELSE GREATEST(COALESCE(_preco,0), 0) END;
      ELSE
        -- Estado SÓ do endereço de entrega — igual ao app, que usa apenas
        -- `selectedEndereco?.estado ?? ""` (Checkout.tsx). Com fallback pro
        -- cadastro do cliente, o banco casaria uma condição que a tela não casou
        -- e o cliente pagaria um frete diferente do exibido.
        SELECT COALESCE(NULLIF(btrim(e.estado), ''), '') INTO _estado
        FROM public.enderecos e WHERE e.id = NEW.endereco_entrega_id;
        _estado := COALESCE(_estado, '');

        SELECT COALESCE(NULLIF(btrim(c.pais), ''), 'United States') INTO _pais
        FROM public.clientes c WHERE c.id = NEW.cliente_id;

        -- Melhor condição que casa: maior `from_net_value` entre as elegíveis.
        -- `WITH ORDINALITY` + `ord ASC` no desempate: o app usa `Array.sort`, que é
        -- ESTÁVEL, então em empate de `from_net_value` ele fica com a PRIMEIRA
        -- condição do array. Sem isso, o banco escolhia arbitrariamente entre duas
        -- linhas empatadas (ex.: "All $20" e "Texas $10", ambas a partir de 0) e
        -- podia cobrar diferente do que a tela mostrou.
        SELECT t.cond INTO _best
        FROM jsonb_array_elements(_cond) WITH ORDINALITY AS t(cond, ord)
        WHERE (t.cond->>'country' IS NULL OR btrim(t.cond->>'country') = ''
               OR lower(btrim(t.cond->>'country')) = lower(_pais))
          AND (t.cond->>'province' IS NULL OR btrim(t.cond->>'province') = ''
               OR t.cond->>'province' = 'All'
               OR lower(btrim(t.cond->>'province')) = lower(COALESCE(_estado,'')))
          AND COALESCE((t.cond->>'from_net_value')::numeric, 0) <= COALESCE(NEW.subtotal,0)
        ORDER BY COALESCE((t.cond->>'from_net_value')::numeric, 0) DESC, t.ord ASC
        LIMIT 1;

        IF _best IS NULL THEN
          -- Nenhuma condição casa: mesmo fallback do app (preço da opção).
          NEW.shipping_costs := GREATEST(COALESCE(_preco,0), 0);
        ELSE
          -- `round(...,2)`: sem isso o `percentage_upcharge` gerava 3+ casas
          -- (a coluna é `numeric` sem escala) e o total ficava um centavo fora do
          -- que a tela mostrou. O imposto já arredondava; o frete não.
          NEW.shipping_costs := round(GREATEST(
            COALESCE((_best->>'price')::numeric, 0)
            + COALESCE(NEW.subtotal,0) * COALESCE((_best->>'percentage_upcharge')::numeric, 0) / 100.0,
          0), 2);
        END IF;
      END IF;
    END IF;

    -- 3) IMPOSTO: so quando a base muda; senao preserva o que foi cobrado.
    IF _muda_imposto THEN
      -- Autoritativo: taxa do grupo do cliente sobre (subtotal - desconto).
      SELECT COALESCE(c.tax_customer_group_id, (SELECT id FROM public.tax_customer_groups WHERE is_default LIMIT 1))
        INTO _grp FROM public.clientes c WHERE c.id = NEW.cliente_id;
      SELECT id INTO _taxclass FROM public.tax_classes WHERE is_default LIMIT 1;
      _rate := 0;
      IF _grp IS NOT NULL AND _taxclass IS NOT NULL THEN
        SELECT tr.percentual INTO _rate
        FROM public.tax_rules ru JOIN public.tax_rates tr ON tr.id = ru.tax_rate_id
        WHERE ru.tax_customer_group_id = _grp AND ru.tax_class_id = _taxclass LIMIT 1;
      END IF;
      NEW.sales_tax := round(GREATEST(COALESCE(NEW.subtotal,0) - NEW.desconto, 0) * COALESCE(_rate,0)/100.0, 2);
    ELSE
      NEW.sales_tax := OLD.sales_tax;
    END IF;

    -- 4) total: muda com a base acima ou com o frete.
    IF TG_OP = 'UPDATE' AND NOT _muda_imposto
       AND COALESCE(NEW.shipping_costs, 0) = COALESCE(OLD.shipping_costs, 0) THEN
      NEW.total := OLD.total;
    ELSE
      NEW.total := GREATEST(0, COALESCE(NEW.subtotal,0) - COALESCE(NEW.desconto,0)
                               + COALESCE(NEW.sales_tax,0) + COALESCE(NEW.shipping_costs,0));
    END IF;
  END IF;
  RETURN NEW;
END; $$;

COMMIT;

-- CONFERENCIA 1 (so leitura): anon=false em todas; logado=false so em
-- increment_coupon_usage e _vault_secret_exists.
select p.proname,
       has_function_privilege('anon', p.oid, 'execute') as anon,
       has_function_privilege('authenticated', p.oid, 'execute') as logado,
       has_function_privilege('service_role', p.oid, 'execute') as servico
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in ('set_suppress_order_notify','set_suppress_stock_notify','increment_coupon_usage',
                    '_vault_secret_exists','ensure_my_cliente_record','pedido_rollback_checkout',
                    'set_user_locations','cupom_por_codigo')
order by 1;

-- CONFERENCIA 2: dois gatilhos com tgenabled = 'O', e total_novo = true.
select tgname, tgenabled from pg_trigger
where tgname in ('a_trg_item_so_em_pedido_aberto','a_trg_trava_pedido_warehouse') order by 1;
select position('_muda_imposto' in pg_get_functiondef('public.fn_pedido_total_appside()'::regprocedure)) > 0 as total_novo;

-- CONFERENCIA 3: o que `anon` ainda executa como SECURITY DEFINER (para revisao).
select p.oid::regprocedure as funcao
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and p.prosecdef and p.prorettype <> 'trigger'::regtype
  and has_function_privilege('anon', p.oid, 'execute')
order by 1;
