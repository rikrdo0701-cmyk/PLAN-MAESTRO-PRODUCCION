// `operations` LLEGABA TRUNCADA A LA PAGINA, Y NO POR UNA FALLA DE LA CONSULTA.
//
// MEDIDO 2026-10-05 en produccion: `operations` tiene 2275 filas. La lectura de arranque no traia
// `limit`, y PostgREST (Supabase) aplica `db-max-rows` (1000 por defecto) cuando la peticion no trae
// limite: la pagina recibia SILENCIOSAMENTE las primeras 1000, sin error y sin aviso. El efecto
// medido en pantalla: la OT 2624 tenia 8 operaciones y la 3562 tenia 11, que es exactamente lo que
// pintaba el Gantt (19 ops, 509 h) y lo que usaban las dos listas de la cola. El Gantt no mintia:
// lo que llegaba era menos. Es la misma falla que ya se corrigio para `inspection_routes`
// (readInspectionRoutes pagina a mano; ver reader 659) y que aqui se resuelve una vez para
// cualquier tabla con `readTableEntero`.
//
// POR QUE ESTA PRUEBA NO ES "LEER 2275 FILAS DE VERDAD". Monta un `fetch` de mentira que hace
// EXACTAMENTE lo que hace PostgREST con y sin `limit`: sin limite, corta a 1000; con `limit` y
// `offset`, respeta la ventana. Si el corte no se reprodujera, la prueba passaria sin estar
// probando el defecto.
import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFile } from "node:fs/promises";

const readerSource = await readFile(new URL("../src/web/shared/supabase-reader.js", import.meta.url), "utf8");
const bridgeSource = await readFile(new URL("../src/web/shared/supabase-bridge-replacement.js", import.meta.url), "utf8");

const MAX_ROWS = 1000;

/**
 * Levanta el LECTOR REAL contra un PostgREST de mentira que aplica `db-max-rows`.
 * `peticiones` sale con una entrada por peticion, para poder afirmar como se leyo.
 */
function lectorConDbMaxRows(filasPorTabla, { maxRows = MAX_ROWS } = {}) {
  const peticiones = [];
  const contexto = {
    console, JSON, Object, Array, Promise, Date, String, Number, Boolean, Error, encodeURIComponent,
    fetch: async (url) => {
      const partes = String(url).split("/rest/v1/")[1].split("?");
      const tabla = decodeURIComponent(partes[0]);
      const params = new URLSearchParams(partes[1] || "");
      const orden = params.get("order") || "";
      const limite = params.has("limit") ? Number(params.get("limit")) : null;
      const offset = params.has("offset") ? Number(params.get("offset")) : 0;
      const filtroRaw = params.get("ot");
      const filtro = filtroRaw ? filtroRaw.replace(/^eq\./, "") : null;
      peticiones.push({ tabla, orden, limite, offset, filtro });

      let filas = [...(filasPorTabla[tabla] || [])];
      // PostgREST ordena cuando se le pide; para estas pruebas el orden de la tabla ya es el
      // final, asi que solo se registra que se pidio.
      // PostgREST ordena cuando se le pide. La comparacion es la cruda a proposito (no
      // `localeCompare`): en la prueba de 50000 filas esa diferencia es la mayor parte del tiempo.
      if (orden) {
        filas = [...filas].sort((a, b) => {
          const x = String(a.ot == null ? "" : a.ot);
          const y = String(b.ot == null ? "" : b.ot);
          return x < y ? -1 : x > y ? 1 : 0;
        });
      }
      // PostgREST filtra por `ot` cuando se le pide; sin esto, una lectura filtrada devolveria
      // la tabla entera y la prueba no estaria probando el camino real.
      if (filtro) filas = filas.filter((f) => String(f.ot == null ? "" : f.ot) === filtro);
      // ESTE es el defecto que hay que reproducir: sin `limit` PostgREST corta y no avisa.
      const tope = limite == null ? maxRows : limite;
      const ventana = filas.slice(offset, offset + tope);
      return {
        ok: true,
        status: 200,
        headers: { get: () => `0-${ventana.length - 1}/${filas.length}` },
        json: async () => ventana,
      };
    },
  };
  contexto.globalThis = contexto;
  vm.createContext(contexto);
  vm.runInContext(readerSource, contexto, { filename: "supabase-reader.js" });
  const reader = contexto.PPSupabaseReader;
  reader.configure({ url: "https://ejemplo.supabase.co", anonKey: "publicable-de-pruebas" });
  // El bridge se levanta en el MISMO contexto, contra el MISMO lector real: la regresion que
  // aqui se cubre es que el sync del plan ya no lea `operations` sin paginar.
  vm.runInContext(bridgeSource, contexto, { filename: "supabase-bridge-replacement.js" });
  const bridge = contexto.PPSupabaseBridgeReplacement;
  return { reader, bridge, peticiones };
}

