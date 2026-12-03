-- Faltava em producao (conferido 02/12): a trava abaixo le a coluna.
ALTER TABLE public.pedidos ADD COLUMN IF NOT EXISTS payment_intent_id text;

-- Achado 6: cliente acrescentava item em pedido ja pago/concluido/cancelado/importado.
-- Achado 19: warehouse alterava pagamento, frete e total de pedido.

BEGIN;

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

COMMIT;

-- ROLLBACK:
--   DROP TRIGGER IF EXISTS a_trg_item_so_em_pedido_aberto ON public.pedido_itens;
--   DROP TRIGGER IF EXISTS a_trg_trava_pedido_warehouse ON public.pedidos;
--   DROP FUNCTION IF EXISTS public.fn_item_so_em_pedido_aberto();
--   DROP FUNCTION IF EXISTS public.fn_trava_pedido_warehouse();
