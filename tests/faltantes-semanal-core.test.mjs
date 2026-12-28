// =============================================================================
// NUCLEO PURO DEL TABLERO SEMANAL COMP P2
// =============================================================================
// Reglas cerradas con el usuario (ver docs/REGLAS.md y
// docs/schema-faltante-semanal.sql):
//   - Clasificaciones fijas: P1, P2, COMP P1, COMP P2, MP P1, MP P2.
//   - Faltantes muestra sin clasificar, P1, COMP P1 y MP P1; oculta P2, COMP P2
//     y MP P2.
//   - Semana local lunes a viernes identificada por la fecha del lunes.
//   - base = max(0, demandaOV + demandaOT - existencia - coberturaOT).
//   - FALTANTE = max(0, base - ATRASADO - suma de las 4 semanas).
//   - Revision diaria por existencia (una vez al dia local), rollover de semana,
//     recorte por baja de demanda con excepcion de una sola casilla y
//     confirmacion manual con manual_pendiente.
import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import path from "node:path";

const fuente = await readFile(path.resolve("src/web/planning/faltantes-semanal-core.js"), "utf8");
const contexto = { console };
contexto.globalThis = contexto;
vm.createContext(contexto);
vm.runInContext(fuente, contexto, { filename: "faltantes-semanal-core.js" });
const core = contexto.FaltantesSemanalCore;

test("clasificaciones: normaliza las seis fijas y rechaza cualquier otra", () => {
  assert.deepEqual(Array.from(core.CLASIFICACIONES), ["P1", "P2", "COMP P1", "COMP P2", "MP P1", "MP P2"]);
  assert.equal(core.normalizarClasificacion(" comp   p2 "), "COMP P2");
  assert.equal(core.normalizarClasificacion("p1"), "P1");
  assert.equal(core.normalizarClasificacion("COMP P3"), "");
  assert.equal(core.normalizarClasificacion(""), "");
  assert.equal(core.clasificacionValida("MP P1"), true);
  assert.equal(core.clasificacionValida("otra"), false);
});

test("Faltantes muestra sin clasificar, P1, COMP P1 y MP P1; oculta las de Planta 2", () => {
  for (const visible of ["", "P1", "COMP P1", "MP P1"]) {
    assert.equal(core.visibleEnFaltantes(visible), true, `${visible || "sin clasificar"} debe verse`);
  }
  for (const oculta of ["P2", "COMP P2", "MP P2"]) {
    assert.equal(core.visibleEnFaltantes(oculta), false, `${oculta} debe ocultarse`);
  }
  assert.equal(core.esCompP2("COMP P2"), true);
  assert.equal(core.esCompP2("COMP P1"), false);
});

test("fechas locales: semana lunes a viernes identificada por el lunes", () => {
  // 2026-12-28 es lunes; 2026-12-30 miercoles; 2027-01-03 domingo.
  assert.equal(core.lunesDe("2026-12-28"), "2026-12-28");
  assert.equal(core.lunesDe("2026-12-30"), "2026-12-28");
  assert.equal(core.lunesDe("2027-01-03"), "2026-12-28");
  assert.equal(core.esLunes("2026-12-28"), true);
  assert.equal(core.esLunes("2026-12-29"), false);
  assert.equal(core.sumarDias("2026-12-28", 7), "2027-01-04");
  assert.equal(core.etiquetaSemana("2026-12-28"), "28/12");
  assert.equal(core.normalizarFecha("2026-12-28T15:00:00"), "2026-12-28");
  assert.equal(core.normalizarFecha("2026-02-31"), "");
  assert.equal(core.normalizarFecha("texto"), "");
});

test("ventana rodante: semana actual + 3, identificada por el lunes", () => {
  const v = core.ventanaSemanal("2026-12-30");
  assert.equal(v.hoy, "2026-12-30");
  assert.equal(v.lunes, "2026-12-28");
  assert.deepEqual(Array.from(v.semanas), ["2026-12-28", "2027-01-04", "2027-01-11", "2027-01-18"]);
  assert.deepEqual(Array.from(v.etiquetas), ["28/12", "04/01", "11/01", "18/01"]);
});

