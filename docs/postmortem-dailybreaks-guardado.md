# Postmortem: Persistencia de horarios y pausas (dailyBreaks / workSchedule)

**Fecha:** 2026-12-28 / 2026-12-29
**Duración:** ~8 horas de debug, 23 deploys (@600 a @623)
**Síntoma reportado:** los cambios a "Pausas diarias" (dailyBreaks) y "Horario laboral" (workSchedule) en la sección de Calendario no se conservaban al recargar la página.

---

## Anatomía del problema

El sistema tiene **tres capas de persistencia**: Supabase (base de datos), `localStorage` (navegador) y `state` (memoria de la aplicación). El dato viaja entre ellas en este orden:

```
[Usuario modifica UI] → [state] → [localStorage] → [Supabase via saveAppSheet]
[Recarga página] → [Supabase via readCatalogs] → [catalog-boot asigna state]
```

El bug era que cada capa **podía sobrescribir** a la anterior en el momento equivocado.

---

## Causas raíz identificadas y corregidas

### 1. Columnas faltantes en `app_state`

**Síntoma:** al inspeccionar Supabase directamente, no existían las columnas `work_schedule` ni `daily_breaks`.

**Fix:** migración DDL `docs/schema-app-state-work-schedule.sql`.
```sql
alter table public.app_state add column if not exists work_schedule jsonb not null default '{}'::jsonb;
alter table public.app_state add column if not exists daily_breaks jsonb not null default '{}'::jsonb;
```

### 2. RPC `plan_guardar` no incluía las columnas nuevas

**Síntoma:** aunque `filaAppState()` devolvía los datos, la función `plan_guardar` en la base no los escribía porque su UPDATE no las nombraba.

**Fix:** migración `docs/schema-rpc-plan-guardar-dailybreaks.sql` (create or replace function con las columnas en el UPDATE).

### 3. Escritor (`supabase-writer.js`) no generaba las columnas

**Archivo:** `src/web/shared/supabase-writer.js`
**Función:** `filaAppState()`
**Fix:** agregar al objeto de retorno:
```js
work_schedule: jsonb(state.workSchedule, {}),
daily_breaks: jsonb(state.dailyBreaks, {}),
```

### 4. Lector (`supabase-reader.js`) no mapeaba las columnas

**Archivo:** `src/web/shared/supabase-reader.js`
**Función:** `mapAppState()`
**Fix:** agregar al objeto de retorno:
```js
workSchedule: objeto(fila.work_schedule, {}),
dailyBreaks: objeto(fila.daily_breaks, {}),
```

### 5. Guardado automático del arranque pisaba los valores

**Síntoma en logs:** `guardarPlanEnSupabase` se ejecutaba al cargar la página con `dailyBreaks: false`, antes de que `catalog-boot` hubiera cargado el valor real desde Supabase.

**Causa:** `loadAppSheetIfAvailable()` marcaba scopes sucios que disparaban un timer de 900ms. Ese timer corría antes de que `catalog-boot` terminara de asignar los valores desde Supabase/localStorage.

**Fix:** en los handlers `change` de `dailyBreaks` y `workSchedule`, además de `saveAndRender`, se escribe a `localStorage` con claves propias (`pp_dailyBreaks`, `pp_workSchedule`). Al recargar, un listener `DOMContentLoaded` restaura desde localStorage **después** de que `catalog-boot` y el guardado automático hayan terminado.

### 6. `catalog-boot` ignoraba los datos de Supabase cuando venían vacíos

**Archivo:** `src/web/shared/supabase-catalog-boot.js`
**Función:** `leerCalendario()`
**Fix:** leer `dailyBreaks` y `workSchedule` desde `informe.appState` (que los obtiene de `readCatalogs` a través de `mapAppState`). Si Supabase devuelve `{}` (objeto vacío), se trata como null para caer a localStorage.

```js
var supabaseDailyBreaks = supabaseAppState && supabaseAppState.dailyBreaks;
if (supabaseDailyBreaks && typeof supabaseDailyBreaks === "object" && Object.keys(supabaseDailyBreaks).length === 0) supabaseDailyBreaks = null;
```

---

## Línea de tiempo del debug

| Paso | Qué se hizo | Resultado |
|---|---|---|
| 1 | Síntoma inicial | Checkbox no persiste |
| 2 | Logs en `dailyBreaks change` | Confirmé que `state` cambia correctamente |
| 3 | Logs en `saveAppSheet` | `appSheetDisponible=true`, el guardado se dispara |
| 4 | Log en `guardarPlanEnSupabase` | Ve `dailyBreaks=true` al cambiar, pero al recargar ve `false` |
| 5 | Log en `catalog-boot` | `appState dailyBreaks` de Supabase: `{}` — vacío |
| 6 | Migración DDL | Columnas creadas en `app_state` |
| 7 | Migración RPC | `plan_guardar` ahora escribe las columnas |
| 8 | Fix lector `mapAppState` | `readCatalogs` devuelve los datos |
| 9 | Fix catalog-boot | Ignora `{}` de Supabase, usa localStorage |
| 10 | Fix orden arranque | `applyInitialWorkspaceView` antes de `saveState` |
| 11 | PATCH directo 401 | Falla por token de sesión no listo |
| 12 | Fix final | localStorage + DOMContentLoaded restaura después del arranque |

