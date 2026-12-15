# Sonda de solo lectura: BOM maestro en NetSuite (v4, cierra la forma del BOM)

Pedido del usuario (2026-12-14). La v3 respondió casi todo, y dejó **una
anomalía que hay que resolver antes de escribir el lector**: la revisión 1253
del BOM de `A CHASIS` tiene **un solo componente** (item 2029, cantidad 1.3), y
en toda la cuenta hay 2140 componentes para 1448 revisiones (1.48 por revisión).

Un NP de planta con un solo material no existe. Antes de construir un reporte
sobre estos datos hay que saber si el BOM real está en otra parte, si los BOM
están vacíos en NetSuite, o si lo que se mide es otra cosa.

**Esta sonda no escribe nada**: ni en NetSuite (solo `SELECT`), ni en Supabase,
ni en hojas. No toca `CF3557`. Se pega temporalmente en el editor de Apps Script
y se borra después. **No imprime filas**: cuenta en JavaScript y registra solo
números, porque el registro de Apps Script trunca la salida (pasó con la v2).

## Lo que la v3 ya midió

| Pregunta | Resultado | Consecuencia |
|---|---|---|
| `cobertura_por_name` | **2111 de 2123** BOM encuentran su ensamble por `item.itemid = bom.name` | Esa es la unión del lector |
| `bom_sin_restricto` | 0 | `restricttoassemblies` siempre viene |
| `bom.bomrevision` | `1339 → 1253`, `1340 → 1254`, y `2244` **sin campo** | Apunta a `bomrevision.id` |
| `bomrevision.id` de `1339` | 1253 (`A CHASIS REV -`, vigencia 01/01/2026) | Coincide: es la revisión del BOM |
| `revisiones_por_bom` | **75 BOM con más de una revisión** | La elección de revisión sí importa |
| `revisiones_total` | 1448 para 2123 BOM | ~675 BOM no tendrían revisión |
| `componentes_de_1253` | **1 fila**: item 2029, `quantity` 1.3, `bomquantity` 1.3 | **La anomalía** |
| `componentes_total` | 2140 | 1.48 componentes por revisión |
| `bomquantity = 0` | 4 | Hay que proteger la división |
| `bomquantity <> 1` | 1588 | La cantidad es `quantity / bomquantity` |
| `cantidad_fraccionaria` | 1485 | Fraccionarios reales (kg) |
| Componentes de revisiones inactivas | 35 | Poco peso |
| `count(DISTINCT)` / `HAVING` sobre `restricttoassemblies` / join `bom→bomrevision` con alias | **400** | SuiteQL no los soporta así; se cuenta en JS |

## La pregunta que queda

**¿Cuántos componentes tiene de verdad el BOM más grande de la cuenta?** Si el
máximo son 3 líneas, el BOM maestro de NetSuite no sirve para este reporte y hay
que decírtelo antes de escribir una sola función. Si el máximo son 40, entonces
lo de `A CHASIS` es un caso suelto y el lector se escribe igual.

De paso cierra tres huecos que quedaron: los BOM sin revisión, el
`bomrevision` vacío que apareció en una fila, y los nombres repetidos.

## Cómo se corre

1. En el mismo `sonda-bom.js` del editor de Apps Script, **reemplazar** el
   código por el de abajo (o borrar el anterior y pegar este).
2. Ejecutar **`probarSondaBomForecastV4`**.
3. Copiar el JSON del registro (debe ser de una línea corta).
4. **Borrar `sonda-bom.js`** al terminar.

## Código de la sonda

