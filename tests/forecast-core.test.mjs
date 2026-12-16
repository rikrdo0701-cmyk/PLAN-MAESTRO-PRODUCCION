// =============================================================================
// MOTOR DEL FORECAST DE MATERIALES (forecast-core.js)
// =============================================================================
// Cada caso es una regla del plan aprobado (2026-12-14). No hay red ni DOM: el
// motor recibe datos y devuelve el reporte, y aqui se comprueba con fixtures.
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";

const fuente = await readFile(path.resolve("src/web/planning/forecast-core.js"), "utf8");

function cargar() {
  const contexto = { globalThis: {} };
  vm.runInNewContext(fuente, contexto, { filename: "forecast-core.js" });
  return contexto.globalThis.ForecastCore;
}

const core = cargar();

/** Convierte lo que nace dentro del vm a objetos del host para comparar. */
const plano = (v) => JSON.parse(JSON.stringify(v));

function reporte(extra) {
  return plano(core.construirReporte(Object.assign({
    forecast: { mesInicio: "2027-01-01", meses: 3, lineas: [] },
    bom: [],
    items: [],
    inventario: [],
    ordenesVenta: [],
    ordenes: [],
    materiales: [],
  }, extra || {})));
}

const fila = (rep, material) => rep.filas.find((f) => f.material === material);

/** Compara numeros con tolerancia: hay cantidades fraccionarias. */
function cerca(actual, esperado, mensaje) {
  assert.ok(Math.abs(Number(actual) - Number(esperado)) < 1e-9,
    (mensaje || "numero") + ": se esperaba " + esperado + " y llego " + actual);
}

function cercaLista(actual, esperado, mensaje) {
  assert.equal(actual.length, esperado.length, (mensaje || "") + ": largo");
  for (let i = 0; i < esperado.length; i++) cerca(actual[i], esperado[i], (mensaje || "") + " mes " + (i + 1));
}

const PLASTA = "PLANTA MM DEL LLANO";

const ART = (code, type) => ({ code: code, description: "Desc " + code, type: type || "InvtPart" });

test("un NP con BOM y demanda muestra sus componentes aunque tengan BOM propio", () => {
  // Regresion 2026-12-15: el orden topologico dejaba fuera a los hijos sin
  // demanda propia; el reporte mostraba 0 materiales.
  const rep = reporte({
    forecast: { mesInicio: "2027-01-01", meses: 1, lineas: [{ np: "NP-PADRE", mes: "2027-01-01", cantidad: 10 }] },
    bom: [{ np: "NP-PADRE", componente: "HIJO-PROPIO", cantidad: 1 }, { np: "HIJO-PROPIO", componente: "MAT", cantidad: 2 }],
    items: [ART("NP-PADRE", "Assembly"), ART("HIJO-PROPIO", "Assembly"), ART("MAT")],
  });
  const mat = fila(rep, "MAT");
  assert.ok(mat, "MAT deberia estar en el reporte");
  cercaLista(mat.necesidad, [20], "el BOM de HIJO-PROPIO se exploto");
  const sub = fila(rep, "HIJO-PROPIO");
  assert.ok(sub, "HIJO-PROPIO deberia estar en el reporte como Subensamble");
  assert.equal(sub.tipo, "Subensamble");
});

test("NP sin OTs ni OV: la necesidad es forecast x cantidad y el faltante se arrastra", () => {
  const rep = reporte({
    forecast: {
      mesInicio: "2027-01-01",
      meses: 3,
      lineas: [
        { np: "NP1", mes: "2027-01-01", cantidad: 10 },
        { np: "NP1", mes: "2027-02-01", cantidad: 10 },
        { np: "NP1", mes: "2027-03-01", cantidad: 10 },
      ],
    },
    bom: [
      { np: "NP1", componente: "MAT", cantidad: 0.127, unidad: "KG" },
      { np: "NP1", componente: "MAT2", cantidad: 0.49742, unidad: "KG" },
    ],
    items: [ART("NP1", "Assembly"), ART("MAT"), ART("MAT2")],
  });
  const mat = fila(rep, "MAT");
  cercaLista(mat.necesidad, [1.27, 1.27, 1.27], "necesidad MAT");
  cercaLista(mat.faltante, [1.27, 2.54, 3.81], "faltante acumulado MAT");
  assert.equal(mat.primerMesFaltante, 1);
  cerca(mat.faltanteTotal, 3.81, "faltante total");
  assert.equal(mat.tipo, "Comprado");
  assert.equal(mat.unidad, "KG");
  // El fraccionario no se redondea (RULE-SUP-046).
  const mat2 = fila(rep, "MAT2");
  cerca(mat2.necesidad[0], 4.9742, "0.49742 x 10");
  // El NP terminado tambien es una fila: lo que hay que fabricar.
  const np = fila(rep, "NP1");
  assert.equal(np.tipo, "Subensamble");
  cercaLista(np.necesidad, [10, 10, 10], "necesidad NP");
});

