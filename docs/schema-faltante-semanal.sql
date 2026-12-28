-- =============================================================================
-- CLASIFICACION DE ARTICULOS Y TABLERO SEMANAL DE FALTANTES COMP P2
--
-- QUE ES. Cuatro tablas nuevas, todas escritas UNICAMENTE por la pagina con
-- sesion authenticated (RLS para authenticated, nada para anon, RULE-SUP-015):
--
--   clasificaciones_articulo    clasificacion fija por codigo de articulo:
--                               P1, P2, COMP P1, COMP P2, MP P1, MP P2.
--   faltante_semanal_capturas   cantidades capturadas por articulo y semana
--                               (lunes a viernes; se guarda la fecha del lunes).
--   faltante_semanal_estado     por articulo: ATRASADO, foto de existencia de
--                               Planta 1, foto de demanda neta y pendiente
--                               confirmado manualmente.
--   faltante_semanal_control    una sola fila: ultima revision diaria y semana
--                               vigente de la ventana movil.
--
-- SEMANTICA (definida con el usuario; ver docs/REGLAS.md y Project knowledge):
--   COMP P1 = fabricados en Planta 1; COMP P2 = fabricados en Planta 2.
--   El tablero semanal es SOLO para articulos clasificados COMP P2; el reporte
--   Faltantes muestra P1, COMP P1, MP P1 y sin clasificar (oculta P2, COMP P2,
--   MP P2). El faltante base de COMP P2 se calcula vivo con OVs, materiales de
--   OTs abiertas e inventario de Planta 1 que ya existen en Supabase; no se
--   amplia el RESTlet ni la ingesta.
--
-- POR QUE NO HAY FOREIGN KEYS A items. `items` es un espejo que la ingesta
-- VACIA y reinserta cada corrida (RULE-SUP-048). Se guarda el CODIGO del
-- articulo (items.code), que es la llave que usan tambien materials, inventory,
-- work_orders y sales_orders. Igual que forecast_lineas.np.
--
-- POR QUE ESTAS TABLAS NO ENTRAN A ingesta_mirror_whitelist. No son espejos de
-- NetSuite: las escribe solo la pagina (authenticated). Meterlas a la whitelist
-- permitiria que una corrida de ingesta las reemplazara completas y borrara lo
-- capturado (RULE-SUP-048 y escritor unico por tabla, RULE-SUP-015).
--
-- APLICAR: node scripts\aplicar-ddl.mjs docs\schema-faltante-semanal.sql
-- (token sbp_ en SUPABASE_ACCESS_TOKEN, nunca en el repo). Es IDEMPOTENTE:
-- create table if not exists / create index if not exists / drop policy if
-- exists + create policy.
-- =============================================================================


-- =============================================================================
-- 1. clasificaciones_articulo -- UNA FILA POR CODIGO DE ARTICULO
--
-- Las seis clasificaciones son FIJAS (decision del usuario): no se editan
-- nombres ni se agregan valores desde la pagina.
--
-- La clasificacion persiste aunque el articulo deje de tener faltante: es un
-- catalogo por articulo, no un atributo del reporte Faltantes.
-- =============================================================================
create table if not exists public.clasificaciones_articulo (
  articulo        text        not null,
  clasificacion   text        not null,
  actualizado_en  timestamptz not null default now(),
  constraint clasificaciones_articulo_pkey primary key (articulo),
  constraint clasificaciones_articulo_articulo_valido check (char_length(btrim(articulo)) > 0),
  constraint clasificaciones_articulo_clasificacion_valida
    check (clasificacion in ('P1', 'P2', 'COMP P1', 'COMP P2', 'MP P1', 'MP P2'))
);

comment on table public.clasificaciones_articulo is
  'Catalogo de clasificacion fija por codigo de articulo (items.code): P1, P2, COMP P1, COMP P2, MP P1, MP P2. COMP P1 = fabricados en Planta 1; COMP P2 = fabricados en Planta 2. Escritor unico: la pagina (authenticated). Persiste aunque el articulo no tenga faltante.';
comment on column public.clasificaciones_articulo.articulo is
  'Codigo del articulo (items.code), en mayusculas. Clave natural compartida por todo el sistema.';
comment on column public.clasificaciones_articulo.clasificacion is
  'Una de las seis clasificaciones fijas. El tablero semanal usa solo COMP P2; Faltantes muestra P1, COMP P1, MP P1 y sin clasificar.';
comment on column public.clasificaciones_articulo.actualizado_en is
  'Ultimo cambio de clasificacion (UTC). Lo mantiene el escritor al hacer upsert.';

