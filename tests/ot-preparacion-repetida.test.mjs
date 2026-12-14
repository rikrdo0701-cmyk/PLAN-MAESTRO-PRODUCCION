// RULE-OT-059 / RULE-OT-060 - dos sintomas reportados al generar plan el 2026-12-14:
// 1) "No se pudo programar: el operador REBABEADOR EXT. 1 tiene operaciones simultaneas en
//    OT 4363 y OT 4661": dos OTs BLOQUEADAS con programa completo se encimaban 5 min y el
//    motor (B, commit 8d37521) las deja fijas, asi que el encime no se puede resolver; la
//    app abortaba TODA la generacion y por eso tampoco se guardaba nada.
// 2) "el dialogo de detalle de OT me vuelve a pedir maquina y tipo ya capturados": el select
//    de maquina se armaba sin `selected` y un select vacio borraba la maquina guardada
//    (applyMachineToJob("")), ademas de que la captura solo se guardaba al final de generar.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";

const appPath = path.join(process.cwd(), "src", "web", "planning", "app.js");
const app = await readFile(appPath, "utf8");

function slice(source, startAnchor, endAnchor) {
  const start = source.indexOf(startAnchor);
  const end = source.indexOf(endAnchor, start);
  if (start < 0 || end < 0) throw new Error(`slice no encontrada: ${startAnchor} -> ${endAnchor}`);
  return source.slice(start, end);
}

function buildLoose(source, name, params) {
  const names = Object.keys(params);
  return Function(...names, `${source}; return ${name};`)(...names.map((key) => params[key]));
}

const warningSuffix = buildLoose(
  slice(app, "function lockedOverlapWarningSuffix(", "\nasync function scheduleCurrentPlan("),
  "lockedOverlapWarningSuffix",
  {},
);

test("RULE-OT-059: el aviso nombra las OTs bloqueadas y los minutos encimados", () => {
  const single = warningSuffix([{
    operator: "REBABEADOR EXT. 1", relatedOt: "4363", ot: "4661",
    overlapStart: "2026-12-14T14:40:00.000Z", overlapEnd: "2026-12-14T14:45:00.000Z",
    overlapMinutes: 5,
  }]);
  assert.match(single, /OT 4363 y OT 4661/);
  assert.match(single, /bloqueadas/);
  assert.match(single, /5 min/);
  assert.match(single, /REBABEADOR EXT\. 1/);

  const many = warningSuffix([
    { operator: "OP 1", relatedOt: "1", ot: "2", overlapMinutes: 5 },
    { operator: "OP 1", relatedOt: "3", ot: "4", overlapMinutes: 5 },
  ]);
  assert.match(many, /1 traslape\(s\) mas/);
});

test("RULE-OT-059: sin encimes el mensaje de exito no cambia", () => {
  assert.equal(warningSuffix([]), "");
  assert.equal(warningSuffix(undefined), "");
});

test("RULE-OT-059: la generacion solo aborta por OPERATOR_OVERLAP, no por el aviso de bloqueadas", () => {
  const block = slice(
    app,
    'const operatorConflicts = (result.lastSchedule?.diagnostics || [])',
    "const preservedQueueOrder = [...state.selectedOts];",
  );
  assert.match(block, /item\.code === "OPERATOR_OVERLAP"\)/);
  assert.match(block, /item\.code === "OPERATOR_OVERLAP_LOCKED"\)/);
  const throwIndex = block.indexOf("throw new Error(");
  const lockedFilterIndex = block.indexOf('item.code === "OPERATOR_OVERLAP_LOCKED"');
  assert.ok(throwIndex >= 0, "el conflicto con una movible sigue abortando");
  assert.ok(lockedFilterIndex > throwIndex, "el aviso de bloqueadas se recoge despues del unico throw");
  assert.equal((block.match(/throw new Error\(/g) || []).length, 1, "no hay un segundo aborto por bloqueadas");
  assert.match(app, /lockedOverlapWarningSuffix\(lockedOverlaps\)/, "el aviso viaja en el mensaje de exito");
});

test("RULE-OT-060: el select de maquina del dialogo viene con la maquina capturada seleccionada", () => {
  const dialog = slice(app, "async function showPlanningRequirements(", "function applyPlanningRequirements(");
  assert.match(dialog, /const storedMachine = normalizeMachineValue\(/, "lee la maquina capturada de la OT o de sus operaciones");
  assert.match(dialog, /const machineChoices = uniq\(\[\.\.\.compatibleMachines/, "la capturada tambien se ofrece si no esta en la lista");
  assert.match(dialog, /<option value="\$\{escapeHtml\(machine\)\}"\$\{normalizeStatus\(machine\) === normalizeStatus\(storedMachine\) \? " selected" : ""\}>/);
});

test("RULE-OT-060: confirmar el dialogo por OT guarda la captura y no borra la maquina con un select vacio", () => {
  const preparation = slice(app, "async function prepareJobForPlanning(", "function confirmarRetiroManualDeOT(");
  assert.match(preparation, /if \(typeof persistPlanningConfigurationChanges === "function"\) persistPlanningConfigurationChanges\(\);/,
    "la captura por OT se guarda al confirmar, no solo al final de generar");

  const apply = slice(app, "function applyPlanningRequirements(", "function planningPreparationTitle(");
  assert.match(apply, /if \(machine\) applyMachineToJob\(operations\[0\]\?\.ot, machine\);/,
    "un ot_machine vacio no debe borrar la maquina ya capturada");

  const normalize = slice(app, "function normalizeOtResourceAssignments(", "function normalizeMachineValue(");
  assert.match(normalize, /machine: stored \? \(normalizeMachineValue\(stored\.machine \|\| stored\.maquina\) \|\| derivedMachine\) : derivedMachine,/,
    "una fila de otConfigurations con machine vacia no debe pisar la maquina de las operaciones");
});
