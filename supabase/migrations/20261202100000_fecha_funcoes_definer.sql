-- Registro do SQL ja aplicado em producao em 02/12/2026 (achados 7, 8 e 9, em parte).
-- Somente permissoes. Idempotente. `pausar_envios` segue para `authenticated`
-- (o botao do admin usa e a funcao checa o papel); `anon` sai porque
-- auth.uid() nulo pula essa checagem.

BEGIN;
REVOKE EXECUTE ON FUNCTION public._vault_upsert_secret(text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.sync_upsert_precos(jsonb)              FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.bump_notify_counter(text)              FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.envio_permitido(text)                  FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.pausar_envios(boolean)                 FROM PUBLIC, anon;
COMMIT;

-- ROLLBACK (reabre a falha): GRANT EXECUTE ON FUNCTION <assinatura> TO anon, authenticated;
