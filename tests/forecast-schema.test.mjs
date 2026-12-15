// =============================================================================
// LA MIGRACION DEL FORECAST (docs/schema-forecast.sql)
// =============================================================================
// Cuatro tablas y dos escritores, NUNCA cruzados:
//
//   forecast_bom / forecast_bom_estado   espejo de NetSuite -> SOLO Apps Script
//   forecasts / forecast_lineas          captura del usuario -> SOLO la pagina
//
// Lo que se vigila aqui, y por que:
//
// 1. LAS CUATRO TABLAS EXISTEN en el DDL y con las columnas que leen/escriben la
//    pagina y el motor. Una columna que el codigo manda y el DDL no declara da
//    400 en cada guardado (la leccion de ddl-inspection-history).
// 2. RLS ENCENDIDO Y NADA PARA ANON (RULE-SUP-015): el forecast es el plan de
//    compras de la planta.
// 3. UN SOLO ESCRITOR POR TABLA. `forecast_bom` y `forecast_bom_estado` no
//    llevan policy de escritura: aunque haya sesion, la pagina no puede tocarlas.
// 4. NOMBRE UNICO y borrado en cascada: dos forecasts no se confunden y borrar
//    uno no deja lineas huerfanas.
// 5. LA WHITELIST del espejo: sin esas dos filas, `ingesta_mirror` rechaza la
//    corrida del BOM.
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

const sql = await readFile(path.resolve("docs/schema-forecast.sql"), "utf8");

function cuerpoTabla(nombre) {
  const marca = "create table if not exists public." + nombre + " (";
  const inicio = sql.indexOf(marca);
  assert.ok(inicio >= 0, "falta la tabla " + nombre);
  const desde = inicio + marca.length;
  const fin = sql.indexOf("\n);", desde);
  assert.ok(fin > desde, "no se pudo cerrar el cuerpo de " + nombre);
  return sql.slice(desde, fin);
}

function columnasDe(nombre) {
  const cuerpo = cuerpoTabla(nombre);
  const columnas = [];
  for (const linea of cuerpo.split("\n")) {
    const m = /^\s{2}([a-z_][a-z0-9_]*)\s+/.exec(linea);
    if (!m) continue;
    if (/^(constraint|primary|unique|foreign|check)$/i.test(m[1])) continue;
    columnas.push(m[1]);
  }
  return columnas;
}

function politicas() {
  const salida = [];
  const re = /create policy\s+([a-z0-9_]+)\s+on public\.([a-z0-9_]+)\s+for\s+([a-z]+)([\s\S]*?);/gi;
  let m;
  while ((m = re.exec(sql))) {
    salida.push({ nombre: m[1], tabla: m[2], cmd: m[3].toLowerCase(), cuerpo: m[4] });
  }
  return salida;
}

const TABLAS = ["forecast_bom", "forecast_bom_estado", "forecasts", "forecast_lineas"];

test("las cuatro tablas del forecast existen", () => {
  for (const tabla of TABLAS) {
    assert.ok(sql.includes("create table if not exists public." + tabla + " ("), "falta " + tabla);
  }
});

test("las columnas que leen y escriben la pagina y el motor estan en el DDL", () => {
  // Lector (supabase-reader.js) y escritor (supabase-writer.js) mandan/piden estas.
  const esperadas = {
    forecast_bom: ["np", "componente", "cantidad", "unidad", "componente_es_ensamble", "revision", "actualizado_en"],
    forecast_bom_estado: ["id", "sincronizado_en", "filas", "avisos"],
    forecasts: ["id", "nombre", "mes_inicio", "meses", "creado_por", "creado_en", "actualizado_en"],
    forecast_lineas: ["id", "forecast_id", "np", "mes", "cantidad", "actualizado_en"],
  };
  for (const [tabla, columnas] of Object.entries(esperadas)) {
    const reales = columnasDe(tabla);
    for (const columna of columnas) {
      assert.ok(reales.includes(columna), tabla + " no declara " + columna);
    }
  }
});

test("RLS encendido en las cuatro y ninguna politica para anon", () => {
  for (const tabla of TABLAS) {
    assert.match(sql, new RegExp("alter table public\\." + tabla + " enable row level security"), "falta RLS en " + tabla);
  }
  const todas = politicas();
  for (const p of todas) {
    assert.doesNotMatch(p.cuerpo, /\banon\b/, "la politica " + p.nombre + " abre a anon");
    assert.match(p.cuerpo, /\bauthenticated\b/, "la politica " + p.nombre + " no es para authenticated");
  }
});

test("un solo escritor por tabla: el BOM lo escribe la pagina desde 2026-12-15", () => {
  const todas = politicas();
  const delBom = todas.filter((p) => p.tabla === "forecast_bom" || p.tabla === "forecast_bom_estado");
  assert.ok(delBom.length >= 2, "faltan las policies de lectura del BOM");
  // El DDL original dejaba el BOM en manos de Apps Script (solo select). La
  // migracion del 2026-12-15 le da la escritura a la pagina, porque el maestro
  // de NetSuite esta casi vacio: ver forecast-bom-editable y su prueba.
  for (const p of delBom) {
    assert.equal(p.cmd, "select", p.tabla + " solo puede tener select en este archivo");
  }
  const deForecasts = todas.filter((p) => p.tabla === "forecasts" || p.tabla === "forecast_lineas");
  assert.ok(deForecasts.some((p) => p.cmd === "all" || p.cmd === "insert"), "la pagina tiene que poder escribir sus tablas");
});

test("el nombre del forecast es unico y las cantidades no son negativas", () => {
  assert.match(cuerpoTabla("forecasts"), /unique \(nombre\)/, "falta el unique de nombre");
  assert.match(cuerpoTabla("forecasts"), /check \(meses between 1 and 24\)/);
  assert.match(cuerpoTabla("forecasts"), /extract\(day from mes_inicio\) = 1/);
  assert.match(cuerpoTabla("forecast_lineas"), /check \(cantidad >= 0\)/);
  assert.match(cuerpoTabla("forecast_lineas"), /extract\(day from mes\) = 1/);
  assert.match(cuerpoTabla("forecast_bom"), /check \(cantidad >= 0\)/);
});

test("borrar un forecast se lleva sus lineas (on delete cascade)", () => {
  assert.match(cuerpoTabla("forecast_lineas"), /references public\.forecasts\(id\) on delete cascade/);
  assert.match(cuerpoTabla("forecast_lineas"), /unique \(forecast_id, np, mes\)/);
});

test("la whitelist del espejo trae las dos tablas del BOM y la migracion las saca", async () => {
  assert.match(sql, /insert into public\.ingesta_mirror_whitelist[\s\S]*'forecast_bom'[\s\S]*'forecast_bom_estado'/);
  // 2026-12-15: el BOM deja de ser espejo. Si siguiera en la whitelist, la
  // siguiente sincronizacion de NetSuite borraria lo que capturo la planta.
  const migracion = await readFile(path.resolve("docs/schema-forecast-bom-editable.sql"), "utf8");
  assert.match(migracion, /delete from public\.ingesta_mirror_whitelist[\s\S]*where tabla in \('forecast_bom', 'forecast_bom_estado'\)/);
});
