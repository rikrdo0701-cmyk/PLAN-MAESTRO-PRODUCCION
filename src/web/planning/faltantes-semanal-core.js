// =============================================================================
// NUCLEO PURO DEL TABLERO SEMANAL DE FALTANTES COMP P2
// =============================================================================
// QUE HACE. Recibe los articulos COMP P2 con su base viva (calculada por la
// pagina con OVs, materiales de OTs abiertas, cobertura de OTs abiertas e
// inventario de Planta 1), el estado semanal guardado (ATRASADO, fotos,
// pendiente manual) y las capturas por semana. Devuelve el estado actualizado
// despues de:
//   1. Inicializar articulos COMP P2 nuevos (sin deteccion retroactiva).
//   2. Rollover de semana: las capturas de semanas vencidas pasan a ATRASADO.
//   3. Revision diaria por existencia (una vez al dia local): un aumento de
//      existencia se descuenta primero de manual_pendiente y luego de lo
//      pendiente de lo mas viejo a lo mas nuevo; una baja solo actualiza la foto.
//   4. Recorte por baja de demanda: si la demanda neta bajo y el pendiente
//      supera la base nueva, se recorta de lo mas viejo a lo mas nuevo, SALVO
//      que todo el pendiente viva en una sola casilla (se trata como excedente).
//   5. Confirmacion manual de recepcion (total o parcial) sobre ATRASADO.
//
// REGLAS FIJAS (decisiones del usuario; ver docs/REGLAS.md):
//   - Clasificaciones fijas: P1, P2, COMP P1, COMP P2, MP P1, MP P2.
//     COMP P1 = fabricados en Planta 1; COMP P2 = fabricados en Planta 2.
//   - Faltantes muestra P1, COMP P1, MP P1 y sin clasificar; oculta P2,
//     COMP P2 y MP P2.
//   - Semana = lunes a viernes; se identifica por la fecha del LUNES con fecha
//     local del navegador. Ventana rodante: semana actual + 3 siguientes.
//   - base = max(0, demandaOV + demandaOT - existencia - coberturaOT).
//   - FALTANTE final = max(0, base - ATRASADO - suma de las 4 semanas).
//   - Filas visibles del tablero: COMP P2 con base > 0 o pendiente > 0.
//
// Mismo patron que forecast-core.js: sin DOM ni red; en el navegador expone
// `window.FaltantesSemanalCore` y en las pruebas `module.exports`.
(function initFaltantesSemanalCore(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.FaltantesSemanalCore = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function createFaltantesSemanalCore() {
  "use strict";

  const CLASIFICACIONES = ["P1", "P2", "COMP P1", "COMP P2", "MP P1", "MP P2"];
  const CLASIFICACION_COMP_P2 = "COMP P2";
  const CLASIFICACIONES_OCULTAS_FALTANTES = ["P2", "COMP P2", "MP P2"];
  const DIAS_VENTANA = 4; // semana actual + 3 siguientes

  function texto(valor) {
    return String(valor == null ? "" : valor).trim();
  }

  function numero(valor) {
    const n = Number(valor);
    return Number.isFinite(n) ? n : 0;
  }

  function noNegativo(valor) {
    return Math.max(0, numero(valor));
  }

  function dos(n) {
    return n < 10 ? "0" + n : String(n);
  }

  // ---------------------------------------------------------------------------
  // CLASIFICACIONES
  // ---------------------------------------------------------------------------

  /** Normaliza a una de las seis clasificaciones fijas; "" si no es valida. */
  function normalizarClasificacion(valor) {
    const s = texto(valor).toUpperCase().replace(/\s+/g, " ");
    return CLASIFICACIONES.indexOf(s) >= 0 ? s : "";
  }

  function clasificacionValida(valor) {
    return normalizarClasificacion(valor) !== "";
  }

  /** Visibles en Faltantes: sin clasificar, P1, COMP P1 y MP P1. */
  function visibleEnFaltantes(clasificacion) {
    const c = normalizarClasificacion(clasificacion);
    return CLASIFICACIONES_OCULTAS_FALTANTES.indexOf(c) < 0;
  }

  function esCompP2(clasificacion) {
    return normalizarClasificacion(clasificacion) === CLASIFICACION_COMP_P2;
  }

  // ---------------------------------------------------------------------------
  // FECHAS LOCALES (semana lunes a viernes, identificada por el lunes)
  // ---------------------------------------------------------------------------

  /** Fecha local `aaaa-mm-dd` de un Date (o de hoy si no se pasa). */
  function fechaLocalISO(valor) {
    const d = valor instanceof Date ? valor : (valor === undefined || valor === null || valor === "" ? new Date() : new Date(valor));
    if (!d || Number.isNaN(d.getTime())) return "";
    return d.getFullYear() + "-" + dos(d.getMonth() + 1) + "-" + dos(d.getDate());
  }

  /** Acepta Date o texto `aaaa-mm-dd...`; devuelve `aaaa-mm-dd` o "". */
  function normalizarFecha(valor) {
    if (valor instanceof Date) return fechaLocalISO(valor);
    const s = texto(valor);
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
    if (!m) return "";
    const anio = Number(m[1]);
    const mes = Number(m[2]);
    const dia = Number(m[3]);
    const d = new Date(anio, mes - 1, dia);
    if (d.getFullYear() !== anio || d.getMonth() !== mes - 1 || d.getDate() !== dia) return "";
    return m[1] + "-" + m[2] + "-" + m[3];
  }

  function parseLocal(iso) {
    const s = normalizarFecha(iso);
    if (!s) return null;
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  }

  function sumarDias(iso, dias) {
    const d = parseLocal(iso);
    if (!d) return "";
    d.setDate(d.getDate() + numero(dias));
    return fechaLocalISO(d);
  }

  /** Lunes de la semana local que contiene `fecha`. "" si la fecha no es valida. */
  function lunesDe(fecha) {
    const d = parseLocal(fecha);
    if (!d) return "";
    const dow = d.getDay(); // 0 domingo .. 6 sabado
    const atras = (dow + 6) % 7; // lunes -> 0
    d.setDate(d.getDate() - atras);
    return fechaLocalISO(d);
  }

  function esLunes(fecha) {
    const s = normalizarFecha(fecha);
    return Boolean(s) && lunesDe(s) === s;
  }

  function etiquetaSemana(lunes) {
    const s = normalizarFecha(lunes);
    if (!s) return "";
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    return m[3] + "/" + m[2];
  }

  /**
   * La ventana movil de la semana local de `hoy`: lunes actual y los tres
   * lunes siguientes. `hoy` puede venir como Date o `aaaa-mm-dd`.
   */
  function ventanaSemanal(hoy) {
    const fecha = hoy === undefined || hoy === null || hoy === ""
      ? fechaLocalISO()
      : (hoy instanceof Date ? fechaLocalISO(hoy) : normalizarFecha(hoy) || fechaLocalISO());
    const lunes = lunesDe(fecha);
    const semanas = [];
    for (let i = 0; i < DIAS_VENTANA; i++) semanas.push(sumarDias(lunes, i * 7));
    return {
      hoy: fecha,
      lunes: lunes,
      semanas: semanas,
      etiquetas: semanas.map(etiquetaSemana),
    };
  }

  // ---------------------------------------------------------------------------
  // CALCULO DEL TABLERO
  // ---------------------------------------------------------------------------

  /** Demanda neta del tablero: OVs + materiales de OTs abiertas - cobertura. */
  function demandaNeta(insumos) {
    const d = insumos || {};
    return numero(d.demandaOV) + numero(d.demandaOT) - numero(d.coberturaOT);
  }

  /** Base viva COMP P2: max(0, demandaOV + demandaOT - existencia - coberturaOT). */
  function baseFaltante(insumos) {
    return max0(demandaNeta(insumos) - numero((insumos || {}).existencia));
  }

  function max0(valor) {
    return Math.max(0, numero(valor));
  }

  function sumaSemanas(semanas) {
    if (Array.isArray(semanas)) {
      return semanas.reduce(function (total, item) {
        if (item && typeof item === "object") return total + noNegativo(item.cantidad);
        return total + noNegativo(item);
      }, 0);
    }
    if (semanas && typeof semanas === "object") {
      return Object.keys(semanas).reduce(function (total, clave) {
        return total + noNegativo(semanas[clave]);
      }, 0);
    }
    return 0;
  }

  function pendienteTotal(atrasado, semanas) {
    return noNegativo(atrasado) + sumaSemanas(semanas);
  }

  /** FALTANTE mostrado: max(0, base - ATRASADO - suma de las semanas). */
  function faltanteFinal(base, atrasado, semanas) {
    const total = typeof semanas === "number" ? noNegativo(semanas) : sumaSemanas(semanas);
    return max0(noNegativo(base) - noNegativo(atrasado) - total);
  }

  function filaVisible(estado) {
    const e = estado || {};
    return noNegativo(e.base) > 0 || pendienteTotal(e.atrasado, e.semanas) > 0;
  }

  function estadoInicial(insumos) {
    const i = insumos || {};
    return {
      atrasado: 0,
      existenciaFoto: noNegativo(i.existencia),
      demandaNetaFoto: numero(i.demandaNeta),
      manualPendiente: 0,
    };
  }

  function normalizarEstado(fila) {
    const f = fila || {};
    return {
      atrasado: noNegativo(f.atrasado),
      existenciaFoto: noNegativo(f.existenciaFoto),
      demandaNetaFoto: numero(f.demandaNetaFoto),
      manualPendiente: noNegativo(f.manualPendiente),
    };
  }

  function normalizarControl(control) {
    const c = control || {};
    return {
      ultimaRevision: normalizarFecha(c.ultimaRevision),
      semanaVigente: esLunes(c.semanaVigente) ? normalizarFecha(c.semanaVigente) : "",
    };
  }

  /** Filas de captura -> mapa {articulo: {semana: cantidad}} sin ceros. */
  function agruparCapturas(filas) {
    const mapa = {};
    const lista = Array.isArray(filas) ? filas : [];
    for (let i = 0; i < lista.length; i++) {
      const fila = lista[i];
      if (!fila) continue;
      const articulo = texto(fila.articulo).toUpperCase();
      const semana = normalizarFecha(fila.semana);
      const cantidad = noNegativo(fila.cantidad);
      if (!articulo || !semana || cantidad <= 0) continue;
      if (!mapa[articulo]) mapa[articulo] = {};
      mapa[articulo][semana] = (mapa[articulo][semana] || 0) + cantidad;
    }
    return mapa;
  }

  /** Mapa {articulo: {semana: cantidad}} -> filas con cantidad > 0. */
  function desagruparCapturas(mapa) {
    const filas = [];
    const fuentes = mapa && typeof mapa === "object" ? mapa : {};
    Object.keys(fuentes).sort().forEach(function (articulo) {
      const semanas = fuentes[articulo] || {};
      Object.keys(semanas).sort().forEach(function (semana) {
        const cantidad = noNegativo(semanas[semana]);
        if (cantidad > 0) filas.push({ articulo: articulo, semana: semana, cantidad: cantidad });
      });
    });
    return filas;
  }

  function copiarMapaCapturas(capturas) {
    const salida = {};
    const fuente = capturas && typeof capturas === "object" ? capturas : {};
    Object.keys(fuente).forEach(function (articulo) {
      const cap = fuente[articulo] || {};
      const copia = {};
      Object.keys(cap).forEach(function (semana) {
        const cantidad = noNegativo(cap[semana]);
        if (cantidad > 0) copia[semana] = cantidad;
      });
      if (Object.keys(copia).length) salida[articulo] = copia;
    });
    return salida;
  }

  function copiarMapaEstados(estados) {
    const salida = {};
    const fuente = estados && typeof estados === "object" ? estados : {};
    Object.keys(fuente).forEach(function (articulo) {
      salida[articulo] = normalizarEstado(fuente[articulo]);
    });
    return salida;
  }

  /**
   * Descuenta `cantidad` de lo pendiente empezando por ATRASADO y luego las
   * semanas presentes en `capturas`, de la fecha mas vieja a la mas nueva.
   * Devuelve copias nuevas; no muta la entrada. `sobrante` es lo que no habia
   * donde descontar (se ignora en la revision diaria).
   */
  function descontarPendiente(atrasado, capturas, cantidad) {
    let resto = noNegativo(cantidad);
    let atr = noNegativo(atrasado);
    const semanas = capturas && typeof capturas === "object" ? capturas : {};
    const claves = Object.keys(semanas)
      .filter(function (clave) { return noNegativo(semanas[clave]) > 0; })
      .sort();
    const salida = {};
    Object.keys(semanas).forEach(function (clave) {
      const valor = noNegativo(semanas[clave]);
      if (valor > 0) salida[clave] = valor;
    });
    const usAtrasado = Math.min(atr, resto);
    atr -= usAtrasado;
    resto -= usAtrasado;
    for (let i = 0; i < claves.length && resto > 0; i++) {
      const clave = claves[i];
      const valor = salida[clave] || 0;
      const uso = Math.min(valor, resto);
      const queda = valor - uso;
      if (queda > 0) salida[clave] = queda;
      else delete salida[clave];
      resto -= uso;
    }
    return { atrasado: atr, capturas: salida, sobrante: resto };
  }

  /**
   * Confirmacion manual de una recepcion sobre ATRASADO. `recibido` se acota a
   * [0, atrasado]. Lo confirmado baja ATRASADO y se suma a manual_pendiente
   * para que el siguiente aumento de existencia lo descuente sin doble conteo.
   */
  function confirmarRecepcion(estado, recibido) {
    const e = normalizarEstado(estado);
    const r = Math.min(e.atrasado, noNegativo(recibido));
    if (!(r > 0)) return { estado: e, confirmado: 0, aplicado: false };
    e.atrasado = Math.max(0, e.atrasado - r);
    e.manualPendiente = e.manualPendiente + r;
    return { estado: e, confirmado: r, aplicado: true };
  }

  /**
   * Corre los procesos del tablero sobre los articulos COMP P2 recibidos.
   *
   * `articulos` = [{articulo, base, demandaNeta, existencia}]
   * `estados`   = {articulo: {atrasado, existenciaFoto, demandaNetaFoto, manualPendiente}}
   * `capturas`  = {articulo: {semana: cantidad}}
   * `control`   = {ultimaRevision, semanaVigente} (puede ser null la primera vez)
   */
  function procesarTablero(entrada) {
    const datos = entrada || {};
    const ventana = ventanaSemanal(datos.hoy);
    let control = normalizarControl(datos.control);
    const estados = copiarMapaEstados(datos.estados);
    const capturas = copiarMapaCapturas(datos.capturas);
    const inicializados = [];
    let rolloverAplicado = false;
    let revisionDiariaAplicada = false;
    let recorteAplicado = false;

    // Lista normalizada de articulos COMP P2 (unicos, codigo en mayusculas).
    const porCodigo = {};
    const orden = [];
    (Array.isArray(datos.articulos) ? datos.articulos : []).forEach(function (fila) {
      if (!fila) return;
      const articulo = texto(fila.articulo).toUpperCase();
      if (!articulo) return;
      const insumos = {
        articulo: articulo,
        base: noNegativo(fila.base),
        demandaNeta: numero(fila.demandaNeta),
        existencia: noNegativo(fila.existencia),
      };
      if (!porCodigo[articulo]) orden.push(articulo);
      porCodigo[articulo] = insumos;
    });

    // 1. INICIALIZACION. Un articulo COMP P2 nuevo arranca con las fotos de hoy:
    //    sin deteccion retroactiva.
    orden.forEach(function (articulo) {
      if (estados[articulo]) return;
      const insumos = porCodigo[articulo];
      estados[articulo] = estadoInicial({
        existencia: insumos.existencia,
        demandaNeta: insumos.demandaNeta,
      });
      inicializados.push(articulo);
    });

    // 2. ROLLOVER. Las capturas de semanas vencidas se acumulan en ATRASADO y
    //    desaparecen; la ventana se mueve al lunes actual. Se revisan tambien
    //    los articulos que conservan capturas aunque hoy no sean COMP P2 (su
    //    estado se conserva si se reclasifican; al volver no quedan semanas
    //    vencidas colgadas fuera de la ventana).
    const umbral = ventana.lunes;
    const aRodar = orden.slice();
    Object.keys(capturas).forEach(function (articulo) {
      if (aRodar.indexOf(articulo) < 0) aRodar.push(articulo);
    });
    let movioVencidas = false;
    aRodar.forEach(function (articulo) {
      const cap = capturas[articulo] || {};
      let vencido = 0;
      Object.keys(cap).forEach(function (semana) {
        if (semana < umbral) {
          vencido += noNegativo(cap[semana]);
          delete cap[semana];
        }
      });
      if (Object.keys(cap).length) capturas[articulo] = cap;
      else delete capturas[articulo];
      if (vencido > 0) {
        if (!estados[articulo]) estados[articulo] = estadoInicial(porCodigo[articulo] || {});
        estados[articulo].atrasado += vencido;
        movioVencidas = true;
      }
    });
    if (control.semanaVigente !== umbral) {
      control.semanaVigente = umbral;
      rolloverAplicado = true;
    } else if (movioVencidas) {
      rolloverAplicado = true;
    }

    // 3. REVISION DIARIA POR EXISTENCIA. Una vez por dia local (si no se abrio
    //    varios dias, el delta acumulado se procesa al volver).
    if (control.ultimaRevision !== ventana.hoy) {
      orden.forEach(function (articulo) {
        const insumos = porCodigo[articulo];
        const estado = estados[articulo] || (estados[articulo] = estadoInicial(insumos));
        const existenciaHoy = noNegativo(insumos.existencia);
        const deltaBruto = existenciaHoy - estado.existenciaFoto;
        if (deltaBruto > 0) {
          let delta = deltaBruto;
          // manual_pendiente se come primero el aumento para evitar doble conteo.
          const manualUsado = Math.min(estado.manualPendiente, delta);
          estado.manualPendiente -= manualUsado;
          delta -= manualUsado;
          if (delta > 0) {
            const cap = capturas[articulo] || {};
            const ventanaCap = {};
            ventana.semanas.forEach(function (semana) {
              if (noNegativo(cap[semana]) > 0) ventanaCap[semana] = noNegativo(cap[semana]);
            });
            const fueraVentana = {};
            Object.keys(cap).forEach(function (semana) {
              if (ventana.semanas.indexOf(semana) < 0 && noNegativo(cap[semana]) > 0) {
                fueraVentana[semana] = noNegativo(cap[semana]);
              }
            });
            const descontado = descontarPendiente(estado.atrasado, ventanaCap, delta);
            estado.atrasado = descontado.atrasado;
            const nuevaCap = Object.assign({}, fueraVentana, descontado.capturas);
            if (Object.keys(nuevaCap).length) capturas[articulo] = nuevaCap;
            else delete capturas[articulo];
            // Lo que sobra del delta se ignora (decision: la existencia ya no
            // recorta lo capturado; el excedente queda visible hasta confirmar).
          }
        }
        // Suba o baje la existencia, la foto queda en la existencia de hoy.
        estado.existenciaFoto = existenciaHoy;
      });
      control.ultimaRevision = ventana.hoy;
      revisionDiariaAplicada = true;
    }

    // 4. RECORTE POR BAJA DE DEMANDA. Se dispara solo si la demanda neta actual
    //    es menor que la ultima foto de demanda; una subida de existencia no lo
    //    dispara. Excepcion: si todo el pendiente vive en UNA sola casilla
    //    (ATRASADO o una semana) no se recorta; se conserva como excedente.
    orden.forEach(function (articulo) {
      const insumos = porCodigo[articulo];
      const estado = estados[articulo] || (estados[articulo] = estadoInicial(insumos));
      const nuevaDemanda = numero(insumos.demandaNeta);
      if (nuevaDemanda < estado.demandaNetaFoto) {
        const cap = capturas[articulo] || {};
        const celdas = [estado.atrasado];
        ventana.semanas.forEach(function (semana) { celdas.push(cap[semana] || 0); });
        const activas = celdas.filter(function (valor) { return noNegativo(valor) > 0; });
        if (activas.length > 1) {
          const pendiente = activas.reduce(function (total, valor) { return total + noNegativo(valor); }, 0);
          const exceso = pendiente - noNegativo(insumos.base);
          if (exceso > 0) {
            const ventanaCap = {};
            const fueraVentana = {};
            Object.keys(cap).forEach(function (semana) {
              if (ventana.semanas.indexOf(semana) >= 0) {
                if (noNegativo(cap[semana]) > 0) ventanaCap[semana] = noNegativo(cap[semana]);
              } else if (noNegativo(cap[semana]) > 0) {
                fueraVentana[semana] = noNegativo(cap[semana]);
              }
            });
            // El recorte debe tocar SOLO las celdas visibles; se corre con un
            // mapa que solo contiene las semanas de la ventana.
            const recortado = descontarPendiente(estado.atrasado, ventanaCap, exceso);
            estado.atrasado = recortado.atrasado;
            const nuevaCap = Object.assign({}, fueraVentana, recortado.capturas);
            if (Object.keys(nuevaCap).length) capturas[articulo] = nuevaCap;
            else delete capturas[articulo];
            recorteAplicado = true;
          }
        }
      }
      estado.demandaNetaFoto = nuevaDemanda;
    });

    return {
      ventana: ventana,
      control: control,
      estados: estados,
      capturas: capturas,
      inicializados: inicializados,
      rolloverAplicado: rolloverAplicado,
      revisionDiariaAplicada: revisionDiariaAplicada,
      recorteAplicado: recorteAplicado,
    };
  }

  /**
   * Arma las filas visibles del tablero para pintar. No modifica estado: solo
   * lee `estados` y `capturas` ya procesados.
   */
  function construirTablero(entrada) {
    const datos = entrada || {};
    const ventana = ventanaSemanal(datos.hoy);
    const estados = datos.estados && typeof datos.estados === "object" ? datos.estados : {};
    const capturas = datos.capturas && typeof datos.capturas === "object" ? datos.capturas : {};
    const forzados = datos.articulosForzados && typeof datos.articulosForzados === "object" ? datos.articulosForzados : {};
    const filas = [];
    const lista = Array.isArray(datos.articulos) ? datos.articulos : [];
    for (let i = 0; i < lista.length; i++) {
      const fila = lista[i];
      if (!fila) continue;
      const articulo = texto(fila.articulo).toUpperCase();
      if (!articulo) continue;
      const estado = normalizarEstado(estados[articulo]);
      const cap = capturas[articulo] || {};
      const semanas = ventana.semanas.map(function (semana) {
        return { semana: semana, etiqueta: etiquetaSemana(semana), cantidad: noNegativo(cap[semana]) };
      });
      const base = noNegativo(fila.base);
      const atrasado = estado.atrasado;
      const suma = sumaSemanas(semanas);
      const esForzado = forzados[articulo] === true;
      if (!(esForzado || base > 0 || atrasado > 0 || suma > 0)) continue;
      const faltante = faltanteFinal(base, atrasado, semanas);
      filas.push({
        articulo: articulo,
        descripcion: texto(fila.descripcion),
        base: base,
        demandaNeta: numero(fila.demandaNeta),
        existencia: numero(fila.existencia),
        atrasado: atrasado,
        manualPendiente: estado.manualPendiente,
        semanas: semanas,
        pendiente: atrasado + suma,
        faltante: faltante,
        cubierto: faltante <= 0,
      });
    }
    // NO reordenar: las filas se muestran en el orden de entrada (primero las
    // que vienen de faltanteSemanalArticulosCompP2, que son COMP P2 ordenados
    // alfabeticamente, y al final se agregaran los forzados manuales).
    return { ventana: ventana, filas: filas };
  }

  return {
    CLASIFICACIONES: CLASIFICACIONES,
    CLASIFICACION_COMP_P2: CLASIFICACION_COMP_P2,
    CLASIFICACIONES_OCULTAS_FALTANTES: CLASIFICACIONES_OCULTAS_FALTANTES,
    DIAS_VENTANA: DIAS_VENTANA,
    normalizarClasificacion: normalizarClasificacion,
    clasificacionValida: clasificacionValida,
    visibleEnFaltantes: visibleEnFaltantes,
    esCompP2: esCompP2,
    fechaLocalISO: fechaLocalISO,
    normalizarFecha: normalizarFecha,
    sumarDias: sumarDias,
    lunesDe: lunesDe,
    esLunes: esLunes,
    etiquetaSemana: etiquetaSemana,
    ventanaSemanal: ventanaSemanal,
    demandaNeta: demandaNeta,
    baseFaltante: baseFaltante,
    sumaSemanas: sumaSemanas,
    pendienteTotal: pendienteTotal,
    faltanteFinal: faltanteFinal,
    filaVisible: filaVisible,
    estadoInicial: estadoInicial,
    normalizarEstado: normalizarEstado,
    normalizarControl: normalizarControl,
    agruparCapturas: agruparCapturas,
    desagruparCapturas: desagruparCapturas,
    descontarPendiente: descontarPendiente,
    confirmarRecepcion: confirmarRecepcion,
    procesarTablero: procesarTablero,
    construirTablero: construirTablero,
  };
});
