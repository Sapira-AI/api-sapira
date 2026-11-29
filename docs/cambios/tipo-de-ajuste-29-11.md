# Tipo explícito del ajuste: cantidad, precio o ambos (29-11)

Origen: soporte SimpliRoute del 29-11, casos EOX **S02655** y **S07273**. La tabla de productos del Contrato 360 mostraba PATHFINDER+
con cantidad 2 y eran 4. El MRR (5,80) y las facturas (4 × 1,45) estaban bien: el error estaba en cómo se agrupan los ítems.

Es la **entrega 1** del arreglo del cambio de precio o cantidad, desplegada en QA y en producción el 29-11 (API v0.0.172, front v0.1.110; migración de esquema aplicada en los dos entornos antes del código). Va junto con lo del 23-11
([`item-change-descuento-23-11.md`](./item-change-descuento-23-11.md)). La entrega 2 es el camino único del formulario y la vista previa.

## El bug

| Contrato | Ítems de PATHFINDER+ | Mostraba | Es |
|---|---|---|---|
| S02655 | RENEWAL 2 × 1,45 + UPSELL 2 × 1,45 desde el 12-11 (cotización de upsell) | 2 a 2,90 c/u | 4 a 1,45 c/u |
| S07273 | RENEWAL 1 × 968 + UPSELL 1 × 968 desde el 25-11 (cotización de upsell) | 1 a 1.936 c/u | 2 a 968 c/u |

`buildItemGroups` (`src/modules/contracts/contract-items.ts`) no sabía si un ajuste traía **unidades** o cambiaba el **precio** de las que
ya había, y lo adivinaba: si la cantidad del ajuste era igual a la del ítem relacionado, lo tomaba por ajuste de precio y no la sumaba.
Un upsell de 2 unidades sobre un ítem de 2 y un ajuste de precio sobre esas 2 son idénticos en datos: la heurística no puede distinguirlos.

Fallaba también al revés: un ajuste de precio hecho **después** de un cambio de cantidad lleva la cantidad del producto (45), distinta a
la del ítem relacionado (44), y se sumaba como 45 unidades más.

**No es solo visual.** La cantidad del grupo es la "cantidad vigente" que usan `planItemChange`, los cambios programados, la renovación
y el cambio de frecuencia o plazo. En S02655 el formulario parte de 2 × 2,90 y un +1 se registraría a 2,90 (el precio real es 1,45).
Queda fijado en el banco de pruebas ("el mismo contrato sin marcar…").

## La regla

**Cada ajuste dice qué cambió, y lo dice quien lo crea.** Nadie lo adivina después.

| `adjustment_kind` | Qué significa | En la cantidad del producto |
|---|---|---|
| `quantity` | Cambian las unidades, al precio vigente | UPSELL suma, DOWNSELL resta |
| `price` | Cambia el precio de las unidades que ya había | No cuenta (su cantidad es la del producto) |
| `price_and_quantity` | Renegociación: cambian las dos | UPSELL suma, DOWNSELL resta |
| `NULL` | Ajuste anterior a la marca, o ítem base | Heurística de siempre (respaldo) |

Y el **precio vigente del producto es un dato** (regla de Domi 29-11: "el precio es un campo explícito, precio unitario y descuento"):
cada ajuste que toca el precio guarda con qué precio queda el producto (`resulting_unit_price`, unitario mensual antes del descuento, y
`resulting_discount_pct`). Un ajuste de cantidad no los escribe.

## Qué cambió

**Esquema** (migración `1792530000000-ContractItemAdjustmentKind`, entity `contract-item.entity.ts`): tres columnas en `contract_items`,
todas nullable, con sus CHECK. No va en `custom_fields`: esos son los campos personalizados de la cotización y viajan a las líneas de
factura. ⚠️ **Orden de despliegue: la migración se aplica antes de desplegar el código.** Las lecturas toleran que falte
(`ADJUSTMENT_COLUMNS` lee desde `to_jsonb(ci)` y devuelve NULL: el 360 y la vista previa siguen andando, probado contra producción en
solo lectura), pero **crear un ajuste falla** sin las columnas: confirmar cualquier cambio de precio, cantidad, baja o renovación.