test("las OVs abiertas del NP capturado no alteran la demanda: manda solo lo capturado", () => {
  // Decision del usuario 2026-12-16: el reporte contesta "que falta de lo que capturo".
  const ov = (cantidad) => [{
    date: "2027-01-10", status: "Abierta",
    lines: [{ item: "NP1", cantidad: cantidad, pendiente: cantidad }],
  }];
  const base = {
    forecast: { mesInicio: "2027-01-01", meses: 3, lineas: [{ np: "NP1", mes: "2027-01-01", cantidad: 100 }] },
    bom: [{ np: "NP1", componente: "MAT", cantidad: 1 }],
    items: [ART("NP1", "Assembly"), ART("MAT")],
  };
  cerca(fila(reporte(Object.assign({}, base, { ordenesVenta: ov(150) })), "MAT").necesidad[0], 100, "OV mayor no sube la demanda");
  cerca(fila(reporte(Object.assign({}, base, { ordenesVenta: ov(40) })), "MAT").necesidad[0], 100, "OV menor tampoco la baja");
});

test("regresion 2026-12-16: captura 35 en enero con OV abierta de 95 y dos OTs de 60 sigue dando 35", () => {
  const rep = reporte({
    forecast: { mesInicio: "2027-01-01", meses: 2, lineas: [{ np: "1402784000", mes: "2027-01-01", cantidad: 35 }] },
    bom: [
      { np: "1402784000", componente: "BRIDA-4000", cantidad: 1 },
      { np: "1402784000", componente: "MP00082", cantidad: 0.0635 },
    ],
    items: [ART("1402784000", "Assembly"), ART("BRIDA-4000"), ART("MP00082", "Purchase")],
    inventario: [],
    ordenesVenta: [
      { date: "2027-01-10", status: "Abierta", lines: [{ item: "1402784000", cantidad: 95, pendiente: 95 }] },
    ],
    ordenes: [
      { ot: "4553", item: "1402784000", quantity: 12, builtQuantity: 0, cerrada: false },
      { ot: "4565", item: "1402784000", quantity: 48, builtQuantity: 0, cerrada: false },
    ],
  });
  cercaLista(fila(rep, "1402784000").necesidad, [35, 0], "la demanda del NP es lo capturado");
  cercaLista(fila(rep, "BRIDA-4000").necesidad, [35, 0], "BRIDA x1");
  cerca(fila(rep, "MP00082").necesidad[0], 35 * 0.0635, "MP00082 x0.0635");
  assert.ok(!rep.avisos.some((a) => a.tipo === "ov_fuera_horizonte"), "las OVs ya no se leen: no hay aviso de OV");
});

