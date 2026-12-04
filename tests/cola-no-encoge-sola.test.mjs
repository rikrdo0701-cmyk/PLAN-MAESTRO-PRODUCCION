/**
 * LA COLA NO SE ENCOGE SOLA (RULE-OT-058, el guardado; RULE-OT-053 es la lectura).
 *
 * MEDIDO 2026-12-03: un guardado a las 13:39:55 UTC escribio `selected_ots` con solo las 45 OTs
 * del ultimo plan programado mientras su payload llevaba las operaciones de las otras 83. El RPC
 * `plan_guardar` deriva las retiradas del diff (schema-supabase-plan.sql:783) y marco
 * `retirada_en` en 795 operaciones de 83 OTs en el mismo instante. Al recargar, esas OTs
 * aparecieron en Backlog como si alguien las hubiera devuelto.
 *
 * `otasQueSePierdenSinPermiso` es el predicado con el que `guardarPlanEnSupabase` frena ese
 * guardado. Estos tests fijan las tres salidas legitimas (retiro de la persona, cierre confirmado,
 * cola que crece) y la que NO lo es (una lista mas corta sin explicacion).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";

const source = await readFile(path.resolve("src/web/planning/planning-workflow-core.js"), "utf8");
const context = { globalThis: {}, setTimeout, clearTimeout };
vm.runInNewContext(source, context, { filename: "planning-workflow-core.js" });
const core = context.globalThis.PlanningWorkflowCore;
// Los arrays salen de otro realm (vm): se copian al de este test antes de comparar.
const lista = (valor) => Array.from(valor || []);

test("el predicado existe y se exporta", () => {
  assert.equal(typeof core.otsQueSePierdenSinPermiso, "function");
});

test("una lista mas corta sin retiro ni cierre se detecta entera", () => {
  const perdidas = core.otsQueSePierdenSinPermiso(
    ["4456", "4563", "4507", "4438"],
    ["4456", "4438"]
  );
  assert.deepEqual(lista(perdidas), ["4563", "4507"]);
});

test("el retiro explicito de la persona autoriza la salida", () => {
  const perdidas = core.otsQueSePierdenSinPermiso(
    ["4563", "4507"],
    [],
    { removidas: ["4563", "4507"] }
  );
  assert.deepEqual(lista(perdidas), []);
});

test("el cierre confirmado por la ficha autoriza la salida", () => {
  const perdidas = core.otsQueSePierdenSinPermiso(
    ["4563", "2151", "4507"],
    ["4563"],
    { cerrada: (ot) => ot === "2151" }
  );
  assert.deepEqual(lista(perdidas), ["4507"]);
});

test("una cola que crece o se queda igual no pierde nada", () => {
  assert.deepEqual(lista(core.otsQueSePierdenSinPermiso(["4563"], ["4563", "4507"])), []);
  assert.deepEqual(lista(core.otsQueSePierdenSinPermiso(["4563"], ["4563"])), []);
  assert.deepEqual(lista(core.otsQueSePierdenSinPermiso([], ["4563"])), []);
});

test("compara normalizado y no repite folios", () => {
  const perdidas = core.otsQueSePierdenSinPermiso(
    [" 4563 ", "4507", " 4507", ""],
    ["4563"]
  );
  assert.deepEqual(lista(perdidas), ["4507"]);
});

test("sin argumentos no revienta", () => {
  assert.deepEqual(lista(core.otsQueSePierdenSinPermiso()), []);
  assert.deepEqual(lista(core.otsQueSePierdenSinPermiso(null, null)), []);
});

test("el cierre confirmado por el espejo autoriza la salida aunque el estado no lo recuerde", () => {
  // MEDIDO 2026-12-04 (usuario, OT 4622): 16 OTs ya cerradas en NetSuite habian
  // desaparecido de la pantalla; el estado local ya no tenia su ficha ni su resumen, y el
  // guardado que las sacaria de selected_ots quedaba frenado para siempre. El espejo
  // work_orders (cerradas de 90 dias, RULE-SUP-050) es la evidencia que falta.
  const perdidas = lista(core.otsQueSePierdenSinPermiso(["4456", "4512", "4463", "4459"], []));
  assert.deepEqual(perdidas, ["4456", "4512", "4463", "4459"]);
  const quedan = lista(core.otsSinCierreConfirmado(perdidas, {
    "4456": { ot: "4456", found: true, closed: true },
    "4512": { ot: "4512", found: true, closed: false },
    "4463": { ot: "4463", found: false, closed: false },
    "4459": { ot: "4459", found: true, closed: true, status: "Orden de trabajo : Cerrada" },
  }));
  assert.deepEqual(quedan, ["4512", "4463"], "solo el cierre confirmado autoriza");
});

test("sin respuesta del espejo no se autoriza nada", () => {
  assert.deepEqual(lista(core.otsSinCierreConfirmado(["4456", "4512"], null)), ["4456", "4512"]);
  assert.deepEqual(lista(core.otsSinCierreConfirmado(["4456", "4512"], {})), ["4456", "4512"]);
  assert.deepEqual(lista(core.otsSinCierreConfirmado()), []);
});

test("el guardado de la pagina consulta el predicado antes de escribir y refresca la referencia", async () => {
  const app = await readFile(path.resolve("src/web/planning/app.js"), "utf8");
  const guardar = app.indexOf("async function guardarPlanEnSupabase");
  assert.ok(guardar > 0, "no existe guardarPlanEnSupabase");
  const cuerpo = app.slice(guardar, guardar + 18000);
  assert.match(cuerpo, /otsQueSePierdenSinPermiso\(colaLeida, state\.selectedOts/);
  assert.match(cuerpo, /state\.__colaLeidaEnSupabase = \(state\.selectedOts \|\| \[\]\)/);
  // La referencia se toma de la lectura de Supabase, antes de applyImported: si se tomara
  // despues, una importacion con una lista mas corta quedaria autorizada por si misma.
  const lectura = app.indexOf("state.__colaLeidaEnSupabase = entrada.selectedOts");
  const apply = app.indexOf("await applyImported(entrada, { preserveLocalPlanning: false, preferRemotePlanning: true });");
  assert.ok(lectura > 0 && apply > lectura, "la referencia de cola debe tomarse antes de applyImported");
  // El cierre se pregunta al espejo ANTES de frenar: sin eso, una OT cerrada que ya salio
  // de la pantalla bloquea todos los guardados (medido 2026-12-04, 16 OTs).
  assert.match(cuerpo, /confirmWorkOrderClosures\(colaSinPermiso\)/);
  const confirma = cuerpo.indexOf("confirmWorkOrderClosures(colaSinPermiso)");
  const frena = cuerpo.indexOf("state.__colaBloqueada = colaSinPermiso");
  assert.ok(confirma > 0 && frena > confirma, "primero se confirma el cierre y después se frena");
});
