// =============================================================================
// CLASIFICACION DE ARTICULOS, FALTANTES FILTRADO Y TABLERO SEMANAL COMP P2
// =============================================================================
// Cubre la costura completa:
//   - lector/escritor de las 4 tablas nuevas (docs/schema-faltante-semanal.sql);
//   - metricas vivas que faltantesRows() expone para el tablero sin cambiar el
//     calculo actual del reporte Faltantes;
//   - helpers de visibilidad/clasificacion y deltas de capturas de la pagina;
//   - contrato de UI, build y estilos.
import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import path from "node:path";

const app = await readFile(path.resolve("src/web/planning/app.js"), "utf8");
const template = await readFile(path.resolve("src/web/planning/index.template.html"), "utf8");
const estilos = await readFile(path.resolve("src/web/planning/styles.css"), "utf8");
const build = await readFile(path.resolve("scripts/build-appscript.mjs"), "utf8");
const coreFuente = await readFile(path.resolve("src/web/planning/faltantes-semanal-core.js"), "utf8");
const fuenteLector = await readFile(path.resolve("src/web/shared/supabase-reader.js"), "utf8");
const fuenteEscritor = await readFile(path.resolve("src/web/shared/supabase-writer.js"), "utf8");
const ddl = await readFile(path.resolve("docs/schema-faltante-semanal.sql"), "utf8");

const URL_FALSA = "https://ejemplo.supabase.co";
const CLAVE_FALSA = "sb_publishable_esto-no-es-real";
const JWT_FALSO = "jwt-de-pruebas.eyJzdWIiOiJ1dWlkLWRlLXBydWViYSJ9.firma-que-no-es-real";

function contestando(status, cuerpo) {
  const texto = typeof cuerpo === "string" ? cuerpo : JSON.stringify(cuerpo);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => texto,
    json: async () => JSON.parse(texto),
    headers: { get: () => null },
  };
}

function lector(respuestaPara) {
  const llamadas = [];
  const contexto = {
    console, Math, Date, JSON, Object, Array, Promise, String, Number, Boolean, Error, RegExp,
    isFinite, parseInt, encodeURIComponent, decodeURIComponent, setTimeout, clearTimeout,
    fetch: async (destino) => {
      const url = String(destino);
      llamadas.push(url);
      return respuestaPara(url);
    },
  };
  contexto.globalThis = contexto;
  vm.createContext(contexto);
  vm.runInContext(fuenteLector, contexto, { filename: "supabase-reader.js" });
  const api = contexto.PPSupabaseReader;
  api.configure({ url: URL_FALSA, anonKey: CLAVE_FALSA });
  return { reader: api, llamadas };
}

function escritor({ token = JWT_FALSO, responder } = {}) {
  const llamadas = [];
  const contexto = {
    console, AbortController, setTimeout, clearTimeout, Math, Date, JSON, Object, Array,
    Promise, String, Number, Boolean, Error, RegExp, isFinite, parseInt, encodeURIComponent, atob,
    PPSupabaseAuth: { token: async () => token, configurado: true },
    PPSupabaseReader: { isConfigured: () => true, config: () => ({ url: URL_FALSA, anonKey: CLAVE_FALSA }) },
    fetch: async (destino, opciones) => {
      const url = String(destino);
      const registro = {
        url,
        metodo: (opciones && opciones.method) || "GET",
        headers: (opciones && opciones.headers) || {},
        cuerpo: opciones && opciones.body ? JSON.parse(opciones.body) : null,
        tabla: decodeURIComponent(url.split("/rest/v1/")[1].split("?")[0]),
      };
      llamadas.push(registro);
      return responder ? responder(registro) : contestando(201, []);
    },
  };
  contexto.globalThis = contexto;
  vm.createContext(contexto);
  vm.runInContext(fuenteEscritor, contexto, { filename: "supabase-writer.js" });
  const api = contexto.PPSupabaseWriter;
  api.configure({ url: URL_FALSA, anonKey: CLAVE_FALSA });
  return { writer: api, llamadas };
}