test("las OVs no crean filas ni refuerzan la demanda de un NP capturado", () => {
  const conForecast = reporte({
    forecast: { mesInicio: "2027-01-01", meses: 3, lineas: [{ np: "NP1", mes: "2027-01-01", cantidad: 1 }] },
    bom: [
      { np: "NP1", componente: "MAT", cantidad: 1 },
      { np: "NP2", componente: "MAT2", cantidad: 1 },
    ],
    items: [ART("NP1", "Assembly"), ART("NP2", "Assembly"), ART("MAT"), ART("MAT2")],
    ordenesVenta: [
      { date: "2027-01-10", status: "Abierta", lines: [{ item: "NP1", cantidad: 2, pendiente: 2 }] },
      { date: "2027-01-10", status: "Abierta", lines: [{ item: "NP2", cantidad: 50, pendiente: 50 }] },
    ],
  });
  assert.ok(fila(conForecast, "NP1"), "el NP capturado si sale");
  assert.equal(fila(conForecast, "NP2"), undefined, "el NP no capturado no sale");
  assert.equal(fila(conForecast, "MAT2"), undefined, "su componente tampoco sale");
  cerca(fila(conForecast, "MAT").necesidad[0], 1, "la OV del NP capturado no refuerza: queda lo capturado");

  const sinForecast = reporte({
    forecast: { mesInicio: "2027-01-01", meses: 3, lineas: [] },
    bom: [{ np: "NP1", componente: "MAT", cantidad: 1 }],
    items: [ART("NP1", "Assembly"), ART("MAT")],
    ordenesVenta: [{ date: "2027-01-10", status: "Abierta", lines: [{ item: "NP1", cantidad: 50, pendiente: 50 }] }],
  });
  assert.equal(sinForecast.filas.length, 0, "sin captura el reporte queda vacio y no duplica la pestana Faltantes");
});

test("las OTs abiertas de un subensamble intermedio netean su demanda heredada", () => {
  // El NP capturado directamente NO netea contra OTs (decision 2026-12-15).
  // Pero el subensamble intermedio (SUB) si netea su demanda heredada.
  const rep = reporte({
    forecast: {
      mesInicio: "2027-01-01", meses: 3,
      lineas: [1, 2, 3].map((m) => ({ np: "NP1", mes: "2027-0" + m + "-01", cantidad: 10 })),
    },
    bom: [{ np: "NP1", componente: "SUB", cantidad: 1 }, { np: "SUB", componente: "MAT", cantidad: 1 }],
    items: [ART("NP1", "Assembly"), ART("SUB", "Assembly"), ART("MAT")],
    ordenes: [{ ot: "100", item: "SUB", quantity: 20, builtQuantity: 5, cerrada: false }],
  });
  cercaLista(fila(rep, "MAT").necesidad, [0, 5, 10], "OT del subensamble descuenta su demanda");
});

test("una OT cerrada no cubre demanda, y sus materiales pendientes no consumen inventario", () => {
  const rep = reporte({
    forecast: { mesInicio: "2027-01-01", meses: 1, lineas: [{ np: "NP1", mes: "2027-01-01", cantidad: 10 }] },
    bom: [{ np: "NP1", componente: "MAT", cantidad: 1 }],
    items: [ART("NP1", "Assembly"), ART("MAT")],
    inventario: [{ item: "MAT", location: PLASTA, available: 10 }],
    ordenes: [{ ot: "900", item: "NP1", quantity: 10, builtQuantity: 0, status: "Orden de trabajo : Cerrada" }],
    materiales: [{ ot: "900", component: "MAT", pending: 10 }],
  });
  cercaLista(fila(rep, "MAT").necesidad, [10], "la OT cerrada no cubre");
  cerca(fila(rep, "MAT").libre, 10, "el material de una OT cerrada no consume");
});

test("el inventario del NP terminado tambien netea la demanda", () => {
  const rep = reporte({
    forecast: {
      mesInicio: "2027-01-01", meses: 2,
      lineas: [
        { np: "NP1", mes: "2027-01-01", cantidad: 10 },
        { np: "NP1", mes: "2027-02-01", cantidad: 10 },
      ],
    },
    bom: [{ np: "NP1", componente: "MAT", cantidad: 1 }],
    items: [ART("NP1", "Assembly"), ART("MAT")],
    inventario: [{ item: "NP1", location: PLASTA, available: 10 }],
  });
  cercaLista(fila(rep, "MAT").necesidad, [0, 10], "las piezas terminadas cubren el primer mes");
});

test("subensamble: su inventario netea y su OT resta su salida", () => {
  const base = {
    forecast: { mesInicio: "2027-01-01", meses: 1, lineas: [{ np: "NP1", mes: "2027-01-01", cantidad: 10 }] },
    bom: [
      { np: "NP1", componente: "SUB", cantidad: 2 },
      { np: "SUB", componente: "MAT", cantidad: 3 },
    ],
    items: [ART("NP1", "Assembly"), ART("SUB", "Assembly"), ART("MAT")],
    inventario: [{ item: "SUB", location: PLASTA, available: 10 }],
  };
  cerca(fila(reporte(base), "MAT").necesidad[0], 30, "20 de SUB menos 10 de inventario");
  const conOt = Object.assign({}, base, {
    ordenes: [{ ot: "77", item: "SUB", quantity: 5, builtQuantity: 0, cerrada: false }],
  });
  cerca(fila(reporte(conOt), "MAT").necesidad[0], 15, "la OT de SUB resta 5");
});

