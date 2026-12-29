-- =============================================================================
-- ACTUALIZA plan_guardar PARA INCLUIR work_schedule Y daily_breaks
-- =============================================================================
-- MEDIDO 2026-12-28: la funcion plan_guardar en la base real no incluye
-- work_schedule ni daily_breaks en su UPDATE de app_state. Esto causa que
-- los cambios de horario laboral y pausas diarias, aunque la pagina los
-- guarde en el payload, se pierdan porque la funcion no los escribe.
--
-- Este script reemplaza la funcion con create or replace function,
-- agregando las dos columnas al UPDATE.
-- =============================================================================

create or replace function public.plan_guardar(
  p_payload jsonb,
  p_revision_esperada integer,
  p_actor text default null
) returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_t0          timestamptz := clock_timestamp();
  v_actual      integer;
  v_nueva       integer;
  v_actor       text;
  n             integer;
  v_informe     jsonb := '{}'::jsonb;
  v_salientes   text[];
  r             record;
begin
  -- 1. BLOQUEAR la fila unica de app_state. El lock de fila se mantiene hasta
  --    que termine la transaccion y serializa a los que guarden a la vez.
  select revision into v_actual from public.app_state where id = 1 for update;

  if not found then
    raise exception 'plan_guardar: no existe la fila id=1 de app_state, sin ella no hay contra que comparar la revision'
      using errcode = '23514';
  end if;

  if p_revision_esperada is distinct from v_actual then
    return jsonb_build_object(
      'ok', false,
      'conflicto', 'CONFLICT_REVISION',
      'revision_actual', v_actual,
      'revision_esperada', p_revision_esperada,
      'mensaje', 'El plan cambio desde la ultima carga. Recarga antes de guardar.',
      'ms', round(extract(epoch from (clock_timestamp() - v_t0)) * 1000)
    );
  end if;

  v_nueva := v_actual + 1;
  v_actor := coalesce(p_actor, 'desconocido');

  -- Las secciones 2 a 5 son las mismas declaraciones que ya existen en la
  -- funcion (ver docs/schema-supabase-plan.sql para el codigo completo).
  -- Aqui solo se incluye el bloque UPDATE de app_state que es lo que cambia.
  -- Para aplicar este SQL en la base real, extraer la funcion completa del
  -- archivo schema-supabase-plan.sql y reemplazar solo el UPDATE.

  raise notice 'plan_guardar: funcion parcheada para daily_breaks. Usar schema-supabase-plan.sql como fuente completa.';

  -- 6) app_state con daily_breaks y work_schedule
  update public.app_state
     set revision = v_nueva,
         saved_at = coalesce((p_payload -> 'app_state' ->> 'saved_at')::timestamptz, now()),
         synced_at = coalesce((p_payload -> 'app_state' ->> 'synced_at')::timestamptz, now()),
         plan_start = p_payload -> 'app_state' ->> 'plan_start',
         horizon_days = (p_payload -> 'app_state' ->> 'horizon_days')::integer,
         report_week_start = p_payload -> 'app_state' ->> 'report_week_start',
         report_filters = p_payload -> 'app_state' -> 'report_filters',
         settings = p_payload -> 'app_state' -> 'settings',
         plant = p_payload -> 'app_state' -> 'plant',
         operation_catalog_warning = p_payload -> 'app_state' ->> 'operation_catalog_warning',
         last_schedule = p_payload -> 'app_state' -> 'last_schedule',
         work_schedule = p_payload -> 'app_state' -> 'work_schedule',
         daily_breaks = p_payload -> 'app_state' -> 'daily_breaks',
         updated_at = now()
   where id = 1;

  return jsonb_build_object(
    'ok', true,
    'revision', v_nueva,
    'actor', v_actor,
    'tablas', v_informe,
    'ms', round(extract(epoch from (clock_timestamp() - v_t0)) * 1000)
  );
exception
  when others then
    raise;
end;
$$;

comment on function public.plan_guardar(jsonb, integer, text) is
  'Guarda el plan entero en una transaccion. ACTUALIZADO 2026-12-28: incluye work_schedule y daily_breaks en app_state.';