function operaciones(n, desde = 0) {
  return Array.from({ length: n }, (_, i) => ({
    operation_id: `OT-${desde + i + 1}-1`,
    ot: String(1000 + desde + i),
    secuencia: 1,
    ct: "CORTE",
    descripcion: "OP",
    tiempo_ciclo: 10,
  }));
}

test("sin `limit`, la lectura de `operations` se corta en 1000 y NO avisa (el defecto medido)", async () => {
  const { reader, peticiones } = lectorConDbMaxRows({ operations: operaciones(2275) });
  const filas = await reader.readTable("operations");

  assert.equal(filas.length, 1000);
  assert.equal(peticiones.length, 1);
  assert.equal(peticiones[0].limite, null, "la lectura cruda no lleva `limit`: por eso PostgREST corta");
  assert.equal(peticiones[0].offset, 0);
});

test("`readTableEntero` pagina con `limit` + `offset` y trae las 2275 filas", async () => {
  const { reader, peticiones } = lectorConDbMaxRows({ operations: operaciones(2275) });
  const filas = await reader.readTableEntero("operations", { order: reader.ORDEN_PAGINADO.operations });

  assert.equal(filas.length, 2275);
  assert.equal(peticiones.length, 3, "2275 filas son tres viajes de 1000");
  assert.deepEqual(peticiones.map((p) => [p.limite, p.offset]), [[1000, 0], [1000, 1000], [1000, 2000]]);
  // Sin `order` el `offset` puede saltarse filas entre viajes, asi que se exige uno.
  assert.ok(peticiones.every((p) => p.orden), "cada viaje lleva el orden estable");
});

test("`readTableEntero` ignora el `limit` del llamador: para eso existe", async () => {
  const { reader } = lectorConDbMaxRows({ operations: operaciones(2275) });
  const filas = await reader.readTableEntero("operations", { limit: 10, order: "ot.asc" });

  assert.equal(filas.length, 2275);
});

test("el arranque lee `operations` paginadas: el estado ya no llega truncado", async () => {
  const { reader, peticiones } = lectorConDbMaxRows({
    operations: operaciones(2275),
    work_orders: [{ ot: "1001" }],
  });
  const leido = await reader.readCatalogs();

  assert.equal(leido.operations.length, 2275);
  // La lectura pide `order=ot.asc,secuencia.asc`, y el arranque lo respeta: la primera OT es la
  // menor y la ultima la mayor de las 2275.
  assert.equal(leido.operations[0].ot, "1000");
  assert.equal(leido.operations[2274].ot, "3274");
  // `missing` es la lista de tablas que llegaron vacias: `operations` ya no esta, porque ahora si
  // se lee entera. Antes de este fix se reportaba como leida de mas, con 1000 de 2275.
  assert.equal(leido.missing.includes("operations"), false);
  const lecturasDeOperations = peticiones.filter((p) => p.tabla === "operations");
  assert.equal(lecturasDeOperations.length, 3);
  assert.ok(lecturasDeOperations.every((p) => p.limite === 1000));
});

test("una tabla de mas de 50000 filas no entra en ciclo sin fin: el tope corta en 50 viajes", async () => {
  // Un servidor que devuelva `limit` filas para siempre seria un ciclo sin fin. El tope de viajes
  // es la red; aqui se prueba que existe y que el total que sale es el del tope.
  const { reader, peticiones } = lectorConDbMaxRows({ operations: operaciones(60000) });
  const filas = await reader.readTableEntero("operations", { order: "ot.asc" });

  assert.equal(peticiones.length, 50);
  assert.equal(filas.length, 50 * MAX_ROWS);
});

