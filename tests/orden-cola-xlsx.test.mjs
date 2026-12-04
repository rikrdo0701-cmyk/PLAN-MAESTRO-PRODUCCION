/**
 * LECTOR XLSX DE LA COLA (RULE-PLAN-017).
 *
 * Prueba la pieza con mas superficie sin depender de Excel ni de librerias: arma el ZIP a
 * mano con STORE (lo que exporta la pagina) y con DEFLATE (lo que guarda Excel), y verifica
 * que el lector devuelva las hojas, los textos compartidos, las entidades y los numeros.
 *
 * Tambien fija los rechazos limpios: .xls viejo, archivo que no es ZIP y hoja compartida con
 * guia fonetica (<rPh>) que no debe duplicar texto.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";

const source = await readFile(path.resolve("src/web/planning/xlsx-reader.js"), "utf8");
const contexto = {
  globalThis: {},
  TextDecoder,
  TextEncoder,
  DecompressionStream,
  Blob,
  Response,
};
vm.runInNewContext(source, contexto, { filename: "xlsx-reader.js" });
const reader = contexto.globalThis.PlanningXlsx;

const encoder = new TextEncoder();

function u16(valor) {
  const bytes = new Uint8Array(2);
  new DataView(bytes.buffer).setUint16(0, valor, true);
  return bytes;
}

function u32(valor) {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, valor >>> 0, true);
  return bytes;
}

function concatenar(partes) {
  const total = partes.reduce((suma, parte) => suma + parte.length, 0);
  const salida = new Uint8Array(total);
  let posicion = 0;
  for (const parte of partes) {
    salida.set(parte, posicion);
    posicion += parte.length;
  }
  return salida;
}

async function comprimir(datos) {
  const stream = new Blob([datos]).stream().pipeThrough(new CompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function armarZip(archivos, metodo) {
  const locales = [];
  const centrales = [];
  let offset = 0;
  for (const archivo of archivos) {
    const nombre = encoder.encode(archivo.nombre);
    const crudo = encoder.encode(archivo.contenido);
    const datos = metodo === 8 ? await comprimir(crudo) : crudo;
    const local = concatenar([
      u32(0x04034b50),
      u16(20),
      u16(0),
      u16(metodo),
      u16(0),
      u16(0),
      u32(0),
      u32(datos.length),
      u32(crudo.length),
      u16(nombre.length),
      u16(0),
      nombre,
      datos,
    ]);
    const central = concatenar([
      u32(0x02014b50),
      u16(20),
      u16(20),
      u16(0),
      u16(metodo),
      u16(0),
      u16(0),
      u32(0),
      u32(datos.length),
      u32(crudo.length),
      u16(nombre.length),
      u16(0),
      u16(0),
      u16(0),
      u16(0),
      u32(0),
      u32(offset),
      nombre,
    ]);
    locales.push(local);
    centrales.push(central);
    offset += local.length;
  }
  const directorio = concatenar(centrales);
  const fin = concatenar([
    u32(0x06054b50),
    u16(0),
    u16(0),
    u16(archivos.length),
    u16(archivos.length),
    u32(directorio.length),
    u32(offset),
    u16(0),
  ]);
  return concatenar([...locales, directorio, fin]);
}

function archivosDePrueba() {
  return [
    {
      nombre: "[Content_Types].xml",
      contenido: `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>`,
    },
    {
      nombre: "_rels/.rels",
      contenido: `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    },
    {
      nombre: "xl/workbook.xml",
      contenido: `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Cola" sheetId="1" r:id="rId1"/><sheet name="control" sheetId="2" state="hidden" r:id="rId2"/></sheets></workbook>`,
    },
    {
      nombre: "xl/_rels/workbook.xml.rels",
      contenido: `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>`,
    },
    {
      nombre: "xl/sharedStrings.xml",
      contenido: `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>OT</t></si><si><t>Articulo</t></si><si><r><t>Desc</t></r><r><t>ripci</t></r><rPh sb="0" eb="2"><t>で</t></rPh><t>ón</t></si><si><t>7890</t></si></sst>`,
    },
    {
      nombre: "xl/worksheets/sheet1.xml",
      contenido: `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Orden</t></is></c><c r="B1" t="inlineStr"><is><t>OT</t></is></c><c r="C1" t="inlineStr"><is><t>Articulo</t></is></c></row><row r="2"><c r="A2"><v>1</v></c><c r="B2" t="inlineStr"><is><t xml:space="preserve"> 4563 </t></is></c><c r="C2" t="inlineStr"><is><t>A&amp;B</t></is></c></row><row r="3"><c r="A3"><v>2</v></c><c r="B3" t="s"><v>3</v></c><c r="C3" t="s"><v>2</v></c></row><row r="4" hidden="1"><c r="A4"><v>3</v></c><c r="B4" t="inlineStr"><is><t>1111</t></is></c></row></sheetData></worksheet>`,
    },
    {
      nombre: "xl/worksheets/sheet2.xml",
      contenido: `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>sello</t></is></c><c r="B1" t="inlineStr"><is><t>plan-produccion-cola-sello-v1</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>revision</t></is></c><c r="B2"><v>4093</v></c></row><row r="3"><c r="A3" t="inlineStr"><is><t>total</t></is></c><c r="B3"><v>2</v></c></row></sheetData></worksheet>`,
    },
  ];
}

for (const metodo of [0, 8]) {
  test(`lee el libro armado con metodo ${metodo} (STORE y DEFLATE)`, async () => {
    const bytes = await armarZip(archivosDePrueba(), metodo);
    const libro = await reader.leerLibro(bytes);
    assert.equal(libro.hojas.length, 2);
    assert.equal(libro.hojas[0].nombre, "Cola");
    assert.equal(libro.hojas[0].oculta, false);
    assert.equal(libro.hojas[1].nombre, "control");
    assert.equal(libro.hojas[1].oculta, true);
    assert.equal(libro.hojas[0].filas[1][1], " 4563 ");
    assert.equal(libro.hojas[0].filas[1][2], "A&B");
    assert.equal(libro.hojas[0].filas[2][1], "7890");
    // <rPh> no se concatena: el texto es "Descripción", no "Descripciónで".
    assert.equal(libro.hojas[0].filas[2][2], "Descripción");
    assert.deepEqual(Array.from(libro.hojas[0].filasOcultas), [4]);
    assert.equal(libro.hojas[1].filas[1][1], "4093");
  });
}

test("rechaza un Excel viejo o protegido con un mensaje propio", async () => {
  const bytes = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0, 0, 0, 0]);
  await assert.rejects(() => reader.leerLibro(bytes), (error) => error.codigo === "XLSX_OLE");
});

test("rechaza un archivo que no es ZIP", async () => {
  const bytes = encoder.encode("esto es un csv renombrado");
  await assert.rejects(() => reader.leerLibro(bytes), (error) => error.codigo === "XLSX_NO_ZIP");
});

test("rechaza un ZIP sin libro de Excel", async () => {
  const bytes = await armarZip([{ nombre: "hola.txt", contenido: "hola" }], 0);
  await assert.rejects(() => reader.leerLibro(bytes), (error) => error.codigo === "XLSX_SIN_LIBRO");
});
