import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const app = await readFile(new URL("../src/web/planning/app.js", import.meta.url), "utf8");

const isClosedJobStatus = (status) => {
  const n = String(status || "").trim().toUpperCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  return ["CERRAD", "CLOSED", "COMPLETE", "COMPLETADO"].some((b) => n.includes(b));
};
const isMovablePlanningStatus = (status) => {
  const n = String(status || "").trim().toUpperCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  return !n || !["CERRAD", "CLOSED", "COMPLET", "CANCELAD", "CANCELED", "CANCELLED"].some((b) => n.includes(b));
};
const materialOtKey = (v) => String(v ?? "").trim().toUpperCase();
const uniq = (arr) => [...new Set(arr)];

function normalizeBlock() {
  const ini = app.indexOf("const operationOts = state.operations.filter");
  const fin = app.indexOf("if (state.lastSchedule", ini);
  assert.ok(ini > 0 && fin > ini, "no se encontro el bloque de normalizeState");
  return app.slice(ini, fin);
}

test("normalizeState conserva la posicion de una OT por confirmar sin ficha ni operaciones", () => {
  // El bug: el filtro partia selectedOts en [visibles+movibles].concat([invisibles vivas]),
  // mandando al final la OT por confirmar en CADA normalize (render/sync/import).
  const codigo = normalizeBlock();
  const f = new Function(
    "selectedOts", "workOrders", "operations", "unconfirmedWorkOrders",
    "materialOtKey", "isClosedJobStatus", "isMovablePlanningStatus", "jobStatusForOt", "uniq",
    `const state = { selectedOts, workOrders, operations, unconfirmedWorkOrders };
     const jobStatusParaTarjeta = (ot) => {
       const ficha = state.workOrders.find((item) => materialOtKey(item?.ot) === materialOtKey(ot));
       const s = String(ficha?.status || "").trim();
       return s && !isClosedJobStatus(s) ? s : jobStatusForOt(ot);
     };
     ${codigo}
     return state.selectedOts;`,
  );
  const resultado = f(
    ["3001", "3000"], [{ ot: "3000" }], [{ ot: "3000", tipoInsercion: "PROCESO" }],
    { "3001": { misses: 1 } },
    materialOtKey, isClosedJobStatus, isMovablePlanningStatus, () => "EN PROCESO", uniq,
  );
  assert.deepEqual(resultado, ["3001", "3000"],
    "la OT por confirmar conserva su lugar al inicio; antes caia al final en cada normalize");
});

test("normalizeState numera prioridades saltando OTs programadas sin consumir numero", () => {
  const ini = app.indexOf("let movablePriority = 1;");
  const fin = app.indexOf("state.operators = uniq", ini);
  assert.ok(ini > 0 && fin > ini, "no se encontro el lazo de prioridades de normalizeState");
  const codigo = app.slice(ini, fin);
  const state = {
    selectedOts: ["P", "A", "Q", "B"],
    operations: [
      { ot: "P", prioridad: 77 }, { ot: "A", prioridad: 77 },
      { ot: "Q", prioridad: 77 }, { ot: "B", prioridad: 77 },
    ],
  };
  const ejecutar = new Function(
    "state", "isProgrammedJobStatus", "jobStatusForOt",
    `${codigo}`,
  );
  ejecutar(state,
    (status) => String(status || "").toUpperCase() === "PROGRAMADO",
    (ot) => (ot === "P" || ot === "Q" ? "PROGRAMADO" : "PENDIENTE"));
  assert.equal(state.operations.find((op) => op.ot === "P").prioridad, 77, "la programada no se renumera");
  assert.equal(state.operations.find((op) => op.ot === "A").prioridad, 1);
  assert.equal(state.operations.find((op) => op.ot === "Q").prioridad, 77);
  assert.equal(state.operations.find((op) => op.ot === "B").prioridad, 2,
    "las no programadas conservan 1..N igual que applyQueuePriorities");
});

