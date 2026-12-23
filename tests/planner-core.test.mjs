import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";

const source = await readFile(path.resolve("src/web/planning/planner-core.js"), "utf8");

function loadPlannerCore() {
  const context = { globalThis: {} };
  vm.runInNewContext(`${source}\n;globalThis.__VmDate = Date;`, context, { filename: "planner-core.js" });
  const core = context.globalThis.PlannerCore;
  core.VmDate = context.globalThis.__VmDate;
  return core;
}

function loadPlannerCoreWithSinglePass() {
  const context = { globalThis: {} };
  const instrumented = source.replace("\n    evaluatePlan,", "\n    schedulePlanOnce,\n    evaluatePlan,");
  vm.runInNewContext(instrumented, context, { filename: "planner-core.js" });
  return context.globalThis.PlannerCore;
}

test("PlannerCore expone el programador principal", async () => {
  const core = loadPlannerCore();
  assert.equal(typeof core.schedulePlan, "function");
  assert.equal(typeof core.operationToolKey, "function");
});

test("una OT cancelada nunca es movible para planeacion", async () => {
  const core = loadPlannerCore();
  for (const status of ["Cancelada", "Cancelado", "Canceled", "Cancelled"]) {
    assert.equal(core.isMovablePlanningStatus(status), false, status);
  }
  assert.equal(core.isMovablePlanningStatus("En curso"), true);
});

test("filtra capacidades parcialmente por nombre o CT sin acentos, mayusculas ni espacios extra", async () => {
  const core = loadPlannerCore();
  const capabilities = [
    { key: "5459::DOBLEZ_DE_TUBERIA", ct: "5459", label: "Dóblez   de tubería" },
    { key: "100::CORTE", ct: "100", label: "Corte" },
  ];

  assert.deepEqual(
    [...core.filterCapabilities(capabilities, "  doblez de TUBERIA ")],
    [capabilities[0]],
  );
  assert.deepEqual([...core.filterCapabilities(capabilities, "459")], [capabilities[0]]);
  assert.deepEqual([...core.filterCapabilities(capabilities, "   ")], capabilities);
});

test("clasifica todas las variantes especiales de subcontrato por contenido", async () => {
  const core = loadPlannerCore();
  for (const label of [
    "Envío a subcontrato externo",
    "Servicio de cromado brillante",
    "Acabado Metokote negro",
    "Proceso MAKA final",
    "Baño galvanizado",
  ]) {
    assert.equal(core.isSpecialSubcontractCapability({ ct: "999", label }), true, label);
  }
  assert.equal(core.isSpecialSubcontractCapability({ ct: "100", label: "CORTE" }), false);
  assert.equal(core.isSpecialSubcontractCapability({ ct: "6462", label: "PINTURA EXTERIOR" }), true);
  assert.equal(core.isSpecialSubcontractCapability({ ct: "5495", label: "E-COAT PINTURA" }), true);
  assert.equal(core.isSpecialSubcontractCapability({ ct: "5495", label: "67OTD ENVIO A PINTURA" }), true);
});

test("identifica y filtra operaciones por la clave normalizada CT::NOMBRE", async () => {
  const core = loadPlannerCore();
  const operations = [
    { id: "excluded", ct: " 54á ", descripcion: "  Dóblez   especial " },
    { id: "included", ct: "100", descripcion: "CORTE" },
  ];
  const state = { excludedCapabilities: ["54A::DOBLEZ_ESPECIAL"] };

  assert.equal(core.isOperationCapabilityExcluded(state, operations[0]), true);
  assert.equal(core.isOperationCapabilityExcluded(state, operations[1]), false);
  assert.deepEqual([...core.filterExcludedOperations(state, operations)], [operations[1]]);
  assert.deepEqual([...core.filterExcludedOperations({}, operations)], operations);
});

test("precalcula las exclusiones y permite reutilizarlas al filtrar operaciones", async () => {
  const core = loadPlannerCore();
  const operations = [
    { id: "excluded", ct: " 54á ", descripcion: "  Dóblez   especial " },
    { id: "included", ct: "100", descripcion: "CORTE" },
    { id: "tool-change", ct: "TOOL_CHANGE", descripcion: "CAMBIO DE HERRAMENTAL", tipoInsercion: "CAMBIO_HERRAMENTAL" },
  ];
  const state = { excludedCapabilities: ["54A::DOBLEZ_ESPECIAL", "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL"] };

  const excludedSet = core.excludedCapabilityKeySet(state);

  assert.deepEqual([...excludedSet], ["54A::DOBLEZ_ESPECIAL", "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL"]);
  assert.deepEqual(
    [...core.filterExcludedOperations(state, operations, excludedSet)].map((operation) => operation.id),
    ["included", "tool-change"],
  );
  assert.deepEqual([...core.excludedCapabilityKeySet({ excludedCapabilities: "54A::DOBLEZ_ESPECIAL" })], []);
});

test("PlannerCore acepta un estado vacio", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({ operations: [], workOrders: [], settings: {}, workSchedule: {} }, {
    planStart: "2026-07-13",
    horizonDays: 5,
    executionTime: "2026-07-13T07:00:00",
  });
  assert.ok(Array.isArray(result.operations));
  assert.equal(result.operations.length, 0);
  assert.equal(result.horizonDays, 5);
});

test("PlannerCore no adjunta metricas de rendimiento por defecto", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({ operations: [], workOrders: [], settings: {}, workSchedule: {} }, {
    planStart: "2026-07-13",
    horizonDays: 5,
    executionTime: "2026-07-13T07:00:00",
  });

  assert.equal(result.lastSchedule.performance, undefined);
});

test("PlannerCore aborta cooperativamente cuando vence el presupuesto", async () => {
  const core = loadPlannerCore();
  let now = 0;
  const result = await core.schedulePlan({
    selectedOts: ["100"],
    operations: [
      { id: "op-1", ot: "100", secuencia: 1, ct: "100", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 60 },
    ],
    workOrders: [{ ot: "100" }],
    matrix: { "100::CORTE": ["OP 1"] },
    configuredCapabilities: ["100::CORTE"],
    operators: ["OP 1"],
    settings: { optimizationPasses: 1, flowBalancedEnabled: false },
    workSchedule: {},
  }, {
    planStart: "2026-07-13",
    horizonDays: 5,
    executionTime: "2026-07-13T07:00:00",
    collectStats: true,
    timeBudgetMs: 1,
    nowMs: () => { now += 10; return now; },
  });

  assert.equal(result.lastSchedule.performance.aborted, true);
  assert.equal(result.lastSchedule.performance.reason, "TIME_BUDGET_EXCEEDED");
  assert.equal(result.lastSchedule.performance.stats.strategiesStarted, 1);
  assert.ok(result.lastSchedule.diagnostics.some((item) => item.code === "TIME_BUDGET_EXCEEDED"));
});

test("findEarliestSlot hace early termination cuando la operación no cabe en el horizonte", () => {
  // Si cursor + productionMinutes + setupMinutes > windowEnd, devolver null inmediatamente
  // sin seguir probando. Esto no cambia el resultado: evita probes inútiles.
  const start = source.indexOf("function findEarliestSlot(");
  const end = source.indexOf("\n  function ", start + 1);
  const fn = source.slice(start, end);
  assert.match(fn, /cursor \+ productionMinutes \+ setupMinutes > context\.windowEnd/,
    "debe verificar si la operación ya no cabe en el horizonte restante");
  assert.match(fn, /return null/,
    "y devolver null inmediatamente, sin seguir probando");
});

test("findAssignments cachea nextBusyConflictEnd por (operator, machine) dentro de una llamada", () => {
  // Dentro de una sola llamada a findAssignments el contexto NO cambia (no se confirma
  // ninguna operación), así que el mismo (operator, machine, start, end) siempre produce
  // el mismo resultado. La cache elimina escaneos redundantes de segmentos ocupados.
  const start = source.indexOf("function findAssignments(");
  const end = source.indexOf("\n  function ", start + 1);
  const fn = source.slice(start, end);
  assert.match(fn, /const conflictCache = new Map\(\)/,
    "debe crear una cache Map por llamada");
  assert.match(fn, /cachedNextBusyConflictEnd/,
    "debe usar la cache en vez de llamar nextBusyConflictEnd directamente");
  assert.match(fn, /conflictCache\.has\(key\)/,
    "debe verificar la cache antes de escanear");
  assert.match(fn, /conflictCache\.set\(key, result\)/,
    "debe guardar el resultado en la cache");
  assert.match(fn, /findEarliestSlot\(context, op, earliest, operator, machine, finite, cachedNextBusyConflictEnd\)/,
    "debe pasar la cache a findEarliestSlot");
});

test("ALLOCATION_CHUNK_MINUTES es 120 (chunks 4x más grandes que 30)", () => {
  // El chunk controla cuánto se avanza por iteración en allocateWork. Con 30 min,
  // una operación de 480 min necesita 16 iteraciones. Con 120 min, solo 4.
  // El código ya maneja los límites con Math.min(chunk, remaining, diffMinutes).
  assert.match(source, /const ALLOCATION_CHUNK_MINUTES = 120/,
    "el chunk de asignación es 120 minutos, 4× más grande que 30");
});

test("PlannerCore devuelve el mejor plan completo si vence el presupuesto en una estrategia posterior", async () => {
  const core = loadPlannerCore();
  let nowCalls = 0;
  const operations = Array.from({ length: 5 }, (_, index) => ({
    id: `op-${index + 1}`,
    ot: String(index + 1),
    secuencia: 1,
    ct: "100",
    descripcion: "CORTE",
    estatus: "PLAN",
    tiempoProd: 1,
  }));

  const result = await core.schedulePlan({
    selectedOts: operations.map((op) => op.ot),
    operations,
    workOrders: operations.map((op) => ({ ot: op.ot })),
    matrix: { "100::CORTE": ["OP 1"] },
    configuredCapabilities: ["100::CORTE"],
    operators: ["OP 1"],
    settings: { optimizationPasses: 4, flowBalancedEnabled: false },
    workSchedule: {},
  }, {
    planStart: "2026-07-13",
    horizonDays: 5,
    executionTime: "2026-07-13T07:00:00",
    collectStats: true,
    timeBudgetMs: 1000,
    nowMs: () => {
      nowCalls += 1;
      return nowCalls < 300 ? 0 : 2000;
    },
  });

  assert.equal(result.lastSchedule.performance.aborted, true);
  assert.equal(result.lastSchedule.performance.reason, "TIME_BUDGET_EXCEEDED");
  assert.equal(result.lastSchedule.optimization.selectedStrategy, "balanced");
  assert.deepEqual(
    structuredClone(result.lastSchedule.optimization.strategiesEvaluated.map((item) => `${item.strategy}:${item.aborted}`)),
    ["balanced:false", "finish:true"],
  );
  assert.equal(result.lastSchedule.scheduled, 5);
  assert.equal(result.lastSchedule.unscheduled, 0);
});

test("el progreso de programacion nunca supera el total entre estrategias (no acumula)", async () => {
  const core = loadPlannerCore();
  const operations = [];
  for (let index = 1; index <= 120; index += 1) {
    operations.push({ id: `op-${index}`, ot: String(index), secuencia: 1, ct: "100", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 60 });
  }
  const events = [];
  const result = await core.schedulePlan({
    selectedOts: operations.map((op) => op.ot),
    lockedOts: [],
    operations,
    workOrders: operations.map((op) => ({ ot: op.ot })),
    matrix: { "100::CORTE": ["OP 1"] },
    configuredCapabilities: ["100::CORTE"],
    operators: ["OP 1"],
    settings: { optimizationPasses: 4 },
    workSchedule: {},
  }, {
    planStart: "2026-07-13",
    horizonDays: 5,
    executionTime: "2026-07-13T07:00:00",
    collectStats: true,
    timeBudgetMs: 300000,
    progressEveryMs: 0,
    onProgress: (event) => events.push(event),
  });

  assert.ok(events.length > 0, "debe emitir eventos de progreso");
  for (const event of events) {
    assert.ok(event.scheduled <= event.total, `scheduled ${event.scheduled} no debe superar total ${event.total} en ${event.phase}`);
  }
const last = events[events.length - 1];
  assert.equal(last.total, 120);
  assert.equal(last.percent, undefined);
  assert.equal(result.lastSchedule.performance.stats.strategiesStarted, 2);
  assert.deepEqual(structuredClone(result.lastSchedule.optimization.strategySkips), [
    { strategy: "load", reason: "COMPLETE_PLAN_FOUND" },
  ]);
});

test("completeAll no corta la colocacion por presupuesto de tiempo y completa todas", async () => {
  const core = loadPlannerCore();
  const operations = Array.from({ length: 40 }, (_, index) => ({
    id: `op-${index + 1}`,
    ot: String(index + 1),
    secuencia: 1,
    ct: "100",
    descripcion: "CORTE",
    estatus: "PLAN",
    tiempoProd: 1,
  }));
  let now = 0;
  const result = await core.schedulePlan({
    selectedOts: operations.map((op) => op.ot),
    operations,
    workOrders: operations.map((op) => ({ ot: op.ot })),
    matrix: { "100::CORTE": ["OP 1"] },
    configuredCapabilities: ["100::CORTE"],
    operators: ["OP 1"],
    settings: { optimizationPasses: 4, flowBalancedEnabled: false },
    workSchedule: {},
  }, {
    planStart: "2026-07-13",
    horizonDays: 5,
    executionTime: "2026-07-13T07:00:00",
    collectStats: true,
    completeAll: true,
    timeBudgetMs: 1,
    nowMs: () => { now += 1; return now; },
  });

  assert.equal(result.lastSchedule.scheduled, 40, "debe programar todas");
  assert.equal(result.lastSchedule.unscheduled, 0, "ninguna debe quedar sin hueco por presupuesto");
  assert.equal(result.lastSchedule.performance.aborted, false, "no debe abortar por presupuesto");
  assert.equal(result.lastSchedule.performance.stats.strategiesStarted, 1, "debe detenerse en la primera estrategia completa");
});

test("completeAll no aborta por presupuesto aunque el reloj real se dispare", async () => {
  const core = loadPlannerCore();
  const operations = Array.from({ length: 40 }, (_, index) => ({
    id: `op-${index + 1}`,
    ot: String(index + 1),
    secuencia: 1,
    ct: "100",
    descripcion: "CORTE",
    estatus: "PLAN",
    tiempoProd: 1,
  }));
  // El presupuesto se mide con max(reloj falso, reloj real), asi que en una maquina lenta el
  // reloj real basta para rebasarlo. completeAll no debe abortar nunca por eso.
  const realNow = core.VmDate.now;
  let wall = 1_000_000;
  core.VmDate.now = () => { wall += 5000; return wall; };
  try {
    const result = await core.schedulePlan({
      selectedOts: operations.map((op) => op.ot),
      operations,
      workOrders: operations.map((op) => ({ ot: op.ot })),
      matrix: { "100::CORTE": ["OP 1"] },
      configuredCapabilities: ["100::CORTE"],
      operators: ["OP 1"],
      settings: { optimizationPasses: 4, flowBalancedEnabled: false },
      workSchedule: {},
    }, {
      planStart: "2026-07-13",
      horizonDays: 5,
      executionTime: "2026-07-13T07:00:00",
      collectStats: true,
      completeAll: true,
      timeBudgetMs: 1,
    });

    assert.equal(result.lastSchedule.scheduled, 40, "debe programar todas");
    assert.equal(result.lastSchedule.unscheduled, 0);
    assert.equal(result.lastSchedule.performance.aborted, false, "completeAll no aborta por tiempo, real o simulado");
    assert.notEqual(result.lastSchedule.performance.reason, "TIME_BUDGET_EXCEEDED");
  } finally {
    core.VmDate.now = realNow;
  }
});

test("sin completeAll el presupuesto de tiempo si puede abortar y lo dice", async () => {
  const core = loadPlannerCore();
  const operations = Array.from({ length: 40 }, (_, index) => ({
    id: `op-${index + 1}`,
    ot: String(index + 1),
    secuencia: 1,
    ct: "100",
    descripcion: "CORTE",
    estatus: "PLAN",
    tiempoProd: 1,
  }));
  const realNow = core.VmDate.now;
  let wall = 2_000_000;
  core.VmDate.now = () => { wall += 5000; return wall; };
  try {
    const result = await core.schedulePlan({
      selectedOts: operations.map((op) => op.ot),
      operations,
      workOrders: operations.map((op) => ({ ot: op.ot })),
      matrix: { "100::CORTE": ["OP 1"] },
      configuredCapabilities: ["100::CORTE"],
      operators: ["OP 1"],
      settings: { optimizationPasses: 4, flowBalancedEnabled: false },
      workSchedule: {},
    }, {
      planStart: "2026-07-13",
      horizonDays: 5,
      executionTime: "2026-07-13T07:00:00",
      collectStats: true,
      timeBudgetMs: 1,
    });

    assert.equal(result.lastSchedule.performance.aborted, true, "sin completeAll el presupuesto sigue mandando");
    assert.equal(result.lastSchedule.performance.reason, "TIME_BUDGET_EXCEEDED");
  } finally {
    core.VmDate.now = realNow;
  }
});

test("la primera operacion respeta el orden de selectedOts sobre la prioridad calculada", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["200", "100"],
    operations: [
      { id: "op-100", ot: "100", secuencia: 1, ct: "100", descripcion: "CORTE", estatus: "PLAN", prioridad: 1, tiempoProd: 30 },
      { id: "op-200", ot: "200", secuencia: 1, ct: "100", descripcion: "CORTE", estatus: "PLAN", prioridad: 9, tiempoProd: 30 },
    ],
    workOrders: [{ ot: "100" }, { ot: "200" }],
    matrix: { "100::CORTE": ["OP 1"] },
    configuredCapabilities: ["100::CORTE"],
    operators: ["OP 1"],
    settings: { optimizationPasses: 1, flowBalancedEnabled: false },
    workSchedule: {},
  }, {
    planStart: "2026-07-13",
    horizonDays: 5,
    executionTime: "2026-07-13T07:00:00",
    respectPlanStart: true,
    fastQualityMode: true,
  });

  const op200 = result.operations.find((op) => op.id === "op-200");
  const op100 = result.operations.find((op) => op.id === "op-100");
  assert.equal(op200.fechaInicio, "2026-07-13");
  assert.equal(op200.horaInicio, "07:00");
  assert.equal(op100.horaInicio, "07:30");
});

test("las sucesoras de una OT ya iniciada pueden compactarse antes de abrir una OT posterior", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100", "200"],
    operations: [
      { id: "op-100-1", ot: "100", secuencia: 1, ct: "100", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 10 },
      { id: "op-100-2", ot: "100", secuencia: 2, ct: "100", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 10 },
      { id: "op-200-1", ot: "200", secuencia: 1, ct: "100", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 10 },
    ],
    workOrders: [{ ot: "100" }, { ot: "200" }],
    matrix: { "100::CORTE": ["OP 1"] },
    configuredCapabilities: ["100::CORTE"],
    operators: ["OP 1"],
    settings: { optimizationPasses: 1, flowBalancedEnabled: false },
    workSchedule: {},
  }, {
    planStart: "2026-07-13",
    horizonDays: 5,
    executionTime: "2026-07-13T07:00:00",
    respectPlanStart: true,
    fastQualityMode: true,
  });

  const op1001 = result.operations.find((op) => op.id === "op-100-1");
  const op1002 = result.operations.find((op) => op.id === "op-100-2");
  const op2001 = result.operations.find((op) => op.id === "op-200-1");
  assert.equal(op1001.horaInicio, "07:00");
  assert.equal(op1002.horaInicio, "07:10");
  assert.equal(op2001.horaInicio, "07:20");
});

test("PlannerCore revisa presupuesto en loops internos del scheduler", async () => {
  assert.match(source, /function assertPlanningBudget\(performanceState, phase, context\)/);
  assert.match(source, /assertPlanningBudget\(performanceState, "main-loop", context\)/);
  assert.match(source, /assertPlanningBudget\(performanceState, "job-scan", context\)/);
  assert.match(source, /assertPlanningBudget\(context\.performanceState, "assignment-candidates", context\)/);
  assert.match(source, /checkPlanningBudget\(context\.performanceState, "slot-probes", context\)/);
  assert.match(source, /assertPlanningBudget\(context\.performanceState, "allocate-work", context\)/);
  assert.match(source, /assertPlanningBudget\(state\.__performanceState, "calendar-next-available"\)/);
  assert.match(source, /assertPlanningBudget\(context\.performanceState, "busy-conflict-scan", context\)/);
});

test("respeta el inicio del Gantt para una operacion existente aunque la ejecucion ocurra despues", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100"],
    operations: [
      {
        id: "op-1", ot: "100", secuencia: 1, ct: "100", descripcion: "CORTE",
        estatus: "PROGRAMADA", operador: "OP 1",
        fechaInicio: "2026-08-03", horaInicio: "07:00", fechaFin: "2026-08-03", horaFin: "08:00",
        tiempoProd: 60,
      },
    ],
    workOrders: [{ ot: "100" }],
    matrix: { "100::CORTE": ["OP 1"] },
    configuredCapabilities: ["100::CORTE"],
    operators: ["OP 1"],
    settings: { optimizationPasses: 1 },
    workSchedule: {},
  }, {
    planStart: "2026-08-03",
    horizonDays: 5,
    executionTime: "2026-08-13T10:30:00",
    respectPlanStart: true,
  });

  const operation = result.operations.find((item) => item.id === "op-1");
  assert.equal(result.planStart, "2026-08-03");
  assert.equal(operation.fechaInicio, "2026-08-03");
  assert.equal(operation.horaInicio, "07:00");
});

test("una operacion nueva de un dia FUTURO respeta el inicio del calendario (07:00) en vez de la hora de ejecucion", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100"],
    operations: [
      { id: "future-new", ot: "100", secuencia: 1, ct: "100", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 60 },
    ],
    workOrders: [{ ot: "100" }],
    matrix: { "100::CORTE": ["OP 1"] },
    configuredCapabilities: ["100::CORTE"],
    operators: ["OP 1"],
    settings: { optimizationPasses: 1 },
    workSchedule: {},
  }, {
    planStart: "2026-08-14",
    horizonDays: 5,
    executionTime: "2026-08-13T10:30:00",
    respectPlanStart: true,
  });

  const futureNew = result.operations.find((item) => item.id === "future-new");
  assert.equal(result.planStart, "2026-08-14");
  assert.deepEqual([futureNew.fechaInicio, futureNew.horaInicio], ["2026-08-14", "07:00"]);
});

test("una operacion nueva del MISMO dia de ejecucion no inicia antes de la hora actual", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100"],
    operations: [
      { id: "today-new", ot: "100", secuencia: 1, ct: "100", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 60 },
    ],
    workOrders: [{ ot: "100" }],
    matrix: { "100::CORTE": ["OP 1"] },
    configuredCapabilities: ["100::CORTE"],
    operators: ["OP 1"],
    settings: { optimizationPasses: 1 },
    workSchedule: {},
  }, {
    planStart: "2026-08-13",
    horizonDays: 5,
    executionTime: "2026-08-13T10:30:00",
    respectPlanStart: true,
  });

  const todayNew = result.operations.find((item) => item.id === "today-new");
  assert.equal(result.planStart, "2026-08-13");
  assert.ok(new Date(`${todayNew.fechaInicio}T${todayNew.horaInicio}:00`) >= new Date("2026-08-13T10:30:00"));
});

test("una OT nueva sin programacion previa respeta el calendario del planStart cuando no es el dia de ejecucion", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100"],
    operations: [
      { id: "op-1", ot: "100", secuencia: 1, ct: "100", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 60 },
    ],
    workOrders: [{ ot: "100" }],
    matrix: { "100::CORTE": ["OP 1"] },
    configuredCapabilities: ["100::CORTE"],
    operators: ["OP 1"],
    settings: { optimizationPasses: 1 },
    workSchedule: {},
  }, {
    planStart: "2026-08-03",
    horizonDays: 5,
    executionTime: "2026-08-13T10:30:00",
    respectPlanStart: true,
  });

  const operation = result.operations.find((item) => item.id === "op-1");
  assert.equal(result.planStart, "2026-08-03");
  assert.deepEqual([operation.fechaInicio, operation.horaInicio], ["2026-08-03", "07:00"]);
});

test("startFromExecutionTime arranca desde la hora de ejecucion aunque planStart sea futuro", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100"],
    operations: [
      { id: "op-1", ot: "100", secuencia: 1, ct: "100", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 60 },
    ],
    workOrders: [{ ot: "100" }],
    matrix: { "100::CORTE": ["OP 1"] },
    configuredCapabilities: ["100::CORTE"],
    operators: ["OP 1"],
    settings: { optimizationPasses: 1 },
    workSchedule: {},
  }, {
    planStart: "2026-08-17",
    horizonDays: 5,
    executionTime: "2026-08-13T10:30:00",
    startFromExecutionTime: true,
  });

  const operation = result.operations.find((item) => item.id === "op-1");
  assert.equal(result.planStart, "2026-08-17");
  assert.deepEqual([operation.fechaInicio, operation.horaInicio], ["2026-08-13", "10:30"]);
});

test("OT bloqueada con programa completo se fija y conserva su fecha aunque empiece antes del planStart (B)", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100", "200"],
    lockedOts: ["100"],
    operations: [
      {
        id: "fixed-before-gantt", ot: "100", secuencia: 1, ct: "100", descripcion: "CORTE",
        estatus: "PROGRAMADA", planStatus: "PENDIENTE", operador: "OP 1",
        fechaInicio: "2026-08-12", horaInicio: "15:00", fechaFin: "2026-08-13", horaFin: "08:00",
        tiempoProd: 60,
      },
      { id: "new-op", ot: "200", secuencia: 1, ct: "100", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 60 },
    ],
    workOrders: [{ ot: "100" }, { ot: "200" }],
    matrix: { "100::CORTE": ["OP 1"] },
    configuredCapabilities: ["100::CORTE"],
    operators: ["OP 1"],
    settings: { optimizationPasses: 1 },
    workSchedule: {},
  }, {
    planStart: "2026-08-13",
    horizonDays: 5,
    executionTime: "2026-08-13T10:30:00",
    respectPlanStart: true,
  });

  const fixed = result.operations.find((item) => item.id === "fixed-before-gantt");
  const newOp = result.operations.find((item) => item.id === "new-op");
  assert.equal(fixed.fechaInicio, "2026-08-12");
  assert.equal(fixed.horaInicio, "15:00");
  assert.equal(fixed.fechaFin, "2026-08-13");
  assert.equal(fixed.horaFin, "08:00");
  assert.equal(newOp.fechaInicio, "2026-08-13");
  assert.ok(new Date(`${newOp.fechaInicio}T${newOp.horaInicio}:00`) >= new Date("2026-08-13T10:30:00"));
});

test("OT bloqueada SIN operaciones programadas se reprograma y recibe fechas del motor", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100", "200"],
    lockedOts: ["100"],
    operations: [
      {
        id: "undated-locked", ot: "100", secuencia: 1, ct: "100", descripcion: "CORTE",
        estatus: "PLAN", planStatus: "PENDIENTE", tiempoProd: 60,
      },
      { id: "new-op", ot: "200", secuencia: 1, ct: "100", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 60 },
    ],
    workOrders: [{ ot: "100" }, { ot: "200" }],
    matrix: { "100::CORTE": ["OP 1"] },
    configuredCapabilities: ["100::CORTE"],
    operators: ["OP 1"],
    settings: { optimizationPasses: 1 },
    workSchedule: {},
  }, {
    planStart: "2026-08-13",
    horizonDays: 5,
    executionTime: "2026-08-13T10:30:00",
    respectPlanStart: true,
  });

  const scheduled = result.operations.find((item) => item.id === "undated-locked");
  assert.ok(scheduled, "la OT bloqueada sin programa debe conservarse en la salida");
  assert.ok(String(scheduled.fechaInicio || "").trim(), "debe recibir fechaInicio");
  assert.ok(String(scheduled.horaInicio || "").trim(), "debe recibir horaInicio");
  assert.ok(String(scheduled.fechaFin || "").trim(), "debe recibir fechaFin");
  assert.ok(String(scheduled.horaFin || "").trim(), "debe recibir horaFin");
  assert.ok(new Date(`${scheduled.fechaInicio}T${scheduled.horaInicio}:00`) >= new Date("2026-08-13T10:30:00"));
});

