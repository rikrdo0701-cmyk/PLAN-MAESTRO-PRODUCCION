-- =============================================================================
-- AGREGA COLUMNAS work_schedule Y daily_breaks A app_state
--
-- MEDIDO 2026-12-28: workSchedule y dailyBreaks se modifican en la UI de
-- calendario y se guardan via saveAndRender/queueAppSheetSave/guardarPlan, pero
-- filaAppState() no las incluye porque las columnas no existen en app_state.
-- Sin esta migracion, los cambios de horario y pausas solo persisten en
-- localStorage y se pierden al recargar desde otro equipo.
--
-- Columnas jsonb con default {} para que las filas existentes (si las hay) no
-- queden en NULL. Se agregan con if not exists por si se aplica dos veces.
-- Ademas se agregan al UPDATE de plan_guardar (docs/schema-supabase-plan.sql).
-- =============================================================================

alter table public.app_state
  add column if not exists work_schedule jsonb not null default '{}'::jsonb;

alter table public.app_state
  add column if not exists daily_breaks jsonb not null default '{}'::jsonb;

comment on column public.app_state.work_schedule is
  'Horario laboral semanal (state.workSchedule). Lo escribe la pagina desde filaAppState().';

comment on column public.app_state.daily_breaks is
  'Pausas diarias (state.dailyBreaks). Lo escribe la pagina desde filaAppState().';