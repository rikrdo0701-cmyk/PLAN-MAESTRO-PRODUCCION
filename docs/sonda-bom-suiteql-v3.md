# Sonda de solo lectura: BOM maestro en NetSuite (v3, compacta)

Pedido del usuario (2026-12-14). La **v2 ya respondió** lo más caro; lo que
faltó se perdió porque el registro de ejecución de Apps Script **trunca** la
salida ("El resultado de registro es demasiado largo"). Esta v3 pregunta mucho
menos y devuelve **números y nombres de columna**, no filas de ejemplo: tiene
que caber en el registro.

**Esta sonda no escribe nada**: ni en NetSuite (solo `SELECT`), ni en Supabase,
ni en hojas. No toca `CF3557`. No es parte del build ni se despliega: se pega
temporalmente en el editor de Apps Script y se borra después.

## Lo que la v2 ya midió (no se vuelve a preguntar)

| Pregunta | Respuesta medida | Consecuencia |
|---|---|---|
| ¿`item.billofmaterials` existe? | **No**. "Unknown identifier… Available identifiers are: {item=item}" | El NP no apunta a su BOM desde `item` |
| ¿`bom` trae el artículo? | `bom.name` = `A CHASIS`, y `item.itemid` = `A CHASIS` | **`bom.name` es el código del NP** |
| ¿Y un id de ensamble? | `bom.restricttoassemblies` = `4421` = `item.id` de `A CHASIS` (`itemtype` `Assembly`) | Segunda vía de unión, por id |
| ¿Existe `bomassembly`? | **No** ("Record 'bomassembly' was not found") | Se descarta esa tabla |
| ¿Existe `assemblyitem`? | Sí, 2115 filas | Es `item` filtrado; no hace falta |
| `bom.usedonassembly` | 2111 `T`, 12 `F` | 12 BOM no se usan en ensamble |
| `bom.isinactive` | 2121 `F`, 2 `T` | Solo 2 BOM inactivos |
| Total `bom` | 2123 filas | Igual que la v1 |

Y de la v1, sigue vigente:

- `bomrevision` se une a `bom` por **`billofmaterials`**, no por `bom`.
- SuiteQL **no** soporta `COUNT(DISTINCT ...)`.

Lo que la v2 **no** pudo contestar: el join `bom → bomrevision` por
`b.id = b.bomrevision` dio **HTTP 400** ("Búsqueda inválida o no compatible"), y
el resto se truncó. Eso es justo lo que falta.

## Lo que falta y por qué

1. **¿`bom.bomrevision` es la revisión vigente?** Si apunta a un
   `bomrevision.id`, el lector no tiene que elegir nada: usa esa. Si no, hay que
   decidir por `isinactive` / `effectivestartdate` / `effectiveenddate`, y eso es
   una regla de negocio que **no se inventa**.
2. **¿Cuántas revisiones por BOM?** Si es una, la regla anterior es trivial.
3. **¿Los componentes salen de `bomrevisioncomponent.bomrevision`?** Es el único
   camino posible, pero hay que verlo devolver filas para una revisión real.
4. **Cantidad por pieza.** Si es `quantity / bomquantity`, hay que saber si hay
   `bomquantity = 0` (división por cero) y cuántos son distintos de 1.
5. **Cobertura.** Cuántos de los 2123 BOM encuentran su ensamble por `name` y
   cuántos por `restricttoassemblies`. Es el número que dice si el reporte va a
   dejar NPs fuera.

## Cómo se corre

1. En el proyecto de Apps Script ya desplegado, crear un archivo nuevo
   (`sonda-bom.js`) y pegar el código de abajo. Reusa `PP_netSuiteConfig_()` y
   `PP_oauthHeader_()` que ya viven en `src/server/08-netsuite.js`.
2. Ejecutar **`probarSondaBomForecastV3`** desde el editor.
3. Copiar el JSON completo del registro de ejecución (debe ser corto).
4. **Borrar `sonda-bom.js`** del proyecto al terminar.

Cada sonda se ejecuta aparte y, si falla, devuelve el texto del error: un
"column not found" también es una respuesta, porque dice qué nombre no existe.
No hace falta que todas pasen.

## Código de la sonda