const ANCHOR_WORK_SCHEDULE = {
  MON: { enabled: true, start: "07:00", end: "17:00" },
  TUE: { enabled: true, start: "07:00", end: "17:00" },
  WED: { enabled: true, start: "07:00", end: "17:00" },
  THU: { enabled: true, start: "07:00", end: "17:00" },
  FRI: { enabled: true, start: "07:00", end: "17:00" },
  SAT: { enabled: false },
  SUN: { enabled: false },
};

const ANCHOR_PLAN_OPTIONS = {
  planStart: "2026-07-13",
  horizonDays: 7,
  executionTime: "2026-07-13T07:00:00",
  respectPlanStart: true,
};

function completedDayBlocker(id, ot, secuencia, ct, label, operator, day) {
  return {
    id, ot, secuencia, ct, descripcion: label, tipoInsercion: "OPERACION",
    estatus: "PROGRAMADA", planStatus: "PENDIENTE", operador: operator,
    fechaInicio: day, horaInicio: "07:00", fechaFin: day, horaFin: "17:00",
    tiempoProd: 600,
  };
}

function multiDayBlocker(id, ot, secuencia, ct, label, operator, startDay, endDay, minutes) {
  return {
    id, ot, secuencia, ct, descripcion: label, tipoInsercion: "OPERACION",
    estatus: "PROGRAMADA", planStatus: "PENDIENTE", operador: operator, prioridad: 1,
    fechaInicio: startDay, horaInicio: "07:00", fechaFin: endDay, horaFin: "17:00",
    tiempoProd: minutes,
  };
}

test("OPERACION anclada conserva su fecha cuando no hay hueco antes del ancla", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["50", "100"],
    operations: [
      multiDayBlocker("block-span", "50", 1, "100", "CORTE", "OP 1", "2026-07-13", "2026-07-16", 2400),
      {
        id: "anchored", ot: "100", secuencia: 1, ct: "100", descripcion: "CORTE",
        estatus: "PROGRAMADA", planStatus: "PENDIENTE", operador: "OP 1",
        fechaInicio: "2026-07-17", horaInicio: "07:00", fechaFin: "2026-07-17", horaFin: "17:00",
        tiempoProd: 600,
      },
    ],
    workOrders: [{ ot: "50" }, { ot: "100" }],
    matrix: { "100::CORTE": ["OP 1"] },
    configuredCapabilities: ["100::CORTE"],
    operators: ["OP 1"],
    settings: { optimizationPasses: 1, flowBalancedEnabled: false },
    workSchedule: ANCHOR_WORK_SCHEDULE,
  }, ANCHOR_PLAN_OPTIONS);

  const operation = result.operations.find((item) => item.id === "anchored");
  assert.equal(operation.fechaInicio, "2026-07-17");
  assert.equal(operation.horaInicio, "07:00");
  assert.equal(operation.operador, "OP 1");
});

test("OPERACION anclada se adelanta cuando hay hueco antes de su fecha ancla", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100"],
    operations: [
      {
        id: "anchored", ot: "100", secuencia: 1, ct: "100", descripcion: "CORTE",
        estatus: "PROGRAMADA", planStatus: "PENDIENTE", operador: "OP 1",
        fechaInicio: "2026-07-17", horaInicio: "07:00", fechaFin: "2026-07-17", horaFin: "17:00",
        tiempoProd: 600,
      },
    ],
    workOrders: [{ ot: "100" }],
    matrix: { "100::CORTE": ["OP 1"] },
    configuredCapabilities: ["100::CORTE"],
    operators: ["OP 1"],
    settings: { optimizationPasses: 1, flowBalancedEnabled: false },
    workSchedule: ANCHOR_WORK_SCHEDULE,
  }, ANCHOR_PLAN_OPTIONS);

  const operation = result.operations.find((item) => item.id === "anchored");
  assert.equal(operation.fechaInicio, "2026-07-13");
  assert.equal(operation.horaInicio, "07:00");
});

test("OPERACION puede tener ancla pero el orden de cola manda (RULE-ORD-001 actualizado 2026-12-23)", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100", "200"],
    operations: [
      {
        id: "new-op", ot: "100", secuencia: 1, ct: "100", descripcion: "CORTE",
        estatus: "PLAN", tiempoProd: 600,
      },
      {
        id: "anchored-op", ot: "200", secuencia: 1, ct: "100", descripcion: "CORTE",
        estatus: "PROGRAMADA", planStatus: "PENDIENTE", operador: "OP 1",
        fechaInicio: "2026-07-17", horaInicio: "07:00", fechaFin: "2026-07-17", horaFin: "17:00",
        tiempoProd: 600,
      },
    ],
    workOrders: [{ ot: "100" }, { ot: "200" }],
    matrix: { "100::CORTE": ["OP 1"] },
    configuredCapabilities: ["100::CORTE"],
    operators: ["OP 1"],
    settings: { optimizationPasses: 1, flowBalancedEnabled: false },
    workSchedule: ANCHOR_WORK_SCHEDULE,
  }, ANCHOR_PLAN_OPTIONS);

  // La OT 100 esta PRIMERO en selectedOts aunque sea nueva; la OT 200 es segunda aunque tenga ancla.
  // RULE-ORD-001 actualizado: el orden de cola manda incluso sobre anclas.
  const anchored = result.operations.find((item) => item.id === "anchored-op");
  const created = result.operations.find((item) => item.id === "new-op");
  // RULE-ORD-001: el orderIndex (posicion en selectedOts) manda siempre para primera operacion
  // OT 100 primero en cola -> arranca antes
  assert.equal(created.fechaInicio, "2026-07-13");
  // OT 200 segundo en cola -> arranca despues aunque tenga ancla
  assert.equal(anchored.fechaInicio, "2026-07-14");
});

test("OPERACION anclada conserva su operador previo si sigue disponible", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100"],
    operations: [
      {
        id: "anchored", ot: "100", secuencia: 1, ct: "100", descripcion: "CORTE",
        estatus: "PROGRAMADA", planStatus: "PENDIENTE", operador: "OP 2",
        fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "17:00",
        tiempoProd: 600,
      },
    ],
    workOrders: [{ ot: "100" }],
    matrix: { "100::CORTE": ["OP 1", "OP 2"] },
    configuredCapabilities: ["100::CORTE"],
    operators: ["OP 1", "OP 2"],
    settings: { optimizationPasses: 1, flowBalancedEnabled: false },
    workSchedule: ANCHOR_WORK_SCHEDULE,
  }, ANCHOR_PLAN_OPTIONS);

  const operation = result.operations.find((item) => item.id === "anchored");
  assert.equal(operation.operador, "OP 2");
  assert.equal(operation.fechaInicio, "2026-07-13");
});

test("OPERACION anclada cambia a un operador disponible si el previo ya no esta en la matriz", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100"],
    operations: [
      {
        id: "anchored", ot: "100", secuencia: 1, ct: "100", descripcion: "CORTE",
        estatus: "PROGRAMADA", planStatus: "PENDIENTE", operador: "OP 9",
        fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "17:00",
        tiempoProd: 600,
      },
    ],
    workOrders: [{ ot: "100" }],
    matrix: { "100::CORTE": ["OP 1"] },
    configuredCapabilities: ["100::CORTE"],
    operators: ["OP 1"],
    settings: { optimizationPasses: 1, flowBalancedEnabled: false },
    workSchedule: ANCHOR_WORK_SCHEDULE,
  }, ANCHOR_PLAN_OPTIONS);

  const operation = result.operations.find((item) => item.id === "anchored");
  assert.equal(operation.operador, "OP 1");
  assert.equal(operation.fechaInicio, "2026-07-13");
});

test("OPERACION anclada avanza con otro operador disponible si el previo esta ocupado en la ventana", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["50", "100"],
    operations: [
      completedDayBlocker("block-op2", "50", 1, "200", "SOLDA", "OP 2", "2026-07-13"),
      {
        id: "anchored", ot: "100", secuencia: 1, ct: "100", descripcion: "CORTE",
        estatus: "PROGRAMADA", planStatus: "PENDIENTE", operador: "OP 2",
        fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "17:00",
        tiempoProd: 600,
      },
    ],
    workOrders: [{ ot: "50" }, { ot: "100" }],
    matrix: { "100::CORTE": ["OP 1", "OP 2"], "200::SOLDA": ["OP 2"] },
    configuredCapabilities: ["100::CORTE", "200::SOLDA"],
    operators: ["OP 1", "OP 2"],
    settings: { optimizationPasses: 1, flowBalancedEnabled: false },
    workSchedule: ANCHOR_WORK_SCHEDULE,
  }, ANCHOR_PLAN_OPTIONS);

  const operation = result.operations.find((item) => item.id === "anchored");
  assert.equal(operation.operador, "OP 1");
  assert.equal(operation.fechaInicio, "2026-07-13");
});

test("OT no bloqueada con operacion pendiente programada antes del Gantt se replanea desde INICIO", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100"],
    lockedOts: [],
    operations: [
      {
        id: "movable-before-gantt", ot: "100", secuencia: 1, ct: "100", descripcion: "CORTE",
        estatus: "PROGRAMADA", planStatus: "PENDIENTE", operador: "OP 1", locked: true,
        fechaInicio: "2026-08-12", horaInicio: "15:00", fechaFin: "2026-08-12", horaFin: "16:00",
        tiempoProd: 60,
      },
    ],
    workOrders: [{ ot: "100" }],
    matrix: { "100::CORTE": ["OP 1"] },
    configuredCapabilities: ["100::CORTE"],
    operators: ["OP 1"],
    settings: { optimizationPasses: 1 },
    workSchedule: {},
  }, {
    planStart: "2026-08-13",
    horizonDays: 5,
    executionTime: "2026-08-13T10:30:00",
    respectPlanStart: true,
  });

  const operation = result.operations.find((item) => item.id === "movable-before-gantt");
  assert.equal(operation.fechaInicio, "2026-08-13");
  assert.equal(operation.horaInicio, "07:00");
  assert.equal(operation.fechaFin, "2026-08-13");
  assert.equal(operation.horaFin, "08:00");
});

test("RULE-BAL-006: el operador de la operacion programada SIEMPRE sale de la MATRIZ, nunca del valor residual ('1' inexistente)", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100"],
    lockedOts: [],
    operations: [
      {
        id: "with-residual", ot: "100", secuencia: 1, ct: "100", descripcion: "CORTE",
        estatus: "PLAN", planStatus: "PENDIENTE", operador: "1",
        tiempoProd: 60,
      },
    ],
    workOrders: [{ ot: "100" }],
    matrix: { "100::CORTE": ["OP 1"] },
    configuredCapabilities: ["100::CORTE"],
    operators: ["OP 1"],
    settings: { optimizationPasses: 1 },
    workSchedule: {},
  }, {
    planStart: "2026-08-03",
    horizonDays: 5,
  });

  const operation = result.operations.find((item) => item.id === "with-residual");
  assert.equal(operation.operador, "OP 1");
  assert.notEqual(operation.operador, "1");
});

test("RULE-OT-017: OT no bloqueada borra la asignacion del borrador y recalcula con operador de la MATRIZ", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100"],
    lockedOts: [],
    operations: [
      {
        id: "dirty-draft", ot: "100", secuencia: 1, ct: "100", descripcion: "CORTE",
        estatus: "PROGRAMADA", planStatus: "PENDIENTE", operador: "1", locked: true,
        fechaInicio: "2026-08-12", horaInicio: "15:00", fechaFin: "2026-08-12", horaFin: "16:00",
        tiempoProd: 60,
      },
    ],
    workOrders: [{ ot: "100" }],
    matrix: { "100::CORTE": ["OP 1"] },
    configuredCapabilities: ["100::CORTE"],
    operators: ["OP 1"],
    settings: { optimizationPasses: 1 },
    workSchedule: {},
  }, {
    planStart: "2026-08-13",
    horizonDays: 5,
    executionTime: "2026-08-13T10:30:00",
    respectPlanStart: true,
  });

  const operation = result.operations.find((item) => item.id === "dirty-draft");
  assert.deepEqual([operation.fechaInicio, operation.horaInicio], ["2026-08-13", "07:00"]);
  assert.equal(operation.operador, "OP 1");
  assert.notEqual(operation.operador, "1");
});

test("RULE-BAL-006/RULE-OT-017: operador residual '1' y fechas viejas de OT no bloqueada se recalculan desde la MATRIZ", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100"],
    lockedOts: [],
    operations: [
      {
        id: "dirty", ot: "100", secuencia: 1, ct: "100", descripcion: "CORTE",
        estatus: "PROGRAMADA", planStatus: "PENDIENTE", operador: "1",
        fechaInicio: "2026-08-12", horaInicio: "15:00", fechaFin: "2026-08-12", horaFin: "16:00",
        tiempoProd: 60,
      },
    ],
    workOrders: [{ ot: "100" }],
    matrix: { "100::CORTE": ["OP 1"] },
    configuredCapabilities: ["100::CORTE"],
    operators: ["OP 1"],
    settings: { optimizationPasses: 1 },
    workSchedule: {},
  }, {
    planStart: "2026-08-13",
    horizonDays: 5,
    executionTime: "2026-08-13T07:00:00",
  });

  const operation = result.operations.find((item) => item.id === "dirty");
  assert.equal(operation.operador, "OP 1");
  assert.notEqual(operation.operador, "1");
  assert.equal(operation.fechaInicio, "2026-08-13");
  assert.equal(operation.horaInicio, "07:00");
});

test("RULE-OT-017/RULE-BAL-006: una operacion movible no bloqueada sin hueco (UNSCHEDULED) queda con operador SIN_OPERADOR y sin fechas heredadas", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100"],
    lockedOts: [],
    operations: [
      {
        id: "unsched-movable", ot: "100", secuencia: 1, ct: "100", descripcion: "CORTE",
        estatus: "PROGRAMADA", planStatus: "PENDIENTE", operador: "1", locked: true,
        fechaInicio: "2026-08-12", horaInicio: "15:00", fechaFin: "2026-08-12", horaFin: "16:00",
        tiempoProd: 60,
      },
    ],
    workOrders: [{ ot: "100" }],
    matrix: { "100::CORTE": [] },
    configuredCapabilities: ["100::CORTE"],
    operators: [],
    settings: { optimizationPasses: 1 },
    workSchedule: {},
  }, {
    planStart: "2026-08-13",
    horizonDays: 5,
    executionTime: "2026-08-13T07:00:00",
  });

  const operation = result.operations.find((item) => item.id === "unsched-movable");
  assert.equal(operation.operador, "SIN_OPERADOR");
  assert.equal(operation.fechaInicio, "");
  assert.equal(operation.horaInicio, "");
  assert.equal(operation.fechaFin, "");
  assert.equal(operation.horaFin, "");
});

test("B: una OT bloqueada con programa completo permanece fija al regenerar", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100"],
    lockedOts: ["100"],
    operations: [
      {
        id: "locked-op", ot: "100", secuencia: 1, ct: "100", descripcion: "CORTE",
        estatus: "PROGRAMADA", planStatus: "PENDIENTE", operador: "OP 1",
        fechaInicio: "2026-08-12", horaInicio: "15:00", fechaFin: "2026-08-12", horaFin: "16:00",
        tiempoProd: 60,
      },
    ],
    workOrders: [{ ot: "100" }],
    matrix: { "100::CORTE": ["OP 1"] },
    configuredCapabilities: ["100::CORTE"],
    operators: ["OP 1"],
    settings: { optimizationPasses: 1 },
    workSchedule: {},
  }, {
    planStart: "2026-08-13",
    horizonDays: 5,
    executionTime: "2026-08-13T07:00:00",
  });

  const operation = result.operations.find((item) => item.id === "locked-op");
  assert.equal(operation.operador, "OP 1");
  assert.deepEqual([operation.fechaInicio, operation.horaInicio], ["2026-08-12", "15:00"]);
  assert.deepEqual([operation.fechaFin, operation.horaFin], ["2026-08-12", "16:00"]);
});

test("B: isLockedFixedOperation exige candado, programa completo, no completada y no cambio generado", async () => {
  const core = loadPlannerCore();
  const state = { lockedOts: [100] };
  const base = {
    ot: "100", secuencia: 1, estatus: "PLAN", planStatus: "PENDIENTE",
    fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "08:00",
  };
  assert.equal(core.isLockedFixedOperation(state, base), true);
  assert.equal(core.isLockedFixedOperation(state, { ...base, horaFin: "" }), false, "sin programa completo no fija");
  assert.equal(core.isLockedFixedOperation(state, { ...base, planStatus: "COMPLETADA_PLAN" }), false, "la completada no es fijada por candado");
  assert.equal(core.isLockedFixedOperation(state, { ...base, tipoInsercion: "CAMBIO_HERRAMENTAL" }), false, "el cambio de herramental no se fija");
  assert.equal(core.isLockedFixedOperation(state, { ...base, generatedBy: "PLANNER_CORE_V2" }), false, "el generado por el planner no se fija");
  assert.equal(core.isLockedFixedOperation(state, { ...base, ot: "200" }), false, "sin candado no fija");
});

test("A+B juntas: la fijada por candado si es predecesora y la completada no", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["300", "400"],
    lockedOts: ["300"],
    operations: [
      { id: "locked-pred", ot: "300", secuencia: 1, ct: "100", descripcion: "CORTE", estatus: "PLAN", planStatus: "PENDIENTE", operador: "OP 1", tiempoProd: 120, fechaInicio: "2026-07-17", horaInicio: "16:00", fechaFin: "2026-07-20", horaFin: "08:00" },
      { id: "locked-succ", ot: "300", secuencia: 2, ct: "300", descripcion: "EMPAQUE", estatus: "PLAN", tiempoProd: 20 },
      { id: "completed-pred", ot: "400", secuencia: 1, ct: "100", descripcion: "CORTE", estatus: "PLAN", planStatus: "COMPLETADA_PLAN", operador: "OP 1", tiempoProd: 120, fechaInicio: "2026-07-17", horaInicio: "16:00", fechaFin: "2026-07-20", horaFin: "08:00" },
      { id: "completed-succ", ot: "400", secuencia: 2, ct: "300", descripcion: "EMPAQUE", estatus: "PLAN", tiempoProd: 20 },
    ],
    workOrders: [{ ot: "300" }, { ot: "400" }],
    matrix: { "100::CORTE": ["OP 1"], "300::EMPAQUE": ["OP 2"] },
    configuredCapabilities: ["100::CORTE", "300::EMPAQUE"],
    operators: ["OP 1", "OP 2"],
    settings: { optimizationPasses: 1 },
    workSchedule: {},
  }, {
    planStart: "2026-07-17",
    horizonDays: 5,
    executionTime: "2026-07-17T07:00:00",
  });

  const lockedPred = result.operations.find((op) => op.id === "locked-pred");
  const lockedSucc = result.operations.find((op) => op.id === "locked-succ");
  const completedSucc = result.operations.find((op) => op.id === "completed-succ");
  assert.deepEqual([lockedPred.fechaInicio, lockedPred.horaInicio], ["2026-07-17", "16:00"], "la fijada conserva su programa");
  assert.deepEqual([lockedSucc.fechaInicio, lockedSucc.horaInicio], ["2026-07-20", "08:00"], "la sucesora de la fijada espera su fin (B)");
  assert.deepEqual([completedSucc.fechaInicio, completedSucc.horaInicio], ["2026-07-17", "07:00"], "la sucesora de la completada no la espera (A)");
});

test("B: una fijada cuyo fin ya paso no bloquea capacidad futura", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100", "200"],
    lockedOts: ["100"],
    operations: [
      { id: "past-locked", ot: "100", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", planStatus: "PENDIENTE", operador: "OP 1", tiempoProd: 60, fechaInicio: "2026-07-06", horaInicio: "07:00", fechaFin: "2026-07-06", horaFin: "08:00" },
      { id: "future-movable", ot: "200", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 30 },
    ],
    workOrders: [{ ot: "100" }, { ot: "200" }],
    matrix: { "CORTE::CORTE": ["OP 1"] },
    configuredCapabilities: ["CORTE::CORTE"],
    operators: ["OP 1"],
    settings: { optimizationPasses: 1 },
    workSchedule: {},
  }, {
    planStart: "2026-07-13",
    horizonDays: 5,
    executionTime: "2026-07-13T07:00:00",
  });

  const pastLocked = result.operations.find((op) => op.id === "past-locked");
  const future = result.operations.find((op) => op.id === "future-movable");
  assert.deepEqual([pastLocked.fechaInicio, pastLocked.horaInicio, pastLocked.fechaFin, pastLocked.horaFin], ["2026-07-06", "07:00", "2026-07-06", "08:00"], "la fijada en el pasado conserva su fecha");
  assert.deepEqual([future.fechaInicio, future.horaInicio], ["2026-07-13", "07:00"], "la movible arranca en la ventana sin esperar a la fijada pasada");
});

test("B: la maquina de una fijada por candado queda ocupada para cualquier operador", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100", "200"],
    lockedOts: ["100"],
    operations: [
      { id: "locked-machine", ot: "100", secuencia: 1, ct: "5459", descripcion: "DOBLEZ DE TUBERIA", tipoInsercion: "OPERACION", estatus: "PLAN", planStatus: "PENDIENTE", operador: "DOBLADOR 1", maquina: "113", herramental: "H1", kitHerramental: "K1", tiempoProd: 120, fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "09:00" },
      { id: "movable-machine", ot: "200", secuencia: 1, ct: "5459", descripcion: "DOBLEZ DE TUBERIA", tipoInsercion: "OPERACION", estatus: "PLAN", maquina: "113", herramental: "H1", kitHerramental: "K1", tiempoProd: 30 },
    ],
    workOrders: [{ ot: "100" }, { ot: "200" }],
    matrix: { "5459::DOBLEZ_DE_TUBERIA": ["DOBLADOR 1", "DOBLADOR 2"], "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL": ["AJUSTADOR"] },
    configuredCapabilities: ["5459::DOBLEZ_DE_TUBERIA", "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL"],
    operators: ["DOBLADOR 1", "DOBLADOR 2", "AJUSTADOR"],
    settings: { optimizationPasses: 1 },
    workSchedule: {},
  }, {
    planStart: "2026-07-13",
    horizonDays: 5,
    executionTime: "2026-07-13T07:00:00",
  });

  const locked = result.operations.find((op) => op.id === "locked-machine");
  const movable = result.operations.find((op) => op.id === "movable-machine");
  assert.deepEqual([locked.fechaInicio, locked.horaInicio, locked.horaFin], ["2026-07-13", "07:00", "09:00"], "la fijada conserva su programa");
  assert.deepEqual([movable.fechaInicio, movable.horaInicio], ["2026-07-13", "09:00"], "la movible espera a que la maquina se libere aunque otro operador este libre");
});

test("B: un cambio de herramental generado en una OT bloqueada no se fija y no reserva", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["200"],
    lockedOts: ["200"],
    operations: [
      { id: "old-change-locked", ot: "200", secuencia: 0, ct: "TOOL_CHANGE", descripcion: "CAMBIO DE HERRAMENTAL", tipoInsercion: "CAMBIO_HERRAMENTAL", estatus: "PLAN", planStatus: "PENDIENTE", generatedBy: "PLANNER_CORE_V2", locked: true, operador: "AJUSTADOR", maquina: "M1", fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "09:00", tiempoSetup: 120 },
      { id: "selected", ot: "200", secuencia: 1, ct: "AJUSTE", descripcion: "AJUSTE", tipoInsercion: "OPERACION", estatus: "PLAN", operador: "AJUSTADOR", tiempoSetup: 0, tiempoProd: 20 },
    ],
    workOrders: [{ ot: "200" }],
    matrix: { AJUSTE: ["AJUSTADOR"] }, operators: ["AJUSTADOR"],
    settings: { optimizationPasses: 1 }, workSchedule: {},
  }, { planStart: "2026-07-13", horizonDays: 5, executionTime: "2026-07-13T07:00:00" });

  const selected = result.operations.find((item) => item.id === "selected");
  assert.equal(result.operations.some((item) => item.id === "old-change-locked"), false, "el cambio generado se descarta, no se fija por el candado");
  assert.deepEqual([selected.fechaInicio, selected.horaInicio], ["2026-07-13", "07:00"]);
});

test("RULE-OT-017: una operacion completada o historica se conserva intacta", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100"],
    lockedOts: [],
    operations: [
      {
        id: "completed-op", ot: "100", secuencia: 1, ct: "100", descripcion: "CORTE",
        estatus: "PROGRAMADA", planStatus: "COMPLETADA_PLAN", operador: "OP 1",
        fechaInicio: "2026-08-12", horaInicio: "09:00", fechaFin: "2026-08-12", horaFin: "10:00",
        tiempoProd: 60,
      },
      {
        id: "historical-op", ot: "100", secuencia: 2, ct: "200", descripcion: "SOLDA",
        estatus: "PROGRAMADA", planStatus: "PUBLICADO", historical: true, operador: "OP 2",
        fechaInicio: "2026-08-12", horaInicio: "11:00", fechaFin: "2026-08-12", horaFin: "12:00",
        tiempoProd: 60,
      },
    ],
    workOrders: [{ ot: "100" }],
    matrix: { "100::CORTE": ["OP 1"], "200::SOLDA": ["OP 2"] },
    configuredCapabilities: ["100::CORTE", "200::SOLDA"],
    operators: ["OP 1", "OP 2"],
    settings: { optimizationPasses: 1 },
    workSchedule: {},
  }, {
    planStart: "2026-08-13",
    horizonDays: 5,
    executionTime: "2026-08-13T07:00:00",
  });

  const completed = result.operations.find((item) => item.id === "completed-op");
  const historical = result.operations.find((item) => item.id === "historical-op");
  assert.equal(completed.operador, "OP 1");
  assert.deepEqual([completed.fechaInicio, completed.horaInicio], ["2026-08-12", "09:00"]);
  assert.equal(historical.operador, "OP 2");
  assert.deepEqual([historical.fechaInicio, historical.horaInicio], ["2026-08-12", "11:00"]);
});

test("una operacion nueva en una OT existente no inicia antes de la hora actual aunque su predecesora quede en el pasado", async () => {
  const core = loadPlannerCore();
  const baseSnapshot = {
    selectedOts: ["100"],
    operations: [
      { ot: "100", secuencia: 1, ct: "100", fechaInicio: "2026-08-12", horaInicio: "07:00", fechaFin: "2026-08-12", horaFin: "08:00" },
    ],
  };
  const result = await core.schedulePlan({
    selectedOts: ["100"],
    operations: [
      {
        id: "existing-1", ot: "100", secuencia: 1, ct: "100", descripcion: "CORTE",
        estatus: "PROGRAMADA", operador: "OP 1",
        fechaInicio: "2026-08-12", horaInicio: "07:00", fechaFin: "2026-08-12", horaFin: "08:00",
        tiempoProd: 60,
      },
      { id: "new-2", ot: "100", secuencia: 2, ct: "200", descripcion: "SOLDA", estatus: "PLAN", tiempoProd: 60 },
    ],
    workOrders: [{ ot: "100" }],
    matrix: { "100::CORTE": ["OP 1"], "200::SOLDA": ["OP 1"] },
    configuredCapabilities: ["100::CORTE", "200::SOLDA"],
    operators: ["OP 1"],
    settings: { optimizationPasses: 1 },
    workSchedule: {},
  }, {
    planStart: "2026-08-13",
    horizonDays: 5,
    executionTime: "2026-08-13T10:30:00",
    respectPlanStart: true,
    baseSnapshot,
  });

  const existing = result.operations.find((item) => item.id === "existing-1");
  const added = result.operations.find((item) => item.id === "new-2");
  assert.equal(existing.fechaInicio, "2026-08-13");
  assert.equal(existing.horaInicio, "07:00");
  assert.ok(new Date(`${added.fechaInicio}T${added.horaInicio}:00`) >= new Date("2026-08-13T10:30:00"));
  assert.ok(new Date(`${added.fechaInicio}T${added.horaInicio}:00`) >= new Date(`${existing.fechaFin}T${existing.horaFin}:00`));
});

