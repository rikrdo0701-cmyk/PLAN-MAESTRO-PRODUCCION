# Sonda de solo lectura: BOM maestro en NetSuite (v2)

Pedido del usuario (2026-12-14). Antes de escribir el lector del BOM hay que
medir en la cuenta real **cómo se llega del artículo ensamble (NP) a su BOM**. La
v1 ya confirmó que las tablas existen y trajo sus columnas; lo que falta es el
mapeo NP -> BOM, que es el dato sin el cual el lector no se puede escribir.

**Esta sonda no escribe nada**: ni en NetSuite (solo `SELECT`), ni en Supabase,
ni en hojas. No toca `CF3557`. No es parte del build ni se despliega: se pega
temporalmente en el editor de Apps Script y se borra después.

## Lo que ya midió la v1 (no se vuelve a preguntar)

| Tabla | Filas | Columnas que devolvió |
|---|---|---|
| `bom` | 2123 | `id`, `name`, `bomrevision`, `isinactive`, `usedonassembly`, `restricttoassemblies`, `subsidiary` |
| `bomrevision` | 1448 | `id`, `billofmaterials`, `name`, `isinactive`, `effectivestartdate`, `effectiveenddate` |
| `bomrevisioncomponent` | 2140 | `id`, `bomrevision`, `item`, `quantity`, `bomquantity`, `units`, `componentyield`, `description`, `displayname`, `lineid`, `itemsource` |
| `item` tipo `Assembly` | 2115 | — |

Y dos cosas que **no** funcionan, ya comprobadas:

- `bomrevision` se une a `bom` por **`billofmaterials`**, no por `bom`.
- SuiteQL **no** soporta `COUNT(DISTINCT ...)`.

## Lo que falta y por qué

1. **NP -> BOM.** La tabla `bom` no trae una columna de artículo. Hay que
   descubrir por dónde se une: `item.billofmaterials` (o similar) o la lista
   `bom.restricttoassemblies`. Sin esto el reporte no sabe qué BOM explotar para
   un NP.
2. **Revisión vigente.** `bom.bomrevision` parece ser la revisión por defecto
   (un id). Hay que ver si alcanza con ella o si hay que elegir por
   `isinactive` / `effectivestartdate` / `effectiveenddate`.
3. **Cantidad por pieza.** La v1 mostró fraccionarios (`0.127`, `0.49742`, `1.3`)
   y `bomquantity` distinto de 1. Falta confirmar si `quantity / bomquantity` es
   la cantidad por pieza y si hay `bomquantity = 0` (división por cero).

## Cómo se corre

1. En el proyecto de Apps Script ya desplegado, crear un archivo nuevo
   (`sonda-bom.js`) y pegar el código de abajo. Reusa `PP_netSuiteConfig_()` y
   `PP_oauthHeader_()` que ya viven en `src/server/08-netsuite.js`.
2. Ejecutar **`probarSondaBomForecastV2`** desde el editor.
3. Copiar el JSON completo del registro de ejecución.
4. **Borrar `sonda-bom.js`** del proyecto al terminar (no es código de
   producción).

Cada sonda se ejecuta aparte y, si falla, devuelve el texto del error: un
"column not found" también es una respuesta, porque dice qué nombre no existe.
No hace falta que todas pasen.

## Código de la sonda

