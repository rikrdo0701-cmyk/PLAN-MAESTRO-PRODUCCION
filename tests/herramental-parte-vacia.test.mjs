// =============================================================================
// HERRAMENTAL EN PREPARAR OT: OPERACION SIN PARTE NO ELIGE CATALOGO AJENO
// =============================================================================
import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import path from "node:path";

const app = await readFile(path.resolve("src/web/planning/app.js"), "utf8");

function cargar() {
  const inicio = app.indexOf("function toolCatalogForAppOperation(op) {");
  const fin = app.indexOf("function subcontractDaysForAppOperation(op) {", inicio);
  assert.ok(inicio >= 0 && fin > inicio, "no se encontro toolCatalogForAppOperation");
  const fuente = app.slice(inicio, fin);
  const contexto = {
    state: {
      toolCatalog: [
        { id: "H-1", part: "C 590", herramental: "DOBLEZ", kitHerramental: "K-1", active: true },
        { id: "H-2", part: "", herramental: "PLIEGUE", kitHerramental: "K-2", active: true },
      ],
    },
    normalizeStatus: (valor) => String(valor == null ? "" : valor).trim().toUpperCase(),
    cleanToolValue: (valor) => String(valor == null ? "" : valor).trim(),
    isBendingAppOperation: (op) => ["5459", "5527"].includes(String(op && op.ct || "")),
  };
  vm.createContext(contexto);
  vm.runInContext(fuente + "\nthis.api = { toolCatalogForAppOperation };", contexto);
  return contexto.api.toolCatalogForAppOperation;
}

test("operacion de doblado sin parte no elige ningun item del catalogo de herramental", () => {
  const fn = cargar();
  assert.equal(fn({ ct: "5459", parte: "", herramental: "PLIEGUE", kitHerramental: "K-2" }), null);
  assert.equal(fn({ ct: "5459", parte: "   " }), null);
  assert.equal(fn({ ct: "5459", parte: null, herramental: "DOBLEZ" }), null);
});

test("operacion con parte sigue emparejando por parte y herramental o kit", () => {
  const fn = cargar();
  const exacto = fn({ ct: "5459", parte: "c 590", herramental: "doblez", kitHerramental: "k-1" });
  assert.equal(exacto && exacto.id, "H-1");
  const porParte = fn({ ct: "5527", parte: "C 590" });
  assert.equal(porParte && porParte.id, "H-1");
  assert.equal(fn({ ct: "5459", parte: "OTRA PARTE" }), null);
  assert.equal(fn({ ct: "0000", parte: "C 590" }), null, "no es doblado: no aplica catalogo");
});