test("una OT existente programada conserva su ancla aunque la ejecucion ocurra despues", async () => {
  const core = loadPlannerCore();
  const baseSnapshot = {
    selectedOts: ["100"],
    operations: [
      { ot: "100", secuencia: 1, ct: "100", fechaInicio: "2026-08-12", horaInicio: "07:00", fechaFin: "2026-08-12", horaFin: "08:00" },
    ],
  };
  const result = await core.schedulePlan({
    selectedOts: ["100"],
    operations: [
      {
        id: "op-1", ot: "100", secuencia: 1, ct: "100", descripcion: "CORTE",
        estatus: "PROGRAMADA", operador: "OP 1",
        fechaInicio: "2026-08-12", horaInicio: "07:00", fechaFin: "2026-08-12", horaFin: "08:00",
        tiempoProd: 60,
      },
    ],
    workOrders: [{ ot: "100" }],
    matrix: { "100::CORTE": ["OP 1"] },
    configuredCapabilities: ["100::CORTE"],
    operators: ["OP 1"],
    settings: { optimizationPasses: 1 },
    workSchedule: {},
  }, {
    planStart: "2026-08-13",
    horizonDays: 5,
    executionTime: "2026-08-13T10:30:00",
    respectPlanStart: true,
    baseSnapshot,
  });

  const operation = result.operations.find((item) => item.id === "op-1");
  assert.equal(operation.fechaInicio, "2026-08-13");
  assert.equal(operation.horaInicio, "07:00");
});

test("una operacion existente en la base no se bloquea por la hora actual y conserva su secuencia", async () => {
  const core = loadPlannerCore();
  const baseSnapshot = {
    selectedOts: ["100"],
    operations: [
      { ot: "100", secuencia: 1, ct: "100", fechaInicio: "2026-08-12", horaInicio: "07:00", fechaFin: "2026-08-12", horaFin: "08:00" },
      { ot: "100", secuencia: 2, ct: "200", fechaInicio: "2026-08-12", horaInicio: "08:00", fechaFin: "2026-08-12", horaFin: "09:00" },
    ],
  };
  const result = await core.schedulePlan({
    selectedOts: ["100"],
    operations: [
      {
        id: "existing-1", ot: "100", secuencia: 1, ct: "100", descripcion: "CORTE",
        estatus: "PROGRAMADA", operador: "OP 1",
        fechaInicio: "2026-08-12", horaInicio: "07:00", fechaFin: "2026-08-12", horaFin: "08:00",
        tiempoProd: 60,
      },
      {
        id: "existing-2", ot: "100", secuencia: 2, ct: "200", descripcion: "SOLDA",
        estatus: "PROGRAMADA", operador: "OP 1",
        fechaInicio: "2026-08-12", horaInicio: "08:00", fechaFin: "2026-08-12", horaFin: "09:00",
        tiempoProd: 60,
      },
    ],
    workOrders: [{ ot: "100" }],
    matrix: { "100::CORTE": ["OP 1"], "200::SOLDA": ["OP 1"] },
    configuredCapabilities: ["100::CORTE", "200::SOLDA"],
    operators: ["OP 1"],
    settings: { optimizationPasses: 1 },
    workSchedule: {},
  }, {
    planStart: "2026-08-13",
    horizonDays: 5,
    executionTime: "2026-08-13T10:30:00",
    respectPlanStart: true,
    baseSnapshot,
  });

  const first = result.operations.find((item) => item.id === "existing-1");
  const second = result.operations.find((item) => item.id === "existing-2");
  assert.equal(first.horaInicio, "07:00");
  assert.equal(second.horaInicio, "08:00");
});

test("una operacion excluida no se agenda, bloquea recursos ni genera errores de configuracion", async () => {
  const core = loadPlannerCore();
  const excluded = {
    id: "excluded", ot: "100", secuencia: 1, ct: "999", descripcion: "SIN CONFIGURAR",
    estatus: "PLAN", operador: "OP 1", tiempoProd: 120,
  };
  const excludedBlocker = {
    id: "excluded-blocker", ot: "101", secuencia: 1, ct: "999", descripcion: "SIN CONFIGURAR",
    estatus: "PLAN", locked: true, operador: "OP 1", tiempoProd: 120,
    fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "09:00",
  };
  const included = {
    id: "included", ot: "200", secuencia: 1, ct: "100", descripcion: "CORTE",
    estatus: "PLAN", operador: "OP 1", tiempoProd: 20,
  };
  const state = {
    excludedCapabilities: ["999::SIN_CONFIGURAR"],
    selectedOts: ["100", "101", "200"],
    operations: [excluded, excludedBlocker, included],
    workOrders: [{ ot: "100" }, { ot: "101" }, { ot: "200" }],
    matrix: { "100::CORTE": ["OP 1"] },
    configuredCapabilities: ["100::CORTE"],
    operators: ["OP 1"],
    settings: { optimizationPasses: 1 },
    workSchedule: {},
  };

  assert.deepEqual([...core.planningConfigurationIssues(state, state.operations)], []);
  const result = await core.schedulePlan(state, {
    planStart: "2026-07-13",
    horizonDays: 5,
    executionTime: "2026-07-13T07:00:00",
  });
  const excludedResult = result.operations.find((operation) => operation.id === "excluded");
  const includedResult = result.operations.find((operation) => operation.id === "included");
  assert.equal(excludedResult.fechaInicio, undefined);
  assert.equal(excludedResult.operador, "OP 1");
  assert.equal(includedResult.horaInicio, "07:00");
  assert.equal(result.lastSchedule.scheduled, 1);
  assert.equal(result.lastSchedule.unscheduled, 0);
  assert.equal(result.lastSchedule.diagnostics.some((item) => item.operationId === "excluded"), false);
});

test("al excluir una operacion intermedia la sucesora depende de la ultima incluida de la OT", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    excludedCapabilities: ["200::INSPECCION"],
    selectedOts: ["300"],
    operations: [
      { id: "first", ot: "300", secuencia: 1, ct: "100", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 60 },
      { id: "middle", ot: "300", secuencia: 2, ct: "200", descripcion: "INSPECCION", estatus: "PLAN", tiempoProd: 30 },
      { id: "last", ot: "300", secuencia: 3, ct: "300", descripcion: "EMPAQUE", estatus: "PLAN", tiempoProd: 20 },
    ],
    workOrders: [{ ot: "300" }],
    matrix: { "100::CORTE": ["OP 1"], "300::EMPAQUE": ["OP 2"] },
    configuredCapabilities: ["100::CORTE", "300::EMPAQUE"],
    operators: ["OP 1", "OP 2"],
    settings: { optimizationPasses: 1 },
    workSchedule: {},
  }, {
    planStart: "2026-07-13",
    horizonDays: 5,
    executionTime: "2026-07-13T07:00:00",
  });
  const first = result.operations.find((operation) => operation.id === "first");
  const middle = result.operations.find((operation) => operation.id === "middle");
  const last = result.operations.find((operation) => operation.id === "last");

  assert.equal(middle.fechaInicio, undefined);
  assert.ok(last.fechaInicio, JSON.stringify(result.lastSchedule.diagnostics));
  assert.ok(
    new Date(`${last.fechaInicio}T${last.horaInicio}:00`) >= new Date(`${first.fechaFin}T${first.horaFin}:00`),
  );
});

test("una sucesora de una completada no respeta el fin de su predecesora (A)", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    excludedCapabilities: ["200::INSPECCION"],
    selectedOts: ["300"],
    operations: [
      {
        id: "fixed", ot: "300", secuencia: 1, ct: "100", descripcion: "CORTE", estatus: "PLAN",
        planStatus: "COMPLETADA_PLAN", locked: true, operador: "OP 1", tiempoProd: 120,
        fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "09:00",
      },
      { id: "middle", ot: "300", secuencia: 2, ct: "200", descripcion: "INSPECCION", estatus: "PLAN", tiempoProd: 30 },
      { id: "last", ot: "300", secuencia: 3, ct: "300", descripcion: "EMPAQUE", estatus: "PLAN", tiempoProd: 20 },
    ],
    workOrders: [{ ot: "300" }],
    matrix: { "100::CORTE": ["OP 1"], "300::EMPAQUE": ["OP 2"] },
    configuredCapabilities: ["100::CORTE", "300::EMPAQUE"],
    operators: ["OP 1", "OP 2"],
    settings: { optimizationPasses: 1 },
    workSchedule: {},
  }, {
    planStart: "2026-07-13",
    horizonDays: 5,
    executionTime: "2026-07-13T07:00:00",
  });
  const fixed = result.operations.find((operation) => operation.id === "fixed");
  const last = result.operations.find((operation) => operation.id === "last");

  assert.ok(last.fechaInicio, JSON.stringify(result.lastSchedule.diagnostics));
  assert.deepEqual(
    [last.fechaInicio, last.horaInicio],
    ["2026-07-13", "07:00"],
    "la sucesora arranca en la ventana: la completada no es predecesora (A)",
  );
  assert.deepEqual([fixed.fechaInicio, fixed.horaInicio], ["2026-07-13", "07:00"], "la completada conserva su registro");
});

test("una completada que cruza tiempo no laborable no limita a su sucesora (A)", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    excludedCapabilities: ["200::INSPECCION"],
    selectedOts: ["300"],
    operations: [
      {
        id: "fixed-weekend", ot: "300", secuencia: 1, ct: "100", descripcion: "CORTE", estatus: "PLAN",
        planStatus: "COMPLETADA_PLAN", locked: true, operador: "OP 1", tiempoProd: 120,
        fechaInicio: "2026-07-17", horaInicio: "16:00", fechaFin: "2026-07-20", horaFin: "08:00",
      },
      { id: "middle-weekend", ot: "300", secuencia: 2, ct: "200", descripcion: "INSPECCION", estatus: "PLAN", tiempoProd: 30 },
      { id: "last-weekend", ot: "300", secuencia: 3, ct: "300", descripcion: "EMPAQUE", estatus: "PLAN", tiempoProd: 20 },
    ],
    workOrders: [{ ot: "300" }],
    matrix: { "100::CORTE": ["OP 1"], "300::EMPAQUE": ["OP 2"] },
    configuredCapabilities: ["100::CORTE", "300::EMPAQUE"],
    operators: ["OP 1", "OP 2"],
    settings: { optimizationPasses: 1 },
    workSchedule: {},
  }, {
    planStart: "2026-07-17",
    horizonDays: 5,
    executionTime: "2026-07-17T07:00:00",
  });
  const last = result.operations.find((operation) => operation.id === "last-weekend");

  assert.deepEqual([last.fechaInicio, last.horaInicio], ["2026-07-17", "07:00"], "la sucesora ignora el fin de la completada y arranca en la ventana (A/R14)");
});

test("una completada con solapamiento parcial no limita el inicio de su sucesora al hito (A)", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    excludedCapabilities: ["200::INSPECCION"],
    selectedOts: ["300"],
    operations: [
      {
        id: "fixed-partial", ot: "300", secuencia: 1, ct: "100", descripcion: "CORTE", estatus: "PLAN",
        planStatus: "COMPLETADA_PLAN", locked: true, operador: "OP 1", tiempoProd: 120,
        fechaInicio: "2026-07-17", horaInicio: "16:00", fechaFin: "2026-07-20", horaFin: "08:00",
      },
      { id: "middle-partial", ot: "300", secuencia: 2, ct: "200", descripcion: "INSPECCION", estatus: "PLAN", tiempoProd: 30 },
      { id: "last-partial", ot: "300", secuencia: 3, ct: "300", descripcion: "EMPAQUE", estatus: "PLAN", tiempoProd: 20 },
    ],
    workOrders: [{ ot: "300" }],
    matrix: { "100::CORTE": ["OP 1"], "300::EMPAQUE": ["OP 2"] },
    configuredCapabilities: ["100::CORTE", "300::EMPAQUE"],
    operationRules: { "100::CORTE": { overlap: 0.5 } },
    operators: ["OP 1", "OP 2"],
    settings: { optimizationPasses: 1 },
    workSchedule: {},
  }, {
    planStart: "2026-07-17",
    horizonDays: 5,
    executionTime: "2026-07-17T07:00:00",
  });
  const last = result.operations.find((operation) => operation.id === "last-partial");

  assert.deepEqual([last.fechaInicio, last.horaInicio], ["2026-07-17", "07:00"], "la sucesora ignora el hito de la completada (A)");
});

test("una completada sin duracion productiva no limita a su sucesora (A)", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    excludedCapabilities: ["200::INSPECCION"],
    selectedOts: ["300"],
    operations: [
      {
        id: "fixed-no-duration", ot: "300", secuencia: 1, ct: "100", descripcion: "CORTE", estatus: "PLAN",
        planStatus: "COMPLETADA_PLAN", locked: true, operador: "OP 1",
        fechaInicio: "2026-07-17", horaInicio: "16:00", fechaFin: "2026-07-20", horaFin: "08:00",
      },
      { id: "middle-no-duration", ot: "300", secuencia: 2, ct: "200", descripcion: "INSPECCION", estatus: "PLAN", tiempoProd: 30 },
      { id: "last-no-duration", ot: "300", secuencia: 3, ct: "300", descripcion: "EMPAQUE", estatus: "PLAN", tiempoProd: 20 },
    ],
    workOrders: [{ ot: "300" }],
    matrix: { "100::CORTE": ["OP 1"], "300::EMPAQUE": ["OP 2"] },
    configuredCapabilities: ["100::CORTE", "300::EMPAQUE"],
    operationRules: { "100::CORTE": { overlap: 0.5 } },
    operators: ["OP 1", "OP 2"],
    settings: { optimizationPasses: 1 },
    workSchedule: {},
  }, {
    planStart: "2026-07-17",
    horizonDays: 5,
    executionTime: "2026-07-17T07:00:00",
  });
  const last = result.operations.find((operation) => operation.id === "last-no-duration");

  assert.deepEqual([last.fechaInicio, last.horaInicio], ["2026-07-17", "07:00"], "la sucesora ignora el fin declarado de la completada (A)");
});

test("una completada con hito parcial no retrasa a su sucesora (A)", async () => {
  const core = loadPlannerCore();
  const starts = await Promise.all([0.5, 1].map(async (overlap) => {
    const result = await core.schedulePlan({
      excludedCapabilities: ["200::INSPECCION"],
      selectedOts: ["300"],
      operations: [
        {
          id: `fixed-${overlap}`, ot: "300", secuencia: 1, ct: "100", descripcion: "CORTE", estatus: "PLAN",
          planStatus: "COMPLETADA_PLAN", locked: true, operador: "OP 1", tiempoProd: 180,
          fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "08:00",
        },
        { id: `middle-${overlap}`, ot: "300", secuencia: 2, ct: "200", descripcion: "INSPECCION", estatus: "PLAN", tiempoProd: 30 },
        { id: `last-${overlap}`, ot: "300", secuencia: 3, ct: "300", descripcion: "EMPAQUE", estatus: "PLAN", tiempoProd: 20 },
      ],
      workOrders: [{ ot: "300" }],
      matrix: { "100::CORTE": ["OP 1"], "300::EMPAQUE": ["OP 2"] },
      configuredCapabilities: ["100::CORTE", "300::EMPAQUE"],
      operationRules: { "100::CORTE": { overlap } },
      operators: ["OP 1", "OP 2"],
      settings: { optimizationPasses: 1 },
      workSchedule: {},
    }, {
      planStart: "2026-07-13",
      horizonDays: 5,
      executionTime: "2026-07-13T07:00:00",
    });
    const last = result.operations.find((operation) => operation.id === `last-${overlap}`);
    return [last.fechaInicio, last.horaInicio];
  }));

  assert.deepEqual(starts, [
    ["2026-07-13", "07:00"],
    ["2026-07-13", "07:00"],
  ], "con overlap 0.5 o 1 la sucesora ignora a la completada (A)");
});

test("nextResourceAvailability ignora intervalos de operaciones excluidas", async () => {
  const core = loadPlannerCore();
  const availability = core.nextResourceAvailability({
    excludedCapabilities: ["999::SIN_CONFIGURAR"],
    selectedOts: ["100"],
    planStart: "2026-07-13",
    horizonDays: 5,
    operations: [{
      id: "excluded-blocker", ot: "100", secuencia: 1, ct: "999", descripcion: "SIN CONFIGURAR",
      estatus: "PLAN", locked: true, operador: "OP 1",
      fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "09:00",
    }],
    workSchedule: {},
  }, "OP 1", "", "2026-07-13");

  assert.equal(availability?.getHours(), 7);
});

test("un subcontrato puede terminar despues del horizonte visible", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    operations: [{
      id: "ot-1325-maka",
      ot: "1325",
      secuencia: 1,
      ct: "519",
      descripcion: "MAKA",
      tipoInsercion: "SUBCONTRATO",
      estatus: "PLAN",
    }],
    workOrders: [{ ot: "1325", item: "CCA 519 CM" }],
    otConfigurations: {
      1325: { ot: "1325", subcontractType: "MAKA", subcontractDays: 15 },
    },
    settings: { optimizationPasses: 1 },
    workSchedule: {},
  }, {
    planStart: "2026-07-13",
    horizonDays: 15,
    executionTime: "2026-07-13T14:50:00",
  });

  const operation = result.operations.find((item) => item.id === "ot-1325-maka");
  assert.equal(operation.fechaInicio, "2026-07-13");
  assert.equal(operation.horaInicio, "14:50");
  assert.equal(operation.fechaFin, "2026-08-03");
  assert.equal(operation.horaFin, "07:00");
});

test("una sucesora nunca viola el fin real de un subcontrato fuera del horizonte", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    operations: [
      { id: "sub", ot: "1325", secuencia: 1, ct: "519", descripcion: "MAKA", tipoInsercion: "SUBCONTRATO", estatus: "PLAN" },
      { id: "prod", ot: "1325", secuencia: 2, ct: "CORTE", descripcion: "CORTE", tipoInsercion: "OPERACION", estatus: "PLAN", operador: "OP 1", tiempoSetup: 0, tiempoCiclo: 1, cantidadPendiente: 1 },
    ],
    workOrders: [{ ot: "1325", item: "CCA 519 CM" }],
    otConfigurations: { 1325: { ot: "1325", subcontractType: "MAKA", subcontractDays: 15 } },
    matrix: { CORTE: ["OP 1"] }, operators: ["OP 1"],
    operationRules: { 519: { overlap: 0.25 } },
    settings: { optimizationPasses: 1, finiteCapacity: false },
    workSchedule: {},
  }, { planStart: "2026-07-13", horizonDays: 5, executionTime: "2026-07-13T07:00:00" });

  const subcontract = result.operations.find((item) => item.id === "sub");
  const successor = result.operations.find((item) => item.id === "prod");
  const subcontractEnd = new Date(`${subcontract.fechaFin}T${subcontract.horaFin}:00`);
  const successorStart = successor.fechaInicio && new Date(`${successor.fechaInicio}T${successor.horaInicio}:00`);
  assert.ok(subcontractEnd > new Date("2026-07-18T07:00:00"));
  assert.ok(successorStart, "el horizonte visual no debe impedir programar la sucesora");
  assert.ok(successorStart >= subcontractEnd, "un subcontrato exige precedencia completa aunque configure overlap menor a 1");
});

test("OT tipo 1325 respeta secuencia despues de subcontrato largo", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["1325"],
    operations: [
      { id: "seq-10", ot: "1325", secuencia: 10, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", operador: "OP 1", tiempoProd: 1 },
      { id: "seq-11", ot: "1325", secuencia: 11, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", operador: "OP 1", tiempoProd: 1 },
      { id: "seq-12-sub", ot: "1325", secuencia: 12, ct: "519", descripcion: "MAKA", tipoInsercion: "SUBCONTRATO", estatus: "PLAN" },
      { id: "seq-13", ot: "1325", secuencia: 13, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", operador: "OP 1", tiempoProd: 1 },
      { id: "seq-14", ot: "1325", secuencia: 14, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", operador: "OP 1", tiempoProd: 1 },
    ],
    workOrders: [{ ot: "1325", item: "CCA 519 CM" }],
    otConfigurations: { 1325: { ot: "1325", subcontractType: "MAKA", subcontractDays: 15 } },
    matrix: { CORTE: ["OP 1"] }, operators: ["OP 1"],
    settings: { optimizationPasses: 1, finiteCapacity: false },
    workSchedule: {},
  }, { planStart: "2026-08-10", horizonDays: 5, executionTime: "2026-08-10T07:00:00" });

  const sub = result.operations.find((item) => item.id === "seq-12-sub");
  const seq13 = result.operations.find((item) => item.id === "seq-13");
  const seq14 = result.operations.find((item) => item.id === "seq-14");
  assert.deepEqual([sub.fechaInicio, sub.horaInicio, sub.fechaFin, sub.horaFin], ["2026-08-10", "07:02", "2026-08-31", "07:00"]);
  assert.ok(new Date(`${seq13.fechaInicio}T${seq13.horaInicio}:00`) >= new Date(`${sub.fechaFin}T${sub.horaFin}:00`));
  assert.ok(new Date(`${seq14.fechaInicio}T${seq14.horaInicio}:00`) >= new Date(`${seq13.fechaFin}T${seq13.horaFin}:00`));
});

test("una movible ignora el fin de la completada predecesora (A)", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["1325"],
    operations: [
      {
        id: "completed-long", ot: "1325", secuencia: 10, ct: "SUB", descripcion: "SUBCONTRATO LARGO",
        estatus: "PLAN", planStatus: "COMPLETADA_PLAN", operador: "SUBCONTRATO",
        fechaInicio: "2026-08-10", horaInicio: "07:00", fechaFin: "2026-08-31", horaFin: "07:00", tiempoProd: 30240,
      },
      {
        id: "completed-short", ot: "1325", secuencia: 11, ct: "CORTE", descripcion: "CORTE YA REPORTADO",
        estatus: "PLAN", planStatus: "COMPLETADA_PLAN", operador: "OP 1",
        fechaInicio: "2026-08-10", horaInicio: "07:01", fechaFin: "2026-08-10", horaFin: "07:02", tiempoProd: 1,
      },
      { id: "pending-after-completed", ot: "1325", secuencia: 12, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", operador: "OP 1", tiempoProd: 1 },
    ],
    workOrders: [{ ot: "1325" }],
    matrix: { CORTE: ["OP 1"] }, operators: ["OP 1"],
    settings: { optimizationPasses: 1, finiteCapacity: false },
    workSchedule: {},
  }, { planStart: "2026-08-10", horizonDays: 5, executionTime: "2026-08-10T07:00:00" });

  const pending = result.operations.find((item) => item.id === "pending-after-completed");
  assert.deepEqual([pending.fechaInicio, pending.horaInicio], ["2026-08-10", "07:00"], "la movible no espera a la completada: arranca en la ventana (A)");
});

test("una completada conserva fechas y sucesora pendiente espera su fin", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    operations: [
      { id: "done", ot: "100", secuencia: 1, ct: "CORTE", descripcion: "CORTE", tipoInsercion: "OPERACION", estatus: "PLAN", planStatus: "COMPLETADA_PLAN", operador: "OP 1", maquina: "M1", fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "12:00", tiempoCiclo: 1, cantidadPendiente: 300 },
      { id: "pending", ot: "200", secuencia: 1, ct: "CORTE", descripcion: "CORTE", tipoInsercion: "OPERACION", estatus: "PLAN", planStatus: "PENDIENTE", operador: "OP 1", tiempoSetup: 0, tiempoCiclo: 1, cantidadPendiente: 1 },
    ],
    workOrders: [{ ot: "100" }, { ot: "200" }],
    matrix: { CORTE: ["OP 1"] }, operators: ["OP 1"],
    settings: { optimizationPasses: 1 }, workSchedule: {},
  }, { planStart: "2026-07-13", horizonDays: 5, executionTime: "2026-07-13T07:00:00" });

  const done = result.operations.find((item) => item.id === "done");
  const pending = result.operations.find((item) => item.id === "pending");
  assert.deepEqual([done.fechaInicio, done.horaInicio, done.fechaFin, done.horaFin], ["2026-07-13", "07:00", "2026-07-13", "12:00"]);
  assert.deepEqual([pending.fechaInicio, pending.horaInicio], ["2026-07-13", "07:00"], "la completada no reserva capacidad: otra OT avanza al hueco liberado");
  assert.equal(result.lastSchedule.operatorConflicts, 0);
});

test("una operacion fantasma no seleccionada no reserva capacidad", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["200"],
    operations: [
      { id: "ghost", ot: "100", secuencia: 1, ct: "CORTE", descripcion: "CORTE", tipoInsercion: "OPERACION", estatus: "PLAN", locked: true, operador: "OP 1", fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "12:00", tiempoProd: 300 },
      { id: "selected", ot: "200", secuencia: 1, ct: "CORTE", descripcion: "CORTE", tipoInsercion: "OPERACION", estatus: "PLAN", operador: "OP 1", tiempoSetup: 0, tiempoProd: 20 },
    ],
    workOrders: [{ ot: "100" }, { ot: "200" }],
    matrix: { CORTE: ["OP 1"] }, operators: ["OP 1"],
    settings: { optimizationPasses: 1 }, workSchedule: {},
  }, { planStart: "2026-07-13", horizonDays: 5, executionTime: "2026-07-13T07:00:00" });

  const selected = result.operations.find((item) => item.id === "selected");
  assert.deepEqual([selected.fechaInicio, selected.horaInicio], ["2026-07-13", "07:00"]);
  assert.deepEqual([...result.lastSchedule.scheduledOts], ["200"]);
  assert.ok(result.operations.some((item) => item.id === "ghost"));
});

test("un cambio antiguo pendiente desaparece y no reserva capacidad", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["200"],
    operations: [
      { id: "old-change", ot: "200", secuencia: 0, ct: "TOOL_CHANGE", descripcion: "CAMBIO DE HERRAMENTAL", tipoInsercion: "CAMBIO_HERRAMENTAL", estatus: "PLAN", planStatus: "PENDIENTE", generatedBy: "PLANNER_CORE_V2", locked: true, operador: "AJUSTADOR", maquina: "M1", fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "09:00", tiempoSetup: 120 },
      { id: "selected", ot: "200", secuencia: 1, ct: "AJUSTE", descripcion: "AJUSTE", tipoInsercion: "OPERACION", estatus: "PLAN", operador: "AJUSTADOR", tiempoSetup: 0, tiempoProd: 20 },
    ],
    workOrders: [{ ot: "100" }, { ot: "200" }],
    matrix: { AJUSTE: ["AJUSTADOR"] }, operators: ["AJUSTADOR"],
    settings: { optimizationPasses: 1 }, workSchedule: {},
  }, { planStart: "2026-07-13", horizonDays: 5, executionTime: "2026-07-13T07:00:00" });

  const selected = result.operations.find((item) => item.id === "selected");
  assert.equal(result.operations.some((item) => item.id === "old-change"), false);
  assert.deepEqual([selected.fechaInicio, selected.horaInicio], ["2026-07-13", "07:00"]);
});

test("un cambio antiguo completado permanece y no reserva capacidad de operador", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100", "200"],
    operations: [
      { id: "old-completed-change", ot: "100", secuencia: 1, ct: "TOOL_CHANGE", descripcion: "CAMBIO DE HERRAMENTAL", tipoInsercion: "CAMBIO_HERRAMENTAL", estatus: "PLAN", planStatus: "COMPLETADA_PLAN", generatedBy: "PLANNER_CORE_V2", operador: "AJUSTADOR", maquina: "M1", fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "09:00", tiempoSetup: 120 },
      { id: "pending", ot: "200", secuencia: 1, ct: "AJUSTE", descripcion: "AJUSTE", tipoInsercion: "OPERACION", estatus: "PLAN", planStatus: "PENDIENTE", operador: "AJUSTADOR", tiempoSetup: 0, tiempoProd: 20 },
    ],
    workOrders: [{ ot: "100" }, { ot: "200" }],
    matrix: { AJUSTE: ["AJUSTADOR"] }, operators: ["AJUSTADOR"],
    settings: { optimizationPasses: 1 }, workSchedule: {},
  }, { planStart: "2026-07-13", horizonDays: 5, executionTime: "2026-07-13T07:00:00" });

  const completed = result.operations.find((item) => item.id === "old-completed-change");
  const pending = result.operations.find((item) => item.id === "pending");
  assert.ok(completed);
  assert.deepEqual([completed.fechaInicio, completed.horaInicio, completed.fechaFin, completed.horaFin], ["2026-07-13", "07:00", "2026-07-13", "09:00"]);
  assert.deepEqual([pending.fechaInicio, pending.horaInicio], ["2026-07-13", "07:00"], "el cambio completado no reserva capacidad");
  assert.equal(result.lastSchedule.operatorConflicts, 0);
});

