/**
 * DEVUELVE A PLANEADO LAS OTS QUE EL GUARDADO DEL 2026-12-03 13:39:55 UTC QUITO (RULE-OT-058).
 *
 * QUE PASO, MEDIDO. Ese guardado escribio `selected_ots` con 45 OTs —exactamente
 * `app_state.last_schedule.scheduledOts`— mientras en la base seguian las operaciones de las otras
 * 83. `plan_guardar` deriva las retiradas del diff (`v_salientes`,
 * docs/schema-supabase-plan.sql:783) y marco `retirada_en`/`retirada_por` en 795 operaciones de 83
 * OTs en el mismo instante. La cola paso de 131 (borrador del 2026-12-02T20:34:11Z) a 45, y esas
 * OTs reaparecieron en Backlog al recargar.
 *
 * QUE HACE. Una sola transaccion con los mismos tres pasos que haria `plan_guardar` si la cola
 * correcta viajara en el payload:
 *   1. `retirada_en = null` en las operaciones de las OTs que vuelven (schema-supabase-plan.sql:876-882,
 *      el bloque de `v_entrantes`);
 *   2. `selected_ots` completo y en orden del borrador del 2-dic, borrar + insertar como el espejo
 *      (`schema-supabase-plan.sql:886-902`);
 *   3. `app_state.revision + 1` y `saved_at = now()`, para que una pagina abierta con la cola corta
 *      choque (CONFLICT_REVISION) y recargue en vez de reescribirla.
 * NO toca `operations` de otras OTs, ni `work_orders`, ni `materials`, ni `locked_ots`, ni
 * `last_schedule` (el plan programado sigue siendo el que es), ni los snapshots.
 *
 * QUE OTs VUELVEN. El orden base es el borrador `draft`; se excluyen las que no se pueden programar:
 * sin ficha en `work_orders` (RULE-OT-054) o con ficha cerrada (`isConfirmedClosedWorkOrder`,
 * RULE-OT-051). Una OT que hoy este en la cola y no figure en el borrador se conserva al final:
 * este script devuelve, no reordena a la fuerza ni quita.
 *
 * RAPIDEZ Y SALIDA LIMPIA. Habla con la Management API en DOS viajes, no en seis: uno lee todo
 * (estado, borrador, cola, fichas y conteo de operaciones por OT en una sola respuesta) y el otro
 * escribe. Cada viaje lleva su propio limite de 60 s y avisa "que esta haciendo" antes de esperar.
 * NO usa process.exit(): en Windows, salir con un socket de undici cerrándose hace que node aborte
 * con "Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)"; el codigo de salida se deja en
 * process.exitCode y node termina solo.
 *
 * COMO SE CORRE. `scripts/restaurar-cola-planeado.ps1` (toma el token `sbp_...` del portapapeles y
 * lo borra al terminar). A mano:
 *   SUPABASE_ACCESS_TOKEN=... node scripts/restaurar-cola-planeado.mjs          # solo mide
 *   SUPABASE_ACCESS_TOKEN=... node scripts/restaurar-cola-planeado.mjs --apply  # escribe
 *
 * El token es el PERSONAL de Supabase (Management API), no la clave publicable: la publicable
 * responde `{"message":"Invalid access token"}` en ese endpoint.
 */
const TOKEN = process.env.SUPABASE_ACCESS_TOKEN || "";
const API = "https://api.supabase.com/v1/projects/xtgtfjcwxcoxvixholpj/database/query";
const APLICAR = process.argv.includes("--apply");

const t0 = Date.now();
const aviso = (texto) => console.log("[" + ((Date.now() - t0) / 1000).toFixed(1) + "s] " + texto);
const j = (x) => JSON.stringify(x);
const norm = (v) => String(v || "").trim().toUpperCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
// El mismo predicado que isClosedJobStatus (app.js): CERRAD / CLOSED / COMPLETE / COMPLETADO.
const cerrada = (estatus) => ["CERRAD", "CLOSED", "COMPLETE", "COMPLETADO"].some((b) => norm(estatus).includes(b));

