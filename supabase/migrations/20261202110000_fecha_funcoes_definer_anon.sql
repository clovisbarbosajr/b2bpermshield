-- Mesma classe dos achados 7-9: SECURITY DEFINER que `anon` executava.
-- Os default privileges do Supabase dao EXECUTE explicito a anon/authenticated,
-- e `REVOKE ... FROM PUBLIC` nao o retira. Somente permissoes; idempotente.

BEGIN;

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

COMMIT;

-- DE PROPOSITO continuam como estao: registration_is_open (tela de cadastro,
-- anonima), get_public_config (so chave publicavel do Stripe e link do catalogo),
-- conta_liberada_de e os helpers de papel/visibilidade usados em RLS.
--
-- ROLLBACK:
--   GRANT EXECUTE ON FUNCTION public.set_suppress_order_notify(boolean, integer) TO anon;
--   GRANT EXECUTE ON FUNCTION public.set_suppress_stock_notify(boolean, integer) TO anon;
--   GRANT EXECUTE ON FUNCTION public.increment_coupon_usage(uuid) TO anon, authenticated;
--   GRANT EXECUTE ON FUNCTION public._vault_secret_exists(text) TO anon, authenticated;
--   GRANT EXECUTE ON FUNCTION public.ensure_my_cliente_record(text, text) TO anon;
--   GRANT EXECUTE ON FUNCTION public.pedido_rollback_checkout(uuid) TO anon;
--   GRANT EXECUTE ON FUNCTION public.set_user_locations(uuid, uuid[]) TO anon;
--   GRANT EXECUTE ON FUNCTION public.cupom_por_codigo(text) TO anon;