test("una OT bloqueada con programa completo permanece fija y la movible no se solapa (B)", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100", "200"],
    lockedOts: ["100"],
    operations: [
      { id: "locked", ot: "100", secuencia: 1, ct: "CORTE", descripcion: "CORTE", tipoInsercion: "OPERACION", estatus: "PLAN", locked: true, operador: "OP 1", maquina: "M1", fechaInicio: "2026-07-13", horaInicio: "08:00", fechaFin: "2026-07-13", horaFin: "09:00", tiempoProd: 60 },
      { id: "movable", ot: "200", secuencia: 1, ct: "CORTE", descripcion: "CORTE", tipoInsercion: "OPERACION", estatus: "PLAN", operador: "OP 1", tiempoSetup: 0, tiempoProd: 20 },
    ],
    workOrders: [{ ot: "100" }, { ot: "200" }],
    matrix: { CORTE: ["OP 1"] }, operators: ["OP 1"],
    settings: { optimizationPasses: 1 }, workSchedule: {},
  }, { planStart: "2026-07-13", horizonDays: 5, executionTime: "2026-07-13T08:00:00" });

  const locked = result.operations.find((item) => item.id === "locked");
  const movable = result.operations.find((item) => item.id === "movable");
  assert.equal(locked.fechaInicio, "2026-07-13");
  assert.equal(locked.operador, "OP 1");
  assert.ok(locked.fechaFin, "la fijada conserva su fin");
  assert.ok(new Date(`${locked.fechaInicio}T${locked.horaInicio}:00`) >= new Date("2026-07-13T08:00:00"));
  const lockedStart = new Date(`${locked.fechaInicio}T${locked.horaInicio}:00`);
  const lockedEnd = new Date(`${locked.fechaFin}T${locked.horaFin}:00`);
  const movableStart = new Date(`${movable.fechaInicio}T${movable.horaInicio}:00`);
  const movableEnd = new Date(`${movable.fechaFin}T${movable.horaFin}:00`);
  assert.ok(movableEnd <= lockedStart || movableStart >= lockedEnd, "la OT movible no debe solaparse con la fijada");
});

test("operaciones no finitas simultaneas no generan conflicto de operador", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["2159", "1325"],
    operations: [
      { id: "op-2159", ot: "2159", secuencia: 1, ct: "NOFIN", descripcion: "INSPECCION", estatus: "PLAN", operador: "OPERADOR 2", tiempoSetup: 0, tiempoProd: 20 },
      { id: "op-1325", ot: "1325", secuencia: 1, ct: "NOFIN", descripcion: "INSPECCION", estatus: "PLAN", operador: "OPERADOR 2", tiempoSetup: 0, tiempoProd: 20 },
    ],
    workOrders: [{ ot: "2159" }, { ot: "1325" }],
    matrix: { NOFIN: ["OPERADOR 2"] }, operators: ["OPERADOR 2"],
    capacityModes: { NOFIN: "NO_FINITA" },
    settings: { optimizationPasses: 1 }, workSchedule: {},
  }, { planStart: "2026-07-13", horizonDays: 5, executionTime: "2026-07-13T07:00:00" });

  const first = result.operations.find((item) => item.id === "op-2159");
  const second = result.operations.find((item) => item.id === "op-1325");
  assert.deepEqual([first.fechaInicio, first.horaInicio], ["2026-07-13", "07:00"]);
  assert.deepEqual([second.fechaInicio, second.horaInicio], ["2026-07-13", "07:00"]);
  assert.equal(result.lastSchedule.operatorConflicts, 0);
});

test("registra la operacion bloqueadora que causa la espera", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100", "200"],
    lockedOts: ["100"],
    operations: [
      { id: "locked", ot: "100", secuencia: 1, ct: "CORTE", descripcion: "CORTE", tipoInsercion: "OPERACION", estatus: "PLAN", planStatus: "PENDIENTE", locked: true, operador: "OP 1", fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "09:00", tiempoProd: 120 },
      { id: "pending", ot: "200", secuencia: 1, ct: "CORTE", descripcion: "CORTE", tipoInsercion: "OPERACION", estatus: "PLAN", operador: "OP 1", tiempoSetup: 0, tiempoProd: 20 },
    ],
    workOrders: [{ ot: "100" }, { ot: "200" }],
    matrix: { CORTE: ["OP 1"] }, operators: ["OP 1"],
    settings: { optimizationPasses: 1 }, workSchedule: {},
  }, { planStart: "2026-07-13", horizonDays: 5, executionTime: "2026-07-13T07:00:00" });

  const pending = result.operations.find((item) => item.id === "pending");
  assert.deepEqual([pending.fechaInicio, pending.horaInicio], ["2026-07-13", "09:00"]);
  assert.equal(pending.esperaMinutos, 120);
  assert.equal(pending.causaEspera, "OPERADOR");
  assert.equal(pending.recursoEspera, "OP 1");
  assert.equal(pending.otBloqueadora, "100");
  assert.equal(pending.secuenciaBloqueadora, 1);
});

test("sin espera registra diagnostico vacio", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    operations: [{ id: "pending", ot: "200", secuencia: 1, ct: "CORTE", descripcion: "CORTE", tipoInsercion: "OPERACION", estatus: "PLAN", operador: "OP 1", tiempoSetup: 0, tiempoProd: 20 }],
    workOrders: [{ ot: "200" }], matrix: { CORTE: ["OP 1"] }, operators: ["OP 1"],
    settings: { optimizationPasses: 1 }, workSchedule: {},
  }, { planStart: "2026-07-13", horizonDays: 5, executionTime: "2026-07-13T07:00:00" });

  const pending = result.operations.find((item) => item.id === "pending");
  assert.equal(pending.esperaMinutos, 0);
  assert.equal(pending.causaEspera, "");
});

test("una pausa intermedia extiende el intervalo sin aumentar tiempo productivo", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    operations: [{ id: "pause", ot: "500", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", operador: "OP 1", tiempoSetup: 0, tiempoProd: 20 }],
    workOrders: [{ ot: "500" }], matrix: { CORTE: ["OP 1"] }, operators: ["OP 1"],
    settings: { optimizationPasses: 1 }, workSchedule: {},
    dailyBreaks: { pause: { enabled: true, start: "15:00", end: "15:05" } },
  }, { planStart: "2026-07-13", horizonDays: 5, executionTime: "2026-07-13T14:50:00" });

  const operation = result.operations.find((item) => item.id === "pause");
  assert.deepEqual([operation.fechaInicio, operation.horaInicio, operation.fechaFin, operation.horaFin], ["2026-07-13", "14:50", "2026-07-13", "15:15"]);
  assert.equal(core.operationDuration(operation, 100, 100), 20);
});

test("una operacion iniciada al cierre del viernes termina el lunes", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    operations: [{ id: "weekend", ot: "600", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", operador: "OP 1", tiempoSetup: 0, tiempoProd: 20 }],
    workOrders: [{ ot: "600" }], matrix: { CORTE: ["OP 1"] }, operators: ["OP 1"],
    settings: { optimizationPasses: 1 },
    workSchedule: {
      MON: { enabled: true, start: "07:00", end: "17:00" }, FRI: { enabled: true, start: "07:00", end: "17:00" },
      SAT: { enabled: false, start: "07:00", end: "17:00" }, SUN: { enabled: false, start: "07:00", end: "17:00" },
    },
  }, { planStart: "2026-07-17", horizonDays: 5, executionTime: "2026-07-17T16:50:00" });

  const operation = result.operations.find((item) => item.id === "weekend");
  assert.deepEqual([operation.fechaInicio, operation.horaInicio, operation.fechaFin, operation.horaFin], ["2026-07-17", "16:50", "2026-07-20", "07:10"]);
  assert.equal(core.operationDuration(operation, 100, 100), 20);
});

test("un limite de calendario posterior al conflicto corto determina la espera", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100", "200"], lockedOts: ["100"],
    operations: [
      { id: "short", ot: "100", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", planStatus: "COMPLETADA_PLAN", locked: true, operador: "OP 1", fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "08:00", tiempoProd: 60 },
      { id: "pending", ot: "200", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", operador: "OP 1", tiempoProd: 20 },
    ],
    workOrders: [{ ot: "100" }, { ot: "200" }], matrix: { CORTE: ["OP 1"] }, operators: ["OP 1"], settings: { optimizationPasses: 1 }, workSchedule: {},
    calendarExceptions: [{ date: "2026-07-13", concept: "OPERADOR", resource: "OP 1", start: "07:00", end: "09:00" }],
  }, { planStart: "2026-07-13", horizonDays: 5, executionTime: "2026-07-13T07:00:00" });
  const pending = result.operations.find((item) => item.id === "pending");
  assert.equal(pending.horaInicio, "09:00");
  assert.equal(pending.causaEspera, "CALENDARIO");
  assert.equal(pending.otBloqueadora, "");
  assert.equal(pending.secuenciaBloqueadora, "");
});

test("registra una maquina como causa de espera", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100", "200"], lockedOts: ["100"],
    operations: [
      { id: "machine-lock", ot: "100", secuencia: 1, ct: "5459", descripcion: "DOBLEZ", estatus: "PLAN", planStatus: "PENDIENTE", locked: true, operador: "OP A", maquina: "M1", herramental: "H1", fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "09:00", tiempoProd: 120 },
      { id: "pending", ot: "200", secuencia: 1, ct: "5459", descripcion: "DOBLEZ", estatus: "PLAN", operador: "OP B", maquina: "M1", herramental: "H1", tiempoProd: 20 },
    ], workOrders: [{ ot: "100" }, { ot: "200" }], operators: ["OP A", "OP B", "AJUSTADOR"], matrix: { "5459::DOBLEZ": ["OP A", "OP B"], "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL": ["AJUSTADOR"] }, configuredCapabilities: ["5459::DOBLEZ", "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL"], settings: { optimizationPasses: 1 }, workSchedule: {},
  }, { planStart: "2026-07-13", horizonDays: 5, executionTime: "2026-07-13T07:00:00" });
  const pending = result.operations.find((item) => item.id === "pending");
  assert.ok(pending?.fechaInicio, JSON.stringify({ operations: result.operations, diagnostics: result.lastSchedule.diagnostics }));
  assert.equal(pending.causaEspera, "MAQUINA");
  assert.equal(pending.recursoEspera, "M1");
  assert.equal(pending.otBloqueadora, "100");
});

test("un cambio requerido determina la espera antes de produccion", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100", "200"], lockedOts: ["100"],
    operations: [
      { id: "prior", ot: "100", secuencia: 1, ct: "5459", descripcion: "DOBLEZ", estatus: "PLAN", planStatus: "COMPLETADA_PLAN", locked: true, operador: "OP B", maquina: "M1", herramental: "H1", fechaInicio: "2026-07-13", horaInicio: "06:00", fechaFin: "2026-07-13", horaFin: "07:00", tiempoProd: 60 },
      { id: "pending", ot: "200", secuencia: 1, ct: "5459", descripcion: "DOBLEZ", estatus: "PLAN", operador: "OP B", maquina: "M1", herramental: "H2", tiempoProd: 20 },
    ], workOrders: [{ ot: "100" }, { ot: "200" }], operators: ["OP B", "AJUSTADOR"], matrix: { "5459::DOBLEZ": ["OP B"], "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL": ["AJUSTADOR"] }, configuredCapabilities: ["5459::DOBLEZ", "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL"], settings: { optimizationPasses: 1, toolChangeMinutes: 30 }, workSchedule: {},
  }, { planStart: "2026-07-13", horizonDays: 5, executionTime: "2026-07-13T07:00:00" });
  const pending = result.operations.find((item) => item.id === "pending");
  assert.equal(pending.esperaMinutos, 30);
  assert.equal(pending.causaEspera, "CAMBIO_HERRAMENTAL");
  assert.equal(pending.otBloqueadora, "");
});

test("entre bloqueadores simultaneos elige el que determina el inicio", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100", "101", "200"], lockedOts: ["100", "101"],
    operations: [
      { id: "operator-lock", ot: "100", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", planStatus: "PENDIENTE", locked: true, operador: "OP B", prioridad: 1, fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "08:00", tiempoProd: 60 },
      { id: "machine-lock", ot: "101", secuencia: 1, ct: "5459", descripcion: "DOBLEZ", estatus: "PLAN", planStatus: "PENDIENTE", locked: true, operador: "OP A", maquina: "M1", herramental: "H1", prioridad: 1, fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "09:00", tiempoProd: 120 },
      { id: "pending", ot: "200", secuencia: 1, ct: "5459", descripcion: "DOBLEZ", estatus: "PLAN", operador: "OP B", maquina: "M1", herramental: "H1", tiempoProd: 20 },
    ],
    workOrders: [{ ot: "100" }, { ot: "101" }, { ot: "200" }],
    operators: ["OP B", "OP A", "AJUSTADOR"],
    matrix: { CORTE: ["OP B"], "5459::DOBLEZ": ["OP B", "OP A"], "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL": ["AJUSTADOR"] },
    configuredCapabilities: ["CORTE::CORTE", "5459::DOBLEZ", "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL"],
    operationPlanStatuses: [{ ot: "101", key: "SEED|101|1|5459", status: "COMPLETADA_PLAN", machine: "M1", toToolKey: "H1/SIN_KIT" }],
    settings: { optimizationPasses: 1 }, workSchedule: {},
  }, { planStart: "2026-07-13", horizonDays: 5, executionTime: "2026-07-13T07:00:00", antiIdleTieBreak: false });
  const pending = result.operations.find((item) => item.id === "pending");
  const machineLock = result.operations.find((item) => item.id === "machine-lock");
  const operatorLock = result.operations.find((item) => item.id === "operator-lock");
  assert.ok(pending?.fechaInicio, JSON.stringify({ operations: result.operations, diagnostics: result.lastSchedule.diagnostics }));
  assert.equal(operatorLock?.horaInicio, "07:00");
  assert.equal(machineLock?.operador, "OP A");
  assert.equal(machineLock?.maquina, "M1");
  assert.equal(machineLock?.horaInicio, "07:00");
  assert.equal(pending.operador, "OP B");
  assert.equal(pending.horaInicio, "09:00");
  assert.equal(pending.causaEspera, "MAQUINA");
  assert.equal(pending.recursoEspera, "M1");
  assert.equal(pending.otBloqueadora, "101");
  assert.equal(pending.secuenciaBloqueadora, 1);
});

test("la produccion se calcula como TC por piezas aunque NetSuite envie otro tiempo", async () => {
  const core = loadPlannerCore();
  const operation = {
    tiempoCiclo: 1.5,
    cantidadPendiente: 30,
    tiempoSetup: 15,
    tiempoProd: 15,
  };
  assert.equal(core.productionMinutes(operation), 45);
  assert.equal(core.operationDuration(operation, 100, 100), 60);
});

test("la capacidad programada conserva un segundo solo con la marca de fallback", async () => {
  const core = loadPlannerCore();

  assert.equal(core.operationDuration({ tiempoProd: 1 / 60, tiempoFallback: true }, 100, 100), 1 / 60);
  assert.equal(core.operationDuration({ tiempoProd: 0.5 }, 100, 100), 1);
});

test("una operacion marcada como fallback conserva setup fraccional y un segundo", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    operations: [{
      id: "setup-fallback", ot: "100", secuencia: 1, ct: "CORTE", descripcion: "CORTE",
      estatus: "PLAN", operador: "OP 1", tiempoSetup: 0.5, tiempoProd: 1 / 60, tiempoFallback: true,
    }],
    workOrders: [{ ot: "100" }], matrix: { CORTE: ["OP 1"] }, operators: ["OP 1"],
    settings: { optimizationPasses: 1 }, workSchedule: {},
  }, { planStart: "2026-07-13", horizonDays: 5, executionTime: "2026-07-13T07:00:00" });

  const operation = result.operations.find((item) => item.id === "setup-fallback");
  assert.deepEqual(
    [operation.fechaInicio, operation.horaInicio, operation.fechaFin, operation.horaFin],
    ["2026-07-13", "07:00", "2026-07-13", "07:00:31"],
  );
});

test("un setup de un segundo sin fallback conserva el redondeo de produccion normal", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    operations: [{
      id: "normal-one-second-setup", ot: "100", secuencia: 1, ct: "CORTE", descripcion: "CORTE",
      estatus: "PLAN", operador: "OP 1", tiempoSetup: 1 / 60, tiempoProd: 1,
    }],
    workOrders: [{ ot: "100" }], matrix: { CORTE: ["OP 1"] }, operators: ["OP 1"],
    settings: { optimizationPasses: 1 }, workSchedule: {},
  }, { planStart: "2026-07-13", horizonDays: 5, executionTime: "2026-07-13T07:00:00" });

  const operation = result.operations.find((item) => item.id === "normal-one-second-setup");
  assert.equal(operation.horaFin, "07:02");
});

test("una asignacion completada conserva segundos y no bloquea la recarga siguiente", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100", "200"], lockedOts: ["100"],
    operations: [
      {
        id: "fixed-fallback", ot: "100", secuencia: 1, ct: "CORTE", descripcion: "CORTE",
        estatus: "PLAN", planStatus: "COMPLETADA_PLAN", locked: true, operador: "OP 1", tiempoProd: 1 / 60,
        fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "07:00:01",
      },
      { id: "pending-after-fallback", ot: "200", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", operador: "OP 1", tiempoProd: 1 },
    ],
    workOrders: [{ ot: "100" }, { ot: "200" }], matrix: { CORTE: ["OP 1"] }, operators: ["OP 1"],
    settings: { optimizationPasses: 1 }, workSchedule: {},
  }, { planStart: "2026-07-13", horizonDays: 5, executionTime: "2026-07-13T07:00:00" });

  const fixed = result.operations.find((item) => item.id === "fixed-fallback");
  const pending = result.operations.find((item) => item.id === "pending-after-fallback");
  assert.equal(fixed.horaFin, "07:00:01");
  assert.equal(pending.horaInicio, "07:00", "la completada no reserva capacidad");
});

test("el motor toma el herramental guardado en la configuracion de la OT", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["2433"],
    operations: [{ id: "bend-2433", ot: "2433", secuencia: 3, ct: "5459", descripcion: "DOBLEZ DE TUBERIA", estatus: "PLAN", maquina: "211", herramental: "5 x 6", tiempoCiclo: 1, cantidadPendiente: 1 }],
    workOrders: [{ ot: "2433" }],
    otConfigurations: { "2433": { ot: "2433", machine: "211", herramental: "4 x 5" } },
    matrix: { "5459::DOBLEZ_DE_TUBERIA": ["OPERADOR 2"] },
    configuredCapabilities: ["5459::DOBLEZ_DE_TUBERIA"], operators: ["OPERADOR 2"],
    settings: { optimizationPasses: 1 }, workSchedule: {},
  }, { planStart: "2026-07-13", horizonDays: 5, executionTime: "2026-07-13T07:00:00" });
  assert.equal(result.operations.find((op) => op.id === "bend-2433").herramental, "4 x 5");
});

test("RULE-BAL-007: la validacion previa marca MISSING_OPERATOR cuando la matriz no tiene operador para una operacion de carga", async () => {
  const core = loadPlannerCore();
  const state = {
    selectedOts: ["100"],
    operations: [{ id: "load-op", ot: "100", secuencia: 1, ct: "100", descripcion: "CORTE", estatus: "PLAN", operador: "1", cantidadPendiente: 10 }],
    matrix: {},
    configuredCapabilities: ["100::CORTE"],
    operators: ["OP 1"],
    workSchedule: {},
  };
  const [operation] = state.operations;
  const issues = core.planningConfigurationIssues(state, [operation]);
  assert.ok(issues.some((issue) => issue.code === "MISSING_OPERATOR" && issue.operationId === "load-op" && issue.ot === "100"));
});

test("RULE-BAL-007: la validacion previa NO marca MISSING_OPERATOR si la matriz asigna operador activo para la operacion de carga", async () => {
  const core = loadPlannerCore();
  const state = {
    selectedOts: ["100"],
    operations: [{ id: "load-op", ot: "100", secuencia: 1, ct: "100", descripcion: "CORTE", estatus: "PLAN", operador: "1", cantidadPendiente: 10 }],
    matrix: { "100::CORTE": ["OP 1"] },
    configuredCapabilities: ["100::CORTE"],
    operators: ["OP 1"],
    workSchedule: {},
  };
  const [operation] = state.operations;
  const issues = core.planningConfigurationIssues(state, [operation]);
  assert.equal(issues.some((issue) => issue.code === "MISSING_OPERATOR"), false);
});

test("una op restaurada con ct SIN_CT resuelve su capability por descripcion contra la matriz configurada", async () => {
  const core = loadPlannerCore();
  const state = {
    selectedOts: ["1556"],
    operations: [{ id: "ns-1", ot: "1556", secuencia: 10, ct: "SIN_CT", descripcion: "16OC : LIBERACIÓN DE PIEZAS", estatus: "PLAN", operador: "LIBERACION", cantidadPendiente: 10 }],
    matrix: { "5537::16OC_:_LIBERACION_DE_PIEZAS": ["LIBERACION"], "SIN_CT": [] },
    configuredCapabilities: ["5537::16OC_:_LIBERACION_DE_PIEZAS"],
    operators: ["LIBERACION"],
    operationCatalog: [{ key: "5537::16OC_:_LIBERACION_DE_PIEZAS", ct: "5537", label: "16OC : LIBERACIÓN DE PIEZAS" }],
    workSchedule: {},
  };
  const [operation] = state.operations;
  const issues = core.planningConfigurationIssues(state, [operation]);
  assert.equal(issues.some((issue) => issue.code === "MISSING_CAPABILITY" || issue.code === "MISSING_OPERATOR"), false);
});

test("la resolucion de capability por descripcion no altera claves con CT real ni ops sin match en el catalogo", async () => {
  const core = loadPlannerCore();
  const state = {
    configuredCapabilities: ["5459::DOBLEZ_DE_TUBERIA", "5537::16OC_:_LIBERACION_DE_PIEZAS"],
    matrix: { "5459::DOBLEZ_DE_TUBERIA": ["OP"], "5537::16OC_:_LIBERACION_DE_PIEZAS": ["LIBERACION"], "SIN_CT": [] },
    operationCatalog: [{ key: "5537::16OC_:_LIBERACION_DE_PIEZAS", ct: "5537", label: "16OC : LIBERACIÓN DE PIEZAS" }],
    operators: ["OP", "LIBERACION"],
    workSchedule: {},
  };
  assert.equal(core.capabilityForOperation({ ct: "5459", descripcion: "DOBLEZ DE TUBERIA" }, state).key, "5459::DOBLEZ_DE_TUBERIA");
  assert.equal(core.capabilityForOperation({ ct: "SIN_CT", descripcion: "OP NO CATALOGADA" }, state).ct, "SIN_CT");
  assert.equal(core.capabilityForOperation({ ct: "", descripcion: "16OC : LIBERACIÓN DE PIEZAS" }, state).ct, "5537");
});

test("una op de doblado con ct SIN_CT resuelta por descripcion se marca como doblado (REG inv 2026-09-20)", async () => {
  const core = loadPlannerCore();
  const state = {
    configuredCapabilities: ["5459::12OTD_:_CORTE_DE_EXTREMOS"],
    matrix: {
      "5459::12OTD_:_CORTE_DE_EXTREMOS": ["OP 1"],
      "SIN_CT": [],
    },
    operationCatalog: [{ key: "5459::12OTD_:_CORTE_DE_EXTREMOS", ct: "5459", label: "12OTD : CORTE DE EXTREMOS" }],
    operators: ["OP 1"],
    machines: [{ id: "40", active: true }, { id: "211", active: true }],
    excludedCapabilities: [],
    settings: {},
    workSchedule: {},
  };
  const op = { id: "ns-3562", ot: "3562", secuencia: 5, ct: "SIN_CT", descripcion: "12OTD : CORTE DE EXTREMOS", tipoInsercion: "OPERACION", maquina: "" };
  assert.equal(core.isBendingOperation(op), false, "el ct directo SIN_CT no se clasifica doblado solo");
  assert.equal(core.isBendingOperationResolved(state, op), true, "con catalogo la descripcion resuelve a doblado");
  const issues = core.planningConfigurationIssues(state, [op]);
  assert.ok(issues.some((issue) => issue.code === "MISSING_MACHINE"), "sin maquina la op de doblado resuelta emite MISSING_MACHINE (por eso la UI debe ofrecer maquinas)");
});

test("un indice de configuracion restaurado como objeto plano (round-trip JSON) no rompe la validacion ni la asignacion", async () => {
  const core = loadPlannerCore();
  const operation = { id: "bend-2433", ot: "2433", secuencia: 3, ct: "5459", descripcion: "DOBLEZ DE TUBERIA", estatus: "PLAN", maquina: "", herramental: "", tiempoCiclo: 1, cantidadPendiente: 1 };
  const poisoned = {
    selectedOts: ["2433"],
    operations: [operation],
    otConfigurations: { "2433": { ot: "2433", machine: "211", herramental: "4 x 5" } },
    matrix: { "5459::DOBLEZ_DE_TUBERIA": ["OPERADOR 2"] },
    configuredCapabilities: ["5459::DOBLEZ_DE_TUBERIA"],
    operators: ["OPERADOR 2"],
    workSchedule: {},
    __otConfigurationIndex: JSON.parse(JSON.stringify(new Map([["2433", { machine: "211", herramental: "4 x 5" }]]))),
    __toolCatalogByPart: JSON.parse(JSON.stringify(new Map([["ART 2433", [{ herramental: "4 x 5", kitHerramental: "K1" }]]]))),
  };
  assert.doesNotThrow(() => core.planningConfigurationIssues(poisoned, [operation]));
  const issues = core.planningConfigurationIssues(poisoned, [operation]);
  assert.equal(issues.some((issue) => issue.code === "MISSING_TOOL"), false);
  assert.equal(issues.some((issue) => issue.code === "MISSING_MACHINE"), false);
  const result = await core.schedulePlan(structuredClone(poisoned), {
    planStart: "2026-07-13", horizonDays: 5, executionTime: "2026-07-13T07:00:00",
  });
  const bend = result.operations.find((op) => op.id === "bend-2433");
  assert.equal(bend.maquina, "211");
  assert.equal(bend.herramental, "4 x 5");
});

test("la validacion usa herramental persistido en configuracion de la OT", async () => {
  const core = loadPlannerCore();
  const issues = core.planningConfigurationIssues({
    selectedOts: ["2433"],
    operations: [{ id: "bend-2433", ot: "2433", secuencia: 3, ct: "5459", descripcion: "DOBLEZ DE TUBERIA", estatus: "PLAN", maquina: "211", herramental: "", tiempoCiclo: 1, cantidadPendiente: 1 }],
    otConfigurations: { "2433": { ot: "2433", machine: "211", herramental: "4 x 5" } },
    matrix: { "5459::DOBLEZ_DE_TUBERIA": ["OPERADOR 2"] },
    configuredCapabilities: ["5459::DOBLEZ_DE_TUBERIA"],
    operators: ["OPERADOR 2"],
    workSchedule: {},
  }, [{ id: "bend-2433", ot: "2433", secuencia: 3, ct: "5459", descripcion: "DOBLEZ DE TUBERIA", estatus: "PLAN", maquina: "211", herramental: "", tiempoCiclo: 1, cantidadPendiente: 1 }]);
  assert.equal(issues.some((issue) => issue.code === "MISSING_TOOL"), false);
});