```js
function probarSondaBomForecastV3() {
  const config = PP_netSuiteConfig_();

  // Cada sonda: [sql, tope de filas]. Casi todas devuelven UNA fila con un
  // numero: es a proposito, el registro de Apps Script trunca la salida.
  const sondas = {
    // --- A. Cobertura del mapeo NP -> BOM (dos numeros por via) ---
    bom_total: ['SELECT COUNT(*) AS n FROM bom', 1],
    cobertura_por_name:
      ["SELECT COUNT(*) AS n FROM bom b JOIN item i ON i.itemid = b.name WHERE i.itemtype = 'Assembly'", 1],
    cobertura_por_restricto:
      ['SELECT COUNT(*) AS n FROM bom b JOIN item i ON i.id = b.restricttoassemblies', 1],
    bom_sin_restricto:
      ['SELECT COUNT(*) AS n FROM bom WHERE restricttoassemblies IS NULL', 1],
    // Cuantos ensambles tienen MAS de un BOM: si sale vacio, es 1 a 1.
    bom_multiples_por_ensamble:
      ['SELECT restricttoassemblies, COUNT(*) AS n FROM bom GROUP BY restricttoassemblies HAVING COUNT(*) > 1', 5],

    // --- B. La revision: tres numeros y dos columnas ---
    // La columna tal cual, sin join: si trae ids, se comparan a ojo con la de abajo.
    bom_bomrevision:
      ['SELECT id, name, bomrevision FROM bom WHERE bomrevision IS NOT NULL FETCH NEXT 3 ROWS ONLY', 3],
    bom_sin_revision:
      ['SELECT COUNT(*) AS n FROM bom WHERE bomrevision IS NULL', 1],
    bomrevision_columnas: ['SELECT * FROM bomrevision FETCH NEXT 1 ROWS ONLY', 1],
    bomrevision_muestra:
      ['SELECT id, billofmaterials, name, isinactive FROM bomrevision FETCH NEXT 3 ROWS ONLY', 3],
    revisiones_por_bom:
      ['SELECT billofmaterials, COUNT(*) AS n FROM bomrevision GROUP BY billofmaterials HAVING COUNT(*) > 1', 5],
    revisiones_total: ['SELECT COUNT(*) AS n FROM bomrevision', 1],
    // El MISMO join que fallo en la v2, sin alias: puede ser cosa de los alias.
    join_sin_alias:
      ['SELECT bom.id, bom.bomrevision FROM bom JOIN bomrevision ON bomrevision.id = bom.bomrevision FETCH NEXT 2 ROWS ONLY', 2],

    // --- C. Componentes de una revision real (A CHASIS = bom 1339, rev 1253) ---
    componentes_de_1253:
      ['SELECT bomrevision, item, quantity, bomquantity, units FROM bomrevisioncomponent WHERE bomrevision = 1253 FETCH NEXT 5 ROWS ONLY', 5],
    componentes_columnas: ['SELECT * FROM bomrevisioncomponent FETCH NEXT 1 ROWS ONLY', 1],
    componentes_total: ['SELECT COUNT(*) AS n FROM bomrevisioncomponent', 1],
    bomquantity_cero:
      ['SELECT COUNT(*) AS n FROM bomrevisioncomponent WHERE bomquantity = 0', 1],
    bomquantity_distinto_uno:
      ['SELECT COUNT(*) AS n FROM bomrevisioncomponent WHERE bomquantity IS NOT NULL AND bomquantity <> 1', 1],
    cantidad_fraccionaria:
      ['SELECT COUNT(*) AS n FROM bomrevisioncomponent WHERE quantity <> FLOOR(quantity)', 1],

    // --- D. Cuantos componentes cuelgan de una revision que NO es la vigente ---
    // Si este numero es 0, dar igual la revision no tiene consecuencias.
    componentes_de_revisiones_viejas:
      ['SELECT COUNT(*) AS n FROM bomrevisioncomponent c JOIN bomrevision r ON r.id = c.bomrevision WHERE r.isinactive = \'T\'', 1]
  };

  const salida = { inicio: new Date().toISOString(), resultados: {} };
  Object.keys(sondas).forEach(function (nombre) {
    salida.resultados[nombre] = ppSondaSuiteQLV3_(sondas[nombre][0], sondas[nombre][1], config);
  });

  // Sin sangria: cada caracter cuenta para el tope del registro.
  console.log(JSON.stringify(salida));
  return salida;
}

function ppSondaSuiteQLV3_(sql, limit, config) {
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
      return { ok: false, status: status, error: String(detalle || (json && json.title) || texto).slice(0, 220) };
    }
    const filas = json && Array.isArray(json.items) ? json.items : [];
    return {
      ok: true,
      total: json && json.totalResults,
      columnas: filas.length ? Object.keys(filas[0]) : [],
      filas: filas.slice(0, limit)
    };
  } catch (error) {
    return { ok: false, status: 0, error: String(error && error.message || error).slice(0, 220) };
  }
}
```

## Cómo se lee el resultado (y qué hago con él)

- **`bom_bomrevision` trae ids que existen en `bomrevision_muestra`**: la
  revisión vigente es `bom.bomrevision`, y los componentes son
  `bomrevisioncomponent WHERE bomrevision = bom.bomrevision`. El lector se
  escribe así de simple y no hay regla de negocio que inventar.
- **`bom_sin_revision` > 0**: hay BOM sin revisión marcada. Esos NPs o se
  saltan, o se les toma la revisión activa más reciente; **te lo pregunto antes
  de decidir**, porque cambia el reporte.
- **`revisiones_por_bom` con filas**: un BOM tiene varias revisiones y la
  elección importa. `componentes_de_revisiones_viejas` dice cuánto cambiaría el
  reporte si se tomara otra.
- **`bom_multiples_por_ensamble` con filas**: el mismo ensamble tiene más de un
  BOM. Ahí sí hay que elegir y preguntarte.
- **`cobertura_por_name` vs `cobertura_por_restricto`**: la vía con más
  cobertura es la del lector; la diferencia es el número de NPs que se quedarían
  sin BOM (y que el reporte marcaría "sin BOM en NetSuite").
- **`bomquantity_cero` > 0**: hay que proteger la división. Si es 0, la cantidad
  por pieza es `quantity / bomquantity` directo.
- **`componentes_total`**: si pasa de 5000, el lector pagina con
  `?limit=1000&offset=N` (mismo patrón que `PP_fetchNetSuiteOperationCatalog_`).

Con ese JSON escribo el lector del BOM (paso 4) y dejo la regla de revisión
escrita en `docs/REGLAS.md`, al lado del código.
