// =============================================================================
// LECTOR Y ESCRITOR DEL FORECAST (forecasts / forecast_lineas)
// =============================================================================
// El motor (forecast-core.js) ya se prueba con fixtures. Aqui se prueba la
// costura con Supabase, que es donde se pierden los datos sin que nadie lo note:
//
//   - el BOM se lee ENTERO (paginado), porque PostgREST corta en 1000;
//   - las lineas se guardan POR CELDA, con su clave (forecast_id, np, mes);
//   - vaciar una celda BORRA su fila (no se guardan ceros);
//   - sin sesion no se escribe nada (RULE-SUP-015);
//   - el nombre repetido se explica, no se deja salir el 409 crudo.
import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import path from "node:path";

const fuenteLector = await readFile(path.resolve("src/web/shared/supabase-reader.js"), "utf8");
const fuenteEscritor = await readFile(path.resolve("src/web/shared/supabase-writer.js"), "utf8");

const URL_FALSA = "https://ejemplo.supabase.co";
const CLAVE_FALSA = "sb_publishable_esto-no-es-real";
const JWT_FALSO = "jwt-de-pruebas.eyJzdWIiOiJ1dWlkLWRlLXBydWViYSJ9.firma-que-no-es-real";

function contestando(status, cuerpo) {
  const texto = typeof cuerpo === "string" ? cuerpo : JSON.stringify(cuerpo);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => texto,
    json: async () => JSON.parse(texto),
    headers: { get: () => null },
  };
}

function lector(respuestaPara) {
  const llamadas = [];
  const contexto = {
    console, Math, Date, JSON, Object, Array, Promise, String, Number, Boolean, Error, RegExp,
    isFinite, parseInt, encodeURIComponent, decodeURIComponent, setTimeout, clearTimeout,
    fetch: async (destino) => {
      const url = String(destino);
      llamadas.push(url);
      return respuestaPara(url);
    },
  };
  contexto.globalThis = contexto;
  vm.createContext(contexto);
  vm.runInContext(fuenteLector, contexto, { filename: "supabase-reader.js" });
  const api = contexto.PPSupabaseReader;
  api.configure({ url: URL_FALSA, anonKey: CLAVE_FALSA });
  return { reader: api, llamadas };
}

function escritor({ token = JWT_FALSO, responder } = {}) {
  const llamadas = [];
  const contexto = {
    console, AbortController, setTimeout, clearTimeout, Math, Date, JSON, Object, Array,
    Promise, String, Number, Boolean, Error, RegExp, isFinite, parseInt, encodeURIComponent, atob,
    PPSupabaseAuth: { token: async () => token, configurado: true },
    PPSupabaseReader: { isConfigured: () => true, config: () => ({ url: URL_FALSA, anonKey: CLAVE_FALSA }) },
    fetch: async (destino, opciones) => {
      const url = String(destino);
      const registro = {
        url,
        metodo: (opciones && opciones.method) || "GET",
        headers: (opciones && opciones.headers) || {},
        cuerpo: opciones && opciones.body ? JSON.parse(opciones.body) : null,
        tabla: decodeURIComponent(url.split("/rest/v1/")[1].split("?")[0]),
      };
      llamadas.push(registro);
      return responder ? responder(registro) : contestando(200, []);
    },
  };
  contexto.globalThis = contexto;
  vm.createContext(contexto);
  vm.runInContext(fuenteEscritor, contexto, { filename: "supabase-writer.js" });
  const api = contexto.PPSupabaseWriter;
  api.configure({ url: URL_FALSA, anonKey: CLAVE_FALSA });
  return { writer: api, llamadas };
}

test("el BOM se lee entero: pagina de 1000 en 1000 y exige un orden estable", async () => {
  const fila = (i) => ({
    np: "NP" + i, componente: "MAT", cantidad: 0.127, unidad: "KG",
    componente_es_ensamble: false, revision: "A",
  });
  const { reader, llamadas } = lector((url) => {
    const offset = Number((/offset=(\d+)/.exec(url) || [])[1] || 0);
    if (offset === 0) return contestando(200, Array.from({ length: 1000 }, (_, i) => fila(i)));
    return contestando(200, [fila(1000), fila(1001)]);
  });
  const filas = await reader.readForecastBom();
  assert.equal(filas.length, 1002, "se leyeron todas las paginas");
  assert.equal(llamadas.length, 2);
  assert.match(llamadas[0], /order=np\.asc%2Ccomponente\.asc|order=np\.asc,componente\.asc/);
  // El fraccionario no se redondea.
  assert.equal(filas[0].cantidad, 0.127);
  assert.equal(filas[0].componente_es_ensamble, false);
});