create index if not exists idx_clasificaciones_articulo_clasificacion
  on public.clasificaciones_articulo (clasificacion);

alter table public.clasificaciones_articulo enable row level security;

drop policy if exists clasificaciones_articulo_select_authenticated on public.clasificaciones_articulo;
create policy clasificaciones_articulo_select_authenticated
  on public.clasificaciones_articulo for select
  to authenticated
  using (true);

drop policy if exists clasificaciones_articulo_write_authenticated on public.clasificaciones_articulo;
create policy clasificaciones_articulo_write_authenticated
  on public.clasificaciones_articulo for all
  to authenticated
  using (true)
  with check (true);


-- =============================================================================
-- 2. faltante_semanal_capturas -- CANTIDADES CAPTURADAS POR ARTICULO Y SEMANA
--
-- Semana = lunes a viernes; la fila se identifica por la fecha del LUNES
-- (isodow = 1), igual que la ventana movil de la pagina. `cantidad` es lo que
-- el usuario captura para esa semana; 0 no se guarda como fila, pero el check
-- lo admite para que un upsert nunca falle.
--
-- Sin forzar la semana a la ventana vigente: la fila historica se conserva
-- mientras no toque el rollover del cliente, que la acumula en ATRASADO.
-- =============================================================================
create table if not exists public.faltante_semanal_capturas (
  articulo        text        not null,
  semana          date        not null,
  cantidad        numeric     not null default 0,
  actualizado_en  timestamptz not null default now(),
  constraint faltante_semanal_capturas_pkey primary key (articulo, semana),
  constraint faltante_semanal_capturas_articulo_valido check (char_length(btrim(articulo)) > 0),
  constraint faltante_semanal_capturas_semana_lunes check (extract(isodow from semana) = 1),
  constraint faltante_semanal_capturas_cantidad_no_negativa check (cantidad >= 0)
);

comment on table public.faltante_semanal_capturas is
  'Cantidades capturadas por articulo COMP P2 y semana (fecha del lunes). Celdas SEMANA ACTUAL, SEM +1, SEM +2 y SEM +3 del tablero semanal. Escritor unico: la pagina (authenticated).';
comment on column public.faltante_semanal_capturas.semana is
  'Fecha del LUNES de la semana (lunes a viernes). Check extract(isodow from semana) = 1.';
comment on column public.faltante_semanal_capturas.cantidad is
  'Cantidad capturada por el usuario para esa semana. Numeric para materiales fraccionarios; >= 0.';

create index if not exists idx_faltante_semanal_capturas_semana
  on public.faltante_semanal_capturas (semana);

alter table public.faltante_semanal_capturas enable row level security;

drop policy if exists faltante_semanal_capturas_select_authenticated on public.faltante_semanal_capturas;
create policy faltante_semanal_capturas_select_authenticated
  on public.faltante_semanal_capturas for select
  to authenticated
  using (true);

drop policy if exists faltante_semanal_capturas_write_authenticated on public.faltante_semanal_capturas;
create policy faltante_semanal_capturas_write_authenticated
  on public.faltante_semanal_capturas for all
  to authenticated
  using (true)
  with check (true);


-- =============================================================================
-- 3. faltante_semanal_estado -- ESTADO POR ARTICULO DEL TABLERO SEMANAL
--
-- atrasado          lo capturado en semanas cerradas que no se confirmo como
--                   recibido; su celda se pinta naranja mientras sea > 0 y el
--                   clic permite confirmar una recepcion total o parcial.
-- existencia_foto   ultima existencia fisica conocida de Planta 1
--                   (inventory.physical de PLANTA MM DEL LLANO); la revision
--                   diaria compara la existencia actual contra esta foto.
-- demanda_neta_foto ultima demanda neta conocida (demanda OVs + demanda de
--                   materiales de OTs abiertas - cobertura de OTs abiertas que
--                   fabrican el articulo), para detectar bajas de demanda y
--                   recortar el pendiente de lo mas viejo a lo mas nuevo.
-- manual_pendiente  cantidad ya confirmada manualmente que todavia no se ve
--                   reflejada en la existencia; el siguiente aumento de
--                   existencia la descuenta primero para evitar doble conteo.
--
-- demanda_neta_foto puede ser negativa (la cobertura de OTs supera la demanda);
-- por eso no lleva check >= 0. Solo se guarda en el rango de numeric.
-- =============================================================================
create table if not exists public.faltante_semanal_estado (
  articulo          text        not null,
  atrasado          numeric     not null default 0,
  existencia_foto   numeric     not null default 0,
  demanda_neta_foto numeric     not null default 0,
  manual_pendiente  numeric     not null default 0,
  actualizado_en    timestamptz not null default now(),
  constraint faltante_semanal_estado_pkey primary key (articulo),
  constraint faltante_semanal_estado_articulo_valido check (char_length(btrim(articulo)) > 0),
  constraint faltante_semanal_estado_atrasado_no_negativo check (atrasado >= 0),
  constraint faltante_semanal_estado_existencia_no_negativa check (existencia_foto >= 0),
  constraint faltante_semanal_estado_manual_no_negativo check (manual_pendiente >= 0)
);

