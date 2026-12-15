# Sonda de solo lectura: BOM maestro en NetSuite (v4, corregida)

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

> **Corregida después de la primera corrida (medido 2026-12-15).** Dos cosas que
> la v4 original no sabía y que hay que dejar escritas:
>
> 1. SuiteQL **no acepta `limit` mayor que 1000**: "Provide value between 1 and
>    1000". Toda lectura de más de 1000 filas se pagina con `offset`.
> 2. `GROUP BY` con `ORDER BY` sobre el alias del `COUNT(*)` **no es válido**:
>    devuelve "Búsqueda inválida o no compatible". El máximo se calcula en
>    JavaScript sobre todas las filas del `GROUP BY`.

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
| `COUNT(DISTINCT)` / `HAVING` sobre `restricttoassemblies` / join `bom→bomrevision` con alias | **400** | SuiteQL no los soporta así; se cuenta en JS |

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

Tarda unos segundos más que la anterior: lee 2123 + 1448 + 1448 filas en
páginas de 1000, pero **solo registra números**.

## Código de la sonda

```js
function probarSondaBomForecastV4() {
  const config = PP_netSuiteConfig_();
  const salida = { inicio: new Date().toISOString() };

  // A. Los BOM tal cual: 2123 filas en paginas de 1000.
  const boms = ppSondaV4Filas_('SELECT id, name, bomrevision FROM bom', config);
  // B. Las revisiones: 1448 filas.
  const revs = ppSondaV4Filas_('SELECT id, billofmaterials FROM bomrevision', config);
  // C. Componentes por revision. Sin ORDER BY: SuiteQL no lo acepta aqui.
  const conteo = ppSondaV4Filas_('SELECT bomrevision, COUNT(*) AS n FROM bomrevisioncomponent GROUP BY bomrevision', config);

  if (!boms.ok || !revs.ok || !conteo.ok) {
    console.log(JSON.stringify({
      inicio: salida.inicio,
      error: { boms: boms.error, revs: revs.error, conteo: conteo.error }
    }));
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

  // El maximo se calcula aqui, no en SQL.
  const ordenados = conteo.filas
    .map(function (f) { return { revision: String(f.bomrevision), n: Number(f.n) }; })
    .filter(function (f) { return f.revision && f.n > 0; })
    .sort(function (a, b) { return b.n - a.n; });
  const masGrande = ordenados.length ? ordenados[0].revision : '';
  const muestra = masGrande
    ? ppSondaV4Filas_(
      'SELECT item, quantity, bomquantity, units FROM bomrevisioncomponent WHERE bomrevision = ' + masGrande,
      config, 12)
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
  salida.componentes = {
    total: conteo.filas.reduce(function (t, f) { return t + Number(f.n); }, 0),
    revisionesConComponentes: ordenados.length,
    maximo: ordenados.length ? ordenados[0].n : 0,
    top5: ordenados.slice(0, 5)
  };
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

/**
 * Las filas de una consulta, paginando de 1000 en 1000 (SuiteQL no acepta mas
 * de 1000 por pagina) y cortando en `tope` filas. Devuelve {ok, filas} o
 * {ok:false, error}.
 */
function ppSondaV4Filas_(sql, config, tope) {
  const limite = Math.min(1000, tope || 1000);
  const topeReal = tope || 5000;
  const endpoint = 'https://' + String(config.accountId).toLowerCase() + '.suitetalk.api.netsuite.com/services/rest/query/v1/suiteql';
  const filas = [];
  let offset = 0;
  for (let vuelta = 0; vuelta < 6; vuelta++) {
    const query = { limit: limite, offset: offset };
    try {
      const res = UrlFetchApp.fetch(endpoint + '?limit=' + limite + '&offset=' + offset, {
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
      const pagina = json && Array.isArray(json.items) ? json.items : [];
      pagina.forEach(function (f) { if (filas.length < topeReal) filas.push(f); });
      if (!json || !json.hasMore || !pagina.length) break;
      if (filas.length >= topeReal) break;
      offset += limite;
    } catch (error) {
      return { ok: false, error: String(error && error.message || error).slice(0, 200) };
    }
  }
  return { ok: true, filas: filas };
}
```

## Cómo se lee el resultado (y qué te voy a preguntar)

- **`componentes.maximo` es la respuesta.** Si es 1 o 2, el BOM maestro de
  NetSuite no describe un producto de planta y el reporte de faltantes no puede
  explotar nada: te lo digo y decidimos entre cargar el BOM desde otra fuente o
  abandonar la explosión. Si son decenas, `A CHASIS` era un caso suelto.
- **`componentes.top5`** muestra las revisiones más grandes, para ver si el
  máximo es un caso raro o la norma.
- **`bomMasGrande.componentes`** muestra esas líneas reales: si son materiales
  (kg, metros) el BOM es de verdad; si son otros ensambles, hay multinivel.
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

## Resultado medido (2026-12-15 04:08 UTC)

Corrida real contra la cuenta. Lo que se puede afirmar y lo que no:

| Dato | Valor | �Confiable? |
|---|---|---|
| BOM (`bom`) | 2123 | S�: coincide con `COUNT(*)` de la v3 |
| Revisiones (`bomrevision`) | **1448** | S�, de la v3. La sonda ley� **2000 filas** por paginar sin `ORDER BY`: hay filas repetidas |
| BOM con revisi�n | 803 distintos | Aproximado (la lectura trajo duplicados) |
| BOM sin ninguna revisi�n | 392 | Aproximado por lo mismo |
| Componentes (`bomrevisioncomponent`) | **2140** | S�: el `GROUP BY` sum� exactamente el `COUNT(*)` de la v3 |
| Revisiones con componentes | 1405 | S� |
| **M�ximo de componentes por revisi�n** | **10** | **S�: es la respuesta a la pregunta** |
| Top 5 revisiones | 10, 9, 7, 7, 7 l�neas | S� |
| BOM m�s grande (rev 678) | 10 l�neas: una de 0.07083 y nueve de cantidad 1 | S� |

### La conclusi�n que importa

**El BOM maestro de NetSuite est� casi vac�o**: 2140 l�neas de componente para
2123 BOM, un promedio de **1.5 l�neas por revisi�n** y un m�ximo de **10**.

Eso no describe un producto de planta. Y no es un dato aislado: el propio
espejo lo confirma. Las OTs abiertas que hoy est�n en `materials` tienen **241
l�neas para 142 OTs** (1.7 por OT), y el reporte Faltantes ya explota ese mismo
grafo. Las OTs no traen un BOM m�s rico que el maestro: en esta cuenta el BOM
de cada OT es de una o dos l�neas.

Por eso **no se escribe el lector todav�a**. Explotar este BOM dar�a un reporte
de faltantes que subestima casi todo, y seria un reporte que se ve bien y miente.

### Hallazgo t�cnico que s� sirve para el lector

**Paginar con `offset` SI `ORDER BY` repite filas.** La lectura de `bom` trajo
2123 filas pero solo ~1392 ids distintos, y la de `bomrevision` trajo 2000
filas de 1448 reales. El lector del BOM tiene que paginar **con un `order`
estable por id** (mismo motivo por el que `supabase-reader.readTableEntero`
exige `order`). Queda anotado como regla al escribir el lector.