test("multinivel de tres niveles multiplica las cantidades", () => {
  const rep = reporte({
    forecast: { mesInicio: "2027-01-01", meses: 1, lineas: [{ np: "NP1", mes: "2027-01-01", cantidad: 5 }] },
    bom: [
      { np: "NP1", componente: "SUB1", cantidad: 2 },
      { np: "SUB1", componente: "SUB2", cantidad: 3 },
      { np: "SUB2", componente: "MAT", cantidad: 4 },
    ],
    items: [ART("NP1", "Assembly"), ART("SUB1", "Assembly"), ART("SUB2", "Assembly"), ART("MAT")],
  });
  cerca(fila(rep, "MAT").necesidad[0], 120, "5 x 2 x 3 x 4");
});

test("un ciclo no recursa infinito y deja aviso", () => {
  const rep = reporte({
    forecast: { mesInicio: "2027-01-01", meses: 1, lineas: [{ np: "A", mes: "2027-01-01", cantidad: 1 }] },
    bom: [
      { np: "A", componente: "B", cantidad: 1 },
      { np: "B", componente: "A", cantidad: 1 },
    ],
    items: [ART("A", "Assembly"), ART("B", "Assembly")],
  });
  assert.ok(rep.avisos.some((a) => a.tipo === "ciclo"), "tiene que avisar del ciclo");
  assert.ok(rep.filas.length >= 1, "el reporte sigue saliendo");
});

test("un NP sin BOM se trata como material y se avisa", () => {
  const rep = reporte({
    forecast: { mesInicio: "2027-01-01", meses: 1, lineas: [{ np: "NP1", mes: "2027-01-01", cantidad: 4 }] },
    bom: [],
    items: [ART("NP1", "Assembly")],
  });
  const np = fila(rep, "NP1");
  assert.equal(np.tipo, "Sin BOM");
  assert.equal(np.aviso, "sin BOM en NetSuite");
  cerca(np.necesidad[0], 4, "se muestra como material");
  assert.ok(rep.avisos.some((a) => a.tipo === "sin_bom"));
});

test("libre = disponible - material pendiente de OTs abiertas, y nunca negativo", () => {
  const base = {
    forecast: { mesInicio: "2027-01-01", meses: 1, lineas: [{ np: "NP1", mes: "2027-01-01", cantidad: 10 }] },
    bom: [{ np: "NP1", componente: "MAT", cantidad: 1 }],
    items: [ART("NP1", "Assembly"), ART("MAT")],
    // La OT 55 produce OTRO articulo y consume MAT: asi el libre se mide sin
    // que la OT cubra la demanda del NP1 (que es lo que prueba el caso de arriba).
    ordenes: [{ ot: "55", item: "NP2", quantity: 10, builtQuantity: 0, cerrada: false }],
  };
  const rep = reporte(Object.assign({}, base, {
    inventario: [{ item: "MAT", location: PLASTA, available: 5 }],
    materiales: [{ ot: "55", component: "MAT", pending: 3 }],
  }));
  cerca(fila(rep, "MAT").libre, 2, "5 disponibles menos 3 pendientes de la OT");
  const rep2 = reporte(Object.assign({}, base, {
    inventario: [{ item: "MAT", location: PLASTA, available: 2 }],
    materiales: [{ ot: "55", component: "MAT", pending: 5 }],
  }));
  cerca(fila(rep2, "MAT").libre, 0, "no queda negativo");
});