test("`ORDEN_PAGINADO` declara las tablas que rebasan `db-max-rows`", async () => {
  const { reader } = lectorConDbMaxRows({});
  // La lista es manual a proposito: cuando otra tabla crezca de 1000 hay que AGREGARLA aqui, y una
  // prueba que la leyera sola no dejaria ver el olvido.
  // MEDIDO 2026-10-31: inventory e items tambien rebasan db-max-rows (1975 y 2536 filas).
  // MEDIDO 2026-12-08 (OT 3583): work_orders pasa de 1000 al traer las cerradas de 90 dias
  // completas (MAX_OT_CERRADAS 300 -> 1000) mas las abiertas.
  // Orden alfabetico porque la prueba usa .sort().
  assert.deepEqual(Object.keys(reader.ORDEN_PAGINADO).sort(), ["inventory", "items", "operation_plan_statuses", "operations", "work_orders"]);
  assert.match(reader.ORDEN_PAGINADO.operations, /^ot\.asc/);
  assert.match(reader.ORDEN_PAGINADO.operation_plan_statuses, /^ot\.asc/);
  assert.match(reader.ORDEN_PAGINADO.inventory, /^item\.asc/);
  assert.match(reader.ORDEN_PAGINADO.items, /^codigo\.asc/);
  assert.match(reader.ORDEN_PAGINADO.work_orders, /^ot\.asc/);
});

test("la confirmacion de cierre lee `work_orders` paginada: no se le escapa una cerrada de la segunda pagina", async () => {
  // MEDIDO 2026-12-08 (OT 3583): con el tope de cerradas en 1000, `work_orders` pasa de las 1000
  // filas que PostgREST entrega sin paginar. La fila que la confirmacion necesita puede quedar en
  // la segunda pagina, y el corte es silencioso: la OT se leia como `found:false` y su cierre no
  // se podia probar. Aqui la cerrada esta DE ULTIMA a proposito.
  const filas = Array.from({ length: 1200 }, (_, i) => ({
    ot: String(1000 + i),
    estatus: "Orden de trabajo : En curso",
  }));
  filas.push({ ot: "9999", estatus: "Orden de trabajo : Cerrada" });
  const { bridge, peticiones } = lectorConDbMaxRows({ work_orders: filas });

  const respuesta = await bridge.confirmWorkOrderClosures(["9999"]);

  assert.equal(respuesta.results["9999"].found, true);
  assert.equal(respuesta.results["9999"].closed, true);
  const lecturas = peticiones.filter((p) => p.tabla === "work_orders");
  assert.ok(lecturas.length > 1, "1201 filas no caben en una pagina de 1000");
  assert.ok(lecturas.every((p) => p.limite === 1000 && p.orden === "ot.asc"));
});

test("el catalogo activo de OTs tambien lee `work_orders` paginada", async () => {
  const filas = Array.from({ length: 1200 }, (_, i) => ({
    ot: String(1000 + i),
    estatus: "Orden de trabajo : En curso",
  }));
  filas.push({ ot: "9999", estatus: "Orden de trabajo : Cerrada" });
  const { bridge } = lectorConDbMaxRows({ work_orders: filas });

  const payload = await bridge.syncNetSuiteWorkOrders();

  assert.equal(payload.workOrders.length, 1200, "las 1200 abiertas, sin la cerrada y sin el corte de 1000");
  assert.equal(payload.workOrders.some((wo) => wo.ot === "9999"), false);
});

test("la lista de la hoja de inspeccion pagina `work_orders`: el folio mas nuevo no se queda fuera", async () => {
  // MEDIDO 2026-12-11 (usuario): la lista terminaba en el folio 4724 y ya habia OTs hasta el
  // 4731. `work_orders` tenia 1009 filas y `getInspectionWorkOrders` leia con `readTable`, sin
  // paginar: PostgREST devolvia las primeras 1000 por `ot.asc`, la fila #1000 era 4724 y las
  // 4725..4731 caian fuera. El corte es HTTP 200 sin aviso, asi que la pagina no podia saberlo.
  const filas = Array.from({ length: 1000 }, (_, i) => ({
    ot: String(1000 + i),
    estatus: "Orden de trabajo : Liberada",
  }));
  for (let ot = 4725; ot <= 4731; ot += 1) {
    filas.push({ ot: String(ot), estatus: "Orden de trabajo : Liberada" });
  }
  // Dos folios de 3 digitos, como en la tabla real (746 y 881): al ordenar `ot` como texto
  // caen DESPUES de los de 4 digitos. Tienen que salir por su estatus, no perderse.
  filas.push({ ot: "746", estatus: "Orden de trabajo : Cerrada" });
  filas.push({ ot: "881", estatus: "Orden de trabajo : Cerrada" });
  const { bridge, peticiones } = lectorConDbMaxRows({ work_orders: filas });

  const r = await bridge.getInspectionWorkOrders();

  assert.equal(r.ok, true);
  const ots = r.data.map((wo) => wo.wo);
  assert.equal(ots.length, 1007, "las 1000 abiertas + las 7 nuevas; las dos cerradas quedan fuera");
  assert.ok(ots.includes("4731"), "el folio mas nuevo tiene que llegar a la lista");
  assert.ok(ots.includes("4725"));
  assert.equal(ots.includes("746"), false, "se excluye por estatus, no porque la lectura la corte");
  const lecturas = peticiones.filter((p) => p.tabla === "work_orders");
  assert.equal(lecturas.length, 2, "1009 filas no caben en una pagina de 1000");
  assert.ok(lecturas.every((p) => p.limite === 1000 && p.orden === "ot.asc"));
});

