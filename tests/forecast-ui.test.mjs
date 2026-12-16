// =============================================================================
// LA PESTANA FORECAST (captura NP x mes, BOM propio y reporte exportable)
// =============================================================================
// Lo que se vigila aqui es el CONTRATO entre la pagina y lo que ya esta probado
// por separado: `forecast-core.js` (motor y hojas) y `supabase-*.js` (lectura y
// escritura). La pagina es la que decide QUE se manda y CUANDO; si eso cambia,
// el reporte puede seguir "funcionando" con datos de otro forecast o con una
// captura que se pierde sin avisar.
//
// Decisiones del usuario 2026-12-14 y 2026-12-15 que se comprueban:
//   - el horizonte es 12 y se puede subir a 24;
//   - se guardan SOLO las celdas cambiadas;
//   - el BOM es propio (se siembra del historico) y la siembra no pisa lo manual;
//   - el reporte es UNA matriz: meses en filas y un material por columna;
//   - el Excel son las tres hojas de ForecastCore.
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";

const template = await readFile(path.resolve("src/web/planning/index.template.html"), "utf8");
const app = await readFile(path.resolve("src/web/planning/app.js"), "utf8");
const estilos = await readFile(path.resolve("src/web/planning/styles.css"), "utf8");
const build = await readFile(path.resolve("scripts/build-appscript.mjs"), "utf8");
const coreFuente = await readFile(path.resolve("src/web/planning/forecast-core.js"), "utf8");

test("el template trae la pestana Forecast con captura, BOM y reporte", () => {
  assert.match(template, /data-tab="forecast"[^>]*>Forecast</);
  assert.match(template, /id="forecastTab" class="tab-panel"/);
  assert.match(template, /id="forecastCaptura"/);
  assert.match(template, /id="forecastBomTabla"/);
  assert.match(template, /id="forecastReport"/);
  assert.match(template, /id="forecastExportBtn"/);
  assert.match(template, /id="forecastSembrarBtn"/);
});