test("la demanda se cubre con la existencia actual, no con el libre de OTs", () => {
  // Decision del usuario 2026-12-15: "Por pedir" se mide contra la existencia
  // actual del inventario; las OTs abiertas ya no descuentan ese stock.
  const rep = reporte({
    forecast: { mesInicio: "2027-01-01", meses: 1, lineas: [{ np: "NP1", mes: "2027-01-01", cantidad: 10 }] },
    bom: [{ np: "NP1", componente: "MAT", cantidad: 1 }],
    items: [ART("NP1", "Assembly"), ART("MAT")],
    ordenes: [{ ot: "55", item: "NP2", quantity: 10, builtQuantity: 0, cerrada: false }],
    inventario: [{ item: "MAT", location: PLASTA, available: 5 }],
    materiales: [{ ot: "55", component: "MAT", pending: 3 }],
  });
  const mat = fila(rep, "MAT");
  cerca(mat.disponible, 5, "existencia actual");
  cerca(mat.libre, 2, "el libre de referencia sigue descontando la OT");
  cercaLista(mat.necesidad, [10], "necesidad del mes");
  cercaLista(mat.faltante, [5], "faltante = necesidad - existencia actual");
  cerca(mat.faltanteTotal, 5, "por pedir contra la existencia");
});

test("el mismo material en dos NPs: una fila, suma y desglose por NP", () => {
  const rep = reporte({
    forecast: {
      mesInicio: "2027-01-01", meses: 1,
      lineas: [
        { np: "NP1", mes: "2027-01-01", cantidad: 10 },
        { np: "NP2", mes: "2027-01-01", cantidad: 10 },
      ],
    },
    bom: [
      { np: "NP1", componente: "MAT", cantidad: 1 },
      { np: "NP2", componente: "MAT", cantidad: 2 },
    ],
    items: [ART("NP1", "Assembly"), ART("NP2", "Assembly"), ART("MAT")],
  });
  const mats = rep.filas.filter((f) => f.material === "MAT");
  assert.equal(mats.length, 1, "el material va una sola vez");
  cerca(mats[0].necesidad[0], 30, "10 + 20");
  const origen = Object.fromEntries(mats[0].desglose.map((d) => [d.np, d.cantidad]));
  cerca(origen.NP1, 10, "desglose NP1");
  cerca(origen.NP2, 20, "desglose NP2");
  const suma = mats[0].desglose.reduce((t, d) => t + d.cantidad, 0);
  cerca(suma, 30, "el desglose cuadra con la necesidad");
});

test("el horizonte llega a 24 meses y no inventa meses fuera del rango", () => {
  const h = plano(core.construirHorizonte("2027-01-01", 24));
  assert.equal(h.length, 24);
  assert.equal(h[0].clave, "2027-01");
  assert.equal(h[23].clave, "2028-12");
  assert.equal(h[0].etiqueta, "ene-27");
  const rep = reporte({
    forecast: {
      mesInicio: "2027-01-01", meses: 2,
      lineas: [
        { np: "NP1", mes: "2027-01-01", cantidad: 5 },
        { np: "NP1", mes: "2027-06-01", cantidad: 99 },
      ],
    },
    bom: [{ np: "NP1", componente: "MAT", cantidad: 1 }],
    items: [ART("NP1", "Assembly"), ART("MAT")],
  });
  assert.equal(rep.filas[0].necesidad.length, 2, "el horizonte manda: 2 meses");
  cerca(fila(rep, "MAT").necesidad[0], 5, "la linea de junio queda fuera");
});

test("una OV de un mes posterior al horizonte no mueve la demanda capturada", () => {
  const rep = reporte({
    forecast: { mesInicio: "2027-01-01", meses: 2, lineas: [{ np: "NP1", mes: "2027-01-01", cantidad: 5 }] },
    bom: [{ np: "NP1", componente: "MAT", cantidad: 1 }],
    items: [ART("NP1", "Assembly"), ART("MAT")],
    ordenesVenta: [{ date: "2027-05-01", status: "Abierta", lines: [{ item: "NP1", cantidad: 9, pendiente: 9 }] }],
  });
  cercaLista(fila(rep, "MAT").necesidad, [5, 0], "solo lo capturado");
});

// ---------------------------------------------------------------------------
// LAS TRES HOJAS DEL EXCEL
// ---------------------------------------------------------------------------
// El Excel se arma con estas funciones puras y lo escribe buildMultiSheetXlsxBytes
// (app.js). Aqui se comprueba el contrato: cuantas columnas por mes, que las
// cantidades sean NUMEROS y que "Por NP" cuadre con "Materiales".

