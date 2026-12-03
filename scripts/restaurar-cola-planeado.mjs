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
 * QUE HACE ESTE SCRIPT, y por que NO toca nada mas. Una sola transaccion con los mismos tres pasos
 * que haria `plan_guardar` si la cola correcta viajara en el payload:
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
if (!TOKEN) {
  console.error("Falta SUPABASE_ACCESS_TOKEN (token personal sbp_..., no la clave publicable).");
  process.exit(2);
}

async function sql(q) {
  const r = await fetch(API, {
    method: "POST",
    headers: { Authorization: "Bearer " + TOKEN, apikey: TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify({ query: q }),
  });
  const t = await r.text();
  if (!r.ok) throw new Error(String(t).split(TOKEN).join("[token]").slice(0, 600));
  return JSON.parse(t);
}

const j = (x) => JSON.stringify(x);
const norm = (v) => String(v || "").trim().toUpperCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
// El mismo predicado que isClosedJobStatus (app.js): CERRAD / CLOSED / COMPLETE / COMPLETADO.
const cerrada = (estatus) => ["CERRAD", "CLOSED", "COMPLETE", "COMPLETADO"].some((b) => norm(estatus).includes(b));

const draft = (await sql(`select payload->'selectedOts' as ots from public.plan_snapshots where snapshot_id = 'draft';`))[0].ots.map((o) => String(o).trim());
const cola = (await sql(`select ot from public.selected_ots order by posicion;`)).map((r) => String(r.ot).trim());
const fichas = await sql(`select ot, estatus from public.work_orders;`);
const estatusPorOt = new Map(fichas.map((r) => [String(r.ot).trim(), String(r.estatus || "")]));
const estado = (await sql(`select revision, saved_at from public.app_state where id = 1;`))[0];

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
const reordenadas = objetivo.length - devueltas.length;

console.log("app_state: " + j(estado));
console.log("borrador: " + draft.length + " OTs | cola actual: " + cola.length + " OTs | objetivo: " + objetivo.length + " OTs");
console.log("VUELVEN A PLANEADO: " + devueltas.length + " -> " + j(devueltas));
console.log("YA EN COLA (se reubican en el orden del borrador): " + reordenadas);
console.log("EXCLUIDAS (cerradas o sin ficha): " + excluidas.length + " -> " + j(excluidas));
console.log("EN LA COLA Y FUERA DEL BORRADOR (se conservan al final): " + extra.length + " -> " + j(extra));

const lista = objetivo.map((o) => "'" + o.replace(/'/g, "''") + "'").join(",");
const ops = await sql(`
  select count(*)::int as filas, count(distinct ot)::int as ots,
         count(*) filter (where retirada_en is not null)::int as retiradas,
         count(*) filter (where hora_inicio is not null)::int as con_hora
    from public.operations where ot = any(array[${lista}]);`);
console.log("operaciones del objetivo: " + j(ops));

if (!APLICAR) {
  console.log("\nDRY RUN: no se escribio nada. Para aplicar, agrega --apply.");
  process.exit(0);
}

const filas = objetivo.map((ot, i) => "('" + ot.replace(/'/g, "''") + "', " + i + ")").join(",");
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
         (select revision from public.app_state where id = 1) as revision,
         (select array_agg(ot order by posicion) from public.selected_ots) as orden;
  commit;`);
console.log("\nAPLICADO: " + j(informe));
const esperado = objetivo.length;
const obtenido = Number(informe?.[0]?.cola ?? -1);
console.log(obtenido === esperado
  ? "OK: la cola quedo con " + obtenido + " OTs."
  : "ATENCION: se esperaban " + esperado + " OTs y la cola quedo con " + obtenido + ". Revisar antes de seguir.");
