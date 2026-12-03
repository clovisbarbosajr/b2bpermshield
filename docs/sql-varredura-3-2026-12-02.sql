-- Reserva atomica de envio (02/12/2026): cooldown de links de acesso e
-- confirmacao de pedido sem duplicata sob concorrencia. Idempotente. Nao altera
-- dados existentes e nao envia nada. A funcao `send-email` funciona sem este SQL
-- (como antes dele); com ele, a reserva passa a valer.

BEGIN;

CREATE TABLE IF NOT EXISTS public.envio_reserva (
  id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  chave     text NOT NULL,
  criado_em timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS envio_reserva_chave_idx ON public.envio_reserva (chave, criado_em);
ALTER TABLE public.envio_reserva ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.envio_reserva FROM PUBLIC, anon, authenticated;
GRANT SELECT, DELETE ON public.envio_reserva TO service_role;

-- Devolve o id da reserva, ou NULL se a chave ja usou `_max` na janela. O lock
-- por chave serializa chamadas concorrentes ate o commit.
CREATE OR REPLACE FUNCTION public.reservar_envio(_chave text, _max integer, _segundos integer)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE _id bigint;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(_chave, 0));
  IF (SELECT count(*) FROM public.envio_reserva
       WHERE chave = _chave AND criado_em > clock_timestamp() - make_interval(secs => _segundos)) >= _max THEN
    RETURN NULL;
  END IF;
  INSERT INTO public.envio_reserva (chave, criado_em) VALUES (_chave, clock_timestamp()) RETURNING id INTO _id;
  RETURN _id;
END $$;

REVOKE ALL ON FUNCTION public.reservar_envio(text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reservar_envio(text, integer, integer) TO service_role;

COMMIT;

-- ROLLBACK (volta ao comportamento anterior):
--   DROP FUNCTION public.reservar_envio(text, integer, integer);
--   DROP TABLE public.envio_reserva;
