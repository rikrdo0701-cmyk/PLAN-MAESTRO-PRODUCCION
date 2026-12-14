# Sonda de solo lectura: BOM maestro en NetSuite (paso 1 del forecast)

Pedido del usuario (2026-12-14). Antes de escribir el lector del BOM hay que
medir en la cuenta real tres cosas que **no se pueden verificar desde el repo**:

1. Si el BOM maestro es consultable por SuiteQL (tablas `bom`, `bomrevision`,
   `bomrevisioncomponent`) y con que nombres exactos de columna.
2. Como se distingue la **revision vigente** de un ensamble (campo de inactiva,
   fecha efectiva, nombre "% REV %").
3. Cuantas filas hay en total (para el tope de 5000 por consulta y para saber
   si cabe en una corrida).

**Esta sonda no escribe nada**: ni en NetSuite (solo `SELECT`), ni en Supabase,
ni en hojas. No toca `CF3557`. No es parte del build ni se despliega: se pega
temporalmente en el editor de Apps Script y se borra despues.

## Como se corre

1. En el proyecto de Apps Script ya desplegado, crear un archivo nuevo
   (`sonda-bom.js`) y pegar el codigo de abajo. Reusa `PP_netSuiteConfig_()` y
   `PP_oauthHeader_()` que ya viven en `src/server/08-netsuite.js`.
2. Ejecutar la funcion **`probarSondaBomForecast`** desde el editor.
3. Copiar el JSON que sale en el registro de ejecucion (tambien se guarda en
   `console.log`).
4. **Vocear `sonda-bom.js`** del proyecto al terminar (no es codigo de
   produccion).

## Codigo de la sonda

```js
function probarSondaBomForecast() {
  const config = PP_netSuiteConfig_();
  const salida = {
    inicio: new Date().toISOString(),
    tablas: {},
    conteos: {},
    revisiones: null,
    componentes: null,
    cobertura: null
  };

  // 1. Que tablas existen y que columnas traen (SELECT * con limit 1: si la
  //    tabla no existe, el error de SuiteQL dice el motivo; si existe, las
  //    llaves de la fila son las columnas reales).
  ['bom', 'bomrevision', 'bomrevisioncomponent'].forEach(function (tabla) {
    salida.tablas[tabla] = ppSondaSuiteQL_('SELECT * FROM ' + tabla, 1, config);
  });

  // 2. Tamano.
  salida.conteos.bom = ppSondaSuiteQL_('SELECT COUNT(*) AS total FROM bom', 1, config);
  salida.conteos.bomrevision = ppSondaSuiteQL_('SELECT COUNT(*) AS total FROM bomrevision', 1, config);
  salida.conteos.bomrevisioncomponent = ppSondaSuiteQL_('SELECT COUNT(*) AS total FROM bomrevisioncomponent', 1, config);
  salida.conteos.ensambles_catalogo = ppSondaSuiteQL_("SELECT COUNT(*) AS total FROM item WHERE itemtype = 'Assembly'", 1, config);

  // 3. Revisiones de un BOM: para ver como se marca la vigente. Si alguna
  //    columna no existe, el paso devuelve el error y se corrige con lo que
  //    haya revelado el paso 1.
  salida.revisiones = ppSondaSuiteQL_([
    'SELECT b.id AS bom_id, b.item AS np, BUILTIN.DF(b.item) AS np_nombre,',
    '  r.id AS revision_id, r.name AS revision, r.isinactive AS inactiva,',
    '  r.effectivedate AS vigente_desde',
    'FROM bom b JOIN bomrevision r ON r.bom = b.id'
  ].join(' '), 5, config);

  // 4. Muestra de componentes con su cantidad por pieza y unidad.
  salida.componentes = ppSondaSuiteQL_([
    'SELECT r.id AS revision_id, c.item AS componente, BUILTIN.DF(c.item) AS componente_nombre,',
    '  c.quantity AS cantidad, BUILTIN.DF(c.units) AS unidad',
    'FROM bomrevisioncomponent c JOIN bomrevision r ON r.id = c.bomrevision'
  ].join(' '), 5, config);

  // 5. Cuantos NP distintos tienen BOM (cubertuta contra el catalogo).
  salida.cobertura = ppSondaSuiteQL_('SELECT COUNT(DISTINCT b.item) AS ensambles FROM bom b', 1, config);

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
      fila: filas[0] || null
    };
  } catch (error) {
    return { ok: false, status: 0, error: String(error && error.message || error).slice(0, 400) };
  }
}
```

## Como leer el resultado (y que hago con el)

- **`tablas.bom.ok === true` con columnas**: SuiteQL expone el BOM. El lector se
  arma con esos nombres exactos, paginando con `?limit=1000&offset=N` (el mismo
  patrón que `PP_fetchNetSuiteOperationCatalog_`, que ya se usa y esta probado).
  Hay que confirmar en `conteos` si el total de componentes pasa de 5000 y
  cuantas páginas son.
- **`ok === false` con error de tabla o columna**: se anota el texto exacto y se
  ajustan los nombres; si ninguna de las tres tablas existe en el modelo de la
  cuenta, se cambia al **REST Record API** (el camino que ya usa
  `MATERIALES FINAL.js`: `billOfMaterialsRevision` y su `/component`). Eso es
  otra decisión de tiempo y hay que avisarle al usuario antes de tomarla.
- **`revisiones`**: dice si la revisión vigente es la que tiene
  `isinactive = 'F'` (o `N`) y si hay varias; con eso se fija la regla de
  elección y se deja escrita en `docs/REGLAS.md` junto al lector.
- **`cobertura`**: `ensambles` con BOM contra `ensambles_catalogo`. Los NPs sin
  BOM son los que el reporte va a marcar "sin BOM en NetSuite". Se espera que
  los `Kit` no entren (decisión 2026-09-28: solo `Assembly` es ensamble padre).
