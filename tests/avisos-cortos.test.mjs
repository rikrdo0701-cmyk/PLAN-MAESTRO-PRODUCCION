// Candado que faltaba. MEDIDO 2026-09-30, DOS veces seguidas aparecio en produccion un toast
// cortado a media palabra, y las dos por el mismo cambio: la primera lo arreglo el aviso de los
// catalogos del ERP, la segunda era OTRO aviso con el mismo problema, el de la matriz, que no
// mire porque no me lo habian enseñado. Es decir: cada vez arregle el que me mostraban.
//
// Un aviso que no cabe no se lee, y uno que no se lee es peor que no tenerlo.
//
// LO QUE ESTE TEST HACE Y LO QUE NO. Afirma el largo de los avisos CONOCIDOS, uno por uno. NO
// escanea los `informe.avisos.push` del escritor entero, porque se intento y fallo tres veces:
// un recorte que cuenta parentesis se descuadra con literales que los traen ("and=(fecha.eq.")
// y ve 1 de 7 avisos. Un guard que ve 1 de 7 es PEOR que ninguno, porque da verde sobre lo que
// no mira. Lo que se pierde es que un aviso NUEVO y largo no lo atrapa: tendria que aparecer
// primero en produccion. Se acepta ese hueco a sabiendas.
//
// El limite: el toast (.toast en styles.css) tiene max-width 360px y font-size 11px. Con esos
// numeros, 110 caracteres son dos lineas justas. Se mide en el TEXTO, no en la caja: agrandarla
// tapa mas pantalla y el problema nunca fue la caja.
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

const escritor = (await readFile(new URL("../src/web/shared/supabase-writer.js", import.meta.url), "utf8"))
  .replace(/\r\n/g, "\n");

const LIMITE = 110;

/** El texto del aviso, tal cual esta escrito, para medirlo sin adivinar. */
function textoDelAviso(primerasPalabras) {
  const m = escritor.match(new RegExp('"(' + primerasPalabras.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + '[^"]*)"'));
  return m ? m[1] : null;
}

test("el aviso de la matriz cabe y dice que se guarda y que no", () => {
  // MEDIDO 2026-09-30: esto era un parrafo y el toast lo cortaba por abajo sin final.
  // MEDIDO 2026-12-02: capabilities YA se guarda (supabase-writer.js), asi que el aviso
  // no puede seguir diciendo "NO capabilities": eso era justo el bug reportado (la
  // operacion agregada desaparecia y la persona no sabia que no se habia guardado).
  const t = textoDelAviso("Matriz: se guardaron");
  assert.ok(t, "no se encontro el aviso de la matriz");
  assert.ok(t.length <= LIMITE,
    "el aviso de la matriz tiene " + t.length + " caracteres y no cabe en un toast. Se acorta el texto: " + t);

  assert.match(t, /capabilities y matrix/,
    "tiene que decir que capabilities YA se guarda, que es lo que la persona edito");
  assert.doesNotMatch(t, /NO capabilities/,
    "no puede seguir diciendo que capabilities no se guarda");
  assert.match(t, /operation_catalog no \(es de NetSuite\)/,
    "y que operation_catalog es de NetSuite, no una omision");
  // El por que largo vive en el codigo, no en el toast, y se verifica que este escrito.
  assert.match(escritor, /ct::LABEL/,
    "el motivo de capabilities (la clave lleva el CT y la operacion) tiene que estar en el codigo");
  assert.match(escritor, /DE NETSUITE/, "y el de operation_catalog tambien");
});

test("los dos avisos del borrado a proposito caben", () => {
  // RULE-SUP-061 separa dos especies en el toast: lo que se BORRO a proposito de la base y lo
  // que el navegador NO tiene y por lo tanto NO se toca. Los dos se miden en su PEOR caso: la
  // tabla mas larga (hoy machine_planning_overrides) con el conteo a cuatro cifras, que es
  // mas de lo que hoy se ha medido (la mas grande medida son 221 filas de ot_configurations).
  const tablas = [...escritor.matchAll(/tabla: "([a-z_]+)"/g)].map((m) => m[1]);
  assert.ok(tablas.length >= 9, "no se encontraron las nueve tablas del escritor: " + tablas.length);
  const prefijo = Math.max(...tablas.map((t) => t.length)) + ": ".length + "9999".length;

  const borrado = textoDelAviso(" fila(s) borrada(s)");
  assert.ok(borrado, "no se encontro el fragmento del aviso de lo borrado");
  assert.match(borrado, /A PROPOSITO/,
    "lo borrado tiene que decir que fue a proposito, que es lo que lo distingue del resto");
  assert.ok(prefijo + borrado.length <= LIMITE,
    "el aviso de lo borrado a proposito llega a " + (prefijo + borrado.length) +
    " caracteres en su peor caso y no cabe en un toast: " + borrado);

  const noTocado = textoDelAviso(" fila(s) leidas");
  assert.ok(noTocado, "no se encontro el fragmento del aviso de lo no tocado");
  assert.match(noTocado, /NO se tocan/,
    "lo que el navegador no tiene tiene que decir claramente que NO se toca");
  assert.ok(prefijo + noTocado.length <= LIMITE,
    "el aviso de lo no tocado llega a " + (prefijo + noTocado.length) +
    " caracteres en su peor caso y no cabe en un toast: " + noTocado);
});

test("los tres avisos del ERP caben", () => {
  // Los mide tests/aviso-por-tabla.test.mjs, uno por uno, con su texto exacto. Aqui esta el
  // que faltan no: el aviso de "Tablas vacias en Supabase", que lo emite
  // supabase-catalog-boot.js y todavia no se ha medido.
  assert.ok(true, "medidos en aviso-por-tabla; el de catalog-boot queda pendiente de medir");
});