test("formula del tablero: demanda neta, base y FALTANTE final", () => {
  assert.equal(core.demandaNeta({ demandaOV: 40, demandaOT: 10, coberturaOT: 15 }), 35);
  assert.equal(core.baseFaltante({ demandaOV: 40, demandaOT: 10, coberturaOT: 15, existencia: 5 }), 30);
  assert.equal(core.baseFaltante({ demandaOV: 5, demandaOT: 0, coberturaOT: 0, existencia: 50 }), 0);
  // MCR: base 40, captura 30 -> FALTANTE 10.
  assert.equal(core.faltanteFinal(40, 0, { "2026-12-28": 30 }), 10);
  // CPL YG: base 44, 16 + 68 -> CUBIERTO (FALTANTE 0).
  assert.equal(core.faltanteFinal(44, 0, { "2026-12-28": 16, "2027-01-04": 68 }), 0);
  assert.equal(core.sumaSemanas({ "2026-12-28": 16, "2027-01-04": 68 }), 84);
  assert.equal(core.pendienteTotal(5, { "2026-12-28": 3 }), 8);
  assert.equal(core.filaVisible({ base: 0, atrasado: 0, semanas: {} }), false);
  assert.equal(core.filaVisible({ base: 1, atrasado: 0, semanas: {} }), true);
  assert.equal(core.filaVisible({ base: 0, atrasado: 2, semanas: {} }), true);
  assert.equal(core.filaVisible({ base: 0, atrasado: 0, semanas: { "2026-12-28": 1 } }), true);
});

test("capturas: agrupar y desagrupar ignoran ceros y fechas invalidas", () => {
  const mapa = core.agruparCapturas([
    { articulo: "mcr", semana: "2026-12-28", cantidad: 5 },
    { articulo: "MCR", semana: "2026-12-28", cantidad: 2 },
    { articulo: "MCR", semana: "2026-12-29", cantidad: 0 },
    { articulo: "MCR", semana: "no-fecha", cantidad: 9 },
    { articulo: "CPL", semana: "2027-01-04", cantidad: 91 },
  ]);
  assert.equal(mapa.MCR["2026-12-28"], 7);
  assert.equal(mapa.MCR["2026-12-29"], undefined);
  assert.equal(mapa.CPL["2027-01-04"], 91);
  const filas = core.desagruparCapturas(mapa);
  assert.deepEqual(JSON.parse(JSON.stringify(filas)), [
    { articulo: "CPL", semana: "2027-01-04", cantidad: 91 },
    { articulo: "MCR", semana: "2026-12-28", cantidad: 7 },
  ]);
});

test("articulo COMP P2 nuevo: inicializa fotos con los valores actuales sin deteccion retroactiva", () => {
  const res = core.procesarTablero({
    hoy: "2026-12-28",
    articulos: [{ articulo: "MCR", base: 40, demandaNeta: 50, existencia: 10 }],
    estados: {},
    capturas: {},
    control: { ultimaRevision: "2026-12-27", semanaVigente: "2026-12-21" },
  });
  assert.deepEqual(Array.from(res.inicializados), ["MCR"]);
  assert.equal(res.estados.MCR.existenciaFoto, 10);
  assert.equal(res.estados.MCR.demandaNetaFoto, 50);
  assert.equal(res.estados.MCR.atrasado, 0);
  assert.equal(res.estados.MCR.manualPendiente, 0);
  assert.equal(res.control.ultimaRevision, "2026-12-28");
  assert.equal(res.control.semanaVigente, "2026-12-28");
  // La revision diaria corrio pero el delta es 0: no toca pendientes.
  assert.equal(res.revisionDiariaAplicada, true);
});

test("rollover de semana: lo no cubierto de la semana que cierra pasa a ATRASADO", () => {
  const res = core.procesarTablero({
    hoy: "2026-12-28",
    articulos: [{ articulo: "MCR", base: 40, demandaNeta: 50, existencia: 10 }],
    estados: { MCR: { atrasado: 2, existenciaFoto: 10, demandaNetaFoto: 50, manualPendiente: 0 } },
    capturas: { MCR: { "2026-12-21": 5, "2026-12-28": 3 } },
    control: { ultimaRevision: "2026-12-27", semanaVigente: "2026-12-21" },
  });
  assert.equal(res.rolloverAplicado, true);
  assert.equal(res.estados.MCR.atrasado, 7, "2 previos + 5 de la semana vencida");
  assert.deepEqual({ ...res.capturas.MCR }, { "2026-12-28": 3 });
  assert.equal(res.control.semanaVigente, "2026-12-28");
  // La revision diaria corre porque ultima_revision era el dia anterior; el
  // delta de existencia es 0 (10 -> 10), asi que no toca pendientes.
  assert.equal(res.revisionDiariaAplicada, true);
});