test("la validacion usa dias y tipo de subcontrato persistidos por OT", async () => {
  const core = loadPlannerCore();
  const operation = { id: "sub-100", ot: "100", secuencia: 2, ct: "SUB", descripcion: "CROMADO", contenido: "SUBCONTRATO", estatus: "PLAN", subcontractType: "", subcontractDays: 0, tiempoProd: 0 };
  const issues = core.planningConfigurationIssues({
    selectedOts: ["100"],
    operations: [operation],
    otConfigurations: { "100": { ot: "100", subcontractType: "CROMADO", subcontractDays: 3 } },
    matrix: {},
    configuredCapabilities: [],
    operators: [],
    workSchedule: {},
  }, [operation]);
  assert.equal(issues.some((issue) => issue.code === "MISSING_SUBCONTRACT_TYPE"), false);
  assert.equal(issues.some((issue) => issue.code === "MISSING_SUBCONTRACT_DAYS"), false);
});

test("dos doblados en la misma maquina conservan operaciones y generan cambio de herramental", async () => {
  const core = loadPlannerCore();
  const operations = [
    { id: "bend-a", ot: "100", secuencia: 1, ct: "5459", descripcion: "DOBLADO A", parte: "A", tipoInsercion: "OPERACION", estatus: "PLAN", maquina: "DOBLADORA 2", herramental: "H1", kitHerramental: "K1", tiempoProd: 20 },
    { id: "bend-b", ot: "200", secuencia: 1, ct: "5459", descripcion: "DOBLADO B", parte: "B", tipoInsercion: "OPERACION", estatus: "PLAN", maquina: "DOBLADORA 2", herramental: "H2", kitHerramental: "K2", tiempoProd: 20 },
  ];
  const result = await core.schedulePlan({
    operations, workOrders: [{ ot: "100" }, { ot: "200" }], operators: ["OPERADOR 1", "OPERADOR 2", "AJUSTADOR"],
    matrix: { "5459::DOBLADO_A": ["OPERADOR 1"], "5459::DOBLADO_B": ["OPERADOR 2"], "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL": ["AJUSTADOR"] },
    configuredCapabilities: ["5459::DOBLADO_A", "5459::DOBLADO_B", "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL"],
    settings: { optimizationPasses: 1, toolChangeMinutes: 30 }, workSchedule: {},
  }, { planStart: "2026-07-13", horizonDays: 5, executionTime: "2026-07-13T07:00:00" });
  const productive = result.operations.filter((op) => ["bend-a", "bend-b"].includes(op.id));
  const changes = result.operations.filter((op) => op.tipoInsercion === "CAMBIO_HERRAMENTAL");
  assert.equal(productive.length, 2);
  assert.ok(productive.every((op) => op.fechaInicio && op.fechaFin), "ambos doblados deben quedar programados");
  assert.deepEqual(new Set(productive.map((op) => op.operador)), new Set(["OPERADOR 1", "OPERADOR 2"]));
  assert.ok(changes.length >= 1);
  assert.ok(changes.every((change) => change.operador === "AJUSTADOR" && change.maquina === "DOBLADORA 2"));
  const transition = changes.find((change) => change.toolChangeFromHerramental && change.toolChangeToHerramental && change.toolChangeFromHerramental !== change.toolChangeToHerramental);
  assert.ok(transition, "debe existir la transicion real entre H1 y H2");
  const changedProduct = productive.find((op) => op.herramental === transition.toolChangeToHerramental);
  assert.ok(new Date(`${changedProduct.fechaInicio}T${changedProduct.horaInicio}:00`) >= new Date(`${transition.fechaFin}T${transition.horaFin}:00`));
});

test("no existe cambio de salida: solo cambios de entrada atribuidos a la OT que los requiere", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100", "101", "200"],
    operations: [
      { id: "bend-100", ot: "100", secuencia: 1, ct: "5459", descripcion: "DOBLEZ", parte: "A", tipoInsercion: "OPERACION", estatus: "PLAN", maquina: "M1", herramental: "H1", tiempoProd: 20 },
      { id: "bend-101", ot: "101", secuencia: 1, ct: "5459", descripcion: "DOBLEZ", parte: "A1", tipoInsercion: "OPERACION", estatus: "PLAN", maquina: "M1", herramental: "H1", tiempoProd: 20 },
      { id: "bend-200", ot: "200", secuencia: 1, ct: "5459", descripcion: "DOBLEZ", parte: "B", tipoInsercion: "OPERACION", estatus: "PLAN", maquina: "M1", herramental: "H2", tiempoProd: 20 },
    ],
    workOrders: [{ ot: "100", item: "A" }, { ot: "101", item: "A1" }, { ot: "200", item: "B" }],
    operators: ["OP A", "AJUSTADOR"],
    matrix: { "5459::DOBLEZ": ["OP A"], "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL": ["AJUSTADOR"] },
    configuredCapabilities: ["5459::DOBLEZ", "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL"],
    settings: { optimizationPasses: 1, toolChangeMinutes: 30 }, workSchedule: {},
  }, { planStart: "2026-07-13", horizonDays: 1, executionTime: "2026-07-13T07:00:00" });
  const changes = result.operations.filter((op) => op.tipoInsercion === "CAMBIO_HERRAMENTAL");
  assert.equal(changes.length, 2, "solo debe haber un cambio de entrada por transicion (SIN->H1 y H1->H2)");
  const firstChange = changes.find((op) => !op.toolChangeFromHerramental && op.toolChangeToHerramental === "H1");
  const secondChange = changes.find((op) => op.toolChangeFromHerramental === "H1" && op.toolChangeToHerramental === "H2");
  assert.ok(firstChange, "debe proyectarse el cambio de entrada SIN -> H1");
  assert.equal(firstChange.ot, "100");
  assert.equal(firstChange.parte, "A");
  assert.equal(firstChange.herramental, "H1");
  assert.ok(secondChange, "debe proyectarse el cambio de entrada H1 -> H2 para la OT que lo requiere");
  assert.equal(secondChange.ot, "200");
  assert.equal(secondChange.parte, "B");
  assert.equal(secondChange.herramental, "H2");
  const noPostChange = changes.every((change) => {
    const target = result.operations.find((op) => op.herramental === change.toolChangeToHerramental && op.tipoInsercion === "OPERACION" && op.ot === change.ot && op.parte === change.parte);
    return Boolean(target) && new Date(`${change.fechaFin}T${change.horaFin}:00`) <= new Date(`${target.fechaInicio}T${target.horaInicio}:00`);
  });
  assert.ok(noPostChange, "cada cambio de entrada debe terminar antes de su operacion objetivo (no hay cambios de salida tras la operacion previa)");
  const isMontedSequence = result.operations.filter((op) => ["bend-100", "bend-101", "bend-200"].includes(op.id));
  assert.equal(isMontedSequence.length, 3);
});

test("dos herramentales sin kit generan cambio aunque el catalogo tenga duracion cero", async () => {
  const core = loadPlannerCore();
  const operations = [
    { id: "bend-2433", ot: "2433", secuencia: 3, ct: "5459", descripcion: "DOBLEZ DE TUBERIA", parte: "AM M66-2843", tipoInsercion: "OPERACION", estatus: "PLAN", maquina: "211", herramental: "4 x 5", tiempoCiclo: 1.5, cantidadPendiente: 30, tiempoSetup: 15 },
    { id: "bend-2436", ot: "2436", secuencia: 2, ct: "5459", descripcion: "DOBLEZ DE TUBERIA", parte: "AM 17123-002", tipoInsercion: "OPERACION", estatus: "PLAN", maquina: "211", herramental: "5 x 6", tiempoCiclo: 4, cantidadPendiente: 48, tiempoSetup: 12 },
  ];
  const result = await core.schedulePlan({
    selectedOts: ["2433", "2436"], operations, workOrders: [{ ot: "2433" }, { ot: "2436" }],
    operators: ["OPERADOR 2", "AJUSTADOR"],
    matrix: { "5459::DOBLEZ_DE_TUBERIA": ["OPERADOR 2"], "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL": ["AJUSTADOR"] },
    configuredCapabilities: ["5459::DOBLEZ_DE_TUBERIA", "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL"],
    toolCatalog: [
      { part: "AM M66-2843", herramental: "4 x 5", toolSetupMinutes: 0, active: true },
      { part: "AM 17123-002", herramental: "5 x 6", toolSetupMinutes: 0, active: true },
    ],
    settings: { optimizationPasses: 1, toolChangeMinutes: 30 }, workSchedule: {},
  }, { planStart: "2026-07-13", horizonDays: 5, executionTime: "2026-07-13T07:00:00" });
  const change = result.operations.find((op) => op.tipoInsercion === "CAMBIO_HERRAMENTAL" && op.toolChangeFromHerramental === "4 x 5" && op.toolChangeToHerramental === "5 x 6");
  assert.ok(change, "debe proyectar el cambio 4 x 5 a 5 x 6");
  assert.equal(change.tiempoSetup, 30);
  assert.equal(change.parte, "AM 17123-002");
  assert.equal(change.herramental, "5 x 6");
  assert.equal(change.kitHerramental, "");
});

test("dos doblados con el mismo herramental en distinto uso de mayusculas no generan cambio", async () => {
  const core = loadPlannerCore();
  const operations = [
    { id: "prior-mount", ot: "999", secuencia: 1, ct: "5459", descripcion: "DOBLADO", estatus: "PLAN", operationState: "COMPLETADA", maquina: "211", herramental: "3 X 4.5", fechaInicio: "2026-07-12", horaInicio: "16:00", fechaFin: "2026-07-12", horaFin: "18:00", tiempoProd: 120 },
    { id: "bend-a", ot: "100", secuencia: 1, ct: "5459", descripcion: "DOBLADO A", parte: "A", tipoInsercion: "OPERACION", estatus: "PLAN", maquina: "211", herramental: "3 X 4.5", tiempoProd: 20 },
    { id: "bend-b", ot: "200", secuencia: 1, ct: "5459", descripcion: "DOBLADO B", parte: "B", tipoInsercion: "OPERACION", estatus: "PLAN", maquina: "211", herramental: "3 x 4.5", tiempoProd: 20 },
  ];
  const result = await core.schedulePlan({
    operations, workOrders: [{ ot: "999" }, { ot: "100" }, { ot: "200" }], operators: ["OPERADOR 2", "AJUSTADOR"],
    matrix: { "5459::DOBLADO": ["OPERADOR 2"], "5459::DOBLADO_A": ["OPERADOR 2"], "5459::DOBLADO_B": ["OPERADOR 2"], "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL": ["AJUSTADOR"] },
    configuredCapabilities: ["5459::DOBLADO", "5459::DOBLADO_A", "5459::DOBLADO_B", "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL"],
    settings: { optimizationPasses: 1, toolChangeMinutes: 120 }, workSchedule: {},
  }, { planStart: "2026-07-13", horizonDays: 5, executionTime: "2026-07-13T07:00:00" });
  const changes = result.operations.filter((op) => op.tipoInsercion === "CAMBIO_HERRAMENTAL");
  assert.equal(changes.length, 0, "el herramental 3 X 4.5 y 3 x 4.5 son el mismo, no debe generarse cambio");
});

test("el arranque respeta el orden de la lista aunque la primera operacion requiera cambio de herramental", async () => {
  const core = loadPlannerCoreWithSinglePass();
  const operations = [
    { id: "prev-a", ot: "100", secuencia: 1, ct: "100", descripcion: "PREVIO", estatus: "PLAN", operationState: "COMPLETADA", fechaInicio: "2026-07-13", horaInicio: "06:00", fechaFin: "2026-07-13", horaFin: "06:10", tiempoProd: 10 },
    { id: "prev-b", ot: "200", secuencia: 1, ct: "100", descripcion: "PREVIO", estatus: "PLAN", operationState: "COMPLETADA", fechaInicio: "2026-07-13", horaInicio: "06:00", fechaFin: "2026-07-13", horaFin: "06:10", tiempoProd: 10 },
    { id: "change-first", ot: "100", secuencia: 2, ct: "5459", descripcion: "DOBLEZ", parte: "A", estatus: "PLAN", maquina: "211", herramental: "H2", tiempoProd: 5 },
    { id: "keep-mounted", ot: "200", secuencia: 2, ct: "5459", descripcion: "DOBLEZ", parte: "B", estatus: "PLAN", maquina: "211", herramental: "H1", tiempoProd: 40 },
  ];
  const state = {
    selectedOts: ["100", "200"], operations, workOrders: [{ ot: "100" }, { ot: "200" }],
    operators: ["OPERADOR 2", "AJUSTADOR"],
    matrix: { "5459::DOBLEZ": ["OPERADOR 2"], "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL": ["AJUSTADOR"] },
    configuredCapabilities: ["5459::DOBLEZ", "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL"],
    operationPlanStatuses: [{ ot: "200", status: "COMPLETADA_PLAN", machine: "211", toToolKey: "H1/SIN_KIT" }],
    settings: { toolChangeMinutes: 30 }, workSchedule: {},
  };

  for (const strategy of ["balanced", "flow_balanced", "tools"]) {
    const result = await core.schedulePlanOnce(state, { strategy, planStart: "2026-07-13", horizonDays: 1, executionTime: "2026-07-13T07:00:00" });
    const scheduled = result.operations
      .filter((op) => ["change-first", "keep-mounted"].includes(op.id))
      .sort((a, b) => new Date(`${a.fechaInicio}T${a.horaInicio}:00`) - new Date(`${b.fechaInicio}T${b.horaInicio}:00`));
    assert.equal(scheduled[0].id, "change-first", strategy);
  }
});

test("flow balanced agrupa herramental montado antes que adelantar otra fecha requerida", async () => {
  const core = loadPlannerCoreWithSinglePass();
  const operations = [
    { id: "prev-mounted", ot: "100", secuencia: 1, ct: "100", descripcion: "PREVIO", estatus: "PLAN", operationState: "COMPLETADA", fechaInicio: "2026-07-13", horaInicio: "06:00", fechaFin: "2026-07-13", horaFin: "06:10", tiempoProd: 10 },
    { id: "prev-change", ot: "200", secuencia: 1, ct: "100", descripcion: "PREVIO", estatus: "PLAN", operationState: "COMPLETADA", fechaInicio: "2026-07-13", horaInicio: "06:00", fechaFin: "2026-07-13", horaFin: "06:10", tiempoProd: 10 },
    { id: "keep-mounted", ot: "100", secuencia: 2, ct: "5459", descripcion: "DOBLEZ", parte: "A", estatus: "PLAN", prioridad: 9, fechaReq: "2026-07-20", maquina: "211", herramental: "H1", tiempoProd: 20 },
    { id: "urgent-change", ot: "200", secuencia: 2, ct: "5459", descripcion: "DOBLEZ", parte: "B", estatus: "PLAN", prioridad: 1, fechaReq: "2026-07-13", maquina: "211", herramental: "H2", tiempoProd: 20 },
  ];
  const result = await core.schedulePlanOnce({
    selectedOts: ["100", "200"], operations, workOrders: [{ ot: "100" }, { ot: "200" }],
    operators: ["OPERADOR 2", "AJUSTADOR"],
    matrix: { "5459::DOBLEZ": ["OPERADOR 2"], "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL": ["AJUSTADOR"] },
    configuredCapabilities: ["5459::DOBLEZ", "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL"],
    operationPlanStatuses: [{ ot: "100", status: "COMPLETADA_PLAN", machine: "211", toToolKey: "H1/SIN_KIT" }],
    settings: { toolChangeMinutes: 30 }, workSchedule: {},
  }, { strategy: "flow_balanced", planStart: "2026-07-13", horizonDays: 1, executionTime: "2026-07-13T07:00:00" });
  const scheduled = result.operations
    .filter((op) => ["keep-mounted", "urgent-change"].includes(op.id))
    .sort((a, b) => new Date(`${a.fechaInicio}T${a.horaInicio}:00`) - new Date(`${b.fechaInicio}T${b.horaInicio}:00`));
  assert.equal(scheduled[0].id, "keep-mounted");
});

test("un herramental adicional genera una operacion artificial de doblado con capacidad propia", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100", "200", "300"],
    operations: [
      { id: "bend-a", ot: "100", secuencia: 1, ct: "5459", descripcion: "DOBLEZ", estatus: "PLAN", maquina: "211", herramental: "H1", additionalHerramentales: ["H2"], tiempoSetup: 3, tiempoProd: 10 },
      { id: "bend-b", ot: "200", secuencia: 1, ct: "5459", descripcion: "DOBLEZ", estatus: "PLAN", maquina: "211", herramental: "H3", tiempoProd: 10 },
      { id: "cut-after", ot: "100", secuencia: 2, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 5 },
    ],
    workOrders: [{ ot: "100" }, { ot: "200" }, { ot: "300" }],
    operators: ["OPERADOR 2", "AJUSTADOR"],
    matrix: { "5459::DOBLEZ": ["OPERADOR 2"], "CORTE::CORTE": ["OPERADOR 2"], "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL": ["AJUSTADOR"] },
    configuredCapabilities: ["5459::DOBLEZ", "CORTE::CORTE", "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL"],
    settings: { optimizationPasses: 1, toolChangeMinutes: 30 }, workSchedule: {},
  }, { planStart: "2026-07-13", horizonDays: 1, executionTime: "2026-07-13T07:00:00" });
  const artificial = result.operations.find((op) => op.generatedAdditionalTool === true);
  const base = result.operations.find((op) => op.id === "bend-a");
  const successor = result.operations.find((op) => op.id === "cut-after");
  assert.equal(artificial.herramental, "H2");
  assert.equal(artificial.maquina, "211");
  assert.equal(artificial.tiempoSetup, 3);
  assert.equal(artificial.tiempoProd, 10);
  assert.equal(artificial.ct, "5459");
  assert.equal(artificial.operador, "OPERADOR 2");
  assert.ok(new Date(`${artificial.fechaInicio}T${artificial.horaInicio}:00`) >= new Date(`${base.fechaFin}T${base.horaFin}:00`));
  assert.ok(new Date(`${successor.fechaInicio}T${successor.horaInicio}:00`) >= new Date(`${artificial.fechaFin}T${artificial.horaFin}:00`));
  assert.ok(result.operations.some((op) => op.tipoInsercion === "CAMBIO_HERRAMENTAL" && op.toolChangeToHerramental === "H2"));
});

test("un herramental adicional puede usar una maquina propia y legacy sigue heredando", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100"],
    operations: [
      { id: "bend-a", ot: "100", secuencia: 1, ct: "5459", descripcion: "DOBLEZ", estatus: "PLAN", maquina: "211", herramental: "H1", additionalHerramentales: [{ herramental: "H2", machine: "212" }, "H3"], tiempoProd: 10 },
    ],
    workOrders: [{ ot: "100" }],
    operators: ["OPERADOR 2", "AJUSTADOR"],
    matrix: { "5459::DOBLEZ": ["OPERADOR 2"], "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL": ["AJUSTADOR"] },
    configuredCapabilities: ["5459::DOBLEZ", "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL"],
    settings: { optimizationPasses: 1, toolChangeMinutes: 30 }, workSchedule: {},
  }, { planStart: "2026-07-13", horizonDays: 1, executionTime: "2026-07-13T07:00:00" });
  const artificial = result.operations.filter((op) => op.generatedAdditionalTool === true).sort((a, b) => a.secuencia - b.secuencia);
  assert.deepEqual(structuredClone(artificial.map((op) => [op.herramental, op.maquina])), [["H2", "212"], ["H3", "211"]]);
});

test("un doblado sin parte en la operacion hereda el herramental usando el articulo de la OT", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["2159", "2436"],
    operations: [
      { id: "bend-2159", ot: "2159", secuencia: 2, ct: "5459", descripcion: "DOBLEZ DE TUBERIA", parte: "", estatus: "PLAN", maquina: "211", tiempoCiclo: 1.33, cantidadPendiente: 35 },
      { id: "bend-2436", ot: "2436", secuencia: 2, ct: "5459", descripcion: "DOBLEZ DE TUBERIA", parte: "AM 17123-002", estatus: "PLAN", maquina: "211", herramental: "5 x 6", tiempoCiclo: 4, cantidadPendiente: 48 },
    ],
    workOrders: [{ ot: "2159", item: "C 490 UND" }, { ot: "2436", item: "AM 17123-002" }],
    operators: ["OPERADOR 2", "AJUSTADOR"],
    matrix: { "5459::DOBLEZ_DE_TUBERIA": ["OPERADOR 2"], "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL": ["AJUSTADOR"] },
    configuredCapabilities: ["5459::DOBLEZ_DE_TUBERIA", "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL"],
    toolCatalog: [
      { part: "C 490 UND", herramental: "4 x 5", active: true },
      { part: "AM 17123-002", herramental: "5 x 6", active: true },
    ],
    settings: { optimizationPasses: 1, toolChangeMinutes: 30 }, workSchedule: {},
  }, { planStart: "2026-07-14", horizonDays: 5, executionTime: "2026-07-14T07:00:00" });

  assert.equal(result.operations.find((op) => op.id === "bend-2159").herramental, "4 x 5");
  assert.ok(result.operations.some((op) => op.tipoInsercion === "CAMBIO_HERRAMENTAL" &&
    op.toolChangeFromHerramental === "4 x 5" && op.toolChangeToHerramental === "5 x 6"));
});

test("un cambio sin tiempo configurado usa el estandar de 120 minutos", async () => {
  const core = loadPlannerCore();
  const operations = [
    { id: "a", ot: "1", secuencia: 1, ct: "5459", descripcion: "DOBLEZ", parte: "A", estatus: "PLAN", maquina: "211", herramental: "H1", tiempoCiclo: 1, cantidadPendiente: 1 },
    { id: "b", ot: "2", secuencia: 1, ct: "5459", descripcion: "DOBLEZ", parte: "B", estatus: "PLAN", maquina: "211", herramental: "H2", tiempoCiclo: 1, cantidadPendiente: 1 },
  ];
  const result = await core.schedulePlan({
    selectedOts: ["1", "2"], operations, workOrders: [{ ot: "1" }, { ot: "2" }], operators: ["OPERADOR 2", "AJUSTADOR"],
    matrix: { "5459::DOBLEZ": ["OPERADOR 2"], "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL": ["AJUSTADOR"] },
    configuredCapabilities: ["5459::DOBLEZ", "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL"],
    toolCatalog: [{ part: "A", herramental: "H1", toolSetupMinutes: 0 }, { part: "B", herramental: "H2", toolSetupMinutes: 0 }],
    settings: { optimizationPasses: 1, toolChangeMinutes: 0 }, workSchedule: {},
  }, { planStart: "2026-07-13", horizonDays: 5, executionTime: "2026-07-13T07:00:00" });
  const change = result.operations.find((op) => op.tipoInsercion === "CAMBIO_HERRAMENTAL" && op.toolChangeFromHerramental === "H1" && op.toolChangeToHerramental === "H2");
  assert.equal(change?.tiempoSetup, 120);
});

test("el primer herramental sin antecedente usa el estandar de 120 minutos", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["1"],
    operations: [
      { id: "initial-bend", ot: "1", secuencia: 1, ct: "5459", descripcion: "DOBLEZ", parte: "A", estatus: "PLAN", maquina: "211", herramental: "H1", tiempoCiclo: 1, cantidadPendiente: 1 },
    ],
    workOrders: [{ ot: "1", item: "A" }],
    operators: ["OPERADOR 2", "AJUSTADOR"],
    matrix: { "5459::DOBLEZ": ["OPERADOR 2"], "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL": ["AJUSTADOR"] },
    configuredCapabilities: ["5459::DOBLEZ", "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL"],
    toolCatalog: [{ part: "A", herramental: "H1", toolSetupMinutes: 0, kitSetupMinutes: 0 }],
    settings: { optimizationPasses: 1, toolChangeMinutes: 0 }, workSchedule: {},
  }, { planStart: "2026-07-13", horizonDays: 5, executionTime: "2026-07-13T07:00:00" });

  const change = result.operations.find((op) => op.tipoInsercion === "CAMBIO_HERRAMENTAL" &&
    !op.toolChangeFromHerramental && op.toolChangeToHerramental === "H1");
  assert.equal(change?.tiempoSetup, 120);
});

test("un doblado con kit pendiente y sin antecedente genera cambio inicial exportable", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["2474"],
    operations: [
      { id: "bend-2474", ot: "2474", secuencia: 2, ct: "5459", descripcion: "DOBLEZ", parte: "ART-2474", estatus: "PLAN", maquina: "42", herramental: "5 x 6", kitHerramental: "", kitPending: true, tiempoCiclo: 1, cantidadPendiente: 1 },
    ],
    workOrders: [{ ot: "2474", item: "ART-2474" }],
    operators: ["OPERADOR 2", "AJUSTADOR"],
    matrix: { "5459::DOBLEZ": ["OPERADOR 2"], "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL": ["AJUSTADOR"] },
    configuredCapabilities: ["5459::DOBLEZ", "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL"],
    toolCatalog: [{ part: "ART-2474", herramental: "5 x 6", toolSetupMinutes: 0, kitSetupMinutes: 0, active: true }],
    settings: { optimizationPasses: 1, toolChangeMinutes: 0 }, workSchedule: {},
  }, { planStart: "2026-08-10", horizonDays: 5, executionTime: "2026-08-10T07:00:00" });

  const change = result.operations.find((op) => op.tipoInsercion === "CAMBIO_HERRAMENTAL" && op.ot === "2474");
  assert.equal(change?.toolChangeFromHerramental, "");
  assert.equal(change?.toolChangeToHerramental, "5 x 6");
  assert.equal(change?.toolChangeToKit, "");
  assert.equal(change?.parte, "ART-2474");
  assert.equal(change?.herramental, "5 x 6");
  assert.equal(change?.kitHerramental, "");
  assert.equal(change?.tiempoSetup, 120);
  assert.ok(result.lastSchedule.scheduledOts.includes("2474"));
});

test("una fecha vieja del borrador movible no cuenta como antecedente de herramental", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["2159"],
    operations: [
      { id: "bend-2159", ot: "2159", secuencia: 10, ct: "5459", descripcion: "DOBLEZ DE TUBERIA", parte: "C 490 UND", estatus: "PLAN", maquina: "211", herramental: "4 x 5", tiempoCiclo: 1.33, cantidadPendiente: 35, fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "07:57" },
    ],
    workOrders: [{ ot: "2159", item: "C 490 UND" }],
    operators: ["OPERADOR 2", "AJUSTADOR"],
    matrix: { "5459::DOBLEZ_DE_TUBERIA": ["OPERADOR 2"], "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL": ["AJUSTADOR"] },
    configuredCapabilities: ["5459::DOBLEZ_DE_TUBERIA", "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL"],
    toolCatalog: [{ part: "C 490 UND", herramental: "4 x 5", toolSetupMinutes: 0 }],
    settings: { optimizationPasses: 1, toolChangeMinutes: 120 }, workSchedule: {},
  }, { planStart: "2026-07-14", horizonDays: 5, executionTime: "2026-07-14T07:00:00" });

  const initialChange = result.operations.find((op) => op.tipoInsercion === "CAMBIO_HERRAMENTAL" &&
    !op.toolChangeFromHerramental && op.toolChangeToHerramental === "4 x 5");
  assert.equal(initialChange?.tiempoSetup, 120);
});

test("un plan historico pendiente no cuenta como herramental colocado", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["2159"],
    operations: [
      { id: "bend-2159", ot: "2159", secuencia: 10, ct: "5459", descripcion: "DOBLEZ DE TUBERIA", parte: "C 490 UND", estatus: "PLAN", maquina: "211", herramental: "4 x 5", tiempoCiclo: 1.33, cantidadPendiente: 35 },
    ],
    machineToolHistory: [
      { id: "published-old", snapshotId: "published-1", ot: "2159", machine: "211", herramental: "4 x 5", endDate: "2026-07-13", endTime: "09:00" },
    ],
    workOrders: [{ ot: "2159", item: "C 490 UND" }],
    operators: ["OPERADOR 2", "AJUSTADOR"],
    matrix: { "5459::DOBLEZ_DE_TUBERIA": ["OPERADOR 2"], "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL": ["AJUSTADOR"] },
    configuredCapabilities: ["5459::DOBLEZ_DE_TUBERIA", "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL"],
    toolCatalog: [{ part: "C 490 UND", herramental: "4 x 5", toolSetupMinutes: 0 }],
    settings: { optimizationPasses: 1, toolChangeMinutes: 120 }, workSchedule: {},
  }, { planStart: "2026-07-14", horizonDays: 5, executionTime: "2026-07-14T07:00:00" });

  const initialChange = result.operations.find((op) => op.tipoInsercion === "CAMBIO_HERRAMENTAL" &&
    !op.toolChangeFromHerramental && op.toolChangeToHerramental === "4 x 5");
  assert.equal(initialChange?.tiempoSetup, 120);
});

