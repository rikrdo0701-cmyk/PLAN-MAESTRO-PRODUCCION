-- =============================================================================
-- FORECAST DE MATERIALES
--
-- QUE ES. Un forecast es una proyeccion mensual de piezas por articulo (NP).
-- El reporte explota el BOM maestro de NetSuite multinivel, resta el inventario
-- libre y lo que ya van a producir las OTs abiertas, y dice que material falta
-- mes a mes. Decisiones del usuario del 2026-12-14; el plan completo esta en
-- Project knowledge ("Forecast de materiales: captura NP x mes y reporte de
-- faltantes").
--
-- CUATRO TABLAS Y DOS ESCRITORES, NUNCA CRUZADOS:
--
--   forecast_bom         espejo del BOM maestro. Escribe SOLO Apps Script
--   forecast_bom_estado  estado de la ultima sincronizacion. Escribe SOLO Apps Script
--   forecasts            cabecera del forecast. Escribe SOLO la pagina (authenticated)
--   forecast_lineas      cantidades NP x mes. Escribe SOLO la pagina (authenticated)
--
-- El boton "Sincronizar BOM" de la pagina NO escribe: ordena la corrida por
-- doPost y despues lee el resultado de Supabase (RULE-SUP-030). Por eso
-- forecast_bom y forecast_bom_estado no llevan policy de escritura: aunque haya
-- sesion, la pagina no puede tocarlas. Apps Script escribe con la llave de
-- servicio por el RPC public.ingesta_mirror (security invoker), que reemplaza la
-- tabla completa dentro de una transaccion.
--
-- POR QUE NO HAY FOREIGN KEYS A items. `items` es un espejo que la ingesta
-- VACIA y reinserta cada corrida (RULE-SUP-048). Una FK desde forecast_bom.np o
-- forecast_lineas.np a items.code impediria el borrado del espejo o arrastraria
-- filas con `on delete cascade`: se perdieron los forecasts en cada ingesta. Se
-- guarda el CODIGO del articulo (items.code), que es la llave que usan tambien
-- materials, inventory, work_orders y sales_orders (todo el sistema cuadra por
-- codigo, no por id interno de NetSuite).
--
-- APLICAR: SQL editor de Supabase, de una sola vez. Es idempotente
-- (if not exists / drop policy if exists / on conflict do nothing).
-- =============================================================================


-- =============================================================================
-- 1. forecast_bom -- EL BOM MAESTRO, UNA FILA POR (NP, COMPONENTE)
--
-- cantidad es POR UNA PIEZA del NP. Medido en el BOM real de esta cuenta: hay
-- componentes fraccionarios (0.127, 0.49742, 3.8) y se guardan SIN redondear
-- (RULE-SUP-046: el redondeo cerro a 0 todas las cantidades < 0.5).
--
-- revision es el nombre de la revision vigente que se uso (por ejemplo "C").
-- Se guarda para poder explicar el reporte cuando ingenieria cambie el BOM.
--
-- componente_es_ensamble dice si el componente es un Assembly del catalogo.
-- NO decide sola la explosion: el motor vuelve a preguntar si ese componente
-- tiene filas propias en forecast_bom. Es un dato de apoyo para la pantalla.
--
-- Se excluye el componente dummy "COSTO 0 MANUFACTURA": es un componente de
-- costo, no un material (medido: 1930 de 2376 filas de `materials` eran ese
-- item, en 230 OTs; mismo filtro que MATERIALES del RESTlet 2246).
-- =============================================================================
create table if not exists public.forecast_bom (
  np                    text        not null,
  componente            text        not null,
  cantidad              numeric     not null default 0,
  unidad                text,
  componente_es_ensamble boolean    not null default false,
  revision              text,
  actualizado_en        timestamptz not null default now(),
  constraint forecast_bom_pkey primary key (np, componente),
  constraint forecast_bom_cantidad_no_negativa check (cantidad >= 0)
);

comment on table public.forecast_bom is
  'BOM maestro espejo de NetSuite: una fila por NP+componente con la cantidad por pieza. Escritor unico: Apps Script (ingesta_mirror). La pagina solo lee.';
comment on column public.forecast_bom.cantidad is
  'Cantidad POR UNA PIEZA del NP. Fraccionaria y sin redondear (RULE-SUP-046).';
comment on column public.forecast_bom.revision is
  'Nombre de la revision vigente del BOM que se uso al sincronizar.';

create index if not exists idx_forecast_bom_componente on public.forecast_bom (componente);

alter table public.forecast_bom enable row level security;

drop policy if exists forecast_bom_select_authenticated on public.forecast_bom;
create policy forecast_bom_select_authenticated
  on public.forecast_bom for select
  to authenticated
  using (true);

-- SIN policy de escritura a proposito: RULE-SUP-015 (nada para anon) y un solo
-- escritor (Apps Script con la llave de servicio). Deliberado, no es un olvido.


-- =============================================================================
-- 2. forecast_bom_estado -- CUANDO SE SINCRONIZO Y QUE SALIO MAL
--
-- UNA SOLA FILA, siempre id='unico'. Ingresa por el mismo ingesta_mirror (que
-- borra e inserta), asi que la fila se reescribe completa en cada corrida.
--
-- avisos es un arreglo JSON con lo que no se pudo leer: NPs sin revision
-- vigente, ensambles sin componentes, la sonda que no encontro una tabla, el
-- recorte por tope de filas. Sin esto, un reporte incompleto se ve igual que
-- uno completo.
-- =============================================================================
create table if not exists public.forecast_bom_estado (
  id              text        primary key default 'unico',
  sincronizado_en timestamptz not null,
  filas           integer     not null default 0,
  avisos          jsonb       not null default '[]'::jsonb,
  constraint forecast_bom_estado_fila_unica check (id = 'unico')
);

comment on table public.forecast_bom_estado is
  'Estado de la ultima sincronizacion del BOM maestro. Escritor unico: Apps Script.';

alter table public.forecast_bom_estado enable row level security;

drop policy if exists forecast_bom_estado_select_authenticated on public.forecast_bom_estado;
create policy forecast_bom_estado_select_authenticated
  on public.forecast_bom_estado for select
  to authenticated
  using (true);


-- =============================================================================
-- 3. forecasts -- LA CABECERA
--
-- INDEPENDENCIA. Cada forecast tiene su nombre, su mes inicial, su horizonte y
-- sus propias cantidades. No comparten filas ni configuracion entre si: editar,
-- renombrar o borrar uno no toca a los otros. Lo unico compartido es el dato de
-- origen con el que se calculan todos (BOM, inventario, OVs, OTs).
--
-- NOMBRE UNICO (decision del usuario 2026-12-14). El `unique` es la garantia en
-- la base; la pantalla ademas lo valida antes de guardar para poder decir por
-- que rechaza y sugerir un nombre libre.
--
-- NO SE DUPLICA (decision del usuario 2026-12-14): no hay columna ni funcion de
-- copia. Una copia se captura de cero.
--
-- mes_inicio es SIEMPRE dia 1 y el horizonte son meses consecutivos desde ahi.
-- El check del dia 1 evita que dos filas del mismo mes se guarden con dias
-- distintos y no cuadren con forecast_lineas.mes.
-- =============================================================================
create table if not exists public.forecasts (
  id             uuid        primary key default gen_random_uuid(),
  nombre         text        not null,
  mes_inicio     date        not null,
  meses          integer     not null default 12,
  creado_por     text,
  creado_en      timestamptz not null default now(),
  actualizado_en timestamptz not null default now(),
  constraint forecasts_nombre_key unique (nombre),
  constraint forecasts_nombre_valido check (char_length(btrim(nombre)) between 1 and 80),
  constraint forecasts_meses_rango check (meses between 1 and 24),
  constraint forecasts_mes_inicio_dia_1 check (extract(day from mes_inicio) = 1)
);

comment on table public.forecasts is
  'Cabecera de cada forecast. Escritor unico: la pagina (authenticated). Nombres unicos; no se duplican.';

alter table public.forecasts enable row level security;

drop policy if exists forecasts_read_authenticated on public.forecasts;
create policy forecasts_read_authenticated
  on public.forecasts for select
  to authenticated
  using (true);

drop policy if exists forecasts_write_authenticated on public.forecasts;
create policy forecasts_write_authenticated
  on public.forecasts for all
  to authenticated
  using (true)
  with check (true);


-- =============================================================================
-- 4. forecast_lineas -- LAS CANTIDADES NP x MES
--
-- Una fila por (forecast, NP, mes). El borrado de la cabecera se lleva sus
-- lineas (on delete cascade): "borrar un forecast" no deja huerfanos.
--
-- cantidad 0 se guarda como ausencia de fila (la pagina borra la linea al vaciar
-- la celda), pero el check acepta 0 para que un upsert nunca falle.
-- =============================================================================
create table if not exists public.forecast_lineas (
  id             uuid        primary key default gen_random_uuid(),
  forecast_id    uuid        not null references public.forecasts(id) on delete cascade,
  np             text        not null,
  mes            date        not null,
  cantidad       numeric     not null default 0,
  actualizado_en timestamptz not null default now(),
  constraint forecast_lineas_unica unique (forecast_id, np, mes),
  constraint forecast_lineas_cantidad_no_negativa check (cantidad >= 0),
  constraint forecast_lineas_mes_dia_1 check (extract(day from mes) = 1)
);

comment on table public.forecast_lineas is
  'Cantidades mensuales por NP de cada forecast. Escritor unico: la pagina (authenticated).';

create index if not exists idx_forecast_lineas_forecast on public.forecast_lineas (forecast_id);
create index if not exists idx_forecast_lineas_np on public.forecast_lineas (np);

alter table public.forecast_lineas enable row level security;

drop policy if exists forecast_lineas_read_authenticated on public.forecast_lineas;
create policy forecast_lineas_read_authenticated
  on public.forecast_lineas for select
  to authenticated
  using (true);

drop policy if exists forecast_lineas_write_authenticated on public.forecast_lineas;
create policy forecast_lineas_write_authenticated
  on public.forecast_lineas for all
  to authenticated
  using (true)
  with check (true);


-- =============================================================================
-- 5. LA WHITELIST DEL ESPEJO
--
-- public.ingesta_mirror solo admite tablas de public.ingesta_mirror_whitelist
-- (docs/rpc-ingesta-mirror.sql:200). Agregar una tabla al sistema es esta fila,
-- no reescribir el RPC.
--
-- Consecuencia que hay que tener presente: `forecast_bom` se reemplaza COMPLETO
-- en cada sincronizacion. Si la lectura de NetSuite se corta, la corrida NO debe
-- llamar al RPC (se conserva el espejo anterior y se anota el aviso en
-- forecast_bom_estado.avisos). Es la misma regla de "no se vacia con datos a
-- medias" de RULE-SUP-048.
-- =============================================================================
insert into public.ingesta_mirror_whitelist (tabla, nota) values
  ('forecast_bom',        'BOM maestro espejo de NetSuite; escribe solo Apps Script'),
  ('forecast_bom_estado', 'estado de la sincronizacion del BOM; escribe solo Apps Script')
on conflict (tabla) do nothing;