comment on table public.faltante_semanal_estado is
  'Estado por articulo COMP P2 del tablero semanal: ATRASADO, foto de existencia de Planta 1, foto de demanda neta y pendiente confirmado manualmente. Escritor unico: la pagina (authenticated).';
comment on column public.faltante_semanal_estado.atrasado is
  'Cantidad atrasada acumulada (lo no cubierto de semanas cerradas). >= 0; si es > 0 la celda se pinta naranja y se confirma manualmente (total o parcial).';
comment on column public.faltante_semanal_estado.existencia_foto is
  'Ultima existencia fisica conocida de Planta 1 (inventory.physical en PLANTA MM DEL LLANO). Base de la revision diaria por diferencia de existencia.';
comment on column public.faltante_semanal_estado.demanda_neta_foto is
  'Ultima demanda neta conocida (demanda OVs + demanda materiales OTs abiertas - cobertura OTs abiertas). Puede ser negativa; sirve para detectar baja de demanda y recortar el pendiente.';
comment on column public.faltante_semanal_estado.manual_pendiente is
  'Cantidad confirmada manualmente que aun no aparece en la existencia; el siguiente aumento de existencia la descuenta primero para no restar dos veces.';

alter table public.faltante_semanal_estado enable row level security;

drop policy if exists faltante_semanal_estado_select_authenticated on public.faltante_semanal_estado;
create policy faltante_semanal_estado_select_authenticated
  on public.faltante_semanal_estado for select
  to authenticated
  using (true);

drop policy if exists faltante_semanal_estado_write_authenticated on public.faltante_semanal_estado;
create policy faltante_semanal_estado_write_authenticated
  on public.faltante_semanal_estado for all
  to authenticated
  using (true)
  with check (true);


-- =============================================================================
-- 4. faltante_semanal_control -- UNA SOLA FILA DE CONTROL
--
-- ultima_revision  ultimo dia local procesado por la revision diaria de
--                  existencia (una vez al dia; si no se abrio en varios dias,
--                  al volver se procesa el cambio acumulado).
-- semana_vigente   lunes de la ventana movil actual (SEMANA ACTUAL + SEM +1...
--                  SEM +3). Al cambiar de lunes, las semanas vencidas pasan a
--                  ATRASADO y la ventana corre.
--
-- Una sola fila, id = 'unico', igual que forecast_bom_estado.
-- =============================================================================
create table if not exists public.faltante_semanal_control (
  id               text        primary key default 'unico',
  ultima_revision  date,
  semana_vigente   date,
  actualizado_en   timestamptz not null default now(),
  constraint faltante_semanal_control_fila_unica check (id = 'unico'),
  constraint faltante_semanal_control_semana_lunes
    check (semana_vigente is null or extract(isodow from semana_vigente) = 1)
);

comment on table public.faltante_semanal_control is
  'Control unico del tablero semanal COMP P2: ultima revision diaria de existencia y lunes de la semana vigente. Escritor unico: la pagina (authenticated).';
comment on column public.faltante_semanal_control.ultima_revision is
  'Ultimo dia local procesado por la revision diaria de existencia (una vez al dia).';
comment on column public.faltante_semanal_control.semana_vigente is
  'Fecha del lunes de la ventana movil actual (SEMANA ACTUAL y las tres siguientes).';

alter table public.faltante_semanal_control enable row level security;

drop policy if exists faltante_semanal_control_select_authenticated on public.faltante_semanal_control;
create policy faltante_semanal_control_select_authenticated
  on public.faltante_semanal_control for select
  to authenticated
  using (true);

drop policy if exists faltante_semanal_control_write_authenticated on public.faltante_semanal_control;
create policy faltante_semanal_control_write_authenticated
  on public.faltante_semanal_control for all
  to authenticated
  using (true)
  with check (true);
