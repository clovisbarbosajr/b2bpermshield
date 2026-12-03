-- Pedido de cancelado direto para concluido ficava com a reserva presa: o ramo
-- "concluido" baixava uma reserva que nao existia (piso 0) e o ramo "reativado"
-- reservava de novo. Os quatro ramos viram uma conta so, por ESTADO:
--   aberto = reserva presa; concluido = total baixado; cancelado = nada.
-- Parte da versao vigente (20260825320000). Nao altera dados existentes.
-- Tambem faz status e exclusao de item travarem produtos em ordem de id.

BEGIN;

DO $gate$
BEGIN
  IF position('produto_variantes' IN
              pg_get_functiondef('public.fn_adjust_stock_on_order_status()'::regprocedure)) = 0 THEN
    RAISE EXCEPTION 'Rode 20260825320000_estoque_por_variante.sql antes desta.';
  END IF;
END $gate$;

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
    estoque_total = CASE _tot WHEN -1 THEN GREATEST(0, p.estoque_total - it.qtd)
                              WHEN  1 THEN p.estoque_total + it.qtd
                              ELSE p.estoque_total END,
    estoque_reservado = CASE _res WHEN -1 THEN GREATEST(0, p.estoque_reservado - it.qtd)
                                  WHEN  1 THEN p.estoque_reservado + it.qtd
                                  ELSE p.estoque_reservado END
  FROM (SELECT produto_id, SUM(quantidade)::int AS qtd FROM pedido_itens
        WHERE pedido_id = NEW.id GROUP BY produto_id) it
  WHERE p.id = it.produto_id;

  UPDATE produto_variantes v SET
    quantidade = CASE _tot WHEN -1 THEN GREATEST(0, COALESCE(v.quantidade, 0) - iv.qtd)
                           WHEN  1 THEN COALESCE(v.quantidade, 0) + iv.qtd
                           ELSE v.quantidade END,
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

-- Apagar itens devolve a reserva linha a linha, na ordem fisica: trava antes
-- todos os produtos do pedido em ordem de id. DEFINER: a trava nao pode depender
-- do RLS de produtos.
CREATE OR REPLACE FUNCTION public.fn_trava_produtos_no_delete_item()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  -- Mesma ordem da troca de status: primeiro o pedido, depois os produtos.
  PERFORM 1 FROM pedidos WHERE id = OLD.pedido_id FOR NO KEY UPDATE;
  PERFORM 1 FROM produtos WHERE id IN (SELECT produto_id FROM pedido_itens WHERE pedido_id = OLD.pedido_id)
  ORDER BY id FOR NO KEY UPDATE;
  RETURN OLD;
END; $$;
REVOKE ALL ON FUNCTION public.fn_trava_produtos_no_delete_item() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS a_trg_trava_produtos_no_delete_item ON public.pedido_itens;
CREATE TRIGGER a_trg_trava_produtos_no_delete_item
  BEFORE DELETE ON public.pedido_itens
  FOR EACH ROW EXECUTE FUNCTION public.fn_trava_produtos_no_delete_item();

COMMIT;

-- ROLLBACK: recrie `fn_adjust_stock_on_order_status` com o corpo de
-- 20260825320000_estoque_por_variante.sql (so essa funcao; nao rode o arquivo), e:
--   DROP TRIGGER IF EXISTS a_trg_trava_produtos_no_delete_item ON public.pedido_itens;
--   DROP FUNCTION IF EXISTS public.fn_trava_produtos_no_delete_item();
