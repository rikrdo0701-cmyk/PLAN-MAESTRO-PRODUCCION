// =============================================================================
// MOTOR DEL FORECAST DE MATERIALES (funcion pura, sin DOM ni red)
// =============================================================================
// QUE HACE. Recibe el forecast capturado (cantidades por NP y mes), el BOM
// propio del forecast, el inventario de Planta MM del Llano, las OVs abiertas,
// las OTs abiertas y sus materiales pendientes, y devuelve el reporte de que
// material falta mes a mes. No lee nada por su cuenta: todo entra por
// argumento, para poder probarlo con fixtures.
//
// REGLAS (decision del usuario 2026-12-14, plan del forecast):
//
//   0. El ESCENARIO manda. Solo los NP capturados en el forecast tienen
//      demanda; las OVs de un NP que no esta en el escenario no entran (esas
//      son las de la pestana Faltantes). Con el forecast vacio, el reporte
//      queda vacio.
//   1. El forecast es un TECHO, no una suma. La demanda del mes de un NP
//      capturado es max(forecast, OV del mes). Una OV nunca se suma encima del
//      forecast: si el forecast ya la cubre, la OV no agrega demanda.
//   2. La OV se ubica por `sales_orders.fecha`. Si es anterior al horizonte cae
//      al mes 1; si es posterior, queda fuera (no es demanda de este horizonte).
//   3. Las OTs abiertas NO descuentan la demanda de los NP capturados directamente
//      (decision del usuario 2026-12-15: el forecast es un escenario hipotetico).
//      Solo los subensambles intermedios heredan y netean contra OTs abiertas.
//   4. Existencia actual(X) = inventario disponible de Planta MM del Llano. Es la
//      que cubre la demanda, FIFO mes a mes (decision del usuario 2026-12-15: el
//      reporte se lee contra la existencia, no contra el libre neto de OTs).
//      `libre` (disponible - pendiente de OTs abiertas) se conserva como dato.
//   5. La explosion es multinivel y netea en CADA nivel: un subensamble primero
//      usa su existencia actual y sus OTs, y solo lo que hay que producir se abre
//      a sus componentes. El inventario del NP terminado tambien netea.
//   6. Un ciclo o un NP sin BOM no se abre: se trata como material y se avisa.
//   7. El faltante es ACUMULADO y se arrastra: falta(m) = max(0, necAcum(m) -
//      existencia). Una necesidad de marzo que no se cubre sigue faltando en abril.
//
// Mismo patron de modulo que planner-core.js: `window.ForecastCore` en la
// pagina y `module.exports` en las pruebas.
(function initForecastCore(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.ForecastCore = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function createForecastCore() {
  "use strict";

  const MESES_CORTOS = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
  const MAX_MESES = 24;
  // Literal de la ubicacion, igual que el reporte Faltantes (app.js ~10598). Si
  // NetSuite la renombra, el inventario sale en 0; ya es asi hoy.
  const UBICACION_PLANTA = "PLANTA MM DEL LLANO";
  // Componente de costo, no material (medido: 1930 de 2376 filas de materials).
  const COMPONENTE_DUMMY = "COSTO 0 MANUFACTURA";

  function texto(valor) {
    return String(valor == null ? "" : valor).trim();
  }

  function codigo(valor) {
    return texto(valor).toUpperCase();
  }

  function numero(valor) {
    const n = Number(valor);
    return Number.isFinite(n) ? n : 0;
  }

  function noNegativo(valor) {
    return Math.max(0, numero(valor));
  }

  function dosDigitos(n) {
    return n < 10 ? "0" + n : String(n);
  }

  /** Primer dia del mes de `valor`, o null si no se reconoce. */
  function normalizarMesInicio(valor) {
    if (valor instanceof Date && !Number.isNaN(valor.getTime())) {
      return new Date(Date.UTC(valor.getUTCFullYear(), valor.getUTCMonth(), 1));
    }
    const s = texto(valor);
    const iso = /^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?/.exec(s);
    if (iso) {
      const anio = Number(iso[1]);
      const mes = Number(iso[2]);
      if (mes >= 1 && mes <= 12) return new Date(Date.UTC(anio, mes - 1, 1));
    }
    const dmy = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(s);
    if (dmy) {
      const dia = Number(dmy[1]);
      const mes = Number(dmy[2]);
      const anio = Number(dmy[3]);
      if (mes >= 1 && mes <= 12 && dia >= 1 && dia <= 31) return new Date(Date.UTC(anio, mes - 1, 1));
    }
    return null;
  }

  /**
   * Los meses consecutivos del horizonte, con su clave `aaaa-mm`, su etiqueta
   * corta (`ene-27`) y su fecha de dia 1. `meses` se acota a 1..24, que es el
   * mismo rango del check de `forecasts.meses` en la base.
   */
  function construirHorizonte(mesInicio, meses) {
    const inicio = normalizarMesInicio(mesInicio);
    if (!inicio) throw new Error("mesInicio invalido: " + texto(mesInicio));
    const total = Math.max(1, Math.min(MAX_MESES, Math.trunc(numero(meses)) || 12));
    const salida = [];
    for (let i = 0; i < total; i++) {
      const fecha = new Date(Date.UTC(inicio.getUTCFullYear(), inicio.getUTCMonth() + i, 1));
      const anio = fecha.getUTCFullYear();
      const mes = fecha.getUTCMonth() + 1;
      salida.push({
        clave: anio + "-" + dosDigitos(mes),
        etiqueta: MESES_CORTOS[mes - 1] + "-" + String(anio).slice(-2),
        fecha: anio + "-" + dosDigitos(mes) + "-01",
        anio: anio,
        mes: mes,
      });
    }
    return salida;
  }

  /** Clave `aaaa-mm` de una fecha (ISO, dd/mm/aaaa o Date). "" si no se reconoce. */
  function claveDeFecha(valor) {
    if (valor instanceof Date && !Number.isNaN(valor.getTime())) {
      return valor.getUTCFullYear() + "-" + dosDigitos(valor.getUTCMonth() + 1);
    }
    const s = texto(valor);
    const iso = /^(\d{4})-(\d{1,2})/.exec(s);
    if (iso) return iso[1] + "-" + dosDigitos(Number(iso[2]));
    const dmy = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(s);
    if (dmy) return dmy[3] + "-" + dosDigitos(Number(dmy[2]));
    return "";
  }

  function mapaItems(lista) {
    const mapa = new Map();
    for (let i = 0; i < (lista || []).length; i++) {
      const it = lista[i];
      if (!it) continue;
      const clave = codigo(it.code != null ? it.code : it.codigo);
      if (!clave) continue;
      const tipo = codigo(it.type != null ? it.type : it.tipo);
      mapa.set(clave, {
        descripcion: texto(it.description != null ? it.description : it.descripcion),
        esEnsamble: it.isAssembly === true || Boolean(it.es_ensamblaje) || tipo === "ASSEMBLY",
      });
    }
    return mapa;
  }

  /** Existencia DISPONIBLE por articulo, solo de Planta MM del Llano. */
  function mapaInventario(lista) {
    const mapa = new Map();
    for (let i = 0; i < (lista || []).length; i++) {
      const fila = lista[i];
      if (!fila) continue;
      const ubicacion = codigo(fila.location != null ? fila.location : fila.ubicacion);
      if (ubicacion !== UBICACION_PLANTA) continue;
      const item = codigo(fila.item);
      if (!item) continue;
      const disponible = fila.available != null ? numero(fila.available) : numero(fila.disponible);
      mapa.set(item, (mapa.get(item) || 0) + disponible);
    }
    return mapa;
  }

  function otCerrada(ot) {
    if (!ot) return true;
    if (typeof ot.cerrada === "boolean") return ot.cerrada;
    const estatus = codigo(ot.status != null ? ot.status : ot.estatus);
    if (!estatus) return false;
    return estatus.indexOf("CERRAD") >= 0 || estatus.indexOf("CLOSED") >= 0
      || estatus.indexOf("COMPLET") >= 0 || estatus.indexOf("CANCEL") >= 0;
  }

  // Lineas de impuesto, flete y servicio: no son articulos (app.js ~10614).
  function esLineaNoArticulo(np) {
    if (/^IVA\b/.test(np) || /\bIVA\b/.test(np)) return true;
    if (/^IMPUESTO\b/.test(np)) return true;
    if (/\bFLETE\b/.test(np) || /\bSERVICIO\b/.test(np)) return true;
    return false;
  }

  function pendienteDeLineaOV(linea) {
    const cantidad = noNegativo(linea.cantidad);
    if (linea.pendiente != null && String(linea.pendiente) !== "" && Number.isFinite(Number(linea.pendiente))) {
      return Math.abs(Number(linea.pendiente));
    }
    if (linea.enviado != null && String(linea.enviado) !== "" && Number.isFinite(Number(linea.enviado))) {
      return Math.max(0, cantidad - numero(linea.enviado));
    }
    return cantidad;
  }

  /**
   * El reporte completo. Ver el encabezado del archivo para las reglas.
   *
   * @param {object} entrada
   *   forecast      { mesInicio, meses, lineas:[{np, mes, cantidad}] }
   *   bom           filas de `forecast_bom` ({np, componente, cantidad, unidad, componente_es_ensamble})
   *   items         catalogo mapeado ({code, description, type, isAssembly}) o filas crudas
   *   inventario    filas de `inventory` ({item, location, available})
   *   ordenesVenta  filas de `sales_orders` ({date, status, lines:[{item, cantidad, enviado, pendiente}]})
   *   ordenes       filas de `work_orders` ({ot, item, quantity, builtQuantity, cerrada})
   *   materiales    filas de `materials` ({ot, component, pending})
   * @returns {{horizonte: object[], filas: object[], avisos: object[]}}
   */
  function construirReporte(entrada) {
    const datos = entrada || {};
    const pronostico = datos.forecast || {};
    const horizonte = construirHorizonte(pronostico.mesInicio, pronostico.meses);
    const totalMeses = horizonte.length;
    const indiceMes = {};
    for (let i = 0; i < totalMeses; i++) indiceMes[horizonte[i].clave] = i + 1;

    const items = mapaItems(datos.items);
    const inventario = mapaInventario(datos.inventario);
    const avisos = [];

    // --- OTs abiertas: lo que todavia producen y lo que todavia consumen ----
    const otsAbiertas = new Set();
    const otsProducen = new Map();
    const ordenes = datos.ordenes || [];
    for (let i = 0; i < ordenes.length; i++) {
      const ot = ordenes[i];
      if (!ot || otCerrada(ot)) continue;
      const folio = codigo(ot.ot);
      if (folio) otsAbiertas.add(folio);
      const np = codigo(ot.item);
      if (!np) continue;
      const pendiente = Math.max(0, numero(ot.quantity) - numero(ot.builtQuantity));
      otsProducen.set(np, (otsProducen.get(np) || 0) + pendiente);
    }
    const consumoPendiente = new Map();
    const materiales = datos.materiales || [];
    for (let i = 0; i < materiales.length; i++) {
      const fila = materiales[i];
      if (!fila) continue;
      if (!otsAbiertas.has(codigo(fila.ot))) continue;
      const componente = codigo(fila.component != null ? fila.component : fila.componente);
      if (!componente || componente === COMPONENTE_DUMMY) continue;
      consumoPendiente.set(componente, (consumoPendiente.get(componente) || 0) + noNegativo(fila.pending != null ? fila.pending : fila.pendiente));
    }

    // --- BOM maestro: una lista de hijos por NP ------------------------------
    const bomPorNp = new Map();
    const ensambleDeclarado = new Set();
    const bom = datos.bom || [];
    for (let i = 0; i < bom.length; i++) {
      const fila = bom[i];
      if (!fila) continue;
      const np = codigo(fila.np);
      const componente = codigo(fila.componente);
      const cantidad = numero(fila.cantidad);
      if (!np || !componente || componente === COMPONENTE_DUMMY || !(cantidad > 0)) continue;
      if (!bomPorNp.has(np)) bomPorNp.set(np, []);
      bomPorNp.get(np).push({ componente: componente, cantidad: cantidad, unidad: texto(fila.unidad) });
      if (fila.componente_es_ensamble === true || String(fila.componente_es_ensamble).toLowerCase() === "true") {
        ensambleDeclarado.add(componente);
      }
    }

    // --- Nodos: los que tienen demanda propia (forecast u OV) ----------------
    const nodos = new Map();
    function nodoDe(np) {
      let nodo = nodos.get(np);
      if (!nodo) {
        nodo = {
          np: np,
          forecast: new Array(totalMeses + 1).fill(0),
          ov: new Array(totalMeses + 1).fill(0),
          heredada: new Array(totalMeses + 1).fill(0),
          demanda: new Array(totalMeses + 1).fill(0),
          demandaNeta: new Array(totalMeses + 1).fill(0),
          aProducir: new Array(totalMeses + 1).fill(0),
          fuentes: [],
          unidad: "",
          disponible: 0,
          libre: 0,
        };
        for (let m = 0; m <= totalMeses; m++) nodo.fuentes.push(new Map());
        nodos.set(np, nodo);
      }
      return nodo;
    }

    // EL ESCENARIO MANDA. Este reporte contesta "que necesito para ESTE forecast",
    // no "que falta hoy": los NP con demanda son SOLO los que se capturaron en el
    // forecast. Las OVs no crean filas por su cuenta (si lo hicieran, con el
    // forecast vacio el reporte seria una copia de la pestana Faltantes); solo
    // refuerzan la demanda de un NP que ya esta en el escenario, por la regla
    // max(forecast, OV). Una OV de un NP no capturado pertenece a Faltantes.
    const npsDelForecast = new Set();
    const lineas = pronostico.lineas || [];
    for (let i = 0; i < lineas.length; i++) {
      const linea = lineas[i];
      if (!linea) continue;
      const np = codigo(linea.np);
      const mes = indiceMes[claveDeFecha(linea.mes)];
      const cantidad = numero(linea.cantidad);
      if (!np || !mes || !(cantidad > 0)) continue;
      npsDelForecast.add(np);
      const nodo = nodoDe(np);
      nodo.forecast[mes] += cantidad;
    }

    let ovFueraDeHorizonte = 0;
    const ordenesVenta = datos.ordenesVenta || [];
    for (let i = 0; i < ordenesVenta.length; i++) {
      const ov = ordenesVenta[i];
      if (!ov) continue;
      const estatus = codigo(ov.status != null ? ov.status : ov.estatus);
      if (estatus.indexOf("CERRAD") >= 0 || estatus.indexOf("CLOSED") >= 0 || estatus.indexOf("FACTURAD") >= 0) continue;
      const clave = claveDeFecha(ov.date != null ? ov.date : ov.fecha);
      let mes = indiceMes[clave] || 0;
      if (!mes && clave && clave < horizonte[0].clave) mes = 1;
      const detalle = ov.lines || [];
      for (let l = 0; l < detalle.length; l++) {
        const linea = detalle[l];
        if (!linea) continue;
        const np = codigo(linea.item);
        if (!np || esLineaNoArticulo(np)) continue;
        if (!npsDelForecast.has(np)) continue;
        const pendiente = pendienteDeLineaOV(linea);
        if (!(pendiente > 0)) continue;
        if (!mes) { ovFueraDeHorizonte++; continue; }
        nodoDe(np).ov[mes] += pendiente;
      }
    }

    // --- Nodos del BOM: los componentes sin demanda propia tambien se crean ---
    // antes del orden topologico, para que `visitar` los encuentre y `procesar`
    // los incluya. Sin esto, un NP que solo aparece como componente jamas pasa
    // por `procesarNodo` y sus arrays demandaNeta/aProducir quedan en 0, asi que
    // el reporte no lo muestra (regresion 2026-12-15).
    bomPorNp.forEach(function (_hijos, np) {
      nodoDe(np);
      for (let i = 0; i < _hijos.length; i++) nodoDe(_hijos[i].componente);
    });

    // --- Orden topologico seguro para ciclos ---------------------------------
    // Los nodos se visitan desde los que tienen demanda propia. Una arista que
    // vuelve a un ancestro (ciclo) se corta y se avisa: ni recursion infinita ni
    // un reporte mudo.
    const estado = new Map();
    const orden = [];
    const aristasRotas = new Set();
    function visitar(np) {
      const e = estado.get(np) || 0;
      if (e === 1 || e === 2) return;
      estado.set(np, 1);
      const hijos = bomPorNp.get(np) || [];
      for (let i = 0; i < hijos.length; i++) {
        const hijo = hijos[i].componente;
        if (estado.get(hijo) === 1) {
          aristasRotas.add(np + "|" + hijo);
          avisos.push({
            tipo: "ciclo",
            np: np,
            componente: hijo,
            mensaje: "El BOM tiene un ciclo: " + np + " contiene a " + hijo + " y " + hijo + " lo vuelve a contener. Esa arista se ignora.",
          });
          continue;
        }
        visitar(hijo);
      }
      estado.set(np, 2);
      orden.push(np);
    }
    nodos.forEach(function (_nodo, np) { visitar(np); });
    const procesar = orden.slice().reverse(); // padres antes que hijos

    function procesarNodo(nodo) {
      if (nodo.procesado) return;
      nodo.procesado = true;
      // 1. Demanda: heredada de los padres + techo propio (max(forecast, OV)).
      for (let m = 1; m <= totalMeses; m++) {
        const propia = Math.max(nodo.forecast[m], nodo.ov[m]);
        nodo.demanda[m] = nodo.heredada[m] + propia;
        if (propia > 0) {
          nodo.fuentes[m].set(nodo.np, (nodo.fuentes[m].get(nodo.np) || 0) + propia);
        }
      }
      // 2. Las OTs abiertas del NP cubren primero los meses mas proximos, PERO solo
      // para los NP que NO se capturaron directamente en el forecast. Un NP
      // capturado en el forecast es un escenario hipotetico: su demanda no se
      // netea contra la produccion real (decision del usuario 2026-12-15).
      if (npsDelForecast.has(nodo.np)) {
        for (let m = 1; m <= totalMeses; m++) nodo.demandaNeta[m] = nodo.demanda[m];
      } else {
        let restanteOts = otsProducen.get(nodo.np) || 0;
        for (let m = 1; m <= totalMeses; m++) {
          const cubre = Math.min(restanteOts, nodo.demanda[m]);
          restanteOts -= cubre;
          nodo.demandaNeta[m] = Math.max(0, nodo.demanda[m] - cubre);
        }
      }
      // 3. Existencia actual, FIFO mes a mes. El reporte cubre la demanda con el
      // inventario disponible; `libre` (disponible menos lo pendiente de OTs
      // abiertas) queda como dato de referencia, no como cobertura.
      const disponible = inventario.get(nodo.np) || 0;
      const consumo = consumoPendiente.get(nodo.np) || 0;
      nodo.disponible = disponible;
      nodo.libre = Math.max(0, disponible - consumo);
      let restanteExistencia = nodo.disponible;
      for (let m = 1; m <= totalMeses; m++) {
        const cubre = Math.min(restanteExistencia, nodo.demandaNeta[m]);
        restanteExistencia -= cubre;
        nodo.aProducir[m] = Math.max(0, nodo.demandaNeta[m] - cubre);
      }
      // 4. Explosion multinivel: solo lo que hay que producir se abre.
      const hijos = bomPorNp.get(nodo.np);
      if (!hijos || !hijos.length) return;
      for (let i = 0; i < hijos.length; i++) {
        const hijoBom = hijos[i];
        if (aristasRotas.has(nodo.np + "|" + hijoBom.componente)) continue;
        for (let m = 1; m <= totalMeses; m++) {
          if (!(nodo.aProducir[m] > 0)) continue;
          const cantidad = nodo.aProducir[m] * hijoBom.cantidad;
          if (!(cantidad > 0)) continue;
          const hijo = nodoDe(hijoBom.componente);
          if (!hijo.unidad) hijo.unidad = hijoBom.unidad;
          hijo.heredada[m] += cantidad;
          hijo.fuentes[m].set(nodo.np, (hijo.fuentes[m].get(nodo.np) || 0) + cantidad);
        }
      }
    }

    for (let i = 0; i < procesar.length; i++) {
      const nodo = nodos.get(procesar[i]);
      if (nodo) procesarNodo(nodo);
    }
    // Los nodos que heredaron demanda pero no pasaron por procesarNodo (no
    // estaban en procesar porque no los genero el orden topologico) se procesan
    // igual: sin orden, pero con sus arrays ya listos.
    nodos.forEach(function (nodo) {
      if (nodo.procesado) return;
      const hereda = nodo.heredada.some(function (v) { return v > 0; });
      if (!hereda) return;
      procesarNodo(nodo);
    });

    // --- Filas del reporte ---------------------------------------------------
    const filas = [];
    nodos.forEach(function (nodo) {
      const tieneBom = bomPorNp.has(nodo.np);
      const hayDemanda = nodo.demandaNeta.some(function (v) { return v > 0; });
      if (!hayDemanda) return;
      if (tieneBom && !nodo.aProducir.some(function (v) { return v > 0; })) return;

      const info = items.get(nodo.np);
      const esEnsamble = Boolean(info && info.esEnsamble) || ensambleDeclarado.has(nodo.np);
      let tipo = "Comprado";
      let aviso = "";
      if (tieneBom) tipo = "Subensamble";
      else if (esEnsamble) {
        tipo = "Sin BOM";
        aviso = "sin BOM en NetSuite";
        avisos.push({ tipo: "sin_bom", np: nodo.np, mensaje: nodo.np + ": no tiene BOM en NetSuite; se trata como material." });
      }

      const necesidad = [];
      const faltante = [];
      let acumuladoNecesidad = 0;
      let primerMesFaltante = 0;
      for (let m = 1; m <= totalMeses; m++) {
        acumuladoNecesidad += nodo.demandaNeta[m];
        const falta = Math.max(0, acumuladoNecesidad - nodo.disponible);
        necesidad.push(nodo.demandaNeta[m]);
        faltante.push(falta);
        if (!primerMesFaltante && falta > 0) primerMesFaltante = m;
      }

      // Desglose por NP: reparte la necesidad neta del mes en proporcion a lo que
      // cada padre aporto, para que la hoja "Por NP" cuadre con "Materiales".
      const desglose = [];
      for (let m = 1; m <= totalMeses; m++) {
        const neto = nodo.demandaNeta[m];
        if (!(neto > 0)) continue;
        const factor = nodo.demanda[m] > 0 ? neto / nodo.demanda[m] : 0;
        nodo.fuentes[m].forEach(function (bruto, origen) {
          const cantidad = bruto * factor;
          if (cantidad > 0) desglose.push({ np: origen, mes: horizonte[m - 1].clave, cantidad: cantidad });
        });
      }

      filas.push({
        material: nodo.np,
        descripcion: info ? info.descripcion : "",
        unidad: nodo.unidad,
        tipo: tipo,
        libre: nodo.libre,
        disponible: nodo.disponible || 0,
        necesidad: necesidad,
        faltante: faltante,
        primerMesFaltante: primerMesFaltante,
        faltanteTotal: faltante.length ? faltante[faltante.length - 1] : 0,
        desglose: desglose,
        aviso: aviso,
      });
    });

    filas.sort(function (a, b) {
      const pa = a.primerMesFaltante || 9999;
      const pb = b.primerMesFaltante || 9999;
      if (pa !== pb) return pa - pb;
      if (b.faltanteTotal !== a.faltanteTotal) return b.faltanteTotal - a.faltanteTotal;
      return a.material < b.material ? -1 : a.material > b.material ? 1 : 0;
    });

    if (ovFueraDeHorizonte > 0) {
      avisos.push({
        tipo: "ov_fuera_horizonte",
        cantidad: ovFueraDeHorizonte,
        mensaje: ovFueraDeHorizonte + " linea(s) de OV con fecha posterior al horizonte no se contaron: no son demanda de estos meses.",
      });
    }

    return { horizonte: horizonte, filas: filas, avisos: avisos };
  }

  // ===========================================================================
  // SEMBRAR EL BOM DESDE EL HISTORICO DE OTs
  // ===========================================================================
  // DECISION DEL USUARIO 2026-12-15, despues de medir el BOM de NetSuite: el
  // maestro de la cuenta esta casi vacio (2140 lineas para 2123 BOM, maximo 10
  // y promedio 1.5 por revision). Un reporte que explote ese BOM se ve bien y
  // subestima casi todo. Entonces `forecast_bom` deja de ser espejo y pasa a ser
  // un BOM PROPIO, editable, que se siembra con lo que las OTs ya consumieron.
  //
  // LA CUENTA, y por que es esta:
  //
  //   porPieza(OT) = requerido / piezas de la OT
  //
  //   - `requerido` es lo que la OT dice que necesita (`materials.required`), y
  //     `piezas` es `work_orders.quantity`: lo que la OT pide fabricar, no lo ya
  //     ensamblado. La linea de material se calcula sobre la OT completa.
  //   - Se toman TODAS las OTs del NP, no solo las abiertas: el historico es la
  //     unica fuente y las cerradas son las que mas ensenaron.
  //   - Si varias OTs del mismo NP piden el mismo componente, se guarda el
  //     MAXIMO observado, no el promedio. Es una decision explicita: en compras,
  //     quedarse corto cuesta mas que sobrar. El promedio se guarda como
  //     referencia en `muestras` para que la pantalla lo pueda mostrar.
  //   - Se descarta el componente de costo ("COSTO 0 MANUFACTURA"), las lineas de
  //     IVA/flete/servicio y la auto-referencia (un NP que se contiene a si
  //     mismo), igual que el reporte Faltantes (app.js ~10614).
  //   - Una OT sin piezas (cantidad 0 o vacia) no puede normalizar nada: sus
  //     lineas se saltan y se avisa. Inventar el divisor seria inventar el BOM.
  const ORIGEN_HISTORICO = "historico";
  const ORIGEN_MANUAL = "manual";

  function sembrarBomDesdeOrdenes(entrada) {
    const datos = entrada || {};
    const ordenes = datos.ordenes || [];
    const materiales = datos.materiales || [];
    const avisos = [];

    // LA SIEMBRA ES DEL ESCENARIO, NO DE TODO EL HISTORICO. Si llega `nps`, solo
    // se arman las filas de esos NP: sembrar los de todas las OTs metia al BOM
    // (y a la cuadricula) partes que nadie habia capturado.
    const hayFiltro = datos.nps != null;
    const filtroNps = new Set();
    if (hayFiltro) {
      const pedidos = datos.nps instanceof Set ? Array.from(datos.nps) : datos.nps;
      for (let i = 0; i < (pedidos || []).length; i++) {
        const codigoNp = codigo(pedidos[i]);
        if (codigoNp) filtroNps.add(codigoNp);
      }
    }

    const piezasPorOt = new Map();
    for (let i = 0; i < ordenes.length; i++) {
      const ot = ordenes[i];
      if (!ot) continue;
      const folio = codigo(ot.ot);
      if (!folio) continue;
      const piezas = numero(ot.quantity != null ? ot.quantity : ot.cantidad);
      if (piezas > 0) piezasPorOt.set(folio, piezas);
    }

    const mapa = new Map();
    let lineasSinPiezas = 0;
    for (let i = 0; i < materiales.length; i++) {
      const fila = materiales[i];
      if (!fila) continue;
      const folio = codigo(fila.ot);
      const np = codigo(fila.assembly != null ? fila.assembly : fila.ensamble);
      const componente = codigo(fila.component != null ? fila.component : fila.componente);
      if (!np || !componente || componente === np) continue;
      if (hayFiltro && !filtroNps.has(np)) continue;
      if (componente === COMPONENTE_DUMMY || esLineaNoArticulo(componente)) continue;
      const requerido = numero(fila.required != null ? fila.required : fila.requerido);
      if (!(requerido > 0)) continue;
      const piezas = piezasPorOt.get(folio) || 0;
      if (!(piezas > 0)) { lineasSinPiezas += 1; continue; }
      const clave = np + "|" + componente;
      let actual = mapa.get(clave);
      if (!actual) {
        actual = {
          np: np,
          componente: componente,
          cantidad: 0,
          suma: 0,
          muestras: 0,
          unidad: "",
          ots: new Set(),
        };
        mapa.set(clave, actual);
      }
      const porPieza = requerido / piezas;
      actual.muestras += 1;
      actual.suma += porPieza;
      actual.ots.add(folio);
      if (porPieza > actual.cantidad) actual.cantidad = porPieza;
      if (!actual.unidad) {
        actual.unidad = texto(fila.unit != null ? fila.unit : fila.unidad);
      }
    }

    const filas = [];
    mapa.forEach(function (valor) {
      if (!(valor.cantidad > 0)) return;
      filas.push({
        np: valor.np,
        componente: valor.componente,
        cantidad: valor.cantidad,
        promedio: valor.suma / valor.muestras,
        muestras: valor.muestras,
        ots: valor.ots.size,
        unidad: valor.unidad,
        origen: ORIGEN_HISTORICO,
      });
    });
    filas.sort(function (a, b) {
      if (a.np !== b.np) return a.np < b.np ? -1 : 1;
      return a.componente < b.componente ? -1 : a.componente > b.componente ? 1 : 0;
    });

    if (lineasSinPiezas > 0) {
      avisos.push({
        tipo: "ot_sin_piezas",
        cantidad: lineasSinPiezas,
        mensaje: lineasSinPiezas + " linea(s) de material quedaron fuera: su OT no tiene cantidad de piezas para calcular el consumo por pieza.",
      });
    }
    if (!filas.length) {
      avisos.push(hayFiltro
        ? {
          tipo: "sin_historico",
          mensaje: "Ninguno de los NP del escenario tiene OTs con materiales utilizables: su BOM quedaria vacio. No se escribe nada.",
        }
        : {
          tipo: "sin_historico",
          mensaje: "No hay ninguna OT con materiales utilizables: el BOM quedaria vacio. No se escribe nada.",
        });
    }
    const nps = new Set(filas.map(function (f) { return f.np; }));
    return { filas: filas, nps: nps.size, avisos: avisos };
  }

  // ===========================================================================
  // LAS TRES HOJAS DEL EXCEL
  // ===========================================================================
  // Son funciones puras que devuelven `{nombre, headers, rows}` para
  // `buildMultiSheetXlsxBytes` (app.js). Se arman aqui, y no en app.js, para
  // poder probarlas sin DOM y para que el ancho de las columnas de mes salga
  // SIEMPRE del mismo horizonte que uso el motor: si el reporte tiene 12 meses,
  // el Excel tiene 12 parejas, ni una mas.
  //
  // LAS CANTIDADES VAN COMO NUMERO, no como texto: el que abre el archivo suma,
  // ordena y hace tablas dinamicas. Un "1,270.5" de texto solo se ve.
  //
  // NO HAY FILA DE TITULO. El nombre de la hoja ya dice que es, y una fila de
  // titulo obliga a mover el rango de la tabla dinamica a mano en cada descarga.

  /** Hoja "Materiales": una fila por articulo, dos columnas por mes. */
  function hojaMateriales(reporte) {
    const horizonte = (reporte && reporte.horizonte) || [];
    const headers = ["Material", "Descripcion", "Unidad", "Tipo", "Existencia actual", "Primer mes con faltante"];
    for (let i = 0; i < horizonte.length; i++) {
      headers.push("Nec. " + horizonte[i].etiqueta);
      headers.push("Falta " + horizonte[i].etiqueta);
    }
    headers.push("Faltante total");

    const rows = [];
    const filas = (reporte && reporte.filas) || [];
    for (let f = 0; f < filas.length; f++) {
      const fila = filas[f];
      const renglon = [
        fila.material,
        fila.descripcion || "",
        fila.unidad || "",
        fila.tipo || "",
        numero(fila.disponible != null ? fila.disponible : fila.libre),
        fila.primerMesFaltante ? horizonte[fila.primerMesFaltante - 1].etiqueta : "",
      ];
      for (let m = 0; m < horizonte.length; m++) {
        renglon.push(numero(fila.necesidad && fila.necesidad[m]));
        renglon.push(numero(fila.faltante && fila.faltante[m]));
      }
      renglon.push(numero(fila.faltanteTotal));
      rows.push(renglon);
    }
    return { nombre: "Materiales", headers: headers, rows: rows };
  }

  /**
   * Hoja "Por NP": de donde sale cada material, para poder reclamarle a un NP
   * concreto. Una fila por material + NP + mes.
   */
  function hojaPorNp(reporte) {
    const headers = ["Material", "Descripcion", "NP", "Mes", "Cantidad"];
    const rows = [];
    const filas = (reporte && reporte.filas) || [];
    for (let f = 0; f < filas.length; f++) {
      const fila = filas[f];
      const desglose = fila.desglose || [];
      for (let d = 0; d < desglose.length; d++) {
        rows.push([
          fila.material,
          fila.descripcion || "",
          desglose[d].np,
          desglose[d].mes,
          numero(desglose[d].cantidad),
        ]);
      }
    }
    // Orden legible: primero el material, despues el mes, despues el NP.
    rows.sort(function (a, b) {
      if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
      if (a[3] !== b[3]) return a[3] < b[3] ? -1 : 1;
      return a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0;
    });
    return { nombre: "Por NP", headers: headers, rows: rows };
  }

  /**
   * Hoja "Captura": la cuadricula tal como se capturo, para que el archivo se
   * pueda revisar contra la pantalla. Una fila por NP con demanda, una columna
   * por mes; los meses sin captura quedan en 0 y no como celda vacia, porque
   * aqui el 0 SI significa "no se pidio nada" (la fila solo existe si el NP
   * tiene alguna cantidad).
   */
  function hojaCaptura(reporte, lineas) {
    const horizonte = (reporte && reporte.horizonte) || [];
    const headers = ["NP", "Descripcion"];
    for (let i = 0; i < horizonte.length; i++) headers.push(horizonte[i].etiqueta);
    headers.push("Total");

    const indiceMes = {};
    for (let i = 0; i < horizonte.length; i++) indiceMes[horizonte[i].clave] = i;
    const porNp = new Map();
    const lista = lineas || [];
    for (let i = 0; i < lista.length; i++) {
      const linea = lista[i];
      if (!linea) continue;
      const np = codigo(linea.np);
      const clave = claveDeFecha(linea.mes);
      const posicion = indiceMes[clave];
      const cantidad = numero(linea.cantidad);
      if (!np || posicion === undefined || !(cantidad > 0)) continue;
      if (!porNp.has(np)) porNp.set(np, new Array(horizonte.length).fill(0));
      porNp.get(np)[posicion] += cantidad;
    }
    // La descripcion ya la trae el reporte para los NP que llegan al BOM.
    const descripcion = new Map();
    const filas = (reporte && reporte.filas) || [];
    for (let i = 0; i < filas.length; i++) descripcion.set(filas[i].material, filas[i].descripcion || "");

    const codigos = Array.from(porNp.keys()).sort();
    const rows = [];
    for (let i = 0; i < codigos.length; i++) {
      const valores = porNp.get(codigos[i]);
      let total = 0;
      const renglon = [codigos[i], descripcion.get(codigos[i]) || ""];
      for (let m = 0; m < valores.length; m++) {
        renglon.push(numero(valores[m]));
        total += valores[m];
      }
      renglon.push(total);
      rows.push(renglon);
    }
    return { nombre: "Captura", headers: headers, rows: rows };
  }

  /** Las tres hojas, en el orden en que se leen. */
  /**
   * La hoja que replica la tabla de la pagina: meses en filas, un material por
   * columna, con su existencia actual y lo que hay que pedir. Se omiten los
   * meses sin demanda, igual que en pantalla (si no, el Excel se llena de ceros).
   */
  function hojaReporte(reporte) {
    const horizonte = (reporte && reporte.horizonte) || [];
    const filas = (reporte && reporte.filas) || [];
    const meses = [];
    for (let m = 0; m < horizonte.length; m++) {
      for (let f = 0; f < filas.length; f++) {
        if (numero(filas[f].necesidad && filas[f].necesidad[m]) > 0) { meses.push(m); break; }
      }
    }
    const headers = ["Mes"];
    for (let f = 0; f < filas.length; f++) headers.push(filas[f].material);
    const rows = [];
    const porMaterial = function (valor) {
      const renglon = [""];
      for (let f = 0; f < filas.length; f++) renglon.push(valor(filas[f]));
      return renglon;
    };
    const conEtiqueta = function (etiqueta, valor) {
      const renglon = porMaterial(valor);
      renglon[0] = etiqueta;
      return renglon;
    };
    rows.push(conEtiqueta("Descripcion", function (fila) { return fila.descripcion || ""; }));
    rows.push(conEtiqueta("Tipo", function (fila) { return fila.tipo || ""; }));
    rows.push(conEtiqueta("Existencia actual", function (fila) {
      return numero(fila.disponible != null ? fila.disponible : fila.libre);
    }));
    for (let i = 0; i < meses.length; i++) {
      const m = meses[i];
      rows.push(conEtiqueta(horizonte[m].etiqueta, function (fila) {
        return numero(fila.necesidad && fila.necesidad[m]);
      }));
    }
    rows.push(conEtiqueta("Por pedir", function (fila) { return numero(fila.faltanteTotal); }));
    return { nombre: "Reporte", headers: headers, rows: rows };
  }

  function hojasDelReporte(reporte, lineas) {
    return [hojaReporte(reporte), hojaMateriales(reporte), hojaPorNp(reporte), hojaCaptura(reporte, lineas)];
  }

  return {
    construirReporte: construirReporte,
    construirHorizonte: construirHorizonte,
    normalizarMesInicio: normalizarMesInicio,
    claveDeFecha: claveDeFecha,
    hojaReporte: hojaReporte,
    hojaMateriales: hojaMateriales,
    hojaPorNp: hojaPorNp,
    hojaCaptura: hojaCaptura,
    hojasDelReporte: hojasDelReporte,
    sembrarBomDesdeOrdenes: sembrarBomDesdeOrdenes,
    ORIGEN_HISTORICO: ORIGEN_HISTORICO,
    ORIGEN_MANUAL: ORIGEN_MANUAL,
    UBICACION_PLANTA: UBICACION_PLANTA,
    COMPONENTE_DUMMY: COMPONENTE_DUMMY,
  };
});