test("las lineas se piden por forecast y la fecha del mes viaja como texto", async () => {
  const { reader, llamadas } = lector(() => contestando(200, [
    { np: "NP1", mes: "2027-01-01", cantidad: 12 },
  ]));
  const lineas = await reader.readForecastLineas("abc-123");
  assert.equal(lineas.length, 1);
  assert.equal(lineas[0].mes, "2027-01-01");
  assert.equal(lineas[0].cantidad, 12);
  assert.match(llamadas[0], /forecast_id=eq\.abc-123/);
});

test("el estado del BOM vacio se devuelve como null, no como una fila inventada", async () => {
  const { reader } = lector(() => contestando(200, []));
  assert.equal(await reader.readForecastBomEstado(), null);
});

test("crear un forecast manda mes_inicio dia 1 y devuelve la fila guardada", async () => {
  const { writer, llamadas } = escritor({
    responder: (registro) => contestando(201, [{
      id: "f-1", nombre: "Compras Q1", mes_inicio: "2027-01-01", meses: 12,
    }]),
  });
  const informe = await writer.guardarForecast({ nombre: "Compras Q1", mesInicio: "2027-01", meses: 12 });
  assert.equal(informe.ok, true);
  assert.equal(informe.fila.id, "f-1");
  assert.equal(llamadas.length, 1);
  assert.equal(llamadas[0].metodo, "POST");
  assert.equal(llamadas[0].tabla, "forecasts");
  assert.equal(llamadas[0].cuerpo.mes_inicio, "2027-01-01");
  assert.equal(llamadas[0].cuerpo.nombre, "Compras Q1");
});

test("un nombre repetido se explica con una frase, no con el 409 crudo", async () => {
  const { writer } = escritor({
    responder: () => contestando(409, { code: "23505", message: "duplicate key value violates unique constraint" }),
  });
  const informe = await writer.guardarForecast({ nombre: "Compras Q1", mesInicio: "2027-01", meses: 12 });
  assert.equal(informe.ok, false);
  assert.ok(informe.avisos.some((a) => /nombres son unicos/i.test(a)), "tiene que decir que el nombre ya existe");
});

test("renombrar es un PATCH por id, con la fecha de actualizacion", async () => {
  const { writer, llamadas } = escritor({ responder: () => contestando(200, [{ id: "f-1", nombre: "Nuevo" }]) });
  const informe = await writer.guardarForecast({ id: "f-1", nombre: "Nuevo", mesInicio: "2027-01", meses: 24 });
  assert.equal(informe.ok, true);
  assert.equal(llamadas[0].metodo, "PATCH");
  assert.match(llamadas[0].url, /id=eq\.f-1/);
  assert.equal(llamadas[0].cuerpo.meses, 24);
  assert.ok(llamadas[0].cuerpo.actualizado_en, "tiene que sellar la actualizacion");
});

test("borrar un forecast es un DELETE por id; las lineas se van en cascada", async () => {
  const { writer, llamadas } = escritor({ responder: () => contestando(204, "") });
  const informe = await writer.borrarForecast("f-1");
  assert.equal(informe.ok, true);
  assert.equal(llamadas[0].metodo, "DELETE");
  assert.equal(llamadas[0].tabla, "forecasts");
  assert.match(llamadas[0].url, /id=eq\.f-1/);
});

test("guardar celdas: UPSERT de las que tienen cantidad y DELETE de las vaciadas", async () => {
  const { writer, llamadas } = escritor({ responder: () => contestando(201, []) });
  const informe = await writer.guardarLineasForecast("f-1", [
    { np: "NP1", mes: "2027-01-01", cantidad: 5 },
    { np: "NP2", mes: "2027-02-01", cantidad: 0 },
  ]);
  assert.equal(informe.ok, true);
  const post = llamadas.find((l) => l.metodo === "POST");
  const del = llamadas.find((l) => l.metodo === "DELETE");
  assert.equal(post.tabla, "forecast_lineas");
  assert.match(post.url, /on_conflict=forecast_id%2Cnp%2Cmes/);
  assert.equal(post.cuerpo.length, 1, "solo sube la celda con cantidad");
  assert.equal(post.cuerpo[0].forecast_id, "f-1");
  assert.equal(del.tabla, "forecast_lineas");
  assert.match(del.url, /forecast_id=eq\.f-1&np=eq\.NP2&mes=eq\.2027-02-01/);
});

test("sin sesion no se escribe nada: ni un POST de prueba", async () => {
  const { writer, llamadas } = escritor({ token: null });
  const informe = await writer.guardarForecast({ nombre: "Compras Q1", mesInicio: "2027-01" });
  assert.equal(informe.ok, false);
  assert.match(informe.motivo, /sesion/);
  assert.equal(llamadas.length, 0);
});

test("sin nombre no se crea el forecast", async () => {
  const { writer, llamadas } = escritor();
  const informe = await writer.guardarForecast({ nombre: "   ", mesInicio: "2027-01" });
  assert.equal(informe.ok, false);
  assert.match(informe.motivo, /nombre/);
  assert.equal(llamadas.length, 0);
});
