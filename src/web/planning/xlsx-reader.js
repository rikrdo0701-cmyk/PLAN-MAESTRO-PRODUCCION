/**
 * LECTOR XLSX NATIVO (sin dependencias) PARA LA COLA "PLANEADO / POR PLANEAR".
 *
 * La pagina exporta la cola a .xlsx y la persona la reordena en Excel; este modulo lee
 * ese archivo de vuelta. No usa DOMParser ni librerias: recorre el ZIP a mano y extrae
 * el texto de las hojas con expresiones regulares, para poder probarlo en Node sin
 * navegador (tests/orden-cola-xlsx.test.mjs) y para no agregar una dependencia.
 *
 * SOLO DEVUELVE TEXTO. No interpreta el orden, no valida la cola y no toca estado: eso
 * vive en la pagina (importQueueXlsx) y en planning-workflow-core.
 *
 * LECTURA DEL ZIP: los tamanos salen del DIRECTORIO CENTRAL, no de la cabecera local.
 * Es a proposito: Excel y varios escritores usan "data descriptor" (bit 3) y dejan los
 * tamanos de la cabecera local en cero; el directorio central siempre los tiene.
 *
 * METODOS: 0 (STORE, el que usa buildZipBytes de la pagina) y 8 (DEFLATE, el que usa
 * Excel al guardar) con DecompressionStream("deflate-raw"). Si el navegador no lo tiene,
 * se rechaza con un mensaje claro; nunca se intenta "adivinar".
 */
