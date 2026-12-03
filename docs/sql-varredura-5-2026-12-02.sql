-- VARREDURA 02/12/2026 - QUINTO bloco: aplicar DEPOIS dos blocos 1 a 4 (vale tambem
-- se eles ja foram rodados). Estoque reversivel ao concluir sem saldo (o total pode
-- ficar negativo), desfazer do checkout com trava, e item recusado em pedido fechado
-- tambem para a equipe. Idempotente. NAO altera dados existentes e nao envia nada.
-- Publique junto o front: a ficha do produto passa a aceitar variante ja negativa.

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

-- CONFERENCIA 1 (so leitura): as seis primeiras true, as duas ultimas false.
-- Se o bloco 1 ou 2 for rodado de novo, rode este outra vez (eles repoem o antigo).
with f as (
  select p.proname, regexp_replace(p.prosrc, '--[^\n]*', '', 'g') as src
  from pg_proc p where p.pronamespace = 'public'::regnamespace
    and p.proname in ('fn_adjust_stock_on_order_status','pedido_rollback_checkout','fn_item_so_em_pedido_aberto')
)
select (select position('estoque_total = p.estoque_total + _tot * it.qtd' in src) > 0 from f where proname = 'fn_adjust_stock_on_order_status') as estoque_sem_piso,
       (select position('COALESCE(v.quantidade, 0) + _tot * iv.qtd' in src) > 0 from f where proname = 'fn_adjust_stock_on_order_status') as variante_sem_piso,
       (select position('FOR UPDATE OF p' in src) > 0 from f where proname = 'pedido_rollback_checkout') as desfazer_trava_pedido,
       (select position('_staff AND _p.status IN' in src) > 0 from f where proname = 'fn_item_so_em_pedido_aberto') as equipe_recusada_em_fechado,
       exists (select 1 from pg_trigger where tgname = 'a_trg_item_so_em_pedido_aberto'
               and tgrelid = 'public.pedido_itens'::regclass and tgenabled <> 'D') as gatilho_item_ativo,
       has_function_privilege('authenticated', 'public.pedido_rollback_checkout(uuid)', 'execute') as logado_desfaz,
       has_function_privilege('anon', 'public.pedido_rollback_checkout(uuid)', 'execute')
         or has_function_privilege('anon', 'public.fn_adjust_stock_on_order_status()', 'execute')
         or has_function_privilege('anon', 'public.fn_item_so_em_pedido_aberto()', 'execute') as anon_executa,
       has_function_privilege('authenticated', 'public.fn_adjust_stock_on_order_status()', 'execute')
         or has_function_privilege('authenticated', 'public.fn_item_so_em_pedido_aberto()', 'execute') as logado_executa_gatilho;

-- DANO EXISTENTE A (so leitura): conclusoes que deixaram o total em ZERO.
-- RESSALVA: sao so CANDIDATOS. O historico calcula o "anterior" a partir do resultado,
-- entao zerar exatamente e ter cortado no zero aparecem iguais. Com `revertido_em`
-- preenchido e corte, o total ficou inflado. Vazio e com corte, reverter esse pedido
-- DEPOIS deste bloco ainda infla. So contagem fisica decide.
select p.numero, p.status, pr.sku, pr.nome, d.created_at as concluido_em,
       d.quantidade_anterior - d.quantidade_nova as qtd_pedido,
       r.created_at as revertido_em, r.quantidade_nova as total_apos_reverter,
       pr.estoque_total as total_hoje, pr.estoque_reservado as reservado_hoje,
       pr.permitir_backorder, pr.status_produto
from public.estoque_log d
join public.produtos pr on pr.id = d.produto_id
left join public.pedidos p on d.motivo = 'Stock deducted - order completed (' || p.id || ')'
left join lateral (
  select x.created_at, x.quantidade_nova from public.estoque_log x
  where x.produto_id = d.produto_id and x.created_at > d.created_at
    and x.motivo = replace(d.motivo, 'Stock deducted - order completed', 'Stock restored - order un-completed')
  order by x.created_at limit 1) r on true