test("un doblado sin recursos conserva identidad y diagnostica maquina y herramental", async () => {
  const core = loadPlannerCore();
  const operation = {
    id: "ct-5459-real", ot: "2159", secuencia: 10, ct: "5459", descripcion: "DOBLEZ DE TUBO",
    parte: "C 490 UND", tipoInsercion: "OPERACION", estatus: "PLAN", maquina: "", herramental: "", kitHerramental: "",
  };
  const issues = core.planningConfigurationIssues({
    operations: [operation], operators: ["OPERADOR 2"],
    matrix: { "5459::DOBLEZ_DE_TUBO": ["OPERADOR 2"] },
    configuredCapabilities: ["5459::DOBLEZ_DE_TUBO"], machines: [], toolCatalog: [],
  }, [operation]);
  assert.equal(operation.id, "ct-5459-real");
  assert.equal(operation.ot, "2159");
  assert.equal(operation.secuencia, 10);
  assert.ok(issues.some((issue) => issue.code === "MISSING_MACHINE" && issue.operationId === operation.id));
  assert.ok(issues.some((issue) => issue.code === "MISSING_TOOL" && issue.operationId === operation.id));
});

test("la validacion reconstruye el indice de OTs serializado como objeto", async () => {
  const core = loadPlannerCore();
  const operation = {
    id: "bend-2786", ot: "2786", secuencia: 10, ct: "5459", descripcion: "DOBLEZ DE TUBO",
    parte: "", estatus: "PLAN", maquina: "211", herramental: "",
  };
  const state = {
    __workOrdersByOt: {},
    workOrders: [{ ot: "2786", item: "E01980780MS" }],
    configuredCapabilities: ["5459::DOBLEZ_DE_TUBO"],
    matrix: { "5459::DOBLEZ_DE_TUBO": ["OPERADOR 2"] },
    operators: ["OPERADOR 2"],
    toolCatalog: [{ part: "E01980780MS", herramental: "H-2786" }],
  };

  const issues = core.planningConfigurationIssues(state, [operation]);

  assert.equal(issues.some((issue) => issue.code === "MISSING_TOOL"), false);
});

test("una operacion sin hueco conserva OT, secuencia y causa diagnostica", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    operations: [{ id: "missing", ot: "300", secuencia: 7, ct: "CORTE", descripcion: "CORTE", tipoInsercion: "OPERACION", estatus: "PLAN", tiempoProd: 20 }],
    workOrders: [{ ot: "300" }], matrix: { "CORTE::CORTE": [] }, operators: [], settings: { optimizationPasses: 1 }, workSchedule: {},
  }, { planStart: "2026-07-13", horizonDays: 1, executionTime: "2026-07-13T07:00:00" });
  const diagnostic = result.lastSchedule.diagnostics.find((item) => item.code === "UNSCHEDULED");
  assert.equal(diagnostic.ot, "300");
  assert.equal(diagnostic.sequence, 7);
  assert.match(diagnostic.cause, /operador|capacidad|horizonte/i);
});

test("RULE-REP-011/A: la pendiente no espera el fin de su predecesora completada y no se ancla a la sucesora", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100"],
    lockedOts: [],
    operations: [
      { id: "pred", ot: "100", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", planStatus: "COMPLETADA_PLAN", operador: "OP 1", fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "07:10", tiempoProd: 10 },
      { id: "pend", ot: "100", secuencia: 2, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", planStatus: "PENDIENTE", tiempoProd: 20 },
      { id: "succ", ot: "100", secuencia: 3, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", planStatus: "COMPLETADA_PLAN", operador: "OP 1", fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "07:10", tiempoProd: 10 },
    ],
    workOrders: [{ ot: "100" }],
    matrix: { "CORTE::CORTE": ["OP 1"] },
    configuredCapabilities: ["CORTE::CORTE"],
    operators: ["OP 1"],
    settings: { optimizationPasses: 1, flowBalancedEnabled: false },
    workSchedule: {},
  }, {
    planStart: "2026-07-13",
    horizonDays: 5,
    executionTime: "2026-07-13T07:00:00",
    respectPlanStart: true,
  });

  const pending = result.operations.find((item) => item.id === "pend");
  assert.equal(
    result.lastSchedule.diagnostics.some((item) => item.code === "UNSCHEDULED" && item.operationId === "pend"),
    false,
    "la pendiente encerrada por completadas no debe quedar sin hueco"
  );
  assert.equal(pending.fechaInicio, "2026-07-13");
  assert.equal(pending.horaInicio, "07:00", "la pendiente arranca en la ventana: la completada no es predecesora (A)");
  assert.ok(pending.horaFin > pending.horaInicio, "debe tener fin posterior al inicio");
  assert.ok(result.lastSchedule.scheduledOts.includes("100"), "la OT con pendiente agendada debe quedar en scheduledOts");
  const pred = result.operations.find((item) => item.id === "pred");
  const succ = result.operations.find((item) => item.id === "succ");
  assert.deepEqual([pred.horaInicio, pred.horaFin], ["07:00", "07:10"], "las completadas conservan sus fechas historicas");
  assert.deepEqual([succ.horaInicio, succ.horaFin], ["07:00", "07:10"], "las completadas conservan sus fechas historicas");
});

test("expone metricas comunes finitas para comparar estrategias", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100", "200"],
    operations: [
      { id: "first", ot: "100", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", locked: true, operador: "OP 1", tiempoProd: 60, fechaReq: "2026-07-12", prioridad: 1, fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "08:00" },
      { id: "second", ot: "200", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", locked: true, operador: "OP 2", tiempoProd: 60, fechaReq: "2026-07-13", prioridad: 50, fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "08:00" },
    ],
    workOrders: [{ ot: "100" }, { ot: "200" }], matrix: { "CORTE::CORTE": ["OP 1", "OP 2"] }, configuredCapabilities: ["CORTE::CORTE"],
    operators: ["OP 1", "OP 2"], settings: { optimizationPasses: 1 }, workSchedule: {},
  }, { planStart: "2026-07-13", horizonDays: 1, executionTime: "2026-07-13T07:00:00" });
  const metrics = result.lastSchedule.optimization.metrics;

  for (const key of ["weightedTardinessMinutes", "averageFlowMinutes", "avoidableIdleMinutes", "toolChanges", "maxWip", "score"]) {
    assert.equal(Number.isFinite(metrics[key]), true, key);
  }
  assert.deepEqual(
    JSON.parse(JSON.stringify({
      weightedTardinessMinutes: metrics.weightedTardinessMinutes,
      averageFlowMinutes: metrics.averageFlowMinutes,
      avoidableIdleMinutes: metrics.avoidableIdleMinutes,
      toolChanges: metrics.toolChanges,
      maxWip: metrics.maxWip,
      resourceUtilization: metrics.resourceUtilization,
    })),
    {
      weightedTardinessMinutes: 90000,
      averageFlowMinutes: 60,
      avoidableIdleMinutes: 0,
      toolChanges: 0,
      maxWip: 2,
      resourceUtilization: { "OPERADOR:OP 1": 1, "OPERADOR:OP 2": 1 },
    },
  );
});

test("flow balanced agrega como maximo una estrategia y conserva el conjunto legado al desactivarse", async () => {
  const core = loadPlannerCore();
  const state = {
    operations: [], workOrders: [], settings: { optimizationPasses: 4 }, workSchedule: {},
  };
  const options = { planStart: "2026-07-13", horizonDays: 1, executionTime: "2026-07-13T07:00:00", earlyStop: false };
  const disabled = await core.schedulePlan({ ...state, settings: { ...state.settings, flowBalancedEnabled: false } }, options);
  const enabled = await core.schedulePlan({ ...state, settings: { ...state.settings, flowBalancedEnabled: true } }, options);
  const disabledNames = disabled.lastSchedule.optimization.strategiesEvaluated.map((item) => item.strategy);
  const enabledNames = enabled.lastSchedule.optimization.strategiesEvaluated.map((item) => item.strategy);

  assert.deepEqual([...disabledNames].sort(), ["balanced", "finish", "idle", "load", "makespan", "tools"]);
  assert.deepEqual([...enabledNames.filter((name) => !disabledNames.includes(name))], ["flow_balanced"]);
  assert.ok(enabledNames.length <= disabledNames.length + 1);
});

test("lastSchedule registra metricas completas por estrategia para auditoria y reversion", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({ operations: [], workOrders: [], settings: { optimizationPasses: 1 }, workSchedule: {} }, {
    planStart: "2026-07-13", horizonDays: 1, executionTime: "2026-07-13T07:00:00",
  });
  const optimization = result.lastSchedule.optimization;
  const metricKeys = ["operatorConflicts", "unscheduled", "weightedTardinessMinutes", "averageFlowMinutes", "avoidableIdleMinutes", "toolChanges", "score"];

  assert.ok(optimization.strategiesEvaluated.length > 0);
  for (const item of optimization.strategiesEvaluated) {
    assert.ok(item.metrics, item.strategy);
    for (const key of metricKeys) assert.equal(Number.isFinite(item.metrics[key]), true, `${item.strategy}.${key}`);
  }
  assert.deepEqual(
    optimization.strategiesEvaluated.find((item) => item.strategy === optimization.selectedStrategy).metrics,
    optimization.metrics,
  );
});

function legacySelectionFixture(flowBalancedEnabled) {
  return {
    selectedOts: ["100", "101", "102", "103", "104"],
    operations: [
      { id: "o0", ot: "100", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 183, prioridad: 67, fechaReq: "2026-07-13" },
      { id: "o1", ot: "101", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 234, prioridad: 1, fechaReq: "2026-07-13" },
      { id: "o2", ot: "102", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 45, prioridad: 34, fechaReq: "2026-07-13" },
      { id: "o3", ot: "103", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 96, prioridad: 67, fechaReq: "2026-07-13" },
      { id: "o4", ot: "104", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 147, prioridad: 1, fechaReq: "2026-07-13" },
    ],
    workOrders: ["100", "101", "102", "103", "104"].map((ot) => ({ ot })),
    matrix: { "CORTE::CORTE": ["OP 1", "OP 2"] }, configuredCapabilities: ["CORTE::CORTE"],
    operators: ["OP 1", "OP 2"], settings: { optimizationPasses: 3, flowBalancedEnabled }, workSchedule: {},
  };
}

test("desactivar flow balanced conserva operaciones, fechas y recursos existentes", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan(legacySelectionFixture(false), {
    planStart: "2026-07-13", horizonDays: 5, executionTime: "2026-07-13T07:00:00",
  });

  assert.equal(result.lastSchedule.optimization.selectedStrategy, "balanced");
  assert.equal(result.lastSchedule.optimization.strategiesEvaluated.some((item) => item.strategy === "flow_balanced"), false);
  assert.deepEqual(
    JSON.parse(JSON.stringify(result.operations.map(({ id, operador, fechaInicio, horaInicio, fechaFin, horaFin }) => ({ id, operador, fechaInicio, horaInicio, fechaFin, horaFin })))),
    [
      { id: "o1", operador: "OP 2", fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "10:54" },
      { id: "o4", operador: "OP 1", fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "09:27" },
      { id: "o2", operador: "OP 1", fechaInicio: "2026-07-13", horaInicio: "09:27", fechaFin: "2026-07-13", horaFin: "10:12" },
      { id: "o3", operador: "OP 1", fechaInicio: "2026-07-13", horaInicio: "10:12", fechaFin: "2026-07-13", horaFin: "11:48" },
      { id: "o0", operador: "OP 2", fechaInicio: "2026-07-13", horaInicio: "10:54", fechaFin: "2026-07-13", horaFin: "13:57" },
    ],
  );
});

test("flow balanced no desplaza al ganador legado con empate de puntuacion", async () => {
  const core = loadPlannerCore();
  const options = { planStart: "2026-07-13", horizonDays: 5, executionTime: "2026-07-13T07:00:00", earlyStop: false };
  const legacy = await core.schedulePlan(legacySelectionFixture(false), options);
  const enabled = await core.schedulePlan(legacySelectionFixture(true), options);
  const legacyMetrics = enabled.lastSchedule.optimization.strategiesEvaluated
    .find((item) => item.strategy === legacy.lastSchedule.optimization.selectedStrategy);
  const flowMetrics = enabled.lastSchedule.optimization.strategiesEvaluated
    .find((item) => item.strategy === "flow_balanced");

  assert.equal(flowMetrics.score, legacyMetrics.score);
  assert.equal(enabled.lastSchedule.optimization.selectedStrategy, legacy.lastSchedule.optimization.selectedStrategy);
});

test("flow balanced conserva subcontrato, exclusiones, completadas, bloqueos y calendario", async () => {
  const core = loadPlannerCore();
  const baseState = {
    selectedOts: ["100", "200", "300", "400", "500"],
    lockedOts: ["400"],
    excludedCapabilities: ["999::SIN_CONFIGURAR"],
    operations: [
      { id: "sub", ot: "100", secuencia: 1, ct: "519", descripcion: "MAKA", tipoInsercion: "SUBCONTRATO", estatus: "PLAN" },
      { id: "excluded", ot: "200", secuencia: 1, ct: "999", descripcion: "SIN CONFIGURAR", estatus: "PLAN", planStatus: "COMPLETADA_PLAN", locked: true, operador: "OP 1", fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "17:00" },
      { id: "done", ot: "300", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", planStatus: "COMPLETADA_PLAN", operador: "OP 1", fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "12:00", tiempoProd: 300 },
      { id: "locked", ot: "400", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", planStatus: "COMPLETADA_PLAN", locked: true, operador: "OP 1", fechaInicio: "2026-07-13", horaInicio: "13:00", fechaFin: "2026-07-13", horaFin: "14:00", tiempoProd: 60 },
      { id: "pending", ot: "500", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 20 },
    ],
    workOrders: ["100", "200", "300", "400", "500"].map((ot) => ({ ot })),
    otConfigurations: { 100: { ot: "100", subcontractType: "MAKA", subcontractDays: 1 } },
    matrix: { CORTE: ["OP 1"] }, operators: ["OP 1"],
    calendarExceptions: [{ date: "2026-07-13", concept: "OPERADOR", resource: "OP 1", start: "09:00", end: "10:00" }],
    settings: { optimizationPasses: 1, finiteCapacity: true }, workSchedule: {},
  };
  const options = { planStart: "2026-07-13", horizonDays: 5, executionTime: "2026-07-13T07:00:00" };

  for (const flowBalancedEnabled of [false, true]) {
    const result = await core.schedulePlan({ ...baseState, settings: { ...baseState.settings, flowBalancedEnabled } }, options);
    const byId = Object.fromEntries(result.operations.map((op) => [op.id, op]));
    assert.deepEqual([byId.done.fechaInicio, byId.done.horaInicio, byId.done.fechaFin, byId.done.horaFin], ["2026-07-13", "07:00", "2026-07-13", "12:00"]);
    assert.deepEqual([byId.locked.fechaInicio, byId.locked.horaInicio, byId.locked.fechaFin, byId.locked.horaFin], ["2026-07-13", "13:00", "2026-07-13", "14:00"]);
    assert.equal(byId.pending.horaInicio, "07:00", "la completada no reserva capacidad de operador");
    assert.equal(byId.sub.fechaFin, "2026-07-14");
    assert.equal(result.lastSchedule.operatorConflicts, 0);
    assert.equal(result.lastSchedule.diagnostics.some((item) => item.operationId === "excluded"), false);
  }
});

test("flow balanced conserva maquinas, herramentales y capacidad finita o no finita", async () => {
  const core = loadPlannerCore();
  const options = { planStart: "2026-07-13", horizonDays: 5, executionTime: "2026-07-13T07:00:00" };
  const finiteState = {
    selectedOts: ["100", "200"], lockedOts: ["100"],
    operations: [
      { id: "prior", ot: "100", secuencia: 1, ct: "5459", descripcion: "DOBLEZ", estatus: "PLAN", planStatus: "COMPLETADA_PLAN", locked: true, operador: "OP B", maquina: "M1", herramental: "H1", fechaInicio: "2026-07-13", horaInicio: "06:00", fechaFin: "2026-07-13", horaFin: "07:00", tiempoProd: 60 },
      { id: "pending-bend", ot: "200", secuencia: 1, ct: "5459", descripcion: "DOBLEZ", estatus: "PLAN", operador: "OP B", maquina: "M1", herramental: "H2", tiempoProd: 20 },
    ],
    workOrders: [{ ot: "100" }, { ot: "200" }], operators: ["OP B", "AJUSTADOR"],
    matrix: { "5459::DOBLEZ": ["OP B"], "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL": ["AJUSTADOR"] },
    configuredCapabilities: ["5459::DOBLEZ", "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL"],
    settings: { optimizationPasses: 1, finiteCapacity: true, toolChangeMinutes: 30 }, workSchedule: {},
  };
  const nonFiniteState = {
    selectedOts: ["300", "400"],
    operations: ["300", "400"].map((ot) => ({ id: `nonfinite-${ot}`, ot, secuencia: 1, ct: "NOFIN", descripcion: "INSPECCION", estatus: "PLAN", tiempoProd: 20 })),
    workOrders: [{ ot: "300" }, { ot: "400" }], matrix: { NOFIN: ["OP N"] }, operators: ["OP N"],
    capacityModes: { NOFIN: "NO_FINITA" }, settings: { optimizationPasses: 1 }, workSchedule: {},
  };

  for (const flowBalancedEnabled of [false, true]) {
    const finite = await core.schedulePlan({ ...finiteState, settings: { ...finiteState.settings, flowBalancedEnabled } }, options);
    const bend = finite.operations.find((op) => op.id === "pending-bend");
    const change = finite.operations.find((op) => op.tipoInsercion === "CAMBIO_HERRAMENTAL" && op.toolChangeToHerramental === "H2");
    assert.ok(change);
    assert.equal(bend.maquina, "M1");
    assert.ok(new Date(`${bend.fechaInicio}T${bend.horaInicio}:00`) >= new Date(`${change.fechaFin}T${change.horaFin}:00`));
    assert.equal(finite.lastSchedule.operatorConflicts, 0);

    const nonFinite = await core.schedulePlan({ ...nonFiniteState, settings: { ...nonFiniteState.settings, flowBalancedEnabled } }, options);
    assert.deepEqual([...nonFinite.operations.map((op) => op.horaInicio)], ["07:00", "07:00"]);
    assert.equal(nonFinite.lastSchedule.operatorConflicts, 0);
  }
});

test("las metricas no cuentan como evitable la espera obligatoria por cambio de herramental", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100", "200"], lockedOts: ["100"],
    operations: [
      { id: "prior", ot: "100", secuencia: 1, ct: "5459", descripcion: "DOBLEZ", estatus: "PLAN", planStatus: "COMPLETADA_PLAN", locked: true, operador: "OP B", maquina: "M1", herramental: "H1", fechaInicio: "2026-07-13", horaInicio: "06:00", fechaFin: "2026-07-13", horaFin: "07:00", tiempoProd: 60 },
      { id: "pending", ot: "200", secuencia: 1, ct: "5459", descripcion: "DOBLEZ", estatus: "PLAN", operador: "OP B", maquina: "M1", herramental: "H2", tiempoProd: 20 },
    ],
    workOrders: [{ ot: "100" }, { ot: "200" }], operators: ["OP B", "AJUSTADOR"],
    matrix: { "5459::DOBLEZ": ["OP B"], "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL": ["AJUSTADOR"] },
    configuredCapabilities: ["5459::DOBLEZ", "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL"],
    settings: { optimizationPasses: 1, toolChangeMinutes: 30 }, workSchedule: {},
  }, { planStart: "2026-07-13", horizonDays: 5, executionTime: "2026-07-13T07:00:00" });
  const metrics = result.lastSchedule.optimization.metrics;

  assert.equal(metrics.avoidableIdleMinutes, 0);
  assert.equal(metrics.toolChanges, 1);
});