(function initPlanningXlsx(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.PlanningXlsx = api;
  if (typeof window !== "undefined") window.PlanningXlsx = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function createPlanningXlsx() {
  "use strict";

  const LIMITE_ARCHIVO = 10 * 1024 * 1024;
  const LIMITE_ENTRADAS = 200;
  const LIMITE_FILAS = 5000;
  const LIMITE_DESCOMPRIMIDO = 20 * 1024 * 1024;

  const FIRMA_ZIP = 0x04034b50;
  const FIRMA_CENTRAL = 0x02014b50;
  const FIRMA_EOCD = 0x06054b50;
  const FIRMA_OLE = [0xd0, 0xcf, 0x11, 0xe0];

  function errorXlsx(mensaje, codigo) {
    const error = new Error(mensaje);
    error.codigo = codigo || "XLSX";
    return error;
  }

  function aBytes(fuente) {
    // ArrayBuffer.isView y toString funcionan entre realms (el modulo se prueba en vm);
    // `instanceof` no: un Uint8Array del test no es instancia del Uint8Array del vm.
    if (fuente && ArrayBuffer.isView(fuente)) {
      return new Uint8Array(fuente.buffer, fuente.byteOffset, fuente.byteLength);
    }
    if (fuente && Object.prototype.toString.call(fuente) === "[object ArrayBuffer]") {
      return new Uint8Array(fuente);
    }
    throw errorXlsx("El archivo no llegó como bytes.", "XLSX_BYTES");
  }

  function esOle(bytes) {
    return bytes.length >= 4 && FIRMA_OLE.every((valor, indice) => bytes[indice] === valor);
  }

  function decodificarXml(texto) {
    return String(texto || "")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&#x([0-9a-fA-F]+);/g, (todo, hex) => {
        const codigo = parseInt(hex, 16);
        return Number.isFinite(codigo) ? String.fromCodePoint(codigo) : todo;
      })
      .replace(/&#(\d+);/g, (todo, decimal) => {
        const codigo = parseInt(decimal, 10);
        return Number.isFinite(codigo) ? String.fromCodePoint(codigo) : todo;
      })
      // El &amp; va al final: si fuera primero, "&amp;lt;" se convertiria en "<".
      .replace(/&amp;/g, "&");
  }

  function atributo(tag, nombre) {
    const escapado = String(nombre).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const coincidencia = String(tag || "").match(new RegExp("(?:^|\\s)" + escapado + "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)')"));
    if (!coincidencia) return "";
    return decodificarXml(coincidencia[1] != null ? coincidencia[1] : coincidencia[2]);
  }

  function textoDeTagsT(xml) {
    // <rPh> es la guia fonetica del japones: si se concatena, el texto sale duplicado.
    const limpio = String(xml || "").replace(/<(?:\w+:)?rPh\b[\s\S]*?<\/(?:\w+:)?rPh>/g, "");
    const partes = [];
    const re = /<(?:\w+:)?t\b[^>]*>([\s\S]*?)<\/(?:\w+:)?t>/g;
    let coincidencia;
    while ((coincidencia = re.exec(limpio))) partes.push(decodificarXml(coincidencia[1]));
    return partes.join("");
  }

  function columnaDeRef(ref) {
    const letras = String(ref || "").match(/^[A-Za-z]+/);
    if (!letras) return -1;
    let indice = 0;
    for (const letra of letras[0].toUpperCase()) indice = indice * 26 + (letra.charCodeAt(0) - 64);
    return indice - 1;
  }

  function nombreNormalizado(nombre) {
    return String(nombre || "").trim().toLowerCase();
  }

  function resolverRuta(destino, entradas) {
    const objetivo = String(destino || "").replace(/\\/g, "/").trim();
    if (!objetivo) return "";
    const candidatos = [];
    if (objetivo.startsWith("/")) {
      candidatos.push(objetivo.slice(1));
    } else {
      candidatos.push("xl/" + objetivo);
      candidatos.push(objetivo);
    }
    const resolver = (ruta) => {
      const partes = [];
      for (const segmento of ruta.split("/")) {
        if (!segmento || segmento === ".") continue;
        if (segmento === "..") partes.pop();
        else partes.push(segmento);
      }
      return partes.join("/");
    };
    for (const candidato of candidatos) {
      const ruta = resolver(candidato);
      if (entradas.has(ruta)) return ruta;
    }
    return resolver(candidatos[0]);
  }

  async function inflarDeflate(datos) {
    if (typeof DecompressionStream !== "function") {
      throw errorXlsx("Este navegador no puede leer archivos .xlsx (no tiene DecompressionStream).", "XLSX_SIN_INFLADOR");
    }
    let stream;
    try {
      stream = new DecompressionStream("deflate-raw");
    } catch (error) {
      throw errorXlsx("Este navegador no puede leer archivos .xlsx (deflate-raw no disponible).", "XLSX_SIN_INFLADOR");
    }
    const lector = new Blob([datos]).stream().pipeThrough(stream);
    const inflado = await new Response(lector).arrayBuffer();
    return new Uint8Array(inflado);
  }

  function indiceZip(bytes) {
    if (!bytes.length) throw errorXlsx("El archivo está vacío.", "XLSX_VACIO");
    if (esOle(bytes)) {
      throw errorXlsx("El archivo es un Excel antiguo (.xls) o está protegido con contraseña. Guardalo como .xlsx sin contraseña.", "XLSX_OLE");
    }
    if (bytes.length > LIMITE_ARCHIVO) {
      throw errorXlsx("El archivo supera el máximo de 10 MB.", "XLSX_GRANDE");
    }
    if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
      throw errorXlsx("El archivo no es un .xlsx válido (no es un ZIP). Si lo exportaste de otra herramienta, volvé a exportarlo desde la página.", "XLSX_NO_ZIP");
    }
    const vista = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const minimo = Math.max(0, bytes.length - 22 - 65535);
    let eocd = -1;
    for (let posicion = bytes.length - 22; posicion >= minimo; posicion -= 1) {
      if (vista.getUint32(posicion, true) === FIRMA_EOCD) {
        eocd = posicion;
        break;
      }
    }
    if (eocd < 0) throw errorXlsx("El archivo está dañado: no se encontró el índice del ZIP.", "XLSX_SIN_EOCD");
    const totalEntradas = vista.getUint16(eocd + 10, true);
    const tamanoCentral = vista.getUint32(eocd + 12, true);
    const offsetCentral = vista.getUint32(eocd + 16, true);
    if (totalEntradas === 0xffff || tamanoCentral === 0xffffffff || offsetCentral === 0xffffffff) {
      throw errorXlsx("El archivo usa ZIP64, que este lector no soporta.", "XLSX_ZIP64");
    }
    if (totalEntradas > LIMITE_ENTRADAS) {
      throw errorXlsx("El archivo tiene demasiadas entradas internas.", "XLSX_ENTRADAS");
    }
    const entradas = new Map();
    let posicion = offsetCentral;
    for (let indice = 0; indice < totalEntradas; indice += 1) {
      if (posicion + 46 > bytes.length || vista.getUint32(posicion, true) !== FIRMA_CENTRAL) {
        throw errorXlsx("El archivo está dañado: el índice del ZIP no coincide.", "XLSX_CENTRAL");
      }
      const metodo = vista.getUint16(posicion + 10, true);
      const comprimido = vista.getUint32(posicion + 20, true);
      const descomprimido = vista.getUint32(posicion + 24, true);
      const largoNombre = vista.getUint16(posicion + 28, true);
      const largoExtra = vista.getUint16(posicion + 30, true);
      const largoComentario = vista.getUint16(posicion + 32, true);
      const offsetLocal = vista.getUint32(posicion + 42, true);
      if (comprimido === 0xffffffff || descomprimido === 0xffffffff || offsetLocal === 0xffffffff) {
        throw errorXlsx("El archivo usa ZIP64, que este lector no soporta.", "XLSX_ZIP64");
      }
      const nombre = new TextDecoder("utf-8").decode(bytes.subarray(posicion + 46, posicion + 46 + largoNombre));
      entradas.set(nombre.replace(/\\/g, "/"), { metodo, comprimido, descomprimido, offsetLocal });
      posicion += 46 + largoNombre + largoExtra + largoComentario;
    }
    return entradas;
  }

  async function extraer(bytes, entradas, nombre) {
    const entrada = entradas.get(nombre);
    if (!entrada) return null;
    const vista = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const offset = entrada.offsetLocal;
    if (offset + 30 > bytes.length || vista.getUint32(offset, true) !== FIRMA_ZIP) {
      throw errorXlsx("El archivo está dañado: falta la cabecera de " + nombre + ".", "XLSX_LOCAL");
    }
    const largoNombre = vista.getUint16(offset + 26, true);
    const largoExtra = vista.getUint16(offset + 28, true);
    const inicio = offset + 30 + largoNombre + largoExtra;
    const fin = inicio + entrada.comprimido;
    if (fin > bytes.length) throw errorXlsx("El archivo está incompleto: " + nombre + " se corta.", "XLSX_CORTADO");
    const datos = bytes.subarray(inicio, fin);
    if (entrada.metodo === 0) return datos;
    if (entrada.metodo === 8) {
      const inflado = await inflarDeflate(datos);
      if (inflado.length > LIMITE_DESCOMPRIMIDO) {
        throw errorXlsx("El archivo se descomprime demasiado (posible ZIP bomba).", "XLSX_BOMBA");
      }
      return inflado;
    }
    throw errorXlsx("El archivo usa un método de compresión no soportado.", "XLSX_METODO");
  }

  async function leerTexto(bytes, entradas, nombre) {
    const datos = await extraer(bytes, entradas, nombre);
    if (!datos) return null;
    return new TextDecoder("utf-8").decode(datos);
  }

  function leerHojas(workbookXml, relsXml, entradas) {
    const relaciones = new Map();
    for (const coincidencia of String(relsXml || "").matchAll(/<(?:\w+:)?Relationship\b[^>]*\/?>/g)) {
      const tag = coincidencia[0];
      const id = atributo(tag, "Id");
      const destino = atributo(tag, "Target");
      if (id && destino) relaciones.set(id, destino);
    }
    const hojas = [];
    for (const coincidencia of String(workbookXml || "").matchAll(/<(?:\w+:)?sheet\b[^>]*\/?>/g)) {
      const tag = coincidencia[0];
      const nombre = atributo(tag, "name");
      if (!nombre) continue;
      const rid = atributo(tag, "r:id") || atributo(tag, "id");
      const destino = relaciones.get(rid) || "";
      hojas.push({
        nombre,
        oculta: /hidden|veryHidden/i.test(atributo(tag, "state")),
        ruta: destino ? resolverRuta(destino, entradas) : "",
      });
    }
    return hojas;
  }

  function leerCompartidos(sharedXml) {
    const textos = [];
    for (const coincidencia of String(sharedXml || "").matchAll(/<(?:\w+:)?si\b[^>]*>([\s\S]*?)<\/(?:\w+:)?si>/g)) {
      textos.push(textoDeTagsT(coincidencia[1]));
    }
    return textos;
  }

  function leerFilas(sheetXml, compartidos) {
    const filas = [];
    const ocultas = [];
    for (const coincidencia of String(sheetXml || "").matchAll(/<(?:\w+:)?row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?row>)/g)) {
      const atributos = coincidencia[1] || "";
      const contenido = coincidencia[2] || "";
      const numero = Number(atributo("<row" + atributos + ">", "r"));
      if (Number.isFinite(numero) && numero > 0) {
        if (filas.length >= LIMITE_FILAS) throw errorXlsx("La hoja tiene más de " + LIMITE_FILAS + " filas.", "XLSX_FILAS");
        const indice = numero - 1;
        if (/^(1|true)$/i.test(atributo("<row" + atributos + ">", "hidden"))) ocultas.push(numero);
        const celdas = [];
        let secuencial = 0;
        for (const celda of contenido.matchAll(/<(?:\w+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/g)) {
          const tag = "<c" + (celda[1] || "") + ">";
          const cuerpo = celda[2] || "";
          const referencia = atributo(tag, "r");
          let columna = columnaDeRef(referencia);
          if (columna < 0) columna = secuencial;
          secuencial = columna + 1;
          const tipo = atributo(tag, "t");
          let valor = "";
          if (tipo === "inlineStr") {
            const is = cuerpo.match(/<(?:\w+:)?is\b[^>]*>([\s\S]*?)<\/(?:\w+:)?is>/);
            valor = is ? textoDeTagsT(is[1]) : "";
          } else {
            const v = cuerpo.match(/<(?:\w+:)?v\b[^>]*>([\s\S]*?)<\/(?:\w+:)?v>/);
            const crudo = v ? decodificarXml(v[1]) : "";
            if (tipo === "s") valor = compartidos[Number(crudo)] ?? "";
            else if (tipo === "b") valor = crudo === "1" ? "TRUE" : (crudo === "0" ? "FALSE" : crudo);
            else valor = crudo;
          }
          celdas[columna] = valor;
        }
        filas[indice] = Array.from(celdas, (valor) => valor == null ? "" : String(valor));
      }
    }
    // Rellena los huecos que dejan las filas/columnas ausentes sin cambiar la posicion.
    for (let indice = 0; indice < filas.length; indice += 1) if (!filas[indice]) filas[indice] = [];
    return { filas, ocultas };
  }

  async function leerLibro(fuente) {
    const bytes = aBytes(fuente);
    const entradas = indiceZip(bytes);
    const workbookXml = await leerTexto(bytes, entradas, "xl/workbook.xml");
    if (!workbookXml) throw errorXlsx("El archivo no tiene libro de Excel (falta xl/workbook.xml).", "XLSX_SIN_LIBRO");
    const relsXml = await leerTexto(bytes, entradas, "xl/_rels/workbook.xml.rels");
    const sharedXml = await leerTexto(bytes, entradas, "xl/sharedStrings.xml");
    const compartidos = leerCompartidos(sharedXml);
    const declaradas = leerHojas(workbookXml, relsXml, entradas);
    if (!declaradas.length) throw errorXlsx("El archivo no tiene hojas.", "XLSX_SIN_HOJAS");
    const hojas = [];
    for (const hoja of declaradas) {
      if (!hoja.ruta || !entradas.has(hoja.ruta)) continue;
      const sheetXml = await leerTexto(bytes, entradas, hoja.ruta);
      const { filas, ocultas } = leerFilas(sheetXml, compartidos);
      hojas.push({ nombre: hoja.nombre, oculta: hoja.oculta, filas, filasOcultas: ocultas });
    }
    if (!hojas.length) throw errorXlsx("El archivo no tiene hojas legibles.", "XLSX_SIN_HOJAS");
    return { hojas };
  }

  return {
    leerLibro,
    LIMITES: {
      archivo: LIMITE_ARCHIVO,
      entradas: LIMITE_ENTRADAS,
      filas: LIMITE_FILAS,
      descomprimido: LIMITE_DESCOMPRIMIDO,
    },
  };
});
