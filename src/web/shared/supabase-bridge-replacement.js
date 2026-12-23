/**
 * REEMPLAZO DEL PUENTE DE APPS POR SUPABASE.
 *
 * Este modulo reemplaza todas las llamadas al puente de Apps Script con
 * lecturas/escrituras directas a Supabase. Es la unica fuente de datos.
 *
 * Cada funcion replica el contrato del metodo del puente que reemplaza,
 * devolviendo datos en el mismo formato que la app espera.
 */
(function initSupabaseBridgeReplacement(root, factory) {
  "use strict";

  const api = factory(root);
  if (root) root.PPSupabaseBridgeReplacement = api;
  if (typeof module === "object" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function supabaseBridgeReplacementFactory(root) {
  "use strict";

  const reader = root.PPSupabaseReader;
  const writer = root.PPSupabaseWriter;

  function getReader() {
    if (!reader || typeof reader.readTable !== "function") {
      throw new Error("PPSupabaseReader no esta disponible");
    }
    return reader;
  }

  function getWriter() {
    // MEDIDO 2026-10-02: esta puerta pedia `writer.guardarPlan`, que PPSupabaseWriter no
    // exporta (exporta `guardar`). O sea que lanzaba "PPSupabaseWriter no esta
    // disponible" con el escritor CARGADO, y el mensaje seniaba al sistema equivocado:
    // no era que faltara el modulo, era que faltaba el metodo. Ahora la puerta pregunta
    // por el metodo que el llamador va a usar, para que el fallo diga cual falta.
    if (!writer || typeof writer.guardar !== "function") {
      throw new Error("PPSupabaseWriter no esta disponible: no se cargo el modulo, o el bundle no trae `guardar`");
    }
    return writer;
  }

  /**
   * La puerta de un metodo en concreto del escritor. Devolver el escritor entero y que
   * sea cada llamador el que lance `w.algo(...)` daria "w.algo is not a function", que
   * es un error de JavaScript, no un aviso de que el build no trae ese camino.
   */
  function exigirMetodo(nombre, paraQue) {
    const w = getWriter();
    if (typeof w[nombre] !== "function") {
      throw new Error(`PPSupabaseWriter no trae \`${nombre}\`, que es lo que ${paraQue}. `
        + "Es un build desactualizado, no un fallo de Supabase: no se escribio nada");
    }
    return w;
  }

  /**
   * El nucleo de inspeccion. MEDIDO 2026-10-01: el reemplazo se necesita para ARMAR el
   * detalle de una OT (el emparejamiento de tramos y dibujos, las cuatro reglas), y esa
   * parte vive en `InspectionCore` porque es pura y se puede probar con filas sueltas, sin
   * abrir la base. Por eso se pide por `root` en el momento de usar y no en el cierre del
   * modulo: el orden de los scripts dentro del bundle pone al lector y al escritor antes
   * que a este archivo, pero `InspectionCore` va en la pagina y este modulo tambien se
   * carga en otros contextos (las pruebas lo levantan solo), y un `undefined` capturado en
   * el cierre seeria un fallo que solo aparece en uno de los dos.
   */
  function getInspectionCore() {
    const core = root.InspectionCore;
    if (!core || typeof core.inspectionDetail !== "function") {
      throw new Error(
        "InspectionCore no esta disponible, y es quien empareja los tramos y los dibujos de la OT: "
        + "sin el no se puede armar el detalle de inspeccion. No es un problema de Supabase ni de la sesion."
      );
    }
    return core;
  }

  /**
   * QUE ESTADO CUENTA COMO ABIERTA. MEDIDO 2026-10-01, CORREGIDO 2026-10-05.
   *
   * El camino viejo lo decidia NetSuite: `getInspectionWorkOrders` pasaba
   * `onlyOpen: true` al RESTlet 2244 (16-inspection-service.js:141) y esa regla NO esta
   * escrita en ningun archivo de este repo, porque vive en el RESTlet.
   *
   * MEDIDO 2026-10-05, POR QUE ESTA TABLA CAMBIO Y LA REGLA TIENE QUE ESTAR EN EL LECTOR.
   * La lista de estados cerrados que estaba aqui comparaba por IGUALDAD EXACTA
   * (`ESTADOS_CERRADOS.includes(estatus.toUpperCase())`), y el estatus de NetSuite nunca es la
   * palabra pelada: es "Orden de trabajo : Cerrada". Contra eso daba false siempre. No se
   * noto mientras `work_orders` solo trajera abiertas; desde que el espejo tambien trae las
   * cerradas (netsuite-restlet-supabase-sync.js, `leerWorkorders`), sin corregirlo la hoja de
   * inspeccion ofreceria para imprimir OTs cerradas.
   *
   * Ahora la pregunta se hace con `reader.workOrderCerrada`, el UNICO predicado, que vive en
   * el lector (supabase-reader.js, PALABRAS_OT_CERRADA) y es el mismo que usa
   * `confirmWorkOrderClosures` y el catalogo de OTs. Son la misma pregunta y por eso tienen
   * que tener la misma respuesta.
   */

  /**
   * fetchNetSuiteWorkOrdersLite -> lee de work_orders
   * Devuelve { workOrders, syncedAt, savedAt, previewComplete }
   *
   * MEDIDO 2026-10-05: `work_orders` trae tambien las OTs cerradas recientes, y esta lista es
   * el CONJUNTO ACTIVO que `reconcileActiveWorkOrders` (planning-workflow-core.js:977) usa para
   * saber que OTs siguen en el taller. Si una cerrada viniera como activa, no se podaria
   * nunca del plan y la regla de cierre (RULE-OT-046/049) no tendria con que trabajar. Por eso
   * aqui se filtran, con el mismo predicado del lector.
   */
  async function fetchNetSuiteWorkOrdersLite() {
    const r = getReader();
    // RULE-SUP-050 / MEDIDO 2026-12-08 (OT 3583): la ingesta ya puede traer hasta 1000 cerradas
    // de 90 dias ademas de las abiertas, o sea mas de las 1000 que PostgREST entrega sin paginar.
    // Con `readTable` el corte era silencioso y se perdian las ultimas del orden (las OTs
    // recientes, que son las que la confirmacion de cierre necesita). `work_orders` esta en
    // ORDEN_PAGINADO; aqui se pagina igual y con el mismo orden.
    const rows = await r.readTableEntero("work_orders", { order: "ot.asc" });
    const workOrders = r.soloWorkOrdersAbiertas(rows);
    // MEDIDO 2026-10-30: los precios de venta de TODAS las OTs por articulo (abiertas y
    // cerradas). `soloWorkOrdersAbiertas` deja fuera las cerradas porque se planan, pero sus
    // precios (del 1766, en la ventana de RULE-SUP-050) tienen que llegar al catalogo. Sin
    // esto, un articulo cuyas OTs ya se cerraron quedaba "sin precio de venta" en el catalogo
    // pese a que work_orders si lo tiene.
    const workOrderSalePrices = r.salePricesByArticle(rows);
    const now = new Date().toISOString();
    return {
      workOrders,
      workOrderSalePrices,
      syncedAt: now,
      savedAt: now,
      previewComplete: true,
    };
  }

  /**
   * getPlanningWorkOrderDataBatch -> lee de operations y materials
   * Devuelve { ok, data: [{ ot, ok, data: { operations, materials, workOrder } }] }
   */
  async function getPlanningWorkOrderDataBatch(ots) {
    const r = getReader();
    const otList = Array.isArray(ots) ? ots : [];
    if (!otList.length) return { ok: true, data: [] };

    // UNA sola OT se lee filtrada (las filas de una OT siempre caben). Con VARIAS no hay
    // filtro y la tabla completa, leida con `readTable`, quedaria sujeta a `db-max-rows`
    // (1000) con HTTP 200 silencioso: MEDIDO 2026-10-08 (2138 filas; la OT 3863 caia fuera
    // de la ventana y su tarjeta quedaba en 0.0h/0ops aunque el detalle trajera sus 19
    // operaciones). Por eso la lectura completa pagina, igual que el arranque.
    const unicaOt = otList.length === 1;
    const operations = unicaOt
      ? await r.readTable("operations", { filters: { ot: otList[0] }, order: r.ORDEN_PAGINADO.operations })
      : await r.readTableEntero("operations", { order: r.ORDEN_PAGINADO.operations });
    const materials = await r.readTable("materials", {
      order: "ot.asc",
    });
    // `work_orders` corre la misma suerte desde el 2026-12-08 (cerradas de 90 dias, tope
    // 1000): MEDIDO 2026-12-11, 1009 filas. Sin paginar, las OTs fuera de la primera
    // pagina llegan al batch sin ficha (sin articulo ni descripcion).
    const workOrders = await r.readTableEntero("work_orders", { order: r.ORDEN_PAGINADO.work_orders });

    const opsByOt = {};
    (operations || []).forEach((op) => {
      const key = String(op.ot || "").trim();
      if (!key) return;
      if (!opsByOt[key]) opsByOt[key] = [];
      opsByOt[key].push(op);
    });
    const matsByOt = {};
    (materials || []).forEach((mat) => {
      const key = String(mat.ot || "").trim();
      if (!key) return;
      if (!matsByOt[key]) matsByOt[key] = [];
      matsByOt[key].push(mat);
    });
    const woByOt = {};
    (workOrders || []).forEach((wo) => {
      const key = String(wo.ot || "").trim();
      if (!key) return;
      woByOt[key] = wo;
    });

    const data = otList.map((ot) => {
      const key = String(ot || "").trim();
      const ops = opsByOt[key] || [];
      const mats = matsByOt[key] || [];
      const wo = woByOt[key] || null;
      return {
        ot,
        ok: true,
        data: {
          operations: r.mapOperations(ops),
          materials: r.mapMaterials(mats),
          workOrder: wo ? r.mapWorkOrders([wo])[0] : null,
        },
      };
    });
    return { ok: true, data };
  }

  /**
   * getPlanningWorkOrderData -> lee de operations y materials para una OT
   * Devuelve { ok, data: { operations, materials, workOrder } }
   */
  async function getPlanningWorkOrderData(ot) {
    const r = getReader();
    const key = String(ot || "").trim();
    if (!key) return { ok: false, error: "OT requerida" };

    const operations = await r.readTable("operations", {
      filters: { ot: key },
      order: "secuencia.asc",
    });
    // MEDIDO 2026-10-04 (OT 3747): esta lectura y la de la hoja eran DOS preguntas
    // distintas a la MISMA tabla, y por eso la hoja de inspeccion y el Detalle OT mostraban
    // los materiales en orden contrario (la hoja en ALFABETICO, el Detalle en el del BOM).
    // Delega en el mismo lector, para que no puedan volver a separarse. Ojo que esta era la
    // TERCERA copia de esa lectura: el orden tiene que ser una decision de UN lugar.
    const materials = await leerMaterialesDeLaOt(r, key);
    const workOrders = await r.readTable("work_orders", {
      filters: { ot: key },
    });

    return {
      ok: true,
      data: {
        operations: r.mapOperations(operations),
        materials: r.mapMaterials(materials),
        workOrder: workOrders.length ? r.mapWorkOrders(workOrders)[0] : null,
      },
    };
  }

  /**
   * syncNetSuiteWorkOrders -> lee de work_orders
   */
  async function syncNetSuiteWorkOrders() {
    return fetchNetSuiteWorkOrdersLite();
  }

  /**
   * syncNetSuitePlant -> lee de catalogos (operators, capabilities, etc.)
   */
  async function syncNetSuitePlant() {
    const r = getReader();
    const catalogs = await r.readCatalogs();
    return {
      ...catalogs,
      source: "supabase",
    };
  }

  /**
   * syncNetSuitePlanningData -> lee de operations y materials
   */
  async function syncNetSuitePlanningData() {
    const r = getReader();
    // `operations` REBASA `db-max-rows` (1000) y la lectura sin `limit` llega CORTADA sin
    // avisar (MEDIDO 2026-10-05; el 2026-10-08 con 2138 filas la OT 3863 caia fuera de la
    // ventana y su tarjeta quedaba en 0.0h/0ops aunque el detalle trajera sus 19
    // operaciones). El arranque de readCatalogs pagina con `readTableEntero`; este sync
    // del plan usa el MISMO camino y el MISMO orden (ORDEN_PAGINADO: la decision de que
    // tablas rebasan el limite vive en el lector).
    const operations = await r.readTableEntero("operations", { order: r.ORDEN_PAGINADO.operations });
    const materials = await r.readTable("materials", { order: "ot.asc" });
    return {
      operations: r.mapOperations(operations),
      materials: r.mapMaterials(materials),
      source: "supabase",
    };
  }

  /**
   * confirmWorkOrderClosures -> lee de work_orders para confirmar estatus
   * Devuelve { results: { [ot]: { ot, found, closed, status } } }
   */
  async function confirmWorkOrderClosures(ots) {
    const r = getReader();
    const otList = Array.isArray(ots) ? ots : [];
    if (!otList.length) return { results: {}, asked: 0 };

    const workOrders = await r.readTableEntero("work_orders", { order: "ot.asc" });
    const woByOt = {};
    (workOrders || []).forEach((wo) => {
      const key = String(wo.ot || "").trim();
      if (key) woByOt[key] = wo;
    });

    const results = {};
    otList.forEach((ot) => {
      const key = String(ot || "").trim();
      const wo = woByOt[key];
      if (wo) {
        // MEDIDO 2026-10-05: antes era `ESTADOS_CERRADOS.includes(estatus.toUpperCase())`, o
        // sea igualdad EXACTA. El estatus de NetSuite es "Orden de trabajo : Cerrada", con
        // prefijo, y eso nunca es igual a "CERRADA": la funcion NO PODIA confirmar un cierre,
        // ni con la fila presente. Ahora usa el predicado del lector, que busca la PALABRA.
        // Con el espejo trayendo tambien las cerradas (esta es justamente la pregunta para la
        // que hace falta esa fila), la confirmacion de RULE-OT-051 vuelve a tener respuesta.
        const status = String(wo.estatus || "");
        const closed = r.workOrderCerrada(status);
        results[key] = { ot: key, found: true, closed, status };
      } else {
        results[key] = { ot: key, found: false, closed: false, status: "" };
      }
    });
    return { results, asked: otList.length };
  }

  /**
   * getInspectionWorkOrder -> lee de work_orders para inspeccion
   * Devuelve { ok, data: { workOrder: { quantity, builtQuantity, pendingQuantity, status } } }
   *
   * MEDIDO 2026-10-05, QUE CAMBIA CON QUE `work_orders` TRAIGA LAS CERRADAS. Antes, una OT
   * cerrada no estaba en la tabla (el espejo la filtra con `soloAbiertos`), y esta funcion
   * contestaba "OT no encontrada": el reporte avisaba "N OT(s) sin dato de NetSuite" y la
   * columna Ensamblado se quedaba sin dato. MEDIDO: 3 OTs del plan (3302, 3492, 3570)、
   * cerradas en NetSuite con entrega del 1-oct-2026, caian en eso. Ahora la fila esta, y la
   * respuesta trae las cantidades de verdad: 3302 con 50 de cantidad, 48 ensambladas y 2
   * pendientes, que es lo que dice NetSuite.
   *
   * "OT no encontrada" sigue existiendo y significa lo que de verdad significa: que la OT no
   * esta en `work_orders`. No es lo mismo que "cerrada" (eso ahora viene con `status`), y el
   * reporte los distingue (RULE-REP-015-A).
   */
  async function getInspectionWorkOrder(ot) {
    const r = getReader();
    const key = String(ot || "").trim();
    if (!key) return { ok: false, error: "OT requerida" };

    const rows = await r.readTable("work_orders", { filters: { ot: key } });
    if (!rows.length) return { ok: false, error: "OT no encontrada" };

    const wo = r.mapWorkOrders(rows)[0];
    return {
      ok: true,
      data: {
        workOrder: {
          quantity: wo.quantity,
          builtQuantity: wo.builtQuantity,
          pendingQuantity: wo.pendingQuantity,
          status: wo.status,
        },
      },
    };
  }

  /**
   * getInspectionWorkOrders -> la lista de OTs ABIERTAS para el selector de la hoja.
   *
   * MEDIDO 2026-10-01, POR QUE ESTA NO EXISTIA. `loadList` (inspection-app.js:75) la
   * pedia por `call("getInspectionWorkOrders")`, o sea por el puente de Apps Script, que
   * esta deshabilitado (RULE-SUP-030). `call` devuelve una promesa rechazada y la
   * pagina no podia ni hacer la lista: la pestana de inspeccion abria sin una sola OT,
   * sin error visible y sin poder imprimir nada. No era un dato faltante: la funcion
   * estaba en 16-inspection-service.js:139 y no tiene a quien llamar.
   *
   * QUE DEVUELVE. `{ ok: true, data: [{ wo, article, description, quantity, status,
   * dueDate }] }`, la forma de la hoja, que es la que consume `optionLabel` y el filtro
   * de `renderList`. Se manda `ok` porque `loadList` hace `if (!result?.ok) throw new
   * Error(result?.error)` y un fallo tiene que ser legible.
   *
   * LA LISTA COMPLETA Y EL FILTRO EN MEMORIA. Se piden todas las `work_orders` y se
   * filtra por estatus aca, no con un filtro en la URL: un `estatus=not.in.(...)` en el
   * query es una regla de estados metida en una URL, donde no se puede leer ni probar sin
   * abrir la red. Con el filtro aca, "que es una OT abierta" queda escrito en una linea y
   * el mismo filtro puede probarse con filas sueltas.
   *
   * MEDIDO 2026-12-11 (usuario): este lector se quedo con `readTable`, que NO pagina, y
   * por eso la lista terminaba en el folio 4724 mientras habia OTs hasta el 4731. La
   * tabla ya tenia 1009 filas (451 antes del 2026-12-08 + las cerradas de 90 dias que
   * ahora trae el espejo, MAX_OT_CERRADAS 300 -> 1000), asi que PostgREST aplicaba
   * `db-max-rows` y devolvia HTTP 200 con las primeras 1000 por `ot.asc`: la fila #1000
   * era justo 4724 y 4725..4731 caian fuera. No era un dato que faltara en la tabla: las
   * 4725..4731 estaban escritas con su estatus. El corte es el mismo que el 2026-12-08 se
   * corrigio en `fetchNetSuiteWorkOrdersLite` y en `confirmWorkOrderClosures`; este
   * camino se quedo atras. Por eso pagina con `readTableEntero` y el orden de
   * `ORDEN_PAGINADO`, que es la decision del lector de que tablas rebasan el limite.
   *
   * POR QUE NO SE USA EL CACHE DE `bundleCache`. El de `inspection-app.js` es por OT y
   * de 5 minutos; esta lista no tiene ninguno y se relee en cada `loadList`, que solo
   * corre al abrir la pestana o al cambiar el filtro de la URL. Con la lista en memoria
   * una recarga de pagina trae el estado actual, que es lo que hace falta para NO
   * imprimir una OT que alguien acaba de cerrar.
   */
  async function getInspectionWorkOrders() {
    const r = getReader();
    const rows = await r.readTableEntero("work_orders", { order: r.ORDEN_PAGINADO.work_orders });
    const data = r.mapWorkOrders(rows || [])
      .filter((wo) => !r.workOrderCerrada(wo.status))
      .map((wo) => ({
        wo: wo.ot,
        article: wo.item,
        description: wo.description,
        quantity: wo.quantity,
        status: wo.status,
        dueDate: wo.dueDate,
      }))
      .filter((item) => Boolean(item.wo));
    return { ok: true, data: data };
  }

  /**
   * getInspectionWorkOrderBundle -> el detalle de UNA OT: `work_orders`, `materials`,
   * `operations`, el catalogo de tramos y el historial de impresiones.
   *
   * MEDIDO 2026-10-01, LA FORMA ESTABA ROTA Y NADIE LA LEIA. Antes devolvia
   * `{ workOrder, materials, drawing }`, plano. Los DOS consumidores leen `bundle.detail`:
   *   - `loadDetail` (inspection-app.js:547) haria `state.detail = bundle.detail`, que
   *     con esa forma es `undefined`, y `renderDetail` saldria en su primer `if (!detail)
   *     return`. O sea que la hoja de inspeccion se quedaria en blanco.
   *   - `drawingFromBundle` (planning/app.js:8555) haria `bundle?.detail || {}` y
   *     devolveria `""` siempre, o sea que el boton de abrir el dibujo de la OT en la
   *     pagina de planeacion NUNCA abria y caia siempre al segundo intento, por rutas.
   * Y `loadDetail` ademas leia `bundle.history`, que no existia. Ahora devuelve
   * `{ detail, history }`: la forma de `getInspectionWorkOrderBundle` de Apps Script
   * (17-inspection-drawing-service.js:10), que es la que los dos consumidores ya
   *imentaryon. Se cambia la forma de un reemplazo para que coincida con el contrato
   * original, que es lo unico que no se negocia.
   *
   * LAS CUATRO SEGUNDAS FUENTES, Y POR QUE NO SE ADELANTAN. `operations`,
   * `materials`, `work_orders` e `inventory` se piden en paralelo con `Promise.all`:
   * son cuatro fuentes y no dependen entre si. `inspection_routes` y
   * `inspection_history` se piden FUERA, antes, porque las dos pueden no existir todavia
   * (sus DDL siguen sin aplicar) y una de ellas no debe tumbar el detalle entero: sin
   * `inspection_routes` la hoja sale sin tramos y lo dice; sin `inspection_history` el
   * historial sale vacio y lo dice. Sin `work_orders` no hay ni folio, asi que ahi si
   * se deja caer.
   *
   * QUE DEVUELVA `history` CUANDO LA TABLA NO ESTA. `{ ok: false, error }` con el
   * nombre de la tabla y el del DDL que la crea. NO un historial vacio con `ok: true`:
   * MEDIDO 2026-10-01 en las demas tablas, con la clave publica y sin sesion la Data API
   * responde HTTP 200 con CERO filas, y un historial que se lee "vacio" sin decir por que
   * parece que nadie ha impreso nunca, que es justo lo contrario de lo que pasa.
   * `renderHistory` se modifico para que pinte ese error en vez de un 0.
   *
   * `options.forceRefresh` SE ACEPTA Y SE IGNORA EN LA FORMA PERO NO EN EL HECHO. En
   * Apps Script el flag saltaba el `CacheService` del servidor. En la pagina el cache es
   * de `inspection-app.js` (`bundleCache`, 5 minutos) y este reemplazo no tiene ninguno:
   * el bundle se arma de tablas que no se cachean. El parametro se acepta para no romper
   * el contrato de quien lo llama, y el refresco real lo decide el cache de la pagina
   * (`requestBundle(wo, true)` no lee cache).
   */
  async function getInspectionWorkOrderBundle(ot, options) {
    const r = getReader();
    const core = getInspectionCore();
    const key = String(ot || "").trim();
    if (!key) return { ok: false, error: "OT requerida" };

    const workOrders = await r.readTable("work_orders", { filters: { ot: key } });
    const fila = workOrders && workOrders[0];
    if (!fila) return { ok: false, error: `OT ${key} no esta en work_orders` };

    // Los tramos y el historial, antes, y por separado: cada uno puede faltar y cada
    // falta se reporta distinta. Ver el comentario de arriba.
    const rutas = await leerInspectionRoutesConAviso();
    const historial = await leerInspectionHistoryConAviso(r, key);
    // RULE-INS-005: la clasificacion COMPONENTE de la hoja sale SOLO de
    // `article_configurations.tipo_ot` del articulo fabricado de la OT. Si la lectura
    // falla, la hoja sale igual con la celda en blanco y el motivo viaja en
    // `detail.articleTypeAviso` (no se escribe dentro de la celda).
    const clasificacion = await leerInspectionArticleTypeConAviso(r, fila.articulo);
    // Los materiales ANTES que `inventory`, y no en el mismo `Promise.all`: la consulta de
    // `inventory` necesita la lista de items para filtrar por `in.(...)`, o sea que depende
    // de estos materiales. Pedirlo en paralelo obligaria a traer TODA la tabla de inventario y
    // a filtrar en memoria, que son miles de filas para usar unas decenas. Y es la UNICA
    // lectura de `materials` del bundle: leerla dos veces (una para la lista de items y otra
    // para el detalle) daria un detalle con la mitad de los materiales si la segunda saliera
    // incompleta, y un material sin leer es un material sin tramo y sin disponible en una
    // hoja que parece completa.
    const materials = await leerMaterialesDeLaOt(r, key);
    const compones = (fila.articulo ? [String(fila.articulo).trim()] : [])
      .concat(materials.map((material) => String(material.componente || "").trim()))
      .filter(Boolean);

    const [operations, inventario] = await Promise.all([
      r.readTable("operations", { filters: { ot: key }, order: "secuencia.asc" }),
      leerDisponibles(r, compones),
    ]);

    const detail = core.inspectionDetail({
      workOrder: r.mapWorkOrders([fila])[0],
      materials: r.mapMaterials(materials),
      operations: r.mapOperations(operations),
      routes: rutas.indice,
      disponibles: inventario,
      articleType: clasificacion.articleType,
      routesFuente: rutas.fuente,
      now: options && options.now,
    });
    // MEDIDO 2026-10-01: el aviso de los tramos viaja con el detalle y no con el
    // historial, porque es del detalle. `routesFuente`/`routesAviso` son los nombres que
    // ya usaba `getInspectionWorkOrder` de Apps Script (17-inspection-drawing-service.js:189).
    detail.routesFuente = rutas.fuente;
    detail.routesAviso = rutas.aviso;
    detail.articleTypeAviso = clasificacion.aviso;
    return { ok: true, data: { detail: detail, history: historial } };
  }

  /**
   * Los materiales de UNA OT, y por que van en una lectura propia. ESTA ES LA UNICA
   * LECTURA DE `materials` QUE SE ACOTA A UNA OT, y la usan las TRES vistas que muestran
   * materiales de una sola OT (la hoja de inspeccion, el Detalle OT y el dato suelto de
   * planeacion). Las otras tres lecturas piden la tabla entera, por OT.
   *
   * No lleva `limit` porque el filtro por `ot` ya acota, y un material que se quedara
   * fuera por un limite seria un material sin tramo y sin disponible en una hoja que
   * parece completa.
   *
   * NO LLEVA `order`, Y ES A PROPOSITO (decision del usuario 2026-10-04, sobre la OT 3747).
   * MEDIDO, y no supuesto: las dos vistas leian la MISMA tabla con dos lecturas distintas, y
   * por eso los materiales salian en orden CONTRARIO. `getMaterialsForOt`, que es la que
   * pinta el Detalle OT, pedia `materials` SIN `order`; `leerMaterialesDeLaOt`, que es la
   * que pinta la hoja de inspeccion, pedia `order=componente.asc,line_id.asc`. En la OT 3747
   * el Detalle empieza con MP00070 y la hoja arrancaba con COMP-6076, que es la primera en
   * alfabetico. O sea: la hoja no salia en un orden equivocado, salia en ALFABETICO, que es un
   * orden legitimo... de otra cosa.
   *
   * QUE ORDEN ES EL QUE NO SE IMPONE. `materials` no tiene columna de posicion ni de
   * secuencia (docs/schema-supabase.sql:238-253): el orden del BOM no esta escrito en ningun
   * dato de la fila. Es el ORDEN DE INSERCION, que es el unico que se pierde al meter
   * `order` en la consulta, y el espejo lo inserta en el orden en que el RESTlet recibio las
   * filas de NetSuite. Por eso la lectura va sin `order`: es la unica forma de que la hoja
   * vea el MISMO orden que el Detalle, en vez de una copia del orden de otra vista.
   *
   * LO QUE SE PIERDE, DICHO. Sin `order` Postgres no garantiza un orden TOTAL, asi que si
   * VOLVIERAN las copias (la pagina escribiendo el UUID de la fila como `line_id`, ya
   * corregido en RULE-SUP-047) dos filas del mismo renglon del BOM podrian cambiar de lugar
   * entre recargas, y `inspectionMaterialsUnicos` se quedaria con una u otra. MEDIDO: hoy no
   * hay copias: la ingesta del 2026-10-04T18:48Z dejo `materials` con los 349 renglones del
   * ERP, y mientras el escritor use el `lineId` del ERP no pueden volver. Si alguna vez
   * hiciera falta un orden garantizado, el arreglo NO es volver al `order` alfabetico (que es
   * justo lo que rompio esto): es que el espejo escriba una columna de posicion.
   *
   * LAS DEMAS LECTURAS de la tabla ordenan por `ot.asc` y nada mas
   * (`getPlanningWorkOrderDataBatch`, `syncNetSuitePlanningData`, y la que se acaba de
   * unificar), o sea que esta era la UNICA que imponia un orden DENTRO de la OT.
   */
  async function leerMaterialesDeLaOt(r, ot) {
    const rows = await r.readTable("materials", { filters: { ot: ot } });
    return Array.isArray(rows) ? rows : [];
  }

  /**
   * El indice de tramos, y si se pudo leer de verdad.
   *
   * MEDIDO 2026-10-01, POR QUE NO HAY PLAN B. La version de Apps Script (16) tiene un
   * plan B: si Supabase no responde, lee la hoja `Tramos` y devuelve `fuente: 'hoja'` con
   * un aviso, porque la hoja es el respaldo y todavia esta ahi. Aca NO se puede copiar
   * ese plan B: la hoja se leia por Apps Script y el puente esta deshabilitado
   * (RULE-SUP-030). O sea que el plan B de la pagina no es "la hoja", es "cargar el
   * catalogo una vez a mano" (PP_migrarTramosASupabase_, 16-inspection-service.js:352).
   * Sin tabla, lo unico honesto es devolver el catalogo vacio Y DECIRLO, para que quien
   * imprime sepa que los tramos que ve son los de la fila de la OT, no los del catalogo.
   */
  async function leerInspectionRoutesConAviso() {
    const r = getReader();
    const core = getInspectionCore();
    if (typeof r.readInspectionRoutes !== "function") {
      return {
        indice: core.inspectionRoutesIndex([]),
        fuente: "ninguna",
        aviso: "Este build no trae PPSupabaseReader.readInspectionRoutes, asi que los tramos no se pueden leer de inspection_routes",
      };
    }
    try {
      const filas = await r.readInspectionRoutes();
      return { indice: core.inspectionRoutesIndex(filas || []), fuente: "supabase", aviso: "" };
    } catch (error) {
      // MEDIDO 2026-10-01 en las otras tablas: sin sesion la Data API responde 200 con
      // CERO filas en vez de un error, y con el DDL sin aplicar responde 404 con
      // "Could not find the table ... in the schema cache". Los dos casos son "no hay
      // catalogo", y el aviso los nombra para que no haya que adivinar.
      const crudo = String((error && error.message) || error);
      const faltaDdl = /Could not find the table|schema cache|PGRST205/i.test(crudo);
      return {
        indice: core.inspectionRoutesIndex([]),
        fuente: "ninguna",
        aviso: faltaDdl
          ? "La tabla inspection_routes no existe todavia: aplica docs/schema-inspection-routes.sql y corre PP_migrarTramosASupabase_ una vez. Los tramos que ves son los de la fila de la OT, no los del catalogo."
          : `No se pudo leer inspection_routes (${crudo}). Los tramos que ves son los de la fila de la OT, no los del catalogo.`,
      };
    }
  }

  /**
   * El historial de impresiones de una OT, o el motivo por el que no se pudo leer.
   *
   * La tabla es NUEVA (docs/schema-inspection-history.sql) y es la razon de que este
   * helper devuelva dos cosas y no una: hasta que el DDL este aplicado no hay historial
   * en ningun sitio, y eso hay que decirlo en la pagina. Antes de esta tabla el historial
   * vivia en la hoja `HISTORIAL_IMPRESION_INSPEC` y no se perdia nada al no leerlo,
   * porque se leia de la hoja; ahora que la lectura es de la base, "no pude leer" y "no
   * hay ninguna impresion" son dos respuestas distintas y tienen que verse distintas.
   */
  async function leerInspectionHistoryConAviso(r, ot) {
    if (typeof r.readInspectionHistory !== "function") {
      return { ok: false, error: "Este build no trae PPSupabaseReader.readInspectionHistory, asi que el historial de impresiones no se puede leer" };
    }
    try {
      const data = await r.readInspectionHistory(ot);
      return { ok: true, data: data };
    } catch (error) {
      const crudo = String((error && error.message) || error);
      const faltaDdl = /Could not find the table|schema cache|PGRST205/i.test(crudo);
      return {
        ok: false,
        error: faltaDdl
          ? "La tabla inspection_history todavia no existe, asi que no hay historial de impresiones que mostrar. Se crea con docs/schema-inspection-history.sql; las impresiones que se hagan desde ahora tampoco se guardan hasta entonces."
          : `No se pudo leer el historial de impresiones (${crudo}). Puede que haya impresiones registradas que no se estan viendo.`,
      };
    }
  }

  /**
   * La clasificacion `tipo_ot` del articulo fabricado de la OT, leida de
   * `article_configurations` por `articulo` normalizado (trim + mayusculas).
   *
   * RULE-INS-005: es la UNICA fuente para decidir si la celda bajo "Fechas de entrega"
   * muestra COMPONENTE. No se usa `ot_configurations.tipo_ot` ni `work_orders`. Si la
   * tabla no existe, no responde o el build no trae el mapeo, la celda queda vacia y el
   * motivo viaja en `detail.articleTypeAviso`; la hoja no se cae.
   */
  async function leerInspectionArticleTypeConAviso(r, article) {
    const articulo = String(article == null ? "" : article).trim().toUpperCase();
    if (!articulo) return { articleType: "", aviso: "" };
    if (typeof r.mapArticleConfigurations !== "function") {
      const aviso = "Este build no trae PPSupabaseReader.mapArticleConfigurations, asi que no se pudo leer article_configurations para saber si el articulo es COMPONENTE.";
      if (root && root.console && typeof root.console.warn === "function") root.console.warn(aviso);
      return { articleType: "", aviso };
    }
    try {
      const rows = await r.readTable("article_configurations", { filters: { articulo: articulo } });
      const config = r.mapArticleConfigurations(rows || [])[articulo];
      return { articleType: String(config && config.jobType != null ? config.jobType : "").trim(), aviso: "" };
    } catch (error) {
      const crudo = String((error && error.message) || error);
      const faltaDdl = /Could not find the table|schema cache|PGRST205/i.test(crudo);
      const aviso = faltaDdl
        ? `La tabla article_configurations no existe todavia (${crudo}). La clasificacion COMPONENTE de la hoja queda en blanco.`
        : `No se pudo leer article_configurations para el articulo ${articulo} (${crudo}). La clasificacion COMPONENTE de la hoja queda en blanco.`;
      if (root && root.console && typeof root.console.warn === "function") root.console.warn(aviso);
      return { articleType: "", aviso };
    }
  }

  /**
   * `inventory.disponible` por ITEM, sumando todas sus ubicaciones.
   *
   * POR QUE SE SUMA. La columna es `ail.quantityavailable` de NetSuite POR UBICACION
   * (docs/schema-supabase-sync-netsuite.sql:100) y la clave natural de la fila es
   * `(item, ubicacion)`, o sea que un item con dos filas NO es un dato duplicado: son dos
   * lugares de la planta. Tomar solo la primera seria pedir la disponibilidad de un
   * almacen y creyendo que es la de la planta.
   *
   * `fisico`, `comprometido`, `pickeado` y `en_transito` NO se suman. MEDIDO 2026-10-01:
   * `pickeado` se queda en 0 a proposito y sin fuente declarada en el propio DDL
   * (RULE-SUP-009), y los otros tres no son lo que la hoja de inspeccion llamaba
   * `disponible`. Sumarlos seria cambiar la definicion del dato.
   *
   * EL FILTRO. Va por `in: { item: tanda }`, que `restUrl` convierte a `item=in.(...)` con
   * los valores escapados individualmente (RULE-SUP-084). Con la lista vacia NO se llama a la
   * un error de sintaxis de PostgREST, y una OT sin materiales es un caso normal (una OT
   * que no tiene lista de materiales), no un error.
   */
  async function leerDisponibles(r, items) {
    const codigos = Array.from(new Set(items.filter(Boolean)));
    const disponibles = {};
    if (!codigos.length) return disponibles;
    // El limite de PostgREST sobre el numero de valores de un `in.`: los items de una
    // OT con BOM grande pueden pasar de cien. Se parte en tandas de 50 porque es el
    // tope que la propia Data API acepta con holgura en la practice y ninguna consulta
    // de una sola OT se acerca a las tres tandas.
    for (let i = 0; i < codigos.length; i += 50) {
      const tanda = codigos.slice(i, i + 50);
      const filas = await r.readTable("inventory", {
        select: "item,disponible",
        in: { item: tanda },
      });
      (filas || []).forEach((fila) => {
        const item = String(fila.item == null ? "" : fila.item).trim();
        if (!item) return;
        disponibles[item] = (disponibles[item] || 0) + (Number(fila.disponible) || 0);
      });
    }
    return disponibles;
  }

  /**
   * getInspectionHistory -> el historial de impresiones de una OT.
   *
   * No lo pedia nadie todavia: la pagina lo recibia DENTRO del bundle (`bundle.history`),
   * que es como lo montaba `getInspectionWorkOrderBundle` de Apps Script. Se agrega
   * aparte por una razon concreta: `recordInspectionPrint` acaba de registrar una
   * impresion y la lista que se ve al lado ("Ultima impresion") seguia diciendo la
   * anterior hasta que se recargaba la OT entera. Con esta funcion, quien imprime puede
   * releer solo el historial —una lectura, no un bundle con operaciones y materiales— y
   * ver la impresion que acaba de hacer.
   */
  async function getInspectionHistory(ot) {
    const r = getReader();
    const key = String(ot || "").trim();
    if (!key) return { ok: false, error: "OT requerida" };
    return leerInspectionHistoryConAviso(r, key);
  }

  /**
   * recordInspectionPrint -> INSERTA una fila en `inspection_history`.
   *
   * MEDIDO 2026-10-01, POR QUE EXISTIA ESTA Y NO LA HABIA. `printInspection`
   * (inspection-app.js:565) la pedia por `call(...)` y por ahi salia a la hoja
   * `HISTORIAL_IMPRESION_INSPEC`. Con el puente deshabilitado (RULE-SUP-030) el registro
   * NUNCA se guardaba, y como la app lo trata como no bloqueante (pregunta "¿Imprimir de
   * todos modos?"), la impresion salia y no quedaba rastro: el historial era un historial
   * SIN LUGAR. No se notaba porque el "no se pudo guardar" solo aparecia en un confirm.
   *
   * QUE DEVUELVE. `{ ok, data, avisos }`. `ok: false` NO es una excepcion: la pagina
   * decide con un `if (!result?.ok && !root.confirm(...))` y una excepcion obligaria a un
   * try/catch alrededor de la impresion, que es justo el camino que no debe romperse por
   * un historial. El error que se devuelve, cuando lo hay, nombra la tabla y el DDL, para
   * que el confirm diga por que y no "Error desconocido".
   *
   * EL PAYLOAD NO SE TRADUCE AQUI. Se pasa tal cual a `guardarInspectionPrint`, que es
   * quien decide de que columna sale cada valor (supabase-writer.js:1218-1240). Repartir
   * las doce columnas entre los dos pasos daria el doble de lugares donde una columna
   * puede quedar mal; que las doce esten documentadas en un solo sitio, junto a la
   * escritura, es lo que hace que se pueda cambiar una sin romper la otra.
   */
  async function recordInspectionPrint(payload) {
    const w = writer;
    if (!w || typeof w.guardarInspectionPrint !== "function") {
      throw new Error("PPSupabaseWriter.guardarInspectionPrint no existe: este build no trae el escritor de inspection_history, asi que las impresiones se van a imprimir sin quedar registradas");
    }
    const informe = await w.guardarInspectionPrint(payload || {});
    if (!informe || !informe.ok) {
      const motivo = (informe && (informe.motivo
        || (informe.tablas && informe.tablas.inspection_history && informe.tablas.inspection_history.error)))
        || "sin motivo";
      return { ok: false, error: motivo, avisos: (informe && informe.avisos) || [] };
    }
    const guardada = informe.fila || {};
    return {
      ok: true,
      avisos: informe.avisos || [],
      data: {
        wo: guardada.ot || "",
        folio: guardada.ot || "",
        recordedAt: guardada.fecha_hora || "",
        printedAt: guardada.fecha_hora || "",
      },
    };
  }

  /**
   * getInspectionDrawingRoutes -> lee el catalogo de TRAMOS en `inspection_routes`.
   *
   * QUE CAMBIO Y POR QUE (MEDIDO 2026-10-01). Antes leia `materials` y devolvia
   * `{ ARTICULO, MATERIAL, DIBUJO }` con `DIBUJO = row.dibujo || row.foto_url`. Eso
   * NO eran los tramos: `materials` es una tabla DEL ERP (la escribe el RESTlet
   * 2246 cada 15 minutos) y no tiene columna de tramo. La tabla de Catalogos
   * mostraba la columna "Tramo" VACIA siempre, porque el mapeo no traia TRAMO, y
   * en su lugar enseñaba el dibujo de un material. El catalogo de verdad estaba en
   * la hoja `Tramos` del libro INSPECTION_SPREADSHEET_ID y no llegaba a la pagina.
   * Ahora esta en `inspection_routes` (docs/schema-inspection-routes.sql), con la
   * pagina como unica escritora.
   *
   * DEVUELVE LAS DOS COSAS QUE LA PAGINA PIDE. `TRAMO` y `DIBUJO` estan los dos,
   * con los dos aliases (mayusculas, que es como los nombraba Apps Script, y
   * minusculas, que es como los nombra el nucleo de inspeccion) porque
   * InspectionCore.inspectionRouteRows acepta cualquiera de los dos. Mandar solo
   * uno obliga a elegir, y el que no se mande se ve como columna vacia.
   *
   * `partLabel` filtra por ARTICULO, con la misma regla laxa que el servidor
   * (PP_Inspection_routeLooseKey_: sin acentos y sin puntuacion) para que filtrar
   * "A-100" encuentre tambien la fila de "a100". Con vacio sale todo, que es lo que
   * pide la tabla de Catalogos.
   */
  async function getInspectionDrawingRoutes(partLabel) {
    const r = getReader();
    if (typeof r.readInspectionRoutes !== "function") {
      throw new Error("PPSupabaseReader.readInspectionRoutes no existe: este build no trae la tabla inspection_routes");
    }
    const todas = await r.readInspectionRoutes();
    const laxo = (value) => String(value == null ? "" : value)
      .normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
    const parte = laxo(partLabel);
    const data = (todas || [])
      .filter((row) => !parte || laxo(row.articulo).includes(parte))
      .map((row) => ({
        ARTICULO: row.articulo,
        MATERIAL: row.material,
        TRAMO: row.tramo,
        DIBUJO: row.dibujo,
        ACTUALIZADO: row.actualizado,
        CLAVE: row.clave,
      }));
    return { ok: true, data };
  }

  /**
   * getEnsambleEvents -> los eventos de ensamblado reales de `ensambles_ot` (RULE-SUP-078).
   *
   * ES EL UNICO CONSUMIDOR DEL REPORTE "LIBERACION REAL". La tabla no es estado del plan
   * (por eso no viaja en readCatalogs) y la pagina no la escribe: la ingesta la reescribe
   * cada 15 minutos desde NetSuite. Aqui solo se lee, y se devuelve tal cual la mapea el
   * lector (buildId, date, ot, article, description, quantity, location).
   *
   * DEGRADACION. Si el DDL todavia no se aplico, la Data API responde 404 con "Could not
   * find the table ... in the schema cache"; si no hay sesion, 200 con cero filas. Los dos
   * casos se distinguen para que el reporte pueda decir QUE falta en vez de mostrar una
   * tabla vacia sin explicacion.
   */
  async function getEnsambleEvents() {
    const r = getReader();
    if (typeof r.readEnsambleEvents !== "function") {
      return {
        ok: false,
        data: [],
        error: "Este build no trae PPSupabaseReader.readEnsambleEvents, asi que los ensambles no se pueden leer de ensambles_ot",
      };
    }
    try {
      const filas = await r.readEnsambleEvents();
      return { ok: true, data: filas || [] };
    } catch (error) {
      const crudo = String((error && error.message) || error);
      const faltaDdl = /Could not find the table|schema cache|PGRST205/i.test(crudo);
      return {
        ok: false,
        data: [],
        error: faltaDdl
          ? "La tabla ensambles_ot no existe todavia: aplica docs/schema-supabase-ensambles-ot.sql. Sin ella el reporte no puede mostrar lo ensamblado."
          : `No se pudo leer ensambles_ot (${crudo}).`,
      };
    }
  }

  /**
   * saveInspectionLink -> guarda el TRAMO en `inspection_routes`.
   *
   * QUE CAMBIO Y POR QUE (MEDIDO 2026-10-01). Antes escribia `materials` con
   * `{ ot, line_id, dibujo: drawing || route }`: un tramo de inspeccion terminaba
   * en la columna de DIBUJO de una tabla de materiales del ERP, que el RESTlet
   * 2246 sobreescribe cada 15 minutos, o sea que perderlo era question de tiempo.
   * Y no funcionaba: `getWriter()` exige `writer.guardarPlan`, y PPSupabaseWriter
   * exporta `guardar`. O sea que este camino lanzaba "PPSupabaseWriter no esta
   * disponible" antes de escribir nada, y el tramo no se guardaba en ningun sitio.
   *
   * AHORA. Un solo escritor: PPSupabaseWriter.guardarInspectionRoute, con el
   * token de la sesion. El `ot` y el `line_id` que se mandaban NO van: en la hoja
   * `Tramos` la fila se identifica por (Articulo, Materia prima) y no habia
   * columna de OT. Meterlos seria inventar una clave que el resto del sistema no
   * usa.
   *
   * LO QUE SE MANDA Y LO QUE NO, Y POR QUE. El dialogo de la pagina edita el
   * TRAMO. El DIBUJO de esa fila no se esta tocando, asi que no se manda: si se
   * mandara vacio, cada guardado de tramo borraria el dibujo, que es un dato que
   * existe y que alguien mantiene. La columna se omite del cuerpo y PostgREST no
   * la toca. Si el que llama SI quiere cambiar el dibujo (tiene su propio caso de
   * uso), lo manda con `dibujo` y se escribe.
   *
   * EL DIBUJO QUE SE DEVUELVE. Se devuelve el de la fila YA GUARDADA cuando se
   * conoce, para que `applyInspectionRouteSave` no lo pinte vacio en la tabla
   * despues de guardar un tramo. Si no se conoce, se devuelve el que vino en el
   * payload y `applyInspectionRouteSave` lo deja como estaba.
   */
  async function saveInspectionLink(payload) {
    const w = writer;
    if (!w || typeof w.guardarInspectionRoute !== "function") {
      throw new Error("PPSupabaseWriter.guardarInspectionRoute no existe: este build no trae el escritor de inspection_routes");
    }
    const data = payload || {};
    // MEDIDO 2026-10-01: el payload que llega usa `article`/`material`/`route` en
    // ingles, no `articulo`/`material`/`tramo`. Sale de
    // InspectionCore.inspectionRouteSavePayload (inspection-core.js:67) y del dialogo
    // de la hoja de inspeccion (inspection-app.js), y los dos escriben en ingles
    // aunque la tabla este en espanol. Se aceptan los dos juegos de nombres para no
    // tener que decidir cual es el bueno: lo que se guarda en la tabla es siempre la
    // forma en espanol.
    const cuerpo = {
      articulo: data.article || data.articulo || data.ARTICULO || "",
      material: data.material || data.MATERIAL || "",
      tramo: data.route || data.tramo || data.TRAMO || "",
    };
    if (Object.prototype.hasOwnProperty.call(data, "dibujo") || Object.prototype.hasOwnProperty.call(data, "drawing") || Object.prototype.hasOwnProperty.call(data, "DIBUJO")) {
      cuerpo.dibujo = data.dibujo != null ? data.dibujo : (data.drawing != null ? data.drawing : data.DIBUJO);
    }
    const informe = await w.guardarInspectionRoute(cuerpo);
    if (!informe || !informe.ok) {
      const motivo = (informe && (informe.motivo || (informe.tablas && informe.tablas.inspection_routes && informe.tablas.inspection_routes.error))) || "sin motivo";
      return { ok: false, error: motivo, avisos: (informe && informe.avisos) || [] };
    }
    const guardada = informe.fila || {};
    const fila = {
      articulo: guardada.articulo || cuerpo.articulo,
      ARTICULO: guardada.articulo || cuerpo.articulo,
      material: guardada.material != null ? guardada.material : cuerpo.material,
      MATERIAL: guardada.material != null ? guardada.material : cuerpo.material,
      route: guardada.tramo != null ? guardada.tramo : cuerpo.tramo,
      TRAMO: guardada.tramo != null ? guardada.tramo : cuerpo.tramo,
      updated: guardada.actualizado || "",
      ACTUALIZADO: guardada.actualizado || "",
    };
    // El dibujo SOLO viaja si se mando o si vino guardado. Sin esto, quien edita un
    // tramo sobre una fila que tiene dibujo veria desaparecer el dibujo de la tabla
    // hasta recargar, aunque en la base siga intacto.
    if (guardada.dibujo != null) fila.dibujo = guardada.dibujo;
    else if (Object.prototype.hasOwnProperty.call(cuerpo, "dibujo")) fila.dibujo = cuerpo.dibujo;
    else if (data.drawing != null) fila.drawing = data.drawing;
    else if (data.DIBUJO != null) fila.DIBUJO = data.DIBUJO;
    return { ok: true, data: fila, avisos: informe.avisos || [] };
  }

  /**
   * saveDraftSnapshot / savePlanSnapshot / publishDraftPlan -> escriben en
   * plan_snapshots.
   *
   * MEDIDO 2026-10-02. Los TRES tenian el mismo defecto que `saveOperationPlanStatus`:
   * pedian `writer.guardarPlan`, que el escritor no exporta. Ademas mandaban DOS cosas
   * que la tabla no tiene, medido contra el schema cache que sirve PostgREST:
   *
   *   1. `status: "BORRADOR" | "RESPALDO" | "PUBLICADO"` como COLUMNA. No existe:
   *      `plan_snapshots` tiene 12 columnas y ninguna es `status`, asi que un POST con
   *      esa columna es HTTP 400 `42703 column not found`. El estado de la instantanea vive
   *      DENTRO del `payload` jsonb, y asi lo lee `planSnapshotFromRow` mas abajo
   *      (`status: planSnapshotTexto(payload.status, payload.planStatus)`).
   *   2. `payload: JSON.stringify(data)`. Guardaria un jsonb que es una CADENA, no un
   *      objeto. La fila real de `draft` trae un objeto de 447375 caracteres.
   *
   * El `status` ahora va DENTRO del payload que se manda, que es donde la pagina lo lee.
   */
  async function saveDraftSnapshot(payload) {
    const w = exigirMetodo("guardarPlanSnapshot", "guarda el borrador del plan");
    const data = payload || {};
    const snapshotId = data.snapshotId || `draft`;
    const result = await w.guardarPlanSnapshot({
      snapshot_id: snapshotId,
      // El estado va en el payload, no en una columna: es lo que `planSnapshotFromRow`
      // lee y lo unico que sobrevive a una tabla sin columna `status`.
      payload: Object.assign({}, data, { snapshotId, status: data.status || "BORRADOR" }),
      createdAt: data.generatedAt || new Date().toISOString(),
    });
    if (result?.ok === false) throw new Error(result?.motivo || "No se pudo guardar el borrador");
    return { ...data, snapshotId };
  }

  /**
   * savePlanSnapshot -> escribe en plan_snapshots
   */
  async function savePlanSnapshot(payload) {
    const w = exigirMetodo("guardarPlanSnapshot", "guarda la copia del plan");
    const data = payload || {};
    const snapshotId = data.snapshotId || `snap-${Date.now()}`;
    const result = await w.guardarPlanSnapshot({
      snapshot_id: snapshotId,
      payload: Object.assign({}, data, { snapshotId, status: data.status || "RESPALDO" }),
      createdAt: data.generatedAt || new Date().toISOString(),
    });
    if (result?.ok === false) throw new Error(result?.motivo || "No se pudo guardar la copia del plan");
    return { ...data, snapshotId };
  }

  /**
   * publishDraftPlan -> escribe en plan_snapshots con status PUBLICADO
   */
  async function publishDraftPlan(payload) {
    const w = exigirMetodo("guardarPlanSnapshot", "publica el borrador del plan");
    const data = payload || {};
    const snapshotId = data.snapshotId || `snap-${Date.now()}`;
    const publicado = data.publishedAt || new Date().toISOString();
    const result = await w.guardarPlanSnapshot({
      snapshot_id: snapshotId,
      payload: Object.assign({}, data, { snapshotId, status: "PUBLICADO", publishedAt: publicado }),
      createdAt: data.generatedAt || publicado,
      publishedAt: publicado,
    });
    if (result?.ok === false) throw new Error(result?.motivo || "No se pudo publicar el plan");
    return { ok: true, activeVersion: { ...data, snapshotId, status: "PUBLICADO", publishedAt: publicado } };
  }

  /**
   * EL PAYLOAD DE UNA FILA, COMO OBJETO, SEA LO QUE LLEGUE.
   *
   * MEDIDO 2026-10-02, Y POR QUE ESTA SEPARADO DEL RESTO. `plan_snapshots.payload` es
   * `jsonb`: PostgREST lo devuelve YA parseado y `readTable` hace `response.json()` sin
   * tocar nada, o sea que a esta funcion le llega un OBJETO. El codigo de antes hacia
   * `JSON.parse(row.payload || "{}")` en las tres lecturas, y con un objeto eso es
   * `JSON.parse("[object Object]")`: lanza, el `catch` devuelve la fila CRUDA, con
   * `snapshot_id` y `generated_at` en vez de `snapshotId` y `generatedAt`.
   *
   * MEDIDO en la base, con lo que hace ese fallo: la fila existe y esta completa, y no
   * se podia leer. MEDIDO 2026-10-02 contra el schema cache que sirve PostgREST, la
   * tabla tiene 12 columnas y **ninguna es `status`**: el estado, las operaciones,
   * `generatedAt` y `planStart` van DENTRO del `payload` jsonb, que trae 447375
   * caracteres. La fila es una sola, `snapshot_id='draft'`, con `operations='[]'` y
   * `created_at='2026-10-02T01:38:40.191+00:00'`.
   *
   * OJO CON ESTE DATO, QUE ANTES ESTABA MAL. Una version anterior de este comentario
   * decia "`status='BORRADOR'`, 101603 bytes, 129 operaciones" como si fueran columnas
   * de la fila. No lo son: `status` no existe como columna (mandarla es un HTTP 400
   * `42703 column not found`) y el cuerpo del plan vive en `payload`. Lo que esta
   * funcion hace abajo, leer el estado de `payload.status` y de la fila como respaldo,
   * es lo que la base tiene de verdad.
   *
   * En cascada, porque TODO lo que consume la lista lee camelCase:
   * `publishedPlanSnapshots` filtra por `snapshot.snapshotId !== "draft"` y no lo
   * reconoce; `planSourceOptionsMarkup` le pone `id: undefined` y
   * `operationalPlanOptions` descarta lo que no sea PUBLICADO, o sea que el selector de
   * planes guardados salia VACIO; y `loadPlanSnapshotById` se llamaba con `undefined`, se
   * iba por `getPlanSnapshotLight` y salia antes de hacer nada. El plan se ve al
   * recargar porque viene de `operations` y `selected_ots`, no del borrador.
   *
   * POR QUE ACEPTAR TAMBIEN TEXTO. `plan_guardar` inserta el objeto que le mandan tal
   * cual (`insert ... select ... from jsonb_populate_recordset`), o sea que si alguien
   * manda un string sigue siendo un payload valido y hay que leerlo. Un jsonb no llega
   * nunca como texto por la red, pero esta funcion no debe depender de eso.
   *
   * Un arreglo que no comingle "si es objeto" con "si es texto" NO lo habria detectado
   * nadie: la pagina seguiria enseñando el borrador bien y volveria a callarse sin
   * error ni aviso en el proximo despliegue. Por eso las dos formas tienen test.
   */
  function planSnapshotPayload(row) {
    const crudo = row == null ? null : row.payload;
    if (crudo == null || crudo === "") return {};
    if (typeof crudo === "string") {
      try {
        const parseado = JSON.parse(crudo);
        return parseado && typeof parseado === "object" && !Array.isArray(parseado) ? parseado : {};
      } catch {
        return {};
      }
    }
    return typeof crudo === "object" && !Array.isArray(crudo) ? crudo : {};
  }

  function planSnapshotTexto(...candidatos) {
    for (const candidato of candidatos) {
      if (candidato == null) continue;
      const texto = typeof candidato === "string" ? candidato.trim() : "";
      if (texto) return texto;
    }
    return "";
  }

  /**
   * LA FILA CON LOS NOMBRES QUE USA LA PAGINA. La fila cruda no sirve: sus columnas son
   * de PostgreSQL (`snapshot_id`, `generated_at`, `published_at`) y todo el codigo de la
   * pagina las lee en camelCase.
   *
   * DE DONDE SALE CADA COSA, Y POR QUE. `snapshotId` sale de `snapshot_id`, que es la
   * clave y lo unico NOT NULL UNIQUE: el `payload` lo trae tambien, pero medido 0.2 el
   * `status` sale del `payload` y no de la fila, porque en la fila `status` NO EXISTE
   * (medido: `select=status` responde 400 42703) y su equivalente es `published_at`.
   * `generatedAt` cae a `created_at` cuando el payload no trae el suyo, porque
   * `plan_guardar` solo NOMBRA `snapshot_id`, `payload` y `created_at` en su insert, y
   * `created_at` es el unico instante que si se escribe. `version` se queda en "" si no
   * hay ninguno: la pagina lo lee con `Number(snapshot.version || 1)`, y un 0 inventado
   * seria peor que un vacio.
   *
   * `operacionesComoNumero` es la razon de existir de la version ligera: la pagina usa
   * `Number(draftMeta.operations || 0) <= 0` para decidir si hay borrador
   * (app.js:757) y `${s.operations || 0} ops` para etiquetarlo (app.js:6968). Con el
   * ARRAY de 129 operaciones, `Number([...])` da NaN, y `NaN <= 0` es falso: el guarda
   * pasaba por accidente y la etiqueta imprimia la lista joined. El conteo va en la
   * lista y el ARRAY en la lectura de una instantanea, que es donde lo necesita
   * `loadPlanSnapshotById`.
   */
  function planSnapshotFromRow(row, opciones = {}) {
    const payload = planSnapshotPayload(row);
    const fila = row || {};
    const operaciones = Array.isArray(payload.operations) ? payload.operations : [];
    const base = {
      ...payload,
      snapshotId: planSnapshotTexto(fila.snapshot_id, payload.snapshotId, opciones.snapshotId),
      status: planSnapshotTexto(payload.status, payload.planStatus),
      generatedAt: planSnapshotTexto(payload.generatedAt, fila.generated_at, fila.created_at),
      planStart: planSnapshotTexto(payload.planStart, fila.plan_start),
      weekStart: planSnapshotTexto(payload.weekStart, payload.planStart, fila.plan_start),
      publishedAt: planSnapshotTexto(payload.publishedAt, fila.published_at),
      publicationReason: planSnapshotTexto(payload.publicationReason, fila.publication_reason),
      changeSummary: payload.changeSummary != null ? payload.changeSummary : (fila.change_summary != null ? fila.change_summary : null),
      usuario: planSnapshotTexto(payload.usuario, fila.usuario),
      operations: opciones.operacionesComoNumero === false ? operaciones : operaciones.length,
    };
    if (base.version == null || base.version === "") {
      base.version = planSnapshotTexto(payload.version, fila.version) || "";
    }
    return base;
  }

  /**
   * LAS COLUMNAS QUE ALCANZAN PARA LA LISTA. `operations_count` es una columna GENERADA
   * en la base (`jsonb_array_length(payload->'operations')`, ver
   * docs/schema-supabase-plan-delta-2026-11-13.sql), asi que el conteo no obliga a leer el
   * payload. `plan_start`, `version` y `usuario` las escribe el escritor desde este mismo
   * cambio (antes quedaban vacias porque nadie las mandaba) y las filas viejas se
   * rellenaron una vez en el delta.
   */
  const COLUMNAS_LISTA_SNAPSHOTS = [
    "snapshot_id",
    "created_at",
    "generated_at",
    "plan_start",
    "version",
    "usuario",
    "change_summary",
    "published_at",
    "publication_reason",
    "operations_count",
  ].join(",");

  /**
   * El estado de una instantanea SIN leer el payload: `published_at` lo escribe solo la
   * publicacion y el id `draft` es el borrador en edicion. Es lo mismo que decide
   * `isPublishedPlanSnapshot` en planning-workflow-core.js.
   */
  function estadoSnapshotDesdeFila(fila, snapshotId) {
    const row = fila || {};
    const id = planSnapshotTexto(snapshotId, row.snapshot_id);
    if (id === "draft") return "BORRADOR";
    return planSnapshotTexto(row.published_at) ? "PUBLICADO" : "RESPALDO";
  }

  /**
   * planSnapshotDesdeColumnas -> la MISMA forma que `planSnapshotFromRow`, pero armada con
   * columnas y sin payload.
   *
   * POR QUE NO SE REUSA `planSnapshotFromRow`. Esa funcion lee `payload.status`,
   * `payload.planStart` y `payload.operations`, y en la lista el payload ya NO se pide.
   * Aqui el estado sale de `estadoSnapshotDesdeFila` y el conteo de la columna generada
   * `operations_count`. `operations` va como NUMERO y no como arreglo, que es lo que la
   * pagina ya esperaba de la lista (`pdfSourceOptions`, `restoreDraftCandidateSnapshots`,
   * `draftMeta.operations > 0`): el arreglo llega con `getPlanSnapshotLight`, que es la
   * lectura de UNA.
   */
  function planSnapshotDesdeColumnas(fila) {
    const row = fila || {};
    const snapshotId = planSnapshotTexto(row.snapshot_id);
    const publishedAt = planSnapshotTexto(row.published_at);
    const planStart = planSnapshotTexto(row.plan_start);
    const estado = estadoSnapshotDesdeFila(row, snapshotId);
    const contador = Number(row.operations_count);
    return {
      snapshotId: snapshotId,
      status: estado,
      planStatus: estado,
      generatedAt: planSnapshotTexto(row.generated_at, row.created_at),
      planStart: planStart,
      weekStart: planStart,
      publishedAt: publishedAt,
      publicationReason: planSnapshotTexto(row.publication_reason),
      changeSummary: row.change_summary != null ? row.change_summary : null,
      usuario: planSnapshotTexto(row.usuario),
      version: planSnapshotTexto(row.version),
      operations: Number.isFinite(contador) ? contador : 0,
    };
  }

  /**
   * getPlanSnapshot -> lee de plan_snapshots, con el estado ENTERO (lo usa
   * restorePublishedPlanAsDraft, que lo devuelve como `state`).
   */
  async function getPlanSnapshot(snapshotId) {
    const r = getReader();
    const id = String(snapshotId || "").trim();
    if (!id) return null;
    const rows = await r.readTable("plan_snapshots", {
      filters: { snapshot_id: id },
    });
    if (!rows.length) return null;
    return planSnapshotFromRow(rows[0], { snapshotId: id, operacionesComoNumero: false });
  }

  /**
   * restorePublishedPlanAsDraft -> lee de plan_snapshots y devuelve el estado
   */
  async function restorePublishedPlanAsDraft(snapshotId, previewState) {
    const snapshot = await getPlanSnapshot(snapshotId);
    if (!snapshot) throw new Error("No se encontro la instantanea");
    return {
      state: {
        ...snapshot,
        draftVersionId: snapshotId,
        planStatus: "BORRADOR",
      },
    };
  }

  /**
   * listPlanSnapshots -> lee de plan_snapshots y devuelve SOLO METADATOS.
   *
   * POR QUE METADATOS Y NO EL PAYLOAD. El codigo que consume la lista (el selector de
   * planes, `restoreDraftCandidateSnapshots`, `lastScheduleGeneratedAt`, la etiqueta de
   * "ops") solo necesita identificador, fecha, semana y conteo. Ademas esa lista se
   * guarda en `localStorage` con `savePlanSnapshotsCache`, y un payload por instantanea
   * son 101603 bytes MEDIDOS: con unas cuantas, la cuota de 5 MB se llena sola. El
   * estado completo se pide cuando se abre una, con `getPlanSnapshotLight`.
   *
   * `order` por `created_at` y no por `generated_at`: medido, la fila del borrador tiene
   * `generated_at` en NULL porque `plan_guardar` solo NOMBRA `snapshot_id`, `payload` y
   * `created_at`. Ordenar por una columna que es NULL siempre deja el orden en manos
   * del servidor, y en este caso el orden util es el de escritura.
   */
  async function listPlanSnapshots() {
    const r = getReader();
    // `select` EXPLICITO, SIN `payload`. MEDIDO 2026-11-13: sin `select` el lector pide
    // `select=*`, y con 14 instantaneas eso eran 50.443.992 bytes de JSON y 5.8-7 s por
    // peticion. El rol `authenticated` tiene `statement_timeout = 8 s`, asi que el
    // arranque de la pagina (que lanza esta lista junto con los catalogos y el borrador)
    // cruzaba el limite y PostgREST devolvia 500 con 57014: el plan no cargaba. Con las
    // columnas de abajo la misma peticion devuelve ~1 KB en menos de 100 ms.
    const rows = await r.readTable("plan_snapshots", {
      select: COLUMNAS_LISTA_SNAPSHOTS,
      order: "created_at.desc",
    });
    return (rows || []).map((row) => planSnapshotDesdeColumnas(row));
  }

  /**
   * getPlanSnapshotLight -> lee UNA instantanea con su lista de operaciones, que es lo
   * que necesita `loadPlanSnapshotById` para pintar el plan de esa semana.
   *
   * PIDE `payload->operations` Y NO `payload`. MEDIDO 2026-11-13: el payload completo de
   * una instantanea son 4.7 MB de JSON y la lista de operaciones es 2.7 MB. La pagina
   * solo usa las operaciones; el resto del estado (OTs, materiales, estados) lo lee
   * `getPlanSnapshot`, que es el camino de "restaurar como borrador". El resto de los
   * metadatos (fecha, semana, estado) ya viaja en columnas.
   */
  async function getPlanSnapshotLight(snapshotId) {
    const r = getReader();
    const id = String(snapshotId || "").trim();
    if (!id) return null;
    const rows = await r.readTable("plan_snapshots", {
      select: `${COLUMNAS_LISTA_SNAPSHOTS},ops:payload->operations`,
      filters: { snapshot_id: id },
    });
    if (!rows.length) return null;
    const fila = rows[0] || {};
    // `planSnapshotFromRow` sigue siendo el que arma la fila con nombres de la pagina (y
    // el que respeta `operacionesComoNumero`), asi que se le pasa un payload SINTETICO
    // con lo unico que esta lectura trae del jsonb.
    const operaciones = Array.isArray(fila.ops) ? fila.ops : [];
    const estado = estadoSnapshotDesdeFila(fila, id);
    return planSnapshotFromRow(
      Object.assign({}, fila, { payload: { operations: operaciones, status: estado, planStatus: estado } }),
      { snapshotId: id, operacionesComoNumero: false }
    );
  }

  /**
   * saveOperationPlanStatus -> escribe en operation_plan_statuses
   */
  async function saveOperationPlanStatus(payload) {
    // MEDIDO 2026-10-02, QUE ROMPIA EL BOTON COMPLETAR/REABRIR DEL DETALLE DE OT.
    // Este es el await que hace `persistOptimisticPlanStatus` (app.js:9352) cada vez que
    // se pulsa Completar o Reabrir en una operacion. Pedia `w.guardarPlan`, que el
    // escritor no exporta: la llamada rechazaba con "PPSupabaseWriter no esta disponible"
    // ANTES de escribir nada, el catch de app.js:9369 revertia el estado optimista y la
    // persona veia el estado cambiar y volver, sin haberse guardado. La suite no lo
    // no lo tapa, porque `tests/supabase-writer-app.test.mjs` reemplaza este metodo
    // por un falso que llama a `writer.guardar`: el camino real nunca se ejercitaba.
    const w = exigirMetodo("guardarPlanStatuses", "guarda el estado de la operacion que completo o reabrio");
    const data = payload || {};
    const statuses = Array.isArray(data.statuses) ? data.statuses : [data.status].filter(Boolean);
    // La forma de la fila la pone `filasPlanStatuses`, el mapeador del escritor: aqui
    // solo se le pasa el estado como lo tiene la pagina (`sequence`, `completedAt`,
    // `reopenedAt`) y el que lo traduce es el unico que ya traduce el camino ancho.
    const result = await w.guardarPlanStatuses({
      revision: data.revision,
      operationPlanStatuses: statuses.map((s) => ({
        key: s.key || `${s.ot}-${s.sequence}`,
        ot: s.ot || "",
        sequence: s.sequence || 0,
        ct: s.ct || "",
        status: s.status || "PENDIENTE",
        origin: s.origin || "draft",
        completedAt: s.completedAt || null,
        reopenedAt: s.reopenedAt || null,
      })),
    });
    return { revision: data.revision, savedAt: new Date().toISOString(), ...result };
  }

  /**
   * saveSkillState -> guarda la matriz (y el plan) desde el payload de la vista skills.
   *
   * (migracion skills.html, RULE-MAT-012, 2026-10-07). Replica el contrato del metodo del
   * puente: recibe el payload completo que arma la pagina (matrixSavePayload, el MISMO
   * shape que manda la web principal) y devuelve `{ revision, savedAt }`. La vista skills
   * guarda TODO en cada toque, como hacia saveSkillState con las Hojas; por eso son DOS
   * escrituras, en el mismo orden que saveAppSheet de la web principal (app.js:14446):
   * primero el plan (writer.guardar sube la revision en app_state y detecta
   * CONFLICT_REVISION) y, solo si entro, los catalogos de la matriz (writer.guardarCatalogos
   * con ambito matrix: sube operators, capabilities y matrix; operation_catalog NO, que es
   * de NetSuite -- el mismo recorte de la pestana de Matriz desde el 2026-12-02, RULE-SUP-081).
   * Si el plan falla por
   * conflicto NO se escriben catalogos: una matriz encima de un plan que no entro seria
   * guardar lo que no ocurrio.
   *
   * CONFLICT_REVISION se RE-LANZA como Error cuyo mensaje tiene la palabra: el catch de
   * saveNow (IndexSkills.html) la reconoce con /CONFLICT_REVISION/ y recarga con force,
   * que es el flujo de siempre.
   */
  async function saveSkillState(payload) {
    const data = payload && typeof payload === "object" ? payload : null;
    if (!data) throw new Error("El plan no contiene matriz");
    const w = exigirMetodo("guardar", "guarda la matriz");
    const plan = await w.guardar(data);
    if (!plan) throw new Error("No se pudo guardar la matriz: el escritor no devolvio informe");
    if (plan.conflicto) {
      throw new Error(
        "CONFLICT_REVISION: " + ((plan.conflicto && plan.conflicto.mensaje)
          || "El plan cambio desde la ultima carga.")
      );
    }
    if (plan.ok === false) throw new Error(plan.motivo || "No se pudo guardar la matriz");
    if (typeof w.guardarCatalogos === "function") {
      const catalogo = await w.guardarCatalogos(data, { ambito: "matrix" });
      if (catalogo && catalogo.ok === false) {
        throw new Error(catalogo.motivo || "No se pudieron guardar los catalogos de la matriz");
      }
    }
    return {
      revision: Number(plan.revision || data.revision || 0),
      savedAt: plan.savedAt || new Date().toISOString(),
      ok: true,
    };
  }

  /**
   * getAppState -> lee de Supabase (app_state + catalogos)
   *
   * MEDIDO 2026-10-07 al migrar skills.html (RULE-MAT-012): esta funcion NO devolvia
   * `revision` ni `savedAt`, y el contrato del puente que reemplaza SI los traia
   * (getAppState leyó el estado con su revision). Nadie lo habia notado porque la web
   * principal arranca por getAppStateIfChanged (que si los trae) y esta funcion solo la
   * usaba la vista de skills, que seguia en el puente. La revision vive en app_state y
   * se lee aqui, como en getAppStateIfChanged.
   */
  async function getAppState() {
    const r = getReader();
    const rows = await r.readTable("app_state", { limit: 1 });
    const appState = r.mapAppState(rows);
    const catalogs = await r.readCatalogs();
    // MEDIDO 2026-10-31: aplanar las slices de catalogo al top level para que
    // aplicarEstadoDesdeSupabase pueda asignarlas directamente (inventory, items,
    // salesOrders, etc.). Sin esto, estas slices viven solo dentro de `catalogs`
    // y nunca llegan a state a través de applyImported.
    const flatCatalogs = {};
    if (catalogs.catalogs && typeof catalogs.catalogs === "object") {
      for (const key of Object.keys(catalogs.catalogs)) {
        flatCatalogs[key] = catalogs.catalogs[key];
      }
    }
    return {
      ...catalogs,
      ...flatCatalogs,
      revision: Number(appState?.revision || 0),
      savedAt: appState?.savedAt || "",
      source: "supabase",
    };
  }

  /**
   * getAppStateRevision -> la revision del plan, y SOLO eso.
   *
   * MEDIDO 2026-09-30 en produccion. Existia porque el arranque tomaba la revision del MISMO
   * payload que los catalogos, y readCatalogs() lee del orden de 39 tablas. Si una de esas
   * da 404, cae la promesa entera, el arranque se queda con el cache local, y la pagina
   * conserva una revision que nadie verifico: la base estaba en 2 y la pagina en 22, y todo
   * guardado moria con CONFLICT_REVISION para siempre. El 22 venia de la columna revision de
   * la tabla operations (maximo 22), que es la revision de la ingesta del RESTlet, un contador
   * DISTINTO del del plan. Un residuo de la era de las Hojas.
   *
   * La revision del plan vive en app_state, que es una fila y una columna. Se lee aqui, sin
   * tocar ninguna otra tabla, para que la revision sea correcta aunque los catalogos no lo
   * sean. Que una tabla de catálogos decida en que revision esta el plan es la misma clase
   * de error que la que se corrigio en RULE-SUP-031: una compuerta que no era la pregunta.
   */
  async function getAppStateRevision() {
    const r = getReader();
    const rows = await r.readTable("app_state", { limit: 1 });
    const appState = r.mapAppState(rows);
    return { revision: Number(appState?.revision || 0), savedAt: appState?.savedAt || "" };
  }
  /**
   * getAppStateIfChanged -> lee de Supabase y compara revision
   */
  async function getAppStateIfChanged(revision, options) {
    const r = getReader();
    const rows = await r.readTable("app_state", { limit: 1 });
    const appState = r.mapAppState(rows);
    const currentRevision = appState?.revision || 0;
    if (currentRevision === Number(revision || 0)) {
      return { unchanged: true, revision: currentRevision, savedAt: appState?.savedAt || "" };
    }
    const catalogs = await r.readCatalogs();
    return {
      ...catalogs,
      revision: currentRevision,
      savedAt: appState?.savedAt || "",
      source: "supabase",
    };
  }

  /**
   * getMaterialsForOt -> lee de materials. DELAGA EN `leerMaterialesDeLaOt`, y no por
   * gusto sino porque el Detalle OT y la hoja de inspeccion tienen que mostrar los
   * materiales en el MISMO orden: dos llamadas a la misma tabla son dos órdenes que se
   * desincronizan solas (medido el 2026-10-04, OT 3747: el Detalle en orden del BOM y la
   * hoja en alfabetico, al reves). La lectura es una sola y las dos vistas la comparten.
   */
  async function getMaterialsForOt(ot, revision) {
    const r = getReader();
    const key = String(ot || "").trim();
    if (!key) return { materials: [] };
    const rows = await leerMaterialesDeLaOt(r, key);
    return { materials: r.mapMaterials(rows) };
  }

  return {
    fetchNetSuiteWorkOrdersLite,
    getPlanningWorkOrderDataBatch,
    getPlanningWorkOrderData,
    syncNetSuiteWorkOrders,
    syncNetSuitePlant,
    syncNetSuitePlanningData,
    confirmWorkOrderClosures,
    getInspectionWorkOrder,
    getInspectionDrawingRoutes,
    // RULE-SUP-078: los eventos de ensamblado reales para el reporte "Liberacion real".
    getEnsambleEvents,
    // MEDIDO 2026-10-01: las cuatro de la hoja de inspeccion que antes salian por el
    // puente de Apps Script. `getInspectionWorkOrderBundle` cambio de FORMA (a
    // `{detail, history}`, la de 17-inspection-drawing-service.js:10) y no solo de
    // origen: la que estaba, `{workOrder, materials, drawing}` plano, no la leia bien
    // NINGUN consumidor, y eso se explica en el cuerpo de la funcion.
    getInspectionWorkOrders,
    getInspectionWorkOrderBundle,
    getInspectionHistory,
    recordInspectionPrint,
    saveInspectionLink,
    saveDraftSnapshot,
    savePlanSnapshot,
    publishDraftPlan,
    getPlanSnapshot,
    restorePublishedPlanAsDraft,
    listPlanSnapshots,
    getPlanSnapshotLight,
    saveOperationPlanStatus,
    saveSkillState,
    getAppState,
    getAppStateRevision,
    getAppStateIfChanged,
    getMaterialsForOt,
    // Las dos puras de `plan_snapshots`, para probarlas SIN base. El fallo que corrige
    // `planSnapshotPayload` era SILENCIOSO: la pagina seguía funcionando y el borrador
    // no aparecía, sin error ni aviso. Una funcion que solo falla en red no se puede
    // cubrir con un test que no abra Supabase.
    planSnapshotPayload,
    planSnapshotFromRow,
  };
});