async function coreEnVm() {
  const contexto = { console };
  contexto.globalThis = contexto;
  vm.createContext(contexto);
  vm.runInContext(coreFuente, contexto, { filename: "faltantes-semanal-core.js" });
  return contexto.FaltantesSemanalCore;
}

function bloqueApp(desde, hasta) {
  const inicio = app.indexOf(desde);
  const fin = app.indexOf(hasta, inicio);
  assert.ok(inicio >= 0 && fin > inicio, `no se encontro el bloque ${desde}`);
  return app.slice(inicio, fin);
}

function faltantesRowsDePrueba(state) {
  const fuente = bloqueApp("function faltantesRows() {", "function renderFaltantesReport() {");
  return Function("state", `${fuente}; return faltantesRows;`)(state);
}

// -----------------------------------------------------------------------------
// LECTOR
// -----------------------------------------------------------------------------

test("lector: clasificaciones por articulo en mayusculas y pidiendo la tabla entera", async () => {
  const { reader, llamadas } = lector((url) => {
    if (url.includes("clasificaciones_articulo")) {
      return contestando(200, [
        { articulo: "mcr", clasificacion: "comp p2" },
        { articulo: "MCR", clasificacion: "COMP P2" },
        { articulo: "CPL YG", clasificacion: "COMP P1" },
      ]);
    }
    return contestando(200, []);
  });
  const mapa = await reader.readClasificacionesArticulo();
  assert.equal(mapa.MCR, "COMP P2");
  assert.equal(mapa["CPL YG"], "COMP P1");
  assert.equal(Object.keys(mapa).length, 2);
  assert.match(llamadas[0], /clasificaciones_articulo/);
  assert.match(llamadas[0], /select=articulo%2Cclasificacion|select=articulo,clasificacion/);
  assert.match(llamadas[0], /order=articulo\.asc/);
});

test("lector: capturas del tablero como filas validas con semana aaaa-mm-dd", async () => {
  const { reader } = lector((url) => {
    if (url.includes("faltante_semanal_capturas")) {
      return contestando(200, [
        { articulo: "mcr", semana: "2026-12-28", cantidad: 30 },
        { articulo: "MCR", semana: "2026-12-29", cantidad: 0 },
        { articulo: "CPL", semana: "no-fecha", cantidad: 5 },
      ]);
    }
    return contestando(200, []);
  });
  const filas = await reader.readFaltanteSemanalCapturas();
  assert.deepEqual(JSON.parse(JSON.stringify(filas)), [
    { articulo: "MCR", semana: "2026-12-28", cantidad: 30 },
  ]);
});

test("lector: estados y control del tablero", async () => {
  const { reader, llamadas } = lector((url) => {
    if (url.includes("faltante_semanal_estado")) {
      return contestando(200, [{
        articulo: "mcr", atrasado: "4", existencia_foto: "10",
        demanda_neta_foto: "20", manual_pendiente: "2",
      }]);
    }
    if (url.includes("faltante_semanal_control")) {
      return contestando(200, [{ id: "unico", ultima_revision: "2026-12-27", semana_vigente: "2026-12-21" }]);
    }
    return contestando(200, []);
  });
  const estados = await reader.readFaltanteSemanalEstados();
  assert.deepEqual(JSON.parse(JSON.stringify(estados.MCR)), {
    atrasado: 4, existenciaFoto: 10, demandaNetaFoto: 20, manualPendiente: 2,
  });
  const control = await reader.readFaltanteSemanalControl();
  assert.deepEqual(JSON.parse(JSON.stringify(control)), {
    ultimaRevision: "2026-12-27", semanaVigente: "2026-12-21",
  });
  const llamadaControl = llamadas.find((u) => u.includes("faltante_semanal_control"));
  assert.match(llamadaControl, /id=eq\.unico/);
  assert.match(llamadaControl, /limit=1/);
});

