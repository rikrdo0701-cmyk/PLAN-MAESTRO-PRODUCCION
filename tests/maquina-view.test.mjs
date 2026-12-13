/**
 * VISTA MAQUINA: piezas pendientes por trabajo y dobladora (solo lectura).
 *
 * Fija el armado de filas en el nucleo (sin DOM): una fila por operacion de doblado o de cambio
 * de herramental, las mismas piezas cuando la OT tiene dos herramentales, el cambio escrito como
 * `origen -> destino` (o `Montaje <herramental>` cuando es el primero), las completadas fuera y el
 * orden por fecha y hora.
 *
 * Fija por fuente lo que no se puede probar sin navegador: el item del menu, la seccion, el id
 * propio de la tabla (no `machineTable`, que es de Catalogos), el CSS que enciende la vista y el
 * cableado del selector propio.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";

const RAIZ = process.cwd();
const [coreSrc, appSrc, templateSrc, stylesSrc] = await Promise.all([
  readFile(path.join(RAIZ, "src/web/planning/planning-workflow-core.js"), "utf8"),
  readFile(path.join(RAIZ, "src/web/planning/app.js"), "utf8"),
  readFile(path.join(RAIZ, "src/web/planning/index.template.html"), "utf8"),
  readFile(path.join(RAIZ, "src/web/planning/styles.css"), "utf8"),
]);

const contexto = { globalThis: {}, setTimeout, clearTimeout };
vm.runInNewContext(coreSrc, contexto, { filename: "planning-workflow-core.js" });
const core = contexto.globalThis.PlanningWorkflowCore;
const rowsFor = (operations, options = {}) => core.machinePlanRows(operations, options);

function doblado(extra = {}) {
  return {
    id: "op-1",
    ot: "3100",
    secuencia: 4,
    tipoInsercion: "OPERACION",
    ct: "5459",
    maquina: "39",
    herramental: "K4X5U",
    parte: "EG40-015",
    fechaInicio: "2026-12-14",
    horaInicio: "07:00",
    fechaFin: "2026-12-14",
    horaFin: "09:00",
    cantPendiente: 32,
    planStatus: "PENDIENTE",
    ...extra,
  };
}

function cambio(extra = {}) {
  return doblado({
    id: "op-2",
    secuencia: 5,
    tipoInsercion: "CAMBIO_HERRAMENTAL",
    ct: "TOOL_CHANGE",
    generatedBy: "PLANNER_CORE_V2",
    toolChangeFromHerramental: "K4X5U",
    toolChangeToHerramental: "K4X45U",
    herramental: "K4X45U",
    cantPendiente: "",
    ...extra,
  });
}

test("machinePlanRows se exporta en el nucleo", () => {
  assert.equal(typeof core.machinePlanRows, "function");
});

test("una OT con dos herramentales da dos filas con las mismas piezas", () => {
  const rows = rowsFor([
    doblado(),
    doblado({ id: "op-1b", secuencia: 4.001, herramental: "K4X45U" }),
  ]);
  assert.equal(rows.length, 2);
  assert.deepEqual([...rows].map((row) => row.herramental).sort(), ["K4X45U", "K4X5U"]);
  assert.deepEqual([...rows].map((row) => row.piezas), [32, 32]);
});

test("el cambio de herramental no lleva piezas y se lee origen -> destino", () => {
  const [row] = rowsFor([cambio()]);
  assert.equal(row.cambio, true);
  assert.equal(row.piezas, 0);
  assert.equal(row.cambioTexto, "K4X5U \u2192 K4X45U");
  assert.equal(row.maquina, "39");
});

test("el primer montaje se lee Montaje <herramental>", () => {
  const [row] = rowsFor([cambio({ toolChangeFromHerramental: "" })]);
  assert.equal(row.cambioTexto, "Montaje K4X45U");
});

test("las completadas no aparecen y las operaciones sin doblado tampoco", () => {
  const rows = rowsFor(
    [
      doblado(),
      doblado({ id: "op-3", ot: "3101", herramental: "K9", cantPendiente: 8 }),
      doblado({ id: "op-4", ot: "3102", maquina: "" }),
      doblado({ id: "op-5", ot: "3103", ct: "SOLDADURA" }),
    ],
    { isCompleted: (op) => op.ot === "3101" },
  );
  assert.deepEqual([...rows].map((row) => row.ot), ["3100"]);
});

test("las piezas caen a la OT cuando la operacion no las trae", () => {
  const [row] = rowsFor([doblado({ cantPendiente: "", cantTotal: "" })], {
    piecesForOt: (ot) => (ot === "3100" ? 17 : 0),
  });
  assert.equal(row.piezas, 17);
});

test("se ordena por fecha, hora, OT y herramental", () => {
  const rows = rowsFor([
    doblado({ id: "a", ot: "3200", fechaInicio: "2026-12-15", horaInicio: "7:00" }),
    doblado({ id: "b", ot: "3100", fechaInicio: "2026-12-14", horaInicio: "10:00", herramental: "B" }),
    doblado({ id: "c", ot: "3100", fechaInicio: "2026-12-14", horaInicio: "07:00", herramental: "Z" }),
    doblado({ id: "d", ot: "3000", fechaInicio: "2026-12-14", horaInicio: "07:00", herramental: "A" }),
  ]);
  assert.deepEqual([...rows].map((row) => `${row.fecha} ${row.hora.slice(0, 5)} ${row.ot} ${row.herramental}`), [
    "2026-12-14 07:00 3000 A",
    "2026-12-14 07:00 3100 Z",
    "2026-12-14 10:00 3100 B",
    "2026-12-15 07:00 3200 K4X5U",
  ]);
});

test("el mismo trabajo/herramental/maquina se queda con la fecha mas temprana", () => {
  const rows = rowsFor([
    doblado({ id: "tarde", fechaInicio: "2026-12-16", horaInicio: "09:00" }),
    doblado({ id: "temprano", fechaInicio: "2026-12-15", horaInicio: "08:00" }),
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].fecha, "2026-12-15");
  assert.equal(rows[0].hora, "08:00:00");
});

test("el menu pone Maquina entre Plan semanal y Capacidades", () => {
  const plan = templateSrc.indexOf('data-section="plan-semanal"');
  const maquina = templateSrc.indexOf('href="#maquina" class="nav-item" data-section="maquina"');
  const matriz = templateSrc.indexOf('data-section="matriz"');
  assert.ok(plan > 0 && maquina > plan, "el item Maquina va despues de Plan semanal");
  assert.ok(matriz > maquina, "el item Maquina va antes de Capacidades");
});

test("la seccion usa un id propio de tabla y no el de Catalogos", () => {
  assert.match(templateSrc, /<section class="bottom-panel config-panel config-view machine-view" id="maquina"/);
  assert.match(templateSrc, /id="machinePlanTable"/);
  assert.equal((templateSrc.match(/\bid="machineTable"/g) || []).length, 1, "machineTable sigue siendo la de Catalogos");
  assert.match(templateSrc, /id="machinePlanSelect"/);
  assert.match(templateSrc, /id="machineSearchInput"/);
  assert.match(templateSrc, /id="machineExportBtn"/);
});

test("el CSS enciende la vista o el panel queda invisible", () => {
  assert.match(stylesSrc, /\.workspace\[data-view="config"\]\[data-section="maquina"\] \.machine-view,/);
  assert.match(stylesSrc, /\.machine-cell--pieces/);
  assert.match(stylesSrc, /\.machine-cell--tool/);
  assert.match(stylesSrc, /\.machine-cell--down \{ background: var\(--red\)/);
});

test("el controlador filtra completadas con el origen del plan y no reusa el selector de Reportes", () => {
  assert.match(appSrc, /window\.PlanningWorkflowCore\.machinePlanRows\(operations, \{/);
  assert.match(appSrc, /isCompleted: \(op\) => isPlanCompletedOperation\(op, statuses\)/);
  assert.match(appSrc, /const statuses = statusesForPlanOrigin\(origin\)/);
  assert.match(appSrc, /function syncMachinePlanSelect\(\)/);
  const selectsValue = appSrc.slice(appSrc.indexOf("function setPlanSourceSelectsValue"), appSrc.indexOf("function setPlanSourceControlsDisabled"));
  assert.doesNotMatch(selectsValue, /machinePlanSelect/, "setPlanSourceSelectsValue fuerza Borrador desde reportSnapshot (F55)");
  const controlsDisabled = appSrc.slice(appSrc.indexOf("function setPlanSourceControlsDisabled"), appSrc.indexOf("function syncDraftLoadWeek"));
  assert.match(controlsDisabled, /els\.machinePlanSelect/, "el selector de Maquina se deshabilita mientras carga");
});
