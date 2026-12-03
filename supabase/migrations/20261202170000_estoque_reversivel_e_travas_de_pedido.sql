-- Concluir pedido sem saldo cortava o total em zero e reverter inflava o estoque; o
-- desfazer do checkout conferia o pedido sem trava; a equipe inseria item em pedido
-- fechado. Idempotente. Nao altera dados existentes e nao envia nada.

BEGIN;

DO $gate$
BEGIN
  IF to_regprocedure('public.fn_item_so_em_pedido_aberto()') IS NULL THEN
    RAISE EXCEPTION 'Rode antes o primeiro bloco (trava de item).';
  END IF;
  IF to_regprocedure('public.fn_trava_produtos_no_delete_item()') IS NULL THEN
    RAISE EXCEPTION 'Rode antes o segundo bloco (estoque por status).';
  END IF;
  IF to_regprocedure('public.fn_libera_reserva_no_delete_pedido()') IS NULL THEN
    RAISE EXCEPTION 'Rode antes o quarto bloco (reserva ao apagar pedido).';
  END IF;
END $gate$;

-- 1) Estoque: total e variante sem piso em zero (reserva como estava).
CREATE OR REPLACE FUNCTION public.fn_adjust_stock_on_order_status()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _new_cancel boolean := NEW.status::text IN ('cancelado','cancelled');
  _old_cancel boolean := OLD.status::text IN ('cancelado','cancelled');
  _new_done   boolean := NEW.status::text IN ('concluido','complete');
  _old_done   boolean := OLD.status::text IN ('concluido','complete');
  _res  integer;  -- reserva: +1 passou a aberto, -1 deixou de ser aberto
  _tot  integer;  -- total:   +1 saiu de concluido, -1 entrou em concluido
  _motivo text;
BEGIN
  IF NEW.b2bwave_order_id IS NOT NULL THEN RETURN NEW; END IF;  -- pedido do sync: nao mexe local

  _res := (NOT _new_cancel AND NOT _new_done)::int - (NOT _old_cancel AND NOT _old_done)::int;
  _tot := _old_done::int - _new_done::int;
  IF _res = 0 AND _tot = 0 THEN RETURN NEW; END IF;

  -- Trava os produtos em ordem de id, a mesma da insercao do checkout (sem deadlock).
  PERFORM 1 FROM produtos WHERE id IN (SELECT produto_id FROM pedido_itens WHERE pedido_id = NEW.id)
  ORDER BY id FOR NO KEY UPDATE;

  -- Coluna que nao muda fica como esta (estoque negativo ou NULL nao e "consertado").
  UPDATE produtos p SET
    -- Sem piso: concluir e desconcluir sao o inverso exato. Negativo = a mercadoria
    -- saiu antes de a entrada ser lancada.
    estoque_total = p.estoque_total + _tot * it.qtd,
    estoque_reservado = CASE _res WHEN -1 THEN GREATEST(0, p.estoque_reservado - it.qtd)
                                  WHEN  1 THEN p.estoque_reservado + it.qtd
                                  ELSE p.estoque_reservado END
  FROM (SELECT produto_id, SUM(quantidade)::int AS qtd FROM pedido_itens
        WHERE pedido_id = NEW.id GROUP BY produto_id) it
  WHERE p.id = it.produto_id;

  UPDATE produto_variantes v SET
    quantidade = CASE WHEN _tot = 0 THEN v.quantidade ELSE COALESCE(v.quantidade, 0) + _tot * iv.qtd END,
    estoque_reservado = CASE _res WHEN -1 THEN GREATEST(0, v.estoque_reservado - iv.qtd)
                                  WHEN  1 THEN v.estoque_reservado + iv.qtd
                                  ELSE v.estoque_reservado END
  FROM (SELECT variante_id, SUM(quantidade)::int AS qtd FROM pedido_itens
        WHERE pedido_id = NEW.id AND variante_id IS NOT NULL GROUP BY variante_id) iv
  WHERE v.id = iv.variante_id;

  -- Uma linha de log por produto, com os mesmos motivos de antes.
  _motivo := CASE WHEN _tot = -1 THEN 'Stock deducted - order completed ('
                  WHEN _tot =  1 THEN 'Stock restored - order un-completed ('
                  WHEN _res = -1 THEN 'Stock returned - order cancelled ('
                  ELSE 'Stock re-reserved - order reactivated (' END || NEW.id || ')';

  -- Concluir/desconcluir registra o total; cancelar/reativar registra o disponivel.
  INSERT INTO estoque_log (produto_id, quantidade_anterior, quantidade_nova, motivo)
  SELECT it.produto_id,
         CASE WHEN _tot <> 0 THEN p.estoque_total - _tot * it.qtd
              ELSE p.estoque_total - (p.estoque_reservado - _res * it.qtd) END,
         CASE WHEN _tot <> 0 THEN p.estoque_total
              ELSE p.estoque_total - p.estoque_reservado END,
         _motivo
  FROM (SELECT produto_id, SUM(quantidade)::int AS qtd FROM pedido_itens
        WHERE pedido_id = NEW.id GROUP BY produto_id) it
  JOIN produtos p ON p.id = it.produto_id;

  RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION public.fn_adjust_stock_on_order_status() FROM PUBLIC, anon, authenticated;