test("applyImported conserva el orden local de la cola si el remoto trae la misma membresia", () => {
  const helperIni = app.indexOf("function sameOtMembership(");
  const helperFin = app.indexOf("function hasPlanningContent(", helperIni);
  const helper = app.slice(helperIni, helperFin);
  const bloqueIni = app.indexOf("if (Array.isArray(imported.selectedOts) && !importedIsStaleSchedule) {");
  const bloqueFin = app.indexOf("if (Array.isArray(imported.lockedOts)", bloqueIni);
  const bloque = app.slice(bloqueIni, bloqueFin);
  assert.ok(helperIni > 0 && bloqueIni > 0 && bloqueFin > bloqueIni, "no se encontro el bloque de selectedOts de applyImported");

  const importar = (local, imported) => {
    const state = {};
    const preservedLocalPlanning = local ? { selectedOts: local } : null;
    const importedIsStaleSchedule = false;
    new Function(
      "state", "preservedLocalPlanning", "imported", "importedIsStaleSchedule", "uniq", "materialOtKey",
      `${helper}; ${bloque}; return state.selectedOts;`,
    )(state, preservedLocalPlanning, imported, importedIsStaleSchedule, uniq, materialOtKey);
    return state.selectedOts;
  };

  assert.deepEqual(
    importar(["300", "100", "200"], { selectedOts: ["100", "200", "300"] }),
    ["300", "100", "200"],
    "misma membresia en otro orden: el sync/import NO reordena la cola local",
  );
  assert.deepEqual(
    importar(["300", "100"], { selectedOts: ["100", "300", "200"] }),
    ["100", "300", "200"],
    "si el remoto trae altas/bajas, manda el orden remoto",
  );
});

test("reorderSelectedJobs mueve una posicion abajo con placeAfter, arriba y antes del destino", () => {
  const ini = app.indexOf("function reorderSelectedJobs(");
  const fin = app.indexOf("function startQueueMove(", ini);
  assert.ok(ini > 0 && fin > ini, "no se encontro reorderSelectedJobs");
  const codigo = app.slice(ini, fin);
  const crear = (selectedOts) => {
    const state = { selectedOts: [...selectedOts], queueMoveOt: "" };
    const calls = { checkpoint: 0, priorities: 0, save: 0 };
    const api = new Function(
      "state", "canReorderSelectedJobs", "checkpointState", "invalidatePriorityJobsCache",
      "applyQueuePriorities", "saveAndRenderQueueChange",
      `${codigo}; return { reorderSelectedJobs };`,
    )(
      state,
      () => true,
      () => { calls.checkpoint += 1; },
      () => {},
      () => { calls.priorities += 1; },
      () => { calls.save += 1; },
    );
    return { state, calls, ...api };
  };

  const abajo = crear(["A", "B", "C"]);
  abajo.reorderSelectedJobs("A", "B", true);
  assert.deepEqual(abajo.state.selectedOts, ["B", "A", "C"], "ArrowDown baja un lugar");

  const alFinal = crear(["A", "B", "C"]);
  alFinal.reorderSelectedJobs("B", "C", true);
  assert.deepEqual(alFinal.state.selectedOts, ["A", "C", "B"], "ArrowDown en penultima llega al final");

  const arriba = crear(["A", "B", "C"]);
  arriba.reorderSelectedJobs("C", "B", false);
  assert.deepEqual(arriba.state.selectedOts, ["A", "C", "B"], "ArrowUp sube un lugar");

  const antes = crear(["A", "B", "C"]);
  antes.reorderSelectedJobs("C", "A", false);
  assert.deepEqual(antes.state.selectedOts, ["C", "A", "B"], "drag y Poner aqui insertan antes del destino");
  assert.equal(abajo.calls.priorities, 1);
  assert.equal(abajo.calls.save, 1);
});

test("el teclado de la cola manda la direccion a reorderSelectedJobs", () => {
  const ini = app.indexOf('item.addEventListener("keydown"');
  const bloque = app.slice(ini, ini + 1400);
  assert.match(bloque, /const nextOt = state\.selectedOts\[index \+ direction\];/);
  assert.match(bloque, /reorderSelectedJobs\(sourceOt, nextOt, direction > 0\);/,
    "ArrowDown debe insertar DESPUES del siguiente; ArrowUp antes del anterior");
});