where d.motivo like 'Stock deducted - order completed (%' and d.quantidade_nova = 0
order by (r.created_at is not null) desc, d.created_at desc;

-- DANO EXISTENTE B (so leitura): variantes zeradas (ou vazias) com pedido concluido.
-- RESSALVA: nao ha historico por variante; zero pode ser o saldo correto.
select pr.sku, pr.nome, v.codigo, v.quantidade, v.estoque_reservado,
       count(*) as linhas_concluidas, sum(i.quantidade) as unidades
from public.produto_variantes v
join public.produtos pr on pr.id = v.produto_id
join public.pedido_itens i on i.variante_id = v.id
join public.pedidos p on p.id = i.pedido_id and p.b2bwave_order_id is null
     and p.status::text in ('concluido','complete')
where coalesce(v.quantidade, 0) = 0
group by pr.sku, pr.nome, v.codigo, v.quantidade, v.estoque_reservado;

-- DANO EXISTENTE C (so leitura): cancelados com cobranca, pagamento ou rastreio.
-- RESSALVA: a equipe pode ter cancelado de proposito. `sem_notificacao` e so indicio
-- do desfazer automatico: outras operacoes tambem usam essa marca.
select p.numero, p.status, p.is_paid, p.payment_intent_id, p.tracking_number,
       p.notificavel is false as sem_notificacao, p.created_at, p.updated_at, p.admin_notes
from public.pedidos p
where p.status::text in ('cancelado','cancelled')
  and (p.payment_intent_id is not null or p.is_paid is true or p.tracking_number is not null)
order by (p.notificavel is false) desc, p.updated_at desc;

-- DANO EXISTENTE D (so leitura): conclusao desfeita nos primeiros 30 min, hoje
-- cancelado sem notificacao. RESSALVA: indicio; a equipe pode ter feito o mesmo a mao.
select distinct p.numero, p.status, p.created_at, d.created_at as concluido_em, r.created_at as revertido_em
from public.pedidos p
join public.estoque_log d on d.motivo = 'Stock deducted - order completed (' || p.id || ')'
join public.estoque_log r on r.motivo = 'Stock restored - order un-completed (' || p.id || ')'
     and r.produto_id = d.produto_id and r.created_at > d.created_at
where p.status::text in ('cancelado','cancelled') and p.notificavel is false
  and r.created_at < p.created_at + interval '30 minutes';

-- DANO EXISTENTE E (so leitura): item reservado DEPOIS da ultima troca de status de um
-- pedido hoje fechado. RESSALVA: item ja apagado tambem aparece (`itens_hoje` ajuda);
-- troca de status sem historico fica de fora. Confira a reserva com o DANO A do bloco 4.
select p.numero, p.status, pr.sku, pr.nome, i.created_at as reservado_em, s.ultima_troca,
       (select count(*) from public.pedido_itens x where x.pedido_id = p.id and x.produto_id = pr.id) as itens_hoje,
       pr.estoque_reservado as reservado_hoje
from public.pedidos p
join lateral (
  select max(l.created_at) as ultima_troca from public.estoque_log l
  where l.motivo in ('Stock deducted - order completed (' || p.id || ')',
                     'Stock restored - order un-completed (' || p.id || ')',
                     'Stock returned - order cancelled (' || p.id || ')',
                     'Stock re-reserved - order reactivated (' || p.id || ')')) s on s.ultima_troca is not null
join public.estoque_log i on i.motivo = 'Order item reserved (order ' || p.id || ')' and i.created_at > s.ultima_troca
join public.produtos pr on pr.id = i.produto_id
where p.b2bwave_order_id is null and p.status::text in ('cancelado','cancelled','concluido','complete')
order by i.created_at desc;
