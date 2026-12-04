-- Apagar item enquanto o pedido era concluido perdia estoque: a tela conferia o
-- status antes, o gatilho so travava. Agora o gatilho confere sob a trava.
-- Idempotente. Nao altera dados existentes e nao envia nada.
-- ORDEM: publicar o site ANTES (a tela antiga apaga os itens antes do pedido e
-- passaria a nao conseguir excluir pedido concluido ou cancelado).

BEGIN;

DO $gate$
BEGIN
  IF to_regprocedure('public.fn_libera_reserva_no_delete_pedido()') IS NULL THEN
    RAISE EXCEPTION 'Rode antes o quarto bloco (reserva ao apagar pedido).';
  END IF;
END $gate$;

CREATE OR REPLACE FUNCTION public.fn_trava_produtos_no_delete_item()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE _p record;
BEGIN
  -- Mesma ordem da troca de status: primeiro o pedido, depois os produtos.
  SELECT status::text AS status, b2bwave_order_id INTO _p
    FROM pedidos WHERE id = OLD.pedido_id FOR NO KEY UPDATE;
  -- Sem pai = cascata ao apagar pedido ou cliente. service_role e SQL editor isentos.
  IF FOUND AND _p.b2bwave_order_id IS NULL
     AND _p.status IN ('cancelado','cancelled','concluido','complete')
     AND auth.role() IS NOT NULL AND auth.role() <> 'service_role' THEN
    RAISE EXCEPTION USING ERRCODE = 'insufficient_privilege',
      MESSAGE = 'ORDER_LOCKED: items of a completed or cancelled order cannot be removed';
  END IF;
  PERFORM 1 FROM produtos WHERE id IN (SELECT produto_id FROM pedido_itens WHERE pedido_id = OLD.pedido_id)
  ORDER BY id FOR NO KEY UPDATE;
  RETURN OLD;
END; $$;
REVOKE ALL ON FUNCTION public.fn_trava_produtos_no_delete_item() FROM PUBLIC, anon, authenticated;

COMMIT;

-- ROLLBACK: rode de novo o CREATE OR REPLACE FUNCTION de
-- fn_trava_produtos_no_delete_item em 20261202140000_estoque_status_sem_reserva_presa.sql.

-- CONFERIR (so leitura): linhas de producao presas pela falha de tela velha. Se voltar
-- alguma, nao sai mais pela tela; corrigir so com autorizacao do dono.
--   SELECT id, status FROM public.producao_pedidos WHERE recebido_em IS NOT NULL AND status <> 'delivered';