async function sql(q) {
  const r = await fetch(API, {
    method: "POST",
    headers: { Authorization: "Bearer " + TOKEN, apikey: TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify({ query: q }),
    signal: AbortSignal.timeout(60000),
  });
  const t = await r.text();
  if (!r.ok) throw new Error(String(t).split(TOKEN).join("[token]").slice(0, 600));
  return JSON.parse(t);
}

async function main() {
  if (!TOKEN) {
    console.error("Falta SUPABASE_ACCESS_TOKEN (token personal sbp_..., no la clave publicable).");
    process.exitCode = 2;
    return;
  }

  aviso("leyendo estado, borrador, cola, fichas y operaciones por OT (un solo viaje)");
  const lectura = (await sql(`
    select jsonb_build_object(
      'estado', (select jsonb_build_object('revision', revision, 'saved_at', saved_at) from public.app_state where id = 1),
      'draft', (select payload -> 'selectedOts' from public.plan_snapshots where snapshot_id = 'draft'),
      'cola', (select coalesce(jsonb_agg(ot order by posicion), '[]'::jsonb) from public.selected_ots),
      'fichas', (select coalesce(jsonb_object_agg(ot, coalesce(estatus, '')), '{}'::jsonb) from public.work_orders),
      'operaciones', (select coalesce(jsonb_object_agg(ot, jsonb_build_object('filas', n, 'retiradas', r, 'conHora', h)), '{}'::jsonb)
                        from (select ot, count(*)::int as n,
                                     count(*) filter (where retirada_en is not null)::int as r,
                                     count(*) filter (where hora_inicio is not null)::int as h
                                from public.operations group by ot) t)
    ) as datos;`))[0].datos;

  const draft = (lectura.draft || []).map((o) => String(o).trim());
  const cola = (lectura.cola || []).map((o) => String(o).trim());
  const estatusPorOt = new Map(Object.entries(lectura.fichas || {}).map(([ot, estatus]) => [String(ot).trim(), String(estatus || "")]));

  const objetivo = [];
  const excluidas = [];
  for (const ot of draft) {
    if (!estatusPorOt.has(ot)) { excluidas.push([ot, "SIN FICHA"]); continue; }
    if (cerrada(estatusPorOt.get(ot))) { excluidas.push([ot, estatusPorOt.get(ot)]); continue; }
    objetivo.push(ot);
  }
  const extra = cola.filter((ot) => !objetivo.includes(ot));
  for (const ot of extra) objetivo.push(ot);

  const devueltas = objetivo.filter((ot) => !cola.includes(ot));
  const reordenadas = objetivo.filter((ot) => cola.includes(ot)).length;
  const ops = objetivo.reduce((acc, ot) => {
    const fila = (lectura.operaciones || {})[ot] || {};
    acc.filas += Number(fila.filas || 0);
    acc.retiradas += Number(fila.retiradas || 0);
    acc.conHora += Number(fila.conHora || 0);
    if (Number(fila.filas || 0) > 0) acc.ots += 1;
    return acc;
  }, { filas: 0, retiradas: 0, conHora: 0, ots: 0 });

  console.log("app_state: " + j(lectura.estado));
  console.log("borrador: " + draft.length + " OTs | cola actual: " + cola.length + " OTs | objetivo: " + objetivo.length + " OTs");
  console.log("VUELVEN A PLANEADO: " + devueltas.length + " -> " + j(devueltas));
  console.log("YA EN COLA (se reubican en el orden del borrador): " + reordenadas);
  console.log("EXCLUIDAS (cerradas o sin ficha): " + excluidas.length + " -> " + j(excluidas));
  console.log("EN LA COLA Y FUERA DEL BORRADOR (se conservan al final): " + extra.length + " -> " + j(extra));
  console.log("operaciones del objetivo: " + j({ filas: ops.filas, ots: ops.ots, retiradas: ops.retiradas, con_hora: ops.conHora }));

  if (!APLICAR) {
    aviso("DRY RUN: no se escribio nada. Para aplicar, agrega --apply.");
    return;
  }

  const lista = objetivo.map((o) => "'" + o.replace(/'/g, "''") + "'").join(",");
  const filas = objetivo.map((ot, i) => "('" + ot.replace(/'/g, "''") + "', " + i + ")").join(",");
  aviso("escribiendo: reintegrar operaciones, reescribir selected_ots y subir la revision");
  const informe = await sql(`
    begin;
    update public.operations
       set retirada_en = null, retirada_por = null
     where ot = any(array[${lista}]) and (retirada_en is not null or retirada_por is not null);
    delete from public.selected_ots where true;
    insert into public.selected_ots (ot, posicion) values ${filas};
    update public.app_state
       set revision = revision + 1, saved_at = now(), updated_at = now()
     where id = 1;
    select (select count(*) from public.selected_ots)::int as cola,
           (select count(*) from public.operations where retirada_en is not null)::int as ops_retiradas,
           (select count(distinct ot) from public.operations where retirada_en is not null)::int as ots_retiradas,
           (select revision from public.app_state where id = 1) as revision;
    commit;`);

  console.log("\nAPLICADO: " + j(informe));
  const obtenido = Number(informe?.[0]?.cola ?? -1);
  if (obtenido === objetivo.length) {
    aviso("OK: la cola quedo con " + obtenido + " OTs y revision " + informe?.[0]?.revision + ".");
  } else {
    aviso("ATENCION: se esperaban " + objetivo.length + " OTs y la cola quedo con " + obtenido + ". Revisar antes de seguir.");
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error("FALLO: " + (e && e.message ? e.message : e));
  process.exitCode = 1;
});