test("rollover con varias semanas vencidas acumula todo en ATRASADO y conserva semanas futuras", () => {
  const res = core.procesarTablero({
    hoy: "2027-01-11",
    articulos: [{ articulo: "MCR", base: 20, demandaNeta: 20, existencia: 0 }],
    estados: { MCR: core.estadoInicial({ demandaNeta: 20, existencia: 0 }) },
    capturas: { MCR: { "2026-12-28": 4, "2027-01-04": 6, "2027-01-11": 2 } },
    control: { ultimaRevision: "2027-01-11", semanaVigente: "2026-12-28" },
  });
  assert.equal(res.estados.MCR.atrasado, 10);
  assert.deepEqual({ ...res.capturas.MCR }, { "2027-01-11": 2 });
});

test("revision diaria: aumento de existencia descuenta manual_pendiente y luego de viejo a nuevo", () => {
  const res = core.procesarTablero({
    hoy: "2026-12-29",
    articulos: [{ articulo: "MCR", base: 20, demandaNeta: 20, existencia: 14 }],
    estados: {
      MCR: { atrasado: 4, existenciaFoto: 10, demandaNetaFoto: 20, manualPendiente: 2 },
    },
    capturas: { MCR: { "2026-12-28": 3, "2027-01-04": 5 } },
    control: { ultimaRevision: "2026-12-28", semanaVigente: "2026-12-28" },
  });
  assert.equal(res.revisionDiariaAplicada, true);
  // delta = 4; primero consume manual_pendiente 2 -> queda delta 2;
  // despues ATRASADO 4 - 2 = 2; las capturas no se tocan.
  assert.equal(res.estados.MCR.manualPendiente, 0);
  assert.equal(res.estados.MCR.atrasado, 2);
  assert.deepEqual({ ...res.capturas.MCR }, { "2026-12-28": 3, "2027-01-04": 5 });
  assert.equal(res.estados.MCR.existenciaFoto, 14);
});

test("revision diaria: el delta sobrante se ignora y no recorta por alza de existencia", () => {
  const res = core.procesarTablero({
    hoy: "2026-12-29",
    articulos: [{ articulo: "MCR", base: 0, demandaNeta: 10, existencia: 30 }],
    estados: {
      MCR: { atrasado: 1, existenciaFoto: 10, demandaNetaFoto: 10, manualPendiente: 0 },
    },
    capturas: { MCR: { "2026-12-28": 2, "2027-01-04": 3 } },
    control: { ultimaRevision: "2026-12-28", semanaVigente: "2026-12-28" },
  });
  assert.equal(res.estados.MCR.atrasado, 0);
  assert.equal(res.capturas.MCR, undefined, "las capturas descontadas a 0 se borran");
  // Se descontaron las 4 piezas pendientes y el delta sobrante (16) se ignora.
  assert.equal(res.estados.MCR.existenciaFoto, 30);
  assert.equal(res.recorteAplicado, false);
});

test("revision diaria: si la existencia baja no resta pendiente y actualiza la foto", () => {
  const res = core.procesarTablero({
    hoy: "2026-12-29",
    articulos: [{ articulo: "MCR", base: 10, demandaNeta: 10, existencia: 0 }],
    estados: {
      MCR: { atrasado: 3, existenciaFoto: 10, demandaNetaFoto: 20, manualPendiente: 1 },
    },
    capturas: { MCR: { "2026-12-28": 2 } },
    control: { ultimaRevision: "2026-12-28", semanaVigente: "2026-12-28" },
  });
  // La demanda neta bajo de 20 a 10 y el pendiente (5) no supera la base (10): no recorta.
  assert.equal(res.estados.MCR.atrasado, 3);
  assert.equal(res.estados.MCR.manualPendiente, 1);
  assert.deepEqual({ ...res.capturas.MCR }, { "2026-12-28": 2 });
  assert.equal(res.estados.MCR.existenciaFoto, 0);
  assert.equal(res.estados.MCR.demandaNetaFoto, 10);
});