**API** (`src/modules/contracts/`):

- `contract-items.ts`: `AdjustmentKind`, `toAdjustmentKind` y `buildItemGroups` usa la marca; sin marca, la heurística de siempre.
- `contract-changes.ts`: `adjustmentKindOf` (decide el tipo con los mismos valores que deciden el subtipo del evento), `adjustmentMark`
  (campos de la fila) y `currentNetUnit` (precio neto vigente: el del último ajuste que tocó el precio; si ninguno, el del ítem).
- La marca la escriben **todos** los caminos que crean un ajuste:

| Camino | Marca |
|---|---|
| `item_change` (a mano, desde cotización, cambios programados, en lote) | La que corresponda, con el precio resultante si tocó el precio |
| Renovación con precio o cantidad nuevos | Igual, comparando contra el valor vigente con que nace el RENEWAL |
| Cambio de frecuencia o plazo con precio o cantidad nuevos | Igual |
| Baja de un producto (`item_remove`): el espejo | `quantity` |
| Agregar un producto que el contrato ya tiene, sin cuenta (`item_add` ligado al existente) | `quantity` |
| Reactivación que el cliente clasifica como UPSELL | `quantity` |

- `planItemChange` compara el precio nuevo contra el **precio vigente** (`currentNetUnit`) y no siempre contra el ítem original: después
  de un cambio de precio, sumar unidades al precio nuevo es un ajuste de cantidad y no una renegociación.
- `contract-changes.service.ts` y `contracts.service.ts`: las columnas viajan en el INSERT del ítem, en las lecturas y en
  `GET /contracts/:id/items` (`items[].adjustment_kind`, `resulting_unit_price`, `resulting_discount_pct`).

**Front**: tipos en `types/contratos.ts`; la tabla del 360 lee `groups` de la API, así que se corrige sola. Además, las filas de
productos parten de lo vigente al cambiar de camino en el paso 1 (detalle en el README de contratos del front).

## Ajustes que ya existen: solo SimpliRoute (decisión de Domi 29-11)

Migración aparte: `1792540000000-MarcaAjustesExistentesSimpliRoute`, **aplicada en producción el 29-11** con el OK de Domi (43 ajustes marcados; la huella de ítems sin la marca, contratos, facturas y eventos de SimpliRoute quedó igual antes y después; con la agrupación real S02655 da 4 × 1,45 y S07273 da 2 × 968). Marca solo el ajuste cuyo evento de creación dice
qué cambió (`contract_lifecycle_events.items_affected` lo nombra, mismo día ± 1 que su `booking_date`):

| Subtipo del evento | Marca |
|---|---|
| `quantity` | `quantity` |
| `price`, `price_step`, `percent_uplift`, `index`, `new_unit_price` | `price` |
| `RENEGOTIATION` (salvo el ajuste de un cambio de frecuencia o plazo) | `price_and_quantity` |
| `early`, `non_renewal`, `contract_cancel` en un DOWNSELL o CHURN | `quantity` |

Solo escribe la columna nueva, con `sapira.writer = 'api'` para que los triggers heredados no recalculen nada, y con respaldo en
`sapira_backups.contract_items_adjustment_kind_1792540000000`.

Lectura en producción del 29-11 (solo lectura, con la consulta de la migración):

| Qué | Cuántos |
|---|---|
| Ajustes de SimpliRoute que se marcan (vivos o no) | 43: 38 `quantity`, 3 `price_and_quantity`, 2 `price` |
| De esos, vivos | 20 |
| Productos que cambian de lectura al marcarlos | 2: S02655 (2 → 4) y S07273 (1 → 2) |
| Vivos sin evento (anteriores al switch): quedan sin marca | 45 |
| De esos, con la misma cantidad que su ítem (ambiguos, se revisan uno por uno) | 9 |

### Ambiguos de SimpliRoute, para revisar con Domi