test("el horizonte ofrece 12 meses y deja llegar a 24", () => {
  assert.match(template, /id="forecastMesesSelect"[^>]*><option>12<\/option><option>18<\/option><option>24<\/option>/);
  // La pagina acota 1..24 igual que la base (forecasts_meses_rango) y el core (MAX_MESES).
  assert.match(app, /function forecastMesesDe\(forecast\) \{/);
  assert.match(app, /return Math\.max\(1, Math\.min\(24, Math\.trunc\(pedidos\)\)\);/);
});

test("la pestana lee Supabase al abrirse y no en cada clic", () => {
  assert.match(app, /if \(tab === "forecast"\) cargarForecast\(false\)/);
  assert.match(app, /if \(forecastCache\.cargado && !forzar\)/);
});

test("el NP se escribe y se elige de una lista filtrada de ensambles activos", () => {
  // Decision del usuario 2026-12-15: se escribe en el campo, aparece la lista
  // filtrada y se elige; si el NP no esta en la lista, no se puede capturar.
  assert.match(app, /function forecastEnsamblesParaAgregar\(\) \{/);
  assert.match(app, /item\.isAssembly === true \|\| String\(item\.type \|\| ""\)\.toUpperCase\(\) === "ASSEMBLY"/);
  assert.match(app, /if \(!esEnsamble \|\| item\.inactive\) continue;/);
  assert.match(app, /<input id="forecastNpNuevo"[^>]*role="combobox"/);
  assert.doesNotMatch(app, /<select id="forecastNpNuevo"/);
  assert.match(app, /function forecastFiltrarEnsambles\(lista, filtro\)/);
  assert.match(app, /document\.body\.appendChild\(panelNp\)/);
  assert.match(app, /function forecastAgregarNp\(np\)/);
  // El NP recien agregado no tiene cantidad > 0: la fila tiene que salir de los
  // cambios, o no se puede escribir la primera cantidad.
  assert.match(app, /function forecastNpsDeCaptura\(\)[\s\S]*Object\.keys\(forecastCache\.cambios\)\.forEach/);

  // La cuadricula es del ESCENARIO: el BOM no crea filas. Si las creara, sembrar
  // el BOM metia a la captura todos los NP con historia de OTs.
  const bloqueNps = app.match(/function forecastNpsDeCaptura\(\) \{[\s\S]*?\n\}/);
  assert.ok(bloqueNps, "no se encontro forecastNpsDeCaptura en app.js");
  assert.doesNotMatch(bloqueNps[0], /forecastCache\.bom/);
  const cachePrueba = {
    cambios: { "NP2|2026-12": { np: "NP2", mes: "2026-12", cantidad: 0 } },
    quitados: {},
    bom: [{ np: "NP9" }],
  };
  const npsDeCaptura = vm.runInNewContext(bloqueNps[0] + "\nforecastNpsDeCaptura;", {
    forecastLineasEnMemoria: () => [{ np: "NP1", mes: "2026-12", cantidad: 5 }],
    forecastCache: cachePrueba,
  });
  assert.equal(npsDeCaptura().join(","), "NP1,NP2");
  // Un NP quitado del escenario desaparece de la captura de inmediato.
  cachePrueba.quitados.NP2 = true;
  assert.equal(npsDeCaptura().join(","), "NP1");

  // Prueba real del filtro: solo ensambles activos y que no esten ya capturados.
  const bloque = app.match(/function forecastEnsamblesParaAgregar\(\) \{[\s\S]*?\n\}/);
  assert.ok(bloque, "no se encontro forecastEnsamblesParaAgregar en app.js");
  const helper = vm.runInNewContext(bloque[0] + "\nforecastEnsamblesParaAgregar;", {
    forecastNpsDeCaptura: () => ["NP1"],
    state: {
      items: [
        { code: "NP1", isAssembly: true, inactive: false, description: "ya capturado" },
        { code: "NP2", type: "Assembly", inactive: false, description: "disponible" },
        { code: "np2", isAssembly: true, inactive: false, description: "duplicado" },
        { code: "NP3", isAssembly: true, inactive: true, description: "inactivo" },
        { code: "NP4", type: "InvtPart", isAssembly: false, inactive: false, description: "comprado" },
      ],
    },
  });
  assert.equal(helper().map((fila) => fila.np).join(","), "NP2");

  // Prueba real del filtro de la lista desplegable.
  const bloqueFiltro = app.match(/function forecastFiltrarEnsambles\(lista, filtro\) \{[\s\S]*?\n\}/);
  assert.ok(bloqueFiltro, "no se encontro forecastFiltrarEnsambles en app.js");
  const filtrar = vm.runInNewContext(bloqueFiltro[0] + "\nforecastFiltrarEnsambles;", {});
  const catalogo = [
    { np: "MM-1001", descripcion: "Banda transportadora" },
    { np: "MM-1002", descripcion: "Banda de salida" },
    { np: "MM-2000", descripcion: "Rodillo" },
  ];
  assert.deepEqual(filtrar(catalogo, "100").map((f) => f.np), ["MM-1001", "MM-1002"]);
  assert.deepEqual(filtrar(catalogo, "rodillo").map((f) => f.np), ["MM-2000"]);
  assert.deepEqual(filtrar(catalogo, "mm-2000").map((f) => f.np), ["MM-2000"]);
  assert.deepEqual(filtrar(catalogo, "no-existe"), []);
  assert.equal(filtrar(catalogo, "").length, 3);
});

test("quitar un NP del escenario: sale de la captura y se borra al guardar", () => {
  assert.match(app, /function forecastQuitarNp\(np\) \{/);
  assert.match(app, /class="forecast-np-quitar"/);
  assert.match(app, /forecastQuitarNp\(boton\.getAttribute\("data-np"\)\)/);
  // Se marca como quitado y sus meses guardados viajan en cero para que el
  // escritor borre las filas; el BOM (compartido) no se toca.
  assert.match(app, /forecastCache\.quitados\[codigo\] = true/);
  assert.match(app, /forecastCache\.cambios\[codigo \+ "\|" \+ mes\] = \{ np: codigo, mes: mes, cantidad: 0 \}/);
  assert.match(app, /Object\.keys\(forecastCache\.quitados\)\.forEach\(function \(np\) \{/);
});

test("el mes inicial vuelve a la pagina como texto aaaa-mm-01, no como Date", () => {
  // MEDIDO 2026-12-15: normalizarMesInicio devuelve un Date; si se colaba, el
  // escritor lo rechazaba ("el mes inicial ... aaaa-mm") y no se guardaba nada.
  assert.match(app, /const normalizado = core\.normalizarMesInicio\(valor\);/);
  assert.match(app, /normalizado instanceof Date/);
  assert.match(app, /normalizado\.toISOString\(\)\.slice\(0, 10\)/);

  // Prueba real del helper, aislado con el motor: "2026-12" tiene que salir
  // como texto "2026-12-01", nunca como Date.
  const contextoCore = { globalThis: {} };
  vm.runInNewContext(coreFuente, contextoCore, { filename: "forecast-core.js" });
  const core = contextoCore.globalThis.ForecastCore;
  const bloque = app.match(/function forecastMesInicioDe\(forecast\) \{[\s\S]*?\n\}/);
  assert.ok(bloque, "no se encontro forecastMesInicioDe en app.js");
  const helper = vm.runInNewContext(bloque[0] + "\nforecastMesInicioDe;", { forecastModulo: () => core });
  assert.equal(helper({ mesInicio: "2026-12" }), "2026-12-01");
  assert.equal(helper({ mesInicio: "2026-12-15" }), "2026-12-01");
  assert.equal(helper({}), "");
});

test("la captura guarda SOLO las celdas cambiadas", () => {
  // El escritor documenta que mandar la cuadricula entera dispararia un DELETE
  // por celda en cero. La pagina tiene que mandar `cambios`, no `lineas`.
  assert.match(app, /const claves = Object\.keys\(forecastCache\.cambios \|\| \{\}\)/);
  assert.match(app, /guardarLineasForecast\(id, cambios\)/);
  assert.doesNotMatch(app, /guardarLineasForecast\([^)]*lineas/);
});

test("autoguardar y teclear no repintan la cuadricula: el cursor se queda en la celda", () => {
  const desde = app.indexOf("async function forecastAutosave()");
  const hasta = app.indexOf("function forecastModulo()");
  assert.ok(desde > 0 && hasta > desde, "no se encontro forecastAutosave");
  const autosave = app.slice(desde, hasta);
  // El envio actualiza el estado y el reporte, pero NO vuelve a pintar la captura
  // (repintarla en medio de la escritura sacaria el cursor de la celda).
  assert.doesNotMatch(autosave, /renderForecastPanel\(\)/);
  assert.match(autosave, /renderForecastReporte\(\)/);
  assert.match(app, /function forecastActualizarTotales\(\)/);
  assert.match(app, /input\.addEventListener\("change", function \(\) \{\s+\/\/ Sin repintar/);
  assert.match(app, /forecastActualizarTotales\(\);/);
  // El boton manual sigue existiendo para forzar el envio si el autoguardado fallo.
  assert.match(app, /els\.forecastGuardarBtn\?\.addEventListener\("click", forecastGuardarCaptura\)/);
  assert.match(template, /id="forecastGuardarBtn"/);
});

test("autoguardado: cada celda se manda sola y el boton solo fuerza el envio", () => {
  // Decision del usuario 2026-12-15: no quiere pulsar Guardar captura.
  assert.match(app, /const FORECAST_AUTOSAVE_MS = 900;/);
  assert.match(app, /function forecastAutosaveProgramar\(\)/);
  assert.match(app, /async function forecastAutosave\(\)/);
  assert.match(app, /forecastCancelaAutosave\(\);/);
  // Lo tecleado durante el envio no se pierde: se reenvia en la siguiente pasada.
  assert.match(app, /if \(forecastCache\.cambios\[clave\] !== cambio\) return;\s+delete forecastCache\.cambios\[clave\]/);
  // Si quedan celdas pendientes (se siguio tecleando), se repite el envio.
  assert.match(app, /if \(pendientes\) forecastAutosaveProgramar\(\);/);
  // El boton manual ya no escribe por su cuenta: fuerza el envio de lo pendiente.
  assert.match(app, /const ok = await forecastAutosave\(\);/);
});

test("un NP agregado sin cantidad no desaparece cuando el autoguardado limpia los cambios", () => {
  // La fila del NP vive en `nuevos`, no en un cero de `cambios` que el envio borra.
  assert.match(app, /nuevos: \{\},/);
  assert.match(app, /forecastCache\.nuevos\[codigo\] = true;/);
  assert.match(app, /Object\.keys\(forecastCache\.nuevos \|\| \{\}\)\.forEach/);
  assert.match(app, /nuevos: forecastCache\.nuevos,/);
});

test("una celda en cero se marca como cambio para que el escritor la borre", () => {
  assert.match(app, /forecastCache\.cambios\[np \+ "\|" \+ mes\] = \{ np: np, mes: mes, cantidad:/);
});

test("la siembra del BOM usa el historico y manda las claves manuales", () => {
  assert.match(app, /core\.sembrarBomDesdeOrdenes\(\{/);
  assert.match(app, /ordenes: state\.workOrders/);
  assert.match(app, /materiales: state\.materials/);
  // La siembra es del ESCENARIO: si no se limita a los NP capturados, mete al
  // BOM (y a la cuadricula) partes que nadie capturo.
  assert.match(app, /const npsEscenario = forecastNpsDeCaptura\(\);/);
  assert.match(app, /nps: npsEscenario/);
  // La siembra no puede pisar lo que capturo una persona: la decision viaja a la base.
  assert.match(app, /clavesManuales: manuales/);
  assert.match(app, /String\(fila\.origen \|\| ""\) === "manual"/);
});

test("el reporte se calcula con el motor y no se guarda", () => {
  assert.match(app, /core\.construirReporte\(\{/);
  assert.match(app, /forecast: \{\s*mesInicio: forecastCache\.mesInicio,/);
  assert.match(app, /bom: forecastCache\.bom/);
  assert.match(app, /inventario: state\.inventory/);
  // Decision 2026-12-16: las OVs no son demanda del forecast; solo lo capturado.
  assert.doesNotMatch(app, /ordenesVenta: state\.salesOrders/);
  assert.match(app, /ordenes: state\.workOrders/);
  assert.match(app, /materiales: state\.materials/);
});

test("el reporte es una matriz: meses en filas y un material por columna", () => {
  // Decision 2026-12-15: dos columnas por mes (Nec./Falta) se leian mal y ademas
  // el encabezado quedaba desalineado (las 6 primeras cabeceras eran texto suelto).
  assert.match(app, /let cabecera = '<th class="forecast-reporte-mes">Mes<\/th>';/);
  assert.match(app, /'<span class="forecast-reporte-codigo">' \+ escapeHtml\(fila\.material\)/);
  assert.match(app, /forecast-reporte-total/);
  assert.match(app, /fila\.faltanteTotal/);
  assert.match(app, /Number\(materiales\[f\]\.necesidad\[m\]\) > 0/);
  assert.doesNotMatch(app, /cabecera2\.push\("Falta"\)/);
  assert.doesNotMatch(app, /<th colspan="2">/);
  // Pedido del usuario 2026-12-15: se quita "Primer faltante" y "Libre" pasa a ser
  // la existencia actual del inventario (available), no el libre neto de OTs.
  assert.doesNotMatch(app, /"Primer faltante"/);
  assert.doesNotMatch(app, /fila\.primerMesFaltante/);
  assert.match(app, /filaDe\("Existencia actual"/);
  assert.match(app, /fila\.disponible != null \? fila\.disponible : fila\.libre/);
  // El encabezado de cada material (NP, descripcion y tipo) va centrado.
  assert.match(estilos, /\.forecast-report-table thead th \{[^}]*text-align: center/);
});

test("el Excel sale de las hojas del motor, incluida la del reporte visible", () => {
  assert.match(app, /core\.hojasDelReporte\(reporte, lineas\)/);
  assert.match(app, /hojas\.length \+ " hojas"/);
  // El motor usa `nombre` y el constructor XLSX `name`: sin el mapeo el archivo
  // salia con hojas "Hoja1, Hoja2, Hoja3" en vez de Reporte/Materiales/Por NP.
  assert.match(app, /return \{ name: hoja\.nombre, headers: hoja\.headers, rows: hoja\.rows \};/);
  assert.match(app, /buildMultiSheetXlsxBytes\(hojas\)/);
  assert.match(app, /downloadBlob\(bytes, "forecast-"/);
});

test("el build inyecta ForecastCore antes de la app y no deja marcadores", () => {
  assert.match(build, /\.replace\("\{\{FORECAST_CORE\}\}", \(\) => forecastCore\.trimEnd\(\)\)/);
  const posicionCore = template.indexOf("{{FORECAST_CORE}}");
  const posicionApp = template.indexOf("{{PLANNING_APP}}");
  assert.ok(posicionCore >= 0 && posicionApp > posicionCore, "el motor tiene que cargar antes de la app");
});

test("la cuadricula tiene estilos propios y no rompe el ancho de la pagina", () => {
  assert.match(estilos, /\.forecast-capture-table input\.forecast-cell/);
  assert.match(estilos, /\.forecast-capture-table th \{ position: sticky; top: 0;/);
  assert.match(estilos, /\.forecast-dirty/);
});

test("la captura sin guardar sobrevive a un refresco: borrador local por forecast", () => {
  // Bug del usuario 2026-12-15: capturo cantidades, refresco sin pulsar Guardar y
  // la cuadricula vuelve vacia. La captura vivia solo en memoria.
  assert.match(app, /const FORECAST_BORRADOR_KEY = "plan-forecast-borrador-v1"/);
  assert.match(app, /const FORECAST_ELEGIDO_KEY = "plan-forecast-elegido-v1"/);
  // Se guarda al teclear (no solo al salir de la celda) y al quitar/agregar NP.
  assert.match(app, /input\.addEventListener\("input", function \(\) \{\s+if \(anotarCelda\(input\)\) forecastActualizarTotales\(\);/);
  assert.match(app, /forecastBorradorGuardar\(\);/);
  // Al cargar se reaplica el borrador y se avisa; al guardar la captura se descarta.
  assert.match(app, /const recuperado = forecastBorradorAplicar\(elegido\.id\)/);
  assert.match(app, /forecastBorradorDescartar\(forecastCache\.id\);/);
  // Y se recuerda el forecast elegido para no volver siempre al primero.
  assert.match(app, /forecastElegidoRecordar\(elegido\.id\)/);
  assert.match(app, /const recordado = forecastElegidoRecordado\(\)/);

  const bloque = app.match(/const FORECAST_BORRADOR_KEY[\s\S]*?function forecastElegidoRecordado\(\) \{[\s\S]*?\n\}/)[0];
  const almacen = new Map();
  const fakeWindow = {
    localStorage: {
      getItem: (k) => (almacen.has(k) ? almacen.get(k) : null),
      setItem: (k, v) => { almacen.set(k, String(v)); },
    },
  };
  const cache = { id: "f1", cambios: {}, quitados: {} };
  const api = vm.runInNewContext(
    bloque + "\n({ forecastBorradorGuardar, forecastBorradorAplicar, forecastBorradorDescartar });",
    { window: fakeWindow, forecastCache: cache, Date }
  );
  cache.cambios["NP1|2027-01"] = { np: "NP1", mes: "2027-01", cantidad: 7 };
  cache.quitados.NP2 = true;
  api.forecastBorradorGuardar();

  // El refresco: cache nueva y el mismo navegador.
  const nueva = { id: "f1", cambios: {}, quitados: {} };
  const api2 = vm.runInNewContext(
    bloque + "\n({ forecastBorradorAplicar, forecastBorradorDescartar });",
    { window: fakeWindow, forecastCache: nueva, Date }
  );
  assert.deepEqual({ ...api2.forecastBorradorAplicar("f1") }, { celdas: 1, nps: 1 });
  assert.equal(nueva.cambios["NP1|2027-01"].cantidad, 7);
  assert.equal(nueva.quitados.NP2, true);

  // Guardar captura borra el borrador: nada queda como "sin guardar".
  api2.forecastBorradorDescartar("f1");
  assert.deepEqual({ ...api2.forecastBorradorAplicar("f1") }, { celdas: 0, nps: 0 });
});
