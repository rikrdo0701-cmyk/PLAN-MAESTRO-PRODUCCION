/**
 * IMPORTAR EL ORDEN DE LA COLA (RULE-PLAN-017).
 *
 * Fija el predicado puro que decide si un archivo se puede aplicar: solo reordena, no
 * agrega ni quita. Los candados: OT duplicada, OT ajena y OT libre que falta. Una bloqueada
 * que venga en el archivo se ignora (no se mueve ni se pierde).
 *
 * Ademas fija por fuente las piezas que no se pueden probar sin navegador: el export solo
 * con libres visibles, la hoja control oculta, el sello con revision y el boton/lector en
 * el template.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";

const RAIZ = process.cwd();
const coreSrc = await readFile(path.join(RAIZ, "src/web/planning/planning-workflow-core.js"), "utf8");
const appSrc = await readFile(path.join(RAIZ, "src/web/planning/app.js"), "utf8");
const templateSrc = await readFile(path.join(RAIZ, "src/web/planning/index.template.html"), "utf8");
const buildSrc = await readFile(path.join(RAIZ, "scripts/build-appscript.mjs"), "utf8");

const contexto = { globalThis: {}, setTimeout, clearTimeout };
vm.runInNewContext(coreSrc, contexto, { filename: "planning-workflow-core.js" });
const core = contexto.globalThis.PlanningWorkflowCore;
const validar = core.validarOrdenColaImportado;

const lista = (valor) => Array.from(valor || []);

test("el predicado se exporta", () => {
  assert.equal(typeof validar, "function");
});

test("reordena solo las libres y sube las bloqueadas al principio", () => {
  const resultado = validar(["1", "2", "3"], ["2"], ["3", "1"]);
  assert.equal(resultado.ok, true);
  assert.deepEqual(lista(resultado.orden), ["2", "3", "1"]);
  assert.equal(resultado.cambios, 3);
  assert.equal(resultado.total, 3);
});

test("sin cambios, cambios = 0", () => {
  const resultado = validar(["1", "2", "3"], [], ["1", "2", "3"]);
  assert.equal(resultado.ok, true);
  assert.equal(resultado.cambios, 0);
});

test("duplicada en el archivo: error y no hay orden", () => {
  const resultado = validar(["1", "2"], [], [{ ot: "1", fila: 2 }, { ot: "1", fila: 3 }]);
  assert.equal(resultado.ok, false);
  assert.equal(resultado.orden, null);
  assert.ok(resultado.errores.some((error) => error.codigo === "DUPLICADA"));
});

test("OT ajena: error", () => {
  const resultado = validar(["1", "2"], [], ["1", "9"]);
  assert.equal(resultado.ok, false);
  assert.ok(resultado.errores.some((error) => error.codigo === "AJENA" && error.ot === "9"));
});

test("libre de la cola que falta en el archivo: error", () => {
  const resultado = validar(["1", "2"], [], ["1"]);
  assert.equal(resultado.ok, false);
  assert.deepEqual(lista(resultado.faltantes), ["2"]);
  assert.ok(resultado.errores.some((error) => error.codigo === "FALTANTE" && error.ot === "2"));
});

test("una bloqueada que viene en el archivo se ignora y no se pierde", () => {
  const resultado = validar(["1", "2"], ["2"], ["1", "2"]);
  assert.equal(resultado.ok, true);
  assert.equal(resultado.ignoradas.length, 1);
  assert.deepEqual(lista(resultado.orden), ["2", "1"]);
});

test("una programada sin candado cuenta como libre (la lista de bloqueadas la decide la pagina)", () => {
  const resultado = validar(["1", "2"], [], ["2", "1"]);
  assert.equal(resultado.ok, true);
  assert.deepEqual(lista(resultado.orden), ["2", "1"]);
});

test("el folio se compara literal: espacios y mayusculas no, prefijos si", () => {
  const conEspacios = validar([" 4563 "], [], ["4563"]);
  assert.equal(conEspacios.ok, true);
  assert.deepEqual(lista(conEspacios.orden), [" 4563 "]);
  const conPrefijo = validar(["4563"], [], ["OT-4563"]);
  assert.equal(conPrefijo.ok, false);
  assert.ok(conPrefijo.errores.some((error) => error.codigo === "AJENA"));
});

test("cola vacia o archivo sin OTs: rechazo explicito", () => {
  assert.equal(validar([], [], []).ok, false);
  assert.equal(validar(["1"], [], []).ok, false);
});

test("cola con folios repetidos: rechazo (el orden perderia uno)", () => {
  const resultado = validar(["1", "2", "1"], [], ["1", "2"]);
  assert.equal(resultado.ok, false);
  assert.ok(resultado.errores.some((error) => error.codigo === "COLA_DUPLICADA" && error.ot === "1"));
});

test("propiedad: cualquier permutacion valida es una permutacion exacta", () => {
  const cola = Array.from({ length: 40 }, (_, indice) => String(1000 + indice));
  for (let vuelta = 0; vuelta < 200; vuelta += 1) {
    const mezcla = cola.slice();
    for (let indice = mezcla.length - 1; indice > 0; indice -= 1) {
      const otro = Math.floor(Math.random() * (indice + 1));
      [mezcla[indice], mezcla[otro]] = [mezcla[otro], mezcla[indice]];
    }
    const resultado = validar(cola, [], mezcla);
    assert.equal(resultado.ok, true);
    assert.equal(resultado.orden.length, cola.length);
    assert.deepEqual(lista(resultado.orden).slice().sort(), cola.slice().sort());
  }
});

test("el export usa la cola y excluye solo el candado visible", () => {
  assert.match(appSrc, /const libres = \(state\.selectedOts \|\| \[\]\)\.filter\(\(ot\) => !bloqueadaVisibleCola\(ot\)\);/);
  assert.match(appSrc, /function bloqueadaVisibleCola\(ot\) \{\s*return isJobLocked\(ot\) && !isProgrammedJobStatus\(jobStatusForOt\(ot\)\);/);
  assert.doesNotMatch(appSrc, /state\.selectedOts\.map\(\(ot\) => jobsByOt\.get\(ot\)\)\.filter\(Boolean\)/);
  assert.match(appSrc, /headers: \["Orden", \.\.\.XLSX_QUEUE_HEADERS\]/);
});

test("la hoja control se escribe oculta y con la revision", () => {
  assert.match(appSrc, /sheet\.hidden === true \? ' state="hidden"' : ""/);
  assert.match(appSrc, /\["sello", COLA_XLSX_SELLO\]/);
  assert.match(appSrc, /\["revision", String\(Number\(state\.revision \|\| 0\)\)\]/);
  assert.match(appSrc, /\["total", String\(Number\(total\) \|\| 0\)\]/);
});

test("el import valida el sello, el total y la permutacion antes de guardar", () => {
  assert.match(appSrc, /function validarSelloCola\(sello\)/);
  assert.match(appSrc, /sello\.total !== folios\.length/);
  assert.match(appSrc, /function aplicarOrdenColaImportado\(resultado\)/);
  assert.match(appSrc, /orden\.every\(\(ot\) => clavesAntes\.has\(materialOtKey\(ot\)\)\)/);
  assert.match(appSrc, /await flushPlanSave\("plan"\)/);
});

test("el template trae boton, input y el marcador del lector", () => {
  assert.match(templateSrc, /id="importQueueXlsxBtn"/);
  assert.match(templateSrc, /id="importQueueXlsxInput"[^>]*accept="\.xlsx/);
  assert.match(templateSrc, /\{\{XLSX_READER\}\}/);
});

test("el build inyecta el lector y no deja el marcador", () => {
  assert.match(buildSrc, /read\("src\/web\/planning\/xlsx-reader\.js"\)/);
  assert.match(buildSrc, /\.replace\("\{\{XLSX_READER\}\}",\s*\(\)\s*=>\s*xlsxReader\.trimEnd\(\)\)/);
});