test("lector: control vacio devuelve null", async () => {
  const { reader } = lector(() => contestando(200, []));
  assert.equal(await reader.readFaltanteSemanalControl(), null);
});

// -----------------------------------------------------------------------------
// ESCRITOR
// -----------------------------------------------------------------------------

test("escritor: clasificacion hace upsert por articulo y rechaza clasificaciones fuera de las 6", async () => {
  const { writer, llamadas } = escritor({ responder: () => contestando(201, "") });
  const ok = await writer.guardarClasificacionArticulo({ articulo: "mcr", clasificacion: "comp p2" });
  assert.equal(ok.ok, true);
  assert.equal(llamadas.length, 1);
  assert.equal(llamadas[0].metodo, "POST");
  assert.equal(llamadas[0].tabla, "clasificaciones_articulo");
  assert.match(llamadas[0].url, /on_conflict=articulo/);
  assert.equal(llamadas[0].cuerpo.articulo, "MCR");
  assert.equal(llamadas[0].cuerpo.clasificacion, "COMP P2");

  const { writer: w2, llamadas: l2 } = escritor();
  const mal = await w2.guardarClasificacionArticulo({ articulo: "MCR", clasificacion: "COMP P3" });
  assert.equal(mal.ok, false);
  assert.equal(l2.length, 0, "no sale a la red con una clasificacion invalida");
  const sinArticulo = await w2.guardarClasificacionArticulo({ articulo: "  ", clasificacion: "P1" });
  assert.equal(sinArticulo.ok, false);
  assert.equal(l2.length, 0);
});

test("escritor: capturas upsert por articulo, semana; cantidad 0 borra y solo acepta lunes", async () => {
  const { writer, llamadas } = escritor({ responder: () => contestando(201, "") });
  const informe = await writer.guardarFaltanteSemanalCapturas([
    { articulo: "mcr", semana: "2026-12-28", cantidad: 30 },
    { articulo: "MCR", semana: "2026-12-28", cantidad: 0 },
  ]);
  assert.equal(informe.ok, true);
  assert.equal(llamadas.length, 2);
  const post = llamadas.find((l) => l.metodo === "POST");
  const del = llamadas.find((l) => l.metodo === "DELETE");
  assert.equal(post.tabla, "faltante_semanal_capturas");
  assert.match(post.url, /on_conflict=articulo%2Csemana/);
  assert.equal(post.cuerpo[0].articulo, "MCR");
  assert.equal(post.cuerpo[0].semana, "2026-12-28");
  assert.equal(post.cuerpo[0].cantidad, 30);
  assert.equal(del.tabla, "faltante_semanal_capturas");
  assert.match(del.url, /articulo=eq\.MCR&semana=eq\.2026-12-28/);

  const { writer: w2, llamadas: l2 } = escritor({ responder: () => contestando(201, "") });
  await w2.guardarFaltanteSemanalCapturas([{ articulo: "MCR", semana: "2026-12-29", cantidad: 5 }]);
  assert.equal(l2.length, 0, "martes no es lunes: la base lo rechazaria por check");
});

test("escritor: estado del tablero hace upsert y acepta 0; rechaza negativos", async () => {
  const { writer, llamadas } = escritor({ responder: () => contestando(201, "") });
  const informe = await writer.guardarFaltanteSemanalEstado({
    articulo: "mcr", atrasado: 0, existenciaFoto: 10, demandaNetaFoto: 20, manualPendiente: 0,
  });
  assert.equal(informe.ok, true);
  assert.equal(llamadas.length, 1);
  assert.equal(llamadas[0].tabla, "faltante_semanal_estado");
  assert.match(llamadas[0].url, /on_conflict=articulo/);
  assert.equal(llamadas[0].cuerpo[0].articulo, "MCR");
  assert.equal(llamadas[0].cuerpo[0].manual_pendiente, 0);

  const { writer: w2, llamadas: l2 } = escritor();
  const mal = await w2.guardarFaltanteSemanalEstado({
    articulo: "MCR", atrasado: -1, existenciaFoto: 0, demandaNetaFoto: 0, manualPendiente: 0,
  });
  assert.equal(mal.ok, false);
  assert.equal(l2.length, 0);
});

