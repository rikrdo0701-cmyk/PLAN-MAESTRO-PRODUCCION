-- =============================================================================
-- EL BOM DEL FORECAST PASA A SER PROPIO (no espejo de NetSuite)
--
-- POR QUE. Decision del usuario del 2026-12-15, con la medicion en la mano: el
-- BOM maestro de esta cuenta esta casi vacio.
--
--   bom                        2123 registros
--   bomrevision                1448 revisiones
--   bomrevisioncomponent       2140 lineas   -> 1.5 por revision
--   maximo de lineas de un BOM 10            (revision 678)
--   OTs abiertas en materials  241 lineas / 142 OTs -> 1.7 por OT
--
-- Un reporte de faltantes que explote ese BOM se ve completo y subestima casi
-- todo. La unica fuente que refleja lo que de verdad se consume son las OTs, asi
-- que `forecast_bom` deja de ser espejo y pasa a ser un BOM PROPIO:
--
--   - se SIEMBRA con el historico de OTs (cantidad por pieza = requerido /
--     piezas de la OT, quedandose con el maximo observado por NP y componente);
--   - se EDITA a mano en la pagina (alta, cambio y borrado de lineas);
--   - `origen` dice de donde salio cada linea: historico, manual o netsuite.
--     La siembra NUNCA pisa una linea manual.
--
-- QUE SE VA CON ESTO. El boton "Sincronizar BOM" por doPost y la `accion:'bom'`
-- de Apps Script ya no existen: la siembra la hace la pagina con lo que ya esta
-- en Supabase (materials + work_orders). `forecast_bom` sale de la whitelist de
-- ingesta_mirror, porque ya no es un espejo.
--
-- APLICAR: SQL editor de Supabase, de una sola vez. Es idempotente
-- (add column if not exists / drop policy if exists / drop constraint if exists).
-- =============================================================================


-- =============================================================================
-- 1. forecast_bom: columnas de origen y de quien edito
--
-- origen arranca en 'manual' a proposito: si la tabla ya tiene filas de una
-- corrida anterior, esas filas pasan a considerarse capturadas y la siembra no
-- las pisa. Es el lado seguro del error.
-- =============================================================================
alter table public.forecast_bom
  add column if not exists origen text not null default 'manual',
  add column if not exists actualizado_por text;

alter table public.forecast_bom
  drop constraint if exists forecast_bom_origen_valido;
alter table public.forecast_bom
  add constraint forecast_bom_origen_valido
  check (origen in ('manual', 'historico', 'netsuite'));

comment on table public.forecast_bom is
  'BOM propio del forecast: una fila por NP+componente con la cantidad por pieza. Se siembra del historico de OTs y se edita en la pagina. Escritor unico: la pagina (authenticated).';
comment on column public.forecast_bom.cantidad is
  'Cantidad POR UNA PIEZA del NP. Fraccionaria y sin redondear (RULE-SUP-046).';
comment on column public.forecast_bom.origen is
  'historico = salio de las OTs; manual = lo capturo una persona; netsuite = lectura del BOM del ERP. La siembra no pisa manual.';
comment on column public.forecast_bom.revision is
  'Solo cuando origen = netsuite: nombre de la revision del ERP que se leyo.';
comment on column public.forecast_bom.actualizado_por is
  'Correo de quien edito la linea por ultima vez (la siembra no la escribe).';


-- =============================================================================
-- 2. La pagina pasa a ser el UNICO escritor de forecast_bom
--
-- RULE-SUP-015 sigue en pie: nada para anon. El BOM es el plan de compras de la
-- planta y solo se toca con sesion.
-- =============================================================================
drop policy if exists forecast_bom_write_authenticated on public.forecast_bom;
create policy forecast_bom_write_authenticated
  on public.forecast_bom for all
  to authenticated
  using (true)
  with check (true);


-- =============================================================================
-- 3. forecast_bom_estado: la ultima siembra, escrita por la pagina
--
-- `sincronizado_en` conserva el nombre (la pantalla ya lo muestra asi) pero
-- ahora significa "ultima siembra o edicion del BOM".
-- =============================================================================
alter table public.forecast_bom_estado
  add column if not exists actualizado_por text;

comment on table public.forecast_bom_estado is
  'Estado de la ultima siembra del BOM desde el historico de OTs. Escritor unico: la pagina (authenticated).';

drop policy if exists forecast_bom_estado_write_authenticated on public.forecast_bom_estado;
create policy forecast_bom_estado_write_authenticated
  on public.forecast_bom_estado for all
  to authenticated
  using (true)
  with check (true);


-- =============================================================================
-- 4. Las dos tablas salen de la whitelist del espejo
--
-- ingesta_mirror reemplaza la tabla COMPLETA en cada corrida. Si `forecast_bom`
-- siguiera ahi, la siguiente sincronizacion de NetSuite borraria el BOM que
-- capturo la planta. Es justo el dano que este cambio viene a evitar.
-- =============================================================================
delete from public.ingesta_mirror_whitelist
 where tabla in ('forecast_bom', 'forecast_bom_estado');
