// =============================================================================
// EL BOM DEL FORECAST ES PROPIO (docs/schema-forecast-bom-editable.sql)
// =============================================================================
// Decision del usuario 2026-12-15, con la medicion en la mano: el BOM maestro de
// NetSuite tiene 2140 lineas para 2123 BOM (maximo 10, promedio 1.5). El reporte
// se arma con un BOM propio, sembrado del historico de OTs.
//
// Lo que se vigila aqui:
//
// 1. EL DDL cambia el dueno de la escritura: `forecast_bom` gana policy para
//    authenticated y SALE de la whitelist de ingesta_mirror. Si se quedara ahi,
//    la siguiente sincronizacion de NetSuite borraria el BOM de la planta.
// 2. LA SIEMBRA NO PISA LO MANUAL. Es el contrato de `sembrarBom` y la razon por
//    la que `origen` existe.
// 3. Ninguna escritura sin sesion (RULE-SUP-015).
// 4. El estado del BOM solo se escribe cuando de verdad se sembro algo.
import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import path from "node:path";

const fuenteEscritor = await readFile(path.resolve("src/web/shared/supabase-writer.js"), "utf8");
const ddl = await readFile(path.resolve("docs/schema-forecast-bom-editable.sql"), "utf8");

const URL_FALSA = "https://ejemplo.supabase.co";
const CLAVE_FALSA = "sb_publishable_esto-no-es-real";
const JWT_FALSO = "jwt-de-pruebas.eyJzdWIiOiJ1dWlkLWRlLXBydWViYSJ9.firma-que-no-es-real";
const CORREO = "planta@ejemplo.com";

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

function escritor({ token = JWT_FALSO, responder } = {}) {
  const llamadas = [];
  const contexto = {
    console, AbortController, setTimeout, clearTimeout, Math, Date, JSON, Object, Array,
    Promise, String, Number, Boolean, Error, RegExp, isFinite, parseInt, encodeURIComponent, atob,
    PPSupabaseAuth: { token: async () => token, configurado: true, correoSesion: () => CORREO },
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
      return responder ? responder(registro) : contestando(201, []);
    },
  };
  contexto.globalThis = contexto;
  vm.createContext(contexto);
  vm.runInContext(fuenteEscritor, contexto, { filename: "supabase-writer.js" });
  const api = contexto.PPSupabaseWriter;
  api.configure({ url: URL_FALSA, anonKey: CLAVE_FALSA });
  return { writer: api, llamadas };
}

const LINEA_SEMBRADA = { np: "NP1", componente: "MAT", cantidad: 0.127, unidad: "KG", origen: "historico" };

test("el DDL le da la escritura a la pagina y saca el BOM de la whitelist del espejo", () => {
  assert.match(ddl, /create policy forecast_bom_write_authenticated\s+on public\.forecast_bom for all\s+to authenticated/);
  assert.match(ddl, /delete from public\.ingesta_mirror_whitelist[\s\S]*'forecast_bom'/);
  assert.match(ddl, /add column if not exists origen text not null default 'manual'/);
  assert.match(ddl, /check \(origen in \('manual', 'historico', 'netsuite'\)\)/);
  // Y nada para anon.
  assert.doesNotMatch(ddl, /to anon/);
});

test("guardar una linea del BOM la deja como manual y le pone quien edito", async () => {
  const { writer, llamadas } = escritor();
  const informe = await writer.guardarBomLinea({ np: "np1", componente: "mat", cantidad: 2, unidad: "KG" });
  assert.equal(informe.ok, true);
  const envio = llamadas[0];
  assert.equal(envio.metodo, "POST");
  assert.equal(envio.tabla, "forecast_bom");
  assert.match(envio.url, /on_conflict=np%2Ccomponente/);
  assert.equal(envio.cuerpo.np, "NP1", "el codigo se normaliza a mayusculas");
  assert.equal(envio.cuerpo.componente, "MAT");
  assert.equal(envio.cuerpo.origen, "manual");
  assert.equal(envio.cuerpo.actualizado_por, CORREO);
});