const reporteDeHojas = reporte({
  forecast: {
    mesInicio: "2027-01-01",
    meses: 2,
    lineas: [
      { np: "NP1", mes: "2027-01-01", cantidad: 10 },
      { np: "NP1", mes: "2027-02-01", cantidad: 4 },
      { np: "NP2", mes: "2027-01-01", cantidad: 5 },
    ],
  },
  bom: [
    { np: "NP1", componente: "MAT", cantidad: 2, unidad: "KG" },
    { np: "NP2", componente: "MAT", cantidad: 1, unidad: "KG" },
  ],
  items: [ART("NP1", "Assembly"), ART("NP2", "Assembly"), ART("MAT")],
  inventario: [{ item: "MAT", location: PLASTA, available: 5 }],
});

test("hoja Materiales: dos columnas por mes, cantidad numerica y total al final", () => {
  const hoja = plano(core.hojaMateriales(reporteDeHojas));
  assert.equal(hoja.nombre, "Materiales");
  assert.deepEqual(hoja.headers.slice(0, 6), [
    "Material", "Descripcion", "Unidad", "Tipo", "Existencia actual", "Primer mes con faltante",
  ]);
  assert.equal(hoja.headers[6], "Nec. ene-27");
  assert.equal(hoja.headers[7], "Falta ene-27");
  assert.equal(hoja.headers[8], "Nec. feb-27");
  assert.equal(hoja.headers[9], "Falta feb-27");
  assert.equal(hoja.headers[10], "Faltante total");
  assert.equal(hoja.headers.length, 11, "6 fijas + 2 x 2 meses + total");

  const mat = hoja.rows.find((r) => r[0] === "MAT");
  assert.equal(typeof mat[4], "number", "Libre va como numero");
  assert.equal(mat[5], "ene-27", "el primer mes con faltante va con etiqueta");
  assert.deepEqual(mat.slice(6), [25, 20, 8, 28, 28]);
  for (const valor of mat.slice(6)) assert.equal(typeof valor, "number", "los meses van como numero");
});

test("hoja Materiales: un articulo sin faltante deja la etiqueta vacia", () => {
  const rep = reporte({
    forecast: { mesInicio: "2027-01-01", meses: 1, lineas: [{ np: "NP1", mes: "2027-01-01", cantidad: 2 }] },
    bom: [{ np: "NP1", componente: "MAT", cantidad: 1 }],
    items: [ART("NP1", "Assembly"), ART("MAT")],
    inventario: [{ item: "MAT", location: PLASTA, available: 100 }],
  });
  const hoja = plano(core.hojaMateriales(rep));
  const mat = hoja.rows.find((r) => r[0] === "MAT");
  assert.equal(mat[5], "", "sin faltante no hay mes que anunciar");
  assert.equal(mat[mat.length - 1], 0, "el faltante total es 0");
});

test("hoja Por NP: el desglose suma lo mismo que la fila del material", () => {
  const hoja = plano(core.hojaPorNp(reporteDeHojas));
  assert.equal(hoja.nombre, "Por NP");
  assert.deepEqual(hoja.headers, ["Material", "Descripcion", "NP", "Mes", "Cantidad"]);
  const deEnero = hoja.rows.filter((r) => r[0] === "MAT" && r[3] === "2027-01");
  assert.equal(deEnero.length, 2, "enero se reparte entre los dos NP");
  const suma = deEnero.reduce((t, r) => t + r[4], 0);
  const materiales = plano(core.hojaMateriales(reporteDeHojas));
  const filaMat = materiales.rows.find((r) => r[0] === "MAT");
  cerca(suma, filaMat[6], "el desglose de enero cuadra con la necesidad de enero");
  for (const r of hoja.rows) assert.equal(typeof r[4], "number");
});

test("hoja Captura: la cuadricula del forecast, con 0 donde no se capturo", () => {
  const hoja = plano(core.hojaCaptura(reporteDeHojas, [
    { np: "NP1", mes: "2027-01-01", cantidad: 10 },
    { np: "NP1", mes: "2027-02-01", cantidad: 4 },
  ]));
  assert.equal(hoja.nombre, "Captura");
  assert.deepEqual(hoja.headers, ["NP", "Descripcion", "ene-27", "feb-27", "Total"]);
  assert.equal(hoja.rows.length, 1);
  assert.deepEqual(hoja.rows[0].slice(2), [10, 4, 14]);
  const sinCaptura = plano(core.hojaCaptura(reporteDeHojas, []));
  assert.equal(sinCaptura.rows.length, 0, "sin captura no se inventan filas");
});