```js
function probarSondaBomForecastV2() {
  const config = PP_netSuiteConfig_();

  const sondas = {
    // --- A. Forma real de las filas y valores de los campos de control ---
    bom_muestra: 'SELECT * FROM bom',
    bom_restricto: 'SELECT id, name, restricttoassemblies FROM bom',
    bom_usedonassembly: 'SELECT usedonassembly, COUNT(*) AS n FROM bom GROUP BY usedonassembly',
    bom_isinactive: 'SELECT isinactive, COUNT(*) AS n FROM bom GROUP BY isinactive',
    bom_revision_por_defecto: 'SELECT b.id AS bom_id, b.name, b.bomrevision, r.name AS rev_nombre, r.isinactive AS rev_inactiva FROM bom b JOIN bomrevision r ON r.id = b.bomrevision',

    // --- B. Por donde se une el NP con su BOM (el dato que falta) ---
    item_4421: 'SELECT id, itemid, itemtype, displayname FROM item WHERE id = 4421',
    item_por_itemid: "SELECT id, itemid, itemtype, displayname FROM item WHERE itemid = 'A CHASIS'",
    item_por_displayname: "SELECT id, itemid, itemtype, displayname FROM item WHERE displayname = 'A CHASIS'",
    item_col_billofmaterials: "SELECT id, itemid, billofmaterials FROM item WHERE itemtype = 'Assembly'",
    item_col_bom: "SELECT id, itemid, bom FROM item WHERE itemtype = 'Assembly'",
    item_col_billofmaterialsrevision: "SELECT id, itemid, billofmaterialsrevision FROM item WHERE itemtype = 'Assembly'",
    tabla_bomassembly: 'SELECT * FROM bomassembly',
    tabla_assemblyitem: 'SELECT * FROM assemblyitem',
    join_bom_item: 'SELECT b.id AS bom_id, i.itemid AS np FROM bom b JOIN item i ON i.billofmaterials = b.id',
    cobertura_bom_item: 'SELECT COUNT(*) AS n FROM bom b JOIN item i ON i.billofmaterials = b.id',

    // --- C. Revisiones: cuantas por BOM y como se marca la vigente ---
    revisiones: 'SELECT id, billofmaterials, name, isinactive, effectivestartdate, effectiveenddate FROM bomrevision',
    revisiones_multiples: 'SELECT billofmaterials, COUNT(*) AS n FROM bomrevision GROUP BY billofmaterials HAVING COUNT(*) > 1',

    // --- D. Cantidad por pieza ---
    componentes_fraccionarios: 'SELECT bomrevision, item, quantity, bomquantity, componentyield, units FROM bomrevisioncomponent WHERE bomquantity IS NOT NULL AND bomquantity <> 1',
    bomquantity_cero: 'SELECT COUNT(*) AS n FROM bomrevisioncomponent WHERE bomquantity = 0',
    componentes_muestra: 'SELECT bomrevision, item, quantity, bomquantity, units FROM bomrevisioncomponent',

    // --- E. Volumen (para el tope de 5000 por consulta y las paginas) ---
    bom_total: 'SELECT COUNT(*) AS n FROM bom',
    revisiones_total: 'SELECT COUNT(*) AS n FROM bomrevision',
    componentes_total: 'SELECT COUNT(*) AS n FROM bomrevisioncomponent',
    ensambles_catalogo: "SELECT COUNT(*) AS n FROM item WHERE itemtype = 'Assembly'"
  };

  const salida = { inicio: new Date().toISOString(), resultados: {} };
  Object.keys(sondas).forEach(function (nombre) {
    salida.resultados[nombre] = ppSondaSuiteQL_(sondas[nombre], 5, config);
  });

  console.log(JSON.stringify(salida, null, 2));
  return salida;
}

function ppSondaSuiteQL_(sql, limit, config) {
  const endpoint = 'https://' + String(config.accountId).toLowerCase() + '.suitetalk.api.netsuite.com/services/rest/query/v1/suiteql';
  const query = { limit: limit, offset: 0 };
  const url = endpoint + '?limit=' + limit + '&offset=0';
  try {
    const res = UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      headers: {
        Authorization: PP_oauthHeader_('POST', endpoint, query, config),
        Prefer: 'transient'
      },
      payload: JSON.stringify({ q: sql }),
      muteHttpExceptions: true
    });
    const status = res.getResponseCode();
    const texto = res.getContentText();
    let json = null;
    try { json = JSON.parse(texto); } catch (e) {}
    if (status < 200 || status >= 300) {
      const detalle = json && json['o:errorDetails'] && json['o:errorDetails'][0] && json['o:errorDetails'][0].detail;
      return { ok: false, status: status, error: String(detalle || (json && json.title) || texto).slice(0, 400) };
    }
    const filas = json && Array.isArray(json.items) ? json.items : [];
    return {
      ok: true,
      status: status,
      total: json && json.totalResults,
      hasMore: json && json.hasMore,
      columnas: filas.length ? Object.keys(filas[0]) : [],
      filas: filas.slice(0, 5)
    };
  } catch (error) {
    return { ok: false, status: 0, error: String(error && error.message || error).slice(0, 400) };
  }
}
```

## Cómo se lee el resultado (y qué hago con él)

- **`join_bom_item` y `cobertura_bom_item` con `ok: true`**: el mapeo es
  `item.billofmaterials = bom.id`. El lector se arma con ese join y la cobertura
  dice cuántos de los 2115 ensambles tienen BOM.
- **Si ese join falla con "column not found"**: la columna se llama de otra
  forma; los `item_col_*` dicen cuál existe. Si ninguna existe, el mapeo está en
  `bom.restricttoassemblies` (lista de ensambles permitidos) y hay que decidir
  con `bom_restricto` si sirve para todos o solo para algunos BOM.
- **`revisiones_multiples`**: si devuelve filas, un BOM tiene más de una
  revisión y hay que fijar la regla. `bom_revision_por_defecto` dice si
  `bom.bomrevision` apunta a una revisión concreta; si es así, se usa esa y la
  regla queda escrita en `docs/REGLAS.md`.
- **`componentes_fraccionarios` y `bomquantity_cero`**: confirman si
  `quantity / bomquantity` es la cantidad por pieza y si hay que proteger la
  división por cero. `componentyield` (rendimiento) se mira antes de decidir si
  entra en la fórmula.
- **`*_total`**: si los componentes pasan de 5000, el lector pagina con
  `?limit=1000&offset=N` (mismo patrón que `PP_fetchNetSuiteOperationCatalog_`).

Con ese JSON escribo el lector (paso 4), el motor (paso 6) y dejo la regla de
revisión escrita al lado del código.