test("escritor: control upsert id unico con semana lunes; rechaza fecha que no es lunes", async () => {
  const { writer, llamadas } = escritor({ responder: () => contestando(201, "") });
  const ok = await writer.guardarFaltanteSemanalControl({ ultimaRevision: "2026-12-28", semanaVigente: "2026-12-28" });
  assert.equal(ok.ok, true);
  assert.equal(llamadas.length, 1);
  assert.equal(llamadas[0].tabla, "faltante_semanal_control");
  assert.match(llamadas[0].url, /on_conflict=id/);
  assert.equal(llamadas[0].cuerpo.id, "unico");
  assert.equal(llamadas[0].cuerpo.ultima_revision, "2026-12-28");
  assert.equal(llamadas[0].cuerpo.semana_vigente, "2026-12-28");

  const { writer: w2, llamadas: l2 } = escritor();
  const mal = await w2.guardarFaltanteSemanalControl({ ultimaRevision: "2026-12-29", semanaVigente: "2026-12-29" });
  assert.equal(mal.ok, false);
  assert.equal(l2.length, 0);
});

test("escritor: sin sesion no escribe ninguna de las 4 tablas nuevas", async () => {
  for (const tarea of [
    (w) => w.guardarClasificacionArticulo({ articulo: "MCR", clasificacion: "COMP P2" }),
    (w) => w.guardarFaltanteSemanalCapturas([{ articulo: "MCR", semana: "2026-12-28", cantidad: 5 }]),
    (w) => w.guardarFaltanteSemanalEstado({ articulo: "MCR", atrasado: 0, existenciaFoto: 0, demandaNetaFoto: 0, manualPendiente: 0 }),
    (w) => w.guardarFaltanteSemanalControl({ ultimaRevision: "2026-12-28", semanaVigente: "2026-12-28" }),
  ]) {
    const { writer, llamadas } = escritor({ token: null });
    const informe = await tarea(writer);
    assert.equal(informe.ok, false);
    assert.match(informe.motivo, /sesion/i);
    assert.equal(llamadas.length, 0);
  }
});

// -----------------------------------------------------------------------------
// APP: METRICAS VIVAS Y FILTRO
// -----------------------------------------------------------------------------

