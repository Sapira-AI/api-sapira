-- Índice de public.contract_lifecycle_events que TypeORM no puede declarar con @Index
-- (expresión sobre metadata e índice parcial). Definición verbatim de prod.

CREATE INDEX IF NOT EXISTS idx_contract_lifecycle_events_origin_quote ON public.contract_lifecycle_events USING btree ((((metadata -> 'origin'::text) ->> 'quote_id'::text))) WHERE (((metadata -> 'origin'::text) ->> 'quote_id'::text) IS NOT NULL);