test("las metricas cuentan trabajo diferido que cabe en un hueco disponible", async () => {
  const core = loadPlannerCore();
  const metrics = core.evaluatePlan({
    lockedOts: ["100", "101"],
    operations: [
      { id: "before-gap", ot: "100", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", historical: true, locked: true, operador: "OP 1", tiempoProd: 60, fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "08:00" },
      { id: "after-gap", ot: "101", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", historical: true, locked: true, operador: "OP 1", tiempoProd: 60, fechaInicio: "2026-07-13", horaInicio: "09:00", fechaFin: "2026-07-13", horaFin: "10:00" },
      { id: "deferred", ot: "200", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", operador: "OP 1", tiempoProd: 30, fechaInicio: "2026-07-13", horaInicio: "10:00", fechaFin: "2026-07-13", horaFin: "10:30" },
    ],
    workOrders: [{ ot: "100" }, { ot: "101" }, { ot: "200" }],
    matrix: { "CORTE::CORTE": ["OP 1"] }, configuredCapabilities: ["CORTE::CORTE"],
    operators: ["OP 1"], settings: {}, workSchedule: {}, lastSchedule: { changes: 0, unscheduled: 0, operatorConflicts: 0 },
  });

  assert.equal(metrics.avoidableIdleMinutes, 30);
});

test("las metricas no reutilizan una operacion diferida entre dos huecos", async () => {
  const core = loadPlannerCore();
  const metrics = core.evaluatePlan({
    lockedOts: ["100", "101", "102"],
    operations: [
      { id: "before-first-gap", ot: "100", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", historical: true, locked: true, operador: "OP 1", tiempoProd: 60, fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "08:00" },
      { id: "between-gaps", ot: "101", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", historical: true, locked: true, operador: "OP 1", tiempoProd: 60, fechaInicio: "2026-07-13", horaInicio: "09:00", fechaFin: "2026-07-13", horaFin: "10:00" },
      { id: "after-second-gap", ot: "102", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", historical: true, locked: true, operador: "OP 1", tiempoProd: 60, fechaInicio: "2026-07-13", horaInicio: "11:00", fechaFin: "2026-07-13", horaFin: "12:00" },
      { id: "deferred", ot: "200", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", operador: "OP 1", tiempoProd: 30, fechaInicio: "2026-07-13", horaInicio: "12:00", fechaFin: "2026-07-13", horaFin: "12:30" },
    ],
    workOrders: ["100", "101", "102", "200"].map((ot) => ({ ot })),
    matrix: { "CORTE::CORTE": ["OP 1"] }, configuredCapabilities: ["CORTE::CORTE"],
    operators: ["OP 1"], settings: {}, workSchedule: {}, lastSchedule: { changes: 0, unscheduled: 0, operatorConflicts: 0 },
  });

  assert.equal(metrics.avoidableIdleMinutes, 30);
});

test("las metricas no inflan un hueco con una operacion que tarda mas por rendimiento", async () => {
  const core = loadPlannerCore();
  const metrics = core.evaluatePlan({
    lockedOts: ["100", "101"],
    operations: [
      { id: "before-gap", ot: "100", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", historical: true, locked: true, operador: "OP 1", tiempoProd: 60, fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "08:00" },
      { id: "after-gap", ot: "101", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", historical: true, locked: true, operador: "OP 1", tiempoProd: 60, fechaInicio: "2026-07-13", horaInicio: "09:00", fechaFin: "2026-07-13", horaFin: "10:00" },
      { id: "deferred", ot: "200", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", operador: "OP 1", tiempoProd: 60, fechaInicio: "2026-07-13", horaInicio: "10:00", fechaFin: "2026-07-13", horaFin: "11:00" },
    ],
    workOrders: [{ ot: "100" }, { ot: "101" }, { ot: "200" }],
    matrix: { "CORTE::CORTE": ["OP 1"] }, configuredCapabilities: ["CORTE::CORTE"],
    operators: ["OP 1"], operatorPerformance: { "OP 1": 50 }, settings: {}, workSchedule: {},
    lastSchedule: { changes: 0, unscheduled: 0, operatorConflicts: 0 },
  });

  assert.equal(metrics.avoidableIdleMinutes, 0);
});

test("las metricas excluyen huecos sin capacidad elegible por calendario, maquina o ausencia de trabajo", async () => {
  const core = loadPlannerCore();
  const fixed = [
    { id: "before-gap", ot: "100", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", historical: true, locked: true, operador: "OP 1", tiempoProd: 60, fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "08:00" },
    { id: "after-gap", ot: "101", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", historical: true, locked: true, operador: "OP 1", tiempoProd: 60, fechaInicio: "2026-07-13", horaInicio: "09:00", fechaFin: "2026-07-13", horaFin: "10:00" },
  ];
  const deferred = { id: "deferred", ot: "200", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", operador: "OP 1", tiempoProd: 30, fechaInicio: "2026-07-13", horaInicio: "10:00", fechaFin: "2026-07-13", horaFin: "10:30" };
  const base = (operations, extra = {}) => ({
    operations, workOrders: [{ ot: "100" }, { ot: "101" }, { ot: "200" }], matrix: { "CORTE::CORTE": ["OP 1"] },
    lockedOts: ["100", "101", "300"],
    configuredCapabilities: ["CORTE::CORTE"], operators: ["OP 1", "OP 2"], settings: {}, workSchedule: {},
    lastSchedule: { changes: 0, unscheduled: 0, operatorConflicts: 0 }, ...extra,
  });

  const calendar = core.evaluatePlan(base([...fixed, deferred], {
    calendarExceptions: [{ date: "2026-07-13", concept: "OPERADOR", resource: "OP 1", start: "08:00", end: "09:00" }],
  }));
  const machine = core.evaluatePlan(base([...fixed, { ...deferred, maquina: "M1" }, {
    id: "machine-block", ot: "300", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", historical: true, locked: true, operador: "OP 2", maquina: "M1", tiempoProd: 60, fechaInicio: "2026-07-13", horaInicio: "08:00", fechaFin: "2026-07-13", horaFin: "09:00",
  }]));
  const noWork = core.evaluatePlan(base(fixed));

  assert.equal(calendar.avoidableIdleMinutes, 0);
  assert.equal(machine.avoidableIdleMinutes, 0);
  assert.equal(noWork.avoidableIdleMinutes, 0);
});

test("un empate de puntuacion conserva la estrategia existente", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({ operations: [], workOrders: [], settings: { optimizationPasses: 1 }, workSchedule: {} }, {
    planStart: "2026-07-13", horizonDays: 1, executionTime: "2026-07-13T07:00:00",
  });

  assert.equal(result.lastSchedule.optimization.selectedStrategy, "balanced");
});

function flowFixture(operations, extra = {}) {
  const capabilities = [...new Set(operations.map((op) => `${op.ct}::${op.descripcion}`))];
  return {
    selectedOts: [...new Set(operations.map((op) => op.ot))],
    operations,
    workOrders: [...new Set(operations.map((op) => op.ot))].map((ot) => ({ ot })),
    matrix: Object.fromEntries(capabilities.map((key) => [key, ["OP 1"]])),
    configuredCapabilities: capabilities,
    operators: ["OP 1"],
    settings: { optimizationPasses: 1, flowWipTarget: 1 },
    workSchedule: {},
    ...extra,
  };
}

function assertFlowEvaluated(result) {
  assert.ok(
    result.lastSchedule.optimization.strategiesEvaluated.some((item) => item.strategy === "flow_balanced"),
    "flow_balanced no fue evaluada",
  );
}

test("flow balanced reduce flujo promedio y WIP terminando una OT antes de abrir otra", async () => {
  const core = loadPlannerCore();
  const operations = ["100", "200"].flatMap((ot) => [1, 2].map((secuencia) => ({
    id: `${ot}-${secuencia}`, ot, secuencia, ct: "CORTE", descripcion: "CORTE",
    estatus: "PLAN", tiempoProd: 60, prioridad: 10, fechaReq: "2026-07-20",
  })));
  const options = {
    planStart: "2026-07-13", horizonDays: 5, executionTime: "2026-07-13T07:00:00",
    earlyStop: false,
  };
  const result = await core.schedulePlan(flowFixture(operations), options);
  const legacy = await core.schedulePlan(flowFixture(operations, {
    settings: { optimizationPasses: 1, flowWipTarget: 1, flowBalancedEnabled: false },
  }), options);
  const flowAudit = result.lastSchedule.optimization.strategiesEvaluated.find((item) => item.strategy === "flow_balanced");
  const legacyAudit = result.lastSchedule.optimization.strategiesEvaluated
    .find((item) => item.strategy === legacy.lastSchedule.optimization.selectedStrategy);

  assertFlowEvaluated(result);
  assert.equal(result.lastSchedule.optimization.strategiesEvaluated.length, 4);
  assert.equal(result.lastSchedule.optimization.selectedStrategy, "flow_balanced");
  assert.ok(flowAudit.metrics.score < legacyAudit.metrics.score);
  assert.ok(flowAudit.metrics.operatorConflicts <= legacyAudit.metrics.operatorConflicts);
  assert.ok(flowAudit.metrics.unscheduled <= legacyAudit.metrics.unscheduled);
  assert.equal(result.lastSchedule.optimization.metrics.averageFlowMinutes, 120);
  assert.equal(result.lastSchedule.optimization.metrics.maxWip, 1);
});

test("flow balanced abre otra OT si ninguna OT activa tiene operacion elegible", async () => {
  const core = loadPlannerCore();
  const operations = [
    { id: "active-first", ot: "100", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 60 },
    { id: "active-blocked", ot: "100", secuencia: 2, ct: "PINTURA", descripcion: "PINTURA", estatus: "PLAN", tiempoProd: 60 },
    { id: "other", ot: "200", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 30 },
    { id: "other-second", ot: "200", secuencia: 2, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 30 },
    { id: "third", ot: "300", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 30 },
    { id: "third-second", ot: "300", secuencia: 2, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 30 },
  ];
  const state = flowFixture(operations);
  state.matrix["PINTURA::PINTURA"] = [];
  const result = await core.schedulePlan(state, {
    planStart: "2026-07-13", horizonDays: 1, executionTime: "2026-07-13T07:00:00",
    earlyStop: false,
  });

  assertFlowEvaluated(result);
  assert.equal(result.lastSchedule.optimization.selectedStrategy, "flow_balanced");
  assert.ok(result.operations.find((op) => op.id === "other").fechaInicio);
  assert.equal(result.operations.find((op) => op.id === "active-blocked").fechaInicio, "");
});

test("flow balanced reparte trabajo entre operadores equivalentes por carga proyectada", async () => {
  const core = loadPlannerCore();
  const operations = [
    ...["100", "200"].flatMap((ot) => [1, 2].map((secuencia) => ({
      id: `serial-${ot}-${secuencia}`, ot, secuencia, ct: "SERIAL", descripcion: "SERIAL",
      estatus: "PLAN", tiempoProd: 60, prioridad: 1, fechaReq: "2026-07-14",
    }))),
    ...["300", "400"].map((ot) => ({
      id: `flex-${ot}`, ot, secuencia: 1, ct: "FLEX", descripcion: "FLEX",
      estatus: "PLAN", tiempoProd: 60, prioridad: 50, fechaReq: "2026-07-20",
    })),
  ];
  const state = flowFixture(operations, {
    matrix: { "SERIAL::SERIAL": ["OP 0"], "FLEX::FLEX": ["OP 1", "OP 2"] },
    configuredCapabilities: ["SERIAL::SERIAL", "FLEX::FLEX"],
    operators: ["OP 0", "OP 1", "OP 2"],
  });
  const result = await core.schedulePlan(state, {
    planStart: "2026-07-13", horizonDays: 1, executionTime: "2026-07-13T07:00:00",
    earlyStop: false,
  });

  assertFlowEvaluated(result);
  assert.equal(result.lastSchedule.optimization.selectedStrategy, "flow_balanced");
  assert.deepEqual([...new Set(result.operations.filter((op) => op.ct === "FLEX").map((op) => op.operador))].sort(), ["OP 1", "OP 2"]);
});

test("flow balanced conserva el fallback de un minuto para una operacion sin tiempo", async () => {
  const core = loadPlannerCore();
  const operations = [
    { id: "without-time", ot: "100", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN" },
    { id: "second", ot: "100", secuencia: 2, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 1 },
    { id: "other", ot: "200", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 60 },
    { id: "other-second", ot: "200", secuencia: 2, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 60 },
  ];
  const result = await core.schedulePlan(flowFixture(operations), {
    planStart: "2026-07-13", horizonDays: 1, executionTime: "2026-07-13T07:00:00",
    earlyStop: false,
  });
  const fallback = result.operations.find((op) => op.id === "without-time");

  assertFlowEvaluated(result);
  assert.equal(result.lastSchedule.optimization.selectedStrategy, "flow_balanced");
  assert.equal(
    new Date(`${fallback.fechaFin}T${fallback.horaFin}:00`) - new Date(`${fallback.fechaInicio}T${fallback.horaInicio}:00`),
    60000,
  );
});

test("flow balanced conserva precedencia y bloqueos", async () => {
  const core = loadPlannerCore();
  const operations = [
    { id: "fixed", ot: "100", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", locked: true, operador: "OP 1", tiempoProd: 120, fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "09:00" },
    { id: "successor", ot: "200", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 30 },
    { id: "other-first", ot: "300", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 30 },
    { id: "other-second", ot: "300", secuencia: 2, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 30 },
    { id: "third-first", ot: "400", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 30 },
    { id: "third-second", ot: "400", secuencia: 2, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 30 },
  ];
  const result = await core.schedulePlan(flowFixture(operations, { lockedOts: ["100"] }), {
    planStart: "2026-07-13", horizonDays: 1, executionTime: "2026-07-13T07:00:00",
    earlyStop: false,
  });
  const fixed = result.operations.find((op) => op.id === "fixed");
  const successor = result.operations.find((op) => op.id === "successor");

  assertFlowEvaluated(result);
  assert.equal(result.lastSchedule.optimization.selectedStrategy, "flow_balanced");
  assert.equal(`${fixed.fechaInicio} ${fixed.horaInicio}-${fixed.horaFin}`, "2026-07-13 07:00-09:00");
  assert.ok(new Date(`${successor.fechaInicio}T${successor.horaInicio}:00`) >= new Date("2026-07-13T09:00:00"));
});

test("un asueto con horas 0:00-0:00 (guion de hoja) bloquea el dia completo", async () => {
  const core = loadPlannerCore();
  const state = {
    workSchedule: {},
    dailyBreaks: {},
    calendarExceptions: [
      { date: "2026-07-14", concept: "ASUETO", start: "0:00", end: "0:00", reason: "Guion Sheets" },
    ],
  };
  const date = new Date(2026, 6, 14, 0, 0, 0);
  const windows = core.effectiveWindows(state, date, "", "");
  assert.deepEqual(structuredClone(windows), [], "un asueto 0:00-0:00 debe dejar el dia sin ventanas disponibles");
});

test("un asueto general detiene operaciones finitas y subcontratos al buscar el primer fin posible", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100", "200"],
    operations: [
      { id: "finite-before-holiday", ot: "100", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 60 },
      { id: "sub-before-holiday", ot: "200", secuencia: 1, ct: "519", descripcion: "MAKA", tipoInsercion: "SUBCONTRATO", estatus: "PLAN" },
    ],
    workOrders: [{ ot: "100" }, { ot: "200" }],
    otConfigurations: { 200: { ot: "200", subcontractType: "MAKA", subcontractDays: 1 } },
    matrix: { "CORTE::CORTE": ["OP 1"] },
    configuredCapabilities: ["CORTE::CORTE"],
    operators: ["OP 1"],
    calendarExceptions: [{ date: "2026-07-14", concept: "ASUETO", reason: "Validacion motor" }],
    settings: { optimizationPasses: 1 },
    workSchedule: {},
  }, { planStart: "2026-07-13", horizonDays: 5, executionTime: "2026-07-13T16:30:00" });

  const finite = result.operations.find((op) => op.id === "finite-before-holiday");
  const subcontract = result.operations.find((op) => op.id === "sub-before-holiday");
  assert.deepEqual([finite.fechaInicio, finite.horaInicio, finite.fechaFin, finite.horaFin], ["2026-07-13", "16:30", "2026-07-15", "07:30"]);
  assert.deepEqual([subcontract.fechaInicio, subcontract.horaInicio, subcontract.fechaFin, subcontract.horaFin], ["2026-07-13", "16:30", "2026-07-15", "07:00"]);
  assert.equal(result.lastSchedule.unscheduled, 0);
});

test("una completada no limita a su sucesora y otra OT usa capacidad despues", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["100", "200"],
    operations: [
      { id: "completed-predecessor", ot: "100", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", planStatus: "COMPLETADA_PLAN", operador: "OP 1", fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "12:00", tiempoProd: 300 },
      { id: "successor-after-completed", ot: "100", secuencia: 2, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 30 },
      { id: "other-ot-can-use-capacity", ot: "200", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 30 },
    ],
    workOrders: [{ ot: "100" }, { ot: "200" }],
    matrix: { "CORTE::CORTE": ["OP 1"] },
    configuredCapabilities: ["CORTE::CORTE"],
    operators: ["OP 1"],
    settings: { optimizationPasses: 1, flowBalancedEnabled: true },
    workSchedule: {},
  }, { planStart: "2026-07-13", horizonDays: 1, executionTime: "2026-07-13T07:00:00" });

  const successor = result.operations.find((op) => op.id === "successor-after-completed");
  const completed = result.operations.find((op) => op.id === "completed-predecessor");
  const other = result.operations.find((op) => op.id === "other-ot-can-use-capacity");
  assert.deepEqual([successor.fechaInicio, successor.horaInicio], ["2026-07-13", "07:00"], "la sucesora ignora el fin de la completada (A)");
  assert.deepEqual([other.fechaInicio, other.horaInicio], ["2026-07-13", "07:30"], "otra OT usa la capacidad despues de la sucesora");
  assert.deepEqual([completed.fechaInicio, completed.horaInicio], ["2026-07-13", "07:00"], "la completada conserva su registro");
  assert.equal(result.lastSchedule.operatorConflicts, 0);
});

test("el motor elige el recurso factible mas rapido cuando el primero esta bloqueado", async () => {
  const core = loadPlannerCoreWithSinglePass();
  const result = await core.schedulePlanOnce({
    selectedOts: ["100", "200"],
    lockedOts: ["100"],
    operations: [
      { id: "blocked-op1", ot: "100", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", planStatus: "PENDIENTE", locked: true, operador: "OP 1", fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "10:00", tiempoProd: 180 },
      { id: "fast-choice", ot: "200", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 30 },
    ],
    workOrders: [{ ot: "100" }, { ot: "200" }],
    matrix: { "CORTE::CORTE": ["OP 1", "OP 2"] },
    configuredCapabilities: ["CORTE::CORTE"],
    operators: ["OP 1", "OP 2"],
    settings: {},
    workSchedule: {},
  }, { strategy: "balanced", planStart: "2026-07-13", horizonDays: 1, executionTime: "2026-07-13T07:00:00" });

  const operation = result.operations.find((op) => op.id === "fast-choice");
  assert.deepEqual([operation.operador, operation.fechaInicio, operation.horaInicio, operation.horaFin], ["OP 2", "2026-07-13", "07:00", "07:30"]);
  assert.equal(result.lastSchedule.operatorConflicts, 0);
});

test("flow balanced no trata operation.locked como fija sin OT bloqueada", async () => {
  const core = loadPlannerCoreWithSinglePass();
  const operations = [
    { id: "long-open", ot: "100", secuencia: 1, ct: "SERIAL", descripcion: "SERIAL", estatus: "PLAN", planStatus: "COMPLETADA_PLAN", locked: true, operador: "OP 2", tiempoProd: 60, fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "08:00" },
    { id: "long-current", ot: "100", secuencia: 2, ct: "SERIAL", descripcion: "SERIAL", estatus: "PLAN", tiempoProd: 60 },
    { id: "long-fixed", ot: "100", secuencia: 3, ct: "SERIAL", descripcion: "SERIAL", estatus: "PLAN", planStatus: "COMPLETADA_PLAN", locked: true, operador: "OP 2", tiempoProd: 60, fechaInicio: "2026-07-14", horaInicio: "16:00", fechaFin: "2026-07-14", horaFin: "17:00" },
    { id: "short-open", ot: "200", secuencia: 1, ct: "SERIAL", descripcion: "SERIAL", estatus: "PLAN", planStatus: "COMPLETADA_PLAN", locked: true, operador: "OP 3", tiempoProd: 60, fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "08:00" },
    { id: "short-current", ot: "200", secuencia: 2, ct: "SERIAL", descripcion: "SERIAL", estatus: "PLAN", tiempoProd: 60 },
    { id: "short-fixed", ot: "200", secuencia: 3, ct: "SERIAL", descripcion: "SERIAL", estatus: "PLAN", planStatus: "COMPLETADA_PLAN", locked: true, operador: "OP 3", tiempoProd: 60, fechaInicio: "2026-07-13", horaInicio: "09:00", fechaFin: "2026-07-13", horaFin: "10:00" },
  ];
  const result = await core.schedulePlanOnce(flowFixture(operations, {
    matrix: { "SERIAL::SERIAL": ["OP 1"] },
    configuredCapabilities: ["SERIAL::SERIAL"],
    operators: ["OP 1", "OP 2", "OP 3"],
  }), {
    strategy: "flow_balanced", planStart: "2026-07-13", horizonDays: 2, executionTime: "2026-07-13T07:00:00",
  });

  assert.equal(result.operations.find((op) => op.id === "short-current").horaInicio, "08:00");
  assert.equal(result.operations.find((op) => op.id === "long-current").horaInicio, "07:00");
});

test("si flow balanced falla se excluye y las estrategias existentes continuan", async () => {
  const core = loadPlannerCore();
  const settings = { optimizationPasses: 1 };
  Object.defineProperty(settings, "flowWipTarget", {
    get() { throw new Error("configuracion flow invalida"); },
  });

  const result = await core.schedulePlan({ operations: [], workOrders: [], settings, workSchedule: {} }, {
    planStart: "2026-07-13", horizonDays: 1, executionTime: "2026-07-13T07:00:00",
    earlyStop: false,
  });

  assert.equal(result.lastSchedule.optimization.selectedStrategy, "balanced");
  assert.deepEqual([...result.lastSchedule.optimization.strategiesEvaluated].map((item) => item.strategy), ["balanced", "finish", "load"]);
  assert.deepEqual(JSON.parse(JSON.stringify(result.lastSchedule.optimization.strategyFailures)), [
    { strategy: "flow_balanced", message: "configuracion flow invalida" },
  ]);
});

async function scheduleBeforeFixedSuccessor(operationRules = {}) {
  const core = loadPlannerCore();
  return await core.schedulePlan({
    selectedOts: ["500"],
    lockedOts: ["500"],
    operations: [
      { id: "movable-predecessor", ot: "500", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 180 },
      { id: "fixed-successor", ot: "500", secuencia: 2, ct: "EMPAQUE", descripcion: "EMPAQUE", estatus: "PLAN", planStatus: "COMPLETADA_PLAN", locked: true, operador: "OP 2", tiempoProd: 60, fechaInicio: "2026-07-13", horaInicio: "08:00", fechaFin: "2026-07-13", horaFin: "09:00" },
    ],
    workOrders: [{ ot: "500" }],
    matrix: { "CORTE::CORTE": ["OP 1"], "EMPAQUE::EMPAQUE": ["OP 2"] },
    configuredCapabilities: ["CORTE::CORTE", "EMPAQUE::EMPAQUE"],
    operationRules,
    operators: ["OP 1", "OP 2"],
    settings: { optimizationPasses: 1 },
    workSchedule: {},
  }, {
    planStart: "2026-07-13", horizonDays: 1, executionTime: "2026-07-13T07:00:00",
  });
}

test("una OT con sucesora completada programa la predecesora y conserva la sucesora", async () => {
  const result = await scheduleBeforeFixedSuccessor();
  const predecessor = result.operations.find((op) => op.id === "movable-predecessor");
  const successor = result.operations.find((op) => op.id === "fixed-successor");

  assert.ok(predecessor.fechaInicio, "la predecesora incompleta se programa");
  assert.deepEqual([successor.fechaInicio, successor.horaInicio, successor.fechaFin, successor.horaFin], ["2026-07-13", "08:00", "2026-07-13", "09:00"]);
  assert.equal(result.lastSchedule.unscheduled, 0);
});

test("una OT con sucesora completada programa la predecesora con hito de solapamiento", async () => {
  const result = await scheduleBeforeFixedSuccessor({ "CORTE::CORTE": { overlap: 0.5 } });
  const predecessor = result.operations.find((op) => op.id === "movable-predecessor");

  assert.ok(predecessor.fechaInicio, "la predecesora incompleta se programa");
  assert.equal(result.lastSchedule.unscheduled, 0);
});

test("el hito de solapamiento usa los segmentos productivos reales antes de una sucesora completada", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["600"],
    lockedOts: ["600"],
    operations: [
      { id: "segmented-predecessor", ot: "600", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 180 },
      { id: "fixed-at-nine", ot: "600", secuencia: 2, ct: "EMPAQUE", descripcion: "EMPAQUE", estatus: "PLAN", planStatus: "COMPLETADA_PLAN", locked: true, operador: "OP 2", tiempoProd: 60, fechaInicio: "2026-07-13", horaInicio: "09:00", fechaFin: "2026-07-13", horaFin: "10:00" },
    ],
    workOrders: [{ ot: "600" }],
    matrix: { "CORTE::CORTE": ["OP 1"], "EMPAQUE::EMPAQUE": ["OP 2"] },
    configuredCapabilities: ["CORTE::CORTE", "EMPAQUE::EMPAQUE"],
    operationRules: { "CORTE::CORTE": { overlap: 0.5 } },
    calendarExceptions: [{ date: "2026-07-13", concept: "OPERADOR", resource: "OP 1", start: "07:30", end: "09:00" }],
    operators: ["OP 1", "OP 2"], settings: { optimizationPasses: 1 }, workSchedule: {},
  }, { planStart: "2026-07-13", horizonDays: 1, executionTime: "2026-07-13T07:00:00" });

  assert.ok(result.operations.find((op) => op.id === "segmented-predecessor").fechaInicio, "la predecesora incompleta se programa");
  assert.equal(result.lastSchedule.unscheduled, 0);
});

test("la factibilidad acumula hitos hasta la proxima completada y programa lo posible", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["700"],
    lockedOts: ["700"],
    operations: [
      { id: "chain-first", ot: "700", secuencia: 1, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 240 },
      { id: "chain-no-slot", ot: "700", secuencia: 2, ct: "PINTURA", descripcion: "PINTURA", estatus: "PLAN", tiempoProd: 120 },
      { id: "chain-fixed", ot: "700", secuencia: 3, ct: "EMPAQUE", descripcion: "EMPAQUE", estatus: "PLAN", planStatus: "COMPLETADA_PLAN", locked: true, operador: "OP 3", tiempoProd: 60, fechaInicio: "2026-07-13", horaInicio: "10:00", fechaFin: "2026-07-13", horaFin: "11:00" },
    ],
    workOrders: [{ ot: "700" }],
    matrix: { "CORTE::CORTE": ["OP 1"], "PINTURA::PINTURA": ["OP 2"], "EMPAQUE::EMPAQUE": ["OP 3"] },
    configuredCapabilities: ["CORTE::CORTE", "PINTURA::PINTURA", "EMPAQUE::EMPAQUE"],
    operationRules: { "CORTE::CORTE": { overlap: 0.25 }, "PINTURA::PINTURA": { overlap: 0.5 } },
    calendarExceptions: [{ date: "2026-07-13", concept: "OPERADOR", resource: "OP 2", start: "07:00", end: "10:00" }],
    operators: ["OP 1", "OP 2", "OP 3"], settings: { optimizationPasses: 1 }, workSchedule: {},
  }, { planStart: "2026-07-13", horizonDays: 1, executionTime: "2026-07-13T07:00:00" });

  const first = result.operations.find((op) => op.id === "chain-first");
  const noSlot = result.operations.find((op) => op.id === "chain-no-slot");
  assert.ok(first.fechaInicio, "la predecesora incompleta se programa");
  assert.equal(noSlot.fechaInicio, "2026-07-13", "la movible espera el calendario de OP 2");
  assert.ok(new Date(`${noSlot.fechaInicio}T${noSlot.horaInicio}:00`) >= new Date("2026-07-13T10:00:00"), "arranca al liberarse OP 2");
  assert.equal(result.lastSchedule.unscheduled, 0);
});

test("flow balanced busca otro recurso si el de menor carga no alcanza la sucesora completada", async () => {
  const core = loadPlannerCoreWithSinglePass();
  const result = await core.schedulePlanOnce({
    selectedOts: ["800", "900"],
    operations: [
      { id: "chain-start", ot: "800", secuencia: 1, ct: "INICIO", descripcion: "INICIO", estatus: "PLAN", tiempoProd: 30 },
      { id: "chain-choice", ot: "800", secuencia: 2, ct: "ELECCION", descripcion: "ELECCION", estatus: "PLAN", tiempoProd: 30 },
      { id: "chain-fixed-nine", ot: "800", secuencia: 3, ct: "FIJA", descripcion: "FIJA", estatus: "PLAN", planStatus: "COMPLETADA_PLAN", locked: true, operador: "OP 3", tiempoProd: 60, fechaInicio: "2026-07-13", horaInicio: "09:00", fechaFin: "2026-07-13", horaFin: "10:00" },
      { id: "op1-prior-load", ot: "900", secuencia: 1, ct: "CARGA", descripcion: "CARGA", estatus: "PLAN", planStatus: "COMPLETADA_PLAN", locked: true, operador: "OP 1", tiempoProd: 60, fechaInicio: "2026-07-13", horaInicio: "06:30", fechaFin: "2026-07-13", horaFin: "07:30" },
    ],
    workOrders: [{ ot: "800" }, { ot: "900" }],
    matrix: {
      "INICIO::INICIO": ["OP 0"], "ELECCION::ELECCION": ["OP 1", "OP 2"],
      "FIJA::FIJA": ["OP 3"], "CARGA::CARGA": ["OP 1"],
    },
    configuredCapabilities: ["INICIO::INICIO", "ELECCION::ELECCION", "FIJA::FIJA", "CARGA::CARGA"],
    calendarExceptions: [
      { date: "2026-07-13", concept: "OPERADOR", resource: "OP 1", start: "08:00", end: "17:00" },
      { date: "2026-07-13", concept: "OPERADOR", resource: "OP 2", start: "07:00", end: "09:00" },
    ],
    operators: ["OP 0", "OP 1", "OP 2", "OP 3"], settings: { flowWipTarget: 1 }, workSchedule: {},
  }, {
    strategy: "flow_balanced", planStart: "2026-07-13", horizonDays: 1, executionTime: "2026-07-13T07:00:00",
  });

  const choice = result.operations.find((op) => op.id === "chain-choice");
  assert.equal(result.lastSchedule.unscheduled, 0);
  assert.equal(choice.operador, "OP 1");
  assert.deepEqual([choice.horaInicio, choice.horaFin], ["07:30", "08:00"]);
});

test("flow balanced no descarta la alternativa factible numero 33 por el presupuesto", async () => {
  const core = loadPlannerCoreWithSinglePass();
  const lateOperators = Array.from({ length: 32 }, (_, index) => `OP TARDE ${index + 1}`);
  const result = await core.schedulePlanOnce({
    selectedOts: ["810", "910"],
    operations: [
      { id: "budget-start", ot: "810", secuencia: 1, ct: "INICIO", descripcion: "INICIO", estatus: "PLAN", tiempoProd: 30 },
      { id: "budget-choice", ot: "810", secuencia: 2, ct: "ELECCION", descripcion: "ELECCION", estatus: "PLAN", tiempoProd: 30 },
      { id: "budget-fixed-nine", ot: "810", secuencia: 3, ct: "FIJA", descripcion: "FIJA", estatus: "PLAN", planStatus: "COMPLETADA_PLAN", locked: true, operador: "OP FIJA", tiempoProd: 60, fechaInicio: "2026-07-13", horaInicio: "09:00", fechaFin: "2026-07-13", horaFin: "10:00" },
      { id: "fit-prior-load", ot: "910", secuencia: 1, ct: "CARGA", descripcion: "CARGA", estatus: "PLAN", planStatus: "COMPLETADA_PLAN", locked: true, operador: "OP FACTIBLE", tiempoProd: 60, fechaInicio: "2026-07-13", horaInicio: "06:30", fechaFin: "2026-07-13", horaFin: "07:30" },
    ],
    workOrders: [{ ot: "810" }, { ot: "910" }],
    matrix: {
      "INICIO::INICIO": ["OP 0"], "ELECCION::ELECCION": [...lateOperators, "OP FACTIBLE"],
      "FIJA::FIJA": ["OP FIJA"], "CARGA::CARGA": ["OP FACTIBLE"],
    },
    configuredCapabilities: ["INICIO::INICIO", "ELECCION::ELECCION", "FIJA::FIJA", "CARGA::CARGA"],
    calendarExceptions: [
      ...lateOperators.map((resource) => ({ date: "2026-07-13", concept: "OPERADOR", resource, start: "07:00", end: "09:00" })),
      { date: "2026-07-13", concept: "OPERADOR", resource: "OP FACTIBLE", start: "08:00", end: "17:00" },
    ],
    operators: ["OP 0", ...lateOperators, "OP FACTIBLE", "OP FIJA"], settings: { flowWipTarget: 1 }, workSchedule: {},
  }, {
    strategy: "flow_balanced", planStart: "2026-07-13", horizonDays: 1, executionTime: "2026-07-13T07:00:00",
  });

  const choice = result.operations.find((op) => op.id === "budget-choice");
  assert.equal(result.lastSchedule.unscheduled, 0);
  assert.equal(choice.operador, "OP FACTIBLE");
  assert.deepEqual([choice.horaInicio, choice.horaFin], ["07:30", "08:00"]);
});

test("flow balanced rechaza una cadena inconclusa cuya pausa hace imposible la sucesora completada", async () => {
  const core = loadPlannerCoreWithSinglePass();
  const pausedOperators = Array.from({ length: 33 }, (_, index) => `OP PAUSA ${index + 1}`);
  const result = await core.schedulePlanOnce({
    selectedOts: ["815"],
    lockedOts: ["815"],
    operations: [
      { id: "paused-budget-start", ot: "815", secuencia: 1, ct: "INICIO", descripcion: "INICIO", estatus: "PLAN", tiempoProd: 30 },
      { id: "paused-budget-middle", ot: "815", secuencia: 2, ct: "INTERMEDIA", descripcion: "INTERMEDIA", estatus: "PLAN", tiempoProd: 30 },
      { id: "paused-budget-fixed", ot: "815", secuencia: 3, ct: "FIJA", descripcion: "FIJA", estatus: "PLAN", planStatus: "COMPLETADA_PLAN", locked: true, operador: "OP FIJA", tiempoProd: 60, fechaInicio: "2026-07-13", horaInicio: "09:00", fechaFin: "2026-07-13", horaFin: "10:00" },
    ],
    workOrders: [{ ot: "815" }],
    matrix: {
      "INICIO::INICIO": ["OP INICIO"], "INTERMEDIA::INTERMEDIA": pausedOperators, "FIJA::FIJA": ["OP FIJA"],
    },
    configuredCapabilities: ["INICIO::INICIO", "INTERMEDIA::INTERMEDIA", "FIJA::FIJA"],
    calendarExceptions: pausedOperators.map((resource) => ({
      date: "2026-07-13", concept: "OPERADOR", resource, start: "07:00", end: "09:00",
    })),
    operators: ["OP INICIO", ...pausedOperators, "OP FIJA"], settings: { flowWipTarget: 1 }, workSchedule: {},
  }, {
    strategy: "flow_balanced", planStart: "2026-07-13", horizonDays: 1, executionTime: "2026-07-13T07:00:00",
  });

  assert.ok(result.operations.find((op) => op.id === "paused-budget-start").fechaInicio, "la predecesora incompleta se programa");
  assert.equal(result.operations.find((op) => op.id === "paused-budget-fixed").horaInicio, "09:00");
});

test("flow balanced no acepta una predecesora tardia cuando 33 intermedias agotan el presupuesto", async () => {
  const core = loadPlannerCoreWithSinglePass();
  const intermediates = Array.from({ length: 33 }, (_, index) => ({
    id: `budget-middle-${index + 1}`, ot: "820", secuencia: index + 2,
    ct: "INTERMEDIA", descripcion: "INTERMEDIA", estatus: "PLAN", tiempoProd: 1,
  }));
  const result = await core.schedulePlanOnce({
    selectedOts: ["820"],
    lockedOts: ["820"],
    operations: [
      { id: "budget-late-predecessor", ot: "820", secuencia: 1, ct: "INICIO", descripcion: "INICIO", estatus: "PLAN", tiempoProd: 180 },
      ...intermediates,
      { id: "budget-fixed-nine-after-chain", ot: "820", secuencia: 35, ct: "FIJA", descripcion: "FIJA", estatus: "PLAN", planStatus: "COMPLETADA_PLAN", locked: true, operador: "OP FIJA", tiempoProd: 60, fechaInicio: "2026-07-13", horaInicio: "09:00", fechaFin: "2026-07-13", horaFin: "10:00" },
    ],
    workOrders: [{ ot: "820" }],
    matrix: {
      "INICIO::INICIO": ["OP INICIO"], "INTERMEDIA::INTERMEDIA": ["OP INTERMEDIA"], "FIJA::FIJA": ["OP FIJA"],
    },
    configuredCapabilities: ["INICIO::INICIO", "INTERMEDIA::INTERMEDIA", "FIJA::FIJA"],
    operators: ["OP INICIO", "OP INTERMEDIA", "OP FIJA"], settings: { flowWipTarget: 1 }, workSchedule: {},
  }, {
    strategy: "flow_balanced", planStart: "2026-07-13", horizonDays: 1, executionTime: "2026-07-13T07:00:00",
  });

  const predecessor = result.operations.find((op) => op.id === "budget-late-predecessor");
  assert.ok(predecessor.fechaInicio, "la predecesora incompleta se programa");
  assert.equal(result.operations.find((op) => op.id === "budget-fixed-nine-after-chain").horaInicio, "09:00");
});

test("con maquina fija y dos operadores capaces reparte por menor carga de operador", async () => {
  const core = loadPlannerCore();
  const operations = [
    { id: "bend-1", ot: "100", secuencia: 1, ct: "5459", descripcion: "DOBLEZ DE TUBERIA", parte: "P1", tipoInsercion: "OPERACION", estatus: "PLAN", maquina: "113", herramental: "H1", kitHerramental: "K1", tiempoProd: 240, prioridad: 1, fechaReq: "2026-07-20" },
    { id: "bend-2", ot: "200", secuencia: 1, ct: "5459", descripcion: "DOBLEZ DE TUBERIA", parte: "P2", tipoInsercion: "OPERACION", estatus: "PLAN", maquina: "113", herramental: "H1", kitHerramental: "K1", tiempoProd: 240, prioridad: 1, fechaReq: "2026-07-20" },
    { id: "bend-3", ot: "300", secuencia: 1, ct: "5459", descripcion: "DOBLEZ DE TUBERIA", parte: "P3", tipoInsercion: "OPERACION", estatus: "PLAN", maquina: "113", herramental: "H1", kitHerramental: "K1", tiempoProd: 30, prioridad: 1, fechaReq: "2026-07-20" },
  ];
  const result = await core.schedulePlan({
    operations, workOrders: [{ ot: "100" }, { ot: "200" }, { ot: "300" }],
    operators: ["DOBLADOR 1", "DOBLADOR 2", "AJUSTADOR"],
    matrix: { "5459::DOBLEZ_DE_TUBERIA": ["DOBLADOR 1", "DOBLADOR 2"], "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL": ["AJUSTADOR"] },
    configuredCapabilities: ["5459::DOBLEZ_DE_TUBERIA", "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL"],
    operatorPerformance: { "DOBLADOR 1": 100, "DOBLADOR 2": 50 },
    settings: { optimizationPasses: 1 }, workSchedule: {},
  }, { planStart: "2026-07-13", horizonDays: 5, executionTime: "2026-07-13T07:00:00" });

  const productive = result.operations.filter((op) => ["bend-1", "bend-2", "bend-3"].includes(op.id));
  assert.ok(productive.every((op) => op.fechaInicio && op.fechaFin), "los tres doblados deben quedar programados");
  const loadByOperator = {};
  for (const op of productive) {
    const start = new Date(`${op.fechaInicio}T${op.horaInicio}:00`);
    const end = new Date(`${op.fechaFin}T${op.horaFin}:00`);
    loadByOperator[op.operador] = (loadByOperator[op.operador] || 0) + (end - start) / 60000;
  }
  assert.ok(Object.keys(loadByOperator).length >= 2, `debe repartir entre ambos operadores, no acumular en el mas rapido: ${JSON.stringify(loadByOperator)}`);
});

test("RULE-BAL-023: toolAffinityTie solo decide con finales iguales y puntua no-cambio > kit > herramental", async () => {
  const core = loadPlannerCore();
  const D = core.VmDate;
  const wrap = (end, toolChange) => ({ assignment: { end: new D(end), operator: "OP1", toolChange } });
  const noChange = wrap("2026-09-23T10:00:00", { required: false });
  const herrChange = wrap("2026-09-23T10:00:00", { required: true, fromLabel: "HERRA/KITA", toLabel: "HERRB/KITB" });
  const kitChange = wrap("2026-09-23T10:00:00", { required: true, fromLabel: "HERRA/KITA", toLabel: "HERRA/KITC" });
  assert.equal(core.toolAffinityTie(herrChange, noChange), 2, "sin cambio de herramental va primero");
  assert.equal(core.toolAffinityTie(kitChange, noChange), 1, "solo cambio de kit va antes que cambio de herramental");
  const otherEnd = wrap("2026-09-23T12:00:00", { required: false });
  assert.equal(core.toolAffinityTie(herrChange, otherEnd), 0, "con finales distintos no decide");
});

test("windowedTieBreak ignora candidatas cuyos finales caen fuera de la ventana de 20 minutos", async () => {
  const core = loadPlannerCore();
  const D = core.VmDate;
  const stats = { windowedTieWindowHits: 0, windowedTieAffinityHits: 0, windowedTieIdleHits: 0 };
  const context = { performanceState: { stats }, antiIdleTieBreakEnabled: false };
  const a = { assignment: { end: new D("2026-09-23T10:00:00"), operator: "OP1", toolChange: { required: false } } };
  const far = { assignment: { end: new D("2026-09-23T12:00:00"), operator: "OP2", toolChange: { required: true, fromLabel: "HERRA/KITA", toLabel: "HERRB/KITB" } } };
  assert.equal(core.windowedTieBreak(a, far, context), 0);
  assert.equal(stats.windowedTieWindowHits, 0, "fuera de ventana no cuenta hit");
});

test("windowedTieBreak decide por afinidad dentro de la ventana aunque el anti-idle este activo", async () => {
  const core = loadPlannerCore();
  const D = core.VmDate;
  const stats = { windowedTieWindowHits: 0, windowedTieAffinityHits: 0, windowedTieIdleHits: 0 };
  const context = { performanceState: { stats }, antiIdleTieBreakEnabled: true };
  const needsHerr = { end: new D("2026-09-23T10:00:00"), operator: "OP_A", toolChange: { required: true, fromLabel: "HERRA/KITA", toLabel: "HERRB/KITB" } };
  const noChange = { end: new D("2026-09-23T10:10:00"), operator: "OP_B", toolChange: { required: false } };
  assert.equal(core.windowedTieBreak(needsHerr, noChange, context), 2, "score 2 - 0 = 2 empuja al candidato sin cambio primero");
  assert.equal(stats.windowedTieWindowHits, 1);
  assert.equal(stats.windowedTieAffinityHits, 1);
  assert.equal(stats.windowedTieIdleHits, 0, "la afinidad decide antes de consultar el idle");
});

test("windowedTieBreak con empate de herramienta y anti-idle activo prefiere al operador de menor idle", async () => {
  const core = loadPlannerCore();
  const D = core.VmDate;
  const stats = { windowedTieWindowHits: 0, windowedTieAffinityHits: 0, windowedTieIdleHits: 0 };
  const context = {
    performanceState: { stats },
    antiIdleTieBreakEnabled: true,
    operatorBusy: new Map([
      ["OP_A", [
        { start: new D("2026-09-20T07:00:00"), end: new D("2026-09-20T10:00:00") },
        { start: new D("2026-09-20T11:00:00"), end: new D("2026-09-20T14:00:00") },
      ]],
      ["OP_B", [{ start: new D("2026-09-20T07:00:00"), end: new D("2026-09-20T14:00:00") }]],
    ]),
  };
  const a = { end: new D("2026-09-23T10:10:00"), start: new D("2026-09-23T09:00:00"), operator: "OP_A", toolChange: { required: false } };
  const b = { end: new D("2026-09-23T10:00:00"), start: new D("2026-09-23T09:00:00"), operator: "OP_B", toolChange: { required: false } };
  assert.equal(core.windowedTieBreak(a, b, context), 60, "OP_A tiene 60 min de idle intradia comprometido y OP_B no");
  assert.equal(stats.windowedTieWindowHits, 1);
  assert.equal(stats.windowedTieAffinityHits, 0);
  assert.equal(stats.windowedTieIdleHits, 1);
  const statsOff = { windowedTieWindowHits: 0, windowedTieAffinityHits: 0, windowedTieIdleHits: 0 };
  assert.equal(core.windowedTieBreak(a, b, { performanceState: { stats: statsOff }, antiIdleTieBreakEnabled: false, operatorBusy: context.operatorBusy }), 0, "con anti-idle desactivado no decide por idle");
  assert.equal(statsOff.windowedTieIdleHits, 0);
});

test("windowedTieBreak deshabilitado por options.windowedTie no cuenta ni decide", async () => {
  const core = loadPlannerCore();
  const D = core.VmDate;
  const stats = { windowedTieWindowHits: 0, windowedTieAffinityHits: 0, windowedTieIdleHits: 0 };
  const context = { performanceState: { stats }, windowedTieEnabled: false, antiIdleTieBreakEnabled: true };
  const needsHerr = { end: new D("2026-09-23T10:00:00"), operator: "OP_A", toolChange: { required: true, fromLabel: "HERRA/KITA", toLabel: "HERRB/KITB" } };
  const noChange = { end: new D("2026-09-23T10:10:00"), operator: "OP_B", toolChange: { required: false } };
  assert.equal(core.windowedTieBreak(needsHerr, noChange, context), 0);
  assert.equal(stats.windowedTieWindowHits, 0);
  assert.equal(stats.windowedTieAffinityHits, 0);
  assert.equal(stats.windowedTieIdleHits, 0);
});

test("operatorIdleCost suma el idle intradia comprometido y el hueco final hasta el inicio", async () => {
  const core = loadPlannerCore();
  const D = core.VmDate;
  const context = {
    operatorBusy: new Map([["OP_X", [
      { start: new D("2026-09-20T07:00:00"), end: new D("2026-09-20T10:00:00") },
      { start: new D("2026-09-20T11:00:00"), end: new D("2026-09-20T14:00:00") },
    ]]]),
  };
  assert.equal(core.operatorIdleCost(context, { operator: "OP_X", start: new D("2026-09-20T15:00:00") }), 120, "60 intradia + 60 de hueco 14:00-15:00");
  assert.equal(core.operatorIdleCost(context, { operator: "SIN_OPERADOR", start: new D("2026-09-20T15:00:00") }), 0, "operador no load-bearing no tiene costo");
  assert.equal(core.operatorIdleCost({}, { operator: "OP_X", start: new D("2026-09-20T15:00:00") }), 0, "sin busy en el contexto no tiene costo");
  assert.equal(core.operatorIdleCost(context, { operator: "OP_X", start: new D("2026-09-23T15:00:00") }), 60, "el hueco final solo cuenta si es el mismo dia");
});

test("selectTopKAssignment promueve la mejor afinidad del top-3 y respeta el flag de desactivacion", async () => {
  const core = loadPlannerCore();
  const mk = (id, toolChange) => ({ id, toolChange });
  const worst = [mk(0, { required: true, fromLabel: "HERRA/KITA", toLabel: "HERRB/KITB" }), mk(1, { required: true, fromLabel: "HERRA/KITA", toLabel: "HERRB/KITB" }), mk(2, { required: false })];
  const statsPromoted = { toolAffinityTopKPromotions: 0 };
  const picked = core.selectTopKAssignment({ performanceState: { stats: statsPromoted }, toolAffinityTopKEnabled: true }, worst);
  assert.equal(picked, worst[2], "el candidato sin cambio de herramental en posicion 3 debe promoverse");
  assert.equal(statsPromoted.toolAffinityTopKPromotions, 1);

  const equal = [mk("a", { required: false }), mk("b", { required: false })];
  const statsEqual = { toolAffinityTopKPromotions: 0 };
  assert.equal(core.selectTopKAssignment({ performanceState: { stats: statsEqual }, toolAffinityTopKEnabled: true }, equal), equal[0], "con scores iguales conserva el primero de la lista");
  assert.equal(statsEqual.toolAffinityTopKPromotions, 0);

  const statsOff = { toolAffinityTopKPromotions: 0 };
  assert.equal(core.selectTopKAssignment({ performanceState: { stats: statsOff }, toolAffinityTopKEnabled: false }, worst), worst[0], "con topK desactivado devuelve el primero aunque otro sea mejor");
  assert.equal(statsOff.toolAffinityTopKPromotions, 0);

  assert.equal(core.selectTopKAssignment({ performanceState: { stats: statsPromoted }, toolAffinityTopKEnabled: true }, []), null);
  assert.equal(core.selectTopKAssignment({ performanceState: { stats: statsPromoted }, toolAffinityTopKEnabled: true }, [worst[0]]), worst[0]);
});

function gapFillFixtureState() {
  return {
    selectedOts: ["100", "101", "200"],
    lockedOts: ["101", "200"],
    operations: [
      { id: "fix-100", ot: "100", secuencia: 1, ct: "CORTE_A", descripcion: "CORTE", estatus: "PLAN", planStatus: "PENDIENTE", operador: "OP 1", prioridad: 1, tiempoProd: 60 },
      { id: "locked-101-1", ot: "101", secuencia: 1, ct: "CORTE_B", descripcion: "CORTE", estatus: "PLAN", planStatus: "PENDIENTE", operador: "OP 9", fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "10:00", tiempoProd: 180 },
      { id: "fix-101", ot: "101", secuencia: 2, ct: "CORTE_A", descripcion: "CORTE", estatus: "PLAN", planStatus: "PENDIENTE", operador: "OP 1", prioridad: 3, tiempoProd: 60 },
      { id: "locked-200-0", ot: "200", secuencia: 1, ct: "CORTE_B", descripcion: "CORTE", estatus: "PLAN", planStatus: "PENDIENTE", operador: "OP 8", fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "09:00", tiempoProd: 120 },
      { id: "pend-200", ot: "200", secuencia: 2, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 60 },
    ],
    workOrders: [{ ot: "100" }, { ot: "101" }, { ot: "200" }],
    matrix: { CORTE_A: ["OP 1"], CORTE_B: ["OP 9"], CORTE: ["OP 1", "OP 2"] },
    configuredCapabilities: ["CORTE_A::CORTE", "CORTE_B::CORTE", "CORTE::CORTE"],
    operators: ["OP 1", "OP 2", "OP 8", "OP 9"],
    settings: { optimizationPasses: 1, flowBalancedEnabled: false, strategyPool: ["balanced_goal"] },
    workSchedule: {},
  };
}

const gapFillBaseOptions = {
  planStart: "2026-07-13",
  horizonDays: 5,
  executionTime: "2026-07-13T07:00:00",
  strategyPool: ["balanced_goal"],
};

test("gap-fill detecta el hueco de operador y mueve la pendiente sin tocar las fijas", async () => {
  const core = loadPlannerCore();
  const control = await core.schedulePlan(gapFillFixtureState(), { ...gapFillBaseOptions, gapFill: { enabled: false } });
  const controlPend = control.operations.find((op) => op.id === "pend-200");
  assert.equal(controlPend.operador, "OP 2", "el anti-idle tie-break deja el hueco de OP 1 libre en el control");
  assert.equal(control.lastSchedule.gapFill.enabled, false);

  const filled = await core.schedulePlan(gapFillFixtureState(), {
    ...gapFillBaseOptions,
    gapFill: { enabled: true, minGapMinutes: 60, maxCandidates: 10, budgetMs: 2000 },
  });
  const pend = filled.operations.find((op) => op.id === "pend-200");
  assert.equal(pend.operador, "OP 1", "gap-fill reubica la pendiente en el hueco de 60 min de OP 1");
  assert.equal(`${pend.fechaInicio} ${pend.horaInicio}`, "2026-07-13 09:00");
  assert.equal(`${pend.fechaFin} ${pend.horaFin}`, "2026-07-13 10:00");

  const summary = filled.lastSchedule;
  assert.equal(summary.gapFill.enabled, true);
  assert.ok(summary.gapFill.gaps >= 1, "detecta al menos un hueco >= minGapMinutes");
  assert.ok(summary.gapFill.fills >= 1, "registra el relleno");
  assert.ok(summary.gapFill.moved >= 1, "el relleno fue un movimiento de op ya programada");
  assert.equal(summary.gapFillPost, summary.gapFill.moved);
  assert.ok(summary.gapFill.elapsedMs <= summary.gapFill.budgetMs);

  for (const id of ["fix-100", "fix-101"]) {
    const before = control.operations.find((op) => op.id === id);
    const after = filled.operations.find((op) => op.id === id);
    assert.equal(after.fechaInicio, before.fechaInicio, `${id} fechaInicio intacta`);
    assert.equal(after.horaInicio, before.horaInicio, `${id} horaInicio intacta`);
    assert.equal(after.fechaFin, before.fechaFin, `${id} fechaFin intacta`);
    assert.equal(after.horaFin, before.horaFin, `${id} horaFin intacta`);
    assert.equal(after.operador, before.operador, `${id} operador intacto`);
    assert.equal(after.planStatus, "PENDIENTE", `${id} sigue PENDIENTE`);
  }
  const filledFix100 = filled.operations.find((op) => op.id === "fix-100");
  const filledFix101 = filled.operations.find((op) => op.id === "fix-101");
  assert.equal(`${filledFix100.fechaInicio} ${filledFix100.horaInicio}-${filledFix100.horaFin}`, "2026-07-13 07:00-08:00");
  assert.equal(`${filledFix101.fechaInicio} ${filledFix101.horaInicio}-${filledFix101.horaFin}`, "2026-07-13 10:00-11:00");

  const filledMetrics = core.evaluatePlan(filled);
  const controlMetrics = core.evaluatePlan(control);
  assert.equal(filledMetrics.operatorConflicts, 0);
  assert.equal(filledMetrics.unscheduled, 0);
  assert.equal(filledMetrics.toolChanges, controlMetrics.toolChanges, "no se generan cambios de herramental nuevos");
});

test("gap-fill respeta la secuencia: la sucesora no entra en el hueco antes que su predecesora fijada por candado (B)", async () => {
  const core = loadPlannerCore();
  const state = {
    selectedOts: ["100", "101", "200"],
    lockedOts: ["101", "200"],
    operations: [
      { id: "fix-100", ot: "100", secuencia: 1, ct: "CORTE_A", descripcion: "CORTE", estatus: "PLAN", planStatus: "PENDIENTE", operador: "OP 1", prioridad: 1, tiempoProd: 90 },
      { id: "locked-101-1", ot: "101", secuencia: 1, ct: "CORTE_B", descripcion: "CORTE", estatus: "PLAN", planStatus: "PENDIENTE", operador: "OP 8", fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "10:00", tiempoProd: 180 },
      { id: "fix-101", ot: "101", secuencia: 2, ct: "CORTE_A", descripcion: "CORTE", estatus: "PLAN", planStatus: "PENDIENTE", operador: "OP 1", prioridad: 3, tiempoProd: 60 },
      { id: "locked-200-1", ot: "200", secuencia: 1, ct: "CORTE_B", descripcion: "CORTE", estatus: "PLAN", planStatus: "PENDIENTE", operador: "OP 9", fechaInicio: "2026-07-13", horaInicio: "07:00", fechaFin: "2026-07-13", horaFin: "08:30", tiempoProd: 90 },
      { id: "pend-200-2", ot: "200", secuencia: 2, ct: "CORTE", descripcion: "CORTE", estatus: "PLAN", tiempoProd: 60 },
    ],
    workOrders: [{ ot: "100" }, { ot: "101" }, { ot: "200" }],
    matrix: { CORTE_A: ["OP 1"], CORTE_B: ["OP 2"], CORTE: ["OP 1", "OP 2"] },
    configuredCapabilities: ["CORTE_A::CORTE", "CORTE_B::CORTE", "CORTE::CORTE"],
    operators: ["OP 1", "OP 2"],
    settings: { optimizationPasses: 1, flowBalancedEnabled: false, strategyPool: ["balanced_goal"] },
    workSchedule: {},
  };
  const control = await core.schedulePlan(state, { ...gapFillBaseOptions, gapFill: { enabled: false } });
  const controlPend = control.operations.find((op) => op.id === "pend-200-2");
  assert.equal(controlPend.operador, "OP 2", "el control deja la sucesora fuera del hueco de OP 1");

  const filled = await core.schedulePlan(state, {
    ...gapFillBaseOptions,
    gapFill: { enabled: true, minGapMinutes: 60, maxCandidates: 10, budgetMs: 2000 },
  });
  const pend = filled.operations.find((op) => op.id === "pend-200-2");
  const predecessor = filled.operations.find((op) => op.id === "locked-200-1");
  assert.equal(pend.operador, "OP 1", "gap-fill aprovecha el hueco de OP 1 para la sucesora");
  const pendStart = new Date(`${pend.fechaInicio}T${pend.horaInicio}:00`);
  const predecessorEnd = new Date(`${predecessor.fechaFin}T${predecessor.horaFin}:00`);
  assert.ok(pendStart >= predecessorEnd, "no programa antes del fin de la predecesora fijada por candado (B)");
  assert.equal(`${pend.fechaInicio} ${pend.horaInicio}`, "2026-07-13 08:30", "el arranque mas temprano del hueco sigue siendo el fin de la predecesora");
  assert.equal(filled.lastSchedule.operatorConflicts, 0);
  assert.ok(filled.lastSchedule.gapFill.fills >= 1);
});

test("resolveGapFillConfig expone defaults con gap-fill desactivado y acepta override", async () => {
  const core = loadPlannerCore();
  assert.equal(core.gapFillDefaults.enabled, false, "por defecto OFF hasta evidencia de dry-run");
  assert.equal(core.gapFillDefaults.minGapMinutes, 60);
  const fromNothing = core.resolveGapFillConfig(undefined, undefined);
  assert.equal(fromNothing.enabled, false);
  const fromOptions = core.resolveGapFillConfig({ gapFill: { enabled: true, minGapMinutes: 45, maxCandidates: 5, budgetMs: 1000 } }, undefined);
  assert.equal(fromOptions.enabled, true);
  assert.equal(fromOptions.minGapMinutes, 45);
  assert.equal(fromOptions.maxCandidates, 5);
  assert.equal(fromOptions.budgetMs, 1000);
  assert.equal(fromOptions.maxIterations, 1);
  const fromSettings = core.resolveGapFillConfig(undefined, { gapFill: true });
  assert.equal(fromSettings.enabled, true);
  const disabled = core.resolveGapFillConfig({ gapFill: false }, { gapFill: { enabled: true } });
  assert.equal(disabled.enabled, false, "options.gapFill false gana sobre settings");
});

test("RULE-OT-059: dos OTs bloqueadas con programa completo que se enciman no abortan la generacion", async () => {
  const core = loadPlannerCore();
  const result = await core.schedulePlan({
    selectedOts: ["4363", "4661"],
    lockedOts: ["4363", "4661"],
    operations: [
      {
        id: "op-4363", ot: "4363", secuencia: 31, ct: "5464", descripcion: "REBABEO",
        tipoInsercion: "OPERACION", estatus: "PLAN", planStatus: "PENDIENTE",
        operador: "REBABEADOR EXT. 1", fechaInicio: "2026-12-14", horaInicio: "07:47",
        fechaFin: "2026-12-14", horaFin: "08:45", tiempoProd: 58,
      },
      {
        id: "op-4661", ot: "4661", secuencia: 7, ct: "5522", descripcion: "REBABEO",
        tipoInsercion: "OPERACION", estatus: "PLAN", planStatus: "PENDIENTE",
        operador: "REBABEADOR EXT. 1", fechaInicio: "2026-12-14", horaInicio: "08:40",
        fechaFin: "2026-12-14", horaFin: "08:47", tiempoProd: 7,
      },
    ],
    workOrders: [{ ot: "4363" }, { ot: "4661" }],
    matrix: { "5464::REBABEO": ["REBABEADOR EXT. 1"], "5522::REBABEO": ["REBABEADOR EXT. 1"] },
    configuredCapabilities: ["5464::REBABEO", "5522::REBABEO"],
    operators: ["REBABEADOR EXT. 1"],
    settings: { optimizationPasses: 1, flowBalancedEnabled: false, strategyPool: ["balanced_goal"] },
    workSchedule: {},
  }, {
    planStart: "2026-12-14", horizonDays: 5, executionTime: "2026-12-14T06:00:00",
    startFromExecutionTime: true, strategyPool: ["balanced_goal"],
  });

  assert.equal(result.lastSchedule.operatorConflicts, 0, "un encime entre inmovibles no es conflicto del motor");
  assert.equal(result.lastSchedule.lockedOverlaps, 1);
  const overlapDiag = result.lastSchedule.diagnostics.filter((item) => item.code === "OPERATOR_OVERLAP_LOCKED");
  assert.equal(overlapDiag.length, 1, "el encime se reporta una vez, como aviso");
  assert.equal(overlapDiag[0].level, "WARN");
  assert.equal(overlapDiag[0].overlapMinutes, 5);
  assert.equal(overlapDiag[0].relatedOt, "4363");
  assert.equal(overlapDiag[0].ot, "4661");
  assert.ok(
    !result.lastSchedule.diagnostics.some((item) => item.code === "OPERATOR_OVERLAP"),
    "no debe quedar un OPERATOR_OVERLAP fatal",
  );

  const first = result.operations.find((item) => item.id === "op-4363");
  const second = result.operations.find((item) => item.id === "op-4661");
  assert.deepEqual([first.fechaInicio, first.horaInicio, first.horaFin], ["2026-12-14", "07:47", "08:45"]);
  assert.deepEqual([second.fechaInicio, second.horaInicio, second.horaFin], ["2026-12-14", "08:40", "08:47"]);
});

test("RULE-OT-059: un encime que involucra una operacion movible sigue siendo conflicto fatal", () => {
  const core = loadPlannerCore();
  const operations = [
    {
      id: "fixed", ot: "4363", secuencia: 1, ct: "5464", descripcion: "REBABEO",
      tipoInsercion: "OPERACION", estatus: "PLAN", planStatus: "PENDIENTE",
      operador: "REBABEADOR EXT. 1", fechaInicio: "2026-12-14", horaInicio: "07:00",
      fechaFin: "2026-12-14", horaFin: "09:00",
    },
    {
      id: "movable", ot: "4661", secuencia: 1, ct: "5522", descripcion: "REBABEO",
      tipoInsercion: "OPERACION", estatus: "PLAN", planStatus: "PENDIENTE",
      operador: "REBABEADOR EXT. 1", fechaInicio: "2026-12-14", horaInicio: "08:00",
      fechaFin: "2026-12-14", horaFin: "10:00",
    },
  ];

  const bothLocked = core.operatorOverlapConflicts({ lockedOts: ["4363", "4661"], operations });
  assert.equal(bothLocked.length, 1);
  assert.equal(bothLocked[0].fixedPair, true, "las dos bloqueadas con programa completo son inmovibles");

  const oneLocked = core.operatorOverlapConflicts({ lockedOts: ["4363"], operations });
  assert.equal(oneLocked.length, 1);
  assert.equal(oneLocked[0].fixedPair, false, "una movible encimada es defecto del motor");
});