test("el sync del plan (syncNetSuitePlanningData) pagina `operations`: 2275 filas enteras, sin recorte", async () => {
  // MEDIDO 2026-10-08 en produccion: el boot del plan leia por este camino (no por readCatalogs)
  // y la lectura sin `limit` dejaba la tabla en 1000 filas -> 112 OTs (3668..3863) en 0.0h/0ops
  // en sus tarjetas aunque el detalle trajera las operaciones. Este gate es la regresion.
  const { reader, bridge, peticiones } = lectorConDbMaxRows({
    operations: operaciones(2275),
    materials: [],
    work_orders: [],
  });
  const payload = await bridge.syncNetSuitePlanningData();

  assert.equal(payload.operations.length, 2275);
  assert.equal(payload.operations[0].ot, "1000");
  assert.equal(payload.operations[2274].ot, "3274");
  const lecturasDeOperations = peticiones.filter((p) => p.tabla === "operations");
  assert.equal(lecturasDeOperations.length, 3, "2275 filas son tres viajes de 1000");
  assert.deepEqual(lecturasDeOperations.map((p) => [p.limite, p.offset]), [[1000, 0], [1000, 1000], [1000, 2000]]);
  assert.ok(lecturasDeOperations.every((p) => p.limite === 1000), "ninguna lectura queda sujeta a db-max-rows");
  assert.ok(lecturasDeOperations.every((p) => p.orden === reader.ORDEN_PAGINADO.operations), "cada viaje lleva el orden estable de ORDEN_PAGINADO, la decision del lector");
});

test("el batch de VARIAS OTs pagina `operations`; la OT unica se lee filtrada", async () => {
  const { reader, bridge, peticiones } = lectorConDbMaxRows({ operations: operaciones(2275) });

  // Varias OTs: sin filtro, la lectura completa tiene que paginar o se recorta en 1000.
  const varias = await bridge.getPlanningWorkOrderDataBatch(["1500", "2400"]);
  assert.equal(varias.ok, true);
  assert.equal(varias.data.length, 2);
  assert.equal(varias.data[0].data.operations.length, 1);
  assert.equal(varias.data[1].data.operations.length, 1);
  let lecturas = peticiones.filter((p) => p.tabla === "operations");
  assert.equal(lecturas.length, 3);
  assert.ok(lecturas.every((p) => p.limite === 1000));
  assert.ok(lecturas.every((p) => p.filtro === null), "sin filtro: es la tabla completa la que se pagina");
  // materiales se lee una vez (tabla chica); `work_orders` ya rebasa `db-max-rows` desde el
  // 2026-12-08 y se pagina como `operations` (MEDIDO 2026-12-11: 1009 filas).
  assert.equal(peticiones.filter((p) => p.tabla === "materials").length, 1);
  const lecturasDeWorkOrders = peticiones.filter((p) => p.tabla === "work_orders");
  assert.equal(lecturasDeWorkOrders.length, 1);
  assert.ok(lecturasDeWorkOrders.every((p) => p.limite === 1000 && p.orden === reader.ORDEN_PAGINADO.work_orders));

  // Una sola OT: sigue la lectura filtrada, una sola peticion, no pagina (las filas de una OT caben).
  peticiones.length = 0;
  const una = await bridge.getPlanningWorkOrderDataBatch(["2400"]);
  assert.equal(una.ok, true);
  assert.equal(una.data.length, 1);
  assert.equal(una.data[0].data.operations.length, 1);
  lecturas = peticiones.filter((p) => p.tabla === "operations");
  assert.equal(lecturas.length, 1);
  assert.equal(lecturas[0].filtro, "2400");
  assert.equal(lecturas[0].limite, null, "la lectura filtrada por OT no lleva `limit`: PostgREST la recorta solo si esa OT pasara de 1000, que no ocurre");
});
