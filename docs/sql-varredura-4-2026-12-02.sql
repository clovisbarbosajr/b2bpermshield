-- VARREDURA 02/12/2026 - QUARTO bloco: aplicar DEPOIS dos blocos 1, 2 e 3.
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

-- CONFERENCIA 1 (so leitura): as tres primeiras true, as duas ultimas false.
select exists (select 1 from pg_trigger where tgname = 'a_trg_libera_reserva_no_delete_pedido'
               and tgrelid = 'public.pedidos'::regclass and tgenabled <> 'D') as gatilho_pedido_ativo,
       exists (select 1 from pg_trigger where tgname = 'a_trg_trava_pedidos_no_delete_cliente'
               and tgrelid = 'public.clientes'::regclass and tgenabled <> 'D') as gatilho_cliente_ativo,
       position('COUPON_EXHAUSTED' in pg_get_functiondef('public.fn_cupom_devolve_status()'::regprocedure)) > 0 as cupom_recusa,
       has_function_privilege('anon', 'public.fn_libera_reserva_no_delete_pedido()', 'execute')
         or has_function_privilege('anon', 'public.fn_trava_pedidos_no_delete_cliente()', 'execute')
         or has_function_privilege('anon', 'public.fn_cupom_devolve_status()', 'execute') as anon_executa,
       has_function_privilege('authenticated', 'public.fn_libera_reserva_no_delete_pedido()', 'execute')
         or has_function_privilege('authenticated', 'public.fn_trava_pedidos_no_delete_cliente()', 'execute')
         or has_function_privilege('authenticated', 'public.fn_cupom_devolve_status()', 'execute') as logado_executa;

-- DANO EXISTENTE A (so leitura): produtos com reserva ACIMA dos pedidos abertos do app.
-- `linhas_de_pedido_apagado` e so INDICIO: conta tambem pedidos apagados corretamente
-- (a devolucao nao grava log). Nao corrija estoque so por ela; sobra pode vir do B2BWave.
with abertos as (
  select pi.produto_id, sum(pi.quantidade) qtd from public.pedido_itens pi join public.pedidos p on p.id = pi.pedido_id
  where p.b2bwave_order_id is null and p.status::text not in ('cancelado','cancelled','concluido','complete')
  group by pi.produto_id
), apagados as (
  select l.produto_id, count(*) linhas, sum(l.quantidade_anterior - l.quantidade_nova) qtd_reservada, max(l.created_at) ultima
  from public.estoque_log l
  where l.motivo like 'Order item reserved (order %'
    and not exists (select 1 from public.pedidos p where l.motivo = 'Order item reserved (order ' || p.id || ')')
  group by l.produto_id
)
select pr.id, pr.nome, pr.estoque_total, pr.estoque_reservado, coalesce(a.qtd,0) as esperado,
       pr.estoque_reservado - coalesce(a.qtd,0) as sobra,
       d.linhas as linhas_de_pedido_apagado, d.qtd_reservada as reservada_por_pedido_apagado, d.ultima
from public.produtos pr
left join abertos a on a.produto_id = pr.id
left join apagados d on d.produto_id = pr.id
where pr.estoque_reservado > coalesce(a.qtd,0)
order by (d.linhas is null), sobra desc;

-- DANO EXISTENTE B (so leitura): o mesmo, por variante.
select v.id, pr.nome, v.codigo, v.estoque_reservado,
       coalesce(sum(pi.quantidade) filter (where p.id is not null),0) as esperado
from public.produto_variantes v join public.produtos pr on pr.id = v.produto_id
left join public.pedido_itens pi on pi.variante_id = v.id
left join public.pedidos p on p.id = pi.pedido_id and p.b2bwave_order_id is null
     and p.status::text not in ('cancelado','cancelled','concluido','complete')
group by v.id, pr.nome
having v.estoque_reservado > coalesce(sum(pi.quantidade) filter (where p.id is not null),0);

-- DANO EXISTENTE C (so leitura): pedidos vivos com desconto de cupom sem uso contabilizado.
select p.numero, p.id, p.status, p.desconto, p.total, p.is_paid, c.codigo, c.uso_atual, c.uso_maximo
from public.pedidos p join public.coupons c on c.id = p.coupon_id
where p.b2bwave_order_id is null and p.status::text not in ('cancelado','cancelled')
  and p.desconto > 0 and not p.cupom_consumido
order by p.created_at desc;

-- DANO EXISTENTE D (so leitura): cupons com mais pedidos com desconto (ou usos) que o limite.
select c.codigo, c.uso_maximo, c.uso_atual,
       count(p.id) filter (where p.desconto > 0) as pedidos_vivos_com_desconto
from public.coupons c join public.pedidos p on p.coupon_id = c.id
 and p.b2bwave_order_id is null and p.status::text not in ('cancelado','cancelled')
where c.uso_maximo is not null
group by c.id
having count(p.id) filter (where p.desconto > 0) > c.uso_maximo or c.uso_atual > c.uso_maximo;