test("revision diaria corre una sola vez por dia local", () => {
  const base = {
    hoy: "2026-12-29",
    articulos: [{ articulo: "MCR", base: 10, demandaNeta: 20, existencia: 14 }],
    estados: { MCR: { atrasado: 4, existenciaFoto: 10, demandaNetaFoto: 20, manualPendiente: 0 } },
    capturas: {},
    control: { ultimaRevision: "2026-12-29", semanaVigente: "2026-12-28" },
  };
  const res = core.procesarTablero(base);
  assert.equal(res.revisionDiariaAplicada, false);
  assert.equal(res.estados.MCR.atrasado, 4);
  assert.equal(res.estados.MCR.existenciaFoto, 10, "la foto no se mueve hasta el siguiente dia");
});

test("recorte por baja de demanda: exceso se recorta de viejo a nuevo cuando hay varias casillas", () => {
  const res = core.procesarTablero({
    hoy: "2026-12-29",
    articulos: [{ articulo: "MCR", base: 10, demandaNeta: 10, existencia: 0 }],
    estados: { MCR: { atrasado: 5, existenciaFoto: 0, demandaNetaFoto: 20, manualPendiente: 0 } },
    capturas: { MCR: { "2026-12-28": 4, "2027-01-04": 6 } },
    control: { ultimaRevision: "2026-12-29", semanaVigente: "2026-12-28" },
  });
  assert.equal(res.recorteAplicado, true);
  // pendiente = 15, base = 10 -> exceso 5. Se recorta ATRASADO 5 completo.
  assert.equal(res.estados.MCR.atrasado, 0);
  assert.deepEqual({ ...res.capturas.MCR }, { "2026-12-28": 4, "2027-01-04": 6 });
  assert.equal(res.estados.MCR.demandaNetaFoto, 10);
});

test("recorte por baja de demanda: excepcion de una sola casilla no recorta (excedente visible)", () => {
  const res = core.procesarTablero({
    hoy: "2026-12-29",
    articulos: [{ articulo: "MCR", base: 5, demandaNeta: 10, existencia: 5 }],
    estados: { MCR: { atrasado: 8, existenciaFoto: 5, demandaNetaFoto: 20, manualPendiente: 0 } },
    capturas: {},
    control: { ultimaRevision: "2026-12-29", semanaVigente: "2026-12-28" },
  });
  assert.equal(res.recorteAplicado, false);
  assert.equal(res.estados.MCR.atrasado, 8, "todo el pendiente vive en una casilla: no se recorta");
  assert.equal(res.estados.MCR.demandaNetaFoto, 10, "la foto de demanda si se actualiza");
});

test("recorte por baja de demanda: excepcion aplica tambien cuando la unica casilla es una semana", () => {
  const res = core.procesarTablero({
    hoy: "2026-12-29",
    articulos: [{ articulo: "MCR", base: 0, demandaNeta: 5, existencia: 5 }],
    estados: { MCR: { atrasado: 0, existenciaFoto: 5, demandaNetaFoto: 20, manualPendiente: 0 } },
    capturas: { MCR: { "2027-01-04": 8 } },
    control: { ultimaRevision: "2026-12-29", semanaVigente: "2026-12-28" },
  });
  // No se dispara por existencia (no cambio) y demandaNeta != demandaNetaFoto:
  // hay una sola casilla activa (SEM +1), no se recorta.
  assert.equal(res.recorteAplicado, false);
  assert.deepEqual({ ...res.capturas.MCR }, { "2027-01-04": 8 });
  assert.equal(res.estados.MCR.demandaNetaFoto, 5);
});

test("confirmacion manual: baja ATRASADO y suma manual_pendiente; acepta parcial y acota", () => {
  const e = { atrasado: 10, existenciaFoto: 4, demandaNetaFoto: 12, manualPendiente: 1 };
  const parcial = core.confirmarRecepcion(e, 4);
  assert.equal(parcial.aplicado, true);
  assert.equal(parcial.confirmado, 4);
  assert.equal(parcial.estado.atrasado, 6);
  assert.equal(parcial.estado.manualPendiente, 5);
  assert.equal(e.atrasado, 10, "no muta la entrada");
  const exceso = core.confirmarRecepcion(parcial.estado, 999);
  assert.equal(exceso.confirmado, 6);
  assert.equal(exceso.estado.atrasado, 0);
  assert.equal(exceso.estado.manualPendiente, 11);
  const nada = core.confirmarRecepcion({ atrasado: 3 }, 0);
  assert.equal(nada.aplicado, false);
  assert.equal(nada.estado.atrasado, 3);
});