---

## Archivos modificados

| Archivo | Cambio |
|---|---|
| `src/web/shared/supabase-writer.js` | `filaAppState()` incluye `work_schedule` y `daily_breaks` |
| `src/web/shared/supabase-reader.js` | `mapAppState()` mapea `workSchedule` y `dailyBreaks` |
| `src/web/shared/supabase-catalog-boot.js` | `leerCalendario()` lee de `informe.appState`; ignora `{}` vacío |
| `src/web/planning/app.js` | Handlers change escriben a localStorage; DOMContentLoaded restaura |
| `docs/schema-app-state-work-schedule.sql` | DDL columnas `work_schedule` y `daily_breaks` |
| `docs/schema-supabase-plan.sql` | RPC `plan_guardar` UPDATE incluye las nuevas columnas |
| `docs/schema-rpc-plan-guardar-dailybreaks.sql` | Migración del RPC |
| `docs/schema-supabase.sql` | DDL de `app_state` con las columnas |

---

## Cómo diagnosticar problemas similares en el futuro

### Flujo de datos de un cambio de UI a Supabase

```
1. Evento change/click en UI
   → console.log("[dailyBreaks] nuevo estado:", ...)
   → checkpointState() + state.dailyBreaks[key] = current

2. saveAndRender() → queueAppSheetSave("catalogs")
   → appSheetDirtyScopes.add("catalogs")
   → setTimeout(saveAppSheet, 900ms)

3. saveAppSheet()
   → guardarPlanEnSupabase()  // escribe app_state via RPC o PATCH
   → guardarCatalogosEnSupabase()

4. PPSupabaseWriter.guardar(state)
   → filaAppState(state, revision)  // aquí se generan las columnas
   → RPC plan_guardar o PATCH a app_state
```

### Puntos de verificación

| Síntoma | Qué revisar |
|---|---|
| El cambio no se ve en Network | `appSheetDisponible()` da false → faltan credenciales en `site/index.html` |
| El cambio aparece en Network pero con 401 | Token de sesión no disponible → esperar a que `PPSupabaseAuth` resuelva |
| El cambio llega a Supabase pero no persiste al recargar | `mapAppState()` no mapea la columna, o `catalog-boot` la ignora |
| El cambio persiste al recargar pero luego desaparece | Otro guardado posterior (timer, arranque) pisa el valor |
| Solo algunos campos persisten | El cambio que funciona escribe a localStorage, el que no, no lo hace |

### Orden de carga al arrancar (crítico para entender sobrescrituras)

```
1. state = defaults (dailyBreaks = DEFAULT_DAILY_BREAKS, workSchedule = DEFAULT_WORK_SCHEDULE)
2. loadAppSheetIfAvailable()
   → applyImported() → marca scopes sucios → timer 900ms programado
3. applyInitialWorkspaceView()
   → showWorkspaceView() → showTab() → catalog-boot.boot()
   → lee readCatalogs → asigna state.dailyBreaks y state.workSchedule
4. saveState("ui") → queueAppSheetSave("ui") → corta (scope ui)
5. render({save:false})
6. [timer 900ms se dispara] → saveAppSheet()
   → guardarPlanEnSupabase() con los valores actuales de state
7. [DOMContentLoaded] → restaura dailyBreaks y workSchedule desde localStorage
```

### Herramientas de diagnóstico

- **Logs:** buscar `[dailyBreaks]`, `[saveAppSheet]`, `[guardarPlanEnSupabase]`, `[catalog-boot]` en la consola
- **Network:** filtrar por `app_state` para ver PATCH/POST
- **Supabase directo:** `SELECT daily_breaks FROM app_state WHERE id = 1;`
- **localStorage:** `console.log(localStorage.getItem("pp_dailyBreaks"))`
- **Estado en memoria:** `console.log(JSON.stringify(state.dailyBreaks))`

### Lecciones aprendidas

1. **Nunca asumir que el orden de ejecución async es determinista.** El timer de 900ms puede dispararse antes de que una promesa asíncrona (readCatalogs) termine.
2. **Siempre verificar las tres capas** (memoria, localStorage, Supabase) antes de concluir dónde está el problema.
3. **El build marker** (`startupMarker` en `build-appscript.mjs`) es extremadamente frágil. Cualquier cambio en `loadAppStateInBackground` lo rompe. Mejor no tocar esa función.
4. **localStorage como puente.** Cuando el guardado a Supabase depende de un timer que compite con la inicialización, localStorage actúa como almacén intermedio que sobrevive a ambos.
5. **Un fix que parece funcionar puede estar siendo pisado por el siguiente paso en el flujo.** Verificar con logs en cada etapa del pipeline.