-- 2) Desfazer do checkout trava o pedido antes de conferir.
CREATE OR REPLACE FUNCTION public.pedido_rollback_checkout(_pedido_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_idade   interval;
  v_itens   integer;
BEGIN
  -- 1) Do proprio chamador, e ja travado: carimbo de cobranca, conclusao e item
  -- concorrentes esperam, e cada conferencia abaixo le o estado commitado.
  PERFORM 1
    FROM public.pedidos p
    JOIN public.clientes c ON c.id = p.cliente_id
   WHERE p.id = _pedido_id
     AND c.user_id = auth.uid()
     FOR UPDATE OF p;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ROLLBACK_DENIED';
  END IF;

  -- 2) So recem-criado, nao pago, sem cobranca em curso e ainda no estado inicial.
  -- 3) Vazio e apagado. 4) Com item vira cancelado, sem notificar.
  SELECT now() - created_at, (SELECT count(*) FROM public.pedido_itens i WHERE i.pedido_id = p.id)
    INTO v_idade, v_itens
  FROM public.pedidos p WHERE p.id = _pedido_id;

  IF v_idade > interval '30 minutes' THEN
    RAISE EXCEPTION 'ROLLBACK_TOO_OLD';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.pedidos
    WHERE id = _pedido_id
      AND (is_paid IS TRUE OR payment_intent_id IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'ROLLBACK_PAID';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.pedidos
    WHERE id = _pedido_id
      AND (status <> 'submitted'::public.pedido_status
           OR tracking_number IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'ROLLBACK_ADVANCED';
  END IF;
  IF v_itens = 0 THEN
    DELETE FROM public.pedidos WHERE id = _pedido_id;
    RETURN 'deleted';
  END IF;
  UPDATE public.pedidos
     SET status = 'cancelled'::public.pedido_status,
         notificavel = false
   WHERE id = _pedido_id;

  RETURN 'cancelled';
END $$;
REVOKE ALL ON FUNCTION public.pedido_rollback_checkout(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pedido_rollback_checkout(uuid) TO authenticated, service_role;

-- 3) Item novo em pedido concluido/cancelado e recusado tambem para a equipe.
CREATE OR REPLACE FUNCTION public.fn_item_so_em_pedido_aberto()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE _p record; _staff boolean;
BEGIN
  -- service_role e SQL editor (sem claim de role) ficam isentos.
  IF auth.role() = 'service_role' OR auth.role() IS NULL THEN
    RETURN NEW;
  END IF;
  _staff := public.has_role(auth.uid(), 'admin') OR public.has_role(auth.uid(), 'manager');

  -- Trava o pedido (tambem para a equipe): serializa com a troca de status, com o
  -- carimbo do pagamento e com o desfazer do checkout.
  SELECT status::text AS status, is_paid, payment_intent_id, b2bwave_order_id INTO _p
    FROM public.pedidos WHERE id = NEW.pedido_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN NEW; END IF;

  -- Pedido fechado nao recebe item da equipe nem do cliente: a reserva ficaria presa.
  IF (_staff AND _p.status IN ('cancelado','cancelled','concluido','complete'))
     OR (NOT _staff AND (_p.status <> 'submitted' OR _p.is_paid IS TRUE
                         OR _p.payment_intent_id IS NOT NULL OR _p.b2bwave_order_id IS NOT NULL)) THEN
    RAISE EXCEPTION USING ERRCODE = 'insufficient_privilege',
      MESSAGE = 'ORDER_LOCKED: this order no longer accepts new items';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.fn_item_so_em_pedido_aberto() FROM PUBLIC, anon, authenticated;

COMMIT;

-- ROLLBACK: rode de novo, so os CREATE OR REPLACE FUNCTION de:
--   fn_adjust_stock_on_order_status -> 20261202140000_estoque_status_sem_reserva_presa.sql
--   fn_item_so_em_pedido_aberto     -> 20261202120000_trava_item_pago_e_pedido_warehouse.sql
--   pedido_rollback_checkout        -> 20260825250000_rollback_checkout.sql, e depois
--     REVOKE EXECUTE ON FUNCTION public.pedido_rollback_checkout(uuid) FROM PUBLIC, anon;
-- Total ou variante que ja tenham ficado negativos continuam negativos.