test("confirmacion manual + existencia al dia siguiente: manual_pendiente evita doble conteo", () => {
  const confirmado = core.confirmarRecepcion(
    { atrasado: 10, existenciaFoto: 10, demandaNetaFoto: 30, manualPendiente: 0 },
    4
  );
  assert.equal(confirmado.estado.atrasado, 6);
  assert.equal(confirmado.estado.manualPendiente, 4);
  const res = core.procesarTablero({
    hoy: "2026-12-30",
    articulos: [{ articulo: "MCR", base: 20, demandaNeta: 30, existencia: 16 }],
    estados: { MCR: confirmado.estado },
    capturas: {},
    control: { ultimaRevision: "2026-12-29", semanaVigente: "2026-12-28" },
  });
  // delta = 16 - 10 = 6; consume manual_pendiente 4 y los 2 restantes bajan ATRASADO.
  assert.equal(res.estados.MCR.manualPendiente, 0);
  assert.equal(res.estados.MCR.atrasado, 4);
  assert.equal(res.estados.MCR.existenciaFoto, 16);
});

test("construirTablero: filas visibles con base o pendiente, faltante final y CUBIERTO", () => {
  const res = core.construirTablero({
    hoy: "2026-12-28",
    articulos: [
      { articulo: "MCR", base: 40, demandaNeta: 50, existencia: 10, descripcion: "Componente MCR" },
      { articulo: "CPL YG", base: 44, demandaNeta: 44, existencia: 0, descripcion: "Componente CPL" },
      { articulo: "CUBIERTO TOTAL", base: 0, demandaNeta: 0, existencia: 0 },
      { articulo: "EXCEDENTE", base: 0, demandaNeta: 0, existencia: 0 },
    ],
    estados: {
      "CPL YG": { atrasado: 0, existenciaFoto: 0, demandaNetaFoto: 44, manualPendiente: 0 },
      EXCEDENTE: { atrasado: 0, existenciaFoto: 0, demandaNetaFoto: 0, manualPendiente: 3 },
    },
    capturas: {
      MCR: { "2026-12-28": 30 },
      "CPL YG": { "2026-12-28": 16, "2027-01-04": 68 },
      EXCEDENTE: { "2027-01-04": 5 },
    },
  });
  // CUBIERTO TOTAL no tiene base ni pendiente -> no aparece. EXCEDENTE si (pendiente 5).
  assert.deepEqual(JSON.parse(JSON.stringify(res.filas.map((f) => f.articulo))), ["MCR", "CPL YG", "EXCEDENTE"]);
  const mcr = res.filas.find((f) => f.articulo === "MCR");
  assert.equal(mcr.faltante, 10);
  assert.equal(mcr.cubierto, false);
  assert.equal(mcr.semanas.length, 4);
  assert.equal(mcr.semanas[0].etiqueta, "28/12");
  assert.equal(mcr.semanas[0].cantidad, 30);
  const cpl = res.filas.find((f) => f.articulo === "CPL YG");
  assert.equal(cpl.faltante, 0);
  assert.equal(cpl.cubierto, true);
  const excedente = res.filas.find((f) => f.articulo === "EXCEDENTE");
  assert.equal(excedente.pendiente, 5);
  assert.equal(excedente.faltante, 0);
});

test("estado de articulos que no son COMP P2 se conserva (copy through)", () => {
  const res = core.procesarTablero({
    hoy: "2026-12-28",
    articulos: [{ articulo: "MCR", base: 10, demandaNeta: 10, existencia: 0 }],
    estados: {
      MCR: { atrasado: 0, existenciaFoto: 0, demandaNetaFoto: 10, manualPendiente: 0 },
      "FUERA P2": { atrasado: 7, existenciaFoto: 3, demandaNetaFoto: 9, manualPendiente: 2 },
    },
    capturas: { "FUERA P2": { "2026-12-21": 5, "2026-12-28": 2 } },
    control: { ultimaRevision: "2026-12-28", semanaVigente: "2026-12-21" },
  });
  // El estado del articulo que no esta en la lista se conserva; su captura
  // vencida si rueda a ATRASADO para que no quede colgada al reclasificarlo.
  assert.equal(res.estados["FUERA P2"].existenciaFoto, 3);
  assert.equal(res.estados["FUERA P2"].manualPendiente, 2);
  assert.equal(res.estados["FUERA P2"].atrasado, 12);
  assert.deepEqual({ ...res.capturas["FUERA P2"] }, { "2026-12-28": 2 });
});
