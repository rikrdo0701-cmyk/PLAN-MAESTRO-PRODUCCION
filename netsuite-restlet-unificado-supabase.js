/**
 * @NApiVersion 2.1
 * @NScriptType Restlet
 *
 * RESTlet unificado de ingesta NetSuite -> Supabase.
 *
 * Reemplaza a los RESTlets 1762, 1763, 1764, 1765, 1767 con una sola llamada.
 * Usa SuiteQL directo (mas rapido que N/search + record.load).
 *
 * NO escribe en NetSuite: solo lee (SuiteQL SELECT) y devuelve JSON.
 *
 * Uso desde Apps Script:
 *   POST { accion: "workorders" | "operaciones" | "materiales" | "items" |
 *                  "centros" | "inventario" | "ordenes_venta" | "todas" }
 *
 * Respuesta: { ok, accion, headers, rows, totalRows }
 * La accion `workorders` suma dos campos que la ingesta no lee: `cerradas` (cuantas OTs
 * cerradas trajo la ventana de 90 dias) y `aviso`, que aparece SOLO si la consulta de
 * cerradas fallo y la accion quedo en "solo abiertas" (RULE-SUP-050).
 */
define(['N/query'], (query) => {

  function post(body) {
    body = body || {};
    const accion = String(body.accion || 'todas').toLowerCase();

    // MEDIDO 2026-10-31 (HALLAZGO CRITICO 2, parcial): el cuerpo puede traer
    // `acciones` como lista. Es la forma de pedir SOLO las tablas que el reporte
    // Faltantes necesita (work_orders, materials, items, inventory, sales_orders)
    // SIN que la ingesta toque operations ni machines. Con `todas` se pide de
    // una vez, como siempre; con una lista se pide cada una (una llamada por
    // accion) y se devuelven en el mismo shape que `todas`, para que el lado de
    // Apps Script (PP_ingesta_) no tenga que saber la diferencia.
    if (Array.isArray(body.acciones) && body.acciones.length) {
      const pedidas = body.acciones
        .map(function (a) { return String(a || '').trim().toLowerCase(); })
        .filter(function (a) { return !!a; });
      const out = {};
      let todasOk = true;
      for (const a of pedidas) {
        const r = ejecutar_(a);
        out[a] = r;
        if (!r || r.ok !== true) todasOk = false;
      }
      return { ok: todasOk, acciones: out, pedidas: pedidas };
    }

    if (accion === 'todas') {
      const out = {};
      // `ensambles` va en un try/catch PROPIO y no en esta lista: es la accion nueva
      // (RULE-SUP-078) y su consulta todavia no esta medida en la cuenta. Si su SQL no
      // parsea, 'todas' tiene que seguir entregando las siete de siempre.
      for (const a of ['workorders', 'operaciones', 'materiales', 'items', 'centros', 'inventario', 'ordenes_venta']) {
        out[a] = ejecutar_(a);
      }
      try {
        out.ensambles = ensambles_();
      } catch (error) {
        out.ensambles = {
          ok: false,
          error: 'ensambles fallo: ' + String((error && error.message) || error).slice(0, 160)
        };
      }
      return { ok: true, acciones: out };
    }
    return ejecutar_(accion);
  }

  function ejecutar_(accion) {
    switch (accion) {
      case 'workorders': return workorders_();
      case 'operaciones': return operaciones_();
      case 'materiales': return materiales_();
      case 'items': return items_();
      case 'centros': return centros_();
      case 'inventario': return inventario_();
      case 'ordenes_venta': return ordenesVenta_();
      case 'ensambles': return ensambles_();
      default: return { ok: false, error: 'accion no soportada: ' + accion };
    }
  }

  // ===========================================================================
  // 1764 — WO_LISTA: SuiteQL, y ADEMAS las OTs cerradas de una ventana (RULE-SUP-050)
  // ===========================================================================
  //
  // POR QUE LAS CERRADAS, MEDIDO 2026-10-05. Este filtro de estatus (abajo) hacia que
  // `work_orders` fuera, por definicion, la tabla de las OTs que NO estan cerradas. Y
  // `confirmWorkOrderClosures` —la evidencia positiva de RULE-OT-051— busca en `work_orders`
  // la OT cuya closure quiere confirmar: la OT que hay que confirmar es justo la que no
  // estaba. Daba `found:false` para siempre. MEDIDO en produccion: las OTs 3302, 3492 y 3570
  // ("Orden de trabajo : Cerrada", entrega 2026-10-01) quedaron en el plan con 57 piezas
  // fantasma. Ningun filtro del lado de la pagina lo arregla: faltaba el dato.
  //
  // La ventana es de 90 dias por `t.enddate` (decision del usuario 2026-10-05) y las de
  // `t.enddate IS NULL` entran tambien: son las que no se pueden fechar, y sin ellas la
  // evidencia de cierre volveria a faltar justo en las OTs que NetSuite cerro sin fecha.
  //
  // TOPE PROPIO y no compartido con las abiertas: si compartieran, un trimestre con muchas
  // cerradas se comería el lugar de las abiertas, que son las que la pagina necesita para
  // planificar. `ORDER BY t.enddate DESC NULLS LAST, t.tranid` para que, si hay que
  // recortar, se pierdan las viejas y no las recientes.
  //
  // MEDIDO 2026-12-08 (usuario, OT 3583): EL TOPE DE 300 YA ESTABA RECORTANDO LA VENTANA.
  // `work_orders` tenia exactamente 300 cerradas y la mas vieja incluida vencia el 2026-11-03,
  // mientras la 3583 vencio el 2026-10-02 (dentro de los 90 dias). La fila no llegaba al
  // espejo, `confirmWorkOrderClosures` contestaba found:false y la app no podia probar el
  // cierre: la OT quedaba en `selected_ots`, sin ficha, frenando "Generar plan" para siempre.
  // 1000 cubre la ventana completa sin acercarse al limite de filas de SuiteQL (5000).
  //
  // NO SE PUEDO VERIFICAR DESDE EL REPO: la aritmetica `SYSDATE - 90` y el `NULLS LAST` /
  // `FETCH NEXT` de SuiteQL no se pueden correr desde aca. Por eso la consulta de cerradas
  // va en su propio `try/catch` y su fallo degrada la accion a "solo abiertas" CON AVISO,
  // en vez de tumbar la accion entera: si `workorders_` fallara completo, la ingesta
  // vaciaria `work_orders` entera (RULE-SUP-048).
  const DIAS_OT_CERRADAS = 90;
  const MAX_OT_CERRADAS = 1000;
  // `revision_bom` ES LA REVISION QUE IMPRIME LA HOJA DE INSPECCION (celda REV). Sale de
  // `billofmaterialsrevision`, o sea del BOM/enrutamiento de la OT en NetSuite, que siempre
  // viene como "<nombre del BOM> REV <letra>": la OT 2752 trae "CCA 519 C REV C" y la hoja
  // tiene que imprimir C. NO es `work_orders.revision`, que es el contador de guardado del
  // plan (lo escribe el navegador, ver MAPPING_GAPS.work_orders del lector). Se guarda ya
  // recortada a la letra (revisionDesdeBom_) para que la columna diga una revision y no un
  // nombre, igual que hace el RESTlet 2244 con el mismo campo.
  const COLUMNAS_WORKORDERS = [
    'wo_internal_id', 'ot', 'articulo', 'descripcion', 'cantidad', 'estatus', 'cliente', 'fecha_vencimiento',
    'cant_ensamblada', 'cant_pendiente', 'revision_bom'
  ];

  function workorders_() {
    const abiertas = runSuiteQL_(sqlWorkordersAbiertas_());
    let cerradas = [];
    let aviso = null;
    try {
      cerradas = runSuiteQL_(sqlWorkordersCerradas_());
    } catch (error) {
      aviso = 'No se pudieron leer las OTs CERRADAS (' + (error && error.message ? error.message : String(error)) +
        '): se trajo solo las abiertas';
    }
    const rows = abiertas.concat(cerradas).map(filaWorkOrder_);
    const avisosEnsamblada = [];
    enriquecerEnsamblada_(rows, avisosEnsamblada);
    const salida = {
      ok: true,
      headers: COLUMNAS_WORKORDERS,
      rows: rows,
      totalRows: rows.length,
      // Lo que la ingesta no lee, pero dice que paso. `cerradas.incluidas` es la cifra que
      // dice si la ventana esta trayendo lo que debe.
      cerradas: { incluidas: cerradas.length, dias: DIAS_OT_CERRADAS, tope: MAX_OT_CERRADAS }
    };
    if (aviso) salida.aviso = aviso;
    if (avisosEnsamblada.length) {
      salida.aviso = (salida.aviso ? salida.aviso + ' | ' : '') + avisosEnsamblada.join(' | ');
    }
    return salida;
  }

  // ===========================================================================
  // 1764 — CANTIDAD ENSAMBLADA: LA COLUMNA QUE EL ESPEJO NUNCA LLENO
  // ===========================================================================
  //
  // MEDIDO 2026-10-25, EN VIVO CONTRA EL 2244 DESPLEGADO: la OT 3764 (cerrada, plan del
  // 19/10) tiene cantidad 10 y `record:built` 10; la 3789, 15 y 5; la 3786, 5 y 0. NetSuite
  // SI tiene el dato. Y MEDIDO 2026-10-05 en Supabase: `work_orders.cant_ensamblada` esta en
  // 0 en las 213 filas y `cant_pendiente` es igual a `cantidad`, porque este lector nunca
  // emitio esas dos columnas: el DDL las crea `not null default 0` y nadie las llena.
  //
  // LO QUE EL USUARIO VE POR ESO: el reporte de Liberacion y la hoja de inspeccion leen
  // `work_orders.cant_ensamblada` (`supabase-bridge-replacement.js:317`,
  // `inspection-core.js:497`), asi que la columna Ensamblado sale 0 en TODAS las OTs, en
  // Borrador y en plan guardado, aunque NetSuite diga 10.
  //
  // DE DONDE SALE EL DATO: de la ULTIMA operacion de la OT — la de `operationsequence` mas
  // alto — y de su `completedquantity`. No se lee del record porque `record.load` cuesta 10
  // unidades de gobierno por OT y una corrida trae 491: 4910 contra las 1000 de la ejecucion
  // (el 2244 lo hace de a UNA OT porque es una hoja, no un espejo).
  //
  // MEDIDO EN VIVO 2026-10-25, contra `record:built` del 2244 desplegado —la fuente de verdad
  // de NetSuite— en 60 OTs al azar entre abiertas y cerradas: coinciden las 60. La muestra
  // incluye parciales (3789: 5 de 15; 3563: 9 de 16), sobreproduccion (3338: 55 de 50; 3835:
  // 37 de 35), ceros con operaciones terminadas (3560, 3481, 3930: 0) y OTs sin empezar.
  //
  // POR QUE NO SE SUMA LA TRANSACCION `Build`. Es lo que NetSuite llama `built` en teoria,
  // pero en esta cuenta no se puede leer: `transaction.createdfrom` responde 500 (el generico
  // "Error inesperado de SuiteScript") y `transactionline.createdfrom` no devuelve filas
  // (medido 2026-10-25 contra este mismo 2246 desplegado). Dos consultas fallidas por corrida
  // solo ensuciaban el aviso de la ingesta; se sacaron.
  //
  // POR QUE NO `MAX(completedquantity)`. MEDIDO: miente en 6 de 60 OTs y siempre por arriba
  // (2151: 200 contra 0; 3563: 25 contra 9; 3254: 15 contra 0), porque toma la operacion mas
  // productiva y no la final. La ultima es ademas la que el 2244 usa como respaldo
  // (`operaciones:ultima`), asi que el espejo y la hoja dicen lo mismo.
  //
  // NO SE ACOTA A LA CANTIDAD DE LA OT. `record:built` puede pasarse (3338: 55 de 50) y esa es
  // la verdad de NetSuite; el pendiente se calcula con `Math.max(0, ...)`, asi que no queda
  // negativo.
  //
  // POR QUE VA APARTE Y NO COMO UNA COLUMNA MAS DEL SELECT PRINCIPAL. Si esta consulta no
  // parsea en la cuenta (el nombre de una columna cambia de version a version), el SELECT
  // principal no se toca: `work_orders` se escribe como hoy y solo falta el ensamblado. Si
  // fuera una columna mas del SELECT principal, un 400 tumbaria la accion entera y la ingesta
  // VACIARIA la tabla (RULE-SUP-048).
  function enriquecerEnsamblada_(filas, avisos) {
    const ids = filas
      .map(function (fila) { return String(fila.wo_internal_id || '').trim(); })
      .filter(function (id) { return /^\d+$/.test(id); });
    if (!ids.length) return;

    const porOt = {};
    try {
      // En tandas de 100: una OT trae hasta ~22 operaciones y SuiteQL corta en 5000 filas;
      // 100 x 22 entra con margen, 200 no.
      for (let desde = 0; desde < ids.length; desde += 100) {
        const tanda = ids.slice(desde, desde + 100);
        const resultado = runSuiteQL_(sqlEnsambladaPorOperacion_(tanda)) || [];
        for (const fila of resultado) {
          const id = String(fila.wo_internal_id == null ? '' : fila.wo_internal_id).trim();
          if (!id) continue;
          const secuencia = Number(fila.secuencia) || 0;
          const opId = Number(fila.op_id) || 0;
          const valor = Math.max(0, Number(fila.cant_ensamblada) || 0);
          const previa = porOt[id];
          // La ultima operacion: el `operationsequence` mas alto y, si empatan, el id mas alto.
          // Es el MISMO desempate que el 2244, que ordena por `operationsequence, id` y toma
          // el ultimo elemento.
          if (!previa || secuencia > previa.secuencia || (secuencia === previa.secuencia && opId > previa.opId)) {
            porOt[id] = { secuencia: secuencia, opId: opId, valor: valor };
          }
        }
      }
    } catch (error) {
      avisos.push('cantidad ensamblada fallo (' +
        String((error && error.message) || error).slice(0, 80) + '): se escribe 0');
      return;
    }
    // Cero filas para 491 OTs no es "ninguna se ensamblo": es que la consulta no sirve. Se
    // dice, y se dejan las columnas en 0/0 para que el lector aplique su regla de "nadie las
    // escribio" (pendiente = cantidad) en vez de publicar un ensamblado inventado.
    if (!Object.keys(porOt).length) {
      avisos.push('cantidad ensamblada: la consulta no devolvio filas (se escribe 0)');
      return;
    }

    // Con la fuente leida, TODA fila queda con su ensamblada: una OT que no aparece en el
    // resultado es una OT sin operaciones, o sea 0 ensamblado y el pendiente entero. Dejarla
    // en 0/0 la mandaria a la regla del lector ("nadie las escribio"), que da el mismo
    // pendiente pero deja el ensamblado sin declarar.
    for (const fila of filas) {
      const id = String(fila.wo_internal_id || '').trim();
      const hallada = porOt[id];
      const ensamblada = hallada ? hallada.valor : 0;
      const cantidad = Number(fila.cantidad) || 0;
      fila.cant_ensamblada = ensamblada;
      fila.cant_pendiente = Math.max(0, cantidad - ensamblada);
    }
  }

  function sqlEnsambladaPorOperacion_(ids) {
    return [
      'SELECT mot.workorder AS wo_internal_id,',
      '  mot.operationsequence AS secuencia,',
      '  mot.id AS op_id,',
      '  NVL(mot.completedquantity, 0) AS cant_ensamblada',
      'FROM manufacturingoperationtask mot',
      'WHERE mot.workorder IN (' + ids.join(',') + ')',
      'ORDER BY mot.workorder, mot.operationsequence, mot.id'
    ].join('\n');
  }

  // "CCA 519 C REV C" -> "C". MISMA REGLA que `parseRevisionFromBom` del RESTlet 2244
  // (netsuite-restlet-wo-inspeccion.js): si el texto no trae "REV <algo>", no hay revision
  // que imprimir y la columna queda vacia; la hoja cae entonces a su valor por omision "A",
  // que es lo que imprimia hasta hoy.
  function revisionDesdeBom_(value) {
    const match = String(value || '').trim().match(/\bREV\s+(\S+)/i);
    return match ? String(match[1] || '').trim() : '';
  }

  function filaWorkOrder_(r) {
    return {
      wo_internal_id: String(r.wo_internal_id || ''),
      ot: String(r.ot || ''),
      articulo: String(r.articulo || ''),
      descripcion: String(r.descripcion || ''),
      cantidad: Number(r.cantidad) || 0,
      estatus: String(r.estatus || ''),
      cliente: String(r.cliente || ''),
      revision_bom: revisionDesdeBom_(r.bomrevision),
      fecha_vencimiento: isoFecha_(r.fecha_vencimiento),
      // Las llena `enriquecerEnsamblada_`; si esa consulta no corre quedan en 0, que es lo
      // que Supabase tiene hoy. No se inventa el pendiente: se deja que `mapWorkOrders` del
      // lector aplique su regla de "las dos en cero = nadie las escribio".
      cant_ensamblada: Number(r.cant_ensamblada) || 0,
      cant_pendiente: Number(r.cant_pendiente) || 0
    };
  }

  function sqlWorkordersAbiertas_() {
    return [
      'SELECT DISTINCT',
      '  t.id AS wo_internal_id,',
      '  t.tranid AS ot,',
      '  BUILTIN.DF(tl.item) AS articulo,',
      // La descripcion real del producto vive en item.description (279/282 OTs abiertas
      // la tienen; purchasedescription solo 2, medido 2026-09-29). Antes solo se leia
      // purchasedescription y casi siempre caia al displayname (= el codigo, incorrecto).
      '  COALESCE(i.description, i.purchasedescription, i.displayname, i.itemid) AS descripcion,',
      '  ABS(NVL(tl.quantity, 0)) AS cantidad,',
      '  BUILTIN.DF(t.status) AS estatus,',
      '  BUILTIN.DF(t.entity) AS cliente,',
      // La revision del BOM/enrutamiento ("CCA 519 C REV C"): la celda REV de la hoja de
      // inspeccion. Ver COLUMNAS_WORKORDERS para por que no se usa work_orders.revision.
      '  BUILTIN.DF(t.billofmaterialsrevision) AS bomrevision,',
      '  t.enddate AS fecha_vencimiento',
      'FROM transaction t',
      "JOIN transactionline tl ON tl.transaction = t.id AND tl.mainline = 'T'",
      'LEFT JOIN item i ON i.id = tl.item',
      "WHERE t.type = 'WorkOrd'",
      // Estas tres palabras son las que hacen "abierta" y las MISMAS tres son las que
      // arman la consulta de cerradas: los dos conjuntos son disjuntos por construccion, y
      // por eso una OT no puede aparecer dos veces en el espejo.
      "  AND UPPER(BUILTIN.DF(t.status)) NOT LIKE '%CERRAD%'",
      "  AND UPPER(BUILTIN.DF(t.status)) NOT LIKE '%CLOSED%'",
      "  AND UPPER(BUILTIN.DF(t.status)) NOT LIKE '%COMPLET%'",
      // Solo la planta 1 (Planta MM del Llano). La ubicacion de la OT vive en la linea
      // mainline (transactionline.location); 74 de 282 OTs abiertas son de la planta 2
      // (V.Guerrero) y el app solo trabaja la 1 (decision del usuario 2026-09-29).
      '  AND tl.location = 1',
      'ORDER BY t.tranid'
    ].join('\n');
  }

  function sqlWorkordersCerradas_() {
    return [
      'SELECT DISTINCT',
      '  t.id AS wo_internal_id,',
      '  t.tranid AS ot,',
      '  BUILTIN.DF(tl.item) AS articulo,',
      '  COALESCE(i.description, i.purchasedescription, i.displayname, i.itemid) AS descripcion,',
      '  ABS(NVL(tl.quantity, 0)) AS cantidad,',
      '  BUILTIN.DF(t.status) AS estatus,',
      '  BUILTIN.DF(t.entity) AS cliente,',
      // La revision del BOM/enrutamiento ("CCA 519 C REV C"): la celda REV de la hoja de
      // inspeccion. Ver COLUMNAS_WORKORDERS para por que no se usa work_orders.revision.
      '  BUILTIN.DF(t.billofmaterialsrevision) AS bomrevision,',
      '  t.enddate AS fecha_vencimiento',
      'FROM transaction t',
      "JOIN transactionline tl ON tl.transaction = t.id AND tl.mainline = 'T'",
      'LEFT JOIN item i ON i.id = tl.item',
      "WHERE t.type = 'WorkOrd'",
      "  AND (UPPER(BUILTIN.DF(t.status)) LIKE '%CERRAD%'",
      "       OR UPPER(BUILTIN.DF(t.status)) LIKE '%CLOSED%'",
      "       OR UPPER(BUILTIN.DF(t.status)) LIKE '%COMPLET%')",
      // Misma planta que las abiertas: el app trabaja la 1, y una OT de la planta 2 no
      // entra ni como abierta ni como cerrada.
      '  AND tl.location = 1',
      '  AND (t.enddate IS NULL OR t.enddate >= SYSDATE - ' + DIAS_OT_CERRADAS + ')',
      'ORDER BY t.enddate DESC NULLS LAST, t.tranid',
      'FETCH NEXT ' + MAX_OT_CERRADAS + ' ROWS ONLY'
    ].join('\n');
  }

  // ===========================================================================
  // 1762 — WO_OPERACIONES: SuiteQL en manufacturingoperationtask
  // ===========================================================================
  function operaciones_() {
    // Replica EXACTO el payload del sync original verificado (netsuite-restlet-supabase-sync.js
    // leerOperaciones): las columnas son las de la tabla `operations` desplegada (medido con
    // information_schema el 2026-09-28): operation_id='ns-<mot.id>' es la UNIQUE; `ct` es el id
    // interno del centro (mot.manufacturingworkcenter), lo que el app llama 'Centro de trabajo';
    // `descripcion` es BUILTIN.DF(mot.manufacturingworkcenter) (lo que el app llama Operacion);
    // `cant_pendiente` = inputquantity - completedquantity; `tiempo_prod` usa la MISMA formula
    // del app: runrate x pendiente, o el trabajo restante, o el estimado; `tiempo_ciclo` =
    // tiempo_prod / cant_pendiente; `estatus` traduce mot.status al vocabulario del app.
    //
    // MEDIDO 2026-10-29: este SQL llego a ser el de ENSAMBLES (WOCompl) — una mala copia del
    // commit cb99d81. Con ese SQL equivocado `operaciones` devolvia las filas de ensamble y cada
    // una se mapeaba con operation_id='ns-' (todas iguales), asi que el mirror de `operations`
    // moria en el segundo INSERT con 409 duplicate key "operations_operation_id_key" y la tabla
    // conservaba lo anterior. Restaurado a la consulta real de manufacturingoperationtask.
    const sql = [
      'SELECT',
      '  mot.id AS workorder_id,',
      '  wo.tranid AS workorder_tranid,',
      '  mot.operationsequence AS sequence,',
      '  mot.manufacturingworkcenter AS ct_id,',
      '  BUILTIN.DF(mot.manufacturingworkcenter) AS ct_nombre,',
      "  NVL(mot.title, '') AS titulo,",
      '  mot.inputquantity AS cant_total,',
      '  NVL(mot.completedquantity, 0) AS cant_realizada,',
      '  mot.setuptime AS setup_min,',
      '  NVL(mot.runrate, 0) AS runrate,',
      '  NVL(mot.remainingwork, 0) AS restante,',
      '  NVL(mot.estimatedwork, 0) AS estimado,',
      '  mot.status AS status_op,',
      "  NVL(mot.laborresources, '') AS operador,",
      "  NVL(mot.machineresources, '') AS maquina,",
      '  mot.startdatetime AS start_planned,',
      '  mot.enddate AS end_planned',
      'FROM manufacturingoperationtask mot',
      'JOIN transaction wo ON wo.id = mot.workorder',
      "WHERE wo.type = 'WorkOrd'",
      "  AND UPPER(BUILTIN.DF(wo.status)) NOT LIKE '%CERRAD%'",
      "  AND UPPER(BUILTIN.DF(wo.status)) NOT LIKE '%CLOSED%'",
      "  AND UPPER(BUILTIN.DF(wo.status)) NOT LIKE '%COMPLET%'",
      // Mismo filtro de planta que workorders_: la OT es de la planta 1 si la linea
      // mainline tiene location=1 (medido 2026-09-29: 72 OTs con operaciones son de la
      // planta 2). EXISTS evita duplicar si hubiera mas de una mainline.
      "  AND EXISTS (SELECT 1 FROM transactionline tl WHERE tl.transaction = wo.id AND tl.mainline = 'T' AND tl.location = 1)",
      'ORDER BY wo.id, mot.operationsequence, mot.id'
    ].join('\n');
    const rows = runSuiteQL_(sql);
    return {
      ok: true,
      headers: ['operation_id', 'ot', 'secuencia', 'ct', 'descripcion', 'operador', 'maquina', 'cant_total', 'cant_pendiente', 'tiempo_ciclo', 'tiempo_setup', 'tiempo_prod', 'fecha_inicio', 'fecha_fin', 'tipo_insercion', 'estatus', 'locked', 'auto_frozen', 'subcontract_type', 'subcontract_days'],
      rows: rows.map(r => {
        const cantTotal = Math.abs(Number(r.cant_total) || 0);
        const realizada = Math.abs(Number(r.cant_realizada) || 0);
        const pendiente = Math.max(0, cantTotal - realizada);
        const tasa = Math.max(0, Number(r.runrate) || 0);
        const restante = Math.max(0, Number(r.restante) || 0);
        const estimado = Math.max(0, Number(r.estimado) || 0);
        const produccion = pendiente > 0 && tasa > 0 ? Math.round(tasa * pendiente * 100) / 100 : (restante || estimado || 0);
        return {
          operation_id: 'ns-' + String(r.workorder_id || ''),
          ot: String(r.workorder_tranid || ''),
          secuencia: Math.round(Number(r.sequence) || 0),
          ct: extraerCt_(r.ct_nombre, r.ct_id),
          descripcion: String(r.ct_nombre || '') || String(r.titulo || ''),
          operador: String(r.operador || ''),
          maquina: String(r.maquina || ''),
          cant_total: Math.round(cantTotal),
          cant_pendiente: Math.round(pendiente),
          tiempo_ciclo: pendiente > 0 && produccion > 0 ? Math.round((produccion / pendiente) * 100) / 100 : 0,
          tiempo_setup: Math.max(0, Number(r.setup_min) || 0),
          tiempo_prod: produccion,
          fecha_inicio: isoFechaHora_(r.start_planned),
          fecha_fin: isoFechaHora_(r.end_planned),
          tipo_insercion: 'OPERACION',
          estatus: traducirEstado_(r.status_op),
          locked: false,
          auto_frozen: false,
          // NetSuite no trae el tipo/dias de subcontrato de la app: son decision de planeacion
          // (RULE-MAT-005, RULE-SUBC-001). No se inventan.
          subcontract_type: '',
          subcontract_days: 0
        };
      }),
      totalRows: rows.length
    };
  }

  // ===========================================================================
  // 1763 — WO_MATERIALES: SuiteQL en transactionline (componentes de BOM)
  // ===========================================================================
  function materiales_() {
    const sql = [
      'SELECT DISTINCT',
      '  wo.id AS wo_internal_id,',
      '  wo.tranid AS ot,',
      '  mainline_item.item AS ensamble_id,',
      '  BUILTIN.DF(mainline_item.item) AS ensamble,',
      '  comp.id AS line_id,',
      '  comp.item AS componente_id,',
      '  BUILTIN.DF(comp.item) AS componente,',
      '  COALESCE(ci.description, ci.purchasedescription, ci.displayname) AS descripcion,',
      '  BUILTIN.DF(comp.units) AS unidad,',
      // requerido/emitido/pendiente se dejan FRACCIONARIOS, sin Math.round. MEDIDO
      // 2026-10-04 (RULE-SUP-046): las cantidades de BOM son cantidad_por_unidad del
      // ensamble (0.127, 0.49742, 3.8). El Math.round que habia en el mapping cerro a 0
      // a todas las <0.5, y la hoja (que exige requerido>0 o pendiente>0) oculto las 50
      // OTs. pendiente usa la MISMA formula del lector viejo 2244 (netsuite-restlet-wo-
      // inspeccion.js:363-366), max(0, requerido - emitido), para que la celda
      // "Tubo/pzas" (required = max(0,pendiente)) muestre el numero de antes de la
      // migracion a Supabase. Sin esta columna la ingesta la dejaba en 0 por defecto.
      '  ABS(NVL(comp.quantity, 0)) AS requerido,',
      '  ABS(NVL(comp.quantityshiprecv, 0)) AS emitido,',
      '  CASE WHEN ABS(NVL(comp.quantity, 0)) - ABS(NVL(comp.quantityshiprecv, 0)) < 0 THEN 0',
      '       ELSE ABS(NVL(comp.quantity, 0)) - ABS(NVL(comp.quantityshiprecv, 0)) END AS pendiente',
      'FROM transaction wo',
      "JOIN transactionline mainline_item ON mainline_item.transaction = wo.id AND mainline_item.mainline = 'T'",
      "JOIN transactionline comp ON comp.transaction = wo.id AND comp.mainline = 'F' AND comp.item IS NOT NULL",
      'LEFT JOIN item ci ON ci.id = comp.item',
      "WHERE wo.type = 'WorkOrd'",
      "  AND UPPER(BUILTIN.DF(wo.status)) NOT LIKE '%CERRAD%'",
      "  AND UPPER(BUILTIN.DF(wo.status)) NOT LIKE '%CLOSED%'",
      "  AND UPPER(BUILTIN.DF(wo.status)) NOT LIKE '%COMPLET%'",
      '  AND ABS(NVL(comp.quantity, 0)) > 0',
      // El item dummy "Costo 0 manufactura" es un componente de costo, no un material
      // real: se excluye para que no ensucie BOMs (medido 2026-09-29: 1930 de 2376
      // filas de materials eran ese componente, en 230 OTs).
      "  AND UPPER(BUILTIN.DF(comp.item)) <> 'COSTO 0 MANUFACTURA'",
      // Mismo filtro de planta que workorders_: la ubicacion de la OT vive en la
      // mainline (decision del usuario 2026-09-29: solo planta 1).
      '  AND mainline_item.location = 1',
      'ORDER BY wo.tranid, comp.id'
    ].join('\n');
    const rows = runSuiteQL_(sql);
    return {
      ok: true,
      headers: ['wo_internal_id', 'ot', 'ensamble_id', 'ensamble', 'line_id', 'componente_id', 'componente', 'descripcion', 'unidad', 'requerido', 'emitido', 'pendiente'],
      rows: rows.map(r => ({
        wo_internal_id: String(r.wo_internal_id || ''),
        ot: String(r.ot || ''),
        ensamble: String(r.ensamble || ''),
        line_id: String(r.line_id || ''),
        componente_id: String(r.componente_id || ''),
        componente: String(r.componente || ''),
        descripcion: String(r.descripcion || ''),
        unidad: String(r.unidad || ''),
        requerido: Number(r.requerido) || 0,
        emitido: Number(r.emitido) || 0,
        pendiente: Number(r.pendiente) || 0
      })),
      totalRows: rows.length
    };
  }

  // ===========================================================================
  // ENSAMBLES_OT — eventos de ensamblado reales (WOCompl, RULE-SUP-078)
  // ---------------------------------------------------------------------------
  // MEDIDO 2026-10-27: la transaccion de completacion es WOCompl (no WipBuild);
  // la fila de ensamble lleva createdfrom en transactionline, NO en cabecera
  // (cabecera responde 500 con createdfrom; linea responde 200).
  // El item, cantidad, ubicacion y creado de OT vienen de la linea mainline.
  // ---------------------------------------------------------------------------
  function ensambles_() {
    const sql = [
      'SELECT',
      '  tr.id AS build_id,',
      '  tr.tranid AS build_tranid,',
      '  tr.trandate AS fecha,',
      '  tl.createdfrom AS wo_internal_id,',
      '  wo.tranid AS ot,',
      '  i.itemid AS articulo,',
      '  i.description AS descripcion,',
      '  tl.quantity AS cantidad,',
      '  tl.location AS ubicacion',
      'FROM transaction tr',
      'JOIN transactionline tl ON tl.transaction = tr.id AND tl.mainline = \'T\'',
      'LEFT JOIN workorder wo ON wo.id = tl.createdfrom',
      'LEFT JOIN item i ON i.id = tl.item',
      "WHERE tr.type = 'WOCompl'",
      '  AND tr.trandate >= (SYSDATE - 60)',
      '  AND tl.location = 1',
      'ORDER BY tr.trandate DESC, tr.id DESC'
    ].join('\n');
    const rows = runSuiteQL_(sql);
    return {
      ok: true,
      headers: ['build_id', 'build_tranid', 'fecha', 'wo_internal_id', 'ot', 'articulo', 'descripcion', 'cantidad', 'ubicacion'],
      rows: rows.map(r => ({
        build_id: String(r.build_id || ''),
        build_tranid: String(r.build_tranid || ''),
        fecha: isoFecha_(r.fecha),
        wo_internal_id: String(r.wo_internal_id || ''),
        ot: String(r.ot || ''),
        articulo: String(r.articulo || ''),
        descripcion: String(r.descripcion || ''),
        cantidad: Number(r.cantidad) || 0,
        ubicacion: Number(r.ubicacion) || 0
      })),
      totalRows: rows.length
    };
  }
  // ===========================================================================
  // 1765 — INV_PLANTAS: items con cantidades por ubicacion
  // ===========================================================================
  function items_() {
    const sql = [
      'SELECT',
      '  i.id AS item_id,',
      '  i.itemid AS codigo,',
      '  i.itemtype AS tipo,',
      '  COALESCE(i.description, i.purchasedescription, i.displayname, i.itemid) AS descripcion,',
      '  i.isinactive AS inactivo,',
      '  i.lastmodifieddate AS ultima_modificacion',
      'FROM item i',
      "WHERE i.itemtype IN ('InvtPart', 'Assembly', 'NonInvtPart', 'Service', 'OthCharge', 'Kit')",
      'ORDER BY i.itemid'
    ].join('\n');
    const rows = runSuiteQL_(sql);
    return {
      ok: true,
      headers: ['item_id', 'codigo', 'tipo', 'descripcion', 'inactivo', 'ultima_modificacion'],
      rows: rows.map(r => ({
        codigo: String(r.codigo || ''),
        tipo: String(r.tipo || ''),
        descripcion: String(r.descripcion || ''),
        inactivo: r.inactivo === 'T',
        ultima_modificacion: isoFecha_(r.ultima_modificacion)
      })),
      totalRows: rows.length
    };
  }

  // ===========================================================================
  // Centros de trabajo — SuiteQL directo a entitygroup
  // ===========================================================================
  function centros_() {
    const sql = [
      'SELECT',
      '  eg.id AS id,',
      '  eg.groupname AS nombre,',
      '  eg.isinactive AS isinactive',
      'FROM entitygroup eg',
      "WHERE eg.ismanufacturingworkcenter = 'T'",
      'ORDER BY eg.groupname'
    ].join('\n');
    const rows = runSuiteQL_(sql);
    return {
      ok: true,
      headers: ['id', 'nombre', 'isinactive'],
      rows: rows.map(r => ({
        nombre: String(r.nombre || ''),
        activa: r.isinactive !== 'T'
      })),
      totalRows: rows.length
    };
  }

  // ===========================================================================
  // Inventario — SuiteQL en aggregateitemlocation
  // ===========================================================================
  function inventario_() {
    const sql = [
      'SELECT',
      '  BUILTIN.DF(ail.item) AS item,',
      '  BUILTIN.DF(ail.location) AS ubicacion,',
      '  ail.quantityavailable AS disponible,',
      '  ail.quantityonhand AS fisico,',
      '  ail.quantitycommitted AS comprometido,',
      '  ail.quantityintransit AS en_transito',
      'FROM aggregateitemlocation ail',
      // Misma decision de planta que workorders/operaciones/materiales (RULE-SUP-013):
      // solo la ubicacion 1 (Planta MM del Llano). MEDIDO 2026-09-29 con
      // .openchamber/diag-inventario-ubicacion.mjs sobre estos SQL: 1948 filas
      // crudas -> 1933 pares item/ubicacion, y todas de "Planta MM del Llano".
      // Sin este WHERE, el RESTlet desplegado en NetSuite devuelve las demas
      // plantas y Supabase quedo con 2401 filas.
      "WHERE ail.location = 1",
      'ORDER BY ail.item, ail.location'
    ].join('\n');
    const rows = runSuiteQL_(sql);
    return {
      ok: true,
      headers: ['item', 'ubicacion', 'disponible', 'fisico', 'comprometido', 'en_transito'],
      rows: rows.map(r => ({
        item: String(r.item || ''),
        ubicacion: String(r.ubicacion || ''),
        disponible: Number(r.disponible) || 0,
        fisico: Number(r.fisico) || 0,
        comprometido: Number(r.comprometido) || 0,
        en_transito: Number(r.en_transito) || 0
      })),
      totalRows: rows.length
    };
  }

  // ===========================================================================
  // 1767 — SO_EXPORT: sales orders con lineas (item, cantidad, precio, unidad)
  // MEDIDO 2026-10-31 (HALLAZGO CRITICO 1): sales_orders.lineas estaba VACIA []
  // porque el SQL no traia transactionline. El report Faltantes NO puede saber
  // qué artículo pide cada OV sin esto. El RESTlet debe redeployarse en NetSuite
  // y luego re-ingestarse (fuera de CI). Se deja verificación con SELECT folio,lineas.
  // ===========================================================================
  function ordenesVenta_() {
    const sql = [
      'SELECT',
      '  t.id AS internalid,',
      '  t.trandate AS fecha_captura,',
      '  t.tranid AS orden,',
      '  BUILTIN.DF(t.entity) AS clave_cliente,',
      '  BUILTIN.DF(t.entity) AS nombre_cliente,',
      '  t.shipdate AS fecha_embarque,',
      '  t.memo AS comentarios,',
      '  t.foreigntotal AS monto_pendiente_facturar',
      'FROM transaction t',
      "WHERE t.type = 'SalesOrd'",
      "  AND UPPER(BUILTIN.DF(t.status)) NOT LIKE '%CERRAD%'",
      "  AND UPPER(BUILTIN.DF(t.status)) NOT LIKE '%CLOSED%'",
      "  AND UPPER(BUILTIN.DF(t.status)) NOT LIKE '%FACTURAD%'",
      'ORDER BY t.tranid'
    ].join('\n');
    const ordersRows = runSuiteQL_(sql);

    // Lineas de orden de venta: transactionline tipo SalesOrd
    const sqlLineas = [
      'SELECT',
      '  tl.transaction AS orden_internal_id,',
      '  BUILTIN.DF(tl.item) AS item,',
      '  ABS(NVL(tl.quantity, 0)) AS cantidad,',
      '  GREATEST(0, ABS(NVL(tl.quantity, 0)) - ABS(NVL(tl.quantityshiprecv, 0))) AS pendiente,',
      '  tl.rate AS precio,',
      '  BUILTIN.DF(tl.units) AS unidad',
      'FROM transactionline tl',
      "WHERE tl.transaction IN (SELECT id FROM transaction WHERE type = 'SalesOrd' AND UPPER(BUILTIN.DF(status)) NOT LIKE '%CERRAD%' AND UPPER(BUILTIN.DF(status)) NOT LIKE '%CLOSED%' AND UPPER(BUILTIN.DF(status)) NOT LIKE '%FACTURAD%')",
      "  AND tl.item IS NOT NULL",
      'ORDER BY tl.transaction, tl.id'
    ].join('\n');
    const lineasRaw = runSuiteQL_(sqlLineas) || [];

    // Agrupar lineas por orden (folio)
    const grupoLineas = {};
    for (const l of lineasRaw) {
      const id = String(l.orden_internal_id || '').trim();
      if (!id) continue;
      if (!grupoLineas[id]) grupoLineas[id] = [];
      grupoLineas[id].push({
        item: String(l.item || ''),
        cantidad: Number(l.cantidad) || 0,
        pendiente: Number(l.pendiente) || 0,
        precio: Number(l.precio) || 0,
        unidad: String(l.unidad || '')
      });
    }

    const rows = ordersRows.map(function (r) {
      const id = String(r.internalid || '').trim();
      return {
        sales_order_id: String(r.internalid || ''),
        fecha: isoFecha_(r.fecha_captura),
        folio: String(r.orden || ''),
        cliente: String(r.nombre_cliente || ''),
        cliente_id: 0,
        estatus: '',
        aprobacion: '',
        total: Number(r.monto_pendiente_facturar) || 0,
        moneda: 1,
        memo: String(r.comentarios || ''),
        lineas: (grupoLineas[id] || [])
      };
    });
    return {
      ok: true,
      headers: ['internalid', 'fecha_captura', 'orden', 'clave_cliente', 'nombre_cliente', 'fecha_embarque', 'comentarios', 'monto_pendiente_facturar', 'lineas'],
      rows: rows,
      totalRows: rows.length,
      _v: 'da3aedd+p',
      nota: 'lineas incluidas (ver HALLAZGO CRITICO 1; redeploy 2246 + re-ingesta requerido fuera de CI)'
    };
  }

  // ===========================================================================
  // Helpers
  // ===========================================================================

  function runSuiteQL_(sql) {
    const rs = query.runSuiteQL({ query: sql });
    return rs.asMappedResults() || [];
  }

  function fmtDate_(v) {
    if (!v) return '';
    return String(v);
  }

  function isoFecha_(crudo) {
    if (!crudo) return '';
    const s = String(crudo).trim();
    const m = s.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
    if (m) return m[3] + '-' + m[2] + '-' + m[1];
    return s;
  }

  // dd/MM/aaaa [HH:mm[:ss] [AM|PM]] -> ISO con hora en UTC (mismo criterio que isoFechaNetsuite
  // del sync original: NetSuite manda las fechas-hora sin zona).
  function isoFechaHora_(valor) {
    if (valor == null || valor === '') return null;
    const texto = String(valor).trim();
    if (!texto) return null;
    const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp]\.?[Mm]\.?)?)?$/.exec(texto);
    if (m) {
      const dia = parseInt(m[1], 10), mes = parseInt(m[2], 10), anio = parseInt(m[3], 10);
      if (mes < 1 || mes > 12 || dia < 1 || dia > 31) return texto;
      let hh = m[4] ? parseInt(m[4], 10) : 0;
      const mi = m[5] ? parseInt(m[5], 10) : 0;
      const ss = m[6] ? parseInt(m[6], 10) : 0;
      if (m[7]) {
        const am = m[7].toLowerCase().charAt(0) === 'a';
        if (hh === 12) hh = 0;
        if (!am) hh += 12;
      }
      const d = new Date(Date.UTC(anio, mes - 1, dia, hh, mi, ss));
      if (Number.isNaN(d.getTime())) return texto;
      // Date.UTC normaliza el dia 31 de un mes corto rodandolo; se avisa con el texto crudo.
      if (d.getUTCMonth() !== mes - 1 || d.getUTCDate() !== dia) return texto;
      return d.toISOString();
    }
    const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(texto);
    if (iso) {
      const d2 = new Date(Date.UTC(
        parseInt(iso[1], 10), parseInt(iso[2], 10) - 1, parseInt(iso[3], 10),
        iso[4] ? parseInt(iso[4], 10) : 0,
        iso[5] ? parseInt(iso[5], 10) : 0,
        iso[6] ? parseInt(iso[6], 10) : 0
      ));
      if (!Number.isNaN(d2.getTime())) return d2.toISOString();
    }
    return texto;
  }

  // Mismo vocabulario que el 1762/sync original (medido: solo existen NOTSTART, PROGRESS, COMPLETE).
  function traducirEstado_(valor) {
    const s = String(valor == null ? '' : valor).trim();
    if (s === 'NOTSTART') return 'No iniciado';
    if (s === 'PROGRESS' || s === 'INPROCESS') return 'En proceso';
    if (s === 'COMPLETE' || s === 'COMPLETED') return 'Completado';
    if (s === 'CLOSED') return 'Cerrado';
    return s;
  }

  // El `ct` es el id interno del centro (mot.manufacturingworkcenter); el nombre es el fallback
  // tal como hacia el sync original (extraerCt de netsuite-restlet-supabase-sync.js:522).
  function extraerCt_(nombre, idInterno) {
    const crudo = String(idInterno == null ? '' : idInterno).trim();
    if (crudo) return crudo;
    const texto = String(nombre || '').trim();
    const conPrefijo = texto.match(/(?:^|\b)CT[\s:_-]*(\d{3,})\b/i);
    if (conPrefijo) return String(conPrefijo[1]);
    const digitos = texto.match(/\b(\d{3,})\b/);
    if (digitos) return String(digitos[1]);
    return texto;
  }

  return { post };
});