test("hojaReporte replica la matriz de la pagina: meses en filas y existencia actual", () => {
  const hoja = plano(core.hojaReporte(reporteDeHojas));
  assert.equal(hoja.headers[0], "Mes");
  assert.equal(hoja.rows[0][0], "Descripcion");
  assert.equal(hoja.rows[1][0], "Tipo");
  assert.equal(hoja.rows[2][0], "Existencia actual");
  // La existencia es la del inventario disponible, no el libre neto de OTs.
  const rep = reporte({
    forecast: { mesInicio: "2027-01-01", meses: 1, lineas: [{ np: "NP1", mes: "2027-01-01", cantidad: 10 }] },
    bom: [{ np: "NP1", componente: "MAT", cantidad: 1 }],
    items: [ART("NP1", "Assembly"), ART("MAT")],
    ordenes: [{ ot: "55", item: "NP2", quantity: 10, builtQuantity: 0, cerrada: false }],
    inventario: [{ item: "MAT", location: PLASTA, available: 5 }],
    materiales: [{ ot: "55", component: "MAT", pending: 3 }],
  });
  const filaMat = fila(rep, "MAT");
  cerca(filaMat.disponible, 5, "existencia actual es el disponible del inventario");
  cerca(filaMat.libre, 2, "el libre sigue siendo el disponible menos OTs abiertas");
  const reporteHoja = plano(core.hojaReporte(rep));
  assert.equal(reporteHoja.rows[2][reporteHoja.headers.indexOf("MAT")], 5);
  const ultima = reporteHoja.rows[reporteHoja.rows.length - 1];
  assert.equal(ultima[0], "Por pedir");
});

test("hojasDelReporte devuelve la del reporte visible y las tres de siempre, en orden", () => {
  const hojas = plano(core.hojasDelReporte(reporteDeHojas, [{ np: "NP1", mes: "2027-01-01", cantidad: 1 }]));
  assert.deepEqual(hojas.map((h) => h.nombre), ["Reporte", "Materiales", "Por NP", "Captura"]);
  for (const hoja of hojas) {
    assert.ok(Array.isArray(hoja.headers) && hoja.headers.length > 0, hoja.nombre + " sin encabezados");
    assert.ok(Array.isArray(hoja.rows), hoja.nombre + " sin filas");
  }
});

// ---------------------------------------------------------------------------
// SEMBRAR EL BOM DESDE EL HISTORICO DE OTs
// ---------------------------------------------------------------------------
// Decision del usuario 2026-12-15: el BOM maestro de NetSuite esta casi vacio
// (2140 lineas / 2123 BOM, maximo 10), asi que `forecast_bom` pasa a ser un BOM
// propio y se siembra con lo que las OTs ya consumieron.

const OT = (ot, item, quantity) => ({ ot: ot, item: item, quantity: quantity, builtQuantity: 0 });
const MAT = (ot, assembly, component, required, unit) => ({
  ot: ot, assembly: assembly, component: component, required: required, unit: unit || "",
});

test("siembra: la cantidad es requerido entre las piezas de la OT", () => {
  const s = plano(core.sembrarBomDesdeOrdenes({
    ordenes: [OT("100", "NP1", 20)],
    materiales: [MAT("100", "NP1", "MAT", 2.54, "KG")],
  }));
  assert.equal(s.filas.length, 1);
  cerca(s.filas[0].cantidad, 0.127, "2.54 entre 20 piezas");
  assert.equal(s.filas[0].origen, "historico");
  assert.equal(s.filas[0].unidad, "KG");
  assert.equal(s.filas[0].ots, 1);
});