```js
function probarSondaBomForecastV4() {
  const config = PP_netSuiteConfig_();
  const salida = { inicio: new Date().toISOString() };

  // A. Los BOM tal cual: 2123 filas. Se cuentan AQUI, no en el registro.
  const boms = ppSondaV4Filas_('SELECT id, name, bomrevision FROM bom', 3000, config);
  // B. Las revisiones: 1448 filas.
  const revs = ppSondaV4Filas_('SELECT id, billofmaterials, isinactive FROM bomrevision', 3000, config);
  // C. Los BOM mas grandes de la cuenta (el numero que decide todo).
  const top = ppSondaV4Filas_(
    'SELECT bomrevision, COUNT(*) AS n FROM bomrevisioncomponent GROUP BY bomrevision ORDER BY n DESC FETCH NEXT 10 ROWS ONLY',
    10, config);

  if (!boms.ok || !revs.ok || !top.ok) {
    console.log(JSON.stringify({ inicio: salida.inicio, error: { boms: boms.error, revs: revs.error, top: top.error } }));
    return salida;
  }

  const idDeBom = {};
  const revisionPorBom = {};
  let sinCampoRevision = 0;
  const nombres = {};
  let nombresRepetidos = 0;
  boms.filas.forEach(function (f) {
    idDeBom[f.id] = true;
    const rev = f.bomrevision == null ? '' : String(f.bomrevision).trim();
    if (!rev) sinCampoRevision += 1;
    else revisionPorBom[f.id] = rev;
    const nombre = String(f.name == null ? '' : f.name).trim().toUpperCase();
    nombres[nombre] = (nombres[nombre] || 0) + 1;
  });
  Object.keys(nombres).forEach(function (n) { if (nombres[n] > 1) nombresRepetidos += 1; });

  const revsPorBom = {};
  const bomsConRevision = {};
  revs.filas.forEach(function (f) {
    const bomId = String(f.billofmaterials == null ? '' : f.billofmaterials);
    if (!bomId) return;
    bomsConRevision[bomId] = true;
    revsPorBom[bomId] = (revsPorBom[bomId] || 0) + 1;
  });

  let bomsSinNingunaRevision = 0;
  let bomsConVarias = 0;
  Object.keys(idDeBom).forEach(function (id) {
    if (!bomsConRevision[id]) bomsSinNingunaRevision += 1;
    if ((revsPorBom[id] || 0) > 1) bomsConVarias += 1;
  });

  const masGrande = top.filas.length ? String(top.filas[0].bomrevision) : '';
  const muestra = masGrande
    ? ppSondaV4Filas_(
      'SELECT item, quantity, bomquantity, units FROM bomrevisioncomponent WHERE bomrevision = ' + masGrande + ' FETCH NEXT 12 ROWS ONLY',
      12, config)
    : { ok: true, filas: [] };

  salida.boms = {
    total: boms.filas.length,
    sinCampoRevision: sinCampoRevision,
    conRevision: Object.keys(revisionPorBom).length,
    sinNingunaRevision: bomsSinNingunaRevision,
    conVariasRevisiones: bomsConVarias,
    nombresRepetidos: nombresRepetidos
  };
  salida.revisiones = { total: revs.filas.length, bomsDistintos: Object.keys(bomsConRevision).length };
  salida.topRevisiones = top.filas;
  salida.bomMasGrande = {
    revision: masGrande,
    componentes: muestra.filas.map(function (f) {
      return {
        item: f.item,
        cantidad: Number(f.quantity),
        bomquantity: Number(f.bomquantity),
        units: f.units
      };
    })
  };

  console.log(JSON.stringify(salida));
  return salida;
}

/** Las filas de una consulta, o {ok:false, error}. */
function ppSondaV4Filas_(sql, limit, config) {
  const endpoint = 'https://' + String(config.accountId).toLowerCase() + '.suitetalk.api.netsuite.com/services/rest/query/v1/suiteql';
  const query = { limit: limit, offset: 0 };
  try {
    const res = UrlFetchApp.fetch(endpoint + '?limit=' + limit + '&offset=0', {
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
      return { ok: false, error: String(detalle || (json && json.title) || texto).slice(0, 200) };
    }
    return { ok: true, filas: json && Array.isArray(json.items) ? json.items : [] };
  } catch (error) {
    return { ok: false, error: String(error && error.message || error).slice(0, 200) };
  }
}
```

## Cómo se lee el resultado (y qué te voy a preguntar)

- **`topRevisiones[0].n` es la respuesta.** Si es 1 o 2, el BOM maestro de
  NetSuite no describe un producto de planta y el reporte de faltantes no puede
  explotar nada: te lo digo y decidimos entre cargar el BOM desde otra fuente o
  abandonar la explosión. Si es decenas, `A CHASIS` era un caso suelto.
- **`boms.bomMasGrande.componentes`** muestra esas líneas reales: si son
  materiales (kg, metros) el BOM es de verdad; si son otros ensambles, hay
  multinivel.
- **`boms.sinNingunaRevision`**: BOMs que no tienen ni una revisión. Esos NPs
  quedarían como "sin BOM en NetSuite" y hoy son la mayoría esperada (~675).
- **`boms.conVariasRevisiones`**: 75 según la v3. Para esos hay que fijar cuál
  se usa: la que dice `bom.bomrevision`, o la activa de vigencia más reciente.
  **Es regla de negocio: la decides tú**, y la escribo en `docs/REGLAS.md`.
- **`boms.sinCampoRevision`** vs `bom_sin_revision` de la v3 (que dio 0): la v3
  contó `IS NULL` en SQL y la fila 2244 venía sin el campo. Aquí se cuenta en
  JavaScript, que es lo que va a hacer el lector.
- **`nombresRepetidos`**: si hay nombres de BOM repetidos, la unión por
  `bom.name` no es 1 a 1 y la cobertura de 2111 hay que mirarla por id.
