-- Reserva de estoque presa ao apagar pedido/cliente, e cupom esgotado em
-- pedido reativado (varredura 02/12). Idempotente. NAO altera dados existentes e
-- nao envia nada.
-- Residual aceito: deadlock raro entre apagar item e excluir o cliente (o banco
-- desfaz uma das duas operacoes; basta repetir).

BEGIN;

DO $gate$
BEGIN
  IF to_regprocedure('public.fn_trava_produtos_no_delete_item()') IS NULL THEN
    RAISE EXCEPTION 'Rode antes o segundo bloco (estoque por status).';
  END IF;
  IF to_regprocedure('public.fn_cupom_devolve_status()') IS NULL THEN
    RAISE EXCEPTION 'Rode antes 20260825380000_cupom_consumo_no_servidor.sql.';
  END IF;
END $gate$;

-- 1) Apagar pedido ABERTO e nao importado devolve a reserva. Na cascata os itens
-- somem sem pai e `fn_release_stock_on_item_delete` nao devolve nada. A tela
-- apaga os itens antes: ai nao sobra item aqui e nada e devolvido duas vezes.
CREATE OR REPLACE FUNCTION public.fn_libera_reserva_no_delete_pedido()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF OLD.b2bwave_order_id IS NOT NULL
     OR OLD.status::text IN ('cancelado','cancelled','concluido','complete') THEN
    RETURN OLD;
  END IF;
  PERFORM 1 FROM produtos WHERE id IN (SELECT produto_id FROM pedido_itens WHERE pedido_id = OLD.id)
  ORDER BY id FOR NO KEY UPDATE;
  INSERT INTO estoque_log (produto_id, quantidade_anterior, quantidade_nova, motivo)
  SELECT p.id, p.estoque_total - p.estoque_reservado,
         p.estoque_total - GREATEST(0, p.estoque_reservado - it.qtd),
         'Stock returned - order deleted (' || OLD.id || ')'
  FROM (SELECT produto_id, SUM(quantidade)::int AS qtd FROM pedido_itens
        WHERE pedido_id = OLD.id GROUP BY produto_id) it
  JOIN produtos p ON p.id = it.produto_id;
  UPDATE produtos p SET estoque_reservado = GREATEST(0, p.estoque_reservado - it.qtd)
  FROM (SELECT produto_id, SUM(quantidade)::int AS qtd FROM pedido_itens
        WHERE pedido_id = OLD.id GROUP BY produto_id) it
  WHERE p.id = it.produto_id;
  UPDATE produto_variantes v SET estoque_reservado = GREATEST(0, v.estoque_reservado - iv.qtd)
  FROM (SELECT variante_id, SUM(quantidade)::int AS qtd FROM pedido_itens
        WHERE pedido_id = OLD.id AND variante_id IS NOT NULL GROUP BY variante_id) iv
  WHERE v.id = iv.variante_id;
  RETURN OLD;
END $$;
REVOKE ALL ON FUNCTION public.fn_libera_reserva_no_delete_pedido() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS a_trg_libera_reserva_no_delete_pedido ON public.pedidos;
CREATE TRIGGER a_trg_libera_reserva_no_delete_pedido BEFORE DELETE ON public.pedidos
  FOR EACH ROW EXECUTE FUNCTION public.fn_libera_reserva_no_delete_pedido();

-- 2) Apagar cliente: trava os pedidos e depois os produtos de TODOS eles em ordem
-- de id, antes da cascata (evita deadlock com o checkout).
CREATE OR REPLACE FUNCTION public.fn_trava_pedidos_no_delete_cliente()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM 1 FROM pedidos WHERE cliente_id = OLD.id ORDER BY id FOR UPDATE;
  PERFORM 1 FROM produtos WHERE id IN (
    SELECT i.produto_id FROM pedido_itens i JOIN pedidos p ON p.id = i.pedido_id WHERE p.cliente_id = OLD.id)
  ORDER BY id FOR NO KEY UPDATE;
  RETURN OLD;
END $$;
REVOKE ALL ON FUNCTION public.fn_trava_pedidos_no_delete_cliente() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS a_trg_trava_pedidos_no_delete_cliente ON public.clientes;
CREATE TRIGGER a_trg_trava_pedidos_no_delete_cliente BEFORE DELETE ON public.clientes
  FOR EACH ROW EXECUTE FUNCTION public.fn_trava_pedidos_no_delete_cliente();

-- 3) Reativar pedido com desconto de cupom sem uso livre e recusado.
CREATE OR REPLACE FUNCTION public.fn_cupom_devolve_status()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _new_cancel boolean := NEW.status::text IN ('cancelado','cancelled');
  _old_cancel boolean := OLD.status::text IN ('cancelado','cancelled');
BEGIN
  IF NEW.coupon_id IS NULL OR OLD.status = NEW.status THEN RETURN NULL; END IF;
  IF _new_cancel AND NOT _old_cancel AND NEW.cupom_consumido THEN
    UPDATE public.coupons SET uso_atual = GREATEST(0, COALESCE(uso_atual, 0) - 1) WHERE id = NEW.coupon_id;
    UPDATE public.pedidos SET cupom_consumido = false WHERE id = NEW.id;
  END IF;
  IF _old_cancel AND NOT _new_cancel AND NOT NEW.cupom_consumido THEN
    UPDATE public.coupons SET uso_atual = COALESCE(uso_atual, 0) + 1
     WHERE id = NEW.coupon_id AND (uso_maximo IS NULL OR COALESCE(uso_atual, 0) < uso_maximo);
    IF FOUND THEN
      UPDATE public.pedidos SET cupom_consumido = true WHERE id = NEW.id;
    ELSIF COALESCE(NEW.desconto, 0) > 0 AND NEW.b2bwave_order_id IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = 'COUPON_EXHAUSTED: this order has a coupon discount and the coupon has no uses left. Raise the coupon limit before reactivating.';
    END IF;
  END IF;
  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION public.fn_cupom_devolve_status() FROM PUBLIC, anon, authenticated;

COMMIT;

-- ROLLBACK:
--   DROP TRIGGER IF EXISTS a_trg_libera_reserva_no_delete_pedido ON public.pedidos;
--   DROP FUNCTION IF EXISTS public.fn_libera_reserva_no_delete_pedido();
--   DROP TRIGGER IF EXISTS a_trg_trava_pedidos_no_delete_cliente ON public.clientes;
--   DROP FUNCTION IF EXISTS public.fn_trava_pedidos_no_delete_cliente();
--   e recrie so `fn_cupom_devolve_status` com o corpo de
--   20260825380000_cupom_consumo_no_servidor.sql (nao rode o arquivo inteiro).