test("faltantesRows expone metricas vivas del tablero sin cambiar su salida", () => {
  const f = faltantesRowsDePrueba({
    workOrders: [
      { ot: "3970", item: "C 590 UAD", quantity: 70, builtQuantity: 40, cerrada: false },
      { ot: "3972", item: "C 590 UADE", quantity: 20, builtQuantity: 0, cerrada: false },
    ],
    materials: [
      { ot: "3972", assembly: "C 590 UADE", component: "M66-2417", required: 32, issued: 0, pending: 40 },
    ],
    inventory: [
      { item: "C 590 UAD", location: "PLANTA MM DEL LLANO", physical: 25 },
      { item: "M66-2417", location: "PLANTA MM DEL LLANO", physical: 8 },
      { item: "M66-2417", location: "OTRA PLANTA", physical: 999 },
      { item: "SOLO INV", location: "PLANTA MM DEL LLANO", physical: 7 },
    ],
    salesOrders: [
      { folio: "SO1350", date: "2026-10-30", status: "", lines: [{ item: "C 590 UAD", pendiente: 80 }] },
    ],
    items: [
      { code: "C 590 UAD", type: "ASSEMBLY" },
      { code: "C 590 UADE", type: "ASSEMBLY" },
      { code: "M66-2417", type: "ASSEMBLY" },
      { code: "SOLO INV", type: "INVENTORYITEM" },
    ],
  });
  const res = f();
  // Salida existente del reporte Faltantes intacta.
  assert.equal(res.grupos.length, 1);
  assert.equal(res.grupos[0].faltante, 25); // 80 - 25 - 30
  assert.equal(res.hijos[0].articulo, "M66-2417");
  assert.equal(res.hijos[0].faltante, 24); // 32 - 8 - 0
  // Metricas del tablero: demanda OV + demanda OT (materiales de OTs abiertas)
  // - cobertura OT (OTs abiertas que fabrican) - existencia Planta 1.
  const padre = res.metricas["C 590 UAD"];
  assert.equal(padre.demandaOV, 80);
  assert.equal(padre.demandaOT, 0);
  assert.equal(padre.coberturaOT, 30);
  assert.equal(padre.existencia, 25);
  assert.equal(padre.demandaNeta, 50);
  assert.equal(padre.base, 25);
  const hijo = res.metricas["M66-2417"];
  assert.equal(hijo.demandaOV, 0);
  assert.equal(hijo.demandaOT, 32);
  assert.equal(hijo.coberturaOT, 0);
  assert.equal(hijo.existencia, 8, "solo inventario de PLANTA MM DEL LLANO");
  assert.equal(hijo.demandaNeta, 32);
  assert.equal(hijo.base, 24);
  const soloInv = res.metricas["SOLO INV"];
  assert.equal(soloInv.existencia, 7);
  assert.equal(soloInv.base, 0);
});

test("helpers de la app: visibilidad por clasificacion y armado de insumos COMP P2", async () => {
  const core = await coreEnVm();
  const bloque = bloqueApp("function faltanteSemanalModulo() {", "function faltanteSemanalCopiarMapa(");
  const cache = {
    clasificaciones: { X1: "COMP P2", X2: "P2", X3: "P1", X4: "MP P2", X5: "COMP P1" },
  };
  const contexto = {
    window: { FaltantesSemanalCore: core },
    faltanteSemanalCache: cache,
    state: { items: [{ code: "X1", description: "Componente X1" }] },
  };
  vm.createContext(contexto);
  vm.runInContext(bloque + "\nthis.api = { faltanteSemanalClasificacion, faltanteSemanalVisibleEnFaltantes, faltanteSemanalEsCompP2, faltanteSemanalArticulosCompP2, faltanteSemanalCambiosCapturas, faltanteSemanalMapaDescripciones };", contexto, { filename: "app-helpers.js" });
  const api = contexto.api;
  assert.equal(api.faltanteSemanalClasificacion("x1"), "COMP P2");
  assert.equal(api.faltanteSemanalVisibleEnFaltantes("X1"), false);
  assert.equal(api.faltanteSemanalVisibleEnFaltantes("X2"), false, "P2 se oculta");
  assert.equal(api.faltanteSemanalVisibleEnFaltantes("X3"), true, "P1 se muestra");
  assert.equal(api.faltanteSemanalVisibleEnFaltantes("X4"), false, "MP P2 se oculta");
  assert.equal(api.faltanteSemanalVisibleEnFaltantes("X5"), true, "COMP P1 se muestra");
  assert.equal(api.faltanteSemanalVisibleEnFaltantes("SIN CLASIFICAR"), true);
  assert.equal(api.faltanteSemanalEsCompP2("X1"), true);

  const descripciones = api.faltanteSemanalMapaDescripciones();
  const articulos = api.faltanteSemanalArticulosCompP2({
    metricas: {
      X1: { demandaOV: 30, demandaOT: 20, coberturaOT: 5, existencia: 10, descripcion: "Componente X1" },
      X2: { demandaOV: 100, demandaOT: 0, coberturaOT: 0, existencia: 0 },
    },
  }, descripciones);
  assert.equal(articulos.length, 1, "solo los COMP P2 entran al tablero");
  assert.equal(articulos[0].articulo, "X1");
  assert.equal(articulos[0].demandaNeta, 45);
  assert.equal(articulos[0].base, 35);
  assert.equal(articulos[0].descripcion, "Componente X1");

  // Un COMP P2 sin metricas hoy entra con ceros (no rompe y conserva su estado).
  cache.clasificaciones.X6 = "COMP P2";
  const conCero = api.faltanteSemanalArticulosCompP2({ metricas: {} }, descripciones);
  const x6 = conCero.find((a) => a.articulo === "X6");
  assert.ok(x6);
  assert.equal(x6.base, 0);
  assert.equal(x6.existencia, 0);

  const cambios = api.faltanteSemanalCambiosCapturas(
    { A: { "2026-12-28": 5, "2027-01-04": 3 }, B: { "2026-12-28": 1 } },
    { A: { "2026-12-28": 4 }, B: { "2026-12-28": 1 }, C: { "2027-01-04": 2 } }
  );
  assert.deepEqual(JSON.parse(JSON.stringify(cambios)), [
    { articulo: "A", semana: "2026-12-28", cantidad: 4 },
    { articulo: "A", semana: "2027-01-04", cantidad: 0 },
    { articulo: "C", semana: "2027-01-04", cantidad: 2 },
  ]);
});