test("siembra: con varias OTs se queda con el MAXIMO observado, no con el promedio", () => {
  const s = plano(core.sembrarBomDesdeOrdenes({
    ordenes: [OT("1", "NP1", 10), OT("2", "NP1", 10), OT("3", "NP1", 10)],
    materiales: [
      MAT("1", "NP1", "MAT", 10),
      MAT("2", "NP1", "MAT", 12),
      MAT("3", "NP1", "MAT", 11),
    ],
  }));
  const fila = s.filas.find((f) => f.componente === "MAT");
  cerca(fila.cantidad, 1.2, "el maximo: 12 entre 10");
  cerca(fila.promedio, 1.1, "el promedio se guarda como referencia");
  assert.equal(fila.muestras, 3);
  assert.equal(fila.ots, 3);
});

test("siembra: una OT sin piezas no inventa el divisor, avisa y la salta", () => {
  const s = plano(core.sembrarBomDesdeOrdenes({
    ordenes: [OT("9", "NP1", 0)],
    materiales: [MAT("9", "NP1", "MAT", 5)],
  }));
  assert.equal(s.filas.length, 0);
  assert.ok(s.avisos.some((a) => a.tipo === "ot_sin_piezas"), "tiene que avisar");
  assert.ok(s.avisos.some((a) => a.tipo === "sin_historico"), "sin filas avisa que el BOM quedaria vacio");
});

test("siembra: descarta el componente de costo, IVA/flete/servicio y la auto-referencia", () => {
  const s = plano(core.sembrarBomDesdeOrdenes({
    ordenes: [OT("5", "NP1", 10)],
    materiales: [
      MAT("5", "NP1", "COSTO 0 MANUFACTURA", 10),
      MAT("5", "NP1", "IVA 16 %", 10),
      MAT("5", "NP1", "FLETE", 10),
      MAT("5", "NP1", "NP1", 10),
      MAT("5", "NP1", "MAT", 10),
    ],
  }));
  assert.deepEqual(s.filas.map((f) => f.componente), ["MAT"]);
});

test("siembra: el mismo componente en dos NPs son dos filas del BOM", () => {
  const s = plano(core.sembrarBomDesdeOrdenes({
    ordenes: [OT("1", "NP1", 10), OT("2", "NP2", 10)],
    materiales: [MAT("1", "NP1", "MAT", 20), MAT("2", "NP2", "MAT", 5)],
  }));
  assert.equal(s.filas.length, 2);
  assert.equal(s.nps, 2);
  cerca(s.filas[0].cantidad, 2);
  cerca(s.filas[1].cantidad, 0.5);
});

test("siembra: con `nps` solo arma el BOM del escenario, no el de todo el historico", () => {
  // Bug 2026-12-15: sin filtro, sembrar metia al BOM (y a la cuadricula) los NP
  // de todas las OTs, partes que nadie habia capturado.
  const s = plano(core.sembrarBomDesdeOrdenes({
    ordenes: [OT("1", "NP1", 10), OT("2", "NP2", 10)],
    materiales: [MAT("1", "NP1", "MAT", 20), MAT("2", "NP2", "MAT", 5)],
    nps: ["NP1"],
  }));
  assert.equal(s.filas.length, 1);
  assert.equal(s.filas[0].np, "NP1");
  assert.equal(s.nps, 1);
});

test("siembra: si ningun NP del escenario tiene historia, avisa y no escribe nada", () => {
  const s = plano(core.sembrarBomDesdeOrdenes({
    ordenes: [OT("1", "NP2", 10)],
    materiales: [MAT("1", "NP2", "MAT", 20)],
    nps: ["NP1"],
  }));
  assert.equal(s.filas.length, 0);
  assert.ok(s.avisos.some((a) => a.tipo === "sin_historico" && /escenario/.test(a.mensaje)));
});

test("siembra: el BOM sembrado explota en el motor sin tocar nada", () => {
  const s = plano(core.sembrarBomDesdeOrdenes({
    ordenes: [OT("1", "NP1", 10)],
    materiales: [MAT("1", "NP1", "MAT", 2, "KG")],
  }));
  const rep = reporte({
    forecast: { mesInicio: "2027-01-01", meses: 1, lineas: [{ np: "NP1", mes: "2027-01-01", cantidad: 100 }] },
    bom: s.filas,
    items: [ART("NP1", "Assembly"), ART("MAT")],
  });
  cerca(fila(rep, "MAT").necesidad[0], 20, "100 piezas por 0.2 kg");
});