Hoy se leen como ajuste de precio (no suman ni restan unidades). No se tocan hasta decidir cada uno.

| Contrato | Producto | Ajuste | Ítem relacionado | Viene de |
|---|---|---|---|---|
| CTR-2026-204 | WSP PRO | 3 ajustes UPSELL de 1 × 19.703,00 | 1 × 20.423,09 | Cotización (NewBusiness) |
| CTR-2026-55 | ASESORIA TECNICA | UPSELL 1 × 679,41 | 1 × 240,00 | Cotización (NewBusiness) |
| CTR-2026-F403CD | PATHFINDER+ | DOWNSELL 7 × −0,11 | 7 × 1,31 | Sin cotización |
| S04620 | MODULO | DOWNSELL 1 × −1,16 | 1 × 1,16 | Cotización (Downselling) |
| S07212 | WSP PRO | DOWNSELL 1 × −12.447,24 | 1 × 12.447,24 | Cotización (Downselling) |
| S07608 | PATHFINDER+ | DOWNSELL 1 × −754,20 (mensual −12.122,82) | 1 × 12.122,82 | Cotización (Downselling) |
| S07723 | FORCEFIELD | DOWNSELL 7 × −1,50 | 7 × 1,50 | Cotización (Downselling) |

## Verificación

- `contract-items.spec.ts` → "tipo de ajuste explícito": upsell de igual cantidad (suma), sin marca (heurística), ajuste de precio con
  cantidad distinta a la del ítem (no suma), marca desconocida, renegociación (también cruzada, con cantidad negativa), downsell
  parcial, baja total, renovación que absorbe ajustes y reactivación clasificada como UPSELL.
- `contract-changes.spec.ts` → "banco de casuísticas": la matriz revisada con Domi como pruebas. Cada caso mira el ajuste que nace, su
  marca con el precio resultante, el subtipo del evento y cómo queda agrupado el producto. Incluye las secuencias (precio y después
  cantidad; cantidad y después precio; upsell de igual cantidad y después otro) y los demás caminos que crean ajustes.
- `contract-modifications-b2.spec.ts`: la marca en renovación con precio nuevo, plazo con precio nuevo y cambio programado.
- Front: `_lib/casuisticas-precio-cantidad.test.ts` (7 tipos de producto × 7 formas de ingresar el cambio + cotizaciones: la pantalla y
  la API dan el mismo ΔMRR) y `_lib/intenciones.test.ts` (cambio de camino).

`contratos.entities.spec.ts` queda en rojo en `contract_items` (columnas y CHECK) **hasta aplicar la migración en producción y refrescar
el snapshot**: es su función (detecta entity ≠ producción).

## Impacto (producción, solo lectura, 29-11)

- **Quién usa lo que cambió**: `buildItemGroups` lo llaman `GET /contracts/:id/items` (tabla del 360 y formulario de Modificar
  contrato), `planItemChange`, cambios programados, renovación, cambio de frecuencia o plazo, corrección de bajas y la vista previa de
  todo cambio. En la API los ajustes los crean los caminos de la tabla de arriba y ninguno más (ni borradores ni integraciones). Las
  funciones del sistema anterior no escriben la marca: un ajuste creado desde ahí queda en NULL y usa la heurística.
- **Registros**: 181 ajustes con ítem relacionado en todos los holdings (82 vivos). Con el código y sin marcar nada, **ningún número
  cambia**: los existentes quedan en NULL y usan la heurística. Los ajustes nuevos nacen marcados.
- **Qué pasa con los guardados**: SimpliRoute se marca con la migración aparte (OK de Domi y respaldo); el resto de los holdings no se
  toca en esta entrega (TiMining 5 y Hanka 1 ambiguos vivos).
- **Docs**: este documento, el roadmap (bloque 12), la spec de modificaciones y el README de contratos del front. Centro de ayuda: no
  cambia (no hay comportamiento nuevo que explicar a la usuaria; la tabla pasa a mostrar la cantidad correcta).