test("una linea que se contiene a si misma no se guarda", async () => {
  const { writer, llamadas } = escritor();
  const informe = await writer.guardarBomLinea({ np: "NP1", componente: "NP1", cantidad: 1 });
  assert.equal(informe.ok, false);
  assert.match(informe.motivo, /contenerse/);
  assert.equal(llamadas.length, 0);
});

test("una cantidad que no es numero no se guarda", async () => {
  const { writer, llamadas } = escritor();
  const informe = await writer.guardarBomLinea({ np: "NP1", componente: "MAT", cantidad: "dos" });
  assert.equal(informe.ok, false);
  assert.equal(llamadas.length, 0);
});

test("borrar una linea es un DELETE por np y componente", async () => {
  const { writer, llamadas } = escritor({ responder: () => contestando(204, "") });
  const informe = await writer.borrarBomLinea("np1", "mat");
  assert.equal(informe.ok, true);
  assert.equal(llamadas[0].metodo, "DELETE");
  assert.match(llamadas[0].url, /np=eq\.NP1&componente=eq\.MAT/);
});

test("sembrar escribe el historico y NO pisa las lineas manuales", async () => {
  const { writer, llamadas } = escritor();
  const informe = await writer.sembrarBom(
    [
      LINEA_SEMBRADA,
      { np: "NP1", componente: "OTRO", cantidad: 1, origen: "historico" },
      { np: "NP2", componente: "MAT", cantidad: 3, origen: "historico" },
    ],
    { clavesManuales: ["NP1|OTRO"], avisos: [{ tipo: "ot_sin_piezas", cantidad: 2 }] }
  );
  assert.equal(informe.ok, true);
  assert.equal(informe.respetadas, 1, "la manual se respeta");
  assert.equal(informe.escritas, 2);
  const post = llamadas.find((l) => l.tabla === "forecast_bom");
  assert.equal(post.cuerpo.length, 2);
  assert.deepEqual(post.cuerpo.map((f) => f.np + "|" + f.componente), ["NP1|MAT", "NP2|MAT"]);
  assert.equal(post.cuerpo[0].origen, "historico");
  assert.equal(post.cuerpo[0].actualizado_por, null, "la siembra no firma como si fuera una persona");
  const estado = llamadas.find((l) => l.tabla === "forecast_bom_estado");
  assert.equal(estado.cuerpo.id, "unico");
  assert.equal(estado.cuerpo.filas, 2);
  assert.equal(estado.cuerpo.actualizado_por, CORREO);
  assert.equal(estado.cuerpo.avisos.length, 1, "los avisos del motor viajan al estado");
});

test("sembrar sin nada nuevo no toca el estado del BOM", async () => {
  const { writer, llamadas } = escritor();
  const informe = await writer.sembrarBom([LINEA_SEMBRADA], { clavesManuales: ["NP1|MAT"] });
  assert.equal(informe.ok, true);
  assert.equal(informe.escritas, 0);
  assert.equal(llamadas.length, 0, "no se escribe ni el estado: no se sembro nada");
  assert.ok(informe.avisos.some((a) => /ya estan capturadas a mano/.test(a)));
});

test("sembrar sin sesion no escribe nada", async () => {
  const { writer, llamadas } = escritor({ token: null });
  const informe = await writer.sembrarBom([LINEA_SEMBRADA]);
  assert.equal(informe.ok, false);
  assert.match(informe.motivo, /sesion/);
  assert.equal(llamadas.length, 0);
});

test("sembrar manda lotes: 1200 lineas son tres pedidos, no uno gigante", async () => {
  const { writer, llamadas } = escritor();
  const muchas = Array.from({ length: 1200 }, (_, i) => ({
    np: "NP" + i, componente: "MAT", cantidad: 1,
  }));
  const informe = await writer.sembrarBom(muchas);
  assert.equal(informe.escritas, 1200);
  const pedidos = llamadas.filter((l) => l.tabla === "forecast_bom");
  assert.equal(pedidos.length, 3);
  assert.deepEqual(pedidos.map((p) => p.cuerpo.length), [500, 500, 200]);
});
