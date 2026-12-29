"use strict";

var scheduleLocalStorageFlush;

const STORAGE_KEY = "plan-produccion-app-v1";

// Restaurar dailyBreaks desde localStorage al cargar la pagina, despues de que
// catalog-boot y applyImported hayan terminado. Usar DOMContentLoaded garantiza
// que state ya existe y el DOM esta listo.
if (typeof document !== "undefined") {
  document.addEventListener("DOMContentLoaded", function restaurarHorarioYLaboral() {
    try {
      if (typeof state === "undefined" || !state) return;
      var db = localStorage.getItem("pp_dailyBreaks");
      if (db) {
        var parsedDB = JSON.parse(db);
        if (parsedDB && typeof parsedDB === "object" && (parsedDB.MEAL || parsedDB.PRODUCTION)) {
          state.dailyBreaks = parsedDB;
        }
      }
      var ws = localStorage.getItem("pp_workSchedule");
      if (ws) {
        var parsedWS = JSON.parse(ws);
        if (parsedWS && typeof parsedWS === "object" && Object.keys(parsedWS).length) {
          state.workSchedule = parsedWS;
        }
      }
      // Restaurar articulos forzados (agregados manualmente al tablero COMP P2)
      var fa = localStorage.getItem("pp_articulosForzados");
      if (fa) {
        var parsedFA = JSON.parse(fa);
        if (parsedFA && typeof parsedFA === "object") {
          var cache = typeof faltanteSemanalCache !== "undefined" ? faltanteSemanalCache : null;
          if (cache) {
            if (!cache.articulosForzados) cache.articulosForzados = {};
            Object.keys(parsedFA).forEach(function (k) { if (parsedFA[k]) cache.articulosForzados[k] = true; });
          }
        }
      }
    } catch (_) {}
  }, { once: true });
}
const APP_SHEET_API = "/api/plan-sheet";
const NETSUITE_EXERCISE_API = "/api/netsuite-exercise";
const NETSUITE_PLANNING_TIMEOUT_MS = 15000;
// Un fetch completo tarda 43-73 s en produccion (1764 paginado + 1766 REQ_FIFO) y el
// reintento ante limite de solicitudes agrega ~5 s; el puente corta a 120 s.
// Presupuesto por intento de la sincronizacion ligera de OTs. El fetch real mide 43-73 s en
// produccion (decenas de paginas del RESTlet 1766 REQ_FIFO) y cada peticion que sufra el
// limite de solicitudes de NetSuite anade hasta 17 s de espera en el servidor (2+5+10). Con
// 110 s bastaba para que un dia con dos peticiones limitadas se pasara de 124 s y el corte
// dejara el plan sin generar. 180 s deja holgura sobre el peor caso medido sin dejar el
// prompt colgado de forma indefinida. El reloj del puente va por encima (420 s) porque el
// cliente reintenta una vez: 2 x 180 + 5 s de espera.
const NETSUITE_BACKLOG_SYNC_TIMEOUT_MS = 180000;
// DECIDIDO 2026-10-03 por el usuario: vuelve a 24 h, el valor que declara RULE-OT-013 y
// docs/data/sources.md. El 72 h (3 * 24) que estaba aqui no estaba documentado en ninguna
// parte, o sea que era un cambio de conducta sin registro. Con 24 h, una OT cuyos datos de
// planeacion tengan mas de un dia de Antiguedad se re-sincroniza antes de generar el plan.
const NETSUITE_PLANNING_FRESH_MS = 24 * 60 * 60 * 1000;
const NETSUITE_WORKORDER_FRESH_MS = 15 * 60 * 1000;
const PLANNING_DRY_RUN_DEFAULT_TIMEOUT_MS = 60000;
const PLANNING_PLAN_TIME_BUDGET_MS = 300000;
const PLANNING_PLAN_BUDGET_BASE_MS = 45000;
const PLANNING_PLAN_BUDGET_PER_OT_MS = 45000;
function planningPlanTimeBudgetMs(affectedOts) {
  const count = Array.isArray(affectedOts) ? affectedOts.length : 0;
  const scaled = PLANNING_PLAN_BUDGET_BASE_MS + count * PLANNING_PLAN_BUDGET_PER_OT_MS;
  return Math.min(scaled, PLANNING_PLAN_TIME_BUDGET_MS);
}
const PLAN_SNAPSHOTS_API = "/api/plan-snapshots";
const PLAN_SNAPSHOTS_CACHE_KEY = "plan-snapshots-cache-v1";
const PLAN_VERSION_COUNTER_KEY = "plan-version-counter-v1";
const MIN_OPERATION_MINUTES = 1;
const WORK_START_HOUR = 7;
const WORK_END_HOUR = 17;
const WORK_DAY_MINUTES = (WORK_END_HOUR - WORK_START_HOUR) * 60;
const DEFAULT_HORIZON_DAYS = 15;
const APP_SCHEMA_VERSION = 29;
const REPORT_ROW_LIMIT = 25;
const CUSTOM_CATALOG_VALUE = "__NUEVO__";
const DEFAULT_WEEKLY_RELEASE_TARGET = 1110000;
const DEFAULT_WORK_SCHEDULE = {
  MON: { enabled: true, start: "07:00", end: "17:00" },
  TUE: { enabled: true, start: "07:00", end: "17:00" },
  WED: { enabled: true, start: "07:00", end: "17:00" },
  THU: { enabled: true, start: "07:00", end: "17:00" },
  FRI: { enabled: true, start: "07:00", end: "17:00" },
  SAT: { enabled: false, start: "07:00", end: "13:00" },
  SUN: { enabled: false, start: "07:00", end: "13:00" },
};
const DEFAULT_DAILY_BREAKS = {
  MEAL: { enabled: false, start: "13:00", end: "13:30" },
  PRODUCTION: { enabled: false, start: "10:00", end: "10:10" },
};

const PLAN_HEADERS = [
  "NUM",
  "OT",
  "PARTE",
  "DESCRIPCION",
  "CONTENIDO",
  "PRIORIDAD",
  "FECHA_REQ",
  "CANT_TOTAL",
  "SECUENCIA",
  "CT",
  "OPERADOR",
  "MAQUINA",
  "HERRAMENTAL",
  "KIT_HERRAMENTAL",
  "CANT_PENDIENTE",
  "TIEMPO_CICLO",
  "TIEMPO_SETUP",
  "TIEMPO_PROD",
  "FECHA_INICIO",
  "HORA_INICIO",
  "FECHA_FIN",
  "HORA_FIN",
  "TIPO_INSERCION",
  "ESTATUS",
  "LOG",
  "DIAS_SUBCONTRATO",
  "KIT_PENDIENTE",
  "AUTO_FROZEN",
  "HERRAMENTAL_ORIGEN",
  "KIT_ORIGEN",
  "HERRAMENTAL_DESTINO",
  "KIT_DESTINO",
  "COMENTARIO",
  "PRECIO",
  "MONTO",
  "GENERADO_EL",
];

const FIELD_MAP = {
  NUM: "num",
  OT: "ot",
  PARTE: "parte",
  DESCRIPCION: "descripcion",
  CONTENIDO: "contenido",
  PRIORIDAD: "prioridad",
  FECHA_REQ: "fechaReq",
  CANT_TOTAL: "cantTotal",
  SECUENCIA: "secuencia",
  CT: "ct",
  OPERADOR: "operador",
  MAQUINA: "maquina",
  HERRAMENTAL: "herramental",
  KIT_HERRAMENTAL: "kitHerramental",
  CANT_PENDIENTE: "cantPendiente",
  TIEMPO_CICLO: "tiempoCiclo",
  TIEMPO_SETUP: "tiempoSetup",
  TIEMPO_PROD: "tiempoProd",
  FECHA_INICIO: "fechaInicio",
  HORA_INICIO: "horaInicio",
  FECHA_FIN: "fechaFin",
  HORA_FIN: "horaFin",
  TIPO_INSERCION: "tipoInsercion",
  ESTATUS: "estatus",
  LOG: "log",
  DIAS_SUBCONTRATO: "subcontractDays",
  KIT_PENDIENTE: "kitPending",
  AUTO_FROZEN: "autoFrozen",
  HERRAMENTAL_ORIGEN: "toolChangeFromHerramental",
  KIT_ORIGEN: "toolChangeFromKit",
  HERRAMENTAL_DESTINO: "toolChangeToHerramental",
  KIT_DESTINO: "toolChangeToKit",
  COMENTARIO: "comentario",
  PRECIO: "unitPrice",
  MONTO: "amount",
};

const LEGACY_PRIORITY = { ALTA: 1, ALTO: 1, NORMAL: 50, MEDIO: 50, MEDIA: 50, BAJA: 100, BAJO: 100 };
const CAPACITY_MODES = ["FINITA", "NO_FINITA"];
const DEFAULT_CAPACITY_MINUTES = 40 * 60;
const GANTT_VIEWS = ["job", "operator", "machine", "ct"];
const GANTT_ZOOM_LEVELS = [
  { dayWidth: 120, label: "Dia", minorMinutes: 300, majorMinutes: 300, labelMinutes: 300, snapMinutes: 30 },
  { dayWidth: 180, label: "5 h", minorMinutes: 300, majorMinutes: 300, labelMinutes: 300, snapMinutes: 30 },
  { dayWidth: 320, label: "2 h", minorMinutes: 120, majorMinutes: 120, labelMinutes: 120, snapMinutes: 15 },
  { dayWidth: 480, label: "1 h", minorMinutes: 60, majorMinutes: 60, labelMinutes: 60, snapMinutes: 10 },
  { dayWidth: 900, label: "30 min", minorMinutes: 30, majorMinutes: 60, labelMinutes: 60, snapMinutes: 5 },
  { dayWidth: 1800, label: "10 min", minorMinutes: 10, majorMinutes: 30, labelMinutes: 30, snapMinutes: 5 },
  { dayWidth: 3600, label: "1 min", minorMinutes: 1, majorMinutes: 15, labelMinutes: 15, snapMinutes: 1 },
];
const GANTT_DAY_WIDTHS = GANTT_ZOOM_LEVELS.map((level) => level.dayWidth);
const DEFAULT_GANTT_DAY_WIDTH = 180;
const RESOURCE_CATEGORIES = ["TD", "ACABADOS", "FUERA_DE_PLAN"];
const JOB_BAR_COLORS = ["#147d78", "#416f8f", "#a06d16", "#9d4b45", "#6c7842", "#7f536b"];
const WORKSPACE_TITLES = {
  "plan-semanal": "Planeacion de Produccion",
  maquina: "Máquina",
  matriz: "Matriz de habilidades",
  calendario: "Calendario de capacidad",
  herramentales: "Catalogos",
  cargas: "Cargas de operadores",
  "cuello-botella": "Cuello de botella",
  "hoja-inspeccion": "Hoja de inspección",
  reportes: "Reportes de produccion",
};
const DEFAULT_SUBCONTRACTS = [
  { id: "sub-cromado", part: "*", name: "CROMADO", days: 3, active: true },
  { id: "sub-metokote", part: "*", name: "METOKOTE", days: 3, active: true },
  { id: "sub-maka", part: "*", name: "MAKA", days: 3, active: true },
];
const DEFAULT_OT_TYPES = [
  { id: "tipo-oem", name: "OEM", active: true },
  { id: "tipo-especial", name: "ESPECIAL", active: true },
  { id: "tipo-linea", name: "LINEA", active: true },
];
const DEFAULT_PLANNING_TYPES = ["NORMAL", "PROTOTIPO", "EXPEDITADO"];
const TOOL_CHANGE_CAPABILITY = {
  key: "TOOL_CHANGE::CAMBIO_DE_HERRAMENTAL",
  ct: "TOOL_CHANGE",
  label: "CAMBIO DE HERRAMENTAL",
  source: "SISTEMA",
  active: true,
};

const sampleState = {
  schemaVersion: APP_SCHEMA_VERSION,
  revision: 0,
  ganttView: "job",
  ganttDayWidth: DEFAULT_GANTT_DAY_WIDTH,
  selectedOperationId: "op-1",
  selectedDetailOt: "",
  queueMoveOt: "",
  capacityMinutes: DEFAULT_CAPACITY_MINUTES,
  planStart: "2026-06-29",
  horizonDays: DEFAULT_HORIZON_DAYS,
  loadWeekStart: "2026-06-29",
  reportWeekStart: "2026-06-29",
  draftVersionId: "",
  activePublishedVersionId: "",
  publishedVersions: [],
  reportFilters: {
    operator: { date: "2026-06-29", showAll: false, status: "PENDIENTES" },
    adjuster: { date: "2026-06-29", showAll: false, status: "PENDIENTES" },
    subcontract: { date: "2026-06-29", showAll: false },
  },
  dailyBreaks: deepClone(DEFAULT_DAILY_BREAKS),
  lockedOts: [],
  expandedOts: null,
  plant: { name: "Demo", locationId: null },
  settings: {
    defaultSubcontractDays: 3,
    toolChangeCt: "122",
    toolChangeMinutes: 120,
    toolChangeOperator: "AJUSTADOR",
    weeklyReleaseTarget: DEFAULT_WEEKLY_RELEASE_TARGET,
    flowBalancedEnabled: true,
    flowWipTarget: 10,
  },
  operators: ["DOBLADOR 1", "DOBLADOR 2", "SOLDADOR 1", "PINTURA 1", "AJUSTADOR"],
  operatorProfiles: {
    "DOBLADOR 1": { name: "DOBLADOR 1", category: "TD" },
    "DOBLADOR 2": { name: "DOBLADOR 2", category: "TD" },
    "SOLDADOR 1": { name: "SOLDADOR 1", category: "TD" },
    "PINTURA 1": { name: "PINTURA 1", category: "ACABADOS" },
    "AJUSTADOR": { name: "AJUSTADOR", category: "ACABADOS" },
  },
  cts: ["5459", "5527", "6462", "5495", "122", TOOL_CHANGE_CAPABILITY.ct],
  customCapabilities: [{ ...TOOL_CHANGE_CAPABILITY }],
  hiddenCapabilities: [],
  excludedCapabilities: [],
  operationRules: {
    5459: { overlap: 0.6, keywords: "DOBLADO" },
    5527: { overlap: 0.6, keywords: "DOBLADO" },
    6462: { overlap: 1, keywords: "SUBCONTRATO, GALVANIZADO" },
  },
  machines: [],
  toolCatalog: [],
  machineToolHistory: [],
  workOrders: [],
  closedWorkOrderSummaries: {},
  // Las marcas de "esta OT no vino en el payload y no hay evidencia de que este cerrada"
  // (RULE-OT-051, capa 2). Antes este campo existia SOLO en memoria: lo escribia el
  // reconciliador durante un sync y lo leian normalizeState, la cola y la confirmacion, pero
  // NINGUN escritor lo guardaba en la hoja y applyImported no lo restauraba. O sea que la red
  // de seguridad duraba hasta la primera recarga: al recargar, la marca se perdia,
  // normalizeState veia la OT sin ficha ni operaciones y la sacaba de la cola. Ahora se
  // persiste igual que closedWorkOrderSummaries y se restaura al cargar.
  unconfirmedWorkOrders: {},
  otConfigurations: {},
  articleConfigurations: {},
  materials: [],
  calendarExceptions: [],
  subcontracts: DEFAULT_SUBCONTRACTS.map((item) => ({ ...item })),
  otTypes: DEFAULT_OT_TYPES.map((item) => ({ ...item })),
  operationPlanStatuses: {},
  publishedPlanStatuses: {},
  netSuiteChangeAlerts: [],
  netSuiteSyncAlert: null,
  operationCatalogWarning: "",
  syncWarnings: [],
  capacityModes: {
    5459: "FINITA",
    5527: "FINITA",
    6462: "FINITA",
    5495: "FINITA",
    122: "FINITA",
    [TOOL_CHANGE_CAPABILITY.key]: "FINITA",
  },
  matrix: {
    5459: ["DOBLADOR 1", "DOBLADOR 2"],
    5527: ["DOBLADOR 1", "DOBLADOR 2"],
    6462: ["PINTURA 1"],
    5495: ["PINTURA 1"],
    122: ["AJUSTADOR"],
    [TOOL_CHANGE_CAPABILITY.key]: ["AJUSTADOR"],
  },
  operations: [
    {
      id: "op-1",
      num: 1,
      ot: "WO-10482",
      parte: "MP-CD-001",
      descripcion: "Doblado base superior",
      contenido: "PZA",
      prioridad: 1,
      fechaReq: "2026-07-01",
      cantTotal: 70,
      secuencia: 1,
      ct: "5459",
      operador: "DOBLADOR 1",
      maquina: "DOB-01",
      herramental: "H-18",
      kitHerramental: "KIT-A",
      cantPendiente: 70,
      tiempoCiclo: 4,
      tiempoSetup: 30,
      tiempoProd: 210,
      fechaInicio: "2026-06-29",
      horaInicio: "07:00",
      fechaFin: "2026-06-29",
      horaFin: "11:00",
      tipoInsercion: "OPERACION",
      estatus: "LIBERADO",
      log: "Demo",
    },
    {
      id: "op-2",
      num: 2,
      ot: "WO-10482",
      parte: "MP-CD-001",
      descripcion: "Soldadura soporte",
      contenido: "PZA",
      prioridad: 1,
      fechaReq: "2026-07-01",
      cantTotal: 70,
      secuencia: 2,
      ct: "5527",
      operador: "SOLDADOR 1",
      maquina: "SOL-02",
      herramental: "H-18",
      kitHerramental: "KIT-A",
      cantPendiente: 70,
      tiempoCiclo: 5,
      tiempoSetup: 20,
      tiempoProd: 260,
      fechaInicio: "2026-06-29",
      horaInicio: "11:30",
      fechaFin: "2026-06-29",
      horaFin: "16:10",
      tipoInsercion: "OPERACION",
      estatus: "LIBERADO",
      log: "Demo",
    },
    {
      id: "op-3",
      num: 3,
      ot: "WO-10510",
      parte: "MP-CD-120",
      descripcion: "Cambio herramental prensa",
      contenido: "HERR",
      prioridad: 50,
      fechaReq: "2026-07-03",
      cantTotal: 1,
      secuencia: 1,
      ct: "122",
      operador: "AJUSTADOR",
      maquina: "DOB-02",
      herramental: "H-22",
      kitHerramental: "KIT-C",
      cantPendiente: 1,
      tiempoCiclo: 0,
      tiempoSetup: 120,
      tiempoProd: 0,
      fechaInicio: "2026-06-30",
      horaInicio: "07:00",
      fechaFin: "2026-06-30",
      horaFin: "09:00",
      tipoInsercion: "CAMBIO_HERRAMENTAL",
      estatus: "LIBERADO",
      log: "Cambio automatico",
    },
    {
      id: "op-4",
      num: 4,
      ot: "WO-10510",
      parte: "MP-CD-120",
      descripcion: "Doblado lateral",
      contenido: "PZA",
      prioridad: 50,
      fechaReq: "2026-07-03",
      cantTotal: 35,
      secuencia: 1,
      ct: "5459",
      operador: "DOBLADOR 2",
      maquina: "DOB-02",
      herramental: "H-22",
      kitHerramental: "KIT-C",
      cantPendiente: 35,
      tiempoCiclo: 6,
      tiempoSetup: 25,
      tiempoProd: 180,
      fechaInicio: "2026-06-30",
      horaInicio: "09:00",
      fechaFin: "2026-06-30",
      horaFin: "12:25",
      tipoInsercion: "OPERACION",
      estatus: "LIBERADO",
      log: "Demo",
    },
    {
      id: "op-5",
      num: 5,
      ot: "WO-10544",
      parte: "MP-CD-210",
      descripcion: "Envio a pintura e-coat",
      contenido: "LOTE",
      prioridad: 100,
      fechaReq: "2026-07-08",
      cantTotal: 120,
      secuencia: 3,
      ct: "5495",
      operador: "PINTURA 1",
      maquina: "LINEA-EC",
      herramental: "",
      kitHerramental: "",
      cantPendiente: 120,
      tiempoCiclo: 3,
      tiempoSetup: 15,
      tiempoProd: 360,
      fechaInicio: "2026-07-01",
      horaInicio: "07:30",
      fechaFin: "2026-07-01",
      horaFin: "13:45",
      tipoInsercion: "OPERACION",
      estatus: "LIBERADO",
      log: "Demo",
    },
    {
      id: "op-6",
      num: 6,
      ot: "WO-10561",
      parte: "MP-CD-330",
      descripcion: "Doblado tapa final",
      contenido: "PZA",
      prioridad: 50,
      fechaReq: "2026-07-04",
      cantTotal: 45,
      secuencia: 1,
      ct: "5527",
      operador: "DOBLADOR 1",
      maquina: "DOB-01",
      herramental: "H-19",
      kitHerramental: "KIT-B",
      cantPendiente: 45,
      tiempoCiclo: 4,
      tiempoSetup: 35,
      tiempoProd: 190,
      fechaInicio: "2026-07-02",
      horaInicio: "07:00",
      fechaFin: "2026-07-02",
      horaFin: "10:45",
      tipoInsercion: "OPERACION",
      estatus: "LIBERADO",
      log: "Demo",
    },
    {
      id: "op-7",
      num: 7,
      ot: "WO-10590",
      parte: "MP-CD-410",
      descripcion: "Subcontrato acabado",
      contenido: "LOTE",
      prioridad: 100,
      fechaReq: "2026-07-10",
      cantTotal: 20,
      secuencia: 2,
      ct: "6462",
      operador: "PINTURA 1",
      maquina: "EXT",
      herramental: "",
      kitHerramental: "",
      cantPendiente: 20,
      tiempoCiclo: 0,
      tiempoSetup: 0,
      tiempoProd: 480,
      fechaInicio: "2026-07-03",
      horaInicio: "08:00",
      fechaFin: "2026-07-03",
      horaFin: "16:00",
      tipoInsercion: "SUBCONTRATO",
      estatus: "LIBERADO",
      log: "Demo",
    },
  ],
};

const BACKLOG_PAGE_SIZE = 30;
let backlogVisibleLimit = BACKLOG_PAGE_SIZE;
let backlogLoadMoreObserver = null;
let backlogObserverArmed = true;

function resetBacklogWindow() {
  backlogVisibleLimit = BACKLOG_PAGE_SIZE;
  backlogObserverArmed = true;
}

function showMoreBacklogJobs() {
  backlogVisibleLimit += BACKLOG_PAGE_SIZE;
  renderPriorityList();
}

function handleBacklogIntersection(entries) {
  const entry = entries[0];
  if (!entry) return;
  if (!entry.isIntersecting) {
    backlogObserverArmed = true;
    return;
  }
  if (!backlogObserverArmed || els.priorityLoadMore.hidden) return;
  backlogObserverArmed = false;
  showMoreBacklogJobs();
}

function bindBacklogLoadMoreObserver() {
  if (!("IntersectionObserver" in window) || backlogLoadMoreObserver) return;
  backlogLoadMoreObserver = new window.IntersectionObserver(handleBacklogIntersection);
  backlogLoadMoreObserver.observe(els.priorityLoadMoreSentinel);
}

let state = loadState();
state.matrixSearch = "";
let drag = null;
// MEDIDO 2026-09-29 en el navegador (sitio estatico, sesion de Supabase): esta bandera
// NO existia. app.js la leia (appSheetDisponible) y la escribia (saveAppSheet,
// loadAppSheetIfAvailable, y las tres de performance-client) sin haberla declarado nunca:
// el bundle es un <script> clasico con "use strict" arriba, asi que la LECTURA antes de
// cualquier escritura lanza `ReferenceError: appSheetAvailable is not defined` y la
// ESCRITURA tambien. El sintoma era que el guardado por debonce no llegaba a encolarse y
// que la pagina no avisaba de nada. Se declara aqui, con su valor de arranque: false, que
// es lo que el resto del archivo ya asumia ("el puente todavia no contesto").
let appSheetAvailable = false;
/**
 * ESTOY DENTRO DEL RUNTIME DE Apps Script, y solo de ahi.
 *
 * POR QUE NO SE USA `isAppsScriptRuntime` PARA DECIDIR A DONDE SE ESCRIBE EL PLAN.
 * MEDIDO 2026-09-29 en el sitio estatico: `window.isAppsScriptRuntime` NO es la funcion
 * de app.js. Los dos instaladores la pisan: performance-client.js:113 la deja en
 * `bridgeAvailable` (que es `PPAppsScriptBridge.isConfigured()`) y
 * apps-script-bridge-client.js:204 la deja en `nativeRuntimeAvailable() || isConfigured()`.
 * Con la URL del backend embebida en el build, las dos dan TRUE en GitHub Pages, donde
 * `google` no existe. O sea: el predicado decia "hay un destino que es el puente" cuando
 * lo unico que hay es un iframe que nadie ha abierto. Por eso el guardado del plan caia
 * en la rama de Apps Script, que sube el estado por `callAppsScript` y NO sube catalogos.
 *
 * LO QUE SE PREGUNTA AQUI es otra cosa y tiene otra respuesta: `google.script.run` existe
 * de verdad unicamente dentro de HtmlService.
 *
 * DECIDIDO 2026-09-30: el destino de la escritura es UNO SOLO, Supabase, tambien dentro
 * de HtmlService. Asi que este predicado ya NO decide a donde se escribe el plan (esa rama
 * se borro de `saveAppSheet`). Queda para lo que si distingue el runtime nativo del sitio
 * estatico: preguntar a NetSuite por `google.script.run` en vez de por el iframe del puente.
 * Afuera de HtmlService el iframe solo LEE, no escribe las Hojas.
 */
function enRuntimeAppsScript() {
  const bridge = typeof PPAppsScriptBridge !== "undefined" ? PPAppsScriptBridge : null;
  if (bridge && typeof bridge.nativeRuntimeAvailable === "function") {
    return Boolean(bridge.nativeRuntimeAvailable());
  }
  return typeof google !== "undefined" && Boolean(google.script?.run);
}
/**
 * `appSheetAvailable` decia "el puente de Apps Script contesto". MEDIDO 2026-09-29 en
 * el sitio estatico eso es SIEMPRE falso: `loadAppSheetIfAvailable` pide
 * `/api/plan-sheet`, que en GitHub Pages da 404, y lo deja en false para siempre. Y
 * las tres puertas de guardado (`queueAppSheetSave`, `flushPlanSave` y
 * `appSheetFlushPendingScopes`) se devolvian con ese false: en el sitio estatico no se
 * guardaba NADA por debounce, y `flushPlanSave` —la que usa el traslado
 * Backlog -> Planeado— devolvia false sin guardar. Los cambios de catalogo si pasaban
 * porque addCalendarException llama a saveAppSheet directo, y por eso el fallo era
 * invisible: unas cosas se guardaban y otras no.
 *
 * LO QUE SIGNIFICA AHORA. `appSheetAvailable` sigue siendo lo que dice del PUENTE, y
 * esta funcion dice si hay ALGUN destino de guardado. En el runtime de Apps Script es
 * el puente (que es quien sigue Reinventado en ese runtime); fuera de el, es Supabase,
 * que es la fuente pedida. Con Supabase sin configurar en el build, esta devuelve
 * false y se sigue sin guardar, que es lo honesto.
 */
function appSheetDisponible() {
  if (enRuntimeAppsScript()) return appSheetAvailable;
  const writer = typeof PPSupabaseWriter !== "undefined" ? PPSupabaseWriter : null;
  return Boolean(writer && typeof writer.isConfigured === "function" && writer.isConfigured());
}

let appSheetSaveTimer = null;
let appSheetSaveInFlight = false;
let appSheetSavePending = false;
let appSheetSaveCompletion = Promise.resolve();
let resolveAppSheetSaveCompletion = null;
let appSheetSaveOwner = null;
let appSheetDirtyScopes = new Set();
let operationStatusSavesInFlight = 0;
let netSuiteSyncInFlight = false;
let netSuitePlanningSyncInFlight = false;
let backlogSyncInFlight = false;
let planningActionsBusy = "";
let stateHistory = [];
let queuePointerDrag = null;
let backlogPointerDrag = null;
let suppressQueueClick = false;
let suppressBacklogClick = false;
let planningDialogResolve = null;
let planningDialogSubmit = null;
let resourceCategoryDrag = null;
let planSnapshots = [];
let planSnapshotsLoading = false;
let planSnapshotsRequest = null;
// CLASIFICACION DE ARTICULOS Y TABLERO SEMANAL COMP P2 (docs/schema-faltante-semanal.sql).
// Vive fuera de `state` y de `localStorage`: se lee de las cuatro tablas de Supabase y
// se escribe con PPSupabaseWriter (sesion authenticated). `clasificaciones` es un mapa
// articulo -> una de las seis clasificaciones fijas; `estados` y `capturas` son el
// estado del tablero por articulo COMP P2.
var faltanteSemanalCache = {
  cargado: false,
  cargando: false,
  cargandoPromesa: null,
  procesando: null,
  clasificaciones: {},
  estados: {},
  capturas: {},
  control: { ultimaRevision: "", semanaVigente: "" },
  avisos: [],
  error: "",
  mensaje: "",
  ultimoProceso: null,
};

function loadPlanSnapshotsCache() {
  try {
    const raw = localStorage.getItem(PLAN_SNAPSHOTS_CACHE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch (_) {}
  return [];
}

function savePlanSnapshotsCache(snapshots) {
  try {
    localStorage.setItem(PLAN_SNAPSHOTS_CACHE_KEY, JSON.stringify(snapshots));
  } catch (_) {}
}

function readPlanVersionCounter(weekStart) {
  try {
    const raw = localStorage.getItem(PLAN_VERSION_COUNTER_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return Number(parsed?.[weekStart] || 0) || 0;
    }
  } catch (_) {}
  return 0;
}

function writePlanVersionCounter(weekStart, version) {
  try {
    const raw = localStorage.getItem(PLAN_VERSION_COUNTER_KEY);
    const parsed = raw ? (JSON.parse(raw) || {}) : {};
    if (typeof parsed === "object") parsed[weekStart] = Math.max(Number(parsed[weekStart] || 0), Number(version || 0));
    localStorage.setItem(PLAN_VERSION_COUNTER_KEY, JSON.stringify(parsed));
  } catch (_) {}
}
let reportSnapshot = null;
let loadSnapshot = null;
let planSourceLoadVersion = 0;
// Vista Maquina: fuente y version propias. No reusa reportSnapshot/loadSnapshot porque cargar
// un plan publicado ahi mueve state.planStart y repinta Reportes, Cargas y Cuello de botella.
let machineSnapshot = null;
let machineSnapshotId = "draft";
let machineSourceLoadVersion = 0;
let loadMode = "pending";
let inspectionRouteCatalogRows = [];
let inspectionRouteCatalogReady = false;
let inspectionRouteCatalogLoading = false;
let inspectionRouteCatalogLoadError = "";
let otDrawingCache = {};
let currentPlanOperationsCache = null;
let priorityJobsCache = null;
let planningStateIndexesCache = null;
let planAlertItemsCache = null;
let operatorLoadsCache = null;
let operatorLoadsRenderMemo = null;
let reportOperatorLoadsRenderMemo = null;
let planStateMutationVersion = 0;
let planStatusBackgroundRefreshPending = false;
let jobLockBackgroundRefreshPending = false;
let renderGanttStructureMemo = null;
let ganttStructureDomCache = new Map();
const els = {};

const GANTT_GROUPS_CACHE = new Map();
let GANTT_GROUPS_CACHE_VERSION = 0;

function invalidateGanttCache() {
  clearOperationDurationCache();
  GANTT_GROUPS_CACHE.clear();
  GANTT_GROUPS_CACHE_VERSION++;
}

function invalidateGanttGroupsCache() {
  GANTT_GROUPS_CACHE.clear();
  GANTT_GROUPS_CACHE_VERSION++;
}

window.addEventListener("beforeunload", () => {});

window.runPlanningPerformanceDryRun = dryRunCurrentPlanPerformance;

// SOLO LECTURA, para la sonda web. Hasta 2026-12 la sonda leia las fechas que el motor dejo en el
// plan desde las barras del Gantt, y con el panel retirado esa fuente desaparece: sin este gancho
// la precedencia se quedaba sin prueba de punta a punta. Devuelve EL MISMO conjunto que dibujaba
// el Gantt (operaciones del plan, de OTs ya programadas, sin las completadas) con fecha y hora del
// estado. No calcula, no escribe y no toca el DOM.
window.__planningScheduledOperations = () => currentPlanOperations()
  .filter((op) => isJobScheduled(op.ot) && !isPlanCompletedOperation(op))
  .map((op) => ({
    ot: String(op.ot || ""),
    secuencia: op.secuencia,
    descripcion: op.descripcion || "",
    maquina: op.maquina || "",
    operador: op.operador || "",
    esCambio: isToolChangeReportOperation(op),
    esperaMinutos: Number(op.esperaMinutos || 0),
    causaEspera: op.causaEspera || "",
    otBloqueadora: op.otBloqueadora || "",
    inicio: op.fechaInicio && op.horaInicio ? `${op.fechaInicio}T${op.horaInicio}` : "",
    fin: op.fechaFin && op.horaFin ? `${op.fechaFin}T${op.horaFin}` : "",
  }));

// FIX 2026-10-24 (bug usuario): la matriz de habilidades se ajusta en skills.html (o en la
// pestana Matriz) y al volver a esta pestana "Generar plan" usaba la matriz VIEJA del arranque.
// Esta pagina solo leia la matriz UNA vez al arrancar (supabase-catalog-apply -> applyImported,
// app.js:11740) y no tenia ningun listener de `visibilitychange` (a diferencia de skills.html,
// IndexSkills.html:1114). La generacion (planner-core.operatorCandidates) lee `state.matrix` en
// memoria, que quedaba congelado. Al volver la pestana a visible se compara `state.revision`
// contra la base con getAppStateIfChanged y, si cambio, se re-aplican SOLO los campos de la
// matriz (y catalagos afines), sin tocar el plan ni la cola que la persona tiene en pantalla:
// re-aplicar TODO (aplicarEstadoDesdeSupabase entero) arrastraria `operations`/`selectedOts` del
// servidor y pisaria un borrador no guardado.
async function refreshMatrixOnVisibility() {
  const bridge = typeof PPSupabaseBridgeReplacement !== "undefined" ? PPSupabaseBridgeReplacement : null;
  if (!bridge || typeof bridge.getAppStateIfChanged !== "function") return;
  if (appSheetSaveInFlight || appSheetDirtyScopes.has("matrix") || state._locallyEditedCapabilityConfig) return;
  const known = Number(state.revision || 0);
  if (!(known > 0)) return;
  let imported;
  try {
    imported = await bridge.getAppStateIfChanged(known, { includeMaterials: false });
  } catch (_) {
    return;
  }
  if (!imported || imported.unchanged) return;
  const next = typeof imported.catalogs === "object" && imported.catalogs
    ? Object.assign({}, imported.catalogs, imported)
    : imported;
  let cambio = false;
  for (const key of CAPABILITY_CONFIG_KEYS) {
    if (next[key] !== undefined && next[key] !== null) {
      state[key] = key === "matrix" || key === "capacityModes" || key === "operationRules"
        ? deepClone(next[key])
        : (Array.isArray(next[key]) ? next[key].slice() : deepClone(next[key]));
      cambio = true;
    }
  }
  if (next.matrixFull !== undefined) state.matrixFull = next.matrixFull;
  if (Number.isFinite(Number(next.revision))) state.revision = Number(next.revision);
  if (next.savedAt) state.savedAt = next.savedAt;
  if (!cambio) return;
  if (typeof renderMatrix === "function") renderMatrix();
  render({ parts: { capabilityConfig: true, matrix: true }, save: false });
}

// FIX 2026-10-24 (bug usuario): receptor del aviso entre pestañas de que la matriz cambio en
// skills.html (emitido por BroadcastChannel o el evento `storage`, misma clave). Al recibirlo,
// se refresca la matriz de inmediato; si ESTA pestana fue la que guardo, las guardas de
// refreshMatrixOnVisibility (appSheetDirtyScopes.has("matrix") / _locallyEditedCapabilityConfig)
// hacen que se salte, asi que nunca se pisa una edicion propia sin guardar. El `typeof` es por
// los tests que evaluan app.js en un vm sin window/document.
const MATRIZ_CAMBIO_CANAL = "pp-matriz-refresh";
const MATRIZ_CAMBIO_KEY = "pp-matriz-refresh-key";
let ultimoRefrescoMatrizAt = 0;
function refrescarMatrizCoalescido() {
  const ahora = Date.now();
  if (ahora - ultimoRefrescoMatrizAt < 500) return; // coalesce toggles rapidos en skills
  ultimoRefrescoMatrizAt = ahora;
  void refreshMatrixOnVisibility();
}
function suscribirMatrizCambio() {
  try {
    if (typeof BroadcastChannel !== "undefined") {
      const canal = new BroadcastChannel(MATRIZ_CAMBIO_CANAL);
      canal.addEventListener("message", (event) => {
        const dato = event && event.data;
        if (!dato || dato.kind !== "matrix") return;
        refrescarMatrizCoalescido();
      });
      window.__canalMatriz = canal;
      return;
    }
  } catch (_) {}
  try {
    if (typeof window !== "undefined" && window.localStorage && typeof window.addEventListener === "function") {
      window.addEventListener("storage", (event) => {
        if (!event || event.key !== MATRIZ_CAMBIO_KEY) return;
        refrescarMatrizCoalescido();
      });
    }
  } catch (_) {}
}

function initializePlanningApp() {
  bindElements();
  bindEvents();
  purgeClosedWorkOrderRetention();
  resetDailyReportFiltersToToday();
  render({ save: false });
  bindBacklogLoadMoreObserver();
  saveState("ui");
  applyInitialWorkspaceView();
  loadAppStateInBackground();
  // FIX 2026-10-24 (bug usuario): al volver a esta pestana despues de editar la matriz en
  // skills.html, se re-lee la matriz de Supabase si la revision cambio. Mismo patron que
  // skills.html (IndexSkills.html:1114-1118). El `typeof document` es porque hay un test que
  // evalua initializePlanningApp en un vm sin `document`.
  if (typeof document !== "undefined" && document.addEventListener) {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") void refreshMatrixOnVisibility();
    });
  }
  // FIX 2026-10-24 (bug usuario): aviso entre pestañas de que la matriz cambio en skills.html.
  // skills.html lo emite por BroadcastChannel (o el evento `storage`) tras guardar; aqui se
  // refresca la matriz de inmediato, sin esperar a que esta pestana vuelva a ser visible. El
  // `typeof` es porque un test evalua initializePlanningApp en un vm sin la funcion en scope.
  if (typeof suscribirMatrizCambio === "function") suscribirMatrizCambio();
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", initializePlanningApp, { once: true });
else initializePlanningApp();

// MEDIDO 2026-09-30 en la pagina real: el bootSync de esta funcion estaba compuerteado por
// isAppsScriptRuntime(), que da false desde que el puente quedo deshabilitado (RULE-SUP-030).
// O sea que el sync de arranque NO se lanzaba nunca en el sitio estatico: la pagina abria con
// el estado cacheado y sin pedir OTs a Supabase. syncNetSuiteInBackground ya va a Supabase,
// que esta en los dos runtimes, asi que la pregunta no tiene a que existir. El caso grave, el
// que rompia Generar plan, esta en ensurePlanningDataLoaded mas abajo.
//
// NOTA PARA QUIEN TOQUE ESTA LINEA: scripts/build-appscript.mjs parchea este bloque por TEXTO
// exacto, asi que el cuerpo tiene que quedar igual que el startupMarker de ahi, sin comentarios
// en medio. La explicacion de arriba va aqui arriba, no entre las lineas del bloque.
//
// RULE-REP-004 ACTUALIZADA 2026-11-04 (decision del usuario): el reporte abre en el BORRADOR.
// Hasta hoy, en cuanto llegaba la lista de instantaneas, este arranque cargaba el ultimo plan
// publicado y TODA la pestaña "Plan de la semana" cambiaba sola unos segundos despues de abrir
// (sintoma reportado: "muestra la informacion correcta y a los segundos muestra otra"). La
// fuente publicada ya sigue disponible a mano en el desplegable "Plan" de los reportes; lo que
// se quito es la carga automatica, no la opcion.
async function loadAppStateInBackground() {
  const snapshotsRequest = loadPlanSnapshots(false, { deferPublishedLoad: true }).catch((error) => {
    console.warn("No se pudieron cargar los historicos:", error);
    return null;
  });
  const selectedDetailOt = state.selectedDetailOt;
  const selectedOperationId = state.selectedOperationId;
  const loaded = await loadAppSheetIfAvailable(false);
  if (loaded) await new Promise((resolve) => requestAnimationFrame(resolve));
  purgeClosedWorkOrderRetention();
  syncReportFiltersToPlanWeekOrToday();
  if (selectedDetailOt) state.selectedDetailOt = selectedDetailOt;
  if (selectedOperationId) state.selectedOperationId = selectedOperationId;
  saveState("ui");
  render({ save: false });
  applyInitialWorkspaceView({ scrollToTop: false });
  if (typeof cargarFaltanteSemanal === "function") void cargarFaltanteSemanal(false);
  const bootSync = syncNetSuiteInBackground({ showMessage: state.workOrders.length === 0, background: true });
  // Los dos .catch NO son cosmeticos. Este Promise.all es UNO de los dos disparadores de
  // maybeRestoreSavedDraftOnBoot; el otro es la cadena de reintentos de scheduleDraftBootRestoreRetry.
  // Un Promise.all SIN catch se rechaza entero si UNA de las dos ramas falla, y entonces el .then de
  // abajo no corre nunca. snapshotsRequest es una lectura de red: si esa falla, el borrador no se
  // restauraba nunca aunque la sincronizacion hubiera terminado bien. Y al reventar el sync, la
  // red de seguridad se caia justo cuando se necesitaba: que es el escenario entero del rescate.
  void Promise.all([
    Promise.resolve(bootSync).catch(() => false),
    Promise.resolve(snapshotsRequest).catch(() => null),
  ]).then(([bootResult]) => {
    void Promise.resolve(bootResult);
    if (typeof maybeRestoreSavedDraftOnBoot === "function") return maybeRestoreSavedDraftOnBoot();
    return null;
  });
}

async function maybeRestoreSavedDraftOnBoot() {
  // REHABILITADA 2026-10-04 (RULE-PLAN-015): al abrir la web se ve el borrador.
  //
  // QUE HACIA Y POR QUE SE APAGO (RULE-PLAN-014, decision de la persona el 2026-09-27). Esta
  // funcion resucitaba el borrador de `plan_snapshots` cuando el arranque no conseguia el estado
  // del servidor: leia el snapshot 'draft' y hacia state.selectedOts = payload.selectedOts (o
  // uniq(restored.map(ot))) y despues saveState("plan"), o sea que DEJABA LA COLA ORDENADA COMO EL
  // BORRADOR y la guardaba asi. El orden de las operaciones del borrador es el orden de
  // PROGRAMACION; el de la cola es el MANUAL que puso la persona, y el segundo no tiene por que
  // seguir al primero. Como __planningRestoredFromServer no se marca en el camino normal de
  // getAppState (solo en el build-patch restoreDraftPlanFromSharedState, build-appscript.mjs:196), el
  // rescate corria en cada arranque y reordenaba la cola de la persona en silencio.
  //
  // QUE HACE AHORA: RESTAURA EL PLAN Y NO LA COLA. Se trayendo `operations` con sus fechas y horas
  // (que es lo que no existe en el arranque de hoy), `lastSchedule`, `planStart` y `horizonDays`, y
  // de las operaciones SOLO las de las OTs que siguen en la cola, que es la autoridad de la persona
  // (RULE-OT-047: la cola vive en `selected_ots` y se lee de ahi). `state.selectedOts` y
  // `state.lockedOts` NO se tocan: una OT que la persona saco de la cola no vuelve con el plan, y el
  // orden manual se queda como esta. Esa es la razon del apagado, y por eso no vuelve.
  //
  // POR QUE HACE FALTA, MEDIDO 2026-10-04 en produccion con una carga nueva de la pagina. La cola
  // vuelve entera (4 OTs, mismo orden manual) pero el PLAN NO, y no es que no este guardado: el
  // borrador esta en `plan_snapshots` (1 fila, snapshot_id 'draft', medida el mismo dia). Lo que no
  // vuelve es el plan, porque lo unico que la pagina lee al arrancar es el espejo `operations`, y ese
  // lo escribe la ingesta de NetSuite con `start_planned` a medianoche y SIN horas (lector,
  // MEDIDO 2026-09-29). El sintoma: la pagina se ve armada y el reporte de la semana dice "Sin OTs
  // para esta semana". Y este rescate estaba apagado, y el boton "Restaurar borrador" descarta el
  // borrador de su lista (restoreDraftCandidateSnapshots), o sea que no habia NINGUNA via de vuelta.
  //
  // EL RELOJ DE FRESCURA SIGUE SIENDO EL DE RULE-PLAN-013 (`lastSchedule.generatedAt`), con una
  // segunda via de entrada: el rescate entra tambien cuando en pantalla NO HAY NADA PROGRAMADO y el
  // borrador si. Sin esa via no entraria nunca en el caso de arriba, porque el `generatedAt` del
  // snapshot y el de `app_state.last_schedule` los escribe el MISMO guardado y salen iguales, y con
  // `savedIsNewer` a false solo pasaban los recados de herramental.
  if (globalThis.__draftBootRestoreAttempted === true) return;
  if (globalThis.__planningRestoredFromServer === true) return;
  globalThis.__draftBootRestoreAttempted = true;
  try {
    if (netSuiteSyncInFlight || netSuitePlanningSyncInFlight || planningActionsBusy) {
      globalThis.__draftBootRestoreAttempted = false;
      scheduleDraftBootRestoreRetry();
      return;
    }
    const draftMeta = planSnapshots.find((snapshot) => snapshot.snapshotId === "draft") || null;
    if (!draftMeta || Number(draftMeta.operations || 0) <= 0) {
      globalThis.__draftBootRestoreAttempted = false;
      scheduleDraftBootRestoreRetry();
      return;
    }
    const snapshot = await fetchPlanSnapshot("draft");
    const payload = (snapshot && snapshot.fullState) || snapshot || {};
    const savedOps = Array.isArray(snapshot?.operations) && snapshot.operations.length
      ? snapshot.operations
      : (Array.isArray(payload.operations) ? payload.operations : []);
    if (!savedOps.length) return;
    // LA COLA MANDA, Y NO SE TOCA. Las operaciones del borrador se filtran por las OTs que
    // siguen en la cola: las de una OT que la persona saco de la cola no vuelven con el plan, y las
    // de una OT que se agrego DESPUES de generar se quedan con lo que traia el espejo, o sea por
    // programar, que es la verdad (el borrador no las programo y no hay de donde sacarlas con hora).
    const cola = uniq((state.selectedOts || []).map((ot) => normalizeKey(ot)).filter(Boolean));
    if (!cola.length) return;
    const enCola = (op) => cola.includes(normalizeKey(op && op.ot));
    const savedOpsEnCola = savedOps.filter(enCola);
    if (!savedOpsEnCola.length) return;
    // "CAMBIO EL BORRADOR?" se pregunta SOLO sobre lo que este rescate va a restaurar. Por eso
    // selectedOts y lockedOts se comparan contra los del propio estado: compararlos contra los del
    // borrador haria que el rescate entrara en cada arranque solo porque el borrador trae su propia
    // cola, que es exactamente lo que se dejo de hacer en RULE-PLAN-014.
    const localDraft = captureLocalPlanningState();
    if (!planningDraftDiffers(localDraft, {
      ...payload,
      operations: savedOpsEnCola,
      selectedOts: state.selectedOts,
      lockedOts: state.lockedOts,
    })) return;
    const savedGeneratedAtMs = Date.parse((snapshot && (snapshot.generatedAt || payload.generatedAt)) || "") || 0;
    const currentGeneratedAtMs = Date.parse((state.lastSchedule && state.lastSchedule.generatedAt) || "") || 0;
    const savedIsNewer = savedGeneratedAtMs > 0 && savedGeneratedAtMs > currentGeneratedAtMs;
    // EL PLAN DE PANTALLA ES MAS NUEVO QUE EL BORRADOR Y YA TIENE PLAN: NO SE TOCA. Si la persona
    // genero despues de este borrador, su plan es la autoridad y el rescate no puede atrasarlo
    // (ERR-DATOS-VIEJOS-BORRADOR-001). En cualquier otro caso el rescate entra cuando el plan en
    // pantalla difiere del borrador, que es la comparacion de arriba (planningDraftDiffers) hecha
    // SOLO sobre lo que este rescate restaura: las operaciones del borrador para las OTs de la cola,
    // contra las que hay en pantalla.
    //
    // ANTES LA PUERTA ERA "no hay nada programado en pantalla" (`noHayPlanEnPantalla`), y eso ya no
    // sirve: el espejo `operations` hoy SI trae horas (1168/2232 filas con hora_inicio no nula,
    // MEDIDO 2026-10-04; el lector documentaba 0/1000 el 2026-09-29), o sea que la pantalla nunca
    // esta "vacia" y el rescate no entraba. Y `savedIsNewer` tampoco: los dos generatedAt los escribe
    // el MISMO guardado de "Generar plan" y salen iguales (MEDIDO 2026-10-04).
    const pantallaEsMasNueva = currentGeneratedAtMs > 0 && currentGeneratedAtMs > savedGeneratedAtMs;
    const hayPlanEnPantalla = (state.operations || []).some((op) => enCola(op) && Boolean(opStart(op)));
    if (pantallaEsMasNueva && hayPlanEnPantalla) return;
    const restored = savedOpsEnCola.map((op, index) => normalizeOperation({
      ...op,
      id: op.id || `draft-boot-${snapshot.snapshotId || "draft"}-${index + 1}`,
    }, index));
    const draftByOt = new Map();
    for (const op of restored) {
      const key = normalizeKey(op.ot);
      if (!key) continue;
      if (!draftByOt.has(key)) draftByOt.set(key, []);
      draftByOt.get(key).push(op);
    }
    const merged = [];
    const emittedIds = new Set();
    const pushUnique = (op) => {
      const id = String(op.id || "");
      if (id && emittedIds.has(id)) return;
      if (id) emittedIds.add(id);
      merged.push(op);
    };
    // EL RESCATE NO PUEDE HACER DESAPARECER UNA OPERACION DEL ESPEJO.
    // MEDIDO 2026-11-10 en produccion con la OT 3608: el borrador guardado traia 12 de sus 13 filas
    // (`ns-31209`, seq 1 "3OTD : CORTE DE TUBO", quedo marcada completada el 2026-11-04), y este
    // bucle emitia SOLO las filas del borrador de esa OT, tirando la fila que Supabase si tenia. La
    // operacion desaparecia de "Detalle de OT" y no habia forma de reabrirla desde el panel.
    //
    // LA REGLA (decision del usuario 2026-11-10):
    //   - OT BLOQUEADA: sus filas completadas siguen en el plan, vengan del borrador o solo del espejo.
    //     Se listan como "Completada" y no consumen tiempo.
    //   - OT DESBLOQUEADA: una operacion completada sale del plan; no se resucita desde el espejo.
    //   - PENDIENTE: siempre vuelve. Es la que el borrador pudo perder por secuencia/CT cambiados.
    const otIsLocked = (ot) => {
      const key = normalizeKey(ot);
      return (state.lockedOts || []).some((item) => normalizeKey(item) === key);
    };
    for (const op of (state.operations || [])) {
      const key = normalizeKey(op.ot);
      if (draftByOt.has(key)) {
        for (const rop of draftByOt.get(key)) pushUnique(rop);
        draftByOt.delete(key);
      }
      if (isPlanCompletedOperation(op) && !otIsLocked(op.ot)) continue;
      pushUnique(op);
    }
    for (const ops of draftByOt.values()) for (const rop of ops) pushUnique(rop);
    state.operations = merged;
    // `state.selectedOts` y `state.lockedOts` NO SE TOCAN. Es la decision de RULE-PLAN-014 y lo unico
    // que este rescate dejo de hacer respecto al de antes: el borrador dice en que ORDEN se programo y
    // la persona dice en que ORDEN se trabaja. La autoridad de la cola es la persona y su tabla
    // (`selected_ots`), y este rescate no tiene opinion sobre eso. Lo que si restaura son las
    // operaciones: el `locked` de cada una viaja en la propia operacion y lo ve el plan.
    if (payload.lastSchedule && typeof payload.lastSchedule === "object") state.lastSchedule = payload.lastSchedule;
    else state.lastSchedule = {
      ...(state.lastSchedule || {}),
      scheduled: restored.filter((op) => op.tipoInsercion !== "CAMBIO_HERRAMENTAL").length,
      scheduledOts: uniq(restored.map((op) => String(op.ot || "").trim()).filter(Boolean)),
      changes: restored.filter(isToolChangeReportOperation).length,
      restoredFromSnapshot: true,
    };
    if (state.lastSchedule && savedIsNewer) {
      const embeddedAtMs = Date.parse(state.lastSchedule.generatedAt || "") || 0;
      if (savedGeneratedAtMs > embeddedAtMs) state.lastSchedule.generatedAt = String(snapshot.generatedAt || state.lastSchedule.generatedAt || "");
    }
    if (snapshot.planStart || payload.planStart) state.planStart = snapshot.planStart || payload.planStart;
    if (Number.isFinite(Number(snapshot.horizonDays != null ? snapshot.horizonDays : payload.horizonDays))) state.horizonDays = Number(snapshot.horizonDays != null ? snapshot.horizonDays : payload.horizonDays);
    normalizeState();
    invalidateCurrentPlanOperationsCache();
    alignReportWeekStartToFirstScheduledOperation(restored, new Date());
    // EL RESCATE NO GUARDA EL PLAN. MEDIDO 2026-10-07 (usuario, en produccion): el
    // `saveState("plan")` que habia aqui re-marcaba el plan sucio y el debounce de 850-900 ms
    // guardaba el plan entero en CADA arranque con borrador; ese guardado cae al camino viejo
    // por el freno (RULE-SUP-062: una lista vacia sin vaciarSiEstaVacio) y sacaba la cascada
    // de avisos por tabla (materials incluido) como toasts que no distinguian confirmacion de
    // error, y parcheaba app_state y su revision en cada carga. Restaurar es VER, no guardar:
    // el plan restaurado se sube cuando la persona cambia algo o pulsa Guardar, con el estado
    // ya completo.
    // ARREGLO B (RULE-PLAN-015, 2026-10-04): el reloj queda 1 ms por encima del generatedAt
    // del borrador, PERO EN MEMORIA NOMBRE: la base ni lo ve. Asi el import de fondo
    // (applyImported) ve el plan como "de pantalla, mas nuevo" (importedIsStaleSchedule es
    // verdadero) y lo deja intacto, y a la vez el rescate puede re-dispararse en la siguiente
    // ingesta, porque el reloj de la base sigue siendo el del ultimo guardado real (no el del
    // rescate). Sin este sello el import vuelve a poner las operaciones del espejo a los
    // ~120 s y el rescate dura dos minutos (MEDIDO 2026-10-04: el Gantt volvio a 15 ops para
    // 2624).
    if (savedGeneratedAtMs > 0 && state.lastSchedule) {
      state.lastSchedule.generatedAt = new Date(savedGeneratedAtMs + 1).toISOString();
    }
    render({ save: false });
    const changes = restored.filter(isToolChangeReportOperation).length;
    showToast(`Borrador restaurado al iniciar: ${restored.length} operaciones programadas (${changes} cambios de herramental)`, 3200);
  } catch (error) {
    console.warn("[maybeRestoreSavedDraftOnBoot] No se pudo restaurar el borrador guardado:", error && error.message || error);
  }
}

// POR QUE EL PRESUPUESTO ESTA EN TIEMPO Y NO EN INTENTOS, Y POR QUE 240 s.
//
// Este reintento existe para esperar a que se libere netSuiteSyncInFlight, en la puerta de
// maybeRestoreSavedDraftOnBoot. Con el presupuesto anterior de 15 intentos cada 2 500 ms, la
// cadena se agotaba a los 37,5 s, y para entonces no quedaba ningun disparador vivo: el unico
// que quedaba dependia de que la sincronizacion resolviera, o sea de lo mismo que la estaba
// bloqueando. Es decir, el rescate del borrador se agotaba justo en el escenario para el que
// existe, que es cuando el servidor NO responde.
//
// MEDIDO 2026-09-30: el techo del que este rescate espera ya no es el CALL_TIMEOUT_MS del
// puente (120 000 ms, apps-script-bridge-client.js), porque el puente quedo deshabilitado
// (RULE-SUP-030). Ahora lo que puede tener ocupado al flag es el presupuesto del cliente,
// NETSUITE_BACKLOG_SYNC_TIMEOUT_MS = 180 000 ms, que esta en ESTE MISMO archivo, linea 18.
//
// POR QUE 240 000 y no 180 000, que es el numero que habia. Con el puente, el sync se cortaba
// a los 120 s aunque el cliente pidiera 180, y por eso 180 s de presupuesto iban con margen.
// Al quitar el puente el sync puede ocupar el flag los 180 s completos, y un presupuesto de
// 180 s se agota EN EL MISMO INSTANTE en que se libera: exactamente el fallo que el parrafo
// de arriba ya describio una vez, con la misma forma y por el mismo motivo. 180 000 + 60 000
// de margen = 240 000, que ademas es multiplo del paso de 2 500, asi que el ultimo tramo
// completo no se desperdicia.
//
// La debilidad anterior era que el numero estaba escrito a mano porque la constante que
// compara vive en otro archivo y no se puede leer desde aqui. Ya no: las dos estan en este
// archivo, y tests/plan-draft-boot-restore.test.mjs las lee y falla si el presupuesto deja
// de durar mas que el timeout que espera.
const DRAFT_BOOT_RESTORE_RETRY_MS = 2500;
const DRAFT_BOOT_RESTORE_BUDGET_MS = 240000;

function scheduleDraftBootRestoreRetry() {
  const spent = Number(globalThis.__draftBootRestoreRetrySpentMs || 0);
  if (spent >= DRAFT_BOOT_RESTORE_BUDGET_MS) return;
  globalThis.__draftBootRestoreRetrySpentMs = spent + DRAFT_BOOT_RESTORE_RETRY_MS;
  setTimeout(() => { void maybeRestoreSavedDraftOnBoot(); }, DRAFT_BOOT_RESTORE_RETRY_MS);
}

function bindElements() {
  [
    "metricPlanned",
    "metricOverload",
    "planWindow",
    "workspaceTitle",
    "kpiOps",
    "kpiSelected",
    "kpiHours",
    "kpiDue",
    "kpiChanges",
    "kpiAlerts",
    "draftExecutiveSummary",
    "draftExecutiveBody",
    "weeklyReleaseTargetInput",
    "horizonDaysInput",
    "flowBalancedEnabledInput",
    "flowWipTargetInput",
    "flowOptimizationDiagnostics",
    "generatePlanBtn",
    "publishPlanBtn",
    "pdfBtn",
    "restoreDraftBtn",
    "planAlerts",
    "scheduleBtn",
    "undoBtn",
    "priorityCount",
    "syncBacklogOtsBtn",
    "searchInput",
    "statusFilter",
    "priorityList",
    "priorityLoadMore",
    "priorityLoadMoreSentinel",
    "priorityQueue",
    "queueMoveStatus",
    "queueSearchInput",
    "selectedJobCount",
    "lockAllBtn",
    "unlockAllBtn",
    "returnUnlockedToBacklogBtn",
    "selectedJobPanel",
    "returnToBacklogBtn",
    "closeDetailPanelBtn",
    "loadList",
    "loadWeekRange",
    "loadWeekStartInput",
    "loadWeekPrevBtn",
    "loadWeekNextBtn",
    "loadPlanSelect",
    "loadModeSelect",
    "machinePlanSelect",
    "machineSearchInput",
    "machineExportBtn",
    "machinePlanTable",
    "bottleneckOperators",
    "bottleneckOperations",
    "bottleneckPlanSelect",
    "bottleneckModeSelect",
    "bottleneckWeekRange",
    "matrixWrap",
    "matrixSearchInput",
    "matrixSearchCount",
    "clearMatrixSearchBtn",
    "newOperatorInput",
    "addOperatorBtn",
    "newCtInput",
    "addCtBtn",
    "weekReport",
    "weekExecutiveSummary",
    "operatorReport",
    "operatorReportSelect",
    "operatorReportStatus",
    "operatorReportStartInput",
    "operatorReportFutureDays",
    "operatorReportCount",
    "printOperatorBtn",
    "adjusterReport",
    "adjusterReportStartInput",
    "adjusterReportStatus",
    "adjusterReportFutureDays",
    "adjusterReportCount",
    "printAdjusterBtn",
    "subcontractReport",
    "subcontractReportStartInput",
    "subcontractReportFutureDays",
    "subcontractReportStatus",
    "printSubcontractBtn",
    "subcontractPrintContext",
    "subcontractReportCount",
    "releaseReport",
    "releaseReportCount",
    "exportReleaseXlsxBtn",
    // RULE-SUP-078: el reporte "Liberacion real".
    "releaseRealReport",
    "releaseRealReportCount",
    "releaseRealFilterCount",
    "releaseRealSearchInput",
    "exportReleaseRealXlsxBtn",
    "printReleaseRealBtn",
    "releaseRealPrintContext",
    // Forecast de materiales (2026-12-15): captura NP x mes, BOM propio y reporte.
    "forecastSelect",
    "forecastNombreInput",
    "forecastNuevoBtn",
    "forecastGuardarNombreBtn",
    "forecastBorrarBtn",
    "forecastMesInicioInput",
    "forecastMesesSelect",
    "forecastSembrarBtn",
    "forecastExportBtn",
    "forecastGuardarBtn",
    "forecastBomNp",
    "forecastBomComponente",
    "forecastBomCantidad",
    "forecastBomUnidad",
    "forecastBomAgregarBtn",
    // Clasificacion de articulos (Catalogos) y tablero semanal COMP P2 (Reportes).
    "faltantesReport",
    "articuloClasificacionSearch",
    "articuloClasificacionTable",
    "articuloClasificacionMeta",
    "tableroSemanalTable",
    "tableroSemanalMeta",
    "tableroSemanalEstado",
    "syncTableroSemanalBtn",
    "planSnapshotSelect",
    "reportWeekStartInput",
    "reportWeekPrevBtn",
    "reportWeekNextBtn",
    "refreshSnapshotsBtn",
    "reportSnapshotMeta",
    "weekPrintContext",
    "operatorPrintContext",
    "adjusterPrintContext",
    "syncBtn",
    "loadNsExerciseBtn",
    "saveBtn",
    "saveAppSheetBtn",
    "exportSnapshotSelect",
    "exportCsvBtn",
    "exportBacklogXlsxBtn",
    "exportQueueXlsxBtn",
    "importQueueXlsxBtn",
    "importQueueXlsxInput",
    "balanceBtn",
    "printWeekBtn",
    "toolPartInput",
    "toolHerrInput",
    "toolHerrNewInput",
    "toolKitInput",
    "toolKitNewInput",
    "toolSetupInput",
    "kitSetupInput",
    "addToolBtn",
    "toolCatalogTable",
    "machineNameInput",
    "addMachineBtn",
    "machineTable",
    "dailyBreaksTable",
    "calendarConceptInput",
    "calendarMachineField",
    "calendarMachineInput",
    "calendarOperatorField",
    "calendarOperatorInput",
    "calendarStartDateInput",
    "calendarEndDateField",
    "calendarEndDateInput",
    "calendarStartInput",
    "calendarEndInput",
    "calendarReasonInput",
    "calendarFormHint",
    "addCalendarBtn",
    "calendarTable",
    "workScheduleTable",
    "subcontractPartInput",
    "subcontractNameInput",
    "subcontractDaysInput",
    "addSubcontractBtn",
    "subcontractTable",
    "otTypeNameInput",
    "addOtTypeBtn",
    "otTypeTable",
    "articleConfigPartInput",
    "articleConfigJobTypeInput",
    "articleConfigPlanningTypeInput",
    "articleConfigPriceInput",
    "saveArticleConfigBtn",
    "articleConfigTable",
    "inspectionRouteCatalogSearch",
    "refreshInspectionRouteCatalogBtn",
    "inspectionRouteCatalogError",
    "inspectionRouteCatalogErrorMessage",
    "retryInspectionRouteCatalogBtn",
    "inspectionRouteCatalogTable",
    "planningDialog",
    "planningDialogForm",
    "planningDialogTitle",
    "planningDialogSummary",
    "planningDialogBody",
    "planningDialogClose",
    "planningDialogCancel",
    "planningDialogConfirm",
    "toast",
  ].forEach((id) => {
    els[id] = document.getElementById(id);
  });
  els.scheduleBtn = els.generatePlanBtn || els.scheduleBtn;
  els.loadNsExerciseBtn = els.syncBtn || els.loadNsExerciseBtn;
  els.saveAppSheetBtn = els.saveBtn || els.saveAppSheetBtn;
}

function bindWeekStepper(inputEl, prevBtn, nextBtn, onChange) {
  if (!inputEl) return;
  const shiftWeek = (deltaDays) => {
    const current = normalizeWeekStartValue(inputEl.value || state.planStart || formatDate(new Date()));
    const base = parseDate(current);
    const date = new Date(base.year, base.month - 1, base.day);
    inputEl.value = formatDate(addDays(date, deltaDays));
    onChange(inputEl.value);
  };
  inputEl.addEventListener("change", () => onChange(normalizeWeekStartValue(inputEl.value)));
  if (prevBtn) prevBtn.addEventListener("click", () => shiftWeek(-7));
  if (nextBtn) nextBtn.addEventListener("click", () => shiftWeek(7));
}

function debounce(fn, ms) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

function printPlanHeader(title) {
  return `<header class="individual-print-header">
    <strong class="individual-print-logo">MALDONADO</strong>
    <h2>${escapeHtml(title)}</h2>
    <div class="individual-print-meta"><small class="individual-print-code">MP CD 28-02 V02</small><strong class="individual-print-date"></strong></div>
  </header>`;
}

function prepareIndividualPrint(target, orientation = "portrait") {
  if (!target) return;
  if (!target.querySelector(".individual-print-header")) {
    const title = target.id === "weekTab" ? "PLAN DE PRODUCCIÓN SEMANAL" : "PLAN DE PRODUCCIÓN DIARIO INDIVIDUAL";
    target.insertAdjacentHTML("afterbegin", printPlanHeader(title));
  }
  document.querySelectorAll(".print-target").forEach((node) => node.classList.remove("print-target"));
  target.classList.add("print-target");
  const date = target.querySelector(".individual-print-date");
  if (date) date.textContent = formatReportDateTime(new Date());
  document.body.classList.add("printing-individual-plan");
  if (orientation === "landscape") document.documentElement.classList.add("printing-landscape");
  const pageSize = orientation === "landscape"
    ? "@media print { @page { size: 297mm 210mm; margin: 12mm; } }"
    : "@media print { @page { size: 210mm 297mm; margin: 12mm; } }";
  const styleEl = document.createElement("style");
  styleEl.id = "planning-print-page-size";
  styleEl.textContent = pageSize;
  document.head.appendChild(styleEl);
  const cleanup = () => {
    target.classList.remove("print-target");
    document.body.classList.remove("printing-individual-plan");
    document.documentElement.classList.remove("printing-landscape");
    const injected = document.getElementById("planning-print-page-size");
    if (injected) injected.remove();
    window.removeEventListener("afterprint", cleanup);
  };
  window.addEventListener("afterprint", cleanup, { once: true });
  window.print();
}

function bindEvents() {
  els.searchInput.addEventListener("input", debounce(() => {
    resetBacklogWindow();
    renderPriorityList();
  }, 120));
  els.matrixSearchInput.addEventListener("input", () => {
    state.matrixSearch = els.matrixSearchInput.value;
    renderMatrix();
  });
  els.clearMatrixSearchBtn.addEventListener("click", () => {
    state.matrixSearch = "";
    renderMatrix();
    els.matrixSearchInput.focus();
  });
  // La funcion NO se engancha directa: el click se pasaria como argumento y
  // `options.dispararIngesta !== false` daria true por casualidad, no por decision. Con el
  // envoltorio, el boton dice que dispara la ingesta y la comprobacion automatica de arriba
  // dice que no.
  els.syncBacklogOtsBtn.addEventListener("click", () => syncBacklogWorkOrders({ dispararIngesta: true }));
  els.statusFilter.addEventListener("change", () => {
    resetBacklogWindow();
    renderPriorityList();
  });
  els.priorityLoadMore.addEventListener("click", showMoreBacklogJobs);
  els.queueSearchInput.addEventListener("input", debounce(renderPriorityQueue, 150));
  els.generatePlanBtn.addEventListener("click", scheduleCurrentPlan);
  els.publishPlanBtn.addEventListener("click", publishCurrentPlan);
  els.restoreDraftBtn.addEventListener("click", openRestoreDraftDialog);
  // RULE-REP-026: el clic no debe pasar el PointerEvent como id de snapshot. handleExportPlan
  // resuelve la fuente en su propio dialogo (Borrador en edicion o un plan guardado) y luego el
  // formato (PDF o Excel). MEDIDO 2026-10-31: el boton "Generar PDF" paso a llamarse "Exportar".
  els.pdfBtn.addEventListener("click", () => handleExportPlan());
  els.undoBtn.addEventListener("click", undoLastChange);
  bindWeekStepper(els.loadWeekStartInput, els.loadWeekPrevBtn, els.loadWeekNextBtn, (iso) => {
    state.loadWeekStart = normalizeWeekStartValue(iso);
    renderLoads();
    renderSaturation();
  });
  bindWeekStepper(els.reportWeekStartInput, els.reportWeekPrevBtn, els.reportWeekNextBtn, (iso) => {
    state.reportWeekStart = normalizeWeekStartValue(iso);
    renderReports();
  });
  els.horizonDaysInput.addEventListener("change", () => {
    checkpointState();
    state.horizonDays = Math.max(1, Math.min(45, Number(els.horizonDaysInput.value) || DEFAULT_HORIZON_DAYS));
    // Render delgado y ambito de plan: el horizonte no vive en Catalogos como dato,
    // solo su control. Un saveAndRender("catalogs") reconstruiria las tablas de
    // catalogos y un fallo ahi se leeria como un fallo del horizonte.
    render({ parts: { top: true }, saveScope: "plan" });
  });
  els.weeklyReleaseTargetInput.addEventListener("change", () => {
    checkpointState();
    const raw = String(els.weeklyReleaseTargetInput.value || "").replace(/[^0-9.eE\-]/g, "");
    state.settings.weeklyReleaseTarget = Math.max(0, Number(raw) || 0);
    els.weeklyReleaseTargetInput.value = state.settings.weeklyReleaseTarget.toLocaleString("es-MX", { minimumFractionDigits: 0, maximumFractionDigits: 0 });
    saveAndRender("Objetivo semanal actualizado", "catalogs");
  });
  els.flowBalancedEnabledInput.addEventListener("change", () => {
    checkpointState();
    state.settings.flowBalancedEnabled = els.flowBalancedEnabledInput.checked;
    renderFlowBalanceConfiguration();
    saveState("catalogs");
    showToast(`Balance de flujo ${state.settings.flowBalancedEnabled ? "activado" : "desactivado"}`);
  });
  els.flowWipTargetInput.addEventListener("change", () => {
    checkpointState();
    const raw = Number(els.flowWipTargetInput.value);
    state.settings.flowWipTarget = Number.isFinite(raw) ? Math.min(50, Math.max(1, Math.round(raw))) : 10;
    renderFlowBalanceConfiguration();
    saveState("catalogs");
    showToast("WIP objetivo actualizado");
  });
  els.closeDetailPanelBtn.addEventListener("click", () => {
    closeSelectedJobDetail();
  });
  els.returnToBacklogBtn.addEventListener("click", () => {
    const ot = getSelectedPriorityJob()?.ot;
    closeDetailPanel();
    if (ot) selectJob(ot, false);
  });
  els.loadNsExerciseBtn.addEventListener("click", loadNetSuiteExercise);
  els.saveAppSheetBtn.addEventListener("click", () => saveAppSheet(true));
  els.exportCsvBtn.addEventListener("click", exportCsv);
  els.exportBacklogXlsxBtn.addEventListener("click", exportBacklogXlsx);
  els.exportQueueXlsxBtn.addEventListener("click", exportQueueXlsx);
  // RULE-PLAN-017: el boton Importar solo reordena la cola con el archivo exportado.
  els.importQueueXlsxBtn?.addEventListener("click", () => els.importQueueXlsxInput?.click());
  els.importQueueXlsxInput?.addEventListener("change", () => {
    const archivo = els.importQueueXlsxInput.files && els.importQueueXlsxInput.files[0];
    if (archivo) importQueueXlsx(archivo);
  });
  els.exportReleaseXlsxBtn?.addEventListener("click", exportReleaseXlsx);
  // RULE-SUP-078: el reporte "Liberacion real". Exportar e imprimir; el render se dispara al
  // abrir la pestana (showTab) y con el boton de exportar si aun no hay datos.
  els.exportReleaseRealXlsxBtn?.addEventListener("click", () => exportReleaseRealXlsx());
  // FORECAST DE MATERIALES (2026-12-15). La pestana lee Supabase al abrirse; los botones
  // de arriba escriben la cabecera y las celdas cambiadas, nunca la cuadricula entera.
  els.forecastSelect?.addEventListener("change", () => forecastElegir(els.forecastSelect.value));
  els.forecastNuevoBtn?.addEventListener("click", async () => {
    forecastCancelaAutosave();
    if (forecastAutosavePromesa) await forecastAutosavePromesa;
    if (Object.keys(forecastCache.cambios || {}).length) await forecastAutosave();
    forecastCache.id = "";
    forecastCache.cambios = {};
    forecastCache.quitados = {};
    forecastCache.nuevos = {};
    forecastCache.lineas = [];
    forecastElegidoRecordar("");
    if (els.forecastNombreInput) {
      els.forecastNombreInput.value = "";
      els.forecastNombreInput.focus();
    }
    renderForecastPanel();
  });
  els.forecastGuardarNombreBtn?.addEventListener("click", forecastGuardarNombre);
  els.forecastBorrarBtn?.addEventListener("click", forecastBorrar);
  els.forecastSembrarBtn?.addEventListener("click", forecastSembrarBom);
  els.forecastExportBtn?.addEventListener("click", forecastExportar);
  els.forecastGuardarBtn?.addEventListener("click", forecastGuardarCaptura);
  els.forecastMesesSelect?.addEventListener("change", async () => {
    forecastCache.meses = forecastMesesDe({ meses: els.forecastMesesSelect.value });
    if (forecastCache.id) {
      // El horizonte es parte de la cabecera: se guarda antes de repintar.
      const writer = typeof PPSupabaseWriter !== "undefined" ? PPSupabaseWriter : null;
      const elegido = forecastElegido();
      if (writer && elegido) {
        const informe = await writer.guardarForecast({
          id: elegido.id,
          nombre: elegido.nombre,
          mesInicio: forecastCache.mesInicio,
          meses: forecastCache.meses,
        });
        if (!informe.ok) showToast("No se pudo cambiar el horizonte: " + (informe.motivo || "sin detalle"), 9000);
      }
    }
    renderForecastPanel();
  });
  els.forecastBomNp?.addEventListener("change", () => {
    forecastCache.npActivo = String(els.forecastBomNp.value || "").toUpperCase();
    renderForecastBom();
  });
  els.forecastBomAgregarBtn?.addEventListener("click", forecastBomAgregar);
  els.forecastMesInicioInput?.addEventListener("change", async () => {
    const mesInicio = forecastMesInicioDe({ mesInicio: els.forecastMesInicioInput.value });
    if (!mesInicio) return;
    forecastCache.mesInicio = mesInicio;
    forecastCache.cambios = {};
    forecastCache.quitados = {};
    forecastCache.nuevos = {};
    forecastBorradorGuardar();
    forecastCancelaAutosave();
    if (forecastCache.id) {
      const writer = typeof PPSupabaseWriter !== "undefined" ? PPSupabaseWriter : null;
      const elegido = forecastElegido();
      if (writer && elegido) {
        const informe = await writer.guardarForecast({
          id: elegido.id,
          nombre: elegido.nombre,
          mesInicio: mesInicio,
          meses: forecastCache.meses,
        });
        if (!informe.ok) showToast("No se pudo cambiar el mes inicial: " + (informe.motivo || "sin detalle"), 9000);
      }
    }
    forecastCache.cargado = false;
    await cargarForecast(true);
  });
  // FILTRO EN VIVO (pedido del usuario 2026-10-30): no hay boton "Buscar"; cada tecla filtra.
  // Se limita a re-pintar la tabla sobre lo ya leido: no vuelve a consultar Supabase. El nombre
  // y el aria-label del campo ya anuncian que se pueden buscar OT y articulo; escribir una
  // palabra que no aparezca en ninguna fila solo deja la tabla vacia con el aviso.
  els.releaseRealSearchInput?.addEventListener("input", () => {
    releaseRealFilter = els.releaseRealSearchInput.value;
    if (releaseRealCache.loaded) renderReleaseRealReport();
  });
  els.releaseRealSearchInput?.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && els.releaseRealSearchInput.value) {
      event.preventDefault();
      els.releaseRealSearchInput.value = "";
      releaseRealFilter = "";
      if (releaseRealCache.loaded) renderReleaseRealReport();
    }
  });
  els.printReleaseRealBtn?.addEventListener("click", async () => {
    await renderReleaseRealReport();
    prepareIndividualPrint(els.releaseRealReport.closest(".tab-panel"), "landscape");
  });
  // RULE-SUP-078: al pulsar "Sincronizar datos" se ORDENA la ingesta completa por la puerta de
  // Apps Script (la misma que usa "Sincronizar OTs") y luego se relee `ensambles_ot` de Supabase.
  // No se manda `accion: 'ensambles'` porque doPost solo acepta `accion: 'ingesta'`
  // (19-appscript-ingesta-supabase.js:1143-1148 rechaza cualquier otra DICHO, sin correr nada), y
  // el navegador tampoco puede escribir la tabla: su RLS solo deja SELECT y `ingesta_mirror`
  // esta revocado para anon/authenticated. La escribe la ingesta con la service key.
  document.getElementById("syncReleaseRealBtn")?.addEventListener("click", async () => {
    const btn = document.getElementById("syncReleaseRealBtn");
    if (btn) { btn.disabled = true; btn.textContent = "Sincronizando..."; }
    try {
      const ingesta = await correrIngestaPorBoton();
      if (ingesta && ingesta.seguir) {
        await new Promise(r => setTimeout(r, 1500));
      }
    } catch (e) {
      console.warn("Error al forzar ingesta de ensambles:", e);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = "Sincronizar datos"; }
    }
    await renderReleaseRealReport(true);
    if (releaseRealCache.error) {
      alert("No se pudieron cargar los ensambles: " + releaseRealCache.error +
        "\n\nPosibles causas:\n1. El DDL docs/schema-supabase-ensambles-ot.sql no ha sido aplicado en Supabase.\n2. El RESTlet 2246 no ha sido redeployado con la acción `ensambles`.\n3. La ingesta con `accion: 'ensambles'` no ha escrito en `ensambles_ot`.\n4. No hay ensambles WOCompl en los últimos 60 días para la planta MM del Llano.");
    } else if (releaseRealCache.rows.length === 0) {
      alert("La tabla ensambles_ot sigue vacía tras sincronizar.\n" +
        "Revisa en Supabase: SELECT count(*) FROM ensambles_ot;\n" +
        "Si sigue en 0, comprueba el log de la ingesta (debe llamar al RESTlet 2246 con accion 'ensambles').");
    } else {
      alert("Datos cargados: " + releaseRealCache.rows.length + " ensambles encontrados.");
    }
  });
  // MEDIDO 2026-10-31 (reporte Faltantes): sincroniza solo las 5 tablas del reporte sin
  // tocar operations ni machines (RULE-SUP-048 excepcion, parcial). Despues de la ingesta
  // se recarga el estado completo desde Supabase (getAppState -> aplicarEstadoDesdeSupabase)
  // para que el reporte vea los datos frescos de inventario, OVs, items, materiales y OTs.
  document.getElementById("syncFaltantesBtn")?.addEventListener("click", () => {
    void sincronizarDatosFaltantes("syncFaltantesBtn");
  });
  document.getElementById("syncTableroSemanalBtn")?.addEventListener("click", () => {
    void sincronizarDatosFaltantes("syncTableroSemanalBtn");
  });
  document.getElementById("copiarTableroSemanalBtn")?.addEventListener("click", () => {
    faltanteSemanalCopiarTablero();
  });
  // CLASIFICACION DE ARTICULOS Y TABLERO SEMANAL COMP P2. Delegacion en los
  // contenedores que persisten aunque su tabla se repinte.
  els.faltantesReport?.addEventListener("change", (event) => {
    const select = event.target && event.target.closest ? event.target.closest("select[data-faltante-clasificacion]") : null;
    if (!select) return;
    void guardarClasificacionArticulo(select.dataset.faltanteClasificacion, select.value);
  });
  els.articuloClasificacionSearch?.addEventListener("input", () => renderArticuloClasificaciones());
  els.articuloClasificacionTable?.addEventListener("change", (event) => {
    const select = event.target && event.target.closest ? event.target.closest("select[data-clasificacion-articulo]") : null;
    if (!select) return;
    void guardarClasificacionArticulo(select.dataset.clasificacionArticulo, select.value);
  });
  els.tableroSemanalTable?.addEventListener("change", (event) => {
    const input = event.target && event.target.closest ? event.target.closest("input[data-faltante-celda]") : null;
    if (!input) return;
    void faltanteSemanalGuardarCelda(input);
  });
  els.tableroSemanalTable?.addEventListener("click", (event) => {
    const boton = event.target && event.target.closest ? event.target.closest("[data-faltante-confirmar]") : null;
    if (!boton) return;
    void faltanteSemanalConfirmarAtrasado(boton.dataset.faltanteConfirmar);
  });
  els.addOperatorBtn.addEventListener("click", addOperator);
  els.addCtBtn.addEventListener("click", addCt);
  els.loadPlanSelect.addEventListener("change", () => loadSelectedLoadPlan(els.loadPlanSelect.value));
  els.loadModeSelect.addEventListener("change", () => {
    loadMode = els.loadModeSelect.value;
    renderLoads();
  });
  els.bottleneckPlanSelect.addEventListener("change", () => loadSelectedBottleneckPlan(els.bottleneckPlanSelect.value));
  // Vista Maquina: solo lee y pinta. Nunca checkpointState/saveAndRender: mirar un plan
  // publicado no puede ensuciar el borrador ni mover la fecha del plan.
  els.machinePlanSelect.addEventListener("change", () => loadSelectedMachinePlan(els.machinePlanSelect.value));
  els.machineSearchInput.addEventListener("input", () => renderMachineView());
  els.machineExportBtn.addEventListener("click", exportMachineXlsx);
  els.bottleneckModeSelect.addEventListener("change", () => {
    loadMode = els.bottleneckModeSelect.value;
    renderSaturation();
  });
  els.printWeekBtn.addEventListener("click", () => prepareIndividualPrint(els.weekReport.closest(".tab-panel")));
  els.operatorReportStartInput.addEventListener("change", () => {
    updateReportFilter("operator", { date: els.operatorReportStartInput.value });
  });
  els.operatorReportFutureDays.addEventListener("change", () => updateReportFilter("operator", { futureDays: Number(els.operatorReportFutureDays.value) }));
  els.operatorReportStatus.addEventListener("change", () => updateReportFilter("operator", { status: els.operatorReportStatus.value }));
  els.adjusterReportStartInput.addEventListener("change", () => {
    updateReportFilter("adjuster", { date: els.adjusterReportStartInput.value });
  });
  els.adjusterReportFutureDays.addEventListener("change", () => updateReportFilter("adjuster", { futureDays: Number(els.adjusterReportFutureDays.value) }));
  els.adjusterReportStatus.addEventListener("change", () => updateReportFilter("adjuster", { status: els.adjusterReportStatus.value }));
  els.subcontractReportStartInput.addEventListener("change", () => {
    updateReportFilter("subcontract", { date: els.subcontractReportStartInput.value });
  });
  els.subcontractReportFutureDays.addEventListener("change", () => updateReportFilter("subcontract", { futureDays: Number(els.subcontractReportFutureDays.value) }));
  els.subcontractReportStatus.addEventListener("change", () => updateReportFilter("subcontract", { status: els.subcontractReportStatus.value }));
  els.weekReport.addEventListener("click", (event) => {
    const button = event.target.closest(".weekly-ot-link");
    if (!button) return;
    event.preventDefault();
    openOtDrawing(button.dataset.ot, button.dataset.part);
  });
  els.printSubcontractBtn.addEventListener("click", () => { renderSubcontractReport(); prepareIndividualPrint(els.subcontractReport.closest(".tab-panel"), "landscape"); });
  els.operatorReportSelect.addEventListener("change", renderOperatorReport);
  els.planSnapshotSelect.addEventListener("change", () => loadSelectedPlanSnapshot(els.planSnapshotSelect.value));
  document.querySelectorAll("[data-report-source-select]").forEach((select) => {
    select.addEventListener("change", () => loadSelectedPlanSnapshot(select.value));
  });
  els.refreshSnapshotsBtn.addEventListener("click", () => loadPlanSnapshots(true));
  els.printOperatorBtn.addEventListener("click", () => {
    renderOperatorReport();
    prepareIndividualPrint(els.operatorReport.closest(".tab-panel"), "landscape");
  });
  els.printAdjusterBtn.addEventListener("click", () => {
    renderAdjusterReport();
    prepareIndividualPrint(els.adjusterReport.closest(".tab-panel"), "landscape");
  });
  els.addToolBtn.addEventListener("click", addToolCatalogItem);
  els.toolHerrInput.addEventListener("change", () => updateCatalogCustomInput(els.toolHerrInput, els.toolHerrNewInput));
  els.toolKitInput.addEventListener("change", () => updateCatalogCustomInput(els.toolKitInput, els.toolKitNewInput));
  els.addMachineBtn.addEventListener("click", addMachine);
  els.addCalendarBtn.addEventListener("click", addCalendarException);
  els.calendarConceptInput.addEventListener("change", () => updateCalendarForm(true));
  els.calendarStartDateInput.addEventListener("change", () => {
    els.calendarEndDateInput.min = els.calendarStartDateInput.value;
    if (!els.calendarEndDateField.hidden && (!els.calendarEndDateInput.value || els.calendarEndDateInput.value < els.calendarStartDateInput.value)) {
      els.calendarEndDateInput.value = els.calendarStartDateInput.value;
    }
  });
  els.addSubcontractBtn.addEventListener("click", addSubcontract);
  els.addOtTypeBtn.addEventListener("click", addOtType);
  els.articleConfigPartInput.addEventListener("change", updateArticleConfigForm);
  els.saveArticleConfigBtn.addEventListener("click", saveArticleConfiguration);
  els.inspectionRouteCatalogSearch.addEventListener("input", renderInspectionRouteCatalog);
  els.refreshInspectionRouteCatalogBtn.addEventListener("click", () => loadInspectionRouteCatalog(true));
  els.retryInspectionRouteCatalogBtn.addEventListener("click", () => loadInspectionRouteCatalog(true));
  els.lockAllBtn.addEventListener("click", () => toggleAllJobs(true));
  els.unlockAllBtn.addEventListener("click", () => toggleAllJobs(false));
  els.returnUnlockedToBacklogBtn.addEventListener("click", returnUnlockedJobsToBacklog);
  els.planningDialogClose.addEventListener("click", () => closePlanningDialog(null));
  els.planningDialogCancel.addEventListener("click", () => closePlanningDialog(null));
  els.planningDialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    closePlanningDialog(null);
  });
  els.planningDialogForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!els.planningDialogForm.reportValidity()) return;
    if (!confirmZeroManualPrice(els.planningDialogForm)) return;
    const values = Object.fromEntries(new FormData(els.planningDialogForm).entries());
    const submit = planningDialogSubmit;
    if (!submit) {
      closePlanningDialog(values);
      return;
    }
    els.planningDialogConfirm.disabled = true;
    els.planningDialogForm.setAttribute("aria-busy", "true");
    try {
      const result = await submit(values);
      if (result !== false && planningDialogSubmit === submit) closePlanningDialog(result);
    } catch (error) {
      if (planningDialogSubmit === submit) showToast(error.message || String(error), 9000);
    } finally {
      if (planningDialogSubmit === submit) {
        els.planningDialogConfirm.disabled = false;
        els.planningDialogForm.removeAttribute("aria-busy");
      }
    }
  });

  document.addEventListener("mousemove", (event) => updateQueueDrag(event.clientX, event.clientY));
  document.addEventListener("mouseup", () => finishQueueDrag(true));
  document.addEventListener("mousemove", (event) => updateBacklogDrag(event.clientX, event.clientY));
  document.addEventListener("mouseup", () => finishBacklogDrag(true));

  document.querySelectorAll(".tabs button").forEach((button) => {
    button.addEventListener("click", () => showTab(button.dataset.tab));
  });

  document.querySelectorAll(".nav-item").forEach((item) => {
    item.addEventListener("click", (event) => {
      event.preventDefault();
      const targetHash = item.getAttribute("href") || "#plan-semanal";
      if (window.location.hash === targetHash) applyInitialWorkspaceView({ scrollToTop: true });
      else window.location.hash = targetHash;
    });
  });
  window.addEventListener("hashchange", () => applyInitialWorkspaceView({ scrollToTop: true }));
}

function applyInitialWorkspaceView({ scrollToTop = false } = {}) {
  const hash = window.location.hash || "#plan-semanal";
  const items = [...document.querySelectorAll(".nav-item")];
  const item = items.find((candidate) => candidate.getAttribute("href") === hash) || items.find((candidate) => candidate.getAttribute("href") === "#plan-semanal");
  if (!item) return;
  showWorkspaceView(item.dataset.section, item.dataset.tab || "", { scrollToTop });
  // Forzar re-asignacion de dailyBreaks desde localStorage tras catalog-boot,
  // porque el timer de guardado del arranque ya se disparo con los valores default.
  // Al cancelar y reprogramar el guardado, los valores correctos se persistiran.
  setTimeout(function restaurarDailyBreaks() {
    var d = state.dailyBreaks;
    if (!d || !d.MEAL) {
      try {
        var raw = localStorage.getItem("pp_dailyBreaks");
        if (raw) {
          var parsed = JSON.parse(raw);
          if (parsed && typeof parsed === "object" && parsed.MEAL) {
            state.dailyBreaks = parsed;
            var tabla = document.getElementById("tableroSemanalTable");
            if (tabla && tabla.querySelector(".faltante-semanal-celda")) { }
          }
        }
      } catch (_) {}
    }
  }, 200);
}

function showWorkspaceView(section, tab = "", { scrollToTop = false } = {}) {
  const workspace = document.querySelector(".workspace");
  if (!workspace) return;
  const view = section === "hoja-inspeccion" ? "inspection" : (section === "cargas" ? "loads" : (section === "cuello-botella" ? "saturation" : (section === "reportes" ? "reports" : (section === "plan-semanal" ? "plan" : "config"))));
  workspace.dataset.view = view;
  workspace.dataset.section = section;
  document.querySelectorAll(".nav-item").forEach((item) => {
    const active = item.dataset.section === section;
    item.classList.toggle("active", active);
    if (active) item.setAttribute("aria-current", "page");
    else item.removeAttribute("aria-current");
  });
  if (els.workspaceTitle) els.workspaceTitle.textContent = WORKSPACE_TITLES[section] || "Planeacion de Produccion";
  if (tab) showTab(tab);
  if (view === "plan") {
    renderTop();
    renderPlanAlerts();
    renderDraftExecutiveSummary();
    renderGantt();
  }
  if (view === "loads") renderLoads();
  if (section === "maquina") renderMachineView();
  if (view === "saturation") renderSaturation();
  if (view === "reports") renderReports();
  if (section === "herramentales") {
    renderConfiguration();
    loadInspectionRouteCatalog();
    void cargarFaltanteSemanal(false);
  }
  if (scrollToTop) window.scrollTo({ top: 0, behavior: "auto" });
}

function loadState() {
  return deepClone(sampleState);
}

function normalizeState() {
  state.schemaVersion = APP_SCHEMA_VERSION;
  state.revision = Number(state.revision || 0);
  state.selectedDetailOt = String(state.selectedDetailOt || "").trim();
  state.ganttView = window.PlanningWorkflowCore.normalizeGanttView(state.ganttView);
  state.ganttDayWidth = nearestGanttDayWidth(state.ganttDayWidth);
  state.planStart = state.planStart || formatDate(weekStart(new Date()));
  state.horizonDays = Math.max(1, Math.min(45, Number(state.horizonDays || DEFAULT_HORIZON_DAYS)));
  state.loadWeekStart = normalizeWeekStartValue(state.loadWeekStart || state.planStart);
  if (!state.reportWeekStart) state.reportWeekStart = normalizeWeekStartValue(state.planStart);
  state.draftVersionId = String(state.draftVersionId || "");
  state.activePublishedVersionId = String(state.activePublishedVersionId || "");
  state.publishedVersions = Array.isArray(state.publishedVersions) ? state.publishedVersions : [];
  state.operationsSyncedAt = state.operationsSyncedAt && typeof state.operationsSyncedAt === "object"
    ? state.operationsSyncedAt
    : {};
  state.preparedPlanningByOt = state.preparedPlanningByOt && typeof state.preparedPlanningByOt === "object" ? state.preparedPlanningByOt : {};
  state.reportFilters = normalizeReportFilters(state.reportFilters, state.reportWeekStart);
  state.workSchedule = { ...deepClone(DEFAULT_WORK_SCHEDULE), ...(state.workSchedule || {}) };
  state.dailyBreaks = Object.keys(DEFAULT_DAILY_BREAKS).reduce((out, key) => {
    const source = state.dailyBreaks?.[key] || {};
    out[key] = {
      enabled: source.enabled === true,
      start: String(source.start || DEFAULT_DAILY_BREAKS[key].start),
      end: String(source.end || DEFAULT_DAILY_BREAKS[key].end),
    };
    return out;
  }, {});
  state.settings = {
    defaultSubcontractDays: 3,
    toolChangeCt: "122",
    toolChangeMinutes: 120,
    toolChangeOperator: "AJUSTADOR",
    weeklyReleaseTarget: DEFAULT_WEEKLY_RELEASE_TARGET,
    flowBalancedEnabled: true,
    flowWipTarget: 10,
    ...(state.settings && typeof state.settings === "object" ? state.settings : {}),
  };
  state.settings.weeklyReleaseTarget = Math.max(0, Number(state.settings.weeklyReleaseTarget) || DEFAULT_WEEKLY_RELEASE_TARGET);
  state.settings.flowBalancedEnabled = state.settings.flowBalancedEnabled !== false;
  const flowWipTarget = Number(state.settings.flowWipTarget);
  state.settings.flowWipTarget = Number.isFinite(flowWipTarget)
    ? Math.min(50, Math.max(1, Math.round(flowWipTarget)))
    : 10;
  state.customCapabilities = Array.isArray(state.customCapabilities) ? state.customCapabilities : [];
  const hadConfiguredCapabilities = Array.isArray(state.configuredCapabilities);
  state.configuredCapabilities = hadConfiguredCapabilities ? state.configuredCapabilities : [];
  state.operationCatalog = Array.isArray(state.operationCatalog) ? state.operationCatalog : [];
  state.operationCatalogWarning = String(state.operationCatalogWarning || "");
  state.hiddenCapabilities = Array.isArray(state.hiddenCapabilities) ? state.hiddenCapabilities : [];
  state.excludedCapabilities = normalizeCapabilityKeys(state.excludedCapabilities);
  state.matrixSearch = String(state.matrixSearch || "");
  state.operationRules = state.operationRules && typeof state.operationRules === "object" ? state.operationRules : {};
  state.machines = (Array.isArray(state.machines) ? state.machines : [])
    .map((machine) => {
      // `active` es la bandera EFECTIVA de "esta maquina se puede agendar": lo que diga
      // NetSuite (o la hoja) menos lo que la planificacion decidio apartar. Se calcula aqui
      // una sola vez para que los ~6 filtros `.filter(m => m.active !== false)` de la pagina
      // no tengan que conocer el detalle (RULE-SUP-017).
      const excluded = machine.excluded === true;
      return {
        id: String(machine.id || machine.machine || machine.maquina || "").trim().toUpperCase(),
        excluded: excluded,
        active: machine.active !== false && !excluded,
      };
    })
    .filter((machine) => machine.id);
  state.toolCatalog = (Array.isArray(state.toolCatalog) ? state.toolCatalog : []).map((item, index) => ({
    id: String(item.id || `tool-${index + 1}`),
    part: String(item.part || item.parte || "").trim(),
    herramental: cleanToolValue(item.herramental),
    kitHerramental: cleanToolValue(item.kitHerramental),
    toolSetupMinutes: Math.max(0, Number(item.toolSetupMinutes) || 0),
    kitSetupMinutes: Math.max(0, Number(item.kitSetupMinutes) || 0),
    active: item.active !== false,
  })).filter((item) => item.part && item.herramental);
  state.machineToolHistory = (Array.isArray(state.machineToolHistory) ? state.machineToolHistory : [])
    .map((item, index) => ({
      id: String(item.id || item.operationId || `tool-history-${index + 1}`),
      operationId: String(item.operationId || item.id || ""),
      snapshotId: String(item.snapshotId || ""),
      ot: String(item.ot || ""),
      machine: String(item.machine || item.maquina || "").trim().toUpperCase(),
      herramental: cleanToolValue(item.herramental),
      kitHerramental: cleanToolValue(item.kitHerramental || item.kit),
      endDate: normalizeOtDate(item.endDate || item.fechaFin),
      endTime: String(item.endTime || item.horaFin || "").trim(),
    }))
    .filter((item) => item.machine && item.herramental && item.endDate && item.endTime)
    .slice(-2000);
  state.workOrders = normalizeWorkOrders(state.workOrders);
  state.otConfigurations = state.otConfigurations && typeof state.otConfigurations === "object" ? state.otConfigurations : {};
  state.articleConfigurations = normalizeArticleConfigurations(state.articleConfigurations);
  migrateLegacyCommercialOtConfigurations();
  state.materials = normalizeMaterials(state.materials);
  state.calendarExceptions = (Array.isArray(state.calendarExceptions) ? state.calendarExceptions : []).map((item, index) => {
    const rawConcept = normalizeStatus(item.concept || item.concepto || item.resourceType || item.tipoRecurso || "GENERAL");
    const concept = ["GENERAL", "MAQUINA", "OPERADOR", "ASUETO", "VACACIONES"].includes(rawConcept) ? rawConcept : "GENERAL";
    const startDate = normalizeOtDate(item.startDate || item.fechaInicio || item.date || item.fecha);
    const endDate = normalizeOtDate(item.endDate || item.fechaFin || item.date || item.fecha || startDate);
    return {
      id: String(item.id || `cal-${index + 1}`),
      concept,
      machine: concept === "MAQUINA" ? String(item.machine || item.maquina || item.resource || item.recurso || "").trim().toUpperCase() : "",
      resource: concept === "OPERADOR" ? String(item.resource || item.recurso || item.machine || item.maquina || "").trim().toUpperCase() : "",
      startDate,
      endDate: endDate || startDate,
      start: String(item.start || item.horaInicio || "00:00"),
      end: String(item.end || item.horaFin || "24:00"),
      reason: String(item.reason || item.motivo || "").trim(),
      active: item.active !== false,
    };
  }).filter((item) => item.startDate && item.endDate);
  state.subcontracts = (Array.isArray(state.subcontracts) ? state.subcontracts : []).map((item, index) => ({
    id: String(item.id || `sub-${index + 1}`),
    part: String(item.part || item.parte || "*").trim().toUpperCase() || "*",
    name: String(item.name || item.tipo || "").trim().toUpperCase(),
    days: Math.max(1, Math.round(Number(item.days || item.dias) || 3)),
    active: item.active !== false,
  })).filter((item) => item.name);
  state.otTypes = (Array.isArray(state.otTypes) && state.otTypes.length ? state.otTypes : DEFAULT_OT_TYPES)
    .map((item, index) => ({
      id: String(item.id || `tipo-${index + 1}`),
      name: String(item.name || item.nombre || item.tipo || "").trim().toUpperCase(),
      active: item.active !== false,
    }))
    .filter((item) => item.name);
  state.operationPlanStatuses = normalizeOperationPlanStatuses(state.operationPlanStatuses);
  state.publishedPlanStatuses = normalizePublishedPlanStatuses(state.publishedPlanStatuses);
  draftViewStatusesCache = null;
  state.netSuiteChangeAlerts = normalizeNetSuiteChangeAlerts(state.netSuiteChangeAlerts);
  state.netSuiteSyncAlert = normalizeNetSuiteSyncAlert(state.netSuiteSyncAlert);
  state.capacityModes = state.capacityModes && typeof state.capacityModes === "object" ? state.capacityModes : {};
  state.matrix = state.matrix && typeof state.matrix === "object" ? state.matrix : {};
  state.operators = Array.isArray(state.operators) ? state.operators : [];
  state.operatorProfiles = state.operatorProfiles && typeof state.operatorProfiles === "object" ? state.operatorProfiles : {};
  state.operatorPerformance = normalizeOperatorPerformance(state.operatorPerformance, state.operators);
  state.cts = Array.isArray(state.cts) ? state.cts : [];
  ensureToolChangeCapability();
  state.operations = dedupeOperationsById((Array.isArray(state.operations) ? state.operations : []).map((op, index) => normalizeOperation(op, index)));
  invalidateCurrentPlanOperationsCache();
  if (window.PlanningWorkflowCore?.reconcileOperationPlanStatuses) {
    state.operationPlanStatuses = window.PlanningWorkflowCore.reconcileOperationPlanStatuses(state);
    draftViewStatusesCache = null;
  }
  // EL ESTADO DE COMPLETADO NO SE SOBRESCRIBE SI NO HAY FECHA EN EL MAPA.
  // Antes: op.planStatus = status?.status === "COMPLETADA_PLAN" ? "COMPLETADA_PLAN" : "PENDIENTE";
  // O sea que si la clave no estaba en el mapa, la operación volvía a PENDIENTE, sin importar
  // lo que tuviera. Y la clave es `OP|{ot}|{secuencia}|{ct}`, que depende de la secuencia y del
  // CT. Si el planeador regenera y cambia cualquiera de los dos, la clave cambia, el lookup
  // falla, y la operacion pierde su "completada". Medido el 2026-09-27 con las funciones reales:
  //   completada con secuencia 5 -> guardada en OP|3143|5|5459
  //   el planeador la pasa a secuencia 3 -> se busca en OP|3143|3|5459
  //   no está ahí -> PENDIENTE. La operacion sigue ahi, con sus datos, pero sin el completado.
  // El usuario lo reporto en produccion: completo operaciones, movio de backlog a plan, y los
  // completados desaparecieron.
  //
  // EL ARREGLO: si el mapa NO tiene estado para la clave actual, no toco el planStatus que la
  // operacion ya trae. Solo escribo cuando el mapa dice algo explicito. Asi:
  //   - mapa dice COMPLETADA_PLAN -> se escribe COMPLETADA_PLAN
  //   - mapa dice PENDIENTE -> se escribe PENDIENTE
  //   - mapa no tiene estado -> se conserva lo que la operacion trae (que puede ser
  //     COMPLETADA_PLAN si la clave cambio, que es exactamente el bug que estamos arreglando)
  //
  // Es seguro porque el planStatus de la operacion siempre esta sincronizado con el mapa: se
  // escriben juntos en writePlanStatusByOrigin (app.js:1886 y 8811). La unica forma de que
  // se desincronicen es el cambio de clave, que es este bug. Y cuando el mapa dice PENDIENTE
  // explicitamente, se sobrescribe a PENDIENTE, que es el caso de descompletar.
  // EL FALLBACK DE operationPlanStatusEntry, CABLEADO AL CAMINO QUE FALLABA.
  // Antes: draftViewStatuses()[operationCompletionKey(op)] — busqueda directa, sin fallback.
  // Si la clave cambiaba (secuencia o CT), el lookup fallaba y la operacion perdia su
  // "completada". Ahora se usa operationPlanStatusEntry, que tiene tres niveles:
  //   1. clave directa
  //   2. por operationId (el id de NetSuite, que no cambia)
  //   3. por ot+secuencia+ct (por contenido, si el id tampoco coincide)
  // Con eso se recuperan los completados aunque la clave haya cambiado.
  //
  // LA GUARDA DE REAPERTURA. Si la entrada tiene reopenedAt, la operacion fue reabierta y NO
  // debe marcarse como COMPLETADA_PLAN, aunque el estatus diga eso. Sin esta guarda, el
  // fallback por contenido podria recuperar un COMPLETADA_PLAN viejo y no respetar la reapertura.
  // Es un conflicto real: la hoja tiene entradas con FECHA_REAPERTURA (ej. OP|3385|1|5458).
  // EL FALLBACK DE operationPlanStatusEntry, CABLEADO AL CAMINO QUE FALLABA.
  // Antes: draftViewStatuses()[operationCompletionKey(op)] — busqueda directa, sin fallback.
  // Si la clave cambiaba (secuencia o CT), el lookup fallaba y la operacion perdia su
  // "completada". Ahora se usa operationPlanStatusEntry, que tiene tres niveles:
  //   1. clave directa
  //   2. por operationId (el id de NetSuite, que no cambia)
  //   3. por ot+secuencia+ct (por contenido, si el id tampoco coincide)
  // Con eso se recuperan los completados aunque la clave haya cambiado.
  //
  // LA GUARDA DE REAPERTURA. Si la entrada tiene reopenedAt, la operacion fue reabierta y NO
  // debe marcarse como COMPLETADA_PLAN, aunque el estatus diga eso. Sin esta guarda, el
  // fallback por contenido podria recuperar un COMPLETADA_PLAN viejo y no respetar la reapertura.
  // Es un conflicto real: la hoja tiene entradas con FECHA_REAPERTURA (ej. OP|3385|1|5458).
  for (const op of state.operations) {
    const status = window.PlanningWorkflowCore?.operationPlanStatusEntry?.(state, op, draftViewStatuses());
    if (status?.status === "COMPLETADA_PLAN" && !status.reopenedAt) op.planStatus = "COMPLETADA_PLAN";
    else if (status?.status === "PENDIENTE") op.planStatus = "PENDIENTE";
    // Si no hay estado, no se toca. El planStatus que la operacion trae se conserva.
  }
  applyWorkOrderDueDates();
  const operationCapabilities = state.operations
    .filter((op) => op.tipoInsercion !== "CAMBIO_HERRAMENTAL")
    .map(capabilityFromOperation);
  const catalogByKey = new Map();
  for (const item of state.operationCatalog) {
    const ct = String(item.ct || "").trim();
    const label = String(item.label || item.operation || "").trim();
    const key = String(item.key || capabilityKey(ct, label)).trim();
    if (key && ct && label) catalogByKey.set(key, { key, ct, label, source: item.source || "NETSUITE", active: item.active !== false });
  }
  for (const capability of operationCapabilities) {
    if (!catalogByKey.has(capability.key)) catalogByKey.set(capability.key, { ...capability, source: "NETSUITE", active: true });
  }
  state.operationCatalog = [...catalogByKey.values()]
    .sort((a, b) => a.ct.localeCompare(b.ct, "es", { numeric: true }) || a.label.localeCompare(b.label, "es"));
  normalizeOtResourceAssignments();
  state.configuredCapabilities = uniq((hadConfiguredCapabilities
    ? state.configuredCapabilities
    : [...operationCapabilities.map((capability) => capability.key), TOOL_CHANGE_CAPABILITY.key])
    .map(String)
    .filter(Boolean));
  const operationOts = state.operations.filter((op) => op.tipoInsercion !== "CAMBIO_HERRAMENTAL").map((op) => op.ot);
  const workOrderOts = state.workOrders.map((workOrder) => workOrder.ot);
  const jobOts = uniq([...operationOts, ...workOrderOts].filter(Boolean));
  const visibleOts = new Set(jobOts.filter((ot) => !isClosedJobStatus(jobStatusParaTarjeta(ot))));
  const movableOts = new Set(jobOts.filter((ot) => isMovablePlanningStatus(jobStatusParaTarjeta(ot))));
  // Una OT que esta POR CONFIRMAR no vino en el ultimo payload pero tampoco hay evidencia de
  // que este cerrada (RULE-OT-049). Antes se caia de la cola aqui, en cada normalize, porque
  // visibleOts se armaba solo con operaciones y workOrders: si su ficha faltaba, la OT
  // desaparecia. Ahora una OT por confirmar no se poda por falta de datos; solo se poda si su
  // estatus dice cerrada, que es lo unico que sí es evidencia.
  const porConfirmar = new Set(Object.keys(state.unconfirmedWorkOrders || {}).map(materialOtKey).filter(Boolean));
  // RULE-OT-058 / MEDIDO 2026-12-08 (usuario, OT 3583): LA COLA LEIDA TAMBIEN ES PRUEBA.
  //
  // Una OT que esta en `selected_ots` la puso alguien: la base no se escribe sola. Pero si su ficha
  // no vino en esta lectura (`soloWorkOrdersAbiertas` deja fuera las cerradas y una OT abierta
  // puede faltar del espejo, RULE-SUP-053) y tampoco trae operaciones, `visibleOts` no la tiene y
  // esta poda la sacaba de `state.selectedOts` en CADA carga. El guardado siguiente comparaba esa
  // lista corta contra `__colaLeidaEnSupabase`, que si la trae, y se frenaba para siempre: recargar
  // volvia a podarla y el aviso volvia a salir, sin que la persona pudiera retirarla porque no
  // habia tarjeta que tocar. Medido con la OT 3583 el 2026-12-08: 0 filas en `work_orders` y 0 en
  // `operations`, 1 fila en `selected_ots` (posicion 120 de 131) y `selected_ots` escrita por
  // ultima vez el 2026-12-08T20:56Z.
  //
  // Tratarla como "por confirmar" es la misma semantica de RULE-OT-049: la ausencia de datos no es
  // evidencia de cierre ni de retiro. Los tombstones de ESTA pagina mandan (un retiro manual la
  // saca), y una ficha cerrada o un cierre confirmado la sacan como siempre.
  const colaLeidaKeys = new Set((Array.isArray(state.__colaLeidaEnSupabase) ? state.__colaLeidaEnSupabase : [])
    .map(materialOtKey).filter(Boolean));
  const retiradasAqui = new Set((state._locallyRemovedDraftOts || []).map(materialOtKey).filter(Boolean));
  const sigueViva = (ot) => {
    const clave = materialOtKey(ot);
    if (visibleOts.has(ot) && movableOts.has(ot)) return true;
    if (porConfirmar.has(clave)) return !isClosedJobStatus(jobStatusParaTarjeta(ot));
    if (colaLeidaKeys.has(clave) && !retiradasAqui.has(clave) && !isConfirmedClosedWorkOrder(ot)) return true;
    return false;
  };
  const configuredSelectedOts = Array.isArray(state.selectedOts)
    ? state.selectedOts.filter((ot) => (visibleOts.has(ot) && movableOts.has(ot))
      || (!visibleOts.has(ot) && sigueViva(ot)))
    : [];
  state.selectedOts = uniq(configuredSelectedOts);
  if (state.lastSchedule && typeof state.lastSchedule === "object") {
    const scheduledOts = Array.isArray(state.lastSchedule.scheduledOts) ? state.lastSchedule.scheduledOts : [];
    state.lastSchedule = {
      ...state.lastSchedule,
      scheduledOts: uniq(scheduledOts).filter((ot) => visibleOts.has(ot)),
    };
  }
  const derivedLockedOts = uniq(currentPlanOperations().filter((op) => op.locked === true).map((op) => op.ot));
  const configuredLockedOts = Array.isArray(state.lockedOts) && state.lockedOts.length ? state.lockedOts : derivedLockedOts;
  state.lockedOts = uniq(configuredLockedOts)
    .filter((ot) => state.selectedOts.includes(ot));
  const selectedOperationOt = state.operations.find((op) => op.id === state.selectedOperationId)?.ot;
  if (selectedOperationOt && !visibleOts.has(selectedOperationOt)) {
    state.selectedOperationId = state.operations.find((op) => state.selectedOts.includes(op.ot) || visibleOts.has(op.ot))?.id || "";
  }
  const activeSelectedOperationOt = state.operations.find((op) => op.id === state.selectedOperationId)?.ot;
  state.expandedOts = Array.isArray(state.expandedOts)
    ? state.expandedOts.filter((ot) => jobOts.includes(ot))
    : (activeSelectedOperationOt ? [activeSelectedOperationOt] : []);
  state.expandedCts = Array.isArray(state.expandedCts) ? state.expandedCts : [];
  for (const op of state.operations) op.locked = state.lockedOts.includes(op.ot);
  let movablePriority = 1;
  // RULE-ORD-001: El orden visible de la cola define la prioridad 1..N para TODAS las OTs,
  // incluidas las programadas. Antes se saltaban las programadas (isProgrammedJobStatus) para
  // alinear con applyQueuePriorities, pero eso dejaba su prioridad vieja (p. ej. 1 de un plan
  // anterior) y buildJobs (planner-core.js) ordenaba los jobs por esa prioridad vieja, haciendo
  // que una OT al final de la cola con prioridad residual 1 se programara antes que una al inicio
  // con prioridad 2. Ahora se asigna prioridad fresca a TODAS las OTs segun su posicion en la
  // cola. applyQueuePriorities (linea 4931) se actualiza igual.
  state.selectedOts.forEach((ot) => {
    state.operations.filter((op) => op.ot === ot).forEach((op) => { op.prioridad = movablePriority; });
    movablePriority += 1;
  });
  state.operators = uniq(state.operators)
    .filter(isLoadBearingOperator);
  state.operatorProfiles = normalizeOperatorProfiles(state.operatorProfiles, state.operators);
  const toolChangeResource = state.operators.find((operator) => normalizeStatus(operator) === normalizeStatus(state.settings.toolChangeOperator));
  if (toolChangeResource) state.operatorProfiles[toolChangeResource].category = "FUERA_DE_PLAN";
  state.cts = uniq([...state.cts, ...state.operations.map((op) => op.ct).filter(Boolean)]);
  for (const ct of state.cts) {
    if (!state.matrix[ct]) state.matrix[ct] = [];
    if (!CAPACITY_MODES.includes(state.capacityModes[ct])) state.capacityModes[ct] = "FINITA";
  }
  for (const capability of getCapabilityRows()) {
    const existingRule = state.operationRules[capability.key] || state.operationRules[capability.ct] || {};
    state.operationRules[capability.key] = {
      ...existingRule,
      efficiency: Math.max(1, Math.min(100, Number(existingRule.efficiency ?? existingRule.eficiencia) || 100)),
      requiresTool: isBendingCapability(capability),
      requiresKit: isBendingCapability(capability),
    };
    if (!CAPACITY_MODES.includes(state.capacityModes[capability.key]) && !CAPACITY_MODES.includes(state.capacityModes[capability.ct])) {
      state.capacityModes[capability.key] = "FINITA";
    }
  }
  invalidateGanttCache();
}

function ensureToolChangeCapability() {
  const hidden = new Set(state.hiddenCapabilities || []);
  const key = TOOL_CHANGE_CAPABILITY.key;
  const legacyCt = String(state.settings?.toolChangeCt || "122").trim();
  const legacyOperators = Array.isArray(state.matrix?.[legacyCt]) ? state.matrix[legacyCt] : [];

  if (!state.customCapabilities.some((capability) => capability.key === key)) {
    state.customCapabilities.push({ ...TOOL_CHANGE_CAPABILITY });
  }
  if (!state.cts.includes(TOOL_CHANGE_CAPABILITY.ct)) state.cts.push(TOOL_CHANGE_CAPABILITY.ct);
  if (hidden.has(key)) return;
  if (!state.configuredCapabilities.includes(key)) state.configuredCapabilities.push(key);
  if (!Array.isArray(state.matrix[key])) state.matrix[key] = uniq(legacyOperators);
  if (!CAPACITY_MODES.includes(state.capacityModes[key])) state.capacityModes[key] = "FINITA";
}

function dedupeOperationsById(operations) {
  const byId = new Map();
  for (const op of operations || []) {
    const id = String(op.id || "");
    if (!id) continue;
    const existing = byId.get(id);
    if (!existing) { byId.set(id, op); continue; }
    const score = (candidate) => {
      let s = 0;
      if (String(candidate.estatus || "").toUpperCase() === "PLAN") s += 2;
      if (candidate.fechaInicio && candidate.horaInicio) s += 1;
      if (candidate.herramental) s += 1;
      if (candidate.maquina) s += 1;
      return s;
    };
    if (score(op) > score(existing)) byId.set(id, op);
  }
  return (operations || []).filter((op) => {
    const id = String(op.id || "");
    return !id || byId.get(id) === op;
  });
}

function normalizeOperation(op, index) {
  const next = { ...op };
  next.log = compactOperationLog(next.log);
  next.id = next.id || `op-${Date.now()}-${index}`;
  next.num = Number(next.num || index + 1);
  next.ot = String(next.ot || "").trim() || `OT-${index + 1}`;
  next.prioridad = normalizePriority(next.prioridad);
  next.secuencia = Number(next.secuencia || 1);
  next.ct = String(next.ct || "").trim() || "SIN_CT";
  next.operador = String(next.operador || "").trim() || "SIN_OPERADOR";
  next.maquina = String(next.maquina || "").trim();
  next.herramental = cleanToolValue(next.herramental);
  next.additionalHerramentales = additionalToolListValue(next.additionalHerramentales || next.herramentalesExtra);
  next.kitHerramental = cleanToolValue(next.kitHerramental);
  const toolFields = normalizeToolFields(next.maquina, next.herramental, next.kitHerramental);
  next.maquina = toolFields.maquina;
  next.herramental = toolFields.herramental;
  next.kitHerramental = toolFields.kitHerramental;
  next.tipoInsercion = String(next.tipoInsercion || "OPERACION").trim().toUpperCase();
  if (!isBendingAppOperation(next) && next.tipoInsercion !== "CAMBIO_HERRAMENTAL") {
    next.maquina = "";
    next.additionalHerramentales = [];
  }
  if (isBendingAppOperation(next) && normalizeStatus(next.maquina) === "SIN_MAQUINA") next.maquina = "";
  if (String(next.ct) === "5459" && next.maquina === "1") next.maquina = "";
  next.estatus = String(next.estatus || "PLAN").trim();
  next.locked = next.locked === true || String(next.locked || "").trim().toUpperCase() === "TRUE";
  next.tiempoCiclo = Number(next.tiempoCiclo ?? next.cycleTime ?? 0);
  next.tiempoSetup = Number(next.tiempoSetup ?? next.setupTime ?? 0);
  next.tiempoProd = Number(next.tiempoProd ?? next.productionTime ?? 0);
  next.subcontractType = String(next.subcontractType || "").trim().toUpperCase();
  next.subcontractDays = Number(next.subcontractDays || 0);
  if (isSubcontractAppOperation(next)) {
    next.operador = "SUBCONTRATO";
    next.maquina = "";
  }
  next.toolChangeFromHerramental = cleanToolValue(next.toolChangeFromHerramental);
  next.toolChangeFromKit = cleanToolValue(next.toolChangeFromKit);
  next.toolChangeToHerramental = cleanToolValue(next.toolChangeToHerramental);
  next.toolChangeToKit = cleanToolValue(next.toolChangeToKit);
  next.comentario = String(next.comentario || next.comment || "").trim();
  next.kitPending = next.kitPending === true || String(next.kitPending || "").trim().toUpperCase() === "TRUE";
  next.autoFrozen = next.autoFrozen === true || String(next.autoFrozen || "").trim().toUpperCase() === "TRUE";
  next.planStatus = normalizeStatus(next.planStatus) === "COMPLETADA_PLAN" ? "COMPLETADA_PLAN" : "PENDIENTE";
  next.needsReschedule = next.needsReschedule === true || String(next.needsReschedule || "").trim().toUpperCase() === "TRUE";
  if ((!next.fechaInicio || !next.horaInicio) && !next.needsReschedule) {
    const base = addMinutes(weekStart(new Date()), index * 180 + 7 * 60);
    setOperationStart(next, base);
  }
  if ((!next.fechaFin || !next.horaFin) && !next.needsReschedule) {
    const start = opStart(next) || new Date();
    setOperationEnd(next, addMinutes(start, operationDuration(next)));
  }
  return next;
}

function normalizeMaterials(materials) {
  const seen = new Set();
  return (Array.isArray(materials) ? materials : []).map((item, index) => {
    const ot = String(materialValue(item, ["ot", "woFolio", "WO Folio", "Orden de trabajo", "OT"]) || "").trim();
    const workOrderId = String(materialValue(item, ["workOrderId", "woInternalId", "WO Internal ID"]) || "").trim();
    const componentId = String(materialValue(item, ["componentId", "Componente ID"]) || "").trim();
    const component = String(materialValue(item, ["component", "Componente"]) || componentId).trim();
    return {
      id: String(item.id || `mat-${workOrderId || ot}-${componentId || component || index + 1}`).trim(),
      ot,
      workOrderId,
      assembly: String(materialValue(item, ["assembly", "Ensamble"]) || "").trim(),
      componentId,
      component,
      description: String(materialValue(item, ["description", "Descripcion", "Descripción"]) || "").trim(),
      unit: String(materialValue(item, ["unit", "Unidad"]) || "").trim(),
      required: Number(materialValue(item, ["required", "Requerido"]) || 0),
      issued: Number(materialValue(item, ["issued", "Emitido"]) || 0),
      pending: Number(materialValue(item, ["pending", "Pendiente"]) || 0),
      // MEDIDO 2026-10-04: `lineId` viaja porque esta funcion RECONSTRUYE el material con
      // una lista fija de campos, y `filasMaterials` (supabase-writer.js) lo necesita para
      // escribir `line_id` con el id de renglon de NetSuite en vez de con el UUID de la fila.
      // Sin el, cada guardado inseria una copia del material y la hoja de inspeccion
      // acababa con cada MP dos veces. No se deduce nada de `id`: son claves distintas y
      // solo `line_id` es la natural.
      lineId: String(materialValue(item, ["lineId", "line_id", "LINE_ID"]) || "").trim(),
    };
  }).filter((item) => {
    if (!item.ot || !item.component) return false;
    const key = `${materialOtKey(item.ot)}|${item.componentId || item.component}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function normalizeWorkOrders(workOrders) {
  const seen = new Set();
  return (Array.isArray(workOrders) ? workOrders : []).map((item, index) => ({
    id: String(item.id || `wo-${item.workOrderId || item.ot || index + 1}`).trim(),
    workOrderId: String(item.workOrderId || item.woInternalId || "").trim(),
    ot: String(item.ot || item.woFolio || "").trim(),
    item: String(item.item || item.article || item.parte || "").trim(),
    description: String(item.description || item.descripcion || "").trim(),
    photoUrl: safePhotoUrl(item.photoUrl || item.imageUrl || item.fotoUrl),
    startDate: normalizeOtDate(item.startDate || item.fechaInicio),
    endDate: normalizeOtDate(item.endDate || item.fechaFin),
    dueDate: normalizeOtDate(item.dueDate || item.fechaVencimiento),
    dueDateOverride: normalizeOtDate(item.dueDateOverride || item.fechaEntregaAjustada),
    quantity: Number(item.quantity || item.cantidad || 0),
    builtQuantity: Math.max(0, Number(item.builtQuantity ?? item.quantityBuilt ?? item.cantidadEnsamblada ?? 0)),
    pendingQuantity: Math.max(0, Number(item.pendingQuantity ?? item.cantidadPendiente ?? Math.max(0, Number(item.quantity || item.cantidad || 0) - Number(item.builtQuantity ?? item.quantityBuilt ?? item.cantidadEnsamblada ?? 0)))),
    averageSalePrice: Math.max(0, Number(item.averageSalePrice ?? item.precioPromedioVenta ?? 0)),
    averageSalePriceFrom: normalizeOtDate(item.averageSalePriceFrom || item.precioDesde),
    averageSalePriceTo: normalizeOtDate(item.averageSalePriceTo || item.precioHasta),
    lastSalePrice: Math.max(0, Number(item.lastSalePrice ?? item.precioUltimaVenta ?? 0)),
    status: String(item.status || item.estatus || "").trim(),
    customer: String(item.customer || item.cliente || "").trim(),
  })).filter((item) => {
    const key = materialOtKey(item.ot);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function normalizeOperationPlanStatuses(source) {
  const rows = Array.isArray(source) ? source : Object.values(source && typeof source === "object" ? source : {});
  return rows.reduce((out, item) => {
    const key = String(item?.key || item?.completionKey || "").trim();
    if (!key) return out;
    out[key] = {
      ...item,
      key,
      type: normalizeStatus(item.type || item.tipo) === "TOOL_CHANGE" ? "TOOL_CHANGE" : "OPERATION",
      status: normalizeStatus(item.status || item.planStatus) === "COMPLETADA_PLAN" ? "COMPLETADA_PLAN" : "PENDIENTE",
      ot: String(item.ot || "").trim(),
      sequence: Number(item.sequence ?? item.secuencia ?? 0),
      ct: String(item.ct || "").trim(),
      operationId: String(item.operationId || item.idOperacion || "").trim(),
      completedAt: String(item.completedAt || item.fechaCompletado || "").trim(),
    };
    return out;
  }, {});
}

function normalizePublishedPlanStatuses(source) {
  if (!source || typeof source !== "object" || Array.isArray(source)) return {};
  return Object.keys(source).reduce((out, origin) => {
    const originKey = String(origin || "").trim();
    if (!originKey || originKey === "draft") return out;
    out[originKey] = normalizeOperationPlanStatuses(source[originKey]);
    return out;
  }, {});
}

function normalizeNetSuiteChangeAlerts(source) {
  return (Array.isArray(source) ? source : []).map((item, index) => {
    const ot = String(item?.ot || "").trim();
    return {
      id: String(item?.id || `netsuite-change-${ot || index + 1}`),
      ot,
      type: normalizeStatus(item?.type || item?.tipo || "CAMBIO_NETSUITE") || "CAMBIO_NETSUITE",
      severity: normalizeStatus(item?.severity || item?.severidad || "MEDIA") || "MEDIA",
      summary: String(item?.summary || item?.resumen || "OT modificada en NetSuite").trim(),
      changes: item?.changes && typeof item.changes === "object" ? item.changes : {},
      impact: item?.impact && typeof item.impact === "object" ? item.impact : {},
      detectedAt: String(item?.detectedAt || item?.fechaDeteccion || "").trim(),
    };
  }).filter((item) => item.ot);
}

function netSuiteNumberOrZero(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : 0;
}

function netSuiteOperationSignature(op) {
  return [
    Number(op?.secuencia ?? op?.sec ?? op?.sequence ?? 0),
    normalizeStatus(op?.ct),
    normalizeStatus(op?.descripcion || op?.operation || op?.operacion || op?.tipoInsercion),
  ].join("|");
}

function netSuiteOperationTimeSignature(op) {
  return [
    netSuiteNumberOrZero(op?.tiempoCiclo ?? op?.cycleTime),
    netSuiteNumberOrZero(op?.tiempoSetup ?? op?.setupTime),
    netSuiteNumberOrZero(op?.tiempoProd ?? op?.productionTime),
  ].join("|");
}

function netSuiteIsProductionOperation(op) {
  return normalizeStatus(op?.tipoInsercion) !== "CAMBIO_HERRAMENTAL";
}

function netSuiteGroupOperationsByOt(operations = []) {
  return operations.filter(netSuiteIsProductionOperation).reduce((groups, op) => {
    const key = materialOtKey(op.ot);
    if (!key) return groups;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(op);
    return groups;
  }, new Map());
}

function netSuiteCompletedOtsFromState(source = {}) {
  return new Set(Object.values(source.operationPlanStatuses || {})
    .filter((item) => normalizeStatus(item?.status || item?.planStatus) === "COMPLETADA_PLAN")
    .map((item) => materialOtKey(item.ot))
    .filter(Boolean));
}

function netSuiteTrackedOtsFromState(source = {}) {
  return new Set([
    ...(source.selectedOts || []),
    ...(source.lockedOts || []),
    ...netSuiteCompletedOtsFromState(source),
  ].map(materialOtKey).filter(Boolean));
}

function netSuiteWorkOrderQuantity(source, ot, operations) {
  const workOrder = (source.workOrders || []).find((item) => materialOtKey(item.ot) === ot);
  const candidates = [
    workOrder?.pendingQuantity,
    workOrder?.cantidadPendiente,
    workOrder?.quantity,
    workOrder?.cantidad,
    operations.find((op) => netSuiteNumberOrZero(op?.cantPendiente) > 0)?.cantPendiente,
    operations.find((op) => netSuiteNumberOrZero(op?.cantTotal) > 0)?.cantTotal,
  ];
  const value = candidates.find((item) => Number.isFinite(Number(item)) && Number(item) >= 0);
  return value == null ? null : Number(value);
}

function netSuiteOperationSummary(op) {
  return {
    signature: netSuiteOperationSignature(op),
    sequence: Number(op?.secuencia ?? op?.sec ?? op?.sequence ?? 0),
    ct: String(op?.ct || "").trim(),
    description: String(op?.descripcion || op?.operation || op?.operacion || "").trim(),
    time: {
      cycle: netSuiteNumberOrZero(op?.tiempoCiclo ?? op?.cycleTime),
      setup: netSuiteNumberOrZero(op?.tiempoSetup ?? op?.setupTime),
      production: netSuiteNumberOrZero(op?.tiempoProd ?? op?.productionTime),
    },
  };
}

function netSuiteCompareOperations(previousOps, currentOps) {
  const previousBySignature = new Map(previousOps.map((op) => [netSuiteOperationSignature(op), op]));
  const currentBySignature = new Map(currentOps.map((op) => [netSuiteOperationSignature(op), op]));
  const added = [];
  const removed = [];
  const timeChanged = [];
  for (const [signature, op] of currentBySignature) {
    if (!previousBySignature.has(signature)) added.push(netSuiteOperationSummary(op));
  }
  for (const [signature, op] of previousBySignature) {
    if (!currentBySignature.has(signature)) removed.push(netSuiteOperationSummary(op));
  }
  for (const [signature, previous] of previousBySignature) {
    const current = currentBySignature.get(signature);
    if (current && netSuiteOperationTimeSignature(previous) !== netSuiteOperationTimeSignature(current)) {
      timeChanged.push({
        signature,
        previous: netSuiteOperationSummary(previous).time,
        current: netSuiteOperationSummary(current).time,
      });
    }
  }
  return { added, removed, timeChanged };
}

function netSuiteOperationChangesEmpty(changes) {
  return !changes.added.length && !changes.removed.length && !changes.timeChanged.length;
}

function detectNetSuiteOtChanges(previousState = {}, incomingState = {}, options = {}) {
  const tracked = netSuiteTrackedOtsFromState(previousState);
  const previousByOt = netSuiteGroupOperationsByOt(previousState.operations || []);
  const incomingByOt = netSuiteGroupOperationsByOt(incomingState.operations || []);
  const completed = netSuiteCompletedOtsFromState(previousState);
  const alerts = [];
  const ots = new Set([...previousByOt.keys(), ...incomingByOt.keys()]);

  for (const ot of [...ots].sort((a, b) => a.localeCompare(b, "es", { numeric: true }))) {
    if (!tracked.has(ot)) continue;
    const previousOps = previousByOt.get(ot) || [];
    const currentOps = incomingByOt.get(ot) || [];
    const quantityPrevious = netSuiteWorkOrderQuantity(previousState, ot, previousOps);
    const quantityCurrent = netSuiteWorkOrderQuantity(incomingState, ot, currentOps);
    const operations = netSuiteCompareOperations(previousOps, currentOps);
    const changes = {};
    if (quantityPrevious != null && quantityCurrent != null && quantityPrevious !== quantityCurrent) {
      changes.quantity = { previous: quantityPrevious, current: quantityCurrent };
    }
    if (!netSuiteOperationChangesEmpty(operations)) changes.operations = operations;
    if (!Object.keys(changes).length) continue;

    const hasOperations = Boolean(changes.operations);
    alerts.push({
      id: `netsuite-change-${ot}`,
      ot,
      type: hasOperations ? "OPERACIONES_CAMBIADAS" : "CANTIDAD_CAMBIADA",
      severity: completed.has(ot) || hasOperations ? "ALTA" : "MEDIA",
      summary: hasOperations
        ? `OT ${ot}: NetSuite cambio operaciones o tiempos`
        : `OT ${ot}: NetSuite cambio cantidad de ${changes.quantity.previous} a ${changes.quantity.current}`,
      changes,
      impact: {
        selected: (previousState.selectedOts || []).map(materialOtKey).includes(ot),
        locked: (previousState.lockedOts || []).map(materialOtKey).includes(ot),
        completed: completed.has(ot),
      },
      detectedAt: options.detectedAt || new Date().toISOString(),
    });
  }

  return alerts;
}

function operationCompletionKey(op) {
  if (window.PlannerCore?.operationCompletionKey) return window.PlannerCore.operationCompletionKey(op);
  if (op?.completionKey) return String(op.completionKey);
  if (normalizeStatus(op?.tipoInsercion) === "CAMBIO_HERRAMENTAL") {
    return `TOOL_CHANGE|${normalizeStatus(op?.id || `${op?.ot}-${op?.secuencia}`)}|${normalizeStatus(op?.maquina)}|${normalizeStatus(op?.herramental)}|${normalizeStatus(op?.kitHerramental)}`;
  }
  return `OP|${normalizeStatus(op?.ot)}|${Number(op?.secuencia || 0)}|${normalizeStatus(op?.ct || "SIN_CT")}`;
}

let draftViewStatusesCache = null;

function invalidateDraftViewStatuses() {
  draftViewStatusesCache = null;
}

function latestPublishedOriginId() {
  return activePublishedSnapshotId();
}

function statusesForPlanOrigin(origin) {
  if (!origin || origin === "draft") return state.operationPlanStatuses || {};
  return state.publishedPlanStatuses?.[origin] || {};
}

function draftViewStatuses() {
  if (draftViewStatusesCache) return draftViewStatusesCache;
  const latest = latestPublishedOriginId();
  const folded = latest ? { ...(state.publishedPlanStatuses?.[latest] || {}) } : {};
  Object.assign(folded, state.operationPlanStatuses || {});
  draftViewStatusesCache = folded;
  return folded;
}

function planStatusOriginForSource() {
  const snapshotId = reportSnapshot?.snapshotId || "draft";
  return snapshotId === "draft" ? "draft" : String(snapshotId).trim();
}

function activePlanReportStatuses() {
  if (planStatusOriginForSource() === "draft") return draftViewStatuses();
  return statusesForPlanOrigin(planStatusOriginForSource());
}

function shouldMutateDraftFromSource() {
  const origin = planStatusOriginForSource();
  return origin === "draft" || origin === latestPublishedOriginId();
}

const pendingPlanStatusSaveKeys = new Set();

function writePlanStatusByOrigin(key, status) {
  const origin = planStatusOriginForSource();
  const row = { ...(status || {}), key, origin };
  pendingPlanStatusSaveKeys.add(origin + "\u0000" + key);
  if (origin === "draft") {
    if (!state.operationPlanStatuses) state.operationPlanStatuses = {};
    state.operationPlanStatuses[key] = row;
    invalidateDraftViewStatuses();
    return row;
  }
  if (!state.publishedPlanStatuses) state.publishedPlanStatuses = {};
  if (!state.publishedPlanStatuses[origin]) state.publishedPlanStatuses[origin] = {};
  state.publishedPlanStatuses[origin][key] = row;
  if (origin === latestPublishedOriginId()) {
    if (!state.operationPlanStatuses) state.operationPlanStatuses = {};
    state.operationPlanStatuses[key] = { ...row, origin: "draft" };
    pendingPlanStatusSaveKeys.add("draft\u0000" + key);
    invalidateDraftViewStatuses();
  }
  return row;
}

function clearPendingPlanStatusSaveKeys(key) {
  for (const entry of [...pendingPlanStatusSaveKeys]) {
    if (entry.slice(entry.indexOf("\u0000") + 1) === String(key || "")) pendingPlanStatusSaveKeys.delete(entry);
  }
}

function mergeImportedPlanStatuses(local, remote) {
  const result = { ...(remote || {}) };
  if (!local || !pendingPlanStatusSaveKeys.size) return result;
  for (const entry of pendingPlanStatusSaveKeys) {
    const sep = entry.indexOf("\u0000");
    if (sep < 0 || entry.slice(0, sep) !== "draft") continue;
    const key = entry.slice(sep + 1);
    const localRow = local[key];
    if (localRow && !result[key]) result[key] = localRow;
  }
  return result;
}

function mergeImportedPublishedPlanStatuses(local, remote) {
  const result = {};
  Object.keys(remote || {}).forEach((origin) => { result[origin] = { ...(remote[origin] || {}) }; });
  if (!local || !pendingPlanStatusSaveKeys.size) return result;
  for (const entry of pendingPlanStatusSaveKeys) {
    const sep = entry.indexOf("\u0000");
    if (sep < 0) continue;
    const origin = entry.slice(0, sep);
    if (origin === "draft") continue;
    const key = entry.slice(sep + 1);
    const localRow = local[origin] && local[origin][key];
    if (localRow && !(result[origin] && result[origin][key])) {
      if (!result[origin]) result[origin] = {};
      result[origin][key] = localRow;
    }
  }
  return result;
}

function deletePlanStatusByOrigin(key) {
  const origin = planStatusOriginForSource();
  if (origin === "draft") {
    if (state.operationPlanStatuses) delete state.operationPlanStatuses[key];
    invalidateDraftViewStatuses();
    return;
  }
  if (state.publishedPlanStatuses?.[origin]) delete state.publishedPlanStatuses[origin][key];
  if (origin === latestPublishedOriginId()) {
    if (state.operationPlanStatuses) delete state.operationPlanStatuses[key];
    invalidateDraftViewStatuses();
  }
}

function rollbackPlanStatusByOrigin(key, previousStatus) {
  const origin = planStatusOriginForSource();
  if (!previousStatus) {
    deletePlanStatusByOrigin(key);
    return;
  }
  if (origin === "draft") {
    const belongsToDraft = !previousStatus.origin || previousStatus.origin === "draft";
    if (belongsToDraft) writePlanStatusByOrigin(key, { ...previousStatus, origin: "draft" });
    else deletePlanStatusByOrigin(key);
    return;
  }
  if (origin === latestPublishedOriginId()) {
    writePlanStatusByOrigin(key, previousStatus);
    if (state.operationPlanStatuses) {
      state.operationPlanStatuses[key] = { ...previousStatus, origin: "draft" };
    }
    invalidateDraftViewStatuses();
    return;
  }
  writePlanStatusByOrigin(key, previousStatus);
}

function isPlanCompletedOperation(op, statusesOverride) {
  if (!op) return false;
  const stored = (statusesOverride || draftViewStatuses())[operationCompletionKey(op)];
  if (stored?.status) return stored.status === "COMPLETADA_PLAN";
  if (normalizeStatus(op.planStatus) === "COMPLETADA_PLAN") return true;
  // CASCADA (decision del usuario 2026-11-10): si la siguiente operacion de produccion tiene un
  // CAMBIO_HERRAMENTAL completado, esta operacion se considera completada aunque no tenga su
  // propio registro en operation_plan_statuses. No aplica a los propios cambios de herramental.
  if (isToolChangeReportOperation(op)) return false;
  return precededByCompletedToolChange(op, statusesOverride);
}

function precededByCompletedToolChange(op, statusesOverride) {
  const next = nextProductionOperation(op?.ot || "", op?.secuencia || 0);
  if (!next || !next.id) return false;
  const statuses = statusesOverride || draftViewStatuses();
  const needle = `TOOL_CHANGE|${normalizeStatus(String(next.id).trim())}`;
  for (const rawKey of Object.keys(statuses)) {
    if (rawKey.startsWith(needle) && statuses[rawKey]?.status === "COMPLETADA_PLAN") return true;
  }
  return false;
}

function nextProductionOperation(ot, secuencia) {
  return (state.operations || []).find((other) =>
    String(other.ot || "").trim() === String(ot || "").trim() &&
    Number(other.secuencia || 0) > Number(secuencia || 0) &&
    normalizeStatus(other.tipoInsercion) !== "CAMBIO_HERRAMENTAL"
  );
}

function normalizeOtDate(value) {
  const parsed = parseDate(value);
  if (!parsed) return "";
  return `${parsed.year}-${String(parsed.month).padStart(2, "0")}-${String(parsed.day).padStart(2, "0")}`;
}

// ORIGEN DE LA FOTO, DOCUMENTADO. MEDIDO 2026-10-01 con grep sobre el repo: la foto_url que
// acaba en work_orders sale de DOS fuentes y el orden lo decide el servidor.
//
//   1. GOOGLE DRIVE, que es la que se usa. src/server/09-photos.js:35 arma la URL como
//      'https://drive.google.com/thumbnail?id=' + file.getId() + '&sz=w400' y la busca por el
//      nombre del ARTICULO (PP_photoLookupKeys_) dentro de la carpeta PHOTO_FOLDER_ID. Esa URL
//      SI es una imagen y SI la pinta un <img>.
//   2. NetSuite, el campo 'Foto URL' (08-netsuite.js:989), que solo se usa si Drive no dio nada.
//
// POR QUE ESTA FUNCION ES DISTINTA DE normalizeDrawingUrl. normalizeDrawingUrl (mas abajo en este
// mismo archivo) resuelve DIBUJOS: PDFs en la red de Produccion2 que se abren con el protocolo
// maldonado://, y por eso devuelve cosas que un <img> jamas puede pintar (maldonado://, file://,
// UNC). Para una foto solo valen las cuatro formas de abajo, y las demas se rechazan en vez de
// dejarse pintar un roto:
//
//   - la URL de thumbnail que arma el servidor, tal cual (es la forma que produce el 09-photos.js);
//   - un https que venga de donde venga (la foto de NetSuite, o un link pegado a mano);
//   - un id suelto de Drive o un /file/d/<id>/...: se traducen a THUMBNAIL, no a /view, porque
//     /view es la pagina HTML del visor y un <img> que la pide da error. O sea que el error
//     "llega la URL pero no carga" viene justo de ahi, y por eso la traduccion es a /thumbnail;
//   - un data:image/, que es como viaja una foto pegada dentro de la propia base.
//
// Se rechaza http:// a proposito: la pagina se sirve por https y un <img> en http es contenido
// mixto que el navegador bloquea. Y se rechaza javascript:, que es la inyeccion de la que esta
// funcion existe.
const DRIVE_THUMBNAIL = "https://drive.google.com/thumbnail?id=";
const DRIVE_FILE_ID = /^[A-Za-z0-9_-]{20,}$/;

function safePhotoUrl(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  if (/^data:image\//i.test(text)) return text;
  if (/^https:\/\//i.test(text)) {
    // Un /file/d/<id>/view o /preview pegado como foto se traduce a thumbnail: /view y /preview
    // son paginas HTML del visor, no imagenes, y por eso el <img> fallaba y la tarjeta caia al
    // "Sin foto" con el dato presente. El id se saca de la misma forma que en la linea 35.
    const drive = text.match(/drive\.google\.com\/file\/d\/([A-Za-z0-9_-]+)/);
    if (drive) return DRIVE_THUMBNAIL + encodeURIComponent(drive[1]) + "&sz=w400";
    return text;
  }
  // Id suelto de Drive: mismo criterio que usa normalizeDrawingUrl mas abajo,
  // /^[A-Za-z0-9_-]{20,}$/, pero traducido al endpoint de IMAGEN y no al del visor.
  if (DRIVE_FILE_ID.test(text)) return DRIVE_THUMBNAIL + encodeURIComponent(text) + "&sz=w400";
  return "";
}

// POR QUE "Sin foto" NO BASTABA. MEDIDO 2026-10-01: las 175 tarjetas del Backlog mostraban el
// mismo "Sin foto" para dos cosas opuestas, y no se podia saber cual era:
//
//   - la OT no tiene foto en la carpeta de Drive, o la que trae NetSuite no es una imagen; y
//   - SI hay foto, la URL esta, y el <img> no la cargo (Drive denies, la red, contenido mixto).
//
// La segunda es un dato roto y la primera es un dato ausente, y se confondian en el mismo texto.
// El <span> del recuadro distingue las dos: "Sin foto" cuando no hay URL, y "Foto no cargó" cuando
// la URL existia y el navegador la rechazo. Los tres render (backlog, cola, detalle) pasan por
// esta misma funcion para que no vuelvan a separarse.
function bindPhotoFallback(root) {
  root.querySelectorAll("[data-backlog-photo], [data-queue-photo], [data-detail-photo]").forEach((photo) => {
    photo.addEventListener("error", () => {
      const box = photo.parentElement;
      if (!box) return;
      box.classList.remove("has-photo");
      // La clase va SIN tilde a proposito: es un selector CSS y no un texto para el usuario. El
      // texto que el usuario lee va en el <span>, y ese si lleva la tilde.
      box.classList.add("photo-broken");
      const label = box.querySelector("span");
      if (label) label.textContent = "Foto no cargó";
    });
  });
}

function materialValue(item, names) {
  for (const name of names) {
    if (item && item[name] != null && item[name] !== "") return item[name];
  }
  return "";
}

function render(options = {}) {
  const perfMark = planningPerfMark("render");
  const parts = options.parts || {};
  const all = parts === true || typeof parts !== "object" || !Object.keys(parts).length;
  if (all || parts.normalize) normalizeState();
  if (all || parts.top) renderTop();
  if (all || parts.alerts) renderPlanAlerts();
  if (all || parts.summary) renderDraftExecutiveSummary();
  if (all || parts.priorityList) renderPriorityList();
  if (all || parts.queue) renderPriorityQueue();
  if (all || parts.gantt) renderGantt();
  if (all || parts.loads) renderLoads();
  if (all || parts.machine) renderMachineView();
  if (all || parts.saturation) renderSaturation();
  if (all || parts.matrix) renderMatrix();
  // `renderConfiguration` también pinta la tabla de Clasificación de artículos.
  if (all || parts.catalogs) renderConfiguration();
  if (all || parts.reports) renderReports();
  if (options.save !== false) saveState(options.saveScope || "plan");
  planningPerfMeasure("render", perfMark);
}

function invalidateCurrentPlanOperationsCache() {
  currentPlanOperationsCache = null;
  currentPlanOperations.cache = null;
  priorityJobsCache = null;
  planAlertItemsCache = null;
  operatorLoadsCache = null;
  if (typeof operatorLoadsRenderMemo !== "undefined") operatorLoadsRenderMemo = null;
}

function invalidatePriorityJobsCache() {
  priorityJobsCache = null;
  planAlertItemsCache = null;
  operatorLoadsCache = null;
  if (typeof operatorLoadsRenderMemo !== "undefined") operatorLoadsRenderMemo = null;
  if (typeof planStateMutationVersion !== "undefined") planStateMutationVersion += 1;
}

function planningStateIndexes() {
  const operations = Array.isArray(state.operations) ? state.operations : [];
  const workOrders = Array.isArray(state.workOrders) ? state.workOrders : [];
  const materials = Array.isArray(state.materials) ? state.materials : [];
  const cache = typeof planningStateIndexesCache === "undefined" ? planningStateIndexes.cache : planningStateIndexesCache;
  if (cache
      && cache.operations === operations
      && cache.workOrders === workOrders
      && cache.materials === materials) {
    return cache;
  }
  const next = {
    operations,
    workOrders,
    materials,
    operationsByOt: new Map(),
    workOrdersByOt: new Map(),
    materialsByOt: new Map(),
  };
  for (const op of operations) {
    const key = materialOtKey(op?.ot);
    if (!key) continue;
    if (!next.operationsByOt.has(key)) next.operationsByOt.set(key, []);
    next.operationsByOt.get(key).push(op);
  }
  for (const workOrder of workOrders) {
    const key = materialOtKey(workOrder?.ot);
    if (key && !next.workOrdersByOt.has(key)) next.workOrdersByOt.set(key, workOrder);
  }
  for (const material of materials) {
    const key = materialOtKey(material?.ot);
    if (!key) continue;
    if (!next.materialsByOt.has(key)) next.materialsByOt.set(key, []);
    next.materialsByOt.get(key).push(material);
  }
  if (typeof planningStateIndexesCache === "undefined") planningStateIndexes.cache = next;
  else planningStateIndexesCache = next;
  return next;
}

function planningPerfEnabled() {
  if (typeof window !== "undefined" && window.PLAN_APP_PERFORMANCE_DEBUG === true) return true;
  if (state?.settings?.performanceDebug === true) return true;
  try { return localStorage.getItem("planPlanningPerfDebug") === "1"; } catch (_) { return false; }
}

function planningPerfMark(name) {
  if (!planningPerfEnabled() || typeof performance === "undefined" || typeof performance.mark !== "function") return "";
  const mark = `planning:${name}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  performance.mark(mark);
  return mark;
}

function planningPerfMeasure(name, startMark) {
  if (!startMark || !planningPerfEnabled() || typeof performance === "undefined" || typeof performance.measure !== "function") return;
  const endMark = `${startMark}:end`;
  try {
    performance.mark(endMark);
    const measure = performance.measure(`planning:${name}`, startMark, endMark);
    if (typeof console !== "undefined" && typeof console.debug === "function") console.debug(`[planning perf] ${name}: ${Math.round(measure.duration)}ms`);
    performance.clearMarks?.(startMark);
    performance.clearMarks?.(endMark);
    performance.clearMeasures?.(`planning:${name}`);
  } catch (_) {
    // Performance APIs vary by runtime; metrics must never affect planning.
  }
}

function currentPlanOperations(operations = state.operations) {
  if (operations !== state.operations) {
    return window.PlannerCore.filterExcludedOperations(state, operations);
  }
  const excludedSignature = JSON.stringify(typeof normalizeCapabilityKeys === "function"
    ? normalizeCapabilityKeys(state.excludedCapabilities)
    : (Array.isArray(state.excludedCapabilities) ? state.excludedCapabilities : [])
  );
  const cache = typeof currentPlanOperationsCache === "undefined"
    ? currentPlanOperations.cache
    : currentPlanOperationsCache;
  if (!cache
      || cache.operations !== operations
      || cache.excludedSignature !== excludedSignature) {
    const nextCache = {
      operations,
      excludedSignature,
      result: window.PlannerCore.filterExcludedOperations(state, operations),
    };
    if (typeof currentPlanOperationsCache === "undefined") currentPlanOperations.cache = nextCache;
    else currentPlanOperationsCache = nextCache;
  }
  return (typeof currentPlanOperationsCache === "undefined"
    ? currentPlanOperations.cache
    : currentPlanOperationsCache).result;
}

function currentDraftScheduledOperations() {
  return window.PlanningWorkflowCore.draftScheduledOperations({
    ...state,
    operations: currentPlanOperations(),
  });
}

function renderDraftExecutiveSummary() {
  if (!els.draftExecutiveBody) return;
  const draftOperations = currentPlanOperations().filter((op) => isJobScheduled(op.ot) && !isPlanCompletedOperation(op));
  const summary = weeklyExecutiveSummary(
    weeklyJobSummary(state.planStart, { operations: draftOperations }),
    state.planStart,
    { operations: draftOperations, sourceState: state }
  );
  els.draftExecutiveBody.innerHTML = renderWeeklyExecutiveSummary(summary, {
    title: "Resumen",
    subtitle: "",
  });
}

function renderTop() {
  const scheduledOperations = currentPlanOperations().filter((op) => isJobScheduled(op.ot) && !isPlanCompletedOperation(op));
  const total = scheduledOperations.length;
  const planned = scheduledOperations.filter((op) => op.estatus.toUpperCase() !== "COMPLETE").length;
  const dueCount = getPriorityJobs().filter((job) => isJobSelected(job.ot) && Boolean(job.dueDate)).length;
  const changes = scheduledOperations.filter((op) => op.tipoInsercion === "CAMBIO_HERRAMENTAL").length;
  const minutes = scheduledOperations.reduce((sum, op) => sum + operationDuration(op), 0);
  const loads = getOperatorLoads();
  const overload = loads.filter((item) => item.percent > 100).length;
  const window = getPlanWindow();

  els.metricPlanned.textContent = String(planned);
  els.metricOverload.textContent = String(overload);
  els.kpiOps.textContent = String(total);
  els.kpiSelected.textContent = String(state.selectedOts.length);
  els.kpiHours.textContent = String(Math.round(minutes / 60));
  els.kpiDue.textContent = String(dueCount);
  els.kpiChanges.textContent = String(changes);
  els.kpiAlerts.textContent = String(planAlertItems().length);
  const plantName = state.plant?.name ? `${state.plant.name} - ` : "";
  els.planWindow.textContent = `${plantName}${formatShortDate(window.start)} a ${formatShortDate(window.end)}`;
  els.undoBtn.disabled = stateHistory.length === 0;
}

function renderPlanAlerts() {
  const perfMark = planningPerfMark("alerts-render");
  if (!els.planAlerts) return;
  const alerts = planAlertItems();
  els.planAlerts.hidden = alerts.length === 0;
  els.planAlerts.innerHTML = alerts.slice(0, 6).map((alert) => `
    <button class="plan-alert plan-alert--${escapeHtml(alert.level)}" type="button" data-alert-ot="${escapeHtml(alert.ot || "")}" data-alert-retirar="${alert.retirar ? "1" : ""}">
      <strong>${escapeHtml(alert.title)}</strong>
      <span>${escapeHtml(alert.message)}</span>
    </button>
  `).join("");
  els.planAlerts.querySelectorAll("[data-alert-ot]").forEach((button) => {
    button.addEventListener("click", () => {
      const ot = button.dataset.alertOt;
      if (!ot) return;
      if (button.dataset.alertRetirar === "1") {
        // RULE-OT-058 / MEDIDO 2026-12-08 (OT 3583): una OT que esta lectura no puede sostener
        // (cerrada en NetSuite y fuera de la ventana del espejo) no tiene tarjeta ni detalle: este
        // aviso es su unica salida. El retiro lo hace una accion, no el render: un render no
        // escribe en la cola (tests/no-silent-ot-loss.test.mjs).
        Promise.resolve(retirarOtDeColaSinFicha(ot)).finally(() => { renderPlanAlerts(); });
        return;
      }
      const job = getPriorityJobs().find((item) => item.ot === ot);
      if (!job) return;
      openSelectedJobDetail(ot);
      saveState();
      render();
    });
  });
  planningPerfMeasure("alerts-render", perfMark);
}

function planAlertItems() {
  const operations = typeof currentPlanOperations === "function" ? currentPlanOperations() : [];
  const signature = JSON.stringify({
    operationsLength: operations.length,
    operationsRef: operations === state.operations ? "state" : "filtered",
    workOrdersLength: (state.workOrders || []).length,
    selectedOts: state.selectedOts || [],
    lockedOts: state.lockedOts || [],
    lastSchedule: state.lastSchedule?.scheduledOts || [],
    planStart: state.planStart,
    weeklyReleaseTarget: state.settings?.weeklyReleaseTarget,
    operationCatalogWarning: state.operationCatalogWarning || "",
    netSuiteSyncAlert: state.netSuiteSyncAlert?.message || "",
    netSuiteChangeAlerts: (state.netSuiteChangeAlerts || []).map((alert) => [alert.ot, alert.severity, alert.summary]),
    syncWarnings: (state.syncWarnings || []).join("|"),
    ultimoFalloGuardado: state.__ultimoFalloGuardado
      ? [state.__ultimoFalloGuardado.at, state.__ultimoFalloGuardado.motivo, state.__ultimoFalloGuardado.conflicto]
      : null,
    colaBloqueada: (state.__colaBloqueada || []).join("|"),
    pendientesDeAgregado: (Array.isArray(state.__pendingAddOts) ? state.__pendingAddOts : []).join("|"),
  });
  const cache = typeof planAlertItemsCache === "undefined" ? planAlertItems.cache : planAlertItemsCache;
  if (cache?.signature === signature) return cache.result;
  const alerts = [];
  if (state.operationCatalogWarning) {
    alerts.push({
      level: "warning",
      title: "Catalogo de operaciones NetSuite",
      message: state.operationCatalogWarning,
    });
  }
  for (const warning of state.syncWarnings || []) {
    alerts.push({
      level: "warning",
      title: "Sincronizacion NetSuite",
      message: warning,
    });
  }
  if (state.netSuiteSyncAlert) {
    alerts.push({
      level: "critical",
      title: "Sincronizacion NetSuite",
      message: state.netSuiteSyncAlert.message || "No se pudo sincronizar NetSuite",
    });
  }
  // AVISO PERMANENTE DE PANTALLA POSIBLEMENTE ATRASADA. Si el arranque no consiguio el estado del
  // servidor, la pantalla se hidrata con la cache local (hydrateStateFromLocalCache,
  // performance-client.js) y esto se queda visible hasta que el servidor responde. Un toast no
  // sirve: se borra en 12 s y una pantalla que puede estar un guardado atras no puede depender de
  // que la persona lo haya leido. Mientras este aviso este en pantalla, NO hay que fiarse del plan.
  if (state.fromLocalCache) {
    alerts.push({
      level: "critical",
      title: "Sin conexion con el plan",
      message: "Mostrando lo guardado en este navegador, que puede estar atrasado. "
        + "No generes ni publiques el plan hasta que este aviso desaparezca.",
    });
  }
  // RULE-UI-016: LO QUE FALLO AL GUARDAR, EN PANTALLA Y CON EL MOTIVO REAL. Un toast se va en
  // segundos y este aviso queda hasta que un guardado confirme: es la diferencia entre "la OT
  // se agrego" y "la OT se agrego y esta en Supabase".
  if (state.__ultimoFalloGuardado) {
    const fallo = state.__ultimoFalloGuardado;
    // Se lee el estado directo: los tests recortan planAlertItems y ejecutan solo esa funcion.
    const pendientes = Array.isArray(state.__pendingAddOts) ? state.__pendingAddOts : [];
    const nombreOts = pendientes.length
      ? "OT " + pendientes.slice(0, 4).join(", ") + (pendientes.length > 4 ? ", ..." : "") + ": "
      : "";
    alerts.push({
      level: fallo.reintentable ? "warning" : "critical",
      title: fallo.conflicto ? "El plan cambio en la base" : "El plan no se guardo",
      message: nombreOts + fallo.motivo,
    });
  }
  if ((state.__colaBloqueada || []).length) {
    alerts.push({
      level: "critical",
      title: "Guardado detenido: la cola se encogia sola",
      message: "Iba a quitar " + state.__colaBloqueada.length + " OT(s) sin retiro: "
        + state.__colaBloqueada.slice(0, 6).join(", ")
        + (state.__colaBloqueada.length > 6 ? ", ..." : "") + ". Recarga la pagina.",
    });
  }
  // RULE-OT-058 / MEDIDO 2026-12-08 (OT 3583): LA OT QUE SOLO SOSTIENE LA LECTURA SE DICE.
  // Una OT de `selected_ots` sin ficha ni operaciones en esta lectura ya no se poda (sigue en el
  // plan) pero no tiene tarjeta ni se puede programar. Sin este aviso, la persona ve un plan que
  // guarda bien y una OT invisible que nadie puede decidir. El aviso es POR OT y se puede tocar:
  // `retirar` habilita el retiro manual de ESA OT (tombstone + guardado, RULE-OT-058), que es la
  // salida legitima cuando NetSuite ya la cerro y el espejo no la va a traer (cerradas fuera de la
  // ventana de 90 dias, RULE-SUP-050). Sin `retirar`, tocar el aviso solo abre el detalle.
  const jobsEnCola = new Set(getPriorityJobs().map((job) => String(job.ot || "").trim().toUpperCase()));
  const sinRespaldo = (state.selectedOts || [])
    .filter((ot) => !jobsEnCola.has(String(ot || "").trim().toUpperCase()));
  for (const ot of sinRespaldo) {
    alerts.push({
      level: "warning",
      ot: String(ot),
      retirar: true,
      title: `OT ${ot} en el plan sin ficha`,
      message: "Sigue en Planeado pero esta lectura no trae su ficha ni sus operaciones. "
        + "Si ya se cerro en NetSuite, tocala para retirarla del plan.",
    });
  }
  for (const alert of state.netSuiteChangeAlerts || []) {
    alerts.push({
      level: normalizeStatus(alert.severity) === "ALTA" ? "critical" : "warning",
      ot: alert.ot,
      title: `Cambio NetSuite OT ${alert.ot}`,
      message: alert.summary || "La OT cambio en NetSuite",
    });
  }
  for (const job of getPriorityJobs().filter((item) => isJobSelected(item.ot))) {
    const risk = jobRiskLevel(job);
    if (risk.level === "ROJO") {
      alerts.push({ level: "critical", ot: job.ot, title: `Riesgo OT ${job.ot}`, message: risk.label });
    } else if (risk.level === "AMARILLO") {
      alerts.push({ level: "warning", ot: job.ot, title: `Faltante OT ${job.ot}`, message: risk.label });
    }
  }
  const targetOperations = currentDraftScheduledOperations();
  const target = weeklyExecutiveSummary(
    weeklyJobSummary(state.planStart, { operations: targetOperations }),
    state.planStart,
    { operations: targetOperations, sourceState: state },
  );
  if (!target.targetMet) {
    alerts.push({
      level: "warning",
      title: "Meta semanal",
      message: `Meta semanal no alcanzada: ${formatCurrency(target.releaseAmount)} / ${formatCurrency(target.releaseTarget)}. Faltan ${formatCurrency(target.releaseGap)}`,
    });
  }
  const next = { signature, result: alerts };
  if (typeof planAlertItemsCache === "undefined") planAlertItems.cache = next;
  else planAlertItemsCache = next;
  return alerts;
}

function renderPriorityList() {
  const focusedDueOt = document.activeElement?.dataset?.dueOt || "";
  const query = els.searchInput.value.trim().toLowerCase();
  const statusFilter = els.statusFilter.value;
  renderSelectedJobPanel();
  const jobs = getPriorityJobs()
    .filter((job) => {
      return !job.closed && !isJobSelected(job.ot) && jobMatchesSearch(job, query) && matchesStatusFilter(job, statusFilter);
    });
  const visibleJobs = jobs.slice(0, backlogVisibleLimit);

  els.priorityCount.textContent = `${visibleJobs.length} de ${jobs.length} trabajos en espera`;
  els.priorityLoadMore.hidden = visibleJobs.length >= jobs.length;
  els.priorityList.innerHTML = "";

  for (const job of visibleJobs) {
    const workOrder = workOrderForOt(job.ot);
    const dueDateOverridden = Boolean(workOrder?.dueDateOverride);
    const article = job.sinFicha ? "SIN FICHA" : job.parte || "SIN ARTICULO";
    const noProgramablePor = jobNoProgramablePor_(job);
    const quantity = Number.isFinite(Number(job.quantity)) && workOrder ? Number(job.quantity) : Number(job.ops.find((op) => Number(op.cantPendiente) > 0)?.cantPendiente ?? job.ops.find((op) => Number(op.cantTotal) > 0)?.cantTotal ?? job.quantity ?? 0);
    const quantityLabel = `qty:${formatMaterialQuantity(Number.isFinite(quantity) ? quantity : 0)}`;
    const toolMini = jobToolMiniHtml(job);
    const actionStatus = individualPlanningActionStatus(job.ot);
    const actionFeedbackMessage = individualPlanningActionMessage(job.ot);
    const actionStatusLabel = individualPlanningActionStatusLabel(actionStatus, actionFeedbackMessage || individualPlanningUnavailableReason(job.ot));
    // Foto: sale de Google Drive (src/server/09-photos.js:35) o del campo Foto URL de NetSuite.
    // safePhotoUrl es la unica puerta: deja pasar lo que un <img> puede pintar y rechaza lo demas.
    const fotoUrl = safePhotoUrl(job.photoUrl);
    const photoMarkup = fotoUrl
      ? `<img loading="lazy" src="${escapeHtml(fotoUrl)}" alt="Foto del articulo ${escapeHtml(article)}" data-backlog-photo />`
      : "";
    const card = document.createElement("article");
    card.className = `priority-card ${jobRiskCardClass(job)}${job.ot === selectedJobOt() ? " focused" : ""}${job.movable ? "" : " ineligible"}`;
    card.dataset.ot = job.ot;
    card.tabIndex = 0;
    card.title = `${job.ot} - ${job.ops.length} operaciones - ${formatMinutes(job.minutes)}`;
    card.innerHTML = `
      <div class="priority-card-main">
        <button class="job-add" type="button"${job.movable ? "" : " disabled"} aria-label="Agregar OT ${escapeHtml(job.ot)} al plan" title="${job.movable ? "Agregar al plan" : `No se puede agregar: ${escapeHtml(noProgramablePor)}`}">+</button>
        <span class="drag-handle" aria-hidden="true">&#8942;&#8942;</span>
        <div class="priority-photo${fotoUrl ? " has-photo" : ""}">${photoMarkup}<span>Sin foto</span></div>
        <div class="priority-card-copy">
          <div class="job-title-line"><strong>OT ${escapeHtml(job.ot)}</strong><span class="job-status${job.movable ? "" : " blocked"}">${escapeHtml(job.status)}</span>${jobRiskIndicatorHtml(job)}${netSuiteChangeBadgeHtml(job.ot)}</div>
          <span class="job-action-status" aria-live="polite">${actionStatusLabel}</span>
          <span class="priority-article">${escapeHtml(article)}</span>
          <span class="priority-description">${escapeHtml(job.descripcion || job.materialBase || "Sin descripcion")}</span>
          ${toolMini}
          ${jobTypeTagHtml(job)}${workOrderSyncWarningHtml(job.ot)}
        </div>
      </div>
      <div class="priority-program">
        <span>Carga</span>
        <strong>${formatHours(job.minutes)}</strong>
        <small>${job.ops.length} ops</small>
      </div>
      <div class="priority-quantity"><strong>${escapeHtml(quantityLabel)}</strong></div>
      <label class="priority-due-date"><span>Entrega</span><input class="job-due-date${dueDateOverridden ? " is-overridden" : ""}" data-due-ot="${escapeHtml(job.ot)}" type="date" value="${escapeHtml(job.dueDate)}" aria-label="Fecha de entrega OT ${escapeHtml(job.ot)}" title="NetSuite: ${escapeHtml(formatOtDateValue(workOrder?.dueDate))}"></label>
    `;

    card.addEventListener("click", () => {
      if (suppressBacklogClick) return;
      openSelectedJobDetail(job.ot);
      renderGantt();
      saveState();
    });
    card.addEventListener("pointerdown", (event) => {
      if (!canStartBacklogDrag(card, job, event)) return;
      backlogPointerDrag = {
        pointerId: event.pointerId,
        sourceOt: job.ot,
        startX: event.clientX,
        startY: event.clientY,
        moved: false,
        toPlanned: false,
        item: card,
      };
      card.setPointerCapture?.(event.pointerId);
    });
    card.addEventListener("pointermove", (event) => {
      if (!backlogPointerDrag || backlogPointerDrag.pointerId !== event.pointerId) return;
      updateBacklogDrag(event.clientX, event.clientY);
    });
    card.addEventListener("pointerup", (event) => finishBacklogDrag(true, event.pointerId));
    card.addEventListener("pointercancel", (event) => finishBacklogDrag(false, event.pointerId));
    card.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        card.click();
      }
    });
    const dueDateInput = card.querySelector("[data-due-ot]");
    const addButton = card.querySelector(".job-add");
    bindPhotoFallback(card);
    addButton.addEventListener("click", (event) => {
      event.stopPropagation();
      selectJob(job.ot, true);
    });
    dueDateInput.addEventListener("click", (event) => event.stopPropagation());
    dueDateInput.addEventListener("change", (event) => {
      event.stopPropagation();
      updateWorkOrderDueDate(job.ot, event.target.value);
    });

    els.priorityList.appendChild(card);
  }
  const focusedDueDateInput = Array.from(els.priorityList.querySelectorAll("[data-due-ot]"))
    .find((input) => input.dataset.dueOt === focusedDueOt);
  focusedDueDateInput?.focus();
}

function queueItemSignature(job) {
  const workOrder = workOrderForOt(job.ot);
  const quantity = Number.isFinite(Number(job.quantity)) && workOrder ? Number(job.quantity) : Number(job.ops.find((op) => Number(op.cantPendiente) > 0)?.cantPendiente ?? job.ops.find((op) => Number(op.cantTotal) > 0)?.cantTotal ?? job.quantity ?? 0);
  return [
    job.parte || "",
    job.descripcion || "",
    job.status || "",
    job.movable ? "1" : "0",
    `qty:${formatMaterialQuantity(Number.isFinite(quantity) ? quantity : 0)}`,
    job.dueDate || "",
    formatOtDateValue(workOrder?.dueDate),
    workOrder?.dueDateOverride ? "1" : "0",
    job.photoUrl || "",
    Number(job.minutes || 0),
    jobRiskCardClass(job),
    jobRiskIndicatorHtml(job),
    netSuiteChangeBadgeHtml(job.ot),
    workOrderSyncWarningHtml(job.ot),
    jobTypeTagHtml(job),
    jobToolMiniHtml(job),
  ].join("|");
}

function renderPriorityQueue() {
  const query = els.queueSearchInput.value.trim().toLowerCase();
  const jobsByOt = new Map(getPriorityJobs().map((job) => [job.ot, job]));
  // ANTES: state.selectedOts = ordered.map((job) => job.ot), o sea el RENDER reescribia el
  // estado y toda OT que no estuviera en jobsByOt se caia de la cola en cada repintado, sin
  // aviso y sin que nadie hubiera pedido nada (RULE-OT-049). Un render no puede borrar datos.
  // Ahora solo se ORDENA, y las OTs sin job se conservan en la cola y se avisa de ellas, para
  // que se vean en vez de desaparecer.
  const unconfirmed = state.unconfirmedWorkOrders || {};
  const ordered = [];
  const sinJob = [];
  for (const ot of state.selectedOts) {
    const job = jobsByOt.get(ot);
    if (job) ordered.push(job);
    else sinJob.push(ot);
  }
  const ordenadas = [...ordered, ...sinJob.map((ot) => String(ot))];
  if (state.queueMoveOt && !state.selectedOts.includes(state.queueMoveOt)) state.queueMoveOt = "";
  const activeMoveOt = state.queueMoveOt || "";
  const visibleJobs = ordered.filter((job) => jobMatchesSearch(job, query));
  const fixedCount = ordered.filter((job) => job.locked).length;
  const pendingCount = ordered.filter((job) => !isJobScheduled(job.ot)).length;
  els.lockAllBtn.disabled = !ordered.some((job) => !job.programmed && !job.locked);
  els.unlockAllBtn.disabled = !ordered.some((job) => !job.programmed && job.locked);
  els.returnUnlockedToBacklogBtn.disabled = !ordered.some((job) => !job.programmed && window.PlanningWorkflowCore.canRemoveSelectedOt(state, job.ot).allowed);
  els.selectedJobCount.textContent = `${ordered.length} en el plan${pendingCount ? ` / ${pendingCount} por programar` : ""}${fixedCount ? ` / ${fixedCount} bloqueadas` : ""}`;
  renderQueueMoveStatus(activeMoveOt);
  if (!ordered.length) {
    els.priorityQueue.innerHTML = `<div class="queue-empty">Arrastra aqui los trabajos que deseas programar</div>`;
    els.priorityQueue.dataset.queueMoveOt = activeMoveOt;
    return;
  }
  if (!visibleJobs.length) {
    els.priorityQueue.innerHTML = `<div class="queue-empty">No hay trabajos planeados que coincidan con la busqueda</div>`;
    els.priorityQueue.dataset.queueMoveOt = activeMoveOt;
    return;
  }

  const existingItems = els.priorityQueue.querySelectorAll("[data-queue-ot]");
  const existingOts = new Set();
  existingItems.forEach((el) => existingOts.add(el.dataset.queueOt));
  const sameMoveMode = (els.priorityQueue.dataset.queueMoveOt || "") === activeMoveOt;
  const sameSet = sameMoveMode && existingItems.length === visibleJobs.length && visibleJobs.every((job) => existingOts.has(job.ot));
  const otToElement = new Map();
  existingItems.forEach((el) => otToElement.set(el.dataset.queueOt, el));

  if (sameSet && visibleJobs.every((job) => {
    const el = otToElement.get(job.ot);
    return el && el.dataset.queueSig === queueItemSignature(job);
  })) {
    const parent = els.priorityQueue;
    const queueEmpty = parent.querySelector(".queue-empty");
    if (queueEmpty) queueEmpty.remove();
    visibleJobs.forEach((job, i) => {
      const el = otToElement.get(job.ot);
      if (!el) return;
      const scheduled = isJobScheduled(job.ot);
      el.classList.toggle("focused", job.ot === selectedJobOt());
      el.classList.toggle("pending-schedule", !scheduled);
      el.classList.toggle("pinned", Boolean(job.programmed));
      el.classList.toggle("locked", !job.programmed && job.locked);
      const cannotMove = job.programmed || job.locked;
      const startMoveButton = el.querySelector("[data-start-queue-move]");
if (startMoveButton) startMoveButton.disabled = cannotMove || state.queueMoveOt === job.ot;
      const lockButton = el.querySelector("[data-lock-ot]");
      if (lockButton) {
        lockButton.classList.toggle("locked", !job.programmed && job.locked);
        lockButton.disabled = Boolean(job.programmed);
        lockButton.setAttribute("aria-label", job.programmed ? `OT ${escapeHtml(job.ot)} programada: no se puede mover` : `${job.locked ? "Desbloquear" : "Bloquear"} OT ${escapeHtml(job.ot)}`);
        lockButton.setAttribute("title", job.programmed ? "programada: no se puede mover" : (job.locked ? "Desbloquear programacion" : "Bloquear programacion"));
      }
      if (parent.children[i] !== el) parent.insertBefore(el, parent.children[i] || null);
    });
    return;
  }

  els.priorityQueue.innerHTML = visibleJobs.map((job) => {
    const pendingSchedule = !isJobScheduled(job.ot);
    const cannotMove = job.programmed || job.locked;
    const isMoveSource = activeMoveOt === job.ot;
    const canPlaceHere = activeMoveOt && activeMoveOt !== job.ot && canReorderSelectedJobs(activeMoveOt, job.ot, { silent: true });
    const article = job.sinFicha ? "SIN FICHA" : job.parte || "SIN ARTICULO";
    const workOrder = workOrderForOt(job.ot);
    const quantity = Number.isFinite(Number(job.quantity)) && workOrder ? Number(job.quantity) : Number(job.ops.find((op) => Number(op.cantPendiente) > 0)?.cantPendiente ?? job.ops.find((op) => Number(op.cantTotal) > 0)?.cantTotal ?? job.quantity ?? 0);
    const quantityLabel = `qty:${formatMaterialQuantity(Number.isFinite(quantity) ? quantity : 0)}`;
    const toolMini = jobToolMiniHtml(job);
    const dueDateOverridden = Boolean(workOrder?.dueDateOverride);
    // Foto: sale de Google Drive (src/server/09-photos.js:35) o del campo Foto URL de NetSuite.
    // safePhotoUrl es la unica puerta: deja pasar lo que un <img> puede pintar y rechaza lo demas.
    const fotoUrl = safePhotoUrl(job.photoUrl);
    const photoMarkup = fotoUrl
      ? `<img loading="lazy" src="${escapeHtml(fotoUrl)}" alt="Foto del articulo ${escapeHtml(article)}" data-queue-photo />`
      : "";
    const positionLabel = job.programmed
      ? "Trabajo programado"
      : (job.locked ? "Trabajo bloqueado" : "Trabajo planeado");
    return `
      <article class="queue-item ${jobRiskCardClass(job)}${pendingSchedule ? " pending-schedule" : ""}${job.ot === selectedJobOt() ? " focused" : ""}${job.programmed ? " pinned" : ""}${job.locked && !job.programmed ? " locked" : ""}" data-queue-ot="${escapeHtml(job.ot)}" data-queue-sig="${escapeHtml(queueItemSignature(job))}" tabindex="0" aria-label="${positionLabel}${pendingSchedule ? ", pendiente de programar" : ", programada"}, OT ${escapeHtml(job.ot)}, articulo ${escapeHtml(article)}, cantidad ${escapeHtml(quantityLabel)}">
        <div class="queue-photo${fotoUrl ? " has-photo" : ""}">${photoMarkup}<span>Sin foto</span></div>
        <div class="queue-main">
          <div class="queue-title-line"><strong>OT ${escapeHtml(job.ot)}</strong><span class="job-status${job.movable ? "" : " blocked"}">${escapeHtml(job.status)}</span>${jobRiskIndicatorHtml(job)}${netSuiteChangeBadgeHtml(job.ot)}</div>${workOrderSyncWarningHtml(job.ot)}
          <div class="queue-article" title="Articulo ${escapeHtml(article)}"><span>Articulo</span><strong>${escapeHtml(article)}</strong></div>
          <div class="queue-description">${escapeHtml(job.descripcion || "Sin descripcion")}</div>
          ${toolMini}
          ${jobTypeTagHtml(job)}
          <label class="queue-delivery"><span>Entrega</span><input class="job-due-date${dueDateOverridden ? " is-overridden" : ""}" data-queue-due-date="${escapeHtml(job.ot)}" type="date" value="${escapeHtml(job.dueDate)}" aria-label="Fecha de entrega OT ${escapeHtml(job.ot)}" title="NetSuite: ${escapeHtml(formatOtDateValue(workOrder?.dueDate))}"></label>
          <div class="queue-meta"><strong class="queue-qty">${escapeHtml(quantityLabel)}</strong><span>${formatHours(job.minutes)}</span></div>
        </div>
        <button class="queue-lock${job.locked ? " locked" : ""}" type="button" data-lock-ot="${escapeHtml(job.ot)}" aria-label="${job.programmed ? `OT ${escapeHtml(job.ot)} programada: no se puede mover` : `${job.locked ? "Desbloquear" : "Bloquear"} OT ${escapeHtml(job.ot)}`}" title="${job.programmed ? "programada: no se puede mover" : (job.locked ? "Desbloquear programacion" : "Bloquear programacion")}"${job.programmed ? " disabled" : ""}>
          <svg viewBox="0 0 24 24"><rect x="5" y="10" width="14" height="10" rx="1"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg>
        </button>
        <div class="queue-move-actions">
          ${canPlaceHere ? `<button type="button" data-place-queue-ot="${escapeHtml(job.ot)}" aria-label="Poner OT ${escapeHtml(activeMoveOt)} aqui antes de OT ${escapeHtml(job.ot)}">Poner aqui</button>` : `<button type="button" data-start-queue-move="${escapeHtml(job.ot)}" aria-label="Mover OT ${escapeHtml(job.ot)}"${cannotMove || isMoveSource ? " disabled" : ""}>${isMoveSource ? "Moviendo" : "Mover"}</button>`}
        </div>
        <span class="drag-handle" aria-hidden="true">&#8942;&#8942;</span>
      </article>
    `;
  }).join("");
  els.priorityQueue.dataset.queueMoveOt = activeMoveOt;

  bindPhotoFallback(els.priorityQueue);

  els.priorityQueue.querySelectorAll("[data-queue-due-date]").forEach((input) => {
    input.addEventListener("click", (event) => event.stopPropagation());
    input.addEventListener("change", (event) => {
      event.stopPropagation();
      updateWorkOrderDueDate(input.dataset.queueDueDate, input.value);
    });
  });

  els.priorityQueue.querySelectorAll("[data-queue-ot]").forEach((item) => {
    item.addEventListener("click", () => {
      if (suppressQueueClick) return;
      const job = jobsByOt.get(item.dataset.queueOt);
      if (!job) return;
      openSelectedJobDetail(job.ot);
      renderPriorityQueue();
      saveState();
      requestAnimationFrame(renderGantt);
    });
    item.addEventListener("keydown", (event) => {
      const job = jobsByOt.get(item.dataset.queueOt);
      if (job?.programmed || job?.locked) return;
      const direction = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
      if (!direction) return;
      const sourceOt = item.dataset.queueOt;
      const index = state.selectedOts.indexOf(sourceOt);
      if (index < 0) return;
      // EL SENTIDO MANDA: bajar un lugar es quedar DESPUES del siguiente (reorderSelectedJobs
      // inserta antes del destino por defecto). Antes ArrowDown usaba index + 1 como destino
      // e insertaba el source en su misma posicion: no hacia nada.
      const nextOt = state.selectedOts[index + direction];
      if (!nextOt) return;
      event.preventDefault();
      reorderSelectedJobs(sourceOt, nextOt, direction > 0);
    });
    item.addEventListener("pointerdown", (event) => {
      const job = jobsByOt.get(item.dataset.queueOt);
      // RULE-UI-014: una OT programada ahora puede arrastrarse para llevarla a
      // backlog (performSelectJob pide la confirmacion del aviso al soltar).
      // El candado manual sigue impidiendo iniciar el arrastre, y el
      // reordenamiento interno de una programada sigue bloqueado por
      // canReorderSelectedJobs y por el teclado (keydown de arriba).
      if (job?.locked) return;
      if (event.button !== 0 || event.target.closest("button, input, select")) return;
      queuePointerDrag = {
        pointerId: event.pointerId,
        sourceOt: item.dataset.queueOt,
        targetOt: "",
        startX: event.clientX,
        startY: event.clientY,
        moved: false,
        item,
      };
      item.setPointerCapture?.(event.pointerId);
    });
    let lastDragMove = 0;
    item.addEventListener("pointermove", (event) => {
      if (!queuePointerDrag || queuePointerDrag.pointerId !== event.pointerId) return;
      const now = performance.now();
      if (now - lastDragMove < 16) return;
      lastDragMove = now;
      updateQueueDrag(event.clientX, event.clientY);
    });
    item.addEventListener("pointerup", (event) => finishQueueDrag(true, event.pointerId));
    item.addEventListener("pointercancel", (event) => finishQueueDrag(false, event.pointerId));
    item.querySelector("[data-lock-ot]").addEventListener("click", (event) => {
      event.stopPropagation();
      toggleJobLock(event.currentTarget.dataset.lockOt);
    });
    item.querySelectorAll("[data-start-queue-move]").forEach((button) => {
      button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        startQueueMove(button.dataset.startQueueMove);
      });
    });
    item.querySelectorAll("[data-place-queue-ot]").forEach((button) => {
      button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        reorderSelectedJobs(state.queueMoveOt, button.dataset.placeQueueOt);
      });
    });
  });
}

function renderQueueMoveStatus(activeMoveOt) {
  if (!els.queueMoveStatus) return;
  if (!activeMoveOt) {
    els.queueMoveStatus.hidden = true;
    els.queueMoveStatus.innerHTML = "";
    return;
  }
  els.queueMoveStatus.hidden = false;
  els.queueMoveStatus.innerHTML = `<span>Moviendo OT <strong>${escapeHtml(activeMoveOt)}</strong></span><button type="button" data-cancel-queue-move>Cancelar</button>`;
  els.queueMoveStatus.querySelector("[data-cancel-queue-move]")?.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    state.queueMoveOt = "";
    renderPriorityQueue();
  });
}

function updateQueueDrag(clientX, clientY) {
  if (!queuePointerDrag) return;
  const distance = Math.hypot(clientX - queuePointerDrag.startX, clientY - queuePointerDrag.startY);
  if (!queuePointerDrag.moved && distance < 6) return;
  queuePointerDrag.moved = true;
  queuePointerDrag.item.classList.add("dragging");
  els.priorityQueue.querySelectorAll(".drop-before").forEach((target) => target.classList.remove("drop-before"));
  const point = document.elementFromPoint(clientX, clientY);
  const target = point?.closest("[data-queue-ot]");
  queuePointerDrag.toBacklog = Boolean(point?.closest(".priorities-panel"));
  document.querySelector(".priorities-panel")?.classList.toggle("drag-target", queuePointerDrag.toBacklog);
  queuePointerDrag.targetOt = target && target !== queuePointerDrag.item ? target.dataset.queueOt : "";
  if (queuePointerDrag.targetOt) target.classList.add("drop-before");
}

function finishQueueDrag(commit, pointerId = null) {
  if (!queuePointerDrag || (pointerId !== null && queuePointerDrag.pointerId !== pointerId)) return;
  const { moved, sourceOt, targetOt, toBacklog, item } = queuePointerDrag;
  item.releasePointerCapture?.(queuePointerDrag.pointerId);
  item.classList.remove("dragging");
  els.priorityQueue.querySelectorAll(".drop-before").forEach((target) => target.classList.remove("drop-before"));
  document.querySelector(".priorities-panel")?.classList.remove("drag-target");
  queuePointerDrag = null;
  if (!moved) return;
  suppressQueueClick = true;
  setTimeout(() => { suppressQueueClick = false; }, 0);
  if (commit && toBacklog) selectJob(sourceOt, false);
  else if (commit && targetOt) reorderSelectedJobs(sourceOt, targetOt);
}

function updateBacklogDrag(clientX, clientY) {
  if (!backlogPointerDrag) return;
  const distance = Math.hypot(clientX - backlogPointerDrag.startX, clientY - backlogPointerDrag.startY);
  if (!backlogPointerDrag.moved && distance < 6) return;
  backlogPointerDrag.moved = true;
  backlogPointerDrag.item.classList.add("drag-source");
  const point = document.elementFromPoint(clientX, clientY);
  backlogPointerDrag.toPlanned = Boolean(point?.closest(".queue-panel"));
  els.priorityQueue.classList.toggle("drag-target", backlogPointerDrag.toPlanned);
}

function openSelectedJobDetail(ot) {
  const job = getPriorityJobs().find((item) => materialOtKey(item.ot) === materialOtKey(ot));
  if (!job) return;
  state.selectedDetailOt = job.ot;
  state.selectedOperationId = job.firstOp.id;
  state.expandedOts = uniq([...state.expandedOts, job.ot]);
  renderSelectedJobPanel();
  void loadSelectedJobDetailOperations(ot);
}

function closeSelectedJobDetail() {
  state.selectedDetailOt = "";
  state.selectedOperationId = "";
  const panel = typeof document !== "undefined" ? document.querySelector(".detail-panel") : null;
  if (panel) {
    panel.hidden = true;
    if (document.body) document.body.classList.remove("detail-panel-open");
  }
  if (typeof els !== "undefined" && els.selectedJobPanel) els.selectedJobPanel.innerHTML = "";
  if (typeof document !== "undefined" && typeof document.querySelectorAll === "function") {
    document.querySelectorAll(".priority-card.focused").forEach((item) => item.classList.remove("focused"));
    document.querySelectorAll(".queue-item.focused").forEach((item) => item.classList.remove("focused"));
  }
  if (typeof applyGanttSelection === "function") applyGanttSelection("");
  saveState();
}

function finishBacklogDrag(commit, pointerId = null) {
  if (!backlogPointerDrag || (pointerId !== null && backlogPointerDrag.pointerId !== pointerId)) return;
  const { moved, sourceOt, toPlanned, item } = backlogPointerDrag;
  item.releasePointerCapture?.(backlogPointerDrag.pointerId);
  item.classList.remove("drag-source");
  els.priorityQueue.classList.remove("drag-target");
  backlogPointerDrag = null;
  if (!moved) return;
  suppressBacklogClick = true;
  setTimeout(() => { suppressBacklogClick = false; }, 0);
  if (commit && toPlanned) selectJob(sourceOt, true);
}

function jobPlanningOperations(job) {
  return currentPlanOperations(job?.ops || [])
    .filter((op) => op.tipoInsercion !== "CAMBIO_HERRAMENTAL");
}

function canStartBacklogDrag(card, job, event) {
  return card?.getAttribute("aria-busy") !== "true"
    && Boolean(job?.movable)
    && event.button === 0
    && !event.target.closest("button, input, select");
}

function setIndividualPlanningActionStatus(ot, status, message = "") {
  const key = materialOtKey(ot);
  if (!key) return;
  if (status) {
    individualPlanningActionFeedback.set(key, {
      status,
      message,
      expiresAt: ["saved", "error"].includes(status) ? Date.now() + INDIVIDUAL_PLANNING_FEEDBACK_MS : Infinity,
    });
  } else {
    individualPlanningActionFeedback.delete(key);
  }
  const card = Array.from(els.priorityList.querySelectorAll(".priority-card"))
    .find((item) => materialOtKey(item.dataset.ot) === key);
  if (!card) return;
  const statusNode = card.querySelector(".job-action-status");
  const statusLabel = individualPlanningActionStatusLabel(status, message);
  if (statusNode) statusNode.textContent = statusLabel;
  if (statusLabel) card.dataset.individualPlanningStatus = status;
  else delete card.dataset.individualPlanningStatus;
}

function individualPlanningActionStatus(ot) {
  const key = materialOtKey(ot);
  const feedback = individualPlanningActionFeedback.get(key);
  if (!feedback) return "";
  if (feedback.expiresAt <= Date.now()) {
    individualPlanningActionFeedback.delete(key);
    return "";
  }
  return feedback.status;
}

function individualPlanningActionMessage(ot) {
  const key = materialOtKey(ot);
  const feedback = individualPlanningActionFeedback.get(key);
  if (!feedback) return "";
  if (feedback.expiresAt <= Date.now()) {
    individualPlanningActionFeedback.delete(key);
    return "";
  }
  return feedback.message || "";
}

function individualPlanningActionStatusLabel(status, message = "") {
  if (status === "error" && /completada|no apta para programarse/i.test(message)) {
    return "OT completada";
  }
  return {
    loading: "Cargando",
    saving: "Guardando",
    saved: "Guardado",
    pending: "Guardado pendiente",
    error: "Error",
  }[status] || "";
}

function individualPlanningUnavailableReason(ot) {
  const key = materialOtKey(ot);
  const message = individualPlanningUnavailableReasons.get(key) || "";
  return /completada|no apta para programarse/i.test(message) ? message : "";
}

/**
 * POR QUE UNA TARJETA DEL BACKLOG NO SE PUEDE AGREGAR AL PLAN, EN SU PALABRAS.
 *
 * MEDIDO 2026-10-05: el `title` del boton `+` de una OT sin ficha decia "No disponible por
 * estatus En curso". El estatus era CORRECTO y la razon estaba COMPLETAMENTE FUERA: la OT no
 * estaba bloqueada por su estatus, estaba porque no tiene fila en `work_orders`, o sea que no
 * tiene articulo, ni descripcion, ni fecha, ni cantidad. Un aviso que nombra una causa que no
 * es la manda a buscar un problema de estatus que no existe.
 *
 * Y no es solo el `title`: el camino que ejecuta la accion (performSelectJob) decia
 * "no puede agregarse al plan por estatus En curso" y despues la sacaba del plan. Tres textos
 * para un hecho, y ninguno era el hecho.
 *
 * Por eso la razon vive en UNA funcion. Los tres lugares la llaman y no pueden divergir.
 */
function jobNoProgramablePor_(job) {
  if (!job || job.movable) return "";
  if (job.sinFicha) {
    return "no tiene ficha de la OT en NetSuite (esta en el plan por sus operaciones, pero no "
      + "llego en `work_orders`), asi que no hay articulo, fecha ni cantidad con que programarla";
  }
  return "por estatus " + (job.status || "desconocido");
}

function setIndividualPlanningBusy(ot, busy, status = busy ? "loading" : null) {
  const card = Array.from(els.priorityList.querySelectorAll(".priority-card"))
    .find((item) => item.dataset.ot === ot);
  if (!card) return;
  const addButton = card.querySelector(".job-add");
  if (status !== null) setIndividualPlanningActionStatus(ot, status);
  if (busy) {
    card.setAttribute("aria-busy", "true");
    if (addButton) addButton.disabled = true;
  } else {
    card.removeAttribute("aria-busy");
    if (addButton) addButton.disabled = false;
  }
}

const individualPlanningActions = new Map();
const individualPlanningActionFeedback = new Map();
const INDIVIDUAL_PLANNING_FEEDBACK_MS = 3000;

function selectJob(ot, selected) {
  const perfMark = typeof planningPerfMark === "function" ? planningPerfMark(selected ? "selection-add" : "selection-remove") : "";
  const key = materialOtKey(ot);
  if (!selected || !key) {
    const result = performSelectJob(ot, selected);
    Promise.resolve(result).finally(() => {
      if (typeof planningPerfMeasure === "function") planningPerfMeasure(selected ? "selection-add" : "selection-remove", perfMark);
    });
    return result;
  }
  if (individualPlanningActions.has(key)) return individualPlanningActions.get(key);

  setIndividualPlanningBusy(ot, true);
  const action = (async () => {
    let status = "error";
    const outcome = { cancelled: false };
    try {
      const completed = await performSelectJob(ot, selected, outcome);
      status = completed === true
        ? "saved"
        : (completed === "pending" ? "pending" : (outcome.cancelled ? "" : "error"));
      return completed;
    } catch (error) {
      showToast(error?.message || `No se pudo procesar la OT ${ot}`, 9000);
      return false;
    } finally {
      individualPlanningActions.delete(key);
      setIndividualPlanningActionStatus(ot, status, outcome.errorMessage || "");
      setIndividualPlanningBusy(ot, false);
      if (typeof planningPerfMeasure === "function") planningPerfMeasure("selection-add", perfMark);
    }
  })();
  individualPlanningActions.set(key, action);
  return action;
}

/**
 * RULE-OT-058 / MEDIDO 2026-12-08 (usuario, OT 3583): RETIRAR UNA OT DE LA COLA QUE NO TIENE TARJETA.
 *
 * La OT 3583 esta en `selected_ots` pero esta lectura no trae su ficha ni sus operaciones (cerrada
 * en NetSuite, sin ensamble ni transacciones, fuera de la ventana de 90 dias del espejo). Sin
 * tarjeta no hay boton de retirar ni de desbloquear: su unica salida es el aviso "OT ... en el plan
 * sin ficha", que llama aqui. El retiro es HUMANO: se confirma y, si la OT esta bloqueada, la misma
 * confirmacion lo dice y la desbloquea (no hay otra pantalla donde hacerlo). Despues entra el
 * retiro de siempre (`selectJob(ot, false)`), que deja el tombstone de `_locallyRemovedDraftOts` y
 * autoriza el guardado.
 */
function retirarOtDeColaSinFicha(ot) {
  const clave = materialOtKey(ot);
  if (!clave) return false;
  const candados = Array.isArray(state.lockedOts) ? state.lockedOts : [];
  const bloqueada = candados.some((item) => materialOtKey(item) === clave);
  const mensaje = bloqueada
    ? `La OT ${ot} esta bloqueada. Desbloquearla y retirarla del plan? Se ira a backlog en el siguiente guardado.`
    : `Retirar la OT ${ot} del plan? Se ira a backlog en el siguiente guardado.`;
  if (!window.confirm(mensaje)) return false;
  if (bloqueada) {
    state.lockedOts = (state.lockedOts || []).filter((item) => materialOtKey(item) !== clave);
    if (typeof invalidatePriorityJobsCache === "function") invalidatePriorityJobsCache();
  }
  return selectJob(ot, false);
}

async function performSelectJob(ot, selected, outcome = {}) {
  if (!ot) return false;
  const otKey = materialOtKey(ot);
  let job = getPriorityJobs().find((item) => materialOtKey(item.ot) === otKey);
  if (selected && job && !job.movable && !job.programmed) {
    showToast(`OT ${ot} no puede agregarse al plan: ${jobNoProgramablePor_(job)}`);
    return false;
  }
  if (!selected) {
    // RULE-UI-014: una OT programada o con operaciones completadas puede salir
    // del plan, pero solo tras confirmar el aviso de lo que se pierde (la
    // programacion de las pendientes y/o las completadas que quedan fuera del
    // plan). El candado manual sigue frenando igual que antes.
    const removal = window.PlanningWorkflowCore.canRemoveSelectedOt(state, ot);
    const completadas = window.PlanningWorkflowCore.hasCompletedPlanOperations(state, ot);
    if (!removal.allowed && !completadas) {
      showToast(removal.reason);
      return false;
    }
    if (window.PlanningWorkflowCore.isOtLockedInState(state, ot)) {
      showToast(removal.reason);
      return false;
    }
    if (!confirmarRetiroManualDeOT(ot, job, completadas)) return false;
  }
  const alreadySelected = state.selectedOts.includes(ot);
  if (selected && !alreadySelected) {
    const showLoadingDialog = !hasIndividualPlanningOperations(ot);
    if (showLoadingDialog) showPlanningPreparationLoading(ot);
    const loadPerfMark = typeof planningPerfMark === "function" ? planningPerfMark("selection-load") : "";
    try {
      const loaded = await ensureWorkOrderPlanningData(ot);
      if (typeof planningPerfMeasure === "function") planningPerfMeasure("selection-load", loadPerfMark);
      if (showLoadingDialog && !els.planningDialog.open) {
        outcome.cancelled = true;
        return false;
      }
      job = getPriorityJobs().find((item) => materialOtKey(item.ot) === otKey);
      if (!loaded?.ready) {
        outcome.errorMessage = loaded?.error || "";
        if (showLoadingDialog && els.planningDialog.open) closePlanningDialog(null);
        showToast(loaded?.error || `No se pudieron cargar las operaciones de la OT ${ot}`, 9000);
        return;
      }
      if (job && !job.movable && !job.programmed) {
        outcome.errorMessage = "";
        if (showLoadingDialog && els.planningDialog.open) closePlanningDialog(null);
        showToast(`OT ${ot} no puede agregarse al plan: ${jobNoProgramablePor_(job)}`);
        return false;
      }
      if (!hasIndividualPlanningOperations(ot) || !jobPlanningOperations(job).length) {
        outcome.errorMessage = loaded?.error || `La OT ${ot} no devolvio operaciones validas de NetSuite`;
        if (showLoadingDialog && els.planningDialog.open) closePlanningDialog(null);
        showToast(`La OT ${ot} no devolvio operaciones validas de NetSuite; no se agrego al plan`, 9000);
        return;
      }
      if (showLoadingDialog && els.planningDialog.open) closePlanningDialog(null);
    } catch (error) {
      outcome.errorMessage = error?.message || "";
      if (typeof planningPerfMeasure === "function") planningPerfMeasure("selection-load", loadPerfMark);
      if (showLoadingDialog && els.planningDialog.open) closePlanningDialog(null);
      showToast(error?.message || `No se pudieron cargar las operaciones de la OT ${ot}`, 9000);
      return false;
    }
  }
  if (selected && !alreadySelected) {
    setIndividualPlanningActionStatus(ot, "saving");
    state._pendingAddOt = ot;
    state._pendingAddOtSnapshot = [...state.selectedOts];
    const prepared = await prepareJobForPlanning(job, {
      forceConfirm: true,
      onCancel: () => { outcome.cancelled = true; },
    });
    if (!prepared) {
      delete state._pendingAddOt;
      delete state._pendingAddOtSnapshot;
      return false;
    }
    checkpointState();
  } else {
    checkpointState();
  }
  if (selected && !alreadySelected) {
    const signature = String(state.preparedPlanningByOt?.[ot] || "");
    Object.assign(state, window.PlanningWorkflowCore.commitPreparedOtSelection(state, ot, signature));
    state._locallyAddedDraftOts = [...new Set([...(state._locallyAddedDraftOts || []), String(ot)])];
    // RULE-UI-016: la OT queda marcada como agregado SIN CONFIRMAR hasta que un guardado
    // responda. `_pendingAddOt` se borra al confirmar el estado (su trabajo era el rollback
    // de una preparacion que falla); el agregado ya confirmado lo lleva `__pendingAddOts`,
    // que NO se revierte por un fallo transitorio: se reintenta y se avisa. Se lee el estado
    // directo porque los tests de la accion individual recortan esta zona del archivo.
    state.__pendingAddOts = [...new Set([
      ...(Array.isArray(state.__pendingAddOts) ? state.__pendingAddOts : []),
      String(ot),
    ])];
    delete state._pendingAddOt;
    delete state._pendingAddOtSnapshot;
    if (typeof forgetDraftRemovedOt === "function") forgetDraftRemovedOt(ot);
    if (typeof invalidatePriorityJobsCache === "function") invalidatePriorityJobsCache();
  }
  if (!selected && alreadySelected) {
    Object.assign(state, window.PlanningWorkflowCore.removeOtFromDraft(state, ot));
    // Si la OT sale antes de que un guardado la confirmara, el pendiente se va con ella:
    // si no, la alerta y la tarjeta seguirian nombrando una OT que ya no esta en el plan.
    if (Array.isArray(state.__pendingAddOts)) {
      state.__pendingAddOts = state.__pendingAddOts
        .filter((item) => materialOtKey(item) !== materialOtKey(ot));
      if (!state.__pendingAddOts.length) delete state.__pendingAddOts;
    }
    if (typeof rememberDraftRemovedOts === "function") rememberDraftRemovedOts([ot]);
  }
  if (!selected && alreadySelected) invalidatePriorityJobsCache();
  applyQueuePriorities();
  if (!selected && alreadySelected) {
    renderPriorityList();
    renderPriorityQueue();
    const saved = await flushPlanSave();
    if (!saved) {
      showToast(`OT ${ot} salio de la cola solo en esta sesion; el guardado se reintentara`, 7000);
      return false;
    }
    showToast(`OT ${ot} devuelta al backlog`);
    return true;
  }
  requestAnimationFrame(() => {
    renderPriorityQueue();
    requestAnimationFrame(() => {
      renderTop();
      renderPlanAlerts();
      renderPriorityList();
    });
  });
  const saved = await flushPlanSave();
  if (!saved) {
    // RULE-UI-016: el motivo real ya esta en state.__ultimoFalloGuardado (guardarPlanEnSupabase
    // lo dejo ahi). Se nombra en el aviso y en la tarjeta: "Error" a secas no dice que paso.
    const motivo = state.__ultimoFalloGuardado && state.__ultimoFalloGuardado.motivo
      ? state.__ultimoFalloGuardado.motivo
      : "";
    outcome.errorMessage = motivo
      ? `OT ${ot} quedo en el plan; el guardado se reintenta. Motivo: ${motivo}`
      : `OT ${ot} quedo en el plan; el guardado se reintenta`;
    delete state._pendingAddOt;
    delete state._pendingAddOtSnapshot;
    showToast(outcome.errorMessage, 9000);
    return "pending";
  }
  delete state._pendingAddOt;
  delete state._pendingAddOtSnapshot;
  // Si selected es false y la OT no estaba en la cola, no hay nada que acusar:
  // el guardado se lanza igual para no dejar el ambito sucio pendiente.
  showToast(selected ? `OT ${ot} agregada al plan y guardada` : `OT ${ot} devuelta al backlog`);
  return true;
}

async function prepareJobForPlanning(job, options = {}) {
  const perfMark = typeof planningPerfMark === "function" ? planningPerfMark("preparation") : "";
  if (!job) {
    if (typeof planningPerfMeasure === "function") planningPerfMeasure("preparation", perfMark);
    return false;
  }
  if (typeof normalizeOtResourceAssignments === "function") normalizeOtResourceAssignments();
  const operations = jobPlanningOperations(job);
  const planningJob = { ...job, ops: operations };
  const issues = window.PlannerCore?.planningConfigurationIssues
    ? window.PlannerCore.planningConfigurationIssues(state, operations)
    : [];
  const blockers = issues.filter((issue) => ["MISSING_CAPABILITY", "MISSING_OPERATOR", "MISSING_TOOL_CHANGE_CAPABILITY", "MISSING_TOOL_CHANGE_OPERATOR"].includes(issue.code));
  if (blockers.length) {
    const resolved = await showPlanningBlockers(job, blockers);
    if (!resolved) {
      options.onCancel?.();
      if (typeof planningPerfMeasure === "function") planningPerfMeasure("preparation", perfMark);
      return false;
    }
  }

  const refreshedIssues = window.PlannerCore?.planningConfigurationIssues
    ? window.PlannerCore.planningConfigurationIssues(state, operations)
    : [];
  const requirements = buildPlanningRequirements(refreshedIssues, operations);
  const commercial = commercialPlanningRequirement(job, { alwaysPlanningType: options.forceConfirm === true });
  const hasRequiredGaps = requirements.some((item) => ["MISSING_MACHINE", "MISSING_TOOL", "MISSING_SUBCONTRACT_TYPE", "MISSING_SUBCONTRACT_DAYS"]
    .some((code) => item.codes.has(code))) || commercial.needsType || commercial.needsPlanningType || commercial.needsManualPrice;
  if (options.reuseConfirmed === true && window.PlanningWorkflowCore.canReusePlanningPreparation(state, job.ot, hasRequiredGaps)) {
    if (typeof planningPerfMeasure === "function") planningPerfMeasure("preparation", perfMark);
    return true;
  }
  const signature = planningPreparationSignature(job, operations, commercial);
  if (options.reuseConfirmed === true && !hasRequiredGaps) {
    Object.assign(state, window.PlanningWorkflowCore.markPlanningPrepared(state, job.ot, signature));
    if (typeof planningPerfMeasure === "function") planningPerfMeasure("preparation", perfMark);
    return true;
  }
  if (!options.forceConfirm && !window.PlanningWorkflowCore.needsPlanningPreparation(state, job.ot, signature)) {
    if (typeof planningPerfMeasure === "function") planningPerfMeasure("preparation", perfMark);
    return true;
  }
  const onlyOptionalKit = requirements.length > 0 && requirements.every((item) => item.codes.size === 1 && item.codes.has("OPTIONAL_KIT"));
  const hasPreparationOperation = operations.some((op) => isSubcontractAppOperation(op) || isBendingAppOperation(op));
  const mustConfirmPlanning = hasPreparationOperation || (!onlyOptionalKit && requirements.length > 0) || commercial.needsType || commercial.needsPlanningType || commercial.needsManualPrice;
  if (!mustConfirmPlanning) {
    Object.assign(state, window.PlanningWorkflowCore.markPlanningPrepared(state, job.ot, signature));
    if (typeof planningPerfMeasure === "function") planningPerfMeasure("preparation", perfMark);
    return true;
  }
  // RULE-OT-056 — diagnostico temporal: con window.PLANNING_REASK_DIAG === true registra por OT
  // re-pedida que gaps tiene y que componente de la firma difiere (deriva por datos comerciales
  // compartidos vs perdida de captura). NO cambia el flujo.
  if (typeof window !== "undefined" && window.PLANNING_REASK_DIAG === true) {
    const gapCodes = [...new Set(requirements.flatMap((item) => [...(item.codes || [])]))];
    const diag = {
      ot: String(job?.ot || ""),
      gapCodes,
      commercial: {
        needsType: commercial.needsType === true,
        needsPlanningType: commercial.needsPlanningType === true,
        needsManualPrice: commercial.needsManualPrice === true,
      },
      signatureDiff: planningSignatureDiff(state.preparedPlanningByOt?.[job?.ot], signature),
    };
    if (typeof console !== "undefined" && typeof console.log === "function") {
      console.log("[PLANNING-REASK]", JSON.stringify(diag));
    }
    window.__planningReaskDiag = [...(window.__planningReaskDiag || []), diag];
  }
  const values = await showPlanningRequirements(planningJob, requirements, commercial);
  if (!values) {
    options.onCancel?.();
    if (typeof planningPerfMeasure === "function") planningPerfMeasure("preparation", perfMark);
    return false;
  }

  applyPlanningRequirements(requirements, values, operations);
  applyCommercialPlanningRequirement(job, values, commercial);
  assignPlanningOperators(operations);
  Object.assign(state, window.PlanningWorkflowCore.markPlanningPrepared(
    state, job.ot, planningPreparationSignature(job, operations, commercialPlanningRequirement(job))
  ));
  // RULE-OT-060: la captura del dialogo POR OT se guarda al confirmar, no solo al final de
  // "Generar plan". Antes, si la generacion abortaba o fallaba, la maquina/tipo capturados
  // se quedaban solo en memoria y al recargar la OT los volvia a pedir.
  if (typeof persistPlanningConfigurationChanges === "function") persistPlanningConfigurationChanges();
  if (typeof invalidatePriorityJobsCache === "function") invalidatePriorityJobsCache();
  if (typeof planningPerfMeasure === "function") planningPerfMeasure("preparation", perfMark);
  return true;
}

function confirmarRetiroManualDeOT(ot, job, completadas) {
  const advertencias = [];
  if (job?.programmed) advertencias.push("operaciones programadas cuya programacion se perdera");
  if (completadas) advertencias.push("operaciones completadas que quedaran fuera del plan");
  if (!advertencias.length) return true;
  const mensaje = `La OT ${ot} tiene ${advertencias.join(" y ")}. Aun asi, desea moverla a backlog?`;
  if (!window.confirm(mensaje)) {
    showToast(`La OT ${ot} no se movio a backlog`);
    return false;
  }
  return true;
}

function showPlanningPreparationLoading(ot) {
  openPlanningDialog({
    title: planningPreparationTitle(typeof ot === "object" ? ot : { ot }),
    summary: "Cargando operaciones y requisitos de NetSuite...",
    body: `<div class="planning-loading" role="status" aria-live="polite">
      <strong>Preparando la informacion de la OT.</strong>
      <span>El formulario se abrira automaticamente en cuanto terminen las validaciones.</span>
    </div>`,
    confirmLabel: "Cargando",
    cancelVisible: true,
    setup: () => {
      els.planningDialogConfirm.disabled = true;
    },
  });
}

function setGanttView(view) {
  state.ganttView = window.PlanningWorkflowCore.normalizeGanttView(view);
  invalidateGanttGroupsCache();
  renderGantt();
  renderGanttViewSelection();
  renderGanttDisplayControls();
  saveState("ui");
  showToast(ganttViewMessage(state.ganttView));
}

function renderGanttViewSelection() {
  document.querySelectorAll(".segmented button").forEach((button) => {
    const active = window.PlanningWorkflowCore.isActiveGanttView(state.ganttView, button.dataset.view);
    button.classList.toggle("segmented-active", active);
    button.setAttribute("aria-selected", String(active));
  });
}

function planningPreparationSignature(job, operations, commercial) {
  const productive = operations || [];
  return window.PlanningWorkflowCore.planningPreparationSignature({
    ot: job?.ot || "",
    machine: productive.map((op) => op.maquina || "").join("|"),
    tool: productive.map((op) => op.herramental || "").join("|"),
    additionalTools: productive.flatMap((op) => additionalToolListValue(op.additionalHerramentales)),
    kit: productive.map((op) => op.kitHerramental || "").join("|"),
    kitPending: productive.some((op) => op.kitPending === true),
    subcontractType: productive.map((op) => op.subcontractType || "").join("|"),
    subcontractDays: Math.max(0, ...productive.map((op) => Number(op.subcontractDays || 0))),
    commercialType: commercial?.currentType || "",
    planningType: commercial?.currentPlanningType || "",
    operationVersion: productive.map((op) => [op.id, op.secuencia, op.ct, op.tipoInsercion].join("|")).join(";")
  });
}

// Diagnostico temporal RULE-OT-056: lista los componentes de la firma de preparacion que difieren
// entre lo almacenado y lo vigente, para distinguir derivas por datos comerciales compartidos de
// perdidas de captura. Solo se usa con window.PLANNING_REASK_DIAG === true.
function planningSignatureDiff(stored, current) {
  try {
    const left = JSON.parse(String(stored || "{}"));
    const right = JSON.parse(String(current || "{}"));
    const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
    return [...keys].filter((key) => JSON.stringify(left[key]) !== JSON.stringify(right[key]));
  } catch (_error) {
    return ["signature-unparseable"];
  }
}

function maxOperationPriceSignalForOt(ot) {
  const key = materialOtKey(ot);
  let best = 0;
  for (const op of state.operations || []) {
    if (materialOtKey(op.ot) !== key) continue;
    for (const value of [op.unitPrice, op.amount]) {
      const number = Number(value);
      if (Number.isFinite(number) && number > best) best = number;
    }
  }
  return best;
}

// Un COMPONENTE es una pieza que se compra, no un articulo que la planta vende: no tiene
// precio de venta y no debe valorarse. Antes el dialogo de "preparar trabajo" le exigia un
// precio unitario de al menos $1.00 para poder continuar, y como no habia de donde sacarlo
// se terminaba capturando 1.00 a mano, que es un numero inventado que despues entra al
// maximo del reporte (RULE-REP-022).
const COMPONENT_COMMERCIAL_TYPE = "COMPONENTE";

function isComponentCommercialType(value) {
  // No se usa normalizeStatus porque con un valor falso devuelve "PLAN", y comparar contra
  // "PLAN" para decidir si algo es COMPONENTE es una trampa silenciosa.
  const text = String(value === undefined || value === null ? "" : value)
    .trim().toUpperCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  return text === COMPONENT_COMMERCIAL_TYPE;
}

function commercialPlanningRequirement(job, options = {}) {
  const configuration = articleConfigurationValue(job.parte);
  // RULE-OT-056: lo que la persona confirmo en el dialogo de preparacion queda capturado POR OT
  // (jobType/planningType/manualUnitPrice/commercialCapturedAt en otConfigurations[ot]) y manda
  // sobre el config del articulo. El config del articulo es COMPARTIDO por todas las OTs del mismo
  // PARTE y cualquier re-captura lo sobrescribe, lo que hacia "derivar" la firma de OTs capturadas
  // antes y volvia a pedir en GENERAR detalles ya confirmados. El articulo sigue siendo la fuente
  // del reporte/catalogo; la captura por OT es lo que la persona confirmo para ESA OT.
  const otConfiguration = otCommercialConfigurationFor(job.ot);
  const capturedCommercial = Boolean(otConfiguration?.commercialCapturedAt);
  const invoicePrice = invoiceUnitPriceForOt(job.ot);
  const manualPrice = Math.max(0, Number(
    capturedCommercial ? (otConfiguration.manualUnitPrice ?? 0) : (configuration.manualUnitPrice || 0)
  ));
  const operationPrice = maxOperationPriceSignalForOt(job.ot);
  const planningType = String(
    (capturedCommercial ? otConfiguration.planningType : "") || configuration.planningType || configuration.tipoTrabajo || ""
  ).trim().toUpperCase();
  // El tipo comercial que manda es el guardado o el que el usuario acaba de elegir en este
  // mismo dialogo (options.commercialType), para que elegir COMPONENTE esconda el precio de
  // entrada y no despues de confirmar.
  const commercialType = String(
    options.commercialType || (capturedCommercial ? otConfiguration.jobType : "") || configuration.jobType || ""
  ).trim().toUpperCase();
  return {
    currentType: commercialType,
    isComponent: isComponentCommercialType(commercialType),
    currentPlanningType: planningType,
    invoicePrice,
    manualPrice,
    operationPrice,
    pendingPieces: pendingPiecesForWorkOrder(workOrderForOt(job.ot)),
    needsType: !commercialType,
    needsPlanningType: options.alwaysPlanningType === true || !planningType,
    // Un COMPONENTE nunca pide precio, tenga o no precio de venta: no se valora. Una OT que ya
    // paso por el dialogo de preparacion (commercialCapturedAt) tiene el precio CONFIRMADO por la
    // persona, incluido 0/vacio: no se vuelve a pedir en el mismo estado (RULE-OT-056).
    needsManualPrice: !isComponentCommercialType(commercialType)
      && !(invoicePrice > 0) && !(manualPrice > 0) && !(operationPrice >= 1)
      && !capturedCommercial,
  };
}

function applyCommercialPlanningRequirement(job, values, commercial) {
  const configuration = articleConfigurationFor(job?.parte);
  const selectedType = String(values.ot_job_type || commercial.currentType || configuration.jobType || "").trim().toUpperCase();
  const selectedPlanningType = String(values.ot_planning_type || commercial.currentPlanningType || configuration.planningType || suggestedPlanningTypeForJob(job) || "NORMAL").trim().toUpperCase();
  if (selectedType) configuration.jobType = selectedType;
  if (selectedPlanningType) configuration.planningType = selectedPlanningType;
  // Un COMPONENTE no se valora: no se escribe precio unitario, ni siquiera el que ya estaba
  // (RULE-REP-022). No se borra el valor previo porque borrar datos es decision de la
  // persona, no un efecto secundario de preparar una OT; lo que no debe pasar es que el
  // dialogo lo vuelva a escribir. MEDIDO el 2026-09-26: de los 9 COMPONENTE con
  // PRECIO_MANUAL, 4 eran el piso de $1.00 forzado y 5 coincidian EXACTAMENTE con
  // max(ultima venta, promedio) del sync, o sea que tambien los habia dejado el ratchet
  // viejo de RULE-REP-021. Ninguno lo escribio una persona. La lista, con el origen de cada
  // numero, la da scripts/diagnosticos/LISTA_PRECIOS_COMPONENTE.gs; la limpieza es a mano.
  if (!(commercial.invoicePrice > 0) && !isComponentCommercialType(selectedType)) {
    const manualPrice = Number(values.ot_manual_price || commercial.manualPrice || 0);
    if (manualPrice >= 0) configuration.manualUnitPrice = manualPrice;
  }
  configuration.updatedAt = new Date().toISOString();
  // RULE-OT-056: captura comercial POR OT. El config del articulo es compartido y cualquier
  // re-captura de otra OT del mismo PARTE sobrescribe valores que la firma de OTs anteriores
  // embebe, volviendo a pedir sus datos en generar. Se guarda una copia por OT de lo que la
  // persona confirmo (tipo, planeacion, precio y el instante de captura) y se anota la edicion
  // local para que un conflicto de guardado la re-aplique igual que el resto de la config de la
  // OT (RULE-GOV-013). commercialPlanningRequirement la lee primero.
  const otConfiguration = otConfigurationFor(job?.ot);
  otConfiguration.jobType = configuration.jobType || "";
  otConfiguration.planningType = configuration.planningType || "";
  otConfiguration.manualUnitPrice = Number(configuration.manualUnitPrice || 0);
  otConfiguration.commercialCapturedAt = otConfiguration.commercialCapturedAt || new Date().toISOString();
  otConfiguration.updatedAt = new Date().toISOString();
  rememberLocalOtConfigurationEdit(job?.ot);
}

function buildPlanningRequirements(issues, operations) {
  const byOperation = new Map(operations.map((op) => [op.id, op]));
  const grouped = new Map();
  for (const issue of issues) {
    if (!["MISSING_MACHINE", "MISSING_TOOL", "MISSING_SUBCONTRACT_TYPE", "MISSING_SUBCONTRACT_DAYS"].includes(issue.code)) continue;
    const op = byOperation.get(issue.operationId);
    if (!op) continue;
    const requirement = grouped.get(op.id) || { op, codes: new Set() };
    requirement.codes.add(issue.code);
    grouped.set(op.id, requirement);
  }
  for (const op of operations) {
    const requirement = grouped.get(op.id) || { op, codes: new Set() };
    if (window.PlannerCore?.isBendingOperation?.(op)) {
      if (!String(op.maquina || "").trim() || op.maquina === "SIN_MAQUINA") {
        requirement.codes.add("MISSING_MACHINE");
      }
      requirement.codes.add("OT_TOOL");
      requirement.codes.add("OPTIONAL_KIT");
    }
    if (isSubcontractAppOperation(op)) requirement.codes.add("OT_SUBCONTRACT");
    if (requirement.codes.size) grouped.set(op.id, requirement);
  }
  return [...grouped.values()].map((item, index) => ({ ...item, index }));
}

async function showPlanningBlockers(job, blockers) {
  const requirements = capabilityOperatorRequirements(blockers);
  const toolChange = blockers.some((issue) =>
    issue.code === "MISSING_TOOL_CHANGE_CAPABILITY" || issue.code === "MISSING_TOOL_CHANGE_OPERATOR"
  );
  if (!requirements.length && !toolChange) return false;
  const confirmed = await openPlanningDialog({
    title: `Completar operadores para OT ${job.ot}`,
    summary: "Selecciona al menos un operador por habilidad. Se guarda en la matriz de capacidad y no se volvera a pedir.",
    body: planningOperatorSelectionMarkup(requirements, { toolChange }),
    confirmLabel: "Guardar y continuar",
    cancelVisible: true,
    submit: () => {
      const missing = buildOperatorMissing(requirements, toolChange, els.planningDialogForm);
      if (missing.length) {
        showToast(missing.join(" | "), 9000);
        return false;
      }
      checkpointState();
      applyPlanningOperatorSelectionsFromForm(els.planningDialogForm, requirements, { toolChange });
      persistPlanningConfigurationChanges();
      return true;
    },
  });
  return confirmed === true;
}

function capabilityOperatorRequirements(issues) {
  const byKey = new Map();
  for (const issue of issues || []) {
    if (issue.code !== "MISSING_CAPABILITY" && issue.code !== "MISSING_OPERATOR") continue;
    const capability = issue.capability || capabilityFromOperation(findOperation(issue.operationId) || {});
    if (!capability?.key || capability.key === TOOL_CHANGE_CAPABILITY.key) continue;
    if (!byKey.has(capability.key)) {
      byKey.set(capability.key, { key: capability.key, ct: String(capability.ct || "").trim(), label: String(capability.label || capability.name || "OPERACION").trim(), codes: new Set() });
    }
    byKey.get(capability.key).codes.add(issue.code);
  }
  return [...byKey.values()].map((item) => ({ ...item, codes: [...item.codes] }));
}

function operatorFieldFor(capabilityKey) {
  return `g_op_${capabilityKey}`;
}

function newOperatorFieldFor(capabilityKey) {
  return `g_new_op_${capabilityKey}`;
}

function selectedFormValues(form, name) {
  const values = new FormData(form).getAll(name);
  return Array.from(values).map((value) => String(value || "").trim()).filter(Boolean);
}

function planningOperatorSelectionMarkup(requirements, options = {}) {
  const capabilities = (requirements || []).map((capability) => ({
    key: capability.key,
    ct: String(capability.ct || "").trim(),
    label: String(capability.label || capability.name || "OPERACION").trim(),
  }));
  if (options.toolChange) {
    capabilities.push({ key: TOOL_CHANGE_CAPABILITY.key, ct: TOOL_CHANGE_CAPABILITY.ct, label: TOOL_CHANGE_CAPABILITY.label });
  }
  return capabilities.map((capability) => {
    const current = hasMatrixKey(capability.key) ? (state.matrix[capability.key] || []) : [];
    const operatorOptions = [...(state.operators || [])]
      .sort((a, b) => a.localeCompare(b, "es", { numeric: true }))
      .map((operator) => `<label class="planning-operator-option"><input type="checkbox" name="${escapeHtml(operatorFieldFor(capability.key))}" value="${escapeHtml(operator)}"${current.includes(operator) ? " checked" : ""}> ${escapeHtml(operator)}</label>`)
      .join("") || `<p class="planning-inline-warning">No hay operadores registrados; escribe uno en el campo de abajo.</p>`;
    return `<section class="planning-requirement">
      <div class="planning-requirement-title"><strong>${escapeHtml(capability.label)}</strong><span>CT ${escapeHtml(capability.ct || "-")}</span></div>
      <div class="planning-requirement-fields">
        <div class="planning-operator-grid">${operatorOptions}</div>
        <label>Operador nuevo (opcional)<input type="text" name="${escapeHtml(newOperatorFieldFor(capability.key))}" placeholder="Nombre del operador" autocomplete="off"></label>
      </div>
    </section>`;
  }).join("");
}

function buildOperatorMissing(requirements, toolChange, form) {
  const capabilities = (requirements || []).map((capability) => ({
    key: capability.key,
    label: String(capability.label || capability.name || "OPERACION").trim(),
  }));
  if (toolChange) capabilities.push({ key: TOOL_CHANGE_CAPABILITY.key, label: TOOL_CHANGE_CAPABILITY.label });
  const missing = [];
  for (const capability of capabilities) {
    const selected = selectedFormValues(form, operatorFieldFor(capability.key));
    const newName = String(form.elements.namedItem(newOperatorFieldFor(capability.key))?.value || "").trim();
    if (!selected.length && !newName) missing.push(`Selecciona al menos un operador para ${capability.label}`);
  }
  return missing;
}

function applyPlanningOperatorSelectionsFromForm(form, requirements, options = {}) {
  const entries = (requirements || []).map((capability) => ({
    capability,
    operators: selectedFormValues(form, operatorFieldFor(capability.key)),
  }));
  if (options.toolChange) {
    entries.push({
      capability: TOOL_CHANGE_CAPABILITY,
      operators: selectedFormValues(form, operatorFieldFor(TOOL_CHANGE_CAPABILITY.key)),
    });
  }
  let addedOperators = 0;
  for (const entry of entries) {
    const newName = String(form.elements.namedItem(newOperatorFieldFor(entry.capability.key))?.value || "").trim();
    const operators = [...(entry.operators || [])];
    if (newName && !operators.includes(newName)) operators.push(newName);
    const filtered = operators.filter((name) => normalizeStatus(name) !== "SIN_OPERADOR");
    if (!filtered.length) continue;
    for (const name of filtered) {
      if (!state.operators.includes(name)) {
        state.operators.push(name);
        if (state.operatorPerformance) state.operatorPerformance[name] = 100;
        addedOperators += 1;
        rememberLocalCapabilityConfigEdit();
      }
    }
    enableOperatorsForCapability(entry.capability, filtered);
  }
  if (addedOperators) showToast(`${addedOperators} operador(es) nuevo(s) agregado(s) a la matriz de habilidades`, 6000);
}

function enableOperatorsForCapability(capability, operators) {
  const selected = uniq((operators || []).filter((name) => normalizeStatus(name) !== "SIN_OPERADOR"));
  if (!selected.length || !capability?.key) return;
  if (!Array.isArray(state.configuredCapabilities)) state.configuredCapabilities = [];
  if (!state.configuredCapabilities.includes(capability.key)) state.configuredCapabilities.push(capability.key);
  state.hiddenCapabilities = (state.hiddenCapabilities || []).filter((key) => key !== capability.key);
  if (Array.isArray(state.cts) && capability.ct && !state.cts.includes(capability.ct)) state.cts.push(capability.ct);
  if (!Array.isArray(state.matrix[capability.key])) state.matrix[capability.key] = [];
  for (const name of selected) {
    if (!state.matrix[capability.key].includes(name)) state.matrix[capability.key].push(name);
  }
rememberLocalCapabilityConfigEdit();
  assignPlanningOperators(state.operations.filter((op) => capabilityFromOperation(op).key === capability.key));
  if (typeof invalidateCurrentPlanOperationsCache === "function") invalidateCurrentPlanOperationsCache();
}

function persistPlanningConfigurationChanges() {
  if (typeof invalidatePriorityJobsCache === "function") invalidatePriorityJobsCache();
  saveState("catalogs");
}

function groupPlanConfigurationGaps(issues, operations) {
  const machines = new Map();
  const tools = new Map();
  const subcontracts = new Map();
  for (const issue of issues || []) {
    const op = findOperation(issue.operationId);
    if (!op) continue;
    if (issue.code === "MISSING_MACHINE") {
      const list = machines.get(op.ot) || [];
      list.push(op);
      machines.set(op.ot, list);
    } else if (issue.code === "MISSING_TOOL") {
      const list = tools.get(op.ot) || [];
      list.push(op);
      tools.set(op.ot, list);
    } else if (issue.code === "MISSING_SUBCONTRACT_TYPE" || issue.code === "MISSING_SUBCONTRACT_DAYS") {
      const list = subcontracts.get(op.ot) || [];
      list.push(op);
      subcontracts.set(op.ot, list);
    }
  }
  return {
    machines: [...machines.entries()].map(([ot, ops]) => ({ ot, ops })),
    tools: [...tools.entries()].map(([ot, ops]) => ({ ot, ops })),
    subcontracts: [...subcontracts.entries()].map(([ot, ops]) => ({ ot, ops })),
    operators: capabilityOperatorRequirements(issues),
    toolChange: (issues || []).some((issue) =>
      issue.code === "MISSING_TOOL_CHANGE_CAPABILITY" || issue.code === "MISSING_TOOL_CHANGE_OPERATOR"
    ),
  };
}

function buildPlanConfigurationBody(gaps) {
  const sections = [];
  for (const { ot, ops } of gaps.machines) {
    const compatible = compatibleMachineOptionsForOps(ops);
    const configuration = otConfigurationFor(ot);
    const toolRequired = gaps.tools.some((item) => item.ot === ot);
    const currentTool = cleanToolValue(configuration.herramental) || cleanToolValue(ops[0]?.herramental) || cleanToolValue(toolCatalogForAppOperation(ops[0])?.herramental);
    sections.push(`<section class="planning-requirement">
      <div class="planning-requirement-title"><strong>OT ${escapeHtml(ot)} - doblez</strong></div>
      <div class="planning-requirement-fields">
        <label>Maquina de la OT
          <select name="g_machine_${escapeHtml(ot)}" required>
            <option value="">${compatible.length ? "Selecciona una maquina" : "No hay maquinas configuradas"}</option>
            ${compatible.map((machine) => `<option value="${escapeHtml(machine)}">${escapeHtml(machine)}</option>`).join("")}
          </select>
        </label>${compatible.length ? "" : `<p class="planning-inline-warning">Registra una maquina en Catalogos para poder programar esta OT.</p>`}
        ${toolRequired ? `<label>Herramental requerido${planningCatalogSelectMarkup(`g_tool_${ot}`, "herramental", currentTool, { required: true, emptyLabel: "Selecciona un herramental", customPlaceholder: "Nombre del nuevo herramental" })}</label>` : ""}
      </div>
    </section>`);
  }
  for (const { ot, ops } of gaps.subcontracts) {
    const op = ops[0];
    const types = subcontractTypesForPart(op.parte);
    const configuration = otConfigurationFor(ot);
    const currentType = String(configuration.subcontractType || configuration.tipoSubcontrato || op.subcontractType || "").trim();
    const currentDays = Number(configuration.subcontractDays || configuration.diasSubcontrato || op.subcontractDays || 0);
    const typeField = types.length
      ? `<select name="g_subcontract_type_${escapeHtml(ot)}" data-subcontract-select="${escapeHtml(String(ot))}" data-part="${escapeHtml(op.parte)}" required>
           <option value="">Selecciona un tipo</option>
           ${types.map((item) => `<option value="${escapeHtml(item.name)}"${normalizeStatus(item.name) === normalizeStatus(currentType) ? " selected" : ""}>${escapeHtml(item.name)}</option>`).join("")}
         </select>`
      : `<input name="g_subcontract_type_${escapeHtml(ot)}" type="text" value="${escapeHtml(currentType)}" placeholder="Tipo de subcontrato" required>`;
    sections.push(`<section class="planning-requirement">
      <div class="planning-requirement-title"><strong>OT ${escapeHtml(ot)} - subcontrato</strong></div>
      <div class="planning-requirement-fields">
        <label>Tipo de subcontrato${typeField}</label>
        <label>Dias habiles<input name="g_subcontract_days_${escapeHtml(ot)}" data-subcontract-days="${escapeHtml(String(ot))}" type="number" min="1" max="90" step="1" value="${escapeHtml(currentDays || "")}" required></label>
      </div>
    </section>`);
  }
  sections.push(planningOperatorSelectionMarkup(gaps.operators, { toolChange: gaps.toolChange }));
  const setup = () => {
    els.planningDialogBody.querySelectorAll("[data-catalog-select]").forEach((select) => {
      select.addEventListener("change", () => updatePlanningCatalogSelect(select));
      updatePlanningCatalogSelect(select);
    });
    els.planningDialogBody.querySelectorAll("[data-subcontract-select]").forEach((select) => {
      select.addEventListener("change", () => {
        const input = els.planningDialogBody.querySelector(`[data-subcontract-days="${select.dataset.subcontractSelect}"]`);
        const catalogItem = select.dataset.part ? subcontractCatalogForSelection(select.dataset.part, select.value) : null;
        if (input && catalogItem) input.value = String(Math.max(1, Number(catalogItem.days) || 1));
      });
    });
  };
  return { body: sections.join(""), setup };
}

function buildPlanConfigurationMissing(gaps, form) {
  return buildOperatorMissing(gaps.operators, gaps.toolChange, form);
}

function applyPlanConfigurationSelectionsFromForm(form, gaps) {
  const fd = new FormData(form);
  const read = (name) => String(fd.get(name) || "").trim();
  const readCatalog = (name) => cleanToolValue(fd.get(name) === CUSTOM_CATALOG_VALUE ? fd.get(`${name}_custom`) : fd.get(name));
  for (const { ot } of gaps.machines) {
    const machine = read(`g_machine_${ot}`).toUpperCase();
    if (machine) applyMachineToJob(ot, machine);
  }
  for (const { ot } of gaps.tools) {
    const tool = readCatalog(`g_tool_${ot}`);
    if (tool) applyToolToJob(ot, tool, []);
  }
  for (const { ot } of gaps.subcontracts) {
    const type = read(`g_subcontract_type_${ot}`);
    const days = Number(fd.get(`g_subcontract_days_${ot}`) || 0);
    if (type && days > 0) applySubcontractToJob(ot, type, days);
  }
  applyPlanningOperatorSelectionsFromForm(form, gaps.operators, { toolChange: gaps.toolChange });
}

async function ensurePlanConfigurationCollected(ots) {
  const scopedOts = new Set((ots || []).map(normalizeStatus).filter(Boolean));
  const executionTime = new Date();
  const operations = currentPlanOperations().filter((op) =>
    isJobSelected(op.ot) &&
    (!scopedOts.size || scopedOts.has(normalizeStatus(op.ot))) &&
    !isPlanCompletedOperation(op) &&
    !isJobLocked(op.ot) &&
    !shouldAutoFreezeOperation(op, executionTime) &&
    op.tipoInsercion !== "CAMBIO_HERRAMENTAL"
  );
  if (!operations.length) return true;
  let issues = window.PlannerCore?.planningConfigurationIssues
    ? window.PlannerCore.planningConfigurationIssues(state, operations)
    : [];
  for (const op of operations) {
    if (!isSubcontractAppOperation(op)) continue;
    const capability = capabilityFromOperation(op);
    const configuration = state.otConfigurations?.[String(op.ot || "").trim()] || {};
    const effectiveSubcontractType = String(configuration.subcontractType || configuration.tipoSubcontrato || op.subcontractType || "").trim();
    const effectiveSubcontractDays = Number(configuration.subcontractDays || configuration.diasSubcontrato || subcontractDaysForAppOperation(op).days || op.subcontractDays || 0);
    if (!effectiveSubcontractType) {
      issues.push({ code: "MISSING_SUBCONTRACT_TYPE", operationId: op.id, ot: op.ot, sequence: op.secuencia, capability });
      continue;
    }
    if (effectiveSubcontractDays <= 0) {
      issues.push({ code: "MISSING_SUBCONTRACT_DAYS", operationId: op.id, ot: op.ot, sequence: op.secuencia, capability });
    }
  }
  if (!issues.length) return true;
  const gaps = groupPlanConfigurationGaps(issues, operations);
  if (!gaps.machines.length && !gaps.subcontracts.length && !gaps.operators.length && !gaps.toolChange) return true;
  const { body, setup } = buildPlanConfigurationBody(gaps);
  const confirmed = await openPlanningDialog({
    title: "Completar configuracion del plan",
    summary: "Faltan datos obligatorios para programar. Completa las secciones; se guardan y no se volveran a pedir.",
    body,
    confirmLabel: "Guardar y programar",
    cancelVisible: true,
    setup,
    submit: () => {
      const missing = buildPlanConfigurationMissing(gaps, els.planningDialogForm);
      if (missing.length) {
        showToast(missing.join(" | "), 9000);
        return false;
      }
      checkpointState();
      applyPlanConfigurationSelectionsFromForm(els.planningDialogForm, gaps);
      persistPlanningConfigurationChanges();
      return true;
    },
  });
  return confirmed === true;
}

function planningCatalogSelectMarkup(name, field, currentValue, options = {}) {
  const values = toolCatalogValues(field, currentValue);
  const attributes = options.attributes || "";
  return `<select name="${escapeHtml(name)}" data-catalog-select="${escapeHtml(name)}"${options.required ? " required" : ""}${attributes}>${catalogSelectOptions(values, currentValue, options.emptyLabel || "Selecciona")}</select>
    <input name="${escapeHtml(name)}_custom" data-catalog-custom="${escapeHtml(name)}" type="text" placeholder="${escapeHtml(options.customPlaceholder || "Nombre nuevo")}" hidden disabled>`;
}

function updatePlanningCatalogSelect(select) {
  const input = els.planningDialogBody.querySelector(`[data-catalog-custom="${select.dataset.catalogSelect}"]`);
  if (!input) return;
  const custom = !select.disabled && select.value === CUSTOM_CATALOG_VALUE;
  input.hidden = !custom;
  input.disabled = !custom;
  input.required = custom;
  if (!custom) input.value = "";
}

function planningCatalogValue(values, name) {
  return cleanToolValue(values[name] === CUSTOM_CATALOG_VALUE ? values[`${name}_custom`] : values[name]);
}

async function showPlanningRequirements(job, requirements, commercial = commercialPlanningRequirement(job)) {
  const bendingRequirements = requirements.filter((item) => item.codes.has("MISSING_MACHINE"));
  const bendingOps = job.ops.filter(isBendingAppOperation);
  const compatibleMachines = compatibleMachineOptionsForOps(bendingOps);
  const configuration = otConfigurationFor(job.ot);
  // RULE-OT-060: la maquina ya capturada para la OT debe venir SELECCIONADA; antes el
  // select se armaba sin `selected` y el dialogo la mostraba vacia aunque estuviera guardada.
  const storedMachine = normalizeMachineValue(
    configuration.machine || bendingOps.map((op) => normalizeMachineValue(op.maquina, op)).find(Boolean) || "",
    bendingOps[0]
  );
  const machineChoices = uniq([...compatibleMachines, ...(storedMachine ? [storedMachine] : [])]);
  const firstMaterial = materialsForOt(job.ot)[0];
  const materialLabel = firstMaterial
    ? [firstMaterial.component, firstMaterial.description].filter(Boolean).join(" - ")
    : "Sin materia prima registrada";
  const materialField = `<section class="planning-requirement planning-requirement-material">
    <div class="planning-requirement-title"><strong>Materia prima base</strong></div>
    <div class="planning-requirement-fields">
      <label>Primer MP<input type="text" value="${escapeHtml(materialLabel)}" readonly></label>
    </div>
  </section>`;
  const needsOtKit = requirements.some((item) => item.codes.has("OPTIONAL_KIT"));
  const needsSubcontract = requirements.some((item) => item.codes.has("MISSING_SUBCONTRACT_TYPE") || item.codes.has("MISSING_SUBCONTRACT_DAYS") || item.codes.has("OT_SUBCONTRACT"));
  const registeredSubcontract = subcontractRegistrationForJob(job.ot, job.ops);
  const subcontractRequirement = requirements.find((item) => item.codes.has("MISSING_SUBCONTRACT_TYPE") || item.codes.has("MISSING_SUBCONTRACT_DAYS") || item.codes.has("OT_SUBCONTRACT"));
  const subcontractCatalog = subcontractRequirement ? subcontractCatalogForAppOperation(subcontractRequirement.op) : null;
  const currentSubcontractType = configuration.subcontractType || registeredSubcontract?.name || subcontractCatalog?.name || "";
  const currentSubcontractDays = Number(configuration.subcontractDays || registeredSubcontract?.days || subcontractCatalog?.days || 0);
  const currentKit = cleanToolValue(configuration.kitHerramental) || getOtKitValue(job.ops) || requirements.map((item) => cleanToolValue(toolCatalogForAppOperation(item.op)?.kitHerramental)).find(Boolean) || "";
  const currentPlanningType = commercial.currentPlanningType || suggestedPlanningTypeForJob(job) || "NORMAL";
  const planningTypeOptions = DEFAULT_PLANNING_TYPES
    .map((type) => `<option value="${escapeHtml(type)}"${type === currentPlanningType ? " selected" : ""}>${escapeHtml(type)}</option>`)
    .join("");
  const typeOptions = state.otTypes
    .filter((item) => item.active !== false || normalizeStatus(item.name) === normalizeStatus(commercial.currentType))
    .map((item) => `<option value="${escapeHtml(item.name)}"${normalizeStatus(item.name) === normalizeStatus(commercial.currentType) ? " selected" : ""}>${escapeHtml(item.name)}</option>`)
    .join("");
  const planningTypeField = commercial.needsPlanningType
    ? `<label>Tipo de trabajo<select name="ot_planning_type" required><option value="">Selecciona normal, prototipo o expeditado</option>${planningTypeOptions}</select></label>`
    : `<label>Tipo de trabajo<input type="text" value="${escapeHtml(commercial.currentPlanningType || currentPlanningType || "")}" readonly></label>`;
  const jobTypeField = commercial.needsType
    ? `<label>Tipo comercial<select name="ot_job_type" required><option value="">Selecciona el tipo comercial</option>${typeOptions}</select></label>`
    : `<label>Tipo comercial<input type="text" value="${escapeHtml(commercial.currentType || "")}" readonly></label>`;
  const priceField = commercial.needsManualPrice
    ? `<label class="planning-price-field">Precio unitario temporal<input name="ot_manual_price" type="number" min="0" step="0.01" value="${escapeHtml(commercial.manualPrice > 0 ? commercial.manualPrice : "")}"><small>Sin precio de venta registrado; captura uno temporal o dejalo en 0</small></label>`
    : "";
  const commercialFields = commercial.needsType || commercial.needsPlanningType || commercial.needsManualPrice ? `<section class="planning-requirement planning-requirement-commercial">
    <div class="planning-requirement-title"><strong>Clasificacion y valor del articulo</strong><span>Obligatorio antes de programar</span></div>
    <div class="planning-requirement-fields">
      ${planningTypeField}
      ${jobTypeField}
      ${priceField}
    </div>
  </section>` : "";
  const machineField = bendingOps.length ? `<label>Maquina de la OT
    <select name="ot_machine" required>
      <option value="">${machineChoices.length ? "Selecciona una maquina" : "No hay maquinas configuradas"}</option>
      ${machineChoices.map((machine) => `<option value="${escapeHtml(machine)}"${normalizeStatus(machine) === normalizeStatus(storedMachine) ? " selected" : ""}>${escapeHtml(machine)}</option>`).join("")}
    </select>
  </label>${machineChoices.length ? "" : `<p class="planning-inline-warning">Registra una maquina en Catalogos para poder guardar esta OT.</p>`}` : "";
  const subcontractTypes = subcontractTypesForPart(job.parte);
  const subcontractTypeField = subcontractTypes.length
    ? `<select name="ot_subcontract_type" data-subcontract-select="ot" required>
         <option value="">Selecciona un tipo</option>
         ${subcontractTypes.map((item) => `<option value="${escapeHtml(item.name)}"${normalizeStatus(item.name) === normalizeStatus(currentSubcontractType) ? " selected" : ""}>${escapeHtml(item.name)}</option>`).join("")}
       </select>`
    : `<input name="ot_subcontract_type" type="text" value="${escapeHtml(currentSubcontractType)}" placeholder="Tipo de subcontrato" required>`;
  const commonFields = bendingOps.length || needsOtKit || needsSubcontract ? `<section class="planning-requirement planning-requirement-ot">
    <div class="planning-requirement-title"><strong>Datos generales de la OT ${escapeHtml(job.ot)}</strong></div>
    <div class="planning-requirement-fields">
      ${machineField}
      ${needsOtKit ? `<label>Kit de la OT (opcional)${planningCatalogSelectMarkup("ot_kit", "kitHerramental", currentKit, { emptyLabel: "Sin kit", customPlaceholder: "Nombre del nuevo kit", attributes: ` data-kit-input="ot"${currentKit ? "" : " disabled"}` })}</label>
      <label class="defer-kit-option"><input name="ot_kit_later" data-kit-later="ot" type="checkbox" value="true"${currentKit ? "" : " checked"}> Registrar kit despues</label>` : ""}
      ${needsSubcontract ? `<label>Tipo de subcontrato
        ${subcontractTypeField}
      </label>
      <label>Dias habiles<input name="ot_subcontract_days" data-subcontract-days="ot" type="number" min="1" max="90" step="1" value="${escapeHtml(currentSubcontractDays || "")}" required></label>` : ""}
    </div>
  </section>` : "";
  const operationFields = requirements.map((requirement) => {
    const { op, codes, index } = requirement;
    const catalog = toolCatalogForAppOperation(op);
    const currentTool = cleanToolValue(configuration.herramental) || cleanToolValue(op.herramental) || cleanToolValue(catalog?.herramental);
    const additionalTools = additionalToolListValue(configuration.additionalHerramentales || op.additionalHerramentales);
    const toolFields = codes.has("MISSING_TOOL") || codes.has("OT_TOOL")
      ? `<div class="planning-tool-list" data-planning-tool-list="${escapeHtml(index)}">
        <label>Herramental requerido${planningCatalogSelectMarkup(`tool_${index}`, "herramental", currentTool, { required: true, emptyLabel: "Selecciona un herramental", customPlaceholder: "Nombre del nuevo herramental" })}</label>
        <button class="icon-button planning-tool-add" type="button" data-add-planning-tool="${escapeHtml(index)}" aria-label="Agregar herramental a la operacion ${escapeHtml(op.secuencia)}">+</button>
        <div class="planning-tool-extra-list" data-planning-tool-extra-list="${escapeHtml(index)}">
          ${additionalTools.map((tool, extraIndex) => planningAdditionalToolMarkup(index, extraIndex, tool, compatibleMachines)).join("")}
        </div>
      </div>`
      : "";
    if (!toolFields) return "";
    return `<section class="planning-requirement">
      <div class="planning-requirement-title"><strong>Sec. ${escapeHtml(op.secuencia)} - ${escapeHtml(op.descripcion)}</strong></div>
      <div class="planning-requirement-fields">${toolFields}</div>
    </section>`;
  }).join("");
  return new Promise((resolve, reject) => {
    requestAnimationFrame(() => {
      openPlanningDialog({
        title: planningPreparationTitle(job),
        summary: "",
        body: `${materialField}${commercialFields}${commonFields}${operationFields}`,
        confirmLabel: "Agregar al plan",
        cancelVisible: true,
        setup: () => {
          const typeSelect = els.planningDialogBody.querySelector('select[name="ot_job_type"]');
          const priceLabel = els.planningDialogBody.querySelector(".planning-price-field");
          if (typeSelect && priceLabel) {
            // Elegir COMPONENTE esconde el precio en el acto, no despues de confirmar. Sin
            // esto el campo sigue ahi, el required lo deja vacio y el formulario no envia.
            // Volver a otro tipo lo vuelve a mostrar (RULE-REP-022).
            const syncPriceField = () => {
              const componente = isComponentCommercialType(typeSelect.value);
              priceLabel.hidden = componente;
              const input = priceLabel.querySelector('input[name="ot_manual_price"]');
              if (input) {
                // RULE-REP-025 (2026-10-07): el precio temporal nunca es obligatorio; puede
                // quedar en 0 o vacio. Para COMPONENTE ademas el campo queda escondido.
                input.required = false;
                input.min = componente ? "" : "0";
              }
            };
            typeSelect.addEventListener("change", syncPriceField);
            syncPriceField();
          }
          els.planningDialogBody.querySelectorAll("[data-catalog-select]").forEach((select) => {
            select.addEventListener("change", () => updatePlanningCatalogSelect(select));
            updatePlanningCatalogSelect(select);
          });
          els.planningDialogBody.querySelectorAll("[data-kit-later]").forEach((checkbox) => {
            const update = () => {
              const input = els.planningDialogBody.querySelector(`[data-kit-input="${checkbox.dataset.kitLater}"]`);
              if (input) {
                input.disabled = checkbox.checked;
                updatePlanningCatalogSelect(input);
              }
            };
            checkbox.addEventListener("change", update);
            update();
          });
          els.planningDialogBody.querySelectorAll("[data-subcontract-select]").forEach((select) => {
            select.addEventListener("change", () => {
              const input = els.planningDialogBody.querySelector(`[data-subcontract-days="${select.dataset.subcontractSelect}"]`);
              const catalogItem = subcontractCatalogForSelection(job.parte, select.value);
              if (input && catalogItem) input.value = String(Math.max(1, Number(catalogItem.days) || 1));
            });
          });
          els.planningDialogBody.querySelectorAll("[data-add-planning-tool]").forEach((button) => {
            button.addEventListener("click", () => {
              const index = button.dataset.addPlanningTool;
              const list = els.planningDialogBody.querySelector(`[data-planning-tool-extra-list="${index}"]`);
              if (!list) return;
              list.insertAdjacentHTML("beforeend", planningAdditionalToolMarkup(index, list.children.length, "", compatibleMachines));
            });
          });
          els.planningDialogBody.onclick = (event) => {
            const remove = event.target.closest("[data-remove-planning-tool]");
            if (remove) remove.closest(".planning-tool-extra-row")?.remove();
          };
        },
      }).then(resolve, reject);
    });
  });
}

function applyPlanningRequirements(requirements, values, operations) {
  for (const op of operations) {
    const catalog = toolCatalogForAppOperation(op);
    if (catalog) {
      if (!cleanToolValue(op.herramental)) op.herramental = cleanToolValue(catalog.herramental);
    }
  }

  if (operations.some(isBendingAppOperation)) {
    const machine = String(values.ot_machine || "").trim().toUpperCase();
    // RULE-OT-060: un select vacio (OT sin maquinas configuradas) no debe borrar la maquina
    // ya capturada: applyMachineToJob("") la pisaba y dejaba el dialogo pidiendola de nuevo.
    if (machine) applyMachineToJob(operations[0]?.ot, machine);
  }
  if (requirements.some((item) => item.codes.has("OPTIONAL_KIT"))) {
    const kitLater = values.ot_kit_later === "true";
    const kit = planningCatalogValue(values, "ot_kit");
    applyKitToJob(operations[0]?.ot, kit, kitLater);
  }
  const registeredSubcontract = subcontractRegistrationForJob(operations[0]?.ot, operations);
  if (requirements.some((item) => item.codes.has("MISSING_SUBCONTRACT_DAYS") || item.codes.has("OT_SUBCONTRACT"))) {
    applySubcontractToJob(operations[0]?.ot, values.ot_subcontract_type, values.ot_subcontract_days);
  } else if (registeredSubcontract) {
    applySubcontractToJob(operations[0]?.ot, registeredSubcontract.name, registeredSubcontract.days);
  }

  for (const requirement of requirements) {
    const { op, codes, index } = requirement;
    if (codes.has("MISSING_TOOL") || codes.has("OT_TOOL")) {
      const currentCatalog = toolCatalogForAppOperation(op);
      const tool = planningCatalogValue(values, `tool_${index}`) || cleanToolValue(currentCatalog?.herramental);
      const additionalTools = collectAdditionalPlanningTools(values, index);
      applyToolToJob(op.ot, tool, additionalTools);
      if (tool && !state.toolCatalog.some((item) => item.active !== false && normalizeStatus(item.part || item.parte) === normalizeStatus(op.parte) && cleanToolValue(item.herramental) === tool && cleanToolValue(item.kitHerramental) === op.kitHerramental)) {
        state.toolCatalog.push({
          id: uid("tool"), part: op.parte,
          herramental: tool, kitHerramental: op.kitHerramental,
          toolSetupMinutes: Number(currentCatalog?.toolSetupMinutes || 0), kitSetupMinutes: Number(currentCatalog?.kitSetupMinutes || 0), active: true,
        });
      }
      additionalTools.forEach((extraTool) => ensureToolCatalogEntry(op, extraTool, currentCatalog));
    }
  }
}

function planningPreparationTitle(job) {
  const ot = String(job?.ot || "").trim();
  const article = String(job?.parte || workOrderForOt(ot)?.item || "").trim();
  const description = String(job?.descripcion || workOrderForOt(ot)?.description || "").trim();
  const quantity = Number(job?.quantity || job?.ops?.find((op) => Number(op.cantTotal) > 0)?.cantTotal || workOrderForOt(ot)?.quantity || 0);
  const detail = [article, description, quantity ? `${formatMaterialQuantity(quantity)} pzas` : ""].filter(Boolean).join(" - ");
  return `Preparar OT ${ot}${detail ? ` - ${detail}` : ""}`;
}

function planningAdditionalToolMarkup(index, extraIndex, value, machines = []) {
  const entry = additionalToolEntryValue(value);
  const optionsId = `planningToolOptions_${index}_${extraIndex}`;
  const options = toolCatalogValues("herramental").map((tool) => `<option value="${escapeHtml(tool)}"></option>`).join("");
  const machineOptions = (machines || []).map((machine) => `<option value="${escapeHtml(machine)}"${machine === entry.machine ? " selected" : ""}>${escapeHtml(machineLabel(machine))}</option>`).join("");
  return `<div class="planning-tool-extra-row">
    <input name="tool_${escapeHtml(index)}_extra_${escapeHtml(extraIndex)}" list="${escapeHtml(optionsId)}" type="text" value="${escapeHtml(entry.herramental)}" placeholder="Otro herramental" autocomplete="off">
    <datalist id="${escapeHtml(optionsId)}">${options}</datalist>
    <select name="tool_${escapeHtml(index)}_extra_machine_${escapeHtml(extraIndex)}" aria-label="Maquina del herramental adicional" required>
      <option value="">Selecciona maquina</option>${machineOptions}
    </select>
    <button class="icon-button" type="button" data-remove-planning-tool aria-label="Eliminar herramental adicional">X</button>
  </div>`;
}

function collectAdditionalPlanningTools(values, index) {
  const prefix = `tool_${index}_extra_`;
  const out = [];
  Object.keys(values || {}).filter((key) => key.startsWith(prefix) && !key.startsWith(`${prefix}machine_`)).forEach((key) => {
    const suffix = key.slice(prefix.length);
    const herramental = cleanToolValue(values[key]);
    if (!herramental) return;
    out.push({ herramental, machine: normalizeMachineValue(values[`${prefix}machine_${suffix}`]) });
  });
  return additionalToolListValue(out);
}

function ensureToolCatalogEntry(op, tool, catalog) {
  const normalized = additionalToolHerramental(tool);
  const part = String(op?.parte || "").trim();
  if (!normalized || !part) return;
  const exists = state.toolCatalog.some((item) => item.active !== false && normalizeStatus(item.part || item.parte) === normalizeStatus(part) && cleanToolValue(item.herramental) === normalized && cleanToolValue(item.kitHerramental) === cleanToolValue(op.kitHerramental));
  if (!exists) state.toolCatalog.push({
    id: uid("tool"), part,
    herramental: normalized, kitHerramental: op.kitHerramental,
    toolSetupMinutes: Number(catalog?.toolSetupMinutes || 0), kitSetupMinutes: Number(catalog?.kitSetupMinutes || 0), active: true,
  });
}

function assignPlanningOperators(operations) {
  for (const op of operations) {
    if (isSubcontractAppOperation(op)) {
      const previous = op.operador;
      op.operador = "SUBCONTRATO";
      op.maquina = "";
      if (previous && String(previous).trim() && previous !== "SUBCONTRATO") {
        op.log = appendLog(op.log, `OPERADOR_REASSIGN_NO_MOVE ${previous} -> SUBCONTRATO`);
      }
      continue;
    }
    const allowed = getAllowedOperatorsForOperation(op);
    if (!allowed.includes(op.operador)) {
      const previous = op.operador;
      op.operador = allowed[0] || "SIN_OPERADOR";
      if (previous && String(previous).trim() && previous !== op.operador) {
        op.log = appendLog(op.log, `OPERADOR_REASSIGN_NO_MOVE ${previous} -> ${op.operador}`);
      }
    }
  }
}

function openPlanningDialog({ title, summary, body, confirmLabel, cancelVisible, setup, submit }) {
  if (planningDialogResolve) closePlanningDialog(null);
  els.planningDialogTitle.textContent = title;
  els.planningDialogSummary.textContent = summary || "";
  els.planningDialogBody.innerHTML = body || "";
  els.planningDialogBody.onclick = null;
  els.planningDialogConfirm.textContent = confirmLabel || "Aceptar";
  els.planningDialogConfirm.disabled = false;
  els.planningDialogForm.removeAttribute("aria-busy");
  els.planningDialogCancel.hidden = cancelVisible === false;
  planningDialogSubmit = typeof submit === "function" ? submit : null;
  const promise = new Promise((resolve) => { planningDialogResolve = resolve; });
  els.planningDialog.showModal();
  if (setup) setup();
  return promise;
}

function confirmZeroManualPrice(form) {
  const input = form?.elements?.namedItem("ot_manual_price");
  if (!input) return true;
  // RULE-REP-025 (2026-10-07): el precio unitario temporal puede quedar en 0 o vacio; el
  // reporte trata < $1 como "sin precio registrado" (RULE-REP-021/022), asi que un 0 y un
  // vacio no inflan montos ni bloquean el avance. Solo se rechaza un numero negativo, que
  // de todos modos reportValidity() ya frena por min="0"; este guard queda por robustez.
  if (Number(input.value || 0) >= 0) return true;
  showToast("El precio unitario no puede ser negativo", 9000);
  input.focus();
  return false;
}

function closePlanningDialog(result) {
  const resolve = planningDialogResolve;
  planningDialogResolve = null;
  planningDialogSubmit = null;
  els.planningDialogConfirm.disabled = false;
  els.planningDialogForm.removeAttribute("aria-busy");
  if (els.planningDialog.open) els.planningDialog.close();
  if (resolve) resolve(result);
}

function toggleJobLock(ot) {
  const job = getPriorityJobs().find((item) => item.ot === ot);
  if (job?.programmed) {
    showToast(`OT ${ot} permanece programada`);
    return;
  }
  if (!isJobSelected(ot)) {
    showToast(`Selecciona la OT ${ot} antes de bloquearla`);
    return;
  }
  checkpointState();
  const locked = !isJobLocked(ot);
  state.lockedOts = locked ? uniq([...state.lockedOts, ot]) : state.lockedOts.filter((item) => item !== ot);
  invalidatePriorityJobsCache();
  const operationsByOt = (planningStateIndexes().operationsByOt.get(materialOtKey(ot)) || []);
  for (const op of operationsByOt) {
    op.locked = locked;
    op.log = appendLog(op.log, locked ? "OT_BLOQUEADA_APP" : "OT_DESBLOQUEADA_APP");
  }
  renderPriorityQueue();
  updateJobLockDetail(ot);
  scheduleJobLockBackgroundWork();
  showToast(`OT ${ot} ${locked ? "bloqueada" : "desbloqueada"}`);
  saveState("plan");
}

function updateQueueLockCard(ot) {
  if (!els.priorityQueue) return;
  // MEDIDO 2026-10-03 (ReferenceError en produccion al alternar Completar/
  // Reabrir): esta funcion usaba `activeMoveOt`, que solo existe como local de
  // renderPriorityQueue. La fuente de verdad es state.queueMoveOt, la misma que
  // renderPriorityQueue usa (y escribe en el dataset del contenedor).
  const activeMoveOt = state.queueMoveOt || "";
  els.priorityQueue.querySelectorAll("[data-queue-ot]").forEach((el) => {
    if (materialOtKey(el.dataset.queueOt) !== materialOtKey(ot)) return;
    const job = getPriorityJobs().find((item) => materialOtKey(item.ot) === materialOtKey(ot));
    if (!job) return;
    const cannotMove = job.programmed || job.locked;
    const lockButton = el.querySelector("[data-lock-ot]");
    if (lockButton) {
      lockButton.classList.toggle("locked", !job.programmed && job.locked);
      lockButton.disabled = Boolean(job.programmed);
      lockButton.setAttribute("aria-label", job.programmed ? `OT ${escapeHtml(job.ot)} programada: no se puede mover` : `${job.locked ? "Desbloquear" : "Bloquear"} OT ${escapeHtml(job.ot)}`);
      lockButton.setAttribute("title", job.programmed ? "programada: no se puede mover" : (job.locked ? "Desbloquear programacion" : "Bloquear programacion"));
    }
    el.classList.toggle("locked", !job.programmed && job.locked);
    const startMoveButton = el.querySelector("[data-start-queue-move]");
    if (startMoveButton) startMoveButton.disabled = cannotMove || activeMoveOt === job.ot;
  });
}

function updateJobLockDetail(ot) {
  if (!els.selectedJobPanel || selectedJobOt() !== ot) return;
  const job = getPriorityJobs().find((item) => item.ot === ot);
  if (!job) return;
  const lockButton = els.selectedJobPanel.querySelector("[data-detail-lock]");
  if (lockButton) {
    lockButton.classList.toggle("locked", job.locked);
    lockButton.disabled = Boolean(job.programmed);
    lockButton.setAttribute("aria-label", job.programmed ? `OT ${escapeHtml(job.ot)} programada: no se puede mover` : `${job.locked ? "Desbloquear" : "Bloquear"} OT ${escapeHtml(job.ot)}`);
    lockButton.setAttribute("title", job.programmed ? "programada: no se puede mover" : (job.locked ? "Desbloquear programacion" : "Bloquear programacion"));
  }
  const refreshButton = els.selectedJobPanel.querySelector("[data-detail-ot-refresh]");
  if (refreshButton) {
    refreshButton.disabled = Boolean(job.locked);
    refreshButton.setAttribute("title", job.locked ? "OT bloqueada: no se actualizan tiempos porque esta bloqueada" : "Actualizar OT desde NetSuite");
  }
}

function toggleAllJobs(locked) {
  const editableOts = state.selectedOts.filter((ot) => !isProgrammedJobStatus(jobStatusForOt(ot)));
  if (!editableOts.length) return showToast("No hay trabajos editables en el plan");
  checkpointState();
  state.lockedOts = locked
    ? uniq([...state.lockedOts, ...editableOts])
    : state.lockedOts.filter((ot) => !editableOts.includes(ot));
  invalidatePriorityJobsCache();
  for (const op of state.operations) {
    if (!editableOts.includes(op.ot)) continue;
    op.locked = locked;
    op.log = appendLog(op.log, locked ? "OT_BLOQUEADA_MASIVO" : "OT_DESBLOQUEADA_MASIVO");
  }
  saveAndRenderQueueChange(locked ? "Todos los trabajos fueron bloqueados" : "Todos los trabajos fueron desbloqueados");
}

function returnUnlockedJobsToBacklog() {
  const removableOts = state.selectedOts.filter((ot) => {
    if (isProgrammedJobStatus(jobStatusForOt(ot))) return false;
    return window.PlanningWorkflowCore.canRemoveSelectedOt(state, ot).allowed;
  });
  if (!removableOts.length) return showToast("No hay trabajos no bloqueados para enviar a backlog");
  if (!window.confirm("esta seguro de enviar todos los trabajos no bloqueados a backlog?")) return;

  checkpointState();
  for (const ot of removableOts) {
    Object.assign(state, window.PlanningWorkflowCore.removeOtFromDraft(state, ot));
  }
  rememberDraftRemovedOts(removableOts);
  invalidatePriorityJobsCache();
  applyQueuePriorities();
  renderPriorityList();
  renderPriorityQueue();
  renderGantt();
  showToast(`${removableOts.length} trabajos devueltos al backlog`);
  saveState("plan");
}

function reorderSelectedJobs(sourceOt, targetOt, placeAfter = false) {
  if (!sourceOt || !targetOt || sourceOt === targetOt) return;
  if (!canReorderSelectedJobs(sourceOt, targetOt)) return;
  checkpointState();
  const order = [...state.selectedOts];
  const sourceIndex = order.indexOf(sourceOt);
  order.splice(sourceIndex, 1);
  const targetIndex = order.indexOf(targetOt);
  order.splice(placeAfter ? targetIndex + 1 : targetIndex, 0, sourceOt);
  state.selectedOts = order;
  state.queueMoveOt = "";
  invalidatePriorityJobsCache();
  applyQueuePriorities();
  saveAndRenderQueueChange("Orden del plan actualizado");
}

function startQueueMove(sourceOt) {
  if (!sourceOt || !canReorderSelectedJobs(sourceOt, state.selectedOts.find((ot) => ot !== sourceOt) || "", { allowMissingTarget: true })) return;
  state.queueMoveOt = sourceOt;
  renderPriorityQueue();
}

function canReorderSelectedJobs(sourceOt, targetOt, options = {}) {
  if (!sourceOt || sourceOt === targetOt) return false;
  const sourceJob = getPriorityJobs().find((item) => item.ot === sourceOt);
  if (sourceJob?.programmed || sourceJob?.locked) {
    if (!options.silent) showToast(`OT ${sourceOt} esta bloqueada y no se puede mover`);
    return false;
  }
  const order = [...state.selectedOts];
  const sourceIndex = order.indexOf(sourceOt);
  const targetIndex = order.indexOf(targetOt);
  if (sourceIndex < 0) return false;
  if (options.allowMissingTarget && targetIndex < 0) return true;
  if (targetIndex < 0) return false;
  return true;
}

function applyQueuePriorities() {
  // RULE-ORD-001 (ACTUALIZADO 2026-12-23): asigna prioridad 1..N a TODAS las OTs segun su
  // posicion en la cola, incluidas programadas. Antes se saltaban las programadas para que
  // buildJobs (planner-core.js) no las ordenara por prioridad vieja, pero eso hacia que una
  // OT programada al final de la cola conservara prioridad 1 de un plan anterior y el motor
  // la programara antes que OTs al inicio de la cola.
  let priority = 1;
  state.selectedOts.forEach((ot) => {
    state.operations.filter((op) => op.ot === ot).forEach((op) => {
      op.prioridad = priority;
      op.log = appendLog(op.log, "PRIORIDAD_COLA_APP");
    });
    priority += 1;
  });
}

function openDetailPanel() {
  const panel = document.querySelector(".detail-panel");
  if (!panel) return;
  panel.hidden = false;
  document.body.classList.add("detail-panel-open");
}

function closeDetailPanel() {
  const panel = document.querySelector(".detail-panel");
  if (!panel) return;
  panel.hidden = true;
  document.body.classList.remove("detail-panel-open");
}

function renderSelectedJobPanel() {
  const job = getSelectedPriorityJob();
  if (!job) {
    els.selectedJobPanel.innerHTML = "";
    closeDetailPanel();
    return;
  }
  openDetailPanel();

  const selectedWorkOrder = workOrderForOt(job.ot);
  const dueDateOverridden = Boolean(selectedWorkOrder?.dueDateOverride);

  const bendingOps = job.ops.filter(isBendingAppOperation);
  const hasBendingOperations = bendingOps.length > 0;
  const otConfiguration = otConfigurationFor(job.ot);
  const configuredAdditionalTools = additionalToolListValue(otConfiguration.additionalHerramentales);
  const detailOps = job.ops.map((op) => isBendingAppOperation(op)
    ? {
      ...op,
      herramental: cleanToolValue(op.herramental) || cleanToolValue(otConfiguration.herramental),
      additionalHerramentales: additionalToolListValue(op.additionalHerramentales).length ? additionalToolListValue(op.additionalHerramentales) : configuredAdditionalTools,
    }
    : op);
  const loadingOperations = selectedJobDetailOperationLoads.has(materialOtKey(job.ot)) && !hasIndividualPlanningOperations(job.ot);
  const unavailableReason = individualPlanningUnavailableReason(job.ot);
  const completedOperationsNotice = !job.ops.length && unavailableReason
    ? `<div class="job-op-empty">${escapeHtml(unavailableReason)}</div>` : "";
  const toolGroups = getJobToolGroups(detailOps);
  const bulkMachineValue = getBulkMachineValue(job.ops);
  const machineOptions = getMachineOptions(job.ops);
  const otKit = getOtKitValue(job.ops);
  const otKitPending = !otKit && job.ops.filter(operationUsesOtKit).some((op) => op.kitPending === true);
  const toolSummary = toolGroups.length
    ? toolGroups.map((tool) => `<span class="tool-chip">${escapeHtml(tool.label)}<small>${tool.count} ops</small></span>`).join("")
    : `<span class="tool-chip empty">SIN HERRAMENTAL<small>${job.ops.length} ops</small></span>`;
  const bendingToolValues = uniq(detailOps.filter(isBendingAppOperation).map((op) => cleanToolValue(op.herramental)).filter(Boolean));
  const currentBendingTool = bendingToolValues.length === 1 ? bendingToolValues[0] : "";
  const currentAdditionalTools = configuredAdditionalTools.length ? configuredAdditionalTools : additionalToolListValue(detailOps.find((op) => isBendingAppOperation(op) && additionalToolListValue(op.additionalHerramentales).length)?.additionalHerramentales);
  const articleToolOptions = uniq(state.toolCatalog
    .filter((item) => item.active !== false)
    .map((item) => cleanToolValue(item.herramental)).filter(Boolean));
  const subcontractOps = job.ops.filter(isSubcontractAppOperation);
  const catalogSubcontract = subcontractOps.map(subcontractCatalogForAppOperation).find(Boolean);
  const currentSubcontractType = String(otConfiguration.subcontractType || catalogSubcontract?.name || "").trim().toUpperCase();
  const currentSubcontractDays = Number(otConfiguration.subcontractDays || catalogSubcontract?.days || 0);
  const subcontractTypeOptions = subcontractTypesForPart(job.parte)
    .map((item) => `<option value="${escapeHtml(item.name)}"${normalizeStatus(item.name) === normalizeStatus(currentSubcontractType) ? " selected" : ""}>${escapeHtml(item.name)}</option>`)
    .join("");
  const subcontractRows = subcontractOps.length ? `<div class="job-subcontract-row">
    <span><strong>${subcontractOps.length} operaciones</strong><small>Un valor para toda la OT</small></span>
    <select id="jobSubcontractType" aria-label="Tipo de subcontrato de OT ${escapeHtml(job.ot)}"><option value="">Tipo</option>${subcontractTypeOptions}</select>
    <input id="jobSubcontractDays" type="number" min="1" max="90" step="1" value="${escapeHtml(currentSubcontractDays || "")}" placeholder="Dias" aria-label="Dias de subcontrato de OT ${escapeHtml(job.ot)}" />
  </div>` : "";
  const firstQuantity = Number(job.quantity || job.ops.find((op) => Number(op.cantTotal) > 0)?.cantTotal || 0);
  const visibleMaterials = job.materials.filter((material) => !String(material?.material || "").toLowerCase().startsWith("costo 0"));
  const materialRows = visibleMaterials.map((material) => `
    <div class="job-material-row" title="${escapeHtml(material.description || material.component)}">
      <span><strong>${escapeHtml(material.component)}</strong><small>${escapeHtml(material.description || "SIN DESCRIPCION")}</small></span>
      <span>${escapeHtml(material.unit || "-")}</span>
      <span>${escapeHtml(formatMaterialQuantity(material.required))}</span>
      <span>${escapeHtml(formatMaterialQuantity(material.issued))}</span>
      <span class="${Number(material.pending) > 0 ? "pending" : "complete"}">${escapeHtml(formatMaterialQuantity(material.pending))}</span>
    </div>
  `).join("");

  // La foto de la OT, con la MISMA puerta que las tarjetas (safePhotoUrl, que resuelve el origen
  // de Drive documentado arriba). MEDIDO 2026-10-01: el detalle no tenia foto en ningun punto; las
  // unicas dos que existian en toda la pagina eran la tarjeta del Backlog y la de la cola.
  const detalleFoto = safePhotoUrl(job.photoUrl);
  const detallePhotoMarkup = detalleFoto
    ? `<img loading="lazy" src="${escapeHtml(detalleFoto)}" alt="Foto del articulo ${escapeHtml(job.parte || "SIN ARTICULO")}" data-detail-photo />`
    : "";

  // DECISION DEL USUARIO 2026-11-10 (OT 3608): la operacion completada sigue LISTADA en el panel.
  // job.ops viene de currentPlanOperations() que excluye completadas (PlannerCore.filterExcludedOperations);
  // para el listado de filas se usa el conjunto completo de operaciones de la OT (state.operations),
  // asi la completada aparece con el label "Completada" y su tiempo no se suma en job.minutes.
  const fullOpsForRow = (state.operations || []).filter((op) => String(op.ot || "").trim() === String(job.ot || "").trim());
  els.selectedJobPanel.innerHTML = `
    <article class="job-detail">
      <div class="job-detail-head">
        <div class="job-identity">
          <div>
            <strong>OT ${escapeHtml(job.ot)}</strong>
            <span title="${escapeHtml(job.parte || "SIN ARTICULO")}">${escapeHtml(job.parte || "SIN ARTICULO")}</span>
          </div>
        </div>
        <div class="detail-photo${detalleFoto ? " has-photo" : ""}">${detallePhotoMarkup}<span>Sin foto</span></div>
        <div class="job-detail-actions">
          <span class="pill ${priorityClass(job.prioridad)}">${escapeHtml(priorityLabel(job.prioridad))}</span>
          <button class="icon-button detail-lock${job.locked ? " locked" : ""}" type="button" data-detail-lock="${escapeHtml(job.ot)}" aria-label="${job.programmed ? `OT ${escapeHtml(job.ot)} programada: no se puede mover` : `${job.locked ? "Desbloquear" : "Bloquear"} OT ${escapeHtml(job.ot)}`}" title="${job.programmed ? "programada: no se puede mover" : (job.locked ? "Desbloquear programacion" : "Bloquear programacion")}"${job.programmed ? " disabled" : ""}>
            <svg viewBox="0 0 24 24"><rect x="5" y="10" width="14" height="10" rx="1"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg>
          </button>
          <button class="icon-button detail-ot-refresh" type="button" data-detail-ot-refresh="${escapeHtml(job.ot)}" aria-label="Actualizar OT ${escapeHtml(job.ot)} desde NetSuite" title="${job.locked ? "OT bloqueada: no se actualizan tiempos porque esta bloqueada" : "Actualizar OT desde NetSuite"}"${job.locked ? " disabled" : ""}>
            <svg viewBox="0 0 24 24"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>
          </button>
        </div>
      </div>
      <div class="job-facts job-detail-quick-facts">
        <div class="job-fact"><span>Cantidad</span><strong>${escapeHtml(firstQuantity)}</strong></div>
        <label class="job-fact job-delivery-fact"><span>Entrega</span><input id="jobDueDateInput" class="job-due-date${dueDateOverridden ? " is-overridden" : ""}" type="date" value="${escapeHtml(job.dueDate)}" aria-label="Fecha de entrega OT ${escapeHtml(job.ot)}" title="NetSuite: ${escapeHtml(formatOtDateValue(selectedWorkOrder?.dueDate))}"></label>
      </div>
      ${hasBendingOperations ? `<details class="job-resource-section">
        <summary><span>Maquina</span><strong>${escapeHtml(bulkMachineValue === "__MULTIPLE__" ? "VARIAS" : machineLabel(bulkMachineValue || "SIN MAQUINA"))}</strong></summary>
        <div class="job-section">
        <div class="job-machine-row">
          <select id="jobMachineSelect" class="job-machine-select" aria-label="Maquina de la OT ${escapeHtml(job.ot)}">
            ${bulkMachineValue === "__MULTIPLE__" ? `<option value="__MULTIPLE__">VARIAS MAQUINAS</option>` : ""}
            ${machineOptions.map((machine) => `<option value="${escapeHtml(machine)}"${machine === bulkMachineValue ? " selected" : ""}>${escapeHtml(machineLabel(machine))}</option>`).join("")}
          </select>
          <span class="assignment-scope">${bendingOps.length} ops de doblado</span>
        </div></div>
      </details>` : ""}
      ${hasBendingOperations ? `<details class="job-resource-section">
        <summary><span>Kit</span><strong>${escapeHtml(otKit || (otKitPending ? "REGISTRAR DESPUES" : "SIN KIT"))}</strong></summary>
        <div class="job-section">
        <div class="job-kit-row">
          <input id="jobKitInput" type="text" value="${escapeHtml(otKit)}" placeholder="Kit opcional" aria-label="Kit de la OT ${escapeHtml(job.ot)}"${otKitPending ? " disabled" : ""}>
          <label><input id="jobKitPending" type="checkbox"${otKitPending ? " checked" : ""}> Registrar despues</label>
        </div></div>
      </details>
      <details class="job-resource-section">
        <summary><span>Herramental</span><strong>${toolGroups.length} grupos</strong></summary>
        <div class="job-section">
          <div class="job-tool-editor" data-job-tool-editor>
            <label><span>Herramental para doblado</span><input id="jobToolInput" list="jobToolOptions" type="text" value="${escapeHtml(currentBendingTool)}" placeholder="${bendingToolValues.length > 1 ? "VARIOS HERRAMENTALES" : "Selecciona o captura"}" autocomplete="off"><datalist id="jobToolOptions">${articleToolOptions.map((tool) => `<option value="${escapeHtml(tool)}"></option>`).join("")}</datalist></label>
            <button class="icon-button job-tool-add" type="button" data-add-job-tool aria-label="Agregar herramental adicional">+</button>
            <div class="job-tool-extra-list" data-job-tool-extra-list>${currentAdditionalTools.map((tool, index) => jobAdditionalToolMarkup(tool, index, articleToolOptions, machineOptions)).join("")}</div>
          </div>
          <div class="tool-chip-row">${toolSummary}</div>
        </div>
      </details>` : ""}
      ${subcontractRows ? `<details class="job-resource-section"><summary><span>Subcontrato</span><strong>${escapeHtml(currentSubcontractType || "SIN TIPO")} · ${currentSubcontractDays || 0} dias</strong></summary><div class="job-section"><div class="job-subcontract-list">${subcontractRows}</div></div></details>` : ""}
      <details class="job-materials job-resource-section">
        <summary><span>Materiales <small>${visibleMaterials.length} componentes</small></span><strong>${escapeHtml(job.materialBase ? `Base ${job.materialBase}` : "SIN MATERIAL")}</strong></summary>
        ${visibleMaterials.length ? `
          <div class="job-material-header"><span>Componente</span><span>UM</span><span>Req.</span><span>Emit.</span><span>Pend.</span></div>
          <div class="job-material-list">${materialRows}</div>
        ` : `<div class="job-material-empty">Sin materiales reportados por NetSuite</div>`}
      </details>
      <div class="job-detail-operations-scroll">
        <div class="job-operations-title"><span>Operaciones</span><span>${completedOperationsNotice ? "OT completada" : `${fullOpsForRow.length} filas - ${formatMinutes(job.minutes)}`}</span></div>
        <div class="job-op-header"><span>Sec.</span><span>Operacion</span><span>CT</span><span>Tiempo</span><span>Estado</span></div>
        <div class="job-op-list">
        ${loadingOperations ? `<div class="job-op-empty">Cargando operaciones...</div>` : completedOperationsNotice || fullOpsForRow.map((op) => {
          const isToolChangeOp = normalizeStatus(op.tipoInsercion) === "CAMBIO_HERRAMENTAL" || /CAMBIO\s+(?:DE\s+)?HERRAMENTAL/.test(normalizeStatus(op.descripcion || op.log));
          const completed = isPlanCompletedOperation(op, activePlanReportStatuses());
          const statusCell = isToolChangeOp ? "<span class=\"op-status\">-</span>"
            : `<span class="op-status${completed ? " completed-label" : ""}">${completed ? "<span class=\"op-status-text\">Completada</span>" : ""}${planStatusActionCell(op)}</span>`;
          return `
          <div class="job-op-row${completed && !isToolChangeOp ? " op-completed" : ""}" title="${escapeHtml(toolLabel(op))}">
            <span>${escapeHtml(op.secuencia)}</span>
            <span class="op-name">${escapeHtml(op.descripcion || op.tipoInsercion || "Operacion")}<small>CT ${escapeHtml(op.ct)}</small></span>
            <span>${escapeHtml(op.ct)}</span>
            <span class="op-time">${formatMinutes(operationDuration(op))}</span>
            <span class="op-status-cell">${statusCell}</span>
          </div>`;
        }).join("")}
        </div>
      </div>
    </article>
  `;

  els.selectedJobPanel.querySelector("[data-detail-lock]").addEventListener("click", (event) => {
    toggleJobLock(event.currentTarget.dataset.detailLock);
  });
  const otRefreshButton = els.selectedJobPanel.querySelector("[data-detail-ot-refresh]");
  if (otRefreshButton) otRefreshButton.addEventListener("click", () => updateSelectedOtFromNetSuite(job.ot));
  const dueDateInput = els.selectedJobPanel.querySelector("#jobDueDateInput");
  if (dueDateInput) dueDateInput.addEventListener("change", () => updateWorkOrderDueDate(job.ot, dueDateInput.value));
  const toolInput = els.selectedJobPanel.querySelector("#jobToolInput");
  const saveToolEditor = () => {
    if (!toolInput) return;
    checkpointState();
    applyToolToJob(job.ot, toolInput.value, currentJobAdditionalTools());
    saveAndRender("Herramental de OT actualizado", "ot-config");
  };
  if (toolInput) toolInput.addEventListener("change", saveToolEditor);
  const addToolButton = els.selectedJobPanel.querySelector("[data-add-job-tool]");
  const extraList = els.selectedJobPanel.querySelector("[data-job-tool-extra-list]");
  if (addToolButton && extraList) addToolButton.addEventListener("click", () => {
    extraList.insertAdjacentHTML("beforeend", jobAdditionalToolMarkup("", extraList.children.length, articleToolOptions, machineOptions));
    extraList.lastElementChild?.querySelector("input")?.focus();
  });
  if (extraList) extraList.addEventListener("change", saveToolEditor);
  if (extraList) extraList.addEventListener("click", (event) => {
    const remove = event.target.closest("[data-remove-job-tool]");
    if (!remove) return;
    remove.closest(".job-tool-extra-row")?.remove();
    saveToolEditor();
  });
  const bulkSelect = els.selectedJobPanel.querySelector("#jobMachineSelect");
  if (bulkSelect) {
    bulkSelect.addEventListener("change", (event) => {
      if (event.target.value === "__MULTIPLE__") return;
      checkpointState();
      applyMachineToJob(job.ot, event.target.value);
      saveAndRender("Maquina de OT actualizada", "ot-config");
    });
  }
  const kitInput = els.selectedJobPanel.querySelector("#jobKitInput");
  const kitPending = els.selectedJobPanel.querySelector("#jobKitPending");
  if (kitInput && kitPending) {
    kitInput.addEventListener("change", () => {
      checkpointState();
      applyKitToJob(job.ot, kitInput.value, false);
      saveAndRender("Kit de OT actualizado", "ot-config");
    });
    kitPending.addEventListener("change", () => {
      checkpointState();
      applyKitToJob(job.ot, kitInput.value, kitPending.checked);
      saveAndRender(kitPending.checked ? "Kit marcado para registrar despues" : "Kit de OT habilitado", "ot-config");
    });
  }
  const subcontractTypeInput = els.selectedJobPanel.querySelector("#jobSubcontractType");
  const subcontractDaysInput = els.selectedJobPanel.querySelector("#jobSubcontractDays");
  if (subcontractTypeInput && subcontractDaysInput) {
    const saveSubcontract = () => {
      checkpointState();
      const catalogItem = subcontractCatalogForSelection(job.parte, subcontractTypeInput.value);
      if (catalogItem && Number(subcontractDaysInput.value || 0) <= 0) subcontractDaysInput.value = String(Math.max(1, Number(catalogItem.days) || 1));
      applySubcontractToJob(job.ot, subcontractTypeInput.value, subcontractDaysInput.value);
      saveAndRender("Subcontrato de OT actualizado", "ot-config");
    };
    subcontractTypeInput.addEventListener("change", saveSubcontract);
    subcontractDaysInput.addEventListener("change", saveSubcontract);
  }
  bindPlanStatusActions(els.selectedJobPanel);
  bindPhotoFallback(els.selectedJobPanel);
}

function ganttDayColumnWidth(day) {
  const pxPerMinute = state.ganttDayWidth / WORK_DAY_MINUTES;
  const minutes = ganttDayWorkMinutes(day);
  if (minutes <= 0) return 0;
  return Math.max(2, Math.round(minutes * pxPerMinute));
}

function ganttDayColumnWidths(windowStart) {
  const widths = [];
  for (let i = 0; i < state.horizonDays; i++) widths.push(ganttDayColumnWidth(addDays(windowStart, i)));
  return widths;
}

function ganttGroupsSignature(groups) {
  const parts = [];
  for (const group of groups || []) {
    parts.push(`${group.type || ""}:${group.key || ""}:${group.expanded ? "e" : ""}${group.locked ? "l" : ""}:${(group.ops || []).length}`);
    for (const op of group.ops || []) {
      const startMs = opStart(op) ? opStart(op).getTime() : "";
      const endMs = opEnd(op) ? opEnd(op).getTime() : "";
      parts.push(`${op.id || ""}:${op.secuencia || ""}:${startMs}:${endMs}:${op.operador || ""}:${op.maquina || ""}:${op.parte || ""}:${op.ct || ""}:${op.descripcion || ""}`);
    }
  }
  return parts.join("|");
}

function renderGantt() {
  // El panel del Gantt puede no existir (se retira del Plan semanal); sin el canvas
  // no hay nada que pintar y no se arma ningun grupo.
  if (!els.ganttCanvas) return;
  const groups = getGanttGroups();
  const window = getPlanWindow();
  const selectedOt = selectedJobOt();
  const memo = typeof renderGanttStructureMemo !== "undefined" ? renderGanttStructureMemo : null;
  let groupsSignature = null;
  const structureUnchanged = memo
    && (memo.groups === groups || (groupsSignature = ganttGroupsSignature(groups)) === memo.groupsSignature)
    && memo.windowStart === window.start.getTime()
    && memo.dayWidth === state.ganttDayWidth
    && memo.horizonDays === state.horizonDays
    && typeof els.ganttCanvas !== "undefined"
    && Boolean(els.ganttCanvas.firstElementChild);
  if (structureUnchanged) {
    if (memo.selectedOt === selectedOt) return;
    applyGanttSelection(selectedOt);
    renderGanttStructureMemo = {
      groups,
      groupsSignature: groupsSignature !== null ? groupsSignature : memo.groupsSignature,
      windowStart: window.start.getTime(),
      dayWidth: state.ganttDayWidth,
      horizonDays: state.horizonDays,
      selectedOt,
    };
    return;
  }
  groupsSignature = ganttGroupsSignature(groups);
  const structureCacheKey = `${state.ganttView}|${groupsSignature}|${window.start.getTime()}|${state.ganttDayWidth}|${state.horizonDays}`;
  if (ganttStructureDomCache) {
    const currentKey = memo && typeof memo.structureCacheKey === "string" ? memo.structureCacheKey : null;
    if (currentKey && currentKey !== structureCacheKey) {
      const currentInner = els.ganttCanvas.querySelector(".gantt-inner");
      if (currentInner && !ganttStructureDomCache.has(currentKey)) {
        ganttStructureDomCache.set(currentKey, currentInner);
      }
    }
    const cachedInner = ganttStructureDomCache.get(structureCacheKey);
    if (cachedInner && els.ganttCanvas.firstElementChild !== cachedInner) {
      els.ganttCanvas.innerHTML = "";
      els.ganttCanvas.appendChild(cachedInner);
      applyGanttSelection(selectedOt);
      renderGanttStructureMemo = {
        groups,
        groupsSignature,
        windowStart: window.start.getTime(),
        dayWidth: state.ganttDayWidth,
        horizonDays: state.horizonDays,
        structureCacheKey,
        selectedOt,
      };
      return;
    }
  }
  const days = range(state.horizonDays).map((i) => addDays(window.start, i));
  const zoomLevel = ganttZoomLevelForWidth(state.ganttDayWidth);
  const totalWindowMinutes = workWindowMinutes();
  const dayWidths = ganttDayColumnWidths(window.start);
  const totalWidth = globalThis.PlanningWorkflowCore.ganttTotalWidth(dayWidths, 190);

  els.ganttCanvas.innerHTML = "";
  const inner = document.createElement("div");
  inner.className = "gantt-inner";
  inner.style.setProperty("--gantt-days", String(state.horizonDays));
  inner.style.setProperty("--gantt-day-width", `${state.ganttDayWidth}px`);
  inner.style.setProperty("--gantt-grid-minor-size", `${zoomLevel.minorMinutes / totalWindowMinutes * 100}%`);
  inner.style.setProperty("--gantt-grid-major-size", `${zoomLevel.majorMinutes / totalWindowMinutes * 100}%`);
  inner.style.minWidth = `${Math.max(980, totalWidth)}px`;

  const header = document.createElement("div");
  header.className = "gantt-header";
  header.innerHTML = `<div>${escapeHtml(ganttHeaderLabel())}</div>${days
    .map((day, i) => `<div class="gantt-day-heading ${isGeneralWorkingDay(day) ? "" : "non-working"}" style="flex:0 0 ${Math.max(dayWidths[i], 2)}px"><span class="gantt-day-title">${formatDayHeader(day)}</span>${ganttTimeScaleHtml(zoomLevel, day)}</div>`)
    .join("")}`;
  inner.appendChild(header);

  if (!groups.length) {
    const generating = els.scheduleBtn?.classList.contains("is-running");
    const empty = document.createElement("div");
    empty.className = "gantt-empty";
    empty.textContent = generating ? "Generando plan..." : "Sin operaciones programadas";
    inner.appendChild(empty);
    els.ganttCanvas.appendChild(inner);
    return;
  }

  for (const group of groups) {
    const row = document.createElement("div");
    row.className = `gantt-row${group.type ? ` ${group.type}` : ""}${state.ganttView === "job" && group.ot === selectedOt ? " selected-operation" : ""}`;
    row.dataset.group = group.key;
    row.innerHTML = `<div class="gantt-row-label">${ganttGroupLabelHtml(group)}</div><div class="gantt-lane"></div>`;
    const lane = row.querySelector(".gantt-lane");
    if (group.type === "job-summary") {
      const summaryBar = createGanttSummaryBar(group, window, totalWindowMinutes);
      if (summaryBar) lane.appendChild(summaryBar);
      row.querySelector("[data-expand-ot]").addEventListener("click", () => toggleExpandedJob(group.ot));
    } else if (group.type === "ct-summary") {
      const summaryBar = createGanttSummaryBar(group, window, totalWindowMinutes);
      if (summaryBar) lane.appendChild(summaryBar);
      row.querySelector("[data-expand-ct]").addEventListener("click", () => toggleExpandedCt(group.key));
    } else {
      for (const op of group.ops) {
        const bar = createGanttBar(op, window, totalWindowMinutes);
        if (bar) lane.appendChild(bar);
      }
    }
    inner.appendChild(row);
  }

  els.ganttCanvas.appendChild(inner);
  if (ganttStructureDomCache) {
    ganttStructureDomCache.set(structureCacheKey, inner);
    while (ganttStructureDomCache.size > 4) {
      ganttStructureDomCache.delete(ganttStructureDomCache.keys().next().value);
    }
  }
  renderGanttStructureMemo = {
    groups,
    groupsSignature,
    windowStart: window.start.getTime(),
    dayWidth: state.ganttDayWidth,
    horizonDays: state.horizonDays,
    structureCacheKey,
    selectedOt,
  };
}

function applyGanttSelection(selectedOt) {
  const canvas = els.ganttCanvas;
  if (!canvas || !canvas.firstElementChild) return;
  canvas.querySelectorAll(".gantt-row.selected-operation").forEach((row) => {
    row.classList.remove("selected-operation");
  });
  if (selectedOt) {
    const groupKey = `job:${String(selectedOt).replace(/["\\]/g, "")}`;
    const row = canvas.querySelector(`.gantt-row[data-group="${groupKey}"]`);
    if (row) row.classList.add("selected-operation");
  }
  const selectedOperationOt = typeof findOperation === "function" ? findOperation(state.selectedOperationId)?.ot : "";
  const ids = selectedOperationOt
    ? new Set(currentPlanOperations().filter((op) => op.ot === selectedOperationOt).map((op) => op.id))
    : new Set();
  canvas.querySelectorAll(".gantt-bar").forEach((bar) => {
    bar.classList.toggle("in-sequence", ids.has(bar.dataset.id));
  });
}

function ganttTimeScaleHtml(zoomLevel, day) {
  const windows = ganttWindowsFor(day);
  if (!windows.length) {
    return `<div class="gantt-time-scale" aria-label="Dia no laborable"></div>`;
  }
  let daySpan = 0;
  for (const w of windows) daySpan += Math.max(0, w.end - w.start);
  if (daySpan <= 0) return `<div class="gantt-time-scale"></div>`;
  const ticks = [];
  let acc = 0;
  for (const w of windows) {
    const wm = Math.max(0, w.end - w.start);
    for (let m = w.start; m < w.end; m += zoomLevel.labelMinutes) {
      const hour = String(Math.floor(m / 60)).padStart(2, "0");
      const minuteText = String(m % 60).padStart(2, "0");
      const left = Math.max(0, Math.min(100, ((acc + Math.max(0, m - w.start)) / daySpan) * 100));
      ticks.push(`<span class="gantt-time-tick" style="left:${left}%">${hour}:${minuteText}</span>`);
    }
    acc += wm;
  }
  return `<div class="gantt-time-scale" aria-label="Escala de tiempo cada ${escapeHtml(zoomLevel.label)}">${ticks.join("")}</div>`;
}

function changeGanttZoom(direction) {
  if (!els.ganttCanvas) return;
  const current = GANTT_DAY_WIDTHS.indexOf(nearestGanttDayWidth(state.ganttDayWidth));
  const next = Math.max(0, Math.min(GANTT_DAY_WIDTHS.length - 1, current + direction));
  if (next === current) return;
  const centerRatio = els.ganttCanvas.scrollWidth > els.ganttCanvas.clientWidth
    ? (els.ganttCanvas.scrollLeft + els.ganttCanvas.clientWidth / 2) / els.ganttCanvas.scrollWidth
    : 0;
  state.ganttDayWidth = GANTT_DAY_WIDTHS[next];
  renderGantt();
  renderGanttDisplayControls();
  els.ganttCanvas.scrollLeft = Math.max(0, centerRatio * els.ganttCanvas.scrollWidth - els.ganttCanvas.clientWidth / 2);
  saveState();
}

function nearestGanttDayWidth(value) {
  const numeric = Number(value) || DEFAULT_GANTT_DAY_WIDTH;
  return GANTT_DAY_WIDTHS.reduce((nearest, width) =>
    Math.abs(width - numeric) < Math.abs(nearest - numeric) ? width : nearest
  , DEFAULT_GANTT_DAY_WIDTH);
}

function ganttZoomLevelForWidth(value) {
  const width = nearestGanttDayWidth(value);
  return GANTT_ZOOM_LEVELS.find((level) => level.dayWidth === width) || GANTT_ZOOM_LEVELS[1];
}

function ganttSnapMinutes() {
  return ganttZoomLevelForWidth(state.ganttDayWidth).snapMinutes;
}

function renderGanttDisplayControls() {
  if (!els.ganttZoomOut || !els.ganttZoomIn || !els.ganttZoomValue) return;
  const index = GANTT_DAY_WIDTHS.indexOf(nearestGanttDayWidth(state.ganttDayWidth));
  els.ganttZoomOut.disabled = index <= 0;
  els.ganttZoomIn.disabled = index >= GANTT_DAY_WIDTHS.length - 1;
  const zoomLevel = ganttZoomLevelForWidth(state.ganttDayWidth);
  els.ganttZoomValue.value = zoomLevel.label;
  els.ganttZoomValue.title = `Escala minima: ${zoomLevel.label}`;
}

function toggleGanttFullscreen(force) {
  if (!els.gantt) return;
  const active = els.gantt.classList.contains("gantt-fullscreen");
  const next = typeof force === "boolean" ? force : !active;
  els.gantt.classList.toggle("gantt-fullscreen", next);
  document.body.classList.toggle("gantt-fullscreen-active", next);
  els.ganttFullscreenBtn.setAttribute("aria-pressed", String(next));
  els.ganttFullscreenBtn.setAttribute("aria-label", next ? "Salir de pantalla completa" : "Mostrar Gantt en pantalla completa");
  els.ganttFullscreenBtn.title = next ? "Salir de pantalla completa" : "Pantalla completa";
}

function ganttGroupLabelHtml(group) {
  if (group.type === "job-summary") {
    return `<button class="gantt-expand${group.expanded ? " expanded" : ""}" type="button" data-expand-ot="${escapeHtml(group.ot)}" aria-label="${group.expanded ? "Contraer" : "Expandir"} OT ${escapeHtml(group.ot)}"><svg viewBox="0 0 24 24"><path d="m9 6 6 6-6 6"/></svg></button><div class="gantt-label-main"><strong>OT ${escapeHtml(group.ot)}</strong><span>${escapeHtml(group.subtitle)}</span></div>${group.locked ? `<span class="gantt-lock-mark" title="OT bloqueada"><svg viewBox="0 0 24 24"><rect x="5" y="10" width="14" height="10" rx="1"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg></span>` : ""}`;
  }
  if (group.type === "ct-summary") {
    return `<button class="gantt-expand${group.expanded ? " expanded" : ""}" type="button" data-expand-ct="${escapeHtml(group.key)}" aria-label="${group.expanded ? "Contraer" : "Expandir"} CT ${escapeHtml(group.label)}"><svg viewBox="0 0 24 24"><path d="m9 6 6 6-6 6"/></svg></button><div class="gantt-label-main"><strong>CT ${escapeHtml(group.label)}</strong><span>${escapeHtml(group.subtitle)}</span></div>`;
  }
  if (group.type === "operation-row") {
    const op = group.ops[0];
    return `<span class="gantt-tree-branch" aria-hidden="true"></span><div class="gantt-label-main"><strong>(0/${escapeHtml(op.secuencia)}) ${escapeHtml(op.descripcion || "Operacion")}</strong><span>CT ${escapeHtml(op.ct)} - ${escapeHtml(op.operador || "SIN OPERADOR")}</span></div>`;
  }
  if (group.type === "operation-flat") {
    const op = group.ops[0];
    return `<div class="gantt-label-main"><strong>OT ${escapeHtml(op.ot)} / Sec ${escapeHtml(op.secuencia)}</strong><span>${escapeHtml(op.descripcion || "Operacion")} - CT ${escapeHtml(op.ct)} - ${escapeHtml(op.operador || "SIN OPERADOR")}</span></div>`;
  }
  return `<div class="gantt-label-main"><strong>${escapeHtml(group.label || group.key)}</strong><span>${escapeHtml(group.subtitle)}</span></div>`;
}

function toggleExpandedJob(ot) {
  state.expandedOts = state.expandedOts.includes(ot)
    ? state.expandedOts.filter((item) => item !== ot)
    : uniq([...state.expandedOts, ot]);
  invalidateGanttGroupsCache();
  renderGantt();
  saveState();
}
function toggleExpandedCt(key) {
  state.expandedCts = state.expandedCts.includes(key)
    ? state.expandedCts.filter((item) => item !== key)
    : uniq([...state.expandedCts, key]);
  invalidateGanttGroupsCache();
  renderGantt();
  saveState();
}

function createGanttSummaryBar(group, window, windowMinutes) {
  const starts = group.ops.map(opStart).filter(Boolean);
  const ends = group.ops.map(opEnd).filter(Boolean);
  if (!starts.length || !ends.length) return null;
  const start = new Date(Math.min(...starts.map((date) => date.getTime())));
  const end = new Date(Math.max(...ends.map((date) => date.getTime())));
  const startMin = workMinuteOffset(start, window.start);
  const endMin = Math.max(startMin + MIN_OPERATION_MINUTES, workMinuteOffset(end, window.start, "end"));
  const bar = document.createElement("div");
  const job = getPriorityJobs().find((item) => item.ot === group.ot);
  const typeClass = job ? jobTypeClass(jobDisplayType(job)) : "";
  const riskClassName = job ? riskClass(jobRiskLevel(job).level) : "";
  bar.className = `gantt-summary-bar ${typeClass} ${riskClassName}${group.locked ? " locked" : ""}`;
  bar.dataset.summaryOt = group.ot;
  bar.style.left = `${(startMin / windowMinutes) * 100}%`;
  bar.style.width = `${(Math.max(MIN_OPERATION_MINUTES, Math.min(endMin - startMin, windowMinutes - startMin)) / windowMinutes) * 100}%`;
  bar.style.setProperty("--job-color", jobBarColor(group.ot));
  bar.title = `OT ${group.ot}: ${formatDateTime(start)} a ${formatDateTime(end)}${group.locked ? " - BLOQUEADA" : ""}`;
  bar.innerHTML = `<strong>OT ${escapeHtml(group.ot)}</strong><span>${group.ops.length} ops${group.locked ? " - bloqueada" : ""}</span>`;
  return bar;
}

function createGanttBar(op, window, windowMinutes) {
  const start = opStart(op);
  const end = opEnd(op);
  if (!start || !end) return null;

  const startMin = workMinuteOffset(start, window.start);
  const endMin = Math.max(startMin + MIN_OPERATION_MINUTES, workMinuteOffset(end, window.start, "end"));
  const widthMin = Math.max(MIN_OPERATION_MINUTES, Math.min(endMin - startMin, windowMinutes - startMin));
  const left = (startMin / windowMinutes) * 100;
  const width = (widthMin / windowMinutes) * 100;

  const bar = document.createElement("div");
  bar.className = "gantt-bar";
  bar.dataset.id = op.id;
  bar.dataset.priorityBand = priorityClass(op.prioridad);
  bar.dataset.type = op.tipoInsercion;
  const isToolChange = normalizeStatus(op.tipoInsercion) === "CAMBIO_HERRAMENTAL";
  if (isToolChange) bar.classList.add("gantt-bar--tool-change");
  if (isJobLocked(op.ot)) bar.classList.add("locked");
  const job = getPriorityJobs().find((item) => item.ot === op.ot);
  if (job) {
    bar.classList.add(jobTypeClass(jobDisplayType(job)), riskClass(jobRiskLevel(job).level));
  }
  if (op.ot === findOperation(state.selectedOperationId)?.ot) bar.classList.add("in-sequence");
  const materialBase = materialBaseForOt(op.ot);
  const timing = globalThis.PlanningWorkflowCore.ganttOperationTiming(ganttProductiveMinutes(op, start, end), start, end);
  const tooltip = isToolChange ? [
    `Cambio de herramental - OT ${op.ot}`,
    `Maquina: ${op.maquina || "SIN MAQUINA"}`,
    `Origen: ${formatToolPair(op.toolChangeFromHerramental, op.toolChangeFromKit)}`,
    `Destino: ${formatToolPair(op.toolChangeToHerramental || op.herramental, op.toolChangeToKit || op.kitHerramental)}`,
    `Ajustador: ${op.operador || "SIN AJUSTADOR"}`,
    `Inicio: ${formatDateTime(start)}`,
    `Fin: ${formatDateTime(end)}`,
    `Duracion: ${timing.elapsedMinutes} min`,
  ] : [
    `${op.ot} / Sec ${op.secuencia} - CT ${op.ct} - ${op.operador}${materialBase ? ` - Material ${materialBase}` : ""}`,
    `Inicio: ${formatDateTime(start)}`,
    `Fin: ${formatDateTime(end)}`,
    `Minutos productivos: ${timing.productiveMinutes}`,
    `Minutos no operativos: ${timing.nonOperatingMinutes}`,
  ];
  if (Number(op.esperaMinutos || 0) > 0 || op.causaEspera || op.recursoEspera || op.otBloqueadora || op.secuenciaBloqueadora !== "" && op.secuenciaBloqueadora != null) {
    tooltip.push(`Espera: ${Math.max(0, Number(op.esperaMinutos) || 0)} min`);
    if (op.causaEspera) tooltip.push(`Causa de espera: ${op.causaEspera}`);
    if (op.recursoEspera) tooltip.push(`Recurso de espera: ${op.recursoEspera}`);
    if (op.otBloqueadora) tooltip.push(`OT bloqueadora: ${op.otBloqueadora}`);
    if (op.secuenciaBloqueadora !== "" && op.secuenciaBloqueadora != null) tooltip.push(`Secuencia bloqueadora: ${op.secuenciaBloqueadora}`);
  }
  bar.title = tooltip.join("\n");
  bar.innerHTML = isToolChange
    ? `<strong>Cambio de herramental</strong><span>OT ${escapeHtml(op.ot)} / ${timing.elapsedMinutes} min</span>`
    : `<strong>Sec ${escapeHtml(op.secuencia)}</strong><span>${escapeHtml(op.ot)} / ${timing.productiveMinutes} min productivos</span>`;
  bar.style.setProperty("--job-color", jobBarColor(op.ot));
  bar.style.left = `${left}%`;
  bar.style.width = `${width}%`;
  bar.addEventListener("pointerdown", startDrag);
  return bar;
}

function jobBarColor(ot) {
  const hash = String(ot || "").split("").reduce((sum, char) => sum + char.charCodeAt(0), 0);
  return JOB_BAR_COLORS[hash % JOB_BAR_COLORS.length];
}

function startDrag(event) {
  const bar = event.currentTarget;
  const op = findOperation(bar.dataset.id);
  if (!op) return;
  if (isJobLocked(op.ot)) {
    showToast(`OT ${op.ot} bloqueada; desbloqueala para moverla`);
    return;
  }
  if (otHasCompletedOperation(op.ot)) {
    showToast(`OT ${op.ot} tiene operaciones completadas; no se puede mover`);
    return;
  }
  checkpointState();
  const lane = bar.parentElement;
  const ganttRect = els.ganttCanvas.getBoundingClientRect();
  const laneRect = lane.getBoundingClientRect();

  drag = {
    id: op.id,
    view: state.ganttView,
    pointerId: event.pointerId,
    startX: event.clientX,
    startY: event.clientY,
    originalStart: opStart(op),
    originalEnd: opEnd(op),
    originalOffset: workMinuteOffset(opStart(op), getPlanWindow().start),
    windowStart: getPlanWindow().start,
    sequence: getJobSequence(op).map((sequenceOp) => ({
      id: sequenceOp.id,
      duration: operationDuration(sequenceOp),
    })),
    laneWidth: laneRect.width,
    ganttLeft: ganttRect.left,
    scrollLeft: els.ganttCanvas.scrollLeft,
    groups: getGanttGroups().map((group) => group.key),
  };
  drag.anchorIndex = drag.sequence.findIndex((item) => item.id === op.id);
  drag.anchorOffset = drag.sequence.slice(0, Math.max(0, drag.anchorIndex)).reduce((sum, item) => sum + item.duration, 0);
  drag.totalDuration = drag.sequence.reduce((sum, item) => sum + item.duration, 0);

  bar.setPointerCapture(event.pointerId);
  bar.classList.add("dragging");
  state.selectedOperationId = op.id;
  document.addEventListener("pointermove", moveDrag);
  document.addEventListener("pointerup", endDrag);
}

let _dragRaf = null;
let _lastDragEvent = null;

function moveDrag(event) {
  _lastDragEvent = event;
  if (_dragRaf) return;
  _dragRaf = requestAnimationFrame(() => {
    _dragRaf = null;
    const e = _lastDragEvent;
    if (!drag || !e) return;
    const op = findOperation(drag.id);
    if (!op) return;
    const window = { start: drag.windowStart };
    const dx = e.clientX - drag.startX + (els.ganttCanvas.scrollLeft - drag.scrollLeft);
    const windowMinutes = workWindowMinutes();
    const minuteDelta = snap((dx / drag.laneWidth) * windowMinutes, ganttSnapMinutes());
    const duration = Math.max(MIN_OPERATION_MINUTES, drag.totalDuration || diffMinutes(drag.originalStart, drag.originalEnd));
    const maxSequenceStart = Math.max(0, windowMinutes - Math.min(duration, windowMinutes));
    const maxAnchorOffset = Math.min(windowMinutes, maxSequenceStart + drag.anchorOffset);
    const newOffset = Math.max(0, Math.min(maxAnchorOffset, drag.originalOffset + minuteDelta));
    const newStart = dateFromWorkOffset(window.start, newOffset);
    const row = document.elementFromPoint(e.clientX, e.clientY)?.closest(".gantt-row");
    const targetGroup = row?.dataset.group;
    applyDraggedSequence(newStart, targetGroup);
    renderGantt();
    renderLoads();
    renderReports();
  });
}

function applyDraggedSequence(newAnchorStart, targetGroup) {
  if (!drag?.sequence?.length) return false;
  const windowStart = drag.windowStart;
  const anchorOffset = workMinuteOffset(newAnchorStart, windowStart);
  const windowMinutes = workWindowMinutes();
  const maxStartOffset = Math.max(0, windowMinutes - Math.min(drag.totalDuration, windowMinutes));
  let sequenceStartOffset = anchorOffset - drag.anchorOffset;
  sequenceStartOffset = Math.max(0, Math.min(maxStartOffset, sequenceStartOffset));
  let cursor = sequenceStartOffset;
  const sequenceIds = new Set(drag.sequence.map((item) => item.id));
  const occupied = currentPlanOperations()
    .filter((op) => isJobScheduled(op.ot) && !isPlanCompletedOperation(op) && !sequenceIds.has(op.id) && opStart(op) && opEnd(op))
    .map((op) => ({
      operator: op.operador,
      machine: normalizeMachineValue(op.maquina, op),
      finite: isFiniteCapacityOperation(op),
      start: workMinuteOffset(opStart(op), windowStart),
      end: workMinuteOffset(opEnd(op), windowStart),
    }))
    .filter((slot) => slot.end > slot.start);
  const staged = [];
  const stagedOccupied = [...occupied];

  for (const item of drag.sequence) {
    const sequenceOp = findOperation(item.id);
    if (!sequenceOp) continue;
    const candidateOp = { ...sequenceOp };
    if (targetGroup && drag.view === "operator") candidateOp.operador = targetGroup;
    if (targetGroup && drag.view === "machine") candidateOp.maquina = targetGroup;
    const duration = Math.max(MIN_OPERATION_MINUTES, Math.ceil(item.duration));
    const capacitySlot = findCapacityOffset(candidateOp, cursor, duration, stagedOccupied);
    if (capacitySlot.conflict) {
      drag.capacityConflict = true;
      return false;
    }
    const scheduledOffset = capacitySlot.offset;
    const start = dateFromWorkOffset(windowStart, scheduledOffset);
    const end = dateFromWorkOffset(windowStart, scheduledOffset + duration, "end");
    staged.push({ sequenceOp, candidateOp, start, end });
    stagedOccupied.push({
      operator: candidateOp.operador,
      machine: normalizeMachineValue(candidateOp.maquina, candidateOp),
      finite: isFiniteCapacityOperation(candidateOp),
      start: scheduledOffset,
      end: scheduledOffset + duration,
    });
    cursor = scheduledOffset + duration;
  }

  for (const placement of staged) {
    if (targetGroup && drag.view === "operator") placement.sequenceOp.operador = placement.candidateOp.operador;
    if (targetGroup && drag.view === "machine") placement.sequenceOp.maquina = placement.candidateOp.maquina;
    setOperationStart(placement.sequenceOp, placement.start);
    setOperationEnd(placement.sequenceOp, placement.end);
    placement.sequenceOp.log = appendLog(placement.sequenceOp.log, "SECUENCIA_REPROGRAMADA_APP");
  }
  drag.capacityConflict = false;
  return true;
}

function findCapacityOffset(op, earliestOffset, duration, occupied) {
  const latestOffset = Math.max(0, workWindowMinutes() - duration);
  const snapMinutes = ganttSnapMinutes();
  const firstOffset = Math.max(0, Math.min(latestOffset, snap(earliestOffset, snapMinutes)));
  for (let candidate = firstOffset; candidate <= latestOffset; candidate += snapMinutes) {
    const end = candidate + duration;
    const hasConflict = occupied.some((slot) =>
      resourcesCompete(op, slot) && candidate < slot.end && end > slot.start
    );
    if (!hasConflict) return { offset: candidate, conflict: false };
  }
  return { offset: firstOffset, conflict: true };
}

function resourcesCompete(op, slot) {
  const operator = String(op.operador || "").trim();
  const machine = normalizeMachineValue(op.maquina, op);
  const sameOperator = isLoadBearingOperator(operator) && operator === slot.operator;
  const sameMachine = isFiniteCapacityOperation(op)
    && slot.finite
    && isBendingAppOperation(op)
    && machine
    && machine === slot.machine;
  return sameOperator || sameMachine;
}

function endDrag() {
  if (!drag) return;
  const movedOps = drag.sequence.map((item) => findOperation(item.id)).filter(Boolean);
  const mismatch = movedOps.filter((item) => !isAllowedOperatorForOperation(item, item.operador));
  if (drag.capacityConflict) {
    showToast("Movimiento no aplicado: no hay un hueco libre para toda la secuencia");
  } else if (mismatch.length) {
    for (const item of mismatch) {
      item.log = appendLog(item.log, `WARN operador fuera de matriz OP=${capabilityLabelForOperation(item)}`);
    }
    showToast(`${mismatch.length} operaciones fuera de matriz`);
  } else {
    showToast(`${movedOps.length} operaciones de la OT reprogramadas`);
  }
  document.removeEventListener("pointermove", moveDrag);
  document.removeEventListener("pointerup", endDrag);
  drag = null;
  saveAndRender("", "gantt");
}

function renderLoads() {
  const perfMark = planningPerfMark("loads-render");
  renderLoadSourceSelect();
  const source = window.PlanningWorkflowCore.loadOperationsForMode(
    loadSnapshot || { operations: currentDraftScheduledOperations() },
    state.operations,
    loadMode
  );
  const loads = operatorLoadsSourceMemoized(source, state.loadWeekStart, 7);
  const week = selectedWeekRange(state.loadWeekStart);
  const weekRangeText = `${formatShortDate(week.start)} - ${formatShortDate(addDays(week.end, -1))} ${week.start.getFullYear()}`;
  els.loadWeekRange.textContent = loadSnapshot ? weekRangeText : `Semana seleccionada: ${weekRangeText}`;
  if (els.loadWeekStartInput) els.loadWeekStartInput.value = state.loadWeekStart;
  let rowNumber = 0;
  const groups = RESOURCE_CATEGORIES.map((category) => {
    const categoryRows = loads.filter((item) => resourceCategoryFor(item.operator) === category).map((item) => {
      rowNumber += 1;
      const severity = item.percent > 100 ? "danger" : item.percent < 85 ? "warn" : "";
      const profile = state.operatorProfiles[item.operator] || { name: item.operator, category };
      const loadCell = category === "FUERA_DE_PLAN"
        ? `<td class="load-percent inactive"><strong>-</strong><span>Fuera del plan</span></td>`
        : `<td class="load-percent ${severity}"><strong>${Math.round(item.percent)}%</strong><span>${formatHours(item.minutes)} / ${formatHours(item.available)}</span></td>`;
      return `<tr class="resource-row" draggable="true" data-resource-row="${escapeHtml(item.operator)}" data-resource-category="${category}" title="Arrastra para cambiar de categoria">
        <td>${rowNumber}</td>
        <td><input class="resource-person-input" data-resource="${escapeHtml(item.operator)}" type="text" value="${escapeHtml(profile.name || item.operator)}" aria-label="Nombre asignado al recurso ${escapeHtml(item.operator)}"></td>
        <td><div class="resource-cell"><strong title="Operador de la matriz de habilidades">${escapeHtml(item.operator)}</strong></div></td>
        ${loadCell}
      </tr>`;
    }).join("");
    return `<tbody class="resource-category-group" data-resource-category-drop="${category}"><tr class="load-area-heading"><th colspan="4">${escapeHtml(formatResourceCategoryLabel(category))}</th></tr>${categoryRows}</tbody>`;
  }).join("");
  els.loadList.innerHTML = `<thead><tr><th>ID</th><th>Nombre</th><th>Recurso</th><th>Carga</th></tr></thead>${groups}`;
  els.loadList.querySelectorAll(".resource-person-input").forEach((input) => {
    input.addEventListener("change", () => updateResourceProfile(input.dataset.resource, { name: input.value.trim() || input.dataset.resource }));
  });
  els.loadList.querySelectorAll("[data-resource-row]").forEach((row) => {
    row.addEventListener("dragstart", (event) => {
      resourceCategoryDrag = row.dataset.resourceRow;
      row.classList.add("dragging");
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", resourceCategoryDrag);
    });
    row.addEventListener("dragend", () => {
      row.classList.remove("dragging");
      resourceCategoryDrag = null;
      clearResourceCategoryDropTargets();
    });
  });
  els.loadList.querySelectorAll("[data-resource-category-drop]").forEach((group) => {
    group.addEventListener("dragover", (event) => {
      if (!resourceCategoryDrag) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      clearResourceCategoryDropTargets();
      group.classList.add("drag-over");
    });
    group.addEventListener("dragleave", (event) => {
      if (!group.contains(event.relatedTarget)) group.classList.remove("drag-over");
    });
    group.addEventListener("drop", (event) => {
      event.preventDefault();
      const operator = event.dataTransfer.getData("text/plain") || resourceCategoryDrag;
      const category = group.dataset.resourceCategoryDrop;
      clearResourceCategoryDropTargets();
      resourceCategoryDrag = null;
      if (!state.operators.includes(operator) || resourceCategoryFor(operator) === category) return;
      updateResourceProfile(operator, { category });
    });
  });
  planningPerfMeasure("loads-render", perfMark);
}

function clearResourceCategoryDropTargets() {
  els.loadList.querySelectorAll(".resource-category-group.drag-over").forEach((group) => group.classList.remove("drag-over"));
}

function renderBottleneckSourceSelect() {
  if (!els.bottleneckPlanSelect) return;
  syncPlanSourceSelect(els.bottleneckPlanSelect);
  els.bottleneckModeSelect.value = loadMode;
}

async function loadSelectedBottleneckPlan(snapshotId) {
  await loadSelectedPlanSnapshot(snapshotId);
}

// --- Vista Maquina (solo lectura) ---------------------------------------------------------
// Piezas pendientes por trabajo y dobladora. No escribe: ni checkpointState, ni saveState, ni
// state.planStart. Su fuente es el borrador o el ultimo plan publicado que elija el selector, en
// un espacio propio para no mover Reportes/Cargas.

function machineViewOperations() {
  if (machineSnapshotId !== "draft" && machineSnapshot) return machineSnapshot.operations || [];
  return currentDraftScheduledOperations();
}

function machineViewRows(operations) {
  const origin = machineSnapshotId === "draft" ? "draft" : machineSnapshotId;
  const statuses = statusesForPlanOrigin(origin);
  const rows = window.PlanningWorkflowCore.machinePlanRows(operations, {
    isCompleted: (op) => isPlanCompletedOperation(op, statuses),
    piecesForOt: (ot) => pendingPiecesForWorkOrder(workOrderForOt(ot)),
  });
  // La maquina que trae el plan puede faltar en el catalogo (o estar apartada). Primero se
  // completan maquina y parte desde la OT para que la fila no salga vacia; las columnas que no
  // existen en el catalogo se agregan al final en `machineColumns`.
  return rows.map((row) => {
    const workOrder = workOrderForOt(row.ot);
    return {
      ...row,
      parte: row.parte || String(workOrder?.item || "").trim(),
    };
  });
}

function machineColumns(rows) {
  const machines = (Array.isArray(state.machines) ? state.machines : [])
    .filter((machine) => machine && machine.id && machine.excluded !== true && machine.active !== false)
    .map((machine) => String(machine.id).trim())
    .filter(Boolean)
    .sort((left, right) => left.localeCompare(right, "es", { numeric: true }));
  for (const row of rows) {
    if (row.maquina && !machines.includes(row.maquina)) machines.push(row.maquina);
  }
  return machines;
}

function machineIsoDate(value) {
  const match = String(value || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return null;
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

function machineDisplayDate(value) {
  const date = machineIsoDate(value);
  return date ? formatShortDate(date) : String(value || "");
}

// Rojo cuando el dia es laborable para la planta y esa maquina no tiene ventana. Se le pasa una
// copia del estado con cache nueva: `PlannerCore.effectiveWindows` guarda en `state.__windowCache`
// y nadie lo invalida al editar el calendario.
function machineDownOnDate(machine, isoDate) {
  if (!machine || !isoDate) return false;
  if (!window.PlannerCore?.effectiveWindows) return false;
  const date = machineIsoDate(isoDate);
  if (!date) return false;
  const readState = { ...state, __windowCache: new Map() };
  const plantWindows = window.PlannerCore.effectiveWindows(readState, date, "", "");
  if (!plantWindows.length) return false;
  return window.PlannerCore.effectiveWindows(readState, date, "", machine).length === 0;
}

function machineSearchQuery() {
  return String(els.machineSearchInput?.value || "").trim().toLowerCase();
}

function machineFilteredRows(rows) {
  const query = machineSearchQuery();
  if (!query) return rows;
  return rows.filter((row) => [row.ot, row.parte, row.herramental].some((value) => String(value || "").toLowerCase().includes(query)));
}

function syncMachinePlanSelect() {
  const select = els.machinePlanSelect;
  if (!select) return;
  const { allowedSnapshots, options } = planSourceOptionsMarkup();
  const loadingOption = planSnapshotsLoading ? `<option value="" disabled>Cargando planes...</option>` : "";
  select.innerHTML = `<option value="draft">Borrador</option>${loadingOption}${options}`;
  // El selector tiene su propio id seleccionado (F55): `syncPlanSourceSelect` marcaria segun
  // reportSnapshot y devolveria la vista a Borrador aunque aqui se este viendo un plan publicado.
  const selectedId = machineSnapshotId !== "draft" && allowedSnapshots.some((item) => item.snapshotId === machineSnapshotId)
    ? machineSnapshotId
    : "draft";
  select.value = selectedId;
}

async function loadSelectedMachinePlan(snapshotId) {
  const id = String(snapshotId || "draft").trim() || "draft";
  machineSnapshotId = id;
  const requestVersion = ++machineSourceLoadVersion;
  if (id === "draft") {
    machineSnapshot = null;
    setPlanSourceControlsDisabled(false);
    renderMachineView();
    return;
  }
  setPlanSourceControlsDisabled(true);
  try {
    const snapshot = await fetchPlanSnapshot(id);
    if (requestVersion !== machineSourceLoadVersion) return;
    machineSnapshot = {
      ...snapshot,
      snapshotId: id,
      operations: (snapshot.operations || []).map((op, index) => normalizeOperation({
        ...op,
        id: op.id || `snapshot-${id}-${index + 1}`,
      }, index)),
    };
  } catch (error) {
    if (requestVersion !== machineSourceLoadVersion) return;
    machineSnapshot = null;
    machineSnapshotId = "draft";
    showToast(`No se pudo abrir el plan guardado: ${error.message}`);
  } finally {
    if (requestVersion === machineSourceLoadVersion) setPlanSourceControlsDisabled(false);
  }
  renderMachineView();
}

function renderMachineView() {
  if (!els.machinePlanTable) return;
  const workspace = document.querySelector(".workspace");
  if (workspace && workspace.dataset.section !== "maquina") return;
  syncMachinePlanSelect();
  const rows = machineViewRows(machineViewOperations());
  const visibleRows = machineFilteredRows(rows);
  const columns = machineColumns(rows);
  if (!columns.length) {
    els.machinePlanTable.innerHTML = `<tbody><tr><td class="machine-empty">No hay maquinas activas en el catalogo. Agrega una en Catalogos para ver las piezas pendientes por maquina.</td></tr></tbody>`;
    return;
  }
  const header = `<thead><tr>
    <th class="machine-col-date">Fecha</th>
    <th class="machine-col-ot">OT</th>
    <th class="machine-col-part">Parte</th>
    <th class="machine-col-tool">Herramental</th>
    ${columns.map((machine) => `<th class="machine-col-machine">${escapeHtml(machine)}</th>`).join("")}
  </tr></thead>`;
  const body = visibleRows.map((row) => {
    const cells = columns.map((machine) => {
      if (machineDownOnDate(machine, row.fecha)) {
        return `<td class="machine-cell machine-cell--down" aria-label="Maquina en paro"></td>`;
      }
      if (machine !== row.maquina) return `<td class="machine-cell"></td>`;
      if (row.cambio) {
        return `<td class="machine-cell machine-cell--tool" title="${escapeHtml(row.cambioTexto)}">${escapeHtml(row.cambioTexto)}</td>`;
      }
      return `<td class="machine-cell machine-cell--pieces">${escapeHtml(row.piezas)}</td>`;
    }).join("");
    return `<tr class="${row.cambio ? "machine-row--change" : ""}">
      <td class="machine-col-date"><span>${escapeHtml(machineDisplayDate(row.fecha))}</span><small>${escapeHtml(row.hora ? row.hora.slice(0, 5) : "")}</small></td>
      <td class="machine-col-ot">${escapeHtml(row.ot)}</td>
      <td class="machine-col-part">${escapeHtml(row.parte || "SIN ARTICULO")}</td>
      <td class="machine-col-tool">${escapeHtml(row.herramental || "SIN HERRAMENTAL")}</td>
      ${cells}
    </tr>`;
  }).join("");
  els.machinePlanTable.innerHTML = `${header}<tbody>${body || `<tr><td class="machine-empty" colspan="${4 + columns.length}">${rows.length ? "Ningun trabajo coincide con la busqueda." : "No hay operaciones de doblado programadas en el plan."}</td></tr>`}</tbody>`;
}

function exportMachineXlsx() {
  const rows = machineViewRows(machineViewOperations());
  const visibleRows = machineFilteredRows(rows);
  const columns = machineColumns(rows);
  const headers = ["Fecha", "Hora", "OT", "Parte", "Herramental", ...columns];
  const data = visibleRows.map((row) => [
    row.fecha,
    row.hora,
    row.ot,
    row.parte,
    row.herramental,
    ...columns.map((machine) => {
      if (machineDownOnDate(machine, row.fecha)) return "";
      if (machine !== row.maquina) return "";
      return row.cambio ? row.cambioTexto : row.piezas;
    }),
  ]);
  const bytes = buildXlsxBytes(headers, data, "Maquina");
  downloadBlob(bytes, "maquina.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
}

function renderSaturation() {
  if (document.querySelector(".workspace")?.dataset.view !== "saturation") return;
  const perfMark = planningPerfMark("saturation-render");
  renderBottleneckSourceSelect();
  const source = window.PlanningWorkflowCore.loadOperationsForMode(
    loadSnapshot || { operations: currentDraftScheduledOperations() },
    state.operations,
    loadMode
  );
  const week = selectedWeekRange(state.loadWeekStart);
  const weekRangeText = `${formatShortDate(week.start)} - ${formatShortDate(addDays(week.end, -1))} ${week.start.getFullYear()}`;
  els.bottleneckWeekRange.textContent = loadSnapshot ? weekRangeText : `Semana seleccionada: ${weekRangeText}`;

  const loads = operatorLoadsSourceMemoized(source, state.loadWeekStart, 7);
  const saturated = loads.filter((item) => item.percent > 100);
  // MEDIDO 2026-11-01, DECISION DEL USUARIO: se quita la tabla de "Cuello de botella operador".
  if (els.bottleneckOperators) els.bottleneckOperators.innerHTML = "";

  const weekOperations = operationsForWeekSource(source, "", state.loadWeekStart)
    .filter((op) => !isToolChangeReportOperation(op) && !isSubcontractAppOperation(op) && op.operador !== "SUBCONTRATO");
  const top = weekOperations
    .map((op) => ({ op, minutes: operationDuration(op) }))
    .sort((a, b) => b.minutes - a.minutes)
    .slice(0, 10);
  els.bottleneckOperations.innerHTML = `
    <thead><tr><th>OT</th><th>Operacion</th><th>Articulo</th><th>Operador</th><th>Maquina</th><th>Inicio</th><th>Duracion</th></tr></thead>
    <tbody>${top.length ? top.map(({ op, minutes }) => {
      const start = opStart(op);
      const description = op.descripcion || `CT ${op.ct}`;
      const workOrder = workOrderForOt(op.ot);
      const articulo = op.parte || workOrder?.item || "";
      return `<tr>
        <td>${escapeHtml(op.ot)}</td>
        <td>${escapeHtml(description)}</td>
        <td>${escapeHtml(articulo)}</td>
        <td>${escapeHtml(op.operador || "")}</td>
        <td>${escapeHtml(op.maquina || "")}</td>
        <td>${start ? `${escapeHtml(formatShortDate(start))} ${escapeHtml(op.horaInicio || "")}` : "-"}</td>
        <td class="load-percent danger"><strong>${formatHours(minutes)}</strong><span>${formatMinutes(minutes)}</span></td>
      </tr>`;
    }).join("") : `<tr><td colspan="7" class="bottleneck-empty">Sin operaciones en la semana</td></tr>`}</tbody>
  `;
  planningPerfMeasure("saturation-render", perfMark);
}

function focusCapabilityPlanState(key) {
  const control = [...els.matrixWrap.querySelectorAll("[data-capability-plan-state]")]
    .find((item) => item.dataset.capabilityPlanState === key);
  if (control) control.focus();
}

function renderMatrix() {
  renderOperationCatalogSelect();
  const operators = state.operators;
  const capabilities = getCapabilityRows();
  const filteredCapabilities = window.PlannerCore.filterCapabilities(capabilities, state.matrixSearch);
  els.matrixSearchInput.value = state.matrixSearch;
  els.matrixSearchCount.textContent = `${filteredCapabilities.length} de ${capabilities.length} operaciones`;
  els.clearMatrixSearchBtn.disabled = !state.matrixSearch;
  const header = `<thead><tr>
      <th>Operacion / CT</th>
      <th>Capacidad</th>
      <th>Solapamiento %</th>
      <th>Eficiencia %</th>
      ${operators.map((operator) => `<th>
        <div class="operator-heading">
          <input class="operator-name-input" data-operator="${escapeHtml(operator)}" type="text" value="${escapeHtml(operator)}" aria-label="Nombre del operador ${escapeHtml(operator)}" title="Editar nombre del operador" spellcheck="false">
          <button class="matrix-delete operator-delete" type="button" data-remove-operator="${escapeHtml(operator)}" aria-label="Eliminar operador ${escapeHtml(operator)}" title="Eliminar operador">
            <svg viewBox="0 0 24 24"><path d="M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13M10 11v5M14 11v5"/></svg>
          </button>
        </div>
        <label class="operator-performance-field"><span>Rend. %</span><input class="operator-performance-input" type="number" min="1" max="300" step="5" data-operator="${escapeHtml(operator)}" value="${escapeHtml(operatorPerformanceForOperator(operator))}" aria-label="Rendimiento general de ${escapeHtml(operator)}"></label>
      </th>`).join("")}
    </tr></thead>`;
  const rows = [];

  for (const capability of filteredCapabilities) {
    const capacityMode = capacityModeForCapability(capability);
    const rule = state.operationRules[capability.key] || state.operationRules[capability.ct] || {};
    const mandatory = normalizeHeader(capability.key) === normalizeHeader(TOOL_CHANGE_CAPABILITY.key);
    const excluded = !mandatory && state.excludedCapabilities.includes(capability.key);
    const hasAssignedOperator = operators.some((operator) => isOperatorSkilledForCapability(capability, operator));
    const rowClasses = [];
    if (excluded) rowClasses.push("matrix-row-excluded");
    if (!hasAssignedOperator) rowClasses.push("matrix-row-no-operator");
    rows.push(`<tr${rowClasses.length ? ` class="${rowClasses.join(" ")}"` : ""}>
      <td>
        <div class="capability-heading">
          <div>
            <strong>${escapeHtml(capability.label)}</strong>
            <span class="matrix-sub">CT ${escapeHtml(capability.ct)} - ${capability.count} ops en el plan</span>
            ${hasAssignedOperator ? "" : '<span class="matrix-sub" style="color:#a1332c;font-weight:700">Sin operador habilitado</span>'}
            <div class="capability-plan-controls">
              <select class="capability-plan-state" data-capability-plan-state="${escapeHtml(capability.key)}" aria-label="Uso de ${escapeHtml(capability.label)} en el plan"${mandatory ? ' disabled aria-disabled="true"' : ""}>
                <option value="USE"${excluded ? "" : " selected"}>Usar en el plan</option>
                ${mandatory ? "" : `<option value="EXCLUDE"${excluded ? " selected" : ""}>Excluir del plan</option>`}
              </select>
              ${excluded ? '<span class="matrix-excluded-badge">Excluida</span>' : ""}
              ${hasAssignedOperator ? "" : '<span class="matrix-no-operator-badge">Sin operador</span>'}
            </div>
          </div>
          <button class="matrix-delete capability-delete" type="button" data-remove-capability="${escapeHtml(capability.key)}" aria-label="Eliminar operacion ${escapeHtml(capability.label)}" title="Eliminar de la matriz">
            <svg viewBox="0 0 24 24"><path d="M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13M10 11v5M14 11v5"/></svg>
          </button>
        </div>
      </td>
      <td class="capacity-mode-cell">
        <select class="capacity-mode-select" data-capacity-key="${escapeHtml(capability.key)}" aria-label="Capacidad de ${escapeHtml(capability.label)}">
          <option value="FINITA"${capacityMode === "FINITA" ? " selected" : ""}>Finita</option>
          <option value="NO_FINITA"${capacityMode === "NO_FINITA" ? " selected" : ""}>No finita</option>
        </select>
      </td>
      <td class="overlap-cell"><div class="percent-input"><input class="matrix-overlap-input" type="number" min="0" max="100" step="5" data-rule-key="${escapeHtml(capability.key)}" value="${escapeHtml(Math.round(Number(rule.overlap == null ? 1 : rule.overlap) * 100))}" aria-label="Solapamiento de ${escapeHtml(capability.label)} en porcentaje"><span>%</span></div></td>
      <td class="efficiency-cell"><div class="percent-input"><input class="matrix-efficiency-input" type="number" min="1" max="100" step="1" data-rule-key="${escapeHtml(capability.key)}" value="${escapeHtml(Math.max(1, Math.min(100, Number(rule.efficiency ?? rule.eficiencia) || 100)))}" aria-label="Eficiencia de ${escapeHtml(capability.label)} en porcentaje"><span>%</span></div></td>
      ${operators
      .map((operator) => {
        const enabled = isOperatorSkilledForCapability(capability, operator);
        return `<td class="skill-cell">
          <label class="matrix-skill-toggle" title="${enabled ? "Operador habilitado" : "Operador no habilitado"}">
            <input class="matrix-operator-check" type="checkbox" data-key="${escapeHtml(capability.key)}" data-operator="${escapeHtml(operator)}" aria-label="Habilitar ${escapeHtml(operator)} para ${escapeHtml(capability.label)}" aria-checked="${enabled ? "true" : "false"}"${enabled ? " checked" : ""}>
            <span class="matrix-checkmark" aria-hidden="true"></span>
          </label>
        </td>`;
      })
      .join("")}</tr>`);
  }

  if (!rows.length) {
    els.matrixWrap.innerHTML = '<div class="matrix-empty" role="status">Sin operaciones que coincidan</div>';
    return;
  }
  els.matrixWrap.innerHTML = `<table class="matrix-table">${header}<tbody>${rows.join("")}</tbody></table>`;
  els.matrixWrap.querySelectorAll("[data-capability-plan-state]").forEach((select) => {
    select.addEventListener("change", () => {
      checkpointState();
      const key = select.dataset.capabilityPlanState;
      const excluded = select.value === "EXCLUDE";
      state.excludedCapabilities = excluded
        ? uniq([...state.excludedCapabilities, key])
        : state.excludedCapabilities.filter((item) => item !== key);
      invalidateCurrentPlanOperationsCache();
      rememberLocalCapabilityConfigEdit();
      saveAndRender(excluded ? "Operacion excluida del plan" : "Operacion reactivada en el plan", "matrix");
      focusCapabilityPlanState(key);
    });
  });
  els.matrixWrap.querySelectorAll(".matrix-operator-check").forEach((input) => {
    input.addEventListener("change", () => {
      checkpointState();
      input.setAttribute("aria-checked", String(input.checked));
      const capability = getCapabilityRows().find((row) => row.key === input.dataset.key);
      toggleMatrix(input.dataset.key, input.dataset.operator, input.checked, capability);
      saveAndRender("Matriz actualizada", "matrix");
    });
  });
  els.matrixWrap.querySelectorAll(".matrix-overlap-input").forEach((input) => {
    input.addEventListener("change", () => {
      checkpointState();
      const percent = Math.max(0, Math.min(100, Number(input.value) || 0));
      updateOperationRule(input.dataset.ruleKey, { overlap: percent / 100 });
    });
  });
  els.matrixWrap.querySelectorAll(".matrix-efficiency-input").forEach((input) => {
    input.addEventListener("change", () => {
      checkpointState();
      const percent = Math.max(1, Math.min(100, Number(input.value) || 100));
      updateOperationRule(input.dataset.ruleKey, { efficiency: percent });
    });
  });
  els.matrixWrap.querySelectorAll(".operator-performance-input").forEach((input) => {
    input.addEventListener("change", () => {
      checkpointState();
      const percent = Math.max(1, Math.min(300, Number(input.value) || 100));
      state.operatorPerformance[input.dataset.operator] = percent;
      rememberLocalCapabilityConfigEdit();
      saveAndRender("Rendimiento del operador actualizado", "matrix");
    });
  });
  els.matrixWrap.querySelectorAll(".operator-name-input").forEach((input) => {
    input.addEventListener("change", () => renameOperator(input.dataset.operator, input.value));
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        input.blur();
      }
      if (event.key === "Escape") {
        input.value = input.dataset.operator;
        input.blur();
      }
    });
  });
  els.matrixWrap.querySelectorAll(".capacity-mode-select").forEach((select) => {
    select.addEventListener("change", () => {
      checkpointState();
      state.capacityModes[select.dataset.capacityKey] = normalizeCapacityMode(select.value);
      rememberLocalCapabilityConfigEdit();
      saveAndRender(`Capacidad ${select.value === "FINITA" ? "finita" : "no finita"} aplicada`, "matrix");
    });
  });
  els.matrixWrap.querySelectorAll("[data-remove-capability]").forEach((button) => {
    button.addEventListener("click", () => removeCapability(button.dataset.removeCapability));
  });
  els.matrixWrap.querySelectorAll("[data-remove-operator]").forEach((button) => {
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      removeOperator(button.dataset.removeOperator);
    });
  });
}

function renderOperationCatalogSelect() {
  const configured = new Set(getCapabilityRows().map((item) => capabilityKey(item.ct, item.label)));
  const available = (state.operationCatalog || []).filter((item) => (
    item.active !== false &&
    !window.PlannerCore.isSpecialSubcontractCapability(item) &&
    !configured.has(capabilityKey(item.ct, item.label))
  ));
  els.newCtInput.innerHTML = [
    `<option value="">${available.length ? "Selecciona una operacion de NetSuite" : "No hay operaciones pendientes"}</option>`,
    ...available.map((item) => `<option value="${escapeHtml(item.key)}">CT ${escapeHtml(item.ct)} - ${escapeHtml(item.label)}</option>`),
  ].join("");
  els.newCtInput.disabled = available.length === 0;
  els.addCtBtn.disabled = available.length === 0;
}

function renderConfiguration() {
  renderToolCatalog();
  renderMachines();
  renderWorkSchedule();
  renderDailyBreaks();
  renderCalendarExceptions();
  renderSubcontracts();
  renderOtTypes();
  renderArticleConfigurations();
  renderArticuloClasificaciones();
  renderInspectionRouteCatalog();
  renderWeeklyReleaseTarget();
  renderHorizonConfiguration();
  renderFlowBalanceConfiguration();
}

function inspectionRouteCatalogVisibleRows() {
  return window.InspectionCore.filterInspectionRouteRows(
    inspectionRouteCatalogRows,
    els.inspectionRouteCatalogSearch.value,
  );
}

function renderInspectionRouteCatalog() {
  if (!els.inspectionRouteCatalogTable) return;
  const visibleRows = inspectionRouteCatalogVisibleRows();
  const hasLoadError = Boolean(inspectionRouteCatalogLoadError);
  els.inspectionRouteCatalogError.hidden = !hasLoadError;
  els.inspectionRouteCatalogErrorMessage.textContent = inspectionRouteCatalogLoadError;
  els.refreshInspectionRouteCatalogBtn.disabled = inspectionRouteCatalogLoading;
  els.retryInspectionRouteCatalogBtn.disabled = inspectionRouteCatalogLoading;
  let body = visibleRows.map((row, index) => `<tr>
    <td>${escapeHtml(row.article)}</td>
    <td>${escapeHtml(row.material) || '<span class="planning-muted">(dibujo de la OT)</span>'}</td>
    <td>${escapeHtml(row.route || "")}</td>
    <td>${escapeHtml(row.updated || "")}</td>
    <td><button class="button small" type="button" data-edit-inspection-route="${index}">Editar</button></td>
  </tr>`).join("");
  if (inspectionRouteCatalogLoading && !inspectionRouteCatalogRows.length) body = emptyTableRow(5, "Cargando tramos...");
  else if (!body) {
    const message = hasLoadError && !inspectionRouteCatalogRows.length
      ? "No se pudieron cargar los tramos"
      : (inspectionRouteCatalogRows.length ? "No hay tramos que coincidan con la búsqueda" : "No hay tramos registrados");
    body = emptyTableRow(5, message);
  }
  els.inspectionRouteCatalogTable.innerHTML = `<thead><tr><th>Artículo</th><th>Material</th><th>Tramo</th><th>Última modificación</th><th></th></tr></thead><tbody>${body}</tbody>`;
  els.inspectionRouteCatalogTable.querySelectorAll("[data-edit-inspection-route]").forEach((button) => {
    button.addEventListener("click", () => editInspectionRouteCatalogRow(Number(button.dataset.editInspectionRoute)));
  });
}

async function loadInspectionRouteCatalog(force = false) {
  if (inspectionRouteCatalogLoading || (inspectionRouteCatalogReady && !force)) return;
  inspectionRouteCatalogLoading = true;
  renderInspectionRouteCatalog();
  try {
    const result = await PPSupabaseBridgeReplacement.getInspectionDrawingRoutes("");
    if (!result?.ok) throw new Error(result?.error || "No se pudieron cargar los tramos");
    inspectionRouteCatalogRows = window.InspectionCore.inspectionRouteRows(result.data || []);
    inspectionRouteCatalogReady = true;
    inspectionRouteCatalogLoadError = "";
  } catch (error) {
    inspectionRouteCatalogLoadError = `No se pudieron cargar los tramos: ${error.message || String(error)}`;
    showToast(inspectionRouteCatalogLoadError, 9000);
  } finally {
    inspectionRouteCatalogLoading = false;
    renderInspectionRouteCatalog();
  }
}

async function editInspectionRouteCatalogRow(index) {
  const row = inspectionRouteCatalogVisibleRows()[index];
  if (!row) return;
  await openPlanningDialog({
    title: row.material ? "Editar tramo" : "Editar dibujo de la OT",
    // MEDIDO 2026-10-01 (RULE-INS-001): la fila con material VACIO no es un tramo a
    // medio llenar, es el dibujo a NIVEL DE ORDEN DE TRABAJO. Si el dialogo se titula
    // "Editar tramo" sobre esa fila, el titulo dice una cosa y la fila es otra, y
    // la primera vez que alguien lo ve piensa que la tabla esta mal.
    summary: row.material ? `${row.article} · ${row.material}` : `${row.article} · dibujo de la OT (sin material)`,
    // MEDIDO 2026-10-01 (RULE-INS-001): en la fila con material VACIO NO se ofrece
    // un campo de Tramo, porque el tramo de esa fila no se consulta nunca: es el
    // DIBUJO A NIVEL DE ORDEN DE TRABAJO, que se busca por la clave `articulo + '|'`
    // (PP_Inspection_articleDrawingMatchV2_). Ofrecerlo seria pedir un dato que se
    // guarda y no vuelve a usarse, y el que lo escribiera no tendria manera de saber
    // que no sirvio para nada. El dibujo de esa fila se edita en la hoja de
    // inspeccion, que si lo manda; aqui se dice eso en vez de mostrar un campo.
    body: row.material
      ? `<p id="inspectionRouteDialogError" class="planning-error" role="alert" hidden></p>
      <div class="planning-requirement-fields inspection-route-dialog-fields">
        <label>Artículo<input type="text" name="inspection_article" value="${escapeHtml(row.article)}" readonly></label>
        <label>Material<input type="text" name="inspection_material" value="${escapeHtml(row.material)}" readonly></label>
        <label>Tramo<input type="text" name="inspection_route" value="${escapeHtml(row.route)}" autofocus></label>
      </div>`
      : `<p id="inspectionRouteDialogError" class="planning-error" role="alert" hidden></p>
      <div class="planning-requirement-fields inspection-route-dialog-fields">
        <label>Artículo<input type="text" name="inspection_article" value="${escapeHtml(row.article)}" readonly></label>
        <label>Material<input type="text" value="(dibujo de la OT, sin material)" readonly></label>
        <label>Dibujo<input type="text" value="${escapeHtml(row.drawing)}" readonly></label>
      </div>
      <p class="planning-inline-warning">Esta fila es el DIBUJO DEL ARTÍCULO COMPLETO, no un tramo de material. Se usa cuando la hoja de inspección se imprime sin dibujo de conjunto. El dibujo se cambia en la hoja de inspección, no aquí.</p>`,
    // Y el boton NO dice "Guardar" en la fila del dibujo, y el submit NO escribe.
    // Escribir un tramo vacio en esa fila seria un PUT con un dato que no se consulta,
    // y la tabla devolveria ok: true: el mas pequeno de los fallos silenciosos que
    // existen, porque el unico rastro es una fila que cambio sin que nadie lo pidiera.
    confirmLabel: row.material ? "Guardar tramo" : "Cerrar",
    submit: async (values) => {
      if (!row.material) return true;
      const attemptedRoute = String(values.inspection_route || "");
      const payload = window.InspectionCore.inspectionRouteSavePayload(row, attemptedRoute);
      const errorElement = els.planningDialogBody.querySelector("#inspectionRouteDialogError");
      errorElement.textContent = "";
      errorElement.hidden = true;
      try {
        const result = await PPSupabaseBridgeReplacement.saveInspectionLink(payload);
        if (!result?.ok) throw new Error(result?.error || "No se pudo guardar el tramo");
        const saved = { ...payload, ...(result.data || {}) };
        inspectionRouteCatalogRows = window.InspectionCore.applyInspectionRouteSave(inspectionRouteCatalogRows, row, saved);
        renderInspectionRouteCatalog();
        showToast("Tramo actualizado");
        return saved;
      } catch (error) {
        const message = `No se pudo guardar el tramo: ${error.message || String(error)}`;
        errorElement.textContent = message;
        errorElement.hidden = false;
        showToast(message, 9000);
        return false;
      }
    },
  });
}

function renderWeeklyReleaseTarget() {
  const target = Math.max(0, Number(state.settings?.weeklyReleaseTarget) || DEFAULT_WEEKLY_RELEASE_TARGET);
  els.weeklyReleaseTargetInput.value = target.toLocaleString("es-MX", { minimumFractionDigits: 0, maximumFractionDigits: 0 });
}

// El horizonte es del plan, pero su control vive en Catalogos (antes estaba en el panel del
// Gantt). Se pinta con el valor guardado; si un plan viejo trae 14 o 20, la opcion se agrega
// para que el control no quede en blanco.
function renderHorizonConfiguration() {
  const select = els.horizonDaysInput;
  if (!select) return;
  const value = Math.max(1, Math.min(45, Number(state.horizonDays) || DEFAULT_HORIZON_DAYS));
  const valueText = String(value);
  if (!Array.from(select.options).some((option) => option.value === valueText)) {
    const extra = document.createElement("option");
    extra.value = valueText;
    extra.textContent = `${value} dias`;
    select.appendChild(extra);
  }
  select.value = valueText;
}

function renderFlowBalanceConfiguration() {
  if (!els.flowBalancedEnabledInput) return;
  const settings = state.settings || {};
  els.flowBalancedEnabledInput.checked = settings.flowBalancedEnabled !== false;
  els.flowWipTargetInput.value = String(Math.min(50, Math.max(1, Math.round(Number(settings.flowWipTarget) || 10))));
  const optimization = state.lastSchedule?.optimization;
  if (!optimization?.metrics) {
    els.flowOptimizationDiagnostics.hidden = true;
    els.flowOptimizationDiagnostics.textContent = "";
    return;
  }
  const metrics = optimization.metrics;
  const resourceUtilization = Object.values(metrics.resourceUtilization || {});
  const utilization = resourceUtilization.length
    ? Math.round(resourceUtilization.reduce((sum, value) => sum + Number(value || 0), 0) / resourceUtilization.length * 100)
    : 0;
  const strategy = String(optimization.selectedStrategy || "balanced").replace(/_/g, " ");
  els.flowOptimizationDiagnostics.hidden = false;
  els.flowOptimizationDiagnostics.textContent = `Estrategia: ${strategy} · Flujo promedio: ${Number(metrics.averageFlowMinutes || 0)} min · WIP maximo: ${Number(metrics.maxWip || 0)} · Huecos evitables: ${Number(metrics.avoidableIdleMinutes || 0)} min · Cambios de herramental: ${Number(metrics.toolChanges || 0)} · Utilizacion: ${utilization}%`;
}

function renderWorkSchedule() {
  const days = [
    ["MON", "Lunes"], ["TUE", "Martes"], ["WED", "Miercoles"], ["THU", "Jueves"],
    ["FRI", "Viernes"], ["SAT", "Sabado"], ["SUN", "Domingo"],
  ];
  els.workScheduleTable.innerHTML = `<thead><tr><th>Dia</th><th>Laboral</th><th>Inicio</th><th>Fin</th></tr></thead><tbody>${days.map(([key, label]) => {
    const item = state.workSchedule[key] || DEFAULT_WORK_SCHEDULE[key];
    return `<tr><td><strong>${label}</strong></td><td><input class="work-day-enabled" data-day="${key}" type="checkbox" aria-label="${label} laboral"${item.enabled !== false ? " checked" : ""}></td><td><input class="inline-edit work-day-start" data-day="${key}" type="time" value="${escapeHtml(item.start)}" aria-label="Inicio ${label}"${item.enabled === false ? " disabled" : ""}></td><td><input class="inline-edit work-day-end" data-day="${key}" type="time" value="${escapeHtml(item.end)}" aria-label="Fin ${label}"${item.enabled === false ? " disabled" : ""}></td></tr>`;
  }).join("")}</tbody>`;
  els.workScheduleTable.querySelectorAll("input").forEach((input) => {
    input.addEventListener("change", () => {
      checkpointState();
      const key = input.dataset.day;
      const current = state.workSchedule[key] || deepClone(DEFAULT_WORK_SCHEDULE[key]);
      if (input.classList.contains("work-day-enabled")) current.enabled = input.checked;
      if (input.classList.contains("work-day-start")) current.start = input.value;
      if (input.classList.contains("work-day-end")) current.end = input.value;
      state.workSchedule[key] = current;
      localStorage.setItem("pp_workSchedule", JSON.stringify(state.workSchedule));
      saveAndRender("Horario laboral actualizado", "catalogs");
    });
  });
}

function renderDailyBreaks() {
  const rows = [
    ["MEAL", "Comida", "Detiene toda la planta diariamente"],
    ["PRODUCTION", "Pausa de produccion", "Evento diario para toda la planta"],
  ];
  els.dailyBreaksTable.innerHTML = `<thead><tr><th>Evento</th><th>Activo</th><th>Inicio</th><th>Fin</th></tr></thead><tbody>${rows.map(([key, label, note]) => {
    const item = state.dailyBreaks[key] || DEFAULT_DAILY_BREAKS[key];
    return `<tr><td><strong>${label}</strong><span class="status-note">${note}</span></td><td><input class="daily-break-enabled" data-break="${key}" type="checkbox" aria-label="Activar ${label}"${item.enabled ? " checked" : ""}></td><td><input class="inline-edit daily-break-start" data-break="${key}" type="time" value="${escapeHtml(item.start)}" aria-label="Inicio ${label}"></td><td><input class="inline-edit daily-break-end" data-break="${key}" type="time" value="${escapeHtml(item.end)}" aria-label="Fin ${label}"></td></tr>`;
  }).join("")}</tbody>`;
  els.dailyBreaksTable.querySelectorAll("input").forEach((input) => {
    input.addEventListener("change", () => {
      const key = input.dataset.break;
      const current = { ...(state.dailyBreaks[key] || DEFAULT_DAILY_BREAKS[key]) };
      if (input.classList.contains("daily-break-enabled")) current.enabled = input.checked;
      if (input.classList.contains("daily-break-start")) current.start = input.value;
      if (input.classList.contains("daily-break-end")) current.end = input.value;
      if (!current.start || !current.end || current.end <= current.start) {
        showToast("La hora final de la pausa debe ser posterior a la inicial");
        renderDailyBreaks();
        return;
      }
      checkpointState();
      state.dailyBreaks[key] = current;
      saveAndRender(`${key === "MEAL" ? "Horario de comida" : "Pausa de produccion"} actualizado`, "catalogs");
      // persistir en localStorage para que catalog-boot lo recoja al recargar
      try { localStorage.setItem("pp_dailyBreaks", JSON.stringify(state.dailyBreaks)); } catch (_) {}
      // Forzar guardado inmediato para que Supabase tenga el valor real antes de que
      // el timer de 900ms del arranque (u otro) pueda pisarlo con defaults.
      window.clearTimeout(appSheetSaveTimer);
      appSheetSaveTimer = null;
      appSheetDirtyScopes.add("catalogs");
      void saveAppSheet(false);
    });
  });
}

function toolCatalogValues(field, currentValue = "") {
  return uniq([
    ...state.toolCatalog
      .filter((item) => item.active !== false)
      .map((item) => cleanToolValue(item[field]))
      .filter(Boolean),
    cleanToolValue(currentValue),
  ].filter(Boolean)).sort((a, b) => a.localeCompare(b, "es", { numeric: true }));
}

function catalogSelectOptions(values, currentValue, emptyLabel) {
  const current = cleanToolValue(currentValue);
  return `<option value="">${escapeHtml(emptyLabel)}</option>${values
    .map((value) => `<option value="${escapeHtml(value)}"${normalizeStatus(value) === normalizeStatus(current) ? " selected" : ""}>${escapeHtml(value)}</option>`)
    .join("")}<option value="${CUSTOM_CATALOG_VALUE}">+ Registrar nuevo</option>`;
}

function updateCatalogCustomInput(select, input) {
  const custom = select.value === CUSTOM_CATALOG_VALUE && !select.disabled;
  input.hidden = !custom;
  input.disabled = !custom;
  input.required = custom;
  if (!custom) input.value = "";
}

function selectedCatalogInputValue(select, input) {
  return cleanToolValue(select.value === CUSTOM_CATALOG_VALUE ? input.value : select.value);
}

function renderToolCatalog() {
  const currentPart = els.toolPartInput.value;
  const currentHerramental = els.toolHerrInput.value;
  const currentKit = els.toolKitInput.value;
  const assemblyItems = netSuiteAssemblyItems();
  els.toolPartInput.innerHTML = `<option value="">Selecciona un ensamble</option>${assemblyItems.map((item) => {
    const label = item.description ? `${item.part} - ${item.description}` : item.part;
    return `<option value="${escapeHtml(item.part)}">${escapeHtml(label)}</option>`;
  }).join("")}`;
  if (assemblyItems.some((item) => item.part === currentPart)) els.toolPartInput.value = currentPart;
  els.toolPartInput.disabled = assemblyItems.length === 0;
  const herramentales = toolCatalogValues("herramental");
  const kits = toolCatalogValues("kitHerramental");
  els.toolHerrInput.innerHTML = catalogSelectOptions(herramentales, currentHerramental, "Selecciona un herramental");
  els.toolKitInput.innerHTML = catalogSelectOptions(kits, currentKit, "Sin kit");
  if (currentHerramental === CUSTOM_CATALOG_VALUE) els.toolHerrInput.value = CUSTOM_CATALOG_VALUE;
  if (currentKit === CUSTOM_CATALOG_VALUE) els.toolKitInput.value = CUSTOM_CATALOG_VALUE;
  updateCatalogCustomInput(els.toolHerrInput, els.toolHerrNewInput);
  updateCatalogCustomInput(els.toolKitInput, els.toolKitNewInput);

  const rows = [...state.toolCatalog]
    .sort((a, b) => String(a.part || "").localeCompare(String(b.part || ""), "es", { numeric: true }))
    .map((item) => `<tr>
      <td>${escapeHtml(item.part)}</td>
      <td>${escapeHtml(item.herramental || "SIN HERRAMENTAL")}</td>
      <td>${escapeHtml(item.kitHerramental || "SIN KIT")}</td>
      <td>${escapeHtml(formatMinutes(item.toolSetupMinutes))}</td>
      <td>${escapeHtml(formatMinutes(item.kitSetupMinutes))}</td>
      <td><button class="table-action" type="button" data-delete-tool="${escapeHtml(item.id)}" aria-label="Eliminar configuracion">&times;</button></td>
    </tr>`).join("");
  els.toolCatalogTable.innerHTML = `<thead><tr><th>Parte</th><th>Herramental</th><th>Kit</th><th>Cambio herr.</th><th>Cambio kit</th><th></th></tr></thead><tbody>${rows || emptyTableRow(6, "Sin herramentales configurados")}</tbody>`;
  els.toolCatalogTable.querySelectorAll("[data-delete-tool]").forEach((button) => {
    button.addEventListener("click", () => {
      // La intencion ANTES de quitarla del estado: registrarBorrado deriva la clave de la
      // fila tal como esta hoy (RULE-SUP-061).
      const quitado = state.toolCatalog.find((item) => item.id === button.dataset.deleteTool);
      if (quitado) registrarBorradoDeCatalogo("tools", quitado);
      state.toolCatalog = state.toolCatalog.filter((item) => item.id !== button.dataset.deleteTool);
      saveAndRender("Herramental retirado del catalogo", "catalogs");
    });
  });
}

function netSuiteAssemblyItems() {
  const items = new Map();
  for (const workOrder of state.workOrders) {
    const part = String(workOrder.item || "").trim();
    if (!part) continue;
    const key = normalizeStatus(part);
    if (!items.has(key)) items.set(key, { part, description: String(workOrder.description || "").trim() });
  }
  return [...items.values()].sort((a, b) => a.part.localeCompare(b.part, "es", { numeric: true }));
}

function renderMachines() {
  const rows = [...state.machines]
    .sort((a, b) => String(a.id || "").localeCompare(String(b.id || ""), "es", { numeric: true }))
    .map((item) => {
      const estado = item.excluded === true
        ? "Apartada de la planificacion"
        : (item.active === false ? "Inactiva" : "Activa");
      return `<tr><td>${escapeHtml(item.id)}</td><td>${estado}</td><td><button class="button small secondary" type="button" data-toggle-machine="${escapeHtml(item.id)}">${item.excluded === true ? "Reincluir" : "Apartar"}</button> <button class="table-action" type="button" data-delete-machine="${escapeHtml(item.id)}" aria-label="Eliminar maquina">&times;</button></td></tr>`;
    })
    .join("");
  els.machineTable.innerHTML = `<thead><tr><th>Maquina</th><th>Estado</th><th></th></tr></thead><tbody>${rows || emptyTableRow(3, "Sin maquinas configuradas")}</tbody>`;
  els.machineTable.querySelectorAll("[data-toggle-machine]").forEach((button) => {
    button.addEventListener("click", () => {
      const item = state.machines.find((machine) => machine.id === button.dataset.toggleMachine);
      if (!item) return;
      // Apartar NO borra la maquina: la deja de agendar aunque NetSuite la de activa
      // (RULE-SUP-017). Borrarla ya no serviria de nada, porque `machines` la reescribe
      // el RESTlet 2246 cada 15 minutos.
      // REINCLUIR si borra: la fila de machine_planning_overrides deja de existir en lo
      // que la pagina mapea, y sin esta intencion se quedaria excluida = true para siempre
      // (RULE-MAQ-005). Se registra ANTES de voltear la bandera, porque registrarBorrado
      // solo produce la fila de overrides si la maquina sigue apartada.
      const estabaApartada = item.excluded === true;
      if (estabaApartada) registrarBorradoDeCatalogo("machine_planning_overrides", item);
      item.excluded = item.excluded !== true;
      item.active = item.excluded !== true;
      saveAndRender(`Maquina ${item.id} ${item.excluded ? "apartada" : "reincluida"} de la planificacion`, "catalogs");
    });
  });
  els.machineTable.querySelectorAll("[data-delete-machine]").forEach((button) => {
    button.addEventListener("click", () => {
      const quitada = state.machines.find((machine) => machine.id === button.dataset.deleteMachine);
      if (quitada) {
        registrarBorradoDeCatalogo("machine_catalog", quitada);
        // Su fila de overrides solo existe si estaba apartada; si no, la intencion no
        // produce clave y no se registra nada.
        if (quitada.excluded === true) registrarBorradoDeCatalogo("machine_planning_overrides", quitada);
      }
      state.machines = state.machines.filter((item) => item.id !== button.dataset.deleteMachine);
      saveAndRender("Maquina retirada del catalogo", "catalogs");
    });
  });
}

function renderCalendarExceptions() {
  const selectedMachine = els.calendarMachineInput.value;
  const machineIds = uniq(state.machines
    .filter((machine) => machine.active !== false)
    .map((machine) => String(machine.id || machine.machine || machine.maquina || "").trim().toUpperCase())
    .filter(Boolean))
    .sort((a, b) => a.localeCompare(b, "es", { numeric: true }));
  els.calendarMachineInput.innerHTML = machineIds.length
    ? `<option value="">Selecciona una maquina</option>${machineIds.map((machine) => `<option value="${escapeHtml(machine)}">${escapeHtml(machine)}</option>`).join("")}`
    : `<option value="">Sin maquinas configuradas</option>`;
  if (machineIds.includes(selectedMachine)) els.calendarMachineInput.value = selectedMachine;
  const selectedOperator = els.calendarOperatorInput.value;
  const operatorIds = uniq((Array.isArray(state.operators) ? state.operators : [])
    .map((operator) => String(operator || "").trim().toUpperCase())
    .filter(Boolean))
    .sort((a, b) => a.localeCompare(b, "es", { numeric: true }));
  els.calendarOperatorInput.innerHTML = operatorIds.length
    ? `<option value="">Selecciona un operador</option>${operatorIds.map((operator) => `<option value="${escapeHtml(operator)}">${escapeHtml(operator)}</option>`).join("")}`
    : `<option value="">Sin operadores configurados</option>`;
  if (operatorIds.includes(selectedOperator)) els.calendarOperatorInput.value = selectedOperator;
  updateCalendarForm(false);
  const rows = [...state.calendarExceptions]
    .sort((a, b) => String(a.startDate || "").localeCompare(String(b.startDate || "")) || String(a.resource || a.machine || "").localeCompare(String(b.resource || b.machine || "")))
    .map((item) => `<tr>
      <td>${escapeHtml(calendarConceptLabel(item.concept))}</td>
      <td>${escapeHtml(item.resource || item.machine || "TODA LA PLANTA")}</td>
      <td>${escapeHtml(calendarPeriodLabel(item))}</td>
      <td>${escapeHtml(item.reason || "")}</td>
      <td><button class="table-action" type="button" data-delete-calendar="${escapeHtml(item.id)}" aria-label="Eliminar excepcion">&times;</button></td>
    </tr>`).join("");
  els.calendarTable.innerHTML = `<thead><tr><th>Concepto</th><th>Recurso</th><th>Periodo no laborable</th><th>Motivo</th><th></th></tr></thead><tbody>${rows || emptyTableRow(5, "Sin periodos no laborales")}</tbody>`;
  els.calendarTable.querySelectorAll("[data-delete-calendar]").forEach((button) => {
    button.addEventListener("click", () => {
      const quitada = state.calendarExceptions.find((item) => item.id === button.dataset.deleteCalendar);
      if (quitada) registrarBorradoDeCatalogo("calendar_exceptions", quitada);
      state.calendarExceptions = state.calendarExceptions.filter((item) => item.id !== button.dataset.deleteCalendar);
      saveAndRender("Excepcion retirada del calendario", "catalogs");
    });
  });
}

function updateCalendarForm(resetTimes = false) {
  const concept = els.calendarConceptInput.value;
  const usesMachine = concept === "MAQUINA";
  const usesOperator = concept === "OPERADOR";
  const usesResource = usesMachine || usesOperator;
  const usesPeriod = usesResource || concept === "VACACIONES";
  const requiresTimes = concept === "GENERAL" || concept === "VACACIONES";
  els.calendarMachineField.hidden = !usesMachine;
  els.calendarMachineInput.required = usesMachine;
  els.calendarOperatorField.hidden = !usesOperator;
  els.calendarOperatorInput.required = usesOperator;
  els.calendarEndDateField.hidden = !usesPeriod;
  els.calendarEndDateInput.required = usesPeriod;
  els.calendarStartInput.required = requiresTimes;
  els.calendarEndInput.required = requiresTimes;
  els.calendarEndDateInput.min = els.calendarStartDateInput.value;
  if (!usesPeriod) els.calendarEndDateInput.value = els.calendarStartDateInput.value;
  if (usesPeriod && els.calendarStartDateInput.value && !els.calendarEndDateInput.value) els.calendarEndDateInput.value = els.calendarStartDateInput.value;
  if (resetTimes) {
    const defaultDay = state.workSchedule.MON || DEFAULT_WORK_SCHEDULE.MON;
    els.calendarStartInput.value = requiresTimes ? defaultDay.start : "";
    els.calendarEndInput.value = requiresTimes ? defaultDay.end : "";
  }
  const hints = {
    GENERAL: "Paro extraordinario de toda la planta en una fecha y horario definidos.",
    MAQUINA: "La maquina no estara disponible durante el intervalo; las horas son opcionales y, vacias, cubren los dias completos.",
    OPERADOR: "El operador no estara disponible durante el intervalo; las horas son opcionales y, vacias, cubren los dias completos.",
    ASUETO: "Asueto de toda la planta; sin horas se considera el dia completo.",
    VACACIONES: "Periodo continuo que detiene operadores y maquinas desde la fecha y hora inicial hasta la final.",
  };
  els.calendarFormHint.textContent = hints[concept] || "";
}

function calendarConceptLabel(concept) {
  return ({ GENERAL: "General", MAQUINA: "Maquina", OPERADOR: "Operador", ASUETO: "Asueto", VACACIONES: "Periodo vacacional" })[concept] || concept;
}

function calendarPeriodLabel(item) {
  const start = item.start || "00:00";
  const end = item.end || "24:00";
  if (item.startDate === item.endDate) return `${item.startDate} ${start} - ${end}`;
  return `${item.startDate} ${start} a ${item.endDate} ${end}`;
}

function renderSubcontracts() {
  const rows = state.subcontracts.map((item) => `<tr><td>${escapeHtml(item.part || "*")}</td><td>${escapeHtml(item.name)}</td><td>${escapeHtml(item.days)} dias</td><td><button class="table-action" type="button" data-delete-subcontract="${escapeHtml(item.id)}" aria-label="Eliminar subcontrato">&times;</button></td></tr>`).join("");
  els.subcontractTable.innerHTML = `<thead><tr><th>Parte</th><th>Tipo</th><th>Dias habiles</th><th></th></tr></thead><tbody>${rows || emptyTableRow(4, "Sin subcontratos configurados")}</tbody>`;
  els.subcontractTable.querySelectorAll("[data-delete-subcontract]").forEach((button) => {
    button.addEventListener("click", () => {
      const quitado = state.subcontracts.find((item) => item.id === button.dataset.deleteSubcontract);
      if (quitado) registrarBorradoDeCatalogo("subcontracts", quitado);
      state.subcontracts = state.subcontracts.filter((item) => item.id !== button.dataset.deleteSubcontract);
      saveAndRender("Regla de subcontrato eliminada", "catalogs");
    });
  });
}

function renderOtTypes() {
  const rows = state.otTypes.map((item) => `<tr>
    <td><strong>${escapeHtml(item.name)}</strong></td>
    <td>${item.active === false ? "Inactivo" : "Activo"}</td>
    <td><button class="button small secondary" type="button" data-toggle-ot-type="${escapeHtml(item.id)}">${item.active === false ? "Activar" : "Desactivar"}</button></td>
  </tr>`).join("");
  els.otTypeTable.innerHTML = `<thead><tr><th>Tipo</th><th>Estado</th><th></th></tr></thead><tbody>${rows || emptyTableRow(3, "Sin tipos de OT configurados")}</tbody>`;
  els.otTypeTable.querySelectorAll("[data-toggle-ot-type]").forEach((button) => {
    button.addEventListener("click", () => {
      const item = state.otTypes.find((type) => type.id === button.dataset.toggleOtType);
      if (!item) return;
      item.active = item.active === false;
      saveAndRender(`Tipo ${item.name} ${item.active ? "activado" : "desactivado"}`, "catalogs");
    });
  });
}

function renderArticleConfigurations() {
  const selected = articleKeyForPart(els.articleConfigPartInput.value);
  const articles = netSuiteAssemblyItems();
  const configuredArticles = Object.values(state.articleConfigurations || {})
    .map((item) => ({ part: item.article, description: "" }));
  const allArticles = [...articles, ...configuredArticles]
    .filter((item) => item.part)
    .reduce((map, item) => {
      const key = articleKeyForPart(item.part);
      if (!map.has(key)) map.set(key, { part: key, description: item.description || "" });
      return map;
    }, new Map());
  els.articleConfigPartInput.innerHTML = `<option value="">Selecciona un articulo</option>${[...allArticles.values()]
    .sort((a, b) => a.part.localeCompare(b.part, "es", { numeric: true }))
    .map((item) => `<option value="${escapeHtml(item.part)}"${selected === item.part ? " selected" : ""}>${escapeHtml(item.part)}${item.description ? ` - ${escapeHtml(item.description)}` : ""}</option>`)
    .join("")}`;
  renderArticleTypeOptions();
  updateArticleConfigForm();
  const rows = Object.values(state.articleConfigurations || {})
    .sort((a, b) => String(a.article || "").localeCompare(String(b.article || ""), "es", { numeric: true }))
    .map((item) => `<tr>
      <td><strong>${escapeHtml(item.article)}</strong></td>
      <td>${escapeHtml(item.jobType || "")}</td>
      <td>${escapeHtml(item.planningType || "")}</td>
      <td><input class="article-temporary-price-input" data-article-price="${escapeHtml(item.article)}" type="number" min="0" step="0.01" value="${item.manualUnitPrice > 0 ? escapeHtml(item.manualUnitPrice) : ""}" aria-label="Precio temporal ${escapeHtml(item.article)}"></td>
      <td class="article-reference-price">${item.referenceSalePrice > 0 ? escapeHtml(formatCurrency(item.referenceSalePrice)) : '<span class="status-note">sin precio de venta</span>'}</td>
      <td>${escapeHtml(item.updatedAt ? formatDateTime(new Date(item.updatedAt)) : "")}</td>
    </tr>`).join("");
  els.articleConfigTable.innerHTML = `<thead><tr><th>Articulo</th><th>Tipo comercial</th><th>Tipo trabajo</th><th>Precio temporal (manual)</th><th>Ultimo precio de venta (sync)</th><th>Actualizado</th></tr></thead><tbody>${rows || emptyTableRow(6, "Sin configuracion de articulos")}</tbody>`;
  els.articleConfigTable.querySelectorAll("[data-article-price]").forEach((input) => {
    input.addEventListener("change", () => updateTemporaryArticlePrice(input.dataset.articlePrice, input.value));
  });
}

function ganttProductiveMinutes(op, start, end) {
  if (isSubcontractAppOperation(op)) return Math.max(MIN_OPERATION_MINUTES, diffMinutes(start, end));
  const configured = Number(op.tiempoSetup || 0) + adjustedProductionMinutes(op);
  return configured > 0 ? configured : Math.max(MIN_OPERATION_MINUTES, diffMinutes(start, end));
}

function updateTemporaryArticlePrice(article, value) {
  const config = articleConfigurationFor(article);
  const numeric = Number(value);
  config.manualUnitPrice = Number.isFinite(numeric) && numeric > 0 ? numeric : 0;
  config.updatedAt = new Date().toISOString();
  saveAndRender(config.manualUnitPrice > 0 ? "Precio temporal actualizado" : "Precio temporal eliminado", "catalogs");
}

function renderArticleTypeOptions() {
  const commercialOptions = state.otTypes
    .filter((item) => item.active !== false)
    .map((item) => `<option value="${escapeHtml(item.name)}">${escapeHtml(item.name)}</option>`)
    .join("");
  els.articleConfigJobTypeInput.innerHTML = `<option value="">Selecciona</option>${commercialOptions}`;
  els.articleConfigPlanningTypeInput.innerHTML = `<option value="">Selecciona</option>${DEFAULT_PLANNING_TYPES
    .map((type) => `<option value="${escapeHtml(type)}">${escapeHtml(type)}</option>`)
    .join("")}`;
}

function updateArticleConfigForm() {
  const config = articleConfigurationValue(els.articleConfigPartInput.value);
  els.articleConfigJobTypeInput.value = config.jobType || "";
  els.articleConfigPlanningTypeInput.value = config.planningType || "";
  els.articleConfigPriceInput.value = config.manualUnitPrice > 0 ? String(config.manualUnitPrice) : "";
}

function planVersionIdentifierFor(monday) {
  const weekStartIso = formatDate(monday);
  const counterBase = readPlanVersionCounter(weekStartIso);
  const versionBase = [
    ...(state.publishedVersions || []),
    ...(Array.isArray(planSnapshots) ? planSnapshots : []),
    ...(counterBase ? [{ weekStart: weekStartIso, version: counterBase }] : []),
  ].filter((item) => Number(item?.version || 0) > 0);
  const version = window.PlanningWorkflowCore.nextWeeklyVersion(versionBase, weekStartIso);
  return window.PlanningWorkflowCore.weeklyPlanIdentifier(weekStartIso, version);
}

async function askGeneratingPlanWeek() {
  const currentMonday = weekStart(new Date());
  const nextMonday = addDays(currentMonday, 7);
  const currentLabel = planVersionIdentifierFor(currentMonday);
  const nextLabel = planVersionIdentifierFor(nextMonday);
  const weekdayLabel = (date) => date.toLocaleDateString("es-MX", {
    weekday: "long", day: "2-digit", month: "2-digit", year: "numeric",
  });
  const answer = await openPlanningDialog({
    title: "Generar plan",
    summary: "Elige la semana a la que pertenecera el plan. Las cargas se asignaran desde la fecha de ejecucion siguiendo el calendario.",
    body: [
      `<label class="restore-draft-option"><input type="radio" name="plan_week" value="${formatDate(currentMonday)}" checked><span><strong>Semana actual</strong><small>${weekdayLabel(currentMonday)} — se publicaria como \"${currentLabel}\"</small></span></label>`,
      `<label class="restore-draft-option"><input type="radio" name="plan_week" value="${formatDate(nextMonday)}"><span><strong>Semana proxima</strong><small>${weekdayLabel(nextMonday)} — se publicaria como \"${nextLabel}\"</small></span></label>`,
    ].join(""),
    confirmLabel: "Generar plan",
    cancelVisible: true,
  });
  const iso = answer?.plan_week;
  if (!iso) return null;
  const mondayDate = weekStart(new Date(`${iso}T00:00:00`));
  const mondayIso = formatDate(mondayDate);
  checkpointState();
  state.planStart = mondayIso;
  state.loadWeekStart = normalizeWeekStartValue(mondayIso);
  state.reportWeekStart = normalizeWeekStartValue(mondayIso);
  return { planStartIso: mondayIso };
}

// RULE-OT-059: el plan ya se guardo; el aviso de traslape entre OTs bloqueadas se suma al
// mensaje de exito en vez de reemplazarlo. Con varias, se nombra la primera y se cuenta el resto.
function lockedOverlapWarningSuffix(overlaps) {
  const list = Array.isArray(overlaps) ? overlaps : [];
  if (!list.length) return "";
  const first = list[0];
  const minutes = Number(first.overlapMinutes) > 0
    ? Number(first.overlapMinutes)
    : Math.max(0, Math.round((new Date(first.overlapEnd).getTime() - new Date(first.overlapStart).getTime()) / 60000));
  const base = `; ojo: OT ${first.relatedOt} y OT ${first.ot} estan bloqueadas y se enciman ${minutes} min en ${first.operator}`;
  return list.length > 1 ? `${base} (y ${list.length - 1} traslape(s) mas entre bloqueadas)` : base;
}

async function scheduleCurrentPlan() {
  if (planningActionsBusy) return showToast("La planificacion o sincronizacion ya esta en curso");
  setPlanningActionsBusy("schedule", true);
  try {
    return await scheduleCurrentPlanImpl();
  } finally {
setPlanningActionsBusy("schedule", false);
    const label = els.scheduleBtn?.querySelector("[data-schedule-label]");
    if (label) label.textContent = "Generar plan";
  }
}

async function scheduleCurrentPlanImpl() {
  const label = els.scheduleBtn?.querySelector("[data-schedule-label]");
  const percentEl = els.scheduleBtn?.querySelector("[data-schedule-percent]");
  const fillEl = els.scheduleBtn?.querySelector("[data-schedule-fill]");
  const setScheduleStatus = (message, percent = null) => {
    if (label) label.textContent = message;
    if (percentEl) {
      if (percent != null) {
        percentEl.textContent = `${Math.max(0, Math.min(100, Math.round(percent)))}%`;
        percentEl.hidden = false;
      } else {
        percentEl.textContent = "";
        percentEl.hidden = true;
      }
    }
    if (fillEl) fillEl.style.width = (percent != null ? Math.max(0, Math.min(100, percent)) : 0) + "%";
  };
  if (!window.PlannerCore?.schedulePlan) {
    showToast("El motor de programacion no esta disponible");
    return;
  }
  if (!state.selectedOts.length) {
    showToast("Agrega al menos una OT a la lista del plan");
    return;
  }
  // 3.1 — EL RESPALDO SE ARMA ANTES DEL DIALOGO Y SE GUARDA DESPUES.
  // Antes el respaldo se guardaba antes de preguntar la semana, y ese guardado es una ida y vuelta
  // a Apps Script (2.4 MB de payload, medido 2026-09-26): la interfaz se quedaba congelada con el
  // boton en "Generar plan" y sin dialogo visible durante ese tiempo, que se leia como que el
  // boton no hacia nada.
  //
  // LO QUE NO SE CAMBIA EN EL CONTENIDO. El payload se arma igual y en el mismo momento de la
  // carrera: con el state.planStart de ANTES de elegir semana, exactamente como antes. Mover solo
  // el await no cambia ni un byte de lo que se guarda.
  //
  // LO QUE SI SE CAMBIA, Y ES UNA DIFERENCIA REAL: si la persona CANCELA el dialogo, hoy queda un
  // snapshot de respaldo huérfano en PLANES_HISTORICOS (con UUID propio, no es el borrador) de un
  // plan que no se llego a generar. Con este orden no se guarda nada, y esa es la razon por la que
  // el respaldo existe: respaldar el borrador justo antes de regenerarlo.
  const backupPayload = buildPlanAutoBackupPayload();
  const chosenWeek = await askGeneratingPlanWeek();
  if (!chosenWeek) return;
  const backup = await persistPlanAutoBackup(backupPayload);
  if (!backup?.ok) showToast("Aviso: no se pudo crear el respaldo del borrador antes de generar", 8000);
  setScheduleStatus("Revisando plan...");
  const scheduleFreshness = await ensureNetSuiteWorkOrdersFresh({ maxAgeMs: NETSUITE_WORKORDER_FRESH_MS, context: "schedule" });
  if (!scheduleFreshness.ok) return;
  if (scheduleFreshness.removedOts.length) {
    showToast(`OT(s) cerrada(s) en NetSuite retiradas del plan: ${scheduleFreshness.removedOts.join(", ")}`, 7000);
  }
  state.planStart = state.planStart || formatDate(weekStart(new Date()));
  const affected = new Set(state.selectedOts.map(normalizeStatus));
// Procesar todas las OTs en la lista de planeado/no planeado (incluye bloqueadas; el motor reprograma incompletas)
// OTs cuya cantidad pendiente es 0 y ya se ensamblaron todas: no se reprograman.
  const yaEnsambladas = (ot) => {
    const wo = workOrderForOt(ot);
    return wo && Number(wo.pendingQuantity) <= 0 && Number(wo.builtQuantity) > 0;
  };
  const pendientes = state.selectedOts.filter((ot) => !yaEnsambladas(ot));
  const excluidas = state.selectedOts.length - pendientes.length;
  if (excluidas > 0) {
    const detalles = state.selectedOts.filter(yaEnsambladas).slice(0, 5);
    const preview = detalles.join(", ") + (excluidas > 5 ? ` y ${excluidas - 5} mas` : "");
    showToast(`${excluidas} OT(s) ya estan completamente ensambladas y no se programaran: ${preview}`, 7000);
  }
  if (!pendientes.length) {
    showToast("No hay OTs para programar");
    return;
  }
  const replannableOts = pendientes.filter((ot) =>
    affected.has(normalizeStatus(ot)) &&
    isMovablePlanningStatus(jobStatusParaTarjeta(ot)) &&
    !hasClosedWorkOrderSyncWarning(ot)
  );
  if (!replannableOts.length) {
    showToast("No hay OTs para programar");
    return;
  }
  setScheduleStatus("Actualizando OTs...");
  const aptKeys = new Set(replannableOts.map(normalizeStatus).filter(Boolean));
  const missingAptOts = (data) => (data?.missingOts || [])
    .filter((ot) => aptKeys.has(normalizeStatus(ot)));
  let planningData = await ensurePlanningDataLoaded(true, { force: false, ots: replannableOts });
  let missingApt = missingAptOts(planningData);
  if (!planningData.ready || missingApt.length) {
    setScheduleStatus("Reintentando sincronizar OTs...");
    planningData = await ensurePlanningDataLoaded(true, { force: true, ots: replannableOts });
    if (!planningData.ready) return;
    missingApt = missingAptOts(planningData);
  }
  if (missingApt.length) {
    // MEDIDO 2026-09-30: esto decia "falta sincronizar operaciones de OT 3331. Reintenta."
    // y para la OT 3331 el reintento NO PODIA funcionar: estaba en el plan pero no en
    // work_orders ni en operations, o sea que ya no existia en NetSuite. Encima no salia en
    // la lista de Planeado / No planeado, porque esa lista exige ficha, y el plan solo guarda
    // el numero: el mensaje nominaba una OT que la persona no podia ver.
    //
    // Son dos cosas con dos acciones distintas, asi que se separan. Una OT sin ficha no se
    // sincroniza: se quita del plan. Una OT con ficha pero sin operaciones, esa si se
    // reintenta. En los dos casos se nombra la OT, que es lo que hace falta para actuar.
    const conFicha = new Set((state.workOrders || []).map(function (wo) { return normalizeStatus(wo && wo.ot); }));
    const noExisten = [];
    const sinOperaciones = [];
    missingApt.forEach(function (ot) {
      const key = normalizeStatus(ot);
      if (!key) return;
      if (!conFicha.has(key)) noExisten.push(key);
      else sinOperaciones.push(key);
    });

    // Quitar del plan las que el ERP ya no tiene. MEDIDO: 3331 estaba en selected_ots sin
    // estar en work_orders, y era la unica de esas. Se quita de verdad porque mientras siga
    // ahi el plan no se puede generar nunca, y no hay otra accion que lo desbloquee. El aviso
    // lo dice, para que la persona sepa que se toco su plan.
    //
    // RULE-OT-058 / MEDIDO 2026-12-08 (usuario, OT 3583): EL RETIRO TIENE QUE LLEGAR A LA BASE.
    // Este bloque quitaba la OT de `state.selectedOts` y encolaba el guardado, pero no la
    // registraba como retirada de ESTA pagina. `guardarPlanEnSupabase` compara la cola nueva
    // contra `__colaLeidaEnSupabase` y solo autoriza el encogimiento por un tombstone
    // (`_locallyRemovedDraftOts`) o por cierre confirmado en el espejo; aqui no habia ninguno de
    // los dos, asi que el guardado se frenaba con "iba a quitar de Planeado 1 OT sin que nadie
    // las retirara". Al recargar, `normalizeState` la conservaba (esta en la cola leida, RULE-OT-058)
    // y el ciclo se repetia: generar el plan nunca terminaba de sacarla. El retiro ya es de una
    // persona (pulso Generar plan y el aviso le dice que la OT no esta en NetSuite); lo unico que
    // faltaba era dejar la constancia que el guardado reconoce.
    if (noExisten.length) {
      const siguen = (state.selectedOts || []).filter(function (ot) { return noExisten.indexOf(normalizeStatus(ot)) < 0; });
      if (siguen.length !== (state.selectedOts || []).length) {
        state.selectedOts = siguen;
        if (typeof rememberDraftRemovedOts === "function") rememberDraftRemovedOts(noExisten);
        queueAppSheetSave("plan");
      }
    }

    const partes = [];
    if (noExisten.length) {
      partes.push("OT " + noExisten.join(", ") + " ya no esta en NetSuite y se quito del plan: no hay nada que sincronizar");
    }
    if (sinOperaciones.length) {
      partes.push("falta sincronizar operaciones de OT " + sinOperaciones.join(", ") + " (reintenta)");
    }
    showToast("No se genero el plan: " + partes.join(". ") + ".", 9000);
    return;
  }
  const availableKeys = new Set((planningData.readyOts || state.selectedOts || []).map(normalizeStatus).filter(Boolean));
  const readyOts = state.selectedOts.filter((ot) =>
    availableKeys.has(normalizeStatus(ot)) && affected.has(normalizeStatus(ot)) &&
    isMovablePlanningStatus(jobStatusParaTarjeta(ot)) && !hasClosedWorkOrderSyncWarning(ot)
  );
  // QUE CUENTA COMO "CERRADA" AQUI (RULE-OT-051). Antes usaba isMovablePlanningStatus(
  // jobStatusForOt(ot)), y jobStatusForOt cae al estatus de las OPERACIONES cuando la ficha de
  // la OT no dice nada. O sea que una sola operacion con estatus CERRADO quitaba la OT entera
  // del plan, sin confirmacion y sin pasar por la sincronizacion. Es el mismo error de fondo
  // que ya se corrigio en el sync: "no dice cerrada" no es "esta cerrada".
  // Ahora solo se retira la OT si SU FICHA dice cerrada, o si ya estaba confirmada como cerrada
  // por NetSuite. Si el cierre solo viene de una operacion, la OT se conserva y se avisa, para
  // que se pueda revisar a mano en vez de perderla en silencio.
  const closedOts = state.selectedOts.filter((ot) => isConfirmedClosedWorkOrder(ot));
  const soloOperacionDiceCerrada = state.selectedOts.filter((ot) => (
    !closedOts.includes(ot) && !isMovablePlanningStatus(jobStatusParaTarjeta(ot))
  ));
  if (closedOts.length) {
    state = window.PlanningWorkflowCore.removeClosedWorkOrdersFromDraft(state, closedOts, new Date().toISOString());
    invalidateCurrentPlanOperationsCache();
    showToast(`OT(s) cerrada(s) eliminadas del plan: ${closedOts.join(", ")}`, 6000);
  }
  if (soloOperacionDiceCerrada.length) {
    showToast(
      `Se conserva(n) ${soloOperacionDiceCerrada.length} OT(s) porque solo una operacion dice cerrada, no la OT: ${soloOperacionDiceCerrada.slice(0, 8).join(", ")}`,
      9000,
    );
  }
  if (!readyOts.length) {
    showToast("No hay OTs listas para programar");
    return;
  }
  setScheduleStatus("Validando OTs...");
  if (!await ensureSelectedJobsReadyForScheduling(readyOts)) return;
  setScheduleStatus("Completando configuracion...");
  if (!await ensurePlanConfigurationCollected(readyOts)) {
    showToast("Programacion cancelada; completa la configuracion para continuar", 8000);
    return;
  }
  const executionTime = new Date();
  const validation = validateScheduleConfiguration(executionTime, readyOts);
  if (validation) {
    if (validation.operationId) state.selectedOperationId = validation.operationId;
    showToast(validation.message);
    showTab(validation.tab || "matrix");
    showWorkspaceView(validation.tab === "tools" ? "herramentales" : "matriz", "", { scrollToTop: true });
    return;
  }
  setScheduleStatus("Preparando OTs...");
  const engineSelectedOts = window.PlanningWorkflowCore.schedulingSelectedOts(state, closedOts);
  checkpointState();
  state = window.PlanningWorkflowCore.prepareDraftForReschedule(state, engineSelectedOts);
  invalidateCurrentPlanOperationsCache();
  applyQueuePriorities();
  freezeElapsedOperations(executionTime);
  els.scheduleBtn.disabled = true;
  els.scheduleBtn.classList.add("is-running");
  setScheduleStatus("Programando OTs...");
  await new Promise((resolve) => window.setTimeout(resolve, 0));
  const started = performance.now();
  try {
    // RULE-ORD-001: el orden de cola se pasa EXPLICITAMENTE para que buildJobs lo respete.
    // selectedOtsSlice mantiene el orden original de engineSelectedOts para que el motor
    // lo use en lugar de recalcular orderIndex desde state.selectedOts.
    const planInput = { ...state, selectedOts: engineSelectedOts };
    planInput.selectedOtsSlice = engineSelectedOts.slice();
    const result = await window.PlannerCore.schedulePlan(planInput, {
      planStart: state.planStart,
      horizonDays: state.horizonDays,
      executionTime: executionTime.toISOString(),
      startFromExecutionTime: true,
      affectedOts: readyOts,
      fastQualityMode: true,
      completeAll: true,
      strategyPool: Array.isArray(state.settings?.strategyPool) && state.settings.strategyPool.length
        ? state.settings.strategyPool
        : ["balanced_goal"],
      timeBudgetMs: planningPlanTimeBudgetMs(readyOts),
      collectStats: true,
      progressEveryMs: 300,
      isDryRun: false,
onProgress: (event) => {
        if (!label && !fillEl) return;
        const scheduled = Number(event?.scheduled || 0);
        const total = Number(event?.total || 0);
        const percent = total > 0 ? Math.min(100, Math.round((scheduled / total) * 100)) : null;
        const phase = String(event?.phase || "");
        const strategy = String(event?.strategy || "");
        if (phase === "finalize:select-best") {
          setScheduleStatus("Eligiendo mejor plan...", percent);
        } else if (strategy) {
          setScheduleStatus(total > 0
            ? `Estrategia ${strategy}: ${scheduled} de ${total}${percent !== null ? ` (${percent}%)` : ""}`
            : `Estrategia ${strategy}: revisando...`, percent);
        } else if (total > 0) {
          setScheduleStatus(percent !== null ? `Programando ${scheduled} de ${total} (${percent}%)` : `Programando ${scheduled} de ${total}`, percent);
        } else {
          setScheduleStatus("Programando OTs...", percent);
        }
      },
      onYield: () => new Promise((resolve) => window.setTimeout(resolve, 0)),
    });
    const operatorConflicts = (result.lastSchedule?.diagnostics || [])
      .filter((item) => item.code === "OPERATOR_OVERLAP");
    if (operatorConflicts.length) {
      const conflict = operatorConflicts[0];
      throw new Error(`el operador ${conflict.operator} tiene operaciones simultaneas en OT ${conflict.relatedOt} y OT ${conflict.ot}`);
    }
    // RULE-OT-059: dos OTs bloqueadas con programa completo quedan fijas (B) y el motor no
    // puede separarlas. Antes eso abortaba toda la generacion y el plan no se guardaba
    // (tampoco las capturas del dialogo de OT). Ahora se genera y se avisa por nombre.
    const lockedOverlaps = (result.lastSchedule?.diagnostics || [])
      .filter((item) => item.code === "OPERATOR_OVERLAP_LOCKED");
    const preservedQueueOrder = [...state.selectedOts];
    state = { ...result, selectedOts: preservedQueueOrder };
    // PRECIO, PARTE Y CANTIDAD CONGELADOS (RULE-REP-031): al programar se capturan
    // de las tablas vivas y se guardan en cada operación. El reporte los usa sin
    // volver a consultar work_orders/article_configurations.
    for (const op of state.operations) {
      if (op.unitPrice == null || Number(op.unitPrice) < 1) {
        op.unitPrice = effectiveUnitPriceForOt(op.ot);
      }
      if (op.parte == null || String(op.parte).trim() === "") {
        const wo = workOrderForOt(op.ot);
        if (wo?.item) op.parte = String(wo.item).trim();
      }
      if (op.cantPendiente == null || String(op.cantPendiente).trim() === "") {
        const wo = workOrderForOt(op.ot);
        if (wo?.pendingQuantity !== undefined && wo.pendingQuantity !== null) {
          op.cantPendiente = wo.pendingQuantity;
        }
      }
    }
    invalidateCurrentPlanOperationsCache();
    const summary = state.lastSchedule || {};
    if (Number(summary.unscheduled || 0) > 0) {
      const leftOut = (summary.diagnostics || [])
        .filter((item) => item.code === "UNSCHEDULED")
        .map((item) => `OT ${item.ot}${item.cause ? ` (${item.cause})` : ""}`);
      const unique = [...new Set(leftOut)];
      const preview = unique.slice(0, 8).join(", ") + (unique.length > 8 ? ` y ${unique.length - 8} mas` : "");
      showToast(`No se pudieron programar ${unique.length} OT(s) sin hueco o configuracion: ${preview}`, 9000);
    }
    const strategy = summary.optimization?.selectedStrategy || "balanced";
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    alignReportWeekStartToFirstScheduledOperation(currentDraftScheduledOperations(), executionTime);
    reportSnapshot = currentDraftReportSnapshot();
    loadSnapshot = null;
    syncDraftLoadWeek();
    renderReports();
    renderLoads();
    renderSaturation();
    saveState("ui");
    setScheduleStatus("Guardando borrador...");
    const snapshot = await persistPlanSnapshot();
    if (!snapshot?.snapshotId) throw new Error("el plan se calculo, pero no se pudo guardar el borrador");
    state.draftVersionId = snapshot.snapshotId;
    // EL ESTADO DEL PLAN YA SUBIO: `persistPlanSnapshot` llama a `guardarPlanEnSupabase()`,
    // que escribe TODAS las tablas con el `state` actual — el payload del RPC lleva app_state
    // (armarPayload -> appStateRpc) y el DDL de `plan_guardar` lo actualiza al final de su
    // transaccion, y el camino viejo hace `parchearAppState` — y despues archiva el borrador
    // con su propio POST. Hasta 2026-10-07 habia AQUI un segundo guardado
    // (`appSheetMarkDirtyScope("plan")` + `saveAppSheet(false)`) que volvia a escribir todo
    // lo mismo y subia la revision dos veces por generacion. MEDIDO (usuario, en
    // produccion): los fallos transitorios de ese segundo guardado (429, 5xx, red; error
    // agravado por el camino viejo, sin transaccion) sacaban el toast "No se pudo guardar
    // el plan..." con el plan YA guardado — "pero si se guardo" al recargar — y se sumaban
    // a la cascada de avisos por tabla. El estado, la revision y las tablas de espejo siguen
    // subiendo en UNA transaccion; lo unico aparte es el archivo del borrador, que no sube la
    // revision; el proximo guardado normal reescribe con la revision nueva.
    const lockedOverlapNote = lockedOverlapWarningSuffix(lockedOverlaps);
    saveAndRender(`${summary.scheduled || 0} programadas; ${summary.unscheduled || 0} sin hueco; borrador guardado; ${strategy} en ${seconds}s${lockedOverlapNote}`, "ui");
  } catch (error) {
    showToast(`No se pudo programar: ${error.message}`);
  } finally {
    els.scheduleBtn.disabled = false;
    els.scheduleBtn.classList.remove("is-running");
    const liveLabel = els.scheduleBtn?.querySelector("[data-schedule-label]") || label;
    const livePercent = els.scheduleBtn?.querySelector("[data-schedule-percent]") || percentEl;
    const liveFill = els.scheduleBtn?.querySelector("[data-schedule-fill]") || fillEl;
    if (liveLabel) liveLabel.textContent = "Generar plan";
    if (livePercent) { livePercent.textContent = ""; livePercent.hidden = true; }
    if (liveFill) liveFill.style.width = "0%";
  }
}

async function dryRunCurrentPlanPerformance(options = {}) {
  const dryRunOptions = options && typeof options === "object" ? options : {};
  const configuredTimeoutMs = Number.isFinite(Number(dryRunOptions.timeoutMs)) && Number(dryRunOptions.timeoutMs) > 0
    ? Number(dryRunOptions.timeoutMs)
    : PLANNING_DRY_RUN_DEFAULT_TIMEOUT_MS;
  const totalStarted = dryRunNowMs();
  const startedAt = new Date().toISOString();
  let lastPhase = "init";
  const timings = {
    totalMs: 0,
    readinessMs: 0,
    prepareDraftMs: 0,
    schedulePlanMs: 0,
    resultBuildMs: 0,
  };
  const selectedOts = Array.isArray(state.selectedOts) ? [...state.selectedOts] : [];
  const metrics = {
    selectedOtsCount: selectedOts.length,
    engineSelectedOtsCount: 0,
    affectedOtsCount: 0,
    readyOtsCount: 0,
    lockedOtsCount: selectedOts.filter((ot) => isJobLocked(ot)).length,
    closedKeptCount: selectedOts.filter((ot) => hasClosedWorkOrderSyncWarning(ot)).length,
    inputOperationsCount: Array.isArray(state.operations) ? state.operations.length : 0,
    includedOperationsCount: 0,
    scheduledOperationsCount: 0,
    unscheduledOperationsCount: 0,
    scheduledOtsCount: 0,
    unscheduledOtsCount: 0,
    diagnosticsCount: 0,
    diagnosticsByCode: {},
    selectedStrategy: "",
    planStart: "",
    horizonDays: Number(state.horizonDays || 0),
    plannerElapsedMs: 0,
    plannerLastPhase: "",
    plannerStrategiesStarted: 0,
    plannerMainLoopIterations: 0,
    plannerAssignmentCandidateEvaluations: 0,
    plannerSlotProbes: 0,
    plannerSlotProbeSkips: 0,
    plannerBusyConflictScans: 0,
    plannerBusyConflictSorts: 0,
    plannerBusySegmentSorts: 0,
    plannerToolCatalogLookups: 0,
    plannerToolCatalogScans: 0,
    plannerOtConfigurationLookups: 0,
    ...timings,
  };
  const result = {
    ok: false,
    dryRun: true,
    aborted: false,
    reason: "",
    startedAt,
    elapsedMs: 0,
    lastPhase,
    metrics,
    blockers: [],
    warnings: [],
    missingDataOts: [],
  };
  if (!Number.isFinite(Number(dryRunOptions.timeoutMs)) && typeof console !== "undefined" && typeof console.info === "function") {
    console.info("[planning dry-run] Sin timeoutMs explicito; usando presupuesto seguro de 60000ms. Para diagnostico rapido usa await window.runPlanningPerformanceDryRun({ timeoutMs: 30000, collectStats: true, progressEveryMs: 5000 })");
  }
  const markPhase = (phase, message) => {
    lastPhase = phase;
    result.lastPhase = phase;
    if (typeof console !== "undefined" && typeof console.info === "function") console.info(`[planning dry-run] ${message || phase}`);
    if (typeof showToast === "function") showToast(`Dry-run: ${message || phase}`, 4000);
  };
  const finish = () => {
    timings.totalMs = Math.round(dryRunNowMs() - totalStarted);
    result.elapsedMs = timings.totalMs;
    result.lastPhase = lastPhase;
    Object.assign(metrics, timings);
    if (typeof console !== "undefined") {
      if (typeof console.table === "function") console.table(metrics);
      if (typeof console.info === "function") console.info("[planning dry-run]", result);
    }
    if (typeof showToast === "function") {
      const text = result.ok
        ? `Dry-run: ${metrics.scheduledOperationsCount} programadas; ${metrics.unscheduledOperationsCount} sin hueco; ${metrics.selectedStrategy || "sin estrategia"} en ${(metrics.totalMs / 1000).toFixed(1)}s`
        : result.aborted
          ? `Dry-run abortado por presupuesto en ${result.lastPhase}; ${(metrics.totalMs / 1000).toFixed(1)}s`
        : `Dry-run bloqueado: ${result.blockers.length || result.missingDataOts.length} pendientes`;
      showToast(text, result.ok ? 6000 : 9000);
    }
    return result;
  };
  const yieldToBrowser = () => new Promise((resolve) => window.setTimeout(resolve, 0));

  if (!window.PlannerCore?.schedulePlan) {
    result.blockers.push({ code: "PLANNER_CORE_UNAVAILABLE", message: "El motor de programacion no esta disponible" });
    return finish();
  }
  if (!selectedOts.length) {
    result.blockers.push({ code: "NO_SELECTED_OTS", message: "Agrega al menos una OT a la lista del plan" });
    return finish();
  }

  const planStart = formatDate(parseDateOnlyValue(state.planStart) || new Date());
  metrics.planStart = planStart;
  let readyOts = [];
  let engineSelectedOts = [];
  const originalState = state;
  try {
    let started = dryRunNowMs();
    markPhase("readiness", "validando OTs listas");
    await yieldToBrowser();
    const hasLoadedData = window.PlanningWorkflowCore.hasPlanningData(state, selectedOts);
    if (!hasLoadedData) {
      const operationsByOt = planningStateIndexes().operationsByOt;
      result.missingDataOts = selectedOts.filter((ot) => !(operationsByOt.get(materialOtKey(ot)) || []).length);
      result.blockers.push({
        code: "MISSING_LOADED_PLANNING_DATA",
        message: "Faltan operaciones cargadas en memoria; el dry-run no sincroniza NetSuite ni modifica estado.",
        ots: result.missingDataOts,
      });
      return finish();
    }

    started = dryRunNowMs();
    const affected = new Set(selectedOts.map(normalizeStatus).filter(Boolean));
    metrics.affectedOtsCount = affected.size;
    const jobs = new Map(getPriorityJobs().map((job) => [materialOtKey(job.ot), job]));
    readyOts = selectedOts.filter((ot) => affected.has(normalizeStatus(ot)) &&
      isMovablePlanningStatus(jobStatusParaTarjeta(ot)) && !hasClosedWorkOrderSyncWarning(ot)
    );
     const dryRunMode = true;
      const autoFillableCodes = new Set(["MISSING_MACHINE", "MISSING_TOOL", "MISSING_COMMERCIAL_TYPE", "MISSING_PLANNING_TYPE", "MISSING_CAPABILITY", "MISSING_OPERATOR", "MISSING_SUBCONTRACT_TYPE", "MISSING_SUBCONTRACT_DAYS"]);
     for (const ot of readyOts) {
       const job = jobs.get(materialOtKey(ot));
       const operations = jobPlanningOperations(job);
       if (!job || !operations.length) {
         result.blockers.push({ code: "OT_WITHOUT_OPERATIONS", ot, message: `No se encontraron operaciones cargadas para OT ${ot}` });
         continue;
       }
       const issues = window.PlannerCore.planningConfigurationIssues
         ? window.PlannerCore.planningConfigurationIssues(state, operations)
         : [];
       const blockers = issues.filter((issue) => [
         "MISSING_CAPABILITY", "MISSING_OPERATOR", "MISSING_TOOL_CHANGE_CAPABILITY", "MISSING_TOOL_CHANGE_OPERATOR",
         "MISSING_MACHINE", "MISSING_TOOL", "MISSING_SUBCONTRACT_TYPE", "MISSING_SUBCONTRACT_DAYS",
       ].includes(issue.code));
       for (const issue of blockers) {
         if (dryRunMode && autoFillableCodes.has(issue.code)) {
           result.warnings.push({ code: issue.code, ot: issue.ot || ot, operationId: issue.operationId || "", message: "Dato faltante; se autocompleta solo para dry-run (no afecta planeacion real)", autoFilled: true });
           continue;
         }
         result.blockers.push({ code: issue.code, ot: issue.ot || ot, operationId: issue.operationId || "", message: "Falta completar la configuracion del plan" });
       }
       const commercial = commercialPlanningRequirement(job, { alwaysPlanningType: false });
       if (commercial.needsType) {
         if (dryRunMode) result.warnings.push({ code: "MISSING_COMMERCIAL_TYPE", ot, message: `Falta tipo comercial para OT ${ot}; se autocompleta solo para dry-run`, autoFilled: true });
         else result.blockers.push({ code: "MISSING_COMMERCIAL_TYPE", ot, message: `Falta tipo comercial para OT ${ot}` });
       }
       if (commercial.needsPlanningType) {
         if (dryRunMode) result.warnings.push({ code: "MISSING_PLANNING_TYPE", ot, message: `Falta tipo de trabajo para OT ${ot}; se autocompleta solo para dry-run`, autoFilled: true });
         else result.blockers.push({ code: "MISSING_PLANNING_TYPE", ot, message: `Falta tipo de trabajo para OT ${ot}` });
       }
     }
    readyOts = readyOts.filter((ot) => !result.blockers.some((blocker) => normalizeStatus(blocker.ot) === normalizeStatus(ot)));
    metrics.readyOtsCount = readyOts.length;
    timings.readinessMs = Math.round(dryRunNowMs() - started);
    if (!readyOts.length) {
      if (!result.blockers.length) result.blockers.push({ code: "NO_READY_OTS", message: "No hay OTs listas para programar" });
      return finish();
    }

    const validation = validateScheduleConfiguration(new Date(), readyOts, { ignoreAutoFillable: true });
    if (validation) {
      result.blockers.push({ code: "SCHEDULE_CONFIGURATION", operationId: validation.operationId || "", message: validation.message });
      return finish();
    }

    started = dryRunNowMs();
    markPhase("prepare-draft", "preparando borrador temporal");
    await yieldToBrowser();
    engineSelectedOts = window.PlanningWorkflowCore.schedulingSelectedOts(state);
    metrics.engineSelectedOtsCount = engineSelectedOts.length;
    let temporaryState = window.PlanningWorkflowCore.prepareDraftForReschedule(deepClone({ ...state, planStart }), engineSelectedOts);
    state = temporaryState;
    invalidateCurrentPlanOperationsCache();
    applyQueuePriorities();
    freezeElapsedOperations(new Date());
    temporaryState = state;
    metrics.includedOperationsCount = currentPlanOperations().length;
    timings.prepareDraftMs = Math.round(dryRunNowMs() - started);

    if (dryRunOptions.skipScheduler === true || dryRunOptions.profileOnly === true) {
      result.ok = true;
      result.reason = "SCHEDULER_SKIPPED";
      result.skippedScheduler = true;
      result.profileOnly = true;
      if (typeof console !== "undefined" && typeof console.info === "function") console.info("[planning dry-run] scheduler omitido por skipScheduler/profileOnly", metrics);
      return finish();
    }

    started = dryRunNowMs();
    markPhase("scheduler-start", `iniciando scheduler; el navegador puede estar ocupado hasta ${Math.round(configuredTimeoutMs / 1000)}s`);
    await yieldToBrowser();
    const plannerOptions = {
      planStart: temporaryState.planStart,
      horizonDays: temporaryState.horizonDays,
      executionTime: new Date().toISOString(),
      startFromExecutionTime: true,
      affectedOts: readyOts,
      fastQualityMode: true,
      strategyPool: Array.isArray(temporaryState.settings?.strategyPool) && temporaryState.settings.strategyPool.length
        ? temporaryState.settings.strategyPool
        : ["balanced_goal"],
    };
    plannerOptions.timeBudgetMs = configuredTimeoutMs;
    if (dryRunOptions.collectStats !== false && (plannerOptions.timeBudgetMs || dryRunOptions.collectStats === true)) plannerOptions.collectStats = true;
    if (Number.isFinite(Number(dryRunOptions.progressEveryMs)) && Number(dryRunOptions.progressEveryMs) > 0) plannerOptions.progressEveryMs = Number(dryRunOptions.progressEveryMs);
    if (plannerOptions.collectStats || plannerOptions.progressEveryMs) {
      plannerOptions.onProgress = (event) => {
        metrics.plannerLastPhase = event?.phase || metrics.plannerLastPhase;
        if (typeof console !== "undefined" && typeof console.info === "function") console.info("[planning dry-run] scheduler progress", event);
      };
    }
    const scheduleResult = await window.PlannerCore.schedulePlan({ ...temporaryState, selectedOts: engineSelectedOts }, {
      ...plannerOptions,
      isDryRun: true,
      onYield: () => new Promise((resolve) => window.setTimeout(resolve, 0)),
    });
    timings.schedulePlanMs = Math.round(dryRunNowMs() - started);

    started = dryRunNowMs();
    const summary = scheduleResult.lastSchedule || {};
    const plannerPerformance = summary.performance || {};
    const plannerStats = plannerPerformance.stats || {};
    metrics.plannerElapsedMs = Number(plannerPerformance.elapsedMs || 0);
    metrics.plannerLastPhase = plannerPerformance.lastPhase || metrics.plannerLastPhase || "";
    metrics.plannerStrategiesStarted = Number(plannerStats.strategiesStarted || 0);
    metrics.plannerMainLoopIterations = Number(plannerStats.mainLoopIterations || 0);
    metrics.plannerAssignmentCandidateEvaluations = Number(plannerStats.assignmentCandidateEvaluations || 0);
    metrics.plannerSlotProbes = Number(plannerStats.slotProbes || 0);
    metrics.plannerSlotProbeSkips = Number(plannerStats.slotProbeSkips || 0);
    metrics.plannerBusyOverlapScans = Number(plannerStats.busyOverlapScans || 0);
    metrics.plannerBusyConflictScans = Number(plannerStats.busyConflictScans || 0);
    metrics.plannerBusyConflictSorts = Number(plannerStats.busyConflictSorts || 0);
    metrics.plannerBusySegmentSorts = Number(plannerStats.busySegmentSorts || 0);
    metrics.plannerToolCatalogLookups = Number(plannerStats.toolCatalogLookups || 0);
    metrics.plannerToolCatalogScans = Number(plannerStats.toolCatalogScans || 0);
    metrics.plannerOtConfigurationLookups = Number(plannerStats.otConfigurationLookups || 0);
    metrics.plannerBudgetCheckCount = Number(plannerPerformance.budgetCheckCount || 0);
    metrics.plannerBudgetCheckLimit = Number(plannerPerformance.budgetCheckLimit || 0);
    metrics.plannerStartedAtWallMs = Number(plannerPerformance.startedAtWallMs || 0);
    if (plannerPerformance.aborted) {
      result.aborted = true;
      result.reason = plannerPerformance.reason || "TIME_BUDGET_EXCEEDED";
      lastPhase = plannerPerformance.lastPhase || "scheduler";
      result.lastPhase = lastPhase;
      result.blockers.push({ code: result.reason, message: "El scheduler excedio el presupuesto de tiempo del dry-run", phase: plannerPerformance.lastPhase || "scheduler" });
    } else {
      markPhase("scheduler-end", "scheduler finalizado");
      await yieldToBrowser();
    }
    const diagnostics = Array.isArray(summary.diagnostics) ? summary.diagnostics : [];
    metrics.scheduledOperationsCount = Number(summary.scheduled || 0);
    metrics.unscheduledOperationsCount = Number(summary.unscheduled || 0);
    metrics.scheduledOtsCount = Array.isArray(summary.scheduledOts) ? summary.scheduledOts.length : 0;
    const scheduledOts = new Set((summary.scheduledOts || []).map(normalizeStatus));
    metrics.unscheduledOtsCount = readyOts.filter((ot) => !scheduledOts.has(normalizeStatus(ot))).length;
    metrics.diagnosticsCount = diagnostics.length;
    metrics.diagnosticsByCode = diagnostics.reduce((counts, item) => {
      const code = String(item?.code || "UNKNOWN").trim() || "UNKNOWN";
      counts[code] = (counts[code] || 0) + 1;
      return counts;
    }, {});
    if (window.PlannerCore?.analyzeUnscheduledOperations) {
      metrics.unscheduledAnalysis = window.PlannerCore.analyzeUnscheduledOperations(temporaryState, summary);
    }
    if (!result.aborted && scheduleResult) {
      try {
        metrics.diagnosticLoads = buildDryRunDiagnosticLoads(scheduleResult, planStart);
      } catch (error) {
        metrics.diagnosticLoads = { error: String(error && error.message || error) };
      }
    }
    metrics.selectedStrategy = summary.optimization?.selectedStrategy || "balanced";
    metrics.horizonDays = Number(scheduleResult.horizonDays || temporaryState.horizonDays || metrics.horizonDays || 0);
    result.ok = result.blockers.length === 0 && !result.aborted;
    result.warnings = diagnostics.filter((item) => item?.level && String(item.level).toUpperCase() !== "ERROR");
    timings.resultBuildMs = Math.round(dryRunNowMs() - started);
    return finish();
  } catch (error) {
    result.blockers.push({ code: "DRY_RUN_ERROR", message: String(error?.message || error || "Error desconocido") });
    return finish();
  } finally {
    state = originalState;
    invalidateCurrentPlanOperationsCache();
  }
}

function dryRunNowMs() {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
}

function buildDryRunDiagnosticLoads(draftState, planStartValue) {
  const weekStart = formatDate(parseDateOnlyValue(planStartValue) || new Date());
  const ops = Array.isArray(draftState?.operations) ? draftState.operations : [];
  const weekLoads = operatorLoadsForOperations(ops, weekStart, 7);
  const horizonLoads = operatorLoadsForOperations(ops, weekStart, 15);
  const weekRange = selectedWeekRange(weekStart);
  const horizonDays = Math.min(45, Math.max(1, Number(draftState?.horizonDays) || 15));
  const horizonEnd = new Date(weekRange.start.getTime() + horizonDays * 86400000);
  const demandAt = (rangeStart, rangeEnd) => {
    const byCt = {};
    for (const op of ops) {
      if (!op || !isFiniteCapacityOperation(op)) continue;
      const capability = typeof window?.PlannerCore?.capabilityForOperation === "function"
        ? window.PlannerCore.capabilityForOperation(op, draftState)
        : null;
      const rawLabel = String((capability && capability.label) || op.descripcion || op.tipoInsercion || "").replace(/\s+/g, " ").trim();
      const rawCt = String((capability && capability.ct) || op.ct || "").trim();
      const bucket = rawCt && rawCt !== "SIN_CT" ? `${rawCt} ${rawLabel}` : (rawLabel || "SIN_DESCRIPCION");
      const min = operationMinutesInRange(op, rangeStart, rangeEnd);
      if (!(min > 0)) continue;
      if (!byCt[bucket]) byCt[bucket] = { minutes: 0, ops: 0 };
      byCt[bucket].minutes += min;
      byCt[bucket].ops += 1;
    }
    return byCt;
  };
  const matrix = draftState?.matrix && typeof draftState.matrix === "object" ? draftState.matrix : {};
  const matrixCapabilities = getCapabilityRows()
    .map((capability) => ({
      key: capability.key,
      label: capability.label,
      ct: capability.ct,
      opsInPlan: capability.count,
      enabledOperators: uniq([...(Array.isArray(matrix[capability.key]) ? matrix[capability.key] : []), ...(Array.isArray(matrix[capability.ct]) ? matrix[capability.ct] : [])]),
    }))
    .sort((a, b) => b.opsInPlan - a.opsInPlan);
  const operatorWeekOps = {};
  const bestSeqByOt = {};
  for (const op of ops) {
    if (!op || !op.ot) continue;
    const min = operationMinutesInRange(op, weekRange.start, weekRange.end);
    if (min > 0 && op.operador) {
      operatorWeekOps[op.operador] ||= { ops: 0, minutes: 0 };
      operatorWeekOps[op.operador].ops += 1;
      operatorWeekOps[op.operador].minutes += min;
    }
    const seq = Number(op.secuencia);
    if (Number.isFinite(seq) && (bestSeqByOt[op.ot] === undefined || seq < bestSeqByOt[op.ot].seq)) {
      bestSeqByOt[op.ot] = { seq, ct: String(op.ct || "").trim() || "SIN_CT" };
    }
  }
  const firstOpByCt = {};
  const firstOpsByOperator = {};
  const firstOpAssigneeByOt = {};
  for (const ot of Object.keys(bestSeqByOt)) {
    const { ct } = bestSeqByOt[ot];
    firstOpByCt[ct] = (firstOpByCt[ct] || 0) + 1;
    for (const op of ops) {
      if (op && op.ot === ot && Number(op.secuencia) === bestSeqByOt[ot].seq && op.operador) {
        firstOpsByOperator[op.operador] = (firstOpsByOperator[op.operador] || 0) + 1;
        firstOpAssigneeByOt[ot] = op.operador;
      }
    }
  }
  const otsByFirstOp = { cortadorInicial: [], otros: [] };
  for (const ot of Object.keys(firstOpAssigneeByOt)) {
    const target = /cortador\s*inicial/i.test(firstOpAssigneeByOt[ot]) ? otsByFirstOp.cortadorInicial : otsByFirstOp.otros;
    target.push(ot);
  }
  const selectedSet = new Set((draftState?.selectedOts || []).map((v) => String(v)));
  const lockedSet = new Set((draftState?.lockedOts || []).map((v) => String(v)));
  const buildOtsDetail = (otList, max) => otList.slice(0, max).map((ot) => {
    const otOps = ops
      .filter((op) => op && op.ot === ot && Number.isFinite(Number(op.secuencia)))
      .sort((a, b) => Number(a.secuencia) - Number(b.secuencia));
    const first = otOps[0] || null;
    return {
      ot,
      firstOpAssignee: firstOpAssigneeByOt[ot] || "",
      inSelectedOts: selectedSet.has(String(ot)),
      inLockedOts: lockedSet.has(String(ot)),
      firstOpStatus: first ? {
        planStatus: String(first.planStatus || ""),
        estatus: String(first.estatus || ""),
        historical: !!first.historical,
        autoFrozen: !!first.autoFrozen,
        locked: !!first.locked,
        fechaInicio: first.fechaInicio || "",
        log: String(first.log || "").slice(-240),
      } : null,
      sequence: otOps.map((op) => ({
        secuencia: Number(op.secuencia),
        ct: String(op.ct || "").trim() || "SIN_CT",
        descripcion: String(op.descripcion || "").trim(),
        operador: String(op.operador || "").trim() || "(sin operador)",
        minutos: Math.round(operationMinutesInRange(op, weekRange.start, weekRange.end) * 10) / 10,
        fechaInicio: op.fechaInicio || "",
        planStatus: String(op.planStatus || ""),
      })),
    };
  });
  const exampleOts = {
    startsWithCortadorInicial: buildOtsDetail(otsByFirstOp.cortadorInicial, 2),
    startsWithOther: buildOtsDetail(otsByFirstOp.otros, 2),
    totals: { cortadorInicial: otsByFirstOp.cortadorInicial.length, otros: otsByFirstOp.otros.length },
  };
  const corteTuboPattern = /CORTE DE TUBO|\b3OTD\b/i;
  const anyCortePattern = /\bCORTE\b/i;
  const firstOpDescCounts = {};
  const anyCorteByOperator = {};
  const samplesWithoutCorteTubo = [];
  let anyCorteOpCount = 0;
  let anyCorteOtsCount = 0;
  let firstOpTotal = 0;
  let withoutCorteTuboCount = 0;
  let withoutCorteTuboSelected = 0;
  const otsWithoutCorteTuboSelected = [];
  for (const [ot, info] of Object.entries(bestSeqByOt)) {
    const otOps = ops.filter((op) => op && op.ot === ot && Number.isFinite(Number(op.secuencia)));
    const hasCorteTubo = otOps.some((op) => corteTuboPattern.test(String(op.descripcion || "")));
    const minOp = otOps.find((op) => Number(op.secuencia) === info.seq);
    const desc = minOp ? String(minOp.descripcion || "(vacio)").replace(/\s+/g, " ").trim().slice(0, 60) : "(sin op)";
    firstOpDescCounts[desc] = (firstOpDescCounts[desc] || 0) + 1;
    firstOpTotal += 1;
    if (!hasCorteTubo) {
      withoutCorteTuboCount += 1;
      if (selectedSet.has(String(ot))) {
        withoutCorteTuboSelected += 1;
        if (otsWithoutCorteTuboSelected.length < 40) otsWithoutCorteTuboSelected.push(ot);
      }
    }
    if (!hasCorteTubo && samplesWithoutCorteTubo.length < 5) {
      const syncedKey = materialOtKey(ot);
      samplesWithoutCorteTubo.push({
        ot,
        firstOpSeq: info.seq,
        firstOpDesc: desc,
        firstOpOperator: minOp ? (String(minOp.operador || "(vacio)").trim() || "(vacio)") : "?",
        opsInRoute: otOps.length,
        inSelectedOts: selectedSet.has(String(ot)),
        inLockedOts: lockedSet.has(String(ot)),
        operationsSyncedAt: (draftState?.operationsSyncedAt && draftState.operationsSyncedAt[syncedKey]) || "",
        routeSample: otOps.map((op) => ({
          secuencia: Number(op.secuencia),
          ct: String(op.ct || "").trim() || "SIN_CT",
          descripcion: String(op.descripcion || "").replace(/\s+/g, " ").trim().slice(0, 50),
          operador: String(op.operador || "").trim() || "(vacio)",
          planStatus: String(op.planStatus || ""),
          estatus: String(op.estatus || ""),
        })),
      });
    }
    const cortes = otOps.filter((op) => anyCortePattern.test(String(op.descripcion || "")));
    if (cortes.length) {
      anyCorteOtsCount += 1;
      anyCorteOpCount += cortes.length;
      for (const cop of cortes) {
        const copName = String(cop.operador || "(vacio)").trim() || "(vacio)";
        anyCorteByOperator[copName] = (anyCorteByOperator[copName] || 0) + 1;
      }
    }
  }
  const corteTuboAnalysis = {
    totalOts: Object.keys(bestSeqByOt).length,
    otsWithCorteTubo: 0,
    otsWhereCorteTuboIsMinSeq: 0,
    corteTuboOpCount: 0,
    corteTuboPendingCount: 0,
    corteTuboMinutesWeek: 0,
    corteTuboMinutesHorizon: 0,
    operatorsOnCorteTuboMinSeq: {},
    minSeqOperatorWhenOtsHasCorteTubo: {},
    minSeqDescWhenOtsHasCorteTubo: {},
    samplesAnomaly: [],
  };
  for (const [ot, info] of Object.entries(bestSeqByOt)) {
    const otOps = ops.filter((op) => op && op.ot === ot && Number.isFinite(Number(op.secuencia)));
    const corteOps = otOps.filter((op) => corteTuboPattern.test(String(op.descripcion || "")));
    if (!corteOps.length) continue;
    corteTuboAnalysis.otsWithCorteTubo += 1;
    corteTuboAnalysis.corteTuboOpCount += corteOps.length;
    for (const cop of corteOps) {
      const pending = !/COMPLETAD|CERRAD|HISTORIC/i.test(String(cop.planStatus || "")) && !cop.historical;
      if (pending) corteTuboAnalysis.corteTuboPendingCount += 1;
      corteTuboAnalysis.corteTuboMinutesWeek += operationMinutesInRange(cop, weekRange.start, weekRange.end);
      corteTuboAnalysis.corteTuboMinutesHorizon += operationMinutesInRange(cop, weekRange.start, horizonEnd);
    }
    const minCorteSeq = Math.min(...corteOps.map((op) => Number(op.secuencia)));
    const isMinSeq = minCorteSeq === info.seq;
    if (isMinSeq) corteTuboAnalysis.otsWhereCorteTuboIsMinSeq += 1;
    const corteAtMin = corteOps.find((op) => Number(op.secuencia) === minCorteSeq);
    const corteOpName = String((corteAtMin && corteAtMin.operador) || "(vacio)").trim() || "(vacio)";
    if (isMinSeq) {
      corteTuboAnalysis.operatorsOnCorteTuboMinSeq[corteOpName] = (corteTuboAnalysis.operatorsOnCorteTuboMinSeq[corteOpName] || 0) + 1;
    }
    const minOp = otOps.find((op) => Number(op.secuencia) === info.seq);
    const minOpName = minOp ? (String(minOp.operador || "(vacio)").trim() || "(vacio)") : "?";
    const minDesc = minOp ? String(minOp.descripcion || "").trim().slice(0, 50) : "?";
    corteTuboAnalysis.minSeqOperatorWhenOtsHasCorteTubo[minOpName] = (corteTuboAnalysis.minSeqOperatorWhenOtsHasCorteTubo[minOpName] || 0) + 1;
    corteTuboAnalysis.minSeqDescWhenOtsHasCorteTubo[minDesc] = (corteTuboAnalysis.minSeqDescWhenOtsHasCorteTubo[minDesc] || 0) + 1;
    if (!isMinSeq && corteTuboAnalysis.samplesAnomaly.length < 8) {
      corteTuboAnalysis.samplesAnomaly.push({
        ot,
        minSeq: info.seq,
        minSeqDesc: minDesc,
        minSeqOperator: minOpName,
        corteTuboSeq: minCorteSeq,
        corteTuboOperator: corteOpName,
        corteTuboDesc: String((corteAtMin && corteAtMin.descripcion) || "").trim().slice(0, 50),
      });
    }
  }
  return {
    weekMonday: weekStart,
    horizonDays: draftState?.horizonDays || 15,
    weekLoads,
    horizonLoads,
    weekDemandByCt: demandAt(weekRange.start, weekRange.end),
    horizonDemandByCt: demandAt(weekRange.start, horizonEnd),
    matrixCapabilities,
    operatorWeekOps,
    firstOpByCt,
    firstOpsByOperator,
    exampleOts,
    corteTuboAnalysis: {
      ...corteTuboAnalysis,
      anyCorteOtsCount,
      anyCorteOpCount,
      anyCorteByOperator,
      firstOpTotal,
      firstOpDescCounts,
      samplesWithoutCorteTubo,
      withoutCorteTuboCount,
      withoutCorteTuboSelected,
      otsWithoutCorteTuboSelected,
    },
  };
}

function renderLoadSourceSelect() {
  if (!els.loadPlanSelect) return;
  syncPlanSourceSelect(els.loadPlanSelect);
  els.loadModeSelect.value = loadMode;
}

async function loadSelectedLoadPlan(snapshotId) {
  await loadSelectedPlanSnapshot(snapshotId);
}

async function ensureSelectedJobsReadyForScheduling(ots) {
  const jobs = new Map(getPriorityJobs().map((job) => [job.ot, job]));
  for (const ot of ots) {
    if (!window.PlanningWorkflowCore.isOtEligibleForDraft(state, ot)) continue;
    const job = jobs.get(ot);
    if (!job) continue;
    if (!job.ops.length) {
      showToast(`No se encontraron operaciones NetSuite para OT ${ot}`);
      return false;
    }
    const prepared = await prepareJobForPlanning(job, { reuseConfirmed: true });
    if (!prepared) return false;
    if (!window.PlanningWorkflowCore.isOtEligibleForDraft(state, ot)) continue;
  }
  return true;
}

async function ensureCommercialDataForPlan(ots) {
  const jobs = new Map(getPriorityJobs().map((job) => [job.ot, job]));
  for (const ot of ots) {
    const job = jobs.get(ot);
    if (!job) continue;
    const commercial = commercialPlanningRequirement(job);
    if (!commercial.needsType && !commercial.needsPlanningType && !commercial.needsManualPrice) continue;
    const values = await showPlanningRequirements(job, [], commercial);
    if (!values) return false;
    checkpointState();
    applyCommercialPlanningRequirement(job, values, commercial);
  }
  return true;
}

// 1.2 / 3.1 — DESPUES DE GUARDAR, NO SE VUELVE A LEER LA LISTA COMPLETA.
// MEDIDO 2026-09-26: PP_listPlanSnapshots_ tarda 31 s con las 138 714 filas de PLANES_HISTORICOS,
// y despues de CADA guardado se pedia entera con loadPlanSnapshots(false,
// {deferPublishedLoad:true}). Ese era el costo que se veia como pausa justo despues de "Guardando
// borrador..." y despues de "Actualizando OTs...".
//
// QUE SE HACE EN LUGAR: el servidor YA devuelve el registro que acaba de guardar (ver el return de
// PP_appendPlanSnapshot_: snapshotId, generatedAt, planStart, weekStart, operations, version,
// publicationReason, changeSummary, publishedAt). Eso se incorpora a la lista que el cliente ya
// tiene en memoria. Mismo resultado en la lista y en la cache local, sin el viaje de ida y vuelta.
//
// LO QUE NO SE HACE, Y POR QUE:
//  - NO SE INVENTA NINGUN DATO. user y horizonDays no vienen en la respuesta del servidor, asi que
//    se COPIAN del registro que ya estaba en la lista. Si no habia, quedan vacios/0, igual que
//    antes. Este camino no estima nada.
//  - NO SE TOCA reportSnapshot NI la semana. Con deferPublishedLoad:true, loadPlanSnapshots tampoco
//    cambiaba de plan salvo que no hubiera borrador (ver loadPlanSnapshotsImpl, linea 7167), y el
//    upsert tampoco. Lo unico que cambia es la lista y lo que se deriva de ella.
//  - NO REEMPLAZA LA LECTURA COMPLETA. El siguiente arranque, o abrir el selector, siguen trayendo
//    la lista del servidor. Esto quita una lectura redundante; no inventa una fuente de verdad.
function upsertPlanSnapshotRecord(saved, kind) {
  const snapshotId = String(saved?.snapshotId || "").trim();
  if (!snapshotId) return null;
  const previous = planSnapshots.find((item) => String(item?.snapshotId || "") === snapshotId) || {};
  const record = {
    ...previous,
    snapshotId,
    generatedAt: String(saved.generatedAt || previous.generatedAt || ""),
    planStart: String(saved.planStart || previous.planStart || ""),
    weekStart: String(saved.weekStart || saved.planStart || previous.weekStart || previous.planStart || ""),
    operations: Number(saved.operations != null ? saved.operations : (previous.operations || 0)),
    version: Number(saved.version != null ? saved.version : (previous.version || 0)),
    publicationReason: String(saved.publicationReason || ""),
    changeSummary: saved.changeSummary || null,
    publishedAt: String(saved.publishedAt || ""),
  };
  if (kind) record.kind = kind;
  planSnapshots = [
    ...planSnapshots.filter((item) => String(item?.snapshotId || "") !== snapshotId),
    record,
  ].sort((a, b) => String(b.generatedAt || "").localeCompare(String(a.generatedAt || "")));
  savePlanSnapshotsCache(planSnapshots);
  renderPlanSnapshotSelect();
  renderReports();
  return record;
}

// El respaldo automatico se ARMA aqui, antes de preguntar la semana, y se GUARDA despues del
// dialogo (ver scheduleCurrentPlanImpl). Armarlo y guardarlo son dos cosas distintas: armar es
// trabajo de cliente y se mide en milisegundos; guardar es la ida y vuelta a Apps Script, que es lo
// que congelaba la interfaz antes de que apareciera el dialogo.
function buildPlanAutoBackupPayload() {
  return window.PlanningWorkflowCore.buildDraftSnapshot({
    ...createAppSheetPayload(),
    operations: currentPlanOperations(),
  }, new Date().toISOString());
}

async function persistPlanSnapshot() {
  const payload = window.PlanningWorkflowCore.buildDraftSnapshot({
    ...createAppSheetPayload(),
    operations: currentPlanOperations(),
  }, new Date().toISOString());
  try {
    // EL ESTADO Y LA INSTANTANEA VAN EN DOS ESCRITURAS, NO EN UNA. MEDIDO 2026-10-10:
    // con la instantanea embebida en el RPC, el cuerpo ronda los 4,4 MB al Generar plan,
    // y con el enlace real (subida de ~21-26 KB/s, medido con 256 KB/10,4 s y 1 MB/48,7 s)
    // no terminaba de subir: el POST no llegaba a la base y la pagina mostraba
    // `signal is aborted without reason`, que es el abort del reloj de 30 s. La instantanea
    // (1,95 MB de las operaciones programadas) viaja por su propio POST -el camino que ya
    // usa el respaldo automatico, `persistPlanAutoBackup` -> `saveDraftSnapshot`- y el
    // cuerpo del RPC baja a ~1,6 MB, que a esta velocidad tiene margen de sobra.
    // `plan_guardar` escribe el estado, la revision y las tablas de espejo en una sola
    // transaccion; lo unico que sale de ahi es el archivo del borrador, que es anexo y que
    // la funcion nunca borra.
    const guardado = await guardarPlanEnSupabase();
    if (!guardado) throw new Error("No se pudo guardar el plan en Supabase");
    const saved = payload;
    // La instantanea va DESPUES del plan y, si falla, NO invalida el guardado. Antes el
    // fallo de la instantanea se llevaba por delante la transaccion entera y el toast decia
    // que no se habia guardado nada con el plan YA guardado al recargar (la alarma falsa que
    // RULE-SUP-062 quito del segundo guardado); ahora es un aviso, no una perdida.
    try {
      await PPSupabaseBridgeReplacement.saveDraftSnapshot(saved);
    } catch (errorInstantanea) {
      // Un entorno sin `saveDraftSnapshot` no es un fallo que haya que gritar: el plan ya
      // esta guardado y el borrador es un archivo. Se calla y se sigue (mismo criterio que
      // el `isUnsupportedDraftSnapshotError` de abajo).
      if (!window.PlanningWorkflowCore.isUnsupportedDraftSnapshotError(errorInstantanea)) {
        console.error("[persistPlanSnapshot] El plan se guardo, pero no la instantanea:", errorInstantanea, errorInstantanea && errorInstantanea.stack);
        showToast(`Plan guardado; no se pudo archivar la instantanea: ${errorInstantanea.message}`);
      }
    }
    upsertPlanSnapshotRecord(saved, "BORRADOR");
    return saved;
  } catch (error) {
    if (window.PlanningWorkflowCore.isUnsupportedDraftSnapshotError(error)) {
      return payload;
    }
    console.error("[persistPlanSnapshot] No se pudo guardar la instantanea del plan:", error, error && error.stack);
    showToast(`Plan generado; no se pudo guardar la instantanea: ${error.message}`);
    return null;
  }
}

async function persistPlanAutoBackup(payload = null) {
  try {
    const saved = await PPSupabaseBridgeReplacement.savePlanSnapshot(payload || buildPlanAutoBackupPayload());
    upsertPlanSnapshotRecord(saved, "RESPALDO");
    return Object.assign({ ok: true, kind: "RESPALDO" }, saved || {});
  } catch (error) {
    console.error("[persistPlanAutoBackup] No se pudo crear el respaldo del borrador:", error, error && error.stack);
    return { ok: false, reason: error && error.message || String(error), snapshotId: "" };
  }
}

async function publishCurrentPlan() {
  purgeClosedWorkOrderRetention();
  const scheduled = currentPlanOperations().filter((op) => isJobScheduled(op.ot) && !isPlanCompletedOperation(op));
  if (!scheduled.length) {
    showToast("Genera el plan antes de publicarlo");
    return;
  }
  const publishLabel = els.publishPlanBtn?.querySelector("[data-schedule-label]");
  const publishPercent = els.publishPlanBtn?.querySelector("[data-schedule-percent]");
  const publishFill = els.publishPlanBtn?.querySelector("[data-schedule-fill]");
  const setPublishStatus = (message, percent = null) => {
    if (publishLabel) publishLabel.textContent = message;
    if (publishPercent) {
      if (percent != null) {
        publishPercent.textContent = `${Math.max(0, Math.min(100, Math.round(percent)))}%`;
        publishPercent.hidden = false;
      } else {
        publishPercent.textContent = "";
        publishPercent.hidden = true;
      }
    }
    if (publishFill) publishFill.style.width = (percent != null ? Math.max(0, Math.min(100, percent)) : 0) + "%";
  };
  els.publishPlanBtn.disabled = true;
  els.publishPlanBtn.classList.add("is-running");
  try {
    setPublishStatus("Verificando OTs en NetSuite...", 5);
    const publishFreshness = await ensureNetSuiteWorkOrdersFresh({ maxAgeMs: NETSUITE_WORKORDER_FRESH_MS, context: "publish" });
    if (!publishFreshness.ok) return;
    if (publishFreshness.removedOts.length) {
      showToast(`OT(s) cerrada(s) en NetSuite retiradas antes de publicar: ${publishFreshness.removedOts.join(", ")}`, 7000);
    }
    const scheduledAfterFreshness = currentPlanOperations().filter((op) => isJobScheduled(op.ot) && !isPlanCompletedOperation(op));
    if (!scheduledAfterFreshness.length) {
      showToast("No se pudo publicar: el plan quedo vacio tras retirar OTs cerradas en NetSuite", 9000);
      return;
    }
    const weekStart = window.PlanningWorkflowCore.mondayIso(state.planStart);
    const counterBase = readPlanVersionCounter(weekStart);
    const versionBase = [
      ...(state.publishedVersions || []),
      ...(Array.isArray(planSnapshots) ? planSnapshots : []),
      ...(counterBase ? [{ weekStart, version: counterBase }] : []),
    ].filter((item) => Number(item?.version || 0) > 0);
    const version = window.PlanningWorkflowCore.nextWeeklyVersion(versionBase, weekStart);
    const publicationReason = "";
    const changeSummary = { addedOts: [], removedOts: [], changedOts: [] };
    const persisted = persistableState();
    delete persisted._locallyRemovedDraftOts;
    delete persisted._pendingAddOt;
    delete persisted._pendingAddOtSnapshot;
    delete persisted.machineToolHistory;
    const payload = {
      ...persisted,
      operations: currentPlanOperations(),
      planStatus: "PUBLICADO",
      draftVersionId: state.draftVersionId || "",
      weekStart,
      version,
      publicationReason,
      changeSummary,
      publishedAt: new Date().toISOString(),
      source: "plan-app-sheet",
      savedAt: new Date().toISOString(),
    };
    const publishFold = draftViewStatuses();
    setPublishStatus("Publicando plan...", 40);
    // MEDIDO 2026-10-04, Y POR QUE ESTA LLAMADA. Antes de este cambio lo que se guardaba al publicar
    // era `persistPlanSnapshot()`, que vuelve a escribir la fila `draft` con status BORRADOR: el
    // payload PUBLICADO que se arma mas arriba (planStatus, weekStart, version, publishedAt) se
    // quedaba sin usar, `plan_snapshots` no tenia NINGUNA fila publicada, y por eso el desplegable de
    // planes no tenia nunca la opcion "ultimo plan publicado" que el mismo codigo construye
    // (planSourceOptionsMarkup -> operationalPlanOptions, que solo deja pasar las que son
    // PUBLICADO). MEDIDO en produccion el mismo dia: el desplegable ofrecia 1 plan guardado y era el
    // borrador.
    // `publishDraftPlan` escribe la fila con SU PROPIO snapshot_id (`snap-<milis>`), con
    // `status: "PUBLICADO"` dentro del payload --la columna `status` no existe en la tabla y por eso
    // el estado va en el jsonb, MEDIDO 2026-10-02-- y con `published_at` en la columna. Con eso la fila
    // existe, `listPlanSnapshots` la devuelve y el desplegable la ofrece sin tocar nada mas.
    const result = await PPSupabaseBridgeReplacement.publishDraftPlan(payload);
    const active = result?.activeVersion || result;
    if (active?.snapshotId) {
      setPublishStatus("Guardando version publicada...", 75);
      writePlanVersionCounter(weekStart, Number(active.version || version || 1));
      state.activePublishedVersionId = active.snapshotId;
      state.publishedVersions = [
        (state.publishedVersions || []).find((item) => item.snapshotId === active.snapshotId),
        { ...active, weekStart, version: Number(active.version || version || 1), publicationReason, changeSummary, status: "PUBLICADO" },
      ].filter(Boolean);
      await loadPlanSnapshotById(active.snapshotId, { render: false, silent: true });
      try { await loadPlanSnapshots(false); } catch (snapErr) { console.warn("No se pudieron recargar los historicos tras publicar", snapErr); }
      state.publishedPlanStatuses = { ...(state.publishedPlanStatuses || {}) };
      state.publishedPlanStatuses[active.snapshotId] = { ...(publishFold || {}) };
      invalidateDraftViewStatuses();
    }
    setPublishStatus("Finalizando publicacion...", 90);
    await saveAppSheet(false);
    saveAndRender("Plan publicado");
  } catch (error) {
    showToast(`No se pudo publicar: ${error.message}`);
  } finally {
    els.publishPlanBtn.disabled = false;
    els.publishPlanBtn.classList.remove("is-running", "is-indeterminate");
    const liveLabel = els.publishPlanBtn?.querySelector("[data-schedule-label]") || publishLabel;
    const livePercent = els.publishPlanBtn?.querySelector("[data-schedule-percent]") || publishPercent;
    const liveFill = els.publishPlanBtn?.querySelector("[data-schedule-fill]") || publishFill;
    if (liveLabel) liveLabel.textContent = "Publicar plan";
    if (livePercent) { livePercent.textContent = ""; livePercent.hidden = true; }
    if (liveFill) liveFill.style.width = "0%";
  }
}

// RULE-REP-026: fuentes del PDF del plan. Siempre se ofrece el borrador en edicion mas los
// planes guardados/publicados; el dialogo lo abre generatePlanPdf al pulsar el boton.
function pdfSourceOptions() {
  const publishedIds = publishedSnapshotIds();
  const saved = planSnapshots
    .filter((snapshot) => snapshot.snapshotId && snapshot.snapshotId !== "draft")
    .sort((left, right) => String(right.publishedAt || right.generatedAt || "").localeCompare(String(left.publishedAt || left.generatedAt || "")));
  const options = [{ id: "draft", label: "Borrador (en edicion)" }];
  for (const snapshot of saved) {
    const type = publishedIds.has(snapshot.snapshotId) ? "PLAN PUBLICADO" : "PLAN GUARDADO";
    const generated = snapshot.generatedAt ? formatDateTime(new Date(snapshot.generatedAt)) : "Sin fecha";
    const start = snapshot.planStart || snapshot.weekStart || "sin inicio";
    options.push({ id: snapshot.snapshotId, label: `${type} - ${generated} - ${start} - ${snapshot.operations || 0} ops` });
  }
  return options;
}

async function choosePdfSource() {
  const options = pdfSourceOptions();
  // MEDIDO 2026-10-31 (pedido del usuario): el flujo de Exportar SIEMPRE pregunta la fuente,
  // aunque haya una sola opcion (Borrador). Antes este atajo devolvia "draft" sin dialogar.
  const current = reportSnapshot?.snapshotId || "draft";
  const dialogOptions = options
    .map((option) => `<option value="${escapeHtml(option.id)}"${option.id === current ? " selected" : ""}>${escapeHtml(option.label)}</option>`)
    .join("");
  const result = await openPlanningDialog({
    title: "Exportar el plan",
    summary: "Elige la fuente del reporte: el borrador en edicion o un plan guardado.",
    body: `<label>Fuente<select name="snapshot_id" required>${dialogOptions}</select></label>`,
    confirmLabel: "Continuar",
    cancelVisible: true,
  });
  if (!result) return null;
  return String(result.snapshot_id || "");
}

// MEDIDO 2026-10-31 (pedido del usuario): el boton "Generar PDF" paso a llamarse "Exportar" y
// exporta el Plan de la semana en PDF o Excel. Paso 1 = fuente (choosePdfSource), paso 2 =
// formato + semana de inicio. PDF usa window.print() (sin libreria); Excel descarga directa
// con 3 hojas.
// RULE-REP-029 (2026-11-13, pedido del usuario): el paso 2 pregunta TAMBIEN la semana en la
// que empieza el reporte. Antes no habia campo y las dos exportaciones imponian la semana del
// plan, asi que no se podia sacar la semana siguiente ni una anterior.
async function handleExportPlan() {
  const sourceId = await choosePdfSource();
  if (!sourceId) return;
  const semanaSugerida = normalizeWeekStartValue(state.reportWeekStart || state.planStart || formatDate(new Date()));
  const result = await openPlanningDialog({
    title: "Exportar el plan",
    summary: "Elige la semana de inicio y el formato de salida del Plan de la semana.",
    body: `
      <label>Semana de inicio del reporte<input type="date" name="report_week" required value="${escapeHtml(semanaSugerida)}"><small>El reporte arranca en esta semana, aunque el plan guardado sea de otra.</small></label>
      <label class="restore-draft-option"><input type="radio" name="export_format" value="pdf" checked><span><strong>PDF</strong><small>Se abrira el dialogo de impresion; elige "Guardar como PDF".</small></span></label>
      <label class="restore-draft-option"><input type="radio" name="export_format" value="xlsx"><span><strong>Excel (.xlsx)</strong><small>Descarga directa con hojas: Resumen, OT que inician y OT que terminan.</small></span></label>`.trim(),
    confirmLabel: "Exportar",
    cancelVisible: true,
  });
  if (!result) return;
  const weekStart = String(result.report_week || "").trim();
  if (result.export_format === "xlsx") {
    return exportPlanWeeklyXlsx(sourceId, weekStart);
  }
  return generatePlanPdf(sourceId, { weekStart });
}

// MEDIDO 2026-10-31 (pedido del usuario): exportacion EXCEL del Plan de la semana. Resuelve la
// misma fuente que el PDF (borrador o plan guardado), calcula el resumen semanal con las MISMA
// funciones del reporte en pantalla y arma un .xlsx de 3 hojas:
//   Resumen                indicadores (meta, monto, brecha, costos, promedios) + desglose por tipo
//   OT que inician         agrupadas por dia, igual que renderWeeklyJobDays(..., false)
//   OT que terminan        agrupadas por dia, igual que renderWeeklyJobDays(..., true)
function weeklyDayRowsForXlsx(rows, finishing) {
  const byDate = new Map();
  for (const row of rows) {
    const dateKey = formatDate(row.date);
    if (!byDate.has(dateKey)) byDate.set(dateKey, []);
    byDate.get(dateKey).push(row);
  }
  const out = [];
  for (const [dateKey, dayRows] of byDate) {
    const date = parseDateOnlyValue(dateKey);
    out.push([formatReportDate(date)]);
    dayRows.forEach((row, index) => {
      const cells = [formatReportDate(date), String(index + 1), row.ot, row.part, formatMaterialQuantity(row.pendingPieces)];
      if (finishing) {
        cells.push(formatCurrency(window.PlanningWorkflowCore.effectiveFinishingAmount(row)), String(row.jobType || "").trim());
      }
      out.push(cells);
    });
    const pieces = dayRows.reduce((sum, row) => sum + Number(row.pendingPieces || 0), 0);
    const dayTotal = [`Total ${dayRows.length}`, "", "", "", formatMaterialQuantity(pieces)];
    if (finishing) {
      dayTotal.push(formatCurrency(window.PlanningWorkflowCore.weeklyFinishingCost(dayRows).totalCost), "");
    }
    out.push(dayTotal);
  }
  return out;
}

function weeklyResumenRowsForXlsx(summary) {
  const indicadores = [
    ["Meta semanal", formatCurrency(summary.releaseTarget)],
    ["Monto de liberacion", formatCurrency(summary.releaseAmount)],
    ["Brecha", formatCurrency(summary.releaseGap)],
    ["Costo p/p", formatCurrency(summary.costPerPiece)],
    ["Personas con carga", String(summary.peopleWithLoad)],
    ["Monto por persona", formatCurrency(summary.releasePerPerson)],
    ["Prom diario corte inicial", formatMaterialQuantity(summary.dailyInitialCutPieces)],
    ["Prom diario acabado", formatMaterialQuantity(summary.dailyFinishingPieces)],
    ["Ineficiencia corte inicial", formatMaterialQuantity(summary.staleInitialCutPieces)],
    ["Ineficiencia acabado", formatMaterialQuantity(summary.staleFinishingPieces)],
  ];
  return indicadores.concat(summary.finishingByType.map((row) => [
    `Tipo ${row.type}: piezas`, formatMaterialQuantity(row.pieces),
    `Tipo ${row.type}: monto`, formatCurrency(row.amount),
    `Tipo ${row.type}: costo p/p`, formatCurrency(row.costPerPiece),
  ]));
}

async function exportPlanWeeklyXlsx(sourceId, weekStart) {
  let usingDraft = sourceId === "draft";
  const snapshotId = usingDraft ? "" : sourceId;
  // Mismo camino que el PDF: se resuelve la fuente sobre `reportSnapshot` para que las
  // funciones del reporte (reportOperationsSource, weeklyJobSummary) lean de ahi.
  if (usingDraft) {
    syncDraftReportWeek();
    reportSnapshot = currentDraftReportSnapshot();
  } else {
    await loadPlanSnapshotById(snapshotId, { render: false, silent: true });
  }
  if (!reportSnapshot?.operations?.length) {
    if (!usingDraft) {
      showToast("El plan seleccionado no tiene operaciones programadas");
      return;
    }
    const scheduled = currentPlanOperations().filter((op) => isJobScheduled(op.ot) && !isPlanCompletedOperation(op));
    reportSnapshot = { operations: scheduled.map((op, index) => ({ ...op, num: index + 1 })) };
    if (!reportSnapshot.operations.length) {
      // MEDIDO 2026-11-01 (pedido del usuario): el Borrador esta vacio porque el plan se
      // publico y sus OTs quedaron solo en el snapshot. En vez de exportar vacio, se busca
      // el snapshot mas reciente con datos y se usa ese. El orden es `publishedAt` o
      // `generatedAt` descendente, asi que el primer snapshot con operations > 0 es el
      // ultimo que se publico/guardo. Si no hay ninguno, se avisa y se sale.
      const saved = Array.isArray(planSnapshots) ? planSnapshots : [];
      const sorted = saved
        .filter((s) => s.snapshotId && s.snapshotId !== "draft" && Number(s.operations || 0) > 0)
        .sort((a, b) => String(b.publishedAt || b.generatedAt || "").localeCompare(String(a.publishedAt || a.generatedAt || "")));
      if (sorted.length) {
        await loadPlanSnapshotById(sorted[0].snapshotId, { render: false, silent: true });
        if (reportSnapshot?.operations?.length) {
          usingDraft = false; // ahora la fuente es el snapshot, no el borrador
        }
      }
    }
    // Si tras el fallback todavia no hay operaciones, se sale con aviso.
    if (!reportSnapshot?.operations?.length) {
      showToast("No hay operaciones programadas para exportar");
      return;
    }
  }
  const semanaElegida = String(weekStart || "").trim();
  const reportStart = semanaElegida || (usingDraft
    ? (state.planStart || state.reportWeekStart)
    : (reportSnapshot?.weekStart || reportSnapshot?.planStart || state.reportWeekStart));
  state.reportWeekStart = normalizeWeekStartValue(reportStart);
  const reportOps = reportOperationsSource();
  const summary = weeklyJobSummary(state.reportWeekStart, { operations: reportOps });
  const execSummary = weeklyExecutiveSummary(summary, state.reportWeekStart, {
    operations: reportOps,
    sourceState: usingDraft ? state : (reportSnapshot || state),
  });
  const sheets = [
    {
      name: "Resumen",
      headers: ["Indicador", "Valor"],
      rows: weeklyResumenRowsForXlsx(execSummary),
      colTypes: [XLSX_COL_TYPE.TEXT, XLSX_COL_TYPE.TEXT],
    },
    {
      name: "OT que inician",
      headers: ["Dia", "No.", "ORD", "PARTE", "PZAS"],
      rows: weeklyDayRowsForXlsx(summary.starts, false),
      colTypes: [XLSX_COL_TYPE.TEXT, XLSX_COL_TYPE.TEXT, XLSX_COL_TYPE.TEXT, XLSX_COL_TYPE.TEXT, XLSX_COL_TYPE.NUMBER],
    },
    {
      name: "OT que terminan",
      headers: ["Dia", "No.", "ORD", "PARTE", "PZAS", "MONTO", "TIPO"],
      rows: weeklyDayRowsForXlsx(summary.finishes, true),
      colTypes: [XLSX_COL_TYPE.TEXT, XLSX_COL_TYPE.TEXT, XLSX_COL_TYPE.TEXT, XLSX_COL_TYPE.TEXT, XLSX_COL_TYPE.NUMBER, XLSX_COL_TYPE.CURRENCY, XLSX_COL_TYPE.TEXT],
    },
  ];
  const bytes = buildMultiSheetXlsxBytes(sheets);
  const weekLabel = `plan-semana-${state.reportWeekStart || "sin-fecha"}`;
  downloadBlob(bytes, `${weekLabel}.xlsx`, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
}

async function generatePlanPdf(explicitSnapshotId = "", options = {}) {
  const originalLabel = els.pdfBtn.innerHTML;
  els.pdfBtn.disabled = true;
  els.pdfBtn.setAttribute("aria-busy", "true");
  els.pdfBtn.textContent = "Generando...";
  try {
    const showLoadingToast = (message) => {
    showToast(message);
    document.querySelector("#toast")?.classList.add("toast-loading");
  };
    const hideLoadingToast = () => {
    document.querySelector("#toast")?.classList.remove("toast-loading");
  };
    // La fuente la elige la persona en un dialogo (Borrador en edicion o un plan guardado);
    // una llamada programatica puede traerla como id explicito.
    let pdfSourceId = typeof explicitSnapshotId === "string" ? explicitSnapshotId.trim() : "";
    if (!pdfSourceId) {
      pdfSourceId = await choosePdfSource();
      if (!pdfSourceId) return;
    }
    const usingDraft = pdfSourceId === "draft";
    const snapshotId = usingDraft ? "" : pdfSourceId;
  if (usingDraft) {
    syncDraftReportWeek();
    reportSnapshot = currentDraftReportSnapshot();
  } else {
    await loadPlanSnapshotById(snapshotId, { render: false, silent: true });
  }
  if (!reportSnapshot?.operations?.length) {
    if (!usingDraft) {
      showToast("El plan seleccionado no tiene operaciones programadas");
      return;
    }
    const scheduled = currentPlanOperations().filter((op) => isJobScheduled(op.ot) && !isPlanCompletedOperation(op));
    reportSnapshot = { operations: scheduled.map((op, index) => ({ ...op, num: index + 1 })) };
    if (!reportSnapshot.operations.length) { showToast("No hay operaciones programadas para el PDF"); return; }
  }
  showWorkspaceView("reportes", "week", { scrollToTop: true });
  // RULE-REP-029: la semana del reporte es la que se eligio en el dialogo de Exportar; la
  // del plan es solo el respaldo cuando la llamada no trae ninguna (por ejemplo, un boton
  // que exporte directo).
  const semanaElegida = String(options?.weekStart || "").trim();
  const reportStart = semanaElegida || (usingDraft
    ? (state.planStart || state.reportWeekStart)
    : (reportSnapshot?.weekStart || reportSnapshot?.planStart || state.reportWeekStart));
  state.reportWeekStart = normalizeWeekStartValue(reportStart);
  renderReports();
  document.body.dataset.printContext = "plan";
  showToast("Usa Guardar como PDF en la ventana de impresion");
  await new Promise((resolve) => window.setTimeout(resolve, 50));
  window.print();
  } catch (error) {
    showToast(`No se pudo generar el PDF: ${error.message}`);
  } finally {
    delete document.body.dataset.printContext;
    els.pdfBtn.disabled = false;
    els.pdfBtn.removeAttribute("aria-busy");
    els.pdfBtn.innerHTML = originalLabel;
  }
} 

function validateScheduleConfiguration(executionTime, ots = state.selectedOts, options = {}) {
  const scopedOts = new Set((ots || []).map(normalizeStatus).filter(Boolean));
  const operations = currentPlanOperations().filter((op) =>
    isJobSelected(op.ot) &&
    (!scopedOts.size || scopedOts.has(normalizeStatus(op.ot))) &&
    !isPlanCompletedOperation(op) &&
    !isJobLocked(op.ot) &&
    !shouldAutoFreezeOperation(op, executionTime) &&
    op.tipoInsercion !== "CAMBIO_HERRAMENTAL"
  );
  let issues = window.PlannerCore?.planningConfigurationIssues
    ? window.PlannerCore.planningConfigurationIssues(state, operations)
    : [];
  for (const op of operations) {
    const capability = capabilityFromOperation(op);
    const catalog = toolCatalogForAppOperation(op);
    const subcontractDays = subcontractDaysForAppOperation(op);
    const configuration = state.otConfigurations?.[String(op.ot || "").trim()] || {};
    const effectiveSubcontractType = String(configuration.subcontractType || configuration.tipoSubcontrato || op.subcontractType || "").trim();
    const effectiveSubcontractDays = Number(configuration.subcontractDays || configuration.diasSubcontrato || subcontractDays.days || op.subcontractDays || 0);
    const isSubcontract = isSubcontractAppOperation(op);
    if (isSubcontract && !effectiveSubcontractType) {
      issues.push({ code: "MISSING_SUBCONTRACT_TYPE", operationId: op.id, ot: op.ot, sequence: op.secuencia, capability });
      continue;
    }
    if (isSubcontract && effectiveSubcontractDays <= 0) {
      issues.push({ code: "MISSING_SUBCONTRACT_DAYS", operationId: op.id, ot: op.ot, sequence: op.secuencia, capability });
      continue;
    }
  }
  if (options.ignoreAutoFillable) {
    const autoFillableCodes = new Set(["MISSING_MACHINE", "MISSING_TOOL", "MISSING_COMMERCIAL_TYPE", "MISSING_PLANNING_TYPE", "MISSING_CAPABILITY", "MISSING_OPERATOR", "MISSING_SUBCONTRACT_TYPE", "MISSING_SUBCONTRACT_DAYS"]);
    issues = issues.filter((issue) => !autoFillableCodes.has(issue.code));
  }
  if (issues.length) {
    const configCauses = new Set(["MISSING_OPERATOR", "MISSING_CAPABILITY"]);
    const firstByKey = {};
    const aggregate = issues.filter((issue) => configCauses.has(issue.code));
    for (const issue of aggregate) {
      const key = `${issue.code}::${issue.capability?.key || ""}`;
      if (!firstByKey[key]) firstByKey[key] = issue;
    }
    if (aggregate.length) {
      const lines = [];
      for (const issue of Object.values(firstByKey)) {
        const capability = issue.capability || capabilityFromOperation(findOperation(issue.operationId) || {});
        const label = capability.label || capability.name || "OPERACION";
        lines.push(`• ${label} (CT ${capability.ct || "-"}) no tiene operador asignado o no existe en la matriz de capacidad`);
      }
      return {
        operationId: aggregate[0].operationId,
        tab: "matrix",
        message: lines.join("\n"),
      };
    }
    const issue = issues[0];
    const capability = issue.capability || capabilityFromOperation(findOperation(issue.operationId) || {});
    const messages = {
      MISSING_CAPABILITY: `Falta agregar la operacion ${capability.label} (CT ${capability.ct}) a la matriz de habilidades`,
      MISSING_OPERATOR: `Falta habilitar un operador para ${capability.label} (CT ${capability.ct})`,
      MISSING_MACHINE: `Falta seleccionar maquina de doblado para OT ${issue.ot}, sec ${issue.sequence}`,
      MISSING_TOOL: `Falta herramental para OT ${issue.ot}, sec ${issue.sequence}`,
      MISSING_TOOL_CHANGE_CAPABILITY: "Falta agregar CAMBIO DE HERRAMENTAL a la matriz de habilidades",
      MISSING_TOOL_CHANGE_OPERATOR: "Falta habilitar un operador para CAMBIO DE HERRAMENTAL en la matriz de habilidades",
      MISSING_SUBCONTRACT_TYPE: `Falta seleccionar el tipo de subcontrato para OT ${issue.ot}, sec ${issue.sequence}`,
      MISSING_SUBCONTRACT_DAYS: `Falta definir dias de subcontrato para OT ${issue.ot}, sec ${issue.sequence}`,
    };
    return {
      operationId: issue.operationId,
      tab: ["MISSING_MACHINE", "MISSING_TOOL"].includes(issue.code) ? "tools" : "matrix",
      message: messages[issue.code] || "Falta completar la configuracion del plan",
    };
  }
  return null;
}

function freezeElapsedOperations(executionTime) {
  for (const op of state.operations) {
    if (!isJobSelected(op.ot) || isPlanCompletedOperation(op) || isJobLocked(op.ot)) continue;
    if (!shouldAutoFreezeOperation(op, executionTime)) continue;
    op.autoFrozen = true;
    op.log = appendLog(op.log, "CONGELADA_AL_EJECUTAR_PLAN");
  }
}

function shouldAutoFreezeOperation(op, executionTime) {
  if (op.autoFrozen === true) return true;
  if (!executionTime || !String(op.log || "").includes("PROGRAMADO_PLANNER_CORE")) return false;
  const start = opStart(op);
  return Boolean(start && start <= executionTime);
}

function toolCatalogForAppOperation(op) {
  if (!isBendingAppOperation(op)) return null;
  // Sin parte no hay con que emparejar el catalogo: normalizeStatus("") == ""
  // hacia que una operacion sin parte eligiera el primer item sin parte (o
  // cualquier item con parte vacia) y «Preparar OT» aplicara un herramental ajeno.
  const parteOperacion = normalizeStatus(op && op.parte);
  if (!parteOperacion) return null;
  const candidates = state.toolCatalog.filter((item) => item.active !== false && normalizeStatus(item.part || item.parte) === parteOperacion);
  const herramental = cleanToolValue(op.herramental);
  const kit = cleanToolValue(op.kitHerramental);
  return candidates.find((item) => cleanToolValue(item.herramental) === herramental && cleanToolValue(item.kitHerramental) === kit)
    || candidates.find((item) => herramental && cleanToolValue(item.herramental) === herramental)
    || candidates.find((item) => kit && cleanToolValue(item.kitHerramental) === kit)
    || candidates[0]
    || null;
}

function subcontractDaysForAppOperation(op) {
  const catalogRule = subcontractCatalogForAppOperation(op);
  return {
    days: Number(op.subcontractDays || 0),
    catalogRule,
  };
}

function subcontractCatalogForAppOperation(op) {
  const candidates = subcontractCatalogCandidatesForPart(op.parte);
  const selectedType = normalizeStatus(op.subcontractType);
  if (selectedType) {
    const selected = candidates.find((item) => normalizeStatus(item.name) === selectedType);
    if (selected) return selected;
  }
  const partKey = normalizeStatus(op.parte);
  const exact = candidates.filter((item) => normalizeStatus(item.part) === partKey);
  return exact.length === 1 ? exact[0] : null;
}

function subcontractCatalogCandidatesForPart(part) {
  const partKey = normalizeStatus(part);
  return state.subcontracts
    .filter((item) => item.active !== false && ["", "*", partKey].includes(normalizeStatus(item.part || "*")))
    .sort((a, b) => Number(normalizeStatus(b.part) === partKey) - Number(normalizeStatus(a.part) === partKey));
}

function subcontractCatalogForSelection(part, type) {
  const typeKey = normalizeStatus(type);
  return subcontractCatalogCandidatesForPart(part).find((item) => normalizeStatus(item.name) === typeKey) || null;
}

function subcontractTypesForPart(part) {
  const seen = new Set();
  return subcontractCatalogCandidatesForPart(part).filter((item) => {
    const key = normalizeStatus(item.name);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function subcontractRegistrationForJob(ot, operations = []) {
  const jobOperations = operations.length ? operations : state.operations.filter((op) => op.ot === ot);
  const subcontractOperations = jobOperations.filter(isSubcontractAppOperation);
  if (!subcontractOperations.length) return null;

  const configuration = state.otConfigurations?.[String(ot || "").trim()] || {};
  const configuredType = String(configuration.subcontractType || "").trim().toUpperCase();
  const configuredDays = Math.max(0, Math.round(Number(configuration.subcontractDays) || 0));
  if (configuredType && configuredDays > 0) return { name: configuredType, days: configuredDays, source: "OT" };

  const operationConfiguration = subcontractOperations.find((op) => op.subcontractType && Number(op.subcontractDays) > 0);
  if (operationConfiguration) {
    return {
      name: String(operationConfiguration.subcontractType).trim().toUpperCase(),
      days: Math.max(1, Math.round(Number(operationConfiguration.subcontractDays))),
      source: "OT",
    };
  }

  const part = String(subcontractOperations[0]?.parte || workOrderForOt(ot)?.item || "").trim();
  const partKey = normalizeStatus(part);
  const exact = state.subcontracts.filter((item) =>
    item.active !== false &&
    normalizeStatus(item.part) === partKey &&
    Number(item.days) > 0
  );
  if (!exact.length) return null;
  const selected = exact.length === 1 ? exact[0] : null;
  return selected ? { name: selected.name, days: Math.max(1, Math.round(Number(selected.days))), source: "ARTICULO" } : null;
}

function isSubcontractAppOperation(op) {
  const description = normalizeStatus(`${op.descripcion || ""} ${op.contenido || ""}`);
  const namedExternalOperation = ["SUBCONTRATO", "CROMADO", "METOKOTE", "MAKA", "GALVANIZADO"]
    .some((name) => description.includes(name));
  return String(op.tipoInsercion || "").toUpperCase() === "SUBCONTRATO" ||
    String(op.ct || "") === "6462" ||
    namedExternalOperation ||
    Boolean(window.PlannerCore?.isSubcontractOperation?.(state, op));
}

function checkpointState() {
  const snap = typeof structuredClone === "function" ? structuredClone(state) : JSON.parse(JSON.stringify(state));
  stateHistory.push(snap);
  if (stateHistory.length > 20) stateHistory.shift();
}

function undoLastChange() {
  const previous = stateHistory.pop();
  if (!previous) return;
  state = typeof previous === "string" ? JSON.parse(previous) : previous;
  state.selectedDetailOt = "";
  state.selectedOperationId = "";
  normalizeState();
  saveAndRender("Ultimo cambio deshecho");
}

function addToolCatalogItem() {
  const part = els.toolPartInput.value.trim();
  const herramental = selectedCatalogInputValue(els.toolHerrInput, els.toolHerrNewInput);
  const kitHerramental = selectedCatalogInputValue(els.toolKitInput, els.toolKitNewInput);
  const toolSetupValue = els.toolSetupInput.value.trim();
  const kitSetupValue = els.kitSetupInput.value.trim();
  if (!part) return showToast("Selecciona un articulo de ensamble de NetSuite");
  if (!herramental) return showToast("Selecciona o registra el herramental");
  if (toolSetupValue === "" || kitSetupValue === "") return showToast("Captura ambos tiempos de cambio");
  const toolSetupMinutes = Number(toolSetupValue);
  const kitSetupMinutes = Number(kitSetupValue);
  if (!Number.isFinite(toolSetupMinutes) || toolSetupMinutes < 0 || !Number.isFinite(kitSetupMinutes) || kitSetupMinutes < 0) {
    return showToast("Los tiempos de cambio deben ser numeros mayores o iguales a cero");
  }
  const duplicate = state.toolCatalog.some((item) => item.active !== false
    && normalizeStatus(item.part || item.parte) === normalizeStatus(part)
    && normalizeStatus(item.herramental) === normalizeStatus(herramental)
    && normalizeStatus(item.kitHerramental) === normalizeStatus(kitHerramental));
  if (duplicate) return showToast("Esta combinacion de articulo, herramental y kit ya existe");
  const next = {
    id: uid("tool"),
    part,
    herramental,
    kitHerramental,
    toolSetupMinutes,
    kitSetupMinutes,
    active: true,
  };
  state.toolCatalog.push(next);
  [els.toolHerrInput, els.toolHerrNewInput, els.toolKitInput, els.toolKitNewInput, els.toolSetupInput, els.kitSetupInput].forEach((input) => { input.value = ""; });
  updateCatalogCustomInput(els.toolHerrInput, els.toolHerrNewInput);
  updateCatalogCustomInput(els.toolKitInput, els.toolKitNewInput);
  saveAndRender("Herramental y kit agregados", "catalogs");
}

function addMachine() {
  const id = els.machineNameInput.value.trim().toUpperCase();
  if (!id) return showToast("Captura la maquina");
  if (state.machines.some((item) => normalizeHeader(item.id) === normalizeHeader(id))) return showToast("La maquina ya existe");
  state.machines.push({ id, active: true });
  els.machineNameInput.value = "";
  saveAndRender("Maquina agregada", "catalogs");
}

async function addCalendarException() {
  if (els.addCalendarBtn.disabled) return;
  const concept = els.calendarConceptInput.value;
  const machine = concept === "MAQUINA" ? els.calendarMachineInput.value.trim().toUpperCase() : "";
  const resource = concept === "OPERADOR" ? els.calendarOperatorInput.value.trim().toUpperCase() : "";
  const reason = els.calendarReasonInput.value.trim();
  const startDate = els.calendarStartDateInput.value;
  const usesPeriod = concept === "MAQUINA" || concept === "OPERADOR" || concept === "VACACIONES";
  const endDate = usesPeriod ? els.calendarEndDateInput.value : startDate;
  const start = els.calendarStartInput.value || "00:00";
  const end = els.calendarEndInput.value || "24:00";
  if (!reason) return showToast("Captura el motivo del periodo no laborable");
  if (!startDate) return showToast("Selecciona la fecha inicial");
  if (usesPeriod && !endDate) return showToast("Selecciona la fecha final");
  if (endDate < startDate) return showToast("La fecha final no puede ser anterior a la inicial");
  if (concept === "MAQUINA" && !machine) return showToast("Selecciona una maquina del catalogo");
  if (concept === "OPERADOR" && !resource) return showToast("Selecciona un operador del catalogo");
  if ((concept === "GENERAL" || concept === "VACACIONES") && (!els.calendarStartInput.value || !els.calendarEndInput.value)) {
    return showToast("Captura la hora inicial y final");
  }
  if (startDate === endDate && end <= start) return showToast("La hora final debe ser posterior a la inicial");
  const buttonLabel = els.addCalendarBtn.textContent;
  els.addCalendarBtn.disabled = true;
  els.addCalendarBtn.textContent = "Guardando periodo...";
  els.addCalendarBtn.setAttribute("aria-busy", "true");
  try {
    while (appSheetSaveInFlight) await appSheetWaitForIdle();
    const entry = { concept, machine, resource, startDate, endDate, start, end, reason, active: true };
    // Un reintento del mismo formulario no debe duplicar el periodo pendiente.
    const existing = state.calendarExceptions.find((item) =>
      Object.entries(entry).every(([key, value]) => (item[key] ?? "") === value));
    if (!existing) {
      checkpointState();
      state.calendarExceptions = [...state.calendarExceptions, { id: uid("cal"), ...entry }];
    }
    appSheetMarkDirtyScope("catalogs");
    const saved = await saveAppSheet(true);
    if (!saved) {
      showToast("Periodo sin confirmar en la hoja. Conservamos el formulario; vuelve a pulsar Agregar periodo y espera la confirmacion antes de recargar.", 6500);
      return;
    }
    els.calendarReasonInput.value = "";
    els.calendarStartDateInput.value = "";
    els.calendarEndDateInput.value = "";
    updateCalendarForm(true);
    showToast("Periodo no laborable guardado en la hoja", 4200);
  } catch (error) {
    showToast(`No se pudo guardar el periodo: ${error.message}. Conservamos el formulario para reintentar.`, 6500);
  } finally {
    renderCalendarExceptions();
    els.addCalendarBtn.disabled = false;
    els.addCalendarBtn.textContent = buttonLabel;
    els.addCalendarBtn.removeAttribute("aria-busy");
  }
}

function addSubcontract() {
  const part = String(els.subcontractPartInput.value || "*").trim().toUpperCase() || "*";
  const name = els.subcontractNameInput.value.trim().toUpperCase();
  if (!name) return showToast("Captura el tipo de subcontrato");
  if (state.subcontracts.some((item) => normalizeStatus(item.part || "*") === normalizeStatus(part) && normalizeStatus(item.name) === normalizeStatus(name))) {
    return showToast("Ya existe ese tipo de subcontrato para la parte");
  }
  state.subcontracts.push({ id: uid("sub"), part, name, days: Math.max(1, Number(els.subcontractDaysInput.value) || 3), active: true });
  els.subcontractPartInput.value = "*";
  els.subcontractNameInput.value = "";
  saveAndRender("Subcontrato agregado", "catalogs");
}

function addOtType() {
  const name = String(els.otTypeNameInput.value || "").trim().toUpperCase();
  if (!name) return showToast("Captura el tipo de OT");
  const existing = state.otTypes.find((item) => normalizeStatus(item.name) === normalizeStatus(name));
  if (existing) {
    existing.active = true;
    els.otTypeNameInput.value = "";
    return saveAndRender(`Tipo ${name} activado`, "catalogs");
  }
  state.otTypes.push({ id: uid("tipo"), name, active: true });
  els.otTypeNameInput.value = "";
  saveAndRender(`Tipo ${name} agregado`, "catalogs");
}

function saveArticleConfiguration() {
  const article = articleKeyForPart(els.articleConfigPartInput.value);
  if (!article) return showToast("Selecciona un articulo");
  const jobType = String(els.articleConfigJobTypeInput.value || "").trim().toUpperCase();
  const planningType = String(els.articleConfigPlanningTypeInput.value || "").trim().toUpperCase();
  if (!jobType) return showToast("Selecciona el tipo comercial");
  if (!planningType) return showToast("Selecciona el tipo de trabajo");
  checkpointState();
  const config = articleConfigurationFor(article);
  config.jobType = jobType;
  config.planningType = planningType;
  config.manualUnitPrice = Math.max(0, Number(els.articleConfigPriceInput.value) || 0);
  config.updatedAt = new Date().toISOString();
  saveAndRender(`Configuracion de ${article} actualizada`, "catalogs");
}

function updateOperationRule(key, patch) {
  state.operationRules[key] = { ...(state.operationRules[key] || { overlap: 1, efficiency: 100, keywords: "" }), ...patch };
  saveAndRender("Regla de operacion actualizada", "matrix");
}

function emptyTableRow(columns, message) {
  return `<tr><td colspan="${columns}" class="status-note">${escapeHtml(message)}</td></tr>`;
}

const PLAN_RESTORE_RECENT_BACKUP_WINDOW_MS = 8 * 86400000;

function restoreDraftCandidateSnapshots() {
  const publishedIds = publishedSnapshotIds();
  const cutoff = Date.now() - PLAN_RESTORE_RECENT_BACKUP_WINDOW_MS;
  return planSnapshots
    .filter((snapshot) => {
      if (snapshot.snapshotId === "draft") return false;
      if (publishedIds.has(snapshot.snapshotId)) return true;
      const stamp = String(snapshot.publishedAt || snapshot.generatedAt || "").trim();
      return Boolean(stamp) && new Date(stamp).getTime() >= cutoff;
    })
    .sort((a, b) => String(b.publishedAt || b.generatedAt || "").localeCompare(String(a.publishedAt || a.generatedAt || "")));
}

async function openRestoreDraftDialog() {
  if (netSuiteSyncInFlight || netSuitePlanningSyncInFlight) return showToast("La sincronizacion de NetSuite ya esta en curso");
  if (planningActionsBusy) return showToast("La planificacion o sincronizacion ya esta en curso");
  setPlanningActionsBusy("restore", true);
  try {
    const loaded = await loadSnapshotsOnce(false);
    if (!loaded?.ok) {
      showToast(`No se pudieron leer los planes publicados: ${loaded?.error || "Error desconocido"}`);
      return;
    }
  } finally {
    setPlanningActionsBusy("restore", false);
  }
  const publishedIds = publishedSnapshotIds();
  const candidates = restoreDraftCandidateSnapshots();
  if (!candidates.length) return showToast("No hay planes publicados ni respaldos recientes para restaurar");
  const options = candidates.map((snapshot, index) => {
    const when = snapshot.publishedAt || snapshot.generatedAt;
    const user = snapshot.publishedBy || snapshot.createdBy || snapshot.user || "usuario";
    const operations = Array.isArray(snapshot.operations) ? snapshot.operations.length : Number(snapshot.operations || 0);
    const kind = publishedIds.has(snapshot.snapshotId) ? "" : " · Respaldo automatico";
    return `<label class="restore-draft-option"><input type="radio" name="snapshot_id" value="${escapeHtml(snapshot.snapshotId)}" ${index === 0 ? "checked" : ""} required><span><strong>${escapeHtml(when ? formatDateTime(new Date(when)) : "Sin fecha")}</strong><small>${escapeHtml(user)}${kind} · Inicio ${escapeHtml(snapshot.planStart || "sin fecha")} · ${operations} operaciones</small></span></label>`;
  }).join("");
  const synced = state.syncedAt ? formatDateTime(new Date(state.syncedAt)) : "Sin sincronizacion registrada";
  const choice = await openPlanningDialog({
    title: "Restaurar borrador",
    summary: `Ultima sincronizacion: ${synced}`,
    body: `<div class="restore-draft-list">${options}</div><fieldset><legend>Datos de NetSuite</legend><label><input type="radio" name="sync_choice" value="sync" checked> Sincronizar antes de restaurar</label><label><input type="radio" name="sync_choice" value="loaded"> Continuar con datos cargados</label></fieldset>`,
    confirmLabel: "Ver vista previa",
  });
  if (!choice) return;
  await previewDraftRestore(choice.snapshot_id, choice.sync_choice === "sync");
}

async function refreshRestorePreviewData() {
  try {
    const payload = await window.PlanningWorkflowCore.withTimeout(
      PPSupabaseBridgeReplacement.fetchNetSuiteWorkOrdersLite(),
      NETSUITE_PLANNING_TIMEOUT_MS
    );
    validateNetSuiteImportedData(payload, "workOrders");
    return {
      status: payload.previewComplete === true ? "complete" : "partial",
      message: "OTs actualizadas para la vista previa; se conservaran las operaciones cargadas",
      payload,
    };
  } catch (error) {
    return { status: "failed", message: error.message, payload: null };
  }
}

async function previewDraftRestore(snapshotId, syncBeforeRestore) {
  if (netSuiteSyncInFlight || netSuitePlanningSyncInFlight) return showToast("La sincronizacion de NetSuite ya esta en curso");
  if (planningActionsBusy) return showToast("La planificacion o sincronizacion ya esta en curso");
  setPlanningActionsBusy("restore", true);
  try {
    let previewState = createAppSheetPayload();
    if (syncBeforeRestore) {
      const outcome = await refreshRestorePreviewData();
      if (outcome?.status !== "complete") {
        const continueWithLoaded = await openPlanningDialog({
          title: outcome?.status === "failed" ? "No se pudo actualizar NetSuite" : "Sincronizacion parcial",
          summary: outcome?.message || "Se usaran los datos actualmente cargados",
          body: "<p>La restauracion puede continuar con las operaciones y configuraciones ya cargadas. Revisa la vista previa antes de confirmar.</p>",
          confirmLabel: "Continuar con datos cargados",
          cancelVisible: true,
        });
        if (!continueWithLoaded) return;
      }
      if (outcome?.payload) {
        const localByOt = new Map((previewState.workOrders || []).map((item) => [materialOtKey(item.ot), item]));
        previewState = {
          ...previewState,
          workOrders: (outcome.payload.workOrders || []).map((item) =>
            mergeWorkOrderLocalOverrides(localByOt.get(materialOtKey(item.ot)), item)),
          invoicePriceWindow: outcome.payload.invoicePriceWindow || previewState.invoicePriceWindow,
          plant: outcome.payload.plant || previewState.plant,
          syncedAt: outcome.payload.syncedAt || previewState.syncedAt,
        };
      }
    }
    const snapshot = await PPSupabaseBridgeReplacement.getPlanSnapshot(snapshotId);
    const preview = window.PlanningWorkflowCore.reconcilePublishedPlan(snapshot, previewState);
    const summary = preview.summary;
    const confirmed = await openPlanningDialog({
      title: "Vista previa de restauracion",
      summary: "Confirma el reemplazo del borrador editable",
      body: `<div class="restore-preview-grid"><div>OTs restauradas<strong>${summary.restoredOts}</strong></div><div>OTs cerradas omitidas<strong>${summary.closedOts}</strong></div><div>Operaciones completadas<strong>${summary.completedOperations}</strong></div><div>Operaciones retiradas<strong>${summary.removedOperations}</strong></div><div>Operaciones nuevas<strong>${summary.newOperations}</strong></div><div>Configuraciones conservadas<strong>${summary.preservedConfigurations}</strong></div></div><p><strong>Confirmacion explicita:</strong> esta accion reemplaza el borrador actual, conserva un respaldo tecnico y el plan publicado permanece intacto. No programa ni publica automaticamente.</p>`,
      confirmLabel: "Restaurar borrador",
    });
    if (confirmed) await confirmDraftRestore(snapshotId, previewState);
  } catch (error) {
    showToast(`No se pudo preparar la restauracion: ${error.message}`, 9000);
  } finally {
    setPlanningActionsBusy("restore", false);
  }
}

async function confirmDraftRestore(snapshotId, previewState) {
  if (netSuiteSyncInFlight || netSuitePlanningSyncInFlight) return showToast("La sincronizacion de NetSuite ya esta en curso");
  const result = await PPSupabaseBridgeReplacement.restorePublishedPlanAsDraft(snapshotId, previewState);
  if (!result?.state) throw new Error("El servidor no devolvio el borrador restaurado");
  state = result.state;
  normalizeState();
  await loadPlanSnapshots(false);
  reportSnapshot = null;
  loadSnapshot = null;
  showWorkspaceView("plan-semanal", "", { scrollToTop: true });
  saveAndRender("Borrador restaurado; revisa y genera nuevamente el plan");
}

async function loadPlanSnapshots(showMessage, options = {}) {
  if (planSnapshotsRequest) return planSnapshotsRequest;
  planSnapshotsRequest = loadPlanSnapshotsImpl(showMessage, options).finally(() => { planSnapshotsRequest = null; });
  return planSnapshotsRequest;
}

async function loadPlanSnapshotsImpl(showMessage, options = {}) {
  if (!planSnapshots.length) {
    const cached = loadPlanSnapshotsCache();
    if (cached.length) {
      planSnapshots = cached.sort((a, b) => String(b.generatedAt || "").localeCompare(String(a.generatedAt || "")));
      renderPlanSnapshotSelect();
    }
  }
  planSnapshotsLoading = true;
  renderPlanSnapshotSelect();
  try {
    const snapshots = await PPSupabaseBridgeReplacement.listPlanSnapshots();
    planSnapshots = (Array.isArray(snapshots) ? snapshots : [])
      .sort((a, b) => String(b.generatedAt || "").localeCompare(String(a.generatedAt || "")));
    savePlanSnapshotsCache(planSnapshots);
    const draftReport = currentDraftReportSnapshot();
    const hasDraftReport = draftReport.operations.length > 0;
    // RULE-REP-004 (actualizada 2026-11-04): el reporte abre SIEMPRE en el borrador. Antes, esta
    // rama cargaba el ultimo plan publicado cuando la lista de instantaneas resolvia, y la pestaña
    // "Plan de la semana" cambiaba sola a los segundos de abrir. El publicado sigue disponible en
    // el desplegable "Plan"; lo unico que se quito es la carga automatica en el arranque.
    const preferPublished = options.deferPublishedLoad !== true &&
      !reportSnapshot && !hasDraftReport;
    if (preferPublished) {
      const bootSourceVersion = planSourceLoadVersion;
      for (const snapshot of publishedPlanSnapshots()) {
        if (planSourceLoadVersion !== bootSourceVersion) break;
        const loaded = await loadPlanSnapshotById(snapshot.snapshotId, { render: false, silent: true });
        if (loaded) break;
      }
    }
    if (!reportSnapshot) {
      // RULE-REP-004 (actualizada 2026-11-04): NO se llama a syncDraftReportWeek() aqui. Esa llamada
      // movia la semana de los reportes a la de `state.planStart` (el ultimo plan guardado) justo
      // cuando resolvia la lista de instantaneas, o sea despues del primer pintado. La semana ya la
      // fijo el arranque en el lunes de la semana actual con syncReportFiltersToPlanWeekOrToday().
      reportSnapshot = draftReport;
    }
    planSnapshotsLoading = false;
    renderReports();
    if (showMessage) showToast(`${planSnapshots.length} planes guardados disponibles`);
    return { ok: true, count: planSnapshots.length };
  } catch (error) {
    planSnapshots = [];
    planSnapshotsLoading = false;
    renderPlanSnapshotSelect();
    if (showMessage) showToast(`No se pudieron cargar los planes guardados: ${error.message}`);
    return { ok: false, count: 0, error: error.message };
  }
}

function loadSnapshotsOnce(showMessage) {
  if (planSnapshots.length && showMessage !== true) return Promise.resolve({ ok: true, count: planSnapshots.length });
  return loadPlanSnapshots(showMessage);
}

async function loadSelectedPlanSnapshot(selectedSnapshotId) {
  const snapshotId = String(selectedSnapshotId ?? els.planSnapshotSelect.value);
  planSourceLoadVersion += 1;
  if (snapshotId === "draft") {
    syncDraftReportWeek();
    const liveDraft = currentDraftReportSnapshot();
    if (liveDraft.operations.length) {
      reportSnapshot = liveDraft;
    } else {
      const week = state.planStart || state.reportWeekStart;
      const saved = planSnapshots.find((s) => s.snapshotId === "draft" && s.operations > 0 &&
        (s.weekStart || s.planStart) === week);
      if (saved) {
        reportSnapshot = await loadPlanSnapshotById(saved.snapshotId, { render: false, silent: true });
      } else {
        reportSnapshot = liveDraft;
      }
    }
    loadSnapshot = null;
    syncDraftLoadWeek();
    renderReports();
    renderLoads();
    renderSaturation();
    return;
  }
  if (!snapshotId) {
    const activeId = activePublishedSnapshotId();
    if (activeId) {
      await loadPlanSnapshotById(activeId);
      return;
    }
    reportSnapshot = null;
    loadSnapshot = null;
    renderReports();
    renderLoads();
    renderSaturation();
    return;
  }
  await loadPlanSnapshotById(snapshotId);
}

async function loadPlanSnapshotById(snapshotId, options = {}) {
  if (!snapshotId) return;
  const requestVersion = ++planSourceLoadVersion;
  setPlanSourceControlsDisabled(true);
  try {
    const snapshot = await fetchPlanSnapshot(snapshotId);
    if (requestVersion !== planSourceLoadVersion) return null;
    reportSnapshot = {
      ...snapshot,
      snapshotId,
      operations: (snapshot.operations || []).map((op, index) => normalizeOperation({
        ...op,
        id: op.id || `snapshot-${snapshotId}-${index + 1}`,
      }, index)),
    };
    loadSnapshot = reportSnapshot;
    const firstStart = reportSnapshot.operations.map(opStart).filter(Boolean).sort((a, b) => a - b)[0];
    const planStart = reportSnapshot.planStart || (firstStart ? formatDate(firstStart) : "");
    if (planStart) {
      state.planStart = planStart;
    }
    const reportStart = reportSnapshot.planStart || (firstStart ? formatDate(firstStart) : "");
if (reportStart) {
      state.reportWeekStart = normalizeWeekStartValue(reportStart);
    }
    syncLoadWeekFromPlanSource(reportSnapshot);
    if (options.render !== false) {
      renderReports();
      renderLoads();
      renderSaturation();
    }
    return reportSnapshot;
  } catch (error) {
    reportSnapshot = null;
    loadSnapshot = null;
    setPlanSourceSelectsValue("draft");
    if (!options.silent) showToast(`No se pudo abrir el plan guardado: ${error.message}`);
    if (options.render !== false) {
      renderReports();
      renderLoads();
      renderSaturation();
    }
    return null;
  } finally {
    setPlanSourceControlsDisabled(false);
  }
}

async function fetchJson(url) {
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

async function fetchPlanSnapshot(snapshotId) {
  return PPSupabaseBridgeReplacement.getPlanSnapshotLight(snapshotId);
}

function selectedPlanSourceId() {
  return reportSnapshot?.snapshotId || "draft";
}

function planSourceOptionsMarkup() {
  const publishedIds = publishedSnapshotIds();
  const allOptions = window.PlanningWorkflowCore.operationalPlanOptions(planSnapshots.map((snapshot) => ({
    ...snapshot,
    id: snapshot.snapshotId,
    status: isPublishedSnapshotOption(snapshot, publishedIds) ? "PUBLICADO" : (snapshot.status || snapshot.planStatus || "GUARDADO"),
  }))).filter((item) => item.id !== "draft");
  const ordered = [...allOptions].sort((left, right) => String(right.publishedAt || right.generatedAt || "").localeCompare(String(left.publishedAt || left.generatedAt || "")));
  const latestPublished = ordered[0] || null;
  const allowedSnapshots = latestPublished ? [latestPublished] : [];
  const options = allowedSnapshots.map((snapshot) => {
    const week = snapshot.weekStart || snapshot.planStart;
    const version = Number(snapshot.version || 1);
    const label = window.PlanningWorkflowCore.weeklyPlanIdentifier(week, version);
    return `<option value="${escapeHtml(snapshot.snapshotId)}">${escapeHtml(label)}</option>`;
  }).join("");
  return { allowedSnapshots, options };
}

function syncPlanSourceSelect(select, allowedSnapshots = null, options = null) {
  if (!select) return;
  const source = allowedSnapshots && options !== null ? { allowedSnapshots, options } : planSourceOptionsMarkup();
  const selectedId = selectedPlanSourceId();
  const loadingOption = planSnapshotsLoading ? `<option value="" disabled>Cargando planes...</option>` : "";
  select.innerHTML = `<option value="draft">Borrador</option>${loadingOption}${source.options}`;
  select.value = selectedId !== "draft" && source.allowedSnapshots.some((item) => item.snapshotId === selectedId) ? selectedId : "draft";
}

function setPlanSourceSelectsValue(value) {
  [els.planSnapshotSelect, els.loadPlanSelect, els.bottleneckPlanSelect, els.exportSnapshotSelect]
    .filter(Boolean)
    .forEach((select) => { select.value = value; });
  document.querySelectorAll("[data-report-source-select]").forEach((select) => { select.value = value; });
}

function setPlanSourceControlsDisabled(disabled) {
  [els.planSnapshotSelect, els.loadPlanSelect, els.bottleneckPlanSelect, els.machinePlanSelect]
    .filter(Boolean)
    .forEach((select) => { select.disabled = disabled; });
  document.querySelectorAll("[data-report-source-select]").forEach((select) => { select.disabled = disabled; });
}

function syncDraftLoadWeek() {
  state.loadWeekStart = normalizeWeekStartValue(state.planStart);
}

function syncLoadWeekFromPlanSource(source) {
  const planSource = source?.fullState || source;
  if (planSource?.weekStart || planSource?.planStart) state.loadWeekStart = normalizeWeekStartValue(planSource.weekStart || planSource.planStart);
}

function renderPlanSnapshotSelect() {
  if (!els.planSnapshotSelect) return;
  const { allowedSnapshots, options } = planSourceOptionsMarkup();
  syncPlanSourceSelect(els.planSnapshotSelect, allowedSnapshots, options);
  document.querySelectorAll("[data-report-source-select]").forEach((select) => {
    syncPlanSourceSelect(select, allowedSnapshots, options);
  });
  syncPlanSourceSelect(els.loadPlanSelect, allowedSnapshots, options);
  syncPlanSourceSelect(els.bottleneckPlanSelect, allowedSnapshots, options);
  // La vista Maquina tiene selector propio y puede tener otro plan elegido: se refresca su lista
  // respetando `machineSnapshotId`, sin forzarlo a Borrador (F48/F55).
  if (els.machinePlanSelect) syncMachinePlanSelect();
  if (els.exportSnapshotSelect) {
    syncPlanSourceSelect(els.exportSnapshotSelect, allowedSnapshots, options);
  }
}

function publishedSnapshotIds() {
  return new Set([
    state.activePublishedVersionId,
    ...(state.publishedVersions || []).map((item) => item.snapshotId),
  ].filter(Boolean));
}

function isPublishedSnapshotOption(snapshot, publishedIds = publishedSnapshotIds()) {
  const snapshotId = String(snapshot?.snapshotId || snapshot?.id || "");
  if (snapshotId && publishedIds.has(snapshotId)) return true;
  if (window.PlanningWorkflowCore?.isPublishedPlanSnapshot) return window.PlanningWorkflowCore.isPublishedPlanSnapshot(snapshot);
  return normalizeStatus(snapshot?.status || snapshot?.planStatus) === "PUBLICADO" || Boolean(String(snapshot?.publishedAt || "").trim());
}

function publishedPlanSnapshots() {
  const publishedIds = publishedSnapshotIds();
  return planSnapshots
    .filter((snapshot) => snapshot.snapshotId !== "draft" && isPublishedSnapshotOption(snapshot, publishedIds))
    .sort((left, right) => String(right.publishedAt || right.generatedAt || "").localeCompare(String(left.publishedAt || left.generatedAt || "")));
}

function activePublishedSnapshotId() {
  const published = publishedPlanSnapshots();
  return published[0]?.snapshotId || "";
}

function reportSourceAllowsOperationTracking() {
  return true;
}

function currentDraftReportSnapshot() {
  return {
    snapshotId: "draft",
    status: "BORRADOR",
    generatedAt: "",
    planStart: state.planStart,
    weekStart: window.PlanningWorkflowCore.mondayIso(state.planStart),
    operations: currentDraftScheduledOperations().map((op) => ({ ...op })),
  };
}

function syncDraftReportWeek() {
  const reportStart = state.planStart || state.reportWeekStart;
  if (!reportStart) return;
  state.reportWeekStart = normalizeWeekStartValue(reportStart);
}

function firstScheduledOperationStart(operations, executionTime) {
  const executionDay = formatDate(new Date(executionTime));
  const starts = (Array.isArray(operations) ? operations : [])
    .map((op) => opStart(op))
    .filter(Boolean)
    .map(formatDate)
    .filter((value) => value >= executionDay);
  if (!starts.length) return "";
  return starts.sort()[0];
}

function alignReportWeekStartToFirstScheduledOperation(operations, executionTime) {
  const firstStart = firstScheduledOperationStart(operations, executionTime);
  state.reportWeekStart = normalizeWeekStartValue(firstStart || state.planStart || state.reportWeekStart || formatDate(new Date()));
}

function reportOperationsSource() {
  if (!reportSnapshot || reportSnapshot.snapshotId === "draft") return currentDraftReportSnapshot().operations;
  return reportSnapshot?.operations || [];
}

function reportSourceLabel() {
  if (!reportSnapshot || reportSnapshot.snapshotId === "draft") return "Borrador actual";
  const week = reportSnapshot.weekStart || reportSnapshot.planStart;
  return `Plan ${window.PlanningWorkflowCore.weeklyPlanIdentifier(week, reportSnapshot.version)}`;
}

function reportWeekLabel() {
  const range = selectedWeekRange(state.reportWeekStart);
  return `${formatShortDate(range.start)} - ${formatShortDate(addDays(range.end, -1))} ${range.start.getFullYear()}`;
}

function renderReports() {
  renderPlanSnapshotSelect();
  renderWeekReport();
  renderOperatorSelect();
  renderOperatorReport();
  renderAdjusterReport();
  renderSubcontractReport();
  renderReleaseReport();
  const coverageIssues = window.PlanningWorkflowCore.reportCoverageDiagnostics(reportOperationsSource());
  els.reportSnapshotMeta.title = coverageIssues.map((issue) => issue.text).join("\n");
  if (coverageIssues.length) els.reportSnapshotMeta.textContent = `${reportSourceLabel()} · ${coverageIssues.length} diagnostico(s) de cobertura`;
}

function renderWeekReport() {
  els.reportSnapshotMeta.textContent = reportSourceLabel();
  els.weekPrintContext.textContent = formatReportDateTime(new Date());
  if (els.reportWeekStartInput) els.reportWeekStartInput.value = state.reportWeekStart;
  const reportOps = reportOperationsSource();
  const summary = weeklyJobSummary(state.reportWeekStart, { operations: reportOps });
  backfillClosedPendingPiecesFromHistory([...summary.starts, ...summary.finishes]);
  ensureInspectionWorkOrders([...summary.starts, ...summary.finishes].map((row) => row.ot));
  els.weekExecutiveSummary.innerHTML = reportOps.length
    ? renderWeeklyExecutiveSummary(weeklyExecutiveSummary(summary, state.reportWeekStart, {
      operations: reportOps,
      sourceState: reportSnapshot?.snapshotId === "draft" ? state : (reportSnapshot || state),
    }))
    : `<div class="report-empty-state">No hay un plan publicado cargado para reportes.</div>`;
  els.weekReport.innerHTML = `
    <section class="weekly-job-panel loads">
      <header><h3>Cargas de operadores</h3><span>${escapeHtml(reportSourceLabel())}</span></header>
      ${renderReportOperatorLoads(reportOps, state.reportWeekStart)}
    </section>
    <section class="weekly-job-panel"><header><h3>OT que inician</h3><span>Fecha de la primera operacion</span></header>${renderWeeklyJobDays(summary.starts, false)}</section>
    <section class="weekly-job-panel finish"><header><h3>Acabado / OT que terminan</h3><span>Fecha de la ultima operacion de liberacion final (39OTD/16OC)</span></header>${renderWeeklyJobDays(summary.finishes, true)}</section>
  `;
}

function closedSummaryPieces(summary) {
  if (!summary || typeof summary !== "object") return 0;
  for (const value of [summary.pendingQuantity, summary.pendingPieces]) {
    const number = Number(value);
    if (Number.isFinite(number) && number > 0) return number;
  }
  const quantity = Number(summary.quantity);
  if (Number.isFinite(quantity) && quantity > 0) {
    const built = Number(summary.builtQuantity);
    return Number.isFinite(built) ? Math.max(0, quantity - built) : quantity;
  }
  return 0;
}

function closedSummaryKeyForOt(ot, summaries = state.closedWorkOrderSummaries) {
  const key = materialOtKey(ot);
  if (!key) return "";
  return Object.keys(summaries || {}).find((candidate) => materialOtKey(candidate) === key) || "";
}

function closedPendingPiecesForOt(ot) {
  const key = closedSummaryKeyForOt(ot);
  if (!key) return 0;
  const pieces = closedSummaryPieces((state.closedWorkOrderSummaries || {})[key]);
  return Number.isFinite(pieces) ? Math.max(0, pieces) : 0;
}

// RESUMEN COMPACTO DE UNA OT CERRADA (RULE-OT-049). `removeClosedWorkOrdersFromDraft` retira la
// OT del borrador y guarda este resumen (item, cantidad, ensamblado, pendiente, inicio y fin
// programados) en `state.closedWorkOrderSummaries`. El reporte lo usa para que una OT que se
// cerró NO desaparezca del plan semanal (decisión 2026-10-22) y para que en Liberación el
// artículo y la cantidad ensamblada no queden en blanco cuando la OT ya no está en
// `state.workOrders`.
function closedWorkOrderSummaryForOt(ot) {
  const key = closedSummaryKeyForOt(ot);
  if (!key) return null;
  return (state.closedWorkOrderSummaries || {})[key] || null;
}

// Convierte un timestamp ISO (`2026-10-19T08:00:00Z`) del resumen de una OT cerrada en los
// campos fecha/hora que el resto del reporte espera (fechaInicio/horaInicio, fechaFin/horaFin).
function closedSummarySchedule(timestamp) {
  const text = String(timestamp || "").trim();
  if (!text) return null;
  const match = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[T ](\d{1,2}):(\d{2})/);
  if (!match) return null;
  const date = `${match[1]}-${match[2]}-${match[3]}`;
  const time = `${match[4]}:${match[5]}`;
  const value = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]), 0, 0);
  return { fecha: date, hora: time, value };
}

// OPERACION SINTETICA PARA UNA OT CERRADA. Cuando la OT se cierra, el borrador retira sus
// operaciones (RULE-OT-049) y el reporte semanal las perdería. Se reconstruye UNA operación a
// partir del resumen compacto (item, pendiente, inicio y fin programados) para que la OT siga
// apareciendo con sus piezas y su costo, y por el MISMO camino de precio/cantidad que las
// demás. Devuelve null si no hay resumen o no hay con qué ubicarla en la semana.
function closedWorkOrderOperation(summary) {
  if (!summary || typeof summary !== "object") return null;
  const ot = String(summary.ot || "").trim();
  if (!ot) return null;
  const start = closedSummarySchedule(summary.scheduledStart);
  const end = closedSummarySchedule(summary.scheduledEnd);
  if (!start && !end) return null;
  // MEDIDO 2026-11-01 (OT 3300): resumen compacto de una OT que NO esta en el espejo de
  // `work_orders` ni tiene articulo ni cantidad. Se inyectaba como fila fantasma (PARTE
  // vacio, 0 pzs) en "Acabado / OT que terminan". Es un resumen huerfano, no una OT que se
  // ensamblo en la semana (como la 4111, que SI estaba en work_orders). La ficha aqui solo
  // puede salvarlo si el espejo o el resumen tienen un articulo con cantidad; si ni aun asi
  // hay articulo y piezas >= 1, la OT no tiene dato valido y no debe mostrarse.
  const fichaAntes = closedSummaryFichaForOt(summary, ot);
  const tieneArticulo = !!String(fichaAntes.item || summary.item || "").trim();
  const tieneCantidad = (Number(summary.quantity) || Number(fichaAntes.quantity) || 0) >= 1;
  if (!tieneArticulo && !tieneCantidad) return null;
  const pending = Number(summary.pendingQuantity);
  // MEDIDO 2026-10-30 (OT 4111, DECISION DEL USUARIO): una OT cerrada SE RESCATA SIEMPRE, con
  // su articulo y su cantidad reales. Antes la 4111 salia como fila fantasma (PARTE vacio,
  // 0 pzs, $0.00) porque su resumen compacto llego con `item` y cantidades en 0; ocultarla no
  // era la respuesta: la OT se ensamblo en la semana y el dato existe en `work_orders`.
  // Por eso, si el resumen viene incompleto, se completan articulo y piezas con el espejo
  // (`work_orders`, que si trae las cerradas: ver confirmWorkOrderClosures) y, si tampoco
  // esta ahi, con lo ultimo que se recuerda en `state.workOrders`.
  const ficha = closedSummaryFichaForOt(summary, ot);
  // PZAS del reporte semanal = piezas NO ensambladas (es lo que falta por terminar en la
  // semana). Si el resumen no las trae, se calculan de la ficha con la MISMA formula de
  // `compactClosedWorkOrder`: cantidad - ensamblada.
  const pendingValue = Number(summary.pendingQuantity);
  const quantityValue = Number(summary.quantity) || Number(ficha.quantity) || 0;
  const builtValue = Number(summary.builtQuantity) || Number(ficha.builtQuantity) || 0;
  const pieces = Number.isFinite(pendingValue) && pendingValue > 0
    ? pendingValue
    : (quantityValue > 0 ? Math.max(0, quantityValue - builtValue) : Number(summary.quantity) || 0);
  return {
    ot,
    parte: String(summary.item || "").trim() || String(ficha.item || "").trim(),
    descripcion: "",
    ct: "",
    secuencia: 0,
    fechaInicio: start ? start.fecha : "",
    horaInicio: start ? start.hora : "",
    fechaFin: end ? end.fecha : (start ? start.fecha : ""),
    horaFin: end ? end.hora : (start ? start.hora : ""),
    cantPendiente: pieces,
    pendingPieces: pieces,
    cantTotal: quantityValue,
    // DECISION DEL USUARIO 2026-10-30: una OT cerrada se muestra con la CANTIDAD DE LA OT (10
    // pzs en la 4111), no con las pendientes, que en una OT cerrada completa son 0. `cantidadOt`
    // es la cantidad de la ficha (cantidad total de la OT); `pendingPieces` se queda como esta
    // porque es la cuenta real de lo que falta por ensamblar y otras vistas la usan.
    cantidadOt: quantityValue,
    tipoInsercion: "",
    jobType: "",
    planningType: "",
    unitPrice: null,
    amount: null,
    _closedSummary: true,
  };
}

// La ficha (`work_orders`) de una OT cerrada, para completar un resumen compacto que vino
// incompleto. El espejo de Supabase SI trae las OTs cerradas y es la fuente que confirma el
// cierre (confirmWorkOrderClosures); `state.workOrders` es el ultimo recurso, porque la OT se
// retira del borrador al cerrarse (RULE-OT-049) y puede ya no estar ahi.
const closedWorkOrderFichaCache = new Map();

// FICHA EFECTIVA DE UNA OT CERRADA, para los reportes que pintan fila por operacion. La OT ya
// no esta en `state.workOrders` (se retiro al cerrarse, RULE-OT-049), asi que `workOrderForOt`
// devuelve null y el "Plan por operador" mostraba la fila con Parte y Piezas vacios (MEDIDO
// 2026-10-30, OT 4111). Se resuelve del resumen compacto y, si este vino sin articulo, de la
// ficha del espejo (`closedSummaryFichaForOt`, que tambien pide el dato vivo una vez). El
// shape es el minimo que necesita `renderProductionReportRow`: item y la cantidad para PZAS.
function closedWorkOrderFichaForOt(ot) {
  const summary = closedWorkOrderSummaryForOt(ot);
  if (!summary) return null;
  const ficha = closedSummaryFichaForOt(summary, ot);
  const pending = Number(summary.pendingQuantity);
  const quantity = Number(ficha.quantity) || Number(summary.quantity) || 0;
  return {
    item: String(ficha.item || summary.item || "").trim(),
    quantity: quantity,
    // Piezas para el reporte: las pendientes si el resumen las conoce; si no, la cantidad de
    // la OT, que es la unica pieza real que queda asociada a una OT cerrada.
    pendingQuantity: Number.isFinite(pending) && pending > 0 ? pending : quantity,
  };
}

function closedSummaryFichaForOt(summary, ot) {
  const key = materialOtKey(ot);
  if (!key) return {};
  const cached = closedWorkOrderFichaCache.get(key);
  if (cached) return cached;
  const live = (state.workOrders || []).find((workOrder) => materialOtKey(workOrder?.ot) === key);
  const local = {
    item: String(live?.item || "").trim() || String(summary?.item || "").trim(),
    quantity: Number(live?.quantity) || Number(summary?.quantity) || 0,
    builtQuantity: Number(live?.builtQuantity) || Number(summary?.builtQuantity) || 0,
  };
  if (live?.item) {
    closedWorkOrderFichaCache.set(key, local);
    return local;
  }
  // Se pide UNA vez por OT y sesion; al llegar se re-renderiza solo (sin tocar el estado).
  if (!closedWorkOrderFichaCache.has(key)) {
    closedWorkOrderFichaCache.set(key, local);
    refreshClosedWorkOrderFicha(key);
  }
  return local;
}

function refreshClosedWorkOrderFicha(key) {
  const bridge = window.PPSupabaseBridgeReplacement;
  if (!bridge || typeof bridge.getInspectionWorkOrder !== "function") return;
  Promise.resolve(bridge.getInspectionWorkOrder(key))
    .then((answer) => {
      const data = answer && answer.ok ? (answer.data && answer.data.workOrder) || null : null;
      const item = String(data?.item || data?.article || "").trim();
      if (!item) return;
      const previous = closedWorkOrderFichaCache.get(key) || {};
      closedWorkOrderFichaCache.set(key, {
        item: item,
        quantity: Number(data.quantity) || Number(previous.quantity) || 0,
        builtQuantity: Number(data.builtQuantity) || Number(previous.builtQuantity) || 0,
      });
      if (typeof renderReports === "function") renderReports();
    })
    .catch(() => {});
}

const inspectionWorkOrderCache = new Map();
const inspectionWorkOrderFillAttempted = new Set();
// Reintentos por OT de la precarga de inspeccion. MEDIDO 2026-10-24 (reporte Liberacion): sin
// reintento, una OT que fallaba en el primer intento (limite de NetSuite, timeout, hold del sync)
// quedaba marcada en `inspectionWorkOrderFillAttempted` y el Ensamblado salia en 0 para siempre en
// esa sesion, aunque la OT SÍ tuviera datos en work_orders (el Detalle OT los mostraba). Se permite
// un tope de reintentos para no saturar el limite de NetSuite (400 SSS_REQUEST_LIMIT_EXCEEDED).
const inspectionWorkOrderAttemptCount = new Map();
const INSPECTION_MAX_ATTEMPTS = 3;
// Fallos de lectura de inspeccion. El puente resuelve con { ok: false, error } sin
// rechazar, asi que sin este registro una OT sin dato de NetSuite (por ejemplo un
// 400 del RESTlet) dejaba el reporte sin PZAS y sin ninguna huella visible.
const inspectionWorkOrderFailures = new Map();
let inspectionReRenderTimer = null;

function recordInspectionWorkOrderFailure(ot, method, error) {
  const folio = String(ot || "").trim();
  const detail = String((error && error.message) || error || "respuesta invalida").trim();
  if (!folio) return;
  inspectionWorkOrderFailures.set(folio, { ot: folio, method, error: detail, at: new Date().toISOString() });
  if (typeof console !== "undefined" && typeof console.warn === "function") {
    console.warn(`[inspeccion] ${method} fallo para la OT ${folio}: ${detail}`);
  }
}

function inspectionWorkOrderFailureLines() {
  return Array.from(inspectionWorkOrderFailures.values())
    .sort((a, b) => String(a.ot).localeCompare(String(b.ot), "es", { numeric: true }))
    .map((failure) => `${failure.method} fallo para la OT ${failure.ot}: ${failure.error}`)
    .join("; ");
}

function inspectionWorkOrderEntry(ot) {
  return inspectionWorkOrderCache.get(materialOtKey(ot)) || null;
}

function inspectionPendingPiecesForOt(ot) {
  const entry = inspectionWorkOrderEntry(ot);
  if (!entry) return null;
  const quantity = Number(entry.quantity);
  if (!Number.isFinite(quantity) || quantity <= 0) return null;
  const built = Number(entry.builtQuantity);
  return Math.max(0, quantity - (Number.isFinite(built) ? built : 0));
}

function inspectionBuiltPiecesForOt(ot) {
  const entry = inspectionWorkOrderEntry(ot);
  if (!entry) return null;
  const built = Number(entry.builtQuantity);
  return Number.isFinite(built) ? Math.max(0, built) : null;
}

function inspectionQuantityForOt(ot) {
  const entry = inspectionWorkOrderEntry(ot);
  if (!entry) return null;
  const quantity = Number(entry.quantity);
  return Number.isFinite(quantity) && quantity > 0 ? quantity : null;
}

function scheduleInspectionReRender() {
  if (inspectionReRenderTimer) return;
  inspectionReRenderTimer = window.setTimeout(() => {
    inspectionReRenderTimer = null;
    renderReports();
  }, 300);
}

function inspectionFillOnHold() {
  // Mientras corre una sincronizacion de OTs la recarga de inspeccion cede el paso para
  // no saturar el limite de solicitudes de NetSuite (400 SSS_REQUEST_LIMIT_EXCEEDED).
  return backlogSyncInFlight || netSuiteSyncInFlight;
}

async function ensureInspectionWorkOrders(ots) {
  // MEDIDO 2026-09-30: el `if (!isAppsScriptRuntime()) return;` de aqui hacia que la
  // precarga de inspeccion no ocurriera nunca en el sitio estatico, porque da false desde que
  // el puente quedo deshabilitado (RULE-SUP-030). La recarga de inspeccion va a Supabase, que
  // esta en los dos runtimes, asi que la compuerta no tiene a que proteger nada. Lo que SI
  // protege de verdad es inspectionFillOnHold, una linea mas abajo, y esa se queda.
  if (inspectionFillOnHold()) return;
  const candidates = (Array.isArray(ots) ? ots : [])
    .map((ot) => ({ ot: String(ot || "").trim(), key: materialOtKey(ot) }))
    .filter((item) => item.ot && item.key && !inspectionWorkOrderCache.has(item.key) && !inspectionWorkOrderFillAttempted.has(item.key));
  if (!candidates.length) return;
  candidates.forEach((item) => inspectionWorkOrderFillAttempted.add(item.key));
  const queue = [...candidates];
  let filled = 0;
  let failed = 0;
  let retryPending = 0;
  // FIX 2026-10-24 (bug usuario, reporte Liberacion): un fallo de precarga no debe dejar la
  // OT con Ensamblado 0 para siempre. Se permite reintentarla en el siguiente render (tope
  // INSPECTION_MAX_ATTEMPTS) y se avisa.
  const marcarFallo = (item) => {
    failed += 1;
    const intentos = Number(inspectionWorkOrderAttemptCount.get(item.key) || 0) + 1;
    inspectionWorkOrderAttemptCount.set(item.key, intentos);
    if (intentos < INSPECTION_MAX_ATTEMPTS) {
      inspectionWorkOrderFillAttempted.delete(item.key);
      retryPending += 1;
    }
  };
  const worker = async () => {
    while (queue.length) {
      if (inspectionFillOnHold()) {
        // Cede el paso a la sincronizacion de OTs: las que queden en cola vuelven a
        // estar disponibles para el siguiente render.
        queue.forEach((pending) => {
          inspectionWorkOrderFillAttempted.delete(pending.key);
          retryPending += 1;
        });
        queue.length = 0;
        break;
      }
      const item = queue.shift();
      if (!item) continue;
      try {
        const result = await withTimeout(PPSupabaseBridgeReplacement.getInspectionWorkOrder(item.ot), 60000);
        if (!result?.ok) {
          recordInspectionWorkOrderFailure(item.ot, "getInspectionWorkOrder", result?.error || "respuesta invalida");
          marcarFallo(item);
          continue;
        }
        const workOrder = result?.data?.workOrder;
        if (!workOrder) {
          recordInspectionWorkOrderFailure(item.ot, "getInspectionWorkOrder", "la OT no devolvio datos de inspeccion");
          marcarFallo(item);
          continue;
        }
        const quantity = Number(workOrder.quantity);
        if (!Number.isFinite(quantity) || quantity <= 0) continue;
        inspectionWorkOrderCache.set(item.key, {
          quantity,
          builtQuantity: Math.max(0, Number(workOrder.builtQuantity) || 0),
          pendingQuantity: Math.max(0, Number(workOrder.pendingQuantity) || 0),
          status: String(workOrder.status || ""),
        });
        filled += 1;
      } catch (error) {
        recordInspectionWorkOrderFailure(item.ot, "getInspectionWorkOrder", error);
        marcarFallo(item);
      }
    }
  };
  await Promise.all(Array.from({ length: 2 }, worker));
  // Se re-renderiza si se lleno algo O si quedaron reintentos pendientes: sin esto, las OTs que
  // fallaron en el primer intento (limite NetSuite, timeout, hold del sync) quedaban en
  // Ensamblado 0 para siempre (bug usuario 2026-10-24).
  if (filled || retryPending) scheduleInspectionReRender();
  if (failed && typeof showToast === "function") {
    showToast(`Inspeccion: ${failed} OT(s) sin dato de NetSuite (${inspectionWorkOrderFailureLines().slice(0, 160)})`, 7000);
  }
}

function mergeClosedWorkOrderSummaries(local, remote) {
  const merged = { ...(local && typeof local === "object" ? local : {}) };
  for (const [key, value] of Object.entries(remote && typeof remote === "object" ? remote : {})) {
    if (!value || typeof value !== "object") continue;
    const existingKey = closedSummaryKeyForOt(key, merged) || key;
    const existing = merged[existingKey];
    if (!existing) {
      merged[existingKey] = { ...value };
      continue;
    }
    if (closedSummaryPieces(value) > closedSummaryPieces(existing)) {
      merged[existingKey] = { ...existing, ...value };
      continue;
    }
    merged[existingKey] = { ...existing };
    if (value.closedDetectedAt) merged[existingKey].closedDetectedAt = value.closedDetectedAt;
    if (value.item && !existing.item) merged[existingKey].item = value.item;
    if (value.quantity && !Number(existing.quantity)) merged[existingKey].quantity = value.quantity;
  }
  // LIMPIEZA DE RESÚMENES HUÉRFANOS (MEDIDO 2026-11-01, OT 3300): un resumen compacto sin
  // articulo y sin cantidad (item:'' , quantity 0) no describe ningún ensamble real. Se
  // generaba cuando una OT se cerraba sin ficha en `work_orders`; el reporte lo inyectaba
  // como fila fantasma en "Acabado / OT que terminan". Aqui se poda en cada recarga/aplicacion
  // para no arrastrarlo ni conservarlo.
  const podado = {};
  for (const [key, value] of Object.entries(merged)) {
    if (!value || typeof value !== "object") continue;
    const tieneArticulo = !!String(value.item || "").trim();
    const tieneCantidad = (Number(value.quantity) || 0) >= 1;
    if (!tieneArticulo && !tieneCantidad) continue; // huerfano: se descarta
    podado[key] = value;
  }
  return podado;
}

// Union de las marcas de "por confirmar" (RULE-OT-051 capa 2) entre la sesion local y la que
// viene de la hoja. Se llama desde applyImported, o sea en cada recarga, y por eso es el punto
// donde antes se perdia la red de seguridad.
//
// QUE GANA SI UNA OT ESTA MARCADA EN LOS DOS LADOS: la marca con MAS misses, y a igualdad de
// misses la MAS VIEJA (firstSeenAt menor). El razonamiento: misses es el numero de
// sincronizaciones en las que la OT no vino, o sea cuantos intentos lleva el sistema de
// confirmar que no es un fallo de lectura. Perder la marca con mas misses hace que el proximo
// sync empiece de cero y tarde MAS sincronizaciones en resolver, o que directamente la pierda si
// el siguiente payload vuelve a traer solo las abiertas. firstSeenAt es la mas antigua de las
// dos porque es el primer momento en que se vio la ausencia; conservarla mantiene el reloj.
//
// Lo que NO hace esta funcion, a proposito: no borra marcas, no decide cierres y no inventa
// ninguna. La ausencia de evidencia sigue sin ser evidencia (RULE-OT-051). Resolver la marca es
// trabajo del reconciliador del proximo sync, que ya tiene las tres capas de evidencia.
function isValidDate(value) {
  if (!value) return false;
  const d = new Date(value);
  return !isNaN(d.getTime());
}

function mergeUnconfirmedWorkOrderMarks(local, remote) {
  const merged = {};
  const add = (key, value) => {
    if (!value || typeof value !== "object") return;
    const ot = materialOtKey(value.ot || key);
    if (!ot) return;
    const incoming = {
      ot: String(value.ot || key).trim(),
      firstSeenAt: isValidDate(value.firstSeenAt) ? String(value.firstSeenAt) : "",
      lastSeenAt: isValidDate(value.lastSeenAt) ? String(value.lastSeenAt) : "",
      misses: Number(value.misses) > 0 ? Number(value.misses) : 1,
    };
    const existing = merged[ot];
    if (!existing) {
      merged[ot] = incoming;
      return;
    }
    const incomingMasVieja = incoming.firstSeenAt && existing.firstSeenAt
      ? incoming.firstSeenAt < existing.firstSeenAt
      : Boolean(incoming.firstSeenAt) && !existing.firstSeenAt;
    if (incoming.misses > existing.misses || (incoming.misses === existing.misses && incomingMasVieja)) {
      // Gana la marca mas probada, pero se le queda la primera vez que se vio la ausencia:
      // el reloj de la OT no se reinicia porque el estado venga de la hoja.
      merged[ot] = {
        ...existing,
        ...incoming,
        firstSeenAt: existing.firstSeenAt && incoming.firstSeenAt
          ? (existing.firstSeenAt < incoming.firstSeenAt ? existing.firstSeenAt : incoming.firstSeenAt)
          : (existing.firstSeenAt || incoming.firstSeenAt),
        lastSeenAt: existing.lastSeenAt > incoming.lastSeenAt ? existing.lastSeenAt : incoming.lastSeenAt,
      };
      return;
    }
    if (incoming.lastSeenAt > existing.lastSeenAt) {
      merged[ot] = { ...incoming, misses: existing.misses, firstSeenAt: existing.firstSeenAt || incoming.firstSeenAt };
    }
  };
  Object.entries(local && typeof local === "object" ? local : {}).forEach(([key, value]) => add(key, value));
  Object.entries(remote && typeof remote === "object" ? remote : {}).forEach(([key, value]) => add(key, value));
  return merged;
}

function rememberClosedPendingPieces(ot, pieces, source) {
  const key = String(ot || "").trim();
  const amount = Number(pieces);
  if (!key || !Number.isFinite(amount) || amount <= 0) return false;
  const summaries = state.closedWorkOrderSummaries || {};
  const existingKey = closedSummaryKeyForOt(key, summaries) || key;
  const existing = summaries[existingKey] || {};
  if (closedSummaryPieces(existing) > 0) return false;
  summaries[existingKey] = {
    ...existing,
    ot: key,
    quantity: Number(existing.quantity) > 0 ? Number(existing.quantity) : amount,
    pendingQuantity: amount,
    pendingPiecesSource: source,
    finalStatus: existing.finalStatus || "CERRADA",
    weekStart: existing.weekStart || state.reportWeekStart || "",
    closedDetectedAt: existing.closedDetectedAt || new Date().toISOString(),
  };
  state.closedWorkOrderSummaries = summaries;
  return true;
}

function sortSnapshotsForClosedPiecesBackfill(snapshots, week) {
  const weekKey = String(week || "");
  const stampOf = (item) => String(item?.publishedAt || item?.generatedAt || "");
  return [...(Array.isArray(snapshots) ? snapshots : [])]
    .filter((item) => item?.snapshotId && item.snapshotId !== "draft")
    .sort((a, b) => {
      const aWeek = String(a?.weekStart || a?.planStart || "") === weekKey ? 1 : 0;
      const bWeek = String(b?.weekStart || b?.planStart || "") === weekKey ? 1 : 0;
      if (aWeek !== bWeek) return bWeek - aWeek;
      const aStamp = stampOf(a);
      const bStamp = stampOf(b);
      if (aStamp !== bStamp) return bStamp.localeCompare(aStamp);
      return String(a?.snapshotId || "").localeCompare(String(b?.snapshotId || ""));
    });
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    Promise.resolve(promise).then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

const closedPiecesBackfillAttempted = new Set();
let closedPiecesBackfillRunning = false;

async function backfillClosedPendingPiecesFromHistory(rows) {
  // MEDIDO 2026-09-30: aqui `!isAppsScriptRuntime()` hacia de guarda a guarda, y la segunda
  // compuerta (que es la que evita el reentrada: closedPiecesBackfillRunning) impedia que la
  // primera se notara. Da false desde que el puente quedo deshabilitado (RULE-SUP-030), o sea
  // que el relleno de piezas pendientes de OTs cerradas no ocurria nunca en el sitio
  // estatico. El historico se lee de Supabase, que esta en los dos runtimes. Se queda solo la
  // guarda de reentrada, que es la que hace falta.
  if (closedPiecesBackfillRunning) return;
  const openOts = new Set((state.workOrders || []).map((workOrder) => materialOtKey(workOrder?.ot)));
  const candidatesByKey = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const ot = String(row?.ot || "").trim();
    const key = materialOtKey(ot);
    if (!ot || !key || closedPiecesBackfillAttempted.has(key) || openOts.has(key)) continue;
    if (Number(row?.pendingPieces) > 0) continue;
    if (!(Number(row?.unitPrice) >= 1) || closedPendingPiecesForOt(ot) > 0) {
      closedPiecesBackfillAttempted.add(key);
      continue;
    }
    if (!candidatesByKey.has(key)) candidatesByKey.set(key, { ot, key });
  }
  const candidates = [...candidatesByKey.values()];
  if (!candidates.length) return;
  const source = planSnapshots.length ? planSnapshots : loadPlanSnapshotsCache();
  if (!Array.isArray(source) || !source.length) return;
  candidates.forEach((candidate) => closedPiecesBackfillAttempted.add(candidate.key));
  closedPiecesBackfillRunning = true;
  try {
    const snapshots = sortSnapshotsForClosedPiecesBackfill(source, state.reportWeekStart).slice(0, 3);
    for (const meta of snapshots) {
      const remaining = candidates.filter((candidate) => !(closedPendingPiecesForOt(candidate.ot) > 0));
      if (!remaining.length) break;
      let snapshot = null;
      try {
        snapshot = await withTimeout(fetchPlanSnapshot(meta.snapshotId), 90000);
      } catch {
        continue;
      }
      const piecesByOt = new Map();
      for (const operation of snapshot?.operations || []) {
        const key = materialOtKey(operation?.ot);
        if (!remaining.some((item) => item.key === key) || piecesByOt.has(key)) continue;
        const pieces = Math.max(0, Number(operation?.pendingPieces ?? operation?.cantPendiente ?? 0));
        if (pieces > 0) piecesByOt.set(key, pieces);
      }
      let snapshotUpdated = 0;
      for (const candidate of remaining) {
        const pieces = piecesByOt.get(candidate.key);
        if (pieces > 0 && rememberClosedPendingPieces(candidate.ot, pieces, `plan:${meta.snapshotId}`)) snapshotUpdated += 1;
      }
      if (snapshotUpdated) renderReports();
    }
  } catch {
    return;
  } finally {
    closedPiecesBackfillRunning = false;
  }
}

function renderReportOperatorLoads(reportOps, weekDate = state.reportWeekStart) {
  const loads = reportOperatorLoadsSourceMemoized(reportOps, weekDate)
    .filter((item) => Number(item.minutes || 0) > 0 && resourceIsInPlan(item.operator));
  if (!loads.length) return `<div class="report-empty-state">No hay cargas programadas en la semana.</div>`;
  const rows = loads.map((item, index) => {
    const severity = item.percent > 100 ? "danger" : item.percent < 85 ? "warn" : "";
    const profile = state.operatorProfiles[item.operator] || { name: item.operator };
    return `<tr class="${severity ? `load-${severity}` : ""}">
      <td>${index + 1}</td>
      <td>${escapeHtml(profile.name || item.operator)}</td>
      <td>${escapeHtml(item.operator)}</td>
      <td><strong>${Math.round(item.percent)}%</strong></td>
      <td>${formatHours(item.minutes)} / ${formatHours(item.available)}</td>
      <td>${escapeHtml(severity === "danger" ? "Saturado" : severity === "warn" ? "Baja carga" : "Normal")}</td>
    </tr>`;
  }).join("");
  return `<div class="weekly-day-table loads-table"><table>
    <thead><tr><th>#</th><th>Nombre</th><th>Recurso</th><th>Carga</th><th>Horas / Capacidad</th><th>Estado</th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>`;
}

function weeklyExecutiveSummary(summary = weeklyJobSummary(), weekDate = state.reportWeekStart, options = {}) {
  const range = selectedWeekRange(weekDate);
  const sourceOperations = Array.isArray(options.operations) ? options.operations : reportOperationsSource();
  const allWeekOperations = operationsForWeekSource(sourceOperations, "", weekDate);
  const operations = allWeekOperations.filter((op) => !isToolChangeReportOperation(op) && !isSubcontractAppOperation(op));
  const toolChangeOps = allWeekOperations.filter(isToolChangeReportOperation);
  const finishingRows = summary.finishes || [];
  const finishingCost = window.PlanningWorkflowCore.weeklyFinishingCost(finishingRows);
  const finishingPieces = finishingCost.finishingPieces;
  const startingPieces = (summary.starts || []).reduce(
    (sum, row) => sum + Math.max(0, Number(row.pendingPieces ?? 0)),
    0,
  );
  const releaseAmount = finishingCost.totalCost;
  const releaseTarget = Math.max(0, Number(state.settings?.weeklyReleaseTarget) || DEFAULT_WEEKLY_RELEASE_TARGET);
  const releaseGap = Math.max(0, releaseTarget - releaseAmount);
  const laborDays = workingDaysInRange(range.start, range.end);
  const inPlanOperators = reportOperatorLoadsSourceMemoized(sourceOperations, weekDate)
    .filter((item) => Number(item.minutes || 0) > 0 && resourceIsInPlan(item.operator));
  const topOperator = inPlanOperators[0] || null;
  const topOperation = operations
    .map((op) => ({ op, minutes: operationDuration(op) }))
    .sort((a, b) => b.minutes - a.minutes)[0] || null;
  const finishingByType = groupFinishingRowsByType(finishingRows);
  const stale = stalePublishedPieces(range.start, sourceOperations, options.sourceState);
  const toolChangeMinutes = toolChangeOps.reduce((sum, op) => sum + operationDuration(op), 0);
  const targetFactors = releaseTargetFactors({
    releaseAmount,
    releaseTarget,
    releaseGap,
    finishingPieces,
    laborDays,
    topOperator,
    topOperation,
    toolChangeMinutes,
  });
  return {
    releaseAmount,
    releaseTarget,
    releaseGap,
    targetMet: releaseGap <= 0,
    targetFactors,
    costPerPiece: finishingCost.costPerPiece,
    peopleWithLoad: inPlanOperators.length,
    releasePerPerson: inPlanOperators.length ? releaseAmount / inPlanOperators.length : 0,
    startingPieces,
    finishingPieces,
    laborDays,
    dailyInitialCutPieces: laborDays ? startingPieces / laborDays : 0,
    dailyFinishingPieces: laborDays ? finishingPieces / laborDays : 0,
    staleInitialCutPieces: stale.initialCut,
    staleFinishingPieces: stale.finishing,
    topOperator,
    topOperation,
    finishingByType,
    toolChangeMinutes,
  };
}

function renderWeeklyExecutiveSummary(summary, options = {}) {
  const cards = [
    ["Meta semanal", formatCurrency(summary.releaseTarget)],
    ["Monto de liberacion", formatCurrency(summary.releaseAmount)],
    ["Brecha", formatCurrency(summary.releaseGap)],
    ["Costo p/p", formatCurrency(summary.costPerPiece)],
    ["Personas con carga", String(summary.peopleWithLoad)],
    ["Monto por persona", formatCurrency(summary.releasePerPerson)],
    ["Prom diario corte inicial", formatMaterialQuantity(summary.dailyInitialCutPieces)],
    ["Prom diario acabado", formatMaterialQuantity(summary.dailyFinishingPieces)],
    ["Ineficiencia corte inicial", formatMaterialQuantity(summary.staleInitialCutPieces)],
    ["Ineficiencia acabado", formatMaterialQuantity(summary.staleFinishingPieces)],
  ];
  const typeRows = summary.finishingByType.map((row) => `<tr>
    <td>${escapeHtml(row.type)}</td>
    <td>${escapeHtml(formatMaterialQuantity(row.pieces))}</td>
    <td>${escapeHtml(formatCurrency(row.amount))}</td>
    <td>${escapeHtml(formatCurrency(row.costPerPiece))}</td>
  </tr>`).join("");
  const topOperatorLabel = summary.topOperator
    ? `${summary.topOperator.operator} - ${Math.round(summary.topOperator.percent)}% (${formatHours(summary.topOperator.minutes)} / ${formatHours(summary.topOperator.available)})`
    : "Sin carga programada";
  const topOperationLabel = summary.topOperation
    ? `OT ${summary.topOperation.op.ot} - ${summary.topOperation.op.descripcion || `CT ${summary.topOperation.op.ct}`} (${formatHours(summary.topOperation.minutes)})`
    : "Sin operaciones programadas";
  const targetMessage = summary.targetMet
    ? `Meta semanal alcanzada: ${formatCurrency(summary.releaseAmount)} / ${formatCurrency(summary.releaseTarget)}`
    : `Meta semanal no alcanzada: ${formatCurrency(summary.releaseAmount)} / ${formatCurrency(summary.releaseTarget)}. Faltan ${formatCurrency(summary.releaseGap)}`;
  const factorRows = summary.targetMet
    ? ""
    : `<div class="executive-target-factors"><strong>Factores probables</strong><ul>${summary.targetFactors.map((factor) => `<li>${escapeHtml(factor)}</li>`).join("")}</ul></div>`;
  const subtitle = Object.prototype.hasOwnProperty.call(options, "subtitle")
    ? String(options.subtitle || "")
    : "Indicadores de liberacion, productividad y carga semanal";
  return `
    <header><h3>${escapeHtml(options.title || "Resumen ejecutivo")}</h3>${subtitle ? `<span>${escapeHtml(subtitle)}</span>` : ""}</header>
    <div class="executive-target ${summary.targetMet ? "executive-target--met" : "executive-target--miss"}">
      <strong>${escapeHtml(targetMessage)}</strong>
      ${factorRows}
    </div>
    <div class="executive-grid">${cards.map(([label, value]) => `<div class="executive-card"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`).join("")}</div>
    <div class="executive-detail-grid">
      <table class="executive-load-table">
        <thead><tr><th>Tipo</th><th>Pzas acabado</th><th>Monto</th><th>Costo p/p</th></tr></thead>
        <tbody>${typeRows || emptyTableRow(4, "Sin piezas de acabado en la semana")}</tbody>
      </table>
      <div class="executive-critical">
        <h4>Puntos criticos</h4>
        <p><strong>Operador con mas carga:</strong> ${escapeHtml(topOperatorLabel)}</p>
        <p><strong>Operacion con mas tiempo:</strong> ${escapeHtml(topOperationLabel)}</p>
      </div>
    </div>
  `;
}

function releaseTargetFactors(summary) {
  const factors = [];
  if (Number(summary.finishingPieces || 0) <= 0) {
    factors.push("Pocas OTs terminando en Acabado durante la semana");
  } else if (summary.releaseGap > 0) {
    factors.push("Pocas OTs terminando en Acabado para cubrir la meta");
  }
  if (summary.topOperator && Number(summary.topOperator.percent || 0) >= 95) {
    factors.push(`Cuello de botella por operador ${summary.topOperator.operator}`);
  } else if (summary.topOperation) {
    factors.push(`Cuello de botella probable en OT ${summary.topOperation.op.ot} / ${summary.topOperation.op.descripcion || `CT ${summary.topOperation.op.ct}`}`);
  }
  if (Number(summary.toolChangeMinutes || 0) > 0) {
    factors.push(`Cambios de herramental consumen ${formatHours(summary.toolChangeMinutes)}`);
  }
  if (scheduledMaterialShortageCount() > 0) {
    factors.push("Materiales o subensambles faltantes en OTs del plan");
  }
  if (Number(summary.laborDays || 0) < 5) {
    factors.push(`Dias laborales efectivos reducidos (${summary.laborDays})`);
  }
  if (!factors.length) factors.push("Mezcla de OTs con menor monto o bajo precio por pieza");
  return factors.slice(0, 5);
}

function scheduledMaterialShortageCount() {
  const scheduled = new Set(getScheduledOts().map(materialOtKey));
  return state.materials.filter((item) => scheduled.has(materialOtKey(item.ot)) && Number(item.pending || 0) > 0).length;
}

function groupFinishingRowsByType(rows) {
  return window.PlanningWorkflowCore.weeklyFinishingRowsByType(rows);
}

function workingDaysInRange(start, end) {
  let days = 0;
  for (let cursor = new Date(start); cursor < end; cursor = addDays(cursor, 1)) {
    if (isGeneralWorkingDay(cursor)) days += 1;
  }
  return Math.max(1, days);
}

function stalePublishedPieces(
  currentWeekStart,
  sourceOperations = reportOperationsSource(),
  sourceState = reportSnapshot?.snapshotId === "draft" ? state : (reportSnapshot || state),
) {
  const result = { initialCut: 0, finishing: 0 };
  const source = sourceOperations;
  const workOrders = Array.isArray(sourceState?.workOrders) ? sourceState.workOrders : [];
  const seenInitial = new Set();
  const seenFinish = new Set();
  for (const op of source) {
    const start = opStart(op);
    const end = opEnd(op);
    if (!start || !end) continue;
    if (window.PlannerCore.isPlanCompletedOperation(sourceState || {}, op)) continue;
    if (isClosedJobStatus(jobStatusFromOperations(op.ot, source, workOrders))) continue;
    if (!start || start >= currentWeekStart) continue;
    const sequenced = source
      .filter((item) => item.ot === op.ot && item.tipoInsercion !== "CAMBIO_HERRAMENTAL")
      .sort((a, b) => sequenceSort(a, b));
    const first = sequenced[0];
    const last = sequenced[sequenced.length - 1];
    const workOrder = workOrders.find((item) => materialOtKey(item.ot) === materialOtKey(op.ot));
    const pieces = Number(op.pendingPieces ?? op.cantPendiente ?? pendingPiecesForWorkOrder(workOrder));
    if (first && op.id === first.id && !seenInitial.has(op.ot)) {
      result.initialCut += Math.max(0, pieces);
      seenInitial.add(op.ot);
    }
    if (last && op.id === last.id && end && end < currentWeekStart && !seenFinish.has(op.ot)) {
      result.finishing += Math.max(0, pieces);
      seenFinish.add(op.ot);
    }
  }
  return result;
}

function weeklyJobSummary(weekDate = state.reportWeekStart, options = {}) {
  const range = selectedWeekRange(weekDate);
  const grouped = new Map();
  const sourceOperations = Array.isArray(options.operations) ? options.operations : reportOperationsSource();
  for (const op of sourceOperations) {
    if (isToolChangeReportOperation(op)) continue;
    if (!grouped.has(op.ot)) grouped.set(op.ot, []);
    grouped.get(op.ot).push(op);
  }
  // OTs CERRADAS QUE EL BORRADOR YA NO TRAE (RULE-OT-049). `removeClosedWorkOrdersFromDraft`
  // retira las operaciones de una OT cerrada de `state.operations` y guarda un resumen
  // compacto. Sin esto, la OT desaparecería del reporte semanal apenas se cierre en NetSuite.
  // Decisión 2026-10-22: una OT del plan debe quedarse visible con sus piezas y su costo, no
  // esfumarse. Se reconstruye una operación sintética (mismo camino de precio/cantidad) y solo
  // si la OT no está ya en el reporte.
  //
  // SOLO CON EL BORRADOR. Un plan PUBLICADO/guardado ya es una instantánea inmutable con sus
  // propias operaciones: mezclarle las OTs cerradas de HOY sería reescribir el pasado. Se
  // excluye cuando la fuente es un snapshot guardado.
  const reportIsDraft = typeof reportSnapshot === "undefined"
    || !reportSnapshot
    || reportSnapshot.snapshotId === "draft";
  if (reportIsDraft) {
    for (const summary of Object.values(state.closedWorkOrderSummaries || {})) {
      const ot = String(summary?.ot || "").trim();
      if (!ot || grouped.has(ot)) continue;
      const synthetic = closedWorkOrderOperation(summary);
      if (synthetic) grouped.set(ot, [synthetic]);
    }
  }
  const starts = [];
  const finishes = [];
  for (const [ot, operations] of grouped.entries()) {
    const sequenced = operations.sort((a, b) => sequenceSort(a, b));
    const first = sequenced[0];
    const last = sequenced[sequenced.length - 1];
    const release = sequenced.find(isFinalReleaseOperation) || last;
    const start = opStart(first);
    const finish = opEnd(release);
    const workOrder = workOrderForOt(ot);
    const configuration = articleConfigurationValue(first.parte || workOrder?.item || "");
    // Si la operación guardó cantPendiente al programar, usar ese (aunque sea 0).
    // Solo si no hay dato guardado se cae a la búsqueda en múltiples fuentes.
    const tieneStored = (v) => v !== null && v !== undefined && String(v).trim() !== "";
    const storedPieces = tieneStored(first.cantPendiente) ? Number(first.cantPendiente)
      : tieneStored(last.cantPendiente) ? Number(last.cantPendiente)
      : null;
    const opPieces = storedPieces !== null ? storedPieces
      : [first.pendingPieces, first.cantPendiente, last.pendingPieces, last.cantPendiente]
        .find((value) => value !== null && value !== undefined && String(value).trim() !== "" && Number(value) > 0);
    const workOrderPieces = Number(pendingPiecesForWorkOrder(workOrder));
    const closedPieces = Number(closedPendingPiecesForOt(ot));
    const inspectionPieces = inspectionPendingPiecesForOt(ot);
    const pendingPiecesValue = Number([
      inspectionPieces !== null && inspectionPieces !== undefined ? inspectionPieces : null,
      opPieces,
      Number.isFinite(workOrderPieces) && workOrderPieces > 0 ? workOrderPieces : null,
      Number.isFinite(closedPieces) && closedPieces > 0 ? closedPieces : null,
    ].find((value) => value !== null && value !== undefined) ?? pendingPiecesForWorkOrder(workOrder));
    const pendingPieces = Number.isFinite(pendingPiecesValue) ? Math.max(0, pendingPiecesValue) : 0;
    const positiveNumber = (value) => {
      if (value === null || value === undefined || String(value).trim() === "") return false;
      const number = Number(value);
      return Number.isFinite(number) && number >= 1;
    };
    const positiveValues = (values) => values.filter(positiveNumber).map(Number);
    // El max se mantiene (decisión de negocio: para valorar una liberación manda el precio más
    // alto que se conoce), pero las fuentes son de TRES tipos distintos y cada una significa
    // algo (RULE-REP-021):
    //   - first/last.unitPrice: precio guardado en la fila del snapshot (PRECIO_UNITARIO).
    //     Solo existe en operaciones que vienen de un snapshot; en el borrador vivo va vacío.
    //   - invoiceUnitPriceForOt: precio de venta VIVO del 1766 (última venta y promedio).
    //   - configuration.referenceSalePrice: el último precio de venta que dejó el sync. Es un
    //     precio real, pero de un sync anterior, así que solo se usa si no hay uno vivo.
    //   - configuration.manualUnitPrice: precio escrito por una persona, que manda sobre todo.
    // Lo que NO entra aquí es un máximo histórico acumulado: antes el sync escribía el precio
    // de venta en manualUnitPrice con un max que solo subía, así que un precio inflado quedó
    // pegado en CONFIG y se reportaba para siempre.
    // PRECIO CONGELADO (RULE-REP-031). Si la operación guarda un unitPrice ≥ $1
    // (capturado al generar el plan), ese es el precio definitivo. Solo cuando no
    // hay precio guardado se consultan las tablas vivas (article_configurations).
    const storedPrices = positiveValues([first.unitPrice, last.unitPrice]);
    let unitPrice;
    if (storedPrices.length) {
      unitPrice = Math.max(...storedPrices);
    } else {
      const livePrice = invoiceUnitPriceForOt(ot) || null;
      const liveCandidates = positiveValues([
        livePrice,
        livePrice ? null : configuration.referenceSalePrice,
        configuration.manualUnitPrice,
      ]);
      unitPrice = liveCandidates.length ? Math.max(...liveCandidates) : null;
    }
    const derivedAmount = unitPrice != null && pendingPieces > 0 ? unitPrice * pendingPieces : null;
    // RULE-REP-031 (74fd9c4, 2026-11-13): el monto se deriva del precio CONGELADO por las
    // piezas pendientes. No se mezcla el `amount` guardado en las operaciones: era un maximo
    // historico que se quedaba pegado cuando el precio bajaba (lo que el commit retiro).
    const amount = derivedAmount != null && derivedAmount > 0 ? derivedAmount : null;
    const row = {
      ot,
      part: first.parte || workOrder?.item || "",
      pendingPieces,
      jobType: String(first.jobType || last.jobType || configuration.jobType || "").trim().toUpperCase(),
      planningType: String(first.planningType || last.planningType || configuration.planningType || "").trim().toUpperCase(),
      unitPrice,
      amount,
    };
    // DECISION DEL USUARIO 2026-10-30 (OT 4111): en el "Plan de la semana" una OT CERRADA se
    // muestra con la CANTIDAD DE LA OT, no con las piezas pendientes. Una OT cerrada completa
    // tiene pendientes 0, y el reporte la mostraba en 0 pzs y $0.00 como si no hubiera
    // liberado nada. El monto se recalcula con esa cantidad y el MISMO precio (el mayor de las
    // fuentes de RULE-REP-021): 10 pzs x $133.75 = $1,337.50. Las OTs abiertas no cambian.
    const closedQuantity = Number(first.cantidadOt);
    if (first._closedSummary === true && Number.isFinite(closedQuantity) && closedQuantity > 0) {
      row.piecesOfOt = true;
      row.pendingPieces = closedQuantity;
      if (unitPrice != null) {
        const closedAmount = unitPrice * closedQuantity;
        // Maximo con el monto vivo por piezas pendientes (si lo hay): una OT cerrada nunca
        // muestra menos que el trabajo ya valorado. `amount` es el derivado de esta fila.
        row.amount = amount != null ? Math.max(amount, closedAmount) : closedAmount;
      }
    }
    if (start && start >= range.start && start < range.end) starts.push({ ...row, date: start });
    if (finish && finish >= range.start && finish < range.end) finishes.push({ ...row, date: finish });
  }
  const sorter = (a, b) => a.date - b.date || String(a.ot).localeCompare(String(b.ot), "es", { numeric: true });
  return { starts: starts.sort(sorter), finishes: finishes.sort(sorter) };
}

function renderWeeklyJobDays(rows, finishing) {
  const byDate = new Map();
  for (const row of rows) {
    const dateKey = formatDate(row.date);
    if (!byDate.has(dateKey)) byDate.set(dateKey, []);
    byDate.get(dateKey).push(row);
  }
  if (!byDate.size) return `<div class="weekly-job-empty">Sin OTs para esta semana</div>`;
  return [...byDate.entries()].map(([dateKey, dayRows]) => {
    const date = parseDateOnlyValue(dateKey);
    const columns = finishing
      ? ["No.", "ORD", "PARTE", "PZAS", "MONTO", "TIPO"]
      : ["No.", "ORD", "PARTE", "PZAS"];
    const body = dayRows.map((row, index) => `<tr class="${window.PlanningWorkflowCore.weeklyPlanningTypeClass(row.planningType)}">
      <td>${index + 1}</td><td class="weekly-ot-cell"><button type="button" class="weekly-ot-link" data-ot="${escapeHtml(row.ot)}" data-part="${escapeHtml(row.part)}" title="Abrir dibujo de ${escapeHtml(row.part)}">${escapeHtml(row.ot)}</button></td><td>${escapeHtml(row.part)}</td><td>${escapeHtml(formatMaterialQuantity(row.pendingPieces))}</td>
      ${finishing ? `<td>${escapeHtml(formatCurrency(window.PlanningWorkflowCore.effectiveFinishingAmount(row)))}</td><td>${escapeHtml(row.jobType)}</td>` : ""}
    </tr>`).join("");
    const pieces = dayRows.reduce((sum, row) => sum + Number(row.pendingPieces || 0), 0);
    const amount = window.PlanningWorkflowCore.weeklyFinishingCost(dayRows).totalCost;
    return `<article class="weekly-day-block day-${date.getDay()}">
      <div class="weekly-day-ribbon"><strong>${escapeHtml(formatReportDate(date))}</strong><span>${escapeHtml(date.toLocaleDateString("es-MX", { weekday: "long" }))}</span></div>
      <div class="weekly-day-table"><table><thead><tr>${columns.map((column) => `<th>${column}</th>`).join("")}</tr></thead><tbody>${body}</tbody><tfoot><tr><td colspan="2">Total ${dayRows.length}</td><td></td><td>${escapeHtml(formatMaterialQuantity(pieces))}</td>${finishing ? `<td>${escapeHtml(formatCurrency(amount))}</td><td></td>` : ""}</tr></tfoot></table></div>
    </article>`;
  }).join("");
}

function cleanDrawingInput(value) {
  const text = String(value ?? "").trim();
  if (!text) return "";
  const hyperlink = text.match(/HYPERLINK\(\s*["']([^"']+)["']/i);
  let raw = String(hyperlink ? hyperlink[1] : text).trim();
  raw = raw.replace(/^['"]+|['"]+$/g, "").trim();
  return raw;
}

function normalizeDrawingUrl(value) {
  const raw = cleanDrawingInput(value);
  if (!raw) return "";
  if (/^maldonado:\/\/abrir\?archivo=/i.test(raw)) return raw;
  const withoutFilePrefix = raw.replace(/^file:\/*/i, "");
  let networkPath = withoutFilePrefix.replace(/\//g, "\\").trim();
  if (/^(SERVER2008|192\.168\.1\.101)\\Produccion2\\/i.test(networkPath)) networkPath = `\\\\${networkPath}`;
  networkPath = networkPath.replace(/^\\\\SERVER2008\\Produccion2\\/i, "\\\\192.168.1.101\\Produccion2\\");
  // Sin plantillas con "://" seguido de interpolacion: el HTML service de Apps Script
  // mutila esas lineas al entregar la pagina y el bundle deja de parsear (RULE-WEB-002).
  if (/^\\\\192\.168\.1\.101\\Produccion2\\/i.test(networkPath) && /\.pdf$/i.test(networkPath)) return "maldonado://abrir?archivo=" + encodeURIComponent(networkPath);
  if (/^https?:\/\//i.test(raw)) return raw;
  if (/^(www\.|drive\.google\.com|docs\.google\.com)/i.test(raw)) return "https://" + raw;
  if (/^[A-Za-z0-9_-]{20,}$/.test(raw)) return "https://drive.google.com/file/d/" + encodeURIComponent(raw) + "/view";
  if (/^[A-Za-z]:\\|^\//.test(raw)) return "file://" + raw.replace(/\\/g, "/");
  return "";
}

function openDrawingUrl(url) {
  const drawing = normalizeDrawingUrl(url);
  if (!drawing) return false;
  if (/^maldonado:\/\//i.test(drawing)) {
    const link = document.createElement("a");
    link.href = drawing;
    document.body.appendChild(link);
    link.click();
    link.remove();
    return true;
  }
  const opened = window.open(drawing, "_blank", "noopener,noreferrer");
  if (!opened) {
    const link = document.createElement("a");
    link.href = drawing;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    document.body.appendChild(link);
    link.click();
    link.remove();
  }
  return true;
}

function drawingFromBundle(bundle) {
  const detail = bundle?.detail || {};
  return String(detail.workOrder?.drawing || detail.materials?.find((material) => material?.drawing)?.drawing || "").trim();
}

function drawingFromRouteRows(rows, part) {
  const articleKey = String(part || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  const list = Array.isArray(rows) ? rows : [];
  const preferred = list.find((row) => String(row?.MATERIAL || row?.material || "").trim() === "" && String(row?.DIBUJO || row?.drawing || "").trim());
  const byArticle = list.find((row) => String(row?.ARTICULO || row?.article || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "") === articleKey && String(row?.DIBUJO || row?.drawing || "").trim());
  const withDrawing = list.find((row) => String(row?.DIBUJO || row?.drawing || "").trim());
  return String(preferred?.DIBUJO || preferred?.drawing || byArticle?.DIBUJO || byArticle?.drawing || withDrawing?.DIBUJO || withDrawing?.drawing || "").trim();
}

async function openOtDrawing(ot, part) {
  const key = String(ot || "").trim();
  if (!key) return;
  const partLabel = String(part || "").trim();
  const missingMessage = `No hay dibujo registrado para la OT ${key}${partLabel ? ` (parte ${partLabel})` : ""}`;

  if (otDrawingCache[key] !== undefined) {
    const drawing = otDrawingCache[key];
    if (drawing) {
      if (!openDrawingUrl(drawing)) showToast(`El dibujo de la OT ${key} no tiene una URL válida: ${drawing}`, 9000);
    } else showToast(missingMessage, 9000);
    return;
  }

  try {
    const result = await PPSupabaseBridgeReplacement.getInspectionWorkOrderBundle(key);
    if (!result?.ok) throw new Error(result?.error || "No se pudo cargar la OT");
    let drawing = drawingFromBundle(result.data);
    if (!drawing && partLabel) {
      try {
        const routes = await PPSupabaseBridgeReplacement.getInspectionDrawingRoutes(partLabel);
        if (routes?.ok) drawing = drawingFromRouteRows(routes.data, partLabel);
      } catch (routeError) {
        // El bundle sigue siendo la fuente principal; el fallback es opcional.
      }
    }
    otDrawingCache[key] = drawing;
    if (!drawing) {
      showToast(missingMessage, 9000);
      return;
    }
    if (!openDrawingUrl(drawing)) showToast(`El dibujo de la OT ${key} no tiene una URL válida: ${drawing}`, 9000);
  } catch (error) {
    showToast(`No se pudo obtener el dibujo de la OT ${key}: ${error.message || String(error)}`, 9000);
  }
}

function renderOperatorSelect() {
  // RULE-BAL-006: el selector de operador solo lista operadores de la matriz (altas
  // activas), no valores crudos de `op.operador` que no esten dados de alta.
  const operators = uniq(state.operators || []).filter(isLoadBearingOperator);
  const current = els.operatorReportSelect.value || operators[0] || "";
  els.operatorReportSelect.innerHTML = operators.map((op) => `<option value="${escapeHtml(op)}">${escapeHtml(op)}</option>`).join("");
  els.operatorReportSelect.value = operators.includes(current) ? current : operators[0] || "";
}

function operatorReportSelection() {
  const operator = els.operatorReportSelect.value || state.operators[0] || "";
  const filter = reportFilter("operator");
  return filteredReportRows(operationsForDayReport(operator), "operator", opStart);
}

function renderOperatorReport() {
  const filter = reportFilter("operator");
  const selection = operatorReportSelection();
  els.operatorReportStatus.value = filter.status;
  renderReportFilterStatus("operator", els.operatorReportStartInput, els.operatorReportFutureDays, els.operatorReportCount, selection);
  els.operatorPrintContext.textContent = formatReportDateTime(new Date());
  els.operatorReport.classList.toggle("report-show-all-table", selection.showAll);
  els.operatorReport.innerHTML = renderProductionReportTable(selection.rows, { statusActions: reportSourceAllowsOperationTracking() });
  bindReportCommentInputs(els.operatorReport);
  bindPlanStatusActions(els.operatorReport);
}

function adjusterReportSelection() {
  const filter = reportFilter("adjuster");
  return filteredReportRows(
    operationsForDayReport("").filter(isToolChangeReportOperation),
    "adjuster",
    opStart
  );
}

function renderAdjusterReportRow(op, index, options = {}) {
  const start = opStart(op);
  const end = opEnd(op);
  // Misma caida que el Plan por operador (MEDIDO 2026-10-30, OT 4111): una OT cerrada ya no
  // esta en state.workOrders y el articulo salia en blanco. Se resuelve del resumen de la
  // OT cerrada cuando no hay ficha viva.
  const workOrder = workOrderForOt(op.ot) || closedWorkOrderFichaForOt(op.ot);
  const change = toolChangeReportData(op);
  const destinationHerramental = change.toHerramental || cleanToolValue(op.herramental);
  const destinationKit = change.toKit || cleanToolValue(op.kitHerramental);
  return `<tr data-plan-status-row-key="${escapeHtml(operationCompletionKey(op))}">
    <td>${escapeHtml(op.ot)}</td>
    <td>${escapeHtml(op.parte || workOrder?.item || "")}</td>
    <td>${escapeHtml(cleanResourceValue(op.maquina))}</td>
    <td>${escapeHtml(destinationHerramental)}</td>
    <td>${escapeHtml(destinationKit)}</td>
    <td>${escapeHtml(start ? formatReportDate(start) : "")}</td>
    <td>${escapeHtml(start ? formatReportTime(start) : "")}</td>
    <td>${escapeHtml(end ? formatReportDate(end) : "")}</td>
    <td>${escapeHtml(end ? formatReportTime(end) : "")}</td>
    <td><span class="report-comment-fixed">${escapeHtml(toolChangeReportComment(op))}</span></td>
    ${options.statusActions ? `<td class="report-status-action-column">${planStatusActionCell(op)}</td>` : ""}
  </tr>`;
}

function renderAdjusterReport() {
  const filter = reportFilter("adjuster");
  const selection = adjusterReportSelection();
  els.adjusterReportStatus.value = filter.status;
  renderReportFilterStatus("adjuster", els.adjusterReportStartInput, els.adjusterReportFutureDays, els.adjusterReportCount, selection);
  els.adjusterPrintContext.textContent = formatReportDateTime(new Date());
  els.adjusterReport.classList.toggle("report-show-all-table", selection.showAll);
  const headers = ["OT", "Articulo", "Maquina", "Herramental", "Kit", "Fecha inicio", "Hora inicio", "Fecha fin", "Hora fin", "Comentarios"];
  if (reportSourceAllowsOperationTracking()) headers.push("Estado");
  const body = selection.rows.map((op, index) => renderAdjusterReportRow(op, index, { statusActions: reportSourceAllowsOperationTracking() })).join("");
  els.adjusterReport.innerHTML = `<thead><tr>${headers.map((header) => `<th class="${header === "Estado" ? "report-status-action-column" : ""}">${header}</th>`).join("")}</tr></thead><tbody>${body || emptyTableRow(headers.length, "Sin cambios de herramental para el filtro seleccionado")}</tbody>`;
  bindPlanStatusActions(els.adjusterReport);
}

function renderSubcontractReport() {
  const filter = reportFilter("subcontract");
  const selection = filteredReportRows(subcontractRowsForReportWeek(filter.date), "subcontract", (row) => row.start);
  els.subcontractReportStatus.value = filter.status;
  renderReportFilterStatus("subcontract", els.subcontractReportStartInput, els.subcontractReportFutureDays, els.subcontractReportCount, selection);
  els.subcontractPrintContext.textContent = formatReportDateTime(new Date());
  els.subcontractReport.classList.toggle("report-show-all-table", selection.showAll);
  const statusActions = reportSourceAllowsOperationTracking();
  // DECISION DEL USUARIO 2026-12-03: la columna muestra PIEZAS, no dias de subcontrato.
  // La cantidad sale de la ficha de la OT (cantidad total, la misma que usa el reporte de
  // Liberacion y el caso de la OT cerrada de RULE-REP-028), no de los dias configurados.
  const headers = ["OT", "Articulo", "Tipo de subcontrato", "Piezas", "Fecha inicio", "Hora inicio", "Fecha fin", "Hora fin", "Comentarios"];
  if (statusActions) headers.push("Estado");
  const body = selection.rows.map((row) => {
    const missingType = !row.type;
    const missingPieces = !(row.pieces > 0);
    return `<tr>
      <td>${escapeHtml(row.ot)}</td>
      <td>${escapeHtml(row.article)}</td>
      <td class="${missingType ? "report-warning" : ""}">${escapeHtml(row.type || "FALTA CONFIGURAR")}</td>
      <td class="${missingPieces ? "report-warning" : ""}">${missingPieces ? "SIN CANTIDAD" : escapeHtml(formatMaterialQuantity(row.pieces))}</td>
      <td>${escapeHtml(formatReportDate(row.start))}</td>
      <td>${escapeHtml(formatReportTime(row.start))}</td>
      <td>${escapeHtml(formatReportDate(row.end))}</td>
      <td>${escapeHtml(formatReportTime(row.end))}</td>
      <td>${reportCommentEditor(row.operationIds, row.comment)}</td>
      ${statusActions ? `<td class="report-status-action-column">${subcontractPlanStatusCell(row)}</td>` : ""}
    </tr>`;
  }).join("");
  els.subcontractReport.innerHTML = `<thead><tr>${headers.map((header) => `<th class="${header === "Estado" ? "report-status-action-column" : ""}">${header}</th>`).join("")}</tr></thead><tbody>${body || emptyTableRow(headers.length, "Sin subcontratos para el filtro seleccionado")}</tbody>`;
  bindReportCommentInputs(els.subcontractReport);
  if (statusActions) bindPlanStatusActions(els.subcontractReport);
}

function subcontractPlanStatusCell(row) {
  const key = row.statusOperation ? operationCompletionKey(row.statusOperation) : "";
  if (!key) return "";
  const completed = row.statusCompleted;
  return `<button class="plan-status-action ${completed ? "reopen" : "complete"}" type="button" data-plan-status-key="${escapeHtml(key)}" aria-label="${completed ? "Cambiar a pendiente" : "Marcar completada"}" title="${completed ? "Reabrir operacion" : "Marcar completada"}"${operationPlanStatusActions.has(key) ? " disabled" : ""}>${completed ? "Reabrir" : "Completar"}</button>`;
}

function subcontractRowsForReportWeek(weekDate = state.reportWeekStart) {
  const grouped = new Map();
  for (const op of reportOperationsSource()) {
    if (!reportSnapshot && !isJobScheduled(op.ot)) continue;
    if (!isSubcontractAppOperation(op) && !op.subcontractType && !(Number(op.subcontractDays) > 0)) continue;
    const start = opStart(op);
    const end = opEnd(op);
    if (!start || !end) continue;
    const current = grouped.get(op.ot) || { ot: op.ot, starts: [], ends: [], operations: [], operationIds: [], comments: [], types: [], days: [], statuses: [] };
    current.starts.push(start);
    current.ends.push(end);
    current.operations.push(op.descripcion || `CT ${op.ct}`);
    current.operationIds.push(op.id);
    current.statuses.push(isPlanCompletedOperation(op, activePlanReportStatuses()));
    if (op.comentario) current.comments.push(op.comentario);
    if (op.subcontractType) current.types.push(op.subcontractType);
    if (Number(op.subcontractDays) > 0) current.days.push(Number(op.subcontractDays));
    grouped.set(op.ot, current);
  }
  return [...grouped.values()].map((group) => {
    const configuration = reportSnapshot ? {} : (state.otConfigurations[group.ot] || {});
    const workOrder = workOrderForOt(group.ot);
    // PIEZAS: la cantidad de la OT, no los dias de subcontrato (decision del usuario 2026-12-03).
    // Se resuelve en la fuente del reporte —el snapshot, si se esta viendo uno— igual que
    // `releaseReportRows`, y si la ficha ya no esta se usa el resumen de la OT cerrada, que es
    // de donde salen el articulo y la cantidad cuando la OT se cerro. Sin ficha ni resumen no se
    // inventa un 0 con forma de dato: la celda lo dice.
    const fuente = sourceStateForReports();
    const fichaFuente = workOrderForSource(fuente, group.ot) || workOrder;
    const resumenCierre = closedSummaryForSource(fuente, group.ot);
    const piezas = Number(fichaFuente?.quantity) || Number(closedSummaryFichaForOt(resumenCierre, group.ot).quantity) || 0;
    const reportOps = reportOperationsSource();
    const statusOperation = reportOps.find((op) => group.operationIds.includes(op.id));
    const completed = group.statuses.every(Boolean);
    return {
      ot: group.ot,
      article: workOrder?.item || state.operations.find((op) => op.ot === group.ot)?.parte || "",
      type: String(configuration.subcontractType || group.types[0] || "").trim().toUpperCase(),
      days: Math.max(0, Math.round(Number(configuration.subcontractDays || group.days[0] || 0))),
      pieces: piezas,
      start: new Date(Math.min(...group.starts.map((date) => date.getTime()))),
      end: new Date(Math.max(...group.ends.map((date) => date.getTime()))),
      operations: uniq(group.operations),
      operationIds: uniq(group.operationIds),
      comment: group.comments[0] || "",
      planStatus: completed ? "COMPLETADA_PLAN" : "PENDIENTE",
      statusOperation: statusOperation || null,
      statusCompleted: completed,
    };
  }).sort((a, b) => a.start - b.start || String(a.ot).localeCompare(String(b.ot), "es", { numeric: true }));
}

// La fuente del estado para un reporte: si se esta viendo un plan publicado (snapshot), los
// datos del ARTICULO/cantidad/ensamblado de cada OT vienen de ESE snapshot, no del borrador
// actual. Los otros reportes ya lo hacen (weeklyExecutiveSummary usa sourceState.workOrders,
// app.js:8805-8809); el reporte de Liberacion leia del borrador y por eso las OTs cerradas
// retiradas del borrador salian con el articulo en blanco (MEDIDO 2026-10-24, plan 19/10 v2).
function sourceStateForReports() {
  return reportSnapshot && reportSnapshot.snapshotId !== "draft" ? reportSnapshot : state;
}

function workOrderForSource(sourceState, ot) {
  const key = materialOtKey(ot);
  const list = Array.isArray(sourceState?.workOrders) ? sourceState.workOrders : [];
  return list.find((item) => materialOtKey(item?.ot) === key) || null;
}

function closedSummaryForSource(sourceState, ot) {
  const key = closedSummaryKeyForOt(ot, sourceState?.closedWorkOrderSummaries);
  if (!key) return null;
  return (sourceState?.closedWorkOrderSummaries || {})[key] || null;
}

function releaseReportRows() {
  const grouped = new Map();
  for (const op of reportOperationsSource()) {
    if (!isFinalReleaseOperation(op)) continue;
    if (!grouped.has(op.ot)) grouped.set(op.ot, []);
    grouped.get(op.ot).push(op);
  }
  const sourceState = sourceStateForReports();
  const rows = [];
  for (const [ot, operations] of grouped.entries()) {
    const sequenced = operations.slice().sort((a, b) => sequenceSort(a, b));
    const release = sequenced[0];
    const releaseMatch = finalReleaseOperationMatch(release);
    const date = opStart(release) || opEnd(release);
    // FIX 2026-10-24 (bug usuario, plan 19/10 v2): el articulo y la cantidad se resuelven desde
    // la fuente del reporte (el snapshot seleccionado) y NO del borrador actual. Con la ficha
    // fuera de `state.workOrders` (OT cerrada retirada del borrador), `workOrder` era null y el
    // articulo salia en blanco porque la operacion de liberacion (16OC/39OTD) no lleva `parte`.
    // Se toma de la PRIMERA operacion con `parte` del mismo OT, y como ultimo recurso del
    // resumen compacto de la OT cerrada, ambos en la fuente del reporte.
    const workOrder = workOrderForSource(sourceState, ot);
    const closed = closedSummaryForSource(sourceState, ot);
    // MEDIDO 2026-10-30 (OT 4111): el resumen compacto puede venir incompleto (item vacio).
    // Mismo rescate que en el Plan de la semana: primero la ficha viva, despues el espejo.
    const fichaCierre = closed ? closedSummaryFichaForOt(closed, ot) : {};
    const part = sequenced.find((operation) => String(operation.parte || "").trim())?.parte
      || workOrder?.item || closed?.item || String(fichaCierre.item || "") || "";
    const inspectionTotal = inspectionQuantityForOt(ot);
    const workOrderTotal = Number(workOrder?.quantity);
    const totalValue = inspectionTotal ?? (Number.isFinite(workOrderTotal) && workOrderTotal > 0 ? workOrderTotal : null);
    // `pendingPiecesForWorkOrder` devuelve 0 cuando no hay ficha (OT cerrada retirada del
    // borrador). Ese 0 no debe tapar el resumen compacto que sí se conserva, así que la
    // cantidad pendiente de la OT cerrada va ANTES del fallback a la ficha. Si el resumen vino
    // incompleto, sale de la ficha de cierre: pendientes si los hay, si no la cantidad total.
    const closedPending = closed
      ? (Number(closed.pendingQuantity) > 0 ? Number(closed.pendingQuantity)
          : (Number(closed.quantity) > 0 ? Number(closed.quantity)
            : (Number(fichaCierre.quantity) > 0
              ? Math.max(0, Number(fichaCierre.quantity) - (Number(fichaCierre.builtQuantity) || 0))
              : null)))
      : null;
    const livePending = Number(pendingPiecesForWorkOrder(workOrder));
    const quantityValue = totalValue
      ?? release.pendingPieces ?? release.cantPendiente
      ?? closedPending
      ?? (Number.isFinite(livePending) && livePending > 0 ? livePending : null)
      ?? 0;
    const quantity = Number.isFinite(Number(quantityValue)) ? Math.max(0, Number(quantityValue)) : 0;
    const inspectionBuilt = inspectionBuiltPiecesForOt(ot);
    // La cantidad ensamblada de una OT cerrada ya no está en la ficha (retirada del borrador):
    // se toma de la inspección viva y, si no llega, del resumen compacto que sí se conserva.
    // FIX 2026-10-24 (bug usuario, reporte Liberación, plan 19/10 v2): el `workOrder?.builtQuantity`
    // del snapshot (o del estado podado del borrador) está CONGELADO en 0 para una OT cerrada que se
    // ensambló después de publicar/retirar; con `??` ese 0 bloqueaba el valor real del resumen.
    // Se prioriza el resumen compacto (builtQuantity > 0) sobre la ficha congelada.
    const built = Math.max(0, Number(
      inspectionBuilt
      ?? (closed && Number(closed.builtQuantity) > 0 ? Number(closed.builtQuantity) : null)
      ?? workOrder?.builtQuantity
      ?? 0
    ));
    // El precio unitario es el MISMO con el que se valora la OT en el plan y en "Liberacion
    // real" (RULE-REP-021): precio manual de la OT -> ultima venta -> promedio -> precio de
    // referencia del catalogo.
    const unitPrice = releaseRealUnitPrice(ot, part);
    rows.push({
      ot,
      article: part,
      quantity,
      built,
      date,
      ct: releaseMatch?.ct || "",
      label: releaseMatch?.label || "16OC",
      releaseOp: release,
      // MEDIDO 2026-10-30 (pedido del usuario): "Liberacion final" muestra PRECIO UNITARIO y
      // PRECIO TOTAL despues de Ensamblado. DECIDIDO 2026-10-30: el total se calcula sobre el
      // ENSAMBLADO (lo que de verdad se libero), no sobre la cantidad de la OT: el reporte se
      // llama "Liberacion" y su columna de avance es Ensamblado.
      unitPrice,
      amount: unitPrice > 0 ? unitPrice * built : null,
    });
  }
  return rows.sort((a, b) => {
    const aTime = a.date ? a.date.getTime() : Number.POSITIVE_INFINITY;
    const bTime = b.date ? b.date.getTime() : Number.POSITIVE_INFINITY;
    return aTime - bTime || String(a.ot).localeCompare(String(b.ot), "es", { numeric: true });
  });
}

function renderReleaseReport() {
  if (!els.releaseReport) return;
  const rows = releaseReportRows();
  ensureInspectionWorkOrders(rows.map((row) => row.ot));
  if (els.releaseReportCount) els.releaseReportCount.textContent = `${rows.length} OT`;
  const statusActions = reportSourceAllowsOperationTracking();
  const headers = ["OT", "Articulo", "Cantidad", "Ensamblado", "P. unitario", "P. total", "Fecha"];
  if (statusActions) headers.push("Completar");
  const body = rows.map((row) => `<tr>
    <td>${escapeHtml(row.ot)}</td>
    <td>${escapeHtml(row.article)}</td>
    <td class="report-number">${escapeHtml(formatMaterialQuantity(row.quantity))}</td>
    <td class="report-number">${escapeHtml(formatMaterialQuantity(row.built))}</td>
    <td class="report-number">${row.unitPrice > 0 ? escapeHtml(formatCurrency(row.unitPrice)) : ""}</td>
    <td class="report-number">${row.amount > 0 ? escapeHtml(formatCurrency(row.amount)) : ""}</td>
    <td>${escapeHtml(row.date ? formatReportDate(row.date) : "SIN FECHA")}</td>
    ${statusActions ? `<td class="report-status-action-column">${planStatusActionCell(row.releaseOp)}</td>` : ""}
  </tr>`).join("");
  els.releaseReport.innerHTML = `<thead><tr>${headers.map((header) => `<th class="${header === "Completar" ? "report-status-action-column" : (header === "P. unitario" || header === "P. total" || header === "Cantidad" || header === "Ensamblado") ? "report-number" : ""}">${header}</th>`).join("")}</tr></thead><tbody>${body || emptyTableRow(headers.length, "No hay OTs con operacion 16OC / 39OTD en el plan seleccionado")}</tbody>`;
  if (statusActions) bindPlanStatusActions(els.releaseReport);
}

function exportReleaseXlsx() {
  const statusActions = reportSourceAllowsOperationTracking();
  const headers = ["OT", "Articulo", "Cantidad", "Ensamblado", "P. unitario", "P. total", "Fecha"];
  if (statusActions) headers.push("Completar");
  const rows = releaseReportRows().map((row) => {
    const cells = [
      row.ot,
      row.article,
      row.quantity,
      row.built,
      row.unitPrice > 0 ? Number(row.unitPrice.toFixed(2)) : "",
      row.amount > 0 ? Number(row.amount.toFixed(2)) : "",
      row.date ? formatReportDate(row.date) : "SIN FECHA",
    ];
    if (statusActions) {
      cells.push(isPlanCompletedOperation(row.releaseOp, activePlanReportStatuses()) ? "Completada" : "Pendiente");
    }
    return cells;
  });
  const bytes = buildXlsxBytes(headers, rows, "Liberacion final");
  downloadBlob(bytes, "liberacion-final-16oc-39otd.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
}

// =============================================================================
// LIBERACION REAL (RULE-SUP-078)
// -----------------------------------------------------------------------------
// QUE ES. Lo que NetSuite YA ensamblo, una fila por EVENTO de ensamble (no por OT), de la
// planta MM del Llano (ubicacion 1), de los ultimos 2 meses, y solo lo que viene de una
// orden de trabajo. La fuente es la tabla `ensambles_ot`, que la ingesta reescribe desde
// la accion `ensambles` del RESTlet 2246.
//
// EL MONTO NO SE GUARDA: SE CALCULA AQUI, CON EL PRECIO DEL PLAN. `effectiveUnitPriceForOt`
// es la MISMA funcion que valora la OT en el borrador (precio manual de la OT -> ultima
// venta de NetSuite -> precio de referencia del catalogo, el mas alto de los que existan, 0
// si ninguno). Por eso el monto del reporte no puede separarse del que muestra el plan, y
// por eso el precio no viaja en `ensambles_ot`: guardarlo lo congelaria en la ingesta.
//
// SE LEE SUELTA, NO DEL ESTADO. `ensambles_ot` no es estado del plan y no viaja en
// readCatalogs; el reporte la pide al abrirse. La cache es de la sesion de la pagina: si
// NetSuite ensambla algo nuevo, se ve al recargar, no en el siguiente render.
// =============================================================================
let releaseRealCache = { rows: [], error: "", loading: false, loaded: false, pending: null };
// MEDIDO 2026-10-30 (pedido del usuario): filtro EN VIVO del reporte "Liberacion real" por OT
// o articulo, mientras se escribe y sin pulsar nada. Vive en memoria de la pagina: es una vista
// del listado ya leido, no cambia `releaseRealCache.rows` ni lo que se exporta.
let releaseRealFilter = "";

/**
 * Normaliza un texto para comparar como lo espera quien escribe: sin acentos, sin distinguir
 * mayusculas y sin espacios repetidos. "C 590 UADE" encuentra "c590uade" y "C  590".
 */
function releaseRealSearchKey(value) {
  return String(value == null ? "" : value)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/\s+/g, "");
}

/**
 * Las filas de `rows` que contienen TODAS las palabras del filtro en la OT o en el articulo.
 * Cada palabra se busca suelta (asi "590 uad" encuentra "C 590 UADE"), y el comparador ignora
 * acentos y espacios internos, que es como la gente teclea folios y partes.
 */
function filterReleaseRealRows(rows, text) {
  const words = String(text || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.toUpperCase());
  if (!words.length) return Array.isArray(rows) ? rows.slice() : [];
  return (Array.isArray(rows) ? rows : []).filter((row) => {
    const haystack = releaseRealSearchKey(`${row.ot} ${row.article}`);
    return words.every((word) => haystack.includes(word));
  });
}

/**
 * Las filas del reporte, a partir de los eventos crudos de `ensambles_ot`.
 *
 * UNA FILA POR EVENTO, y por eso una OT puede aparecer varias veces (ensambles parciales
 * en fechas distintas, confirmado por el usuario el 2026-10-25). Desde el 2026-10-30 la OT
 * se muestra SOLA (sin "2.º de 3"): el usuario pidio que la numeracion parcial no aparezca,
 * y las filas con 0 piezas se omiten (ver releaseRealRows).
 *
 * ORDEN: de lo mas nuevo a lo mas viejo. Un evento sin fecha va al final (no se inventa una
 * fecha para ordenarlo). El desempate es por OT y luego por build_id, los dos descendentes,
 * para que dos eventos del mismo dia tengan un orden estable.
 */
/**
 * El precio unitario de UNA fila del reporte "Liberacion real".
 *
 * ORDEN (el que pidio el usuario el 2026-10-25, y el que ya usa el plan):
 *   1. `effectiveUnitPriceForOt(ot)`: precio de venta vivo de NetSuite (ultima venta/promedio)
 *      y, si no hay, el precio manual capturado para el articulo de la OT. Es la MISMA funcion
 *      que valora la OT en el borrador (`amountForOt`), asi que mientras la OT este en el plan
 *      el monto del reporte no puede separarse del que muestra el plan.
 *   2. Si la OT ya no esta en el estado (una OT cerrada de hace dos meses), `articleForOt`
 *      devuelve vacio y el paso 1 da 0. Entonces se usa el ARTICULO DEL PROPIO EVENTO (viene
 *      de NetSuite) para buscar el precio manual del catalogo.
 *   3. Si tampoco hay, el precio de referencia del catalogo (`referenceSalePrice`), que es el
 *      ultimo precio de venta que dejo el sync.
 *   4. Si no hay ninguno, 0. La fila se muestra en 0; no se inventa un precio.
 */
function releaseRealUnitPrice(ot, article) {
  const planPrice = Math.max(0, Number(effectiveUnitPriceForOt(ot)) || 0);
  if (planPrice >= 1) return planPrice;
  const part = articleKeyForPart(articleForOt(ot) || article || "");
  if (!part) return 0;
  const configuration = articleConfigurationValue(part) || {};
  const manualPrice = Math.max(0, Number(configuration.manualUnitPrice) || 0);
  if (manualPrice >= 1) return manualPrice;
  return Math.max(0, Number(configuration.referenceSalePrice) || 0);
}

/**
 * La fecha de un evento de ensamble ("2026-10-24") como Date LOCAL.
 *
 * POR QUE NO `new Date(texto)`. Ese constructor lee "2026-10-24" como medianoche UTC, y en
 * Mexico (UTC-6) cae el dia anterior: el reporte mostraria el ensamble un dia antes. Se parte
 * y se arma con el constructor de tres numeros, que es hora local. Es la misma regla que ya
 * usa el resto de la pagina para las fechas que llegan como texto.
 */
function parseEnsambleDate(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value == null ? "" : value));
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

function releaseRealRows(events) {
  const list = Array.isArray(events) ? events : [];
  const rows = list.map((ev) => {
    const ot = String((ev && ev.ot) || "");
    const article = String((ev && ev.article) || "");
    const quantity = Math.max(0, Number(ev && ev.quantity) || 0);
    const unitPrice = releaseRealUnitPrice(ot, article);
    return {
      buildId: String((ev && ev.buildId) || ""),
      date: parseEnsambleDate(ev && ev.date),
      ot: ot,
      article: article,
      description: String((ev && ev.description) || ""),
      quantity: quantity,
      unitPrice: unitPrice,
      amount: unitPrice * quantity,
    };
  });
  // MEDIDO 2026-10-30, DECISION DEL USUARIO: se omiten los eventos con piezas en 0.
  // En la tabla `ensambles_ot` hay filas con `cantidad = 0` (una OT que se "ensamblo"
  // pero la linea quedo en cero), y el reporte las mostraba con monto $0.00: ruido que
  // no representa una liberacion.
  const visibles = rows.filter((row) => row.quantity > 0);
  return visibles.sort((a, b) => {
    const at = a.date ? a.date.getTime() : Number.NEGATIVE_INFINITY;
    const bt = b.date ? b.date.getTime() : Number.NEGATIVE_INFINITY;
    if (at !== bt) return bt - at;
    return String(b.ot).localeCompare(String(a.ot), "es", { numeric: true })
      || String(b.buildId).localeCompare(String(a.buildId), "es", { numeric: true });
  });
}

/**
 * Lee `ensambles_ot` una vez por sesion (o de nuevo si `force`). Nunca deja la cache a medias.
 * `pending` guarda la promesa en vuelo: dos llamadas seguidas (abrir la pestana y pulsar
 * Exportar antes de que termine) esperan LA MISMA lectura en vez de disparar dos.
 */
function loadReleaseRealEvents(force) {
  if (releaseRealCache.pending) return releaseRealCache.pending;
  if (releaseRealCache.loaded && !force) return Promise.resolve();
  releaseRealCache.loading = true;
  releaseRealCache.pending = (async () => {
    const bridge = typeof PPSupabaseBridgeReplacement !== "undefined" ? PPSupabaseBridgeReplacement : null;
    if (!bridge || typeof bridge.getEnsambleEvents !== "function") {
      releaseRealCache = {
        rows: [],
        error: "Este build no trae el lector de ensambles (PPSupabaseBridgeReplacement.getEnsambleEvents).",
        loading: false,
        loaded: true,
        pending: null,
      };
      return;
    }
    try {
      const result = await bridge.getEnsambleEvents();
      releaseRealCache = {
        rows: releaseRealRows(result && result.data),
        error: result && result.ok ? "" : String((result && result.error) || "No se pudo leer ensambles_ot"),
        loading: false,
        loaded: true,
        pending: null,
      };
    } catch (error) {
      releaseRealCache = {
        rows: [],
        error: `No se pudo leer ensambles_ot (${String((error && error.message) || error)})`,
        loading: false,
        loaded: true,
        pending: null,
      };
    }
  })();
  return releaseRealCache.pending;
}

const RELEASE_REAL_HEADERS = ["Fecha", "OT", "Articulo", "Cantidad", "P. unitario", "Monto"];

function releaseRealIsNumericColumn(header) {
  return header === "Cantidad" || header === "P. unitario" || header === "Monto";
}

function releaseRealTotals(rows) {
  return rows.reduce((acc, row) => {
    acc.quantity += row.quantity;
    acc.amount += row.amount;
    return acc;
  }, { quantity: 0, amount: 0 });
}

async function renderReleaseRealReport(force) {
  if (!els.releaseRealReport) return;
  if (!releaseRealCache.loaded || force) {
    els.releaseRealReport.innerHTML = `<tbody>${emptyTableRow(RELEASE_REAL_HEADERS.length, "Leyendo ensambles...")}</tbody>`;
    await loadReleaseRealEvents(force);
  }
  const allRows = releaseRealCache.rows;
  // El filtro en vivo se aplica sobre lo ya leido: PZAS, montos, el conteo y el pie se
  // recalculan sobre lo que se ve, para que el total coincida con las filas de la pantalla.
  const rows = filterReleaseRealRows(allRows, releaseRealFilter);
  const totals = releaseRealTotals(rows);
  if (els.releaseRealFilterCount) {
    els.releaseRealFilterCount.textContent = releaseRealFilter.trim()
      ? `${rows.length} de ${allRows.length} ensambles`
      : `${allRows.length} ensamble${allRows.length === 1 ? "" : "s"}`;
  }
  if (els.releaseRealReportCount) {
    els.releaseRealReportCount.textContent = `${rows.length} ensamble${rows.length === 1 ? "" : "s"} · ${formatMaterialQuantity(totals.quantity)} pzs`;
  }
  const head = `<thead><tr>${RELEASE_REAL_HEADERS.map((header) => `<th class="${releaseRealIsNumericColumn(header) ? "report-number" : ""}">${header}</th>`).join("")}</tr></thead>`;
  const body = rows.map((row) => {
    return `<tr>
    <td>${escapeHtml(row.date ? formatReportDate(row.date) : "SIN FECHA")}</td>
    <td>${escapeHtml(row.ot)}</td>
    <td>${escapeHtml(row.article)}</td>
    <td class="report-number">${escapeHtml(formatMaterialQuantity(row.quantity))}</td>
    <td class="report-number">${escapeHtml(formatCurrency(row.unitPrice))}</td>
    <td class="report-number">${escapeHtml(formatCurrency(row.amount))}</td>
  </tr>`;
  }).join("");
  const foot = rows.length
    ? `<tfoot><tr><td colspan="3">Total</td><td class="report-number">${escapeHtml(formatMaterialQuantity(totals.quantity))}</td><td></td><td class="report-number">${escapeHtml(formatCurrency(totals.amount))}</td></tr></tfoot>`
    : "";
  const vacio = releaseRealCache.error
    || (releaseRealFilter.trim() && allRows.length
      ? `Ningun ensamble coincide con "${releaseRealFilter.trim()}"`
      : "No hay ensambles en los ultimos 2 meses para la planta MM del Llano");
  els.releaseRealReport.innerHTML = `${head}<tbody>${body || emptyTableRow(RELEASE_REAL_HEADERS.length, vacio)}</tbody>${foot}`;
}

function exportReleaseRealXlsx() {
  if (!releaseRealCache.loaded) {
    loadReleaseRealEvents(false).then(() => exportReleaseRealXlsx());
    return;
  }
  const rows = releaseRealCache.rows.map((row) => [
    row.date ? formatReportDate(row.date) : "SIN FECHA",
    row.ot,
    row.article,
    Number(row.quantity.toFixed(2)),
    Number(row.unitPrice.toFixed(2)),
    Number(row.amount.toFixed(2)),
  ]);
  const bytes = buildXlsxBytes(RELEASE_REAL_HEADERS, rows, "Liberacion real");
  downloadBlob(bytes, "liberacion-real.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
}

// =============================================================================
// REPORTE FALTANTES (MEDIDO 2026-10-31, pedido del usuario)
// Demanda: OV abiertas + OTs activas. Faltante = max(OV, pend_OTs) - existencia.
// Solo artículos de planta MM del Llano con Faltante > 0.
// Subensambles recursivos: padre solo su demanda, componente = fila plana.
// Tabla: artículo una vez, una fila por OV debajo.
// =============================================================================

function faltantesRows() {
  var wo = state.workOrders || [];
  var mats = state.materials || [];
  var inv = state.inventory || [];
  var sos = state.salesOrders || [];
  var arts = state.items || [];
  // DESCRIPCION DEL ARTICULO (pedido del usuario 2026-11-01): la columna va despues de
  // "Articulo" y sale de `items.descripcion` (la ingesta si la trae: 2536 filas).
  var descripcionItem = {};
  for (var ad = 0; ad < arts.length; ad++) {
    var cod = String(arts[ad].code || "").trim().toUpperCase();
    if (!cod) continue;
    descripcionItem[cod] = String(arts[ad].description || "").trim();
  }
  // MEDIDO 2026-10-31: solo articulos tipo Assembly que tengan inventario
  // fisico > 0 en Planta MM del Llano. Items de otras plantas con stock 0
  // (como BA 400/600/700 SMNE) se excluyen automaticamente.
  var ensamblesMM = new Set();
  for (var ai = 0; ai < arts.length; ai++) {
    if (arts[ai].type !== "ASSEMBLY") continue;
    ensamblesMM.add(arts[ai].code.toUpperCase());
  }
  // Ubicacion del maestro: MEDIDO 2026-11-01 contra Supabase (`items.ubicacion` esta en el
  // esquema pero la ingesta la deja NULL en las 2536 filas). Por eso NO se puede filtrar por
  // ella: hacerlo deja el reporte en 0 padres. El criterio real es el inventario fisico en
  // Planta MM del Llano (`existencia`), que es el dato que si llega.
  var existencia = {};
  for (var i = 0; i < inv.length; i++) {
    var row = inv[i];
    if (String(row.location || "").toUpperCase() === "PLANTA MM DEL LLANO" && Number(row.physical) > 0) {
      existencia[String(row.item).trim().toUpperCase()] = (existencia[String(row.item).trim().toUpperCase()] || 0) + Number(row.physical);
    }
  }
  var demandaOV = {};
  for (var s = 0; s < sos.length; s++) {
    var so = sos[s];
    var est = String(so.status || "").toUpperCase();
    if (est.indexOf("CERRAD") >= 0 || est.indexOf("CLOSED") >= 0 || est.indexOf("FACTURAD") >= 0) continue;
    for (var l = 0; l < (so.lines || []).length; l++) {
      var item = String(so.lines[l].item || "").trim().toUpperCase();
      if (!item) continue;
      // MEDIDO 2026-11-01 contra Supabase: las OVs traen lineas de impuesto y servicio
      // ("IVA 16 %" pendiente 93, "IVA 0 %" pendiente 36). No son articulos: no tienen
      // existencia, no tienen OT y no se producen, asi que aparecian como los mayores
      // "faltantes" del reporte. Se descartan por nombre y por tasa.
      if (/^IVA\b/.test(item) || /\bIVA\b/.test(item)) continue;
      if (/^IMPUESTO\b/.test(item) || /\bFLETE\b/.test(item) || /\bSERVICIO\b/.test(item)) continue;
      if (!demandaOV[item]) { demandaOV[item] = { cat: 0, ovs: [] }; }
      // DECISION DEL USUARIO 2026-11-01: en la OV se descuenta lo YA ENVIADO. La demanda es
      // `cantidad - enviado` (el RESTlet ya la manda como `pendiente`, y se usa
      // `cantidad - enviado` cuando esa columna no viene).
      var linea = so.lines[l];
      var cantidadLinea = Math.max(0, Number(linea.cantidad) || 0);
      var enviadoLinea = Number(linea.enviado);
      var pend;
      if (Number.isFinite(Number(linea.pendiente))) {
        pend = Number(linea.pendiente);
      } else if (Number.isFinite(cantidadLinea) && Number.isFinite(enviadoLinea)) {
        pend = cantidadLinea - enviadoLinea;
      } else {
        pend = cantidadLinea;
      }
      var absPend = Math.abs(pend) || 0;
      // DECISION DEL USUARIO 2026-11-08: la OV se sigue viendo aunque ya este surtida o
      // empacada, pero la parte ya cubierta NO es demanda. El RESTlet manda
      // `pendiente = cantidad - quantityshiprecv`, asi que lo surtido es `cantidad - pendiente`.
      //   - linea totalmente surtida: cantidad 0, surtido 5 -> se muestra tachada y no suma.
      //   - linea parcial: surtido 5 + pendiente 5 -> se ven las dos, solo suma el pendiente.
      var surtido = Math.max(0, cantidadLinea - absPend);
      demandaOV[item].ovs.push({ folio: so.folio, cantidad: absPend, surtido: surtido, fecha: so.date });
      if (absPend > 0) demandaOV[item].cat += absPend;
    }
  }
  var otPorArt = {};
  for (var w = 0; w < wo.length; w++) {
    var orow = wo[w];
    if (orow.cerrada) continue;
    var art = String(orow.item || "").trim().toUpperCase();
    if (!art) continue;
    // DECISION DEL USUARIO 2026-11-01: en la OT se descuenta lo YA ENSAMBLADO.
    //   cantidad     = lo que la OT pide fabricar (no cambia al avanzar).
    //   ensamblada   = lo que ya se ensamblo (work_orders.cant_ensamblada del espejo).
    //   pendiente    = cantidad - ensamblada: lo que TODAVIA se va a fabricar, que es lo unico
    //                  que puede cubrir una demanda. Lo ya ensamblado no se cuenta dos veces:
    //                  esa pieza existe, y si esta en el almacen ya la suma `existencia`.
    // Se calcula aqui y no se lee `pendingQuantity` del lector a proposito: ese campo trae la
    // heuristica "un 0 sin avance no es evidencia" (supabase-reader mapWorkOrders), que en una
    // OT planificada devuelve la cantidad completa. Para cubrir demanda, la resta directa es la
    // cuenta que la persona puede verificar en pantalla.
    var cantidadOt = Number(orow.quantity || 0);
    var ensambladaOt = Number(orow.builtQuantity || 0);
    var pend = Math.max(0, cantidadOt - ensambladaOt);
    if (!otPorArt[art]) { otPorArt[art] = { cat: 0, ots: [] }; }
    otPorArt[art].cat += pend;
    if (pend > 0) otPorArt[art].ots.push({ ot: orow.ot, cantidad: pend });
  }
  var grafo = {};
  for (var m = 0; m < mats.length; m++) {
    var padre = String(mats[m].assembly || "").trim().toUpperCase();
    var hijo = String(mats[m].component || "").trim().toUpperCase();
    if (!padre || !hijo) continue;
    if (!grafo[padre]) grafo[padre] = [];
    grafo[padre].push({ c: hijo, req: Math.max(0, Number(mats[m].required) || 0) });
  }
  var demCache = {};
  var visitando = new Set();
  function demRec(art) {
    if (demCache[art]) return demCache[art];
    if (visitando.has(art)) return { ov: 0, ot: 0, he: 0, hi: [] };
    visitando.add(art);
    var propOv = (demandaOV[art] || {}).cat || 0;
    var propOt = (otPorArt[art] || {}).cat || 0;
    var res = { ov: propOv, ot: propOt, he: 0, hi: [] };
    var falta = Math.max(propOv, propOt) - (existencia[art] || 0);
    var faltaOV_loc = Math.max(0, propOv - (existencia[art] || 0) - (otPorArt[art] || {}).cat || 0);
    if (falta > 0 && grafo[art]) {
      for (var i2 = 0; i2 < grafo[art].length; i2++) {
        var h = grafo[art][i2];
        if (visitando.has(h.c)) continue;
        var hijo = demRec(h.c);
        if (falta > 0) {
          var heredado = faltaOV_loc * h.req;
          res.hi.push({ c: h.c, he: heredado, hi: hijo });
        }
      }
    }
    demCache[art] = res;
    visitando.delete(art);
    return res;
  }
  var todasClaves = new Set(Object.keys(grafo));
  Object.keys(demandaOV).forEach(function(k) { todasClaves.add(k); });
  Object.keys(otPorArt).forEach(function(k) { todasClaves.add(k); });
  todasClaves.forEach(function(k) { demRec(k); });
  var grupos = [];
  var hijos = [];
  var proc = new Set();
  // CONSUMIDORES POR ARTICULO: las OTs abiertas que usan el articulo como subensamble, con la
  // cantidad que todavia deben surtirle (`requerido - emitido`). Alimenta la columna OV/OT
  // (DECISION DEL USUARIO 2026-11-01): esa columna muestra lo que CONSUME el articulo; las OTs
  // que lo FABRICAN van en OT (cant.).
  var consumidoresPorArt = {};
  var otsAbiertasSet = new Set();
  for (var wc = 0; wc < wo.length; wc++) {
    if (wo[wc].cerrada) continue;
    var otConsumo = String(wo[wc].ot || "").trim().toUpperCase();
    if (otConsumo) otsAbiertasSet.add(otConsumo);
  }
  for (var mc = 0; mc < mats.length; mc++) {
    var fm = mats[mc];
    if (!otsAbiertasSet.has(String(fm.ot || "").trim().toUpperCase())) continue;
    var cmp = String(fm.component || "").trim().toUpperCase();
    if (!cmp) continue;
    var reqC = Math.max(0, Number(fm.required) || 0);
    var emiC = Math.max(0, Number(fm.issued) || 0);
    var demC = reqC > 0 ? Math.max(0, reqC - emiC) : Math.max(0, Number(fm.pending) || 0);
    if (demC <= 0) continue;
    if (!consumidoresPorArt[cmp]) consumidoresPorArt[cmp] = [];
    var yaConsumo = consumidoresPorArt[cmp].filter(function (x) { return x.ot === String(fm.ot).trim(); })[0];
    if (yaConsumo) yaConsumo.cantidad += demC;
    else consumidoresPorArt[cmp].push({ ot: String(fm.ot).trim(), cantidad: demC });
  }
  var keys = Object.keys(demCache);
  for (var k = 0; k < keys.length; k++) {
    var key = keys[k];
    proc.add(key);
    var d = demCache[key];
    // FORMULA DEL FALTANTE (DECISION DEL USUARIO 2026-11-01):
    //     faltante = OV/OT - existencia - OT (cant.)
    // o, leido como lo dicto: existencia MENOS la demanda OV/OT MAS lo que las OTs abiertas
    // todavia van a fabricar, cambiado de signo.
    //   - OV/OT = demanda (OV pendiente = cantidad - enviado; o lo que las OTs abiertas deben
    //     consumir del componente).
    //   - OT (cant.) = cobertura (OTs abiertas que fabrican el articulo = cantidad - ensamblada).
    // Solo entra a la lista el que queda POSITIVO: con 0 o negativo esta cubierto.
    var demandaTotal = d.ov;
    var coberturaOt = (otPorArt[key] || {}).cat || 0;
    var faltaOV = demandaTotal - (existencia[key] || 0) - coberturaOt;
    if (faltaOV <= 0) continue;
    // MEDIDO 2026-11-26 (corregido): antes filtraba tambien por `itemsConInvMM`, que excluia
    // articulos nuevos con demanda de OV pero sin inventario (AM K180-18308, SO3049). El filtro
    // original (2026-11-01) pretendia limitar a Planta MM del Llano porque `items.ubicacion`
    // viene NULL, pero dejar fuera articulos con demanda real era un falso negativo. Ahora solo
    // se exige que sea Assembly en el catalogo; el que no tenga demanda cae solo por faltaOV <= 0.
    if (!ensamblesMM.has(key)) continue;
    grupos.push({ articulo: key, descripcion: descripcionItem[key] || "", existencia: Number(existencia[key]) || 0, ots: (otPorArt[key] || {}).ots || [], otsConsumo: consumidoresPorArt[key] || [], pendiente: coberturaOt, faltante: faltaOV, ovs: (demandaOV[key] || {}).ovs || [], hijos: d.hi });
  }
  // SUBENSAMBLES DESDE LAS OTs ABIERTAS (MEDIDO 2026-11-01 contra Supabase).
  //
  // POR QUE NO POR HERENCIA DEL PADRE. Antes el hijo se calculaba heredando el faltante del
  // padre (`faltaOV_loc * requerido`) recorriendo el BOM del padre. MEDIDO: los 8 padres del
  // reporte (BA 350, BA 1200, CP 548 CD, 9295, AAML 419 CCE, 3111684, SSC 300 GT-800,
  // 700-640) NO tienen una sola fila en `materials`, o sea que el resultado era siempre 0
  // subensambles. `materials` no es el BOM del articulo: es la lista de materiales DE CADA OT
  // (286 filas, todas de OTs abiertas de las 173 que hay).
  //
  // POR QUE LAS OTs ABIERTAS SI SIRVEN. La demanda de un componente es lo que las OTs abiertas
  // todavia tienen que consumir: `pendiente` de la fila (o `requerido - emitido` si no viene).
  // Se resta la existencia fisica en MM del Llano; lo que sobra es el faltante del subensamble.
  // No depende del BOM maestro, que la ingesta no trae. MEDIDO con los datos reales: pasa de 0
  // a 41 componentes con faltante (29 Assembly + 12 INVTPART).
  //
  // PROTOTIPO SE OMITE (DECISION DEL USUARIO 2026-11-01): la OT 4037 pide 1000 piezas de
  // `PROTOTIPO` y acapara el primer lugar de la lista con un articulo de prueba.
  var hijosPorArt = {};
  var OTS_ABIERTAS = new Set();
  for (var wa = 0; wa < wo.length; wa++) {
    if (wo[wa].cerrada) continue;
    var otAb = String(wo[wa].ot || "").trim().toUpperCase();
    if (otAb) OTS_ABIERTAS.add(otAb);
  }
  for (var m3 = 0; m3 < mats.length; m3++) {
    var filaMat = mats[m3];
    if (!OTS_ABIERTAS.has(String(filaMat.ot || "").trim().toUpperCase())) continue;
    var comp = String(filaMat.component || "").trim().toUpperCase();
    if (!comp) continue;
    if (comp === "PROTOTIPO") continue;
    // LA CANTIDAD ES LO QUE FALTA CONSUMIR, NO LO REQUERIDO EN BRUTO.
    //   requerido  = lo que la OT pide del componente, tal como viene en su BOM.
    //   emitido    = lo que YA SE ENTREGO/surtio a la OT (materials.emitido).
    //   pendiente  = requerido - emitido: lo que TODAVIA falta surtir.
    // Restar lo emitido es lo que evita contar como falta algo que ya salio del almacen.
    // Se calcula con `requerido - emitido` (no con `materials.pendiente`, que MEDIDO
    // 2026-11-01 traia valores que no cuadraban con la fila) y solo se usa `pendiente` del
    // espejo como respaldo cuando `requerido` viene en 0, para no perder la fila.
    var req = Math.max(0, Number(filaMat.required) || 0);
    var emitido = Math.max(0, Number(filaMat.issued) || 0);
    var pendCampo = Number(filaMat.pending);
    var demandaComp = req > 0
      ? Math.max(0, req - emitido)
      : (Number.isFinite(pendCampo) ? Math.max(0, pendCampo) : 0);
    if (demandaComp <= 0) continue;
    if (!hijosPorArt[comp]) {
      hijosPorArt[comp] = {
        articulo: comp,
        descripcion: descripcionItem[comp] || "",
        existencia: Number(existencia[comp]) || 0,
        ots: [],
        pendiente: (otPorArt[comp] || {}).cat || 0,
        heredado: 0,
        faltante: 0,
        ovs: (demandaOV[comp] ? demandaOV[comp].ovs.slice() : []),
      };
    }
    hijosPorArt[comp].heredado += demandaComp;
    var otDeLaFila = String(filaMat.ot || "").trim();
    var acumulada = hijosPorArt[comp].ots.filter(function (x) { return String(x.ot) === otDeLaFila; })[0];
    if (!acumulada && otDeLaFila) {
      hijosPorArt[comp].ots.push({ ot: otDeLaFila, cantidad: demandaComp });
    } else if (acumulada) {
      // Una OT puede pedir el mismo componente en varias lineas: la columna muestra la suma,
      // que es lo que esa OT de verdad va a consumir.
      acumulada.cantidad += demandaComp;
    }
  }
  // El faltante se decide al final, con la demanda de OT ya agregada por componente y con la
  // MISMA formula que los padres (DECISION DEL USUARIO 2026-11-01):
  //     faltante = OV/OT - existencia - OT (cant.)
  // Aqui OV/OT son las OTs abiertas que lo CONSUMEN (`materials`) y OT (cant.) son las OTs
  // abiertas que lo FABRICAN (`work_orders`), ya netas de lo ensamblado. Solo entra a la lista
  // el que queda POSITIVO: con 0 o negativo esta cubierto.
  //
  // MEDIDO 2026-11-01 (CKW-7): la demanda de `materials` NO es cobertura. La OT 4144 no
  // produce CKW-7: se lo come. La cobertura son las OTs que lo fabrican, que es la otra fuente.
  var hijos = Object.keys(hijosPorArt).map(function (k) {
    var f = hijosPorArt[k];
    // f.ots = OTs que lo CONSUMEN (van en OV/OT). f.otsFabricantes = OTs que lo FABRICAN
    // (van en OT (cant.), con su folio y su cantidad pendiente).
    f.otsFabricantes = ((otPorArt[k] || {}).ots || []).map(function (o) { return { ot: o.ot, cantidad: o.cantidad }; });
    // La columna OT (cant.) SOLO lleva OTs que FABRICAN el articulo: `otPorArt[art].ots`.
    // Si no hay ninguna (materia comprada, o ninguna OT abierta lo produce) la celda queda
    // VACIA. No se rellena con la demanda de `materials`: esa es lo que CONSUME el articulo.
    f.pendiente = (otPorArt[k] || {}).cat || 0;
    f.faltante = f.heredado - f.existencia - f.pendiente;
    return f;
  }).filter(function (f) { return f.faltante > 0; });
  grupos.sort(function(a,b) { return b.faltante - a.faltante || a.articulo.localeCompare(b.articulo, "es"); });
  hijos.sort(function(a,b) { return b.faltante - a.faltante; });
  // METRICAS VIVAS PARA EL TABLERO SEMANAL COMP P2. Se exponen en el mismo
  // resultado sin cambiar `grupos` ni `hijos` (el reporte Faltantes conserva su
  // calculo y su salida). Para cada articulo: demanda OV, demanda de materiales
  // de OTs abiertas, cobertura de OTs abiertas, existencia de Planta 1 y
  // demanda neta = demanda OV + demanda OT - cobertura OT.
  var metricas = {};
  var clavesMetrica = new Set(
    Object.keys(demandaOV).concat(Object.keys(otPorArt)).concat(Object.keys(hijosPorArt)).concat(Object.keys(existencia))
  );
  clavesMetrica.forEach(function(codigo) {
    var demandaOvArt = (demandaOV[codigo] || {}).cat || 0;
    var demandaOtArt = (hijosPorArt[codigo] || {}).heredado || 0;
    var coberturaOtArt = (otPorArt[codigo] || {}).cat || 0;
    var existenciaArt = Number(existencia[codigo]) || 0;
    var demandaNetaArt = demandaOvArt + demandaOtArt - coberturaOtArt;
    metricas[codigo] = {
      articulo: codigo,
      descripcion: descripcionItem[codigo] || "",
      demandaOV: demandaOvArt,
      demandaOT: demandaOtArt,
      coberturaOT: coberturaOtArt,
      demandaNeta: demandaNetaArt,
      existencia: existenciaArt,
      base: Math.max(0, demandaNetaArt - existenciaArt),
    };
  });
  return { grupos: grupos, hijos: hijos, metricas: metricas };
}

// CELDA DE UNA OV (DECISION DEL USUARIO 2026-11-08): la cantidad ya surtida o empacada se
// muestra TACHADA y no suma al faltante. Una sola regla visual, sin letras ni colores, para
// que se lea igual al imprimir en blanco y negro. `5 + 5` = 5 surtidas + 5 pendientes.
function faltanteOvCelda(ov) {
  var pendiente = Math.max(0, Number(ov.cantidad) || 0);
  var surtido = Math.max(0, Number(ov.surtido) || 0);
  var cantidades = [];
  if (surtido > 0) cantidades.push("<s>" + formatMaterialQuantity(surtido) + "</s>");
  if (pendiente > 0) cantidades.push(formatMaterialQuantity(pendiente));
  if (!cantidades.length) cantidades.push(formatMaterialQuantity(0));
  return "OV " + escapeHtml(ov.folio) + " (" + cantidades.join(" + ") + ")";
}

function faltanteClasificacionCelda(articulo) {
  var clasificacion = faltanteSemanalClasificacion(articulo);
  if (clasificacion) {
    return "<span class=\"faltante-clasificacion-valor\">" + escapeHtml(clasificacion) + "</span>";
  }
  var core = faltanteSemanalModulo();
  var opciones = ["P1", "P2", "COMP P1", "COMP P2", "MP P1", "MP P2"];
  if (core && core.CLASIFICACIONES && core.CLASIFICACIONES.length) opciones = core.CLASIFICACIONES;
  return "<select class=\"faltante-clasificacion-select\" data-faltante-clasificacion=\"" + escapeHtml(articulo) + "\" aria-label=\"Clasificar " + escapeHtml(articulo) + "\"><option value=\"\" selected disabled>Sin clasificar</option>"
    + opciones.map(function(c) { return "<option value=\"" + escapeHtml(c) + "\">" + escapeHtml(c) + "</option>"; }).join("")
    + "</select>";
}

function renderFaltantesReport() {
  var el = document.getElementById("faltantesReport");
  if (!el) return;
  var data = faltantesRows();
  var wrapper = el.closest(".table-wrap") || el.parentElement;
  var searchEl = wrapper ? wrapper.querySelector(".faltantes-search") : null;
  if (!searchEl) {
    searchEl = document.createElement("input");
    searchEl.className = "faltantes-search search-input";
    searchEl.type = "search";
    searchEl.placeholder = "Buscar artículo...";
    searchEl.oninput = function() { filterFaltantesRows(); };
    if (wrapper) wrapper.insertBefore(searchEl, el);
  }
  window._faltantesData = data;
  var query = (searchEl.value || "").trim().toUpperCase();
  var rowsHtml = "";
  // COLUMNAS DE LA TABLA (DECISION DEL USUARIO 2026-11-01 + clasificacion 2026-12-28).
  // "Cant." se quita y la cantidad viaja junto a la referencia en el mismo formato que
  // las OTs: `OV SO2650 (200)`. La columna Clasificación muestra la clasificación fija;
  // solo las filas SIN clasificar tienen selector. P2, COMP P2 y MP P2 se ocultan del
  // reporte Faltantes (COMP P2 vive en el tablero semanal).
  for (var gi = 0; gi < data.grupos.length; gi++) {
    var g = data.grupos[gi];
    if (!faltanteSemanalVisibleEnFaltantes(g.articulo)) continue;
    if (query && g.articulo.toUpperCase().indexOf(query) < 0) continue;
    // OV/OT DEL PADRE: las OVs que consumen el articulo MAS las OTs que lo consumen como
    // subensamble, en la MISMA columna (DECISION DEL USUARIO 2026-11-01). La columna aparte
    // "Consume (OT)" fue un error mio y se quita: no se establecio asi.
    var consumidoras = (g.otsConsumo || []).map(function(o) { return "OT " + escapeHtml(o.ot) + " (" + formatMaterialQuantity(o.cantidad) + ")"; });
    // OT (cant.): SOLO las OTs que FABRICAN el articulo (cobertura de la demanda). MEDIDO
    // 2026-11-01 (reporte del usuario): en los padres salia siempre vacia porque el render
    // usaba la lista de consumo; y en los subensambles salia `OT 15` sin folio. Es `g.ots`,
    // que se arma con `otPorArt` (work_orders del articulo), no con la demanda.
    var fabricantesStr = (g.ots || []).map(function(o) { return "OT " + escapeHtml(o.ot) + " (" + formatMaterialQuantity(o.cantidad) + ")"; }).join(", ");
    // DECISION DEL USUARIO 2026-11-08: UNA SOLA FILA por articulo. Todas sus OVs van en la
    // MISMA celda separadas por `·`, y sus fechas en la MISMA celda de Fecha, para que la
    // persona vea de un golpe todo lo que demanda ese articulo. La cantidad ya surtida va
    // tachada (no suma) y la pendiente normal.
    var ovsOrdenados = (g.ovs || []).slice().sort(function(a,b) { return String(b.fecha).localeCompare(String(a.fecha), "es", { numeric: true }); });
    var ovTexto = ovsOrdenados.length
      ? ovsOrdenados.map(faltanteOvCelda).join(" · ")
      : consumidoras.join(" · ");
    var fechaTexto = ovsOrdenados
      .map(function(o) { return String(o.fecha || ""); })
      .filter(function(x) { return x; })
      .map(escapeHtml)
      .join(" · ");
    rowsHtml += "<tr" + (g.hijos.length ? " data-comp-padre=\"" + escapeHtml(g.articulo) + "\"" : "") + " data-articulo=\"" + escapeHtml(g.articulo) + "\"><td>" + escapeHtml(g.articulo) + "</td><td class=\"faltante-clasificacion-cell\">" + faltanteClasificacionCelda(g.articulo) + "</td><td>" + escapeHtml(g.descripcion || "") + "</td><td>" + formatMaterialQuantity(g.existencia) + "</td><td>" + ovTexto + "</td><td>" + fechaTexto + "</td><td>" + fabricantesStr + "</td><td><strong>" + formatMaterialQuantity(g.faltante) + "</strong></td></tr>";
  }
  for (var ci = 0; ci < data.hijos.length; ci++) {
    var f = data.hijos[ci];
    if (!faltanteSemanalVisibleEnFaltantes(f.articulo)) continue;
    if (query && f.articulo.toUpperCase().indexOf(query) < 0) continue;
    // OV/OT DEL SUBENSAMBLE (DECISION DEL USUARIO 2026-11-01): la MISMA columna lleva las OVs
    // que consumen el articulo y las OTs que lo consumen como subensamble. De aqui sale su
    // demanda. OT (cant.) lleva aparte las OTs que lo FABRICAN, que es lo que le da cobertura.
    // Misma regla que los padres: una fila, todas las OVs y fechas juntas, surtido tachado.
    var ovsHijo = (f.ovs || []).slice().sort(function(a,b) { return String(b.fecha).localeCompare(String(a.fecha), "es", { numeric: true }); });
    var ovCell = ovsHijo.length
      ? ovsHijo.map(faltanteOvCelda).join(" · ")
      : f.ots.map(function(o) { return "OT " + escapeHtml(o.ot) + " (" + formatMaterialQuantity(o.cantidad) + ")"; }).join(" · ");
    var ovFecha = ovsHijo
      .map(function(o) { return String(o.fecha || ""); })
      .filter(function(x) { return x; })
      .map(escapeHtml)
      .join(" · ");
    // OT (cant.): las OTs que FABRICAN el articulo, netas de lo ensamblado, con folio y
    // cantidad: `OT 3050 (15)`. MEDIDO 2026-11-01: antes salia `OT 15`, sin folio.
    var otCantStr = (f.otsFabricantes && f.otsFabricantes.length)
      ? f.otsFabricantes.map(function(o) { return "OT " + escapeHtml(o.ot) + " (" + formatMaterialQuantity(o.cantidad) + ")"; }).join(", ")
      : "";
    rowsHtml += "<tr style=\"opacity:.7\" data-articulo=\"" + escapeHtml(f.articulo) + "\"><td>" + escapeHtml(f.articulo) + "</td><td class=\"faltante-clasificacion-cell\">" + faltanteClasificacionCelda(f.articulo) + "</td><td>" + escapeHtml(f.descripcion || "") + "</td><td>" + formatMaterialQuantity(f.existencia) + "</td><td>" + ovCell + "</td><td>" + ovFecha + "</td><td>" + otCantStr + "</td><td><strong>" + formatMaterialQuantity(f.faltante) + "</strong></td></tr>";
  }
  if (!rowsHtml) {
    rowsHtml = "<tr><td colspan=\"8\" class=\"report-empty-state\">" + (query ? "Sin resultados para \"" + escapeHtml(searchEl.value) + "\"" : "Sin articulos con faltante visible. Pulsa Sincronizar para traer datos actualizados.") + "</td></tr>";
  }
  el.innerHTML = "<colgroup><col class=\"col-articulo\"><col class=\"col-clasificacion\"><col class=\"col-descripcion\"><col class=\"col-existencia\"><col class=\"col-ov\"><col class=\"col-fecha\"><col class=\"col-fabricantes\"><col class=\"col-faltante\"></colgroup><thead><tr><th>Artículo</th><th>Clasificación</th><th>Descripción</th><th>Existencia</th><th>OV/OT</th><th>Fecha</th><th>OT (cant.)</th><th>Faltante</th></tr></thead><tbody>" + rowsHtml + "</tbody>";
}

function filterFaltantesRows() {
  var searchEl = document.querySelector(".faltantes-search");
  if (!searchEl) return;
  var query = (searchEl.value || "").trim().toUpperCase();
  var table = document.getElementById("faltantesReport");
  if (!table) return renderFaltantesReport();
  var rows = Array.from(table.querySelectorAll("tbody tr"));
  var any = false;
  for (var ri = 0; ri < rows.length; ri++) {
    var art = (rows[ri].getAttribute("data-articulo") || "").toUpperCase();
    var match = !query || art.indexOf(query) >= 0;
    rows[ri].style.display = match ? "" : "none";
    if (match) any = true;
  }
  var empty = table.querySelector("tbody tr.report-empty-state");
  if (!any && !empty) {
    var td = document.createElement("td");
    td.colSpan = 8;
    td.className = "report-empty-state";
    td.textContent = "Sin resultados para \"" + searchEl.value + "\"";
    var tr = document.createElement("tr");
    tr.appendChild(td);
    table.querySelector("tbody").appendChild(tr);
  }
}

// ===========================================================================
// CLASIFICACION DE ARTICULOS Y TABLERO SEMANAL COMP P2
// ===========================================================================
// Reglas (docs/REGLAS.md, docs/schema-faltante-semanal.sql):
//   - Seis clasificaciones fijas por codigo de articulo (items.code en mayusculas):
//     P1, P2, COMP P1, COMP P2, MP P1, MP P2.
//   - Faltantes muestra sin clasificar, P1, COMP P1 y MP P1; oculta P2, COMP P2
//     y MP P2. Solo las filas sin clasificar tienen selector en Faltantes; las
//     ya clasificadas se cambian en Catalogos > Clasificacion de articulos.
//   - Tablero semanal COMP P2: base = max(0, demandaOV + demandaOT - existencia
//     - coberturaOT) con los datos vivos de Planta 1; FALTANTE = max(0, base -
//     ATRASADO - suma de las 4 semanas). La revision diaria de existencia, el
//     rollover de semana y el recorte por baja de demanda corren UNA vez por
//     dia/semana local al abrir o sincronizar, y lo resultante se guarda en
//     Supabase (escritor unico: la pagina con sesion authenticated).
// NADA de esto escribe sin sesion (RULE-SUP-015) ni toca el RESTlet/ingesta.
function faltanteSemanalModulo() {
  if (typeof window !== "undefined" && window.FaltantesSemanalCore) return window.FaltantesSemanalCore;
  if (typeof globalThis !== "undefined" && globalThis.FaltantesSemanalCore) return globalThis.FaltantesSemanalCore;
  return null;
}

function faltanteSemanalCodigo(articulo) {
  return String(articulo == null ? "" : articulo).trim().toUpperCase();
}

function faltanteSemanalClasificacion(articulo) {
  var codigo = faltanteSemanalCodigo(articulo);
  if (!codigo) return "";
  var valor = (faltanteSemanalCache.clasificaciones || {})[codigo] || "";
  var core = faltanteSemanalModulo();
  if (core && core.normalizarClasificacion) return core.normalizarClasificacion(valor);
  return String(valor).trim().toUpperCase();
}

function faltanteSemanalVisibleEnFaltantes(articulo) {
  var clasificacion = faltanteSemanalClasificacion(articulo);
  var core = faltanteSemanalModulo();
  if (core && core.visibleEnFaltantes) return core.visibleEnFaltantes(clasificacion);
  return ["P2", "COMP P2", "MP P2"].indexOf(clasificacion) < 0;
}

function faltanteSemanalEsCompP2(articulo) {
  var core = faltanteSemanalModulo();
  var clasificacion = faltanteSemanalClasificacion(articulo);
  if (core && core.esCompP2) return core.esCompP2(clasificacion);
  return clasificacion === "COMP P2";
}

function faltanteSemanalErrorInforme(informe) {
  if (!informe) return "sin respuesta del escritor";
  if (informe.motivo) return String(informe.motivo);
  var tablas = informe.tablas || {};
  var errores = [];
  Object.keys(tablas).forEach(function (tabla) {
    var error = tablas[tabla] && tablas[tabla].error;
    if (error) errores.push(tabla + ": " + (typeof error === "string" ? error : JSON.stringify(error)));
  });
  if (errores.length) return errores.join(" | ");
  if (informe.avisos && informe.avisos.length) return informe.avisos.join(" | ");
  return "error desconocido";
}

/** Mapa codigo -> descripcion de los articulos conocidos por el estado. */
function faltanteSemanalMapaDescripciones() {
  var mapa = {};
  var arts = Array.isArray(state.items) ? state.items : [];
  for (var i = 0; i < arts.length; i++) {
    var codigo = faltanteSemanalCodigo(arts[i] && arts[i].code);
    if (!codigo) continue;
    var descripcion = String((arts[i] && arts[i].description) || "").trim();
    if (!mapa[codigo] || descripcion) mapa[codigo] = descripcion;
  }
  return mapa;
}

/**
 * Insumos vivos por articulo COMP P2 para el tablero: usa las metricas que
 * expone faltantesRows() (demanda OV, demanda OT, cobertura OT, existencia y
 * base) y las completa con cero para los COMP P2 sin metricas hoy. No cambia
 * el calculo ni la salida del reporte Faltantes.
 */
function faltanteSemanalArticulosCompP2(data, descripciones) {
  var core = faltanteSemanalModulo();
  var metricas = (data && data.metricas) || {};
  var desc = descripciones || {};
  var cache = faltanteSemanalCache;
  // Recuperar OVs y OTs de faltantesRows (si estan disponibles en data)
  var listaOVs = (data && data.demandaOV) || {};
  var listaOTs = (data && data.otPorArt) || {};
  var codigos = {};
  Object.keys(cache.clasificaciones || {}).forEach(function (codigo) {
    if (faltanteSemanalEsCompP2(codigo)) codigos[codigo] = true;
  });
  // Incluir articulos forzados manualmente (sin importar su clasificacion)
  if (cache.articulosForzados) {
    Object.keys(cache.articulosForzados).forEach(function (art) {
      if (cache.articulosForzados[art]) codigos[art] = true;
    });
  }
  // Separar: normales (COMP P2) primero ordenados, forzados al final
    var normales = Object.keys(codigos).filter(function (c) { return !(cache.articulosForzados && cache.articulosForzados[c]); });
    var forzados = Object.keys(codigos).filter(function (c) { return cache.articulosForzados && cache.articulosForzados[c]; });
    normales.sort(function (a, b) { return a.localeCompare(b, "es", { numeric: true }); });
    forzados.sort(function (a, b) { return a.localeCompare(b, "es", { numeric: true }); });
    return normales.concat(forzados).map(function (codigo) {
      var m = metricas[codigo] || {};
      var demandaOV = Number(m.demandaOV) || 0;
      var demandaOT = Number(m.demandaOT) || 0;
      var coberturaOT = Number(m.coberturaOT) || 0;
      var existencia = Number(m.existencia) || 0;
      var demandaNeta = core && core.demandaNeta
        ? core.demandaNeta({ demandaOV: demandaOV, demandaOT: demandaOT, coberturaOT: coberturaOT })
        : (demandaOV + demandaOT - coberturaOT);
      var base = core && core.baseFaltante
        ? core.baseFaltante({ demandaOV: demandaOV, demandaOT: demandaOT, coberturaOT: coberturaOT, existencia: existencia })
        : Math.max(0, demandaNeta - existencia);
      return {
        articulo: codigo,
        descripcion: String(m.descripcion || desc[codigo] || "").trim(),
        base: base,
        demandaNeta: demandaNeta,
        existencia: existencia,
        ovs: (listaOVs[codigo] || {}).ovs || [],
        ots: (listaOTs[codigo] || {}).ots || [],
      };
    });
}

/** Diferencias de capturas viejas -> nuevas (cantidad 0 = borrar fila). */
function faltanteSemanalCambiosCapturas(previas, nuevas) {
  var cambios = [];
  var articulos = {};
  Object.keys(previas || {}).forEach(function (articulo) { articulos[articulo] = true; });
  Object.keys(nuevas || {}).forEach(function (articulo) { articulos[articulo] = true; });
  Object.keys(articulos).sort().forEach(function (articulo) {
    var viejas = (previas && previas[articulo]) || {};
    var frescas = (nuevas && nuevas[articulo]) || {};
    var semanas = {};
    Object.keys(viejas).forEach(function (semana) { semanas[semana] = true; });
    Object.keys(frescas).forEach(function (semana) { semanas[semana] = true; });
    Object.keys(semanas).sort().forEach(function (semana) {
      var antes = Number(viejas[semana]) || 0;
      var ahora = Number(frescas[semana]) || 0;
      if (antes !== ahora) cambios.push({ articulo: articulo, semana: semana, cantidad: ahora });
    });
  });
  return cambios;
}

function faltanteSemanalCopiarMapa(valor) {
  try { return JSON.parse(JSON.stringify(valor || {})); } catch (error) { return {}; }
}

function faltanteSemanalEstadoIgual(a, b) {
  var x = a || {};
  var y = b || {};
  return Number(x.atrasado || 0) === Number(y.atrasado || 0)
    && Number(x.existenciaFoto || 0) === Number(y.existenciaFoto || 0)
    && Number(x.demandaNetaFoto || 0) === Number(y.demandaNetaFoto || 0)
    && Number(x.manualPendiente || 0) === Number(y.manualPendiente || 0);
}

/**
 * Corre el núcleo del tablero sobre el estado en cache y persiste en Supabase
 * SOLO lo que cambió: capturas movidas/recortadas/descontadas, estados de los
 * COMP P2 y la fila de control. Los errores de guardado se muestran pero no
 * borran lo ya calculado en pantalla.
 */
async function faltanteSemanalProcesarYGuardar(data, descripciones) {
  var cache = faltanteSemanalCache;
  var core = faltanteSemanalModulo();
  if (!core || !core.procesarTablero) return null;
  cache.error = "";
  var articulos = faltanteSemanalArticulosCompP2(data, descripciones);
  var controlPrevio = core.normalizarControl(cache.control);
  var estadosPrevios = faltanteSemanalCopiarMapa(cache.estados);
  var capturasPrevias = faltanteSemanalCopiarMapa(cache.capturas);
  var resultado = core.procesarTablero({
    hoy: core.fechaLocalISO(),
    articulos: articulos,
    estados: cache.estados || {},
    capturas: cache.capturas || {},
    control: controlPrevio,
  });
  cache.estados = resultado.estados;
  cache.capturas = resultado.capturas;
  cache.control = resultado.control;
  cache.ultimoProceso = {
    ventana: resultado.ventana,
    inicializados: resultado.inicializados || [],
    rolloverAplicado: Boolean(resultado.rolloverAplicado),
    revisionDiariaAplicada: Boolean(resultado.revisionDiariaAplicada),
    recorteAplicado: Boolean(resultado.recorteAplicado),
  };
  var writer = typeof PPSupabaseWriter !== "undefined" ? PPSupabaseWriter : null;
  if (!writer) return resultado;
  var errores = [];

  var cambiosCapturas = faltanteSemanalCambiosCapturas(capturasPrevias, resultado.capturas);
  if (cambiosCapturas.length && typeof writer.guardarFaltanteSemanalCapturas === "function") {
    try {
      var infCap = await writer.guardarFaltanteSemanalCapturas(cambiosCapturas);
      if (!infCap || infCap.ok === false) errores.push(faltanteSemanalErrorInforme(infCap));
    } catch (error) {
      errores.push("capturas: " + String((error && error.message) || error));
    }
  }

  var codigosComp = articulos.map(function (item) { return item.articulo; });
  var estadosCambiados = [];
  codigosComp.forEach(function (codigo) {
    var anterior = estadosPrevios[codigo];
    var actual = resultado.estados[codigo];
    if (!anterior || !faltanteSemanalEstadoIgual(anterior, actual)) estadosCambiados.push(codigo);
  });
  if (estadosCambiados.length && typeof writer.guardarFaltanteSemanalEstado === "function") {
    var filasEstado = estadosCambiados.map(function (codigo) {
      var estado = core.normalizarEstado(resultado.estados[codigo]);
      return {
        articulo: codigo,
        atrasado: estado.atrasado,
        existenciaFoto: estado.existenciaFoto,
        demandaNetaFoto: estado.demandaNetaFoto,
        manualPendiente: estado.manualPendiente,
      };
    });
    try {
      var infEst = await writer.guardarFaltanteSemanalEstado(filasEstado);
      if (!infEst || infEst.ok === false) errores.push(faltanteSemanalErrorInforme(infEst));
    } catch (error) {
      errores.push("estado: " + String((error && error.message) || error));
    }
  }

  var controlCambio = controlPrevio.ultimaRevision !== resultado.control.ultimaRevision
    || controlPrevio.semanaVigente !== resultado.control.semanaVigente;
  if (controlCambio && typeof writer.guardarFaltanteSemanalControl === "function") {
    try {
      var infCtrl = await writer.guardarFaltanteSemanalControl(resultado.control);
      if (!infCtrl || infCtrl.ok === false) errores.push(faltanteSemanalErrorInforme(infCtrl));
    } catch (error) {
      errores.push("control: " + String((error && error.message) || error));
    }
  }

  if (errores.length) {
    cache.error = "No se pudo guardar el tablero: " + errores.join(" | ");
    showToast(cache.error, 9000);
  }
  return resultado;
}

/** Reprocesa el tablero con la cache ya cargada (sin releer Supabase). */
async function faltanteSemanalReprocesar() {
  var cache = faltanteSemanalCache;
  if (!cache.cargado || cache.cargando || !faltanteSemanalModulo()) return null;
  if (cache.procesando) return cache.procesando;
  var tarea = (async function () {
    try {
      await faltanteSemanalProcesarYGuardar(faltantesRows(), faltanteSemanalMapaDescripciones());
    } catch (error) {
      cache.error = "No se pudo procesar el tablero: " + String((error && error.message) || error);
      showToast(cache.error, 7000);
    } finally {
      cache.procesando = null;
      renderTableroSemanal();
    }
    return null;
  })();
  cache.procesando = tarea;
  return tarea;
}

/**
 * Lee las cuatro tablas del tablero y clasificaciones desde Supabase, corre
 * los procesos del día/semana y repinta. Si una lectura falla, NO procesa ni
 * pisa la cache (evita reinicializar fotos por un fallo de red/sesión).
 */
async function cargarFaltanteSemanal(forzar) {
  var cache = faltanteSemanalCache;
  if (cache.cargando && cache.cargandoPromesa) {
    if (!forzar) return cache.cargandoPromesa;
    // Una recarga forzada (p.ej. tras reclasificar) espera a la lectura en
    // curso y vuelve a leer para no quedarse con el estado anterior.
    try { await cache.cargandoPromesa; } catch (error) { /* la recarga decide */ }
    if (!cache.cargando) return cargarFaltanteSemanal(true);
    return cache.cargandoPromesa;
  }
  if (cache.cargado && !forzar) {
    // La cache ya tiene las 4 tablas: solo se revisa el recorte por demanda
    // con los datos vivos del plan (la revision diaria y el rollover ya estan
    // gobernados por el control y no se repiten).
    await faltanteSemanalReprocesar();
    renderArticuloClasificaciones();
    return;
  }
  var reader = typeof PPSupabaseReader !== "undefined" ? PPSupabaseReader : null;
  var core = faltanteSemanalModulo();
  if (!reader || !core) {
    cache.error = !core
      ? "Este build no trae FaltantesSemanalCore: el tablero no puede calcular."
      : "Este build no trae el lector de Supabase: clasificaciones y tablero no se pueden leer.";
    renderTableroSemanal();
    renderArticuloClasificaciones();
    return;
  }
  cache.cargando = true;
  cache.error = "";
  cache.mensaje = "Leyendo clasificaciones y tablero...";
  renderTableroSemanal();
  renderArticuloClasificaciones();
  var tarea = (async function () {
    try {
      var leidos = await Promise.all([
        reader.readClasificacionesArticulo().then(function (v) { return { ok: true, valor: v }; }, function (e) { return { ok: false, error: e }; }),
        reader.readFaltanteSemanalEstados().then(function (v) { return { ok: true, valor: v }; }, function (e) { return { ok: false, error: e }; }),
        reader.readFaltanteSemanalCapturas().then(function (v) { return { ok: true, valor: v }; }, function (e) { return { ok: false, error: e }; }),
        reader.readFaltanteSemanalControl().then(function (v) { return { ok: true, valor: v }; }, function (e) { return { ok: false, error: e }; }),
      ]);
      var nombres = ["clasificaciones", "estados", "capturas", "control"];
      var fallos = [];
      leidos.forEach(function (item, indice) {
        if (!item.ok) {
          var crudo = String((item.error && item.error.message) || item.error || "error");
          fallos.push(nombres[indice] + ": " + crudo);
        }
      });
      if (fallos.length) {
        cache.error = /sesion|JWT|401/i.test(fallos.join(" "))
          ? "Inicia sesión para ver clasificaciones y tablero semanal."
          : "No se pudo leer clasificaciones/tablero: " + fallos.join(" | ");
        return;
      }
      var clasificaciones = {};
      Object.keys(leidos[0].valor || {}).forEach(function (codigo) {
        var clave = faltanteSemanalCodigo(codigo);
        var clasificacion = core.normalizarClasificacion(leidos[0].valor[codigo]);
        if (clave && clasificacion) clasificaciones[clave] = clasificacion;
      });
      var estados = {};
      var estadosLeidos = leidos[1].valor || {};
      Object.keys(estadosLeidos).forEach(function (codigo) {
        var clave = faltanteSemanalCodigo(codigo);
        if (!clave) return;
        estados[clave] = core.normalizarEstado(estadosLeidos[codigo]);
      });
      var capturas = core.agruparCapturas(leidos[2].valor || []);
      cache.clasificaciones = clasificaciones;
      cache.estados = estados;
      cache.capturas = capturas;
      cache.control = core.normalizarControl(leidos[3].valor || {});
      cache.cargado = true;
      cache.error = "";
      var data = faltantesRows();
      await faltanteSemanalProcesarYGuardar(data, faltanteSemanalMapaDescripciones());
    } catch (error) {
      var crudo = String((error && error.message) || error);
      cache.error = /sesion|JWT|401/i.test(crudo)
        ? "Inicia sesión para ver clasificaciones y tablero semanal."
        : "No se pudo leer clasificaciones/tablero: " + crudo;
    } finally {
      cache.cargando = false;
      cache.cargandoPromesa = null;
      cache.mensaje = "";
      renderTableroSemanal();
      renderArticuloClasificaciones();
      renderFaltantesReport();
    }
  })();
  cache.cargandoPromesa = tarea;
  return tarea;
}

async function sincronizarDatosFaltantes(botonId) {
  var boton = document.getElementById(botonId);
  if (boton && boton.disabled) return;
  var htmlOriginal = boton ? boton.innerHTML : "";
  if (boton) { boton.disabled = true; boton.textContent = "Sincronizando..."; }
  try {
    try {
      if (window.PPIngestaTrigger && typeof window.PPIngestaTrigger.dispararIngesta === "function") {
        var ingesta = await window.PPIngestaTrigger.dispararIngesta({
          solo: ["workorders", "materiales", "items", "inventario", "ordenes_venta"],
        });
        if (ingesta && ingesta.ok !== true) {
          showToast("Sincronización parcial: " + (ingesta.motivo || "ver resultado"), 6000);
        }
      }
    } catch (error) {
      console.warn("Error en sincronización de faltantes:", error);
    }
    try {
      var imported = await PPSupabaseBridgeReplacement.getAppState();
      if (imported && typeof aplicarEstadoDesdeSupabase === "function") {
        await aplicarEstadoDesdeSupabase(imported);
      }
    } catch (error) {
      console.warn("Error al recargar estado tras ingesta:", error);
    }
    await cargarFaltanteSemanal(true);
  } finally {
    if (boton) { boton.disabled = false; boton.innerHTML = htmlOriginal; }
    renderFaltantesReport();
    renderTableroSemanal();
  }
}

async function guardarClasificacionArticulo(articulo, clasificacion) {
  var cache = faltanteSemanalCache;
  var codigo = faltanteSemanalCodigo(articulo);
  var core = faltanteSemanalModulo();
  var clas = core && core.normalizarClasificacion
    ? core.normalizarClasificacion(clasificacion)
    : String(clasificacion == null ? "" : clasificacion).trim().toUpperCase();
  if (!codigo || !clas) {
    showToast("Clasificación no válida: usa P1, P2, COMP P1, COMP P2, MP P1 o MP P2", 6000);
    renderFaltantesReport();
    renderArticuloClasificaciones();
    return false;
  }
  var writer = typeof PPSupabaseWriter !== "undefined" ? PPSupabaseWriter : null;
  if (!writer || typeof writer.guardarClasificacionArticulo !== "function") {
    showToast("Este build no trae el escritor de Supabase: no se puede guardar la clasificación", 6000);
    renderFaltantesReport();
    renderArticuloClasificaciones();
    return false;
  }
  var previa = (cache.clasificaciones || {})[codigo] || "";
  if (previa === clas) {
    renderFaltantesReport();
    renderArticuloClasificaciones();
    return true;
  }
  if (!cache.clasificaciones) cache.clasificaciones = {};
  cache.clasificaciones[codigo] = clas;
  renderFaltantesReport();
  renderArticuloClasificaciones();
  try {
    var informe = await writer.guardarClasificacionArticulo({ articulo: codigo, clasificacion: clas });
    if (!informe || informe.ok === false) throw new Error(faltanteSemanalErrorInforme(informe));
    showToast("Artículo " + codigo + " clasificado como " + clas, 3000);
    renderFaltantesReport();
    renderArticuloClasificaciones();
    // Reclasificar puede meter/sacar el articulo del tablero: se relee y se
    // inicializan las fotos del COMP P2 nuevo sin deteccion retroactiva.
    void cargarFaltanteSemanal(true);
    return true;
  } catch (error) {
    if (previa) cache.clasificaciones[codigo] = previa;
    else delete cache.clasificaciones[codigo];
    showToast("No se pudo guardar la clasificación: " + String((error && error.message) || error), 7000);
    renderFaltantesReport();
    renderArticuloClasificaciones();
    return false;
  }
}

async function faltanteSemanalGuardarCelda(input) {
  if (!input) return;
  var articulo = faltanteSemanalCodigo(input.dataset.faltanteCelda);
  var semana = String(input.dataset.faltanteSemana || "").trim();
  var core = faltanteSemanalModulo();
  if (!articulo || !semana || !core) return;
  if (core.esLunes && !core.esLunes(semana)) {
    showToast("La semana capturada debe ser la fecha de un lunes", 6000);
    renderTableroSemanal();
    return;
  }
  var texto = String(input.value == null ? "" : input.value).trim();
  var cantidad = texto === "" ? 0 : Number(texto);
  if (!Number.isFinite(cantidad) || cantidad < 0) {
    showToast("Cantidad inválida: escribe 0 o un número mayor", 6000);
    renderTableroSemanal();
    return;
  }
  var cache = faltanteSemanalCache;
  var anterior = Number(((cache.capturas || {})[articulo] || {})[semana]) || 0;
  if (anterior === cantidad) {
    renderTableroSemanal();
    return;
  }
  var writer = typeof PPSupabaseWriter !== "undefined" ? PPSupabaseWriter : null;
  if (!writer || typeof writer.guardarFaltanteSemanalCapturas !== "function") {
    showToast("Este build no trae el escritor de Supabase: no se puede guardar la captura", 6000);
    renderTableroSemanal();
    return;
  }
  if (!cache.capturas) cache.capturas = {};
  if (cantidad > 0) {
    if (!cache.capturas[articulo]) cache.capturas[articulo] = {};
    cache.capturas[articulo][semana] = cantidad;
  } else if (cache.capturas[articulo]) {
    delete cache.capturas[articulo][semana];
    if (!Object.keys(cache.capturas[articulo]).length) delete cache.capturas[articulo];
  }
  renderTableroSemanal();
  try {
    var informe = await writer.guardarFaltanteSemanalCapturas([{ articulo: articulo, semana: semana, cantidad: cantidad }]);
    if (!informe || informe.ok === false) throw new Error(faltanteSemanalErrorInforme(informe));
    renderTableroSemanal();
  } catch (error) {
    if (anterior > 0) {
      if (!cache.capturas) cache.capturas = {};
      if (!cache.capturas[articulo]) cache.capturas[articulo] = {};
      cache.capturas[articulo][semana] = anterior;
    } else if (cache.capturas && cache.capturas[articulo]) {
      delete cache.capturas[articulo][semana];
      if (!Object.keys(cache.capturas[articulo]).length) delete cache.capturas[articulo];
    }
    showToast("No se pudo guardar la captura: " + String((error && error.message) || error), 7000);
    renderTableroSemanal();
  }
}

function faltanteSemanalConfirmarAtrasado(articulo) {
  var codigo = faltanteSemanalCodigo(articulo);
  var core = faltanteSemanalModulo();
  var cache = faltanteSemanalCache;
  if (!codigo || !core || typeof openPlanningDialog !== "function") return;
  var actual = core.normalizarEstado((cache.estados || {})[codigo]);
  var atrasado = Number(actual.atrasado) || 0;
  if (!(atrasado > 0)) return;
  void openPlanningDialog({
    title: "Confirmar recepción de atrasado",
    summary: "Artículo " + codigo + " · ATRASADO " + formatMaterialQuantity(atrasado),
    body: `<div class="planning-requirement-fields">
        <label>Cantidad recibida (total o parcial)<input type="number" name="faltante_recibido" min="0" max="${atrasado}" step="any" value="${atrasado}" required autofocus></label>
        <p class="calendar-form-hint">Lo confirmado baja el ATRASADO y se guarda como pendiente manual para que el siguiente aumento de existencia no lo cuente dos veces.</p>
      </div>`,
    confirmLabel: "Confirmar recepción",
    cancelVisible: true,
    submit: async (values) => {
      var recibido = Number(values && values.faltante_recibido);
      if (!Number.isFinite(recibido) || recibido <= 0) {
        showToast("Cantidad recibida inválida: debe ser mayor que 0", 6000);
        return false;
      }
      if (recibido > atrasado) {
        showToast("La cantidad recibida no puede ser mayor que el ATRASADO (" + formatMaterialQuantity(atrasado) + ")", 6000);
        return false;
      }
      var vigente = core.normalizarEstado((cache.estados || {})[codigo]);
      var resultado = core.confirmarRecepcion(vigente, recibido);
      if (!resultado.aplicado) {
        showToast("Ya no hay ATRASADO por confirmar en " + codigo, 5000);
        renderTableroSemanal();
        return false;
      }
      var previo = cache.estados ? cache.estados[codigo] : null;
      if (!cache.estados) cache.estados = {};
      cache.estados[codigo] = resultado.estado;
      renderTableroSemanal();
      var writer = typeof PPSupabaseWriter !== "undefined" ? PPSupabaseWriter : null;
      if (!writer || typeof writer.guardarFaltanteSemanalEstado !== "function") {
        showToast("Este build no trae el escritor de Supabase: no se puede confirmar la recepción", 6000);
        if (previo) cache.estados[codigo] = previo; else delete cache.estados[codigo];
        renderTableroSemanal();
        return false;
      }
      try {
        var informe = await writer.guardarFaltanteSemanalEstado({
          articulo: codigo,
          atrasado: resultado.estado.atrasado,
          existenciaFoto: resultado.estado.existenciaFoto,
          demandaNetaFoto: resultado.estado.demandaNetaFoto,
          manualPendiente: resultado.estado.manualPendiente,
        });
        if (!informe || informe.ok === false) throw new Error(faltanteSemanalErrorInforme(informe));
        showToast("Recepción confirmada: " + formatMaterialQuantity(resultado.confirmado) + " de " + codigo, 4000);
        renderTableroSemanal();
        return true;
      } catch (error) {
        if (previo) cache.estados[codigo] = previo; else delete cache.estados[codigo];
        showToast("No se pudo guardar la confirmación: " + String((error && error.message) || error), 7000);
        renderTableroSemanal();
        return false;
      }
    },
  });
}

function renderTableroSemanal() {
  var table = (els && els.tableroSemanalTable) || document.getElementById("tableroSemanalTable");
  if (!table) return;
  var core = faltanteSemanalModulo();
  var cache = faltanteSemanalCache;
  var headBase = "<thead><tr><th>Componente</th><th>OT / OV</th><th class=\"faltante-semanal-th-atrasado\">Atrasado</th><th>Sem. actual</th><th>Sem. +1</th><th>Sem. +2</th><th>Sem. +3</th><th>Faltante</th><th style=\"width:30px\"></th></tr></thead>";
  if (!core) {
    table.innerHTML = headBase + `<tbody><tr><td colspan="9" class="report-empty-state">Este build no trae FaltantesSemanalCore.</td></tr></tbody>`;
    return;
  }
  var data;
  try {
    data = faltantesRows();
  } catch (error) {
    table.innerHTML = headBase + `<tbody><tr><td colspan="9" class="report-empty-state">No se pudo calcular la demanda: ${escapeHtml(String((error && error.message) || error))}</td></tr></tbody>`;
    return;
  }
  var articulos = faltanteSemanalArticulosCompP2(data, faltanteSemanalMapaDescripciones());
  var tablero = core.construirTablero({
    hoy: core.fechaLocalISO(),
    articulos: articulos,
    estados: cache.estados || {},
    capturas: cache.capturas || {},
    articulosForzados: cache.articulosForzados || {},
  });
  var ventana = tablero.ventana;
  if (els.tableroSemanalMeta) {
    els.tableroSemanalMeta.style.display = "none";
  }
  var head = "<thead><tr><th>Componente</th><th>OT / OV</th><th class=\"faltante-semanal-th-atrasado\">Atrasado</th>"
    + ventana.semanas.map(function (semana, indice) {
      return "<th><span class=\"faltante-semanal-encabezado-semana\">" + escapeHtml(ventana.etiquetas[indice]) + "</span></th>";
    }).join("")
    + "<th>Faltante</th><th style=\"width:30px\"></th></tr></thead>";
  var rowsHtml = "";
  tablero.filas.forEach(function (fila) {
    var celdasSemana = fila.semanas.map(function (celda) {
      return "<td><input class=\"faltante-semanal-celda\" type=\"number\" min=\"0\" step=\"any\" inputmode=\"decimal\" value=\""
        + (celda.cantidad > 0 ? escapeHtml(formatMaterialQuantity(celda.cantidad)) : "")
        + "\" data-faltante-celda=\"" + escapeHtml(fila.articulo)
        + "\" data-faltante-semana=\"" + escapeHtml(celda.semana)
        + "\" aria-label=\"Captura " + escapeHtml(fila.articulo) + " semana " + escapeHtml(celda.etiqueta) + "\"></td>";
    }).join("");
    var celdaAtrasado = fila.atrasado > 0
      ? "<button type=\"button\" class=\"faltante-semanal-atrasado\" data-faltante-confirmar=\"" + escapeHtml(fila.articulo) + "\" title=\"Confirmar recepción (total o parcial)\">" + escapeHtml(formatMaterialQuantity(fila.atrasado)) + "</button>"
      : "<span class=\"faltante-semanal-cero\">" + escapeHtml(formatMaterialQuantity(0)) + "</span>";
    var celdaFaltante = fila.faltante > 0
      ? "<strong class=\"faltante-semanal-faltante\">" + escapeHtml(formatMaterialQuantity(fila.faltante)) + "</strong>"
      : "<strong class=\"faltante-semanal-cubierto\">CUBIERTO</strong>";
    var esForzado = cache.articulosForzados && cache.articulosForzados[fila.articulo] === true;
    var botonQuitar = esForzado ? "<button type=\"button\" class=\"faltante-semanal-quitar\" data-quitar-forzado=\"" + escapeHtml(fila.articulo) + "\" title=\"Quitar del tablero\">✕</button>" : "<span style=\"display:inline-block;width:24px\"></span>";
    // Auto-eliminar si es forzado y todas las capturas son 0 y no hay atrasado
    if (esForzado && fila.atrasado <= 0) {
      var todasCero = true;
      for (var si = 0; si < fila.semanas.length; si++) { if (fila.semanas[si].cantidad > 0) { todasCero = false; break; } }
      if (todasCero) { esForzado = false; botonQuitar = "<span style=\"display:inline-block;width:24px\"></span>"; }
    }
    var celdaOrigen = "";
    if (fila.ovs && fila.ovs.length) {
      celdaOrigen += fila.ovs.map(function (o) {
        var cant = Number(o.cantidad) || 0;
        return "<span class=\"faltante-semanal-origen\" title=\"OV " + escapeHtml(o.folio || "") + ": " + escapeHtml(formatMaterialQuantity(cant)) + "\">OV " + escapeHtml(o.folio || "") + "<span class=\"faltante-semanal-origen-cant\">" + escapeHtml(formatMaterialQuantity(cant)) + "</span></span>";
      }).join("");
    }
    if (fila.ots && fila.ots.length) {
      celdaOrigen += fila.ots.map(function (ot) {
        var cant = Number(ot.cantidad) || 0;
        return "<span class=\"faltante-semanal-origen\" title=\"OT " + escapeHtml(ot.ot || "") + ": " + escapeHtml(formatMaterialQuantity(cant)) + "\">OT " + escapeHtml(ot.ot || "") + "<span class=\"faltante-semanal-origen-cant\">" + escapeHtml(formatMaterialQuantity(cant)) + "</span></span>";
      }).join("");
    }
    if (!celdaOrigen) celdaOrigen = "<span class=\"faltante-semanal-origen-vacio\">—</span>";
    rowsHtml += "<tr data-articulo=\"" + escapeHtml(fila.articulo) + "\"><td class=\"faltante-semanal-componente\"><strong>" + escapeHtml(fila.articulo) + (esForzado ? "<span class=\"faltante-semanal-forzado-badge\">manual</span>" : "") + "</strong></td>"
      + "<td class=\"faltante-semanal-origen-celda\">" + celdaOrigen + "</td><td>" + celdaAtrasado + "</td>" + celdasSemana + "<td>" + celdaFaltante + "</td><td>" + botonQuitar + "</td></tr>";
  });
  if (!rowsHtml) {
    var mensaje = cache.cargando
      ? "Leyendo clasificaciones y tablero..."
      : (cache.error
        ? escapeHtml(cache.error)
        : "Sin artículos COMP P2 con faltante o pendiente. Clasifica artículos en Catálogos › Clasificación de artículos.");
    rowsHtml = "<tr><td colspan=\"9\" class=\"report-empty-state\">" + mensaje + "</td></tr>";
  }
  table.innerHTML = head + "<tbody>" + rowsHtml + "</tbody>";
  // Insertar barra de busqueda fuera de la tabla si no existe
  var buscarBar = document.getElementById("faltanteSemanalBuscarBar");
  if (!buscarBar) {
    buscarBar = document.createElement("div");
    buscarBar.id = "faltanteSemanalBuscarBar";
    buscarBar.className = "faltante-semanal-buscar-bar";
    buscarBar.innerHTML = "<input id=\"faltanteAgregarArticuloInput\" type=\"text\" class=\"faltante-semanal-input-buscar\" placeholder=\"Agregar componente manual al tablero (escribe c\u00F3digo o descripci\u00F3n)...\" autocomplete=\"off\"><div id=\"faltanteAgregarLista\" class=\"faltante-semanal-lista-desplegable\" style=\"display:none\"></div>";
    var wrap = table.parentNode;
    if (wrap) wrap.parentNode.insertBefore(buscarBar, wrap);
    // Bindear eventos del buscador
    var inp = document.getElementById("faltanteAgregarArticuloInput");
    var lst = document.getElementById("faltanteAgregarLista");
    if (inp) {
      inp.addEventListener("input", function () { faltanteSemanalBuscarArticulo(inp, lst); });
      inp.addEventListener("blur", function () { setTimeout(function () { if (lst) lst.style.display = "none"; }, 250); });
      inp.addEventListener("focus", function () { if (inp.value.trim().length >= 1 && lst) lst.style.display = ""; });
      inp.addEventListener("keydown", function (e) {
        if (e.key === "Escape" && lst) lst.style.display = "none";
        if (e.key === "Enter" && lst && lst.style.display !== "none") {
          var primero = lst.querySelector(".faltante-semanal-item-lista[data-articulo]");
          if (primero) { primero.click(); e.preventDefault(); }
        }
      });
    }
    // Delegacion para quitar forzados
    table.addEventListener("click", function (e) {
      var btn = e.target && e.target.closest ? e.target.closest("[data-quitar-forzado]") : null;
      if (!btn) return;
      var art = btn.dataset.quitarForzado;
      if (!art) return;
      if (cache.articulosForzados) delete cache.articulosForzados[art];
      try { localStorage.setItem("pp_articulosForzados", JSON.stringify(cache.articulosForzados || {})); } catch (_) {}
      renderTableroSemanal();
      showToast(art + " quitado del tablero.", 2500);
    });
  }
  if (els.tableroSemanalEstado) {
    var partes = [];
    if (cache.cargando) partes.push("Leyendo...");
    else if (cache.mensaje) partes.push(cache.mensaje);
    if (cache.error) partes.push(cache.error);
    if (tablero.filas.length) partes.push(tablero.filas.length + " artículo(s)");
    if (cache.ultimoProceso) {
      if (cache.ultimoProceso.revisionDiariaAplicada) partes.push("Revisión diaria de existencia aplicada");
      if (cache.ultimoProceso.rolloverAplicado) partes.push("Cambio de semana aplicado");
      if (cache.ultimoProceso.recorteAplicado) partes.push("Recorte por baja de demanda aplicado");
    }
    els.tableroSemanalEstado.textContent = partes.filter(Boolean).join(" · ");
  }
}

/**
 * Copia el tablero semanal COMP P2 al portapapeles como texto tabulado minimalista.
 * Los encabezados de semana muestran la fecha real ("dd/mm") en vez de SEM +N.
 */
function faltanteSemanalCopiarTablero() {
  var core = faltanteSemanalModulo();
  var cache = faltanteSemanalCache;
  if (!core || !cache || !cache.estados) {
    showToast("El tablero no está cargado. Sincroniza primero.", 3000);
    return;
  }
  var data;
  try { data = faltantesRows(); } catch (_) { data = null; }
  if (!data) { showToast("No se pudo leer la demanda.", 3000); return; }
  var articulos = faltanteSemanalArticulosCompP2(data, faltanteSemanalMapaDescripciones());
  var tablero = core.construirTablero({
    hoy: core.fechaLocalISO(),
    articulos: articulos,
    estados: cache.estados || {},
    capturas: cache.capturas || {},
    articulosForzados: cache.articulosForzados || {},
  });
  if (!tablero || !tablero.filas || !tablero.filas.length) {
    showToast("El tablero no tiene filas que copiar.", 3000);
    return;
  }
  var ventana = tablero.ventana;
  var tab = "\t";
  // Encabezados: "COMPONENTE", "ATRASADO", fechas reales de cada semana, "FALTANTE"
  var headers = ["COMPONENTE", "ATRASADO"];
  ventana.semanas.forEach(function (semana, indice) {
    headers.push(ventana.etiquetas[indice]);
  });
  headers.push("FALTANTE");
  var filas = [];
  // Fecha del reporte como referencia
  var hoy = ventana.hoy;
  var diaSemana = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"][new Date(hoy + "T12:00:00").getDay()];
  filas.push("Tablero semanal COMP P2 — " + hoy + " (" + diaSemana + ")");
  filas.push("Semana " + ventana.etiquetas[0] + " a " + ventana.etiquetas[ventana.semanas.length - 1]);
  filas.push("");
  filas.push(headers.join(tab));
  tablero.filas.forEach(function (fila) {
    var vals = [fila.articulo, formatMaterialQuantity(fila.atrasado)];
    fila.semanas.forEach(function (celda) {
      vals.push(celda.cantidad > 0 ? formatMaterialQuantity(celda.cantidad) : "0");
    });
    vals.push(fila.cubierto ? "CUBIERTO" : formatMaterialQuantity(fila.faltante));
    filas.push(vals.join(tab));
  });
  var textoPlano = filas.join("\r\n");
  // Construir HTML de tabla para que Outlook/Gmail lo peguen como tabla real
  var tr = function (celdas, tag) {
    tag = tag || "td";
    return "<tr>" + celdas.map(function (v) { return "<" + tag + ">" + escapeHtml(String(v)) + "</" + tag + ">"; }).join("") + "</tr>";
  };
  var htmlFilas = [];
  htmlFilas.push("<table style=\"border-collapse:collapse;font-family:Arial,sans-serif;font-size:11px\">");
  htmlFilas.push("<thead>" + tr(headers, "th") + "</thead>");
  htmlFilas.push("<tbody>");
  tablero.filas.forEach(function (fila) {
    var vals = [fila.articulo, formatMaterialQuantity(fila.atrasado)];
    fila.semanas.forEach(function (celda) {
      vals.push(celda.cantidad > 0 ? formatMaterialQuantity(celda.cantidad) : "0");
    });
    vals.push(fila.cubierto ? "CUBIERTO" : formatMaterialQuantity(fila.faltante));
    htmlFilas.push(tr(vals, "td"));
  });
  htmlFilas.push("</tbody></table>");
  var htmlTabla = htmlFilas.join("");
  // Copiar al portapapeles con formato HTML para que el correo pegue como tabla
  var copiarHtml = function (html, texto, n) {
    if (navigator.clipboard && navigator.clipboard.write) {
      var blobHtml = new Blob([html], { type: "text/html" });
      var blobText = new Blob([texto], { type: "text/plain" });
      navigator.clipboard.write([
        new ClipboardItem({ "text/html": blobHtml, "text/plain": blobText })
      ]).then(function () {
        showToast("Tablero copiado (" + n + " filas). Pégalo en Outlook con Ctrl+V.", 3500);
      }).catch(function () {
        copiarTextoSolo(texto, n);
      });
    } else {
      copiarTextoSolo(texto, n);
    }
  };
  function copiarTextoSolo(txt, n) {
    var ta = document.createElement("textarea");
    ta.value = txt;
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand("copy");
      showToast("Tablero copiado (" + n + " filas, texto plano). Pégalo en Outlook con Ctrl+V.", 3500);
    } catch (_) {
      showToast("No se pudo copiar. Selecciona y copia manualmente.", 4000);
    }
    document.body.removeChild(ta);
  }
  copiarHtml(htmlTabla, textoPlano, tablero.filas.length);
}

/** Articulos del catalogo (items + configurados + clasificados + piezas de OT). */
function faltanteSemanalArticulosCatalogo() {
  var mapa = faltanteSemanalMapaDescripciones();
  var configurados = Object.keys(state.articleConfigurations || {});
  configurados.forEach(function (articulo) {
    var codigo = faltanteSemanalCodigo(articulo);
    if (codigo && !(codigo in mapa)) mapa[codigo] = "";
  });
  Object.keys(faltanteSemanalCache.clasificaciones || {}).forEach(function (articulo) {
    var codigo = faltanteSemanalCodigo(articulo);
    if (codigo && !(codigo in mapa)) mapa[codigo] = "";
  });
  var ensambles = (typeof netSuiteAssemblyItems === "function" ? netSuiteAssemblyItems() : []);
  ensambles.forEach(function (item) {
    var codigo = faltanteSemanalCodigo(item && item.part);
    if (!codigo) return;
    var descripcion = String((item && item.description) || "").trim();
    if (!(codigo in mapa) || (!mapa[codigo] && descripcion)) mapa[codigo] = descripcion;
  });
  return mapa;
}

/**
 * Buscador de artículos para agregar fila manual al tablero semanal COMP P2.
 */
function faltanteSemanalBuscarArticulo(input, lista) {
  if (!input || !lista) return;
  var texto = input.value.trim().toUpperCase();
  if (texto.length < 1) { lista.style.display = "none"; return; }
  var catalogo = faltanteSemanalArticulosCatalogo();
  var claves = Object.keys(catalogo).filter(function (cod) {
    return cod.indexOf(texto) !== -1 || catalogo[cod].toUpperCase().indexOf(texto) !== -1;
  });
  claves.sort();
  if (claves.length === 0) { lista.style.display = "none"; return; }
  var max = Math.min(claves.length, 30);
  var html = "";
  for (var i = 0; i < max; i++) {
    var cod = claves[i];
    var desc = (catalogo[cod] || "").substring(0, 60);
    html += "<div class=\"faltante-semanal-item-lista\" data-articulo=\"" + escapeHtml(cod) + "\" tabindex=\"-1\"><strong>" + escapeHtml(cod) + "</strong>"
      + (desc ? "<span class=\"faltante-semanal-desc-lista\">" + escapeHtml(desc) + "</span>" : "") + "</div>";
  }
  if (claves.length > max) html += "<div class=\"faltante-semanal-item-lista mas\">… " + (claves.length - max) + " más</div>";
  lista.innerHTML = html;
  // Posicionar la lista con fixed respecto al input
  var rect = input.getBoundingClientRect();
  lista.style.position = "fixed";
  lista.style.left = rect.left + "px";
  lista.style.top = (rect.bottom + 2) + "px";
  lista.style.width = Math.max(rect.width, 260) + "px";
  lista.style.display = "";
  // Evento click en cada item
  Array.from(lista.querySelectorAll(".faltante-semanal-item-lista[data-articulo]")).forEach(function (div) {
    div.addEventListener("mousedown", function (e) { e.preventDefault(); });
    div.addEventListener("click", function () {
      var articulo = div.dataset.articulo;
      if (!articulo) return;
      lista.style.display = "none";
      input.value = "";
      faltanteSemanalAgregarAlTablero(articulo);
    });
  });
}

/**
 * Agrega un artículo manualmente al tablero COMP P2 (base=0, sin demanda).
 * Se guarda en el estado local y en Supabase para que persista.
 */
function faltanteSemanalAgregarAlTablero(articulo) {
  if (!articulo) return;
  var cache = faltanteSemanalCache;
  if (!cache.estados) cache.estados = {};
  if (!cache.estados[articulo]) {
    cache.estados[articulo] = { atrasado: 0, existenciaFoto: 0, demandaNetaFoto: 0, manualPendiente: 0 };
  }
  if (!cache.articulosForzados) cache.articulosForzados = {};
  cache.articulosForzados[articulo] = true;
  // Persistir en localStorage
  try { localStorage.setItem("pp_articulosForzados", JSON.stringify(cache.articulosForzados)); } catch (_) {}
  showToast("Componente " + articulo + " agregado al tablero. Captura las cantidades en las celdas.", 3500);
  renderTableroSemanal();
}

function renderArticuloClasificaciones() {
  var table = (els && els.articuloClasificacionTable) || document.getElementById("articuloClasificacionTable");
  if (!table) return;
  var core = faltanteSemanalModulo();
  var head = "<thead><tr><th>Artículo</th><th>Descripción</th><th>Clasificación</th></tr></thead>";
  if (!core) {
    table.innerHTML = head + `<tbody>${emptyTableRow(3, "Este build no trae FaltantesSemanalCore")}</tbody>`;
    return;
  }
  var mapa = faltanteSemanalArticulosCatalogo();
  var query = String((els.articuloClasificacionSearch && els.articuloClasificacionSearch.value) || "").trim().toUpperCase();
  var codigos = Object.keys(mapa).sort(function (a, b) { return a.localeCompare(b, "es", { numeric: true }); });
  var clasificados = [];
  var sinClasificar = [];
  codigos.forEach(function (codigo) {
    if (faltanteSemanalClasificacion(codigo)) clasificados.push(codigo);
    else sinClasificar.push(codigo);
  });
  var ordenados = clasificados.concat(sinClasificar).filter(function (codigo) {
    if (!query) return true;
    return codigo.toUpperCase().indexOf(query) >= 0
      || String(mapa[codigo] || "").toUpperCase().indexOf(query) >= 0;
  });
  var limite = query ? 250 : 200;
  var mostrados = ordenados.slice(0, limite);
  var opciones = core.CLASIFICACIONES || [];
  var rows = mostrados.map(function (codigo) {
    var clasificacion = faltanteSemanalClasificacion(codigo);
    return `<tr data-articulo="${escapeHtml(codigo)}">
      <td><strong>${escapeHtml(codigo)}</strong></td>
      <td>${escapeHtml(mapa[codigo] || "")}</td>
      <td><select class="articulo-clasificacion-select" data-clasificacion-articulo="${escapeHtml(codigo)}" aria-label="Clasificación de ${escapeHtml(codigo)}">
        <option value=""${clasificacion ? "" : " selected"} disabled>Sin clasificar</option>
        ${opciones.map(function (opcion) { return `<option value="${escapeHtml(opcion)}"${clasificacion === opcion ? " selected" : ""}>${escapeHtml(opcion)}</option>`; }).join("")}
      </select></td>
    </tr>`;
  }).join("");
  if (!rows) {
    rows = `<tr><td colspan="3" class="report-empty-state">${query ? `Sin resultados para "${escapeHtml(query)}"` : "Sin artículos en el catálogo"}</td></tr>`;
  }
  table.innerHTML = `${head}<tbody>${rows}</tbody>`;
  if (els.articuloClasificacionMeta) {
    els.articuloClasificacionMeta.textContent = ordenados.length > mostrados.length
      ? `Mostrando ${mostrados.length} de ${ordenados.length} artículos. Escribe en Buscar para acotar.`
      : `${ordenados.length} artículo(s) · ${clasificados.length} clasificado(s)`;
  }
}

// ===========================================================================
// FORECAST DE MATERIALES (decisiones del usuario 2026-12-14 y 2026-12-15)
// ===========================================================================
// Tres bloques en la pestana Reportes:
//
//   1. CAPTURA NP x mes. Las cantidades viven en `forecast_lineas`; un forecast
//      es una cabecera con nombre unico y su propio horizonte (12, 18 o 24).
//      Se guardan SOLO las celdas que cambiaron, como pide el escritor.
//   2. BOM DEL NP. Desde 2026-12-15 el BOM es PROPIO y no espejo de NetSuite: el
//      maestro de la cuenta tiene 2140 lineas para 2123 BOM (maximo 10), asi que
//      se siembra del historico de OTs y se edita aqui. La siembra no pisa lo
//      manual porque el escritor recibe las claves manuales.
//   3. REPORTE. Se calcula con ForecastCore a partir de lo que hay en el estado
//      (items, inventario, OVs, OTs y materiales). No se guarda: es una vista.
//
// NADA DE ESTO ESCRIBE SIN SESION (RULE-SUP-015) y el BOM sale de la whitelist
// del espejo para que la ingesta no lo borre (docs/schema-forecast-bom-editable.sql).
var forecastCache = {
  cargado: false,
  cargando: false,
  lista: [],
  estadoBom: null,
  bom: [],
  lineas: [],
  id: "",
  mesInicio: "",
  meses: 12,
  avisos: [],
  cambios: {},
  // NP que se sacaron del escenario en pantalla y todavia no se guardaron: el
  // escritor los borra al guardar la captura (van como cantidad 0).
  quitados: {},
  // NP agregados en esta sesion que todavia no tienen cantidad: sin esto la fila
  // desapareceria en cuanto el autoguardado vaciara sus cambios.
  nuevos: {},
  npActivo: "",
};

// La captura sin guardar vive en la memoria de la pagina: al refrescar se perdia
// todo lo tecleado. Este borrador local (por forecast y por navegador) conserva
// las celdas y los NP quitados mientras viajan a Supabase: el autoguardado los
// escribe solo, pero si falla (sin sesion, red) el borrador los devuelve al
// refrescar. La seleccion tambien se recuerda para volver al mismo escenario
// (2026-12-15, pedido del usuario).
const FORECAST_BORRADOR_KEY = "plan-forecast-borrador-v1";
const FORECAST_ELEGIDO_KEY = "plan-forecast-elegido-v1";

function forecastBorradorLeer() {
  try {
    const crudo = window.localStorage.getItem(FORECAST_BORRADOR_KEY);
    const datos = crudo ? JSON.parse(crudo) : {};
    return datos && typeof datos === "object" ? datos : {};
  } catch (error) {
    return {};
  }
}

function forecastBorradorEscribir(datos) {
  try {
    window.localStorage.setItem(FORECAST_BORRADOR_KEY, JSON.stringify(datos));
  } catch (error) {
    // Sin almacenamiento (modo privado o cuota llena) la captura sigue en memoria.
  }
}

/** Guarda en el navegador las celdas sin enviar de ESTE forecast. No escribe en Supabase. */
function forecastBorradorGuardar() {
  const id = String(forecastCache.id || "");
  if (!id) return;
  const datos = forecastBorradorLeer();
  const cambios = Object.keys(forecastCache.cambios || {}).length;
  const quitados = Object.keys(forecastCache.quitados || {}).length;
  const nuevos = Object.keys(forecastCache.nuevos || {}).length;
  if (!cambios && !quitados && !nuevos) {
    if (datos[id]) {
      delete datos[id];
      forecastBorradorEscribir(datos);
    }
    return;
  }
  datos[id] = {
    cambios: forecastCache.cambios,
    quitados: forecastCache.quitados,
    nuevos: forecastCache.nuevos,
    actualizadoEn: new Date().toISOString(),
  };
  forecastBorradorEscribir(datos);
}

/** Devuelve cuantos cambios se recuperaron del borrador de ese forecast. */
function forecastBorradorAplicar(id) {
  const clave = String(id || "");
  const recuperado = { celdas: 0, nps: 0 };
  if (!clave) return recuperado;
  const datos = forecastBorradorLeer();
  const borrador = datos[clave];
  if (!borrador) return recuperado;
  const cambios = borrador.cambios && typeof borrador.cambios === "object" ? borrador.cambios : {};
  const quitados = borrador.quitados && typeof borrador.quitados === "object" ? borrador.quitados : {};
  const nuevos = borrador.nuevos && typeof borrador.nuevos === "object" ? borrador.nuevos : {};
  Object.keys(cambios).forEach(function (llave) {
    const cambio = cambios[llave];
    if (!cambio || !cambio.np || !cambio.mes) return;
    forecastCache.cambios[llave] = { np: cambio.np, mes: cambio.mes, cantidad: Number(cambio.cantidad) || 0 };
    recuperado.celdas += 1;
  });
  Object.keys(quitados).forEach(function (np) {
    if (!np) return;
    forecastCache.quitados[String(np).toUpperCase()] = true;
    recuperado.nps += 1;
  });
  Object.keys(nuevos).forEach(function (np) {
    if (!np) return;
    forecastCache.nuevos[String(np).toUpperCase()] = true;
  });
  return recuperado;
}

function forecastBorradorDescartar(id) {
  const clave = String(id || "");
  if (!clave) return;
  const datos = forecastBorradorLeer();
  if (!datos[clave]) return;
  delete datos[clave];
  forecastBorradorEscribir(datos);
}

function forecastElegidoRecordar(id) {
  try {
    window.localStorage.setItem(FORECAST_ELEGIDO_KEY, String(id || ""));
  } catch (error) {
    // Sin almacenamiento: se cae al primer forecast de la lista, como antes.
  }
}

function forecastElegidoRecordado() {
  try {
    return String(window.localStorage.getItem(FORECAST_ELEGIDO_KEY) || "");
  } catch (error) {
    return "";
  }
}

// AUTOGUARDADO (decision del usuario 2026-12-15): cada celda que se escribe se
// manda sola a Supabase, sin pulsar Guardar captura. Se espera un poco para no
// mandar una peticion por tecla; el boton sigue existiendo para forzar el envio.
const FORECAST_AUTOSAVE_MS = 900;
let forecastAutosaveTimer = 0;
// Envio en vuelo: cambiar de forecast espera a que termine para no cruzar
// escenarios (la respuesta del anterior llegaria con el id nuevo en pantalla).
let forecastAutosavePromesa = null;

function forecastAutosaveProgramar() {
  if (forecastAutosaveTimer) clearTimeout(forecastAutosaveTimer);
  forecastAutosaveTimer = setTimeout(function () {
    forecastAutosaveTimer = 0;
    forecastAutosave();
  }, FORECAST_AUTOSAVE_MS);
}

function forecastCancelaAutosave() {
  if (!forecastAutosaveTimer) return;
  clearTimeout(forecastAutosaveTimer);
  forecastAutosaveTimer = 0;
}

/** Deja `lineas` igual que Supabase despues de un envio, sin releer todo. */
function forecastAplicarGuardado(id, enviadas) {
  if (String(forecastCache.id || "") !== String(id || "")) return;
  enviadas.forEach(function (cambio) {
    const np = String(cambio.np).toUpperCase();
    const mes = String(cambio.mes);
    const indice = forecastCache.lineas.findIndex(function (linea) {
      return String(linea.np).toUpperCase() === np && forecastClaveMes(linea.mes) === mes;
    });
    const cantidad = Number(cambio.cantidad) || 0;
    if (cantidad > 0) {
      const fila = { np: cambio.np, mes: mes + "-01", cantidad: cantidad };
      if (indice >= 0) forecastCache.lineas[indice] = fila;
      else forecastCache.lineas.push(fila);
    } else if (indice >= 0) {
      forecastCache.lineas.splice(indice, 1);
    }
  });
}

/** Manda a Supabase las celdas pendientes de ESTE forecast. */
async function forecastAutosave() {
  const writer = typeof PPSupabaseWriter !== "undefined" ? PPSupabaseWriter : null;
  const id = String(forecastCache.id || "");
  if (!writer || !id) return true;
  if (forecastAutosavePromesa) {
    forecastAutosaveProgramar();
    return false;
  }
  const claves = Object.keys(forecastCache.cambios || {});
  if (!claves.length) return true;
  const enviadas = new Map();
  const cambios = claves.map(function (clave) {
    const cambio = forecastCache.cambios[clave];
    enviadas.set(clave, cambio);
    return { np: cambio.np, mes: cambio.mes, cantidad: cambio.cantidad };
  });
  forecastMensaje("Guardando en Supabase...");
  let informe = null;
  try {
    const promesa = writer.guardarLineasForecast(id, cambios);
    // La promesa guardada no rechaza: quien espere un cambio de escenario no
    // puede caer en un error no capturado por un envio fallido.
    forecastAutosavePromesa = promesa.catch(function () { return null; });
    informe = await promesa;
  } catch (error) {
    informe = { ok: false, motivo: (error && error.message) || "sin detalle" };
  } finally {
    forecastAutosavePromesa = null;
  }
  if (!informe || !informe.ok) {
    forecastMensaje(
      "No se pudo guardar: " + ((informe && informe.motivo) || "sin detalle") + ". Lo capturado sigue en este navegador; se reintenta al escribir.",
      "error"
    );
    return false;
  }
  // Solo se descarta lo que viajo tal cual: lo tecleado durante el envio se queda
  // y se manda en la siguiente pasada. La celda pierde la marca de "sin guardar"
  // en el sitio, sin repintar la cuadricula (repintarla sacaria el cursor).
  enviadas.forEach(function (cambio, clave) {
    if (forecastCache.cambios[clave] !== cambio) return;
    delete forecastCache.cambios[clave];
    const np = String(cambio.np).toUpperCase();
    const mes = String(cambio.mes);
    document.querySelectorAll("#forecastCaptura input.forecast-cell").forEach(function (input) {
      if (String(input.getAttribute("data-np") || "").toUpperCase() !== np
        || input.getAttribute("data-mes") !== mes) return;
      input.classList.remove("forecast-dirty");
    });
  });
  forecastAplicarGuardado(id, enviadas);
  forecastBorradorGuardar();
  const pendientes = Object.keys(forecastCache.cambios || {}).length;
  const hora = new Date().toTimeString().slice(0, 5);
  forecastMensaje(
    "Guardado en Supabase a las " + hora
      + (pendientes ? " · quedan " + pendientes + " celda(s) por enviar" : ""),
    "ok"
  );
  // El reporte se recalcula con lo guardado; la captura no se toca.
  renderForecastReporte();
  if (pendientes) forecastAutosaveProgramar();
  return true;
}

function forecastModulo() {
  return typeof ForecastCore !== "undefined" ? ForecastCore : null;
}

function forecastMensaje(texto, tono) {
  const salida = document.getElementById("forecastEstado");
  if (!salida) return;
  salida.textContent = texto || "";
  salida.style.color = tono === "error" ? "var(--red)" : tono === "ok" ? "var(--green)" : "";
}

function forecastMesInicioDe(forecast) {
  const core = forecastModulo();
  const valor = String((forecast && (forecast.mesInicio || forecast.mes_inicio)) || "").trim();
  if (core && typeof core.normalizarMesInicio === "function") {
    const normalizado = core.normalizarMesInicio(valor);
    if (!normalizado) return "";
    // `normalizarMesInicio` devuelve un Date para que `construirHorizonte` lo use.
    // La pagina, el escritor y el input type=month trabajan con texto "aaaa-mm-01":
    // si el Date se colara, `mesDiaUno` lo rechaza y el forecast no se guarda.
    // Se reconoce tambien cruzando realms (Object.prototype.toString), porque el
    // motor puede venir de otro contexto y `instanceof` falla sin motivo.
    const esFecha = normalizado instanceof Date || Object.prototype.toString.call(normalizado) === "[object Date]";
    return esFecha
      ? normalizado.toISOString().slice(0, 10)
      : String(normalizado).slice(0, 10);
  }
  const coincidencia = /^(\d{4})-(\d{2})/.exec(valor);
  return coincidencia ? coincidencia[1] + "-" + coincidencia[2] + "-01" : "";
}

function forecastMesesDe(forecast) {
  const pedidos = Number(forecast && forecast.meses);
  if (!Number.isFinite(pedidos) || pedidos <= 0) return 12;
  return Math.max(1, Math.min(24, Math.trunc(pedidos)));
}

function forecastElegido() {
  for (let i = 0; i < forecastCache.lista.length; i++) {
    if (forecastCache.lista[i].id === forecastCache.id) return forecastCache.lista[i];
  }
  return null;
}

/** La clave "aaaa-mm" de un mes; "" si no se reconoce. */
function forecastClaveMes(valor) {
  const coincidencia = /^(\d{4})-(\d{1,2})/.exec(String(valor || "").trim());
  return coincidencia ? coincidencia[1] + "-" + String(coincidencia[2]).padStart(2, "0") : "";
}

/** Las lineas del forecast elegido CON los cambios de la pantalla ya aplicados. */
function forecastLineasEnMemoria() {
  const porClave = new Map();
  for (let i = 0; i < forecastCache.lineas.length; i++) {
    const linea = forecastCache.lineas[i];
    if (!linea) continue;
    const mes = forecastClaveMes(linea.mes);
    if (!mes) continue;
    porClave.set(String(linea.np).toUpperCase() + "|" + mes, {
      np: linea.np,
      mes: mes,
      cantidad: Number(linea.cantidad) || 0,
    });
  }
  Object.keys(forecastCache.cambios).forEach(function (clave) {
    const cambio = forecastCache.cambios[clave];
    const llave = String(cambio.np).toUpperCase() + "|" + String(cambio.mes);
    if (Number(cambio.cantidad) > 0) {
      porClave.set(llave, { np: cambio.np, mes: cambio.mes, cantidad: Number(cambio.cantidad) });
    } else {
      porClave.delete(llave);
    }
  });
  // Un NP quitado del escenario sale de la captura y del reporte aunque sus
  // lineas sigan en la base hasta que se guarde la captura.
  Object.keys(forecastCache.quitados).forEach(function (np) {
    const codigo = String(np).toUpperCase();
    porClave.forEach(function (linea, llave) {
      if (String(linea.np).toUpperCase() === codigo) porClave.delete(llave);
    });
  });
  return Array.from(porClave.values());
}

/** Los NP del ESCENARIO: los que tienen cantidades capturadas o se acaban de agregar. */
function forecastNpsDeCaptura() {
  const vistos = new Set();
  const orden = [];
  function agregar(np, motivo) {
    const codigo = String(np || "").trim().toUpperCase();
    if (!codigo || vistos.has(codigo)) return;
    if (forecastCache.quitados && forecastCache.quitados[codigo]) return;
    vistos.add(codigo);
    orden.push(codigo);
  }
  const lineas = forecastLineasEnMemoria();
  for (let i = 0; i < lineas.length; i++) agregar(lineas[i].np);
  // Un NP recien agregado todavia no tiene cantidad (> 0), asi que no esta en
  // `lineas`. Se toma de los cambios para que la fila aparezca al elegirlo y se
  // pueda escribir la primera cantidad.
  Object.keys(forecastCache.cambios).forEach(function (clave) {
    const cambio = forecastCache.cambios[clave];
    if (cambio && cambio.np) agregar(cambio.np);
  });
  Object.keys(forecastCache.nuevos || {}).forEach(function (np) { agregar(np); });
  // El BOM NO crea filas: si se tomara de las filas del BOM, sembrar el BOM
  // llenaria la cuadricula con todos los NP que tienen historia de OTs.
  return orden.sort(function (a, b) { return a.localeCompare(b, "es", { numeric: true }); });
}

function forecastDescripcionDe(np) {
  const items = state.items || [];
  for (let i = 0; i < items.length; i++) {
    if (String(items[i].code || "").toUpperCase() === np) return String(items[i].description || "");
  }
  return "";
}

/**
 * Ensambles ACTIVOS del catalogo que todavia no estan en la cuadricula. Es la
 * unica fuente para agregar un NP: si no esta aqui, no se puede capturar. Los
 * NP que ya tienen cantidades o BOM se conservan aunque el catalogo cambie.
 */
function forecastEnsamblesParaAgregar() {
  const yaEstan = new Set(forecastNpsDeCaptura());
  const vistos = new Set();
  const lista = [];
  const items = state.items || [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item) continue;
    const np = String(item.code || "").trim().toUpperCase();
    if (!np || vistos.has(np) || yaEstan.has(np)) continue;
    const esEnsamble = item.isAssembly === true || String(item.type || "").toUpperCase() === "ASSEMBLY";
    if (!esEnsamble || item.inactive) continue;
    vistos.add(np);
    lista.push({ np: np, descripcion: String(item.description || "").trim() });
  }
  return lista.sort(function (a, b) { return a.np.localeCompare(b.np, "es", { numeric: true }); });
}

/**
 * Filtra los ensambles que se ofrecen al capturar, por codigo o descripcion.
 * Se escribe en el campo y la lista se va reduciendo; lo que no salga de aqui
 * no se puede capturar. Sin filtro se muestran los primeros 40.
 */
function forecastFiltrarEnsambles(lista, filtro) {
  const buscado = String(filtro || "").trim().toUpperCase();
  const filas = Array.isArray(lista) ? lista : [];
  if (!buscado) return filas.slice(0, 40);
  return filas.filter(function (fila) {
    return String(fila.np || "").toUpperCase().indexOf(buscado) >= 0
      || String(fila.descripcion || "").toUpperCase().indexOf(buscado) >= 0;
  }).slice(0, 40);
}

/**
 * Saca un NP del escenario. No toca el BOM (es compartido): deja en cero los
 * meses que tenian cantidad guardada y marca el NP como quitado para que
 * desaparezca de la captura y del reporte; el borrado real lo manda el
 * autoguardado (o el boton Guardar ahora si falta).
 */
function forecastQuitarNp(np) {
  const core = forecastModulo();
  const codigo = String(np || "").trim().toUpperCase();
  if (!core || !codigo) return;
  // Lo que se habia tecleado y no se guardo se descarta sin dejar rastro.
  Object.keys(forecastCache.cambios).forEach(function (clave) {
    const cambio = forecastCache.cambios[clave];
    if (cambio && String(cambio.np).toUpperCase() === codigo) delete forecastCache.cambios[clave];
  });
  // Lo que SI esta guardado se borra con cantidad 0 mes por mes.
  for (let i = 0; i < forecastCache.lineas.length; i++) {
    const linea = forecastCache.lineas[i];
    if (!linea || String(linea.np).toUpperCase() !== codigo) continue;
    const mes = forecastClaveMes(linea.mes);
    if (!mes) continue;
    forecastCache.cambios[codigo + "|" + mes] = { np: codigo, mes: mes, cantidad: 0 };
  }
  forecastCache.quitados[codigo] = true;
  delete forecastCache.nuevos[codigo];
  if (forecastCache.npActivo === codigo) forecastCache.npActivo = "";
  renderForecastPanel();
  forecastBorradorGuardar();
  forecastAutosaveProgramar();
  showToast(forecastCache.id
    ? "NP " + codigo + " quitado del escenario; se borra solo al enviar"
    : "NP " + codigo + " quitado del escenario", 9000);
}

/**
 * Agrega un NP a la captura. Solo acepta ensambles activos del catalogo: si el
 * codigo no esta en la lista, no se crea la fila y se avisa.
 */
function forecastAgregarNp(np) {
  const codigo = String(np || "").trim().toUpperCase();
  if (!codigo) return false;
  const valido = forecastEnsamblesParaAgregar().some(function (fila) { return fila.np === codigo; });
  if (!valido) {
    showToast("Ese NP no esta en el catalogo de ensambles activos: no se puede capturar", 9000);
    return false;
  }
  if (forecastCache.quitados[codigo]) {
    // Volver a agregarlo deshace el borrado pendiente: sus lineas guardadas siguen.
    delete forecastCache.quitados[codigo];
    Object.keys(forecastCache.cambios).forEach(function (clave) {
      const cambio = forecastCache.cambios[clave];
      if (cambio && String(cambio.np).toUpperCase() === codigo && !(Number(cambio.cantidad) > 0)) {
        delete forecastCache.cambios[clave];
      }
    });
  }
  forecastCache.npActivo = codigo;
  // La fila vive en `nuevos` hasta que tenga cantidad: si dependiera de un cero
  // en `cambios`, el autoguardado la haria desaparecer al vaciar los cambios.
  forecastCache.nuevos[codigo] = true;
  renderForecastPanel();
  forecastBorradorGuardar();
  forecastAutosaveProgramar();
  return true;
}

function forecastTieneBom(np) {
  for (let i = 0; i < forecastCache.bom.length; i++) {
    if (String(forecastCache.bom[i].np).toUpperCase() === np) return true;
  }
  return false;
}

/** El reporte, calculado con lo que hay en el estado. Nunca se guarda. */
function forecastReporteCalculado() {
  const core = forecastModulo();
  if (!core || !forecastCache.mesInicio) return null;
  return core.construirReporte({
    forecast: {
      mesInicio: forecastCache.mesInicio,
      meses: forecastCache.meses,
      lineas: forecastLineasEnMemoria(),
    },
    bom: forecastCache.bom,
    items: state.items || [],
    inventario: state.inventory || [],
    ordenes: state.workOrders || [],
    materiales: state.materials || [],
  });
}

async function cargarForecast(forzar) {
  if (forecastCache.cargando) return;
  if (forecastCache.cargado && !forzar) {
    renderForecastPanel();
    return;
  }
  const reader = typeof PPSupabaseReader !== "undefined" ? PPSupabaseReader : null;
  if (!reader) {
    forecastMensaje("Este build no trae el lector de Supabase: el forecast no se puede leer.", "error");
    return;
  }
  forecastCache.cargando = true;
  forecastMensaje("Leyendo forecasts...");
  try {
    const leidos = await Promise.all([
      reader.readForecasts(),
      reader.readForecastBom(),
      reader.readForecastBomEstado(),
    ]);
    forecastCache.lista = leidos[0] || [];
    forecastCache.bom = leidos[1] || [];
    forecastCache.estadoBom = leidos[2] || null;
    forecastCache.avisos = [];
    forecastCache.cambios = {};
    forecastCache.quitados = {};
    forecastCache.nuevos = {};
    forecastCache.cargado = true;

    // Si el elegido desaparecio (lo borro otra persona), se cae al primero.
    if (forecastCache.id && !forecastElegido()) forecastCache.id = "";
    // Vuelve al escenario con el que se estaba trabajando, no siempre al primero.
    if (!forecastCache.id) {
      const recordado = forecastElegidoRecordado();
      const existe = forecastCache.lista.some(function (fila) { return String(fila.id) === recordado; });
      if (recordado && existe) forecastCache.id = recordado;
    }
    if (!forecastCache.id && forecastCache.lista.length) forecastCache.id = forecastCache.lista[0].id;
    const elegido = forecastElegido();
    if (elegido) {
      forecastCache.mesInicio = forecastMesInicioDe(elegido);
      forecastCache.meses = forecastMesesDe(elegido);
      forecastCache.lineas = await reader.readForecastLineas(elegido.id);
      forecastElegidoRecordar(elegido.id);
      // Lo que se alcanzo a capturar antes de refrescar se recupera del borrador
      // local: son cambios que todavia no llegaron a Supabase.
      const recuperado = forecastBorradorAplicar(elegido.id);
      if (recuperado.celdas || recuperado.nps) {
        const partes = [];
        if (recuperado.celdas) partes.push(recuperado.celdas + " celda(s)");
        if (recuperado.nps) partes.push(recuperado.nps + " NP quitado(s)");
        forecastMensaje("Se recuperaron " + partes.join(" y ") + " sin guardar de este forecast; se envian solas a Supabase en un momento.", "ok");
        // Lo recuperado esta pendiente: el autoguardado lo escribe solo. El
        // borrador se descarta cuando el envio termine bien.
        forecastAutosaveProgramar();
      } else {
        forecastMensaje("");
      }
    } else {
      forecastCache.mesInicio = forecastCache.mesInicio || mesActualPrimero();
      forecastCache.meses = 12;
      forecastCache.lineas = [];
      forecastMensaje("");
    }
  } catch (error) {
    const crudo = String((error && error.message) || error);
    forecastMensaje(
      /sesion|JWT|401/i.test(crudo)
        ? "Inicia sesion para ver y capturar el forecast."
        : "No se pudo leer el forecast: " + crudo,
      "error"
    );
  } finally {
    forecastCache.cargando = false;
    renderForecastPanel();
  }
}

function mesActualPrimero() {
  const hoy = new Date();
  return hoy.getFullYear() + "-" + String(hoy.getMonth() + 1).padStart(2, "0") + "-01";
}

/** La etiqueta corta de un mes ("ene 2027") sin depender del navegador del usuario. */
function forecastEtiquetaMes(clave) {
  const partes = /^(\d{4})-(\d{2})/.exec(String(clave || ""));
  if (!partes) return String(clave || "");
  const meses = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
  const indice = Number(partes[2]) - 1;
  return (meses[indice] || partes[2]) + " " + partes[1];
}

function renderForecastPanel() {
  const core = forecastModulo();
  const select = els.forecastSelect;
  if (!core) {
    forecastMensaje("Este build no trae ForecastCore: la pestana no puede calcular nada.", "error");
    return;
  }
  // Selector: una opcion por forecast + una vacia para el modo "nuevo".
  if (select) {
    const opciones = ['<option value="">(nuevo)</option>'];
    for (let i = 0; i < forecastCache.lista.length; i++) {
      const f = forecastCache.lista[i];
      opciones.push('<option value="' + escapeHtml(f.id) + '">' + escapeHtml(f.nombre) + "</option>");
    }
    select.innerHTML = opciones.join("");
    select.value = forecastCache.id;
  }
  if (els.forecastNombreInput && document.activeElement !== els.forecastNombreInput) {
    const elegido = forecastElegido();
    els.forecastNombreInput.value = elegido ? elegido.nombre : "";
  }
  if (els.forecastMesInicioInput && forecastCache.mesInicio) {
    els.forecastMesInicioInput.value = forecastCache.mesInicio.slice(0, 7);
  }
  if (els.forecastMesesSelect) els.forecastMesesSelect.value = String(forecastCache.meses);

  forecastPintarMeta();
  if (els.forecastBorrarBtn) els.forecastBorrarBtn.disabled = !forecastCache.id;
  renderForecastCaptura();
  renderForecastBom();
  renderForecastReporte();
  renderForecastAvisos();
}

function forecastPintarMeta() {
  const meta = document.getElementById("forecastMeta");
  if (!meta) return;
  meta.textContent = forecastCache.id
    ? "Horizonte de " + forecastCache.meses + " meses desde " + forecastEtiquetaMes(forecastCache.mesInicio)
      + " · " + Object.keys(forecastCache.cambios).length + " celda(s) sin guardar"
    : forecastCache.lista.length
      ? "Elige un forecast o crea uno nuevo con su nombre"
      : "Todavia no hay forecasts: escribe un nombre y pulsa Guardar nombre";
}

function renderForecastAvisos() {
  const salida = document.getElementById("forecastAvisos");
  if (!salida) return;
  const lineas = [];
  if (forecastCache.estadoBom && forecastCache.estadoBom.sincronizadoEn) {
    lineas.push(
      "BOM sembrado el " + String(forecastCache.estadoBom.sincronizadoEn).slice(0, 10)
      + " · " + forecastCache.estadoBom.filas + " linea(s)."
    );
  }
  const avisos = (forecastCache.estadoBom && forecastCache.estadoBom.avisos) || forecastCache.avisos || [];
  for (let i = 0; i < avisos.length; i++) {
    const aviso = avisos[i];
    if (aviso && aviso.mensaje) lineas.push(aviso.mensaje);
    else if (typeof aviso === "string") lineas.push(aviso);
  }
  salida.textContent = lineas.join("\n");
}

function forecastActualizarTotales() {
  const tabla = document.getElementById("forecastCaptura");
  if (!tabla) return;
  const lineas = forecastLineasEnMemoria();
  const porClave = new Map();
  for (let i = 0; i < lineas.length; i++) {
    const l = lineas[i];
    porClave.set(String(l.np).toUpperCase() + "|" + String(l.mes), Number(l.cantidad) || 0);
  }
  tabla.querySelectorAll("tbody tr").forEach(function (fila) {
    const celdas = fila.querySelectorAll("input.forecast-cell");
    if (!celdas.length) return;
    let total = 0;
    celdas.forEach(function (celda) {
      const np = String(celda.getAttribute("data-np") || "").toUpperCase();
      const mes = String(celda.getAttribute("data-mes") || "");
      const clave = np + "|" + mes;
      const cantidad = porClave.get(clave) || 0;
      const textValue = cantidad > 0 ? String(cantidad) : "";
      if (celda.value !== textValue) celda.value = textValue;
      total += cantidad;
    });
    const celdaTotal = fila.querySelector(".forecast-total");
    if (celdaTotal) celdaTotal.textContent = formatMaterialQuantity(total);
  });
}

function renderForecastCaptura() {
  // La lista de NP se cuelga del body (para que el scroll de la tabla no la
  // recorte); si la tabla se repinta, la anterior se retira.
  const panelViejo = document.getElementById("forecastNpSugerencias");
  if (panelViejo) panelViejo.remove();
  const tabla = document.getElementById("forecastCaptura");
  if (!tabla || !forecastCache.mesInicio) return;
  const core = forecastModulo();
  const horizonte = core.construirHorizonte(forecastCache.mesInicio, forecastCache.meses);
  const nps = forecastNpsDeCaptura();
  const cantidades = new Map();
  const lineas = forecastLineasEnMemoria();
  for (let i = 0; i < lineas.length; i++) {
    const linea = lineas[i];
    const clave = String(linea.np).toUpperCase() + "|" + String(linea.mes);
    cantidades.set(clave, Number(linea.cantidad) || 0);
  }

  const cabecera = ['<th class="forecast-np">NP</th>', "<th>Descripcion</th>"];
  for (let m = 0; m < horizonte.length; m++) cabecera.push("<th>" + escapeHtml(horizonte[m].etiqueta) + "</th>");
  cabecera.push('<th class="forecast-total">Total</th>');

  let filas = "";
  for (let i = 0; i < nps.length; i++) {
    const np = nps[i];
    const sinBom = forecastTieneBom(np) ? "" : ' class="forecast-sin-bom"';
    const celdas = ['<td class="forecast-np"><span class="forecast-np-texto">' + escapeHtml(np) + "</span>"
      + '<button class="forecast-np-quitar" type="button" data-np="' + escapeHtml(np) + '"'
      + ' title="Quitar ' + escapeHtml(np) + ' del escenario" aria-label="Quitar ' + escapeHtml(np) + ' del escenario">&times;</button></td>',
      "<td>" + escapeHtml(forecastDescripcionDe(np)) + "</td>"];
    let total = 0;
    for (let m = 0; m < horizonte.length; m++) {
      const mes = horizonte[m].clave;
      const clave = np + "|" + mes;
      const valor = cantidades.get(clave) || 0;
      total += valor;
      const sucia = forecastCache.cambios[clave] ? " forecast-dirty" : "";
      celdas.push(
        '<td><input class="forecast-cell' + sucia + '" type="number" min="0" step="1"'
        + ' data-np="' + escapeHtml(np) + '" data-mes="' + escapeHtml(mes) + '"'
        + ' value="' + (valor > 0 ? String(valor) : "") + '" aria-label="' + escapeHtml(np + " " + horizonte[m].etiqueta) + '" /></td>'
      );
    }
    celdas.push('<td class="forecast-total">' + formatMaterialQuantity(total) + "</td>");
    filas += "<tr" + sinBom + ">" + celdas.join("") + "</tr>";
  }
  if (!filas) {
    filas = '<tr><td colspan="' + (horizonte.length + 3) + '" class="report-empty-state">Sin NP todavia. Elige un ensamble abajo para capturarlo.</td></tr>';
  }
  const disponibles = forecastEnsamblesParaAgregar();
  const pistaAgregar = disponibles.length
    ? "Escribe el NP y elige de la lista: solo ensambles activos del catalogo"
    : (state.items || []).length
      ? "Todos los ensambles activos ya estan en la captura"
      : "El catalogo de articulos no esta cargado";
  const anchoAgregar = horizonte.length + 2;
  filas += '<tr class="forecast-add"><td class="forecast-np">'
    + '<input id="forecastNpNuevo" type="text" placeholder="NP" aria-label="NP a agregar" autocomplete="off"'
    + ' role="combobox" aria-expanded="false" aria-autocomplete="list" aria-controls="forecastNpSugerencias"'
    + (disponibles.length ? "" : " disabled") + " /></td>"
    + '<td colspan="' + anchoAgregar + '"><span class="forecast-hint">' + escapeHtml(pistaAgregar) + "</span></td></tr>";

  tabla.innerHTML = "<colgroup>" + new Array(horizonte.length + 3).fill("<col>").join("") + "</colgroup>"
    + "<thead><tr>" + cabecera.join("") + "</tr></thead><tbody>" + filas + "</tbody>";

  const anotarCelda = function (input) {
    const np = String(input.getAttribute("data-np") || "").toUpperCase();
    const mes = String(input.getAttribute("data-mes") || "");
    if (!np || !mes) return false;
    const cantidad = Number(input.value);
    forecastCache.cambios[np + "|" + mes] = { np: np, mes: mes, cantidad: Number.isFinite(cantidad) && cantidad > 0 ? cantidad : 0 };
    // Con una cantidad la fila ya se sostiene sola: deja de ser un "NP nuevo vacio".
    if (Number.isFinite(cantidad) && cantidad > 0) delete forecastCache.nuevos[np];
    input.classList.toggle("forecast-dirty", true);
    // Se guarda mientras se teclea: si refrescan sin salir de la celda, `change`
    // nunca dispara y la cantidad se perderia.
    forecastBorradorGuardar();
    forecastAutosaveProgramar();
    return true;
  };
  tabla.querySelectorAll("input.forecast-cell").forEach(function (input) {
    input.addEventListener("input", function () {
      if (anotarCelda(input)) forecastActualizarTotales();
    });
    input.addEventListener("change", function () {
      // Sin repintar la cuadricula: el total de la fila y el reporte se
      // actualizan en el sitio y el cursor se queda donde estaba.
      if (!anotarCelda(input)) return;
      forecastActualizarTotales();
      renderForecastReporte();
    });
  });
  tabla.querySelectorAll(".forecast-np-quitar").forEach(function (boton) {
    boton.addEventListener("click", function () {
      forecastQuitarNp(boton.getAttribute("data-np"));
    });
  });
  const agregarNp = document.getElementById("forecastNpNuevo");
  if (agregarNp) {
    let panelNp = null;
    let indiceActivo = -1;
    let escuchando = false;

    const alDesplazar = function (evento) {
      if (panelNp && evento.target && panelNp.contains(evento.target)) return;
      cerrar();
    };
    const enganchar = function () {
      if (escuchando) return;
      escuchando = true;
      window.addEventListener("scroll", alDesplazar, true);
      window.addEventListener("resize", alDesplazar);
    };
    const desenganchar = function () {
      if (!escuchando) return;
      escuchando = false;
      window.removeEventListener("scroll", alDesplazar, true);
      window.removeEventListener("resize", alDesplazar);
    };
    const cerrar = function () {
      if (panelNp) panelNp.hidden = true;
      agregarNp.setAttribute("aria-expanded", "false");
      desenganchar();
    };
    const colocar = function () {
      if (!panelNp) return;
      const caja = agregarNp.getBoundingClientRect();
      panelNp.style.left = Math.max(8, caja.left) + "px";
      panelNp.style.top = caja.bottom + 2 + "px";
      panelNp.style.minWidth = Math.max(260, caja.width) + "px";
    };
    const abrir = function () {
      if (!disponibles.length) return;
      if (!panelNp) {
        panelNp = document.createElement("div");
        panelNp.id = "forecastNpSugerencias";
        panelNp.className = "forecast-np-sugerencias";
        panelNp.setAttribute("role", "listbox");
        panelNp.setAttribute("aria-label", "Ensambles disponibles");
        // mousedown (no click) para que el blur del campo no se lleve la lista.
        panelNp.addEventListener("mousedown", function (evento) {
          const boton = evento.target && evento.target.closest ? evento.target.closest(".forecast-np-opcion") : null;
          if (!boton) return;
          evento.preventDefault();
          forecastAgregarNp(boton.getAttribute("data-np"));
        });
        document.body.appendChild(panelNp);
      }
      const encontrados = forecastFiltrarEnsambles(disponibles, agregarNp.value);
      indiceActivo = -1;
      panelNp.innerHTML = encontrados.length
        ? encontrados.map(function (fila) {
          return '<button type="button" class="forecast-np-opcion" role="option" data-np="' + escapeHtml(fila.np) + '">'
            + '<span class="forecast-np-codigo">' + escapeHtml(fila.np) + "</span>"
            + (fila.descripcion ? '<span class="forecast-np-desc">' + escapeHtml(fila.descripcion) + "</span>" : "")
            + "</button>";
        }).join("")
        : '<div class="forecast-np-vacio">Ningun ensamble activo coincide con "' + escapeHtml(String(agregarNp.value || "")) + '"</div>';
      panelNp.hidden = false;
      colocar();
      agregarNp.setAttribute("aria-expanded", "true");
      enganchar();
    };
    const moverActivo = function (paso) {
      if (!panelNp || panelNp.hidden) return;
      const botones = panelNp.querySelectorAll(".forecast-np-opcion");
      if (!botones.length) return;
      indiceActivo = (indiceActivo + paso + botones.length) % botones.length;
      for (let i = 0; i < botones.length; i++) botones[i].classList.toggle("forecast-np-activo", i === indiceActivo);
      botones[indiceActivo].scrollIntoView({ block: "nearest" });
    };
    const opcionElegida = function () {
      if (!panelNp || panelNp.hidden) return "";
      const botones = panelNp.querySelectorAll(".forecast-np-opcion");
      return indiceActivo >= 0 && botones[indiceActivo] ? botones[indiceActivo].getAttribute("data-np") : "";
    };

    agregarNp.addEventListener("input", abrir);
    agregarNp.addEventListener("focus", abrir);
    agregarNp.addEventListener("keydown", function (evento) {
      if (evento.key === "Escape") { cerrar(); return; }
      if (evento.key === "ArrowDown") {
        evento.preventDefault();
        if (!panelNp || panelNp.hidden) abrir();
        else moverActivo(1);
        return;
      }
      if (evento.key === "ArrowUp") { evento.preventDefault(); moverActivo(-1); return; }
      if (evento.key !== "Enter") return;
      evento.preventDefault();
      const elegido = opcionElegida();
      if (elegido) return void forecastAgregarNp(elegido);
      const escrito = String(agregarNp.value || "").trim().toUpperCase();
      // Enter con el codigo completo tambien sirve, pero solo si es un ensamble
      // del catalogo: lo que no esta en la lista no se captura.
      const exacto = disponibles.filter(function (fila) { return fila.np === escrito; })[0];
      if (exacto) return void forecastAgregarNp(exacto.np);
      const visibles = panelNp && !panelNp.hidden ? panelNp.querySelectorAll(".forecast-np-opcion") : [];
      if (visibles.length === 1) return void forecastAgregarNp(visibles[0].getAttribute("data-np"));
      showToast(escrito
        ? "Elige el NP de la lista: no se puede capturar un NP que no existe en el catalogo"
        : "Escribe el NP y elige de la lista", 9000);
    });
    agregarNp.addEventListener("blur", function () { window.setTimeout(cerrar, 120); });
  }
}

function renderForecastBom() {
  const tabla = document.getElementById("forecastBomTabla");
  if (!tabla) return;
  const nps = forecastNpsDeCaptura();
  if (!forecastCache.npActivo || nps.indexOf(forecastCache.npActivo) < 0) {
    forecastCache.npActivo = nps.length ? nps[0] : "";
  }
  const select = document.getElementById("forecastBomNp");
  if (select) {
    select.innerHTML = nps.map(function (np) {
      return '<option value="' + escapeHtml(np) + '">' + escapeHtml(np) + "</option>";
    }).join("");
    select.value = forecastCache.npActivo;
  }
  const meta = document.getElementById("forecastBomMeta");
  const lineas = forecastCache.bom.filter(function (fila) {
    return String(fila.np).toUpperCase() === forecastCache.npActivo;
  }).sort(function (a, b) { return String(a.componente).localeCompare(String(b.componente), "es", { numeric: true }); });
  if (meta) {
    meta.textContent = forecastCache.npActivo
      ? lineas.length
        ? lineas.length + " componente(s) por pieza de " + forecastCache.npActivo
        : forecastCache.npActivo + " no tiene BOM capturado: agregalo arriba o pulsa Sembrar BOM"
      : "Elige un NP de la captura para ver y editar su BOM";
  }
  const filas = lineas.map(function (fila) {
    return "<tr>"
      + "<td>" + escapeHtml(fila.componente) + "</td>"
      + "<td>" + escapeHtml(forecastDescripcionDe(String(fila.componente).toUpperCase())) + "</td>"
      + '<td class="report-num">' + formatMaterialQuantity(fila.cantidad) + "</td>"
      + "<td>" + escapeHtml(fila.unidad || "") + "</td>"
      + "<td>" + escapeHtml(fila.origen || "") + "</td>"
      + '<td><button class="button small secondary forecast-bom-quitar" type="button" data-np="' + escapeHtml(fila.np)
      + '" data-componente="' + escapeHtml(fila.componente) + '">Quitar</button></td>'
      + "</tr>";
  }).join("");
  tabla.innerHTML = "<thead><tr><th>Componente</th><th>Descripcion</th><th>Cantidad por pieza</th><th>Unidad</th><th>Origen</th><th></th></tr></thead>"
    + "<tbody>" + (filas || '<tr><td colspan="6" class="report-empty-state">Sin componentes para ' + escapeHtml(forecastCache.npActivo || "el NP elegido") + "</td></tr>") + "</tbody>";

  tabla.querySelectorAll(".forecast-bom-quitar").forEach(function (boton) {
    boton.addEventListener("click", async function () {
      const np = boton.getAttribute("data-np");
      const componente = boton.getAttribute("data-componente");
      if (!window.confirm("Quitar " + componente + " del BOM de " + np + "?")) return;
      const writer = typeof PPSupabaseWriter !== "undefined" ? PPSupabaseWriter : null;
      if (!writer) return showToast("Este build no trae el escritor de Supabase");
      const informe = await writer.borrarBomLinea(np, componente);
      if (!informe.ok) return showToast("No se pudo quitar: " + (informe.motivo || "sin detalle"), 9000);
      forecastCache.bom = forecastCache.bom.filter(function (fila) {
        return !(String(fila.np).toUpperCase() === String(np).toUpperCase() && String(fila.componente).toUpperCase() === String(componente).toUpperCase());
      });
      renderForecastPanel();
      showToast("Componente quitado del BOM");
    });
  });
}

function renderForecastReporte() {
  const tabla = document.getElementById("forecastReport");
  if (!tabla) return;
  const reporte = forecastReporteCalculado();
  const meta = document.getElementById("forecastReporteMeta");
  if (!reporte) {
    tabla.innerHTML = '<tbody><tr><td class="report-empty-state">Elige un forecast para ver el reporte.</td></tr></tbody>';
    return;
  }
  const horizonte = reporte.horizonte;
  const materiales = reporte.filas;

  // MESES EN FILAS, MATERIALES EN COLUMNAS. Se lee como una lista de compra mes
  // por mes, y la necesidad de cada material ya viene SUMADA de todos los NP que
  // lo piden: un material compartido por dos NP es UNA columna con la suma, no
  // dos columnas. Los meses que no piden nada se omiten porque solo alargan.
  const meses = [];
  for (let m = 0; m < horizonte.length; m++) {
    for (let f = 0; f < materiales.length; f++) {
      if (Number(materiales[f].necesidad[m]) > 0) { meses.push(m); break; }
    }
  }
  if (meta) {
    meta.textContent = materiales.length
      ? materiales.length + " material(es) · " + meses.length + " de " + horizonte.length
        + " meses con demanda · Planta MM del Llano"
      : "Sin demanda en este escenario: captura cantidades por NP arriba";
  }
  if (!materiales.length || !meses.length) {
    tabla.innerHTML = '<tbody><tr><td class="report-empty-state">Sin materiales para este escenario. Captura cantidades por NP y revisa que su BOM tenga componentes: si esta vacio, pulsa Sembrar BOM.</td></tr></tbody>';
    return;
  }

  // Encabezado centrado: una columna por material con su NP, descripcion y tipo.
  // La unidad queda en el tooltip para no cargar la cabecera; el aviso de BOM
  // vacio se ve como marca "sin BOM".
  let cabecera = '<th class="forecast-reporte-mes">Mes</th>';
  for (let f = 0; f < materiales.length; f++) {
    const fila = materiales[f];
    const tipo = String(fila.tipo || "");
    cabecera += '<th class="forecast-reporte-material" title="'
      + escapeHtml([fila.descripcion || "", fila.unidad ? "Unidad: " + fila.unidad : "", fila.aviso || ""].filter(Boolean).join(" · ")) + '">'
      + '<span class="forecast-reporte-codigo">' + escapeHtml(fila.material) + "</span>"
      + '<span class="forecast-reporte-desc">' + escapeHtml(fila.descripcion || "") + "</span>"
      + '<span class="forecast-reporte-unidad">' + escapeHtml(tipo)
      + (tipo === "Sin BOM" ? ' <span class="forecast-reporte-alerta">sin BOM</span>' : "")
      + "</span></th>";
  }

  function filaDe(etiqueta, valores, clase) {
    let celdas = '<td class="forecast-reporte-mes">' + escapeHtml(etiqueta) + "</td>";
    for (let f = 0; f < valores.length; f++) {
      celdas += '<td class="report-num ' + (clase || "") + '">' + valores[f] + "</td>";
    }
    return "<tr>" + celdas + "</tr>";
  }

  // Existencia actual = lo disponible en inventario de Planta MM del Llano, sin
  // descontar OTs: es el dato que el usuario compara contra lo que va a pedir.
  let cuerpo = filaDe("Existencia actual", materiales.map(function (fila) {
    const existencia = fila.disponible != null ? fila.disponible : fila.libre;
    return formatMaterialQuantity(existencia);
  }), "forecast-reporte-suave");

  for (let i = 0; i < meses.length; i++) {
    const m = meses[i];
    cuerpo += filaDe(horizonte[m].etiqueta, materiales.map(function (fila) {
      const valor = Number(fila.necesidad[m]) || 0;
      return valor > 0 ? formatMaterialQuantity(valor) : '<span class="forecast-reporte-cero">—</span>';
    }), "");
  }

  const porPedir = materiales.map(function (fila) {
    const total = Number(fila.faltanteTotal) || 0;
    return '<span class="' + (total > 0 ? "forecast-reporte-falta" : "forecast-reporte-cero") + '">'
      + formatMaterialQuantity(total) + "</span>";
  });
  cuerpo += '<tr class="forecast-reporte-total"><td class="forecast-reporte-mes">Por pedir</td>'
    + porPedir.map(function (valor) { return '<td class="report-num">' + valor + "</td>"; }).join("")
    + "</tr>";

  tabla.innerHTML = "<thead><tr>" + cabecera + "</tr></thead><tbody>" + cuerpo + "</tbody>";
}

/** Elige un forecast del selector y relee sus lineas. */
async function forecastElegir(id) {
  forecastCancelaAutosave();
  // Cambiar de escenario no puede dejar celdas del anterior a medio camino: se
  // espera el envio en vuelo y, si quedan celdas, se mandan antes de cambiar.
  if (forecastAutosavePromesa) await forecastAutosavePromesa;
  if (Object.keys(forecastCache.cambios || {}).length) await forecastAutosave();
  forecastCache.id = String(id || "");
  forecastCache.cambios = {};
  forecastCache.quitados = {};
  forecastCache.nuevos = {};
  forecastCache.npActivo = "";
  forecastElegidoRecordar(forecastCache.id);
  const elegido = forecastElegido();
  if (elegido) {
    forecastCache.mesInicio = forecastMesInicioDe(elegido);
    forecastCache.meses = forecastMesesDe(elegido);
  }
  forecastCache.cargado = false;
  await cargarForecast(true);
}

/** Alta o cambio de una linea del BOM del NP elegido. Siempre queda como manual. */
async function forecastBomAgregar() {
  const np = String((els.forecastBomNp && els.forecastBomNp.value) || forecastCache.npActivo || "").trim().toUpperCase();
  const componente = String((els.forecastBomComponente && els.forecastBomComponente.value) || "").trim().toUpperCase();
  const cantidad = Number(els.forecastBomCantidad && els.forecastBomCantidad.value);
  const unidad = String((els.forecastBomUnidad && els.forecastBomUnidad.value) || "").trim();
  if (!np) return showToast("Elige primero el NP al que le agregas el componente");
  if (!componente) return showToast("Escribe el componente (codigo del articulo)");
  if (!Number.isFinite(cantidad) || !(cantidad > 0)) return showToast("La cantidad por pieza tiene que ser mayor que 0");
  const writer = typeof PPSupabaseWriter !== "undefined" ? PPSupabaseWriter : null;
  if (!writer) return showToast("Este build no trae el escritor de Supabase");
  const informe = await writer.guardarBomLinea({ np: np, componente: componente, cantidad: cantidad, unidad: unidad });
  if (!informe.ok) return showToast("No se guardo el componente: " + (informe.motivo || "sin detalle"), 9000);
  if (els.forecastBomComponente) els.forecastBomComponente.value = "";
  if (els.forecastBomCantidad) els.forecastBomCantidad.value = "";
  forecastCache.npActivo = np;
  forecastCache.cargado = false;
  await cargarForecast(true);
  showToast("Componente guardado en el BOM de " + np);
}

/** Crea o renombra el forecast. El nombre es obligatorio y unico (lo exige la base). */async function forecastGuardarNombre() {
  const writer = typeof PPSupabaseWriter !== "undefined" ? PPSupabaseWriter : null;
  if (!writer) return showToast("Este build no trae el escritor de Supabase");
  const nombre = String((els.forecastNombreInput && els.forecastNombreInput.value) || "").trim();
  if (!nombre) return showToast("El forecast necesita nombre: sin nombre no se puede elegir despues", 9000);
  const mesInicio = forecastMesInicioDe({ mesInicio: (els.forecastMesInicioInput && els.forecastMesInicioInput.value) || forecastCache.mesInicio });
  const meses = forecastMesesDe({ meses: (els.forecastMesesSelect && els.forecastMesesSelect.value) || forecastCache.meses });
  if (!mesInicio) return showToast("Elige el mes inicial del forecast");
  const informe = await writer.guardarForecast({
    id: forecastCache.id || "",
    nombre: nombre,
    mesInicio: mesInicio,
    meses: meses,
  });
  if (!informe.ok) {
    const aviso = (informe.avisos && informe.avisos[0]) || informe.motivo || "sin detalle";
    return showToast("No se guardo el forecast: " + aviso, 9000);
  }
  const guardado = informe.fila;
  forecastCache.id = String((guardado && guardado.id) || forecastCache.id || "");
  forecastElegidoRecordar(forecastCache.id);
  forecastCache.mesInicio = mesInicio;
  forecastCache.meses = meses;
  forecastCache.cargado = false;
  await cargarForecast(true);
  if (!forecastCache.id) {
    // El POST no devolvio la fila: se busca por nombre, que es unico en la base.
    const creado = forecastCache.lista.find(function (f) {
      return String(f.nombre).toLowerCase() === nombre.toLowerCase();
    });
    if (creado) {
      forecastCache.id = creado.id;
      forecastElegidoRecordar(creado.id);
      forecastCache.mesInicio = forecastMesInicioDe(creado);
      forecastCache.meses = forecastMesesDe(creado);
      await cargarForecast(true);
    }
  }
  showToast(guardado && guardado.id ? "Forecast guardado" : "Forecast creado");
}

async function forecastBorrar() {
  if (!forecastCache.id) return showToast("Elige el forecast que quieres borrar");
  const elegido = forecastElegido();
  if (!window.confirm('Borrar el forecast "' + (elegido ? elegido.nombre : "") + '" y todas sus cantidades?')) return;
  const writer = typeof PPSupabaseWriter !== "undefined" ? PPSupabaseWriter : null;
  if (!writer) return showToast("Este build no trae el escritor de Supabase");
  const informe = await writer.borrarForecast(forecastCache.id);
  if (!informe.ok) return showToast("No se pudo borrar: " + (informe.motivo || "sin detalle"), 9000);
  forecastCancelaAutosave();
  forecastBorradorDescartar(forecastCache.id);
  forecastElegidoRecordar("");
  forecastCache.id = "";
  forecastCache.cargado = false;
  await cargarForecast(true);
  showToast("Forecast borrado");
}

async function forecastGuardarCaptura() {
  if (!forecastCache.id) return showToast("Crea el forecast antes de capturar cantidades");
  const writer = typeof PPSupabaseWriter !== "undefined" ? PPSupabaseWriter : null;
  if (!writer) return showToast("Este build no trae el escritor de Supabase");
  // El autoguardado ya escribe solo; este boton fuerza el envio inmediato de lo
  // que quede pendiente (por ejemplo, si se perdio la sesion al teclear).
  forecastCancelaAutosave();
  const pendientes = Object.keys(forecastCache.cambios || {}).length;
  if (!pendientes) return showToast("Todo esta guardado en Supabase");
  if (forecastAutosavePromesa) return showToast("Guardando...");
  const ok = await forecastAutosave();
  showToast(ok
    ? "Captura guardada: " + pendientes + " celda(s)"
    : "No se pudo guardar: lo capturado sigue en este navegador", ok ? 2200 : 9000);
}

/** Siembra el BOM desde el historico de OTs. Nunca pisa lo que ya es manual. */
async function forecastSembrarBom() {
  const core = forecastModulo();
  const writer = typeof PPSupabaseWriter !== "undefined" ? PPSupabaseWriter : null;
  if (!core || !writer) return showToast("Este build no trae el motor o el escritor del forecast");
  // La siembra es DEL ESCENARIO: solo los NP capturados en este forecast. Antes
  // se sembraba el historico completo y la cuadricula se llenaba de NP que nadie
  // habia capturado.
  const npsEscenario = forecastNpsDeCaptura();
  if (!npsEscenario.length) {
    return showToast("Captura primero un NP: la siembra arma el BOM solo de los NP del escenario", 9000);
  }
  const sembrado = core.sembrarBomDesdeOrdenes({
    ordenes: state.workOrders || [],
    materiales: state.materials || [],
    nps: npsEscenario,
  });
  const manuales = forecastCache.bom.filter(function (fila) {
    return String(fila.origen || "") === "manual";
  }).map(function (fila) { return String(fila.np).toUpperCase() + "|" + String(fila.componente).toUpperCase(); });
  if (!sembrado.filas.length) {
    forecastCache.avisos = sembrado.avisos;
    renderForecastAvisos();
    return showToast("El historico de OTs no dejo ninguna linea: no se escribio nada", 9000);
  }
  const informe = await writer.sembrarBom(sembrado.filas, { clavesManuales: manuales, avisos: sembrado.avisos });
  if (!informe.ok) return showToast("No se sembro el BOM: " + (informe.motivo || "sin detalle"), 9000);
  forecastCache.cargado = false;
  await cargarForecast(true);
  showToast("BOM sembrado: " + informe.escritas + " linea(s) de " + sembrado.nps + " NP del escenario");
}

async function forecastExportar() {
  const core = forecastModulo();
  if (!core) return showToast("Este build no trae ForecastCore");
  const reporte = forecastReporteCalculado();
  if (!reporte) return showToast("Elige un forecast con horizonte para exportar");
  const lineas = forecastLineasEnMemoria();
  // El motor nombra las hojas con `nombre`; el constructor XLSX lee `name`. Sin
  // este mapeo el archivo salia con "Hoja1, Hoja2..." y no con Reporte/Materiales.
  const hojas = core.hojasDelReporte(reporte, lineas).map(function (hoja) {
    return { name: hoja.nombre, headers: hoja.headers, rows: hoja.rows };
  });
  const marca = String((forecastElegido() && forecastElegido().nombre) || "forecast")
    .replace(/[^\w\-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "forecast";
  const bytes = buildMultiSheetXlsxBytes(hojas);
  downloadBlob(bytes, "forecast-" + marca + ".xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  showToast("Exportado: " + reporte.filas.length + " material(es) en " + hojas.length + " hojas");
}

function toolChangeReportData(op) {
  const stored = {
    fromHerramental: reportToolValue(op.toolChangeFromHerramental),
    fromKit: reportToolValue(op.toolChangeFromKit),
    toHerramental: reportToolValue(op.toolChangeToHerramental),
    toKit: reportToolValue(op.toolChangeToKit),
  };
  if (stored.fromHerramental || stored.fromKit || stored.toHerramental || stored.toKit) return stored;
  const sources = [op.log, op.comentario].map((value) => String(value || ""));
  for (const source of sources) {
    const formatted = source.match(/Cambio de herramental de \((.+?) --> (.+)\)\s*$/);
    if (formatted) {
      const from = parseToolPair(formatted[1]);
      const to = parseToolPair(formatted[2]);
      if (from.herramental || from.kit || to.herramental || to.kit) {
        return { fromHerramental: from.herramental, fromKit: from.kit, toHerramental: to.herramental, toKit: to.kit };
      }
    }
  }
  const segment = sources.map((item) => item.split("|").map((part) => part.trim())).flat().reverse().find((item) => item.includes("->")) || "";
  const parts = segment.split(/\s*->\s*/);
  const from = parseToolPair(parts[0]?.replace(/^.*?(?:PLANIFICADOR_HEURISTICO|PLANNER_CORE_V\d*)\s+/i, ""));
  const to = parseToolPair(parts[1]);
  return { fromHerramental: from.herramental, fromKit: from.kit, toHerramental: to.herramental, toKit: to.kit };
}

function parseToolPair(value) {
  const [herramental, kit] = String(value || "").trim().split("/");
  return { herramental: reportToolValue(herramental), kit: reportToolValue(kit) };
}

function reportToolValue(value) {
  const text = cleanToolValue(value);
  const key = normalizeStatus(text);
  return ["SIN_HERR", "SIN_HERRAMENTAL", "SIN_KIT", "SIN_ANTECEDENTE"].includes(key) ? "" : text;
}

function formatToolPair(herramental, kit) {
  return [reportToolValue(herramental), reportToolValue(kit)].filter(Boolean).join(", ") || "SIN HERRAMENTAL";
}

function toolChangeReportComment(op) {
  const change = toolChangeReportData(op);
  const destinationHerramental = change.toHerramental || cleanToolValue(op.herramental);
  const destinationKit = change.toKit || cleanToolValue(op.kitHerramental);
  const fromText = formatToolPair(change.fromHerramental, change.fromKit);
  const toText = formatToolPair(destinationHerramental, destinationKit);
  if (/^Cambio de herramental de \(/i.test(fromText)) return fromText.replace(/\)+$/, "");
  return `Cambio de herramental de (${fromText} --> ${toText})`;
}

function reportSelectionLabel(selection) {
  const range = window.PlanningWorkflowCore.reportDateRange(selection.date, selection.futureDays);
  return `Rango ${formatShortDate(parseDateOnlyValue(range.start))} - ${formatShortDate(parseDateOnlyValue(range.end))}`;
}

function reportWeekLabelForDate(value) {
  const range = selectedWeekRange(value);
  return `${formatShortDate(range.start)} - ${formatShortDate(addDays(range.end, -1))} ${range.start.getFullYear()}`;
}

function parseDateOnlyValue(value) {
  const parsed = parseDate(value);
  return parsed ? new Date(parsed.year, parsed.month - 1, parsed.day) : new Date();
}

function operationsForDayReport(operator = "") {
  return (Array.isArray(reportOperationsSource()) ? reportOperationsSource() : [])
    .filter((op) => {
      if (operator && op.operador !== operator) return false;
      const start = opStart(op);
      const end = opEnd(op);
      return Boolean(start && end);
    })
    .sort((a, b) => opStart(a) - opStart(b) || Number(a.secuencia) - Number(b.secuencia));
}

function operationsForWeekSource(source, operator = "", weekDate = state.reportWeekStart) {
  const range = selectedWeekRange(weekDate);
  return (Array.isArray(source) ? source : [])
    .filter((op) => {
      if (operator && op.operador !== operator) return false;
      const start = opStart(op);
      const end = opEnd(op);
      return Boolean(start && end && start < range.end && end > range.start);
    })
    .sort((a, b) => opStart(a) - opStart(b) || Number(a.secuencia) - Number(b.secuencia));
}

function isToolChangeReportOperation(op) {
  return normalizeStatus(op.tipoInsercion) === "CAMBIO_HERRAMENTAL" ||
    /CAMBIO\s+(?:DE\s+)?HERRAMENTAL/.test(normalizeStatus(op.descripcion || op.log));
}

const FINAL_RELEASE_OPERATION_CTS = new Set(["5504", "5537"]);
const FINAL_RELEASE_OPERATION_CODE_RE = /(?:^|[\s:/])(16OC|39OTD)(?=[\s:/]|$)/i;

function finalReleaseOperationMatch(op) {
  if (!op) return null;
  const raw = String(op.ct ?? "").trim();
  if (FINAL_RELEASE_OPERATION_CTS.has(raw)) {
    return { ct: raw, label: raw === "5504" ? "39OTD" : "16OC" };
  }
  if (raw && raw !== "SIN_CT") return null;
  const code = String(op.descripcion || "").match(FINAL_RELEASE_OPERATION_CODE_RE);
  if (code) {
    const label = code[1].toUpperCase();
    return { ct: label === "39OTD" ? "5504" : "5537", label };
  }
  const resolved = window.PlannerCore?.capabilityForOperation
    ? String(window.PlannerCore.capabilityForOperation(op, state)?.ct || "").trim()
    : "";
  if (FINAL_RELEASE_OPERATION_CTS.has(resolved)) {
    return { ct: resolved, label: resolved === "5504" ? "39OTD" : "16OC" };
  }
  return null;
}

function isFinalReleaseOperation(op) {
  return Boolean(finalReleaseOperationMatch(op));
}

function reportOperationCommentCell(op) {
  if (isToolChangeReportOperation(op)) {
    return `<span class="report-comment-fixed">${escapeHtml(toolChangeReportComment(op))}</span>`;
  }
  return reportCommentEditor([op.id], op.comentario || "");
}

function reportCommentEditor(operationIds, value) {
  const comment = String(value || "").trim();
  if (!isReportSnapshotEditable()) return escapeHtml(comment);
  return `<input class="report-comment-input" type="text" maxlength="250" data-operation-ids="${escapeHtml((operationIds || []).join("|"))}" value="${escapeHtml(comment)}" placeholder="Comentario opcional" aria-label="Comentario opcional">`;
}

function bindReportCommentInputs(container) {
  container.querySelectorAll(".report-comment-input").forEach((input) => {
    input.addEventListener("change", () => {
      const ids = String(input.dataset.operationIds || "").split("|").filter(Boolean);
      const comment = String(input.value || "").trim();
      checkpointState();
      for (const op of state.operations) {
        if (ids.includes(op.id)) op.comentario = comment;
      }
      input.value = comment;
      saveState();
      showToast("Comentario guardado");
    });
  });
}

function isReportSnapshotEditable() {
  return !reportSnapshot || reportSnapshot.snapshotId === "draft";
}

const operationPlanStatusActions = new Map();
const detachedPlanStatusRows = new WeakMap();

function planStatusActionCell(op) {
  const completed = isPlanCompletedOperation(op, activePlanReportStatuses());
  const key = operationCompletionKey(op);
  return `<button class="plan-status-action ${completed ? "reopen" : "complete"}" type="button" data-plan-status-key="${escapeHtml(key)}" aria-label="${completed ? "Cambiar a pendiente" : "Marcar completada"}" title="${completed ? "Reabrir operacion" : "Marcar completada"}"${operationPlanStatusActions.has(key) ? " disabled" : ""}>${completed ? "Reabrir" : "Completar"}</button>`;
}

function bindPlanStatusActions(container) {
  container.querySelectorAll("[data-plan-status-key]").forEach((button) => {
    button.addEventListener("click", () => toggleOperationPlanStatus(button.dataset.planStatusKey));
  });
}

function planStatusButtons(key) {
  return [els.operatorReport, els.adjusterReport, els.subcontractReport, els.releaseReport, els.selectedJobPanel].flatMap((container) =>
    Array.from(container?.querySelectorAll("[data-plan-status-key]") || [])
  ).filter((button) => button.dataset.planStatusKey === key);
}

function setPlanStatusButtonsDisabled(key, disabled) {
  planStatusButtons(key).forEach((button) => { button.disabled = disabled; });
}

function findPlanStatusReportRow(container, key) {
  return Array.from(container?.querySelectorAll("[data-plan-status-row-key]") || [])
    .find((row) => row.dataset.planStatusRowKey === key) || null;
}

function detachedPlanStatusRow(container, key) {
  if (!container) return null;
  return detachedPlanStatusRows.get(container)?.get(key) || null;
}

function setDetachedPlanStatusRow(container, key, value) {
  if (!container) return;
  let rows = detachedPlanStatusRows.get(container);
  if (!rows) {
    rows = new Map();
    detachedPlanStatusRows.set(container, rows);
  }
  if (value) rows.set(key, value);
  else rows.delete(key);
}

function updatePlanStatusReportRow(container, key, selection, renderRow, rerenderReport, bindComments = false) {
  let row = findPlanStatusReportRow(container, key);
  const detached = detachedPlanStatusRow(container, key);
  const index = selection.rows.findIndex((operation) => operationCompletionKey(operation) === key);
  if (index < 0) {
    if (row) {
      setDetachedPlanStatusRow(container, key, { row, parent: row.parentNode, nextSibling: row.nextSibling });
      row.remove();
    }
    return;
  }
  if (!row && detached?.parent) {
    if (typeof container.contains !== "function" || !container.contains(detached.parent)) {
      setDetachedPlanStatusRow(container, key, null);
      rerenderReport();
      return;
    }
    const nextSibling = detached.nextSibling?.parentNode === detached.parent ? detached.nextSibling : null;
    detached.parent.insertBefore(detached.row, nextSibling);
    row = detached.row;
    setDetachedPlanStatusRow(container, key, null);
  }
  if (!row) return;
  row.outerHTML = renderRow(selection.rows[index], index);
  const replacement = findPlanStatusReportRow(container, key);
  if (!replacement) return;
  if (bindComments) bindReportCommentInputs(replacement);
  bindPlanStatusActions(replacement);
}

function updatePlanStatusReport(container, key, selectionFactory, filterType, input, futureDays, count, renderRow, rerenderReport, bindComments = false) {
  if (!findPlanStatusReportRow(container, key) && !detachedPlanStatusRow(container, key)) return;
  const selection = selectionFactory();
  renderReportFilterStatus(filterType, input, futureDays, count, selection);
  updatePlanStatusReportRow(container, key, selection, renderRow, rerenderReport, bindComments);
}

function discardDetachedPlanStatusRows(key) {
  [els.operatorReport, els.adjusterReport].forEach((container) => setDetachedPlanStatusRow(container, key, null));
}

function renderPlanStatusRow(key) {
  const stateOperation = state.operations.find((op) => operationCompletionKey(op) === key);
  const reportOperation = reportOperationsSource().find((op) => operationCompletionKey(op) === key);
const operation = stateOperation || reportOperation;
  const sourceStatuses = activePlanReportStatuses();
  const current = sourceStatuses[key];
  const completed = current?.status === "COMPLETADA_PLAN" || isPlanCompletedOperation(operation, sourceStatuses);
  planStatusButtons(key).forEach((button) => {
    button.classList.toggle("complete", !completed);
    button.classList.toggle("reopen", completed);
    button.setAttribute("aria-label", completed ? "Cambiar a pendiente" : "Marcar completada");
    button.setAttribute("title", completed ? "Reabrir operacion" : "Marcar completada");
    button.textContent = completed ? "Reabrir" : "Completar";
  });
  updatePlanStatusReport(
    els.operatorReport, key, operatorReportSelection, "operator",
    els.operatorReportStartInput, els.operatorReportFutureDays, els.operatorReportCount,
(op, index) => renderProductionReportRow(op, index, { statusActions: reportSourceAllowsOperationTracking() }),
    renderOperatorReport, true
  );
  updatePlanStatusReport(
    els.adjusterReport, key, adjusterReportSelection, "adjuster",
    els.adjusterReportStartInput, els.adjusterReportFutureDays, els.adjusterReportCount,
    (op, index) => renderAdjusterReportRow(op, index, { statusActions: reportSourceAllowsOperationTracking() }), renderAdjusterReport
  );
  renderSubcontractReport();
  renderReleaseReport();
  if (operation && (state.selectedOperationId === operation.id || selectedJobOt() === operation.ot)) renderSelectedJobPanel();
}

function schedulePlanStatusBackgroundWork() {
  const refresh = () => {
    if (typeof planStatusBackgroundRefreshPending !== "undefined") planStatusBackgroundRefreshPending = false;
    invalidateGanttCache();
    renderTop();
    renderPlanAlerts();
    renderDraftExecutiveSummary();
    const activeView = typeof document !== "undefined" ? document.querySelector(".workspace")?.dataset.view : "";
    const view = activeView || "plan";
    if (view === "plan") renderGantt();
    if (view === "loads" || view === "saturation") renderLoads();
  };
  if (typeof planStatusBackgroundRefreshPending !== "undefined" && planStatusBackgroundRefreshPending) return;
  if (typeof planStatusBackgroundRefreshPending !== "undefined") planStatusBackgroundRefreshPending = true;
  if (typeof window.schedulePlanStatusBackgroundRefresh === "function") window.schedulePlanStatusBackgroundRefresh(refresh);
  else window.setTimeout(refresh, 24);
}

function scheduleJobLockBackgroundWork() {
  const refresh = () => {
    if (typeof jobLockBackgroundRefreshPending !== "undefined") jobLockBackgroundRefreshPending = false;
    invalidateGanttCache();
    renderTop();
    renderPlanAlerts();
    const activeView = typeof document !== "undefined" ? document.querySelector(".workspace")?.dataset.view : "";
    const view = activeView || "plan";
    if (view === "plan") renderGantt();
    if (view === "loads" || view === "saturation") renderLoads();
  };
  if (typeof jobLockBackgroundRefreshPending !== "undefined" && jobLockBackgroundRefreshPending) return;
  if (typeof jobLockBackgroundRefreshPending !== "undefined") jobLockBackgroundRefreshPending = true;
  if (typeof window.scheduleJobLockBackgroundRefresh === "function") window.scheduleJobLockBackgroundRefresh(refresh);
  else window.setTimeout(refresh, 24);
}

const operationPlanStatusWatchdogTimeouts = new Map();

function toggleOperationPlanStatus(key) {
  if (operationPlanStatusActions.has(key)) return operationPlanStatusActions.get(key);
  operationPlanStatusActions.set(key, true);
  setPlanStatusButtonsDisabled(key, true);
  const action = performToggleOperationPlanStatus(key);
  const tracked = action.finally(() => {
    if (operationPlanStatusActions.get(key) !== tracked) return;
    operationPlanStatusActions.delete(key);
    setPlanStatusButtonsDisabled(key, false);
  });
  operationPlanStatusActions.set(key, tracked);
  const watchdog = setTimeout(() => {
    if (operationPlanStatusActions.get(key) !== tracked) return;
    operationPlanStatusActions.delete(key);
    setPlanStatusButtonsDisabled(key, false);
    showToast("La persistencia de estado tardo demasiado; intenta de nuevo", 5000);
  }, 20000);
  const previous = operationPlanStatusWatchdogTimeouts.get(key);
  if (previous) clearTimeout(previous);
  operationPlanStatusWatchdogTimeouts.set(key, watchdog);
  void tracked.finally(() => {
    const current = operationPlanStatusWatchdogTimeouts.get(key);
    if (current === watchdog) {
      clearTimeout(watchdog);
      operationPlanStatusWatchdogTimeouts.delete(key);
    }
  });
  return tracked;
}

async function performToggleOperationPlanStatus(key) {
  if (typeof planStateMutationVersion !== "undefined") planStateMutationVersion += 1;
  const stateOperation = state.operations.find((op) => operationCompletionKey(op) === key);
  const reportOperation = reportOperationsSource().find((op) => operationCompletionKey(op) === key);
  const operation = stateOperation || reportOperation;
  const sourceStatuses = activePlanReportStatuses();
  const current = sourceStatuses[key];
  const completed = current?.status === "COMPLETADA_PLAN" || isPlanCompletedOperation(operation, sourceStatuses);
  if (!operation && !current) return showToast("No se encontro la operacion");
  const previousStatus = current ? deepClone(current) : undefined;
  const previousOperation = operation ? deepClone(operation) : undefined;
  const previousLockedOts = Array.isArray(state.lockedOts) ? [...state.lockedOts] : [];
  checkpointState();
  if (completed) {
    writePlanStatusByOrigin(key, { ...(current || {}), status: "PENDIENTE", reopenedAt: new Date().toISOString() });
    if (operation) {
      operation.planStatus = "PENDIENTE";
      if (stateOperation) {
        operation.needsReschedule = true;
        operation.autoFrozen = false;
        operation.fechaInicio = "";
        operation.horaInicio = "";
        operation.fechaFin = "";
        operation.horaFin = "";
      }
      operation.log = appendLog(operation.log, "REABIERTA_PLAN_APP");
    }
    const reopenedOt = String(operation?.ot || current?.ot || "").trim();
    if (reopenedOt) unblockOtAfterCompletion(reopenedOt);
    return persistOptimisticPlanStatus(key, operation, previousStatus, previousOperation, previousLockedOts,
      "Operacion reabierta; se incluira en la siguiente reprogramacion");
  }

  const type = isToolChangeReportOperation(operation) ? "TOOL_CHANGE" : "OPERATION";
  const workOrder = workOrderForOt(operation?.ot || current?.ot);
  const toToolKey = window.PlannerCore?.operationToolKey
    ? window.PlannerCore.operationToolKey(operation)
    : "";
  writePlanStatusByOrigin(key, {
    key,
    type,
    status: "COMPLETADA_PLAN",
    operationId: operation?.id || current?.operationId || "",
    ot: operation?.ot || current?.ot || "",
    sequence: Number(operation?.secuencia || current?.sequence || 0),
    ct: operation?.ct || current?.ct || "",
    operator: operation?.operador || current?.operator || "",
    machine: operation?.maquina || current?.machine || "",
    article: operation?.parte || workOrder?.item || current?.article || "",
    description: operation?.descripcion || current?.description || "",
    startDate: operation?.fechaInicio || current?.startDate || "",
    startTime: operation?.horaInicio || current?.startTime || "",
    endDate: operation?.fechaFin || current?.endDate || "",
    endTime: operation?.horaFin || current?.endTime || "",
    fromHerramental: operation?.toolChangeFromHerramental || "",
    fromKit: operation?.toolChangeFromKit || "",
    toHerramental: operation?.toolChangeToHerramental || operation?.herramental || "",
    toKit: operation?.toolChangeToKit || operation?.kitHerramental || "",
    toToolKey,
    completedAt: new Date().toISOString(),
  });
  if (operation) {
    operation.planStatus = "COMPLETADA_PLAN";
    operation.needsReschedule = false;
    operation.log = appendLog(operation.log, "COMPLETADA_PLAN_APP");
  }
  const cascadeChanges = completePriorSequenceOperations(operation?.ot || current?.ot || "", operation, key);
  const completedOt = String(operation?.ot || current?.ot || "").trim();
  if (completedOt) blockOtForCompletion(completedOt);
  return persistOptimisticPlanStatus(key, operation, previousStatus, previousOperation, previousLockedOts,
    type === "TOOL_CHANGE" ? "Cambio de herramental completado" : "Operacion completada", cascadeChanges);
}

function completePriorSequenceOperations(ot, completedOperation, completedKey) {
  const cascadeChanges = [];
  if (!ot || !Array.isArray(state.operations)) return cascadeChanges;
  const origin = planStatusOriginForSource();
  const statuses = origin === "draft" ? draftViewStatuses() : statusesForPlanOrigin(origin);
  const affectsDraft = origin === "draft" || origin === latestPublishedOriginId();
  const sequence = state.operations
    .filter((op) => String(op.ot) === String(ot))
    .sort((a, b) => sequenceSort(a, b) || ((opStart(a)?.getTime() || 0) - (opStart(b)?.getTime() || 0)));
  const targetIndex = sequence.findIndex((op) => op === completedOperation || operationCompletionKey(op) === completedKey);
  if (targetIndex < 0) return cascadeChanges;
  for (let i = 0; i < targetIndex; i++) {
    const prior = sequence[i];
    const priorKey = operationCompletionKey(prior);
    if (!priorKey || statuses[priorKey]?.status === "COMPLETADA_PLAN") continue;
    const previousStatus = statuses[priorKey] ? deepClone(statuses[priorKey]) : undefined;
    const previousPlanStatus = prior.planStatus;
    writePlanStatusByOrigin(priorKey, {
      key: priorKey,
      type: isToolChangeReportOperation(prior) ? "TOOL_CHANGE" : "OPERATION",
      status: "COMPLETADA_PLAN",
      operationId: prior.id || "",
      ot: prior.ot || "",
      sequence: Number(prior.secuencia || 0),
      ct: prior.ct || "",
      operator: prior.operador || "",
      machine: prior.maquina || "",
      article: prior.parte || "",
      description: prior.descripcion || "",
      completedAt: new Date().toISOString(),
    });
    if (affectsDraft && state.operations.includes(prior)) {
      prior.planStatus = "COMPLETADA_PLAN";
      prior.needsReschedule = false;
      prior.log = appendLog(prior.log, "COMPLETADA_PLAN_APP");
    }
    cascadeChanges.push({ key: priorKey, ot: prior.ot || "", previousStatus, previousPlanStatus, prior });
  }
  return cascadeChanges;
}

function blockOtForCompletion(ot) {
  if (!shouldMutateDraftFromSource()) return;
  const key = String(ot || "").trim();
  if (!key) return;
  if (!Array.isArray(state.lockedOts)) state.lockedOts = [];
  if (!state.lockedOts.includes(key)) state.lockedOts.push(key);
  state.operations.filter((op) => String(op.ot) === key).forEach((op) => {
    op.locked = true;
  });
  appSheetMarkDirtyScope("plan");
}

function unblockOtAfterCompletion(ot) {
  if (!shouldMutateDraftFromSource()) return;
  const key = String(ot || "").trim();
  if (!key) return;
  if (typeof otHasPendingOperation === "function" && !otHasPendingOperation(key)) return;
  state.lockedOts = (Array.isArray(state.lockedOts) ? state.lockedOts : []).filter((item) => String(item) !== key);
  state.operations.filter((op) => String(op.ot) === key).forEach((op) => {
    op.locked = false;
  });
  appSheetMarkDirtyScope("plan");
}

async function persistOptimisticPlanStatus(key, operation, previousStatus, previousOperation, previousLockedOts, message, cascadeChanges = []) {
  const affectedKeys = [key, ...cascadeChanges.map((item) => item.key).filter((itemKey) => itemKey && itemKey !== key)];
  const affectedOts = [operation?.ot, ...cascadeChanges.map((item) => item.ot)].filter(Boolean)
    .filter((value, index, list) => list.indexOf(value) === index);
  const renderPlanStatusChange = () => {
    affectedKeys.forEach((itemKey) => renderPlanStatusRow(itemKey));
    if (typeof updateQueueLockCard === "function") affectedOts.forEach((ot) => updateQueueLockCard(ot));
    schedulePlanStatusBackgroundWork();
  };

  renderPlanStatusChange();
  showToast(message);
  if (!appSheetDisponible()) {
    affectedKeys.forEach(discardDetachedPlanStatusRows);
    return true;
  }
  try {
    window.clearTimeout(appSheetSaveTimer);
    operationStatusSavesInFlight += 1;
    try {
      const origin = planStatusOriginForSource();
      const bucket = origin === "draft" ? state.operationPlanStatuses : state.publishedPlanStatuses?.[origin] || {};
      const savedStatuses = affectedKeys.map((itemKey) => bucket[itemKey]).filter(Boolean);
      const saved = await PPSupabaseBridgeReplacement.saveOperationPlanStatus({
        revision: Number(state.revision || 0),
        status: savedStatuses[0] || {},
        statuses: savedStatuses,
      });
      state.revision = Math.max(Number(state.revision || 0), Number(saved?.revision || 0));
      state.savedAt = saved?.savedAt || state.savedAt;
      affectedKeys.forEach(clearPendingPlanStatusSaveKeys);
      affectedKeys.forEach(discardDetachedPlanStatusRows);
      return true;
    } finally {
      operationStatusSavesInFlight -= 1;
      if (!operationStatusSavesInFlight && appSheetDirtyScopes.size) queueAppSheetSave("plan");
    }
    affectedKeys.forEach(clearPendingPlanStatusSaveKeys);
    affectedKeys.forEach(discardDetachedPlanStatusRows);
    return true;
  } catch (error) {
    console.warn("No se pudo guardar el estado de la operacion:", error);
    showToast("Error de guardado; intente recargar la pagina", 5000);
  }
  affectedKeys.forEach(clearPendingPlanStatusSaveKeys);
  rollbackPlanStatusByOrigin(key, previousStatus);
  if (operation && previousOperation) Object.assign(operation, previousOperation);
  cascadeChanges.forEach((item) => {
    rollbackPlanStatusByOrigin(item.key, item.previousStatus);
    if (item.prior) item.prior.planStatus = item.previousPlanStatus;
  });
  if (Array.isArray(previousLockedOts)) {
    state.lockedOts = [...previousLockedOts];
    state.operations.forEach((op) => { op.locked = previousLockedOts.includes(String(op.ot)); });
    appSheetMarkDirtyScope("plan");
  }
  if (typeof planStateMutationVersion !== "undefined") planStateMutationVersion += 1;
  renderPlanStatusChange();
  showToast("No se pudo guardar el estado; se restauro el valor anterior");
  return false;
}

function renderProductionReportRow(op, index, options = {}) {
  const start = opStart(op);
  const end = opEnd(op);
  // MEDIDO 2026-10-30 (OT 4111, "Plan por operador"): la OT cerrada ya no esta en
  // `state.workOrders`, asi que `workOrderForOt` daba null y la fila salia con Parte y Piezas
  // vacios. Se cae a la ficha efectiva de la OT cerrada (resumen compacto + espejo), que si
  // conserva el articulo y la cantidad.
  const workOrder = workOrderForOt(op.ot) || closedWorkOrderFichaForOt(op.ot);
  const machineArea = cleanResourceValue(op.maquina);
  const effectiveReportTool = isToolChangeReportOperation(op)
    ? cleanToolValue(op.toolChangeToHerramental || op.herramental)
    : cleanToolValue(op.herramental)
      || cleanToolValue(window.PlanningWorkflowCore.effectiveJobTool(state, { ot: op.ot, parte: op.parte || workOrder?.item || "", ops: [op] }, ["5459", "5527"]))
      || (isBendingAppOperation(op)
        ? cleanToolValue(toolCatalogForAppOperation(op)?.herramental)
        : "");
  const pieces = Number(op.cantidadPendiente || workOrder?.pendingQuantity || 0);
  return `<tr data-plan-status-row-key="${escapeHtml(operationCompletionKey(op))}">
    <td>${index + 1}</td>
    <td>${escapeHtml(op.ot)}</td>
    <td>${escapeHtml(op.parte || workOrder?.item || "")}</td>
    <td>${escapeHtml(op.descripcion || op.tipoInsercion || "")}</td>
    <td>${pieces > 0 ? formatReportNumber(pieces) : ""}</td>
    <td>${escapeHtml(machineArea)}</td>
    <td>${escapeHtml(effectiveReportTool)}</td>
    <td>${formatReportDuration(operationCycleMinutesForReport(op))}</td>
    <td>${formatReportDuration(operationSetupMinutesForReport(op))}</td>
    <td>${formatReportDuration(scheduledProductionMinutesForExport(op))}</td>
    <td>${escapeHtml(start ? formatReportDate(start) : "")}</td>
    <td>${escapeHtml(start ? formatReportTime(start) : "")}</td>
    <td>${escapeHtml(end ? formatReportDate(end) : "")}</td>
    <td>${escapeHtml(end ? formatReportTime(end) : "")}</td>
    <td>${reportOperationCommentCell(op)}</td>
    ${options.statusActions ? `<td class="report-status-action-column">${planStatusActionCell(op)}</td>` : ""}
  </tr>`;
}

function operationCycleMinutesForReport(op) {
  const cycle = Number(op?.tiempoCiclo ?? op?.cycleTime ?? 0);
  if (cycle > 0) return cycle;
  const production = Number(op?.tiempoProd ?? op?.productionTime ?? 0);
  const pieces = Number(op?.cantidadPendiente ?? op?.cantPendiente ?? op?.pendingPieces ?? 0);
  if (production > 0 && pieces > 0) return Math.round((production / pieces) * 100) / 100;
  return 0;
}

function operationSetupMinutesForReport(op) {
  return Number(op?.tiempoSetup ?? op?.setupTime ?? 0);
}

function renderProductionReportTable(operations, options = {}) {
  const headers = ["Num", "O.T.", "Parte", "OP", "Piezas", "Maq/Area", "Herramental", "TC (min)", "Tiempo setup", "Tiempo prod.", "F. inicio", "H. inicio", "F. fin", "H. fin", "Comentarios"];
  if (options.statusActions) headers.push("Estado");
  const body = operations.map((op, index) => renderProductionReportRow(op, index, options)).join("");
  return `<thead><tr>${headers.map((header) => `<th class="${header === "Estado" ? "report-status-action-column" : ""}">${header}</th>`).join("")}</tr></thead><tbody>${body || emptyTableRow(headers.length, "Sin operaciones programadas en esta semana")}</tbody>`;
}

function formatReportNumber(value) {
  const numeric = Number(value || 0);
  return Number.isInteger(numeric) ? String(numeric) : numeric.toFixed(2).replace(/\.00$/, "");
}

function formatCurrency(value) {
  return new Intl.NumberFormat("es-MX", { style: "currency", currency: "MXN", minimumFractionDigits: 2, maximumFractionDigits: 2 })
    .format(Number(value || 0));
}

function showTab(tab) {
  document.querySelectorAll(".tabs button").forEach((button) => {
    button.classList.toggle("tab-active", button.dataset.tab === tab);
  });
  document.querySelectorAll(".tab-panel").forEach((panel) => panel.classList.remove("active"));
  document.getElementById(`${tab}Tab`).classList.add("active");
  // RULE-SUP-078: "Liberacion real" lee `ensambles_ot` al abrirse (no viaja en el estado del
  // plan). El render es idempotente y usa la cache de la sesion.
  if (tab === "releaseReal") renderReleaseRealReport();
  if (tab === "faltantes") {
    renderFaltantesReport();
    void cargarFaltanteSemanal(false);
  }
  if (tab === "tableroCompP2") {
    renderTableroSemanal();
    void cargarFaltanteSemanal(false);
  }
  // FORECAST: la primera vez lee Supabase; despues repinta con la cache de la sesion
  // (las cantidades del plan pueden haber cambiado, pero el reporte se recalcula).
  if (tab === "forecast") cargarForecast(false);
}

function addOperator() {
  const value = els.newOperatorInput.value.trim().toUpperCase();
  if (!value) return;
  if (value === "SIN_OPERADOR") {
    showToast("SIN_OPERADOR es un estado reservado");
    return;
  }
  if (value === "SUBCONTRATO") {
    showToast("SUBCONTRATO es un recurso externo reservado");
    return;
  }
  if (state.operators.includes(value)) {
    showToast("El operador ya existe");
    return;
  }
  state.operators.push(value);
  state.operatorProfiles[value] = { name: value, category: "FUERA_DE_PLAN" };
  state.operatorPerformance[value] = 100;
  rememberLocalCapabilityConfigEdit();
  els.newOperatorInput.value = "";
  saveAndRender("Operador agregado", "matrix");
}

function updateResourceProfile(resource, patch) {
  if (!state.operators.includes(resource)) return;
  checkpointState();
  state.operatorProfiles[resource] = {
    ...(state.operatorProfiles[resource] || { name: resource, category: defaultResourceCategory(resource) }),
    ...patch,
  };
  state.operatorProfiles[resource].name = String(state.operatorProfiles[resource].name || resource).trim() || resource;
  state.operatorProfiles[resource].category = normalizeResourceCategory(state.operatorProfiles[resource].category);
  rememberLocalCapabilityConfigEdit();
  saveAndRender("Recurso actualizado", "matrix");
}

function formatResourceCategoryLabel(category) {
  if (category === "ACABADOS") return "ACABADOS";
  if (category === "FUERA_DE_PLAN") return "FUERA DE PLAN";
  return "TD";
}

function addCt() {
  const key = els.newCtInput.value.trim();
  if (!key) return showToast("Selecciona una operacion existente de NetSuite");
  const capability = state.operationCatalog.find((item) => item.key === key);
  if (!capability) return showToast("La operacion ya no existe en el catalogo de NetSuite");
  const identity = capabilityKey(capability.ct, capability.label);
  if (getCapabilityRows().some((item) => capabilityKey(item.ct, item.label) === identity)) {
    renderOperationCatalogSelect();
    return showToast("La operacion ya esta agregada a la matriz");
  }
  if (!state.cts.includes(capability.ct)) state.cts.push(capability.ct);
  if (!state.configuredCapabilities.includes(capability.key)) state.configuredCapabilities.push(capability.key);
  state.hiddenCapabilities = state.hiddenCapabilities.filter((key) => key !== capability.key);
  if (!state.matrix[capability.key]) state.matrix[capability.key] = [];
  if (!CAPACITY_MODES.includes(state.capacityModes[capability.key])) state.capacityModes[capability.key] = "FINITA";
  els.newCtInput.value = "";
  rememberLocalCapabilityConfigEdit();
  saveAndRender("Operacion agregada", "matrix");
}

function removeCapability(key) {
  if (key === TOOL_CHANGE_CAPABILITY.key) {
    showToast("CAMBIO DE HERRAMENTAL es obligatorio para OTs con doblado");
    return;
  }
  const capability = getCapabilityRows().find((row) => row.key === key);
  if (!capability) return;
  state.customCapabilities = state.customCapabilities.filter((row) => row.key !== key);
  state.configuredCapabilities = state.configuredCapabilities.filter((configuredKey) => configuredKey !== key);
  state.excludedCapabilities = state.excludedCapabilities.filter((excludedKey) => excludedKey !== key);
  invalidateCurrentPlanOperationsCache();
  if (!state.hiddenCapabilities.includes(key)) state.hiddenCapabilities.push(key);
  delete state.matrix[key];
  delete state.capacityModes[key];
  const ctStillUsed = state.operations.some((op) => op.ct === capability.ct) ||
    state.customCapabilities.some((row) => row.ct === capability.ct);
  if (!ctStillUsed) {
    state.cts = state.cts.filter((ct) => ct !== capability.ct);
    delete state.matrix[capability.ct];
    delete state.capacityModes[capability.ct];
  }
  rememberLocalCapabilityConfigEdit();
  saveAndRender(`Operacion retirada de la matriz; ${capability.count} operaciones del plan se conservaron`, "matrix");
}

function removeOperator(operator) {
  if (!state.operators.includes(operator)) return;
  if (typeof window !== "undefined" && !window.confirm(`Eliminar operador ${operator} de la matriz de habilidades?`)) return;
  checkpointState();
  // Borrado a proposito de la fila en `operators` (RULE-SUP-061), y SI el ambito de
  // catalogos: esta accion vive en la pestana de matriz, y saveAndRender por omision
  // guarda solo el plan, con lo que guardarCatalogos no correria y la fila se quedaria
  // en la base reapareciendo al refrescar.
  registrarBorradoDeCatalogo("operators", operator);
  appSheetMarkDirtyScope("catalogs");
  state.operators = state.operators.filter((name) => name !== operator);
  for (const key of Object.keys(state.matrix)) {
    state.matrix[key] = (state.matrix[key] || []).filter((name) => name !== operator);
  }
  delete state.operatorPerformance[operator];
  delete state.operatorProfiles[operator];
  let released = 0;
  for (const op of state.operations) {
    if (op.operador !== operator) continue;
    op.operador = "SIN_OPERADOR";
    op.log = appendLog(op.log, `OPERADOR_ELIMINADO_APP ${operator}`);
    released++;
  }
  rememberLocalCapabilityConfigEdit();
  saveAndRender(`Operador eliminado; ${released} operaciones quedaron sin asignar`);
}

function renameOperator(operator, requestedName) {
  if (!state.operators.includes(operator)) return;
  const nextName = String(requestedName || "").trim().toUpperCase();
  if (!nextName) {
    showToast("El nombre del operador no puede quedar vacio");
    renderMatrix();
    return;
  }
  if (nextName === "SIN_OPERADOR") {
    showToast("SIN_OPERADOR es un estado reservado");
    renderMatrix();
    return;
  }
  if (nextName === "SUBCONTRATO") {
    showToast("SUBCONTRATO es un recurso externo reservado");
    renderMatrix();
    return;
  }
  if (nextName === operator) return;
  if (state.operators.some((name) => name !== operator && normalizeStatus(name) === normalizeStatus(nextName))) {
    showToast("Ya existe un operador con ese nombre");
    renderMatrix();
    return;
  }

  checkpointState();
  // Borrado a proposito del NOMBRE VIEJO en `operators` (el nuevo entra por el upsert
  // normal) y ambito de catalogos, por el mismo motivo que removeOperator (RULE-SUP-061).
  registrarBorradoDeCatalogo("operators", operator);
  appSheetMarkDirtyScope("catalogs");
  state.operators = state.operators.map((name) => name === operator ? nextName : name);
  for (const key of Object.keys(state.matrix)) {
    state.matrix[key] = uniq((state.matrix[key] || []).map((name) => name === operator ? nextName : name));
  }

  const performance = Number(state.operatorPerformance?.[operator]) || 100;
  state.operatorPerformance[nextName] = performance;
  delete state.operatorPerformance[operator];
  if (state.operatorCapacity && typeof state.operatorCapacity === "object") {
    if (Object.prototype.hasOwnProperty.call(state.operatorCapacity, operator)) {
      state.operatorCapacity[nextName] = state.operatorCapacity[operator];
      delete state.operatorCapacity[operator];
    }
  }

  const currentProfile = state.operatorProfiles?.[operator] || { name: operator, category: defaultResourceCategory(operator) };
  const currentPersonName = String(currentProfile.name || operator).trim() || operator;
  state.operatorProfiles[nextName] = {
    ...currentProfile,
    name: normalizeStatus(currentPersonName) === normalizeStatus(operator) ? nextName : currentPersonName,
    category: normalizeResourceCategory(currentProfile.category),
  };
  delete state.operatorProfiles[operator];

  let reassigned = 0;
  for (const op of state.operations) {
    if (normalizeStatus(op.operador) !== normalizeStatus(operator)) continue;
    op.operador = nextName;
    op.log = appendLog(op.log, `OPERADOR_RENOMBRADO_APP ${operator} -> ${nextName}`);
    reassigned += 1;
  }
  if (normalizeStatus(state.settings?.toolChangeOperator) === normalizeStatus(operator)) {
    state.settings.toolChangeOperator = nextName;
  }

  rememberLocalCapabilityConfigEdit();
  saveAndRender(`Operador renombrado; ${reassigned} operaciones actualizadas`);
}

function toggleMatrix(key, operator, checked, capability) {
  if (!state.matrix[key]) {
    state.matrix[key] = capability ? [...baseAllowedOperatorsForCapability(capability)] : [];
  }
  if (checked && !state.matrix[key].includes(operator)) state.matrix[key].push(operator);
  if (!checked) state.matrix[key] = state.matrix[key].filter((name) => name !== operator);
  // FIX 2026-10-24 (bug usuario, misma causa que skills.html): el escritor usa
  // state.matrixFull como UNIVERSO (supabase-writer.js, matriz.mapear); si la pareja que
  // se DESMARCA no esta en el universo, no se emite ninguna fila con habilitado:false y la
  // base conserva el true. Se mantiene matrixFull sincronizado con cada toggle: marcar
  // agrega la pareja (true) y desmarcar la escribe con false, para que el mapper siempre la
  // tenga. Sin esto, desmarcar una casilla recien marcada en esta sesion no persistia.
  if (!Array.isArray(state.matrixFull)) state.matrixFull = [];
  const idx = state.matrixFull.findIndex((c) =>
    c && c.capabilityKey === key && c.operator === operator);
  if (idx >= 0) {
    if (state.matrixFull[idx].habilitado !== Boolean(checked)) {
      state.matrixFull[idx] = { ...state.matrixFull[idx], habilitado: Boolean(checked) };
    }
  } else {
    state.matrixFull.push({ capabilityKey: key, operator: operator, habilitado: Boolean(checked) });
  }
  rememberLocalCapabilityConfigEdit();
}

function operatorPerformanceForOperator(operator) {
  const performance = Number(state.operatorPerformance?.[operator]);
  return Number.isFinite(performance) && performance > 0 ? performance : 100;
}

async function loadNetSuiteExercise() {
  if (planningActionsBusy) return showToast("La planificacion o sincronizacion ya esta en curso");
  setPlanningActionsBusy("sync", true);
  try {
    return await loadNetSuiteExerciseImpl();
  } finally {
    setNetSuiteSyncPhaseLabel("");
    setPlanningActionsBusy("sync", false);
  }
}

async function loadNetSuiteExerciseImpl() {
  // Este es el boton "Sincronizar": el unico sitio del codigo que pide la ingesta antes de leer.
  const outcome = await syncNetSuiteTwoPhase({ dispararIngesta: true });
  showToast(outcome.message, outcome.status === "complete" ? 3500 : 9000);
  return outcome;
}

function formatReportDuration(minutes) {
  const totalSeconds = Math.max(0, Math.round(Number(minutes || 0) * 60));
  const wholeMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (wholeMinutes && seconds) return `${wholeMinutes} min ${seconds} s`;
  if (wholeMinutes) return `${wholeMinutes} min`;
  return `${seconds} s`;
}

/**
 * Dispara la ingesta y dice si se puede seguir leyendo de Supabase.
 *
 * QUE DEVUELVE Y POR QUE NO ES UN SIMPLE O SI. Un fallo de la ingesta NO siempre impide seguir:
 * si la corrida llego a escribirse en parte, las tablas que si se escribieron estan mas
 * nuevas que las que habia antes, y tirar la lectura entera dejaria a la persona con datos mas
 * viejos de los que tenia. Lo que NO se puede es decir "sincronizado". Por eso se distinguen
 * tres casos y el que se avisa es el que no toco nada o fallo entero:
 *   - sin exito       -> no se sigue, y el aviso dice el motivo
 *   - fallo a medias  -> se sigue leyendo (puede estar mas fresco) y el aviso nombra las tablas
 *   - sin veredicto   -> error de canal, y dispararIngesta ya habria lanzado
 *
 * MEDIDO 2026-09-30: el caso de "fallo a medias" es real, no teorico. ingesta() recorre las
 * siete tablas en un bucle con try/catch por tabla y sigue; o sea que un RESTlet que responde
 * con cinco acciones bien y dos vacias escribe cinco tablas. Si eso se tratara como fallo total,
 * la persona se queda viendo datos viejos que el espejo SI habia actualizado, y pensara que la
 * ingesta no corrio. Si se tratara como exito, el toast diria que se sincronizo con dos tablas
 * que no. Ninguna de las dos es cierta: hay que decirlo.
 *
 * MEDIDO 2026-10-04, Y QUE CAMBIO EN LO QUE SE DICE. Antes, una tabla que la corrida no
 * reescribia conservaba los datos de la corrida anterior y el aviso la contaba como "sin tocar".
 * Con RULE-SUP-048 ya no hay tabla que conserve lo anterior sin que se diga: la que NetSuite no
 * devolvio se VACIA, y vacia es la verdad de "NetSuite no la devolvio". Los tres estados que se
 * nombran abajo son distintos y se muestran aparte porque en pantalla se ven distinto: escritas
 * (dato al dia), vacias (no hay dato) y con lo anterior (dato VIEJO). El tercero es el que hay
 * que marcar aunque no se pueda arreglar desde aqui: son datos viejos que parecen frescos.
 */
async function correrIngestaPorBoton() {
  const url = window.PPIngestaTrigger?.urlDeIngesta?.();
  if (!url) {
    showToast("Este build no trae la URL de Apps Script: no se puede pedir la ingesta");
    return { seguir: false, resultado: null };
  }
  setNetSuiteSyncPhaseLabel("Actualizando desde NetSuite...");
  let resultado;
  try {
    // Sin timeout propio: lo aplica PPIngestaTrigger con su AbortController, que es quien
    // conoce el techo del web app de Apps Script (6 min) y por que el suyo va por debajo.
    // MEDIDO 2026-09-30: aqui hubo un tiempo propio, y era el mismo numero en dos archivos:
    // uno aqui, que no lo usaba mas que para pasarlo, y el otro en el modulo, que es el que
    // lo aplica. Ademas rompia el arnes de pruebas, que corta las funciones de app.js y no
    // tiene las constantes de arriba. Un solo numero, en el sitio que lo usa.
    resultado = await window.PPIngestaTrigger.dispararIngesta();
  } catch (error) {
    // Un error de CANAL (sin URL, timeout, respuesta que no es JSON, despliegue viejo sin
    // doPost). Aqui no hay ninguna escritura de la que presume, asi que no se sigue leyendo.
    showToast(String(error.message || error), 9000);
    return { seguir: false, resultado: null };
  }
  if (resultado.ok) return { seguir: true, resultado };
  if (resultado.ejecutada) {
    // MEDIDO 2026-09-30: este toast llevaba las siete tablas con sus conteos
    // ("Ingesta a medias: work_orders 199, operations 2111, materials 328, items 328,
    // machines 202, inventory 48137, sales_orders 1234. Las demas no se tocaron") y eso son 121
    // caracteres: se cortaba a media palabra, por TERCERA vez en dos dias y con el mismo
    // motivo. El toast lleva la cuenta; las tablas y el error de cada una van al panel de
    // alertas (#planAlerts), que es donde cabe el detalle y donde el aviso se queda hasta que
    // se va. Un aviso que se corta es peor que no tener aviso, porque la persona ve que fallo
    // algo y no que.
    const tocadas = resultado.filas || {};
    const bien = Object.keys(tocadas).length;
    const mal = resultado.errores.length;
    // MEDIDO 2026-10-04, tres estados y no uno. La ingesta NO conserva valores previos de las
    // tablas que no reescribio (RULE-SUP-048): una tabla que NetSuite no devolvio se vacia. Antes
    // de esa regla el aviso decia "2 sin tocar" y las tablas seguian con los datos de la corrida
    // anterior, que en la pantalla es indistinguible de un dato al dia. Ahora hay que distinguir
    //   - escrituras: la tabla quedo al dia con lo que mando NetSuite;
    //   - vaciadas:   la tabla quedo VACIA, y vacia es la verdad de "NetSuite no la devolvio";
    //   - con lo anterior: la tabla conserva datos VIEJOS porque ni el vaciado se pudo hacer.
    // El tercero es el unico peligroso: sin nombrarlo, quien mira ve numeros viejos
    // producidos por una corrida que fallo y no puede distinguirlos de los de ahora. Se
    // nombra en el toast y en el panel.
    const vaciadas = resultado.vaciadas || [];
    const sinVaciar = resultado.noSePudoVaciar || [];
    const detalle = Object.keys(tocadas).map((tabla) => `${tabla}: ${tocadas[tabla]} filas`).join(" | ")
      + (vaciadas.length ? " | VACIADAS (NetSuite no las devolvio): " + vaciadas.join(", ") : "")
      + (sinVaciar.length ? " | CON LO ANTERIOR (no se pudo vaciar): "
          + sinVaciar.map((x) => `${x.tabla} (${x.motivo})`).join(" | ") : "")
      + (mal ? " | ERRORES: " + resultado.errores.join(" | ") : "");
    setNetSuiteSyncAlert("Ingesta a medias: escribieron " + bien + " tablas, " + vaciadas.length
      + " quedaron vacias y " + sinVaciar.length + " conservan lo anterior. " + detalle);
    render({ saveScope: "ui" });
    showToast(`Ingesta a medias: ${bien} al dia, ${vaciadas.length} vacias, ${sinVaciar.length} con lo anterior`, 9000);
    return { seguir: true, resultado };
  }
  showToast(resultado.mensaje || "La ingesta no corrio", 9000);
  return { seguir: false, resultado };
}

/**
 * Sincronizar OTs. `dispararIngesta` es lo que separa el boton de la comprobacion automatica:
 * el boton pide que NetSuite escriba en Supabase y despues relee; la comprobacion automatica
 * solo relee.
 *
 * MEDIDO 2026-09-30: la comprobacion automatica (ensureNetSuiteWorkOrdersFresh, la que corre
  * antes de generar o publicar el plan) llama a esta misma funcion.
 *
 * EL OMISION ES NO DISPARAR, Y ESO ES LO IMPORTANTE. Con el omision en true, cualquier llamador
 * NUEVO de esta funcion gastaba una llamada al RESTlet y siete espejos a Supabase sin haberla
 * pedido: con true, GENERAR EL PLAN las gastaba cada vez que las OTs tenian mas de 15 minutos
 * (una sorpresa mayor que el dato viejo que evita, y que ocurre sin que nadie pulse nada), y
 * las pruebas que la llamaban sin argumentos se colgaban esperando una ingesta que no hay que
 * pedir. Aqui el fallo seguro es releer, que es lo que hacia esta funcion antes de que existiera
 * la ingesta a mano. Gastar una llamada al RESTlet tiene que ser una decision NOMBRADA, y la
 * unica que la nombra es el boton.
 */
async function syncBacklogWorkOrders(options = {}) {
  const dispararIngesta = options.dispararIngesta === true;
  if (backlogSyncInFlight) {
    return showToast("La sincronizacion de OTs ya esta en curso");
  }
  setBacklogSyncInFlight(true);
  let syncSaveGate = null;
  try {
    if (dispararIngesta) {
      const ingesta = await correrIngestaPorBoton();
      if (!ingesta.seguir) return { ok: false, error: ingesta.resultado || new Error("La ingesta no corrio"), ingesta: ingesta.resultado };
    }
    // MEDIDO 2026-09-30: esto reintentaba solo ante SSS_REQUEST_LIMIT_EXCEEDED, que es el
    // 400 de limite de solicitudes de NETSUITE. Con el puente deshabilitado (RULE-SUP-030) la
    // lectura va a Supabase, y ese codigo ya no puede llegar: el reintento estaba muerto y no
    // cubria el limite que de verdad existe ahora, que es el de PostgREST (429, y el texto
    // PGRST124 "Request rate limit reached"). Un reintento que solo mira el codigo del sistema
    // que ya no esta es un reintento que no reintenta nada.
    let payload = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        payload = await window.PlanningWorkflowCore.withTimeout(
          PPSupabaseBridgeReplacement.fetchNetSuiteWorkOrdersLite(),
          NETSUITE_BACKLOG_SYNC_TIMEOUT_MS,
        );
        break;
      } catch (error) {
        const texto = String(error?.message || error || "");
        const rateLimited = texto.includes("SSS_REQUEST_LIMIT_EXCEEDED")
          || texto.includes("PGRST124")
          || texto.includes("rate limit")
          || texto.includes("429");
        if (!rateLimited || attempt === 2) throw error;
        await new Promise((resolve) => window.setTimeout(resolve, 5000));
      }
    }
    if (!payload) throw new Error("La lectura de work_orders en Supabase no devolvio nada tras el reintento");
    validateNetSuiteImportedData(payload, "workOrders");
    const planningCore = window.PlanningWorkflowCore;
    const smartSync = planningCore?.classifySmartSyncChange
      ? planningCore.classifySmartSyncChange(state, payload.workOrders)
      : null;
    if (appSheetSaveTimer != null || appSheetDirtyScopes.size) appSheetSavePending = true;
    window.clearTimeout(appSheetSaveTimer);
    appSheetSaveTimer = null;
    syncSaveGate = await appSheetAcquireSaveGate();
    const refreshResults = smartSync ? await refreshSmartSyncOtTimes(smartSync.updateCandidates) : {};
    const nowIso = new Date().toISOString();
    const nextState = window.PlanningWorkflowCore.purgeClosedWorkOrderRetention(
      window.PlanningWorkflowCore.reconcileActiveWorkOrders(state, payload.workOrders, nowIso),
      nowIso,
    );
    nextState.syncedAt = payload.syncedAt || payload.savedAt || nowIso;
    const smartSyncCounts = smartSync ? planningCore.finalizeSmartSyncSummary(smartSync, refreshResults) : null;
    nextState.smartSyncSummary = smartSyncCounts || {};
    nextState.workOrderSyncWarnings = smartSync ? smartSyncReviewWarnings(state, smartSync) : (state.workOrderSyncWarnings || []);
    // DECIDIDO 2026-09-30 (pregunta al usuario): este estado se sube a SUPABASE, y por el
    // mismo escritor que usa el resto de la pagina. Antes era
    // `callAppsScript("saveWorkOrderSyncState", syncPayload)`, que escribia las Hojas: al
    // terminar un sync, la cola, los bloqueos, las marcas de OT y la retencion de OTs
    // cerradas vivian en la hoja y el plan en Supabase, o sea dos verdades que se separan
    // en cuanto una de las dos se guarda. El payload ya no se arma a mano porque
    // PPSupabaseWriter mapea el estado entero y escribe `unconfirmed_work_orders` y
    // `closed_work_order_summaries` como anexo (ver filasUnconfirmedWorkOrders y
    // filasClosedWorkOrderSummaries en supabase-writer.js).
    //
    // LO QUE SE SIGUE PIDIENDO POR EL PUENTE ES SOLO LA LECTURA DE NETSUITE:
    // `fetchNetSuiteWorkOrdersLite` de mas arriba, y `getPlanningWorkOrderDataBatch` /
    // `getPlanningWorkOrderData` cuando toca refrescar tiempos. NetSuite no tiene otra
    // puerta: la unica fuente de las OTs es el backend de Apps Script.
    //
    // POR QUE SE APLICA `nextState` ANTES DE GUARDAR Y NO DESPUES. El estado que se sube
    // tiene que ser el RECONCILIADO con las OTs que acaban de venir de NetSuite, no el que
    // habia antes del sync: al revés se guardaria el estado viejo y el efecto del sync
    // tardaria un guardado mas en aparecer. nextState ya paso por
    // `reconcileActiveWorkOrders`, asi que sus marcas de por-confirmar son las FRESCAS de
    // este sync; sin esto la marca vivia solo en memoria y se perdia al recargar, y una OT
    // sin ficha se caia de la cola en el siguiente normalizeState.
    state = nextState;
    const persistido = await guardarSyncDeOrdenesTrabajoEnSupabase();
    state.smartSyncSummary = smartSyncCounts || {};
    state.workOrderSyncWarnings = smartSync ? smartSyncReviewWarnings(state, smartSync) : (state.workOrderSyncWarnings || []);
    invalidateCurrentPlanOperationsCache();
    resetBacklogWindow();
    render({ save: false });
    // EL AVISO SE LIMPIA AQUI, Y NO SOLO EN LA RAMA DE APPS SCRIPT. clearNetSuiteSyncAlert() solo se
    // llamaba en syncNetSuiteData cuando isAppsScriptRuntime() es true, y en GitHub Pages es false
    // (la pagina se sirve desde Pages y el backend va por el puente, no por google.script.run). O sea
    // que un sync fallido dejaba un aviso CRITICO pegado en la pantalla del plan para siempre, y un
    // sync exitoso por el boton no lo quitaba tampoco. Medido el 2026-09-27: "Sincronizacion
    // NetSuite: Error: Otro proceso esta actualizando el plan" en #planAlerts despues de un sync
    // exitoso por el boton.
    clearNetSuiteSyncAlert();
    // CON EL GUARDADO FALLIDO NO SE DICE "OTs sincronizadas". Leerlas y no persistirlas es
    // media sincronizacion: si el toast lo dijera, la persona recargaria y veria el estado
    // viejo sin saber por que. El aviso de `guardarSyncDeOrdenesTrabajoEnSupabase` ya
    // explico que las OTs se leyeron y que el estado no subio; `persistido` solo cambia lo
    // que se devuelve para que el llamador pueda avisar (ensureNetSuiteWorkOrdersFresh).
    if (persistido) {
      showToast(smartSyncCounts ? planningCore.smartSyncSummaryMessage(smartSyncCounts) : `${state.workOrders.length} OTs activas sincronizadas`, smartSyncCounts ? 6000 : undefined);
    }
    return { ok: true, persistido: persistido };
  } catch (error) {
    showToast(`No se pudieron sincronizar las OTs: ${error.message}`, 9000);
    return { ok: false, error };
  } finally {
    if (syncSaveGate && appSheetReleaseSaveGate(syncSaveGate)) {
      if (appSheetSavePending) {
        appSheetSavePending = false;
        queueAppSheetSave();
      }
    }
    setBacklogSyncInFlight(false);
  }
}

async function ensureNetSuiteWorkOrdersFresh(options = {}) {
  const maxAgeMs = Number(options.maxAgeMs);
  const contextLabel = options.context === "publish" ? "publicar el plan" : "generar el plan";
  const core = window.PlanningWorkflowCore;
  const needs = typeof core?.needsWorkOrderSyncBeforeSchedule === "function"
    ? core.needsWorkOrderSyncBeforeSchedule(state, new Date().toISOString(), maxAgeMs)
    : false;
  if (!needs) return { ok: true, refreshed: false, removedOts: [] };
  if (backlogSyncInFlight || netSuiteSyncInFlight) {
    showToast("Sincronizacion de NetSuite en curso; espera a que termine para continuar", 8000);
    return { ok: false, refreshed: false, removedOts: [], reason: "busy" };
  }
  const selectedBefore = (state.selectedOts || []).map((ot) => ({ ot, key: materialOtKey(ot) }));
  // MEDIDO 2026-09-30: se escribe dispararIngesta:false AUNQUE sea el valor por omision, y eso
  // es a proposito. Esta es la COMPROBACION AUTOMATICA que corre antes de generar o publicar
  // cuando las OTs tienen mas de NETSUITE_WORKORDER_FRESH_MS (15 min). Lo que tiene que hacer es
  // RELER; disparar la ingesta aqui gastaria una llamada al RESTlet y siete espejos cada 15
  // minutos, sin que nadie pulse nada, y tardaria minutos en arrancar. La razon de escribirlo
  // aun siendo el omision es que este es el sitio donde alguien va a mirar cuando pregunte por
  // que generar el plan no trae datos frescos, y la respuesta tiene que estar a la vista y no
  // en la firma de una funcion que esta mas arriba.
  const result = await syncBacklogWorkOrders({ dispararIngesta: false });
  if (result?.ok !== true) {
    const detail = result?.error
      ? String(result.error.message || result.error)
      : "datos de OTs sin sincronizar";
    showToast(`No se pudo verificar NetSuite antes de ${contextLabel}: ${detail}. Pulsa Sincronizar OTs y vuelve a intentar`, 9000);
    return { ok: false, refreshed: false, removedOts: [], reason: "sync-failed" };
  }
  // DECIDIDO 2026-09-30: leer sin guardar NO alcanza para generar o publicar. El sync se leyo
  // bien de NetSuite pero el estado no subio, asi que lo que se va a generar sale de una cola
  // que todavia no existe en la base: si la persona recarga, veria otro plan. Continuar
  // ademas haria que "removedOts" fuera una lista de retiros que nadie mas puede ver.
  if (result.persistido === false) {
    showToast(
      `Las OTs se leyeron pero el estado NO se guardo, asi que no se puede ${contextLabel} todavia. ` +
      "Revisa la conexion y vuelve a intentar",
      9000,
    );
    return { ok: false, refreshed: false, removedOts: [], reason: "sin-persistencia" };
  }
  const remaining = new Set((state.selectedOts || []).map((ot) => materialOtKey(ot)));
  const removedOts = selectedBefore.filter((entry) => !remaining.has(entry.key)).map((entry) => entry.ot);
  return { ok: true, refreshed: true, removedOts };
}

function smartSyncReviewWarnings(state, smartSync) {
  const existing = (state?.workOrderSyncWarnings || []).map((warning) => ({ ...warning }));
  const reasons = {
    review_completed: "SMART_SYNC_COMPLETED_OPS",
    review_changed: "SMART_SYNC_ROUTE_QUANTITY_CHANGED",
    review_unstable: "SMART_SYNC_ROUTE_UNSTABLE",
  };
  for (const record of Object.values(smartSync?.byOt || {})) {
    const reason = reasons[record?.decision];
    if (!reason) continue;
    if (existing.some((warning) => materialOtKey(warning.ot) === materialOtKey(record.ot) && warning.type === reason)) continue;
    existing.push({
      ot: String(record.ot || "").trim(),
      type: reason,
      createdAt: new Date().toISOString(),
      current: record.current || null,
      incoming: record.incoming || null,
    });
  }
  return existing;
}

function otOperationsRouteTimesSignature(key) {
  return (state.operations || [])
    .filter((operation) => materialOtKey(operation?.ot) === key)
    .map((operation) => [
      normalizeStatus(operation.secuencia),
      normalizeStatus(operation.ct),
      normalizeStatus(operation.descripcion || operation.tipoInsercion),
      Number(operation.cantPendiente ?? operation.cantTotal ?? 0),
      Number(operation.tiempoCiclo || 0),
      Number(operation.tiempoSetup || 0),
      Number(operation.tiempoProd || 0),
    ].join("|"))
    .sort()
    .join("\u001e");
}

function isOtPlannedInDraft(key) {
  const selected = new Set((state.selectedOts || []).map(materialOtKey));
  const scheduled = new Set((state.lastSchedule?.scheduledOts || []).map(materialOtKey));
  if (selected.has(key) || scheduled.has(key)) return true;
  return (state.operations || []).some((operation) =>
    materialOtKey(operation?.ot) === key &&
    Boolean(operation?.fechaInicio && operation?.horaInicio && operation?.fechaFin && operation?.horaFin)
  );
}

async function refreshSmartSyncOtTimes(records) {
  const results = {};
  const candidates = (records || []).map((record) => ({ record, key: materialOtKey(record.ot) }));
  candidates.forEach(({ key }, index) => {
    if (index >= SMART_SYNC_TIME_REFRESH_LIMIT) results[key] = { changed: false, skipped: true };
  });
  const toRefresh = candidates.slice(0, SMART_SYNC_TIME_REFRESH_LIMIT);
  if (!toRefresh.length) return results;

  // MEDIDO 2026-09-30: esta rama se tomaba SIEMPRE, porque `isAppsScriptRuntime()` da false
  // desde que el puente quedo deshabilitado (RULE-SUP-030). O sea que el refresco de tiempos
  // tras una sincronizacion inteligente no ocurria nunca en el sitio estatico: cada OT se
  // marcaba `skipped` y los tiempos se quedaban como estaban. La lectura de tiempos va a
  // Supabase, que esta en los dos runtimes, asi que la rama se borra y el refresco ocurre.
  // El limite SMART_SYNC_TIME_REFRESH_LIMIT de arriba sigue mandando: eso si es un presupuesto.

  // Capturar firmas ANTES del batch merge
  const beforeByKey = new Map();
  toRefresh.forEach(({ key }) => beforeByKey.set(key, otOperationsRouteTimesSignature(key)));

  // Una sola llamada batch para todas las OTs candidatas
  const ots = toRefresh.map(({ record }) => record.ot);
  const batchResult = await window.PlanningWorkflowCore.withTimeout(
    PPSupabaseBridgeReplacement.getPlanningWorkOrderDataBatch(ots),
    NETSUITE_PLANNING_TIMEOUT_MS
  );

  if (batchResult?.ok && Array.isArray(batchResult.data)) {
    const okKeys = new Set();
    for (const item of batchResult.data) {
      if (item?.ok && item?.data) {
        const key = materialOtKey(item.ot);
        if (key && mergeIndividualPlanningData(item.data, key)) {
          individualPlanningLoadCompleted.set(key, Date.now() + INDIVIDUAL_PLANNING_CACHE_TTL_MS);
          individualPlanningUnavailableReasons.delete(key);
          okKeys.add(key);
        }
      }
    }
    for (const { key } of toRefresh) {
      if (!okKeys.has(key)) { results[key] = { changed: false, skipped: true }; continue; }
      const after = otOperationsRouteTimesSignature(key);
      const changed = beforeByKey.get(key) !== after;
      if (changed && isOtPlannedInDraft(key)) state.draftNeedsReschedule = true;
      results[key] = { changed, skipped: false };
    }
  } else {
    // Fallback: llamadas individuales solo si el batch falla
    for (const { record, key } of toRefresh) {
      const result = await ensureWorkOrderPlanningData(record.ot);
      const after = otOperationsRouteTimesSignature(key);
      const changed = result.ready && beforeByKey.get(key) !== after;
      if (changed && isOtPlannedInDraft(key)) state.draftNeedsReschedule = true;
      results[key] = { changed, skipped: !result.ready };
    }
  }
  return results;
}

async function syncNetSuiteTwoPhase(options = {}) {
  // La ingesta va PRIMERO y no entre las dos fases. MEDIDO 2026-09-30: este era el boton
  // "Sincronizar" y lo que hacia era releer Supabase dos veces (OTs y despues operaciones) sin
  // que NetSuite escribiera nada, o sea que el boton no sincronizaba: hacia un reread. Pedir la
  // ingesta antes de la primera lectura es lo que hace que lo que se lee despues sea nuevo, y no
  // lo que ya estaba.
  //
  // Y va antes de la fase de OTs y no entre las dos porque leer OTs y despues hacer que la
  // ingesta escriba operaciones deja la pantalla con OTs viejas y operaciones nuevas, que es
  // exactamente el estado que hace que un plan se vea al dia y no lo este. Si la ingesta no
  // puede seguir, no se lee ninguna de las dos.
  // Igual que en syncBacklogWorkOrders, el omision es NO disparar: la decision de gastar el
  // RESTlet se nombra donde se toma, que es el boton, y no se hereda por haber llamado a esta
  // funcion. Ver el comentario de alli, que es el mismo problema.
  const ingesta = options.dispararIngesta === true ? await correrIngestaPorBoton() : null;
  if (ingesta && !ingesta.seguir) {
    return window.PlanningWorkflowCore.netSuiteSyncOutcome(
      { ok: false, error: ingesta.resultado || new Error("La ingesta no corrio") },
      null,
    );
  }

  setNetSuiteSyncPhaseLabel("Sincronizando OTs...");
  const workOrdersLoaded = await syncWorkOrdersOnce({ showMessage: false, manual: true });
  if (!workOrdersLoaded) {
    const error = state.netSuiteSyncAlert?.message || "No se pudieron sincronizar las OTs";
    return window.PlanningWorkflowCore.netSuiteSyncOutcome({ ok: false, error }, null);
  }
  const workOrdersResult = { ok: true };

  setNetSuiteSyncPhaseLabel("Sincronizando operaciones...");
  try {
    const planningPayload = await window.PlanningWorkflowCore.withTimeout(
      PPSupabaseBridgeReplacement.syncNetSuitePlanningData(),
      NETSUITE_PLANNING_TIMEOUT_MS * 24
    );
    applyNetSuitePlanningPayload(planningPayload);
    saveState("plan");
    render();
    if (options.persist !== false) {
      const guardado = await guardarPlanEnSupabase();
      if (!guardado) throw new Error("No se pudo guardar el estado");
    }
    return window.PlanningWorkflowCore.netSuiteSyncOutcome(workOrdersResult, { ok: true });
  } catch (error) {
    return window.PlanningWorkflowCore.netSuiteSyncOutcome(workOrdersResult, { ok: false, error: error.message });
  } finally {
    setNetSuiteSyncPhaseLabel("");
  }
}

function applyNetSuitePlanningPayload(payload) {
  const backlogDatasetChanged = Array.isArray(payload?.operations) || Array.isArray(payload?.materials);
  const selected = new Set((state.selectedOts || []).map(normalizeKey));
  const detailOt = normalizeKey(selectedJobOt());
  if (detailOt) selected.add(detailOt);
  const locked = new Set((state.lockedOts || []).map(normalizeKey));
  const upper = (value) => String(value || "").trim().toUpperCase();
  const isHistoricalOperation = (operation) =>
    operation?.historical === true || operation?.isHistorical === true ||
    ["PUBLICADO", "PUBLICADA", "GUARDADO", "GUARDADA", "HISTORICO", "HISTORICA"]
      .includes(upper(operation?.planStatus || operation?.estatus));
  const isCompletedOperation = (operation) =>
    upper(operation?.planStatus || operation?.estatus) === "COMPLETADA_PLAN";
  const isToolChangeOperation = (operation) => upper(operation?.tipoInsercion) === "CAMBIO_HERRAMENTAL";
  const isPreservedOperation = (operation) =>
    isHistoricalOperation(operation) || isCompletedOperation(operation) || isToolChangeOperation(operation);
  const sequenceOf = (operation) => String(operation?.secuencia ?? "").trim();
  const ctOf = (operation) => {
    const ct = String(operation?.ct ?? "").trim().toUpperCase();
    return ct && ct !== "SIN_CT" ? ct : "";
  };
  const descriptionOf = (operation) =>
    upper(operation?.descripcion || operation?.tipoInsercion || "");
  const routeFields = [
    "id", "num", "ot", "parte", "descripcion", "contenido", "fechaReq", "cantTotal", "secuencia", "ct",
    "cantPendiente", "tiempoCiclo", "tiempoSetup", "tiempoProd", "tiempoFallback", "tipoInsercion",
  ];
  const mergeRoute = (remoteOperation, existingOperation) => {
    if (!existingOperation) return remoteOperation;
    const route = {};
    routeFields.forEach((field) => {
      if (remoteOperation && Object.hasOwn(remoteOperation, field)) route[field] = remoteOperation[field];
    });
    const merged = { ...existingOperation, ...route };
    if (String(existingOperation?.id || "").trim()) merged.id = existingOperation.id;
    if (remoteOperation?.tiempoFallback !== true) delete merged.tiempoFallback;
    return merged;
  };
  const mergeSelectedOt = (remoteOperations, localOperations) => {
    const local = (localOperations || []).filter(Boolean);
    const preserved = local.filter(isPreservedOperation);
    const matchable = local.filter((operation) => !isPreservedOperation(operation));
    const bySequence = new Map();
    const byCt = new Map();
    const byDescription = new Map();
    matchable.forEach((operation) => {
      const sequence = sequenceOf(operation);
      if (sequence && !bySequence.has(sequence)) bySequence.set(sequence, operation);
      const ct = ctOf(operation);
      if (ct && !byCt.has(ct)) byCt.set(ct, operation);
      const description = descriptionOf(operation);
      if (description) {
        if (!byDescription.has(description)) byDescription.set(description, []);
        byDescription.get(description).push(operation);
      }
    });
    const used = new Set();
    const matchRemote = (remoteOperation) => {
      const sequence = sequenceOf(remoteOperation);
      if (sequence && bySequence.has(sequence) && !used.has(bySequence.get(sequence))) {
        return bySequence.get(sequence);
      }
      const ct = ctOf(remoteOperation);
      if (ct && byCt.has(ct) && !used.has(byCt.get(ct))) return byCt.get(ct);
      const description = descriptionOf(remoteOperation);
      const candidates = (byDescription.get(description) || []).filter((operation) => !used.has(operation));
      if (candidates.length) return candidates[0];
      return null;
    };
    const merged = (remoteOperations || []).map((remoteOperation) => {
      const existing = matchRemote(remoteOperation);
      if (existing) used.add(existing);
      return mergeRoute(remoteOperation, existing);
    });
    return [...preserved, ...merged];
  };
  const refreshedOts = [];
  if (Array.isArray(payload?.operations)) {
    const localByOt = new Map();
    for (const operation of state.operations || []) {
      const key = normalizeKey(operation?.ot);
      if (!key) continue;
      if (!localByOt.has(key)) localByOt.set(key, []);
      localByOt.get(key).push(operation);
    }
    const payloadByOt = new Map();
    for (const operation of payload.operations) {
      const key = normalizeKey(operation?.ot);
      if (!key) continue;
      if (!payloadByOt.has(key)) payloadByOt.set(key, []);
      payloadByOt.get(key).push(operation);
    }
    const selectedMerged = new Map();
    for (const operation of state.operations || []) {
      const key = normalizeKey(operation?.ot);
      if (!key || !selected.has(key) || selectedMerged.has(key)) continue;
      const localOps = localByOt.get(key) || [];
      const remoteOps = payloadByOt.get(key);
      if (!remoteOps || locked.has(key)) {
        selectedMerged.set(key, localOps);
      } else {
        selectedMerged.set(key, mergeSelectedOt(remoteOps, localOps));
        refreshedOts.push(key);
      }
    }
    for (const operation of payload.operations) {
      const key = normalizeKey(operation?.ot);
      if (!key || !selected.has(key) || selectedMerged.has(key)) continue;
      if (!locked.has(key)) {
        selectedMerged.set(key, payloadByOt.get(key) || []);
        refreshedOts.push(key);
      }
    }
    const nextOperations = [];
    const emitted = new Set();
    for (const operation of state.operations || []) {
      const key = normalizeKey(operation?.ot);
      if (!key || !selected.has(key) || emitted.has(key)) continue;
      emitted.add(key);
      const ops = selectedMerged.get(key);
      if (ops) nextOperations.push(...ops);
    }
    for (const operation of payload.operations) {
      const key = normalizeKey(operation?.ot);
      if (!key || !selected.has(key) || emitted.has(key)) continue;
      emitted.add(key);
      const ops = selectedMerged.get(key);
      if (ops) nextOperations.push(...ops);
    }
    for (const operation of payload.operations) {
      const key = normalizeKey(operation?.ot);
      if (!key || selected.has(key) || emitted.has(key)) continue;
      emitted.add(key);
      nextOperations.push(...(payloadByOt.get(key) || []));
      refreshedOts.push(key);
    }
    state.operations = nextOperations;
  }
  if (Array.isArray(payload?.materials)) state.materials = payload.materials;
  if (Array.isArray(payload?.operationCatalog)) state.operationCatalog = payload.operationCatalog;
  if (typeof payload?.operationCatalogWarning === "string") state.operationCatalogWarning = payload.operationCatalogWarning;
  if (Array.isArray(payload?.syncWarnings)) state.syncWarnings = payload.syncWarnings;
  if (payload?.syncedAt) state.syncedAt = payload.syncedAt;
  if (typeof payload?.syncedAt === "string" && Array.isArray(payload?.operations)) {
    state.operationsSyncedAt = { ...(state.operationsSyncedAt || {}) };
    for (const key of refreshedOts) {
      if (key) state.operationsSyncedAt[key] = payload.syncedAt;
    }
  }
  if (typeof invalidateCurrentPlanOperationsCache === "function") invalidateCurrentPlanOperationsCache();
  if (backlogDatasetChanged) resetBacklogWindow();
}

function mergeWorkOrderLocalOverrides(local, item) {
  if (!local) return item;
  const merged = { ...item };
  if (!merged.dueDateOverride && local.dueDateOverride) merged.dueDateOverride = local.dueDateOverride;
  if (!merged.photoUrl && local.photoUrl) merged.photoUrl = local.photoUrl;
  if (!(merged.lastSalePrice > 0) && Number(local.lastSalePrice) > 0) merged.lastSalePrice = Number(local.lastSalePrice);
  if (!(merged.averageSalePrice > 0) && Number(local.averageSalePrice) > 0) merged.averageSalePrice = Number(local.averageSalePrice);
  if (!merged.averageSalePriceFrom && local.averageSalePriceFrom) merged.averageSalePriceFrom = local.averageSalePriceFrom;
  if (!merged.averageSalePriceTo && local.averageSalePriceTo) merged.averageSalePriceTo = local.averageSalePriceTo;
  return merged;
}

function preserveImportedOperationPrices(localOperations, importedOperations) {
  const byId = new Map();
  const bySequence = new Map();
  const byOt = new Map();
  for (const operation of localOperations || []) {
    const unitPrice = Number(operation?.unitPrice);
    const amount = Number(operation?.amount);
    const operador = String(operation?.operador || "").trim();
    if (!(unitPrice > 0) && !(amount > 0) && !operador) continue;
    const record = { unitPrice, amount, operador };
    if (operation.id) byId.set(String(operation.id), record);
    const sequenceKey = `${materialOtKey(operation.ot)}|${operation.secuencia}|${operation.ct}`;
    if (!bySequence.has(sequenceKey)) bySequence.set(sequenceKey, record);
    const otKey = materialOtKey(operation.ot);
    if (otKey && !byOt.has(otKey)) byOt.set(otKey, record);
  }
  if (!byId.size && !bySequence.size && !byOt.size) return importedOperations || [];
  return (importedOperations || []).map((operation) => {
    const source = byId.get(String(operation?.id || ""))
      || bySequence.get(`${materialOtKey(operation?.ot)}|${operation?.secuencia}|${operation?.ct}`)
      || byOt.get(materialOtKey(operation?.ot));
    if (!source) return operation;
    const merged = { ...operation };
    if (!(Number(merged.unitPrice) > 0) && source.unitPrice > 0) merged.unitPrice = source.unitPrice;
    if (!(Number(merged.amount) > 0) && source.amount > 0) merged.amount = source.amount;
    // MEDIDO 2026-10-31: el operador se asigna desde la matriz de habilidades al generar
    // plan. La ingesta escribe operations con operador='' (NetSuite no lo trae), asi que
    // sin preservarlo cada sincronizacion perderia las asignaciones del plan.
    if (source.operador && !String(merged.operador || "").trim()) merged.operador = source.operador;
    return merged;
  });
}

function applyNetSuiteWorkOrdersPayload(payload) {
  // Una sola marca de tiempo para el reconcile y para syncedAt: si se calcularan por
  // separado, el closedDetectedAt del resumen de una OT cerrada no coincidiria con
  // syncedAt de la misma carga.
  const nowIso = payload?.syncedAt || payload?.savedAt || new Date().toISOString();
  // Si hubo reconciliacion, la poda por ausencia NO se aplica: reconcileActiveWorkOrders ya
  // resolvio que OTs se van, y solo con evidencia positiva. Ver el comentario de las dos lineas.
  let huboReconciliacion = false;
  if (Array.isArray(payload?.workOrders)) {
    const core = window.PlanningWorkflowCore;
    // reconcileActiveWorkOrders se corre ANTES de sustituir la lista porque necesita la
    // anterior para saber que OTs cerro NetSuite. Podar solo la cola no basta: las
    // operaciones de la OT cerrada sobreviven en el borrador, getPriorityJobs() sigue
    // creando un trabajo para ella (app.js:11676-11683) y reaparece en "trabajos en
    // espera" aunque ya no este en el plan. Es la misma rutina que usa la sync ligera.
    if (typeof core?.reconcileActiveWorkOrders === "function") {
      // Object.assign y no `state = ...`: el resto de la funcion muta el mismo objeto y
      // quien lo llama debe ver el resultado sin cambiar de referencia.
      Object.assign(state, core.reconcileActiveWorkOrders(state, payload.workOrders, nowIso));
      huboReconciliacion = true;
    }
    const localByOt = new Map((state.workOrders || []).map((item) => [materialOtKey(item.ot), item]));
    // LA BASE ES LA LISTA RECONCILIADA, NO EL PAYLOAD CRUDO. reconcileActiveWorkOrders deja en
    // workOrders las OTs que solo faltan y NO tienen evidencia de cierre
    // (planning-workflow-core.js:1075-1077), que es la proteccion de RULE-OT-051. Al sustituir
    // esa lista por el payload crudo, la conservacion se perdia aqui mismo, y la poda de abajo
    // se llevaba despues a esas OTs de la cola. Medido el 2026-09-27: 25 seleccionadas contra
    // 222 fichas, 0 perdidas, o sea que la via estaba abierta y no habia descargado. Es el mismo
    // estado roto que el backend evita a proposito (08-netsuite.js:330-333).
    // mergeWorkOrderLocalOverrides es idempotente cuando local e item son el mismo objeto, asi
    // que mapear sobre la lista reconciliada no cambia los overrides locales.
    const base = huboReconciliacion ? state.workOrders : payload.workOrders;
    state.workOrders = base.map((item) =>
      mergeWorkOrderLocalOverrides(localByOt.get(materialOtKey(item.ot)), item));
  }
  // pruneDraftToOpenWorkOrders se queda UNICAMENTE como red cuando no hubo reconciliacion, que
  // solo pasa si PlanningWorkflowCore no trae la routine. Poda por simple ausencia, sin las tres
  // capas (evidencia positiva, marcas de por confirmar y guarda de caida masiva) que si tiene
  // reconcileActiveWorkOrders, y con ella se cumplia el pedido del 2026-09-27: lo que la persona
  // pone en Planeado no se mueve de ahi, y al recargar sigue como lo dejo.
  if (!huboReconciliacion) {
    Object.assign(state, window.PlanningWorkflowCore.pruneDraftToOpenWorkOrders(state, state.workOrders));
  }
  if (payload?.invoicePriceWindow) state.invoicePriceWindow = payload.invoicePriceWindow;
  if (payload?.plant) state.plant = payload.plant;
  state.syncedAt = nowIso;
  invalidateCurrentPlanOperationsCache();
  resetBacklogWindow();
}

function persistReferencePricesFromSync() {
  const workOrders = Array.isArray(state.workOrders) ? state.workOrders : [];
  let changed = false;
  const updatedAt = new Date().toISOString();
  // El precio de venta de NetSuite va a SU PROPIO campo, referenceSalePrice, y no a
  // manualUnitPrice. Antes se escribia en manualUnitPrice con un max que solo subia, de modo
  // que un precio de venta equivocado (el de la conversion por tipo de cambio, RULE-REP-018)
  // quedaba pegado en CONFIG para siempre, y el reporte lo tomaba como si fuera un precio
  // escrito por una persona. Ahora este campo se actualiza en AMBOS sentidos: si el precio de
  // venta baja, baja. manualUnitPrice queda solo para lo que escriba una persona.
  // Se escribe solo cuando el valor cambia de verdad, para no guardar la hoja en cada sync.
  const recordSalePrice = (part, price) => {
    const article = articleKeyForPart(part);
    if (!article) return;
    const configuration = articleConfigurationFor(article);
    const next = Math.max(0, Number(price) || 0);
    const current = Math.max(0, Number(configuration.referenceSalePrice || 0));
    if (!(next >= 1)) return;
    if (Math.abs(current - next) < 0.005) return;
    configuration.referenceSalePrice = next;
    configuration.updatedAt = updatedAt;
    changed = true;
  };
  for (const workOrder of workOrders) {
    const price = Math.max(0, Number(workOrder?.lastSalePrice) || 0, Math.max(0, Number(workOrder?.averageSalePrice) || 0));
    if (!(price >= 1)) continue;
    recordSalePrice(workOrder.item, price);
    const otArticle = articleForOt(workOrder?.ot);
    if (articleKeyForPart(otArticle) !== articleKeyForPart(workOrder.item)) recordSalePrice(otArticle, price);
  }
  // MEDIDO 2026-10-30: los precios de las OTs CERRADAS. `state.workOrders` solo trae las
  // abiertas (soloWorkOrdersAbiertas), asi que los precios que la ingesta dejo en las cerradas
  // (work_orders.precio_* del 1766, dentro de la ventana RULE-SUP-050) nunca llegaban al
  // catalogo. El lector los expone aparte en `state.workOrderSalePrices` (mapa articulo ->
  // max(ultima, promedio)) y aqui se copian al catalogo con la MISMA regla que las abiertas
  // (precio >= 1, solo si cambia, campo propio vs manual).
  const preciosDeCerradas = state.workOrderSalePrices && typeof state.workOrderSalePrices === "object"
    ? state.workOrderSalePrices
    : {};
  for (const [articulo, precio] of Object.entries(preciosDeCerradas)) {
    recordSalePrice(articulo, Number(precio) || 0);
  }
  if (changed) queueAppSheetSave("catalogs");
  return changed;
}

function setNetSuiteSyncPhaseLabel(message) {
  const label = els.loadNsExerciseBtn?.querySelector("[data-sync-label]");
  if (label) label.textContent = message || "Sincronizar";
}

function syncWorkOrdersOnce(options = {}) {
  return syncNetSuiteData(options.showMessage === true, { mode: "workOrders", background: options.background === true }).then((loaded) => {
    if (loaded && options.deferPresentation !== true) {
      saveState("ui");
      render();
      applyInitialWorkspaceView({ scrollToTop: options.manual === true });
    }
    return loaded;
  });
}

function syncNetSuiteInBackground(options = {}) {
  return syncWorkOrdersOnce(options);
}

// CONFIRMA CONTRA NETSUITE EL CIERRE DE LAS OTs QUE NO VINIERON EN EL LISTADO (RULE-OT-051).
//
// QUE RESUELVE. El catalogo de OTs llega con onlyOpen:true, o sea que una OT cerrada no
// aparece: desaparece. Antes eso se leia como cierre y la OT se perdia de la cola; despues se
// hizo que exigiera dos ausencias, que tampoco era confirmacion. La unica fuente que puede dar
// una confirmacion POSITIVA es preguntar: el 2244 tiene un action 'detail' que ignora onlyOpen
// y, desde la version que hay que subir, devuelve el estatus real de la OT.
//
// CUANDO SE PREGUNTA. Solo hay OTs por confirmar cuando el listado vino incompleto, que es lo
// raro. Si no hay ninguna, no se gasta ni una llamada. El servidor ademas tiene un tope de 20
// folios por pasada: si de pronto hay cientos, eso no es una confirmacion que valga la pena
// gastar, es una senal de que algo anda mal, y la respuesta es conservarlas todas y avisar.
//
// QUE PASA CON CADA RESPUESTA. found:false (NetSuite no la conoce) NO es lo mismo que cerrada:
// puede estar borrada o en otra planta, asi que se conserva. estatus con CERRAD/CLOSED/COMPLET/
// CANCELAD es cierre confirmado y la OT sale. estatus vacio significa que el 2244 aun no trae
// el campo, o sea que el archivo nuevo no se ha subido: se conservan TODAS y se avisa, que es
// un estado degradado seguro. Nunca se poda de mas.
async function confirmUnconfirmedWorkOrderClosures() {
  const pendientes = Object.values(state.unconfirmedWorkOrders || {});
  if (!pendientes.length) return { asked: 0 };
  let respuesta = null;
  try {
    respuesta = await PPSupabaseBridgeReplacement.confirmWorkOrderClosures(pendientes.map((item) => item.ot || "").filter(Boolean));
  } catch (error) {
    // Un fallo al preguntar NUNCA cierra una OT. Se deja todo como esta.
    state.lastWorkOrderClosureCheck = {
      at: new Date().toISOString(),
      asked: 0,
      confirmedClosed: [],
      error: String(error?.message || error).slice(0, 200),
    };
    return { asked: 0, error: state.lastWorkOrderClosureCheck.error };
  }
  const results = respuesta?.results || {};
  const confirmed = new Set();
  for (const [clave, item] of Object.entries(results)) {
    if (item?.closed) confirmed.add(String(item.ot || clave).trim().toUpperCase());
  }
  state.lastWorkOrderClosureCheck = {
    at: new Date().toISOString(),
    asked: Number(respuesta?.asked || 0),
    omitted: Number(respuesta?.omitted || 0),
    truncated: Boolean(respuesta?.truncated),
    confirmedClosed: [...confirmed],
    // Lo que NetSuite sigue reportando abierto: la evidencia de que NO se podan.
    stillOpen: Object.entries(results).filter(([, item]) => item?.found && !item?.closed).map(([, item]) => item.ot),
    unknown: Object.entries(results).filter(([, item]) => !item?.found && !item?.error).map(([, item]) => item.ot),
  };
  if (confirmed.size) {
    // Se re-reconcilia pasandole los folios que NetSuite confirmo como cerrados. Sin esto, el
    // unico podador seria la segunda ausencia, que ya no existe.
    state = window.PlanningWorkflowCore.reconcileActiveWorkOrders(state, state.workOrders, new Date().toISOString(), { confirmedBySource: confirmed });
    queueAppSheetSave("plan");
  }
  return { asked: state.lastWorkOrderClosureCheck.asked, confirmed: confirmed.size };
}

async function syncNetSuiteData(showMessage, options = {}) {
  if (netSuiteSyncInFlight) {
    if (showMessage) showToast("La sincronizacion de NetSuite ya esta en curso");
    return false;
  }
  netSuiteSyncInFlight = true;
  setNetSuiteSyncState(true);
  const mode = options.mode === "full" ? "full" : "workOrders";
  try {
    const imported = mode === "full"
      ? await PPSupabaseBridgeReplacement.syncNetSuitePlant()
      : await PPSupabaseBridgeReplacement.syncNetSuiteWorkOrders();
    validateNetSuiteImportedData(imported, mode);
    await applyImported(imported, { detectNetSuiteChanges: true, preserveLocalPlanning: true });
    if (mode === "workOrders") applyNetSuiteWorkOrdersPayload(imported);
    await confirmUnconfirmedWorkOrderClosures();
    persistReferencePricesFromSync();
    clearNetSuiteSyncAlert();
    if (showMessage) {
      const message = mode === "full"
        ? `${state.workOrders.length} OTs y ${state.operations.length} operaciones NetSuite actualizadas`
        : `${state.workOrders.length} OTs NetSuite cargadas`;
      saveState("plan");
      render({ parts: { normalize: false, top: true, alerts: true, priorityList: true, queue: true, gantt: true } });
      showToast(message);
    }
    return true;
  } catch (error) {
    setNetSuiteSyncAlert(error.message);
    render({ saveScope: "ui" });
    // La sincronizacion de carga deja los datos del servidor como estaban: sin este aviso
    // una carga fallida se confondia con "NetSuite todavia lista la OT" y las OTs ya
    // cerradas seguian apareciendo en Backlog y en Planeado/No planeado.
    if (showMessage || options.background === true) showToast(`No se pudo cargar NetSuite: ${error.message}`, 9000);
    return false;
  } finally {
    netSuiteSyncInFlight = false;
    setNetSuiteSyncState(false);
  }
}

function validateNetSuiteImportedData(imported, mode) {
  const workOrders = Array.isArray(imported?.workOrders) ? imported.workOrders : [];
  if (!workOrders.length) {
    // MEDIDO 2026-09-30 en la pagina real: este mensaje decia "Revisa credenciales, permisos
    // del deployment y ejecuta runProductionReadinessCheck({liveNetSuite:true})", y ya no
    // senala al lugar del fallo. La app no habla con NetSuite (RULE-SUP-030): lee la tabla
    // work_orders de Supabase. Un mensaje que manda a revisar el deployment de Apps Script
    // cuando el problema es una tabla vacia o una politica de RLS hace perder el rato en el
    // sistema equivocado, y por encima tapa el motivo real, que es el que se pedia en
    // RULE-SUP-027: que tabla fallo y con que error.
    throw new Error(
      "La tabla work_orders de Supabase vino vacia. Puede ser que la ingesta de NetSuite no haya corrido, "
      + "o que las politicas RLS no dejen leerla. Revisa el conteo de work_orders y la sesion; no hay nada que "
      + "revisar en Apps Script, porque la app ya no lo consulta.",
    );
  }
  if (mode === "full") {
    const operations = Array.isArray(imported?.operations) ? imported.operations : [];
    const catalog = Array.isArray(imported?.operationCatalog) ? imported.operationCatalog : [];
    if (!operations.length || !catalog.length) {
      throw new Error(
        "Supabase devolvio OTs pero no devolvio operaciones/catalogo: la tabla "
        + `${!operations.length ? "operations" : "operation_catalog"} de Supabase vino vacia. `
        + "Revisa la ingesta y las politicas RLS de esa tabla.",
      );
    }
  }
}

function setNetSuiteSyncAlert(message) {
  state.netSuiteSyncAlert = {
    message: String(message || "No se pudo sincronizar NetSuite").trim(),
    updatedAt: new Date().toISOString(),
  };
}

function clearNetSuiteSyncAlert() {
  state.netSuiteSyncAlert = null;
}

function normalizeNetSuiteSyncAlert(alert) {
  if (!alert || typeof alert !== "object") return null;
  const message = String(alert.message || alert.mensaje || "").trim();
  if (!message) return null;
  return { message, updatedAt: String(alert.updatedAt || alert.fecha || "") };
}

const individualPlanningRequests = new Map();
const individualPlanningLoadCompleted = new Map();
const selectedJobDetailOperationLoads = new Map();
const INDIVIDUAL_PLANNING_FALLBACK_MINUTES = 1 / 60;
const INDIVIDUAL_PLANNING_PREFETCH_LIMIT = 5;
const INDIVIDUAL_PLANNING_PREFETCH_CONCURRENCY = 2;
const INDIVIDUAL_PLANNING_CACHE_TTL_MS = 10 * 60 * 1000;
const INDIVIDUAL_PLANNING_TIMEOUT_MS = 30 * 1000;
const SMART_SYNC_TIME_REFRESH_LIMIT = 10;
const individualPlanningPrefetchTasks = new Map();
const individualPlanningPrefetchQueue = [];
let individualPlanningPrefetchActive = 0;
const individualPlanningUnavailableReasons = new Map();

function normalizeIndividualPlanningOperation(operation) {
  if (Number(operation?.tiempoProd) > 0) return operation;
  return { ...operation, tiempoProd: INDIVIDUAL_PLANNING_FALLBACK_MINUTES, tiempoFallback: true };
}

function individualPlanningOperationValid(operation) {
  const workCenter = String(operation?.ct || "").trim().toUpperCase();
  return Boolean(workCenter) && workCenter !== "SIN_CT";
}

function individualPlanningOperationsForOt(ot, operations = state.operations) {
  const key = materialOtKey(ot);
  return (operations || []).filter((operation) =>
    materialOtKey(operation?.ot) === key
      && String(operation?.tipoInsercion || "").toUpperCase() !== "CAMBIO_HERRAMENTAL"
  );
}

function hasIndividualPlanningOperations(ot) {
  const operations = individualPlanningOperationsForOt(ot);
  return operations.length > 0 && operations.every(individualPlanningOperationValid);
}

function prefetchRecentPlanningWorkOrders(options = {}) {
  const exactKey = materialOtKey(options.exactOt || els.searchInput?.value);
  const recentOts = (state.workOrders || []).map((workOrder, index) => ({ workOrder, index }))
    .sort((left, right) => String(right.workOrder?.startDate || "").localeCompare(String(left.workOrder?.startDate || "")) || left.index - right.index)
    .map(({ workOrder }) => workOrder?.ot);
  const exactOt = recentOts.find((ot) => materialOtKey(ot) === exactKey);
  const candidates = [
    exactOt,
    ...recentOts,
  ].filter((ot, index, values) => {
    const key = materialOtKey(ot);
    return key && values.findIndex((candidate) => materialOtKey(candidate) === key) === index;
  }).slice(0, INDIVIDUAL_PLANNING_PREFETCH_LIMIT);
  return Promise.all(candidates.map((ot) => queuePlanningWorkOrderPrefetch(ot, materialOtKey(ot) === exactKey)));
}

function queuePlanningWorkOrderPrefetch(ot, priority) {
  const key = materialOtKey(ot);
  if (!key) return Promise.resolve({ ready: false, error: "OT requerida" });
  const existing = individualPlanningPrefetchTasks.get(key);
  if (existing) {
    if (priority) {
      const queuedIndex = individualPlanningPrefetchQueue.indexOf(existing);
      if (queuedIndex >= 0) individualPlanningPrefetchQueue.unshift(individualPlanningPrefetchQueue.splice(queuedIndex, 1)[0]);
    }
    return existing.promise;
  }
  const task = { key, ot, resolve: null, promise: null };
  task.promise = new Promise((resolve) => { task.resolve = resolve; });
  individualPlanningPrefetchTasks.set(key, task);
  if (priority) individualPlanningPrefetchQueue.unshift(task);
  else individualPlanningPrefetchQueue.push(task);
  flushPlanningWorkOrderPrefetchQueue();
  return task.promise;
}

function flushPlanningWorkOrderPrefetchQueue() {
  while (individualPlanningPrefetchActive < INDIVIDUAL_PLANNING_PREFETCH_CONCURRENCY && individualPlanningPrefetchQueue.length) {
    const task = individualPlanningPrefetchQueue.shift();
    individualPlanningPrefetchActive += 1;
    Promise.resolve()
      .then(() => ensureWorkOrderPlanningData(task.ot, { skipWhenLocal: true }))
      .then(task.resolve, (error) => task.resolve({ ready: false, error: String(error?.message || error) }))
      .finally(() => {
        individualPlanningPrefetchActive -= 1;
        individualPlanningPrefetchTasks.delete(task.key);
        flushPlanningWorkOrderPrefetchQueue();
      });
  }
}

function individualPlanningOperationSequenceKey(operation) {
  const sequence = String(operation?.secuencia ?? "").trim();
  return sequence ? `${materialOtKey(operation?.ot)}|${sequence}` : "";
}

function individualPlanningOperationCtKey(operation) {
  const ct = String(operation?.ct ?? "").trim().toUpperCase();
  return ct ? `${materialOtKey(operation?.ot)}|${ct}` : "";
}

function individualPlanningRecordSignature(record) {
  return Object.keys(record || {}).sort().map((field) => `${field}:${JSON.stringify(record[field])}`).join("\\u001f");
}

function individualPlanningOtSignature(ot) {
  const key = materialOtKey(ot);
  const workOrder = (state.workOrders || []).find((record) => materialOtKey(record?.ot) === key);
  const operations = (state.operations || []).filter((record) => materialOtKey(record?.ot) === key);
  const materials = (state.materials || []).filter((record) => materialOtKey(record?.ot) === key);
  return [
    `workOrder:${individualPlanningRecordSignature(workOrder)}`,
    `operations:${operations.map(individualPlanningRecordSignature).sort().join("\\u001e")}`,
    `materials:${materials.map(individualPlanningRecordSignature).sort().join("\\u001e")}`,
  ].join("\\u001d");
}

function mergeIndividualPlanningOperation(remoteOperation, existingOperation) {
  if (!existingOperation) return remoteOperation;
  const routeFields = [
    "id", "num", "ot", "parte", "descripcion", "contenido", "fechaReq", "cantTotal", "secuencia", "ct",
    "cantPendiente", "tiempoCiclo", "tiempoSetup", "tiempoProd", "tiempoFallback", "tipoInsercion",
  ];
  const route = {};
  routeFields.forEach((field) => {
    if (Object.hasOwn(remoteOperation, field)) route[field] = remoteOperation[field];
  });
  const merged = { ...existingOperation, ...route };
  if (existingOperation && String(existingOperation?.id || "").trim()) {
    merged.id = existingOperation.id;
  }
  if (remoteOperation?.tiempoFallback !== true) delete merged.tiempoFallback;
  if (!(Number(merged.unitPrice) > 0) && Number(existingOperation.unitPrice) > 0) merged.unitPrice = Number(existingOperation.unitPrice);
  if (!(Number(merged.amount) > 0) && Number(existingOperation.amount) > 0) merged.amount = Number(existingOperation.amount);
  return merged;
}

function mergeIndividualPlanningOperationsPreserving(remoteOperations, existingOperations) {
  const existing = (existingOperations || []).filter(Boolean);
  const isCompleted = (operation) => String(operation?.planStatus || operation?.estatus || "").toUpperCase() === "COMPLETADA_PLAN";
  const preserved = existing.filter((operation) =>
    isCompleted(operation) ||
    String(operation?.tipoInsercion || "").toUpperCase() === "CAMBIO_HERRAMENTAL"
  );
  const matchable = existing.filter((operation) =>
    String(operation?.tipoInsercion || "").toUpperCase() !== "CAMBIO_HERRAMENTAL"
  );
  const existingBySequence = new Map();
  const existingByCt = new Map();
  matchable.forEach((operation) => {
    const sequenceKey = individualPlanningOperationSequenceKey(operation);
    const ctKey = individualPlanningOperationCtKey(operation);
    if (sequenceKey && !existingBySequence.has(sequenceKey)) existingBySequence.set(sequenceKey, operation);
    if (ctKey && !existingByCt.has(ctKey)) existingByCt.set(ctKey, operation);
  });
  const merged = (remoteOperations || []).map((operation) => {
    const existing = existingBySequence.get(individualPlanningOperationSequenceKey(operation))
      || existingByCt.get(individualPlanningOperationCtKey(operation));
    return mergeIndividualPlanningOperation(operation, existing);
  });
  return { preserved, merged };
}

function mergeIndividualWorkOrder(remoteWorkOrder, existingWorkOrder, key) {
  const normalizedFields = [
    "id", "workOrderId", "ot", "item", "description", "photoUrl", "startDate", "endDate", "dueDate",
    "quantity", "builtQuantity", "pendingQuantity", "status", "customer", "averageSalePrice",
    "averageSalePriceFrom", "averageSalePriceTo", "lastSalePrice",
  ];
  const protectedLocalFields = new Set([
    "dueDateOverride", "photoUrl",
  ]);
  const priceFields = new Set([
    "averageSalePrice", "averageSalePriceFrom", "averageSalePriceTo", "lastSalePrice",
  ]);
  const merged = existingWorkOrder ? { ...existingWorkOrder } : { ot: remoteWorkOrder.ot };
  for (const field of normalizedFields) {
    const value = remoteWorkOrder?.[field];
    const useful = typeof value === "number" ? Number.isFinite(value) : Boolean(String(value ?? "").trim());
    if (!useful) continue;
    if (existingWorkOrder && protectedLocalFields.has(field) && existingWorkOrder[field] != null) continue;
    if (existingWorkOrder && priceFields.has(field)) {
      const localValue = existingWorkOrder[field];
      const localPositive = typeof localValue === "number" ? localValue > 0 : Boolean(String(localValue ?? "").trim());
      const remotePositive = typeof value === "number" ? value > 0 : Boolean(String(value ?? "").trim());
      if (localPositive && !remotePositive) continue;
      if (!remotePositive && localValue != null) continue;
    }
    merged[field] = value;
  }
  merged.ot = remoteWorkOrder.ot || existingWorkOrder?.ot || key;
  return merged;
}

function mergeIndividualPlanningOperationCatalog(operations) {
  const catalog = new Map((state.operationCatalog || []).map((item) => [item.key, item]));
  for (const operation of operations) {
    const capability = capabilityFromOperation(operation);
    if (!capability.key || window.PlannerCore.isSpecialSubcontractCapability(capability)) continue;
    if (!catalog.has(capability.key)) {
      catalog.set(capability.key, { ...capability, source: "NETSUITE", active: true });
    }
  }
  state.operationCatalog = [...catalog.values()]
    .sort((a, b) => a.ct.localeCompare(b.ct, "es", { numeric: true }) || a.label.localeCompare(b.label, "es"));
}

function mergeIndividualPlanningData(payload, ot) {
  const key = materialOtKey(ot);
  const data = payload?.data || payload;
  const existingWorkOrder = (state.workOrders || []).find((workOrder) => materialOtKey(workOrder?.ot) === key);
  if (!key || (!existingWorkOrder && materialOtKey(data?.workOrder?.ot) !== key)) return false;
  const remoteOperations = Array.isArray(data?.operations)
    ? data.operations.map(normalizeIndividualPlanningOperation)
    : [];
  const operations = individualPlanningOperationsForOt(key, remoteOperations);
  if (!operations.length || !operations.every(individualPlanningOperationValid)) return false;
  const materials = Array.isArray(data?.materials)
    ? data.materials.filter((material) => materialOtKey(material?.ot) === key)
    : [];

  const existingOperations = individualPlanningOperationsForOt(key);
  const existingBySequence = new Map();
  const existingByCt = new Map();
  existingOperations.forEach((operation) => {
    const sequenceKey = individualPlanningOperationSequenceKey(operation);
    const ctKey = individualPlanningOperationCtKey(operation);
    if (sequenceKey && !existingBySequence.has(sequenceKey)) existingBySequence.set(sequenceKey, operation);
    if (ctKey && !existingByCt.has(ctKey)) existingByCt.set(ctKey, operation);
  });
  const mergedOperations = operations.map((operation) => {
    const existing = existingBySequence.get(individualPlanningOperationSequenceKey(operation))
      || existingByCt.get(individualPlanningOperationCtKey(operation));
    return mergeIndividualPlanningOperation(operation, existing);
  });
  const mergedWithPrices = preserveImportedOperationPrices(existingOperations, mergedOperations);
  state.operations = [
    ...(state.operations || []).filter((operation) => materialOtKey(operation?.ot) !== key),
    ...mergedWithPrices,
  ];
  mergeIndividualPlanningOperationCatalog(mergedWithPrices);
  state.materials = [
    ...(state.materials || []).filter((material) => materialOtKey(material?.ot) !== key),
    ...materials,
  ];
  if (data?.workOrder && materialOtKey(data.workOrder.ot) === key) {
    state.workOrders = [
      ...(state.workOrders || []).filter((workOrder) => materialOtKey(workOrder?.ot) !== key),
      mergeIndividualWorkOrder(data.workOrder, existingWorkOrder, key),
    ];
  }
  state.operationsSyncedAt = { ...(state.operationsSyncedAt || {}), [key]: new Date().toISOString() };
  invalidateCurrentPlanOperationsCache();
  resetBacklogWindow();
  return true;
}

function ensureWorkOrderPlanningData(ot, options = {}) {
  const key = materialOtKey(ot);
  if (!key) return Promise.resolve({ ready: false, error: "OT requerida" });
  if (options.skipWhenLocal && hasIndividualPlanningOperations(key)) {
    return Promise.resolve({ ready: true, source: "cached" });
  }
  if (Number(individualPlanningLoadCompleted.get(key) || 0) > Date.now() && hasIndividualPlanningOperations(key)) {
    return Promise.resolve({ ready: true, source: "cached" });
  }
  individualPlanningLoadCompleted.delete(key);
  if (individualPlanningRequests.has(key)) return individualPlanningRequests.get(key);
  const otSignature = individualPlanningOtSignature(key);

  const request = (async () => {
    try {
      const payload = await window.PlanningWorkflowCore.withTimeout(
        PPSupabaseBridgeReplacement.getPlanningWorkOrderData(ot),
        INDIVIDUAL_PLANNING_TIMEOUT_MS,
      );
      if (!payload?.ok) return { ready: false, error: String(payload?.error || "No se pudieron cargar las operaciones") };
      if (!(state.workOrders || []).some((workOrder) => materialOtKey(workOrder?.ot) === key)) {
        return { ready: false, error: `La OT ${ot} ya no esta disponible` };
      }
      if (individualPlanningOtSignature(key) !== otSignature) {
        return { ready: true, source: "cached" };
      }
      if (!mergeIndividualPlanningData(payload, key)) {
        individualPlanningUnavailableReasons.set(key, "La OT no devolvio operaciones de planeacion");
        return { ready: false, error: "La OT no devolvio operaciones de planeacion" };
      }
      individualPlanningLoadCompleted.set(key, Date.now() + INDIVIDUAL_PLANNING_CACHE_TTL_MS);
      individualPlanningUnavailableReasons.delete(key);
      return { ready: true, source: "remote" };
    } catch (error) {
      const message = String(error?.message || error || "No se pudieron cargar las operaciones");
      individualPlanningUnavailableReasons.set(key, message);
      return { ready: false, error: message };
    } finally {
      individualPlanningRequests.delete(key);
    }
  })();
  individualPlanningRequests.set(key, request);
  return request;
}

function applyForcedOtPlanningData(payload, ot) {
  const key = materialOtKey(ot);
  const data = payload?.data || payload;
  const existingWorkOrder = (state.workOrders || []).find((workOrder) => materialOtKey(workOrder?.ot) === key);
  if (!key || (!existingWorkOrder && materialOtKey(data?.workOrder?.ot) !== key)) return false;
  const remoteOperations = Array.isArray(data?.operations)
    ? data.operations.map(normalizeIndividualPlanningOperation)
    : [];
  const operations = individualPlanningOperationsForOt(key, remoteOperations);
  if (!operations.length || !operations.every(individualPlanningOperationValid)) return false;
  const materials = Array.isArray(data?.materials)
    ? data.materials.filter((material) => materialOtKey(material?.ot) === key)
    : [];

  const existingOperations = (state.operations || []).filter((operation) => materialOtKey(operation?.ot) === key);
  const { preserved, merged: mergedOperations } = mergeIndividualPlanningOperationsPreserving(operations, existingOperations);
  const mergedWithPrices = preserveImportedOperationPrices(existingOperations, mergedOperations);
  state.operations = [
    ...(state.operations || []).filter((operation) => materialOtKey(operation?.ot) !== key),
    ...preserved,
    ...mergedWithPrices,
  ];
  mergeIndividualPlanningOperationCatalog(mergedWithPrices);
  state.materials = [
    ...(state.materials || []).filter((material) => materialOtKey(material?.ot) !== key),
    ...materials,
  ];
  if (data?.workOrder && materialOtKey(data.workOrder.ot) === key) {
    state.workOrders = [
      ...(state.workOrders || []).filter((workOrder) => materialOtKey(workOrder?.ot) !== key),
      mergeIndividualWorkOrder(data.workOrder, existingWorkOrder, key),
    ];
  }
  state.operationsSyncedAt = { ...(state.operationsSyncedAt || {}), [key]: new Date().toISOString() };
  individualPlanningLoadCompleted.set(key, Date.now() + INDIVIDUAL_PLANNING_CACHE_TTL_MS);
  invalidateCurrentPlanOperationsCache();
  resetBacklogWindow();
  return true;
}

async function updateSelectedOtFromNetSuite(ot) {
  const key = materialOtKey(ot);
  if (!key) return { ok: false, error: "OT requerida" };
  if (isJobLocked(key)) {
    showToast("OT bloqueada: no se actualizan tiempos porque esta bloqueada", 6000);
    return { ok: false, error: "OT bloqueada" };
  }
  const button = document.querySelector(`[data-detail-ot-refresh="${CSS.escape(ot)}"]`);
  const previousLabel = button?.getAttribute("aria-label") || "";
  if (button) {
    button.disabled = true;
    button.classList.add("is-loading");
    button.setAttribute("aria-label", `Actualizando OT ${ot} desde NetSuite...`);
  }
  showToast(`Actualizando OT ${ot} desde NetSuite...`);
  const before = otOperationsRouteTimesSignature(key);
  try {
    const payload = await window.PlanningWorkflowCore.withTimeout(
      PPSupabaseBridgeReplacement.getPlanningWorkOrderData(ot),
      INDIVIDUAL_PLANNING_TIMEOUT_MS,
    );
    if (!payload?.ok) {
      const message = String(payload?.error || "No se pudieron cargar las operaciones");
      showToast(`No se actualizo la OT ${ot}: ${message}`, 9000);
      return { ok: false, error: message };
    }
    if (!applyForcedOtPlanningData(payload, key)) {
      showToast(`La OT ${ot} no devolvio operaciones de planeacion`, 9000);
      return { ok: false, error: "La OT no devolvio operaciones de planeacion" };
    }
    const after = otOperationsRouteTimesSignature(key);
    const changed = before !== after;
    if (changed && isOtPlannedInDraft(key)) state.draftNeedsReschedule = true;
    render({ save: false });
    showToast(changed ? `OT ${ot} actualizada` : `OT ${ot} sin cambios detectados`, 5000);
    return { ok: true, changed };
  } catch (error) {
    const message = String(error?.message || error || "No se pudo actualizar la OT");
    showToast(`No se actualizo la OT ${ot}: ${message}`, 9000);
    return { ok: false, error: message };
  } finally {
    if (button) {
      button.disabled = false;
      button.classList.remove("is-loading");
      button.setAttribute("aria-label", previousLabel);
    }
  }
}

function loadSelectedJobDetailOperations(ot) {
  const key = materialOtKey(ot);
  if (!key) return Promise.resolve({ ready: false, error: "OT requerida" });
  if (selectedJobDetailOperationLoads.has(key)) return selectedJobDetailOperationLoads.get(key);
  const selectedOperationId = state.selectedOperationId;
  const selectedDetailOt = materialOtKey(state.selectedDetailOt);
  const selectedOt = materialOtKey(getSelectedPriorityJob()?.ot);

  const request = Promise.resolve().then(async () => {
    renderSelectedJobPanel();
    const result = await ensureWorkOrderPlanningData(ot, { skipWhenLocal: true });
    const currentSelectedOt = materialOtKey(getSelectedPriorityJob()?.ot);
    const selectionStillBelongsToOt = selectedDetailOt
      ? materialOtKey(state.selectedDetailOt) === key
      : currentSelectedOt === key
      || (!currentSelectedOt && selectedOt === key && state.selectedOperationId === selectedOperationId);
    if (!selectionStillBelongsToOt) return result;
    if (result.ready) {
      const operation = individualPlanningOperationsForOt(key)[0];
      if (operation?.id) state.selectedOperationId = operation.id;
    }
    if (!result.ready) showToast(result.error || `No se cargaron operaciones de la OT ${ot}`, 9000);
    return result;
  }).finally(() => {
    selectedJobDetailOperationLoads.delete(key);
    if (materialOtKey(getSelectedPriorityJob()?.ot) === key) renderSelectedJobPanel();
  });
  selectedJobDetailOperationLoads.set(key, request);
  return request;
}

async function ensurePlanningDataLoaded(showMessage, { force = false, ots = null } = {}) {
  const selectedOts = Array.isArray(ots) && ots.length
    ? [...ots]
    : [...(Array.isArray(state.selectedOts) ? state.selectedOts : [])];
  const availability = () => window.PlanningWorkflowCore.planningDataAvailability(state, selectedOts, NETSUITE_PLANNING_FRESH_MS);
  const usableOts = (result) => {
    const seen = new Set();
    return [...(result?.availableOts || []), ...(result?.staleOts || [])].filter((ot) => {
      const key = String(ot || "");
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };
  // MEDIDO 2026-09-30 en la pagina real: esto era
  //   if (!isAppsScriptRuntime()) { return { ready, source: "cached"|"none", missingOts } }
  // y con el puente deshabilitado (RULE-SUP-030) `isAppsScriptRuntime()` da false, o sea
  // que ESTA era la rama que se tomaba siempre. Y esa rama no sincroniza nada: solo mira
  // lo que ya hay en state.operations y devuelve lo que falta. MEDIDO en produccion: el
  // boton Generar plan daba
  //   "No se genero el plan: falta sincronizar operaciones de OT 3331, 3385. Reintenta."
  // con las OTs LEIDAS de Supabase y las operaciones nunca pedidas a Supabase. O sea: la
  // pagina decia "reintenta" de algo que no se podia volver a intentar, porque el reintento
  // es la misma rama.
  //
  // Antes esa compuerta si distinguia algo: dentro de HtmlService el estado ya venia de las
  // Hojas y no habia nada que ir a buscar. Desde que la fuente es Supabase (esta disponible
  // en los dos runtimes) la pregunta correcta no es "estoy en Apps Script" sino "lo que hay
  // en memoria esta fresco", que es exactamente lo que responden availability() y
  // refreshable mas abajo. Por eso la rama se borra y el resto de la funcion manda.
  const current = availability();
  const refreshable = [...(current.staleOts || []), ...(current.missingOts || [])]
    .filter((ot, index, list) => String(ot || "") && list.indexOf(ot) === index);
  if (!force && refreshable.length === 0) {
    return { ready: true, source: "fresh", readyOts: selectedOts, missingOts: [], warning: "" };
  }
  if (force || refreshable.length === 0) {
    return await syncPlanningDataForSelected(showMessage, selectedOts);
  }
  if (netSuitePlanningSyncInFlight) {
    if (showMessage) showToast("La carga de operaciones ya esta en curso");
    const readyOts = usableOts(current);
    const hasSome = readyOts.length > 0;
    const warning = hasSome
      ? "Sincronizacion en curso; se programara con los datos ya cargados"
      : "Sincronizacion en curso";
    return { ready: hasSome, source: hasSome ? "cached" : "none", readyOts, missingOts: current.missingOts, warning };
  }
  netSuitePlanningSyncInFlight = true;
  setNetSuitePlanningSyncState(true);
  const label = els.scheduleBtn?.querySelector("[data-schedule-label]");
  const refreshOts = force ? selectedOts : refreshable;
  try {
    const updatedOts = [];
    let failed = 0;
    // BATCH: una sola llamada al servidor para todas las OTs (incluso 1)
    if (label) label.textContent = `Actualizando ${refreshOts.length} OTs...`;
    const batchResult = await window.PlanningWorkflowCore.withTimeout(
      PPSupabaseBridgeReplacement.getPlanningWorkOrderDataBatch(refreshOts),
      NETSUITE_PLANNING_TIMEOUT_MS
    );
    if (batchResult?.ok && Array.isArray(batchResult.data)) {
      for (let index = 0; index < batchResult.data.length; index += 1) {
        const item = batchResult.data[index];
        if (label) label.textContent = `Aplicando OT ${index + 1} de ${batchResult.data.length}...`;
        await new Promise((resolve) => window.setTimeout(resolve, 0));
        if (item?.ok && item?.data) {
          const key = materialOtKey(item.ot);
          if (key && mergeIndividualPlanningData(item.data, key)) {
            individualPlanningLoadCompleted.set(key, Date.now() + INDIVIDUAL_PLANNING_CACHE_TTL_MS);
            individualPlanningUnavailableReasons.delete(key);
            updatedOts.push(item.ot);
          } else {
            failed += 1;
          }
        } else {
          failed += 1;
        }
      }
    } else {
      // Fallback a llamadas individuales si el batch falla
      for (let index = 0; index < refreshOts.length; index += 1) {
        const ot = refreshOts[index];
        if (label) label.textContent = `Actualizando OT ${index + 1} de ${refreshOts.length}...`;
        await new Promise((resolve) => window.setTimeout(resolve, 0));
        const outcome = await ensureWorkOrderPlanningData(ot);
        if (outcome?.ready) updatedOts.push(ot);
        else failed += 1;
      }
    }
    let after = availability();
    let missingOts = after.missingOts;
    if (missingOts.length && failed > 0 && updatedOts.length === 0) {
      if (showMessage) showToast("No se pudo actualizar OT por OT; sincronizando el plan completo...");
      const imported = await window.PlanningWorkflowCore.withTimeout(
        PPSupabaseBridgeReplacement.syncNetSuitePlanningData(),
        NETSUITE_PLANNING_TIMEOUT_MS
      );
      await applyImported(imported, { detectNetSuiteChanges: true, preserveLocalPlanning: true });
      after = availability();
      missingOts = after.missingOts;
    }
    if (missingOts.length) {
      const warning = `NetSuite respondio pero ${missingOts.length} OT(s) sin operaciones quedaron fuera`;
      if (showMessage) showToast(warning, 9000);
      return { ready: true, source: "fresh", readyOts: usableOts(after), missingOts, warning };
    }
    return { ready: true, source: "fresh", readyOts: selectedOts, missingOts: [], warning: "" };
  } catch (error) {
    const after = availability();
    const readyOts = usableOts(after);
    const hasSome = readyOts.length > 0;
    const warning = hasSome
      ? `NetSuite no respondio; se programara con los datos ya cargados (${readyOts.length} OT(s)), sin ${after.missingOts.length} OT(s)`
      : `No se pudieron cargar operaciones: ${error.message}`;
    if (showMessage) showToast(warning, 9000);
    return { ready: hasSome, source: hasSome ? "cached" : "none", readyOts, missingOts: after.missingOts, warning };
  } finally {
    netSuitePlanningSyncInFlight = false;
    setNetSuitePlanningSyncState(false);
  }
}

function useCurrentSelectedOts(ots) {
  return Array.isArray(ots) && ots.length ? [...ots] : [...(Array.isArray(state.selectedOts) ? state.selectedOts : [])];
}

async function syncPlanningDataForSelected(showMessage, ots) {
  const selectedOts = useCurrentSelectedOts(ots);
  const availability = () => window.PlanningWorkflowCore.planningDataAvailability(state, selectedOts, NETSUITE_PLANNING_FRESH_MS);
  const usableOts = (result) => {
    const seen = new Set();
    return [...(result?.availableOts || []), ...(result?.staleOts || [])].filter((ot) => {
      const key = String(ot || "");
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };
  if (netSuitePlanningSyncInFlight) {
    if (showMessage) showToast("La carga de operaciones ya esta en curso");
    const current = availability();
    const readyOts = usableOts(current);
    const hasSome = readyOts.length > 0;
    const warning = hasSome
      ? "Sincronizacion en curso; se programara con los datos ya cargados"
      : "Sincronizacion en curso";
    return { ready: hasSome, source: hasSome ? "cached" : "none", readyOts, missingOts: current.missingOts, warning };
  }
  netSuitePlanningSyncInFlight = true;
  setNetSuitePlanningSyncState(true);
  try {
    if (showMessage) showToast("Cargando operaciones y materiales de NetSuite...");
    const imported = await window.PlanningWorkflowCore.withTimeout(
      PPSupabaseBridgeReplacement.syncNetSuitePlanningData(),
      NETSUITE_PLANNING_TIMEOUT_MS
    );
    await applyImported(imported, { detectNetSuiteChanges: true, preserveLocalPlanning: true });
    const after = availability();
    if (after.missingOts.length) {
      const warning = `NetSuite respondio pero ${after.missingOts.length} OT(s) sin operaciones quedaron fuera`;
      if (showMessage) showToast(warning, 9000);
      return { ready: true, source: "fresh", readyOts: usableOts(after), missingOts: after.missingOts, warning };
    }
    return { ready: true, source: "fresh", readyOts: selectedOts, missingOts: [], warning: "" };
  } catch (error) {
    const after = availability();
    const readyOts = usableOts(after);
    const hasSome = readyOts.length > 0;
    const warning = hasSome
      ? `NetSuite no respondio; se programara con los datos ya cargados (${readyOts.length} OT(s)), sin ${after.missingOts.length} OT(s)`
      : `No se pudieron cargar operaciones: ${error.message}`;
    if (showMessage) showToast(warning, 9000);
    return { ready: hasSome, source: hasSome ? "cached" : "none", readyOts, missingOts: after.missingOts, warning };
  } finally {
    netSuitePlanningSyncInFlight = false;
    setNetSuitePlanningSyncState(false);
  }
}

function setPlanningControlBusy(control, busy) {
  if (!control) return;
  control.disabled = busy;
  if (busy) control.setAttribute("aria-busy", "true");
  else control.removeAttribute("aria-busy");
}

function refreshPlanningActionControls() {
  const busy = Boolean(planningActionsBusy || netSuiteSyncInFlight || netSuitePlanningSyncInFlight);
  setPlanningControlBusy(els.scheduleBtn, busy);
  setPlanningControlBusy(els.loadNsExerciseBtn, busy);
  setPlanningControlBusy(els.syncBacklogOtsBtn, backlogSyncInFlight);
  setPlanningControlBusy(els.restoreDraftBtn, busy);
  // RULE-PERF-020: la etiqueta del boton Sincronizar se quedaba PEGADA con el texto de una fase
  // cuando el flujo que la puso terminaba sin limpiarla. MEDIDO 2026-10-08: el boton "Sincronizar
  // OTs" llama a correrIngestaPorBoton, cuyo setNetSuiteSyncPhaseLabel("Actualizando desde
  // NetSuite...") pisa el etiqueta del boton PRINCIPAL; syncBacklogWorkOrders solo hace
  // setBacklogSyncInFlight(false) en su finally y nunca restauraba. Se garantiza aqui la
  // invariante: en reposo completo la etiqueta vuelve a "Sincronizar", con el MISMO criterio del
  // boton mas el sync de OTs (backlogSyncInFlight), que es el flujo que exponia el hueco. Las
  // fases ("Actualizando...", "Sincronizando OTs...", "Sincronizando operaciones...") solo se
  // escriben con planningActionsBusy=="sync", asi que un reposo real nunca tiene un texto de fase
  // legitimo que pisar; este restore es el mismo que ya hacia setPlanningActionsBusy en su rama
  // !inProgress && !netSuiteSyncInFlight, ahora para cualquier camino de terminacion.
  if (!busy && !backlogSyncInFlight) setNetSuiteSyncPhaseLabel("");
}

function setBacklogSyncInFlight(inProgress) {
  backlogSyncInFlight = inProgress;
  refreshPlanningActionControls();
}

function setNetSuiteSyncState(inProgress) {
  refreshPlanningActionControls();
  if (!els.loadNsExerciseBtn) return;
  const label = els.loadNsExerciseBtn.querySelector("[data-sync-label]");
  if (label && (inProgress || !planningActionsBusy)) label.textContent = inProgress ? "Sincronizando..." : "Sincronizar";
}

function setPlanningActionsBusy(action, inProgress) {
  planningActionsBusy = inProgress ? action : "";
  refreshPlanningActionControls();
  if (!inProgress && !netSuiteSyncInFlight) setNetSuiteSyncPhaseLabel("");
}

function setNetSuitePlanningSyncState(inProgress) {
  refreshPlanningActionControls();
  if (!els.scheduleBtn) return;
  els.scheduleBtn.classList.toggle("is-running", inProgress);
  els.scheduleBtn.classList.toggle("is-indeterminate", inProgress);
  const label = els.scheduleBtn.querySelector("[data-schedule-label]");
  const percentEl = els.scheduleBtn.querySelector("[data-schedule-percent]");
  const fillEl = els.scheduleBtn.querySelector("[data-schedule-fill]");
  if (label) label.textContent = inProgress ? "Cargando operaciones..." : "Generar plan";
  if (percentEl) { percentEl.textContent = ""; percentEl.hidden = true; }
  if (fillEl) fillEl.style.width = inProgress ? "0%" : "0%";
}

async function fetchNetSuiteExercise() {
  try {
    const response = await fetch(NETSUITE_EXERCISE_API, { cache: "no-store" });
    if (response.ok) return response;
  } catch {
    // Opening index.html directly has no API; use the static JSON fallback.
  }
  return fetch("data/netsuite-exercise.json", { cache: "no-store" });
}

async function loadAppSheetIfAvailable(showMessage) {
  try {
    const imported = await PPSupabaseBridgeReplacement.getAppState();
    await applyImported(imported, {
      preserveLocalPlanning: true,
      preferRemotePlanning: true,
      confirmStaleLocalRefresh: confirmLatestModificationRefresh,
    });
    appSheetAvailable = true;
    // Lo que se cambio antes de que el puente estuviera listo se perdio (ver
    // queueAppSheetSave). Aqui se recupera: se guardan los ambitos que quedaron
    // marcados, no un "plan" por omision, para no perder el metodo correcto.
    appSheetFlushPendingScopes();
    if (showMessage) showToast(`Hoja app cargada: ${state.operations.length} operaciones`);
    return true;
  } catch (error) {
    appSheetAvailable = false;
    if (showMessage) showToast(`No se pudo cargar hoja app: ${error.message}`);
    return false;
  }
}

async function fetchAppSheetText() {
  const response = await fetch(APP_SHEET_API, { cache: "no-store" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}

function planningDraftContentKey(draft) {
  const operationsKey = Array.isArray(draft?.operations)
    ? draft.operations.map((op) => JSON.stringify([
        String(op?.ot || "").trim().toUpperCase(),
        Number(op?.secuencia || 0),
        String(op?.ct || "").trim().toUpperCase(),
        String(op?.operador || "").trim().toUpperCase(),
        String(op?.maquina || "").trim().toUpperCase(),
        String(op?.estatus || "").trim().toUpperCase(),
        String(op?.planStatus || "").trim().toUpperCase(),
        Boolean(op?.locked === true || String(op?.locked || "").toUpperCase() === "TRUE"),
        String(op?.fechaInicio || ""),
        String(op?.horaInicio || ""),
        String(op?.fechaFin || ""),
        String(op?.horaFin || ""),
      ])).sort()
    : [];
  return JSON.stringify({
    planStart: String(draft?.planStart || ""),
    selectedOts: (draft?.selectedOts || []).map((ot) => String(ot || "").trim().toUpperCase()).sort(),
    lockedOts: (draft?.lockedOts || []).map((ot) => String(ot || "").trim().toUpperCase()).sort(),
    operationsKey,
  });
}

function planningDraftDiffers(localDraft, remoteDraft) {
  return planningDraftContentKey(localDraft) !== planningDraftContentKey(remoteDraft);
}

function sameOtMembership(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right)) return false;
  const leftKeys = uniq(left.map(materialOtKey).filter(Boolean));
  const rightKeys = uniq(right.map(materialOtKey).filter(Boolean));
  if (leftKeys.length !== rightKeys.length) return false;
  const rightSet = new Set(rightKeys);
  return leftKeys.every((key) => rightSet.has(key));
}

function hasPlanningContent(draft) {
  return (Array.isArray(draft?.operations) && draft.operations.length > 0)
    || (Array.isArray(draft?.selectedOts) && draft.selectedOts.length > 0);
}

async function confirmLatestModificationRefresh(localDraft, remoteDraft) {
  if (!hasPlanningContent(localDraft) || !planningDraftDiffers(localDraft, remoteDraft)) return true;
  const accepted = await openPlanningDialog({
    title: "Actualizar a la ultima modificacion",
    summary: "Esta no es la ultima modificacion guardada.",
    body: "<p>La hoja App tiene una version mas reciente distinta a tu borrador local.</p><p>Quieres actualizar a la ultima modificacion y refrescar con lo ultimo guardado?</p>",
    confirmLabel: "Si, actualizar",
    cancelVisible: true,
  });
  if (Boolean(accepted)) {
    showToast("Se refresco con la ultima modificacion guardada.");
    return true;
  }
  showToast("Se conservo tu borrador local; guarda para publicarlo.");
  return false;
}

async function applyImported(imported, options = {}) {
  const locallyRemovedDraftOts = [...(state._locallyRemovedDraftOts || [])];
  const backlogDatasetChanged = Array.isArray(imported.operations)
    || Array.isArray(imported.materials)
    || Array.isArray(imported.workOrders);
  const currentScheduleAtMs = Date.parse((state.lastSchedule && state.lastSchedule.generatedAt) || "") || 0;
  const importedScheduleAtMs = Date.parse((imported && imported.lastSchedule && imported.lastSchedule.generatedAt) || "") || 0;
  // FIX 2026-10-05 (RULE-PLAN-015): el reloj de la IMPORTACION ya NO tiene que ser > 0.
  // MEDIDO 2026-10-05 en produccion: el payload del arranque se pide mientras
  // `app_state.last_schedule` es NULL, o sea `importedScheduleAtMs = 0`, y con la clausula de
  // antes la comparacion daba FALSA POR FALTA DE DATO, no por antiguedad: la importacion de
  // fondo se llevaba `operations`, `planStart`, `loadWeekStart`, `reportWeekStart`, `selectedOts`
  // y `lockedOts` del espejo, y el plan que RULE-PLAN-015 acababa de restaurar se perdia.
  // Un reloj en cero no es "mas viejo", es "el servidor no trae plan" (RULE-PLAN-012: un estado
  // con `generatedAt` mas viejo no pisa uno mas nuevo; el que no tiene reloj, menos aun).
  // LO QUE ESTO DEJA DE HACER, DICHO: mientras el servidor no traiga reloj, un plan en memoria
  // mas nuevo bloquea el reemplazo de `state.operations` COMPLETO, no solo sus fechas, asi que
  // en esa ventana tampoco entran por esta via los deltas de la ingesta. Dura lo que el NULL: en
  // cuanto el rescate o un guardado escriben `app_state.last_schedule`, los dos relojes existen y
  // esto vuelve a ser exactamente la comparacion de siempre.
  const importedIsStaleSchedule = currentScheduleAtMs > 0 && currentScheduleAtMs > importedScheduleAtMs;
  const preserveLocalPlanning = options.preserveLocalPlanning === true;
  const preservedLocalPlanning = preserveLocalPlanning ? captureLocalPlanningState() : null;
  const localCapabilityConfigEdited = state._locallyEditedCapabilityConfig === true;
  const preservedLocalCapabilityConfig = localCapabilityConfigEdited ? captureLocalCapabilityConfig() : null;
  const localOperationsBeforeImport = state.operations;
  const detectedNetSuiteAlerts = options.detectNetSuiteChanges
    ? detectNetSuiteOtChanges(state, imported, { detectedAt: new Date().toISOString() })
    : null;
  if (Array.isArray(imported.operations) && !importedIsStaleSchedule) {
    state.operations = preserveImportedOperationPrices(localOperationsBeforeImport, imported.operations);
    compactOperationLogs(state.operations);
  }
  const importedSyncedMap = imported.operationsSyncedAt && typeof imported.operationsSyncedAt === "object" &&
    Object.keys(imported.operationsSyncedAt).length ? imported.operationsSyncedAt : null;
  state.operationsSyncedAt = { ...(state.operationsSyncedAt || {}), ...(importedSyncedMap || {}) };
  if (Array.isArray(imported.operations) && imported.syncedAt && !importedSyncedMap) {
    for (const operation of state.operations) {
      const key = materialOtKey(operation?.ot);
      if (key) state.operationsSyncedAt[key] = imported.syncedAt;
    }
  }
  if (imported.operationPlanStatuses) {
    state.operationPlanStatuses = mergeImportedPlanStatuses(state.operationPlanStatuses, normalizeOperationPlanStatuses(imported.operationPlanStatuses));
    if (typeof planStateMutationVersion !== "undefined") planStateMutationVersion += 1;
  }
  if (imported.publishedPlanStatuses) {
    state.publishedPlanStatuses = mergeImportedPublishedPlanStatuses(state.publishedPlanStatuses, normalizePublishedPlanStatuses(imported.publishedPlanStatuses));
  }
  if (Number.isFinite(Number(imported.schemaVersion))) state.schemaVersion = Number(imported.schemaVersion);
  if (Number.isFinite(Number(imported.revision))) state.revision = Number(imported.revision);
  if (imported.operators) state.operators = imported.operators;
  if (imported.operatorProfiles) state.operatorProfiles = imported.operatorProfiles;
  if (imported.otConfigurations) state.otConfigurations = imported.otConfigurations;
  if (imported.articleConfigurations) state.articleConfigurations = imported.articleConfigurations;
  // MEDIDO 2026-10-31 (reporte Faltantes): items, inventory y salesOrders llegan mapeados
  // desde readCatalogs. El reporte los necesita para el cálculo de faltantes.
  if (Array.isArray(imported.items)) state.items = imported.items;
  if (Array.isArray(imported.inventory)) state.inventory = imported.inventory;
  if (Array.isArray(imported.salesOrders)) state.salesOrders = imported.salesOrders;
  // MEDIDO 2026-10-30: los precios de venta de TODAS las OTs (abiertas y cerradas) por articulo.
  // El lector los expone como `workOrderSalePrices` (supabase-reader.js, salePricesByArticle).
  // `articleConfigurations` solo trae las filas del catalogo; este mapa trae ademas los precios
  // de los articulos cuyas OTs ya se cerraron, para que persistReferencePricesFromSync los
  // copie al catalogo y la columna "Ultimo precio de venta (sync)" no diga "sin precio"
  // cuando el precio de verdad existe en work_orders.
  if (imported.workOrderSalePrices && typeof imported.workOrderSalePrices === "object") {
    state.workOrderSalePrices = imported.workOrderSalePrices;
  }
  if (imported.preparedPlanningByOt) state.preparedPlanningByOt = imported.preparedPlanningByOt;
  if (imported.cts) state.cts = imported.cts;
  if (imported.plant) state.plant = imported.plant;
  if (Array.isArray(imported.operationCatalog)) state.operationCatalog = imported.operationCatalog;
  if (typeof imported.operationCatalogWarning === "string") state.operationCatalogWarning = imported.operationCatalogWarning;
  if (Array.isArray(imported.syncWarnings)) state.syncWarnings = imported.syncWarnings;
  if (Array.isArray(imported.configuredCapabilities)) state.configuredCapabilities = imported.configuredCapabilities;
  if (imported.customCapabilities) state.customCapabilities = imported.customCapabilities;
  if (imported.hiddenCapabilities) state.hiddenCapabilities = imported.hiddenCapabilities;
  if (Array.isArray(imported.excludedCapabilities)) state.excludedCapabilities = normalizeCapabilityKeys(imported.excludedCapabilities);
  else if (!preserveLocalPlanning) state.excludedCapabilities = [];
  if (imported.capacityModes) state.capacityModes = imported.capacityModes;
  if (imported.matrix) state.matrix = imported.matrix;
  // La rejilla COMPLETA (marcada y sin marcar), el UNIVERSO de parejas que el escritor
  // necesita para poder mandar un false. MEDIDO 2026-10-06: el lector ya la traia
  // (supabase-reader.js:1538) y clavesLeidas ya la usaba para calcular las claves, pero
  // AQUI faltaba el mapeo: el escritor veia state.matrixFull undefined, mapeaba 0 filas
  // y las claves leidas salian enteras como "filas que el navegador ya no tiene".
  // `Array.isArray` y no un simple `if`: un puente que no trae la rejilla
  // (PP_buildState_ no la incluye) tiene que dejar la que hay, no borrarla con undefined.
  if (Array.isArray(imported.matrixFull)) state.matrixFull = imported.matrixFull;
  if (imported.operatorPerformance) state.operatorPerformance = imported.operatorPerformance;
  if (imported.ganttView) state.ganttView = imported.ganttView;
  if (Number.isFinite(Number(imported.ganttDayWidth))) state.ganttDayWidth = Number(imported.ganttDayWidth);
  if (imported.selectedOperationId) state.selectedOperationId = imported.selectedOperationId;
  if (Number.isFinite(imported.capacityMinutes)) state.capacityMinutes = imported.capacityMinutes;
  if (imported.planStart && !importedIsStaleSchedule) state.planStart = imported.planStart;
  if (Number.isFinite(Number(imported.horizonDays))) state.horizonDays = Number(imported.horizonDays);
  if (imported.loadWeekStart && !importedIsStaleSchedule) state.loadWeekStart = imported.loadWeekStart;
  if (imported.reportWeekStart && !importedIsStaleSchedule) state.reportWeekStart = imported.reportWeekStart;
  if (Array.isArray(imported.selectedOts) && !importedIsStaleSchedule) {
    // RULE-ORD-001: el orden de la cola es una decision local de la persona. El remoto
    // trae la MISMA membresia en otro orden (p. ej. una lectura anterior), y si se asigna
    // tal cual el sync reordena Planeado/No planeado en pantalla sin que nadie lo moviera.
    // Misma membresia => se conserva el orden local; si el remoto trae altas/bajas, manda
    // su orden para que entren donde el servidor las tiene.
    const localQueueOrder = preservedLocalPlanning && Array.isArray(preservedLocalPlanning.selectedOts)
      ? preservedLocalPlanning.selectedOts
      : null;
    state.selectedOts = localQueueOrder && sameOtMembership(localQueueOrder, imported.selectedOts)
      ? [...localQueueOrder]
      : imported.selectedOts;
  }
  if (Array.isArray(imported.lockedOts) && !importedIsStaleSchedule) state.lockedOts = imported.lockedOts;
  if (Array.isArray(imported.expandedOts) && !importedIsStaleSchedule) state.expandedOts = imported.expandedOts;
  if (imported.workSchedule) state.workSchedule = imported.workSchedule;
  if (imported.dailyBreaks) state.dailyBreaks = imported.dailyBreaks;
  if (imported.settings) state.settings = imported.settings;
  if (imported.operationRules) state.operationRules = imported.operationRules;
  if (Array.isArray(imported.machines)) state.machines = imported.machines;
  if (Array.isArray(imported.toolCatalog)) state.toolCatalog = imported.toolCatalog;
  if (Array.isArray(imported.toolHistory)) state.toolHistory = imported.toolHistory;
  if (Array.isArray(imported.materials)) state.materials = imported.materials;
  if (Array.isArray(imported.calendarExceptions)) state.calendarExceptions = imported.calendarExceptions;
  if (Array.isArray(imported.subcontracts)) state.subcontracts = imported.subcontracts;
  if (Array.isArray(imported.netSuiteChangeAlerts)) state.netSuiteChangeAlerts = imported.netSuiteChangeAlerts;
  if (imported.lastSchedule && !importedIsStaleSchedule) state.lastSchedule = imported.lastSchedule;
  if (preservedLocalPlanning) {
    const remotePlanning = captureLocalPlanningState();
    const coherentLocal = window.PlanningWorkflowCore.isCoherentDraft(preservedLocalPlanning);
    const coherentRemote = window.PlanningWorkflowCore.isCoherentDraft(remotePlanning);
    const newest = window.PlanningWorkflowCore.selectNewestCoherentDraft(preservedLocalPlanning, remotePlanning);
    const differs = planningDraftDiffers(preservedLocalPlanning, remotePlanning);
    const remoteIsLastModification = coherentRemote && (newest === remotePlanning || !coherentLocal);
    let chosen;
    if (options.preferRemotePlanning) {
      if (typeof options.confirmStaleLocalRefresh === "function"
        && remoteIsLastModification
        && differs
        && hasPlanningContent(preservedLocalPlanning)) {
        const refresh = await options.confirmStaleLocalRefresh({
          local: preservedLocalPlanning,
          remote: remotePlanning,
        });
        chosen = refresh ? remotePlanning : preservedLocalPlanning;
      } else {
        chosen = remoteIsLastModification || !coherentLocal ? remotePlanning : preservedLocalPlanning;
      }
    } else {
      chosen = newest || preservedLocalPlanning;
    }
    restoreLocalPlanningState(chosen || preservedLocalPlanning);
    state.operations = preserveImportedOperationPrices(preservedLocalPlanning.operations, state.operations);
  }
  // EL ORDEN IMPORTA, Y ES LO UNICO QUE CAMBIA RESPECTO AL ORDEN ANTERIOR. Las marcas se
  // restauran ANTES de reemplazar la lista de OTs, porque el reemplazo necesita saber cuales
  // estan marcadas para conservarles la ficha. Con el orden viejo (OTs primero, marcas despues)
  // el efecto medido fue que la OT sobrevivia a la recarga SIN FICHA: selectedOts la
  // conservaba por la marca, workOrders no, y una OT sin ficha no tiene cantidad, ni estatus, ni
  // fecha.
  if (imported.unconfirmedWorkOrders && typeof imported.unconfirmedWorkOrders === "object") {
    // Union por folio, y si una OT esta en los dos lados gana la marca MAS VIEJA: la mas vieja
    // es la que lleva mas sincronizaciones fallidas encima, y un misses mas alto significa que
    // el proximo sync tiene mas pruebas de que esa OT no vino por casualidad. Ante empate de
    // fecha gana la local, que es la de la sesion viva. La marca no se "descarta" nunca aqui:
    // la resuelve el reconciliador del proximo sync, con evidencia de NetSuite, no con una
    // carga de estado.
    state.unconfirmedWorkOrders = mergeUnconfirmedWorkOrderMarks(
      state.unconfirmedWorkOrders,
      imported.unconfirmedWorkOrders,
    );
  }
  if (imported.closedWorkOrderSummaries && typeof imported.closedWorkOrderSummaries === "object") {
    state.closedWorkOrderSummaries = mergeClosedWorkOrderSummaries(state.closedWorkOrderSummaries, imported.closedWorkOrderSummaries);
  }
  if (Array.isArray(imported.workOrders)) {
    const localWorkOrdersByOt = new Map(
      (state.workOrders || []).map((item) => [materialOtKey(item?.ot), item]),
    );
    const importadas = normalizeWorkOrders(imported.workOrders).map((item) =>
      mergeWorkOrderLocalOverrides(localWorkOrdersByOt.get(materialOtKey(item.ot)), item));
    // LA FICHA DE UNA OT MARCADA TAMBIEN SE CONSERVA. Es el mismo estandar que la marca y con la
    // misma justificacion: si la ausencia de la OT no tiene evidencia de cierre, no hay motivo
    // para tirarle tambien la ficha. Medido el 2026-09-26 el efecto de no hacerlo: la OT
    // sobrevivia a la recarga en la cola (por la marca) pero SIN FICHA, o sea sin cantidad, sin
    // estatus y sin fecha; y jobStatusForOt sobre una OT sin ficha devuelve "PLAN", o sea
    // ABIERTA por defecto. La app la presenta como abierta una OT de la que no sabe nada, que
    // es peor que no tenerla: la persona la ve en la cola y no tiene forma de saber que le falta
    // el dato. Y reconcileActiveWorkOrders no la puede recuperar despues, porque arma
    // currentByOt desde state.workOrders, que ya no la tiene.
    const porOt = new Set(importadas.map((item) => materialOtKey(item?.ot)));
    const fichasDeMarcadas = [];
    for (const [key, item] of localWorkOrdersByOt) {
      if (!key || porOt.has(key)) continue;
      if (!state.unconfirmedWorkOrders || !state.unconfirmedWorkOrders[key]) continue;
      if (!item || !item.ot) continue;
      fichasDeMarcadas.push({ ...item });
    }
    state.workOrders = importadas.concat(fichasDeMarcadas);
  }
  invalidateGanttCache();
  invalidateCurrentPlanOperationsCache();
  if (backlogDatasetChanged) resetBacklogWindow();
  normalizeState();
  applyLocalDraftRemovalTombstones(locallyRemovedDraftOts);
  if (preservedLocalCapabilityConfig) restoreLocalCapabilityConfig(preservedLocalCapabilityConfig);
}

/**
 * CAMPOS QUE applyImported NO SABE MAPEAR. Son los que el lector de Supabase si
 * trae (supabase-reader.js, mapAppState y mapOtTypes) y que no estan en la lista
 * de `if (imported.X) state.X = ...` de arriba. Se listan aqui, y no dentro de
 * applyImported, porque no son parte de un "import" de la pagina: son metadatos de
 * la fila unica de app_state y el catalogo de tipos de OT.
 *
 *   savedAt/syncedAt  la hora del ultimo guardado y de la ultima sincronizacion.
 *                      Sin esto, la pagina no puede decir cuando se guardo.
 *   reportFilters     el filtro con el que la persona abrio la ultima vez el
 *                      informe (PERSONALIZAR). Sin esto, cada recarga lo pierde.
 *   otTypes           el catalogo de tipos de OT. applyImported no lo mapea, y
 *                      normalizeState (app.js:1411) lo rellena con los valores de
 *                      muestra si llega vacio: o sea que sin ponerlo aqui, leer de
 *                      Supabase devolveria la pagina a los tipos de ejemplo.
 */
/* PP-APPLY-DESDE-SUPABASE:INICIO */
const CAMPOS_SIN_MAPEO = ["savedAt", "syncedAt", "reportFilters", "otTypes"];

// RULE-SUP-068: LA SENAL DE "LA COLA SE LEYO BIEN". La puerta de arriba (abajo, la
// funcion) la enciende cuando la entrada trae `selectedOts` como lista, que es
// EXACTAMENTE lo que el lector solo produce cuando la lectura salio: si fallo,
// siSePudoLeer devuelve undefined (supabase-reader.js:1457-1463, "UNA TABLA QUE NO
// SE PUDO LEER NO ES UNA TABLA VACIA") y el apply ni siquiera pone la clave (test
// "undefined NO se pasa" de tests/supabase-catalog-apply.test.mjs). La bandera
// certifica "la cola se leyo sin fallo, vacia o con OTs"; que ademas este VACIA la
// comprueba quien guarda. En `let` de modulo y no en `state`: es memoria de sesion
// de ESTA pagina — no viaja a Supabase ni se persiste en localStorage. Consumidor:
// guardarPlanEnSupabase, para no gritar el aviso del freno cuando el vacio esta
// probado (cola en cero + esta senal, o los tombstones de RULE-SUP-066). El freno
// en si no se toca: sin la senal, sigue frenando y sigue avisando.
let colaLeidaSinFallo = false;

// RULE-SUP-069: LA PUERTA DE LA PRIMERA LECTURA. NADIE GUARDA ESTADO QUE NO LEYO.
//
// MEDIDO 2026-10-08 (usuario, en produccion, con RULE-SUP-066/067/068 ya desplegadas): el
// aviso residual del arranque seguia saliendo, y el diagnostico en vivo mostro por que. El
// guardado que disparaba el arranque (el sync, las confirmaciones, los precios) corria
// ANTES de que la lectura de Supabase terminara de aplicar, asi que subia el estado local
// de la pagina (selected_ots viejo de localStorage) por encima de lo que la base tenia:
// ademas del aviso falso, un guardado asi BORRA y REESCRIBE la cola con estado obsoleto y
// puede resucitar OTs que ya se habian retirado. El freno (RULE-SUP-062) y el filtro del
// aviso (RULE-SUP-068) tratan el sintoma; esto apaga la causa.
//
// COMO. Esta compuerta se abre cuando ha concluido el primer intento de lectura, sea
// aplicando o fallando, y `guardarPlanEnSupabase` espera por ella antes de escribir: los
// guardados que se disparan durante el arranque no se pierden ni fallan, se DIFIEREN —
// esperan unos segundos y despues escriben con el estado YA LEIDO, o con el estado local
// de siempre si la lectura fallo (ahi el freno conserva su aviso). No es memoria de sesion
// como colaLeidaSinFallo: es una compuerta de una sola vez, y vive aqui porque es parte
// del contrato de la puerta el estado que viene de Supabase.
//
// QUIEN LA ABRE. (1) aplicarEstadoDesdeSupabase, al terminar de aplicar: la senal fuerte.
// (2) El `finally` del primer intento de lectura (supabase-catalog-apply.js), porque si la
// lectura falla, no hay sesion o el modulo de boot no esta, la via (1) no corre y los
// guardados esperarian para siempre. Sin app.js (pagina de skills) el modulo no encuentra
// el abridor y no hace nada. Sin el modulo de aplicacion en el build, `esperar` no bloquea
// (nadie va a leer) y el comportamiento es el de siempre, con el freno intacto.
let primeraLecturaConcluida = false;
let resolverPrimeraLectura = () => {};
const primeraLecturaDeSupabase = new Promise((resolver) => { resolverPrimeraLectura = resolver; });

function concluirPrimeraLecturaDeSupabase() {
  if (primeraLecturaConcluida) return false;
  primeraLecturaConcluida = true;
  resolverPrimeraLectura();
  return true;
}

function esperarPrimeraLecturaDeSupabase() {
  if (primeraLecturaConcluida) return Promise.resolve();
  if (typeof PPCatalogApply === "undefined") return Promise.resolve();
  return primeraLecturaDeSupabase;
}

/**
 * LA PUERTA DE ENTRADA DEL ESTADO QUE VIENE DE SUPABASE. Un solo lugar por donde
 * el arranque de Supabase entra a la pagina, y lo mete por applyImported.
 *
 * POR QUE HACE FALTA UNA PUERTA Y NO ESCRIBIR `state` DESDE AFUERA. `state` es un
 * `let` de primer nivel (app.js:504), o sea que vive en el entorno LEXICO global y
 * NO es una propiedad de window: desde un modulo aparte, `window.state` es
 * `undefined` y `window.state = ...` crearia un objeto que nadie mas mira. Se
 * comprobo MEDIDO 2026-09-29 con este arranque: los catalogos se escribian en un
 * objeto fantasma y la pagina seguia mostrando los valores de muestra.
 *
 * POR QUE ESTA Y NO UN `Object.assign` encima. applyImported es la funcion que ya
 * sabe reconciliar (marcas de OT quitadas, ficha de las OT marcadas, precios,
 * normalizacion). Por aqui se le pasa TODO lo leido, catalogs y plan juntos, y el
 * orden queda en un sitio.
 *
 * `preserveLocalPlanning: false`, Y POR QUE. Con `true`, applyImported captura el
 * borrador local (localStorage) y al final elige entre ese y el remoto con
 * selectNewestCoherentDraft: con Supabase como fuente, el borrador de otra
 * pestaña podria ganarle a la base y la pagina ensenaria un plan que la base no
 * tiene. Con `false` lo que llega se aplica y punto. `preferRemotePlanning` se
 * deja puesto por si alguien lo vuelve a activar: solo tiene efecto cuando
 * preserveLocalPlanning es true.
 *
 * `excludedCapabilities` NO se inventa: el lector no la trae (no hay tabla), y
 * applyImported, con preserveLocalPlanning en false, la pondria a `[]` (la linea
 * que esta justo despues del bloque `hiddenCapabilities`). Se pasa la que hay para
 * que la lectura de Supabase no borre una decision de la persona.
 *
 * Devuelve las claves que de verdad seapplied, para que quien llama lo diga.
 */
async function aplicarEstadoDesdeSupabase(imported) {
  const entrada = imported && typeof imported === "object" ? Object.assign({}, imported) : {};
  if (entrada.excludedCapabilities === undefined) entrada.excludedCapabilities = state.excludedCapabilities;
  const aplicadas = Object.keys(entrada).filter((clave) => entrada[clave] !== undefined);
  // LO QUE LA BASE TENIA, NO LO QUE LA PAGINA ACABE APLICANDO. Es la referencia contra la que
  // `guardarPlanEnSupabase` comprueba que la cola no se encoja sin un retiro de una persona
  // (RULE-OT-058, medido 2026-12-03). Se toma de la lectura y ANTES del apply: si se tomara
  // despues, una importacion que trajera una lista mas corta quedaria autorizada por si misma.
  if (Array.isArray(entrada.selectedOts)) {
    state.__colaLeidaEnSupabase = entrada.selectedOts.map((ot) => String(ot || "").trim()).filter(Boolean);
  }
  await applyImported(entrada, { preserveLocalPlanning: false, preferRemotePlanning: true });
  // RULE-SUP-068: solo puede encenderse AQUI, dentro de la puerta y tras aplicar:
  // la entrada trajo selectedOts como lista (lectura OK: el fallo llega como
  // undefined y la clave ni se pone) y la reconciliacion no tiro. Si la lectura
  // fallo, la bandera queda como estaba — apagada en el arranque — y ahi el freno
  // del escritor conserva su aviso completo (RULE-SUP-021).
  if (Array.isArray(entrada.selectedOts)) colaLeidaSinFallo = true;
  for (const clave of CAMPOS_SIN_MAPEO) {
    if (entrada[clave] !== undefined) state[clave] = entrada[clave];
  }
  render({ save: false });
  // Clasificacion de articulos y tablero semanal COMP P2: se leen aparte del estado
  // del plan (igual que el forecast) y la primera apertura del dia corre la revision
  // diaria de existencia, el rollover de semana y el recorte por demanda. Si la
  // cache ya estaba cargada, el estado nuevo puede haber bajado la demanda: se
  // reprocesa sin releer las tablas para aplicar el recorte correspondiente.
  if (typeof faltanteSemanalCache !== "undefined" && faltanteSemanalCache.cargado
    && typeof faltanteSemanalReprocesar === "function") void faltanteSemanalReprocesar();
  else if (typeof cargarFaltanteSemanal === "function") void cargarFaltanteSemanal(false);
  // RULE-SUP-069: la lectura aplico — se abre la compuerta de los guardados de arranque
  // para que de aqui en adelante escriban con ESTE estado y no con el local previo. Se
  // abre DESPUES de aplicar y de los campos sin mapeo: un guardado que despierta con la
  // compuerta tiene que ver el estado ya reconciliado, no a medias. Si applyImported
  // tira, esta linea no corre y el `finally` del primer intento (supabase-catalog-apply.js)
  // abre la compuerta igual.
  concluirPrimeraLecturaDeSupabase();
  return { aplicado: true, claves: aplicadas };
}
/* PP-APPLY-DESDE-SUPABASE:FIN */

function applyLocalDraftRemovalTombstones(ots) {
  const removed = [...new Set((ots || []).map(materialOtKey).filter(Boolean))];
  if (!removed.length) return 0;
  const before = new Set((state.selectedOts || []).map(materialOtKey).filter(Boolean));
  for (const ot of removed) {
    Object.assign(state, window.PlanningWorkflowCore.removeOtFromDraft(state, ot));
  }
  state._locallyRemovedDraftOts = removed;
  invalidateCurrentPlanOperationsCache();
  return removed.filter((ot) => before.has(ot)).length;
}

function rememberDraftRemovedOts(ots) {
  state._locallyRemovedDraftOts = [...new Set([
    ...(state._locallyRemovedDraftOts || []),
    ...(ots || []),
  ].map(materialOtKey).filter(Boolean))];
}

function forgetDraftRemovedOt(ot) {
  const key = materialOtKey(ot);
  if (!key || !Array.isArray(state._locallyRemovedDraftOts)) return;
  state._locallyRemovedDraftOts = state._locallyRemovedDraftOts.filter((item) => materialOtKey(item) !== key);
  if (!state._locallyRemovedDraftOts.length) delete state._locallyRemovedDraftOts;
}

function captureLocalPlanningState() {
  const keys = [
    "revision",
    "savedAt",
    "operations",
    "workOrders",
    "operators",
    "operatorProfiles",
    "operatorPerformance",
    "operatorCapacity",
    "cts",
    "configuredCapabilities",
    "customCapabilities",
    "hiddenCapabilities",
    "excludedCapabilities",
    "capacityModes",
    "matrix",
    "operationRules",
    "otConfigurations",
    "articleConfigurations",
    "selectedOts",
    "lockedOts",
    "expandedOts",
    "selectedOperationId",
    "selectedDetailOt",
    "machineToolHistory",
    "calendarExceptions",
    "subcontracts",
    "otTypes",
    "operationPlanStatuses",
    "publishedPlanStatuses",
    "preparedPlanningByOt",
    "workSchedule",
    "dailyBreaks",
    "settings",
    "planStart",
    "horizonDays",
    "loadWeekStart",
    "reportWeekStart",
    "reportFilters",
    "lastSchedule",
    "ganttView",
    "ganttDayWidth",
    "capacityMinutes",
    "draftVersionId",
    "activePublishedVersionId",
    "publishedVersions",
  ];
  return keys.reduce((out, key) => {
    // El guard es hasOwnProperty y NO solo valor: una clave puede existir como
    // propiedad propia con valor undefined (ver el MEDIDO en deepClone), y en
    // ese caso no hay nada que capturar ni restaurar.
    if (Object.prototype.hasOwnProperty.call(state, key) && state[key] !== undefined) out[key] = deepClone(state[key]);
    return out;
  }, {});
}

function restoreLocalPlanningState(snapshot) {
  for (const [key, value] of Object.entries(snapshot || {})) {
    state[key] = deepClone(value);
  }
}

function importJson(text) {
  const parsed = JSON.parse(text);
  const operations = Array.isArray(parsed) ? parsed : parsed.operations;
  if (!Array.isArray(operations)) throw new Error("JSON sin operations");
  return {
    operations: operations.map((op, index) => normalizeOperation(op, index)),
    operators: Array.isArray(parsed.operators) ? parsed.operators : null,
    operatorProfiles: parsed.operatorProfiles && typeof parsed.operatorProfiles === "object" ? parsed.operatorProfiles : null,
    otConfigurations: parsed.otConfigurations && typeof parsed.otConfigurations === "object" ? parsed.otConfigurations : null,
    articleConfigurations: parsed.articleConfigurations && typeof parsed.articleConfigurations === "object" ? parsed.articleConfigurations : null,
    cts: Array.isArray(parsed.cts) ? parsed.cts : null,
    plant: parsed.plant || null,
    operationCatalog: Array.isArray(parsed.operationCatalog) ? parsed.operationCatalog : null,
    operationCatalogWarning: typeof parsed.operationCatalogWarning === "string" ? parsed.operationCatalogWarning : undefined,
    configuredCapabilities: Array.isArray(parsed.configuredCapabilities) ? parsed.configuredCapabilities : null,
    customCapabilities: Array.isArray(parsed.customCapabilities) ? parsed.customCapabilities : null,
    hiddenCapabilities: Array.isArray(parsed.hiddenCapabilities) ? parsed.hiddenCapabilities : null,
    excludedCapabilities: Array.isArray(parsed.excludedCapabilities) ? normalizeCapabilityKeys(parsed.excludedCapabilities) : [],
    capacityModes: parsed.capacityModes,
    matrix: parsed.matrix,
    operatorPerformance: parsed.operatorPerformance,
    ganttView: parsed.ganttView,
    ganttDayWidth: Number(parsed.ganttDayWidth),
    selectedOperationId: parsed.selectedOperationId,
    capacityMinutes: Number(parsed.capacityMinutes),
    schemaVersion: Number(parsed.schemaVersion),
    revision: Number(parsed.revision),
    planStart: parsed.planStart,
    horizonDays: Number(parsed.horizonDays),
    loadWeekStart: parsed.loadWeekStart,
    reportWeekStart: parsed.reportWeekStart,
    selectedOts: Array.isArray(parsed.selectedOts) ? parsed.selectedOts : null,
    lockedOts: Array.isArray(parsed.lockedOts) ? parsed.lockedOts : null,
    expandedOts: Array.isArray(parsed.expandedOts) ? parsed.expandedOts : null,
    workSchedule: parsed.workSchedule,
    dailyBreaks: parsed.dailyBreaks,
    settings: parsed.settings,
    operationRules: parsed.operationRules,
    machines: Array.isArray(parsed.machines) ? parsed.machines : null,
    toolCatalog: Array.isArray(parsed.toolCatalog) ? parsed.toolCatalog : null,
    machineToolHistory: Array.isArray(parsed.machineToolHistory) ? parsed.machineToolHistory : null,
    workOrders: Array.isArray(parsed.workOrders) ? parsed.workOrders : null,
    materials: Array.isArray(parsed.materials) ? parsed.materials : null,
    calendarExceptions: Array.isArray(parsed.calendarExceptions) ? parsed.calendarExceptions : null,
    subcontracts: Array.isArray(parsed.subcontracts) ? parsed.subcontracts : null,
    netSuiteChangeAlerts: Array.isArray(parsed.netSuiteChangeAlerts) ? parsed.netSuiteChangeAlerts : null,
    operationPlanStatuses: parsed.operationPlanStatuses,
    publishedPlanStatuses: parsed.publishedPlanStatuses,
    lastSchedule: parsed.lastSchedule,
  };
}

function importCsv(text) {
  const rows = parseCsv(text);
  if (rows.length < 2) throw new Error("CSV sin filas");
  const headers = rows[0].map(normalizeHeader);
  const operations = rows.slice(1).filter((row) => row.some(Boolean)).map((row, index) => {
    const op = {};
    headers.forEach((header, col) => {
      const field = FIELD_MAP[header];
      if (field) op[field] = row[col] || "";
    });
    return normalizeOperation(op, index);
  });
  return { operations };
}

async function exportCsv() {
  const sourceId = els.exportSnapshotSelect ? els.exportSnapshotSelect.value : "draft";
  const operations = await exportSourceOperations(sourceId);
  const generatedAt = lastScheduleGeneratedAt(sourceId);
  const rows = [PLAN_HEADERS, ...operations.map((op) => operationToRow(op, generatedAt))];
  const csv = rows.map((row) => row.map(csvCell).join(",")).join("\r\n");
  // BOM UTF-8 (\\uFEFF): sin el, Excel en Windows abre el CSV con cp1252 y los
  // acentos (INSPECCION, LIBERACION, EXPANSION) se ven como caracteres raros.
  downloadBlob("\uFEFF" + csv, "plan-produccion.csv", "text/csv;charset=utf-8");
}

const XLSX_BACKLOG_HEADERS = ["OT", "Articulo", "Descripcion", "Cantidad", "Fecha entrega"];
const XLSX_QUEUE_HEADERS = ["OT", "Articulo", "Descripcion", "Cantidad", "Fecha entrega", "Maquina", "Herramental", "Tipo"];

function exportBacklogXlsx() {
  const query = els.searchInput.value.trim().toLowerCase();
  const statusFilter = els.statusFilter.value;
  const jobs = getPriorityJobs()
    .filter((job) => {
      return !job.closed && !isJobSelected(job.ot) && jobMatchesSearch(job, query) && matchesStatusFilter(job, statusFilter);
    });
  const rows = jobs.map((job) => [
    job.ot || "",
    job.parte || "SIN ARTICULO",
    job.descripcion || job.materialBase || "Sin descripcion",
    jobExportCantidad(job),
    normalizeOtDate(job.dueDate) || "",
  ]);
  const bytes = buildXlsxBytes(XLSX_BACKLOG_HEADERS, rows, "Backlog");
  downloadBlob(bytes, "backlog.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
}

const COLA_XLSX_HOJA = "Cola";
const COLA_XLSX_HOJA_CONTROL = "control";
const COLA_XLSX_SELLO = "plan-produccion-cola-sello-v1";

function planGenerandose() {
  return Boolean(els.scheduleBtn && els.scheduleBtn.classList.contains("is-running"));
}

// El candado que CUENTA es el que se VE: la tarjeta lo oculta cuando la OT esta programada
// (3049-3058). Decision del usuario 2026-12-03: una programada sin candado es libre para el
// archivo aunque siga en `lockedOts`. RULE-PLAN-017.
function bloqueadaVisibleCola(ot) {
  return isJobLocked(ot) && !isProgrammedJobStatus(jobStatusForOt(ot));
}

function colaBloqueadasVisibles() {
  return (Array.isArray(state.lockedOts) ? state.lockedOts : []).filter((ot) => bloqueadaVisibleCola(ot));
}

function filasSelloCola(total) {
  return [
    ["sello", COLA_XLSX_SELLO],
    ["revision", String(Number(state.revision || 0))],
    ["exportado", new Date().toISOString()],
    ["total", String(Number(total) || 0)],
    ["hoja", COLA_XLSX_HOJA],
  ];
}

async function exportQueueXlsx() {
  const boton = els.exportQueueXlsxBtn;
  if (boton && boton.disabled) return;
  if (planGenerandose()) return showToast("Esperá a que termine de generarse el plan", 9000);
  if (!Array.isArray(state.__colaLeidaEnSupabase)) {
    return showToast("La cola todavía no está sincronizada; esperá y volvé a intentar", 9000);
  }
  const libres = (state.selectedOts || []).filter((ot) => !bloqueadaVisibleCola(ot));
  if (!libres.length) return showToast("No hay OTs libres para exportar", 9000);
  if (boton) boton.disabled = true;
  try {
    const jobsByOt = new Map(getPriorityJobs().map((job) => [job.ot, job]));
    const filas = libres.map((ot, indice) => {
      const job = jobsByOt.get(ot);
      return [
        indice + 1,
        ot,
        job && job.parte ? job.parte : "SIN ARTICULO",
        job ? (job.descripcion || job.materialBase || "Sin descripcion") : "POR CONFIRMAR",
        job ? jobExportCantidad(job) : 0,
        job ? (normalizeOtDate(job.dueDate) || "") : "",
        job ? jobMaquinas(job) : "",
        job ? jobHerramentales(job) : "",
        job ? jobExportTipo(job) : "",
      ];
    });
    // Nombre de hoja valido a proposito: "/" esta prohibido en Excel y el nombre viejo
    // ("Planeado / Por planear") puede hacer que Excel repare el archivo al abrirlo.
    const bytes = buildMultiSheetXlsxBytes([
      { name: COLA_XLSX_HOJA, headers: ["Orden", ...XLSX_QUEUE_HEADERS], rows: filas },
      { name: COLA_XLSX_HOJA_CONTROL, hidden: true, headers: ["Campo", "Valor"], rows: filasSelloCola(libres.length) },
    ]);
    downloadBlob(bytes, "planeado-por-planear.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    const bloqueadas = (state.selectedOts || []).length - libres.length;
    showToast("Archivo exportado: " + libres.length + " OTs libres" + (bloqueadas ? " · " + bloqueadas + " bloqueadas no incluidas" : ""));
  } catch (error) {
    showToast("No se pudo exportar: " + (error && error.message ? error.message : error), 9000);
  } finally {
    if (boton) boton.disabled = false;
  }
}

function nombreHojaClave(nombre) {
  return String(nombre || "").trim().toLowerCase();
}

function leerSelloCola(hojas) {
  const control = (hojas || []).find((hoja) => nombreHojaClave(hoja.nombre) === COLA_XLSX_HOJA_CONTROL);
  if (!control) return { error: "Este archivo no salió del botón Exportar de esta página. Volvé a exportar." };
  const valores = {};
  (control.filas || []).forEach((fila) => {
    const clave = String(fila && fila[0] != null ? fila[0] : "").trim().toLowerCase();
    if (clave) valores[clave] = String(fila[1] == null ? "" : fila[1]).trim();
  });
  return {
    sello: valores.sello || "",
    revision: Number(valores.revision),
    exportado: valores.exportado || "",
    total: Number(valores.total),
    hoja: valores.hoja || "",
  };
}

function validarSelloCola(sello) {
  if (!sello || sello.error) return sello && sello.error ? sello.error : "El archivo no trae el sello de exportación. Volvé a exportar.";
  if (sello.sello !== COLA_XLSX_SELLO) return "Este archivo no salió del botón Exportar de esta página. Volvé a exportar.";
  if (!Number.isFinite(sello.revision)) return "El sello del archivo está incompleto. Volvé a exportar.";
  if (sello.revision !== Number(state.revision || 0)) {
    return "La cola cambió desde que exportaste (revisión " + sello.revision + " → " + Number(state.revision || 0) + "). Volvé a exportar.";
  }
  if (!Number.isFinite(sello.total)) return "El sello del archivo está incompleto. Volvé a exportar.";
  return "";
}

// "Orden" a secas NO cuenta como OT: la columna auxiliar se llama asi y elegirla dejaria
// el import leyendo numeros de orden como folios.
function encabezadoOt(celda) {
  return String(celda || "").trim().toUpperCase().replace(/\./g, "").replace(/\s+/g, " ");
}

function buscarColumnaOt(filas) {
  const alias = new Set(["OT", "ORDEN DE TRABAJO", "FOLIO", "ORDEN DE PRODUCCION"]);
  const limite = Math.min((filas || []).length, 15);
  for (let indice = 0; indice < limite; indice += 1) {
    const fila = filas[indice] || [];
    for (let columna = 0; columna < fila.length; columna += 1) {
      if (alias.has(encabezadoOt(fila[columna]))) return { fila: indice, columna };
    }
  }
  return null;
}

function hojaDeCola(libro, sello) {
  const hojas = (libro && libro.hojas) || [];
  const porNombre = hojas.find((hoja) => nombreHojaClave(hoja.nombre) === nombreHojaClave(sello && sello.hoja));
  if (porNombre) return porNombre;
  const otras = hojas.filter((hoja) => nombreHojaClave(hoja.nombre) !== COLA_XLSX_HOJA_CONTROL);
  return otras.find((hoja) => buscarColumnaOt(hoja.filas)) || otras[0] || null;
}

function htmlListaErrores(errores) {
  const visibles = (errores || []).slice(0, 30).map((error) => {
    const detalle = error.codigo === "DUPLICADA"
      ? "OT " + escapeHtml(error.ot) + " repetida (fila " + error.fila + ", ya estaba en la fila " + error.repetidaEn + ")"
      : error.codigo === "AJENA"
        ? "OT " + escapeHtml(error.ot) + " (fila " + error.fila + ") no está en la cola"
        : error.codigo === "FALTANTE"
          ? "Falta la OT " + escapeHtml(error.ot)
        : error.codigo === "COLA_DUPLICADA"
          ? "La cola tiene la OT " + escapeHtml(error.ot) + " repetida; corregila antes de importar"
          : error.codigo === "SIN_OTS"
            ? "El archivo no trae ninguna OT"
            : error.codigo === "COLA_VACIA"
              ? "La cola no tiene OTs"
              : error.ot ? "OT " + escapeHtml(error.ot) : "Error";
    return "<li>" + detalle + "</li>";
  });
  const resto = (errores || []).length > visibles.length ? "<li>y " + (errores.length - visibles.length) + " más</li>" : "";
  return "<ul>" + visibles.join("") + resto + "</ul>";
}

async function importQueueXlsx(archivo) {
  const boton = els.importQueueXlsxBtn;
  try {
    if (!archivo) return;
    if (planGenerandose()) return showToast("Esperá a que termine de generarse el plan", 9000);
    if (!window.PlanningXlsx || typeof window.PlanningXlsx.leerLibro !== "function") {
      return showToast("El lector de Excel no está disponible; recargá la página (Ctrl+Shift+R)", 9000);
    }
    if (archivo.size > (window.PlanningXlsx.LIMITES?.archivo || 10 * 1024 * 1024)) {
      return showToast("El archivo supera el máximo de 10 MB", 9000);
    }
    if (boton) boton.disabled = true;
    const libro = await window.PlanningXlsx.leerLibro(new Uint8Array(await archivo.arrayBuffer()));
    const sello = leerSelloCola(libro.hojas);
    const errorSello = validarSelloCola(sello);
    if (errorSello) return showToast(errorSello, 12000);
    const hoja = hojaDeCola(libro, sello);
    if (!hoja) return showToast("El archivo no tiene una hoja con la cola", 9000);
    const encontrado = buscarColumnaOt(hoja.filas);
    if (!encontrado) return showToast("No encuentro la columna OT en el archivo. Volvé a exportarlo.", 9000);
    const folios = [];
    let filasSinOt = 0;
    hoja.filas.slice(encontrado.fila + 1).forEach((fila, indice) => {
      const numeroFila = encontrado.fila + indice + 2;
      const filaSegura = Array.isArray(fila) ? fila : [];
      const ot = String(filaSegura[encontrado.columna] == null ? "" : filaSegura[encontrado.columna]).trim();
      const otrasConDatos = filaSegura.some((celda, columna) => columna !== encontrado.columna && String(celda == null ? "" : celda).trim());
      if (ot) folios.push({ ot, fila: numeroFila });
      else if (otrasConDatos) filasSinOt += 1;
    });
    if (filasSinOt) return showToast("Hay " + filasSinOt + " fila(s) con datos pero sin OT. Completalas o borralas.", 12000);
    if (!folios.length) return showToast("El archivo no trae ninguna OT", 9000);
    if (sello.total !== folios.length) {
      return showToast("El archivo está incompleto: el sello decía " + sello.total + " OTs y trae " + folios.length, 12000);
    }
    const bloqueadas = colaBloqueadasVisibles();
    const resultado = window.PlanningWorkflowCore?.validarOrdenColaImportado
      ? window.PlanningWorkflowCore.validarOrdenColaImportado(state.selectedOts, bloqueadas, folios)
      : null;
    if (!resultado) return showToast("No se pudo validar el archivo", 9000);
    if (!resultado.ok) {
      await openPlanningDialog({
        title: "El archivo no se puede importar",
        summary: "No se tocó la cola. Corregí el archivo o volvé a exportarlo.",
        body: htmlListaErrores(resultado.errores),
        confirmLabel: "Cerrar",
        cancelVisible: false,
      });
      return;
    }
    const ocultas = (hoja.filasOcultas || []).filter((fila) => fila > encontrado.fila + 1).length;
    const detalle = [
      "<p><strong>" + resultado.total + " OTs</strong> en la cola · <strong>" + resultado.cambios + "</strong> cambian de lugar.</p>",
      bloqueadas.length ? "<p>" + bloqueadas.length + " bloqueadas suben al principio.</p>" : "",
      resultado.ignoradas.length ? "<p>" + resultado.ignoradas.length + " bloqueadas venían en el archivo; se ignoran.</p>" : "",
      ocultas ? "<p>" + ocultas + " filas ocultas también se importan en su posición actual.</p>" : "",
      "<p>Se aplica a las " + resultado.total + " OTs de la cola, no al filtro de búsqueda.</p>",
    ].join("");
    const confirmado = await openPlanningDialog({
      title: "Importar el orden de la cola",
      summary: "Archivo válido: " + folios.length + " OTs libres.",
      body: detalle,
      confirmLabel: "Aplicar orden",
    });
    if (!confirmado) return;
    await aplicarOrdenColaImportado(resultado);
  } catch (error) {
    showToast("No se pudo leer el archivo: " + (error && error.message ? error.message : error), 12000);
  } finally {
    if (boton) boton.disabled = false;
    if (els.importQueueXlsxInput) els.importQueueXlsxInput.value = "";
  }
}

async function aplicarOrdenColaImportado(resultado) {
  const antes = Array.isArray(state.selectedOts) ? state.selectedOts.slice() : [];
  const orden = Array.isArray(resultado.orden) ? resultado.orden.slice() : [];
  const clavesAntes = new Set(antes.map(materialOtKey));
  const clavesOrden = new Set(orden.map(materialOtKey));
  // Defensa contra un bug de validacion: el orden TIENE que ser una permutacion exacta.
  const esPermutacion = orden.length === antes.length
    && clavesOrden.size === clavesAntes.size
    && orden.every((ot) => clavesAntes.has(materialOtKey(ot)));
  if (!esPermutacion) {
    showToast("El orden calculado no coincide con la cola. No se aplicó nada.", 12000);
    return;
  }
  checkpointState();
  const prioridadesAntes = state.operations.map((operacion) => operacion.prioridad);
  const queueMoveAntes = state.queueMoveOt;
  state.selectedOts = orden;
  state.queueMoveOt = "";
  // Prioridad de TODAS (incluidas las programadas, que applyQueuePriorities salta), igual
  // que la recalcula normalizeState al cargar (1913-1917). No se llama normalizeState aca:
  // reordena la cola (manda al final las OTs "por confirmar") y desharia el orden importado.
  const prioridadPorOt = new Map(orden.map((ot, indice) => [materialOtKey(ot), indice + 1]));
  state.operations.forEach((operacion) => {
    const prioridad = prioridadPorOt.get(materialOtKey(operacion.ot));
    if (prioridad) operacion.prioridad = prioridad;
  });
  saveAndRenderQueueChange("Orden importado: " + orden.length + " OTs");
  const guardado = await flushPlanSave("plan");
  if (!guardado && appSheetDisponible()) {
    // La revision no se movio: si la pantalla quedara con el orden nuevo, la proxima recarga
    // la desmentiria. Se vuelve al orden anterior y se avisa.
    state.selectedOts = antes;
    state.operations.forEach((operacion, indice) => {
      operacion.prioridad = prioridadesAntes[indice];
    });
    state.queueMoveOt = queueMoveAntes;
    invalidatePriorityJobsCache();
    renderPriorityQueue();
    saveState("ui");
    showToast("No se pudo guardar el orden; la cola volvió al orden anterior", 15000);
  }
}

function jobExportCantidad(job) {
  const workOrder = workOrderForOt(job.ot);
  if (Number.isFinite(Number(job.quantity)) && workOrder) return Number(job.quantity);
  return Number(job.ops.find((op) => Number(op.cantPendiente) > 0)?.cantPendiente
    ?? job.ops.find((op) => Number(op.cantTotal) > 0)?.cantTotal
    ?? job.quantity
    ?? 0);
}

function jobMaquinas(job) {
  const bending = (job.ops || []).filter(isBendingAppOperation);
  const machines = uniq((bending.length ? bending : job.ops || []).map((op) => String(op.maquina || "").trim()).filter(Boolean));
  return machines.join(" | ");
}

function jobHerramentales(job) {
  const tools = uniq((job.ops || []).map((op) => cleanToolValue(op.herramental)).filter(Boolean));
  if (tools.length) return tools.join(" | ");
  const tool = cleanToolValue(window.PlanningWorkflowCore?.effectiveJobTool?.(state, job, ["5459", "5527"]));
  return tool || "";
}

function jobExportTipo(job) {
  return jobDisplayType(job) || "";
}

// RULE-WEB-002: los espacios de nombres XML viven aqui y no dentro de una plantilla,
// porque el HTML service de Apps Script recorta la linea en el "//" de una plantilla.
const XLSX_NS_PACKAGE = "http://schemas.openxmlformats.org/package/2006/content-types";
const XLSX_NS_PACKAGE_RELS = "http://schemas.openxmlformats.org/package/2006/relationships";
const XLSX_NS_OFFICE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const XLSX_NS_MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";

function buildXlsxBytes(headers, rows, sheetName) {
  const encoder = new TextEncoder();
  const sheetXml = buildSheetXml(headers, rows);
  const entries = [
    ["[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="${XLSX_NS_PACKAGE}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`],
    ["_rels/.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${XLSX_NS_PACKAGE_RELS}"><Relationship Id="rId1" Type="${XLSX_NS_OFFICE}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ["xl/workbook.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="${XLSX_NS_MAIN}" xmlns:r="${XLSX_NS_OFFICE}"><sheets><sheet name="${xmlEscape(sheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`],
    ["xl/_rels/workbook.xml.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${XLSX_NS_PACKAGE_RELS}"><Relationship Id="rId1" Type="${XLSX_NS_OFFICE}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`],
    ["xl/worksheets/sheet1.xml", sheetXml],
  ].map(([name, content]) => ({ name, data: encoder.encode(content) }));
  return buildZipBytes(entries);
}

// MEDIDO 2026-10-31: "Exportar" del Plan de la semana necesita UN XLSX CON VARIAS HOJAS
// (Resumen, OT que inician, OT que terminan). `buildXlsxBytes` tiene una hoja fija; este
// constructor es aditivo y deja `buildXlsxBytes` intacto para las exportaciones existentes
// (backlog, cola, liberacion...). Cada hoja: { name, headers, rows }.
function buildMultiSheetXlsxBytes(sheets) {
  const encoder = new TextEncoder();
  const lista = Array.isArray(sheets) ? sheets : [];
  const sheetXmls = lista.map((sheet) => buildSheetXml(sheet.headers, sheet.rows, sheet.colTypes));
  const contentTypesOverrides = lista.map((sheet, index) =>
    `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("");
  const workbookSheets = lista.map((sheet, index) =>
    `<sheet name="${xmlEscape(String(sheet.name || `Hoja${index + 1}`))}" sheetId="${index + 1}"${sheet.hidden === true ? ' state="hidden"' : ""} r:id="rId${index + 1}"/>`).join("");
  const workbookRels = lista.map((sheet, index) =>
    `<Relationship Id="rId${index + 1}" Type="${XLSX_NS_OFFICE}/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join("");
  const entries = [
    ["[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="${XLSX_NS_PACKAGE}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${contentTypesOverrides}</Types>`],
    ["_rels/.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${XLSX_NS_PACKAGE_RELS}"><Relationship Id="rId1" Type="${XLSX_NS_OFFICE}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ["xl/workbook.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="${XLSX_NS_MAIN}" xmlns:r="${XLSX_NS_OFFICE}"><sheets>${workbookSheets}</sheets></workbook>`],
    ["xl/_rels/workbook.xml.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${XLSX_NS_PACKAGE_RELS}">${workbookRels}</Relationships>`],
    ["xl/styles.xml", buildStylesXml()],
    ...lista.map((sheet, index) => [`xl/worksheets/sheet${index + 1}.xml`, sheetXmls[index]]),
  ].map(([name, content]) => ({ name, data: encoder.encode(content) }));
  return buildZipBytes(entries);
}

function buildStylesXml() {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="${XLSX_NS_MAIN}">
  <numFmts count="2">
    <numFmt numFmtId="164" formatCode="#,##0"/>
    <numFmt numFmtId="165" formatCode="$#,##0.00"/>
  </numFmts>
  <fonts count="2">
    <font><sz val="11"/><name val="Calibri"/></font>
    <font><b/><sz val="11"/><name val="Calibri"/></font>
  </fonts>
  <fills count="2">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
  </fills>
  <borders count="1">
    <border><left/><right/><top/><bottom/></border>
  </borders>
  <cellStyleXfs count="1">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
  </cellStyleXfs>
  <cellXfs count="3">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
  </cellXfs>
</styleSheet>`;
}

const XLSX_COL_TYPE = {
  TEXT: 0,     // plain text (inlineStr)
  NUMBER: 1,   // quantity format (#,##0)
  CURRENCY: 2, // currency format ($#,##0.00)
};

function buildSheetXml(headers, rows, colTypes) {
  const cellForValue = (value, colIndex, rowNumber) => {
    const ref = `${xlsxColumnLetter(colIndex)}${rowNumber}`;
    const type = Array.isArray(colTypes) ? (colTypes[colIndex] || 0) : 0;
    if (type === XLSX_COL_TYPE.NUMBER || type === XLSX_COL_TYPE.CURRENCY) {
      const num = Number(String(value ?? "").replace(/[$,]/g, ""));
      return Number.isFinite(num) && num >= 0
        ? `<c r="${ref}" s="${type}" t="n"><v>${num}</v></c>`
        : `<c r="${ref}"><is><t xml:space="preserve">${xmlEscape(String(value ?? ""))}</t></is></c>`;
    }
    return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(String(value ?? ""))}</t></is></c>`;
  };
  const writeRow = (values, rowNumber) => values.map((value, colIndex) => cellForValue(value, colIndex, rowNumber)).join("");
  const body = [headers, ...rows].map((row, rowIndex) => {
    const rowNumber = rowIndex + 1;
    return `<row r="${rowNumber}">${writeRow(row, rowNumber)}</row>`;
  }).join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="${XLSX_NS_MAIN}"><sheetData>${body}</sheetData></worksheet>`;
}

function xlsxColumnLetter(index) {
  let col = "";
  let value = index + 1;
  while (value > 0) {
    const remainder = (value - 1) % 26;
    col = String.fromCharCode(65 + remainder) + col;
    value = Math.floor((value - 1) / 26);
  }
  return col;
}

function xmlEscape(value) {
  return String(value === null || value === undefined ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function buildZipBytes(entries) {
  const encoder = new TextEncoder();
  const parts = [];
  const centralDirectory = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const dataBytes = entry.data;
    const crc = crc32(dataBytes);
    const local = new Uint8Array(entry.name.length + 30 + dataBytes.length);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, 20, true);
    localView.setUint16(6, 0, true);
    localView.setUint16(8, 0, true);
    localView.setUint16(10, 0, true);
    localView.setUint16(12, 0, true);
    localView.setUint32(14, crc, true);
    localView.setUint32(18, dataBytes.length, true);
    localView.setUint32(22, dataBytes.length, true);
    localView.setUint16(26, entry.name.length, true);
    localView.setUint16(28, 0, true);
    local.set(nameBytes, 30);
    local.set(dataBytes, 30 + nameBytes.length);
    parts.push(local);
    const central = new Uint8Array(46 + entry.name.length);
    const centralView = new DataView(central.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(4, 20, true);
    centralView.setUint16(6, 20, true);
    centralView.setUint16(8, 0, true);
    centralView.setUint16(10, 0, true);
    centralView.setUint16(12, 0, true);
    centralView.setUint16(14, 0, true);
    centralView.setUint32(16, crc, true);
    centralView.setUint32(20, dataBytes.length, true);
    centralView.setUint32(24, dataBytes.length, true);
    centralView.setUint16(28, entry.name.length, true);
    centralView.setUint16(30, 0, true);
    centralView.setUint16(32, 0, true);
    centralView.setUint16(34, 0, true);
    centralView.setUint16(36, 0, true);
    centralView.setUint32(38, 0, true);
    centralView.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralDirectory.push(central);
    offset += local.length;
  }
  const centralStart = offset;
  const centralSize = centralDirectory.reduce((sum, part) => sum + part.length, 0);
  const endOfCentral = new Uint8Array(22);
  const endView = new DataView(endOfCentral.buffer);
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(4, 0, true);
  endView.setUint16(6, 0, true);
  endView.setUint16(8, entries.length, true);
  endView.setUint16(10, entries.length, true);
  endView.setUint32(12, centralSize, true);
  endView.setUint32(16, centralStart, true);
  endView.setUint16(20, 0, true);
  centralDirectory.push(endOfCentral);
  const totalLength = centralStart + centralDirectory.reduce((sum, part) => sum + part.length, 0);
  const zip = new Uint8Array(totalLength);
  let cursor = 0;
  for (const part of parts) {
    zip.set(part, cursor);
    cursor += part.length;
  }
  for (const part of centralDirectory) {
    zip.set(part, cursor);
    cursor += part.length;
  }
  return zip;
}

function crc32(bytes) {
  let crc = 0 ^ -1;
  for (let index = 0; index < bytes.length; index += 1) {
    crc ^= bytes[index];
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xEDB88320 & -(crc & 1));
    }
  }
  return (crc ^ -1) >>> 0;
}

function lastScheduleGeneratedAt(sourceId) {
  if (sourceId && sourceId !== "draft") return "";
  const live = state.lastSchedule?.generatedAt || "";
  const draftMeta = typeof planSnapshots !== "undefined" && Array.isArray(planSnapshots)
    ? planSnapshots.find((item) => item.snapshotId === "draft")
    : null;
  const snapshotGeneratedAt = draftMeta?.generatedAt || "";
  const liveMs = Date.parse(live) || 0;
  const snapshotMs = Date.parse(snapshotGeneratedAt) || 0;
  if (snapshotMs > liveMs) return snapshotGeneratedAt;
  return live || snapshotGeneratedAt;
}

async function exportSourceOperations(sourceId) {
  if (sourceId === "draft" || !sourceId) {
    return window.PlanningWorkflowCore.draftExportOperations({
      ...state,
      operations: currentPlanOperations(),
    });
  }
  try {
    const snapshot = await fetchPlanSnapshot(sourceId);
    return (snapshot.operations || []).map((op, index) => normalizeOperation({
      ...op,
      id: op.id || `snapshot-${sourceId}-${index + 1}`,
    }, index));
  } catch (error) {
    showToast(`No se pudo exportar el plan guardado: ${error.message}`);
    throw error;
  }
}

function operationToRow(op, generatedAt) {
  // DECISION DEL USUARIO 2026-11-10: una operacion completada se exporta SIN CONSUMIR TIEMPO. Su
  // fila sigue en el borrador cuando la OT esta fija (ver draftExportOperations), asi que el CSV
  // tambien la trae, pero con 0 en TIEMPO_SETUP y en TIEMPO_PROD. Se lee el planStatus de la propia
  // fila y no el mapa de estatus: este mismo operationToRow sirve para el borrador y para un plan
  // publicado, y el mapa activo es de un solo origen.
  const completed = String(op?.planStatus || "").trim().toUpperCase() === "COMPLETADA_PLAN";
  return PLAN_HEADERS.map((header) => {
    if (header === "GENERADO_EL") return generatedAt ?? "";
    if (header === "TIEMPO_PROD") return completed ? 0 : scheduledProductionMinutesForExport(op);
    if (header === "TIEMPO_SETUP") return completed ? 0 : (op.tiempoSetup ?? "");
    if (header === "LOG") return scheduledLogForExport(op);
    if (header === "PRECIO") return Number(op.unitPrice) >= 1 ? op.unitPrice : effectiveUnitPriceForOt(op.ot);
    if (header === "MONTO") return Number(op.amount) >= 1 ? op.amount : amountForOt(op.ot);
    const field = FIELD_MAP[header];
    const value = op[field];
    if (header === "PARTE") return String(op.parte || workOrderForOt(op.ot)?.item || "").trim();
    if (header === "CT") return exportCtForOperation(op, value);
    if (header === "CANT_PENDIENTE" || header === "CANT_TOTAL") return exportQuantityForOperation(op, value);
    return value ?? "";
  });
}

function exportCtForOperation(op, value) {
  const raw = String(value ?? "").trim();
  if (raw && raw !== "SIN_CT") return value;
  const resolved = window.PlannerCore?.capabilityForOperation ? window.PlannerCore.capabilityForOperation(op, state) : null;
  return resolved?.ct && resolved.ct !== "SIN_CT" ? resolved.ct : raw || "SIN_CT";
}

function exportQuantityForOperation(op, value) {
  if (Number(value) > 0) return value;
  return pendingPiecesForWorkOrder(workOrderForOt(op?.ot || ""));
}

function scheduledLogForExport(op) {
  let logText = op.log ?? "";
  const endMs = exportScheduledEndMs(op);
  const horizonMs = businessHorizonEndMs();
  if (endMs && horizonMs && endMs > horizonMs) logText = appendLog(logText, "FUERA_DE_HORIZONTE_PLANEACION");
  return logText;
}

function exportScheduledEndMs(op) {
  const date = String(op.fechaFin || "").trim();
  if (!date) return 0;
  const time = normalizeExportScheduleTime(op.horaFin) || "00:00:00";
  const ms = Date.parse(`${date}T${time}`);
  return Number.isFinite(ms) ? ms : 0;
}

function normalizeExportScheduleTime(value) {
  const text = String(value || "").trim();
  const match = text.match(/^(\d{1,2})[:.](\d{1,2})(?:[:.](\d{1,2}))?/);
  if (!match) return "";
  const hour = String(Number(match[1])).padStart(2, "0");
  const minute = String(Number(match[2])).padStart(2, "0");
  const second = String(Number(match[3] || 0)).padStart(2, "0");
  return `${hour}:${minute}:${second}`;
}

function businessHorizonEndMs() {
  const start = Date.parse(`${String(state.planStart || "").trim()}T00:00:00`);
  if (!Number.isFinite(start)) return 0;
  const days = Math.max(1, Math.min(45, Number(state.horizonDays) || DEFAULT_HORIZON_DAYS));
  return start + days * 86400000;
}

function scheduledProductionMinutesForExport(op) {
  if (window.PlannerCore?.productionMinutes) return window.PlannerCore.productionMinutes(op);
  return adjustedProductionMinutes(op);
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    const next = text[i + 1];
    if (quoted) {
      if (char === '"' && next === '"') {
        cell += '"';
        i++;
      } else if (char === '"') {
        quoted = false;
      } else {
        cell += char;
      }
      continue;
    }
    if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      row.push(cell.trim());
      cell = "";
    } else if (char === "\n") {
      row.push(cell.trim());
      rows.push(row);
      row = [];
      cell = "";
    } else if (char !== "\r") {
      cell += char;
    }
  }
  row.push(cell.trim());
  rows.push(row);
  return rows;
}

function getPlanWindow() {
  const activeOperations = currentPlanOperations().filter((op) => isJobScheduled(op.ot) && !isPlanCompletedOperation(op) && opStart(op));
  return globalThis.PlanningWorkflowCore.ganttPlanWindow({
    planStart: state.planStart,
    horizonDays: state.horizonDays,
    operations: activeOperations,
    today: new Date(),
  });
}

function getGanttGroups() {
  const plan = currentPlanOperations();
  const cacheKey = `${plan.length}-${state.ganttView}-${GANTT_GROUPS_CACHE_VERSION}-m${planStateMutationVersion}-s${(state.selectedOts || []).length}-l${(state.lastSchedule?.scheduledOts || []).length}`;
  
  if (GANTT_GROUPS_CACHE.has(cacheKey)) {
    return GANTT_GROUPS_CACHE.get(cacheKey);
  }
  
  const visibleOperations = plan.filter((op) => isJobScheduled(op.ot) && !isPlanCompletedOperation(op));
  
  let groups;
  
  if (state.ganttView === "job") {
    const byOt = new Map();
    for (const op of visibleOperations) {
      if (!byOt.has(op.ot)) byOt.set(op.ot, []);
      byOt.get(op.ot).push(op);
    }
    groups = [];
    const ots = [...byOt.keys()].sort((a, b) => jobPriorityForOt(a) - jobPriorityForOt(b) || String(a).localeCompare(String(b), "es", { numeric: true }));
    for (const ot of ots) {
      const ops = byOt.get(ot).sort((a, b) => sequenceSort(a, b) || opStart(a) - opStart(b));
      const workOrder = workOrderForOt(ot);
      const expanded = state.expandedOts.includes(ot);
      const totalMinutes = ops.reduce((sum, op) => sum + operationDurationCached(op), 0);
      groups.push({
        key: `job:${ot}`,
        ot,
        type: "job-summary",
        ops,
        expanded,
        locked: isJobLocked(ot),
        minutes: totalMinutes,
        subtitle: `${workOrder?.item || ops[0]?.parte || "SIN ARTICULO"} - ${ops.length} ops - ${Math.round(totalMinutes / 60)} h`,
      });
      if (expanded) {
        for (const op of ops) {
          groups.push({
            key: `op:${op.id}`,
            ot,
            type: "operation-row",
            ops: [op],
            minutes: operationDurationCached(op),
            subtitle: `CT ${op.ct}`,
          });
        }
      }
    }
  } else if (state.ganttView === "operation") {
    const seen = new Set();
    groups = visibleOperations
      .filter((op) => opStart(op) && opEnd(op) && (seen.has(`${op.ot}-${op.secuencia}`) ? false : seen.add(`${op.ot}-${op.secuencia}`)))
      .sort((a, b) => opStart(a) - opStart(b) || jobPriorityForOt(a.ot) - jobPriorityForOt(b.ot) || sequenceSort(a, b))
      .map((op) => ({
        key: `operation:${op.ot}-${op.secuencia}`,
        label: `OT ${op.ot} / Sec ${op.secuencia}`,
        ot: op.ot,
        type: "operation-flat",
        ops: [op],
        minutes: operationDurationCached(op),
        subtitle: `${op.descripcion || "Operacion"} - ${op.articulo || ""} - CT ${op.ct}`,
      }));
  } else if (state.ganttView === "ct") {
    const byCt = new Map();
    for (const op of visibleOperations) {
      if (!opStart(op) || !opEnd(op)) continue;
      const ct = op.ct || "SIN CT";
      if (!byCt.has(ct)) byCt.set(ct, []);
      byCt.get(ct).push(op);
    }
    const ctDescMap = new Map();
    for (const item of state.operationCatalog || []) {
      if (item.ct && item.label && !ctDescMap.has(item.ct)) ctDescMap.set(item.ct, item.label);
    }
    const sortedCts = [...byCt.keys()].sort((a, b) => String(a).localeCompare(String(b), "es", { numeric: true }));
    groups = sortedCts.map((ct) => {
      const ops = byCt.get(ct).sort((a, b) => sequenceSort(a, b) || opStart(a) - opStart(b));
      const totalMinutes = ops.reduce((sum, op) => sum + operationDurationCached(op), 0);
      return {
        key: ct,
        label: ctDescMap.get(ct) || ct,
        ot: "",
        ops,
        minutes: totalMinutes,
        subtitle: ganttGroupSubtitle(ops),
      };
    });
  } else {
    const groupField = ganttGroupField();
    const resourceOperations = visibleOperations.filter((op) => {
      if (state.ganttView === "machine") return ganttOperationHasMachine(op);
      if (state.ganttView === "operator") return isLoadBearingOperator(op.operador);
      return true;
    });
    const keys = uniq(resourceOperations.map((op) => op[groupField]).filter(Boolean));
    const sortedKeys = keys.sort((a, b) => String(a).localeCompare(String(b), "es", { numeric: true }));
    groups = sortedKeys.map((key) => {
      const ops = resourceOperations
        .filter((op) => op[groupField] === key)
        .sort((a, b) => sequenceSort(a, b) || opStart(a) - opStart(b));
      const totalMinutes = ops.reduce((sum, op) => sum + operationDurationCached(op), 0);
      return {
        key,
        label: key,
        ot: "",
        ops,
        minutes: totalMinutes,
        subtitle: ganttGroupSubtitle(ops),
      };
    });
  }
  
  GANTT_GROUPS_CACHE.set(cacheKey, groups);
  return groups;
}

function ganttOperationHasMachine(op) {
  return globalThis.PlanningWorkflowCore.isMachineGanttOperation(op);
}

function ganttGroupField() {
  if (state.ganttView === "operator") return "operador";
  if (state.ganttView === "machine") return "maquina";
  if (state.ganttView === "ct") return "ct";
  return "ot";
}

function ganttHeaderLabel() {
  if (state.ganttView === "operation") return "OT / Operacion";
  if (state.ganttView === "operator") return "Operador";
  if (state.ganttView === "machine") return "Maquina";
  return "OT / Secuencia";
}

function ganttViewMessage(view) {
  if (view === "operator") return "Vista por operador";
  if (view === "machine") return "Vista por maquina";
  if (view === "ct") return "Vista por centro de trabajo";
  return "Vista por trabajo";
}

function ganttGroupSubtitle(ops) {
  if (!ops.length) return "0 ops";
  const first = ops[0];
  const base = state.ganttView === "job"
    ? (first.parte || first.descripcion || first.contenido || "")
    : `${ops.length} ops`;
  return `${base ? `${base} - ` : ""}${ops.length} ops - ${Math.round(ops.reduce((sum, op) => sum + operationDuration(op), 0) / 60)} h`;
}

function getOperatorLoads(weekStartValue = state.loadWeekStart, horizonDays = 7) {
  const operations = currentPlanOperations();
  const signature = JSON.stringify({
    operationsLength: operations.length,
    selectedOts: state.selectedOts || [],
    scheduledOts: state.lastSchedule?.scheduledOts || [],
    operatorCount: state.operators.length,
    weekStartValue,
    horizonDays,
    capacityMinutes: state.capacityMinutes,
    operatorPerformance: state.operatorPerformance || {},
    operationRules: state.operationRules || {},
  });
  const cache = typeof operatorLoadsCache === "undefined" ? getOperatorLoads.cache : operatorLoadsCache;
  if (cache?.operations === operations && cache.signature === signature) return cache.result;
  const result = operatorLoadsForOperations(
    operations.filter((op) => isJobScheduled(op.ot) && !isPlanCompletedOperation(op)),
    weekStartValue,
    horizonDays
  );
  const next = { operations, signature, result };
  if (typeof operatorLoadsCache === "undefined") getOperatorLoads.cache = next;
  else operatorLoadsCache = next;
  return result;
}

function operatorLoadsForOperations(sourceOperations, weekStartValue = state.loadWeekStart, horizonDays = 7) {
  const range = selectedWeekRange(weekStartValue);
  const scheduledOts = getScheduledOts();
  const loadState = { ...state, selectedOts: scheduledOts, planStart: formatDate(range.start), horizonDays };
  // RULE-BAL-006: Cargas solo considera operadores de la matriz (altas activas). No
  // se agregan valores crudos de `op.operador` (p.ej. el "1" que viene de NetSuite
  // laborresources), que no existen en la matriz de habilidades y ensuciaban la vista.
  const loadOperators = uniq(state.operators || []).filter(isLoadBearingOperator);
  return loadOperators
    .map((operator) => {
      const minutes = (sourceOperations || [])
        .filter((op) => op.operador === operator && isLoadBearingOperator(op.operador) && isFiniteCapacityOperation(op))
        .reduce((sum, op) => sum + operationMinutesInRange(op, range.start, range.end), 0);
      const available = window.PlannerCore?.availableMinutes
        ? window.PlannerCore.availableMinutes(state, operator, formatDate(range.start), horizonDays)
        : state.capacityMinutes;
      const nextAvailable = window.PlannerCore?.nextResourceAvailability
        ? window.PlannerCore.nextResourceAvailability(loadState, operator, "", formatDate(range.start))
        : null;
      return {
        operator,
        minutes,
        available,
        nextAvailable,
        percent: available ? (minutes / available) * 100 : 0,
      };
    })
    .sort((a, b) => b.percent - a.percent);
}

function operatorLoadsSourceMemoized(sourceOperations, weekStartValue, horizonDays) {
  const operations = sourceOperations || [];
  const memo = operatorLoadsRenderMemo;
  const changed = !memo
    || memo.sourceLength !== operations.length
    || memo.weekStartValue !== weekStartValue
    || memo.horizonDays !== horizonDays
    || memo.lastSchedule !== state.lastSchedule
    || memo.operators !== state.operators
    || memo.loadSnapshot !== loadSnapshot
    || memo.loadMode !== loadMode
    || memo.versions !== planStateMutationVersion;
  if (!changed) return memo.result;
  const result = operatorLoadsForOperations(operations, weekStartValue, horizonDays);
  operatorLoadsRenderMemo = {
    sourceLength: operations.length,
    weekStartValue,
    horizonDays,
    lastSchedule: state.lastSchedule,
    operators: state.operators,
    loadSnapshot,
    loadMode,
    versions: planStateMutationVersion,
    result,
  };
  return result;
}

function reportLoadsSignature(reportOperations) {
  return (reportOperations || []).map((op, index) => {
    const start = opStart(op);
    const end = opEnd(op);
    return `${op.id || op.ot || index}:${op.operador || ""}:${start ? start.getTime() : 0}:${end ? end.getTime() : 0}:${isFiniteCapacityOperation(op) ? 1 : 0}`;
  }).join("|");
}

let reportOperatorLoadsWeekCache = null;

function reportLoadsCacheInvalidated() {
  const memo = reportOperatorLoadsRenderMemo;
  return !memo
    || memo.operations !== state.operations
    || memo.operators !== state.operators
    || memo.operatorProfiles !== state.operatorProfiles
    || memo.lastSchedule !== state.lastSchedule
    || memo.selectedOts !== state.selectedOts
    || memo.capacityModes !== state.capacityModes
    || memo.workSchedule !== state.workSchedule
    || memo.dailyBreaks !== state.dailyBreaks
    || memo.calendarExceptions !== state.calendarExceptions
    || memo.reportSnapshot !== reportSnapshot
    || memo.versions !== planStateMutationVersion;
}

function reportOperatorLoadsSourceMemoized(sourceOperations, weekStartValue) {
  const reportOperations = sourceOperations || [];
  if (reportOperatorLoadsWeekCache === null || reportLoadsCacheInvalidated()) {
    reportOperatorLoadsWeekCache = new Map();
    reportOperatorLoadsRenderMemo = null;
  }
  const weekMonday = selectedWeekRange(weekStartValue).start.getTime();
  const memo = reportOperatorLoadsRenderMemo;
  if (memo && memo.weekMonday === weekMonday && memo.reportOps === reportOperations) {
    return memo.result;
  }
  const signature = reportLoadsSignature(reportOperations);
  const hit = reportOperatorLoadsWeekCache.get(weekMonday);
  if (hit && hit.sourceSignature === signature) {
    reportOperatorLoadsRenderMemo = {
      weekMonday,
      reportOps: reportOperations,
      operations: state.operations,
      operators: state.operators,
      operatorProfiles: state.operatorProfiles,
      lastSchedule: state.lastSchedule,
      selectedOts: state.selectedOts,
      capacityModes: state.capacityModes,
      workSchedule: state.workSchedule,
      dailyBreaks: state.dailyBreaks,
      calendarExceptions: state.calendarExceptions,
      reportSnapshot,
      versions: planStateMutationVersion,
      result: hit.result,
    };
    return hit.result;
  }
  const result = operatorLoadsForOperations(reportOperations, weekStartValue, 7);
  reportOperatorLoadsWeekCache.set(weekMonday, { sourceSignature: signature, result });
  if (reportOperatorLoadsWeekCache.size > 4) {
    const oldest = reportOperatorLoadsWeekCache.keys().next().value;
    reportOperatorLoadsWeekCache.delete(oldest);
  }
  reportOperatorLoadsRenderMemo = {
    weekMonday,
    reportOps: reportOperations,
    operations: state.operations,
    operators: state.operators,
    operatorProfiles: state.operatorProfiles,
    lastSchedule: state.lastSchedule,
    selectedOts: state.selectedOts,
    capacityModes: state.capacityModes,
    workSchedule: state.workSchedule,
    dailyBreaks: state.dailyBreaks,
    calendarExceptions: state.calendarExceptions,
    reportSnapshot,
    versions: planStateMutationVersion,
    result,
  };
  return result;
}

function operationMinutesInRange(op, rangeStart, rangeEnd) {
  const start = opStart(op);
  const end = opEnd(op);
  if (!start || !end || start >= rangeEnd || end <= rangeStart) return 0;
  const duration = operationDuration(op);
  const elapsed = Math.max(1, diffMinutes(start, end));
  const overlapStart = start > rangeStart ? start : rangeStart;
  const overlapEnd = end < rangeEnd ? end : rangeEnd;
  return duration * Math.max(0, diffMinutes(overlapStart, overlapEnd)) / elapsed;
}

function getCtLoads() {
  const operations = currentPlanOperations();
  const selectedCts = uniq(operations.filter((op) => isJobScheduled(op.ot) && !isPlanCompletedOperation(op)).map((op) => op.ct));
  const maxMinutes = Math.max(1, ...selectedCts.map((ct) => operations
    .filter((op) => isJobScheduled(op.ot) && !isPlanCompletedOperation(op) && op.ct === ct && isFiniteCapacityOperation(op))
    .reduce((sum, op) => sum + operationDuration(op), 0)));
  return selectedCts
    .map((ct) => {
      const minutes = operations
        .filter((op) => isJobScheduled(op.ot) && !isPlanCompletedOperation(op) && op.ct === ct && isFiniteCapacityOperation(op))
        .reduce((sum, op) => sum + operationDuration(op), 0);
      return { ct, minutes, percent: (minutes / maxMinutes) * 100 };
    })
    .sort((a, b) => b.minutes - a.minutes);
}

function operationDuration(op) {
  if (!op) return MIN_OPERATION_MINUTES;
  const start = opStart(op);
  const end = opEnd(op);
  if (isSubcontractAppOperation(op)) {
    if (start && end) return Math.max(MIN_OPERATION_MINUTES, diffMinutes(start, end));
    const days = Number(op.subcontractDays || 0);
    if (days > 0) return Math.max(MIN_OPERATION_MINUTES, days * WORK_DAY_MINUTES);
    return MIN_OPERATION_MINUTES;
  }
  const explicit = Number(op.tiempoSetup || 0) + adjustedProductionMinutes(op);
  if (explicit > 0) return explicit;
  if (start && end) return Math.max(MIN_OPERATION_MINUTES, diffMinutes(start, end));
  return MIN_OPERATION_MINUTES;
}

const OPERATION_DURATION_CACHE = new Map();
const OPERATION_DURATION_CACHE_KEYS = new WeakMap();

function operationDurationCached(op) {
  if (!op) return MIN_OPERATION_MINUTES;
  const key = op.id || `${op.ot}-${op.secuencia}-${op.operador || ''}-${op.maquina || ''}`;
  if (OPERATION_DURATION_CACHE.has(key)) {
    return OPERATION_DURATION_CACHE.get(key);
  }
  const duration = operationDuration(op);
  OPERATION_DURATION_CACHE.set(key, duration);
  return duration;
}

function clearOperationDurationCache() {
  OPERATION_DURATION_CACHE.clear();
}

function adjustedProductionMinutes(op) {
  const performance = Math.max(1, operatorPerformanceForOperator(op.operador));
  const capability = capabilityFromOperation(op);
  const rule = state.operationRules[capability.key] || state.operationRules[capability.ct] || {};
  const efficiency = Math.max(1, Math.min(100, Number(rule.efficiency ?? rule.eficiencia) || 100));
  const production = window.PlannerCore?.productionMinutes?.(op) ?? Number(op.tiempoProd || 0);
  if (op?.tiempoFallback === true) return production;
  return Math.ceil(production * (2 - efficiency / 100) * 100 / performance);
}

function opStart(op) {
  if (!op) return null;
  return parseDateTime(op.fechaInicio, op.horaInicio);
}

function opEnd(op) {
  if (!op) return null;
  return parseDateTime(op.fechaFin, op.horaFin);
}

function setOperationStart(op, date) {
  op.fechaInicio = formatDate(date);
  op.horaInicio = formatTime(date);
}

function setOperationEnd(op, date) {
  op.fechaFin = formatDate(date);
  op.horaFin = formatTime(date);
}

function parseDateTime(dateText, timeText) {
  if (!dateText || !timeText) return null;
  const datePart = parseDate(dateText);
  const timePart = parseTime(timeText);
  if (!datePart || !timePart) return null;
  return new Date(datePart.year, datePart.month - 1, datePart.day, timePart.hour, timePart.minute, 0, 0);
}

function parseDate(value) {
  const text = String(value || "").trim();
  const iso = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) return { year: Number(iso[1]), month: Number(iso[2]), day: Number(iso[3]) };
  const slash = text.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})/);
  if (slash) {
    const year = Number(slash[3].length === 2 ? `20${slash[3]}` : slash[3]);
    return { year, month: Number(slash[2]), day: Number(slash[1]) };
  }
  const date = new Date(text);
  if (!Number.isNaN(date.getTime())) return { year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate() };
  return null;
}

function parseTime(value) {
  const text = String(value || "").trim();
  const match = text.match(/^(\d{1,2}):(\d{2})/);
  if (!match) return null;
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

function normalizeWeekStartValue(value) {
  const parsed = parseDate(value);
  const date = parsed
    ? new Date(parsed.year, parsed.month - 1, parsed.day)
    : new Date();
  return formatDate(weekStart(date));
}

function normalizeReportFilters(filters, fallbackDate) {
  const source = filters && typeof filters === "object" ? filters : {};
  return ["operator", "adjuster", "subcontract"].reduce((out, type) => {
    const current = source[type] && typeof source[type] === "object" ? source[type] : {};
    const today = parseDate(formatDate(new Date()));
    const parsed = parseDate(current.date) || (fallbackDate ? parseDate(fallbackDate) : null) || today;
    out[type] = {
      date: parsed ? formatDate(new Date(parsed.year, parsed.month - 1, parsed.day)) : formatDate(new Date()),
      showAll: current.showAll === true,
      futureDays: Math.max(1, Math.min(5, Number(current.futureDays) || 1)),
      status: ["PENDIENTES", "COMPLETADAS", "TODAS"].includes(String(current.status || "").toUpperCase())
        ? String(current.status).toUpperCase()
        : "PENDIENTES",
    };
    return out;
  }, {});
}

function reportFilter(type) {
  state.reportFilters = normalizeReportFilters(state.reportFilters, state.reportWeekStart);
  return state.reportFilters[type];
}

function updateReportFilter(type, patch) {
  const current = reportFilter(type);
  state.reportFilters[type] = normalizeReportFilters({ [type]: { ...current, ...patch } }, state.reportWeekStart)[type];
  renderReports();
  saveState();
}

function resetDailyReportFiltersToToday() {
  state.reportFilters = normalizeReportFilters(state.reportFilters, state.reportWeekStart);
  const today = formatDate(new Date());
  for (const type of ["operator", "adjuster", "subcontract"]) {
    state.reportFilters[type].date = today;
  }
}

function syncReportFiltersToPlanWeekOrToday() {
  // RULE-REP-004 (actualizada 2026-11-04): la semana de los reportes arranca en el LUNES DE LA
  // SEMANA ACTUAL (hoy 2026-11-04 -> 2026-11-02), no en la semana del plan que este cargado.
  // Antes tomaba `state.planStart`; con la carga automatica del ultimo publicado eso cambiaba la
  // semana solo, unos segundos despues de abrir. `normalizeWeekStartValue` ya lleva cualquier
  // fecha a su lunes, asi que pasarle hoy es exactamente la regla.
  state.reportWeekStart = normalizeWeekStartValue(formatDate(new Date()));
  resetDailyReportFiltersToToday();
}

function filteredReportRows(rows, type, dateGetter) {
  const filter = reportFilter(type);
  const statusRows = window.PlanningWorkflowCore.filterOperationsByPlanStatus(rows, filter.status);
  const range = window.PlanningWorkflowCore.reportDateRange(filter.date, filter.futureDays);
  const rangeRows = statusRows.filter((row) => {
    const date = dateGetter(row);
    const value = date && formatDate(date);
    return value && value <= range.end;
  });
  const source = rangeRows.slice().sort((a, b) => Number(dateGetter(a)) - Number(dateGetter(b)));
  return {
    rows: source.slice(0, REPORT_ROW_LIMIT),
    total: source.length,
    showAll: false,
    date: filter.date,
    futureDays: filter.futureDays,
  };
}

function renderReportFilterStatus(type, input, futureDaysSelect, output, selection) {
  input.value = selection.date;
  futureDaysSelect.value = String(selection.futureDays);
  output.textContent = `${selection.rows.length} de ${selection.total} · max. ${REPORT_ROW_LIMIT}`;
  output.title = `Limitado a ${REPORT_ROW_LIMIT} filas para impresion`;
}

function selectedWeekRange(value) {
  const parsed = parseDate(normalizeWeekStartValue(value));
  const start = new Date(parsed.year, parsed.month - 1, parsed.day);
  return { start, end: addDays(start, 7) };
}

function cleanResourceValue(value) {
  const text = String(value || "").trim();
  return ["", "SIN_MAQUINA", "SIN MAQUINA", "N/A"].includes(normalizeStatus(text)) ? "" : text;
}

function weekStart(date) {
  const result = new Date(date);
  result.setHours(0, 0, 0, 0);
  const day = result.getDay() || 7;
  result.setDate(result.getDate() - day + 1);
  return result;
}

function addDays(date, days) {
  const result = new Date(date);
  result.setDate(result.getDate() + days);
  return result;
}

function addMinutes(date, minutes) {
  return new Date(date.getTime() + minutes * 60000);
}

function ganttWindowsFor(date) {
  if (window.PlannerCore && typeof window.PlannerCore.effectiveWindows === "function") {
    const windows = window.PlannerCore.effectiveWindows(state, date, "", "");
    if (Array.isArray(windows)) return windows;
  }
  return isGeneralWorkingDay(date)
    ? [{ start: WORK_START_HOUR * 60, end: WORK_END_HOUR * 60 }]
    : [];
}

function ganttDayWorkMinutes(date) {
  return (ganttWindowsFor(date) || []).reduce((sum, w) => sum + Math.max(0, (w.end || 0) - (w.start || 0)), 0);
}

function ganttDayIndexFor(date, windowStart) {
  return globalThis.PlanningWorkflowCore.ganttDayIndex(date, windowStart, state.horizonDays);
}

function ganttCumulativeWorkBefore(date, windowStart) {
  return globalThis.PlanningWorkflowCore.ganttCumulativeWorkBefore(date, windowStart, state.horizonDays, (day) => ganttDayWorkMinutes(day));
}

function ganttWithinDayMinute(date, dayStart) {
  const time = date.getTime();
  let within = 0;
  for (const w of ganttWindowsFor(dayStart)) {
    const startMs = dayStart.getTime() + (w.start || 0) * 60000;
    const endMs = dayStart.getTime() + (w.end || 0) * 60000;
    if (time <= startMs) continue;
    within += Math.max(0, Math.min(time, endMs) - startMs) / 60000;
  }
  return Math.max(0, within);
}

function workWindowMinutes() {
  const windowStart = getPlanWindow().start;
  let total = 0;
  for (let i = 0; i < state.horizonDays; i++) total += ganttDayWorkMinutes(addDays(windowStart, i));
  return total;
}

function workMinuteOffset(date, windowStart) {
  const { dayIndex, total } = ganttCumulativeWorkBefore(date, windowStart);
  const dayStart = new Date(date);
  dayStart.setHours(0, 0, 0, 0);
  return total + ganttWithinDayMinute(date, dayStart);
}

function dateFromWorkOffset(windowStart, offset, boundaryMode = "start") {
  const totalMinutes = workWindowMinutes();
  const bounded = Math.max(0, Math.min(totalMinutes, snap(offset, ganttSnapMinutes())));
  let remaining = bounded;
  let dayIndex = 0;
  while (dayIndex < state.horizonDays) {
    const dayMinutes = ganttDayWorkMinutes(addDays(windowStart, dayIndex));
    if (remaining < dayMinutes) break;
    if (remaining === dayMinutes && dayIndex < state.horizonDays - 1) { remaining = 0; dayIndex += 1; break; }
    remaining -= dayMinutes;
    dayIndex += 1;
  }
  if (remaining === 0 && boundaryMode === "end" && bounded > 0) {
    const prev = dateFromWorkOffset(windowStart, bounded - 1);
    const prevDayStart = new Date(prev); prevDayStart.setHours(0, 0, 0, 0);
    const windows = ganttWindowsFor(prevDayStart);
    const lastEnd = windows.length ? (windows[windows.length - 1].end || WORK_END_HOUR * 60) : WORK_END_HOUR * 60;
    return addMinutes(prevDayStart, lastEnd);
  }
  const dayStart = new Date(addDays(windowStart, dayIndex));
  dayStart.setHours(0, 0, 0, 0);
  const windows = ganttWindowsFor(dayStart);
  let acc = 0;
  for (const w of windows) {
    const wm = Math.max(0, (w.end || 0) - (w.start || 0));
    if (remaining <= acc + wm) {
      const startMs = dayStart.getTime() + (w.start || 0) * 60000;
      return new Date(startMs + (remaining - acc) * 60000);
    }
    acc += wm;
  }
  const lastEnd = windows.length ? (windows[windows.length - 1].end || WORK_END_HOUR * 60) : WORK_END_HOUR * 60;
  return addMinutes(dayStart, lastEnd);
}

function addWorkMinutes(date, minutes, windowStart) {
  const offset = workMinuteOffset(date, windowStart);
  return dateFromWorkOffset(windowStart, Math.min(workWindowMinutes(), offset + Math.max(0, minutes)), "end");
}

function isGeneralWorkingDay(date) {
  if (window.PlannerCore?.effectiveWindows) return window.PlannerCore.effectiveWindows(state, date, "", "").length > 0;
  return date.getDay() >= 1 && date.getDay() <= 5;
}

function diffMinutes(start, end) {
  return Math.round((end.getTime() - start.getTime()) / 60000);
}

function snap(value, increment) {
  return Math.round(value / increment) * increment;
}

function formatDate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function formatTime(date) {
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function formatDateTime(date) {
  if (!date) return "";
  return `${formatDate(date)} ${formatTime(date)}`;
}

function formatReportDate(date) {
  if (!date) return "";
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${d}/${m}/${y}`;
}

function formatReportDateTime(date) {
  if (!date) return "";
  return `${formatReportDate(date)} ${formatReportTime(date)}`;
}

function formatReportTime(date) {
  if (!date) return "";
  return new Intl.DateTimeFormat("es-MX", {
    hour: "2-digit", minute: "2-digit", hour12: true,
  }).format(date).replace(/\s+/g, " ").toUpperCase();
}

function formatMinutes(minutes) {
  const value = Number(minutes || 0);
  return `${Number.isInteger(value) ? value : value.toFixed(1)} min`;
}

function formatHours(minutes) {
  const hours = Number(minutes || 0) / 60;
  return `${hours < 10 ? hours.toFixed(1) : Math.round(hours)} h`;
}

function formatShortDate(date) {
  return date.toLocaleDateString("es-MX", { day: "2-digit", month: "short" });
}

function formatDayHeader(date) {
  return date.toLocaleDateString("es-MX", { weekday: "short", day: "2-digit", month: "short" });
}

function formatAvailability(date) {
  if (!date) return "Sin hueco";
  return `${formatShortDate(date)} ${formatTime(date)}`;
}

function compareOperations(a, b) {
  return (
    jobPriorityForOperation(a) - jobPriorityForOperation(b) ||
    String(a.ot).localeCompare(String(b.ot), "es", { numeric: true }) ||
    new Date(a.fechaReq || "9999-12-31") - new Date(b.fechaReq || "9999-12-31") ||
    sequenceSort(a, b)
  );
}

function sequenceSort(a, b) {
  return (
    Number(a.secuencia || 0) - Number(b.secuencia || 0) ||
    String(a.ct || "").localeCompare(String(b.ct || ""), "es", { numeric: true }) ||
    Number(a.num || 0) - Number(b.num || 0)
  );
}

function getJobSequence(op) {
  return currentPlanOperations()
    .filter((item) => item.ot === op.ot && !isPlanCompletedOperation(item))
    .sort((a, b) => sequenceSort(a, b) || opStart(a) - opStart(b));
}

function getPriorityJobs() {
  const operations = currentPlanOperations();
  const workOrders = Array.isArray(state.workOrders) ? state.workOrders : [];
  const materials = Array.isArray(state.materials) ? state.materials : [];
  const otKey = typeof materialOtKey === "function"
    ? materialOtKey
    : (value) => String(value || "").trim().toUpperCase();
  const signature = JSON.stringify({
    operationsLength: operations.length,
    workOrdersLength: workOrders.length,
    materialsLength: materials.length,
    selectedOts: state.selectedOts || [],
    lockedOts: state.lockedOts || [],
    lastSchedule: state.lastSchedule?.scheduledOts || [],
    dueOverrides: workOrders.map((workOrder) => [otKey(workOrder.ot), workOrder.dueDateOverride || workOrder.fechaEntregaAjustada || ""]),
    operationCatalogWarning: state.operationCatalogWarning || "",
    netSuiteChangeAlerts: (state.netSuiteChangeAlerts || []).map((alert) => [alert.ot, alert.severity, alert.summary]),
  });
  const cache = typeof priorityJobsCache === "undefined" ? getPriorityJobs.cache : priorityJobsCache;
  if (cache
      && cache.operations === operations
      && cache.workOrders === workOrders
      && cache.materials === materials
      && cache.signature === signature) {
    return cache.result;
  }
  const indexes = typeof planningStateIndexes === "function" ? planningStateIndexes() : null;
  const map = new Map();
  for (const op of operations) {
    const job = map.get(op.ot) || {
      ot: op.ot,
      ops: [],
    };
    job.ops.push(op);
    map.set(op.ot, job);
  }
  for (const workOrder of workOrders) {
    if (!workOrder.ot || map.has(workOrder.ot)) continue;
    map.set(workOrder.ot, {
      ot: workOrder.ot,
      ops: [],
      workOrderOnly: true,
    });
  }

  const result = [...map.values()]
    .map((job) => {
      const ops = job.ops.sort((a, b) => sequenceSort(a, b) || opStart(a) - opStart(b));
      const workOrder = indexes?.workOrdersByOt?.get(otKey(job.ot)) || workOrderForOt(job.ot);
      const firstOp = ops[0] || workOrderPlaceholderOperation(workOrder || { ot: job.ot });
      const materials = indexes?.materialsByOt?.get(otKey(job.ot)) || materialsForOt(job.ot);
      return {
        ...job,
        ops,
        firstOp,
        prioridad: jobPriority(ops),
        descripcion: workOrder?.description || "",
        parte: workOrder?.item || ops.find((op) => op.parte)?.parte || "",
        photoUrl: workOrder?.photoUrl || "",
        startDate: workOrder?.startDate || "",
        endDate: workOrder?.endDate || "",
        dueDate: effectiveWorkOrderDueDate(workOrder) || ops.find((op) => op.fechaReq)?.fechaReq || "",
        quantity: pendingPiecesForWorkOrder(workOrder),
        cts: uniq(ops.map((op) => op.ct).filter(Boolean)),
        operators: uniq(ops.map((op) => op.operador).filter(Boolean)),
        materials,
        materialBase: materials[0]?.component || "",
        status: jobStatusParaTarjeta(job.ot),
        // DECISION DEL USUARIO 2026-10-06: una OT SIN FICHA en `work_orders` no se programa, y
        // la tarjeta lo dice. No es una preferencia de estilo, son tres hechos medidos.
        //
        // MEDIDO 2026-10-05 (sonda): la OT 3092 tiene operaciones en `operations` y NO tiene fila
        // en `work_orders`, y salia en el backlog como "PLAN SIN ARTICULO" con el boton `+` ACTIVO.
        // Al pulsarlo, el camino de "Generar plan" (app.js:6057-6077) la saca del plan y avisa
        // "ya no esta en NetSuite": o sea que el boton ofrecia una accion que su propio resultado
        // revoca. El boton.enabled era un dato falso.
        //
        // Y la ausencia de fila NO significa "cerrada". Significa una de dos cosas: cerrada, o el
        // espejo la perdio. MEDIDO las dos: el 2026-10-05 con las 513 filas de RULE-SUP-051, y el
        // vaciado de RULE-SUP-048, `work_orders` quedo en 0 y desaparecieron TODAS. Tratar la
        // ausencia como cierre es la opcion (a) de la nota de RULES.md:257 y es la que borra el
        // taller entero, asi que no se puede automatizar. Marcar y excluir es la unica salida que
        // no inventa un dato.
        //
        // `sinFicha` sale de `workOrder`, que viene del MISMO `state.workOrders` que la pagina
        // lee; no hay una segunda consulta ni un segundo predicado. Y NO se confunde con
        // "cerrada": una OT cerrada con su fila (`cerrada: true`) sigue teniendo ficha, asi que
        // su causa sale por `status`, que es lo que ya decia el boton.
        sinFicha: !workOrder,
        movable: Boolean(workOrder) && isMovablePlanningStatus(jobStatusParaTarjeta(job.ot)),
        // `programmed` sigue siendo estado de las operaciones: una OT ya programada en el plan
        // no se toca aunque la ficha diga "En curso" (los candados de edicion usan ese dato).
        programmed: isProgrammedJobStatus(jobStatusForOt(job.ot)),
        // RULE-OT-051: cerrada SOLO si la ficha lo dice o NetSuite lo confirmo. Antes caia al
        // estatus de la primera operacion y una op "Completado" escondia la OT entera del
        // backlog (3583). Los jobs HUERFANOS (operaciones sin ficha) conservan el criterio de
        // antes via el fall-down, para no destapar OTs desaparecidas del espejo.
        closed: isConfirmedClosedWorkOrder(job.ot) || (!workOrder && isClosedJobStatus(jobStatusParaTarjeta(job.ot))),
        locked: isJobLocked(job.ot),
        firstSequence: ops[0]?.secuencia ?? "",
        lastSequence: ops[ops.length - 1]?.secuencia ?? "",
        // DECISION DEL USUARIO 2026-11-10: una operacion completada sigue LISTADA en "Detalle de OT"
        // (y en el borrador de una OT fija) pero NO consume tiempo de plan. El motor ya la ignora
        // (`filterExcludedOperations` usa isPlanCompletedOperation); esta suma es la que faltaba.
        minutes: ops.reduce((sum, op) => sum + (isPlanCompletedOperation(op) ? 0 : operationDuration(op)), 0),
        firstStart: opStart(firstOp),
      };
    })
    .sort(compareJobs);
  const next = { operations, workOrders, materials, signature, result };
  if (typeof priorityJobsCache === "undefined") getPriorityJobs.cache = next;
  else priorityJobsCache = next;
  return result;
}

function getSelectedPriorityJob() {
  const jobs = getPriorityJobs();
  if (!jobs.length) return null;
  const detailOt = materialOtKey(state.selectedDetailOt);
  if (detailOt) return jobs.find((job) => materialOtKey(job.ot) === detailOt) || null;
  const selectedOp = findOperation(state.selectedOperationId);
  if (selectedOp) return jobs.find((job) => job.ot === selectedOp.ot) || null;
  return jobs.find((job) => job.firstOp?.id === state.selectedOperationId)
    || null;
}

function workOrderPlaceholderOperation(workOrder) {
  return {
    id: `wo-placeholder-${workOrder?.ot || "sin-ot"}`,
    ot: String(workOrder?.ot || "").trim(),
    parte: String(workOrder?.item || "").trim(),
    descripcion: "Operaciones pendientes de cargar",
    secuencia: "",
    ct: "",
    prioridad: 999,
    fechaReq: effectiveWorkOrderDueDate(workOrder),
    cantTotal: pendingPiecesForWorkOrder(workOrder),
    cantPendiente: pendingPiecesForWorkOrder(workOrder),
    tiempoCiclo: 0,
    tiempoSetup: 0,
    tiempoProd: 0,
    tipoInsercion: "PENDIENTE_NETSUITE",
    estatus: workOrder?.status || "",
  };
}

function getMachineOptions(ops) {
  return uniq(compatibleMachineOptionsForOps(ops))
    .filter(Boolean)
    .sort((a, b) => machineSortValue(a) - machineSortValue(b) || a.localeCompare(b, "es", { numeric: true }));
}

function compatibleMachineOptionsForOps(ops) {
  const bendingOps = ops.filter(isBendingAppOperation);
  if (!bendingOps.length) return [];
  const activeMachines = state.machines.filter((machine) => machine.active !== false);
  const machineIds = uniq(activeMachines
    .map((machine) => machine.id || machine.machine || machine.maquina)
    .filter(Boolean));
  return machineIds.filter((machineId) =>
    normalizeStatus(machineId) !== "SIN_MAQUINA" &&
    !(String(machineId) === "1" && bendingOps.some((op) => String(op.ct) === "5459"))
  );
}

function machineSortValue(machine) {
  return normalizeStatus(machine) === "SIN_MAQUINA" ? -1 : 0;
}

function machineLabel(machine) {
  return normalizeStatus(machine) === "SIN_MAQUINA" ? "" : machine;
}

function getBulkMachineValue(ops) {
  const machines = uniq(ops.filter(isBendingAppOperation).map((op) => normalizeMachineValue(op.maquina, op)));
  if (!machines.length) return "";
  return machines.length === 1 ? machines[0] : "__MULTIPLE__";
}

function rememberLocalOtConfigurationEdit(ot) {
  const key = String(ot || "").trim();
  if (!key) return;
  state._locallyEditedOtConfigurations = [...new Set([...(state._locallyEditedOtConfigurations || []), key])];
}

const CAPABILITY_CONFIG_KEYS = [
  "configuredCapabilities",
  "customCapabilities",
  "hiddenCapabilities",
  "excludedCapabilities",
  "capacityModes",
  "matrix",
  "operators",
  "operatorProfiles",
  "operatorPerformance",
  "cts",
];

function rememberLocalCapabilityConfigEdit() {
  state._locallyEditedCapabilityConfig = true;
}

function captureLocalCapabilityConfig() {
  return CAPABILITY_CONFIG_KEYS.reduce((out, key) => {
    if (Object.prototype.hasOwnProperty.call(state, key)) out[key] = deepClone(state[key]);
    return out;
  }, {});
}

function restoreLocalCapabilityConfig(snapshot) {
  for (const [key, value] of Object.entries(snapshot || {})) state[key] = deepClone(value);
}

function applyMachineToJob(ot, machine) {
  const normalized = normalizeMachineValue(machine);
  const configuration = otConfigurationFor(ot);
  configuration.machine = normalized;
  configuration.updatedAt = new Date().toISOString();
  rememberLocalOtConfigurationEdit(ot);
  for (const op of state.operations.filter((item) => item.ot === ot && isBendingAppOperation(item))) {
    op.maquina = normalizeMachineValue(normalized, op);
    op.log = appendLog(op.log, "MAQUINA_OT_APP");
  }
}

function applyToolToJob(ot, tool, additionalTools = []) {
  const normalized = cleanToolValue(tool);
  const extras = additionalToolListValue(additionalTools).filter((item) => normalizeStatus(additionalToolHerramental(item)) !== normalizeStatus(normalized));
  const configuration = otConfigurationFor(ot);
  configuration.herramental = normalized;
  configuration.additionalHerramentales = extras;
  configuration.updatedAt = new Date().toISOString();
  rememberLocalOtConfigurationEdit(ot);
  state.operations = window.PlanningWorkflowCore.applyDraftToolSelection(state.operations, ot, normalized, ["5459", "5527"], extras);
  const bendingOps = state.operations.filter((item) => item.ot === ot && isBendingAppOperation(item));
  const part = String(bendingOps[0]?.parte || workOrderForOt(ot)?.item || "").trim().toUpperCase();
  if (part && normalized) {
    const existing = state.toolCatalog.find((item) => item.active !== false && normalizeStatus(item.part || item.parte) === normalizeStatus(part) && cleanToolValue(item.herramental) === normalized);
    if (!existing) state.toolCatalog.push({
      id: uid("tool"), part, herramental: normalized, kitHerramental: getOtKitValue(bendingOps),
      toolSetupMinutes: 0, kitSetupMinutes: 0, active: true,
    });
  }
  for (const extra of extras) {
    const extraTool = additionalToolHerramental(extra);
    if (!part || !extraTool) continue;
    const existing = state.toolCatalog.find((item) => item.active !== false && normalizeStatus(item.part || item.parte) === normalizeStatus(part) && cleanToolValue(item.herramental) === extraTool);
    if (!existing) state.toolCatalog.push({
      id: uid("tool"), part, herramental: extraTool, kitHerramental: getOtKitValue(bendingOps),
      toolSetupMinutes: 0, kitSetupMinutes: 0, active: true,
    });
  }
  if (state.preparedPlanningByOt) delete state.preparedPlanningByOt[ot];
  for (const op of bendingOps) op.log = appendLog(op.log, "HERRAMENTAL_OT_APP");
}

function jobAdditionalToolMarkup(value, index, options, machines = []) {
  const entry = additionalToolEntryValue(value);
  const optionsId = `jobToolOptionsExtra_${index}`;
  const machineOptions = (machines || []).map((machine) => `<option value="${escapeHtml(machine)}"${machine === entry.machine ? " selected" : ""}>${escapeHtml(machineLabel(machine))}</option>`).join("");
  return `<div class="job-tool-extra-row">
    <input data-job-tool-extra list="${escapeHtml(optionsId)}" type="text" value="${escapeHtml(entry.herramental)}" placeholder="Otro herramental" autocomplete="off">
    <datalist id="${escapeHtml(optionsId)}">${(options || []).map((tool) => `<option value="${escapeHtml(tool)}"></option>`).join("")}</datalist>
    <select data-job-tool-extra-machine aria-label="Maquina del herramental adicional"><option value="">Misma maquina</option>${machineOptions}</select>
    <button class="icon-button" type="button" data-remove-job-tool aria-label="Eliminar herramental adicional">X</button>
  </div>`;
}

function currentJobAdditionalTools() {
  return additionalToolListValue([...els.selectedJobPanel.querySelectorAll(".job-tool-extra-row")].map((row) => ({
    herramental: row.querySelector("[data-job-tool-extra]")?.value,
    machine: row.querySelector("[data-job-tool-extra-machine]")?.value,
  })));
}

function getOtKitValue(ops) {
  return ops.filter(operationUsesOtKit).map((op) => cleanToolValue(op.kitHerramental)).find(Boolean) || "";
}

function applyKitToJob(ot, kit, pending = false) {
  const normalized = cleanToolValue(kit);
  const configuration = otConfigurationFor(ot);
  configuration.kitHerramental = pending ? "" : normalized;
  configuration.kitPending = pending;
  configuration.updatedAt = new Date().toISOString();
  rememberLocalOtConfigurationEdit(ot);
  for (const op of state.operations.filter((item) => item.ot === ot && operationUsesOtKit(item))) {
    op.kitHerramental = pending ? "" : normalized;
    op.kitPending = pending;
    op.log = appendLog(op.log, "KIT_OT_APP");
  }
}

function isBendingAppOperation(op) {
  if (window.PlannerCore?.isBendingOperationResolved) return window.PlannerCore.isBendingOperationResolved(state, op);
  if (window.PlannerCore?.isBendingOperation) return window.PlannerCore.isBendingOperation(op);
  return ["5459", "5527"].includes(String(op.ct || ""));
}

function operationUsesOtKit(op) {
  return isBendingAppOperation(op);
}

function isBendingCapability(capability) {
  return ["5459", "5527"].includes(String(capability.ct || ""));
}

function otConfigurationFor(ot) {
  const key = String(ot || "").trim();
  if (!state.otConfigurations[key]) {
    state.otConfigurations[key] = {
      ot: key,
      machine: "",
      herramental: "",
      additionalHerramentales: [],
      kitHerramental: "",
      kitPending: false,
      subcontractType: "",
      subcontractDays: 0,
      updatedAt: "",
    };
  }
  return state.otConfigurations[key];
}

// Lectura NO mutante de la captura comercial POR OT (RULE-OT-056): intenta con la clave cruda
// (como se escribe en applyCommercialPlanningRequirement y prepareJobForPlanning) y cae a la
// normalizada por si el estado llego con otra forma de llave.
function otCommercialConfigurationFor(ot) {
  const raw = String(ot || "").trim();
  const direct = state.otConfigurations?.[raw];
  if (direct && typeof direct === "object") return direct;
  const normalized = materialOtKey(ot);
  if (normalized && normalized !== raw) return state.otConfigurations?.[normalized] || null;
  return null;
}

function normalizeArticleConfigurations(source) {
  const out = {};
  if (!source || typeof source !== "object") return out;
  for (const [key, item] of Object.entries(source)) {
    const article = articleKeyForPart(item?.article || item?.articulo || key);
    if (!article) continue;
    out[article] = {
      article,
      jobType: String(item.jobType || item.tipoOt || "").trim().toUpperCase(),
      planningType: String(item.planningType || item.tipoTrabajo || "").trim().toUpperCase(),
      manualUnitPrice: Math.max(0, Number(item.manualUnitPrice || item.precioManual || 0)),
      // Precio de venta que dejo el ultimo sync. No es un precio escrito por una persona y
      // se actualiza tambien cuando baja (RULE-REP-021).
      referenceSalePrice: Math.max(0, Number(item.referenceSalePrice || item.precioRefVenta || 0)),
      updatedAt: String(item.updatedAt || item.actualizado || ""),
    };
  }
  return out;
}

function migrateLegacyCommercialOtConfigurations() {
  for (const [ot, configuration] of Object.entries(state.otConfigurations || {})) {
    if (!configuration || typeof configuration !== "object") continue;
    const hasCommercial = configuration.jobType || configuration.tipoOt || configuration.planningType || configuration.tipoTrabajo || Number(configuration.manualUnitPrice || configuration.precioManual) > 0;
    if (!hasCommercial) continue;
    const article = articleForOt(ot);
    if (!article) continue;
    const articleConfig = articleConfigurationFor(article);
    if (!articleConfig.jobType) articleConfig.jobType = String(configuration.jobType || configuration.tipoOt || "").trim().toUpperCase();
    if (!articleConfig.planningType) articleConfig.planningType = String(configuration.planningType || configuration.tipoTrabajo || "").trim().toUpperCase();
    if (!(articleConfig.manualUnitPrice > 0)) articleConfig.manualUnitPrice = Math.max(0, Number(configuration.manualUnitPrice || configuration.precioManual || 0));
    articleConfig.updatedAt = articleConfig.updatedAt || String(configuration.updatedAt || configuration.actualizado || new Date().toISOString());
    delete configuration.jobType;
    delete configuration.tipoOt;
    delete configuration.planningType;
    delete configuration.tipoTrabajo;
    delete configuration.manualUnitPrice;
    delete configuration.precioManual;
  }
}

function articleForOt(ot) {
  const operationPart = state.operations.find((op) => String(op.ot) === String(ot))?.parte;
  return articleKeyForPart(operationPart || workOrderForOt(ot)?.item || "");
}

function articleKeyForPart(part) {
  return String(part || "").trim().toUpperCase();
}

function articleConfigurationFor(part) {
  const article = articleKeyForPart(part);
  if (!article) {
    return { article: "", jobType: "", planningType: "", manualUnitPrice: 0, updatedAt: "" };
  }
  if (!state.articleConfigurations[article]) {
    state.articleConfigurations[article] = {
      article,
      jobType: "",
      planningType: "",
      manualUnitPrice: 0,
      updatedAt: "",
    };
  }
  return state.articleConfigurations[article];
}

function articleConfigurationValue(part) {
  const article = articleKeyForPart(part);
  return article ? (state.articleConfigurations?.[article] || {}) : {};
}

function applySubcontractToJob(ot, type, days) {
  const configuration = otConfigurationFor(ot);
  configuration.subcontractType = String(type || "").trim().toUpperCase();
  configuration.subcontractDays = Math.max(0, Math.min(90, Math.round(Number(days) || 0)));
  configuration.updatedAt = new Date().toISOString();
  rememberLocalOtConfigurationEdit(ot);
  const jobOperations = state.operations.filter((item) => item.ot === ot);
  const part = String(jobOperations[0]?.parte || workOrderForOt(ot)?.item || "").trim().toUpperCase();
  if (part && configuration.subcontractType && configuration.subcontractDays > 0) {
    const existing = state.subcontracts.find((item) =>
      item.active !== false &&
      normalizeStatus(item.part) === normalizeStatus(part) &&
      normalizeStatus(item.name) === normalizeStatus(configuration.subcontractType)
    );
    if (existing) {
      existing.days = configuration.subcontractDays;
      existing.active = true;
    } else {
      state.subcontracts.push({
        id: uid("sub"),
        part,
        name: configuration.subcontractType,
        days: configuration.subcontractDays,
        keywords: configuration.subcontractType,
        active: true,
      });
    }
  }
  for (const op of jobOperations) {
    if (!isSubcontractAppOperation(op)) continue;
    op.subcontractType = configuration.subcontractType;
    op.subcontractDays = configuration.subcontractDays;
    op.operador = "SUBCONTRATO";
    op.maquina = "";
    op.log = appendLog(op.log, "SUBCONTRATO_OT_APP");
  }
}

function normalizeOtResourceAssignments() {
  const sourceConfigurations = state.otConfigurations || {};
  const nextConfigurations = {};
  const operationsByOt = new Map();
  for (const op of state.operations) {
    if (!operationsByOt.has(op.ot)) operationsByOt.set(op.ot, []);
    operationsByOt.get(op.ot).push(op);
  }
  for (const [ot, operations] of operationsByOt.entries()) {
    const bendingOps = operations.filter(isBendingAppOperation);
    operations.filter((op) => !isBendingAppOperation(op)).forEach((op) => {
      op.herramental = "";
      op.kitHerramental = "";
      op.kitPending = false;
    });
    const storedKey = Object.keys(sourceConfigurations).find((key) => normalizeStatus(key) === normalizeStatus(ot));
    const stored = storedKey ? sourceConfigurations[storedKey] : null;
    const derivedMachine = bendingOps
      .map((op) => normalizeMachineValue(op.maquina, op))
      .find(Boolean) || "";

    const kitOps = operations.filter(operationUsesOtKit);
    const derivedKit = kitOps.map((op) => cleanToolValue(op.kitHerramental)).find(Boolean) || "";
    const derivedPending = !derivedKit && kitOps.some((op) => op.kitPending === true);
    const subcontractOps = operations.filter(isSubcontractAppOperation);
    const configuration = {
      ot,
      // RULE-OT-060: una fila con `machine` vacia NO debe pisar la maquina que ya tienen las
      // operaciones de doblez (esa fila vacia la creaba el dialogo al confirmar sin seleccion
      // o una simple lectura con otConfigurationFor); si la fila trae maquina, sigue mandando.
      machine: stored ? (normalizeMachineValue(stored.machine || stored.maquina) || derivedMachine) : derivedMachine,
      herramental: stored ? cleanToolValue(stored.herramental || stored.tool) : (bendingOps.map((op) => cleanToolValue(op.herramental)).find(Boolean) || ""),
      additionalHerramentales: stored ? additionalToolListValue(stored.additionalHerramentales || stored.herramentalesExtra) : additionalToolListValue(bendingOps.find((op) => additionalToolListValue(op.additionalHerramentales).length)?.additionalHerramentales),
      kitHerramental: stored ? cleanToolValue(stored.kitHerramental || stored.kit) : derivedKit,
      kitPending: stored ? stored.kitPending === true : derivedPending,
      subcontractType: stored
        ? String(stored.subcontractType || stored.tipoSubcontrato || "").trim().toUpperCase()
        : String(subcontractOps.find((op) => op.subcontractType)?.subcontractType || "").trim().toUpperCase(),
      subcontractDays: stored
        ? Math.max(0, Math.round(Number(stored.subcontractDays || stored.diasSubcontrato) || 0))
        : Math.max(0, Math.round(Number(subcontractOps.find((op) => Number(op.subcontractDays) > 0)?.subcontractDays || 0))),
      updatedAt: String(stored?.updatedAt || stored?.actualizado || ""),
      // RULE-OT-056: la captura comercial POR OT se conserva en el rebuild de otConfigurations;
      // normalizar corre al inicio de cada preparacion y no debe borrar lo confirmado por OT.
      jobType: stored ? String(stored.jobType || "").trim().toUpperCase() : "",
      planningType: stored ? String(stored.planningType || "").trim().toUpperCase() : "",
      manualUnitPrice: stored ? Math.max(0, Number(stored.manualUnitPrice || 0)) : 0,
      commercialCapturedAt: stored ? String(stored.commercialCapturedAt || "") : "",
    };
    if (configuration.kitPending) configuration.kitHerramental = "";
    nextConfigurations[ot] = configuration;
    bendingOps.forEach((op) => { op.maquina = normalizeMachineValue(configuration.machine, op); });
    bendingOps.forEach((op) => {
      if (op.generatedAdditionalTool === true) return;
      op.herramental = configuration.herramental;
      op.additionalHerramentales = configuration.additionalHerramentales;
    });
    kitOps.forEach((op) => {
      op.kitHerramental = configuration.kitHerramental;
      op.kitPending = configuration.kitPending;
    });
    operations.filter((op) => !isBendingAppOperation(op) && op.tipoInsercion !== "CAMBIO_HERRAMENTAL").forEach((op) => {
      op.maquina = "";
    });
    subcontractOps.forEach((op) => {
      op.subcontractType = configuration.subcontractType;
      op.subcontractDays = configuration.subcontractDays;
      op.operador = "SUBCONTRATO";
      op.maquina = "";
    });
  }
  state.otConfigurations = nextConfigurations;
}

function normalizeMachineValue(value, op) {
  const machine = String(value || "").trim();
  if (!machine || normalizeStatus(machine) === "SIN_MAQUINA") return "";
  if (op && String(op.ct) === "5459" && machine === "1") return "";
  return machine;
}

function getJobToolGroups(ops) {
  const map = new Map();
  for (const op of ops) {
    const label = toolLabel(op);
    if (label === "SIN HERRAMENTAL") continue;
    const current = map.get(label) || { label, count: 0 };
    current.count += 1;
    map.set(label, current);
  }
  return [...map.values()].sort((a, b) => a.label.localeCompare(b.label, "es", { numeric: true }));
}

function materialsForOt(ot) {
  const key = materialOtKey(ot);
  if (typeof planningStateIndexes === "function") return planningStateIndexes().materialsByOt.get(key) || [];
  return state.materials.filter((material) => materialOtKey(material.ot) === key);
}

function workOrderForOt(ot) {
  const key = materialOtKey(ot);
  if (typeof planningStateIndexes === "function") return planningStateIndexes().workOrdersByOt.get(key) || null;
  return state.workOrders.find((item) => materialOtKey(item.ot) === key) || null;
}

function pendingPiecesForWorkOrder(workOrder) {
  if (!workOrder) return 0;
  if (Number.isFinite(Number(workOrder.pendingQuantity))) return Math.max(0, Number(workOrder.pendingQuantity));
  return Math.max(0, Number(workOrder.quantity || 0) - Number(workOrder.builtQuantity || 0));
}

function invoiceUnitPriceForOt(ot) {
  const workOrder = workOrderForOt(ot);
  return Math.max(Math.max(0, Number(workOrder?.lastSalePrice || 0)), Math.max(0, Number(workOrder?.averageSalePrice || 0)));
}

function effectiveUnitPriceForOt(ot) {
  const invoicePrice = invoiceUnitPriceForOt(ot);
  if (invoicePrice >= 1) return invoicePrice;
  const manualPrice = Math.max(0, Number(articleConfigurationValue(articleForOt(ot)).manualUnitPrice || 0));
  if (manualPrice >= 1) return manualPrice;
  // MEDIDO 2026-10-30: las OTs cerradas no estan en state.workOrders, asi que invoicePrice
  // da 0 aunque el 1766 tenga su precio, y la exportacion del plan quedaba en 0 aunque el
  // catalogo ya traia el precio de venta (referenceSalePrice). Se cae ahi como ultima fuente,
  // lo mismo que hace weeklyJobSummary (RULE-REP-021) y releaseRealUnitPrice.
  return Math.max(0, Number(articleConfigurationValue(articleForOt(ot)).referenceSalePrice || 0));
}

function amountForOt(ot) {
  return effectiveUnitPriceForOt(ot) * pendingPiecesForWorkOrder(workOrderForOt(ot));
}

function effectiveWorkOrderDueDate(workOrder) {
  return normalizeOtDate(workOrder?.dueDateOverride || workOrder?.dueDate);
}

function applyWorkOrderDueDates() {
  const dueDateByOt = new Map(state.workOrders.map((item) => [materialOtKey(item.ot), effectiveWorkOrderDueDate(item)]));
  for (const op of state.operations) {
    if (String(op.tipoInsercion || "").toUpperCase() === "CAMBIO_HERRAMENTAL") continue;
    const dueDate = dueDateByOt.get(materialOtKey(op.ot));
    if (dueDate) op.fechaReq = dueDate;
  }
}

function mergeWorkOrderOverrides(incoming) {
  const existingByOt = new Map((state.workOrders || []).map((item) => [materialOtKey(item.ot), item]));
  return incoming.map((item) => {
    const existing = existingByOt.get(materialOtKey(item.ot));
    const hasImportedOverride = Object.prototype.hasOwnProperty.call(item, "dueDateOverride") || Object.prototype.hasOwnProperty.call(item, "fechaEntregaAjustada");
    return {
      ...item,
      dueDateOverride: hasImportedOverride
        ? (item.dueDateOverride || item.fechaEntregaAjustada || "")
        : (existing?.dueDateOverride || ""),
    };
  });
}

function updateWorkOrderDueDate(ot, value) {
  const workOrder = workOrderForOt(ot);
  if (!workOrder) return;
  checkpointState();
  const requestedDate = normalizeOtDate(value);
  const netSuiteDate = normalizeOtDate(workOrder.dueDate);
  workOrder.dueDateOverride = requestedDate && requestedDate !== netSuiteDate ? requestedDate : "";
  const effectiveDate = effectiveWorkOrderDueDate(workOrder);
  for (const op of state.operations.filter((item) => item.ot === ot && item.tipoInsercion !== "CAMBIO_HERRAMENTAL")) {
    if (effectiveDate) op.fechaReq = effectiveDate;
    op.log = appendLog(op.log, workOrder.dueDateOverride ? "FECHA_ENTREGA_AJUSTADA_APP" : "FECHA_ENTREGA_NETSUITE_APP");
  }
  saveAndRender(workOrder.dueDateOverride ? "Fecha de entrega ajustada" : "Fecha de entrega restaurada desde NetSuite", "ot-config");
}

function materialBaseForOt(ot) {
  return materialsForOt(ot)[0]?.component || "";
}

function materialOtKey(value) {
  return String(value || "").trim().toUpperCase();
}

function normalizeKey(value) {
  if (typeof window !== "undefined" && typeof window.PlannerCore?.normalizeKey === "function") {
    return window.PlannerCore.normalizeKey(value);
  }
  return String(value || "").trim().toUpperCase();
}

function formatMaterialQuantity(value) {
  const numeric = Number(value || 0);
  return Number.isInteger(numeric) ? String(numeric) : numeric.toLocaleString("es-MX", { maximumFractionDigits: 3 });
}

function formatOtDateValue(value) {
  const parsed = parseDate(value);
  if (!parsed) return "SIN FECHA";
  return new Date(parsed.year, parsed.month - 1, parsed.day).toLocaleDateString("es-MX", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });
}

function toolLabel(op) {
  const herr = cleanToolValue(op.herramental);
  const kit = cleanToolValue(op.kitHerramental);
  if (!herr && !kit) return "SIN HERRAMENTAL";
  return `${herr || "SIN_HERR"} / ${kit || (op.kitPending ? "KIT_PENDIENTE" : "SIN_KIT")}`;
}

function jobToolMiniHtml(job) {
  const bendingOps = (job?.ops || []).filter(isBendingAppOperation);
  if (!bendingOps.length) return "";
  const tool = cleanToolValue(window.PlanningWorkflowCore.effectiveJobTool(state, job, ["5459", "5527"]));
  if (!tool) return "";
  return `<span class="queue-tool-mini" title="Herramental seleccionado: ${escapeHtml(tool)}">Herr. <strong>${escapeHtml(tool)}</strong></span>`;
}

function cleanToolValue(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  const upper = text.toUpperCase();
  if (["NO", "N/A", "NA", "-", "VACIO", "VACÍO"].includes(upper)) return "";
  return text;
}

function additionalToolEntryValue(value) {
  if (value && typeof value === "object") {
    return {
      herramental: cleanToolValue(value.herramental || value.tool),
      machine: normalizeMachineValue(value.machine || value.maquina),
    };
  }
  return { herramental: cleanToolValue(value), machine: "" };
}

function additionalToolHerramental(value) {
  return additionalToolEntryValue(value).herramental;
}

function additionalToolListValue(value) {
  let values = value;
  if (typeof value === "string") {
    const text = value.trim();
    if (!text) return [];
    try { values = JSON.parse(text); } catch (_) { values = text.split(/[,+;|]/); }
  }
  if (!Array.isArray(values)) values = [];
  const out = [];
  const seen = new Set();
  for (const item of values) {
    const entry = additionalToolEntryValue(item);
    if (!entry.herramental) continue;
    const key = `${normalizeStatus(entry.herramental)}|${normalizeStatus(entry.machine)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry.machine ? entry : entry.herramental);
  }
  return out;
}

function toolListValue(value) {
  let values = value;
  if (typeof value === "string") {
    const text = value.trim();
    if (!text) return [];
    try { values = JSON.parse(text); } catch (_) { values = text.split(/[,+;|]/); }
  }
  if (!Array.isArray(values)) values = [];
  return uniq(values.map(cleanToolValue).filter(Boolean));
}

function normalizeToolFields(maquina, herramental, kitHerramental) {
  const machine = String(maquina || "").trim();
  const herr = cleanToolValue(herramental);
  const kit = cleanToolValue(kitHerramental);
  const isNumber = (value) => /^\d+(?:\.\d+)?$/.test(String(value || "").trim());
  if (!machine && isNumber(herr) && kit) {
    return { maquina: herr, herramental: kit, kitHerramental: "" };
  }
  return { maquina: machine, herramental: herr, kitHerramental: kit };
}

function compareJobs(a, b) {
  const dueA = normalizeOtDate(a.dueDate || a.firstOp?.fechaReq) || "9999-12-31";
  const dueB = normalizeOtDate(b.dueDate || b.firstOp?.fechaReq) || "9999-12-31";
  return dueA.localeCompare(dueB) || String(a.ot).localeCompare(String(b.ot), "es", { numeric: true });
}

function jobMatchesSearch(job, query) {
  if (!query) return true;
  const haystack = [
    job.ot,
    job.parte,
    job.descripcion,
    job.materialBase,
    job.cts.join(" "),
    job.operators.join(" "),
  ].join(" ").toLowerCase();
  return haystack.includes(query);
}

function jobPriority(ops) {
  if (!ops.length) return 999;
  return Math.min(...ops.map((op) => normalizePriority(op.prioridad)), 999);
}

function jobPriorityForOperation(op) {
  return jobPriority(currentPlanOperations().filter((item) => item.ot === op.ot));
}

function jobPriorityForOt(ot) {
  const operations = currentPlanOperations().filter((item) => item.ot === ot);
  return operations.length ? jobPriority(operations) : 999;
}

function isJobSelected(ot) {
  return state.selectedOts.includes(ot);
}

function getScheduledOts() {
  const generated = Array.isArray(state.lastSchedule?.scheduledOts) ? state.lastSchedule.scheduledOts : [];
  return uniq(generated).filter((ot) => state.selectedOts.includes(ot));
}

function isJobScheduled(ot) {
  if (window.PlannerCore?.isOtScheduled) return window.PlannerCore.isOtScheduled(state, ot);
  if (!state.selectedOts.includes(ot)) return false;
  if (Array.isArray(state.lastSchedule?.scheduledOts) && state.lastSchedule.scheduledOts.includes(ot)) return true;
  return false;
}

function isJobLocked(ot) {
  return state.lockedOts.includes(ot);
}

function otHasCompletedOperation(ot) {
  if (Array.isArray(state.operations)) {
    if (state.operations.some((op) => String(op.ot) === ot && isPlanCompletedOperation(op))) return true;
  }
  const statuses = state.operationPlanStatuses || {};
  return Object.keys(statuses).some((statusKey) =>
    String(statuses[statusKey]?.ot) === ot && statuses[statusKey]?.status === "COMPLETADA_PLAN");
}

function otHasPendingOperation(ot) {
  if (Array.isArray(state.operations)) {
    if (state.operations.some((op) => String(op.ot) === ot && !isPlanCompletedOperation(op))) return true;
  }
  const statuses = state.operationPlanStatuses || {};
  return Object.keys(statuses).some((statusKey) =>
    String(statuses[statusKey]?.ot) === ot && statuses[statusKey]?.status !== "COMPLETADA_PLAN");
}

function normalizeStatus(value) {
  return String(value || "PLAN").trim().toUpperCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

function normalizeOperatorPerformance(source, operators) {
  const normalized = {};
  for (const [key, value] of Object.entries(source && typeof source === "object" ? source : {})) {
    const direct = Number(value);
    if (Number.isFinite(direct) && direct > 0) normalized[key] = Math.max(1, Math.min(300, direct));
  }
  for (const operator of operators || []) {
    if (!Number.isFinite(Number(normalized[operator]))) normalized[operator] = 100;
  }
  return normalized;
}

function normalizeOperatorProfiles(source, operators) {
  const profiles = {};
  const input = source && typeof source === "object" ? source : {};
  for (const resource of operators || []) {
    const current = input[resource] && typeof input[resource] === "object" ? input[resource] : {};
    profiles[resource] = {
      name: String(current.name || current.nombre || resource).trim() || resource,
      category: normalizeResourceCategory(current.category || current.categoria || defaultResourceCategory(resource)),
    };
  }
  return profiles;
}

function defaultResourceCategory(resource) {
  const normalized = normalizeStatus(resource);
  if (/AJUST/.test(normalized)) return "FUERA_DE_PLAN";
  return /PINTURA|ACABADO/.test(normalized) ? "ACABADOS" : "TD";
}

function normalizeResourceCategory(value) {
  const normalized = normalizeStatus(value).replace(/\s+/g, "_");
  return RESOURCE_CATEGORIES.includes(normalized) ? normalized : "TD";
}

function resourceCategoryFor(resource) {
  return normalizeResourceCategory(state.operatorProfiles?.[resource]?.category || defaultResourceCategory(resource));
}

function resourceIsInPlan(resource) {
  return resourceCategoryFor(resource) !== "FUERA_DE_PLAN";
}

function isClosedJobStatus(status) {
  const normalized = normalizeStatus(status);
  return ["CERRAD", "CLOSED", "COMPLETE", "COMPLETADO"].some((blocked) => normalized.includes(blocked));
}

function isProgrammedJobStatus(status) {
  const normalized = normalizeStatus(status);
  return normalized.includes("PROGRAMAD") || normalized.includes("SCHEDULED");
}

function isPlannedJobStatus(status) {
  const normalized = normalizeStatus(status);
  return normalized.includes("PLANIFICAD") || normalized.includes("PLANNED");
}

function isMovablePlanningStatus(status) {
  return PlannerCore.isMovablePlanningStatus(status);
}

// UNA OT ESTA CERRADA SOLO SI SU FICHA LO DICE, O SI NETSUITE YA LO CONFIRMO (RULE-OT-051).
// Se separa de isMovablePlanningStatus a proposito: aquella pregunta por el estatus de la
// OT PERO CAE AL ESTATUS DE SUS OPERACIONES cuando la ficha no dice nada (jobStatusFromOperations
// arma [workOrderStatus, ...estatus de operaciones] y se queda con el primero que parezca
// cerrada). Para PROGRAMAR eso esta bien, porque una operacion completada de verdad implica
// trabajo terminado. Para BORRAR LA OT de la cola no: una sola operacion mal puesta quitaba el
// trabajo entero del plan sin confirmacion.
// DECISION DEL USUARIO 2026-10-08 (OT 3583): cuando la ficha existe y esta abierta, su estatus
// manda tambien para PROGRAMAR (ver jobStatusParaTarjeta); el fall-down queda solo para ficha
// ausente o cerrada.
function isConfirmedClosedWorkOrder(ot) {
  const ficha = state.workOrders.find((item) => materialOtKey(item?.ot) === materialOtKey(ot));
  if (ficha && isClosedJobStatus(ficha.status)) return true;
  // Si NetSuite ya lo confirmo en una sincronizacion anterior, sigue siendo cierto.
  if (String(state.closedWorkOrderSummaries?.[materialOtKey(ot)]?.ot || "").trim()) return true;
  return false;
}

function jobStatusFromOperations(ot, operations, workOrders = []) {
  const workOrderStatus = String((workOrders || []).find((item) => materialOtKey(item.ot) === materialOtKey(ot))?.status || "").trim();
  const statuses = [workOrderStatus, ...(operations || [])
    .filter((op) => op.ot === ot && op.tipoInsercion !== "CAMBIO_HERRAMENTAL")
    .map((op) => String(op.estatus || "PLAN").trim())
    .filter(Boolean)].filter(Boolean);
  return statuses.find(isClosedJobStatus) || statuses.find(isProgrammedJobStatus) || statuses.find(isPlannedJobStatus) || statuses[0] || "PLAN";
}

function jobStatusForOt(ot) {
  return jobStatusFromOperations(ot, currentPlanOperations(), state.workOrders);
}

// DECISION DEL USUARIO 2026-10-08 (OT 3583): para mostrar un trabajo y decidir si se puede
// programar, manda el estatus de la FICHA cuando la ficha existe y esta abierta. El fall-down
// a las operaciones (jobStatusFromOperations) solo aplica cuando la ficha no esta o dice
// cerrada: una sola operacion "Completado" sobre una ficha "En curso" no es una OT cerrada
// (RULE-OT-051; el mismo razonamiento esta en scheduleCurrentPlanImpl, 6172-6179).
function jobStatusParaTarjeta(ot) {
  const ficha = state.workOrders.find((item) => materialOtKey(item?.ot) === materialOtKey(ot));
  const fichaStatus = String(ficha?.status || "").trim();
  if (fichaStatus && !isClosedJobStatus(fichaStatus)) return fichaStatus;
  return jobStatusForOt(ot);
}

function matchesStatusFilter(job, filter) {
  if (filter === "TODOS") return true;
  return job.movable;
}

function selectedJobOt() {
  const detailOt = materialOtKey(state.selectedDetailOt);
  if (detailOt) return getPriorityJobs().find((job) => materialOtKey(job.ot) === detailOt)?.ot || "";
  return findOperation(state.selectedOperationId)?.ot
    || getPriorityJobs().find((job) => job.firstOp?.id === state.selectedOperationId)?.ot
    || "";
}

function netSuiteChangeAlertForOt(ot) {
  const key = materialOtKey(ot);
  return (state.netSuiteChangeAlerts || []).find((alert) => materialOtKey(alert.ot) === key) || null;
}

function netSuiteChangeBadgeHtml(ot) {
  const alert = netSuiteChangeAlertForOt(ot);
  if (!alert) return "";
  const high = normalizeStatus(alert.severity) === "ALTA";
  return `<span class="netsuite-change-badge${high ? " high" : ""}" title="${escapeHtml(alert.summary)}">Cambio NS</span>`;
}

function workOrderSyncWarningForOt(ot) {
  const key = materialOtKey(ot);
  return (state.workOrderSyncWarnings || []).find((warning) => materialOtKey(warning.ot) === key) || null;
}

function hasClosedWorkOrderSyncWarning(ot) {
  return workOrderSyncWarningForOt(ot)?.type === "CLOSED_KEPT";
}

function workOrderSyncWarningHtml(ot) {
  const warning = workOrderSyncWarningForOt(ot);
  if (!warning) return "";
  const message = warning.type === "QUANTITY_REJECTED"
    ? "Cantidad diferente en NetSuite"
    : warning.type === "CLOSED_KEPT" ? "Cerrada o no encontrada en NetSuite" : "";
  return message ? `<span class="work-order-sync-warning">${message}</span>` : "";
}

function suggestedPlanningTypeForJob(job) {
  const text = [job?.parte, job?.descripcion, job?.materialBase, job?.status]
    .map((value) => normalizeStatus(value))
    .join(" ");
  if (text.includes("PROTOTIPO")) return "PROTOTIPO";
  if (text.includes("URGENTE") || text.includes("EXPEDIT") || text.includes("HOT")) return "EXPEDITADO";
  return "";
}

function jobDisplayType(job) {
  const config = articleConfigurationValue(job.parte);
  const configured = String(config.planningType || config.tipoTrabajo || "").trim().toUpperCase();
  const text = [configured, job.parte, job.descripcion, job.materialBase, job.status]
    .map((value) => normalizeStatus(value))
    .join(" ");
  if (text.includes("PROTOTIPO")) return "PROTOTIPO";
  if (text.includes("URGENTE") || text.includes("EXPEDIT") || text.includes("HOT")) return "EXPEDITADO";
  return configured === "NORMAL" ? "" : configured;
}

function jobTypeClass(type) {
  const key = normalizeStatus(type);
  if (key === "PROTOTIPO") return "job-type-tag--prototype";
  if (key === "URGENTE" || key === "EXPEDITADO" || key === "EXPEDITACION") return "job-type-tag--urgent";
  return "job-type-tag--line";
}

function jobTypeTagHtml(job) {
  const type = jobDisplayType(job);
  if (!type) return "";
  return `<span class="job-type-tag ${jobTypeClass(type)}">${escapeHtml(type)}</span>`;
}

function jobScheduledFinish(job) {
  const finishes = currentPlanOperations(job?.ops || [])
    .map(opEnd)
    .filter(Boolean)
    .sort((a, b) => b - a);
  return finishes[0] || null;
}

function jobRiskLevel(job) {
  const nsAlert = netSuiteChangeAlertForOt(job.ot);
  const finish = jobScheduledFinish(job);
  const due = parseDate(job.dueDate);
  if (due && finish) {
    const dueEnd = new Date(due.year, due.month - 1, due.day, 23, 59, 59);
    if (finish > dueEnd) return { level: "ROJO", label: "Termina despues de la necesidad" };
  }
  if (isJobSelected(job.ot) && !isJobScheduled(job.ot)) {
    return { level: "AMARILLO", label: "En planeado, pendiente de generar programa" };
  }
  if (nsAlert) {
    return { level: normalizeStatus(nsAlert.severity) === "ALTA" ? "ROJO" : "AMARILLO", label: nsAlert.summary || "Cambio detectado en NetSuite" };
  }
  if (finish && due) return { level: "VERDE", label: "Dentro de fecha" };
  return { level: "NEUTRO", label: "Sin riesgo calculado" };
}

function riskClass(level) {
  const key = normalizeStatus(level);
  if (key === "ROJO" || key === "CRITICAL") return "risk-dot--critical";
  if (key === "AMARILLO" || key === "WARNING") return "risk-dot--warning";
  if (key === "VERDE" || key === "OK") return "risk-dot--ok";
  return "risk-dot--neutral";
}

function jobRiskCardClass(job) {
  const level = jobRiskLevel(job).level;
  return level === "ROJO" ? "job-risk--critical" : level === "AMARILLO" ? "job-risk--warning" : "";
}

function jobRiskIndicatorHtml(job) {
  const risk = jobRiskLevel(job);
  if (risk.level === "NEUTRO") return "";
  return `<span class="risk-dot ${riskClass(risk.level)}" title="${escapeHtml(risk.label)}"></span>`;
}

function resequenceNums() {
  state.operations.forEach((op, index) => {
    op.num = index + 1;
  });
}

function normalizePriority(value) {
  const text = String(value ?? "").trim().toUpperCase();
  const numeric = Number(text);
  if (Number.isFinite(numeric) && numeric > 0) return Math.max(1, Math.round(numeric));
  if (Object.prototype.hasOwnProperty.call(LEGACY_PRIORITY, text)) return LEGACY_PRIORITY[text];
  if (text.includes("ALT")) return 1;
  if (text.includes("BAJ")) return 100;
  if (text.includes("NOR") || text.includes("MED")) return 50;
  return 999;
}

function priorityClass(priority) {
  const numeric = normalizePriority(priority);
  if (numeric <= 10) return "urgent";
  if (numeric <= 50) return "standard";
  return "low";
}

function priorityLabel(priority) {
  return `P${normalizePriority(priority)}`;
}

function isAllowedOperatorForOperation(op, operator) {
  return isAllowedOperatorForCapability(capabilityFromOperation(op), operator);
}

function isAllowedOperatorForCapability(capability, operator) {
  return isOperatorSkilledForCapability(capability, operator);
}

function isOperatorSkilledForCapability(capability, operator) {
  return matrixAllowedForCapability(capability).includes(operator);
}

function getAllowedOperatorsForOperation(op) {
  const capability = capabilityFromOperation(op);
  return matrixAllowedForCapability(capability);
}

function baseAllowedOperatorsForCapability(capability) {
  return [...matrixAllowedForCapability(capability)];
}

function matrixAllowedForCapability(capability) {
  if (state.hiddenCapabilities.includes(capability.key)) return [];
  if (hasMatrixKey(capability.key)) return state.matrix[capability.key] || [];
  if (hasMatrixKey(capability.ct)) return state.matrix[capability.ct] || [];
  return [];
}

function hasMatrixKey(key) {
  return Object.prototype.hasOwnProperty.call(state.matrix, key);
}

function normalizeCapacityMode(value) {
  return String(value || "").trim().toUpperCase() === "NO_FINITA" ? "NO_FINITA" : "FINITA";
}

function capacityModeForCapability(capability) {
  if (state.hiddenCapabilities.includes(capability.key)) return "NO_FINITA";
  if (CAPACITY_MODES.includes(state.capacityModes[capability.key])) return state.capacityModes[capability.key];
  if (CAPACITY_MODES.includes(state.capacityModes[capability.ct])) return state.capacityModes[capability.ct];
  return "FINITA";
}

function isFiniteCapacityOperation(op) {
  if (window.PlannerCore?.isFiniteOperation) return window.PlannerCore.isFiniteOperation(state, op);
  if (String(op.tipoInsercion || "").toUpperCase() === "CAMBIO_HERRAMENTAL") return true;
  if (isSubcontractAppOperation(op)) return false;
  const capability = capabilityFromOperation(op);
  return capacityModeForCapability(capability) === "FINITA";
}

function isLoadBearingOperator(operator) {
  const key = normalizeStatus(operator);
  return Boolean(key) && key !== "SIN_OPERADOR" && key !== "SUBCONTRATO";
}

function getCapabilityRows() {
  const counts = new Map();
  const operationCapabilities = new Map();
  for (const op of state.operations) {
    const capability = capabilityFromOperation(op);
    operationCapabilities.set(capability.key, capability);
    counts.set(capability.key, (counts.get(capability.key) || 0) + 1);
  }
  const catalog = new Map((state.operationCatalog || []).map((item) => [item.key, item]));
  const custom = new Map((state.customCapabilities || []).map((item) => [item.key, item]));
  return (state.configuredCapabilities || [])
    .map((key) => catalog.get(key) || custom.get(key) || operationCapabilities.get(key) || capabilityFromKey(key))
    .filter(Boolean)
    .map((capability) => ({ ...capability, count: counts.get(capability.key) || 0 }))
    .filter((capability) => !state.hiddenCapabilities.includes(capability.key))
    .sort((a, b) => a.ct.localeCompare(b.ct, "es", { numeric: true }) || a.label.localeCompare(b.label, "es"));
}

function isCapabilityConfigured(capability) {
  return (state.configuredCapabilities || []).includes(capability.key) && !state.hiddenCapabilities.includes(capability.key);
}

function capabilityFromOperation(op) {
  const label = capabilityLabelForOperation(op);
  const ct = String(op.ct || "SIN_CT").trim();
  const resolved = window.PlannerCore?.capabilityForOperation
    ? window.PlannerCore.capabilityForOperation(op, state)
    : null;
  if (resolved) return resolved;
  return { key: capabilityKey(ct, label), ct, label };
}

function capabilityLabelForOperation(op) {
  return String(op.descripcion || op.tipoInsercion || "OPERACION").trim() || "OPERACION";
}

function capabilityKey(ct, label) {
  return `${String(ct || "SIN_CT").trim()}::${normalizeHeader(label || "OPERACION")}`;
}

function normalizeCapabilityKeys(values) {
  return uniq((Array.isArray(values) ? values : []).map((value) => {
    const text = String(value || "").trim();
    if (!text) return "";
    const separator = text.indexOf("::");
    if (separator < 0) return text;
    const ct = text.slice(0, separator).trim();
    const label = normalizeHeader(text.slice(separator + 2).replace(/_/g, " "));
    return ct && label ? `${ct}::${label}` : "";
  }).filter(Boolean))
    .filter((key) => normalizeHeader(key) !== normalizeHeader(TOOL_CHANGE_CAPABILITY.key));
}

function parseManualCapability(value) {
  const parts = value.split("|").map((part) => part.trim()).filter(Boolean);
  const ct = parts.length > 1 ? parts[0] : ((value.match(/\b\d{3,}\b/) || ["MANUAL"])[0]);
  const label = parts.length > 1 ? parts.slice(1).join(" ") : value.replace(ct, "").trim() || value;
  return { key: capabilityKey(ct, label), ct, label };
}

function capabilityFromKey(key) {
  const text = String(key || "");
  const separator = text.indexOf("::");
  if (separator < 0) return null;
  return { key: text, ct: text.slice(0, separator), label: text.slice(separator + 2).replace(/_/g, " ") };
}

function findOperation(id) {
  return state.operations.find((op) => op.id === id);
}

function focusGanttBar(id) {
  const bar = document.querySelector(`.gantt-bar[data-id="${CSS.escape(id)}"]`);
  if (bar) bar.scrollIntoView({ block: "center", inline: "center", behavior: "auto" });
}

function saveAndRenderQueueChange(message, saveScope = "plan") {
  invalidatePriorityJobsCache();
  renderPriorityQueue();
  if (message) showToast(message);
  saveState(saveScope);
}

function saveAndRender(message, saveScope = "plan") {
  invalidatePriorityJobsCache();
  const scope = String(saveScope || "plan").trim().toLowerCase();
  const parts = {};
  if (scope === "catalogs") {
    parts.catalogs = true;
    parts.top = true;
  } else if (scope === "matrix") {
    parts.matrix = true;
    parts.loads = true;
    parts.top = true;
  } else if (scope === "gantt") {
    parts.gantt = true;
    parts.top = true;
  } else if (scope === "ot-config") {
    parts.top = true;
    parts.alerts = true;
    parts.gantt = true;
  }
  invalidateGanttCache();
  render({ parts, saveScope });
  if (message) showToast(message);
}

function saveState(saveScope = "plan") {
  const perfMark = typeof planningPerfMark === "function" ? planningPerfMark("save-state") : "";
  queueAppSheetSave(saveScope);
  if (typeof planningPerfMeasure === "function") planningPerfMeasure("save-state", perfMark);
}

function queueAppSheetSave(saveScope = "plan") {
  const scope = String(saveScope || "plan").trim().toLowerCase();
  if (scope === "local" || scope === "ui") return;
  // MEDIDO 2026-09-29: esto va ANTES de mirar appSheetAvailable, y antes no. Con
  // el puente todavia no disponible la funcion se devolvia aqui, sin marcar el
  // ambito como sucio: el cambio no se guardaba, no se avisaba y no quedaba en
  // cola. Se perdia entero. Pasado: la pagina tardo en cargar, el usuario anadio
  // una maquina con la pagina a medio arrancar, el guardado se evaporo sin dejar
  // rastro, el espejo de catalogos nunca corrio y la revision del plan se quedo
  // en 4142 con savedAt 15:30. Ahora el ambito se marca siempre y lo vuelca
  // appSheetFlushPendingScopes() cuando el puente queda disponible.
  appSheetMarkDirtyScope(scope);
  if (!appSheetDisponible()) return;
  if (operationStatusSavesInFlight) return;
  if (appSheetSaveInFlight) {
    appSheetSavePending = true;
    return;
  }
  window.clearTimeout(appSheetSaveTimer);
  appSheetSaveTimer = window.setTimeout(() => {
    appSheetSaveTimer = null;
    saveAppSheet(false);
  }, 900);
}

/**
 * El traslado Backlog -> Planeado / Por planear es la unica accion que fija la
 * autoridad del borrador (state.selectedOts), asi que no puede depender del
 * debounce en segundo plano: se persiste de inmediato y se espera el acuse.
 * Si ya hay un guardado en curso se espera a que termine y se reintenta con el
 * cambio incluido, de modo que el resultado booleano sea el estado real en el
 * servidor y no una simple intencion de guardar.
 */
async function flushPlanSave(saveScope = "plan") {
  const scope = String(saveScope || "plan").trim().toLowerCase();
  if (scope === "local" || scope === "ui") return false;
  appSheetMarkDirtyScope(scope);
  if (!appSheetDisponible()) return false;
  if (appSheetSaveInFlight) {
    appSheetSavePending = true;
    await appSheetWaitForIdle();
  }
  window.clearTimeout(appSheetSaveTimer);
  appSheetSaveTimer = null;
  // El reintento del guardado en curso pudo consumir el ambito sucio; se rearma.
  if (!appSheetDirtyScopes.size) appSheetMarkDirtyScope(scope);
  return saveAppSheet(false);
}

function appSheetTryAcquireSaveGate() {
  if (appSheetSaveOwner) return null;
  const owner = {};
  appSheetSaveOwner = owner;
  appSheetSaveInFlight = true;
  appSheetSaveCompletion = new Promise((resolve) => { resolveAppSheetSaveCompletion = resolve; });
  return owner;
}

async function appSheetAcquireSaveGate() {
  let owner = appSheetTryAcquireSaveGate();
  while (!owner) {
    await appSheetWaitForIdle();
    owner = appSheetTryAcquireSaveGate();
  }
  return owner;
}

function appSheetReleaseSaveGate(owner) {
  if (!owner || owner !== appSheetSaveOwner) return false;
  appSheetSaveOwner = null;
  appSheetSaveInFlight = false;
  const resolve = resolveAppSheetSaveCompletion;
  resolveAppSheetSaveCompletion = null;
  resolve?.();
  return true;
}

async function appSheetWaitForIdle() {
  if (appSheetSaveInFlight) await appSheetSaveCompletion;
}

/**
 * POR QUE ESTA FUNCION Y NO `informe.motivo || "fallo desconocido"`.
 *
 * MEDIDO 2026-09-30 en el navegador: la pagina mostraba "No se pudo guardar el plan: fallo
 * desconocido" mientras el escritor sabia EXACTAMENTE que pasa. Motivo medido: `cerrar()`
 * (supabase-writer.js) deja `ok:false` cuando alguna tabla tiene `error`, y `motivo` solo se
 * llena en `sinEscribir()`, o sea cuando no se hizo ninguna peticion. El camino viejo, que es
 * el que tabla por tabla llena `informe.tablas[tabla].error`, NUNCA pone `motivo`. O sea que
 * el mensaje que llegaba a la persona era el del camino que no tiene motivo, aplicado al
 * camino que si lo tiene: "fallo desconocido" sobre un informe con
 * `work_orders: HTTP 409 duplicate key ... work_orders_ot_key` dentro.
 *
 * Por eso se lee el error POR TABLA, que es donde el escritor lo deja, y se sube `motivo` si
 * existe (el fallo de la llamada sigue siendo mas especifico que el de una tabla). El texto
 * se acota porque va en un toast, pero no se inventa: sale del informe.
 */
function motivoDelInforme(informe) {
  const motivo = informe && informe.motivo ? String(informe.motivo) : "";
  if (motivo) return motivo.length > 220 ? motivo.slice(0, 217) + "..." : motivo;
  const tablas = informe && informe.tablas && typeof informe.tablas === "object" ? informe.tablas : {};
  // Las notas son de dos especies y se tratan distinto:
  //   - nota de ACCION (por ejemplo la del 42P01 de escribirAnexo): dice que hacer
  //     y manda sobre el error crudo, que exige saber de Postgres para leerse.
  //   - nota del FREN (escribirEspejo, supabase-writer.js): "sin filas: no se borra la
  //     tabla (vaciarSiEstaVacio lo hace explicito)". No es un fallo: es la tabla dejada
  //     intacta A PROPOSITO. MEDIDO 2026-10-03 en el navegador: cuando era la unica nota
  //     de un informe ok:false, el toast decia "No se pudo guardar el plan: sin filas: no
  //     se borra la tabla..." o sea que presentaba el freno como fallo. No lo puede
  //     tapar ni a un fallo de verdad: un 409 de otra tabla es lo que hay que arreglar.
  const notas = Object.keys(tablas)
    .filter((tabla) => tablas[tabla] && tablas[tabla].nota)
    .map((tabla) => tablas[tabla].nota);
  const notasDelFreno = notas.filter((nota) => /vaciarSiEstaVacio/i.test(nota));
  const notasDeAccion = notas.filter((nota) => !/vaciarSiEstaVacio/i.test(nota));
  const fallos = Object.keys(tablas)
    .filter((tabla) => tablas[tabla] && tablas[tabla].error)
    // MEDIDO 2026-09-30: se nombra el PASO, no solo la tabla. GuardarCatalogos hace dos
    // escrituras por tabla (la subida de lo que hay y el borrado de lo que quitaste) y el
    // toast decía la misma cosa para las dos. Con el paso enfrente, el error 42703
    // "column ot_configurations.1905 does not exist" se lee como lo que es: un filtro de
    // borrado mal armado, no un dato malo.
    .map((tabla) => tabla + (tablas[tabla].paso ? " (" + tablas[tabla].paso + ")" : "") + ": " + tablas[tabla].error);
  if (!fallos.length) {
    // Sin fallo de verdad, la nota de accion sigue mandando; si solo hay frenos, se dice
    // que no se escribio nada y porque, y si no hay nada, se dice que no hay motivo.
    if (notasDeAccion.length) return notasDeAccion[0].length <= 220 ? notasDeAccion[0] : notasDeAccion[0].slice(0, 217) + "...";
    if (notasDelFreno.length) {
      return "no se escribio nada: el plan llego sin filas y sin vaciarSiEstaVacio, asi que la tabla se deja intacta. Avisa con vaciarSiEstaVacio si el vacio es de verdad";
    }
    return "el escritor no dio motivo: ok false sin `motivo` y sin error en ninguna tabla";
  }

  // MEDIDO 2026-09-30: cuando el fallo es "no unique or exclusion constraint matching the
  // ON CONFLICT", el escritor deja una `nota` con lo que hay que hacer. Se sube la PRIMERA
  // nota ANTES que el error crudo, porque el error dice que paso y la nota dice que hacer,
  // y en un toast de 220 caracteres el "que hacer" es lo que se necesita. Sin esto se vio
  // en produccion un 42P01 pelado, que exige saber de Postgres para saber por donde
  // empezar. Solo la nota de accion: la del freno no tapa un fallo de otra tabla.
  if (notasDeAccion.length) return notasDeAccion[0].length <= 220 ? notasDeAccion[0] : notasDeAccion[0].slice(0, 217) + "...";

  const texto = fallos.join(" | ");
  if (texto.length <= 220) return texto;
  // Con muchas tablas que fallan, el nombre de la tabla es lo que hace falta para no perder:
  // "work_orders: HTTP 409 ..." es accionable y "sin filas: no se borra la tabla" repetido
  // cuatro veces no lo es. Se listan los nombres y se deja el detalle del primero.
  return (
    fallos.length + " tablas con error (" + fallos.map((f) => f.split(":")[0]).join(", ") +
    "). El primero: " + (fallos[0].length > 190 ? fallos[0].slice(0, 187) + "..." : fallos[0])
  );
}

/**
 * RULE-UI-016 — EL MOTIVO DEL GUARDADO RECHAZADO NO SE PIERDE.
 *
 * MEDIDO 2026-12-04 (usuario): al agregar una OT al plan, la tarjeta quedaba en "Error" y el
 * toast decia solo "No se pudo guardar el plan (OT 4624); se reintentara en segundo plano".
 * Ese texto es el generico de performance-client.js y PISA el toast especifico que ya habia
 * puesto guardarPlanEnSupabase ("No se pudo guardar el plan: <motivo>"). Resultado: no habia
 * forma de saber si fue un conflicto de revision, el freno de la cola (RULE-OT-058), un 401,
 * un 400 de plan_guardar o una tabla que fallo. Aqui se guarda el motivo REAL en memoria
 * (`__ultimoFalloGuardado`, con prefijo `__` para que persistableState no lo escriba en
 * app_state) para que la tarjeta, el toast y el aviso de la pantalla digan lo mismo.
 */
function recordarFalloDeGuardado(motivo, opciones = {}) {
  const texto = String(motivo == null ? "" : motivo).trim() || "el escritor no dio motivo";
  state.__ultimoFalloGuardado = {
    motivo: texto.length > 240 ? texto.slice(0, 237) + "..." : texto,
    conflicto: opciones.conflicto === true,
    reintentable: opciones.reintentable !== false,
    at: new Date().toISOString(),
  };
  // El informe entero va a la consola: el toast se acota y esto es lo que se mira para
  // arreglar la causa. No se imprime el token ni la clave (el escritor ya los sanea).
  if (typeof console !== "undefined" && typeof console.error === "function") {
    console.error("[plan] guardado rechazado:", texto, opciones.informe || "");
  }
  return state.__ultimoFalloGuardado;
}

function olvidarFalloDeGuardado() {
  delete state.__ultimoFalloGuardado;
  delete state.__colaBloqueada;
}

/**
 * Guarda el plan en Supabase con PPSupabaseWriter.guardar().
 *
 * Devuelve true si se escribio, false si no. En caso de conflicto de revision,
 * muestra el aviso de recarga y devuelve false: reintentar sin recargar falla
 * otra vez, porque la revision que manda esta pagina sigue siendo la vieja.
 *
 * `opciones` se pasa tal cual a guardar(): {snapshots} para guardar un
 * snapshot de plan_snapshots, {vaciarSiEstaVacio} para el borrado explicito.
 * Ademas se AÑADE vaciarSiEstaVacio cuando la cola quedo en cero por un retiro
 * manual de esta pagina; el calculo vive aqui y no en el llamador para que las
 * TRES puertas de guardado (flush, debounce e reintento tras conflicto) lo
 * arrastren sin acordarse de el. Ver el cuerpo.
 */
async function guardarPlanEnSupabase(opciones = {}) {
  // RULE-SUP-069: NADIE GUARDA ESTADO QUE NO LEYO. Esperar aqui, y no en cada uno de
  // los que llaman, es lo que hace que la compuerta cubra TODOS los caminos con un solo
  // punto: el temporizador de queueAppSheetSave, flushPlanSave (el drag), el boton
  // guardar, el reintento de performance-client, el guardado directo del sync
  // (guardarSyncDeOrdenesTrabajoEnSupabase), publicar y programar. Mientras el primer
  // intento de lectura no concluya, estos guardados esperan y despues escriben con el
  // estado ya aplicado; si la lectura falla o no hay sesion, se abren igual y escriben
  // el estado local de siempre, con el freno (RULE-SUP-062) intacto.
  await esperarPrimeraLecturaDeSupabase();
  const writer = typeof PPSupabaseWriter !== "undefined" ? PPSupabaseWriter : null;
  if (!writer || typeof writer.guardar !== "function") {
    recordarFalloDeGuardado("Supabase no esta disponible en este build", { reintentable: false });
    showToast("Supabase no esta disponible en este build: no se puede guardar el plan");
    return false;
  }
  // RULE-OT-058 / MEDIDO 2026-12-03: LA COLA NO SE ENCOGE SOLA.
  //
  // Un guardado a las 13:39:55 UTC envio `selected_ots` con solo las 45 OTs del ultimo plan
  // programado mientras su payload todavia llevaba las operaciones de las otras 83. El RPC deriva
  // de ese diff las retiradas (`v_salientes`) y marco 795 operaciones de 83 OTs en el mismo
  // instante: la cola quedo en 45 y esas OTs volvieron a Backlog al recargar. Ninguna estaba
  // cerrada, no habia marcas de "por confirmar" y `operation_events` no registro nada, o sea que
  // no fue una generacion, ni un cierre, ni un retiro de una persona.
  //
  // Aqui se compara la cola que se va a escribir contra la ULTIMA COLA LEIDA de Supabase
  // (`__colaLeidaEnSupabase`, que pone la puerta de lectura y cada guardado exitoso). Si el
  // guardado quitaria OTs que esta pagina no retiro (`_locallyRemovedDraftOts`) y que no estan
  // confirmadas como cerradas, NO SE ESCRIBE: se avisa con los folios. Preferir un guardado
  // detenido y un aviso a repetir el 3 de diciembre, que dejo 86 OTs fuera del plan y sus
  // operaciones retiradas. Sin lectura previa (arranque sin sesion) no hay contra que comparar y
  // la guarda no aplica: el comportamiento es el de siempre.
  const coreDeCola = (typeof window !== "undefined" ? window.PlanningWorkflowCore : null)
    || (typeof PlanningWorkflowCore !== "undefined" ? PlanningWorkflowCore : null);
  const colaLeida = Array.isArray(state.__colaLeidaEnSupabase) ? state.__colaLeidaEnSupabase : null;
  let colaSinPermiso = colaLeida && coreDeCola && typeof coreDeCola.otsQueSePierdenSinPermiso === "function"
    ? coreDeCola.otsQueSePierdenSinPermiso(colaLeida, state.selectedOts, {
      removidas: state._locallyRemovedDraftOts,
      cerrada: (ot) => isConfirmedClosedWorkOrder(ot),
    })
    : [];
  if (colaSinPermiso.length) {
    // RULE-OT-058 / MEDIDO 2026-12-04 (usuario, alta de la OT 4622): UN CIERRE REAL NO ES
    // UNA PERDIDA. `isConfirmedClosedWorkOrder` solo ve el estado local, y el estado local
    // pierde el cierre a proposito: la ficha cerrada no entra al catalogo
    // (`soloWorkOrdersAbiertas`) y el resumen de cierre se poda si no trae articulo ni
    // cantidad (para que el reporte no invente filas fantasma). Resultado medido: 16 OTs ya
    // cerradas habian desaparecido de la pantalla y el guardado que las sacaria de
    // `selected_ots` quedaba frenado para siempre — el guardado que limpia la cola era el
    // mismo que la guarda impedia. Antes de frenar se pregunta al espejo `work_orders`, que
    // trae las cerradas de los ultimos 90 dias (RULE-SUP-050) y es la evidencia positiva de
    // RULE-OT-051. Solo `closed === true` autoriza; found:false o abierta NO.
    let confirmaciones = null;
    try {
      const puente = typeof PPSupabaseBridgeReplacement !== "undefined" ? PPSupabaseBridgeReplacement : null;
      if (puente && typeof puente.confirmWorkOrderClosures === "function") {
        const respuesta = await puente.confirmWorkOrderClosures(colaSinPermiso);
        confirmaciones = respuesta && respuesta.results ? respuesta.results : {};
        console.info("[plan] RULE-OT-058 confirmacion: " + colaSinPermiso.length +
          " perdidas. Respuesta: " + JSON.stringify(confirmaciones)
            .slice(0, 800) + "...");
      } else {
        console.info("[plan] RULE-OT-058 sin puente confirmWorkOrderClosures");
      }
    } catch (error) {
      console.error("[plan] RULE-OT-058 fallo al preguntar a work_orders:", String(error?.message || error));
      // Si no se pudo preguntar, no se autoriza nada: la guarda frena como siempre.
      confirmaciones = null;
    }
    const sinConfirmar = confirmaciones && coreDeCola && typeof coreDeCola.otsSinCierreConfirmado === "function"
      ? coreDeCola.otsSinCierreConfirmado(colaSinPermiso, confirmaciones)
      : colaSinPermiso;
    if (!sinConfirmar.length) {
      // Todas cerradas en NetSuite: la salida esta autorizada y el guardado limpia la cola.
      delete state.__colaBloqueada;
      console.info("[plan] RULE-OT-058: salen del plan OTs ya cerradas en NetSuite: " + colaSinPermiso.join(", "));
    } else {
      // Algunas no estan confirmadas: se frena el guardado con esas.
      colaSinPermiso = sinConfirmar;
      state.__colaBloqueada = colaSinPermiso;
      const muestra = colaSinPermiso.slice(0, 4).join(", ");
      const falloConfirmacion = confirmaciones === null || (confirmaciones && !Object.keys(confirmaciones).length);
      const motivo =
        "este guardado iba a quitar de Planeado " + colaSinPermiso.length +
        " OT(s) sin que nadie las retirara (" + muestra + (colaSinPermiso.length > 4 ? ", ..." : "") +
        ")" + (falloConfirmacion ? ". No se pudo consultar work_orders (mirror de cierres)." : "") +
        ". No se escribio nada. Recarga la pagina.";
      recordarFalloDeGuardado(motivo, { reintentable: false });
      showToast("No se guardo: " + motivo, 12000);
      return false;
    }
  }
  // LA COLA VACIA QUE SI HAY QUE ESCRIBIR. RULE-SUP-062 frena un estado vacio
  // (frenoDelRpc antes de llamar a plan_guardar, y escribirEspejo con 0 filas en
  // el camino viejo) porque una lectura fallida no puede vaciar el plan entero.
  // Pero el retiro manual de la ULTIMA OT deja selected_ots vacio de verdad, y ahi
  // el freno convertia un retiro legitimo en un guardado que no persistia:
  // MEDIDO 2026-10-07 (usuario, en produccion, con la OT 2844): el informe salia
  // ok:true, la app mostraba "OT devuelta al backlog" y al recargar la OT seguia
  // en la cola. La senal de que el vacio vino de una accion de la persona y no de
  // una lectura fallida son los tombstones del retiro de ESTA pagina
  // (_locallyRemovedDraftOts: memoria, se borra al guardar y no sobrevive a
  // recarga — app.js:7045, asi que un arranque con cola vacia nunca lo cumple), y
  // el opt-in que se pasa es el que el propio freno documenta: "Si el vacio es de
  // verdad, guardalo con vaciarSiEstaVacio". La revision del RPC sigue frenando a
  // una pagina atrasada: vaciar aqui no vacia encima de otro escritor.
  const colaVacia = (state.selectedOts || []).length === 0;
  const colaVaciadaPorRetiro =
    colaVacia &&
    (state._locallyRemovedDraftOts || []).length > 0;
  // RULE-SUP-068: VACIO PROBADO = la cola esta en cero Y ese cero vino de un origen
  // que esta pagina puede certificar: un retiro manual de AQUI (tombstones,
  // RULE-SUP-066) o una lectura de la cola que salio bien y se aplico
  // (colaLeidaSinFallo, encendida por aplicarEstadoDesdeSupabase arriba). MEDIDO
  // 2026-10-08 en produccion tras RULE-SUP-066: con el plan en cero de verdad,
  // CADA recarga mostraba "Aviso: No se llamo a plan_guardar porque llego vacia...
  // guardalo con vaciarSiEstaVacio" — el freno tenia razon en no llamar a
  // plan_guardar (nadie pidio vaciar), pero no habia nada que proteger ni algo que
  // la persona pueda pedir distinto, y el aviso quedo como alarma falsa de cada
  // arranque. Aqui solo se CALCULA la probanza; el filtro del aviso esta mas abajo.
  // Sin la senal (lectura fallida o guardado previo al arranque) vacioProbado es
  // false y todo sigue como antes: el freno no se toca, solo su voz.
  const vacioProbado = colaVaciadaPorRetiro || (colaVacia && colaLeidaSinFallo);
  let informe;
  try {
    informe = await writer.guardar(
      state,
      colaVaciadaPorRetiro ? { ...opciones, vaciarSiEstaVacio: true } : opciones
    );
  } catch (error) {
    const motivo = error && error.message ? error.message : String(error);
    recordarFalloDeGuardado(motivo, { informe: null });
    showToast("No se pudo guardar el plan: " + motivo);
    return false;
  }
  if (!informe) {
    recordarFalloDeGuardado("el escritor no devolvio informe", { reintentable: false });
    showToast("No se pudo guardar el plan: el escritor no devolvio informe");
    return false;
  }
  // La revision se guarda en el estado para que el proximo guardado use la
  // correcta. Si no se guarda, el siguiente guardado manda la revision vieja
  // y choca contra su propio guardado anterior.
  if (informe.revision != null) state.revision = Number(informe.revision);
  if (informe.savedAt) state.savedAt = informe.savedAt;
  if (informe.conflicto) {
    // CONFLICT_REVISION: no se escribio nada. Hay que recargar antes de
    // reintentar, no reintentar encima de otro guardado.
    // DECIDIDO 2026-09-30: el conflicto se PUBLICA en `state._conflictoSupabase` para que
    // el guardado de performance-client.js sepa que fallo por conflicto y no por red, y
    // recargue el estado remoto desde Supabase (`reloadStateAfterConflict`, que antes
    // preguntaba a las Hojas por `getAppState`). Antes eso se sabia por el texto del
    // error de `callAppsScript`, que ya no existe en el camino de escritura.
    state._conflictoSupabase = {
      revisionActual: informe.conflicto.revision_actual ?? null,
      revisionEsperada: informe.conflicto.revision_esperada ?? null,
    };
    const motivoConflicto =
      "El plan cambio desde la ultima carga (revision " +
      (informe.conflicto.revision_actual || "?") + " en la base, " +
      (informe.conflicto.revision_esperada || "?") + " en esta pagina)";
    recordarFalloDeGuardado(motivoConflicto, { conflicto: true, reintentable: false, informe });
    showToast(
      "El plan cambio desde la ultima carga. Recarga la pagina y vuelve a guardar. " +
      "(revision " + (informe.conflicto.revision_actual || "?") + " en la base, " +
      (informe.conflicto.revision_esperada || "?") + " en esta pagina)",
      7000
    );
    return false;
  }
  delete state._conflictoSupabase;
  if (!informe.ok) {
    const motivo = motivoDelInforme(informe);
    recordarFalloDeGuardado(motivo, { informe });
    showToast("No se pudo guardar el plan: " + motivo, 9000);
    return false;
  }
  // RULE-SUP-072: el marcador de retiro de la ultima OT se borra AQUI, y solo cuando ESTE
  // guardado escribio de verdad el espejo de selected_ots. Antes lo borraba saveAppSheet por
  // CUALQUIER guardado exitoso, incluido uno que ya estaba en vuelo cuando la persona retiro
  // la OT y cuyo payload todavia la llevaba dentro: al terminar bien, ese guardado borraba la
  // senal; el guardado del retiro que lo estaba esperando (flushPlanSave) se quedaba sin el
  // opt-in vaciarSiEstaVacio, el freno del vacio (RULE-SUP-062) saltaba plan_guardar, la tabla
  // selected_ots no se borraba y la OT volvia al recargar con el toast "devuelta al backlog".
  // Con cola vacia, un informe ok + colaVaciadaPorRetiro significa que el vacio SI viajo con
  // el opt-in (frenoDelRpc devuelve null cuando vaciarSiEstaVacio es true), asi que borrar el
  // marcador aqui es correcto; si el freno hubiera saltado, no se borra y el siguiente
  // guardado reintenta. Con cola NO vacia el retiro ya viaja en el espejo del guardado normal
  // y lo borra saveAppSheet, como siempre.
  const tablaSeleccion = informe.tablas && informe.tablas.selected_ots;
  const seleccionEscrita =
    informe.camino === "rpc" || Boolean(tablaSeleccion && !tablaSeleccion.nota);
  if (colaVaciadaPorRetiro && seleccionEscrita) delete state._locallyRemovedDraftOts;
  // LO QUE ACABA DE ESCRIBIRSE ES LA NUEVA REFERENCIA: el siguiente guardado se compara contra
  // esto, y un encogimiento posterior sin retiro de una persona vuelve a quedar detenido
  // (RULE-OT-053, ver la guarda al principio de esta funcion).
  state.__colaLeidaEnSupabase = (state.selectedOts || []).map((ot) => String(ot || "").trim()).filter(Boolean);
  if (Array.isArray(informe.avisos) && informe.avisos.length) {
    // MEDIDO 2026-10-07 (usuario, en produccion): antes esto ponia TODOS los avisos como
    // toasts en cascada — showToast reemplaza el unico #toast, los avisos se pisaban unos a
    // otros y nunca quedaba claro si lo que se vio era un error o la confirmacion. Los avisos
    // de "que se escribio en la tabla X" (operations:/work_orders:/materials:, los que arma
    // queSeEscribioDe en supabase-writer.js) no salen a pantalla: son ruido de confirmacion
    // que la cascada tapaba con el toast real ("Plan guardado en Supabase", "borrador
    // guardado"), y el de materials ademas describe una tabla que la pagina no controla. Solo
    // los avisos de ACCION llegan al toast — freno del estado vacio, DDL ausente, eventos
    // omitidos — y con el prefijo "Aviso: " para que no lean ni como error ni como
    // confirmacion. Cuando `informe.ok` es falso, el toast de error unico de arriba ya dice
    // que no se guardo y por que.
    const avisosDeAccion = informe.avisos.filter((aviso) => {
      const texto = String(aviso || "");
      if (/^(operations|work_orders|materials):/.test(texto)) return false;
      // RULE-SUP-068: el unico aviso que se silencia aqui es el del freno del vacio
      // (avisoDeFreno, el unico empuje de ese texto en supabase-writer.js), y solo
      // cuando el vacio de la cola esta PROBADO (vacioProbado, arriba): lectura de
      // la cola sin fallo o retiro manual de esta pagina. Ese freno no tenia nada
      // que proteger y su consejo ("guardalo con vaciarSiEstaVacio") no es accion
      // que la persona pueda hacer desde la pagina. Con la probanza sin senal —
      // lectura fallida o guardado previo al arranque — el aviso pasa igual: ahi
      // sigue protegiendo la base y la advertencia es cierta. El DDL ausente y los
      // eventos omitidos no se tocan.
      if (vacioProbado && /^No se llamo a plan_guardar porque /.test(texto)) return false;
      return true;
    });
    if (avisosDeAccion.length) showToast("Aviso: " + avisosDeAccion.join(" | "), 7000);
  }
  olvidarFalloDeGuardado();
  return true;
}

/**
 * Sube a SUPABASE el estado que deja un sync de OTs, y avisa si no se pudo.
 *
 * DECIDIDO 2026-09-30 (pregunta al usuario): el destino de la escritura es UNO SOLO,
 * Supabase, tambien dentro de HtmlService. Antes el sync escribia por
 * `callAppsScript("saveWorkOrderSyncState")`, o sea las Hojas, y solo cuando se pulsaba
 * Sincronizar OTs; la lectura de NetSuite sigue por el puente, que es la unica puerta que
 * hay a NetSuite.
 *
 * POR QUE `guardarPlanEnSupabase` Y NO UNA ESCRITURA APARTE. `PPSupabaseWriter` mapea el
 * estado entero y sube las siete tablas del plan mas `unconfirmed_work_orders` y
 * `closed_work_order_summaries`, que son las dos que el sync necesita y que antes vivian
 * solo en la hoja. Con esto, el sync y un guardado normal dejan el MISMO estado en el MISMO
 * sitio: si el sync escribiera solo una rebanada, un guardado posterior se la pisaria.
 *
 * Devuelve `true` si se escribio. Si no se pudo, el toast y el aviso de conflicto ya los
 * puso `guardarPlanEnSupabase`; aqui solo se dice que el sync queda sin persistir, porque
 * el toast de "OTs sincronizadas" de abajo no debe salir cuando el estado no subio.
 */
async function guardarSyncDeOrdenesTrabajoEnSupabase() {
  const guardado = await guardarPlanEnSupabase();
  if (!guardado) {
    showToast("Las OTs se leyeron, pero el estado NO se guardo: recarga y vuelve a sincronizar", 9000);
    return false;
  }
  return true;
}

/**
 * Guarda los CATALOGOS en Supabase: las diez tablas de guardarCatalogos (las seis de la
 * pestana Catalogos, mas operators, capabilities y matrix de la Matriz, y machine_catalog,
 * unica de la pagina). capabilities se sumo el 2026-12-02 (RULE-SUP-081): la matriz la
 * editaba en memoria y el sync/recarga la borraba.
 *
 * POR QUE ESTE CAMINO Y NO EL DE LOS CATALOGOS DE ANTES. Antes, guardar un catalogo
 * era `saveCatalogState()`, que escribe las hojas de Apps Script y dispara el
 * espejo (16-supabase-catalogo.js). MEDIDO 2026-09-29 con la sesion de correo, RLS
 * DEJA ESCRIBIR esas tablas (`for all to authenticated`), asi que el navegador
 * puede escribirlas por su cuenta y no hace falta el puente para ningun catalogo.
 *
 * POR QUE SOLO CUANDO EL AMBITO LO PIDE. Se llama desde saveAppSheet, que recibe los
 * ambitos sucios. Guardar los catalogos en cada guardado del plan seria subir cientos
 * de filas que no cambiaron, en un plan que se guarda cada 900 ms. Solo se escriben
 * si el ambito fue `catalogs` o `matrix`.
 *
 * `clavesLeidas` sale de PPCatalogApply.claves, que es lo que el arranque vio al
 * leer. Sin eso el escritor sube lo que hay pero NO borra nada, y lo dice: borrar a
 * ciegas se llevaria filas que la pagina todavia no conoce.
 *
 * Devuelve true si se escribio sin errores. Los avisos se muestran SIEMPRE, tambien
 * en el camino bueno: el aviso de la pestana de Matriz (que dice que capabilities y
 * matrix si se guardaron y que operation_catalog es de NetSuite) es informacion que
 * la persona necesita, no un fallo.
 */
/**
 * La INTENCION de borrar una fila de catalogo, registrada por el handler que la quito.
 *
 * Es el unico camino de borrado (RULE-SUP-061): sin este registro, guardarCatalogos no
 * manda ningun DELETE por mucho que la fila haya desaparecido del estado. La clave la
 * deriva el escritor con el mismo mapeo de la subida, y el registro vive en
 * state.__borradosPendientes (prefijo `__`: persistableState lo saca del payload, o sea
 * que el registro es SOLO de la sesion y no puede resucitar de app_state) hasta que el
 * DELETE tiene exito; si el guardado falla, la
 * intencion queda pendiente para el siguiente.
 *
 * Si el escritor no esta disponible no se registra nada (la fila solo no se borra de la
 * base, que es el comportamiento viejo conocido) y NUNCA se lanza: perder el click
 * entero por no poder registrar la intencion seria peor que no borrar.
 */
function registrarBorradoDeCatalogo(tabla, item) {
  const writer = typeof PPSupabaseWriter !== "undefined" ? PPSupabaseWriter : null;
  if (!writer || typeof writer.registrarBorrado !== "function") return null;
  try {
    return writer.registrarBorrado(state, tabla, item);
  } catch (error) {
    console.warn(`No se pudo registrar el borrado en ${tabla}: ` + (error && error.message ? error.message : error));
    return null;
  }
}

async function guardarCatalogosEnSupabase(ambito) {
  const writer = typeof PPSupabaseWriter !== "undefined" ? PPSupabaseWriter : null;
  if (!writer || typeof writer.guardarCatalogos !== "function") {
    showToast("Supabase no esta disponible en este build: los catalogos no se guardaron");
    return false;
  }
  const apply = typeof PPCatalogApply !== "undefined" ? PPCatalogApply : null;
  let informe;
  try {
    informe = await writer.guardarCatalogos(state, {
      clavesLeidas: apply && apply.claves ? apply.claves : null,
      ambito: ambito || "catalogs",
    });
  } catch (error) {
    showToast("No se pudieron guardar los catalogos: " + (error && error.message ? error.message : error));
    return false;
  }
  if (!informe) {
    showToast("No se pudieron guardar los catalogos: el escritor no devolvio informe");
    return false;
  }
  if (Array.isArray(informe.avisos) && informe.avisos.length) {
    informe.avisos.forEach((aviso) => showToast(aviso, 6000));
  }
  if (!informe.ok) {
    // El mismo criterio que el plan: `motivo` esta solo en el fallo de la llamada, y el error
    // POR TABLA es donde queda el de una tabla que fallo. Ver `motivoDelInforme`.
    showToast("No se pudieron guardar los catalogos: " + motivoDelInforme(informe), 9000);
    return false;
  }
  return true;
}

/** Los ambitos de un guardado que son de CATALOGO (no del plan). */
function ambitosDeCatalogo(scopes) {
  const out = new Set();
  (scopes || []).forEach((scope) => {
    const s = String(scope || "").trim().toLowerCase();
    if (s === "catalogs" || s === "matrix" || s === "ot-config" || s === "gantt") out.add(s);
  });
  return out;
}

async function saveAppSheet(showMessage) {
  const perfMark = typeof planningPerfMark === "function" ? planningPerfMark("save-appsheet") : "";
  if (appSheetSaveInFlight) {
    appSheetSavePending = true;
    if (showMessage) showToast("Guardado en curso");
    if (typeof planningPerfMeasure === "function") planningPerfMeasure("save-appsheet", perfMark);
    return false;
  }
  const saveGate = appSheetTryAcquireSaveGate();
  if (!saveGate) {
    appSheetSavePending = true;
    if (typeof planningPerfMeasure === "function") planningPerfMeasure("save-appsheet", perfMark);
    return false;
  }
  const scopes = appSheetConsumeDirtyScopes();
  // RULE-UI-016: los agregados que ESTE guardado va a confirmar se toman antes de escribir.
  // Una OT agregada mientras el guardado esta en vuelo no viaja en el payload, asi que no
  // puede cerrarse con el exito de este guardado: sigue pendiente hasta el siguiente.
  const pendientesEnEsteGuardado = Array.isArray(state.__pendingAddOts) ? [...state.__pendingAddOts] : [];
  try {
    // MEDIDO 2026-09-29 en el sitio estatico: esta linea decia `isAppsScriptRuntime()`,
    // que ahi da TRUE por el predicado mentiroso del puente (`bridgeAvailable`, en
    // performance-client.js), y por eso caia en la rama de Apps Script: el plan se subia por
    // `callAppsScript` a un iframe que nunca contesto y los CATALOGOS no se subian de ninguna
    // manera.
    //
    // DECIDIDO 2026-09-30 (pregunta al usuario): el destino de la escritura del plan es
    // UNO SOLO, Supabase, tambien DENTRO de HtmlService. Antes esta funcion bifurcaba por
    // `enRuntimeAppsScript()` y la rama de HtmlScript se quedaba sin escribir los catalogos
    // y sin tomar el `saved` que devuelve el escritor. Un destino unico quita esa
    // diferencia por construccion: no hay rama que se pueda quedar a medias.
    const guardado = await guardarPlanEnSupabase();
    if (!guardado) throw new Error("No se pudo guardar en Supabase");
    // Los CATALOGOS, en el mismo guardado y solo si el ambito lo pidio. Antes esto
    // era `appSheetSaveMethodForScopes` -> saveCatalogState, que escribia las hojas
    // de Apps Script; esa funcion se BORRO el 2026-09-30 (ver el comentario donde
    // estaba): el ambito ya no elige un metodo del puente, elige si se suben catalogos.
    // MEDIDO 2026-09-29, con la sesion de correo RLS deja escribir
    // las tablas de catalogo, asi que van por Supabase y no por el puente.
    // Se escriben DESPUES del plan y no antes: si el plan falla, no se suben
    // catalogos de un guardado que no ocurrio.
    const deCatalogo = ambitosDeCatalogo(scopes);
    if (deCatalogo.size) {
      // 'matrix' manda si aparece con 'catalogs': el aviso que da el escritor es el
      // de la pestana de Matriz, que es lo que falta escribir.
      const ambito = deCatalogo.has("matrix") ? "matrix" : [...deCatalogo][0];
      // MEDIDO 2026-10-03: antes esto era `await guardarCatalogosEnSupabase(ambito)`
      // sin mirar el retorno. Si el plan subia y un catalogo fallaba (una tabla entre
      // muchas, un 400, un RLS), el guardado devolvia true y salia el toast "Plan guardado
      // en Supabase", y los formularios de la pestana se borraban. El ambito de catalogo ya
      // habia sido consumido por appSheetConsumeDirtyScopes (linea de arriba del try), asi
      // que no habia reintento: la edicion se perdia hasta que la repitieran. Devolver false
      // aqui deja el cambio VIVO: se re-marcan SOLO los ambitos de catalogo (no el de plan,
      // que ya esta en la base y no hay que re-escribirlo) y el llamador reintenta. El toast
      // de "No se pudieron guardar los catalogos" ya lo puso guardarCatalogosEnSupabase.
      const catalogosOk = await guardarCatalogosEnSupabase(ambito);
      if (!catalogosOk) {
        deCatalogo.forEach((scope) => appSheetDirtyScopes.add(scope));
        appSheetAvailable = true;
        if (typeof planningPerfMeasure === "function") planningPerfMeasure("save-appsheet", perfMark);
        return false;
      }
    }
    appSheetAvailable = true;
    // RULE-UI-016: este guardado confirmo lo que habia en el estado, agregados incluidos.
    // Los pendientes se cierran AQUI y no al agregarlos: mientras no haya guardado, la OT
    // esta en el plan solo en esta sesion y hay que decirlo. Solo se cierran los que estaban
    // cuando arranco el guardado; los que se agregaron mientras tanto siguen pendientes.
    const confirmadas = new Set(pendientesEnEsteGuardado.map((ot) => String(ot)));
    if (Array.isArray(state.__pendingAddOts)) {
      state.__pendingAddOts = state.__pendingAddOts.filter((ot) => !confirmadas.has(String(ot)));
      if (!state.__pendingAddOts.length) delete state.__pendingAddOts;
    }
    delete state._pendingAddOt;
    delete state._pendingAddOtSnapshot;
    if (pendientesEnEsteGuardado.length && typeof setIndividualPlanningActionStatus === "function") {
      pendientesEnEsteGuardado.forEach((ot) => setIndividualPlanningActionStatus(ot, "saved"));
    }
    // RULE-SUP-072: NO se borra el marcador de retiro cuando la cola quedo VACIA. Este
    // guardado pudo armarse ANTES de que la persona retirara la ultima OT (su payload todavia
    // la lleva) y su exito no prueba que el retiro se haya escrito: borrar la senal aqui dejaba
    // al guardado del retiro (flushPlanSave) sin vaciarSiEstaVacio, el freno del vacio saltaba
    // plan_guardar y la OT volvia al recargar con el toast de exito. Con la cola vacia lo borra
    // guardarPlanEnSupabase, y SOLO si escribio el vacio de verdad (RULE-SUP-072). Con la cola
    // NO vacia el retiro ya viaja en el espejo de selected_ots de ESTE guardado, asi que
    // borrarlo aqui sigue siendo correcto.
    if ((state.selectedOts || []).length > 0) delete state._locallyRemovedDraftOts;
    delete state._locallyAddedDraftOts;
    delete state._locallyEditedOtConfigurations;
    delete state._locallyEditedCapabilityConfig;
    // El texto del toast cambio con el destino, no por capricho: decir "hoja" cuando ya
    // no se escribe ninguna hoja manda a la persona a buscar el cambio donde no esta.
    if (showMessage) showToast("Plan guardado en Supabase");
    if (typeof planningPerfMeasure === "function") planningPerfMeasure("save-appsheet", perfMark);
    return true;
  } catch (error) {
    scopes.forEach((scope) => appSheetDirtyScopes.add(scope));
    appSheetAvailable = true;
    if (state._pendingAddOt) {
      // La OT se estaba preparando (dialogo) y el guardado de ESA preparacion fallo: nunca
      // llego a confirmarse en el estado, asi que se devuelve al backlog como siempre.
      const ot = state._pendingAddOt;
      const snapshot = state._pendingAddOtSnapshot;
      delete state._pendingAddOt;
      delete state._pendingAddOtSnapshot;
      state._locallyAddedDraftOts = (state._locallyAddedDraftOts || [])
        .filter((item) => materialOtKey(item) !== materialOtKey(ot));
      if (!state._locallyAddedDraftOts.length) delete state._locallyAddedDraftOts;
      delete state._locallyEditedOtConfigurations;
      state.__pendingAddOts = (Array.isArray(state.__pendingAddOts) ? state.__pendingAddOts : [])
        .filter((item) => materialOtKey(item) !== materialOtKey(ot));
      state.selectedOts = snapshot || state.selectedOts.filter((item) => item !== ot);
      state.operations.filter((op) => op.ot === ot).forEach((op) => { op.locked = false; op.prioridad = 999; });
      saveState("ui");
      requestAnimationFrame(() => { renderTop(); renderPlanAlerts(); renderPriorityList(); renderPriorityQueue(); });
      showToast(`Error al guardar, OT ${ot} devuelta al backlog`);
    } else if (Array.isArray(state.__pendingAddOts) && state.__pendingAddOts.length) {
      // RULE-UI-016: LA OT AGREGADA NO SE REVIERTE POR UN FALLO TRANSITORIO. Antes este
      // camino no existia (el marcador _pendingAddOt se borraba antes de guardar), asi que
      // la OT quedaba en pantalla sin estarlo en Supabase y volvia al backlog al recargar,
      // sin que nadie lo hubiera pedido. Ahora se queda en el plan, marcada "Guardado
      // pendiente", y el reintento de performance-client la sube con el motivo a la vista.
      state.__pendingAddOts.forEach((ot) => {
        if (typeof setIndividualPlanningActionStatus === "function") {
          setIndividualPlanningActionStatus(ot, "pending");
        }
      });
      if (typeof renderPlanAlerts === "function") renderPlanAlerts();
      if (showMessage) showToast(`No se pudo guardar hoja app: ${error.message}`);
    } else {
      if (showMessage) showToast(`No se pudo guardar hoja app: ${error.message}`);
    }
    if (typeof planningPerfMeasure === "function") planningPerfMeasure("save-appsheet", perfMark);
    return false;
  } finally {
    appSheetReleaseSaveGate(saveGate);
    if (appSheetSavePending) {
      appSheetSavePending = false;
      // MEDIDO 2026-09-29: aqui se llamaba queueAppSheetSave() sin ambito, y su
      // valor por omision es "plan", que se mete en appSheetDirtyScopes. Entonces el
      // conjunto quedaba {catalogs, plan} y el metodo se elegia con
      // appSheetSaveMethodForScopes, que caia en saveAppState en vez de
      // saveCatalogState: saveAppState -> PP_writeState_ NO escribe las hojas de
      // catalogo ni dispara el espejo, o sea que un cambio de catalogo reencolado
      // por aqui se guardaba a medias sin avisar. Con los ambitos ya marcados, lo
      // unico que hace falta es reprogramar el temporizador. (La eleccion de metodo
      // ya no existe; hoy lo que sale de aqui son las filas de Supabase.)
      if (appSheetDirtyScopes.size) {
        window.clearTimeout(appSheetSaveTimer);
        appSheetSaveTimer = window.setTimeout(() => {
          appSheetSaveTimer = null;
          saveAppSheet(false);
        }, 900);
      } else {
        queueAppSheetSave();
      }
    }
  }
}

function appSheetMarkDirtyScope(saveScope) {
  const scope = String(saveScope || "plan").trim().toLowerCase();
  if (scope === "local" || scope === "ui") return;
  appSheetDirtyScopes.add(scope || "plan");
}

/**
 * Programa el guardado de los ambitos que quedaron marcados sucios mientras el
 * puente no estaba disponible. No borra las marcas: las consume saveAppSheet con
 * appSheetConsumeDirtyScopes, que es lo que decide el metodo (saveCatalogState,
 * saveSkillState o saveAppState segun que ambitos sean).
 *
 * Devuelve si programo algo. Si no hay nada marcado NO programa: sin este if,
 * cada carga de pagina escribiria el plan entero solo para subir la revision.
 */
function appSheetFlushPendingScopes() {
  if (!appSheetDisponible()) return false;
  if (!appSheetDirtyScopes.size) return false;
  if (appSheetSaveInFlight || operationStatusSavesInFlight) return false;
  window.clearTimeout(appSheetSaveTimer);
  appSheetSaveTimer = window.setTimeout(() => {
    appSheetSaveTimer = null;
    saveAppSheet(false);
  }, 900);
  return true;
}

function appSheetConsumeDirtyScopes() {
  const scopes = appSheetDirtyScopes.size ? [...appSheetDirtyScopes] : ["plan"];
  appSheetDirtyScopes.clear();
  return scopes;
}

// SE BORRO appSheetSaveMethodForScopes, 2026-09-30. Devolvia el nombre del METODO DEL
// PUENTE segun los ambitos sucios ("saveCatalogState" / "saveSkillState" / "saveAppState"),
// que era lo unico que hacia: el destino de la escritura ya no se elige, se escribe siempre
// por Supabase. Ahora el ambito decide SI se suben catalogos (`ambitosDeCatalogo`) y a que
// escritor se lo pasan, no que metodo del puente se llama. Dejarla era dejar el vocabulario
// del camino eliminado con una funcion viva al lado que devuelve sus nombres.

function purgeClosedWorkOrderRetention() {
  state = window.PlanningWorkflowCore.purgeClosedWorkOrderRetention(state, new Date().toISOString());
}

function persistableState(source = state) {
  const { matrixSearch, selectedDetailOt, queueMoveOt, ...persisted } = source;
  delete persisted.machineToolHistory;
  for (const key of Object.keys(persisted)) {
    if (key.indexOf("__") === 0) delete persisted[key];
  }
  return persisted;
}

function createAppSheetPayload(source = state) {
  const payload = persistableState(source);
  delete payload._locallyRemovedDraftOts;
  delete payload._pendingAddOt;
  delete payload._pendingAddOtSnapshot;
  delete payload._locallyEditedCapabilityConfig;
  delete payload.machineToolHistory;
  return {
    ...payload,
    source: "plan-app-sheet",
    savedAt: new Date().toISOString(),
  };
}

function isAppsScriptRuntime() {
  return false;
}

function callAppsScript(method, ...args) {
  return Promise.reject(new Error(`El puente de Apps Script esta deshabilitado. Metodo: ${method}`));
}

function showToast(message, duration = 2200) {
  if (!message) return;
  els.toast.textContent = message;
  els.toast.classList.add("show");
  window.clearTimeout(showToast.timer);
  showToast.timer = window.setTimeout(() => els.toast.classList.remove("show"), duration);
}

const OP_LOG_SEPARATOR = " | ";

function compactOperationLog(log) {
  const text = String(log == null ? "" : log);
  if (!text) return text;
  const parts = text.split(OP_LOG_SEPARATOR);
  if (parts.length < 2) return text;
  const compacted = [];
  for (const part of parts) {
    if (compacted.length && compacted[compacted.length - 1] === part) continue;
    compacted.push(part);
  }
  return compacted.length === parts.length ? text : compacted.join(OP_LOG_SEPARATOR);
}

function compactOperationLogs(operations) {
  for (const op of operations || []) {
    if (!op || typeof op !== "object") continue;
    if (typeof op.log !== "string") continue;
    op.log = compactOperationLog(op.log);
  }
}

function appendLog(log, message) {
  const text = String(log == null ? "" : log);
  const entry = String(message == null ? "" : message);
  if (!entry) return text;
  if (!text) return entry;
  if (text.endsWith(OP_LOG_SEPARATOR + entry)) return text;
  return text + OP_LOG_SEPARATOR + entry;
}

function normalizeHeader(header) {
  return String(header || "")
    .trim()
    .toUpperCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, "_");
}

function csvCell(value) {
  const text = String(value ?? "");
  if (/[",\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

function downloadBlob(content, filename, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

function deepClone(value) {
  // MEDIDO 2026-10-03 (stack de produccion, syncNetSuiteData ->
  // captureLocalPlanningState): varias funciones de planning-workflow-core
  // devuelven `lastSchedule: state?.lastSchedule` y Object.assign(state, ...)
  // deja la propiedad PROPIA con valor undefined. deepClone(undefined) hacia
  // JSON.parse(JSON.stringify(undefined)) = JSON.parse(undefined) y lanzaba
  // SyntaxError: "undefined" es JSON invalido, que mataba el applyImported del
  // sync de NetSuite. undefined no se clona: no hay nada que clonar.
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

function escribirDirectoAppState(campos) {
  try {
    var tokenPromise = typeof PPSupabaseAuth !== "undefined" && typeof PPSupabaseAuth.token === "function"
      ? PPSupabaseAuth.token() : Promise.resolve(null);
    tokenPromise.then(function (token) {
      if (!token) return;
      var reader = typeof PPSupabaseReader !== "undefined" ? PPSupabaseReader : null;
      if (!reader || typeof reader.config !== "function") return;
      var cfg = reader.config();
      var url = cfg.url ? String(cfg.url).replace(/\/+$/, "") : "";
      if (!url) return;
      fetch(url + "/rest/v1/app_state?id=eq.1", {
        method: "PATCH",
        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + token, "Prefer": "return=minimal" },
        body: JSON.stringify(campos),
      }).catch(function () {});
    }).catch(function () {});
  } catch (_) {}
}

function uniq(items) {
  return [...new Set(items.filter(Boolean))];
}

function uid(prefix) {
  if (window.crypto?.randomUUID) return `${prefix}-${window.crypto.randomUUID()}`;
  return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function range(count) {
  return Array.from({ length: count }, (_, index) => index);
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}