// -----------------------------------------------------------------------------
// UI, BUILD Y DOCUMENTACION DE ESQUEMA
// -----------------------------------------------------------------------------

test("template: pestana Tablero COMP P2, tabla y seccion de Catalogos", () => {
  assert.match(template, /data-tab="tableroCompP2"[^>]*>Tablero COMP P2</);
  assert.match(template, /id="tableroCompP2Tab" class="tab-panel"/);
  assert.match(template, /id="tableroSemanalTable"/);
  assert.match(template, /id="syncTableroSemanalBtn"/);
  assert.match(template, /id="tableroSemanalMeta"/);
  assert.match(template, /<h2>Clasificación de artículos<\/h2>/);
  assert.match(template, /id="articuloClasificacionSearch"/);
  assert.match(template, /id="articuloClasificacionTable"/);
  assert.match(template, /id="articuloClasificacionMeta"/);
});

test("app: Faltantes pinta la columna Clasificacion, filtra por visibilidad y guarda clasificaciones", () => {
  const bloque = bloqueApp("function faltanteClasificacionCelda(", "function filterFaltantesRows()");
  assert.match(bloque, /faltanteSemanalClasificacion\(articulo\)/);
  assert.match(bloque, /data-faltante-clasificacion=/);
  assert.match(bloque, /faltanteSemanalVisibleEnFaltantes\(g\.articulo\)/);
  assert.match(bloque, /faltanteSemanalVisibleEnFaltantes\(f\.articulo\)/);
  assert.match(bloque, /<th>Artículo<\/th><th>Clasificación<\/th>/);
  assert.match(bloque, /colspan=\\"8\\"/);
  // Solo las filas sin clasificar tienen selector; las clasificadas muestran texto.
  assert.match(bloque, /if \(clasificacion\) \{[\s\S]*?faltante-clasificacion-valor[\s\S]*?return/);
  assert.match(app, /guardarClasificacionArticulo\(select\.dataset\.faltanteClasificacion, select\.value\)/);
  assert.match(app, /guardarClasificacionArticulo\(select\.dataset\.clasificacionArticulo, select\.value\)/);
  assert.match(app, /function renderArticuloClasificaciones\(\)/);
  assert.match(app, /function renderFaltantesReport\(\)/);
});

test("app: tablero semanal con las columnas pedidas, celdas editables, ATRASADO naranja y CUBIERTO", () => {
  assert.match(app, /<th>Componente<\/th><th class=\\"faltante-semanal-th-atrasado\\">Atrasado<\/th>/);
  assert.match(app, /Semana actual/);
  assert.match(app, /SEM \+/);
  assert.match(app, /<th>Faltante<\/th>/);
  assert.match(app, /faltante-semanal-celda/);
  assert.match(app, /data-faltante-celda=/);
  assert.match(app, /data-faltante-semana=/);
  assert.match(app, /faltante-semanal-atrasado/);
  assert.match(app, /data-faltante-confirmar=/);
  assert.match(app, />CUBIERTO</);
  assert.match(app, /core\.construirTablero\(\{/);
  assert.match(app, /core\.procesarTablero\(\{/);
  assert.match(app, /writer\.guardarFaltanteSemanalCapturas\(/);
  assert.match(app, /writer\.guardarFaltanteSemanalEstado\(/);
  assert.match(app, /writer\.guardarFaltanteSemanalControl\(/);
  assert.match(app, /writer\.guardarClasificacionArticulo\(/);
  assert.match(app, /core\.confirmarRecepcion\(/);
  assert.match(app, /function cargarFaltanteSemanal\(forzar\)/);
  assert.match(app, /function faltanteSemanalProcesarYGuardar\(/);
  assert.match(app, /if \(tab === "tableroCompP2"\)/);
  assert.match(app, /faltanteSemanalProcesarYGuardar\(faltantesRows\(\), faltanteSemanalMapaDescripciones\(\)\)/);
  assert.match(app, /renderTableroSemanal\(\)/);
});

test("build inyecta el nucleo antes de la app y el template lo referencia una vez", () => {
  assert.match(build, /faltantesSemanalCore = ""/);
  assert.match(build, /"src\/web\/planning\/faltantes-semanal-core\.js"/);
  assert.match(build, /\.replace\("\{\{FALTANTES_SEMANAL_CORE\}\}", \(\) => faltantesSemanalCore\.trimEnd\(\)\)/);
  const posCore = template.indexOf("{{FALTANTES_SEMANAL_CORE}}");
  const posApp = template.indexOf("{{PLANNING_APP}}");
  assert.ok(posCore >= 0 && posApp > posCore, "el nucleo tiene que cargar antes de la app");
  // Las dos llamadas a renderPlanningPage (Apps Script y GitHub Pages) reciben el nucleo.
  const llamadas = build.match(/renderPlanningPage\(/g) || [];
  assert.ok(llamadas.length >= 3, "definicion + 2 llamadas");
  assert.match(build, /xlsxReader,\s*forecastCore,\s*faltantesSemanalCore,\s*\);/);
  assert.equal((build.match(/^\s*faltantesSemanalCore,\s*$/gm) || []).length >= 2, true);
});

test("estilos: celda naranja de ATRASADO, inputs semanales y selector de clasificacion", () => {
  assert.match(estilos, /\.faltante-semanal-atrasado\s*\{[^}]*background:\s*#f59e0b/);
  assert.match(estilos, /\.faltante-semanal-table input\.faltante-semanal-celda/);
  assert.match(estilos, /\.faltante-clasificacion-select/);
  assert.match(estilos, /\.faltante-semanal-cubierto/);
  assert.match(estilos, /\.faltante-semanal-th-atrasado\s*\{[^}]*background:/);
});

test("DDL: 4 tablas, RLS activo y policies solo para authenticated", () => {
  for (const tabla of [
    "clasificaciones_articulo",
    "faltante_semanal_capturas",
    "faltante_semanal_estado",
    "faltante_semanal_control",
  ]) {
    assert.match(ddl, new RegExp(`create table if not exists public\\.${tabla}`));
    assert.match(ddl, new RegExp(`alter table public\\.${tabla} enable row level security`));
  }
  assert.match(ddl, /check \(clasificacion in \('P1', 'P2', 'COMP P1', 'COMP P2', 'MP P1', 'MP P2'\)\)/);
  assert.match(ddl, /extract\(isodow from semana\) = 1/);
  assert.match(ddl, /id = 'unico'/);
  assert.doesNotMatch(ddl, /to anon\b/i);
  assert.doesNotMatch(ddl, /references public\.items/i);
  assert.match(ddl, /to authenticated/);
});
